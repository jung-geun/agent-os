import { RateLimitFacts } from '@agent-os/contracts/rate-limit';
import type { ProviderFailure } from './provider-errors.ts';

/*
 * The facts of a refused request (HTTP 429, 529), read where the response arrives (network.ts). Only allowlisted header names with
 * short plain values, numbers and codes from fixed places of the body leave this file: a body may echo the request.
 *
 * Published names (read 2026-12-26):
 *  - https://platform.claude.com/docs/en/api/rate-limits — `retry-after`, `anthropic-ratelimit-*`, `anthropic-priority-*`, `error.details.error_code`
 *  - https://code.claude.com/docs/en/errors — a plan's own limit carries `anthropic-ratelimit-unified-*` headers, a short throttle does not; `x-should-retry`
 */
export const rateLimitStatuses: ReadonlySet<number> = new Set([429, 529]);
/** How much of a refusal's body is read. */
export const rateLimitBodyLimit = 16 * 1024;
const headerNames = /^(?:retry-after(?:-ms)?|x-should-retry|anthropic-(?:ratelimit|priority|fast)-[a-z0-9_-]{1,50}|x-ratelimit-(?:limit|remaining|reset)[a-z0-9-]{0,30}|x-codex-(?:primary|secondary)-[a-z0-9-]{1,40}|x-codex-active-limit)$/;
const headerValue = /^[\w.,:+% -]{1,64}$/;
const code = /^[A-Za-z][A-Za-z_]{2,59}$/;
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const token = (value: unknown) => typeof value === 'string' && code.test(value) ? value : undefined;
const finite = (value: unknown) => { const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN; return Number.isFinite(number) && number >= 0 ? number : undefined; };

/** `retry-after-ms`, or `retry-after` in seconds or as an HTTP date, in ms. */
export function retryAfterMs(headers: Headers, now: number): number | undefined {
  const exact = finite(headers.get('retry-after-ms'));
  if (exact !== undefined) return Math.ceil(exact);
  const raw = headers.get('retry-after'), seconds = finite(raw);
  if (seconds !== undefined) return Math.ceil(seconds * 1000);
  const date = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** The parts of an error body that are codes, times or periods. The message itself is only reduced to one of three words. */
function bodyFacts(text: string, now: number): Partial<RateLimitFacts> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return {}; }
  const root = record(Array.isArray(parsed) ? parsed[0] : parsed), error = record(root?.error) ?? root;
  if (!error) return {};
  const details = Array.isArray(error.details) ? error.details.map(record).filter(item => !!item) : [];
  const errorCode = token(record(error.details)?.error_code) ?? token(details.map(item => item.reason).find(token)) ?? token(error.code) ?? token(error.status);
  const errorType = token(error.type);
  const at = finite(error.resets_at), within = finite(error.resets_in_seconds);
  const delay = details.map(item => typeof item.retryDelay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(item.retryDelay)?.[1] : undefined).find(Boolean);
  const quotas = details.flatMap(item => Array.isArray(item.violations) ? item.violations.map(value => String(record(value)?.quotaId ?? '')) : []);
  const said = typeof error.message === 'string' ? error.message : '';
  const hint = /\bteam(?:'s|’s)?\b[^.]{0,40}\b(?:limit|budget|usage)|shared (?:budget|limit)/i.test(said) ? 'team' as const
    : /spend(?:ing)? limit|api usage (?:limits|threshold)|usage credits|credit balance|out of credits/i.test(said) ? 'spend' as const
    : /per[- ]minute|requests? per|too many requests|concurren|temporarily limiting|try again in \d/i.test(said) ? 'throttle' as const : undefined;
  return {
    ...errorCode ? { errorCode } : {}, ...errorType ? { errorType } : {},
    ...at !== undefined ? { resetsAt: Math.round(at * 1000) } : within !== undefined ? { resetsAt: Math.round(now + within * 1000) } : {},
    ...delay ? { retryAfterMs: Math.ceil(Number(delay) * 1000) } : {},
    // A day outlasts a minute: when both are named, waiting a minute does not help.
    ...quotas.some(id => /PerDay/i.test(id)) ? { period: 'day' as const } : quotas.some(id => /PerMinute/i.test(id)) ? { period: 'minute' as const } : {},
    ...hint ? { hint } : {},
  };
}

/** The facts of one refused response; without `body` what its headers say. */
export function readRateLimitFacts(status: number, headers: Headers, body?: string, now = Date.now()): RateLimitFacts {
  const kept: Record<string, string> = {};
  for (const [name, value] of headers) if (Object.keys(kept).length < 40 && headerNames.test(name) && headerValue.test(value.trim())) kept[name] = value.trim();
  const retry = retryAfterMs(headers, now), should = headers.get('x-should-retry'), said = body ? bodyFacts(body, now) : {};
  return clean({ at: now, status, headersSeen: true, headers: kept, ...said, ...retry !== undefined ? { retryAfterMs: retry } : {},
    ...should === 'true' || should === 'false' ? { shouldRetry: should === 'true' } : {} });
}
function clean(facts: RateLimitFacts): RateLimitFacts {
  const parsed = RateLimitFacts.safeParse(facts);
  return parsed.success ? parsed.data : { at: facts.at, status: facts.status, headers: {}, headersSeen: facts.headersSeen };
}

/**
 * The facts of a failure that belong to it: what the response said (`seen`), or, when the refusal came inside a stream or a socket, what
 * the SDK's structured fields say. Undefined for any other failure.
 */
export function rateLimitFactsOf(failed: { errorMessage?: unknown; errorCode?: unknown; errorType?: unknown; errorBody?: unknown }, failure: ProviderFailure, seen: RateLimitFacts | undefined, now = Date.now()): RateLimitFacts | undefined {
  const refused = failure.type === 'rate_limit_error' || failure.type === 'overloaded_error' || failure.type === 'billing_error' && failure.status === 429;
  if (!refused) return undefined;
  if (seen && (failure.status === undefined || failure.status === seen.status)) return seen;
  const body = typeof failed.errorBody === 'string' ? bodyFacts(failed.errorBody.slice(0, rateLimitBodyLimit), now) : {};
  // The SDK appends the wait it read as a fixed suffix ("; Retry-After: 30 seconds").
  const suffix = typeof failed.errorMessage === 'string' ? /; Retry-After: (\d{1,8}) seconds$/.exec(failed.errorMessage.split('\n')[0]!)?.[1] : undefined;
  const own = token(failed.errorCode), type = token(failed.errorType);
  return clean({ at: now, status: failure.status ?? (failure.type === 'overloaded_error' ? 529 : 429), headers: {}, headersSeen: false,
    ...own ? { errorCode: own } : {}, ...type ? { errorType: type } : {}, ...body, ...suffix ? { retryAfterMs: Number(suffix) * 1000 } : {} });
}
