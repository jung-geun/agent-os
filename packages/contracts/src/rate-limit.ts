import {z} from 'zod';

/**
 * What a provider said when it refused a model request with 429 or 529 (docs/rate-limits.md). The provider worker reads it from the
 * response itself (packages/providers/src/rate-limit-facts.ts) and it travels beside the failure as data, never inside its text.
 * It holds numbers, times and allowlisted words only: no token, no prompt, no response body.
 */
const word=z.string().regex(/^[A-Za-z][\w.-]{1,59}$/);
export const RateLimitFacts=z.object({
 /** When the refusal arrived (epoch ms). */at:z.number().int().nonnegative(),
 status:z.number().int().min(400).max(599),
 /** The provider's wait: `retry-after`, `retry-after-ms`, or Google's RetryInfo. Absent when it gave none. */
 retryAfterMs:z.number().int().nonnegative().max(366*86400_000).optional(),
 /** `error.details.error_code` (Anthropic), `error.code` (OpenAI), the status or reason (Google). */errorCode:word.optional(),
 errorType:word.optional(),
 /** `x-should-retry`, when sent. */shouldRetry:z.boolean().optional(),
 /** A reset time the body names (`resets_at`), epoch ms. */resetsAt:z.number().int().nonnegative().optional(),
 /** The period of a named quota (Google `…PerMinute…`, `…PerDay…`). */period:z.enum(['minute','day']).optional(),
 /** The rate-limit headers, allowlisted by name and by the shape of the value. */
 headers:z.record(z.string().max(80),z.string().max(64)).default({}),
 /** False when the refusal came inside a stream or a socket, so that missing headers mean nothing. */headersSeen:z.boolean().default(false),
 /** What the body's message is about, reduced to one of these words. Only used when neither a code nor a header says it. */
 hint:z.enum(['team','spend','throttle']).optional(),
});
export type RateLimitFacts=z.infer<typeof RateLimitFacts>;

/**
 * burst: too much in a short time (a ramp limit, a per-minute limit, the server's own throttle) · model: the limit of one model family ·
 * window: the account's 5-hour, daily or weekly allowance · team: a limit the whole team shares · spend: a spend cap or missing
 * credit · overload: the provider is short of capacity · unknown: a 429 that says none of these.
 */
export const RateLimitKind=z.enum(['burst','model','window','team','spend','overload','unknown']);
export type RateLimitKind=z.infer<typeof RateLimitKind>;
export const rateLimitKindLabels:Record<RateLimitKind,string>={
 burst:'순간 요청 제한',model:'모델별 사용량 한도',window:'계정 사용량 한도',team:'팀 공용 한도',spend:'지출 한도·크레딧',overload:'공급자 과부하',unknown:'원인 미상 요청 제한',
};
/** The facts with where and in what company the request was made: what the journal's `model.usage` record keeps (`rateLimit`). */
export const RateLimitRecord=RateLimitFacts.extend({kind:RateLimitKind,route:z.enum(['login','api']).optional(),
 /** Requests to this model on this account in flight at that moment, this one included. */concurrent:z.number().int().nonnegative().optional()});
export type RateLimitRecord=z.infer<typeof RateLimitRecord>;
