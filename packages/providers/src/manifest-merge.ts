import { stat, readFile } from 'node:fs/promises';
import { manifestSchema, modelSchema, type Model } from './contracts.ts';
import { firstPartyManifests } from './catalog.ts';

/**
 * AgentOS keeps its own, newer model lists in the first-party manifests (provider-manifest-anthropic.json,
 * provider-manifest-openai.json, provider-manifest-google.json for Gemini API keys, provider-manifest-meta.json for the Meta
 * Model API / Muse models). A connection's models otherwise come from the pinned OpenClaw plugin's catalog, whose list is
 * frozen inside the plugin package; this module merges the manifest lists into that plugin list so new models appear (and can
 * be streamed) without a new plugin release, and existing stored connections pick them up at read time.
 *
 * Only the first-party manifests take part. The bundled third-party manifests describe providers whose live discovery is the
 * truth (local servers, routers); adding their static rows would list models a server does not have.
 */

/** Lifecycle marks a manifest row may carry. `deprecated` stays listed (still usable); retired rows are dropped. */
export type ModelLifecycle = { status?: string; replacedBy?: string };
export type ManifestModel = Model & ModelLifecycle;
export type ManifestSuppression = { provider: string; model: string; reason?: string; retirement?: { replacedBy?: string }; when?: { baseUrlHosts?: string[] } };
export type ManifestProviderCatalog = {
  providerId: string; api?: string; baseUrl?: string; headers?: Record<string, string>;
  /** Raw manifest rows (lifecycle fields kept); transport fields only when the manifest names them. */
  models: Record<string, unknown>[];
  suppressions: ManifestSuppression[];
};
export type InheritedTransport = { api?: string; baseUrl?: string; headers?: Record<string, string> };

const RETIRED = new Set(['retired', 'removed', 'withdrawn']);
/** Fields a newer manifest row overrides on a plugin row of the same route. Transport (api, baseUrl, headers) and compat stay the plugin's. */
const ROUTE_METADATA = ['name', 'cost', 'contextWindow', 'contextTokens', 'maxTokens', 'reasoning', 'input', 'mediaInput', 'thinkingLevelMap', 'defaultThinkingLevel'] as const;
/** Reasoning-effort keys of `compat` that are model metadata, not transport. */
const EFFORT_COMPAT = ['supportsReasoningEffort', 'supportedReasoningEfforts'] as const;
const TRANSPORT = new Set(['api', 'baseUrl', 'headers', 'provider', 'authHeader']);
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function record(value: unknown): Record<string, unknown> | undefined { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function text(value: unknown): string | undefined { return typeof value === 'string' && value ? value : undefined; }
function host(url: string | undefined): string | undefined { try { return url ? new URL(url).hostname.toLowerCase() : undefined; } catch { return undefined; } }
function stringHeaders(value: unknown): Record<string, string> | undefined {
  const row = record(value); if (!row) return undefined;
  const entries = Object.entries(row).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function isRetired(row: Record<string, unknown>): boolean { return RETIRED.has(String(row.status ?? '').toLowerCase()) || row.retired === true; }
function suppressed(suppressions: readonly ManifestSuppression[], providerId: string, modelId: string, baseUrl: string | undefined): boolean {
  const id = modelId.toLowerCase(), target = host(baseUrl);
  return suppressions.some(rule => rule.provider === providerId && rule.model.toLowerCase() === id
    && (!rule.when?.baseUrlHosts?.length || (target !== undefined && rule.when.baseUrlHosts.some(h => h.toLowerCase() === target))));
}

function parseSuppressions(value: unknown): ManifestSuppression[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const row = record(item); const provider = text(row?.provider), model = text(row?.model);
    if (!row || !provider || !model) return [];
    const when = record(row.when), hosts = Array.isArray(when?.baseUrlHosts) ? when.baseUrlHosts.filter((h): h is string => typeof h === 'string') : undefined;
    const retirement = record(row.retirement);
    return [{ provider, model, reason: text(row.reason), ...(retirement ? { retirement: { replacedBy: text(retirement.replacedBy) } } : {}), ...(hosts ? { when: { baseUrlHosts: hosts } } : {}) }];
  });
}

/** Provider catalogs of the first-party manifests, by provider id. Pure; exported for tests and fixtures. */
export function catalogsFromManifests(manifests: readonly unknown[]): Map<string, ManifestProviderCatalog> {
  const out = new Map<string, ManifestProviderCatalog>();
  for (const raw of manifests) {
    // A manifest that does not parse is left out; the other manifests still merge.
    const parsed = manifestSchema.safeParse(raw);
    if (!parsed.success) continue;
    const manifest = parsed.data;
    const catalog = record(manifest.modelCatalog);
    const suppressions = parseSuppressions(catalog?.suppressions);
    for (const [providerId, value] of Object.entries(record(catalog?.providers) ?? {})) {
      const provider = record(value); if (!provider || !Array.isArray(provider.models)) continue;
      const rows = provider.models.map(record).filter((row): row is Record<string, unknown> => !!row && typeof row.id === 'string' && !!row.id);
      const known = out.get(providerId);
      if (known) {
        const ids = new Set(known.models.map(row => row.id));
        known.models.push(...rows.filter(row => !ids.has(row.id)));
        known.suppressions.push(...suppressions.filter(rule => rule.provider === providerId));
        continue;
      }
      out.set(providerId, { providerId, api: text(provider.api), baseUrl: text(provider.baseUrl), headers: stringHeaders(provider.headers), models: rows, suppressions: suppressions.filter(rule => rule.provider === providerId) });
    }
  }
  return out;
}

let cached: { key: string; catalogs: Map<string, ManifestProviderCatalog> } | undefined;
/** First-party manifest catalogs, re-read only when a manifest file changes (mtime/size), so read-time merging stays cheap. */
export async function firstPartyCatalogs(): Promise<Map<string, ManifestProviderCatalog>> {
  const files = firstPartyManifests.map(id => new URL(`./provider-manifest-${id}.json`, import.meta.url));
  const key = (await Promise.all(files.map(file => stat(file).then(s => `${s.mtimeMs}:${s.size}`, () => 'missing')))).join('|');
  if (cached?.key === key) return cached.catalogs;
  // A manifest file that is missing or not JSON is left out; the others still merge.
  const catalogs = catalogsFromManifests((await Promise.all(files.map(async file => { try { return JSON.parse(await readFile(file, 'utf8')) as unknown; } catch { return undefined; } }))).filter(value => value !== undefined));
  cached = { key, catalogs };
  return catalogs;
}
export async function manifestCatalogFor(providerId: string): Promise<ManifestProviderCatalog | undefined> {
  return (await firstPartyCatalogs()).get(providerId);
}

function overlay(model: Model, row: Record<string, unknown>, catalog: ManifestProviderCatalog): Model {
  const next: Record<string, unknown> = { ...model };
  // The manifest describes the route at its own base URL. Capacity and price of another route (a ChatGPT-account Codex
  // route next to the API manifest) stay the plugin's; identity and lifecycle apply everywhere.
  const manifestHost = host(text(row.baseUrl) ?? catalog.baseUrl);
  const sameRoute = manifestHost === undefined || manifestHost === host(model.baseUrl);
  for (const key of sameRoute ? ROUTE_METADATA : ['name'] as const) if (row[key] !== undefined) next[key] = row[key];
  for (const key of ['status', 'replacedBy'] as const) { if (row[key] !== undefined) next[key] = row[key]; else delete next[key]; }
  const manifestCompat = record(row.compat);
  if (sameRoute && manifestCompat) {
    const efforts = Object.fromEntries(EFFORT_COMPAT.filter(key => manifestCompat[key] !== undefined).map(key => [key, manifestCompat[key]]));
    if (Object.keys(efforts).length) next.compat = { ...record(model.compat), ...efforts };
  }
  const parsed = modelSchema.safeParse(next);
  return parsed.success ? parsed.data : model;
}

function addition(row: Record<string, unknown>, providerId: string, catalog: ManifestProviderCatalog, transport: InheritedTransport, sibling: Model | undefined): Model | undefined {
  const metadata = Object.fromEntries(Object.entries(row).filter(([key]) => !TRANSPORT.has(key)));
  const headers = transport.headers ?? sibling?.headers ?? catalog.headers;
  const candidate = {
    ...metadata,
    name: text(row.name) ?? String(row.id),
    cost: record(row.cost) ? row.cost : ZERO_COST,
    provider: providerId,
    // A new model rides the connection's own route: the plugin's provider config, else a sibling plugin model, else the manifest.
    api: transport.api ?? sibling?.api ?? text(row.api) ?? catalog.api,
    baseUrl: transport.baseUrl ?? sibling?.baseUrl ?? text(row.baseUrl) ?? catalog.baseUrl,
    ...(headers && Object.keys(headers).length ? { headers } : {}),
  };
  const parsed = modelSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Plugin (or stored) models of one connection merged with the manifest rows of its provider:
 * - a manifest model the plugin lacks is added, inheriting the connection's transport;
 * - a model in both keeps the plugin's transport (api, baseUrl, headers, compat) and takes the manifest's metadata;
 * - a retired manifest model, and a model suppressed for this route (manifest `suppressions`), is dropped;
 * - a deprecated one stays, marked with `status`/`replacedBy`.
 * Order: plugin rows first, then additions in manifest order (presentation order is `compareModels`' job).
 */
export function mergeManifestModels(input: { providerId: string; models: readonly Model[]; catalog: ManifestProviderCatalog | undefined; transport?: InheritedTransport }): Model[] {
  const { providerId, catalog } = input;
  if (!catalog) return [...input.models];
  const rows = new Map(catalog.models.map(row => [String(row.id), row]));
  const out: Model[] = [];
  const seen = new Set<string>();
  for (const model of input.models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    const row = rows.get(model.id);
    if (row && isRetired(row)) continue;
    if (suppressed(catalog.suppressions, providerId, model.id, model.baseUrl)) continue;
    out.push(row ? overlay(model, row, catalog) : model);
  }
  const transport = input.transport ?? {};
  const sibling = input.models.find(model => !transport.api || model.api === transport.api) ?? input.models[0];
  for (const [id, row] of rows) {
    if (seen.has(id) || isRetired(row)) continue;
    const model = addition(row, providerId, catalog, transport, sibling);
    if (!model || suppressed(catalog.suppressions, providerId, id, model.baseUrl)) continue;
    seen.add(id);
    out.push(model);
  }
  return out;
}
