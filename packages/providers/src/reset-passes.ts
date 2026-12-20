import { z } from 'zod';
import type { Credential } from './contracts.ts';

/*
 * Reset passes ("초기화권"): what a subscription holds to refill its usage limits before they reset by themselves, and the call that
 * spends one. Found in the vendors' own clients (docs/reset-passes.md has the evidence), not in public documentation:
 *
 *  Claude  ("limit resets", Claude Code `/limit-reset`, internal name `cedar_ember`; Claude Code 2.1.322 source)
 *    read  GET  https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1      (scope user:profile)
 *          → { cedar_ember: { eligible, ineligible_reason, at_limit, grants: [{ id, label, resets_left, ends_at, clears,
 *              paused, usable_now, use_requires_limit, type: session|weekly|full, unavailable_reason }], next_grant_id, cooldown_until } }
 *    use   POST https://api.anthropic.com/api/organizations/{organization uuid}/reset_rate_limits
 *          { program: "cedar_ember", grant_id, request_id } → { result: reset|already_used|not_limited|cooldown|ineligible|unavailable, … }
 *
 *  ChatGPT / Codex  ("usage limit resets", Codex CLI `/usage` → Redeem reset; codex-cli 0.167.0 backend-client rate_limit_resets.rs)
 *    read  GET  https://chatgpt.com/backend-api/wham/rate-limit-reset-credits
 *          → { available_count, credits: [{ id, status: available|redeeming|redeemed, reset_type, granted_at, expires_at, … }] }
 *          (GET /wham/usage also carries rate_limit_reset_credits: { available_count })
 *    use   POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume
 *          { redeem_request_id, credit_id } → outcome reset|nothing_to_reset|no_credit|already_redeemed
 *
 * Neither answer was seen from a live account, so every field is read defensively: an unfamiliar shape becomes `unknown`, never an
 * error and never a guess. Nothing here retries, and the spending calls are only ever made by `ProviderCatalogRuntime.useResetPass`.
 */

export type ResetPassKind = 'five_hour' | 'weekly' | 'full' | 'unknown';
/**
 * `ok` the provider answered (the list may be empty); `none` it answered without a reset block (not offered to this account);
 * `ineligible` it says the account cannot have resets; `no_scope` the sign-in lacks the scope to ask (a setup-token);
 * `unsupported` this kind of connection has no resets (or the endpoint is gone); `unknown` the answer could not be read.
 */
export type ResetPassSupport = 'ok' | 'none' | 'ineligible' | 'no_scope' | 'unsupported' | 'unknown';
export interface ResetPass {
  id: string;
  /** Which limits it refills: the 5-hour one, the weekly ones, or both ("full"). */
  kind: ResetPassKind;
  label?: string;
  /** Resets left on this pass. */
  count: number;
  /** ISO time after which it can no longer be used. */
  expiresAt?: string;
  /** The provider says it can (true) or cannot (false) be used right now; absent when it does not say. */
  usableNow?: boolean;
  /** Only usable while the account is at a limit. */
  requiresLimit?: boolean;
  clears?: string[];
  /** Why it cannot be used now, in the provider's word (`paused`, `needs_limit`, `cooldown`, `blocked_seven_day` …). */
  blockedBy?: string;
}
export interface ResetPassReading {
  checkedAt: string;
  support: ResetPassSupport;
  passes: ResetPass[];
  /** Resets available in total when the provider gives only a count (ChatGPT's usage answer). */
  total?: number;
  /** The pass the provider would use next (Claude `next_grant_id`). */
  next?: string;
  atLimit?: boolean;
  cooldownUntil?: string;
  reason?: string;
}
export type ResetPassOutcome = 'reset' | 'already_used' | 'not_needed' | 'cooldown' | 'ineligible' | 'unavailable' | 'rate_limited' | 'auth_error' | 'error';
export interface ResetPassUse {
  outcome: ResetPassOutcome;
  /** Whether this call spent a reset: `unknown` when the request may have reached the provider without a readable answer. */
  consumed: 'yes' | 'no' | 'unknown';
  reason?: string;
  left?: number;
  cleared?: string[];
  status?: number;
}
export interface ResetPassEndpoint { baseUrl?: string; timeoutMs?: number }

const ANTHROPIC_API = 'https://api.anthropic.com';
const CHATGPT_API = 'https://chatgpt.com/backend-api';
const clip = (value: string, max: number) => value.length > max ? value.slice(0, max) : value;
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown, max = 120): string | undefined => typeof value === 'string' && value.trim() ? clip(value.trim(), max) : undefined;
const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(999, Math.floor(value)) : undefined;
const names = (value: unknown): string[] | undefined => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0).slice(0, 20).map(item => clip(item, 60)) : undefined;
/** An ISO time from an ISO string or an epoch (seconds or milliseconds); undefined when it is neither. */
export function resetPassTime(value: unknown): string | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' && Number.isFinite(value) && value > 0 ? (value > 1e12 ? value : value * 1000) : NaN;
  return Number.isFinite(at) && at > 0 && at < 8.64e15 ? new Date(at).toISOString() : undefined;
}
const reading = (support: ResetPassSupport, extra: Partial<ResetPassReading> = {}): ResetPassReading => ({ checkedAt: new Date().toISOString(), support, passes: [], ...extra });

function claudeKind(type: unknown, clears: readonly string[] | undefined): ResetPassKind {
  if (type === 'session') return 'five_hour';
  if (type === 'weekly') return 'weekly';
  if (type === 'full') return 'full';
  if (!clears?.length) return 'unknown';
  const short = clears.includes('five_hour'), long = clears.some(name => name.startsWith('seven_day'));
  return short && long ? 'full' : short ? 'five_hour' : long ? 'weekly' : 'unknown';
}
/** Reads the reset block of Claude's usage answer. Never throws. */
export function readClaudeResetPasses(body: unknown): ResetPassReading {
  const root = record(body);
  if (!root) return reading('unknown', { reason: 'unreadable_answer' });
  if (root.cedar_ember === undefined || root.cedar_ember === null) return reading('none');
  const block = record(root.cedar_ember);
  if (!block) return reading('unknown', { reason: 'unreadable_block' });
  const passes: ResetPass[] = [];
  for (const item of Array.isArray(block.grants) ? block.grants.slice(0, 50) : []) {
    const grant = record(item), id = text(grant?.id, 80);
    if (!grant || !id) continue;
    const left = count(grant.resets_left) ?? count(grant.resets_left_total);
    if (left === undefined || left === 0) continue;
    const clears = names(grant.clears), paused = grant.paused === true, blocked = text(grant.unavailable_reason, 60);
    const usable = paused ? false : typeof grant.usable_now === 'boolean' ? grant.usable_now : undefined;
    const expiresAt = resetPassTime(grant.ends_at), label = text(grant.label, 200);
    passes.push({
      id, kind: claudeKind(grant.type, clears), count: left,
      ...(label ? { label } : {}), ...(expiresAt ? { expiresAt } : {}), ...(usable !== undefined ? { usableNow: usable } : {}),
      // Claude Code treats a missing use_requires_limit as true.
      requiresLimit: grant.use_requires_limit !== false,
      ...(clears?.length ? { clears } : {}), ...(paused ? { blockedBy: 'paused' } : blocked ? { blockedBy: blocked } : {}),
    });
  }
  const eligible = block.eligible, next = text(block.next_grant_id, 80), cooldownUntil = resetPassTime(block.cooldown_until), reason = text(block.ineligible_reason, 60);
  if (eligible === false && !passes.length) return reading('ineligible', reason ? { reason } : {});
  if (typeof eligible !== 'boolean' && !Array.isArray(block.grants)) return reading('unknown', { reason: 'unfamiliar_block' });
  return reading('ok', {
    passes, ...(next && passes.some(pass => pass.id === next) ? { next } : {}), ...(typeof block.at_limit === 'boolean' ? { atLimit: block.at_limit } : {}),
    ...(cooldownUntil ? { cooldownUntil } : {}),
  });
}

function codexKind(value: unknown): ResetPassKind {
  const name = typeof value === 'string' ? value.toLowerCase() : '';
  if (/full|all|both/.test(name)) return 'full';
  if (/five|5[_-]?h|primary|session|short/.test(name)) return 'five_hour';
  if (/week|seven|7[_-]?d|secondary|long/.test(name)) return 'weekly';
  return 'unknown';
}
/** The count ChatGPT's usage answer carries (`rate_limit_reset_credits.available_count`), or undefined. */
export function readCodexResetSummary(usageBody: unknown): number | undefined {
  return count(record(record(usageBody)?.rate_limit_reset_credits)?.available_count);
}
/** Reads ChatGPT's reset-credit list; `summary` is the count the usage answer gave, used when the list has no rows. Never throws. */
export function readCodexResetPasses(body: unknown, summary?: number): ResetPassReading {
  const root = record(body);
  const list = Array.isArray(body) ? body : root ? [root.credits, root.rate_limit_reset_credits, root.items, root.data, root.results].find(Array.isArray) as unknown[] | undefined : undefined;
  const total = count(root?.available_count) ?? count(root?.availableCount) ?? summary;
  if (!list) return total !== undefined ? reading('ok', { total }) : reading('unknown', { reason: 'unreadable_answer' });
  const passes: ResetPass[] = [];
  for (const item of list.slice(0, 50)) {
    const credit = record(item), id = text(credit?.id, 80) ?? text(credit?.credit_id, 80);
    if (!credit || !id) continue;
    const status = text(credit.status, 40)?.toLowerCase();
    if (status && status !== 'available') continue;
    const expiresAt = resetPassTime(credit.expires_at), label = text(credit.title, 200) ?? text(credit.label, 200);
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) continue;
    passes.push({ id, kind: codexKind(credit.reset_type), count: 1, ...(label ? { label } : {}), ...(expiresAt ? { expiresAt } : {}) });
  }
  return reading('ok', { passes, ...(total !== undefined && total !== passes.length ? { total } : {}) });
}

const bounded = (signal: AbortSignal | undefined, timeoutMs: number) => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
const hasScope = (granted: string | undefined, scope: string) => !granted || granted.split(/[\s,]+/).includes(scope);
const claudeHeaders = (access: string) => ({ authorization: `Bearer ${access}`, accept: 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' });
const codexHeaders = (credential: Extract<Credential, { type: 'oauth' }>) => ({ authorization: `Bearer ${credential.access}`, accept: 'application/json', ...(credential.accountId ? { 'ChatGPT-Account-Id': credential.accountId } : {}) });

/** The reset passes of a Claude sign-in. A GET that changes nothing; never throws (a failure is `unknown` with a reason). */
export async function fetchClaudeResetPasses(credential: Credential, signal?: AbortSignal, endpoint: ResetPassEndpoint = {}): Promise<ResetPassReading> {
  if (credential.type === 'api_key') return reading('unsupported');
  // A setup-token has no user:profile scope: the usage endpoint refuses it.
  if (credential.type !== 'oauth') return reading('no_scope');
  if (!hasScope(credential.grantedScope, 'user:profile')) return reading('no_scope');
  if (credential.expires <= Date.now()) return reading('unknown', { reason: 'token_expired' });
  try {
    const response = await fetch(`${endpoint.baseUrl ?? ANTHROPIC_API}/api/oauth/usage?cedar_ember=1&skip_spend=1`, { headers: claudeHeaders(credential.access), signal: bounded(signal, endpoint.timeoutMs ?? 8000) });
    if (response.status === 403) return reading('no_scope');
    if (response.status === 404) return reading('unsupported');
    if (!response.ok) return reading('unknown', { reason: `http_${response.status}` });
    return readClaudeResetPasses(await response.json().catch(() => undefined));
  } catch { return reading('unknown', { reason: 'unreachable' }); }
}

/** The reset credits of a ChatGPT sign-in. A GET that changes nothing; never throws. */
export async function fetchCodexResetPasses(credential: Credential, signal?: AbortSignal, endpoint: ResetPassEndpoint & { summary?: number } = {}): Promise<ResetPassReading> {
  if (credential.type !== 'oauth') return reading('unsupported');
  const fallback = (reason: string) => endpoint.summary !== undefined ? reading('ok', { total: endpoint.summary }) : reading('unknown', { reason });
  if (credential.expires <= Date.now()) return fallback('token_expired');
  try {
    const response = await fetch(`${endpoint.baseUrl ?? CHATGPT_API}/wham/rate-limit-reset-credits`, { headers: codexHeaders(credential), signal: bounded(signal, endpoint.timeoutMs ?? 8000) });
    if (response.status === 404) return endpoint.summary !== undefined ? reading('ok', { total: endpoint.summary }) : reading('unsupported');
    if (!response.ok) return fallback(`http_${response.status}`);
    const parsed = readCodexResetPasses(await response.json().catch(() => undefined), endpoint.summary);
    return parsed.support === 'ok' ? parsed : fallback(parsed.reason ?? 'unreadable_answer');
  } catch { return fallback('unreachable'); }
}

const use = (outcome: ResetPassOutcome, consumed: ResetPassUse['consumed'], extra: Partial<ResetPassUse> = {}): ResetPassUse => ({ outcome, consumed, ...extra });
/** A refusal the provider answered itself (4xx) spent nothing; a server error or a lost answer may have. */
const httpFailure = (status: number): ResetPassUse => status === 429 ? use('rate_limited', 'no', { status }) : status === 401 || status === 403 ? use('auth_error', 'no', { status })
  : status >= 400 && status < 500 ? use('unavailable', 'no', { status, reason: `http_${status}` }) : use('error', 'unknown', { status, reason: `http_${status}` });

export const claudeGrantId = /^[a-z0-9_-]{1,40}$/, resetRequestId = /^[A-Za-z0-9_-]{1,64}$/;
const organizationId = /^[0-9a-fA-F-]{8,64}$/;
const claudeResults = z.enum(['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unavailable']);
/**
 * Spends one Claude reset. One POST, no retry: `requestId` is the provider's idempotency key, so the caller sends the same id for
 * the same pass. Never throws.
 */
export async function redeemClaudeResetPass(credential: Credential, input: { organizationId: string; passId: string; requestId: string }, signal?: AbortSignal, endpoint: ResetPassEndpoint = {}): Promise<ResetPassUse> {
  if (credential.type !== 'oauth') return use('auth_error', 'no', { reason: 'not_a_sign_in' });
  if (credential.expires <= Date.now()) return use('auth_error', 'no', { reason: 'token_expired' });
  if (!claudeGrantId.test(input.passId) || !resetRequestId.test(input.requestId) || !organizationId.test(input.organizationId)) return use('unavailable', 'no', { reason: 'malformed_id' });
  let response: Response;
  try {
    response = await fetch(`${endpoint.baseUrl ?? ANTHROPIC_API}/api/organizations/${input.organizationId}/reset_rate_limits`, {
      method: 'POST', headers: { ...claudeHeaders(credential.access), 'content-type': 'application/json' },
      body: JSON.stringify({ program: 'cedar_ember', grant_id: input.passId, request_id: input.requestId }), signal: bounded(signal, endpoint.timeoutMs ?? 25_000),
    });
  } catch { return use('error', 'unknown', { reason: 'unreachable' }); }
  if (!response.ok) return httpFailure(response.status);
  const body = record(await response.json().catch(() => undefined)), result = claudeResults.safeParse(body?.result);
  if (!body || !result.success) return use('error', 'unknown', { reason: 'unreadable_answer', status: response.status });
  const reason = text(body.reason, 60), left = count(body.resets_left), cleared = names(body.cleared);
  const extra = { ...(reason ? { reason } : {}), ...(left !== undefined ? { left } : {}), ...(cleared?.length ? { cleared } : {}) };
  if (result.data === 'reset') return use('reset', 'yes', extra);
  return use(result.data === 'not_limited' ? 'not_needed' : result.data, 'no', extra);
}

const codexOutcomes: Record<string, [ResetPassOutcome, ResetPassUse['consumed']]> = {
  reset: ['reset', 'yes'], nothing_to_reset: ['not_needed', 'no'], nothingtoreset: ['not_needed', 'no'], no_credit: ['unavailable', 'no'], nocredit: ['unavailable', 'no'],
  already_redeemed: ['already_used', 'no'], alreadyredeemed: ['already_used', 'no'],
};
/** Spends one ChatGPT reset credit. One POST, no retry; `requestId` is the provider's `redeem_request_id`. Never throws. */
export async function redeemCodexResetPass(credential: Credential, input: { passId: string; requestId: string }, signal?: AbortSignal, endpoint: ResetPassEndpoint = {}): Promise<ResetPassUse> {
  if (credential.type !== 'oauth') return use('auth_error', 'no', { reason: 'not_a_sign_in' });
  if (credential.expires <= Date.now()) return use('auth_error', 'no', { reason: 'token_expired' });
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(input.passId) || !resetRequestId.test(input.requestId)) return use('unavailable', 'no', { reason: 'malformed_id' });
  let response: Response;
  try {
    response = await fetch(`${endpoint.baseUrl ?? CHATGPT_API}/wham/rate-limit-reset-credits/consume`, {
      method: 'POST', headers: { ...codexHeaders(credential), 'content-type': 'application/json' },
      body: JSON.stringify({ redeem_request_id: input.requestId, credit_id: input.passId }), signal: bounded(signal, endpoint.timeoutMs ?? 25_000),
    });
  } catch { return use('error', 'unknown', { reason: 'unreachable' }); }
  if (!response.ok) return httpFailure(response.status);
  const body = record(await response.json().catch(() => undefined));
  const named = [body?.outcome, body?.result, body?.status, body?.type].find((value): value is string => typeof value === 'string');
  const known = named ? codexOutcomes[named.toLowerCase()] : undefined;
  if (!body || !known) return use('error', 'unknown', { reason: 'unreadable_answer', status: response.status });
  const cleared = names(body.windows_reset);
  return use(known[0], known[1], cleared?.length ? { cleared } : {});
}
