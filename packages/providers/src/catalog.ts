import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { externalPinSchema, manifestSchema, modelSchema, type ProviderInventoryEntry } from './contracts.ts';
import { configOnlyInventory } from './config-only.ts';

export const OPENCLAW_VERSION = '2026.10.9';
/**
 * First-party manifests kept in their own files (provider-manifest-<id>.json) so their model lists can be updated and reviewed on
 * their own; each replaces the bundled entry with the same id in provider-manifests.json.
 */
export const firstPartyManifests = ['anthropic', 'openai', 'google', 'meta'] as const;
/** Input kinds a chat model row can carry. Providers also list video, audio or PDF input, which this runtime does not send. */
export function chatInput(value: unknown): ('text' | 'image')[] {
  const kinds = Array.isArray(value) ? value.filter((kind): kind is 'text' | 'image' => kind === 'text' || kind === 'image') : [];
  return kinds.length ? [...new Set(kinds)] : ['text'];
}
/**
 * The entries of a JSON array file that parse with `schema`; an entry that does not is left out (and logged), so one damaged
 * provider entry never takes the whole provider inventory (and with it every connection's worker) down.
 */
async function readEntries<T>(file: string, schema: z.ZodType<T>): Promise<T[]> {
  const raw: unknown = JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
  if (!Array.isArray(raw)) throw new Error(`${file} is not a list`);
  return raw.flatMap((entry, index) => {
    const parsed = schema.safeParse(entry);
    if (!parsed.success) { console.error(`Provider source ${file} entry ${index} is invalid and was left out`); return []; }
    return [parsed.data];
  });
}
async function readManifests() {
  const [bundled, ...own] = await Promise.all([
    readEntries('./provider-manifests.json', manifestSchema),
    // A first-party manifest that cannot be read leaves the bundled entry of that provider in place.
    ...firstPartyManifests.map(id => readFile(new URL(`./provider-manifest-${id}.json`, import.meta.url), 'utf8').then(v => manifestSchema.parse(JSON.parse(v)))
      .catch(() => { console.error(`Provider manifest provider-manifest-${id}.json is invalid; the bundled entry is used`); return undefined; })),
  ]);
  const byId = new Map(own.filter(manifest => manifest !== undefined).map(manifest => [manifest.id, manifest]));
  return bundled!.map(manifest => byId.get(manifest.id) ?? manifest);
}
const runtimeSchema = z.object({ id: z.string(), pluginId: z.string(), label: z.string(), docsPath: z.string().optional(), aliases: z.array(z.string()).optional(), hookAliases: z.array(z.string()).optional(), envVars: z.array(z.string()).optional(), auth: z.array(z.object({ id: z.string(), label: z.string(), kind: z.string() })), customStream: z.boolean() });
export async function readProviderSources() {
  const [manifests, external, runtime] = await Promise.all([
    readManifests(),
    readEntries('./external-providers.json', externalPinSchema),
    readEntries('./provider-auth-metadata.json', runtimeSchema),
  ]);
  return { manifests, external, runtime };
}
export async function providerInventory(): Promise<ProviderInventoryEntry[]> {
  const { manifests, external, runtime } = await readProviderSources();
  const rows = new Map<string, ProviderInventoryEntry>();
  for (const manifest of manifests) try {
    const externalEntry = external.find(e => e.pluginId === manifest.id);
    const setup = manifest.setup?.providers ?? [];
    const catalog = manifest.modelCatalog?.providers ?? {};
    const owners = runtime.filter(p => p.pluginId === manifest.id);
    const aliases = new Set(owners.flatMap(p => p.aliases ?? []));
    const ids = new Set([...owners.map(p => p.id), ...setup.map(p => p.id), ...Object.keys(catalog), ...(externalEntry?.metadata.openclaw.providers.map(p => p.id) ?? [])].filter(id => !aliases.has(id)));
    const hasChat = manifest.categories?.includes('models') === true || externalEntry?.metadata.openclaw.providers.some(p => p.categories?.includes('llm')) === true;
    for (const id of ids) {
      const metadata = externalEntry?.metadata.openclaw.providers.find(p => p.id === id);
      const settings = setup.find(p => p.id === id);
      const owner = owners.find(p => p.id === id || p.hookAliases?.includes(id)) ?? (id.endsWith('-plan') && catalog[id] ? owners.find(p => p.id === manifest.id) : undefined);
      const raw = catalog[id];
      const providerConfig = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
      const rawModels = providerConfig?.models;
      const models = Array.isArray(rawModels) ? rawModels.flatMap((model: unknown) => {
        if (!model || typeof model !== 'object') return [];
        const candidate = model as Record<string, unknown>;
        const inference = candidate.inference;
        if (inference && typeof inference === 'object' && 'chat' in inference && inference.chat === false) return [];
        const parsed = modelSchema.safeParse({ ...model, provider: id, api: candidate.api ?? providerConfig?.api, baseUrl: candidate.baseUrl ?? providerConfig?.baseUrl, ...(candidate.input !== undefined ? { input: chatInput(candidate.input) } : {}) });
        return parsed.success ? [parsed.data] : [];
      }) : [];
      const choices = [...(metadata?.authChoices ?? []), ...(manifest.providerAuthChoices?.filter(c => c.provider === id) ?? [])];
      let authMethods: ProviderInventoryEntry['authMethods'] = owner?.auth.filter(method => !/cli|native/i.test(method.id) && !/CLI|native harness/i.test(method.label)) ?? [...new Map(choices.map(c => [c.method, { id: c.method, label: c.choiceLabel ?? c.method }])).values()];
      if (id === 'llama-cpp') authMethods = authMethods.filter(method => method.id !== 'local');
      if (['ollama', 'lmstudio', 'vllm', 'sglang', 'litellm', 'copilot-proxy', 'llama-cpp'].includes(id)) authMethods = [{ id: 'no-auth', label: 'Explicit local endpoint (no authentication)', kind: 'custom' }, ...authMethods];
      if (id.startsWith('amazon-bedrock')) authMethods = [{ id: 'aws-credentials', label: 'AWS credentials / Bedrock bearer token', kind: 'custom' }, ...authMethods];
      if (['google-vertex', 'anthropic-vertex'].includes(id)) authMethods = [{ id: 'service-account', label: 'Google service account / isolated ADC', kind: 'custom' }, ...authMethods];
      if (id === 'bailian-token-plan') authMethods = [{ id: 'configured-credential', label: 'Explicit legacy provider endpoint and API key', kind: 'api_key' }];
      rows.set(id, {
        id, pluginId: manifest.id, label: owner?.label ?? metadata?.name ?? manifest.name ?? externalEntry?.metadata.openclaw.plugin.label ?? id,
        aliases: owner?.aliases ?? metadata?.aliases ?? [], categories: metadata?.categories ?? manifest.categories ?? [],
        chat: hasChat && (owner !== undefined || catalog[id] !== undefined || manifest.providers?.includes(id) === true || id === 'google-vertex' || id === 'bailian-token-plan') && id !== 'claude-cli' && id !== 'google-gemini-cli', source: manifest.source, packageName: manifest.packageName, packageVersion: manifest.packageVersion,
        envVars: [...new Set([...(owner?.envVars ?? []), ...(metadata?.envVars ?? []), ...(settings?.envVars ?? [])])],
        authMethods,
        discovery: manifest.modelCatalog?.discovery?.[id] ?? 'provider-owned', models, docsPath: owner?.docsPath,
      });
    }
  } catch {
    // One manifest that does not fit (a field of an unexpected type) leaves its providers out, not the whole inventory.
    console.error(`Provider manifest ${manifest.id} could not be read and was left out`);
  }
  return [...rows.values(), ...configOnlyInventory()].sort((a, b) => a.id.localeCompare(b.id));
}
