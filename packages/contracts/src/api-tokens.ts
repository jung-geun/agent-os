import {z} from 'zod';

/*
 * Scoped API tokens for the OpenAI-compatible API (apps/control/src/api-tokens.ts, openai-compat-routes.ts) and the owner's
 * 제어판 → API 토큰 page (apps/web/src/api-tokens.tsx).
 *
 * A token is `aos_api_<id>_<secret>`: a 12-character public id (to find the record) and a 43-character secret (32 random bytes).
 * Only a salted SHA-256 of the whole token is stored; the token itself is shown once, when it is issued.
 *  - scope `agent`:  model "agentos" / "agentos-agent" (the owner's native agent, with its tools; only its final answer is returned)
 *  - scope `models`: raw calls to models of API-key connections (never subscription logins)
 *  - scope `both`:   both
 */
export const apiTokenPrefix='aos_api_';
export const apiTokenPattern=/^aos_api_([A-Za-z0-9_-]{12})_([A-Za-z0-9_-]{43})$/;
export const ApiTokenScope=z.enum(['agent','models','both']);
export type ApiTokenScope=z.infer<typeof ApiTokenScope>;
/** Where a request came from, as the OpenAI-compatible routes classify it (see openai-compat-routes.ts `classifyClient`). */
export const ApiClientNetwork=z.enum(['local','tailnet','external']);
export type ApiClientNetwork=z.infer<typeof ApiClientNetwork>;
export const apiTokenLimits={maxActive:50,maxStored:200,defaultPerMinute:60,maxPerMinute:600,maxDays:3650,perTokenConcurrent:2,globalConcurrent:6,maxAllowedModels:100,maxDailyTokens:1_000_000_000,maxAliases:100} as const;

/**
 * LLM router (apps/control/src/llm-router.ts): which models a token may call. An entry is a model name as the caller sends it
 * (`claude-sonnet-4-5`, `anthropic/claude-sonnet-4-5`, an alias such as `claude-sonnet`, `auto`) or a glob with `*`
 * (`claude-*`, `openai/*`). A request is allowed when the requested name, the model it resolves to or `<provider>/<model>` matches.
 */
export const ApiModelPattern=z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._:/@*+-]+$/,'모델 이름에는 영문·숫자와 . _ : / @ * + - 만 쓸 수 있습니다');
export const ApiAllowedModels=z.array(ApiModelPattern).max(apiTokenLimits.maxAllowedModels).nullable();
/** Per-token usage the router counts itself (since the token was issued; `today` is the current day in Asia/Seoul). */
export const ApiTokenCounters=z.object({
 requests:z.number().int().nonnegative(),input:z.number().int().nonnegative(),output:z.number().int().nonnegative(),
 lastUsedAt:z.string().nullable(),
 today:z.object({day:z.string(),requests:z.number().int().nonnegative(),tokens:z.number().int().nonnegative()}).strict(),
 providers:z.record(z.string().max(100),z.object({requests:z.number().int().nonnegative(),input:z.number().int().nonnegative(),output:z.number().int().nonnegative()}).strict()),
}).strict();
export type ApiTokenCounters=z.infer<typeof ApiTokenCounters>;

export const ApiTokenView=z.object({
 id:z.string(),name:z.string(),scope:ApiTokenScope,
 /** The first characters of the token (`aos_api_<id>`), enough to recognise it; never the secret. */
 prefix:z.string(),
 createdAt:z.string(),expiresAt:z.string().nullable(),revokedAt:z.string().nullable(),
 lastUsedAt:z.string().nullable(),lastUsedVia:ApiClientNetwork.nullable(),
 rateLimitPerMinute:z.number().int().positive(),
 state:z.enum(['active','expired','revoked']),
 /** Models this token may call directly (null or absent: every API-key model). */
 allowedModels:ApiAllowedModels.optional(),
 /** Input + output tokens per day (Asia/Seoul) for direct model calls; null or absent: no daily limit. */
 dailyTokenLimit:z.number().int().positive().nullable().optional(),
 /** The router's own counters (absent from servers older than the router). */
 counters:ApiTokenCounters.optional(),
}).strict();
export type ApiTokenView=z.infer<typeof ApiTokenView>;

/** Which networks may use the API at all. Loopback (this Mac) always may; tailnet by default; anything else only when the owner turns it on. */
export const ApiExposure=z.object({
 /** Requests that arrive through Tailscale Serve from a tailnet address (100.64.0.0/10, fd7a:115c:a1e0::/48). */
 allowTailnet:z.boolean(),
 /** Requests through any other proxy (LAN HAProxy, Caddy with a public domain, Cloudflare Tunnel, Tailscale Funnel). */
 allowExternal:z.boolean(),
}).strict();
export type ApiExposure=z.infer<typeof ApiExposure>;
export const defaultApiExposure:ApiExposure={allowTailnet:true,allowExternal:false};
export const ApiExposureChange=ApiExposure.extend({confirm:z.boolean().optional()}).strict();

export const ApiTokenCreate=z.object({
 name:z.string().trim().min(1).max(80),
 scope:ApiTokenScope,
 /** Days until it stops working; null = no expiry. */
 expiresInDays:z.number().int().min(1).max(apiTokenLimits.maxDays).nullable(),
 rateLimitPerMinute:z.number().int().min(1).max(apiTokenLimits.maxPerMinute).optional(),
 allowedModels:ApiAllowedModels.optional(),
 dailyTokenLimit:z.number().int().min(1).max(apiTokenLimits.maxDailyTokens).nullable().optional(),
}).strict();
export type ApiTokenCreate=z.infer<typeof ApiTokenCreate>;
/** PATCH /api/api-tokens/:id (owner only): what can change after issuing. Omitted fields stay. */
export const ApiTokenUpdate=z.object({
 name:z.string().trim().min(1).max(80).optional(),
 rateLimitPerMinute:z.number().int().min(1).max(apiTokenLimits.maxPerMinute).optional(),
 allowedModels:ApiAllowedModels.optional(),
 dailyTokenLimit:z.number().int().min(1).max(apiTokenLimits.maxDailyTokens).nullable().optional(),
}).strict();
export type ApiTokenUpdate=z.infer<typeof ApiTokenUpdate>;

/**
 * Router settings (owner only, GET/PUT /api/api-tokens/router).
 *  - aliases: a virtual model name → its target: `<model>`, `<provider>/<model>`, or a glob (`anthropic/*sonnet*`: the newest
 *    matching model), or several of these separated by commas (the first that resolves). `auto` is one of them (unset: the newest API-key model). Built-in aliases (claude-opus/sonnet/haiku …) apply
 *    unless the owner overrides them.
 *  - weights: a manual weight per connection for the router only (0–10; 0 = do not use while another candidate can serve).
 *    Unset connections use the agent's account weights (models.accountWeights), default 1.
 */
export const ApiAliasName=z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9._:@+-]+$/,'별칭에는 영문·숫자와 . _ : @ + - 만 쓸 수 있습니다 (/ 제외)');
export const ApiRouterSettings=z.object({
 aliases:z.record(ApiAliasName,z.string().trim().min(1).max(400).regex(/^[A-Za-z0-9._:/@*+,-]+$/)).default({}),
 weights:z.record(z.uuid(),z.number().min(0).max(10)).default({}),
}).strict();
export type ApiRouterSettings=z.infer<typeof ApiRouterSettings>;
export const ApiRouterSettingsChange=z.object({
 aliases:z.record(ApiAliasName,z.string().trim().min(1).max(400).regex(/^[A-Za-z0-9._:/@*+,-]+$/).nullable()).optional(),
 weights:z.record(z.uuid(),z.number().min(0).max(10).nullable()).optional(),
}).strict();
/** A connection the router may use (an API-key connection), as it stands now (GET /api/api-tokens/router). */
export interface ApiRouteConnection {
 /** The short route id the API answers in `x-agentos-route` (a hash of the connection id; never a key or an e-mail). */
 route:string;connectionId:string;label:string;provider:string;models:number;
 /** The manual weight in use and where it comes from: the router's own setting, the agent's account weights, or the default 1. */
 manual:number;manualFrom:'router'|'agent'|'default';
 blocked:string|null;recoverAt:number|null;inflight:number;
 /** Failed requests through the router in the last 10 minutes (quota errors not counted). */
 errors:number;why:string;
}
export interface ApiRouterStatus {
 settings:ApiRouterSettings;
 /** Effective aliases: the owner's and the built-in ones, with the model each resolves to now (null: nothing matches). */
 aliases:{name:string;target:string;builtIn:boolean;resolves:string|null}[];
 connections:ApiRouteConnection[];
 /** Models more than one connection offers (where the router spreads requests): each candidate's weight and share now. */
 models:{model:string;candidates:{route:string;label:string;weight:number;share:number;blocked:string|null}[]}[];
 /** Connections left out on purpose: subscription logins (terms of service), others (local / no auth). */
 excluded:{subscription:number;other:number};
}

export interface ApiTokenList {items:ApiTokenView[];exposure:ApiExposure;limits:typeof apiTokenLimits}
export interface ApiTokenCreated {token:string;item:ApiTokenView}

/** Requests and tokens per token over the last 7 days (GET /api/api-tokens/usage, owner only). Raw calls count one request each, agent calls one per run; tokens are input + output + cache. */
export const ApiTokenUsage=z.object({
 days:z.literal(7),
 items:z.array(z.object({id:z.string(),requests:z.number().int().nonnegative(),tokens:z.number().int().nonnegative()}).strict()),
}).strict();
export type ApiTokenUsage=z.infer<typeof ApiTokenUsage>;
