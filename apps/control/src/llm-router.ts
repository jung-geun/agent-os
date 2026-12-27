import {createHash} from 'node:crypto';
import type {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import {compareModels} from '@agent-os/contracts/model-catalog';
import type {ApiRouteConnection,ApiRouterSettings,ApiRouterStatus} from '@agent-os/contracts/api-tokens';
import {AccountBalancer,accountWeights,manualRange,smoothPick,type AccountWeight} from './native-account-balancer.ts';
import type {RouterConnection} from './native-model-router.ts';
import type {ConnectionHealth} from './provider-health.ts';
import {RateLimitFacts} from '@agent-os/contracts/rate-limit';
import {restText} from './rate-limits.ts';
import {RouteError,upstreamFailure} from './llm-wire.ts';
import {streamTimer} from './native-stats.ts';
import {starGlob} from '@agent-os/contracts/glob';

/*
 * LLM router: the load balancer behind /v1/chat/completions and /v1/messages (openai-compat-routes.ts).
 *
 * Terms of service (the line this never crosses): only connections whose login is an API key are candidates. Subscription logins
 * (Claude Max/Pro, ChatGPT/Codex … — OAuth, device code, setup token, anything with a plan) are never used, listed or proxied:
 * handing a personal subscription to other users through an API is against those providers' terms. Local no-auth endpoints and
 * other methods are not offered either (connectionKind in openai-compat-routes.ts).
 *
 * Model name → candidates:
 *   "<connection uuid>/<model>"  that connection only (no balancing)
 *   alias                        the owner's table (settings.aliases) or a built-in (claude-opus|sonnet|haiku, gpt, gemini, auto)
 *                                → its target, resolved as below; a target may list fallbacks "a,b,c" (the first that resolves)
 *   "<model>"                    every API-key connection that offers exactly this model id (any provider, any account)
 *   "<provider>/<model>"         the same, only connections of that provider
 *   glob (in alias targets)      "anthropic/*sonnet*": the newest matching model id (compareModels), then as "<provider>/<model>"
 *
 * Choice per request (no stickiness; a stream never switches once it started):
 *   w = manual × plan × headroom × urgency × health × load      (accountWeights, native-account-balancer.ts)
 * API keys report no quota windows, so headroom is 0.5 and urgency 1 for all; what moves the weight is the manual weight (the
 * router's own per connection, else the agent's models.accountWeights, else 1), health (router errors in the last 10 minutes, the
 * first-token latency), load (requests in flight on the connection) and blocks: cooling after a 429 (shared with the agent's
 * balancer, so both rest the account), quarantine after the connection was found broken (provider-health.ts). Among the open
 * candidates the smooth weighted round-robin of the balancer picks (deterministic: weights 3:1 give exactly 3:1). When every
 * candidate is blocked, the one that recovers soonest is tried.
 *
 * Failover: when the first event after `start` is an error (or the stream cannot open) and the failure is the provider's — rate
 * limit / quota (429: what it is about rests, see rate-limits.ts), overload, 5xx, timeout, network, refused key — the
 * next candidate is tried, at most `maxFailovers` (3) times. A bad request (400, context too long, content policy) is returned at
 * once. After the first output event the request stays where it is: a later failure ends the response with an error.
 */

export interface RouterModelSource {
 connections():Promise<{items:{id:string;providerId:string;label:string;methodId:string;status:string;plan?:unknown;health?:ConnectionHealth|undefined;models:z.infer<typeof ModelSpec>[]}[]}>;
 catalog():Promise<{items:{id:string;authMethods:{id:string;kind?:string|undefined}[]}[]}>;
 streamApproved(connectionId:string,modelId:string,request:ModelStreamRequest,authority:{signal:AbortSignal;assertCurrent:()=>Promise<void>},outputLimit?:number):AsyncIterable<ModelStreamEvent>;
}
export interface RawModel {id:string;connectionId:string;connectionLabel:string;providerId:string;spec:z.infer<typeof ModelSpec>}
type Connection=Awaited<ReturnType<RouterModelSource['connections']>>['items'][number];

const subscriptionKinds=['oauth','device_code','token'];
/** How a connection is paid for: an API key, a subscription login, or something else (local no-auth, cloud credentials). */
export function connectionKind(connection:{providerId:string;methodId:string;plan?:unknown},catalog:{id:string;authMethods:{id:string;kind?:string|undefined}[]}[]):'api_key'|'subscription'|'other'{
 if(connection.plan)return 'subscription';
 const kind=connection.methodId.startsWith('import-')?connection.methodId.slice(7):catalog.find(item=>item.id===connection.providerId)?.authMethods.find(method=>method.id===connection.methodId)?.kind;
 return kind==='api_key'?'api_key':subscriptionKinds.includes(kind??'')?'subscription':'other';
}
/** The route id of a connection in `x-agentos-route` and on the owner's page: a short hash, never the label, a key or an e-mail. */
export const routeId=(connectionId:string)=>'r-'+createHash('sha256').update('agentos-route\0'+connectionId).digest('hex').slice(0,10);

export const builtInAliases:Readonly<Record<string,string>>={
 auto:'anthropic/*sonnet*,openai/gpt-*,google/gemini-*,*',
 'claude-opus':'anthropic/*opus*','claude-sonnet':'anthropic/*sonnet*','claude-haiku':'anthropic/*haiku*',
 gpt:'openai/gpt-*',gemini:'google/gemini-*',
};
export const maxFailovers=3;
/** Stands for every model of a connection when its state is weighed for the owner's page. */
const anyModel='\0any';
const uuidPrefixed=/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(.+)$/i;
const errorWindowMs=10*60_000,rateLimitCoolingMs=60_000;
const glob=(pattern:string)=>starGlob(pattern,true);
/** Whether a model name matches one of `patterns` (exact, case-insensitive, or a glob with `*`). */
export const matchesAny=(patterns:readonly string[],names:readonly string[])=>patterns.some(pattern=>{const test=glob(pattern);return names.some(name=>test.test(name));});

export const subscriptionRefusal=()=>new RouteError(403,'이 모델은 구독 로그인(OAuth) 연결의 모델이라 API로 호출할 수 없습니다 (구독 이용약관상 다른 사용자에게 모델 프록시로 내줄 수 없음). API 키 연결의 모델을 지정하세요.','permission_error','subscription_model_forbidden','model');

export interface Resolved {
 /** The name the caller sent. */requested:string;
 /** The model id every candidate offers. */modelId:string;
 candidates:RawModel[];
 /** Through which alias, when one was used. */alias?:string|undefined;
}
export interface Opened {raw:RawModel;iterator:AsyncIterator<ModelStreamEvent>;first:IteratorResult<ModelStreamEvent>;timer:ReturnType<typeof streamTimer>;release:()=>void;failovers:number}
interface Inventory {allowed:RawModel[];blocked:{connectionId:string;modelId:string}[];connections:Map<string,Connection>;excluded:{subscription:number;other:number}}

export class LlmRouter{
 private catalogCache:{at:number;value:Awaited<ReturnType<RouterModelSource['catalog']>>['items']}|undefined;
 private inventoryCache:{at:number;value:Inventory}|undefined;
 private readonly rotation=new Map<string,Map<string,number>>();
 private readonly inflight=new Map<string,number>();
 private readonly errors=new Map<string,number[]>();
 private readonly latency=new Map<string,number>();
 private ownBalancer:AccountBalancer|undefined;
 constructor(private readonly deps:{
  models?:RouterModelSource|undefined;
  /** The agent's balancer (shared cooling and account weights); the router makes its own when there is no agent. */
  balancer?:(()=>AccountBalancer)|undefined;
  settings:()=>Promise<ApiRouterSettings>;
  now:()=>number;
 }){}
 private balancer(){return this.deps.balancer?.()??(this.ownBalancer??=new AccountBalancer({now:this.deps.now}));}

 /** API-key models (allowed), subscription models (refused by name), cached briefly. */
 async inventory():Promise<Inventory>{
  const models=this.deps.models,time=this.deps.now();
  if(!models)return {allowed:[],blocked:[],connections:new Map(),excluded:{subscription:0,other:0}};
  if(!this.catalogCache||time-this.catalogCache.at>300_000)this.catalogCache={at:time,value:(await models.catalog()).items};
  if(this.inventoryCache&&time-this.inventoryCache.at<=5_000)return this.inventoryCache.value;
  const allowed:RawModel[]=[],blocked:{connectionId:string;modelId:string}[]=[],connections=new Map<string,Connection>(),excluded={subscription:0,other:0};
  for(const connection of (await models.connections()).items){
   if(connection.status!=='configured')continue;
   const kind=connectionKind(connection,this.catalogCache.value);
   if(kind!=='api_key'){excluded[kind]++;if(kind==='subscription')for(const spec of connection.models)blocked.push({connectionId:connection.id,modelId:spec.id});continue;}
   connections.set(connection.id,connection);
   for(const spec of connection.models)allowed.push({id:connection.id+'/'+spec.id,connectionId:connection.id,connectionLabel:connection.label,providerId:connection.providerId,spec});
  }
  const value={allowed,blocked,connections,excluded};
  this.inventoryCache={at:time,value};
  return value;
 }
 async aliases():Promise<Record<string,string>>{return {...builtInAliases,...(await this.deps.settings()).aliases};}

 /** The candidates of a model name (see the header). Throws 403 for subscription-only models and 404 for unknown names. */
 async resolve(name:string):Promise<Resolved>{
  const {allowed,blocked}=await this.inventory();
  const prefixed=uuidPrefixed.exec(name);
  if(prefixed){
   const connectionId=prefixed[1]!.toLowerCase(),modelId=prefixed[2]!;
   const found=allowed.filter(item=>item.connectionId===connectionId&&item.spec.id===modelId);
   if(found.length)return {requested:name,modelId,candidates:found};
   if(blocked.some(item=>item.connectionId===connectionId&&item.modelId===modelId))throw subscriptionRefusal();
   throw this.missing(name);
  }
  const direct=this.direct(allowed,name);
  if(direct)return {requested:name,...direct};
  const aliases=await this.aliases(),target=aliases[name]??aliases[name.toLowerCase()];
  if(target!==undefined){
   for(const option of target.split(',').map(item=>item.trim()).filter(Boolean)){
    const found=this.direct(allowed,option)??this.globbed(allowed,option);
    if(found)return {requested:name,...found,alias:name};
   }
   throw new RouteError(404,'별칭 "'+name.slice(0,80)+'"('+target.slice(0,200)+')에 맞는 API 키 연결 모델이 없습니다. 설정 → API 토큰 → 라우터에서 별칭을 확인하세요.','not_found_error','model_not_found','model');
  }
  if(blocked.some(item=>item.modelId===name||(name.includes('/')&&item.modelId===name.slice(name.indexOf('/')+1))))throw subscriptionRefusal();
  throw this.missing(name);
 }
 private missing(name:string){return new RouteError(404,'모델 "'+name.slice(0,200)+'"을(를) 찾을 수 없습니다. GET /v1/models로 쓸 수 있는 모델을 확인하세요.','not_found_error','model_not_found','model');}
 /** An exact model id, or "<provider>/<model>". */
 private direct(allowed:readonly RawModel[],name:string):{modelId:string;candidates:RawModel[]}|null{
  const exact=allowed.filter(item=>item.spec.id===name);
  if(exact.length)return {modelId:name,candidates:exact};
  const slash=name.indexOf('/');
  if(slash>0){
   const provider=name.slice(0,slash),modelId=name.slice(slash+1);
   const found=allowed.filter(item=>item.providerId===provider&&item.spec.id===modelId);
   if(found.length)return {modelId,candidates:found};
  }
  return null;
 }
 /** "provider/pattern" or "pattern": the newest model id that matches, on every connection (of that provider) offering it. */
 private globbed(allowed:readonly RawModel[],pattern:string):{modelId:string;candidates:RawModel[]}|null{
  if(!pattern.includes('*'))return null;
  const slash=pattern.indexOf('/'),provider=slash>0?pattern.slice(0,slash):undefined,test=glob(slash>0?pattern.slice(slash+1):pattern);
  const matching=allowed.filter(item=>(provider===undefined||item.providerId===provider)&&test.test(item.spec.id));
  if(!matching.length)return null;
  const best=[...matching].sort((a,b)=>compareModels({id:a.spec.id,name:a.spec.name},{id:b.spec.id,name:b.spec.name}))[0]!;
  return {modelId:best.spec.id,candidates:matching.filter(item=>item.spec.id===best.spec.id)};
 }

 // ---- weights and the choice ----
 private health(){
  const at=this.deps.now(),out=new Map<string,{errors:number;ttftMs?:number}>();
  for(const id of new Set([...this.errors.keys(),...this.latency.keys()])){
   const errors=(this.errors.get(id)??[]).filter(time=>at-time<errorWindowMs).length,ttft=this.latency.get(id);
   out.set(id,{errors,...ttft!==undefined?{ttftMs:ttft}:{}});
  }
  return out;
 }
 private async manual():Promise<{weights:Record<string,number>;from:(id:string)=>'router'|'agent'|'default';options:Awaited<ReturnType<AccountBalancer['settings']>>['accounts']}>{
  const [own,agent]=await Promise.all([this.deps.settings(),this.balancer().settings()]);
  return {weights:{...agent.weights,...own.weights},from:id=>own.weights[id]!==undefined?'router':agent.weights[id]!==undefined?'agent':'default',options:agent.accounts};
 }
 /** Each candidate's weight now (accountWeights over API-key connections: no tiers, no quota windows). */
 async weigh(candidates:readonly RawModel[],connections?:Map<string,Connection>):Promise<(AccountWeight&{raw:RawModel})[]>{
  const known=connections??(await this.inventory()).connections,manual=await this.manual(),balancer=this.balancer(),model=candidates[0]?.spec.id;
  // The owner's page asks about the connection, not about one model: then any rest on it counts.
  const of=model===anyModel?undefined:model,cooling=new Map(candidates.map(raw=>[raw.connectionId,balancer.restingUntil(raw.connectionId,of)]));
  const rows=accountWeights(candidates.map((raw):RouterConnection=>{
   const connection=known.get(raw.connectionId);
   return {id:raw.connectionId,label:raw.connectionLabel,providerId:raw.providerId,status:'configured',models:[{id:raw.spec.id}],methodId:connection?.methodId??'api-key',...connection?.health?{health:connection.health}:{}};
  }),{now:this.deps.now(),cooling,inflight:this.inflight,manual:manual.weights,health:this.health(),model:candidates[0]?.spec.id,options:manual.options});
  return rows.map((row,index)=>{
   const [rest]=row.blocked==='cooling'?balancer.limits.live(row.connectionId,of):[];
   return {...row,...rest?{why:restText(rest,this.deps.now())}:{},raw:candidates[index]!};
  });
 }
 /** The candidate for the next attempt (none of `tried`), or null. */
 async pick(resolved:Resolved,tried:ReadonlySet<string>):Promise<RawModel|null>{
  const left=resolved.candidates.filter(item=>!tried.has(item.connectionId));
  if(!left.length)return null;
  if(left.length===1)return left[0]!;
  const rows=await this.weigh(left),open=rows.filter(row=>row.blocked===null);
  if(!open.length){
   // Every candidate rests: the one that recovers soonest (unknown last, a manual 0 only as the last resort).
   const order=(row:AccountWeight)=>row.blocked==='manual'?3:row.blocked==='quarantined'?2:row.recoverAt===null?1:0;
   return [...rows].sort((a,b)=>order(a)-order(b)||(a.recoverAt??0)-(b.recoverAt??0))[0]!.raw;
  }
  const key=resolved.modelId+'\0'+rows.map(row=>row.connectionId).sort().join(',');
  let state=this.rotation.get(key);
  if(!state){state=new Map();this.rotation.set(key,state);if(this.rotation.size>500)this.rotation.delete(this.rotation.keys().next().value!);}
  const chosen=smoothPick(state,rows.map(row=>({id:row.connectionId,weight:row.weight})));
  return rows.find(row=>row.connectionId===chosen)?.raw??open[0]!.raw;
 }

 // ---- what requests report ----
 private failed(connectionId:string){const at=this.deps.now();this.errors.set(connectionId,[...(this.errors.get(connectionId)??[]).filter(time=>at-time<errorWindowMs),at].slice(-20));}
 /** A finished request: its first-token time (EWMA), shared with the agent's balancer. */
 observe(connectionId:string,timer:ReturnType<typeof streamTimer>,failure?:{category?:string|undefined},model?:string){
  const ttft=timer.firstAt!==undefined?timer.firstAt-timer.startedAt:undefined;
  if(ttft!==undefined&&ttft>0){const before=this.latency.get(connectionId);this.latency.set(connectionId,before===undefined?ttft:before*0.7+ttft*0.3);}
  const quota=failure&&/rate_limit|quota|billing/.test(failure.category??'');
  if(failure&&!quota)this.failed(connectionId);
  try{this.balancer().observe({connectionId,...model?{model}:{},durationMs:Math.max(0,Date.now()-timer.startedAt),...ttft!==undefined?{ttftMs:ttft}:{},...failure?{stopReason:'error',errorCode:failure.category}:{stopReason:'stop'}});}catch{/* advisory */}
 }
 /** A refused request: what it is about rests for the router and the agent alike (rate-limits.ts); `error` may carry the provider's facts. */
 cool(raw:Pick<RawModel,'connectionId'|'providerId'|'spec'>,message:string,error?:unknown){
  const facts=RateLimitFacts.safeParse((error as {rateLimit?:unknown}|undefined)?.rateLimit);
  return this.balancer().limited(raw.connectionId,{...facts.success?{facts:facts.data}:{},message,model:raw.spec.id,provider:raw.providerId,login:false,fallbackMs:rateLimitCoolingMs});
 }

 /**
  * Opens a stream on the best candidate, failing over before the first output event (see the header). `build` makes the request
  * for one candidate (its spec decides the assistant identity and the output limit). `onFailure` journals each failed attempt.
  * The caller owns the result: it must `release()` once the stream is over.
  */
 async open(resolved:Resolved,build:(raw:RawModel)=>{request:ModelStreamRequest;limit:number},signal:AbortSignal,onFailure:(raw:RawModel,timer:ReturnType<typeof streamTimer>,message:unknown)=>void):Promise<Opened>{
  const tried=new Set<string>();
  let last:RouteError|undefined,failovers=0;
  for(let attempt=0;attempt<=maxFailovers;attempt++){
   signal.throwIfAborted();
   const raw=await this.pick(resolved,tried);
   if(!raw)break;
   tried.add(raw.connectionId);
   const {request,limit}=build(raw);
   this.inflight.set(raw.connectionId,(this.inflight.get(raw.connectionId)??0)+1);
   let released=false;
   const release=()=>{if(released)return;released=true;const left=(this.inflight.get(raw.connectionId)??1)-1;if(left>0)this.inflight.set(raw.connectionId,left);else this.inflight.delete(raw.connectionId);};
   const timer=streamTimer();
   let iterator:AsyncIterator<ModelStreamEvent>|undefined,failure:{message:string;category:string|undefined;status:number|undefined;event?:ModelStreamEvent};
   try{
    iterator=this.deps.models!.streamApproved(raw.connectionId,raw.spec.id,request,{signal,assertCurrent:async()=>{signal.throwIfAborted();}},limit)[Symbol.asyncIterator]();
    let first=await iterator.next();
    while(!first.done&&first.value.type==='start')first=await iterator.next();
    if(!first.done&&first.value.type!=='error'){timer.see(first.value.type);return {raw,iterator,first,timer,release,failovers};}
    failure=first.done?{message:'network (502): the stream ended before any output',category:'network_error',status:502}:{...upstreamFailure(first.value),event:first.value};
   }catch(error){
    void iterator?.return?.(undefined)?.catch(()=>undefined);
    release();
    if(signal.aborted)throw error;
    if(!(error instanceof AppError)||!/^provider_|^model_unavailable$/.test(error.code))throw error;
    failure={message:error.code+': '+error.message.slice(0,300),category:error.code==='model_unavailable'?'model_unavailable':'provider_unavailable',status:undefined};
   }
   void iterator?.return?.(undefined)?.catch(()=>undefined);
   release();
   onFailure(raw,timer,{...failure.event?.error&&typeof failure.event.error==='object'?failure.event.error:{},stopReason:'error',errorMessage:failure.message,provider:raw.spec.provider,api:raw.spec.api});
   const category=failure.category??'',status=failure.status;
   const rateLimited=/rate_limited|quota_exceeded/.test(category)||status===429;
   if(rateLimited)this.cool(raw,failure.message,failure.event?.error);
   this.observe(raw.connectionId,timer,{category:rateLimited?'rate_limited':category||'provider_error'});
   const retryable=rateLimited||/overloaded|provider_unavailable|timeout|network_error|auth_failed|model_unavailable/.test(category)||(status!==undefined&&status>=500);
   last=this.mapFailure(resolved,failure.message,category,status,rateLimited);
   if(!retryable)throw last;
   failovers++;
  }
  throw last??new RouteError(503,'이 모델을 처리할 API 키 연결이 없습니다.','server_error','no_route');
 }
 /** The error the caller gets when no candidate answered (the last failure, as a status the SDKs retry correctly). */
 private mapFailure(resolved:Resolved,message:string,category:string,status:number|undefined,rateLimited:boolean):RouteError{
  const text='모델 공급자 오류: '+message.slice(0,600);
  if(rateLimited){
   // Retry-After: when the first candidate stops resting.
   const now=this.deps.now();
   const until=resolved.candidates.map(item=>this.balancer().restingUntil(item.connectionId,item.spec.id)).filter(value=>value>now);
   const soon=Math.max(1,Math.ceil(((until.length?Math.min(...until):now+rateLimitCoolingMs)-now)/1000));
   return new RouteError(429,text,'rate_limit_error','upstream_rate_limited',null,{'retry-after':String(soon)});
  }
  if(category==='context_overflow')return new RouteError(400,text,'invalid_request_error','context_length_exceeded','messages');
  if(category==='content_policy')return new RouteError(400,text,'invalid_request_error','content_policy');
  if(category==='invalid_request'||(status!==undefined&&status>=400&&status<500&&status!==401&&status!==403))return new RouteError(400,text,'invalid_request_error','upstream_invalid_request');
  if(category==='overloaded'||status===529)return new RouteError(529,text,'overloaded_error','upstream_overloaded');
  return new RouteError(502,text,'server_error','upstream_error');
 }

 // ---- the owner's page ----
 async status():Promise<ApiRouterStatus>{
  const inventory=await this.inventory(),settings=await this.deps.settings(),manual=await this.manual(),aliases=await this.aliases();
  const byConnection=new Map<string,RawModel[]>();
  for(const raw of inventory.allowed)byConnection.set(raw.connectionId,[...byConnection.get(raw.connectionId)??[],raw]);
  const connections:ApiRouteConnection[]=[];
  const health=this.health();
  for(const [id,list] of byConnection){
   const [row]=await this.weigh([{...list[0]!,spec:{...list[0]!.spec,id:anyModel}}],inventory.connections);
   connections.push({route:routeId(id),connectionId:id,label:list[0]!.connectionLabel,provider:list[0]!.providerId,models:list.length,
    manual:manual.weights[id]??manualRange.default,manualFrom:manual.from(id),blocked:row?.blocked??null,recoverAt:row?.recoverAt??null,
    inflight:this.inflight.get(id)??0,errors:health.get(id)?.errors??0,why:row?.why??''});
  }
  const shared=new Map<string,RawModel[]>();
  for(const raw of inventory.allowed)shared.set(raw.spec.id,[...shared.get(raw.spec.id)??[],raw]);
  const models:ApiRouterStatus['models']=[];
  for(const [model,list] of [...shared].filter(([,list])=>list.length>1).slice(0,50)){
   const rows=await this.weigh(list,inventory.connections);
   models.push({model,candidates:rows.map(row=>({route:routeId(row.connectionId),label:row.raw.connectionLabel,weight:Math.round(row.weight*1000)/1000,share:row.share,blocked:row.blocked}))});
  }
  const resolvedAliases:ApiRouterStatus['aliases']=[];
  for(const [name,target] of Object.entries(aliases)){
   let resolves:string|null=null;
   try{const found=await this.resolve(name);resolves=found.candidates[0]!.providerId+'/'+found.modelId;}catch{resolves=null;}
   resolvedAliases.push({name,target,builtIn:settings.aliases[name]===undefined,resolves});
  }
  return {settings,aliases:resolvedAliases,connections,models,excluded:inventory.excluded};
 }
}
