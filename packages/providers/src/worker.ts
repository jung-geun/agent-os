import {refreshOperationError} from './oauth-refresh-error.ts';
import { ollamaKindOf } from '@agent-os/contracts/ollama';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { assertAuthority, modelSchema, ProviderServiceError, safeError, secretReferenceKind, type Context, type Model, type StoredConnection } from './contracts.ts';
import { workerControlSchema, type WorkerMessage, type WorkerRequest } from './protocol.ts';
import type { ProviderAuthContext } from 'openclaw/plugin-sdk/provider-auth';
import { CUSTOM_LOCAL_AUTH_MARKER, isNonSecretApiKeyMarker, upsertAuthProfile } from 'openclaw/plugin-sdk/provider-auth';
import { resolvePluginProviders } from 'openclaw/plugin-sdk/provider-catalog-runtime';
import { createNodeLlmRuntime } from '@openclaw/ai';
import { registerBuiltInApiProviders } from '@openclaw/ai/providers';
import { readConfigFileSnapshot } from 'openclaw/plugin-sdk/health';
import { refreshAnthropicCredential, type OAuthCredential } from './anthropic-oauth.ts';
import { installProviderFetchGuard, takeProviderTimeout } from './network.ts';
import { chatInput, providerInventory } from './catalog.ts';
import { streamSimple as streamSdkSimple } from 'openclaw/plugin-sdk/llm';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/core';
import { configOnlyPlugin } from './config-only.ts';
import { gatedModel, isGatedModel } from '@agent-os/contracts/openai-model-access';
import { codexAstraReason, filterCodexAstra, isChatGPT, recordCodexAstraAccess } from './openai-model-access.ts';
import { manifestCatalogFor, mergeManifestModels } from './manifest-merge.ts';
import { providerErrorCategory } from './error-category.ts';
import { rateLimitFactsOf } from './rate-limit-facts.ts';
import type { RateLimitFacts } from '@agent-os/contracts/rate-limit';
import { anthropicSafetyFailure, type AnthropicStop, classifyProviderError, formatProviderFailure, providerErrorMessage } from './provider-errors.ts';

const abort = new AbortController();
const answers = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
let sequence = 0;
let nextEvent: (() => void) | undefined;
async function send(message: WorkerMessage): Promise<void> {
  if (!process.send) throw new Error('Provider worker IPC unavailable');
  const sent = Promise.withResolvers<void>();
  process.send(message, error => error ? sent.reject(error) : sent.resolve());
  await sent.promise;
}
async function ask(method: string, params: unknown): Promise<unknown> {
  abort.signal.throwIfAborted();
  const id = ++sequence;
  const result = Promise.withResolvers<unknown>();
  answers.set(id, result);
  await send({ type: 'interaction', id, method, params });
  return result.promise;
}
function assertCurrent(): void { abort.signal.throwIfAborted(); }
/**
 * A SecretRef credential (env:, file:, keychain:, op://) is resolved by the host, which has the owner's environment and keychain;
 * the resolved value lives only in this worker's memory for this operation, never in the stored connection or its files.
 */
async function resolveSecret<T extends string | undefined>(value: T): Promise<T | string> {
  if (!value || !secretReferenceKind(value)) return value;
  return z.string().min(1).parse(await ask('secret', { ref: value.trim() }));
}

async function execute(request: WorkerRequest): Promise<void> {
  let safetyStop: AnthropicStop | undefined;
  let streaming = false, attempt = 0, refused: RateLimitFacts | undefined;
  const releaseNetwork = installProviderFetchGuard({ signal: abort.signal, privateOrigins: request.connection.privateOrigins ?? [], ollamaKind: ollamaKindOf(request.connection.providerId),
    onRateLimit: facts => { if (streaming) refused = facts; }, authorize: async () => { await ask('effect', {}); },
    ...request.operation === 'stream' && request.connection.providerId === 'anthropic' ? { onAnthropicStop: (stop?: AnthropicStop) => { safetyStop = stop; } } : {},
    observeResponse: request.operation === 'stream' && request.connection.providerId === 'anthropic' ? http => {
      if (!streaming || http.method !== 'POST' || !new URL(http.url).pathname.endsWith('/v1/messages')) return;
      const current = ++attempt;
      return progress => {
        // A retry can begin before the previous response body is released. Keep only its own milestones.
        if (current === attempt) void send({ type: 'response_progress', progress }).catch(() => undefined);
      };
    } : undefined,
  });
  process.once('disconnect', () => { abort.abort(); void releaseNetwork(); });
  // The public SDK specifies this callback bridge but does not export its internal CLI UI factory.
  // Authentication itself remains entirely in the official selected plugin method.
  const createVpsAwareOAuthHandlers: ProviderAuthContext['oauth']['createVpsAwareHandlers'] = params => ({
    onAuth: async ({ url }) => { params.manualPromptSignal?.throwIfAborted(); await params.openUrl(url); },
    onPrompt: async prompt => { params.manualPromptSignal?.throwIfAborted(); return params.prompter.text({ message: prompt.message, placeholder: prompt.placeholder, signal: params.manualPromptSignal, sensitive: true }); },
  });
  const connection = request.connection;
  const configPath = join(request.root, 'openclaw.json');
  const agentDir = join(request.root, 'agent');
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  connection.config = {
    ...connection.config,
    plugins: { enabled: true, allow: [request.pluginId], load: { paths: request.pluginPaths }, entries: { [request.pluginId]: { enabled: true } } },
  };
  await writeFile(configPath, JSON.stringify(connection.config), { mode: 0o600 });
  const snapshot = await readConfigFileSnapshot({ observe: false, pluginValidation: 'core-only', recoverSuspicious: false });
  if (!snapshot.valid) throw new ProviderServiceError('provider_config_invalid', 'Provider configuration is invalid');
  let config = snapshot.config;
  const configPlugin = configOnlyPlugin(connection.providerId);
  const providers = configPlugin ? [] : resolvePluginProviders({ config, env: process.env, workspaceDir: request.root,
    onlyPluginIds: [request.pluginId], providerRefs: [connection.providerId],
    includeUntrustedWorkspacePlugins: false, mode: request.operation === 'connect' || request.operation === 'methods' ? 'setup' : 'runtime',
    activate: true, cache: false, applyAutoEnable: false, registryScope: 'exact' });
  // Vertex is declared in Google's public setup contract, without runtime registration.
  const found: Parameters<OpenClawPluginApi['registerProvider']>[0] | undefined = configPlugin ?? (connection.providerId === 'google-vertex'
    ? { id: 'google-vertex', label: 'Google Vertex AI', auth: [], envVars: ['GOOGLE_CLOUD_API_KEY'] }
    : providers.find(p => p.id === connection.providerId || p.aliases?.includes(connection.providerId) || p.hookAliases?.includes(connection.providerId)) ?? providers.find(p => p.id === request.pluginId));
  // The pinned Anthropic plugin signs in through the Claude CLI and has no refresh of its own; AgentOS's own sign-in credential needs one.
  const plugin = found && connection.providerId === 'anthropic' && !found.refreshOAuth
    ? { ...found, refreshOAuth: (credential: OAuthCredential, _config?: unknown) => refreshAnthropicCredential(credential, abort.signal) }
    : found;
  if (!plugin) throw new ProviderServiceError('provider_plugin_unavailable', 'The pinned provider plugin did not register this provider');
  if (request.operation === 'methods') {
    await send({ type: 'result', result: { connection, methods: plugin.auth.map(m => ({ id: m.id, label: m.label, kind: m.kind })) } });
    return;
  }
  if (request.operation === 'connect' && connection.methodId.startsWith('import-')) {
    const selected = connection.profiles[0]?.credential;
    if (connection.profiles.length !== 1 || !selected || selected.provider !== connection.providerId) throw new ProviderServiceError('provider_auth_identity_mismatch', 'Import requires exactly one selected matching provider credential');
    const inline = selected.type === 'api_key' ? selected.key : selected.type === 'token' ? selected.token : selected.access;
    if (!inline || isNonSecretApiKeyMarker(inline, { includeEnvVarName: true })) throw new ProviderServiceError('provider_import_reference_invalid', 'Non-secret provider markers are not portable credentials; supply literal inline credential material');
    if (selected.type === 'oauth' && !plugin.refreshOAuth) throw new ProviderServiceError('provider_import_unavailable', 'This provider does not expose official portable OAuth refresh; use its supported central sign-in or an API key, not a native CLI credential');
    // Import is configuration, not a login/discovery/inference probe. Even expired
    // refreshable material stays unverified until the official runtime uses it.
    const importCatalog = await manifestCatalogFor(connection.providerId);
    const importedRoute = connection.config.models?.providers?.[connection.providerId];
    const models = importCatalog
      ? mergeManifestModels({ providerId: connection.providerId, models: [], catalog: importCatalog, transport: importedRoute?.api || importedRoute?.baseUrl || !(connection.providerId === 'openai' && selected.type === 'oauth') ? { api: importedRoute?.api, baseUrl: importedRoute?.baseUrl }
        // An imported ChatGPT-account login rides the Codex route, not the API-key transport the manifest names.
        : { api: 'openai-chatgpt-responses', baseUrl: 'https://chatgpt.com/backend-api/codex' } })
      : (await providerInventory()).find(p => p.id === connection.providerId)?.models ?? [];
    await send({ type: 'result', result: { connection, models: filterCodexAstra(connection, models) } });
    return;
  }
  if (request.operation === 'connect' && !['aws-credentials', 'service-account', 'no-auth', 'configured-credential'].includes(connection.methodId)) {
    const method = plugin.auth.find(m => m.id === connection.methodId);
    if (!method) throw new ProviderServiceError('provider_auth_method_unavailable', 'The provider does not expose this authentication method');
    if (connection.providerId === 'llama-cpp' && method.id === 'local') throw new ProviderServiceError('provider_external_server_required', 'Connect an existing llama.cpp server; managed binary/model installation is not an authentication operation');
    if (/cli|native/i.test(method.id) || /CLI|native harness/i.test(method.label)) throw new ProviderServiceError('provider_native_login_required', 'Sign in through the agent native subscription login instead of a shared provider connection');
    await ask('effect', {});
    const result = await method.run({ config, credentialOnly: true, agentDir, workspaceDir: request.root, env: process.env,
      isRemote: true, signal: abort.signal, assertCurrent, secretInputMode: 'plaintext', allowSecretRefPrompt: false,
      prompter: {
        intro: async title => { await ask('notice', { title }); },
        outro: async message => { await ask('notice', { message }); },
        note: async (message, title) => { await ask('notice', { title, message }); },
        plain: async message => { await ask('notice', { message }); },
        deviceCode: async params => { await ask('deviceCode', params); },
        text: async params => {
          const value = z.string().parse(await ask('text', { message: params.message, placeholder: params.placeholder, initialValue: params.initialValue, sensitive: params.sensitive }));
          const invalid = params.validate?.(value); if (invalid) throw new ProviderServiceError('provider_auth_input_invalid', 'The provider rejected this authentication input');
          return value;
        },
        select: async <T>(params: { message: string; options: { value: T; label: string; hint?: string }[]; initialValue?: T }): Promise<T> => {
          const index = z.number().int().min(0).max(params.options.length - 1).parse(await ask('select', { message: params.message, options: params.options.map((o, value) => ({ value, label: o.label, hint: o.hint })) }));
          return params.options[index]!.value;
        },
        multiselect: async <T>(params: { message: string; options: { value: T; label: string; hint?: string }[] }): Promise<T[]> => {
          const indices = z.array(z.number().int().min(0).max(params.options.length - 1)).parse(await ask('multiselect', { message: params.message, options: params.options.map((o, value) => ({ value, label: o.label, hint: o.hint })) }));
          return indices.map(i => params.options[i]!.value);
        },
        confirm: async params => z.boolean().parse(await ask('confirm', params)),
        progress: label => ({ update: message => { void send({ type: 'interaction', id: 0, method: 'progress', params: { label, message } }); }, stop: message => { void send({ type: 'interaction', id: 0, method: 'progress', params: { label, message, stopped: true } }); } }),
        openUrl: async url => { await ask('openUrl', { url }); },
      },
      runtime: { log: () => {}, error: () => {}, exit: code => { throw new ProviderServiceError('provider_auth_failed', `Provider authentication stopped (${code})`); } },
      openUrl: async url => { await ask('openUrl', { url }); },
      oauth: { createVpsAwareHandlers: createVpsAwareOAuthHandlers },
    });
    assertCurrent();
    await ask('effect', {});
    if (!result.profiles.length) throw new ProviderServiceError('provider_credentials_required', 'This method did not return a provider credential; use the native agent login for native subscriptions');
    // A connection cannot switch the requested identity or enroll unrelated provider accounts.
    if (result.profiles.some(p => p.credential.provider !== plugin.id && !plugin.aliases?.includes(p.credential.provider))) {
      throw new ProviderServiceError('provider_auth_identity_mismatch', 'Authentication returned credentials for a different provider');
    }
    connection.profiles = result.profiles;
    if (result.configPatch) {
      // Retain provider-owned connection settings, never native harness or default-agent configuration.
      const providers = { ...config.models?.providers, ...result.configPatch.models?.providers };
      // An endpoint the owner set for this connection (a gateway, proxy or local fixture) outranks the plugin's default one:
      // the connection's private-network origin and route identity were derived from it.
      const own = config.models?.providers?.[connection.providerId], patched = providers[connection.providerId];
      if (own && patched && patched !== own) {
        const transport = Object.fromEntries((['baseUrl', 'api', 'headers', 'authHeader'] as const).filter(key => own[key] !== undefined).map(key => [key, own[key]]));
        providers[connection.providerId] = { ...patched, ...transport };
      }
      config = { ...config, models: { ...config.models, providers } };
    }
    connection.config = config;
  }
  await ask('effect', {});
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  for (const profile of connection.profiles) upsertAuthProfile({ profileId: profile.profileId, credential: profile.credential, agentDir });
  let selected = connection.profiles.find(p => p.credential.provider === connection.providerId) ?? connection.profiles[0];
  if (selected?.credential.type === 'oauth' && selected.credential.expires <= Date.now() + 60_000) {
    if (!plugin.refreshOAuth) throw new ProviderServiceError('provider_reauthentication_required', 'This provider connection requires sign-in again');
    const durable=request.operation==='discover'||request.operation==='stream';
    const stored=durable?await ask('oauth-refresh-start',{} ) as OAuthCredential:selected.credential;
    let refreshed=stored;
    if(stored.expires<=Date.now()+60_000){
      await ask('effect', {});
      try{refreshed=await plugin.refreshOAuth(stored,config);}catch(error){throw refreshOperationError(error);}
    }
    if(durable)await ask('oauth-rotated',refreshed);
    assertCurrent();selected.credential=refreshed;
    await ask('effect', {});
    upsertAuthProfile({ profileId: selected.profileId, credential:refreshed, agentDir });
  }
  // The single point where the stored credential becomes the key a request uses: a SecretRef is resolved here, on a copy.
  const stored = selected?.credential;
  const credential = stored?.type === 'api_key' && secretReferenceKind(stored.key) ? { ...stored, key: await resolveSecret(stored.key) }
    : stored?.type === 'token' && secretReferenceKind(stored.token) ? { ...stored, token: await resolveSecret(stored.token) } : stored;
  let apiKey = credential ? plugin.formatApiKey?.(credential) ?? (credential.type === 'api_key' ? credential.key : credential.type === 'token' ? credential.token : credential.access) : undefined;
  const configuredApiKey = config.models?.providers?.[connection.providerId]?.apiKey;
  if (!apiKey && typeof configuredApiKey === 'string') apiKey = await resolveSecret(configuredApiKey);
  if (!apiKey && !['no-auth', 'service-account', 'aws-credentials'].includes(connection.methodId)) for (const name of plugin.envVars ?? []) { if (/(?:_API_KEY|_TOKEN)$/.test(name) && process.env[name]) { apiKey = process.env[name]; break; } }
  const authMode = credential?.type ?? (connection.methodId === 'aws-credentials' ? 'aws-sdk' : connection.methodId === 'no-auth' ? 'none' : 'api_key');
  const gatedSignIn = request.operation === 'stream' && isGatedModel(request.modelId ?? '') && isChatGPT(connection);
  if ((request.probe || gatedSignIn) && (!gatedSignIn || authMode !== 'oauth' || !apiKey)) {
    throw new ProviderServiceError('model_access_not_applicable', 'Gated ChatGPT requests require the selected sign-in OAuth profile');
  }
  const catalogContext = { config, agentDir, workspaceDir: request.root, env: process.env, signal: abort.signal, providerIds: [connection.providerId],
    // Official non-secret eligibility marker is discovery-only; no synthetic bearer is sent to inference.
    resolveProviderApiKey: () => ({ apiKey: connection.methodId === 'no-auth' ? CUSTOM_LOCAL_AUTH_MARKER : apiKey, discoveryApiKey: apiKey, profileId: selected?.profileId, mode: credential?.type }),
    resolveProviderAuth: () => ({ apiKey, discoveryApiKey: apiKey, mode: authMode as 'api_key' | 'aws-sdk' | 'oauth' | 'token' | 'none', source: credential ? 'profile' as const : apiKey ? 'env' as const : 'none' as const, profileId: selected?.profileId }),
  };
  await ask('effect', {});
  const catalog = request.operation === 'connect' ? await plugin.staticCatalog?.run(catalogContext) : await plugin.catalog?.run(catalogContext);
  assertCurrent();
  const configured = config.models?.providers?.[connection.providerId];
  const live = catalog ? 'provider' in catalog ? catalog.provider : catalog.providers[connection.providerId] : undefined;
  const provider = live ?? configured;
  const staticCatalog = !provider ? await plugin.staticCatalog?.run(catalogContext) : undefined;
  const fallback = staticCatalog ? 'provider' in staticCatalog ? staticCatalog.provider : staticCatalog.providers[connection.providerId] : undefined;
  const providerConfig = provider ?? fallback;
  const manifestModels = (await providerInventory()).find(p => p.id === connection.providerId)?.models ?? [];
  if (connection.providerId === 'google-vertex') {
    const google = (await providerInventory()).find(p => p.id === 'google');
    manifestModels.push(...(google?.models ?? []).map(m => ({ ...m, provider: 'google-vertex', api: 'google-vertex', baseUrl: configured?.baseUrl ?? 'https://{location}-aiplatform.googleapis.com' })));
  }
  let models: Model[] = [];
  const listed = new Set<string>();
  for (const row of providerConfig?.models ?? []) {
    if (!row || typeof row !== 'object') continue;
    const inference: unknown = 'inference' in row ? row.inference : undefined;
    if (inference && typeof inference === 'object' && 'chat' in inference && inference.chat === false) continue;
    // Gemini rows also list video (and other) input this runtime cannot send; keep the chat kinds instead of rejecting the catalog.
    // A nameless row takes its id as its name (Gemini's listing makes displayName optional).
    const candidate = { ...row, name: typeof row.name === 'string' && row.name.trim() ? row.name : row.id, input: chatInput(row.input), api: row.api ?? providerConfig?.api, provider: connection.providerId, baseUrl: configured?.baseUrl ?? providerConfig?.baseUrl, headers: { ...providerConfig?.headers, ...configured?.headers, ...row.headers } };
    const parsed = modelSchema.safeParse(candidate);
    // One row the runtime cannot use (no limits, a cost that is not a number, an empty id) is left out; the rest of the catalog stays.
    // A repeated id keeps its first row.
    if (!parsed.success || !parsed.data.id.trim() || listed.has(parsed.data.id)) continue;
    listed.add(parsed.data.id);
    models.push(parsed.data);
  }
  if (!models.length && (!providerConfig || connection.providerId === 'google-vertex')) models.push(...manifestModels);
  // The plugin's catalog is frozen in the pinned package; AgentOS's first-party manifest carries newer models and metadata.
  // A live catalog that explicitly lists nothing (e.g. a rejected account) stays empty rather than being papered over.
  const pluginIds = new Set(models.map(m => m.id));
  const manifestCatalog = await manifestCatalogFor(connection.providerId).catch(() => undefined);
  if (manifestCatalog && (models.length || !live?.models)) {
    models = mergeManifestModels({ providerId: connection.providerId, models, catalog: manifestCatalog,
      transport: { api: providerConfig?.api, baseUrl: configured?.baseUrl ?? providerConfig?.baseUrl, headers: Object.fromEntries(Object.entries({ ...providerConfig?.headers, ...configured?.headers }).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) } });
  }
  for (let i = 0; i < models.length; i++) {
    const current = models[i]!;
    // A plugin hook that throws for one model leaves that model as it was, not the whole list unusable.
    let normalized: Model = current, transport: { api?: string | null; baseUrl?: string | null } | null | undefined;
    try {
      normalized = plugin.normalizeResolvedModel?.({ config, agentDir, workspaceDir: request.root, provider: connection.providerId, modelId: current.id, model: current }) ?? current;
      transport = plugin.normalizeTransport?.({ config, provider: connection.providerId, modelId: current.id, api: normalized.api, baseUrl: normalized.baseUrl });
    } catch { normalized = current; transport = undefined; }
    // Normalization hooks and the manifest merge can bring back kinds this runtime cannot send (e.g. Gemini video input); keep the chat kinds.
    models[i] = { ...normalized, input: chatInput(normalized.input), api: transport?.api ?? normalized.api, baseUrl: transport?.baseUrl ?? normalized.baseUrl };
  }
  if (request.operation === 'discover') recordCodexAstraAccess(connection, live, catalog?.outcomes);
  // One user-started check of a gated model: the filter and the gate below see it as confirmed for this request only; the stored row is not touched.
  const gateRow: StoredConnection = request.probe && request.modelId && isGatedModel(request.modelId) ? { ...connection, modelAccess: { ...connection.modelAccess, [gatedModel(request.modelId)!.id]: { state: 'confirmed', at: new Date().toISOString(), via: 'request' } } } : connection;
  models = filterCodexAstra(gateRow, models);
  if (request.operation !== 'stream') {
    // Listing success is not proof of inference, and static fallbacks are not account verification.
    if (request.operation === 'discover' && live && models.length) { connection.verification = 'discovered'; connection.verifiedAt = new Date().toISOString(); }
    await send({ type: 'result', result: { connection, models } }); return;
  }
  if (!request.context || !request.modelId) throw new ProviderServiceError('model_request_invalid', 'Model and context are required');
  if (connection.providerId === 'llmman' && connection.methodId === 'no-auth' && /^(?:llmman\.hybrid|llmman\.provider)\//.test(request.modelId)) throw new ProviderServiceError('provider_explicit_hosted_credentials_required', 'Hosted and hybrid llmman routes require an explicit hosted-provider credential connection');
  const modelId = plugin.normalizeModelId?.({ provider: connection.providerId, modelId: request.modelId }) ?? request.modelId;
  const reason = codexAstraReason(gateRow, models, modelId);
  if (reason) throw new ProviderServiceError('model_unavailable', reason);
  const registry = { getAll: () => models, getAvailable: () => models, find: (p: string, m: string) => models.find(row => row.provider === p && row.id === m), hasConfiguredAuth: () => true };
  const dynamicContext = { config, agentDir, workspaceDir: request.root, provider: connection.providerId, modelId, modelRegistry: registry, providerConfig, authProfileId: selected?.profileId, authProfileMode: authMode as 'api_key' | 'oauth' | 'token' | 'aws-sdk' };
  let model: Model | undefined = models.find(m => m.id === modelId);
  if (model && !pluginIds.has(model.id)) {
    // A manifest-only id keeps its inherited transport and manifest metadata, but takes the request-shaping parameters the
    // plugin's forward-compat resolution would give it (e.g. a canonical model contract for a generation it does not encode).
    let dynamic: Model | null | undefined;
    try { dynamic = plugin.resolveDynamicModel?.(dynamicContext); } catch { dynamic = undefined; }
    if (dynamic?.params) model = { ...model, params: { ...dynamic.params, ...model.params } };
    if (dynamic?.compat && !model.compat) model = { ...model, compat: dynamic.compat } as Model;
  }
  model ??= await plugin.prepareDynamicModel?.(dynamicContext) || plugin.resolveDynamicModel?.(dynamicContext) || undefined;
  if (!model) throw new ProviderServiceError('model_unavailable', 'The selected provider did not resolve this model');
  const hook = { config, agentDir, workspaceDir: request.root, provider: connection.providerId, modelId, model };
  model = plugin.normalizeResolvedModel?.(hook) ?? model;
  const transport = plugin.normalizeTransport?.({ config, provider: connection.providerId, modelId, api: model.api, baseUrl: model.baseUrl });
  if (transport) model = { ...model, api: transport.api ?? model.api, baseUrl: transport.baseUrl ?? model.baseUrl };
  if (apiKey && plugin.prepareRuntimeAuth) {
    const prepared = await plugin.prepareRuntimeAuth({ ...hook, model, env: process.env, apiKey, authMode, profileId: selected?.profileId });
    await ask('effect', {});
    assertCurrent(); if (prepared) { apiKey = prepared.apiKey; if (prepared.baseUrl) model = { ...model, baseUrl: prepared.baseUrl }; }
  }
  if (gatedSignIn && model.api !== 'openai-chatgpt-responses') {
    throw new ProviderServiceError('model_access_not_applicable', 'Gated ChatGPT requests require the Codex transport');
  }
  const runtime = createNodeLlmRuntime();
  registerBuiltInApiProviders(runtime.registry);
  let stream = plugin.createStreamFn?.({ ...hook, model }) ?? ((m, c, options) => m.provider === 'anthropic-vertex' ? streamSdkSimple(m, c, options) : runtime.streamSimple(m, c, options));
  stream = plugin.wrapStreamFn?.({ ...hook, model, sourceApi: model.api, streamFn: stream, auth: { mode: authMode } }) ?? stream;
  let context: Context = request.context;
  const systemPrompt = plugin.transformSystemPrompt?.({ ...hook, promptMode: 'full', systemPrompt: context.systemPrompt ?? '' });
  if (systemPrompt != null) context = { ...context, systemPrompt };
  try {
    await ask('effect', {});
    // Claude subscription tokens travel with a Claude Code identity whose version gates newer models. The plugin probes the
    // installed CLI itself, but this isolated worker cannot see it (own HOME, system PATH), so the host passes the version in.
    const identity = connection.providerId === 'anthropic' && request.claudeCodeVersion && apiKey?.includes('sk-ant-oat') ? { headers: { 'user-agent': `claude-cli/${request.claudeCodeVersion}` } } : {};
    // Priority processing is an OpenAI service tier that Meta's Model API does not document; it is not forwarded there.
    const { serviceTier: _serviceTier, ...withoutTier } = request.options ?? {};
    const options = connection.providerId === 'meta' ? withoutTier : request.options;
    streaming = true;
    for await (const event of await stream(model, context, { ...options, ...identity, apiKey, signal: abort.signal, onPayload: async () => { await ask('effect', {}); } })) {
      await assertAuthority({ signal: abort.signal, assertCurrent });
      // Provider diagnostic bodies may include raw request details. Never cross the host boundary.
      // Only a category (error-category.ts) says what kind of failure it was, so the host can retry, fail over or stop.
      // The message becomes a classification from fixed words (provider-errors.ts): status, error type and an allowlisted reason.
      // The provider's own words for a refused request (providerErrorMessage: cleaned, masked, 300 characters) travel beside it as
      // `providerMessage`, for the owner to read; the host takes it off the message before the transcript keeps it.
      const failed = event.type === 'error' ? { ...event.error, errorMessage: [event.error.errorMessage, takeProviderTimeout()].filter(Boolean).join('\n') } : undefined;
      const terminalStop = event.type === 'error' && event.reason !== 'aborted' ? safetyStop : undefined;
      const failure = failed ? terminalStop ? anthropicSafetyFailure(terminalStop) : classifyProviderError(failed) : undefined, providerMessage = failed && failure ? providerErrorMessage(failed, failure, apiKey ? [apiKey] : []) : undefined;
      const clean = event.type === 'error' ? { ...event, error: { ...event.error, errorMessage: formatProviderFailure(failure!), errorBody: undefined, diagnostics: undefined, errorCode: failure && (terminalStop || failure.type === 'retention_required' || failure.type === 'thinking_bound') ? failure.code : (event.error as { errorCode?: string }).errorCode ?? providerErrorCategory(event.error), ...terminalStop ? { content: [], providerMessage: undefined } : providerMessage ? { providerMessage } : {} } } : event;
      // The facts of a 429 or 529 travel beside the failure as data (rate-limit-facts.ts); the host takes them off the message.
      const rateLimit = failed && failure && !terminalStop ? rateLimitFactsOf(failed, failure, refused) : undefined;
      if (clean.type === 'error' && rateLimit) Object.assign(clean.error, { rateLimit });
      const gate = Promise.withResolvers<void>();
      nextEvent = gate.resolve;
      await send({ type: 'event', event: clean });
      await gate.promise;
      if (event.type === 'done') { connection.verification = 'inference_succeeded'; connection.verifiedAt = new Date().toISOString(); }
    }
    await send({ type: 'result', result: { connection, ...(request.probe ? {models:[model]} : {}) } });
  } finally { await runtime.cleanupSessionResources(request.options?.sessionId); }
}

let started = false;
process.on('message', (input: unknown) => {
  const parsed = workerControlSchema.safeParse(input);
  if (!parsed.success) { abort.abort(); return; }
  const message = parsed.data;
  if (message.type === 'abort') { abort.abort(); for (const pending of answers.values()) pending.reject(new DOMException('Cancelled', 'AbortError')); nextEvent?.(); return; }
  if (message.type === 'next') { const resolve = nextEvent; nextEvent = undefined; resolve?.(); return; }
  if (message.type === 'answer') { answers.get(message.id)?.resolve(message.value); answers.delete(message.id); return; }
  if (started) return;
  started = true;
  void execute(message.request).catch(async error => { await send({ type: 'error', ...safeError(error, { providerId: message.request.connection?.providerId }) }); }).finally(() => { process.disconnect?.(); process.exitCode = 0; });
});
