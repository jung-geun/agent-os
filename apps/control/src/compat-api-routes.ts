import {safety} from './safety-runtime.ts';
import {createHash,randomUUID} from 'node:crypto';
import {BlockList,isIP} from 'node:net';
import type {FastifyError,FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {ServerResponse} from 'node:http';
import {z} from 'zod';
import {AppError,type ModelStreamEvent} from '@agent-os/contracts';
import {parseNativeCommand} from '@agent-os/contracts/native-agent';
import {apiTokenLimits,type ApiClientNetwork,type ApiExposure,type ApiTokenScope} from '@agent-os/contracts/api-tokens';
import {currentAgentAuthority} from './agent-principal.ts';
import {nextSeoulMidnight,type ApiTokenService,type VerifiedApiToken} from './api-tokens.ts';
import {LlmRouter,matchesAny,routeId,type RawModel,type Resolved,type RouterModelSource} from './llm-router.ts';
import {
 AnthropicEvents,AnthropicRequest,Collector,OpenAiChatRequest,OpenAiChunks,RouteError,Translator,anthropicErrorType,anthropicMessage,estimateTokens,fromAnthropic,fromOpenAi,
 hasImages,openAiCompletion,openAiUsage,openAiUsesTools,toModelRequest,upstreamFailure,usageFrom,type OutEvent,type RouterRequest,
} from './llm-wire.ts';
import type {NativeAgentService} from './native-agent.ts';
import {serveExec,type NativeExecService} from './native-exec.ts';
import {modelUsage,type streamTimer} from './native-stats.ts';

/*
 * The AgentOS API for IDEs, CI, scripts and other users the owner gave a token: OpenAI-compatible (POST /v1/chat/completions,
 * GET /v1/models) and Anthropic-compatible (POST /v1/messages, POST /v1/messages/count_tokens; GET /v1/models answers in
 * Anthropic's shape when the request carries `anthropic-version` or `x-api-key`). Raw model calls go through the LLM router
 * (llm-router.ts: candidates, weighted round-robin over the API-key connections, failover before the first byte) and the wire
 * conversion (llm-wire.ts: either format to any provider).
 *
 * Authentication is only an owner-issued token (api-tokens.ts): `Authorization: Bearer aos_api_…`, or `x-api-key: aos_api_…` (what
 * the Anthropic SDKs send). Cookies, owner sessions and agent credentials never authorise these routes (agent credentials are
 * `deny` in agent-route-policy.ts and refused here again).
 *
 * Terms-of-service boundary (single owner):
 *  - model "agentos" / "agentos-agent" (token scope agent|both, OpenAI format only) runs the owner's own native agent — with its
 *    tools, on whatever model the agent is configured with — in a native session, and returns only the agent's final answer.
 *  - raw models (scope models|both) are served only by connections whose auth method is an API key (`api_key`, also imported
 *    `import-api_key`). Models of subscription logins (OAuth / device code / setup token: Claude Max, ChatGPT/Codex, …) are refused
 *    with 403 and never listed: proxying a personal subscription to other users breaches those providers' terms. Local no-auth
 *    endpoints and other custom methods are not offered either.
 *  - tools / function calling: supported for raw models (OpenAI tools/tool_calls/role tool, Anthropic tools/tool_use/tool_result);
 *    the agent model refuses them (400: it has its own tools).
 *
 * Network exposure (consistent with remote-access.ts and request-limits.ts): Control listens on 127.0.0.1 only. A request whose
 * TCP peer is loopback and that carries no forwarding header is this Mac (`local`, always allowed). A loopback peer with forwarding
 * headers came through a local proxy; the client is the right-most X-Forwarded-For entry, the one the proxy itself appended (HAProxy
 * and Caddy replace the header, Tailscale Serve and cloudflared append the address they saw). A tailnet address (100.64.0.0/10,
 * fd7a:115c:a1e0::/48 — Tailscale Serve) is `tailnet` (allowed by default); anything else, including an unparseable header, is
 * `external` (LAN ingress, public Caddy, Cloudflare Tunnel, Tailscale Funnel) and refused unless the owner turned it on.
 *
 * Limits: request body 12 MiB (images as base64; the public Caddyfile caps bodies at 1 MB), per-token requests per minute
 * (default 60), a per-token daily token limit (optional, Asia/Seoul day), concurrent requests per token (2) and overall (6), the
 * models a token may call (optional). Errors use each format's own shape: OpenAI {error:{message,type,param,code}}, Anthropic
 * {type:"error",error:{type,message}}.
 */

export const openAiBodyLimit=12*1024*1024;
export const agentModelIds=['agentos','agentos-agent'] as const;
const agentPromptChars=32000;

// ---- errors ----
/** The error of these routes (same class as the router's). */
export {RouteError as OpenAiError} from './llm-wire.ts';
type ErrorType=RouteError['type'];
const openAiBody=(error:RouteError)=>({error:{message:error.message,type:error.type==='overloaded_error'?'server_error':error.type,param:error.param,code:error.code}});
const anthropicBody=(error:RouteError)=>({type:'error',error:{type:anthropicErrorType(error),message:error.message}});
function typeFor(status:number):ErrorType{
 return status===401?'authentication_error':status===403?'permission_error':status===404?'not_found_error':status===429?'rate_limit_error':status>=500?'server_error':'invalid_request_error';
}
/** Any error of these routes as a RouteError (validation 400, never a stack or a token). */
export function toOpenAiError(error:unknown):RouteError{
 if(error instanceof RouteError)return error;
 if(error instanceof z.ZodError){
  const issue=error.issues[0];
  const param=issue?.path.length?issue.path.map(String).join('.'):null;
  return new RouteError(400,'요청 형식이 올바르지 않습니다'+(param?' ('+param+')':'')+': '+(issue?.message??'invalid'),'invalid_request_error','invalid_request',param);
 }
 if(error instanceof AppError){
  const status=error.status===422?400:error.status;
  return new RouteError(status,error.message,typeFor(status),error.code);
 }
 const fastify=error as Partial<FastifyError>|null;
 if(fastify&&typeof fastify==='object'){
  if(fastify.code==='FST_ERR_CTP_BODY_TOO_LARGE')return new RouteError(413,'요청 본문이 너무 큽니다 (최대 '+Math.round(openAiBodyLimit/1048576)+' MiB).','invalid_request_error','request_too_large');
  if(typeof fastify.statusCode==='number'&&fastify.statusCode>=400&&fastify.statusCode<500)return new RouteError(fastify.statusCode,fastify.statusCode===415?'Content-Type: application/json 으로 보내세요.':'요청 본문을 JSON으로 읽지 못했습니다.','invalid_request_error',fastify.statusCode===415?'unsupported_media_type':'invalid_json');
 }
 return new RouteError(500,'요청을 처리하지 못했습니다.','server_error','internal_error');
}
/** Whether a request speaks Anthropic's API (its SDKs always send `anthropic-version` and `x-api-key`). */
const anthropicClient=(request:FastifyRequest)=>request.headers['anthropic-version']!==undefined||request.headers['x-api-key']!==undefined;
function handler(format:'openai'|'anthropic'|'auto'){
 return function errorHandler(this:unknown,error:unknown,request:FastifyRequest,reply:FastifyReply){
  const mapped=toOpenAiError(error);
  if(mapped.status>=500&&!(error instanceof RouteError)&&!(error instanceof AppError))request.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'AgentOS API request failed');
  for(const [name,value] of Object.entries(mapped.headers))reply.header(name,value);
  const anthropic=format==='anthropic'||format==='auto'&&anthropicClient(request);
  return reply.code(mapped.status).header('cache-control','no-store').send(anthropic?anthropicBody(mapped):openAiBody(mapped));
 };
}

// ---- network ----
const tailnet=new BlockList();
tailnet.addSubnet('100.64.0.0',10,'ipv4');
tailnet.addSubnet('fd7a:115c:a1e0::',48,'ipv6');
const loopback=new BlockList();
loopback.addSubnet('127.0.0.0',8,'ipv4');
loopback.addAddress('::1','ipv6');
const bare=(address:string)=>{const value=address.trim().replace(/^\[|\]$/g,'').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i,'');return /^\d+\.\d+\.\d+\.\d+:\d+$/.test(value)?value.replace(/:\d+$/,''):value;};
const inList=(list:BlockList,address:string)=>{const kind=isIP(address);return kind===4?list.check(address,'ipv4'):kind===6?list.check(address,'ipv6'):false;};
/** Where a request came from (see the header comment). Exported for tests. */
export function classifyClient(request:{headers:Record<string,string|string[]|undefined>;raw:{socket:{remoteAddress?:string|undefined}}}):{network:ApiClientNetwork;address:string|null}{
 const peer=bare(request.raw.socket.remoteAddress??'');
 const forwarded=Object.keys(request.headers).some(name=>name==='forwarded'||name==='x-real-ip'||name.startsWith('x-forwarded-'));
 if(inList(loopback,peer)){
  if(!forwarded)return {network:'local',address:peer};
  const header=request.headers['x-forwarded-for'];
  const last=typeof header==='string'?header.split(',').map(part=>part.trim()).filter(Boolean).at(-1):undefined;
  const client=last?bare(last):'';
  if(!isIP(client))return {network:'external',address:null};
  return {network:inList(tailnet,client)?'tailnet':'external',address:client};
 }
 return {network:inList(tailnet,peer)?'tailnet':'external',address:peer||null};
}
function assertNetwork(network:ApiClientNetwork,exposure:ApiExposure){
 if(network==='tailnet'&&!exposure.allowTailnet)throw new RouteError(403,'tailnet(Tailscale)에서 온 API 요청은 꺼져 있습니다. 소유자가 설정 → API 토큰에서 켤 수 있습니다.','permission_error','network_not_allowed');
 if(network==='external'&&!exposure.allowExternal)throw new RouteError(403,'이 Mac이나 tailnet 밖(LAN·공개 인터넷 프록시)에서 온 API 요청은 꺼져 있습니다. 소유자가 설정 → API 토큰에서 켤 수 있습니다.','permission_error','network_not_allowed');
}

// ---- limits ----
class Limiter{
 private windows=new Map<string,number[]>();
 private running=new Map<string,number>();
 private total=0;
 constructor(private now:()=>number){}
 hit(token:VerifiedApiToken){
  const now=this.now(),window=(this.windows.get(token.id)??[]).filter(time=>now-time<60_000);
  if(window.length>=token.rateLimitPerMinute){
   const retry=Math.max(1,Math.ceil((60_000-(now-window[0]!))/1000));
   this.windows.set(token.id,window);
   throw new RouteError(429,'이 토큰의 분당 요청 한도('+token.rateLimitPerMinute+'회)에 도달했습니다. '+retry+'초 뒤 다시 시도하세요.','rate_limit_error','rate_limit_exceeded',null,{'retry-after':String(retry),'x-ratelimit-limit-requests':String(token.rateLimitPerMinute),'x-ratelimit-remaining-requests':'0'});
  }
  window.push(now);this.windows.set(token.id,window);
  if(this.windows.size>1000)for(const [id,times] of this.windows)if(!times.some(time=>now-time<60_000))this.windows.delete(id);
  return {limit:token.rateLimitPerMinute,remaining:token.rateLimitPerMinute-window.length};
 }
 /** A completion slot; the returned function frees it (once). */
 acquire(id:string,perToken:number,overall:number):()=>void{
  const mine=this.running.get(id)??0;
  if(mine>=perToken)throw new RouteError(429,'이 토큰으로 동시에 실행할 수 있는 요청('+perToken+'개)이 모두 진행 중입니다. 끝난 뒤 다시 시도하세요.','rate_limit_error','concurrency_limit_exceeded',null,{'retry-after':'5'});
  if(this.total>=overall)throw new RouteError(429,'AgentOS API가 동시에 처리할 수 있는 요청('+overall+'개)이 모두 진행 중입니다. 잠시 뒤 다시 시도하세요.','rate_limit_error','concurrency_limit_exceeded',null,{'retry-after':'5'});
  this.running.set(id,mine+1);this.total++;
  let freed=false;
  return ()=>{if(freed)return;freed=true;this.total--;const left=(this.running.get(id)??1)-1;if(left>0)this.running.set(id,left);else this.running.delete(id);};
 }
}

// ---- the agent model: OpenAI messages folded into one instruction ----
type Part={type:'text';text:string}|{type:'image';data:string;mimeType:'image/png'|'image/jpeg'|'image/gif'|'image/webp'};
interface Turn {role:'system'|'user'|'assistant';parts:Part[]}
/** OpenAI messages as plain turns for the agent (text and data-URL pictures; the neutral reader checks them). */
function agentTurns(input:OpenAiChatRequest):Turn[]{
 if(openAiUsesTools(input))throw new RouteError(400,'에이전트 모델(agentos)은 자기 도구로 일하므로 tools / function calling을 받지 않습니다. tools·tool_choice·tool 메시지 없이 보내거나, API 키 모델을 지정하세요.','invalid_request_error','tools_not_supported','tools');
 const neutral=fromOpenAi(input),system=neutral.system;
 const turns:Turn[]=system?[{role:'system',parts:[{type:'text',text:system}]}]:[];
 for(const message of neutral.messages){
  if(message.role==='user')turns.push({role:'user',parts:message.content});
  else if(message.role==='assistant')turns.push({role:'assistant',parts:message.text?[{type:'text',text:message.text}]:[]});
 }
 return turns;
}
const textOf=(turn:Turn)=>turn.parts.flatMap(part=>part.type==='text'?[part.text]:[]).join('\n');

/**
 * One instruction for the native agent. Continuing a session (X-AgentOS-Session): only what follows the last assistant message
 * (the session already holds the rest). A new session: the caller's system text and earlier turns are quoted before the request.
 */
export function agentPrompt(all:Turn[],continuing:boolean):{text:string;images:Extract<Part,{type:'image'}>[]}{
 const last=all.at(-1);
 if(!last||last.role!=='user')throw new RouteError(400,'마지막 메시지는 user 메시지여야 합니다.','invalid_request_error','invalid_request','messages');
 const lastAssistant=all.map(turn=>turn.role).lastIndexOf('assistant');
 const system=all.filter(turn=>turn.role==='system').map(textOf).filter(Boolean);
 const dialogue=all.filter(turn=>turn.role!=='system');
 const tailStart=dialogue.map(turn=>turn.role).lastIndexOf('assistant')+1;
 const earlier=continuing?[]:dialogue.slice(0,tailStart),current=dialogue.slice(tailStart);
 const images=(continuing&&lastAssistant>=0?all.slice(lastAssistant+1):all).flatMap(turn=>turn.parts.filter((part):part is Extract<Part,{type:'image'}>=>part.type==='image'));
 const request=current.map(textOf).filter(Boolean).join('\n\n');
 const sections:string[]=[];
 if(system.length)sections.push('[API 호출자의 지시]\n'+system.join('\n\n'));
 if(earlier.length)sections.push('[이전 대화]\n'+earlier.map(turn=>(turn.role==='user'?'user: ':'assistant: ')+textOf(turn)).join('\n'));
 const text=sections.length?[...sections,'[요청]\n'+request].join('\n\n'):request;
 if(!text.trim()&&!images.length)throw new RouteError(400,'보낼 내용이 없습니다.','invalid_request_error','invalid_request','messages');
 if(text.length>agentPromptChars)throw new RouteError(400,'에이전트에 보내는 내용은 '+agentPromptChars+'자 이하여야 합니다. X-AgentOS-Session으로 대화를 이어 가면 이전 대화를 다시 보내지 않아도 됩니다.','invalid_request_error','context_length_exceeded','messages');
 if(!sections.length&&parseNativeCommand(text))throw new RouteError(400,'슬래시 명령(/new, /model 등)은 API로 보낼 수 없습니다.','invalid_request_error','invalid_request','messages');
 return {text,images};
}

// ---- models ----
export type OpenAiModelSource=RouterModelSource;
export {connectionKind} from './llm-router.ts';

export type OpenAiAgent=Pick<NativeAgentService,'createSession'|'getSession'|'submit'|'completion'|'cancel'|'uploadAttachment'|'db'>&{balancer?:NativeAgentService['balancer']};
export interface OpenAiRouteDeps {
 tokens:ApiTokenService;
 agent?:OpenAiAgent|undefined;
 models?:OpenAiModelSource|undefined;
 now?:()=>number;
 limits?:{perTokenConcurrent?:number;globalConcurrent?:number};
 /** POST /v1/agentos/exec (native-exec.ts): non-interactive agent runs for the SDK and CI, scope agent|both. */
 exec?:NativeExecService|undefined;
}

const scopeAllows=(scope:ApiTokenScope,need:'agent'|'models')=>scope==='both'||scope===need;
const write=(stream:ServerResponse,frames:readonly string[])=>{if(!stream.destroyed&&!stream.writableEnded)for(const frame of frames)stream.write(frame);};
const sse=(stream:ServerResponse,data:unknown)=>write(stream,['data: '+(typeof data==='string'?data:JSON.stringify(data))+'\n\n']);
interface Usage {prompt_tokens:number;completion_tokens:number;total_tokens:number;prompt_tokens_details:{cached_tokens:number}}
const usageOf=(items:{input?:unknown;output?:unknown;cacheRead?:unknown;cacheWrite?:unknown}[]):Usage=>{
 const sum={input:0,output:0,cacheRead:0,cacheWrite:0};
 for(const item of items){const usage=usageFrom(item);sum.input+=usage.input;sum.output+=usage.output;sum.cacheRead+=usage.cacheRead;sum.cacheWrite+=usage.cacheWrite;}
 return openAiUsage(sum);
};

/** Requests and tokens per API token since `since`: raw calls (records with origin api:<id>) and the agent runs of the token's sessions. */
async function readTokenUsage(db:OpenAiAgent['db'],since:string,sessions:ReadonlyMap<string,readonly string[]>=new Map()):Promise<Map<string,{requests:number;tokens:number}>>{
 const out=new Map<string,{requests:number;tokens:number}>();
 const add=(id:string,requests:number,tokens:number)=>{const item=out.get(id)??{requests:0,tokens:0};item.requests+=requests;item.tokens+=tokens;out.set(id,item);};
 const raw=await db.sql`SELECT json_extract(payload,'$.origin') AS origin,count(*) AS requests,sum(coalesce(json_extract(payload,'$.input'),0)+coalesce(json_extract(payload,'$.output'),0)+coalesce(json_extract(payload,'$.cacheRead'),0)+coalesce(json_extract(payload,'$.cacheWrite'),0)) AS tokens FROM native_events WHERE type='model.usage' AND created_at>=${since} AND json_extract(payload,'$.origin') LIKE 'api:%' GROUP BY 1`;
 for(const row of raw)add(String(row.origin).slice(4),Number(row.requests),Number(row.tokens??0));
 for(const [id,ids] of sessions){
  if(!ids.length)continue;
  const list=JSON.stringify(ids);
  const [runs]=await db.sql`SELECT count(*) AS requests FROM native_runs WHERE role='main' AND created_at>=${since} AND idempotency_key LIKE 'openai-api:%' AND session_id IN (SELECT value FROM json_each(${list}))`;
  const [used]=await db.sql`SELECT sum(coalesce(json_extract(e.payload,'$.input'),0)+coalesce(json_extract(e.payload,'$.output'),0)+coalesce(json_extract(e.payload,'$.cacheRead'),0)+coalesce(json_extract(e.payload,'$.cacheWrite'),0)) AS tokens FROM native_events e WHERE e.type='model.usage' AND e.created_at>=${since} AND e.session_id IN (SELECT id FROM native_sessions WHERE id IN (SELECT value FROM json_each(${list})) OR parent_session_id IN (SELECT value FROM json_each(${list})))`;
  add(id,Number(runs?.requests??0),Number(used?.tokens??0));
 }
 return out;
}

export function registerOpenAiCompatRoutes(app:FastifyInstance,deps:OpenAiRouteDeps){
 const now=deps.now??Date.now,limiter=new Limiter(now);
 const perToken=deps.limits?.perTokenConcurrent??apiTokenLimits.perTokenConcurrent,overall=deps.limits?.globalConcurrent??apiTokenLimits.globalConcurrent;
 const agentBalancer=deps.agent&&'balancer' in deps.agent&&deps.agent.balancer?()=>deps.agent!.balancer!:undefined;
 const router=new LlmRouter({models:deps.models,balancer:agentBalancer,settings:()=>deps.tokens.routerSettings(),now});
 deps.tokens.attachRouter(()=>router.status());

 /** Network, then token, then the per-token request budget. Returns the token. */
 async function admit(request:FastifyRequest,reply:FastifyReply):Promise<VerifiedApiToken>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new RouteError(403,'에이전트 자격 증명으로는 AgentOS API를 쓸 수 없습니다.','permission_error','agent_forbidden');
  const {network}=classifyClient(request);
  assertNetwork(network,await deps.tokens.exposure());
  const token=await deps.tokens.verifyHeaders(request.headers);
  const budget=limiter.hit(token);
  reply.header('x-ratelimit-limit-requests',String(budget.limit)).header('x-ratelimit-remaining-requests',String(budget.remaining));
  void deps.tokens.touch(token.id,network);
  return token;
 }
 const jsonBody=(request:FastifyRequest)=>{
  if(request.body===undefined||request.body===null||typeof request.body!=='object'||Array.isArray(request.body))throw new RouteError(400,'JSON 객체 본문이 필요합니다.','invalid_request_error','invalid_json');
  return request.body;
 };
 const needModels=(token:VerifiedApiToken)=>{if(!scopeAllows(token.scope,'models'))throw new RouteError(403,'이 토큰의 범위(agent)로는 모델을 직접 호출할 수 없습니다. model "agentos"를 쓰세요.','permission_error','insufficient_scope','model');};
 /** The token's allowed models: the requested name, the model it resolved to, or "<provider>/<model>" must match. */
 function assertAllowed(token:VerifiedApiToken,resolved:Resolved){
  if(!token.allowedModels)return;
  const names=[resolved.requested,resolved.modelId,...resolved.candidates.map(item=>item.providerId+'/'+item.spec.id)];
  if(!matchesAny(token.allowedModels,names))throw new RouteError(403,'이 토큰은 모델 "'+resolved.requested.slice(0,120)+'"을(를) 쓸 수 없습니다 (토큰의 허용 모델 목록 밖). 소유자가 설정 → API 토큰에서 바꿀 수 있습니다.','permission_error','model_not_allowed','model');
 }
 async function assertDaily(token:VerifiedApiToken){
  if(!token.dailyTokenLimit)return;
  const used=await deps.tokens.usedToday(token.id);
  if(used>=token.dailyTokenLimit){
   const retry=Math.max(1,Math.ceil((nextSeoulMidnight(now())-now())/1000));
   throw new RouteError(429,'이 토큰의 일일 토큰 한도('+token.dailyTokenLimit.toLocaleString('en-US')+')를 다 썼습니다 (오늘 '+used.toLocaleString('en-US')+'). 한국 시간 자정에 다시 열립니다.','rate_limit_error','daily_token_limit_exceeded',null,{'retry-after':String(retry)});
  }
 }
 /** Names a token may list: connection-pinned ids, bare model ids, "<provider>/<model>" is accepted but not listed, aliases that resolve. */
 async function listed(token:VerifiedApiToken):Promise<{id:string;owner:string;name:string}[]>{
  if(!scopeAllows(token.scope,'models'))return [];
  const {allowed}=await router.inventory(),out=new Map<string,{id:string;owner:string;name:string}>();
  const allow=(names:string[])=>!token.allowedModels||matchesAny(token.allowedModels,names);
  for(const item of allowed)if(allow([item.id,item.spec.id,item.providerId+'/'+item.spec.id])){out.set(item.id,{id:item.id,owner:item.providerId,name:item.spec.name});}
  for(const item of allowed)if(!out.has(item.spec.id)&&allow([item.spec.id,item.providerId+'/'+item.spec.id]))out.set(item.spec.id,{id:item.spec.id,owner:item.providerId,name:item.spec.name});
  for(const name of Object.keys(await router.aliases())){
   if(out.has(name))continue;
   try{const resolved=await router.resolve(name);if(!token.allowedModels||matchesAny(token.allowedModels,[name,resolved.modelId,...resolved.candidates.map(item=>item.providerId+'/'+item.spec.id)]))out.set(name,{id:name,owner:'agentos-router',name:name+' → '+resolved.modelId});}catch{/* an alias that matches nothing is not listed */}
  }
  return [...out.values()];
 }

 app.get('/v1/models',{errorHandler:handler('auto')},async(request,reply)=>{
  const token=await admit(request,reply);
  const created=Math.floor(now()/1000),raw=await listed(token);
  if(anthropicClient(request)){
   const createdAt=new Date(created*1000).toISOString();
   const data=raw.map(item=>({type:'model',id:item.id,display_name:item.name,created_at:createdAt}));
   return {data,has_more:false,first_id:data[0]?.id??null,last_id:data.at(-1)?.id??null};
  }
  const data:{id:string;object:'model';created:number;owned_by:string}[]=[];
  if(scopeAllows(token.scope,'agent')&&deps.agent)for(const id of agentModelIds)data.push({id,object:'model',created,owned_by:'agentos'});
  for(const item of raw)data.push({id:item.id,object:'model',created,owned_by:item.owner});
  return {object:'list',data};
 });

 app.post('/v1/chat/completions',{bodyLimit:openAiBodyLimit,errorHandler:handler('openai')},async(request,reply)=>{
  const token=await admit(request,reply);
  const input=OpenAiChatRequest.parse(jsonBody(request));
  const agentModel=(agentModelIds as readonly string[]).includes(input.model);
  if(agentModel){
   if(!scopeAllows(token.scope,'agent'))throw new RouteError(403,'이 토큰의 범위(models)로는 에이전트(model "agentos")를 실행할 수 없습니다.','permission_error','insufficient_scope','model');
   const all=agentTurns(input);
   if(!deps.agent)throw new RouteError(503,'AgentOS 네이티브 에이전트를 사용할 수 없습니다.','server_error','agent_unavailable');
   return runAgent(request,reply,input,all,token,deps.agent);
  }
  needModels(token);
  return runRouted(reply,fromOpenAi(input),token,'openai');
 });

 app.post('/v1/messages',{bodyLimit:openAiBodyLimit,errorHandler:handler('anthropic')},async(request,reply)=>{
  const token=await admit(request,reply);
  const input=AnthropicRequest.parse(jsonBody(request));
  if((agentModelIds as readonly string[]).includes(input.model))throw new RouteError(400,'에이전트 모델(agentos)은 OpenAI 형식(/v1/chat/completions)으로만 부를 수 있습니다.','invalid_request_error','unsupported_model','model');
  needModels(token);
  return runRouted(reply,fromAnthropic(input),token,'anthropic');
 });

 // The SDK's and the GitHub Action's way in (packages/sdk, .github/actions/agentos): `agentos exec` over the network with this token.
 // The same conversation rule as X-AgentOS-Session (only conversations this token created), no `full` mode, the token's allowed models.
 app.post('/v1/agentos/exec',{errorHandler:handler('openai')},async(request,reply)=>{
  const token=await admit(request,reply);
  if(!scopeAllows(token.scope,'agent'))throw new RouteError(403,'이 토큰의 범위(models)로는 에이전트를 실행할 수 없습니다.','permission_error','insufficient_scope');
  if(!deps.exec)throw new RouteError(503,'AgentOS 네이티브 에이전트를 사용할 수 없습니다.','server_error','agent_unavailable');
  const release=limiter.acquire(token.id,perToken,overall);
  try{return await serveExec(request,reply,deps.exec,{kind:'token',id:token.id,name:token.name,allowedModels:token.allowedModels},text=>safety.apiGuard()(text).text);}
  finally{release();}
 });

 // An estimate: AgentOS does not ask a provider to count (that would be one more paid request per call on some providers).
 app.post('/v1/messages/count_tokens',{bodyLimit:openAiBodyLimit,errorHandler:handler('anthropic')},async(request,reply)=>{
  const token=await admit(request,reply);
  const input=AnthropicRequest.extend({max_tokens:z.number().int().positive().optional()}).parse(jsonBody(request));
  needModels(token);
  const resolved=await router.resolve(input.model);
  assertAllowed(token,resolved);
  reply.header('x-agentos-estimate','approximate');
  return {input_tokens:estimateTokens(fromAnthropic({...input,max_tokens:input.max_tokens??1}))};
 });

 /** Frees the slot and aborts work when the client goes away before the answer was sent. */
 function lifecycle(reply:FastifyReply,release:()=>void){
  const controller=new AbortController();
  reply.raw.once('close',()=>{release();if(!reply.raw.writableFinished)controller.abort(new DOMException('Client closed the request','AbortError'));});
  return controller;
 }
 function openStream(reply:FastifyReply,extra:Record<string,string>={}){
  const stream=reply.raw;
  reply.hijack();
  stream.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no',...Object.fromEntries(Object.entries(reply.getHeaders()).filter(([,value])=>typeof value==='string').map(([key,value])=>[key,String(value)])),...extra});
  const heartbeat=setInterval(()=>{if(!stream.destroyed&&!stream.writableEnded)stream.write(': keepalive\n\n');},15_000);heartbeat.unref();
  stream.once('close',()=>clearInterval(heartbeat));
  return {stream,end:()=>{clearInterval(heartbeat);if(!stream.writableEnded)stream.end();}};
 }
 const chunk=(id:string,created:number,model:string,delta:Record<string,unknown>,finish:string|null,includeUsage:boolean)=>({id,object:'chat.completion.chunk',created,model,system_fingerprint:null,choices:[{index:0,delta,logprobs:null,finish_reason:finish}],...includeUsage?{usage:null}:{}});

 async function runAgent(request:FastifyRequest,reply:FastifyReply,input:OpenAiChatRequest,all:Turn[],token:VerifiedApiToken,agent:OpenAiAgent){
  const header=request.headers['x-agentos-session'];
  const continued=typeof header==='string'&&header.trim()?header.trim():undefined;
  if(continued!==undefined){
   if(!z.uuid().safeParse(continued).success)throw new RouteError(400,'X-AgentOS-Session은 대화 ID(UUID)여야 합니다.','invalid_request_error','invalid_session','X-AgentOS-Session');
   // Only sessions this token created can be continued: a token never reads into the owner's other conversations.
   if(!await deps.tokens.ownsSession(token.id,continued))throw new RouteError(404,'이 토큰으로 만든 대화가 아닙니다.','not_found_error','session_not_found','X-AgentOS-Session');
   await agent.getSession(continued);
   const [open]=await agent.db.sql`SELECT count(*) AS value FROM native_runs WHERE session_id=${continued} AND role='main' AND state IN ('queued','running')`;
   if(Number(open?.value??0)>0)throw new RouteError(409,'이 대화에서 이전 요청이 아직 실행 중입니다. 끝난 뒤 다시 보내세요.','invalid_request_error','session_busy','X-AgentOS-Session');
  }
  const prompt=agentPrompt(all,continued!==undefined);
  const release=limiter.acquire(token.id,perToken,overall);
  try{
   const sessionId=continued??String((await agent.createSession({title:('API · '+token.name).slice(0,200)})).id);
   if(!continued)await deps.tokens.rememberSession(token.id,sessionId);
   const attachmentIds:string[]=[];
   for(const [index,image] of prompt.images.entries())attachmentIds.push(String((await agent.uploadAttachment({name:'api-image-'+(index+1)+'.'+image.mimeType.slice(6).replace('jpeg','jpg'),data:image.data})).id));
   const accepted=await agent.submit(sessionId,{message:prompt.text||'사진을 보냈습니다.',idempotencyKey:'openai-api:'+randomUUID(),attachmentIds},{kind:'automation',id:'api-token:'+token.id});
   const run=accepted.runId,controller=lifecycle(reply,release);
   controller.signal.addEventListener('abort',()=>{void agent.cancel(run).catch(()=>undefined);},{once:true});
   const id='chatcmpl-'+randomUUID().replaceAll('-',''),created=Math.floor(now()/1000),model=input.model;
   reply.header('x-agentos-session',sessionId).header('x-agentos-run',run);
   const finish=async()=>{
    const outcome=await agent.completion(run,controller.signal);
    const rows=await agent.db.sql`SELECT e.payload FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE (r.id=${run} OR r.parent_run_id=${run}) AND e.type='model.usage'`;
    // The run's own model requests and those of its sub-agents (and compaction); the conversation title and side answers are background work.
    const usage=usageOf(rows.map(row=>{const value=typeof row.payload==='string'?JSON.parse(row.payload) as unknown:row.payload;return value&&typeof value==='object'?value as Record<string,unknown>:{};}).filter(item=>item.source!=='title'&&item.source!=='side'));
    if(outcome.state!=='succeeded'){
     const message=outcome.state==='cancelled'?'에이전트 실행이 취소되었습니다.':'에이전트 실행이 끝나지 못했습니다 ('+outcome.state+')'+(outcome.errorMessage?': '+outcome.errorMessage.slice(0,600):'.');
     return {error:new RouteError(outcome.state==='cancelled'?409:502,message,'server_error','agent_run_'+outcome.state),usage};
    }
    // Secret shapes and known secret values never leave through the API (docs/guest-safety.md §5.2; the run already masked a guest's).
    return {text:safety.apiGuard()(outcome.finalText??outcome.question??outcome.ask?.question??'').text,usage};
   };
   if(input.stream){
    const includeUsage=input.stream_options?.include_usage===true;
    const {stream,end}=openStream(reply);
    sse(stream,chunk(id,created,model,{role:'assistant',content:''},null,includeUsage));
    try{
     const result=await finish();
     if('error' in result&&result.error){sse(stream,openAiBody(result.error));return;}
     if(result.text)sse(stream,chunk(id,created,model,{content:result.text},null,includeUsage));
     sse(stream,chunk(id,created,model,{},'stop',includeUsage));
     if(includeUsage)sse(stream,{id,object:'chat.completion.chunk',created,model,system_fingerprint:null,choices:[],usage:result.usage});
     sse(stream,'[DONE]');
    }catch(error){if(!controller.signal.aborted)sse(stream,openAiBody(toOpenAiError(error)));}
    finally{end();}
    return reply;
   }
   const result=await finish();
   if('error' in result&&result.error)throw result.error;
   return {id,object:'chat.completion',created,model,system_fingerprint:null,
    choices:[{index:0,message:{role:'assistant',content:result.text,refusal:null},logprobs:null,finish_reason:'stop'}],usage:result.usage};
  }finally{release();}
 }

 // Raw calls belong to no conversation, but the usage journal (native_events) keys its records to a run: they are kept under one
 // bookkeeping session and run ("API 직접 호출 사용량"), told apart by `origin: api:<token id>` and source `api`.
 let usageRun:Promise<{sessionId:string;runId:string}>|undefined;
 const usageTitle='API 직접 호출 사용량 (자동 기록)';
 function usageHolder(agent:OpenAiAgent){
  return usageRun??=(async()=>{
   const sql=agent.db.sql;
   const [found]=await sql`SELECT r.id AS run_id,r.session_id FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE s.title=${usageTitle} AND s.parent_session_id IS NULL ORDER BY r.created_at LIMIT 1`;
   if(found)return {sessionId:String(found.session_id),runId:String(found.run_id)};
   const sessionId=randomUUID(),runId=randomUUID();
   await sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},${usageTitle},'console')`;
   await sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${runId},${sessionId},'main',${usageTitle},${createHash('sha256').update(usageTitle).digest('hex')},'succeeded')`;
   return {sessionId,runId};
  })().catch(error=>{usageRun=undefined;throw error;});
 }
 /** Journals one provider request as a `model.usage` record (same form as the agent's own). Never fails the request. */
 async function recordRaw(token:VerifiedApiToken,model:RawModel,timer:ReturnType<typeof streamTimer>,message:unknown){
  const agent=deps.agent;
  if(!agent)return;
  try{
   const usage=modelUsage({source:'api',origin:'api:'+token.id,connectionId:model.connectionId,connectionLabel:model.connectionLabel,model:model.spec.id,provider:model.providerId,price:model.spec.cost,message,startedAt:timer.startedAt,firstAt:timer.firstAt,endedAt:Date.now()});
   const holder=await usageHolder(agent);
   await agent.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${holder.sessionId},${holder.runId},'model.usage',${agent.db.sql.json(usage)})`;
  }catch{/* statistics never fail an API call */}
 }
 // The usage summary of the token page reads the same records.
 if(deps.agent)deps.tokens.attachUsage((since,sessions)=>readTokenUsage(deps.agent!.db,since,sessions));

 /** A raw model call through the router, in the caller's format (see llm-router.ts for the choice and the failover). */
 async function runRouted(reply:FastifyReply,request:RouterRequest,token:VerifiedApiToken,format:'openai'|'anthropic'){
  const resolved=await router.resolve(request.model);
  assertAllowed(token,resolved);
  await assertDaily(token);
  let candidates=resolved.candidates;
  if(hasImages(request)){candidates=candidates.filter(item=>item.spec.input.includes('image'));if(!candidates.length)throw new RouteError(400,'이 모델은 이미지를 받지 않습니다.','invalid_request_error','image_not_supported','messages');}
  if(request.maxTokens!==undefined){
   const fit=candidates.filter(item=>request.maxTokens!<=item.spec.maxTokens);
   if(!fit.length)throw new RouteError(400,'max_tokens는 이 모델의 최대 출력('+Math.max(...candidates.map(item=>item.spec.maxTokens))+') 이하여야 합니다.','invalid_request_error','invalid_max_tokens','max_tokens');
   candidates=fit;
  }
  const limitOf=(raw:RawModel)=>request.maxTokens??Math.min(raw.spec.maxTokens,8192);
  const release=limiter.acquire(token.id,perToken,overall);
  const controller=lifecycle(reply,release);
  let opened:Awaited<ReturnType<LlmRouter['open']>>;
  try{
   opened=await router.open({...resolved,candidates},raw=>({request:toModelRequest(request,raw.spec,limitOf(raw)),limit:limitOf(raw)}),controller.signal,(raw,timer,message)=>{void recordRaw(token,raw,timer,message);});
  }catch(error){release();throw error;}
  const {raw,iterator,timer}=opened,spec=raw.spec;
  reply.header('x-agentos-route',routeId(raw.connectionId));
  if(opened.failovers)reply.header('x-agentos-failovers',String(opened.failovers));
  let recorded=false;
  const finishWith=(message:unknown,usage:{input:number;output:number},failure?:{category?:string|undefined})=>{
   if(recorded)return;recorded=true;
   void recordRaw(token,raw,timer,message);
   deps.tokens.recordUsage(token.id,{provider:raw.providerId,input:usage.input,output:usage.output});
   router.observe(raw.connectionId,timer,failure);
  };
  const translator=new Translator(request.stop);
  const failed=(event:ModelStreamEvent)=>{
   const failure=upstreamFailure(event),usage=translator.usage;
   if(/rate_limited|quota_exceeded/.test(failure.category??'')||failure.status===429)router.cool(raw.connectionId,failure.message);
   finishWith({...typeof event.error==='object'&&event.error?event.error:{},stopReason:'error',errorMessage:failure.message,provider:spec.provider,api:spec.api},{input:usage.input+usage.cacheRead+usage.cacheWrite,output:usage.output},{category:failure.category??'provider_error'});
   return new RouteError(502,'모델 공급자 오류 (응답 도중): '+failure.message,'server_error','upstream_error');
  };
  /** Drives the stream from the first event; `emit` gets every OutEvent. Returns an error to report, or null when it finished. */
  const drive=async(emitRaw:(event:OutEvent)=>void):Promise<RouteError|null>=>{
   // No system prompt of ours here: the model's text only loses secret shapes and known secret values (output-guard.ts), streamed
   // through a guard that holds back the tail that could still become one; it is let out before a tool call and the finish.
   const stream=safety.apiGuard().streamGuard();
   const emit=(item:OutEvent)=>{
    if(item.type==='text'){const kept=stream.push(item.delta).text;if(kept)emitRaw({type:'text',delta:kept});return;}
    const rest=stream.flush().text;
    if(rest)emitRaw({type:'text',delta:rest});
    emitRaw(item);
   };
   for(let next=opened.first;!next.done;next=await iterator.next()){
    const event=next.value;
    timer.see(event.type);
    if(event.type==='error')return failed(event);
    const {out,complete}=translator.push(event);
    for(const item of out)emit(item);
    if(complete){
     const finish=out.at(-1) as Extract<OutEvent,{type:'finish'}>;
     const usage=finish.usage,message=event.type==='done'?event.message:{usage:{...usage,totalTokens:usage.input+usage.output+usage.cacheRead+usage.cacheWrite},stopReason:'stop'};
     finishWith(message,{input:usage.input+usage.cacheRead+usage.cacheWrite,output:usage.output});
     return null;
    }
   }
   finishWith({stopReason:'error',errorMessage:'stream ended early',provider:spec.provider,api:spec.api},{input:0,output:0},{category:'network_error'});
   return new RouteError(502,'모델 응답이 끝나지 않은 채 멈췄습니다.','server_error','upstream_incomplete');
  };
  const name=request.model;
  try{
   if(request.stream){
    const {stream,end}=openStream(reply);
    const encoder=format==='openai'?new OpenAiChunks('chatcmpl-'+randomUUID().replaceAll('-',''),Math.floor(now()/1000),name,request.includeUsage):new AnthropicEvents('msg_'+randomUUID().replaceAll('-','').slice(0,24),name,usageFrom((opened.first.value as {partial?:{usage?:unknown}}|undefined)?.partial?.usage).input);
    try{
     write(stream,encoder.start());
     const error=await drive(event=>write(stream,encoder.push(event)));
     if(error)write(stream,encoder.error(error));
    }catch(error){if(!controller.signal.aborted)write(stream,encoder.error(toOpenAiError(error)));}
    finally{end();}
    return reply;
   }
   const collector=new Collector();
   const error=await drive(event=>collector.push(event));
   if(error)throw error;
   const answer=collector.result();
   return format==='openai'?openAiCompletion('chatcmpl-'+randomUUID().replaceAll('-',''),Math.floor(now()/1000),name,answer):anthropicMessage('msg_'+randomUUID().replaceAll('-','').slice(0,24),name,answer);
  }finally{
   // A call cut short (client left, stream broke, a stop sequence matched) still used the provider.
   if(!recorded)finishWith({stopReason:'aborted',provider:spec.provider,api:spec.api},{input:translator.usage.input,output:translator.usage.output});
   void iterator.return?.(undefined)?.catch(()=>undefined);
   opened.release();
   release();
  }
 }
}
