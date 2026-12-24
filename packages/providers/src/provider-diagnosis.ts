import { classifyProviderError, providerReasonCode, providerReasonText, type ProviderErrorType } from './provider-errors.ts';

/**
 * What a failed provider *operation* (connect, discover, the setup before a stream, a quota read) tells the owner, when the
 * failure was an exception rather than a ProviderServiceError AgentOS raised on purpose.
 *
 * Before, every such exception became "Provider operation failed; reconnect or check the selected provider configuration", so a
 * revoked Gemini key, a model the account cannot see and a damaged connection file all looked the same. Now the exception is
 * classified like a failed model reply (provider-errors.ts) and described with fixed words only:
 *
 *   code                         when                                                          message
 *   provider_auth                401/403, API_KEY_INVALID, invalid_api_key, PERMISSION_DENIED  "Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)"
 *   provider_not_found           404, NOT_FOUND, model_not_found                               "OpenAI: 이 계정에서 모델을 찾을 수 없습니다 (404 model_not_found)"
 *   provider_rate_limited        429, RESOURCE_EXHAUSTED                                       "Gemini: 사용량 한도(쿼터)를 넘었습니다 (429 RESOURCE_EXHAUSTED)"
 *   provider_billing             402, insufficient_quota, credit balance                       "OpenAI: 크레딧·쿼터가 부족합니다 (429 insufficient_quota)"
 *   provider_invalid_request     other 400/422                                                 "Gemini: 공급자가 요청을 거부했습니다 (400 INVALID_ARGUMENT)"
 *   provider_server_error        5xx, overloaded                                               "Claude: 공급자 서버 오류 (529)"
 *   provider_timeout             timeouts                                                       "Gemini: 응답 시간이 초과되었습니다"
 *   provider_network             ECONNREFUSED, ENOTFOUND, fetch failed …                        "Gemini: 공급자에 연결하지 못했습니다 (ENOTFOUND)"
 *   provider_config_invalid      ZodError / SyntaxError (a stored file or a catalog row)       "Gemini: 저장된 설정 형식이 맞지 않습니다 (models.3.input)"
 *   provider_api_unsupported     the runtime has no stream for the model's api                 "Gemini: 이 모델의 API 방식을 런타임이 지원하지 않습니다 (google-x)"
 *   provider_request_failed      anything else                                                  "Gemini: 요청이 실패했습니다 (TypeError)"
 *
 * Never taken from the exception: its message text, request bodies, headers, URLs or tokens. Taken: the HTTP status, an allowlisted
 * provider code (provider-errors.ts `providerReasonCodes`), a Node error code (`E[A-Z]+`), the error class name, a Zod issue path
 * made of plain identifiers, and an api name matching `[a-z0-9-]`.
 */
export interface ProviderDiagnosis { code: string; message: string; type?: ProviderErrorType; status?: number; providerCode?: string }

const providerLabels: Record<string, string> = {
  anthropic: 'Claude', openai: 'OpenAI', 'openai-codex': 'Codex', google: 'Gemini', 'google-vertex': 'Gemini (Vertex)', meta: 'Meta Muse',
  xai: 'Grok', mistral: 'Mistral', deepseek: 'DeepSeek', openrouter: 'OpenRouter', ollama: 'Ollama', 'ollama-cloud': 'Ollama Cloud', groq: 'Groq', 'github-copilot': 'GitHub Copilot',
};
/** "Gemini" for `google`; an unknown provider id shows as it is (ids are `[a-zA-Z0-9._-]`). */
export function providerLabel(providerId: string | undefined): string {
  if (!providerId) return '모델 공급자';
  return providerLabels[providerId] ?? (/^[a-zA-Z0-9._-]{1,64}$/.test(providerId) ? providerId : '모델 공급자');
}

const record = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
const clip = (value: unknown, max = 8192) => typeof value === 'string' ? value.slice(0, max) : '';
const json = (value: unknown) => { try { return JSON.stringify(value)?.slice(0, 8192) ?? ''; } catch { return ''; } };
/** Every text an exception carries (only searched for allowlisted tokens, never shown): message, body, nested error and cause. */
function texts(error: unknown, depth = 0): string[] {
  const row = record(error);
  if (!row || depth > 2) return typeof error === 'string' ? [clip(error)] : [];
  const out = [clip(row.message), clip(row.body), clip(row.responseBody), clip(row.errorBody)];
  for (const key of ['error', 'errors', 'details', 'response', 'data']) { const nested = row[key]; if (nested && typeof nested === 'object') out.push(json(nested)); }
  if (row.cause) out.push(...texts(row.cause, depth + 1));
  return out.filter(Boolean);
}
/** An HTTP status on the exception itself (SDK errors carry `status`/`statusCode`/`response.status`). */
function statusOf(error: unknown, depth = 0): number | undefined {
  const row = record(error); if (!row || depth > 2) return undefined;
  for (const value of [row.status, row.statusCode, record(row.response)?.status, record(row.error)?.code]) {
    const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : undefined;
    if (number !== undefined && number >= 400 && number <= 599) return number;
  }
  return statusOf(row.cause, depth + 1);
}
function nodeCode(error: unknown, depth = 0): string | undefined {
  const row = record(error); if (!row || depth > 2) return undefined;
  if (typeof row.code === 'string' && /^(?:E[A-Z_]{2,30}|UND_ERR_[A-Z_]{2,30})$/.test(row.code)) return row.code;
  return nodeCode(row.cause, depth + 1);
}
const className = (error: unknown) => { const name = record(error)?.name; return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : undefined; };
/** A Zod issue path made of identifiers and indexes only ("models.3.input"), else undefined. */
function zodPath(error: unknown): string | undefined {
  const issues = record(error)?.issues;
  if (!Array.isArray(issues) || !issues.length) return undefined;
  const path = record(issues[0])?.path;
  if (!Array.isArray(path)) return undefined;
  const parts = path.map(part => typeof part === 'number' ? String(part) : typeof part === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(part) ? part : '?');
  return parts.length ? parts.slice(0, 8).join('.') : undefined;
}
const tag = (...parts: (string | number | undefined)[]) => { const items = parts.filter(item => item !== undefined && item !== ''); return items.length ? ` (${items.join(' ')})` : ''; };

const typeCodes: Record<ProviderErrorType, string> = {
  authentication_error: 'provider_auth', permission_error: 'provider_auth', not_found_error: 'provider_not_found', rate_limit_error: 'provider_rate_limited',
  billing_error: 'provider_billing', invalid_request_error: 'provider_invalid_request', request_too_large: 'provider_invalid_request',
  api_error: 'provider_server_error', overloaded_error: 'provider_server_error', timeout: 'provider_timeout', network: 'provider_network',
  refusal: 'provider_refusal', sensitive: 'provider_sensitive', retention_required: 'provider_retention_required', thinking_bound: 'provider_thinking_bound',
  aborted: 'provider_aborted', unknown: 'provider_request_failed',
};
const typeTexts: Record<ProviderErrorType, string> = {
  authentication_error: '인증에 실패했습니다', permission_error: '권한이 없습니다', not_found_error: '모델이나 엔드포인트를 찾을 수 없습니다',
  rate_limit_error: '사용량·속도 제한에 걸렸습니다', billing_error: '결제·크레딧 문제가 있습니다', invalid_request_error: '공급자가 요청을 거부했습니다',
  request_too_large: '요청이 너무 큽니다', api_error: '공급자 서버 오류', overloaded_error: '공급자 과부하', timeout: '응답 시간이 초과되었습니다',
  refusal: '안전 정책에 따라 응답이 거부되었습니다', sensitive: '민감한 콘텐츠로 판단해 응답을 중단했습니다',
  retention_required: '조직/워크스페이스의 30일 데이터 보존이 필요합니다', thinking_bound: '이전 대화의 사고 블록이 맞지 않습니다',
  network: '공급자에 연결하지 못했습니다', aborted: '요청이 취소되었습니다', unknown: '요청이 실패했습니다',
};

/** Classifies an exception of a provider operation (see the table above). */
export function diagnoseProviderError(error: unknown, providerId?: string): ProviderDiagnosis {
  const who = providerLabel(providerId), name = className(error);
  if (name === 'AbortError') return { code: 'provider_aborted', message: 'Provider request cancelled', type: 'aborted' };
  // AgentOS's own parsers: a stored connection, a manifest or a catalog row that does not have the expected shape.
  if (name === 'ZodError') return { code: 'provider_config_invalid', message: `${who}: 저장된 설정 형식이 맞지 않습니다${tag(zodPath(error))}` };
  if (name === 'SyntaxError') return { code: 'provider_config_invalid', message: `${who}: 저장된 설정 파일의 JSON 형식이 깨졌습니다` };
  const all = texts(error).join('\n'), status = statusOf(error), errno = nodeCode(error);
  const api = /no (?:api )?(?:stream |provider )?(?:registered|provider) for api:?\s*"?([a-z0-9-]{1,40})|unknown api:?\s*"?([a-z0-9-]{1,40})|unsupported api:?\s*"?([a-z0-9-]{1,40})/i.exec(all);
  if (api) return { code: 'provider_api_unsupported', message: `${who}: 이 모델의 API 방식을 런타임이 지원하지 않습니다${tag(api[1] ?? api[2] ?? api[3])}` };
  if (errno && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ELOOP', 'EMFILE'].includes(errno)) return { code: 'provider_storage_error', message: `${who}: 연결 파일에 접근할 수 없습니다${tag(errno)}` };
  const failure = classifyProviderError({ errorMessage: [status !== undefined ? String(status) : '', all, errno ?? ''].filter(Boolean).join('\n') });
  const providerCode = providerReasonCode(all);
  const type = failure.type, shownStatus = status ?? failure.status;
  const phrase = providerReasonText(providerCode) ?? typeTexts[type];
  const detail = type === 'network' ? tag(errno ?? /\(([A-Z_]+)\)/.exec(failure.reason)?.[1]) : type === 'unknown' && shownStatus === undefined && !providerCode ? tag(name) : tag(shownStatus, providerCode);
  return { code: typeCodes[type], message: `${who}: ${phrase}${detail}`.slice(0, 500), type, ...shownStatus !== undefined ? { status: shownStatus } : {}, ...providerCode ? { providerCode } : {} };
}
