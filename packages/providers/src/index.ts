import lockfile from 'proper-lockfile';
import {setTimeout as delay} from 'node:timers/promises';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { chatInput, providerInventory } from './catalog.ts';
import { assertAuthority, connectionIdSchema, ProviderServiceError, providerIdSchema, type AssistantMessageEvent, type Authority, type ClaudeOAuthIdentity, type ConnectionInfo, type ConnectionIssue, type ConnectionInput, type ConnectionUsage, type Context, type ModelAccessCheck, type Model, type OwnerInteraction, type OwnerNotice, type ProviderInventoryEntry, type SecretResolver, type StoredConnection, type StreamRequestOptions, secretReferenceKind } from './contracts.ts';
import { workerMessageSchema, type WorkerMessage, type WorkerRequest, type WorkerResult } from './protocol.ts';
import { parseCredentialImport } from './credential-import.ts';
import { assertClaudeOAuthReconnect, describePlan, fetchClaudeOAuthUsage, fetchClaudeUsage, inspectClaudeAccount, refreshAnthropicCredential, sameClaudeOAuthIdentity, storedClaudeOAuthIdentity } from './anthropic-oauth.ts';
import { fetchCodexUsage } from './openai-codex-usage.ts';
import { fetchClaudeResetPasses, fetchCodexResetPasses, redeemClaudeResetPass, redeemCodexResetPass, type ResetPassUse } from './reset-passes.ts';
import { manifestCatalogFor, mergeManifestModels, type InheritedTransport, type ModelLifecycle } from './manifest-merge.ts';
import { effectiveClaudeCodeVersion, installedClaudeCodeVersion } from './claude-code-version.ts';
import { gatedModel, gatedModels, isGatedModel } from '@agent-os/contracts/openai-model-access';
import { codexAstraReason, filterCodexAstra, isChatGPT, modelAccessOutcome, recordModelAccessResult, storedModelAccess } from './openai-model-access.ts';
import { sanitizeModels } from './model-sanitize.ts';
import { diagnoseProviderError } from './provider-diagnosis.ts';
import { parseProviderFailure } from './provider-errors.ts';
import { streamRequestShape, type ResponseProgress } from './stream-diagnostics.ts';
export { catalogsFromManifests, firstPartyCatalogs, manifestCatalogFor, mergeManifestModels, type ManifestProviderCatalog, type ModelLifecycle } from './manifest-merge.ts';
export { CLAUDE_CODE_MINIMUMS, CLAUDE_CODE_VERSION_FLOOR, claudeCodeMinimum, claudeModelsAboveRuntime, effectiveClaudeCodeVersion, installedClaudeCodeVersion } from './claude-code-version.ts';
export { parseCredentialImport, type CredentialImportInput } from './credential-import.ts';
import { fromPortable, parsePortable, portableIdentity, toPortable, type PortableConnection } from './portable.ts';
export { type PortableConnection } from './portable.ts';
export * from './contracts.ts';
export { OPENCLAW_VERSION } from './catalog.ts';
export { diagnoseProviderError, providerLabel, type ProviderDiagnosis } from './provider-diagnosis.ts';
export { sanitizeModels, type SanitizedModels } from './model-sanitize.ts';
export { ANTHROPIC_OAUTH_SCOPE, describePlan, fetchClaudeOAuthUsage, fetchClaudeUsage, inspectClaudeAccount, exchangeAnthropicCode, fetchAnthropicProfile, parseAnthropicCode, readAnthropicProfile, refreshAnthropicCredential, startAnthropicLogin, type AnthropicLoginStart, type AnthropicProfile, type AnthropicTokens } from './anthropic-oauth.ts';
export { claudeGrantId, fetchClaudeResetPasses, fetchCodexResetPasses, readClaudeResetPasses, readCodexResetPasses, readCodexResetSummary, redeemClaudeResetPass, redeemCodexResetPass, resetPassTime, resetRequestId, type ResetPass, type ResetPassEndpoint, type ResetPassKind, type ResetPassOutcome, type ResetPassReading, type ResetPassSupport, type ResetPassUse } from './reset-passes.ts';

function oauthOf(row:StoredConnection){
 const profile=row.profiles.find(p=>p.credential.provider===row.providerId)??row.profiles[0];
 return profile?.credential.type==='oauth'?profile.credential:undefined;
}
const require = createRequire(import.meta.url);
/** The latest quota reading of a connection, next to its connection.json (see checkUsage). */
const USAGE_FILE = 'usage.json';
const storedSchema = z.custom<StoredConnection>((value: unknown): value is StoredConnection => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return connectionIdSchema.safeParse(v.id).success && providerIdSchema.safeParse(v.providerId).success && typeof v.label === 'string' && typeof v.methodId === 'string'
    && (v.status === 'configured' || v.status === 'disconnected') && typeof v.environment === 'object' && v.environment !== null
    && typeof v.config === 'object' && v.config !== null && Array.isArray(v.profiles);
});
const promptParams = z.object({ message: z.string().optional(), title: z.string().optional(), label: z.string().optional(), sensitive: z.boolean().optional(), placeholder: z.string().optional(), initialValue: z.unknown().optional(), options: z.array(z.object({ value: z.number(), label: z.string(), hint: z.string().optional() })).optional(), url: z.string().optional(), code: z.string().optional(), expiresInMinutes: z.number().optional(), stopped: z.boolean().optional() });
const setupEnvironment = new Set(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_API_KEY', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_VERSION', 'AZURE_RESOURCE_NAME']);

function workerStoppedMessage(stderr: string): string {
  // Only an error code reaches the owner: raw stderr can carry credential-bearing text and is written to the private Control log instead.
  const code = /\b(ERR_[A-Z0-9_]+|E[A-Z]{3,})\b/.exec(stderr)?.[1];
  return code ? `Provider worker stopped without completing the operation (${code})` : 'Provider worker stopped without completing the operation';
}

/** The kind of SecretRef a stored connection's credential points to (the first one found), never its value. */
function storedSecretRefs(row: StoredConnection): string[] {
  const credentials = row.profiles.map(profile => profile.credential as { type?: string; key?: unknown; token?: unknown });
  const values = [...credentials.map(c => c.type === 'api_key' ? c.key : c.type === 'token' ? c.token : undefined), row.config.models?.providers?.[row.providerId]?.apiKey, ...Object.values(row.environment ?? {})];
  return values.filter((value): value is string => !!secretReferenceKind(value)).map(value => value.trim());
}
function storedSecretRef(row: StoredConnection): ConnectionInfo['secretRef'] {
  const first = storedSecretRefs(row)[0];
  return first ? secretReferenceKind(first) : undefined;
}
function publicInfo(row: StoredConnection): ConnectionInfo {
  const secretRef = storedSecretRef(row);
  return { id: row.id, providerId: row.providerId, label: row.label, methodId: row.methodId, status: row.status, verification: row.verification, createdAt: row.createdAt, verifiedAt: row.verifiedAt, plan: describePlan(row.providerId, row.profiles[0]?.credential), account: row.account, ...(row.modelAccess && Object.keys(row.modelAccess).length ? { modelAccess: row.modelAccess } : {}), ...(row.claudeOAuthIdentity ? { claudeOAuthIdentity: row.claudeOAuthIdentity } : {}), ...(secretRef ? { secretRef } : {}) };
}
/** The fields of a stored connection that do not have the expected type ("id, profiles"), for the reason of an unreadable file. */
function unreadableFields(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
  const v = raw as Record<string, unknown>;
  const bad = [
    ['id', connectionIdSchema.safeParse(v.id).success], ['providerId', providerIdSchema.safeParse(v.providerId).success], ['label', typeof v.label === 'string'],
    ['methodId', typeof v.methodId === 'string'], ['status', v.status === 'configured' || v.status === 'disconnected'],
    ['environment', typeof v.environment === 'object' && v.environment !== null], ['config', typeof v.config === 'object' && v.config !== null], ['profiles', Array.isArray(v.profiles)],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  return bad.length ? ` (${bad.join(', ')})` : '';
}
function publicModel(model: Model): Model {
  const { status, replacedBy, defaultThinkingLevel } = model as Model & ModelLifecycle & { defaultThinkingLevel?: unknown };
  return { id: model.id, name: model.name, provider: model.provider, api: model.api, baseUrl: model.baseUrl,
    reasoning: model.reasoning, input: chatInput(model.input), contextWindow: model.contextWindow, contextTokens: model.contextTokens,
    maxTokens: model.maxTokens, cost: model.cost, thinkingLevelMap: model.thinkingLevelMap, compat: model.compat,
    ...(status ? { status } : {}), ...(replacedBy ? { replacedBy } : {}),
    // The model's own default reasoning level (manifest metadata), used for the `auto` effort.
    ...(typeof defaultThinkingLevel === 'string' ? { defaultThinkingLevel } : {}) } as Model;
}

/**
 * The route a model added to a stored list at read time rides. The connection's config route is only a hint: a subscription
 * (ChatGPT account, `openai-chatgpt-responses` at chatgpt.com) can sit next to a config route for the API-key transport
 * (`openai-responses`), and a manifest model the stored list lacks would then be listed with an api the provider stream
 * never answers with ("Host stream differs"). The stored models are what discovery found on the real route, so when none of
 * them uses the config route's api, the most common stored api (with its base URL and headers) is the route instead.
 */
export function storedTransport(stored: readonly Model[], route: { api?: string; baseUrl?: string } | undefined): InheritedTransport {
  if (!stored.length || (route?.api && stored.some(model => model.api === route.api))) return { api: route?.api, baseUrl: route?.baseUrl };
  const counts = new Map<string, number>();
  for (const model of stored) counts.set(model.api, (counts.get(model.api) ?? 0) + 1);
  const api = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const sibling = stored.find(model => model.api === api)!;
  return { api, baseUrl: sibling.baseUrl, ...(sibling.headers ? { headers: sibling.headers } : {}) };
}

export class ProviderCatalogRuntime {
  private readonly root: string;
  private readonly workers = new Map<string, { child: ChildProcess; exited: Promise<void>; cancel(): void }>();
  private readonly generations = new Map<string, number>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly quotaRotations = new Set<Promise<void>>();
  private closed = false;
  private readonly claudeCodeVersion: () => Promise<string | undefined>;
  /** How long a model stream may stay silent before the host stops its worker (above network.ts's 300 s, which reports it first). */
  private readonly streamIdleMs: number;
  /** Resolves SecretRef credentials (env:, file:, keychain:, op://) in this process; without it a reference is refused. */
  private readonly resolveSecret: SecretResolver;
  /** `claudeCodeVersion` replaces the installed Claude Code probe (tests, hosts without the CLI); `streamIdleMs` shortens the silence limit in tests. */
  constructor(options: { privateRoot: string; claudeCodeVersion?: () => Promise<string | undefined>; streamIdleMs?: number; resolveSecret?: SecretResolver }) {
    if (!isAbsolute(options.privateRoot)) throw new Error('Provider privateRoot must be absolute');
    this.root = options.privateRoot;
    this.resolveSecret = options.resolveSecret ?? (async () => { throw new ProviderServiceError('secret_ref_unresolved', '참조 해석 실패: 이 실행 환경에는 비밀 참조 해석기가 없음'); });
    this.claudeCodeVersion = options.claudeCodeVersion ?? installedClaudeCodeVersion;
    this.streamIdleMs = options.streamIdleMs ?? 6 * 60_000;
  }
  private async acquire(id: string): Promise<() => void> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const pending = previous.then(() => gate.promise);
    this.locks.set(id, pending);
    await previous;
    return () => { gate.resolve(); if (this.locks.get(id) === pending) this.locks.delete(id); };
  }
  private async stopWorker(id: string): Promise<void> {
    const worker = this.workers.get(id); if (!worker) return;
    worker.cancel();
    const escalation = setTimeout(() => { worker.child.kill('SIGKILL'); }, 5000);
    try { await worker.exited; } finally { clearTimeout(escalation); }
  }
  private connectionAuthority(id: string, generation: number, caller: Authority): Authority {
    return { signal: caller.signal, assertCurrent: async () => {
      await caller.assertCurrent();
      if (this.closed || (this.generations.get(id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during this operation');
    } };
  }
  private directory(id: string): string { return join(this.root, connectionIdSchema.parse(id)); }
  private async initialize(): Promise<void> { if (this.closed) throw new ProviderServiceError('provider_runtime_closed', 'Provider runtime is closed'); await mkdir(this.root, { recursive: true, mode: 0o700 }); await chmod(this.root, 0o700); }
  private async read(id: string): Promise<StoredConnection> {
    await this.initialize();
    const file = await open(join(this.directory(id), 'connection.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    let text: string;
    try { text = await file.readFile('utf8'); } finally { await file.close(); }
    // A damaged or foreign connection file is this connection's problem only: it is reported with a reason, never as a crash
    // of every operation that lists connections.
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new ProviderServiceError('provider_connection_unreadable', '연결 파일(connection.json)의 JSON 형식이 깨져 이 연결을 읽을 수 없습니다'); }
    const parsed = storedSchema.safeParse(raw);
    if (!parsed.success) throw new ProviderServiceError('provider_connection_unreadable', `연결 파일(connection.json)의 형식이 맞지 않아 이 연결을 읽을 수 없습니다${unreadableFields(raw)}`);
    const row = parsed.data;
    // The latest quota reading lives in its own file (checkUsage writes it without the connection lock); a newer one wins.
    try {
      const saved: unknown = JSON.parse(await readFile(join(this.directory(id), USAGE_FILE), 'utf8'));
      const usage = saved && typeof saved === 'object' ? (saved as { usage?: unknown }).usage as ConnectionUsage | undefined : undefined;
      const at = usage && typeof usage.checkedAt === 'string' ? Date.parse(usage.checkedAt) : NaN;
      if (row.status === 'configured' && usage && Number.isFinite(at) && !(Date.parse(row.account?.usage?.checkedAt ?? '') >= at)) {
        const newer = !(Date.parse(row.account?.checkedAt ?? '') > at);
        row.account = { ...(row.account ?? { state: 'ok' as const, checkedAt: usage.checkedAt }), ...(newer ? { state: 'ok' as const, checkedAt: usage.checkedAt } : {}), usage };
      }
    } catch { /* no reading yet, or an unreadable one: the stored account stays */ }
    return row;
  }
  private async lockRefresh(id:string){
    const dir=this.directory(id);
    try{return await lockfile.lock(dir,{lockfilePath:join(dir,'oauth-refresh.lock'),retries:{retries:20,minTimeout:80,maxTimeout:500},stale:60_000});}
    catch{throw new ProviderServiceError('provider_error','Sign-in refresh is busy; try again later');}
  }
  /** Another Control generation can rotate the same sign-in while our request is in flight. */
  private async afterRefreshRejection(row:StoredConnection,error:unknown,signal?:AbortSignal):Promise<StoredConnection|null>{
    if(!(error instanceof ProviderServiceError)||error.code!=='provider_reauthentication_required')return null;
    const before=oauthOf(row);
    if(!before)return null;
    for(const wait of [0,50,200]){
      if(wait)await delay(wait,undefined,{signal});
      signal?.throwIfAborted();
      const latest=await this.read(row.id),after=oauthOf(latest);
      if(latest.status!=='configured'||latest.providerId!==row.providerId||!after)throw new ProviderServiceError('provider_connection_changed','Provider connection changed during refresh');
      if(after.refresh!==before.refresh||after.access!==before.access||after.expires!==before.expires)return latest;
    }
    return null;
  }
  /** What can still be told about a connection whose file cannot be read: its id, and the provider and label when they parse. */
  private async unreadable(id: string, error: unknown): Promise<ConnectionInfo> {
    let raw: Record<string, unknown> = {};
    try { const value: unknown = JSON.parse(await readFile(join(this.directory(id), 'connection.json'), 'utf8')); if (value && typeof value === 'object') raw = value as Record<string, unknown>; } catch { /* nothing more to tell */ }
    const text = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
    const providerId = providerIdSchema.safeParse(raw.providerId).success ? raw.providerId as string : 'unknown';
    const issue: ConnectionIssue = error instanceof ProviderServiceError ? { code: error.code, message: error.message } : { code: 'provider_connection_unreadable', message: diagnoseProviderError(error, providerId).message };
    return { id, providerId, label: text(raw.label, 200) ?? `읽을 수 없는 연결 ${id.slice(0, 8)}`, methodId: text(raw.methodId, 256) ?? 'unknown', status: 'disconnected', verification: 'unverified',
      createdAt: text(raw.createdAt, 64) ?? new Date(0).toISOString(), issues: [issue] };
  }
  private async persist(row: StoredConnection, authority: Authority, generation: number): Promise<void> {
    await assertAuthority(authority);
    if ((this.generations.get(row.id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during the operation');
    const dir = this.directory(row.id);
    await mkdir(dir, { recursive: true, mode: 0o700 }); await chmod(dir, 0o700);
    const temp = join(dir, `connection.${randomUUID()}.tmp`);
    const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(JSON.stringify(row)); await file.sync();
      await assertAuthority(authority);
      if ((this.generations.get(row.id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during the operation');
      await rename(temp, join(dir, 'connection.json'));
      const directory = await open(dir, constants.O_RDONLY); try { await directory.sync(); } finally { await directory.close(); }
    } finally { await file.close(); await rm(temp, { force: true }); }
  }
  async inventory(): Promise<ProviderInventoryEntry[]> { return providerInventory(); }
  /**
   * Every stored connection. One that cannot be read (a damaged connection.json, a schema it does not match, a file the process
   * may not open) is listed as disconnected with the reason in `issues`; it never hides or breaks the others.
   */
  async connections(): Promise<ConnectionInfo[]> {
    await this.initialize();
    const entries = await readdir(this.root, { withFileTypes: true });
    const rows = await Promise.all(entries.filter(e => e.isDirectory() && connectionIdSchema.safeParse(e.name).success).map(async e => {
      try { return publicInfo(await this.read(e.name)); } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
        return this.unreadable(e.name, error);
      }
    }));
    return rows.filter((row): row is ConnectionInfo => !!row);
  }
  async listConnections(): Promise<ConnectionInfo[]> { return this.connections(); }
  async getConnection(id: string): Promise<ConnectionInfo> { return publicInfo(await this.read(id)); }
  /**
   * The stored list merged with the current first-party manifest, so a stored connection shows models added to the manifest
   * after its last discovery without reconnecting. An empty stored list (never discovered, or rejected) stays empty.
   */
  async models(id: string): Promise<Model[]> { return (await this.modelsChecked(id)).models; }
  /**
   * `models` with what was left out: a stored model row that does not parse (empty id, no limits, a cost that is not a number) is
   * dropped with a reason in `issues`, a repeated id keeps its first row, unknown input kinds (video, audio, pdf) are reduced to
   * text and image. The healthy rows of the connection stay usable.
   */
  async modelsChecked(id: string): Promise<{ models: Model[]; issues: ConnectionIssue[] }> {
    const row = await this.read(id);
    const { models: sanitized, issues } = sanitizeModels(row.models, row.providerId);
    const stored = filterCodexAstra(row, sanitized);
    const route = row.config.models?.providers?.[row.providerId];
    let models = stored;
    try {
      const catalog = stored.length ? await manifestCatalogFor(row.providerId) : undefined;
      if (catalog) models = mergeManifestModels({ providerId: row.providerId, models: stored, catalog, transport: storedTransport(stored, route) });
    } catch {
      // A first-party manifest that cannot be read leaves the stored list as it is.
      issues.push({ code: 'provider_manifest_unreadable', message: 'AgentOS 모델 매니페스트를 읽지 못해 저장된 모델 목록만 보여 줍니다' });
    }
    models = filterCodexAstra(row, models);
    for (const {id} of gatedModels) {
      const reason = codexAstraReason(row, models, id);
      if (reason) issues.push({code: 'openai_model_unconfirmed', modelId: id, message: reason});
    }
    return { models: models.map(publicModel), issues };
  }
  async resolveModel(id: string, modelId: string): Promise<Model> {
    const { models, issues } = await this.modelsChecked(id);
    const model = models.find(m => m.id === modelId);
    const reason = issues.find(issue => issue.modelId === modelId && issue.code === 'openai_model_unconfirmed');
    if (!model && reason) throw new ProviderServiceError('model_unavailable', reason.message);
    if (!model) throw new ProviderServiceError('model_unavailable', 'Discover the selected provider model before selecting it');
    return model;
  }
  private async provider(id: string): Promise<ProviderInventoryEntry> {
    const row = (await this.inventory()).find(p => p.id === id);
    if (!row) throw new ProviderServiceError('provider_unavailable', 'Unknown provider');
    return row;
  }
  private async paths(provider: ProviderInventoryEntry): Promise<string[]> {
    if (provider.source === 'bundled') return [];
    if (!provider.packageName) throw new ProviderServiceError('provider_plugin_unavailable', 'Provider package missing');
    const path = require.resolve(`${provider.packageName}/package.json`);
    const metadata = z.object({ name: z.string(), version: z.string() }).parse(JSON.parse(await readFile(path, 'utf8')));
    if (metadata.name !== provider.packageName || metadata.version !== provider.packageVersion) throw new ProviderServiceError('provider_plugin_version_mismatch', 'The provider package does not match the pinned release');
    return [await realpath(dirname(path))];
  }
  private async *run(operation: WorkerRequest['operation'], connection: StoredConnection, authority: Authority, interaction?: OwnerInteraction, modelId?: string, context?: Context, options?: StreamRequestOptions, diagnostics?: { onProgress(progress: ResponseProgress): void; onError(message: unknown): void }, probe?: boolean): AsyncGenerator<AssistantMessageEvent, WorkerResult> {
    await this.initialize(); await assertAuthority(authority);
    const generation = this.generations.get(connection.id) ?? 0;
    const callerAuthority = authority;
    authority = { signal: callerAuthority.signal, assertCurrent: async () => {
      await callerAuthority.assertCurrent();
      if (this.closed || (this.generations.get(connection.id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during this operation');
    } };
    const provider = await this.provider(connection.providerId);
    const openClawRoot = dirname(dirname(dirname(require.resolve('openclaw/plugin-sdk/provider-auth'))));
    const dir = this.directory(connection.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // SecretRef values of the connection's environment are resolved here, for this worker only; the stored row keeps the reference.
    const connectionEnvironment: Record<string, string> = {};
    for (const [name, value] of Object.entries(connection.environment ?? {})) connectionEnvironment[name] = secretReferenceKind(value) ? await this.resolveSecret(value) : value;
    // The worker may ask to resolve only references this connection holds (or the owner typed into its sign-in prompts).
    const allowedReferences = new Set(storedSecretRefs(connection));
    const environment: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: dir, USERPROFILE: dir,
      TMPDIR: join(dir, 'tmp'), XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state'), XDG_CACHE_HOME: join(dir, 'cache'),
      OPENCLAW_STATE_DIR: dir, OPENCLAW_CONFIG_PATH: join(dir, 'openclaw.json'), OPENCLAW_HOME: dir,
      OPENCLAW_BUNDLED_PLUGINS_DIR: join(openClawRoot, 'dist', 'extensions'),
      AWS_SHARED_CREDENTIALS_FILE: join(dir, 'aws-credentials'), AWS_CONFIG_FILE: join(dir, 'aws-config'), AWS_EC2_METADATA_DISABLED: 'true',
      CLOUDSDK_CONFIG: join(dir, 'gcloud'), GOOGLE_APPLICATION_CREDENTIALS: join(dir, 'service-account.json'),
      ...connectionEnvironment,
    };
    for (const folder of ['tmp', 'config', 'state', 'cache', 'gcloud']) await mkdir(join(dir, folder), { recursive: true, mode: 0o700 });
    // tsx/esm, not --experimental-transform-types: Node refuses to strip types under node_modules, which is where a packaged install lives.
    // ESM hooks only: tsx's CommonJS hook breaks OpenClaw's plugin loading (ERR_PACKAGE_PATH_NOT_EXPORTED for import-only packages).
    const compiled = import.meta.url.endsWith('.js');
    const child = fork(new URL(compiled ? './worker.js' : './worker.ts', import.meta.url), [], { execArgv: compiled ? ['--enable-source-maps', '--disable-warning=ExperimentalWarning'] : ['--import', import.meta.resolve('tsx/esm'), '--disable-warning=ExperimentalWarning'], env: environment, cwd: dir, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
    const childExit = Promise.withResolvers<void>();
    let wake = Promise.withResolvers<void>();
    const queue: Exclude<WorkerMessage, { type: 'response_progress' }>[] = [];
    let exited = false;
    let stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { stderrTail = (stderrTail + chunk).slice(-4096); });
    const onMessage = (raw: unknown) => {
      const parsed = workerMessageSchema.safeParse(raw);
      // Milestones do not go through event backpressure or change the host's idle timer.
      if (!parsed.success) { child.kill('SIGKILL'); exited = true; }
      else if (parsed.data.type === 'response_progress') { diagnostics?.onProgress(parsed.data.progress); return; }
      else if (queue.length >= 8) { child.kill('SIGKILL'); exited = true; }
      else queue.push(parsed.data);
      wake.resolve();
    };
    const onExit = () => { exited = true; childExit.resolve(); wake.resolve(); };
    child.on('message', onMessage); child.once('exit', onExit); child.once('error', onExit);
    // The callback takes a send that fails because the worker is just ending (EPIPE); without it that is an uncaught error in Control.
    const cancel = () => { if (child.connected) child.send({ type: 'abort' }, () => {}); child.kill('SIGTERM'); wake.resolve(); };
    this.workers.set(connection.id, { child, exited: childExit.promise, cancel });
    authority.signal?.addEventListener('abort', cancel, { once: true });
    // A stream is bounded by silence, not length: a long reply of a large model can stream for well over five minutes, and the
    // fixed 5-minute limit stopped it mid-answer. Every message of the worker re-arms the timer (network.ts bounds silence at 300 s).
    let idled = false, unlockRefresh:(()=>Promise<void>)|undefined;
    const limit = operation === 'connect' ? 15 * 60_000 : operation === 'stream' ? this.streamIdleMs : 5 * 60_000;
    const idle = () => { idled = true; cancel(); };
    let timeout = setTimeout(idle, limit);
    const rearm = () => { if (operation !== 'stream') return; clearTimeout(timeout); timeout = setTimeout(idle, limit); };
    try {
      const claudeCodeVersion = operation === 'stream' && connection.providerId === 'anthropic' ? await this.claudeCodeVersion().catch(() => undefined) : undefined;
      const request: WorkerRequest = { operation, root: dir, connection, pluginId: provider.pluginId, pluginPaths: await this.paths(provider), modelId, context, options, ...(claudeCodeVersion ? { claudeCodeVersion } : {}), ...(probe ? { probe: true } : {}) };
      await assertAuthority(authority); child.send({ type: 'start', request });
      while (true) {
        await assertAuthority(authority);
        if (!queue.length) { if (exited) { if (idled) throw new ProviderServiceError('provider_timeout', `stream idle timeout after ${Math.round(limit / 1000)}s`); if (stderrTail.trim()) process.stderr.write(`[providers] worker for ${connection.providerId} stopped; stderr tail:\n${stderrTail}\n`); throw new ProviderServiceError('provider_worker_stopped', workerStoppedMessage(stderrTail)); } await wake.promise; wake = Promise.withResolvers<void>(); continue; }
        const message = queue.shift()!;
        rearm();
        if (message.type === 'error') throw new ProviderServiceError(message.code, message.message);
        if (message.type === 'result') return message.result;
        if (message.type === 'event') { if (message.event.type === 'error') diagnostics?.onError(message.event.error.errorMessage); yield message.event; await assertAuthority(authority); child.send({ type: 'next' }); continue; }
        let answer: unknown;
        if (message.method === 'effect') { await assertAuthority(authority); answer = true; }
        else if(message.method==='oauth-refresh-start'&&(operation==='discover'||operation==='stream')){
          if(unlockRefresh||!oauthOf(connection))throw new ProviderServiceError('provider_worker_protocol','Unexpected OAuth refresh');
          unlockRefresh=await this.lockRefresh(connection.id);
          await assertAuthority(authority);
          const latest=await this.read(connection.id),stored=oauthOf(latest);
          if(latest.status!=='configured'||latest.providerId!==connection.providerId||!stored)throw new ProviderServiceError('provider_connection_changed','Provider connection changed during refresh');
          answer=stored;
        }
        else if(message.method==='oauth-rotated' &&(operation==='discover'||operation==='stream')){
          const profile=connection.profiles.find(p=>p.credential.provider===connection.providerId)??connection.profiles[0];
          if(!unlockRefresh||profile?.credential.type!=='oauth')throw new ProviderServiceError('provider_worker_protocol','Unexpected OAuth rotation');
          const rotated=z.object({access:z.string().min(1),refresh:z.string().min(1),expires:z.number().finite()}).loose().parse(message.params);
          await assertAuthority(authority);
          profile.credential={...profile.credential,...rotated};
          await this.persist(connection,authority,generation);
          await unlockRefresh();unlockRefresh=undefined;
          answer=true;
        }
        else if (message.method === 'secret') {
          // The worker found a SecretRef credential; only a reference it read from this connection is resolved, and the value goes
          // straight back over IPC (never into the stored connection).
          const reference = z.object({ ref: z.string().max(4096) }).parse(message.params).ref;
          if (!secretReferenceKind(reference) || !allowedReferences.has(reference.trim())) throw new ProviderServiceError('provider_worker_protocol', 'The provider asked for a secret reference this connection does not hold');
          await assertAuthority(authority); answer = await this.resolveSecret(reference.trim()); await assertAuthority(authority);
        }
        else {
          if (!interaction) throw new ProviderServiceError('provider_interaction_required', 'Owner interaction is required for provider authentication');
          const params = promptParams.parse(message.params);
          if (['text', 'select', 'multiselect', 'confirm'].includes(message.method)) {
            answer = await interaction.ask({ id: String(message.id), type: message.method === 'text' ? params.sensitive ? 'password' : 'text' : z.enum(['select', 'multiselect', 'confirm']).parse(message.method), label: params.message ?? '', options: params.options, placeholder: params.placeholder });
            if (message.method === 'text' && secretReferenceKind(answer)) allowedReferences.add((answer as string).trim());
          } else {
            const type = z.enum(['notice', 'progress', 'deviceCode', 'openUrl']).parse(message.method);
            const notice: OwnerNotice = { type, title: params.title ?? params.label, message: params.message, url: params.url, code: params.code, expiresInMinutes: params.expiresInMinutes, stopped: params.stopped };
            await interaction.notify(notice);
          }
          await assertAuthority(authority);
        }
        if (message.id) child.send({ type: 'answer', id: message.id, value: answer });
      }
    } finally {
      clearTimeout(timeout); authority.signal?.removeEventListener('abort', cancel);
      await this.stopWorker(connection.id);
      this.workers.delete(connection.id);
      await unlockRefresh?.().catch(()=>undefined);
      child.removeListener('message', onMessage);
    }
  }
  private async result(operation: WorkerRequest['operation'], row: StoredConnection, authority: Authority, interaction?: OwnerInteraction): Promise<WorkerResult> {
    const stream = this.run(operation, row, authority, interaction);
    let next = await stream.next();
    while (!next.done) next = await stream.next();
    return next.value;
  }
  async authMethods(providerId: string, authority: Authority): Promise<ProviderInventoryEntry['authMethods']> {
    const row: StoredConnection = { id: randomUUID(), providerId, label: providerId, methodId: '', status: 'configured', verification: 'unverified', createdAt: new Date().toISOString(), environment: {}, profiles: [], config: {} };
    return (await this.result('methods', row, authority)).methods ?? [];
  }
  async connect(input: ConnectionInput, interaction: OwnerInteraction, authority: Authority): Promise<ConnectionInfo> {
    await assertAuthority(authority); const provider = await this.provider(providerIdSchema.parse(input.providerId));
    const id = input.connectionId ? connectionIdSchema.parse(input.connectionId) : randomUUID();
    const release = await this.acquire(id);
    const generation = (this.generations.get(id) ?? 0) + 1; this.generations.set(id, generation);
    authority = this.connectionAuthority(id, generation, authority);
    try {
      const env = z.record(z.string(), z.string().max(65536)).parse(input.environment ?? {});
      const cloudEnvironment = provider.id.startsWith('amazon-bedrock') ? [...setupEnvironment].filter(key => key.startsWith('AWS_'))
        : ['google', 'google-vertex', 'anthropic-vertex'].includes(provider.id) ? [...setupEnvironment].filter(key => !key.startsWith('AWS_') && !key.startsWith('AZURE_'))
        : provider.id === 'microsoft-foundry' ? [...setupEnvironment].filter(key => key.startsWith('AZURE_')) : [];
      const allowed = new Set([...provider.envVars, ...cloudEnvironment]);
      for (const key of Object.keys(env)) if (!allowed.has(key) || /(?:_FILE|_PATH|_DIR|_HOME)$/.test(key) || ['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_CONFIG', 'AWS_PROFILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'].includes(key)) throw new ProviderServiceError('provider_environment_invalid', 'Only inline selected-provider credential and setup fields are permitted; external credential files are not imported');
      const config = input.providerConfig;
      if (input.methodId === 'configured-credential' && (!['bailian-token-plan', 'llmman', 'custom'].includes(provider.id) || !config || typeof config.apiKey !== 'string' || !config.apiKey.trim() || !config.api)) throw new ProviderServiceError('provider_credentials_required', 'This route requires an explicit endpoint, API family and inline API key');
      if (config) {
        for (const key of Object.keys(config)) if (!['api', 'baseUrl', 'models', 'headers', 'auth', 'authHeader', 'apiKey'].includes(key)) throw new ProviderServiceError('provider_config_invalid', 'Unsupported provider connection setting');
        if (config.apiKey !== undefined && typeof config.apiKey !== 'string') throw new ProviderServiceError('provider_config_invalid', 'Connection credentials must be inline owner inputs, not external secret references');
        if (input.methodId === 'no-auth' && config.apiKey) throw new ProviderServiceError('provider_config_invalid', 'A no-auth connection cannot contain an API key');
        const url = new URL(config.baseUrl);
        if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new ProviderServiceError('provider_config_invalid', 'Provider endpoint must be an HTTP(S) URL without credentials');
      }
      let previous: StoredConnection | undefined;
      try { previous = await this.read(id); } catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error; }
      const routeIdentity = { providerId: provider.id, methodId: input.methodId, baseUrl: config?.baseUrl, api: config?.api };
      if (previous?.routeIdentity && JSON.stringify(previous.routeIdentity) !== JSON.stringify(routeIdentity)) throw new ProviderServiceError('provider_route_changed', 'Use a new connection ID when changing provider, billing method or endpoint');
      if (input.methodId === 'no-auth' && !['ollama', 'lmstudio', 'vllm', 'sglang', 'litellm', 'copilot-proxy', 'llama-cpp', 'llmman', 'ds4', 'custom'].includes(provider.id)) throw new ProviderServiceError('provider_auth_required', 'This provider does not support an explicit local no-auth connection');
      if (input.methodId === 'aws-credentials' && !provider.id.startsWith('amazon-bedrock')) throw new ProviderServiceError('provider_auth_method_unavailable', 'AWS credentials only belong to Bedrock providers');
      if (input.methodId === 'service-account' && !['google-vertex', 'anthropic-vertex'].includes(provider.id)) throw new ProviderServiceError('provider_auth_method_unavailable', 'Service accounts only belong to Google Cloud providers');
      if (input.methodId === 'aws-credentials' && (!env.AWS_REGION && !env.AWS_DEFAULT_REGION || !env.AWS_BEARER_TOKEN_BEDROCK && (!env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY))) throw new ProviderServiceError('provider_credentials_required', 'AWS region and an explicit access-key pair or Bedrock bearer token are required');
      const row: StoredConnection = { id, providerId: provider.id, label: input.label?.trim() || provider.label, methodId: input.methodId, status: 'configured', verification: 'unverified', createdAt: new Date().toISOString(), environment: env, profiles: [], config: { models: config ? { providers: { [provider.id]: config } } : undefined } };
      row.routeIdentity = routeIdentity;
      row.privateOrigins = input.allowPrivateNetwork && config ? [new URL(config.baseUrl).origin] : [];
      const dir = this.directory(id); await mkdir(dir, { recursive: true, mode: 0o700 });
      if (input.serviceAccount) {
        const account = z.object({ type: z.enum(['service_account', 'authorized_user']), project_id: z.string().optional(), client_email: z.string().optional(), private_key: z.string().optional(), private_key_id: z.string().optional(), client_id: z.string().optional(), client_secret: z.string().optional(), refresh_token: z.string().optional(), token_uri: z.literal('https://oauth2.googleapis.com/token').optional(), auth_uri: z.literal('https://accounts.google.com/o/oauth2/auth').optional(), auth_provider_x509_cert_url: z.literal('https://www.googleapis.com/oauth2/v1/certs').optional(), client_x509_cert_url: z.string().optional(), universe_domain: z.literal('googleapis.com').optional(), quota_project_id: z.string().optional() }).strict().parse(input.serviceAccount);
        await assertAuthority(authority); await writeFile(join(dir, 'service-account.json'), JSON.stringify(account), { mode: 0o600 });
      }
      if (input.methodId === 'service-account' && !input.serviceAccount) throw new ProviderServiceError('provider_credentials_required', 'Explicit Google service-account or ADC credentials are required');
      await rm(join(dir, USAGE_FILE), { force: true });
      const connected = await this.result('connect', row, authority, interaction);
      connected.connection.models = sanitizeModels(connected.models, provider.id).models.map(publicModel);
      await this.persist(connected.connection, authority, generation);
      return publicInfo(connected.connection);
    } finally { release(); }
  }
  async importCredential(input: unknown, authority: Authority, claudeOAuth?: { identity?: ClaudeOAuthIdentity; replace: boolean }): Promise<ConnectionInfo> {
    await assertAuthority(authority);
    const value = parseCredentialImport(input), provider = await this.provider(value.providerId);
    const id = value.connectionId ?? randomUUID();
    // Revocation happens before waiting for an in-flight stream's lock.
    const generation = (this.generations.get(id) ?? 0) + 1; this.generations.set(id, generation);
    await this.stopWorker(id);
    const release = await this.acquire(id);
    authority = this.connectionAuthority(id, generation, authority);
    try {
      let previous: StoredConnection | undefined;
      try { previous = await this.read(id); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (previous && previous.providerId !== provider.id) throw new ProviderServiceError('provider_auth_identity_mismatch', 'Import cannot change an existing connection provider');
      if (claudeOAuth?.replace) {
        if (!previous) throw new ProviderServiceError('provider_not_found', 'Provider connection not found');
        assertClaudeOAuthReconnect(publicInfo(previous), claudeOAuth.identity);
      }
      const methodId = `import-${value.credential.type}`;
      const endpoint = value.localEndpoint ?? previous?.routeIdentity?.baseUrl;
      const routeIdentity = { providerId: provider.id, methodId, baseUrl: endpoint };
      // A Claude subscription token may be upgraded to a full sign-in in place: both bill the same subscription, and the sign-in is what exposes the plan.
      const claudeUpgrade = provider.id === 'anthropic' && methodId === 'import-oauth' && ['setup-token', 'import-token'].includes(previous?.routeIdentity?.methodId ?? '');
      if (previous?.routeIdentity && !claudeUpgrade && JSON.stringify(previous.routeIdentity) !== JSON.stringify(routeIdentity)) throw new ProviderServiceError('provider_route_changed', 'Use a new connection when changing credential type or endpoint');
      const sameClaudeOrg = sameClaudeOAuthIdentity(storedClaudeOAuthIdentity(previous && publicInfo(previous)), claudeOAuth?.identity);
      const usage = sameClaudeOrg ? previous?.account?.usage : undefined;
      const row: StoredConnection = { id, providerId: provider.id, label: value.label ?? previous?.label ?? provider.label, methodId,
        status: 'configured', verification: 'unverified', createdAt: previous?.createdAt ?? new Date().toISOString(),
        environment: {}, profiles: [{ profileId: value.profileId, credential: value.credential }],
        config: endpoint ? { models: { providers: { [provider.id]: { baseUrl: endpoint, models: [] } } } } : {}, routeIdentity,
        privateOrigins: value.allowPrivateNetwork === undefined ? previous?.privateOrigins ?? [] : value.allowPrivateNetwork && endpoint ? [new URL(endpoint).origin] : [],
        ...(claudeOAuth?.identity ? { claudeOAuthIdentity: claudeOAuth.identity } : {}),
        ...(usage ? { account: { state: 'ok', checkedAt: usage.checkedAt, usage } } : {}) };
      // A matching browser sign-in can keep its quota snapshot; no other import inherits it.
      if (!sameClaudeOrg) await rm(join(this.directory(id), USAGE_FILE), { force: true });
      const result = await this.result('connect', row, authority);
      result.connection.models = sanitizeModels(result.models, provider.id).models.map(publicModel);
      await this.persist(result.connection, authority, generation);
      return publicInfo(result.connection);
    } finally { release(); }
  }
  /** Records which account a stored Claude token belongs to. Costs no inference; other providers keep what their credential already says. */
  async inspectAccount(id: string, authority: Authority): Promise<ConnectionInfo> {
    const release = await this.acquire(id);
    const generation = this.generations.get(id) ?? 0;
    authority = this.connectionAuthority(id, generation, authority);
    try {
      const row = await this.read(id); if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
      const account = row.providerId === 'anthropic' && row.profiles[0] ? await inspectClaudeAccount(row.profiles[0].credential, authority.signal) : undefined;
      if (account) { row.account = account; await this.persist(row, authority, generation); }
      return publicInfo(row);
    } finally { release(); }
  }
  /**
   * Reads the subscription quota windows of a stored Claude sign-in (its quota endpoint, else a one-token request) or ChatGPT
   * sign-in (no inference) and records them next to the connection.
   *
   * Valid credentials are read without the connection lock, so busy streams do not delay quota reads. An expired Claude
   * OAuth credential must take that lock before rotating its refresh token, and re-read the connection under the lock.
   * A reading normally only reads the stored credential and writes `usage.json` (merged by `read`), which no stream rewrites. Callers that
   * ask while a reading runs share it; each stops waiting at its own signal while the reading finishes and is kept.
   */
  async checkUsage(id: string, modelId: string | undefined, authority: Authority): Promise<ConnectionInfo> {
    await assertAuthority(authority);
    connectionIdSchema.parse(id);
    let pending = this.usageReads.get(id);
    if (!pending) {
      pending = this.readUsage(id, modelId).finally(() => this.usageReads.delete(id));
      pending.catch(() => undefined);
      this.usageReads.set(id, pending);
    }
    const signal = authority.signal;
    if (!signal) return pending;
    signal.throwIfAborted();
    const stopped = Promise.withResolvers<never>();
    const onAbort = () => stopped.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try { return await Promise.race([pending, stopped.promise]); } finally { signal.removeEventListener('abort', onAbort); }
  }
  private readonly usageReads = new Map<string, Promise<ConnectionInfo>>();
  private async readUsage(id: string, modelId: string | undefined): Promise<ConnectionInfo> {
    const generation = this.generations.get(id) ?? 0;
    let row = await this.read(id); if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
    const initial = row.profiles[0]?.credential;
    if (row.providerId === 'anthropic' && initial?.type === 'oauth' && initial.expires <= Date.now()) {
      // Do not rotate concurrently with a stream, and do not queue an unattended refresh indefinitely.
      const waiting = this.acquire(id);
      let timer: ReturnType<typeof setTimeout>;
      const release = await Promise.race([waiting, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 10_000); })]);
      clearTimeout(timer!);
      if (!release) {
        void waiting.then(unlock => unlock());
        throw new ProviderServiceError('provider_quota_unavailable', 'The connection is busy; try refreshing quota again');
      }
      try {
        if (this.closed || (this.generations.get(id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during this operation');
        const unlock=await this.lockRefresh(id);
        try{
        row = await this.read(id);
        if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
        const current = row.profiles[0]?.credential;
        if (row.providerId === 'anthropic' && current?.type === 'oauth' && current.expires <= Date.now()) {
          // Once sent, rotation must finish and persist even if the runtime is closing.
          const done = Promise.withResolvers<void>();
          this.quotaRotations.add(done.promise);
          try {
            try{
              const refreshed = await refreshAnthropicCredential(current);
              row.profiles[0]!.credential = refreshed;
              await this.persist(row, { assertCurrent: () => {} }, generation);
            }catch(error){
              const latest=await this.afterRefreshRejection(row,error);
              if(!latest)throw error;
              row=latest;
              const next=oauthOf(row)!;
              if(next.expires<=Date.now())throw new ProviderServiceError('provider_error','A concurrent sign-in refresh is still pending');
            }
          } finally { this.quotaRotations.delete(done.promise); done.resolve(); }
        }
        }finally{await unlock().catch(()=>undefined);}
      } finally { release(); }
    }
    const credential = row.profiles[0]?.credential;
    let usage;
    if (row.providerId === 'anthropic' && credential && (credential.type === 'oauth' || modelId)) {
      usage = await fetchClaudeOAuthUsage(credential).catch(error => { if (error instanceof ProviderServiceError) throw error; return undefined; });
      if (!usage && modelId) usage = await fetchClaudeUsage(credential, modelId, undefined, { timeoutMs: 15_000, userAgent: `claude-cli/${effectiveClaudeCodeVersion(await this.claudeCodeVersion().catch(() => undefined))}` });
    }
    else if (row.providerId === 'openai' && credential?.type === 'oauth') usage = await fetchCodexUsage(credential);
    else throw new ProviderServiceError('provider_quota_unavailable', 'Quota can only be read from a stored Claude sign-in or token, or a ChatGPT sign-in');
    if (!usage) throw new ProviderServiceError('provider_quota_unavailable', 'The provider did not report quota windows for this connection');
    // Reset passes ride along with the quota reading (reset-passes.ts): one more GET that changes nothing and never fails the reading.
    if (credential && row.providerId === 'anthropic') usage.resetPasses = await fetchClaudeResetPasses(credential);
    else if (credential && row.providerId === 'openai') usage.resetPasses = await fetchCodexResetPasses(credential, undefined, { ...(usage.resetPasses?.total !== undefined ? { summary: usage.resetPasses.total } : {}) });
    if (this.closed || (this.generations.get(id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during this operation');
    const dir = this.directory(id), temp = join(dir, `usage.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify({ checkedAt: usage.checkedAt, usage }), { mode: 0o600, flag: 'wx' });
      if (this.closed || (this.generations.get(id) ?? 0) !== generation) throw new ProviderServiceError('provider_connection_changed', 'Provider connection changed during this operation');
      await rename(temp, join(dir, USAGE_FILE));
    } finally { await rm(temp, { force: true }); }
    // A successful reading proves the token works now, so it replaces an older rejected or expired state.
    row.account = { ...row.account, state: 'ok', checkedAt: usage.checkedAt, usage };
    return publicInfo(row);
  }
  /**
   * Spends one reset pass of a stored Claude or ChatGPT sign-in (reset-passes.ts): one POST, never retried here. `requestId` is the
   * provider's idempotency key; the caller (Control's reset-passes.ts) keeps it per pass and records the attempt before calling.
   * Like a quota reading it takes no connection lock: it only reads the stored sign-in.
   */
  async useResetPass(id: string, input: { passId: string; requestId: string }, authority: Authority): Promise<ResetPassUse> {
    await assertAuthority(authority);
    connectionIdSchema.parse(id);
    const row = await this.read(id); if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
    const credential = row.profiles[0]?.credential;
    if (!credential || credential.type !== 'oauth' || (row.providerId !== 'anthropic' && row.providerId !== 'openai')) throw new ProviderServiceError('provider_quota_unavailable', 'Reset passes can only be used on a stored Claude or ChatGPT sign-in');
    await assertAuthority(authority);
    if (row.providerId === 'openai') return redeemCodexResetPass(credential, input, authority.signal);
    // Claude's call names the organization of the sign-in: the one the model list answered with, asked now when never recorded.
    const organizationId = row.account?.organizationId ?? (await inspectClaudeAccount(credential, authority.signal))?.organizationId;
    if (!organizationId) return { outcome: 'unavailable', consumed: 'no', reason: 'no_organization' };
    return redeemClaudeResetPass(credential, { organizationId, ...input }, authority.signal);
  }
  async renameConnection(id: string, label: string, authority: Authority): Promise<ConnectionInfo> {
    const release = await this.acquire(id);
    const generation = this.generations.get(id) ?? 0;
    authority = this.connectionAuthority(id, generation, authority);
    try {
      const row = await this.read(id); row.label = label;
      await this.persist(row, authority, generation);
      return publicInfo(row);
    } finally { release(); }
  }
  async discover(id: string, authority: Authority): Promise<Model[]> {
    const release = await this.acquire(id);
    const generation = this.generations.get(id) ?? 0;
    authority = this.connectionAuthority(id, generation, authority);
    try {
      const row = await this.read(id); if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
      const result = await this.result('discover', row, authority).catch(async error=>{
        const latest=await this.afterRefreshRejection(row,error,authority.signal);
        if(!latest)throw error;
        return this.result('discover',latest,authority);
      });
      result.connection.models = sanitizeModels(result.models, row.providerId).models.map(publicModel);
      await this.persist(result.connection, authority, generation);
      return result.connection.models;
    } finally { release(); }
  }
  async *stream(id: string, modelId: string, context: Context, options: StreamRequestOptions, authority: Authority): AsyncIterable<AssistantMessageEvent> {
    const release = await this.acquire(id);
    const generation = this.generations.get(id) ?? 0;
    authority = this.connectionAuthority(id, generation, authority);
    try {
      const row = await this.read(id); if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
      const reason = isGatedModel(modelId) ? codexAstraReason(row, await this.models(id), modelId) : undefined;
      if (reason) throw new ProviderServiceError('model_unavailable', reason);
      let progress: ResponseProgress | undefined, reported = false, started=false;
      // A real request of a gated model on a sign-in is proof either way: an answer confirms, the provider's "not available on this account" refuses.
      const gated = isGatedModel(modelId);
      let outcome: 'confirmed' | 'refused' | undefined;
      const report = (type: string, classifiedStatus?: number) => {
        if (row.providerId !== 'anthropic' || reported || authority.signal?.aborted) return;
        reported = true;
        try {
          const shape = streamRequestShape(context, modelId, options);
          process.stderr.write(`[providers] anthropic_stream_failure ${JSON.stringify({ ...shape, ...progress, phase: progress?.phase ?? 'before_request', type, classifiedStatus })}\n`);
        } catch { /* diagnostics must not mask the original outcome */ }
      };
      let result: WorkerResult;
      try {
        const events=this.run('stream', row, authority, undefined, modelId, context, options, row.providerId === 'anthropic' ? {
          onProgress: value => { progress = value; },
          onError: message => { const failure = parseProviderFailure(message); report(failure.type, failure.status); },
        } : undefined);
        try{
          for(let item=await events.next();;item=await events.next()){
            if(item.done){result=item.value;break;}
            started=true;if(gated)outcome=modelAccessOutcome(item.value)??outcome;yield item.value;
          }
        }finally{await events.return(undefined as never);}
      } catch (error) {
        const latest=!started&&await this.afterRefreshRejection(row,error,authority.signal);
        if(latest){
          result=yield* this.run('stream',latest,authority,undefined,modelId,context,options);
          await this.persist(result.connection,authority,generation);
          return;
        }
        const code = error instanceof ProviderServiceError ? error.code : undefined;
        report(code === 'provider_timeout' ? 'timeout' : code === 'provider_worker_stopped' ? 'worker_stopped' : 'runtime_error');
        throw error;
      }
      if (outcome) recordModelAccessResult(result.connection, modelId, outcome);
      await this.persist(result.connection, authority, generation);
    } finally { release(); }
  }
  /**
   * The owner's check of a gated model (GPT-6.3 Astra) on one ChatGPT sign-in: one minimal request through the connection's own
   * route (never an API key). A confirmation or the provider's "not available on this account" answer is stored; a quota,
   * network or sign-in error is returned and changes nothing. It never runs by itself: the caller is a button, a command or an explicit pick.
   */
  async checkModelAccess(id: string, modelId: string, authority: Authority): Promise<ModelAccessCheck> {
    const release = await this.acquire(id);
    const generation = this.generations.get(id) ?? 0;
    authority = this.connectionAuthority(id, generation, authority);
    try {
      const row = await this.read(id);
      const gated = gatedModel(modelId);
      if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', 'Provider connection is disconnected');
      if (!gated || !isChatGPT(row)) throw new ProviderServiceError('model_access_not_applicable', 'Only a ChatGPT sign-in has to confirm this model');
      await assertAuthority(authority);
      const current = storedModelAccess(row,gated.id);
      if (current.state === 'refused' || current.state === 'confirmed') return {modelId:gated.id,state:current.state,...current.at ? {at:current.at} : {}};
      let outcome: 'confirmed' | 'refused' | undefined;
      let result: WorkerResult | undefined;
      try {
        const context: Context = { messages: [{ role: 'user', content: 'Reply OK.', timestamp: Date.now() }] };
        const events = this.run('stream', row, authority, undefined, gated.id, context, { maxTokens: 16 }, undefined, true);
        for (let item = await events.next(); ; item = await events.next()) {
          if (item.done) { result = item.value; break; }
          outcome = modelAccessOutcome(item.value) ?? outcome;
        }
      } catch (error) {
        if (error instanceof ProviderServiceError && error.code === 'provider_connection_changed') throw error;
        await assertAuthority(authority);
      }
      if (!result || !outcome) return {modelId:gated.id,state:'unchanged'};
      const base = result.connection;
      if (outcome === 'confirmed' && result.models) {
        // Preserve the usable Codex metadata even if this is the first request after importing a sign-in.
        base.models = [...(base.models??[]).filter(model => model.id !== gated.id), ...result.models.filter(model => model.id === gated.id)];
      }
      recordModelAccessResult(base, gated.id, outcome);
      await this.persist(base, authority, generation);
      return {modelId:gated.id,state:outcome,at:base.modelAccess![gated.id]!.at};
    } finally { release(); }
  }
  /** The stored connection with its secret, for a sealed clone to another installation. Control-internal: never returned by a route in the clear. */
  async portable(id: string): Promise<PortableConnection> {
    const row = await this.read(id);
    if (row.status !== 'configured') throw new ProviderServiceError('provider_not_connected', '끊긴 연결은 옮길 수 없습니다');
    let account: unknown = null;
    if (row.methodId === 'service-account') {
      const file = await open(join(this.directory(id), 'service-account.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      try { account = JSON.parse(await file.readFile('utf8')); } finally { await file.close(); }
    }
    return toPortable(row, account);
  }
  /**
   * Stores a connection that `portable` gave on another installation, as it was there (no login, no provider request). One that is here
   * already (its id, or the same account) is kept untouched; an id another connection uses gets a new one.
   */
  async restorePortable(input: unknown, authority: Authority): Promise<{ id: string; created: boolean }> {
    const value = parsePortable(input);
    await this.provider(value.providerId);
    const identity = portableIdentity(value);
    let id = value.id;
    for (const known of await this.connections()) {
      if (known.id === value.id) { if (known.providerId === value.providerId) return { id: known.id, created: false }; id = randomUUID(); }
      const here = await this.portable(known.id).catch(() => undefined);
      if (here && portableIdentity(here) === identity) return { id: known.id, created: false };
    }
    const release = await this.acquire(id);
    try {
      const generation = this.generations.get(id) ?? 0, dir = this.directory(id);
      if (value.serviceAccount) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, 'service-account.json'), JSON.stringify(value.serviceAccount), { mode: 0o600 });
      }
      await this.persist(fromPortable(value, id), this.connectionAuthority(id, generation, authority), generation);
      return { id, created: true };
    } finally { release(); }
  }
  async disconnect(id: string, authority: Authority): Promise<void> {
    await assertAuthority(authority);
    const generation = (this.generations.get(id) ?? 0) + 1; this.generations.set(id, generation);
    await this.stopWorker(id);
    const release = await this.acquire(id);
    try {
      let row: StoredConnection;
      try { row = await this.read(id); } catch (error) {
        if (!(error instanceof ProviderServiceError && error.code === 'provider_connection_unreadable')) throw error;
        // A connection whose file cannot be read can still be disconnected: the file is kept aside (never deleted), the
        // connection's other files (credentials) go, and the id is free for a new sign-in.
        await assertAuthority(authority);
        const dir = this.directory(id), kept = `connection.unreadable-${Date.now()}.json`;
        await rename(join(dir, 'connection.json'), join(dir, kept));
        for (const entry of await readdir(dir)) if (entry !== kept && !entry.startsWith('connection.unreadable-')) await rm(join(dir, entry), { recursive: true, force: true });
        return;
      }
      row.status = 'disconnected'; delete row.modelAccess; delete row.codexAstraConfirmed; row.environment = {}; row.profiles = []; row.config = {};
      await assertAuthority(authority);
      const dir = this.directory(id);
      for (const entry of await readdir(dir)) if (entry !== 'connection.json') await rm(join(dir, entry), { recursive: true, force: true });
      await this.persist(row, authority, generation);
    } finally { release(); }
  }
  async close(): Promise<void> {
    this.closed = true;
    // Refresh tokens rotate; let already-sent quota rotations save before invalidating generations.
    await Promise.all([...this.quotaRotations]);
    for (const id of this.generations.keys()) this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    await Promise.all([...this.workers.keys()].map(id => this.stopWorker(id)));
    await Promise.all([...this.locks.values()]);
    await Promise.allSettled([...this.usageReads.values()]);
  }
}
