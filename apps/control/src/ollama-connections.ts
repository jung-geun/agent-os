import {constants} from 'node:fs';
import {mkdir,open,rename,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {
 OLLAMA_CLOUD_URL,OLLAMA_LOCAL_URL,classifyOllamaAddress,isOllamaProvider,normalizeOllamaUrl,ollamaAddressAllowed,ollamaBillingOf,ollamaCacheMs,ollamaConcurrency,
 ollamaFailure,ollamaIsLoopback,ollamaKindOf,ollamaModelDiff,ollamaModelInfo,ollamaModelWarnings,ollamaTierEntry,ollamaTiers,
 type OllamaConnectionStatus,type OllamaFailure,type OllamaKind,type OllamaProbeModel,type OllamaProbeResult,type OllamaProviderId,type OllamaShow,type OllamaTag,type OllamaTier,
} from '@agent-os/contracts/ollama';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './request-headers.ts';
import {currentAgentAuthority} from './agent-principal.ts';
import {boundedJson} from './model-auth-validation.ts';
import type {LoginAuthority} from './model-auth-flows.ts';
import type {ModelConnectionService} from './model-connections.ts';
import {guardedFetch} from './native-web-guard.ts';
import {isSecretRef,resolveSecret} from './secret-ref.ts';
import {autoSlots} from './model-allowlist.ts';
import {SubagentModels,readSubagentModels,subagentModelsFile} from './native-subagent-models.ts';
import {readOllamaSettings,writeOllamaSettings} from './ollama-light.ts';

/*
 * Ollama connections for the owner (docs/ollama.md): the two kinds of packages/contracts/src/ollama.ts.
 *
 *  probe    reads a server before (or after) it is connected: `/api/version`, `/api/tags`, `/api/show` per model and `/api/ps`,
 *           with Ollama's own address rule (loopback, private and public addresses; link-local and metadata refused; the address
 *           that was checked is the one connected to; no redirect is followed). A failure is said in the owner's words.
 *  connect  stores the connection in the provider runtime the agent already uses (packages/providers): `ollama-cloud` with its API
 *           key, `ollama` with its address and, behind a proxy, a Bearer token. Model requests then go through the same worker as
 *           every other provider (streaming, tool calls, thinking, cancel, time limits, failover).
 *  status   the server's models with what each can do (context, tools, vision, thinking), cached for five minutes, with the
 *           models that left the server since AgentOS last saw them.
 *  assign   puts a model in a tier of agent.subagentModels (the owner's explicit choice: Ollama models are never an automatic one).
 *
 * Everything here is owner only (agent-route-policy.ts: deny): an agent can neither create a connection nor point one at another
 * address. The key or token is written only into the connection's private file (0600) by the provider runtime and never returned.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
/** One HTTP exchange with an Ollama server; the default is the guarded client below. Tests give their own. */
export type OllamaHttp=(input:{url:string;method:'GET'|'POST';body?:string;token?:string|undefined;timeoutMs:number;signal?:AbortSignal|undefined})=>Promise<{status:number;text:string}>;

const errorWord=(error:unknown):string=>{
 if(error instanceof AppError){
  if(error.code==='forbidden')return 'DENIED';
  if(error.code==='timeout')return 'TIMEOUT';
  if(error.code==='not_found')return 'ENOTFOUND';
  if(/리다이렉트/.test(error.message))return 'REDIRECT';
  // native-web-guard wraps a socket error as "요청에 실패했습니다: connect ECONNREFUSED 127.0.0.1:11434": only the code is taken.
  return /\b(E[A-Z]{4,}|CERT_[A-Z_]+|[A-Z_]*SELF_SIGNED[A-Z_]*|UNABLE_TO_VERIFY[A-Z_]*|ERR_TLS[A-Z_]*|ERR_SSL[A-Z_]*)\b/.exec(error.message)?.[1]??(/socket hang up/i.test(error.message)?'ECONNRESET':'ERROR');
 }
 const code=error&&typeof error==='object'&&'code' in error&&typeof error.code==='string'?error.code:'';
 const name=error instanceof Error?error.name:'';
 return code||(name==='TimeoutError'||name==='AbortError'?'TIMEOUT':'ERROR');
};
/**
 * The guarded client: http/https only, the host resolved once and the connection pinned to the address that was checked, loopback
 * and private addresses allowed for this request alone (`ollamaAddressAllowed`), link-local and metadata addresses refused like
 * everywhere else, and a redirect answer is an error, never followed (so a token never travels to another host).
 */
export const ollamaHttp:OllamaHttp=async({url,method,body,token,timeoutMs,signal})=>{
 const response=await guardedFetch(url,{
  method,...body!==undefined?{body}:{},timeoutMs,maxRedirects:0,maxBytes:4*1024*1024,signal,
  validateAddress:address=>new URL(url).origin===OLLAMA_CLOUD_URL?classifyOllamaAddress(address)==='public':ollamaAddressAllowed(address),
  headers:{'user-agent':'AgentOS-Ollama/1.0',accept:'application/json',...body!==undefined?{'content-type':'application/json'}:{},...token?{authorization:'Bearer '+token}:{}},
 });
 return {status:response.status,text:response.body.toString('utf8')};
};
const json=(text:string):unknown=>{try{return JSON.parse(text);}catch{return undefined;}};
/** Runs `task` over `items`, at most `limit` at a time, in order of the results. */
async function pooled<T,R>(items:readonly T[],limit:number,task:(item:T)=>Promise<R>):Promise<R[]>{
 const out=new Array<R>(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(next<items.length){const index=next++;out[index]=await task(items[index]!);}}));
 return out;
}

export interface ProbeInput {kind:OllamaKind;/** Normalized base address. */url:string;token?:string|undefined;signal?:AbortSignal|undefined;http?:OllamaHttp|undefined;/** Models inspected with /api/show (the rest are listed without capabilities). */showLimit?:number|undefined}
/** Reads an Ollama server: version, models with their capabilities, models in memory. Never throws for a server failure. */
export async function probeOllama(input:ProbeInput):Promise<OllamaProbeResult>{
 const {kind,url,token,signal}=input,http=input.http??ollamaHttp,started=Date.now();
 const echoesSecret=(value:unknown)=>!!token&&typeof value==='string'&&value.includes(token);
 const base:Pick<OllamaProbeResult,'kind'|'url'|'checkedAt'|'models'|'modelCount'>={kind,url,checkedAt:new Date().toISOString(),models:[],modelCount:0};
 const failed=(reachable:boolean,failure:OllamaFailure,extra:Partial<OllamaProbeResult>={}):OllamaProbeResult=>({...base,ok:false,reachable,...extra,failure,ms:Date.now()-started});
 const why=(part:{error?:string;status?:number})=>ollamaFailure(kind,{...part,url,token:!!token});
 const listTimeout=kind==='cloud'?10_000:5_000;
 // The version first: it answers at once on a live server, so "꺼져 있음" is known without waiting for a long model listing.
 let version:string|undefined;
 try{
  const answer=await http({url:url+'/api/version',method:'GET',token,timeoutMs:listTimeout,signal});
  const body=answer.status===200?json(answer.text) as {version?:unknown}|undefined:undefined;
  if(typeof body?.version==='string'&&!echoesSecret(body.version)&&/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,40}$/.test(body.version))version=body.version;
 }catch(error){
  if(signal?.aborted)throw error;
  return failed(false,why({error:errorWord(error)}));
 }
 let tags:OllamaTag[];
 try{
  const answer=await http({url:url+'/api/tags',method:'GET',token,timeoutMs:listTimeout,signal});
  if(answer.status>=300&&answer.status<400)return failed(true,why({error:'REDIRECT'}),{...version?{version}:{}});
  if(answer.status!==200)return failed(true,why({status:answer.status}),{...version?{version}:{}});
  const body=json(answer.text) as {models?:unknown}|undefined;
  if(!body||!Array.isArray(body.models))return failed(true,why({error:'BAD_RESPONSE'}),{...version?{version}:{}});
  tags=body.models.filter((row):row is OllamaTag=>!!row&&typeof row==='object'&&!echoesSecret(row.name)&&!echoesSecret(row.model)).slice(0,500);
 }catch(error){
  if(signal?.aborted)throw error;
  return failed(false,why({error:errorWord(error)}),{...version?{version}:{}});
 }
 // Capabilities and context length come from /api/show, one request per model; a model that cannot be inspected is still listed.
 const limit=input.showLimit??200,deadline=Date.now()+25_000;
 const shows=await pooled(tags,Math.max(ollamaConcurrency,4),async(tag):Promise<OllamaShow|null>=>{
  const name=typeof tag.name==='string'?tag.name:typeof tag.model==='string'?tag.model:'';
  if(!name||tags.indexOf(tag)>=limit||Date.now()>deadline||signal?.aborted)return null;
  try{
   const answer=await http({url:url+'/api/show',method:'POST',body:JSON.stringify({model:name}),token,timeoutMs:5_000,signal});
   const body=answer.status===200?json(answer.text):undefined;
   return body&&typeof body==='object'?body as OllamaShow:null;
  }catch{return null;}
 });
 if(signal?.aborted)throw signal.reason;
 const seen=new Set<string>(),models:OllamaProbeModel[]=[];
 tags.forEach((tag,index)=>{
  const info=ollamaModelInfo(tag,shows[index]??null);
  if(!info||seen.has(info.id)||Object.values(info).some(echoesSecret))return;
  seen.add(info.id);
  models.push({...info,billing:ollamaBillingOf(kind,info),warnings:ollamaModelWarnings(info)});
 });
 let loaded:string[]|undefined;
 if(kind==='local'){
  try{
   const answer=await http({url:url+'/api/ps',method:'GET',token,timeoutMs:3_000,signal});
   const body=answer.status===200?json(answer.text) as {models?:unknown}|undefined:undefined;
   if(Array.isArray(body?.models))loaded=body.models.flatMap(row=>{const name=row&&typeof row==='object'?(row as {name?:unknown;model?:unknown}).name??(row as {model?:unknown}).model:undefined;return typeof name==='string'&&name&&!echoesSecret(name)?[name.slice(0,200)]:[];}).slice(0,50);
  }catch{/* /api/ps is extra: an older server or a proxy that does not pass it */}
 }
 const modelCount=models.filter(model=>!model.embeddingOnly).length;
 const result:OllamaProbeResult={...base,ok:modelCount>0,reachable:true,models,modelCount,...version?{version}:{},...loaded?{loaded}:{},ms:Date.now()-started};
 if(!modelCount)result.failure=why({error:'NO_MODELS'});
 return result;
}

// ---- the stored connection ----
const Id=z.uuid();
interface Stored {id:string;providerId:OllamaProviderId;kind:OllamaKind;label:string;methodId:string;url:string;token?:string|undefined;models:string[]}
const StoredRow=z.object({
 providerId:z.string(),label:z.string(),methodId:z.string(),status:z.string(),
 routeIdentity:z.object({baseUrl:z.string().optional()}).loose().optional(),
 config:z.object({models:z.object({providers:z.record(z.string(),z.object({baseUrl:z.string().optional(),apiKey:z.unknown().optional()}).loose()).optional()}).loose().optional()}).loose().optional(),
 profiles:z.array(z.object({credential:z.object({type:z.string(),key:z.unknown().optional(),token:z.unknown().optional()}).loose()}).loose()).default([]),
 models:z.array(z.object({id:z.string()}).loose()).optional(),
}).loose();
const State=z.object({seen:z.array(z.string().max(200)).max(1000).default([]),missing:z.array(z.object({id:z.string().max(200),since:z.string().max(40)})).max(100).default([])});
type State=z.infer<typeof State>;
const stateFile='ollama-state.json';

const ProbeBody=z.object({kind:z.enum(['cloud','local']),url:z.string().max(2048).optional(),token:z.string().max(8192).optional()}).strict();
const ConnectBody=ProbeBody.extend({name:z.string().trim().min(1).max(200).optional(),connectionId:Id.optional()}).strict();
const AssignBody=z.object({model:z.string().trim().min(1).max(200),tier:z.enum(ollamaTiers),on:z.boolean()}).strict();
const BackgroundBody=z.object({model:z.string().trim().min(1).max(200).nullable()}).strict();
const invalid=(message:string)=>new AppError('invalid_input',message,422);
/** A key or token as one line without spaces or control characters, or undefined when empty. */
function secretOf(value:string|undefined,what:string):string|undefined{
 const text=value?.trim();
 if(!text)return undefined;
 if(/[\s\u0000-\u001f\u007f]/.test(text))throw invalid(what+'에 공백이나 제어 문자가 있습니다.');
 return text;
}
/** `claude:light`, `openai:light` …: the providers whose automatic slots have this tier, as tier aliases that follow those slots. */
function autoAliases(tier:OllamaTier):string[]{
 const words:Record<string,string>={anthropic:'claude',openai:'openai',google:'gemini'};
 return Object.entries(autoSlots()).flatMap(([provider,slots])=>slots?.[tier]?.length&&words[provider]?[words[provider]+':'+tier]:[]);
}

export interface OllamaServiceOptions {
 /** The provider runtime's private root (…/private/model-providers): where connection files live. */
 privateRoot:string;
 /** The private store with agent.subagentModels and the Ollama switch; without it `assign` and the background switch are refused. */
 store?:Store|undefined;
 /** The hosted service's address (tests point it at a local server). */
 cloudUrl?:string|undefined;
 cacheMs?:number|undefined;now?:(()=>number)|undefined;http?:OllamaHttp|undefined;
 /** Whether `connect` lists the models through the provider worker right away (tests of the hosted kind turn it off: the worker would call ollama.com). */
 discoverOnConnect?:boolean|undefined;
 resolveSecret?:((reference:string)=>Promise<string>)|undefined;
}
export class OllamaConnectionService {
 private readonly cache=new Map<string,{at:number;value:OllamaConnectionStatus}>();
 private readonly inFlight=new Map<string,Promise<OllamaConnectionStatus>>();
 constructor(private readonly models:ModelConnectionService,private readonly options:OllamaServiceOptions){}
 private now(){return this.options.now?.()??Date.now();}
 private cloudUrl(){return this.options.cloudUrl??OLLAMA_CLOUD_URL;}
 /** The address a request names: the hosted service for `cloud`, else the owner's (default the local one), checked by the address rule. */
 private target(kind:OllamaKind,raw:string|undefined):string{
  if(kind==='cloud'){
   if(raw?.trim())throw invalid('Ollama Cloud는 주소를 받지 않습니다 (고정: '+OLLAMA_CLOUD_URL+'). 다른 서버는 "Ollama (로컬/서버)"로 연결하세요.');
   return this.cloudUrl();
  }
  const parsed=normalizeOllamaUrl(raw?.trim()||OLLAMA_LOCAL_URL);
  if(!parsed.ok)throw new AppError(parsed.code,parsed.message,422);
  return parsed.url;
 }
 /** Reads a server the owner typed, before it is connected. */
 async probe(input:unknown,signal?:AbortSignal):Promise<OllamaProbeResult>{
  boundedJson(input,16_384);const body=ProbeBody.safeParse(input);
  if(!body.success)throw invalid('형식: { kind: "cloud" | "local", url?, token? }');
  const {kind}=body.data,token=secretOf(body.data.token,kind==='cloud'?'API 키':'토큰');
  if(kind==='cloud'&&!token)throw invalid('Ollama Cloud API 키를 입력하세요.');
  return probeOllama({kind,url:this.target(kind,body.data.url),token:await this.live(token),signal,http:this.options.http});
 }
 /** The value a key or token names now: a SecretRef is read, anything else is the value itself. */
 private async live(value:string|undefined):Promise<string|undefined>{
  if(!value||!isSecretRef(value))return value;
  try{return (await (this.options.resolveSecret??resolveSecret)(value)).trim()||undefined;}
  catch{throw new AppError('secret_ref_unresolved','참조 해석 실패: 이 키 참조를 지금 읽지 못했습니다.',422);}
 }
 /** Every configured Ollama connection with its server's status (`agentos model ollama list`); one that cannot be read carries its error. */
 async list(options:{refresh?:boolean}={}){
  const items=(await this.models.runtime.connections()).filter(item=>isOllamaProvider(item.providerId)&&item.status==='configured');
  return {items:await Promise.all(items.map(async item=>{
   const base={id:item.id,label:item.label,providerId:item.providerId};
   try{return {...base,status:await this.status(item.id,options)};}
   catch(error){return {...base,error:(error instanceof Error?error.message:'상태를 읽지 못했습니다').slice(0,300)};}
  }))};
 }
 private async readStored(id:string):Promise<Stored>{
  Id.parse(id);
  let raw:unknown;
  try{const file=await open(join(this.options.privateRoot,id,'connection.json'),constants.O_RDONLY|constants.O_NOFOLLOW);try{raw=JSON.parse(await file.readFile('utf8'));}finally{await file.close();}}
  catch{throw new AppError('not_found','이 모델 연결을 찾지 못했습니다.',404);}
  const row=StoredRow.safeParse(raw);
  if(!row.success||!isOllamaProvider(row.data.providerId))throw invalid('Ollama 연결이 아닙니다.');
  if(row.data.status!=='configured')throw new AppError('provider_not_configured','이 Ollama 연결은 해제되어 있습니다.',409);
  const providerId=row.data.providerId,kind=ollamaKindOf(providerId)!,route=row.data.config?.models?.providers?.[providerId];
  const address=kind==='cloud'?this.cloudUrl():row.data.routeIdentity?.baseUrl??route?.baseUrl??OLLAMA_LOCAL_URL;
  // The stored address is checked again on every read: a file edited by hand cannot point the probe at a refused address.
  const parsed=kind==='cloud'?{ok:true as const,url:address}:normalizeOllamaUrl(address);
  if(!parsed.ok)throw new AppError(parsed.code,parsed.message,422);
  const credential=row.data.profiles.map(profile=>profile.credential).find(item=>item.type==='api_key'||item.type==='token');
  const held=credential?.type==='api_key'?credential.key:credential?.type==='token'?credential.token:route?.apiKey;
  let token:string|undefined;
  if(typeof held==='string'&&held.trim()){
   const text:string=held.trim();
   try{token=isSecretRef(text)?await (this.options.resolveSecret??resolveSecret)(text):text;}
   catch{throw new AppError('secret_ref_unresolved','참조 해석 실패: 이 연결의 키 참조를 지금 읽지 못했습니다.',422);}
  }
  return {id,providerId,kind,label:row.data.label,methodId:row.data.methodId,url:parsed.url,token,models:(row.data.models??[]).map(model=>model.id)};
 }
 private async readState(id:string):Promise<State>{
  try{const file=await open(join(this.options.privateRoot,id,stateFile),constants.O_RDONLY|constants.O_NOFOLLOW);try{return State.parse(JSON.parse(await file.readFile('utf8')));}finally{await file.close();}}
  catch{return {seen:[],missing:[]};}
 }
 private async writeState(id:string,state:State):Promise<void>{
  const dir=join(this.options.privateRoot,id),temp=join(dir,'ollama-state.'+randomUUID()+'.tmp');
  try{
   await mkdir(dir,{recursive:true,mode:0o700});
   const file=await open(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{await file.writeFile(JSON.stringify(state));}finally{await file.close();}
   await rename(temp,join(dir,stateFile));
  }catch{await rm(temp,{force:true}).catch(()=>undefined);/* the list of missing models is advisory */}
 }
 private async assignments(providerId:string):Promise<Record<string,OllamaTier[]>>{
  const out:Record<string,OllamaTier[]>={};
  if(!this.options.store)return out;
  const setting=await readSubagentModels(this.options.store),prefix=providerId.toLowerCase()+'/';
  for(const tier of ollamaTiers)for(const entry of setting[tier]??[]){
   const text=typeof entry==='string'?entry.trim():entry.provider+'/'+entry.model;
   if(!text.toLowerCase().startsWith(prefix))continue;
   const model=text.slice(prefix.length);
   (out[model]??=[]).push(tier);
  }
  return out;
 }
 /**
  * The server behind a connection as it is now: its models and what each can do, the ones that left, the tiers the owner put its
  * models in. Read at most once per five minutes unless `refresh`; a failed read is not cached.
  */
 async status(id:string,options:{refresh?:boolean;signal?:AbortSignal}={}):Promise<OllamaConnectionStatus>{
  Id.parse(id);
  const cached=this.cache.get(id),ttl=this.options.cacheMs??ollamaCacheMs;
  if(!options.refresh&&cached&&this.now()-cached.at<ttl){
   // The owner's own choices are never served stale: only what the server said is cached.
   const stored=await this.readStored(id);
   return {...cached.value,cached:true,assigned:await this.assignments(stored.providerId),backgroundModel:await this.backgroundOf(id)};
  }
  const running=this.inFlight.get(id);
  if(running&&!options.refresh)return running;
  const task=this.read(id,options.signal).finally(()=>{if(this.inFlight.get(id)===task)this.inFlight.delete(id);});
  this.inFlight.set(id,task);
  return task;
 }
 private async backgroundOf(id:string):Promise<string|null>{const choice=(await readOllamaSettings(this.options.store)).background;return choice?.connectionId===id?choice.model:null;}
 private async read(id:string,signal?:AbortSignal):Promise<OllamaConnectionStatus>{
  const stored=await this.readStored(id);
  const probe=await probeOllama({kind:stored.kind,url:stored.url,token:stored.token,signal,http:this.options.http});
  const state=await this.readState(id);
  let missing=state.missing;
  if(probe.reachable&&!probe.failure||probe.failure?.code==='ollama_no_models'){
   // Only a listing the server really gave moves models between "seen" and "missing"; a server that is down loses none.
   const live=probe.models.map(model=>model.id),gone=ollamaModelDiff([...state.seen,...state.missing.map(item=>item.id)],live).missing;
   const since=new Date(this.now()).toISOString(),known=new Map(state.missing.map(item=>[item.id,item.since]));
   missing=gone.map(model=>({id:model,since:known.get(model)??since})).slice(0,100);
   const next:State={seen:live.slice(0,1000),missing};
   if(JSON.stringify(next)!==JSON.stringify(state))await this.writeState(id,next);
  }
  const listed=new Set(stored.models);
  const value:OllamaConnectionStatus={...probe,connectionId:id,providerId:stored.providerId,cached:false,missing,
   unlisted:probe.models.filter(model=>!model.embeddingOnly&&!listed.has(model.id)).map(model=>model.id),
   assigned:await this.assignments(stored.providerId),backgroundModel:await this.backgroundOf(id)};
  if(probe.reachable&&!probe.failure)this.cache.set(id,{at:this.now(),value});else this.cache.delete(id);
  return value;
 }
 /** "새로고침": the provider worker lists the models again (the list the agent picks from), then the server is read afresh. */
 async refresh(id:string,authority:LoginAuthority):Promise<OllamaConnectionStatus&{discoverError?:string}>{
  await this.readStored(id);
  let discoverError:string|undefined;
  try{await this.models.discover(id,authority);}catch{discoverError='모델 목록을 갱신하지 못했습니다.';}
  const status=await this.status(id,{refresh:true,signal:authority.signal});
  return {...status,...discoverError&&status.reachable?{discoverError}:{}};
 }
 /**
  * Connects a server: reads it first (a server that cannot be reached, or refuses the key, is not stored), then stores the
  * connection in the provider runtime and lists its models. A reachable server without models is stored with the warning.
  */
 async connect(input:unknown,authority:LoginAuthority){
  boundedJson(input,16_384);const body=ConnectBody.safeParse(input);
  if(!body.success)throw invalid('형식: { kind: "cloud" | "local", url?, token?, name?, connectionId? }');
  await authority.assertCurrent();
  const {kind}=body.data,token=secretOf(body.data.token,kind==='cloud'?'API 키':'토큰'),url=this.target(kind,body.data.url);
  if(kind==='cloud'&&!token)throw invalid('Ollama Cloud API 키를 입력하세요.');
  const providerId:OllamaProviderId=kind==='cloud'?'ollama-cloud':'ollama';
  // A SecretRef (env:, file:, keychain:, op:) is read for the check only; the connection stores the reference, not the value.
  const probe=await probeOllama({kind,url,token:await this.live(token),signal:authority.signal,http:this.options.http});
  if(!probe.ok&&probe.failure?.code!=='ollama_no_models')throw new AppError(probe.failure?.code??'ollama_error',[probe.failure?.message,probe.failure?.hint].filter(Boolean).join(' '),422);
  await authority.assertCurrent();
  const existing=(await this.models.runtime.connections()).filter(item=>item.providerId===providerId&&item.status==='configured');
  let replace=body.data.connectionId;
  if(replace&&!existing.some(item=>item.id===replace))throw new AppError('not_found','바꿀 Ollama 연결을 찾지 못했습니다.',404);
  if(kind==='local'){
   // One connection per server address: a second one would only split the same server's single request queue.
   for(const item of existing){
    if(item.id===replace)continue;
    const other=await this.readStored(item.id).catch(()=>undefined);
    if(other?.url===url)throw new AppError('revision_conflict','이미 같은 주소의 Ollama 연결이 있습니다: '+item.label+'. 토큰을 바꾸려면 그 연결을 해제하고 다시 연결하세요.',409);
   }
   if(replace&&(await this.readStored(replace)).url!==url)throw invalid('연결의 주소는 바꿀 수 없습니다. 새 주소는 새 연결로 추가하고 이전 연결을 해제하세요.');
  }
  const host=(()=>{try{return new URL(url).host;}catch{return url;}})();
  const label=body.data.name??(kind==='cloud'?'Ollama Cloud':ollamaIsLoopback(url)?'Ollama (로컬)':'Ollama ('+host+')');
  // A private or loopback address is approved for this connection's worker only (privateOrigins); a public one needs no approval.
  const privateNetwork=kind==='local'&&(()=>{const literal=normalizeOllamaUrl(url);return literal.ok&&(literal.literal===null||literal.literal==='loopback'||literal.literal==='private');})();
  let connection:{id:string;label:string;providerId:string};
  if(kind==='cloud'){
   replace??=existing.find(item=>item.label===label&&item.methodId.startsWith('import-'))?.id;
   connection=await this.models.importCredential({format:'openclaw-auth-profiles',providerId,profileId:'ollama-cloud:agentos',label,record:{type:'api_key',provider:providerId,key:token},...replace?{connectionId:replace}:{}},authority);
  }else if(token){
   connection=await this.models.importCredential({format:'pi-auth',providerId,profileId:providerId,label,record:{type:'api_key',key:token},localEndpoint:url,allowPrivateNetwork:privateNetwork,...replace?{connectionId:replace}:{}},authority);
  }else{
   if(replace)throw invalid('토큰 없는 연결은 그대로입니다. 바꿀 것이 없습니다.');
   try{
    connection=await this.models.runtime.connect({providerId,methodId:'no-auth',label,providerConfig:{baseUrl:url,models:[]} as never,allowPrivateNetwork:privateNetwork},
     {ask:async()=>{throw new AppError('invalid_input','이 연결은 입력을 받지 않습니다.',422);},notify:async()=>{}},{signal:authority.signal,assertCurrent:authority.assertCurrent});
   }catch(error){throw error instanceof AppError?error:new AppError('provider_error',(error instanceof Error?error.message:'연결을 저장하지 못했습니다').slice(0,400),503);}
  }
  this.cache.delete(connection.id);
  let discovered=false,discoverError:string|undefined,listed=0;
  if(this.options.discoverOnConnect!==false&&probe.modelCount>0){
   try{listed=(await this.models.discover(connection.id,authority)).items.length;discovered=true;}
   catch{discoverError='모델 목록을 읽지 못했습니다.';}
  }
  const warnings=[...probe.failure?[probe.failure.message+' '+probe.failure.hint]:[],...discoverError?['연결은 저장했지만 모델 목록을 읽지 못했습니다: '+discoverError]:[]];
  return {connection:{id:connection.id,providerId,label:connection.label},replaced:!!replace,probe,models:discovered?listed:probe.modelCount,discovered,warnings};
 }
 /**
  * Puts a model of the connection in a tier's candidate list of agent.subagentModels (or takes it out). A tier without a list gets
  * the automatic candidates first (`claude:light` …), so the other providers stay candidates and the Ollama model joins them; taking
  * the last Ollama entry out of a list that is only those automatic candidates removes the list again.
  */
 async assign(id:string,input:unknown,authority:LoginAuthority){
  boundedJson(input,4096);const body=AssignBody.safeParse(input);
  if(!body.success)throw invalid('형식: { model, tier: "light" | "standard" | "heavy" | "frontier", on: boolean }');
  const store=this.options.store;
  if(!store)throw new AppError('service_unavailable','설정 저장소를 쓸 수 없습니다.',503);
  await authority.assertCurrent();
  const stored=await this.readStored(id),{model,tier,on}=body.data;
  if(on&&!stored.models.includes(model))throw invalid('이 연결의 모델 목록에 '+model+'이(가) 없습니다. 먼저 새로고침하세요.');
  const setting=await readSubagentModels(store),entry=ollamaTierEntry(stored.providerId,model),same=(item:NonNullable<typeof setting[typeof tier]>[number])=>typeof item==='string'?item.trim().toLowerCase()===entry.toLowerCase():item.connectionId===id&&item.model===model;
  let list=[...setting[tier]??[]];
  if(on){
   if(!list.length)list=autoAliases(tier);
   if(!list.some(same)){
    if(list.some(item=>typeof item!=='string'))throw invalid('순서를 지정한 등급에는 /models에서 모델을 추가하세요.');
    list.push(entry);
   }
   if(list.length>12)throw invalid('이 등급의 후보가 이미 12개입니다. 설정 › 모델 등급에서 정리하세요.');
  }else{
   list=list.filter(item=>!same(item));
   const auto=autoAliases(tier);
   if(list.length===auto.length&&list.every((item,index)=>item===auto[index]))list=[];
  }
  const next=SubagentModels.parse({...setting,[tier]:list.length?list:undefined});
  const isDefault=next.mode==='spread'&&next.api==='fallback'&&!next.light&&!next.standard&&!next.heavy&&!next.frontier&&!next.exclude.length;
  await store.set(subagentModelsFile,JSON.stringify(isDefault?{}:next));
  return {tier,model,on,list:next[tier]??[],assigned:await this.assignments(stored.providerId)};
 }
 /** Names (or clears) the local model AgentOS's small background requests try first (ollama-light.ts). Off until the owner sets it. */
 async background(id:string,input:unknown,authority:LoginAuthority){
  boundedJson(input,4096);const body=BackgroundBody.safeParse(input);
  if(!body.success)throw invalid('형식: { model: string | null }');
  const store=this.options.store;
  if(!store)throw new AppError('service_unavailable','설정 저장소를 쓸 수 없습니다.',503);
  await authority.assertCurrent();
  const stored=await this.readStored(id),model=body.data.model;
  if(stored.kind!=='local')throw invalid('백그라운드 전환은 로컬 Ollama만 지원합니다.');
  if(model&&!stored.models.includes(model))throw invalid('이 연결의 모델 목록에 '+model+'이(가) 없습니다. 먼저 새로고침하세요.');
  const current=await readOllamaSettings(store);
  if(model)await writeOllamaSettings(store,{...current,background:{connectionId:id,model}});
  else if(current.background?.connectionId===id)await writeOllamaSettings(store,{...current,background:null});
  return {backgroundModel:model};
 }
 /** Forgets what was read about a connection (it was disconnected or replaced). */
 forget(id:string){this.cache.delete(id);}
}

export function registerOllamaRoutes(app:FastifyInstance,{ollama,auth}:{ollama:OllamaConnectionService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 async function owner(request:FastifyRequest,mutation:boolean):Promise<LoginAuthority>{
  const denied=()=>new AppError('forbidden','Ollama 연결은 직접 로그인한 소유자만 관리할 수 있습니다.',403);
  const headers=requestHeaders(request);
  if(currentAgentAuthority()||headers.has('authorization')||headers.has('x-api-key')||/(?:^|;)\s*agent-os-agent\s*=/.test(headers.get('cookie')??'')||headers.get('sec-fetch-site')==='cross-site')throw denied();
  if(!headers.has('cookie'))throw new AppError('unauthorized','Owner sign-in required.',401);
  const check=async()=>{
   const principal=await (mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
   requireOwner(principal);
   if(principal.delegated||currentAgentAuthority())throw denied();
   return principal;
  };
  const principal=await check();
  return {assertCurrent:async()=>{if((await check()).id!==principal.id)throw new AppError('unauthorized','Owner login is no longer active',401);}};
 }
 // Bodies carry a key or token: never logged, never cached (the /api/model- prefix already gets no-store from model-connections.ts).
 const privateRoute={logLevel:'silent' as const,bodyLimit:64*1024};
 app.post('/api/model-connections/ollama/probe',privateRoute,async request=>{await owner(request,true);return ollama.probe(request.body);});
 app.post('/api/model-connections/ollama',privateRoute,async(request,reply)=>{const authority=await owner(request,true);return reply.code(201).send(await ollama.connect(request.body,authority));});
 app.get<{Params:{id:string}}>('/api/model-connections/:id/ollama',{...privateRoute,exposeHeadRoute:false},async request=>{await owner(request,false);return ollama.status(request.params.id);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/ollama/refresh',privateRoute,async request=>{const authority=await owner(request,true);return ollama.refresh(request.params.id,authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/ollama/assign',privateRoute,async request=>{const authority=await owner(request,true);return ollama.assign(request.params.id,request.body,authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/ollama/background',privateRoute,async request=>{const authority=await owner(request,true);return ollama.background(request.params.id,request.body,authority);});
}
/**
 * The same operations for the owner's terminal (`agentos model ollama`, scripts/agentos-cli/ollama-connect.ts). `local` is
 * the owner CLI's own check (cli-routes.ts: the local token file, a direct loopback peer, no browser), so no web session is needed.
 */
export function registerOllamaCliRoutes(app:FastifyInstance,local:(request:FastifyRequest)=>unknown,ollama:OllamaConnectionService){
 const authority:LoginAuthority={assertCurrent:async()=>{}};
 const privateRoute={logLevel:'silent' as const,bodyLimit:64*1024};
 app.get('/api/cli/ollama',{...privateRoute,exposeHeadRoute:false},async request=>{local(request);return ollama.list({refresh:(request.query as {refresh?:string}|undefined)?.refresh==='1'});});
 app.post('/api/cli/ollama/probe',privateRoute,async request=>{local(request);return ollama.probe(request.body);});
 app.post('/api/cli/ollama/connect',privateRoute,async(request,reply)=>{local(request);return reply.code(201).send(await ollama.connect(request.body,authority));});
 app.post<{Params:{id:string}}>('/api/cli/ollama/:id/refresh',privateRoute,async request=>{local(request);return ollama.refresh(request.params.id,authority);});
 app.post<{Params:{id:string}}>('/api/cli/ollama/:id/assign',privateRoute,async request=>{local(request);return ollama.assign(request.params.id,request.body,authority);});
 app.post<{Params:{id:string}}>('/api/cli/ollama/:id/background',privateRoute,async request=>{local(request);return ollama.background(request.params.id,request.body,authority);});
}
/** The class of the address a stored or typed Ollama address names, for the CLI and tests ("사설 네트워크(LAN)"). */
export const ollamaAddressClass=(url:string)=>{try{return classifyOllamaAddress(new URL(url).hostname);}catch{return 'invalid' as const;}};
