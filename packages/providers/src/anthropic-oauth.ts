import {refreshRejection} from './oauth-refresh-error.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ProviderServiceError, type ClaudeOAuthIdentity, type ConnectionInfo, type ConnectionAccount, type ConnectionPlan, type ConnectionUsage, type Credential, type UsageWindow } from './contracts.ts';

// Claude Code's public OAuth client, the same one pi-ai ships for "Claude Pro/Max" sign-in. The copy-code redirect makes the
// login work from any browser, including one on another machine than the one running AgentOS.
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const API_URL = 'https://api.anthropic.com';
const PROFILE_URL = `${API_URL}/api/oauth/profile`;
const REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';
export const ANTHROPIC_OAUTH_SCOPE = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';

export type OAuthCredential = Extract<Credential, { type: 'oauth' }>;
const oauthId = z.string().trim().min(1).max(256).optional().catch(undefined);
const tokenResponse = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive(), scope: z.string().optional(),
  account: z.object({ uuid: oauthId, email_address: z.string().optional() }).partial().optional(),
  organization: z.object({ uuid: oauthId, name: z.string().optional() }).partial().optional(),
});
const text = z.string().optional().catch(undefined);
const profileResponse = z.object({
  account: z.object({ uuid: oauthId, email: text, has_claude_max: z.boolean().optional().catch(undefined), has_claude_pro: z.boolean().optional().catch(undefined) }).partial().optional().catch(undefined),
  organization: z.object({ organization_type: text, rate_limit_tier: text }).partial().optional().catch(undefined),
});

const base64Url = (bytes: Buffer) => bytes.toString('base64url');
const reauthentication = () => new ProviderServiceError('provider_reauthentication_required', 'The Claude sign-in expired or was revoked; sign in again');

export interface AnthropicLoginStart { url: string; verifier: string; state: string }
/** Builds the authorization URL. The state is independent of the PKCE verifier, so the URL never reveals the verifier. */
export function startAnthropicLogin(): AnthropicLoginStart {
  const verifier = base64Url(randomBytes(48)), state = base64Url(randomBytes(24));
  const params = new URLSearchParams({
    code: 'true', client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT_URI, scope: ANTHROPIC_OAUTH_SCOPE,
    code_challenge: base64Url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state,
  });
  return { url: `${AUTHORIZE_URL}?${params}`, verifier, state };
}

/** Accepts what Anthropic's page shows (`code#state`), a pasted redirect URL, or `code=…&state=…`. */
export function parseAnthropicCode(input: string): { code: string; state?: string } {
  const value = input.trim();
  const fail = () => new ProviderServiceError('provider_auth_input_invalid', 'Paste the full code Anthropic shows after you sign in');
  if (!value) throw fail();
  try {
    const url = new URL(value);
    const code = url.searchParams.get('code'); if (!code) throw fail();
    return { code, state: url.searchParams.get('state') ?? undefined };
  } catch (error) { if (error instanceof ProviderServiceError) throw error; }
  if (value.includes('code=')) {
    const params = new URLSearchParams(value), code = params.get('code'); if (!code) throw fail();
    return { code, state: params.get('state') ?? undefined };
  }
  const [code, state] = value.split('#', 2);
  if (!code) throw fail();
  return { code, state };
}

async function postToken(body: Record<string, string>, signal?: AbortSignal) {
  // Resolved per call: inside the provider worker `globalThis.fetch` is the guarded one.
  const response = await fetch(TOKEN_URL, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  // The response body can echo request details; it is never surfaced.
  if (!response.ok && body.grant_type === 'refresh_token') {
    const failure = await response.json().catch(() => undefined);
    const code = typeof failure?.error === 'string' ? failure.error : failure?.error?.code;
    if (refreshRejection({status:response.status,code})==='permanent') throw reauthentication();
    throw new ProviderServiceError('provider_error', 'Anthropic sign-in refresh failed temporarily; try again later');
  }
  if (response.status >= 400 && response.status < 500) throw reauthentication();
  if (!response.ok) throw new ProviderServiceError('provider_unavailable', 'Anthropic sign-in is unavailable right now; try again later');
  const parsed = tokenResponse.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new ProviderServiceError('provider_unavailable', 'Anthropic returned an unreadable sign-in response');
  return parsed.data;
}

export interface AnthropicTokens { access: string; refresh: string; expires: number; grantedScope?: string; accountId?: string; email?: string; organizationId?: string; organizationName?: string }
function tokens(data: z.infer<typeof tokenResponse>): AnthropicTokens {
  return { access: data.access_token, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000, grantedScope: data.scope, accountId: data.account?.uuid, email: data.account?.email_address, organizationId: data.organization?.uuid, organizationName: data.organization?.name };
}

export function sameClaudeOAuthIdentity(a: ClaudeOAuthIdentity | undefined, b: ClaudeOAuthIdentity | undefined): boolean {
  return !!a?.accountId && !!a.organizationId && !!b && a.accountId === b.accountId && a.organizationId === b.organizationId;
}

/** Older OAuth rows may have an organization from a successful model-list inspection. */
export function storedClaudeOAuthIdentity(connection: ConnectionInfo | undefined): ClaudeOAuthIdentity | undefined {
  if (connection?.providerId !== 'anthropic' || connection.methodId !== 'import-oauth') return undefined;
  if (connection.claudeOAuthIdentity) return connection.claudeOAuthIdentity;
  const accountId = connection.plan?.accountId, organizationId = connection.account?.organizationId;
  return accountId && organizationId ? { accountId, organizationId } : undefined;
}

/** Replacing an OAuth sign-in must never change which account and organization a pinned connection uses. */
export function assertClaudeOAuthReconnect(previous: ConnectionInfo, identity: ClaudeOAuthIdentity | undefined): void {
  // Shown to the owner as it is (web, CLI, TUI): no ids or tokens.
  const name = previous.plan?.organization?.replace(/\s+/g, ' ').trim().slice(0, 80);
  const belongs = name ? `이 연결의 조직은 "${name}"입니다. ` : '';
  const kept = '기존 연결은 바뀌지 않았습니다.';
  // Keep the existing explicit setup-token upgrade, not an automatic match. API keys still cannot change billing route.
  if (!['import-oauth', 'setup-token', 'import-token'].includes(previous.methodId))
    throw new ProviderServiceError('provider_route_changed', `이 연결은 Claude 로그인으로 바꿀 수 없습니다. Claude 구독은 새 연결로 추가하세요. ${kept}`);
  const stored = storedClaudeOAuthIdentity(previous);
  if (!identity || (previous.methodId === 'import-oauth' && !stored))
    throw new ProviderServiceError('provider_claude_identity_required', `이 연결과 같은 Claude 계정·조직인지 확인할 수 없어 다시 로그인하지 않았습니다. ${belongs}새 연결로 추가하고, Anthropic 로그인 화면에서 쓸 조직을 고르세요. ${kept}`);
  if (previous.methodId === 'import-oauth' && !sameClaudeOAuthIdentity(stored, identity))
    throw new ProviderServiceError('provider_claude_identity_mismatch', `이 연결과 다른 Claude 계정이나 조직으로 로그인했습니다. ${belongs}다시 로그인하면서 Anthropic 로그인 화면에서 그 조직을 고르거나, 방금 고른 조직은 새 연결로 추가하세요. ${kept}`);
}

export async function exchangeAnthropicCode(input: { code: string; state: string; verifier: string }, signal?: AbortSignal): Promise<AnthropicTokens> {
  return tokens(await postToken({ grant_type: 'authorization_code', client_id: CLIENT_ID, code: input.code, state: input.state, redirect_uri: REDIRECT_URI, code_verifier: input.verifier }, signal));
}

/** Refresh tokens rotate: the returned credential replaces the stored one, keeping every other field. */
export async function refreshAnthropicCredential(credential: OAuthCredential, signal?: AbortSignal): Promise<OAuthCredential> {
  const next = tokens(await postToken({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: credential.refresh }, signal));
  return { ...credential, access: next.access, refresh: next.refresh, expires: next.expires, ...(next.grantedScope ? { grantedScope: next.grantedScope } : {}) };
}

export interface AnthropicProfile { subscriptionType?: string; rateLimitTier?: string; accountId?: string; email?: string }
const known = ['max', 'pro', 'team', 'enterprise'];
/** What the account says it is. `subscriptionType` is `max`/`pro`/`team`/`enterprise`, or the unfamiliar organization type verbatim. */
export function readAnthropicProfile(body: unknown): AnthropicProfile {
  const parsed = profileResponse.safeParse(body);
  if (!parsed.success) return {};
  const { account, organization } = parsed.data;
  const organizationType = organization?.organization_type?.replace(/^claude_/, '').toLowerCase();
  const subscriptionType = organizationType || (account?.has_claude_max ? 'max' : account?.has_claude_pro ? 'pro' : undefined);
  return { subscriptionType, rateLimitTier: organization?.rate_limit_tier, accountId: account?.uuid, email: account?.email };
}

/** The plan comes from Anthropic's own profile for this token; a failed lookup leaves it unknown instead of guessing. */
export async function fetchAnthropicProfile(access: string, signal?: AbortSignal): Promise<AnthropicProfile | undefined> {
  try {
    const response = await fetch(PROFILE_URL, { headers: { authorization: `Bearer ${access}`, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
    return response.ok ? readAnthropicProfile(await response.json()) : undefined;
  } catch { return undefined; }
}

/**
 * Asks which organization a stored Claude token belongs to. The model list call costs nothing and answers with the organization id;
 * a token without `user:profile` (setup-token) cannot be asked for its plan, so this is all such a token can say about itself.
 */
export async function inspectClaudeAccount(credential: Credential, signal?: AbortSignal): Promise<ConnectionAccount | undefined> {
  const checkedAt = new Date().toISOString();
  if (credential.type === 'api_key') return undefined;
  if (credential.type === 'oauth' && credential.expires <= Date.now()) return { state: 'expired', checkedAt };
  try {
    const response = await fetch(`${API_URL}/v1/models?limit=1`, {
      headers: { authorization: `Bearer ${credential.type === 'token' ? credential.token : credential.access}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) return { state: 'rejected', checkedAt };
    const organizationId = response.headers.get('anthropic-organization-id') ?? undefined;
    return response.ok ? { state: 'ok', checkedAt, ...(organizationId ? { organizationId } : {}) } : { state: 'unreachable', checkedAt };
  } catch { return { state: 'unreachable', checkedAt }; }
}

const quotaWindow = (headers: Headers, name: '5h' | '7d'): UsageWindow | undefined => {
  const raw = headers.get(`anthropic-ratelimit-unified-${name}-utilization`);
  const used = raw === null || raw.trim() === '' ? NaN : Number(raw);
  const reset = Number(headers.get(`anthropic-ratelimit-unified-${name}-reset`));
  if (!Number.isFinite(used) || used < 0 || used > 1) return undefined;
  return { usedPercent: Math.round(used * 1000) / 10, ...(headers.get(`anthropic-ratelimit-unified-${name}-reset`) !== null && Number.isFinite(reset) ? { resetsAt: reset } : {}) };
};
/**
 * The quota endpoint a Claude sign-in reads its windows from without inference: `GET /api/oauth/usage`, the one Claude Code calls
 * for `/usage` (its 2.1.x binary names `/api/oauth/usage`) and the pinned OpenClaw reads (dist/provider-usage.fetch.claude:
 * `five_hour` / `seven_day` with `utilization` in percent and `resets_at` as an ISO time). It needs the `user:profile` scope, which a
 * setup-token lacks, so only a full sign-in (`oauth`) asks it.
 */
const OAUTH_USAGE_URL = `${API_URL}/api/oauth/usage`;
const oauthWindow = (value: unknown): UsageWindow | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const { utilization, resets_at: resetsAt } = value as { utilization?: unknown; resets_at?: unknown };
  const used = typeof utilization === 'number' ? utilization : typeof utilization === 'string' && utilization.trim() !== '' ? Number(utilization) : NaN;
  if (!Number.isFinite(used) || used < 0 || used > 100) return undefined;
  const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : typeof resetsAt === 'number' ? resetsAt * 1000 : NaN;
  return { usedPercent: Math.round(used * 10) / 10, ...(Number.isFinite(reset) ? { resetsAt: Math.floor(reset / 1000) } : {}) };
};
/** Reads the 5-hour and 7-day windows of a Claude sign-in from its quota endpoint; `undefined` when it cannot answer (then use `fetchClaudeUsage`). */
export async function fetchClaudeOAuthUsage(credential: Credential, signal?: AbortSignal, timeoutMs = 10_000): Promise<ConnectionUsage | undefined> {
  if (credential.type !== 'oauth' || credential.expires <= Date.now()) return undefined;
  const response = await fetch(OAUTH_USAGE_URL, {
    headers: { authorization: `Bearer ${credential.access}`, accept: 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 401) throw reauthentication();
  // 403 is a missing scope (an older sign-in without user:profile), not a refused token: the one-token reading still works then.
  if (!response.ok) return undefined;
  const body: unknown = await response.json().catch(() => undefined);
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  const fiveHour = oauthWindow(record.five_hour), sevenDay = oauthWindow(record.seven_day);
  if (!fiveHour && !sevenDay) return undefined;
  const status = (fiveHour?.usedPercent ?? 0) >= 100 || (sevenDay?.usedPercent ?? 0) >= 100 ? 'rejected' : 'allowed';
  return { checkedAt: new Date().toISOString(), ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), status };
}

/**
 * Reads the subscription quota windows a Claude token reports. No endpoint answers this for a setup-token, but every inference
 * response carries the 5-hour and 7-day utilization, so this sends the smallest possible request (one output token). It is bounded
 * by `timeoutMs` (a quota reading is worth little after 15 s) and says it is Claude Code (`userAgent`) like the model stream does,
 * since newer Claude models require a minimum Claude Code version.
 */
export async function fetchClaudeUsage(credential: Credential, modelId: string, signal?: AbortSignal, options: { timeoutMs?: number; userAgent?: string } = {}): Promise<ConnectionUsage | undefined> {
  if (credential.type === 'api_key' || credential.type === 'oauth' && credential.expires <= Date.now()) return undefined;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const response = await fetch(`${API_URL}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.type === 'token' ? credential.token : credential.access}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219', 'content-type': 'application/json', ...(options.userAgent ? { 'user-agent': options.userAgent } : {}) },
    body: JSON.stringify({ model: modelId, max_tokens: 1, system: [{ type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." }], messages: [{ role: 'user', content: '.' }] }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 401 || response.status === 403) throw reauthentication();
  const fiveHour = quotaWindow(response.headers, '5h'), sevenDay = quotaWindow(response.headers, '7d');
  if (!fiveHour && !sevenDay) return undefined;
  return { checkedAt: new Date().toISOString(), ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), ...(response.headers.get('anthropic-ratelimit-unified-status') ? { status: response.headers.get('anthropic-ratelimit-unified-status')! } : {}) };
}

const title = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
/** The plan a stored credential reports about itself. Never inferred from the connection's label. */
export function describePlan(providerId: string, credential: Credential | undefined): ConnectionPlan | undefined {
  if (!credential || credential.type === 'api_key') return undefined;
  if (providerId === 'anthropic') {
    if (credential.type === 'token') return { name: 'Claude 구독 토큰', known: false };
    const type = credential.subscriptionType?.toLowerCase();
    const multiplier = credential.rateLimitTier?.match(/(\d+)x/)?.[1];
    return { name: type ? `Claude ${known.includes(type) ? title(type) : type}` : 'Claude 구독', known: Boolean(type), ...(type && multiplier ? { detail: `${multiplier}x` } : {}), ...(credential.accountId ? { accountId: credential.accountId } : {}), ...(credential.email ? { email: credential.email } : {}), ...(credential.displayName ? { organization: credential.displayName } : {}) };
  }
  if (credential.type === 'oauth' && credential.chatgptPlanType) return { name: `ChatGPT ${title(credential.chatgptPlanType)}`, known: true, ...(credential.accountId ? { accountId: credential.accountId } : {}), ...(credential.email ? { email: credential.email } : {}) };
  return undefined;
}
