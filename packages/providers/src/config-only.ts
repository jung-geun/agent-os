import { z } from 'zod';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import type { ProviderConfig } from './protocol.ts';
import type { ProviderInventoryEntry } from './contracts.ts';
import { modelSchema, ProviderServiceError } from './contracts.ts';

/** Pinned OpenClaw docs/providers/{ds4,llmman}.md: explicitly config-only, not installable plugins. */
const definitions: Record<string, { label: string; config: ProviderConfig }> = {
  ds4: { label: 'ds4 (local DeepSeek V4)', config: {
    baseUrl: 'http://127.0.0.1:18000/v1', api: 'openai-completions', models: [{
      id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash (ds4)', reasoning: true, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 128,
      compat: { supportsUsageInStreaming: true, supportsReasoningEffort: true, maxTokensField: 'max_tokens', supportsStrictMode: false, thinkingFormat: 'deepseek', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    }],
  } },
  llmman: { label: 'llmman (local / explicit hosted routing)', config: {
    baseUrl: 'http://127.0.0.1:17434/v1', api: 'openai-completions', models: [{
      id: 'qwen3.8', name: 'Qwen3.8 (llmman)', reasoning: true, input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 8192,
    }],
  } },
};
export function configOnlyInventory(): ProviderInventoryEntry[] {
  const rows: ProviderInventoryEntry[] = Object.entries(definitions).map(([id, row]) => ({ id, pluginId: id, label: row.label, source: 'bundled',
    aliases: [], categories: ['local', 'models', 'config-only'], chat: true, envVars: [], discovery: 'live-configured',
    docsPath: `/providers/${id}`, models: row.config.models.map(model => modelSchema.parse({ ...model, provider: id, api: 'openai-completions', baseUrl: row.config.baseUrl })),
    authMethods: [{ id: 'no-auth', label: 'Explicit local-only endpoint (no authentication)', kind: 'custom' }, ...(id === 'llmman' ? [{ id: 'configured-credential', label: 'Explicit hosted-provider API key via llmman', kind: 'api_key' }] : [])],
  }));
  rows.push({ id: 'custom', pluginId: 'custom', label: 'Custom provider (explicit API family)', source: 'bundled', aliases: [], categories: ['models', 'config-only'], chat: true, envVars: [], discovery: 'configured', models: [], authMethods: [{ id: 'no-auth', label: 'Explicit endpoint without authentication', kind: 'custom' }, { id: 'configured-credential', label: 'Explicit endpoint and API key', kind: 'api_key' }] });
  return rows;
}
export function configOnlyPlugin(id: string): Parameters<OpenClawPluginApi['registerProvider']>[0] | undefined {
  if (id === 'custom') return { id, label: 'Custom provider', auth: [], staticCatalog: { run: async context => {
    const provider = context.config.models?.providers?.[id];
    if (!provider?.api || !provider.models.length) throw new ProviderServiceError('provider_model_metadata_required', 'Custom providers require an explicit API family and model metadata');
    return { provider };
  } } };
  const definition = definitions[id];
  if (!definition) return undefined;
  return { id, label: definition.label, auth: [],
    staticCatalog: { run: async context => ({ provider: { ...definition.config, ...context.config.models?.providers?.[id], models: context.config.models?.providers?.[id]?.models.length ? context.config.models.providers[id]!.models : definition.config.models } }) },
    catalog: { run: async context => {
      const configured = context.config.models?.providers?.[id];
      const baseUrl = configured?.baseUrl ?? definition.config.baseUrl;
      const { apiKey } = context.resolveProviderApiKey(id);
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, { signal: context.signal,
        headers: context.resolveProviderAuth(id).mode === 'none' || !apiKey ? {} : { authorization: `Bearer ${apiKey}` },
      });
      if (!response.ok) throw new ProviderServiceError('provider_discovery_failed', 'The configured local provider did not return its model list');
      const body = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(await response.json());
      const listed = new Set(body.data.map(row => row.id));
      const models = (configured?.models.length ? configured.models : definition.config.models).filter(model => listed.has(model.id));
      if (listed.size && !models.length) throw new ProviderServiceError('provider_model_metadata_required', 'Register explicit model limits and capabilities matching this server model list');
      return { provider: { ...definition.config, ...configured, baseUrl, api: 'openai-completions', models } };
    } },
  };
}
