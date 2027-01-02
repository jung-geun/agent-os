import { z } from 'zod';
import { connectionIdSchema, ProviderServiceError, providerIdSchema, type StoredConnection } from './contracts.ts';

/*
 * One stored connection as it moves to another installation of the same owner (`agentos remote clone`, sealed on the way). An allow-list:
 * the provider's own route, the credential and the discovered models. Everything else of the OpenClaw config (plugins, load paths,
 * secret providers, commands) stays behind: on the other side it would be settings a foreign machine chose.
 */
const line = z.string().max(65536);
const scalar = z.union([line, z.number(), z.boolean()]);
/** Inline values only: a nested object could be an OpenClaw secret reference that runs a command. */
const extra = z.record(z.string().max(128), z.union([scalar, z.null(), z.record(z.string().max(128), scalar)]));
const credential = z.discriminatedUnion('type', [
  z.object({ type: z.literal('api_key'), provider: providerIdSchema, key: line.min(1) }).catchall(z.unknown()),
  z.object({ type: z.literal('token'), provider: providerIdSchema, token: line.min(1) }).catchall(z.unknown()),
  z.object({ type: z.literal('oauth'), provider: providerIdSchema, access: line, refresh: line }).catchall(z.unknown()),
]).refine(value => extra.safeParse(value).success, 'nested credential field');
const origin = z.string().max(2048).refine(value => { try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; } catch { return false; } });
const routeKeys = ['api', 'baseUrl', 'models', 'headers', 'auth', 'authHeader', 'apiKey'] as const;
const route = z.object({
  api: z.string().max(128).optional(), baseUrl: z.union([origin, z.literal('')]).optional(), models: z.array(z.record(z.string(), z.unknown())).max(5000).optional(),
  headers: z.record(z.string().max(256), line).optional(), auth: z.string().max(64).optional(), authHeader: z.boolean().optional(), apiKey: line.optional(),
}).strict();
/** As `connect` allows them: a variable that names a file, a folder or a loader option is never taken. */
const environment = z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).refine(name => !/(?:_FILE|_PATH|_DIR|_HOME|_OPTIONS|_PROFILE|_URI)$|^(?:NODE|LD|DYLD|npm|OPENCLAW|CLOUDSDK|GOOGLE_APPLICATION)_|^(?:PATH|HOME|TMPDIR|SHELL)$/.test(name)), line);
const serviceAccount = z.object({
  type: z.enum(['service_account', 'authorized_user']), project_id: line.optional(), client_email: line.optional(), private_key: line.optional(), private_key_id: line.optional(), client_id: line.optional(), client_secret: line.optional(), refresh_token: line.optional(),
  token_uri: z.literal('https://oauth2.googleapis.com/token').optional(), auth_uri: z.literal('https://accounts.google.com/o/oauth2/auth').optional(), auth_provider_x509_cert_url: z.literal('https://www.googleapis.com/oauth2/v1/certs').optional(),
  client_x509_cert_url: line.optional(), universe_domain: z.literal('googleapis.com').optional(), quota_project_id: line.optional(),
}).strict();
export const portableConnectionSchema = z.object({
  id: connectionIdSchema, providerId: providerIdSchema, label: z.string().min(1).max(200), methodId: z.string().min(1).max(256), createdAt: z.string().max(40),
  environment, route: route.nullable(), profiles: z.array(z.object({ profileId: z.string().min(1).max(256), credential }).strict()).max(20),
  models: z.array(z.record(z.string(), z.unknown())).max(5000), routeIdentity: z.object({ providerId: providerIdSchema, methodId: z.string().max(256), baseUrl: z.string().max(2048).optional(), api: z.string().max(128).optional() }).strict().nullable(),
  privateOrigins: z.array(origin).max(20), serviceAccount: serviceAccount.nullable(),
}).strict().refine(value => value.profiles.every(profile => profile.credential.provider === value.providerId || value.profiles.length === 1), 'credential of another provider');
export type PortableConnection = z.infer<typeof portableConnectionSchema>;

const refused = () => new ProviderServiceError('provider_not_portable', '이 연결에는 옮길 수 없는 설정이 있습니다. 이 컴퓨터에서 직접 연결하세요');
export function parsePortable(value: unknown): PortableConnection {
  const parsed = portableConnectionSchema.safeParse(value);
  // The parse issues could name what was in the credential: fixed words only.
  if (!parsed.success) throw refused();
  return parsed.data;
}
export function toPortable(row: StoredConnection, account: unknown): PortableConnection {
  const stored = row.config.models?.providers?.[row.providerId] as Record<string, unknown> | undefined;
  return parsePortable(JSON.parse(JSON.stringify({
    id: row.id, providerId: row.providerId, label: row.label, methodId: row.methodId, createdAt: row.createdAt, environment: row.environment,
    route: stored ? Object.fromEntries(routeKeys.filter(key => stored[key] !== undefined).map(key => [key, stored[key]])) : null,
    profiles: row.profiles.map(profile => ({ profileId: profile.profileId, credential: profile.credential })), models: row.models ?? [],
    routeIdentity: row.routeIdentity ?? null, privateOrigins: row.privateOrigins ?? [], serviceAccount: account ?? null,
  })));
}
export function fromPortable(value: PortableConnection, id: string): StoredConnection {
  return { id, providerId: value.providerId, label: value.label, methodId: value.methodId, status: 'configured', verification: 'unverified', createdAt: new Date().toISOString(), environment: value.environment,
    config: value.route ? { models: { providers: { [value.providerId]: value.route } } } : {}, profiles: value.profiles, models: value.models, privateOrigins: value.privateOrigins,
    ...(value.routeIdentity ? { routeIdentity: value.routeIdentity } : {}) } as unknown as StoredConnection;
}
/** What makes two stored connections the same account: provider, route and the secret itself. */
export const portableIdentity = (value: PortableConnection): string => JSON.stringify([value.providerId, value.methodId, value.route?.baseUrl ?? '', value.route?.apiKey ?? '', Object.entries(value.environment).sort(), value.serviceAccount,
  value.profiles.map(({ credential: item }) => [item.type, item.provider, item.type === 'api_key' ? item.key : item.type === 'token' ? item.token : item.refresh])]);
