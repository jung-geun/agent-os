import {z} from 'zod';
import {RateLimitRecord} from './rate-limit.ts';

/**
 * Model usage of the native agent, for the 사용량 통계 window.
 *
 * Every model request the agent makes (a reply in a run, a context summary, a title, a `/btw` side answer) leaves one hidden
 * `model.usage` record in the native event journal (payload: NativeModelUsage). The journal keeps 30 days, so the statistics do too.
 * Costs are "API-equivalent": what the request would cost at the model's list price per million tokens. A subscription account
 * (Claude, ChatGPT) is not billed per token, so for it the figure only compares models and accounts.
 */
const count=z.number().int().nonnegative();
const money=z.number().finite().nonnegative();
/** Where a request came from: the main agent, a child agent, or one of the agent's own small requests. */
export const NativeUsageSource=z.enum(['main','coding','task','compaction','title','side','api','goal','advisor','search']);
export type NativeUsageSource=z.infer<typeof NativeUsageSource>;
export const nativeUsageSourceLabels:Record<NativeUsageSource,string>={main:'메인 에이전트',coding:'코딩 하위 에이전트',task:'작업 하위 에이전트',compaction:'컨텍스트 요약',title:'제목 생성',side:'곁가지 답변 (/btw)',api:'API',goal:'목표 평가 (/goal)',advisor:'매 턴 검토 (advisor)',search:'웹 검색'};
/** How the cost of a request was found: reported with the reply, computed from the model catalog price, or not at all (no price known). */
export const NativeCostSource=z.enum(['provider','catalog','none']);
/** The payload of one `model.usage` journal record. `input` is the uncached input; cache reads and writes are counted apart. */
export const NativeModelUsage=z.looseObject({
 source:NativeUsageSource,
 /** Who made the request when it was not the agent itself: `api:<token id>` for a raw call through the OpenAI-compatible API (never the token). */
 origin:z.string().max(40).optional(),
 connectionId:z.string().max(200),connectionLabel:z.string().max(200).optional(),
 provider:z.string().max(200),api:z.string().max(200).optional(),model:z.string().max(256),
 input:count,output:count,cacheRead:count,cacheWrite:count,
 /** API-equivalent cost in USD and how it was found; `cacheSaved` is what the cache reads saved against the uncached input price. */
 cost:money,costSource:NativeCostSource,cacheSaved:money.optional(),listCost:money.optional(),
 stopReason:z.string().max(40),errorMessage:z.string().max(600).optional(),
 /**
  * A failed request's classification (packages/providers/src/provider-errors.ts): the AgentOS code (`provider_overloaded`, …),
  * the provider's error type (`overloaded_error`, `timeout`, …) and HTTP status when there was one. Older records lack them.
  */
 errorCode:z.string().max(60).optional(),errorType:z.string().max(40).optional(),errorStatus:z.number().int().optional(),
 /** What the provider sent with a 429 or 529 and what it was taken for (docs/rate-limits.md): codes, times and allowlisted headers only. */
 rateLimit:RateLimitRecord.optional().catch(undefined),
 /** From sending the request to its last event, and to the first streamed token; absent when not measured. */
 durationMs:count.optional(),ttftMs:count.optional(),
});
export type NativeModelUsage=z.infer<typeof NativeModelUsage>;

export const NativeStatsRange=z.enum(['1h','24h','2d','3d','7d','30d','90d','all']);
export type NativeStatsRange=z.infer<typeof NativeStatsRange>;
export const nativeStatsRanges:readonly NativeStatsRange[]=NativeStatsRange.options;
/** `tzOffset` is the browser's `Date#getTimezoneOffset()` (minutes), so hourly and daily buckets start at local midnight. */
export const NativeStatsQuery=z.object({range:NativeStatsRange.default('24h'),tzOffset:z.coerce.number().int().min(-840).max(840).default(0),
 /** `1` adds `accountSeries`, the tokens of each account per bucket (설정 › AI 프로바이더). */
 accountSeries:z.enum(['0','1']).default('0')});
export type NativeStatsQuery=z.infer<typeof NativeStatsQuery>;
export const NativeStatsBucket=z.enum(['5m','hour','day']);

/** Sums over a set of requests. Latency, time to first token and tokens per second are null when no request in the set measured them. */
export const NativeUsageTotals=z.object({
 requests:count,failed:count,input:count,output:count,cacheRead:count,cacheWrite:count,
 cost:money,cacheSaved:money,
 /** Requests whose cost could not be priced (no price in the catalog); their tokens are still counted. */
 unpriced:count,
 avgLatencyMs:z.number().nonnegative().nullable(),avgTtftMs:z.number().nonnegative().nullable(),tokensPerSecond:z.number().nonnegative().nullable(),
}).strict();
export type NativeUsageTotals=z.infer<typeof NativeUsageTotals>;
export const NativeUsageGroup=NativeUsageTotals.extend({
 key:z.string(),label:z.string(),
 /** Models: the provider; accounts: the provider and whether it is a subscription; providers: how many accounts. */
 detail:z.string().nullable(),
 subscription:z.boolean().optional(),
}).strict();
export type NativeUsageGroup=z.infer<typeof NativeUsageGroup>;
export const NativeUsageBucket=z.object({start:z.string(),requests:count,failed:count,input:count,output:count,cacheRead:count,cacheWrite:count,cost:money}).strict();
export type NativeUsageBucket=z.infer<typeof NativeUsageBucket>;
export const NativeUsageRequest=z.object({
 at:z.string(),sessionId:z.string(),runId:z.string(),source:NativeUsageSource,
 model:z.string(),provider:z.string(),account:z.string(),
 input:count,output:count,cacheRead:count,cacheWrite:count,cost:money,costSource:NativeCostSource,
 durationMs:count.nullable(),ttftMs:count.nullable(),
 status:z.enum(['ok','error','aborted']),stopReason:z.string(),
}).strict();
export type NativeUsageRequest=z.infer<typeof NativeUsageRequest>;
export const NativeUsageError=z.object({
 at:z.string(),kind:z.enum(['request','run']),sessionId:z.string(),runId:z.string(),
 source:NativeUsageSource,model:z.string().nullable(),account:z.string().nullable(),
 code:z.string().nullable(),message:z.string(),
}).strict();
export type NativeUsageError=z.infer<typeof NativeUsageError>;
/** Failed requests of the range grouped by their classification (the 오류 tab): code, Korean label, count, statuses seen, latest. */
export const NativeUsageErrorKind=z.object({
 code:z.string(),label:z.string(),type:z.string().nullable(),count,statuses:z.array(z.number().int()),lastAt:z.string(),
}).strict();
export type NativeUsageErrorKind=z.infer<typeof NativeUsageErrorKind>;
export const NativeStats=z.object({
 range:NativeStatsRange,from:z.string(),to:z.string(),bucket:NativeStatsBucket,generatedAt:z.string(),
 /** How long the journal keeps request records. */
 retentionDays:z.number().int().positive(),
 /** The oldest request record kept, or null when there is none. */
 since:z.string().nullable(),
 totals:NativeUsageTotals,
 series:z.array(NativeUsageBucket),
 /** Asked for with `accountSeries=1`: tokens (input, output and cache together) of each connection id, one entry per `series` bucket. */
 accountSeries:z.array(z.object({key:z.string(),tokens:z.array(count)}).strict()).optional(),
 models:z.array(NativeUsageGroup),providers:z.array(NativeUsageGroup),accounts:z.array(NativeUsageGroup),sources:z.array(NativeUsageGroup),
 latest:z.array(NativeUsageRequest),
 errors:z.array(NativeUsageError),
 /** Every failed request of the range by kind, most frequent first (absent from older servers). */
 errorKinds:z.array(NativeUsageErrorKind).optional(),
 /** Failed runs in the range (requests that failed are in totals.failed). */
 failedRuns:count,
 /** Finished runs in the range that have no request records (made before they were kept): only their token total is known. */
 unrecorded:z.object({runs:count,tokens:count}).strict(),
 /** Context compactions in the range (summary requests that succeeded), the failed ones, and the tokens and cost all summary requests took. */
 compaction:z.object({count,failed:count,tokens:count,cost:money}).strict().optional(),
}).strict();
export type NativeStats=z.infer<typeof NativeStats>;
