import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {
 ApiAllowedModels,ApiClientNetwork,ApiExposure,ApiExposureChange,ApiRouterSettings,ApiRouterSettingsChange,ApiTokenCounters,ApiTokenCreate,ApiTokenScope,ApiTokenUpdate,
 apiTokenLimits,apiTokenPattern,apiTokenPrefix,defaultApiExposure,
 type ApiRouterStatus,type ApiTokenList,type ApiTokenUsage,type ApiTokenCreated,type ApiTokenView,
} from '@agent-os/contracts/api-tokens';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';

/*
 * Scoped API tokens for the OpenAI- and Anthropic-compatible API and its LLM router (openai-compat-routes.ts, llm-router.ts). Each
 * token may also carry allowed models, a daily token limit and the router's usage counters; the file also keeps the router's
 * aliases and weights (`router`). Single owner: only the owner's web session issues,
 * lists and revokes them (every /api/api-tokens route is `deny` for agent credentials in agent-route-policy.ts, and the handlers
 * refuse agent and delegated principals again).
 *
 * Storage: one private-store file (<home>/private/api-tokens.json, 0600 in the 0700 private directory, which is one of the native
 * agent's protected roots, so the agent's tools cannot read it). Each record keeps a random salt and SHA-256(salt ‖ token); the token
 * itself is returned once by `create` and never stored, logged or audited. A token carries 256 random bits, so a fast salted hash is
 * as strong as a slow KDF here and keeps verification cheap on every request.
 *
 * Verification: the public id in the token finds the record, then the hash is compared with timingSafeEqual. An unknown id is still
 * hashed and compared against a dummy, so a miss and a mismatch take the same path. Revoked and expired tokens are refused (401) only
 * after the hash matched, so the messages tell nothing to someone who does not hold the token.
 */

const storeFile='api-tokens.json';
const TokenRecord=z.object({
 id:z.string().regex(/^[A-Za-z0-9_-]{12}$/),name:z.string().max(80),scope:ApiTokenScope,salt:z.string().min(16).max(64),hash:z.string().regex(/^[a-f0-9]{64}$/),
 createdAt:z.string(),expiresAt:z.string().nullable(),revokedAt:z.string().nullable(),lastUsedAt:z.string().nullable(),lastUsedVia:ApiClientNetwork.nullable(),
 rateLimitPerMinute:z.number().int().min(1).max(apiTokenLimits.maxPerMinute),
 /** Native sessions this token created (model "agentos"); only these can be continued with X-AgentOS-Session. Newest last. */
 sessions:z.array(z.uuid()).max(200),
 // LLM router (2026-12-14; optional so files written before it still read): allowed models, a daily token limit and counters.
 allowedModels:ApiAllowedModels.optional(),
 dailyTokenLimit:z.number().int().positive().nullable().optional(),
 counters:ApiTokenCounters.optional(),
}).strict();
type TokenRecord=z.infer<typeof TokenRecord>;
const StoreFile=z.object({version:z.literal(1),exposure:ApiExposure,tokens:z.array(TokenRecord),router:ApiRouterSettings.optional()}).strict();
type StoreFile=z.infer<typeof StoreFile>;

export interface VerifiedApiToken {id:string;name:string;scope:z.infer<typeof ApiTokenScope>;rateLimitPerMinute:number;allowedModels:string[]|null;dailyTokenLimit:number|null}
/** The calendar day in Asia/Seoul (the owner's day) a time falls on: the daily token limit resets at its midnight. */
export const seoulDay=(time:number)=>new Date(time+9*3600_000).toISOString().slice(0,10);
/** Epoch ms of the next Asia/Seoul midnight after `time`. */
export const nextSeoulMidnight=(time:number)=>Date.parse(seoulDay(time)+'T00:00:00+09:00')+86_400_000;
const emptyCounters=(day:string):z.infer<typeof ApiTokenCounters>=>({requests:0,input:0,output:0,lastUsedAt:null,today:{day,requests:0,tokens:0},providers:{}});
export interface ApiTokenDeps {
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 now?:()=>number;
 onError?:(error:unknown)=>void;
 /** Runs a change of the exposure switches (external-agent-access.ts keeps what an older version would read no more open than the MCP scope). */
 aroundExposure?:(next:z.infer<typeof ApiExposure>,commit:()=>Promise<void>)=>Promise<void>;
 /** How long router counters wait in memory before they are written (default 5 s). */
 flushMs?:number;
}

const digest=(salt:string,token:string)=>createHash('sha256').update(salt+'\0'+token).digest('hex');
const dummy={salt:'0000000000000000',hash:'0'.repeat(64)};

/** Throws a 401 the OpenAI-compatible routes turn into an `authentication_error`. */
export class ApiTokenError extends AppError{
 constructor(code:'missing_api_key'|'invalid_api_key'|'expired_api_key'|'revoked_api_key',message:string){super(code,message,401);}
}

export class ApiTokenService{
 private data?:StoreFile;
 private loading?:Promise<StoreFile>;
 private writing:Promise<unknown>=Promise.resolve();
 private touched=new Map<string,number>();
 private pending=new Set<Promise<unknown>>();
 constructor(private deps:ApiTokenDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private iso(time=this.now()){return new Date(time).toISOString();}

 /** The stored file, read once and then kept (this service is its only writer). A damaged file is never silently replaced. */
 private async load():Promise<StoreFile>{
  if(this.data)return this.data;
  this.loading??=(async()=>{
   const text=await this.deps.store.get(storeFile);
   if(text===undefined)return {version:1 as const,exposure:defaultApiExposure,tokens:[]};
   const parsed=StoreFile.safeParse((()=>{try{return JSON.parse(text) as unknown;}catch{return null;}})());
   if(!parsed.success)throw new AppError('internal_error','API 토큰 저장 파일을 읽지 못했습니다 (private/api-tokens.json). 파일을 확인하세요.',500);
   return parsed.data;
  })();
  try{this.data=await this.loading;return this.data;}finally{this.loading=undefined;}
 }
 /** Serialised read-modify-write; the change is applied to a copy and kept only after the file was written. */
 private async update<T>(change:(data:StoreFile)=>T):Promise<T>{
  const next=this.writing.then(async()=>{
   const current=structuredClone(await this.load());
   const result=change(current);
   await this.deps.store.set(storeFile,JSON.stringify(current,null,1));
   this.data=current;
   return result;
  });
  this.writing=next.catch(()=>undefined);
  return next;
 }
 private state(record:TokenRecord):ApiTokenView['state']{
  if(record.revokedAt)return 'revoked';
  if(record.expiresAt&&Date.parse(record.expiresAt)<=this.now())return 'expired';
  return 'active';
 }
 private view(record:TokenRecord):ApiTokenView{
  const stored=this.countersOf(record),counters=stored?this.current(stored):undefined;
  return {id:record.id,name:record.name,scope:record.scope,prefix:apiTokenPrefix+record.id,createdAt:record.createdAt,expiresAt:record.expiresAt,revokedAt:record.revokedAt,
   lastUsedAt:record.lastUsedAt,lastUsedVia:record.lastUsedVia,rateLimitPerMinute:record.rateLimitPerMinute,state:this.state(record),
   allowedModels:record.allowedModels??null,dailyTokenLimit:record.dailyTokenLimit??null,...counters?{counters}:{}};
 }
 /** Counters with `today` rolled over to the current day. */
 private current(counters:z.infer<typeof ApiTokenCounters>):z.infer<typeof ApiTokenCounters>{
  const day=seoulDay(this.now());
  return counters.today.day===day?counters:{...counters,today:{day,requests:0,tokens:0}};
 }
 private async audit(type:string,payload:Record<string,unknown>){await this.deps.audit?.(type,payload).catch(error=>this.deps.onError?.(error));}

 async list():Promise<ApiTokenList>{
  const data=await this.load();
  return {items:data.tokens.map(record=>this.view(record)).reverse(),exposure:data.exposure,limits:apiTokenLimits};
 }
 async exposure(){return (await this.load()).exposure;}
 async saveExposure(input:unknown):Promise<z.infer<typeof ApiExposure>>{
  const {confirm,...next}=ApiExposureChange.parse(input??{});
  const previous=await this.exposure();
  if(next.allowExternal&&!previous.allowExternal&&confirm!==true)throw new AppError('confirmation_required','프록시를 거친 외부(LAN·공개 인터넷) 요청을 허용하면 토큰만 있으면 어디서든 에이전트를 실행할 수 있습니다. 확인 후 confirm:true로 다시 보내세요.',409);
  const commit=()=>this.update(data=>{data.exposure=next;});
  await (this.deps.aroundExposure?this.deps.aroundExposure(next,commit):commit());
  await this.audit('api_tokens.exposure',{from:previous,to:next});
  return next;
 }
 async create(input:unknown):Promise<ApiTokenCreated>{
  const value=ApiTokenCreate.parse(input);
  const id=randomBytes(9).toString('base64url'),secret=randomBytes(32).toString('base64url'),token=apiTokenPrefix+id+'_'+secret;
  if(!apiTokenPattern.test(token))throw new AppError('internal_error','토큰을 만들지 못했습니다.',500);
  const salt=randomBytes(16).toString('base64url'),now=this.now();
  const record:TokenRecord={id,name:value.name,scope:value.scope,salt,hash:digest(salt,token),createdAt:this.iso(now),
   expiresAt:value.expiresInDays===null?null:this.iso(now+value.expiresInDays*86_400_000),revokedAt:null,lastUsedAt:null,lastUsedVia:null,
   rateLimitPerMinute:value.rateLimitPerMinute??apiTokenLimits.defaultPerMinute,sessions:[],
   ...value.allowedModels!==undefined?{allowedModels:value.allowedModels}:{},...value.dailyTokenLimit!==undefined?{dailyTokenLimit:value.dailyTokenLimit}:{}};
  await this.update(data=>{
   if(data.tokens.filter(item=>this.state(item)==='active').length>=apiTokenLimits.maxActive)throw new AppError('capacity_exceeded','사용 중인 API 토큰이 너무 많습니다 (최대 '+apiTokenLimits.maxActive+'개). 쓰지 않는 토큰을 폐기하세요.',409);
   // Old revoked or expired records make room first; active ones are never dropped.
   while(data.tokens.length>=apiTokenLimits.maxStored){const index=data.tokens.findIndex(item=>this.state(item)!=='active');if(index<0)break;data.tokens.splice(index,1);}
   data.tokens.push(record);
  });
  await this.audit('api_tokens.created',{id,name:record.name,scope:record.scope,expiresAt:record.expiresAt,rateLimitPerMinute:record.rateLimitPerMinute,allowedModels:record.allowedModels??null,dailyTokenLimit:record.dailyTokenLimit??null});
  return {token,item:this.view(record)};
 }
 /** Changes a token's name, request rate, allowed models or daily token limit (owner only). Revoked tokens cannot change. */
 async change(id:string,input:unknown):Promise<ApiTokenView>{
  const value=ApiTokenUpdate.parse(input??{});
  let before:Record<string,unknown>={};
  const record=await this.update(data=>{
   const found=data.tokens.find(item=>item.id===id);
   if(!found)throw new AppError('not_found','이 API 토큰이 없습니다.',404);
   if(found.revokedAt)throw new AppError('invalid_input','폐기된 토큰은 바꿀 수 없습니다.',409);
   before={name:found.name,rateLimitPerMinute:found.rateLimitPerMinute,allowedModels:found.allowedModels??null,dailyTokenLimit:found.dailyTokenLimit??null};
   if(value.name!==undefined)found.name=value.name;
   if(value.rateLimitPerMinute!==undefined)found.rateLimitPerMinute=value.rateLimitPerMinute;
   if(value.allowedModels!==undefined){if(value.allowedModels===null)delete found.allowedModels;else found.allowedModels=[...new Set(value.allowedModels)];}
   if(value.dailyTokenLimit!==undefined){if(value.dailyTokenLimit===null)delete found.dailyTokenLimit;else found.dailyTokenLimit=value.dailyTokenLimit;}
   return found;
  });
  await this.audit('api_tokens.changed',{id,from:before,to:{name:record.name,rateLimitPerMinute:record.rateLimitPerMinute,allowedModels:record.allowedModels??null,dailyTokenLimit:record.dailyTokenLimit??null}});
  return this.view(record);
 }
 async revoke(id:string):Promise<ApiTokenView>{
  const record=await this.update(data=>{
   const found=data.tokens.find(item=>item.id===id);
   if(!found)throw new AppError('not_found','이 API 토큰이 없습니다.',404);
   found.revokedAt??=this.iso();
   return found;
  });
  this.touched.delete(id);
  await this.audit('api_tokens.revoked',{id,name:record.name});
  return this.view(record);
 }

 /** Checks `Authorization: Bearer aos_api_…` and returns the token's identity; 401 (ApiTokenError) otherwise. Never logs the value. */
 async verify(authorization:string|string[]|undefined):Promise<VerifiedApiToken>{
  if(authorization===undefined||authorization==='')throw new ApiTokenError('missing_api_key','API 토큰이 없습니다. Authorization: Bearer aos_api_… 헤더를 보내세요.');
  const header=Array.isArray(authorization)?'':authorization;
  const match=/^Bearer ([^\s]+)$/.exec(header),token=match?.[1]??'',parts=apiTokenPattern.exec(token);
  const data=await this.load();
  const record=parts?data.tokens.find(item=>item.id===parts[1]):undefined;
  const expected=Buffer.from((record??dummy).hash,'hex'),actual=Buffer.from(digest((record??dummy).salt,token),'hex');
  const equal=timingSafeEqual(expected,actual);
  if(!record||!parts||!equal)throw new ApiTokenError('invalid_api_key','API 토큰이 올바르지 않습니다.');
  const state=this.state(record);
  if(state==='revoked')throw new ApiTokenError('revoked_api_key','폐기된 API 토큰입니다.');
  if(state==='expired')throw new ApiTokenError('expired_api_key','만료된 API 토큰입니다.');
  return {id:record.id,name:record.name,scope:record.scope,rateLimitPerMinute:record.rateLimitPerMinute,allowedModels:record.allowedModels??null,dailyTokenLimit:record.dailyTokenLimit??null};
 }
 /**
  * The API key of a request: `Authorization: Bearer aos_api_…` or Anthropic's `x-api-key: aos_api_…` (the Anthropic SDKs send that).
  * Both present must agree; then `verify`.
  */
 async verifyHeaders(headers:Record<string,string|string[]|undefined>):Promise<VerifiedApiToken>{
  const key=headers['x-api-key'],authorization=headers.authorization;
  if(typeof key==='string'&&key!==''){
   const bearer='Bearer '+key.trim();
   if(authorization!==undefined&&authorization!==''&&authorization!==bearer)throw new ApiTokenError('invalid_api_key','x-api-key와 Authorization 헤더의 토큰이 다릅니다. 하나만 보내세요.');
   return this.verify(bearer);
  }
  if(Array.isArray(key))throw new ApiTokenError('invalid_api_key','API 토큰이 올바르지 않습니다.');
  return this.verify(authorization);
 }
 /** Tokens (input + output) a token used today (Asia/Seoul), from the counters. */
 async usedToday(id:string):Promise<number>{
  const record=(await this.load()).tokens.find(item=>item.id===id);
  const counters=record?this.countersOf(record):undefined;
  return counters?this.current(counters).today.tokens:0;
 }
 /** The live counters (memory) or, before the first call since start, the stored ones. */
 private countersOf(record:TokenRecord){return this.live.get(record.id)??record.counters;}
 private live=new Map<string,z.infer<typeof ApiTokenCounters>>();
 /**
  * Counts one direct model call (the router calls this when it ends). Kept in memory at once; the file is written at most every
  * `flushMs` (and by `settled`), so a busy token does not rewrite the store on every request.
  */
 recordUsage(id:string,{provider,input,output}:{provider:string;input:number;output:number}):void{
  const record=this.data?.tokens.find(item=>item.id===id);
  if(!record)return;
  const now=this.now(),n=(value:number)=>Number.isFinite(value)&&value>0?Math.round(value):0;
  const counters=this.current(this.countersOf(record)??emptyCounters(seoulDay(now)));
  const key=(provider||'unknown').slice(0,100),entry=counters.providers[key]??{requests:0,input:0,output:0};
  this.live.set(id,{...counters,requests:counters.requests+1,input:counters.input+n(input),output:counters.output+n(output),lastUsedAt:this.iso(now),
   today:{day:counters.today.day,requests:counters.today.requests+1,tokens:counters.today.tokens+n(input)+n(output)},
   providers:{...counters.providers,[key]:{requests:entry.requests+1,input:entry.input+n(input),output:entry.output+n(output)}}});
  this.dirtyCounters.add(id);
  this.flushSoon();
 }
 private dirtyCounters=new Set<string>();
 private flushTimer:ReturnType<typeof setTimeout>|undefined;
 private flushSoon(){
  if(this.flushTimer)return;
  this.flushTimer=setTimeout(()=>{this.flushTimer=undefined;void this.flushCounters();},this.deps.flushMs??5_000);
  this.flushTimer.unref?.();
 }
 private async flushCounters(){
  if(!this.dirtyCounters.size)return;
  const ids=[...this.dirtyCounters];this.dirtyCounters.clear();
  const snapshot=new Map(ids.map(id=>[id,this.live.get(id)]));
  const write=this.update(data=>{for(const [id,counters] of snapshot){const found=data.tokens.find(item=>item.id===id);if(found&&counters)found.counters=structuredClone(counters);}}).catch(error=>{for(const id of ids)this.dirtyCounters.add(id);this.deps.onError?.(error);});
  this.pending.add(write);
  try{await write;}finally{this.pending.delete(write);}
 }

 // ---- router settings and status (llm-router.ts) ----
 async routerSettings():Promise<z.infer<typeof ApiRouterSettings>>{return (await this.load()).router??ApiRouterSettings.parse({});}
 async saveRouterSettings(input:unknown):Promise<z.infer<typeof ApiRouterSettings>>{
  const change=ApiRouterSettingsChange.parse(input??{});
  const previous=await this.routerSettings();
  const next=await this.update(data=>{
   const current=data.router??ApiRouterSettings.parse({}),aliases={...current.aliases},weights={...current.weights};
   for(const [name,target] of Object.entries(change.aliases??{})){if(target===null)delete aliases[name];else aliases[name]=target;}
   for(const [id,weight] of Object.entries(change.weights??{})){if(weight===null)delete weights[id];else weights[id]=weight;}
   if(Object.keys(aliases).length>apiTokenLimits.maxAliases)throw new AppError('invalid_input','별칭은 '+apiTokenLimits.maxAliases+'개까지입니다.',422);
   data.router=ApiRouterSettings.parse({aliases,weights});
   return data.router;
  });
  await this.audit('api_tokens.router',{from:previous,to:next});
  return next;
 }
 private routerReader?:()=>Promise<ApiRouterStatus>;
 /** The router (openai-compat-routes.ts) answers `routerStatus`. */
 attachRouter(reader:()=>Promise<ApiRouterStatus>){this.routerReader=reader;}
 async routerStatus():Promise<ApiRouterStatus>{
  if(this.routerReader)return this.routerReader();
  return {settings:await this.routerSettings(),aliases:[],connections:[],models:[],excluded:{subscription:0,other:0}};
 }
 /** Records the last use (kept in memory at once, written at most once a minute per token). */
 async touch(id:string,via:z.infer<typeof ApiClientNetwork>):Promise<void>{
  const now=this.now(),record=(await this.load()).tokens.find(item=>item.id===id);
  if(!record)return;
  record.lastUsedAt=this.iso(now);record.lastUsedVia=via;
  if(now-(this.touched.get(id)??0)<60_000)return;
  this.touched.set(id,now);
  const write=this.update(data=>{const found=data.tokens.find(item=>item.id===id);if(found){found.lastUsedAt=this.iso(now);found.lastUsedVia=via;}}).catch(error=>this.deps.onError?.(error));
  this.pending.add(write);
  try{await write;}finally{this.pending.delete(write);}
 }
 /** Resolves once every queued write (including last-use updates) reached the file. */
 async settled():Promise<void>{
  if(this.flushTimer){clearTimeout(this.flushTimer);this.flushTimer=undefined;}
  await this.flushCounters();
  await Promise.allSettled([...this.pending]);await this.writing;
 }
 /** The statistics source (openai-compat-routes.ts, which has the journal) answers `usage`. */
 attachUsage(reader:(since:string,sessions:Map<string,string[]>)=>Promise<Map<string,{requests:number;tokens:number}>>){this.usageReader=reader;}
 private usageReader?:(since:string,sessions:Map<string,string[]>)=>Promise<Map<string,{requests:number;tokens:number}>>;
 /** Requests and tokens of every token over the last 7 days; empty before the statistics source is attached. */
 async usage():Promise<ApiTokenUsage>{
  const data=await this.load(),since=this.iso(this.now()-7*86_400_000);
  const found=await this.usageReader?.(since,new Map(data.tokens.map(item=>[item.id,item.sessions]))).catch(error=>{this.deps.onError?.(error);return new Map<string,{requests:number;tokens:number}>();})??new Map<string,{requests:number;tokens:number}>();
  return {days:7,items:data.tokens.map(item=>({id:item.id,requests:Math.round(found.get(item.id)?.requests??0),tokens:Math.round(found.get(item.id)?.tokens??0)}))};
 }
 async rememberSession(id:string,sessionId:string):Promise<void>{
  await this.update(data=>{const found=data.tokens.find(item=>item.id===id);if(found)found.sessions=[...found.sessions.filter(item=>item!==sessionId),sessionId].slice(-200);});
 }
 async ownsSession(id:string,sessionId:string):Promise<boolean>{
  return (await this.load()).tokens.find(item=>item.id===id)?.sessions.includes(sessionId)??false;
 }
}

export interface ApiTokenRouteDeps {
 tokens:ApiTokenService;
 auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;
}
const Id=z.object({id:z.string().regex(/^[A-Za-z0-9_-]{12}$/)});

/** Owner-only routes of 설정 → API 토큰 (each is `deny` for agent credentials in agent-route-policy.ts). */
export function registerApiTokenRoutes(app:FastifyInstance,{tokens,auth}:ApiTokenRouteDeps){
 const owner=async(request:FastifyRequest,reply:FastifyReply,mutation:boolean)=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','API 토큰은 소유자만 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get('/api/api-tokens',async(request,reply)=>{await owner(request,reply,false);return tokens.list();});
 // Registered before /:id routes; a fixed path, owner only (deny for agents in agent-route-policy.ts).
 app.get('/api/api-tokens/usage',async(request,reply)=>{await owner(request,reply,false);return tokens.usage();});
 app.post('/api/api-tokens',async(request,reply)=>{await owner(request,reply,true);return reply.code(201).send(await tokens.create(request.body??{}));});
 app.delete('/api/api-tokens/:id',async(request,reply)=>{await owner(request,reply,true);return {revoked:true,item:await tokens.revoke(Id.parse(request.params).id)};});
 app.put('/api/api-tokens/exposure',async(request,reply)=>{await owner(request,reply,true);return {exposure:await tokens.saveExposure(request.body)};});
 // LLM router (llm-router.ts): candidate connections with their weights and cooling, aliases and router weights. Owner only.
 app.get('/api/api-tokens/router',async(request,reply)=>{await owner(request,reply,false);return tokens.routerStatus();});
 app.put('/api/api-tokens/router',async(request,reply)=>{await owner(request,reply,true);return {settings:await tokens.saveRouterSettings(request.body)};});
 app.patch('/api/api-tokens/:id',async(request,reply)=>{await owner(request,reply,true);return {item:await tokens.change(Id.parse(request.params).id,request.body??{})};});
}
