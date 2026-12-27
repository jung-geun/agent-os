/**
 * Safe classification of a failed model request.
 *
 * Provider error bodies and SDK messages may echo request details (prompt fragments, headers, URLs with keys), so they never
 * cross the worker boundary. What crosses is a classification built only from fixed words: the HTTP status, an allowlisted
 * error type, and a short reason assembled from templates and numbers that matched known patterns. The worker sends it as the
 * assistant error's `errorMessage` (`<type> (<status>): <reason>`, see formatProviderFailure; `errorCode` stays the failover
 * category of error-category.ts); the host reads it back with parseProviderFailure, shows it in Korean (providerFailureText) and
 * keeps the AgentOS code (`provider_overloaded`, …) in the run's events and the usage records.
 */
import { ollamaErrorReason, ollamaReasonKo } from './ollama-errors.ts';
export const providerErrorTypes = ['overloaded_error', 'rate_limit_error', 'api_error', 'invalid_request_error', 'request_too_large',
  'authentication_error', 'permission_error', 'not_found_error', 'billing_error', 'timeout', 'network', 'aborted', 'refusal', 'sensitive', 'retention_required', 'thinking_bound', 'unknown'] as const;
export type ProviderErrorType = typeof providerErrorTypes[number];
/** The AgentOS error code of each type (run `error_code`, usage records, the statistics' 오류 tab). */
export const providerErrorCodes: Record<ProviderErrorType, string> = {
  overloaded_error: 'provider_overloaded', rate_limit_error: 'provider_rate_limited', api_error: 'provider_server_error',
  invalid_request_error: 'provider_invalid_request', request_too_large: 'provider_request_too_large',
  authentication_error: 'provider_auth', permission_error: 'provider_auth', not_found_error: 'provider_not_found',
  billing_error: 'provider_billing', timeout: 'provider_timeout', network: 'provider_network', aborted: 'provider_aborted', refusal: 'provider_refusal', sensitive: 'provider_sensitive', retention_required: 'provider_retention_required', thinking_bound: 'provider_thinking_bound', unknown: 'provider_error',
};
export const providerErrorCodeLabels: Record<string, string> = {
  provider_overloaded: '공급자 과부하', provider_rate_limited: '사용량·속도 제한', provider_server_error: '공급자 서버 오류',
  provider_invalid_request: '잘못된 요청', provider_request_too_large: '요청이 너무 큼', provider_auth: '인증·권한',
  provider_not_found: '모델 없음', provider_billing: '결제·크레딧', provider_timeout: '응답 시간 초과', provider_network: '네트워크',
  provider_aborted: '중단됨', provider_refusal: '안전 정책에 따른 거부', provider_sensitive: '민감 콘텐츠로 중단', provider_retention_required: '데이터 보존 필요', provider_thinking_bound: '이전 사고 블록 불일치', provider_error: '기타 공급자 오류',
};
export interface ProviderFailure { type: ProviderErrorType; status?: number; code: string; reason: string }

const knownTypes = new Set<string>(providerErrorTypes);
const anthropicTypes: Record<string, ProviderErrorType> = { timeout_error: 'timeout' };
for (const type of providerErrorTypes) anthropicTypes[type] = type;
const byStatus: Record<number, ProviderErrorType> = {
  400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error',
  408: 'timeout', 413: 'request_too_large', 422: 'invalid_request_error', 429: 'rate_limit_error', 500: 'api_error', 502: 'api_error',
  503: 'api_error', 504: 'timeout', 529: 'overloaded_error',
};
const networkCodes = ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_CONNECT_TIMEOUT'];
const defaultReasons: Record<ProviderErrorType, string> = {
  overloaded_error: 'overloaded', rate_limit_error: 'rate limited', api_error: 'provider internal error', invalid_request_error: 'invalid request',
  request_too_large: 'request too large', authentication_error: 'authentication failed', permission_error: 'permission denied',
  not_found_error: 'model or endpoint not found', billing_error: 'billing problem', timeout: 'request timed out', network: 'connection failed',
  aborted: 'request cancelled', refusal: 'provider declined to complete the response', sensitive: 'provider stopped for sensitive content', retention_required: 'organization or workspace must enable data retention', thinking_bound: 'thinking block is bound to another conversation', unknown: 'provider returned an error',
};
const text = (value: unknown) => typeof value === 'string' ? value.slice(0, 16_384) : '';
const int = (value: string | undefined) => value === undefined ? undefined : Number.parseInt(value.replace(/[,_]/g, ''), 10);

/**
 * Error codes providers put in their error bodies, allowlisted: only these exact tokens are ever taken from a provider's text.
 * Best first: a specific reason (Gemini `API_KEY_INVALID` in `details[].reason`, OpenAI `invalid_api_key` in `code`) wins over the
 * generic gRPC status beside it (`INVALID_ARGUMENT`) and over the generic error type (OpenAI sends `invalid_request_error` for a bad key).
 * `reason` is fixed English (it travels in the worker's `errorMessage`), `ko` the Korean the owner sees.
 * Sources: Gemini https://ai.google.dev/gemini-api/docs/troubleshooting, OpenAI https://platform.openai.com/docs/guides/error-codes,
 * Anthropic https://docs.anthropic.com/en/api/errors.
 */
export const providerReasonCodes: readonly { code: string; type: ProviderErrorType; reason: string; ko: string; bare: boolean }[] = [
  { code: 'API_KEY_INVALID', type: 'authentication_error', reason: 'API key invalid', ko: 'API 키가 올바르지 않습니다', bare: true },
  { code: 'API_KEY_EXPIRED', type: 'authentication_error', reason: 'API key expired', ko: 'API 키가 만료되었습니다', bare: true },
  { code: 'API_KEY_SERVICE_BLOCKED', type: 'permission_error', reason: 'API key not allowed for this API', ko: 'API 키에 이 API 사용 권한이 없습니다(키 제한 설정 확인)', bare: true },
  { code: 'SERVICE_DISABLED', type: 'permission_error', reason: 'API disabled for this project', ko: '이 프로젝트에서 API가 사용 설정되어 있지 않습니다', bare: true },
  { code: 'invalid_api_key', type: 'authentication_error', reason: 'API key invalid', ko: 'API 키가 올바르지 않습니다', bare: true },
  { code: 'insufficient_quota', type: 'billing_error', reason: 'insufficient quota', ko: '크레딧·쿼터가 부족합니다', bare: true },
  // Anthropic's 429 for a reached spend cap (platform.claude.com/docs/en/api/rate-limits): no retry works until access resumes.
  { code: 'enforced_spend_limit_reached', type: 'billing_error', reason: 'spend limit reached', ko: '월 지출 한도에 도달했습니다', bare: true },
  { code: 'model_not_found', type: 'not_found_error', reason: 'model not found', ko: '이 계정에서 모델을 찾을 수 없습니다', bare: true },
  // The account's plan does not include the model (a ChatGPT/Codex subscription asked for a model above its plan): one model's
  // fault, not the request's, so the connection keeps working and failover moves to the next model (provider-health `faultOf`).
  { code: 'model_not_available', type: 'not_found_error', reason: 'model not available on this account', ko: '이 계정(구독 플랜)에서 쓸 수 없는 모델입니다', bare: true },
  { code: 'model_not_supported', type: 'not_found_error', reason: 'model not available on this account', ko: '이 계정(구독 플랜)에서 쓸 수 없는 모델입니다', bare: true },
  { code: 'unsupported_model', type: 'not_found_error', reason: 'model not available on this account', ko: '이 계정(구독 플랜)에서 쓸 수 없는 모델입니다', bare: true },
  { code: 'unsupported_country_region_territory', type: 'permission_error', reason: 'region not supported', ko: '지원하지 않는 지역에서 보낸 요청입니다', bare: true },
  { code: 'UNAUTHENTICATED', type: 'authentication_error', reason: 'unauthenticated', ko: '인증 정보가 없거나 올바르지 않습니다', bare: true },
  { code: 'PERMISSION_DENIED', type: 'permission_error', reason: 'permission denied', ko: '권한이 없습니다', bare: true },
  { code: 'RESOURCE_EXHAUSTED', type: 'rate_limit_error', reason: 'quota or rate limit exhausted', ko: '사용량 한도(쿼터)를 넘었습니다', bare: true },
  { code: 'FAILED_PRECONDITION', type: 'invalid_request_error', reason: 'failed precondition', ko: '이 계정·지역에서 쓸 수 없는 요청입니다(무료 등급 지역 제한이나 결제 설정 확인)', bare: false },
  { code: 'NOT_FOUND', type: 'not_found_error', reason: 'model or endpoint not found', ko: '모델이나 엔드포인트를 찾을 수 없습니다', bare: false },
  { code: 'DEADLINE_EXCEEDED', type: 'timeout', reason: 'request timed out', ko: '응답 시간이 초과되었습니다', bare: false },
  { code: 'UNAVAILABLE', type: 'api_error', reason: 'service unavailable', ko: '서비스를 일시적으로 쓸 수 없습니다', bare: false },
  { code: 'INTERNAL', type: 'api_error', reason: 'provider internal error', ko: '공급자 내부 오류입니다', bare: false },
  { code: 'INVALID_ARGUMENT', type: 'invalid_request_error', reason: 'invalid argument', ko: '요청 값이 올바르지 않습니다', bare: false },
];
const reasonByCode = new Map(providerReasonCodes.map(row => [row.code, row]));
/**
 * The provider's own error code in an error text (JSON body, SDK message), when it is one of `providerReasonCodes`, best first.
 * Distinctive codes are found anywhere; generic gRPC statuses (`NOT_FOUND`, `INTERNAL` …) only as a JSON "status"/"reason"/"code" value.
 */
export function providerReasonCode(all: string): string | undefined {
  const found = new Set<string>();
  for (const match of all.matchAll(/"(?:status|reason|code)"\s*:\s*"([A-Za-z_]{3,60})"/g)) if (reasonByCode.has(match[1]!)) found.add(match[1]!);
  for (const row of providerReasonCodes) if (row.bare && new RegExp(`(?:^|[^A-Za-z_])${row.code}(?:$|[^A-Za-z_])`).test(all)) found.add(row.code);
  return providerReasonCodes.find(row => found.has(row.code))?.code;
}
/** The Korean phrase of an allowlisted provider code, or undefined. */
export const providerReasonText = (code: string | undefined) => code ? reasonByCode.get(code)?.ko : undefined;

export type AnthropicSafetyStop = 'refusal' | 'sensitive';
const refusalCategories = new Set(['cyber', 'bio', 'frontier_llm', 'cryptanalysis']);
const refusalCategory = (value: unknown) => typeof value === 'string' && refusalCategories.has(value) ? value : undefined;
export interface AnthropicStop { type: AnthropicSafetyStop; category?: string | undefined }
export function anthropicSafetyFailure({ type, category }: AnthropicStop): ProviderFailure {
  const label = type === 'refusal' ? refusalCategory(category) : undefined;
  return { type, code: providerErrorCodes[type], reason: defaultReasons[type] + (label ? ` (${label})` : '') };
}

/** Classifies an assistant error (pi-ai projection: errorMessage, errorCode, errorType, errorBody, stopReason). */
export function classifyProviderError(input: { errorMessage?: unknown; errorCode?: unknown; errorType?: unknown; errorBody?: unknown; stopReason?: unknown }): ProviderFailure {
  const message = text(input.errorMessage), body = text(input.errorBody), code = text(input.errorCode).slice(0, 256), declared = text(input.errorType).slice(0, 256);
  const all = [message, body, declared, code].join('\n');
  // Status: an HTTP status code the projection put first ("529: …", "429 {…}") or as the error code.
  const statusText = /^\d{3}$/.test(code) ? code : /^(\d{3})\b/.exec(message)?.[1] ?? /"status"\s*:\s*(\d{3})\b/.exec(all)?.[1];
  const parsed = statusText ? Number(statusText) : undefined;
  const status = parsed !== undefined && parsed >= 400 && parsed <= 599 ? parsed : undefined;
  let type: ProviderErrorType | undefined;
  if (input.stopReason === 'aborted') type = 'aborted';
  // The provider's own code: a distinctive one (Gemini API_KEY_INVALID, OpenAI invalid_api_key) decides the type over a generic one.
  const providerCode = providerReasonCode(all), coded = providerCode ? reasonByCode.get(providerCode) : undefined;
  if (!type && coded?.bare) type = coded.type;
  type ??= anthropicTypes[declared];
  // Anthropic reports a depleted API balance as a generic HTTP 400, not as a billing error.
  if ((!type || type === 'invalid_request_error') && status === 400 && /\bcredit balance (?:is )?too low to access the Anthropic API\b/i.test(all)) type = 'billing_error';
  // A spend limit the owner set answers 400 with these fixed words (same page).
  if ((!type || type === 'invalid_request_error') && status === 400 && /\bYou have reached your specified (?:workspace )?API usage limits\b/i.test(all)) type = 'billing_error';
  const refusedModel = (!type || type === 'invalid_request_error' || type === 'permission_error' || type === 'not_found_error') && (!coded?.bare || coded.type === 'not_found_error') && modelRefusal.test(all);
  if (refusedModel) type = 'not_found_error';
  // The provider's own error type in a JSON body or SSE `error` event: {"type":"error","error":{"type":"overloaded_error",…}}.
  type ??= (() => { for (const match of all.matchAll(/"type"\s*:\s*"([a-z_]+)"/g)) { const found = anthropicTypes[match[1]!]; if (found) return found; } return undefined; })();
  if (!type && /overloaded/i.test(all)) type = 'overloaded_error';
  if (!type && coded) type = coded.type;
  if (!type && status !== undefined) type = byStatus[status] ?? (status >= 500 ? 'api_error' : 'invalid_request_error');
  if (!type) {
    if (/rate.?limit|too many requests/i.test(all)) type = 'rate_limit_error';
    else if (/prompt is too long|context (?:length|window)|maximum context/i.test(all)) type = 'invalid_request_error';
    else if (/request(?:_| )too(?:_| )large|payload too large/i.test(all)) type = 'request_too_large';
    else if (/idle timeout|timed? ?out|TimeoutError|ETIMEDOUT|UND_ERR_(?:HEADERS|BODY)_TIMEOUT|Headers Timeout|Body Timeout/i.test(all)) type = 'timeout';
    else if (new RegExp(networkCodes.join('|')).test(all) || /socket hang up|other side closed|\bterminated\b|fetch failed|connection error|network error|premature close|stream ended/i.test(all)) type = 'network';
    else if (/invalid (?:x-)?api.?key|unauthori[sz]ed|oauth token|authentication/i.test(all)) type = 'authentication_error';
    else if (/credit balance|billing/i.test(all)) type = 'billing_error';
    else if (/\babort/i.test(all)) type = 'aborted';
  }
  if (type === 'invalid_request_error' && (status === undefined || status === 400)) {
    if (/your organization or workspace must have data retention enabled/i.test(all)) type = 'retention_required';
    else if (/thinking block is bound to a different conversation/i.test(all)) type = 'thinking_bound';
  }
  type ??= 'unknown';
  if (!knownTypes.has(type)) type = 'unknown';
  return { type, ...status !== undefined ? { status } : {}, code: providerErrorCodes[type], reason: refusedModel ? modelRefusalReason : reasonOf(type, all, coded?.type === type ? providerCode : undefined) };
}
/** A provider's sentence for "this account may not use this model" (fixed words around the model name; nothing of it is kept). */
const modelRefusal = /model (?:is|was) not (?:supported|available) (?:when using Codex|with (?:a|your|this) ChatGPT account|for (?:your|this) (?:account|plan|organization))|do(?:es)? not have access to (?:the )?model|model .{0,80}? is not (?:available|supported) (?:on|for|in) (?:your|this) (?:account|plan|subscription)/i;
/** The fixed reason of such a refusal; `describeProviderFailure` reads it back. */
export const modelRefusalReason = 'model not available on this account';

/** A short reason from fixed templates; only numbers and allowlisted tokens are taken from the provider's text. */
function reasonOf(type: ProviderErrorType, all: string, providerCode?: string): string {
  if (['refusal', 'sensitive', 'retention_required', 'thinking_bound'].includes(type)) return defaultReasons[type];
  let match: RegExpExecArray | null;
  if ((match = /prompt is too long:?\s*([\d,]+)\s*tokens?\s*>\s*([\d,]+)/i.exec(all))) return `prompt is too long (${int(match[1])} tokens > ${int(match[2])})`;
  if (/prompt is too long/i.test(all)) return 'prompt is too long';
  if (type === 'invalid_request_error' && /thinking(?:\.type)?[^\n]{0,120}disabled|disabled[^\n]{0,120}thinking/i.test(all)) return 'thinking disabled rejected';
  if ((match = /input length and `?max_tokens`? exceed context limit:?\s*([\d,]+)\s*\+\s*([\d,]+)\s*>\s*([\d,]+)/i.exec(all))) return `input + max_tokens exceed the context window (${int(match[1])} + ${int(match[2])} > ${int(match[3])})`;
  if ((match = /max_tokens\b[^0-9]{0,40}?([\d,]+)\s*>\s*([\d,]+)/i.exec(all))) return `max_tokens exceeds the model limit (${int(match[1])} > ${int(match[2])})`;
  if ((match = /image dimensions exceed max allowed size( for many-image requests)?:?\s*(\d+)\s*pixels/i.exec(all))) return `image dimensions exceed ${match[2]}px${match[1] ? ' (many-image request)' : ''}`;
  if ((match = /image exceeds\s*(\d+(?:\.\d+)?)\s*MB/i.exec(all))) return `image exceeds ${match[1]} MB`;
  if (/too many images|images? .{0,40}(?:maximum|at most)/i.test(all)) return 'too many images';
  if (/could not process image|invalid (?:base64 )?image|image .{0,30}(?:exceed|too large|too big)/i.test(all)) return 'image exceeds size limit';
  if (type === 'timeout') {
    if ((match = /idle timeout after (\d+)\s*s/i.exec(all))) return `stream idle timeout after ${match[1]}s`;
    if ((match = /no response headers within (\d+)\s*s/i.exec(all))) return `no response headers within ${match[1]}s`;
    if ((match = /timeout after (\d+)\s*ms/i.exec(all))) return `request timed out after ${Math.round(Number(match[1]) / 1000)}s`;
    if (/UND_ERR_HEADERS_TIMEOUT|Headers Timeout/i.test(all)) return 'response headers timeout';
    if (/UND_ERR_BODY_TIMEOUT|Body Timeout/i.test(all)) return 'stream idle timeout';
  }
  if (type === 'network') {
    const found = networkCodes.find(name => all.includes(name));
    if (found) return `connection failed (${found})`;
    if (/socket hang up|other side closed|\bterminated\b|premature close/i.test(all)) return 'connection closed by the provider';
  }
  if (type === 'rate_limit_error' && (match = /Retry-After:?\s*(\d+)\s*s/i.exec(all))) return `rate limited (retry after ${match[1]}s)`;
  if (type === 'authentication_error' && /oauth token (?:has )?expired|token expired/i.test(all)) return 'OAuth token expired';
  if (type === 'billing_error' && /credit balance/i.test(all)) return 'credit balance too low';
  if (type === 'billing_error' && /specified (?:workspace )?API usage limits/i.test(all)) return 'spend limit reached';
  // An Ollama server's own words for a cause the owner can fix (out of memory, a model without tool calling): ollama-errors.ts.
  const ollama = ollamaErrorReason(all);
  if (ollama) return ollama.reason;
  // The allowlisted provider code names the cause: "API key invalid (API_KEY_INVALID)".
  if (providerCode) return `${reasonByCode.get(providerCode)!.reason} (${providerCode})`;
  return defaultReasons[type];
}

/**
 * The provider's own explanation of a refused request (Anthropic `{"type":"error","error":{"type":…,"message":…}}`, OpenAI and Gemini
 * `{"error":{"message":…}}`), for the owner to read: "messages.12.content.1: …" says which part of the request it refused, which the
 * fixed reason ("invalid request") cannot. Only for requests the owner or AgentOS can fix (an invalid or too large request, a missing
 * model, permission or billing); never for refused keys, whose bodies echo key fragments.
 * Cleaned before it leaves the worker: control and direction characters removed, secret shapes masked (sanitizeProviderMessage),
 * at most `providerMessageLimit` characters. It is data for the run's failure text and records, never part of a model's context.
 */
export const providerMessageLimit = 300;
const messageTypes = new Set<ProviderErrorType>(['invalid_request_error', 'request_too_large', 'not_found_error', 'permission_error', 'billing_error']);
/** Secret shapes masked in a provider's message (the host masks its own patterns and known secrets again, apps/control provider-message.ts). */
const secretShapes: readonly RegExp[] = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /([?&](?:key|api[_-]?key|token|access_token|refresh_token|sig|signature|client_secret)=)[^&\s"'<>]+/gi,
  // A URL's query may carry credentials under any name: kept up to the "?".
  /(https?:\/\/[^\s?#"'<>]+\?)[^\s"'<>)]+/gi,
  /\bsk-[A-Za-z0-9_*.-]{8,}/g, /\bAIza[0-9A-Za-z_-]{20,}/g, /\bya29\.[0-9A-Za-z_.-]{10,}/g, /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  // Any other long opaque token (keys, signatures, base64 data): nothing a person reads.
  /(?<![A-Za-z0-9_=-])[A-Za-z0-9_-]{40,}={0,2}(?![A-Za-z0-9_=-])/g,
];
/** One line of plain text: control, zero-width and bidirectional characters removed, secret shapes and `secrets` masked, cut to `limit`. */
export function sanitizeProviderMessage(value: string, secrets: readonly string[] = [], limit = providerMessageLimit): string {
  // eslint-disable-next-line no-control-regex
  let out = value.slice(0, 16_384).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]+/g, ' ');
  for (const secret of [...secrets].filter(item => item.length >= 6).sort((a, b) => b.length - a.length)) out = out.split(secret).join('[가림]');
  for (const shape of secretShapes) out = out.replace(shape, (_match, prefix?: unknown) => (typeof prefix === 'string' && /[=?]$/.test(prefix) ? prefix : '') + '[가림]');
  out = out.replace(/\s+/g, ' ').trim();
  const chars = Array.from(out);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : out;
}
/** `error.message` (or a top-level `message`) of a JSON error body inside `text`, whole or cut short. */
function bodyMessage(text: string): string | undefined {
  const start = text.indexOf('{'), bracket = text.indexOf('[');
  const from = bracket >= 0 && (start < 0 || bracket < start) ? bracket : start;
  if (from >= 0) {
    try {
      let parsed: unknown = JSON.parse(text.slice(from));
      if (Array.isArray(parsed)) parsed = parsed[0];
      const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
      const nested = record?.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : undefined;
      const found = typeof nested?.message === 'string' ? nested.message : typeof record?.message === 'string' ? record.message : undefined;
      if (found?.trim()) return found;
    } catch { /* cut short or not JSON: read the field below */ }
  }
  const match = /"message"\s*:\s*"((?:[^"\\]|\\.){1,4000})"/.exec(text);
  if (!match) return undefined;
  try { return JSON.parse(`"${match[1]}"`) as string; } catch { return match[1]!.replace(/\\(.)/g, '$1'); }
}
/** The provider's cleaned message for a failure whose type the owner can act on (messageTypes), or undefined. */
export function providerErrorMessage(input: { errorMessage?: unknown; errorBody?: unknown }, failure: Pick<ProviderFailure, 'type'>, secrets: readonly string[] = []): string | undefined {
  if (!messageTypes.has(failure.type)) return undefined;
  for (const source of [text(input.errorBody), text(input.errorMessage)]) {
    const found = source ? bodyMessage(source) : undefined;
    const clean = found ? sanitizeProviderMessage(found, secrets) : '';
    if (clean) return clean;
  }
  return undefined;
}

/** What the worker puts in `errorMessage`: `<type> (<status>): <reason>`, e.g. `overloaded_error (529): overloaded`. */
export function formatProviderFailure(failure: ProviderFailure): string {
  return `${failure.type}${failure.status !== undefined ? ` (${failure.status})` : ''}: ${failure.reason}`;
}

/** Whether `message` is in the worker's form (formatProviderFailure). */
export const isWorkerFailure = (message: unknown) => typeof message === 'string' && workerForm.test(message) && knownTypes.has(message.slice(0, message.search(/[ :]/)));
const workerForm = /^([a-z_]+)(?: \((\d{3})\))?: (.{1,200})$/;
/** Reads a classification the worker sent back; a message in another form (an older journal record) is classified afresh. */
export function parseProviderFailure(message: unknown, code?: unknown): ProviderFailure {
  const match = workerForm.exec(typeof message === 'string' ? message : '');
  if (match && knownTypes.has(match[1]!)) {
    const type = match[1] as ProviderErrorType;
    if (type === 'refusal' || type === 'sensitive') return anthropicSafetyFailure({ type, category: / \(([a-z_]+)\)$/.exec(match[3]!)?.[1] });
    if (type === 'retention_required' || type === 'thinking_bound') return { type, code: providerErrorCodes[type], reason: defaultReasons[type], ...match[2] ? { status: Number(match[2]) } : {} };
    return { type, ...match[2] ? { status: Number(match[2]) } : {}, code: providerErrorCodes[type], reason: match[3]! };
  }
  return classifyProviderError({ errorMessage: message, errorCode: typeof code === 'string' && /^\d{3}$|^E[A-Z_]+$|^UND_ERR/.test(code) ? code : undefined });
}

/** Whether `code` is one of the classified provider codes (as opposed to an AgentOS or OpenClaw code). */
export const isProviderErrorCode = (code: unknown) => typeof code === 'string' && Object.values(providerErrorCodes).includes(code);

/** The Korean text the owner sees for a failed model request, e.g. "모델 공급자 오류: Anthropic 과부하(529, overloaded_error) — 잠시 후 다시 시도하면 됩니다". */
export function describeProviderFailure(failure: ProviderFailure, provider = '모델 공급자'): string {
  const tag = (fallback?: number) => { const status = failure.status ?? fallback; return `(${status !== undefined ? status + ', ' : ''}${failure.type})`; };
  const seconds = /(\d+)s\b/.exec(failure.reason)?.[1];
  const head = '모델 공급자 오류: ';
  const ollama = ollamaReasonKo(failure.reason);
  if (ollama) return `${head}${provider}${tag()} — ${ollama}`;
  if (failure.type === 'not_found_error' && failure.reason.startsWith(modelRefusalReason)) return `${head}${provider} 계정에서 이 모델을 쓸 수 없습니다${tag()} — 구독 플랜에 없는 모델일 수 있습니다. 다른 모델을 고르거나 모델 등급 화면에서 확인하세요.`;
  // A provider code the worker kept (allowlisted): "Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)".
  const providerCode = /\(([A-Za-z_]{3,60})\)$/.exec(failure.reason)?.[1], named = providerReasonText(providerCode);
  if (named && ['authentication_error', 'permission_error', 'not_found_error', 'billing_error'].includes(failure.type)) {
    const hint = failure.type === 'not_found_error' ? '모델 선택이나 모델 목록 갱신을 확인하세요.' : failure.type === 'billing_error' ? '공급자 콘솔에서 결제·쿼터를 확인하세요.' : '모델 연결에서 키·권한을 확인하거나 새 키로 다시 연결하세요.';
    return `${head}${provider}: ${named} (${[failure.status, providerCode].filter(item => item !== undefined).join(' ')}) — ${hint}`;
  }
  switch (failure.type) {
    case 'overloaded_error': return `${head}${provider} 과부하${tag()} — 잠시 후 다시 시도하면 됩니다.`;
    case 'rate_limit_error': return `${head}${provider} 사용량·속도 제한${tag()} — ${seconds ? seconds + '초 뒤' : '잠시 후'} 다시 시도하거나 다른 계정을 쓰세요.`;
    case 'api_error': return `${head}${provider} 서버 오류${tag()} — 잠시 후 다시 시도하면 됩니다.`;
    case 'request_too_large': return `${head}요청이 너무 큽니다${tag(413)} — 첨부 이미지나 긴 도구 결과를 줄이거나 /compact로 대화를 요약하세요.`;
    case 'invalid_request_error': {
      if (failure.reason === 'thinking disabled rejected') return `${head}${provider}가 추론 비활성화 설정을 지원하지 않습니다${tag()}.`;
      const prompt = /prompt is too long(?: \((\d+) tokens > (\d+)\))?/.exec(failure.reason);
      if (prompt) return `${head}프롬프트가 너무 깁니다${prompt[1] ? `(${prompt[1]}토큰 > ${prompt[2]}토큰)` : ''} ${tag()} — /compact로 대화를 요약하거나 새 대화에서 이어 가세요.`;
      if (/image/.test(failure.reason)) return `${head}이미지가 공급자 한도를 넘습니다${tag()} — ${failure.reason}. 이미지를 줄이거나 빼고 다시 보내세요.`;
      return `${head}${provider}가 요청을 거부했습니다${tag()} — ${failure.reason}.`;
    }
    case 'authentication_error': return `${head}${provider} 인증 실패${tag()} — ${failure.reason === 'OAuth token expired' ? '로그인 토큰이 만료되었습니다. ' : ''}모델 연결에서 다시 로그인하세요.`;
    case 'permission_error': return `${head}${provider} 권한 없음${tag()} — 이 계정으로는 이 모델이나 기능을 쓸 수 없습니다.`;
    case 'not_found_error': return `${head}모델을 찾을 수 없습니다${tag()} — 모델 선택을 확인하세요.`;
    case 'billing_error': return `${head}${provider} 결제·크레딧 문제${tag()} — ${failure.reason}.`;
    case 'timeout': {
      const detail = /^stream idle/.test(failure.reason) ? '응답 스트림이 멈췄습니다' : /headers/.test(failure.reason) ? '응답이 시작되지 않았습니다' : '요청 시간이 초과되었습니다';
      return `${head}응답 대기 시간 초과${seconds ? `(${seconds}초)` : ''}${failure.status !== undefined ? tag() : ''} — ${detail}. 다시 시도하면 됩니다.`;
    }
    case 'network': {
      const name = /\(([A-Z_]+)\)/.exec(failure.reason)?.[1];
      return `${head}${provider} 연결 문제${name ? `(${name})` : ''} — ${/closed/.test(failure.reason) ? '공급자가 연결을 끊었습니다' : '연결하지 못했습니다'}. 잠시 후 다시 시도하면 됩니다.`;
    }
    case 'aborted': return '모델 요청이 중단되었습니다.';
    case 'refusal': {
      const category = refusalCategory(/ \(([a-z_]+)\)$/.exec(failure.reason)?.[1]);
      return `${head}${provider}의 안전 정책에 따라 응답이 거부되었습니다${category ? ` (${category})` : ''}.`;
    }
    case 'sensitive': return `${head}${provider}가 민감한 콘텐츠로 판단해 응답을 중단했습니다.`;
    case 'retention_required': return `${head}이 모델을 사용하려면 ${provider} 조직/워크스페이스의 30일 데이터 보존을 활성화해야 합니다.`;
    case 'thinking_bound': return `${head}이전 대화의 사고 블록이 현재 대화와 맞지 않습니다.`;
    default: return `${head}${provider} 오류${failure.status !== undefined ? `(${failure.status})` : ''} — ${failure.reason}.`;
  }
}

/**
 * The run's error text for a failed model request: the Korean description followed by the code and the English reason in brackets,
 * e.g. "모델 공급자 오류: Anthropic 과부하(529, overloaded_error) — 잠시 후 다시 시도하면 됩니다. [provider_overloaded · overloaded]".
 * The bracket keeps the reason's fixed English words, which retry and failover policies match.
 */
export function providerFailureText(failure: ProviderFailure, provider?: string): string {
  return `${describeProviderFailure(failure, provider)} [${failure.code} · ${failure.reason}]`;
}
