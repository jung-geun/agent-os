import {gatedModel,isOpenAIChatGPT,modelAccessText,modelAccessUnchanged} from '@agent-os/contracts/openai-model-access';
import {RateLimitFacts} from '@agent-os/contracts/rate-limit';
import {classifyRateLimit,limitSentence} from './rate-limits.ts';
import {randomUUID,createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,rmdir} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {AppError,ModelSpec,type AgentProfile,type ModelStreamRequest,type ModelStreamEvent} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {NativeEffort,supportedEfforts} from '@agent-os/contracts/native-agent';
import {ANTHROPIC_OAUTH_SCOPE,ProviderCatalogRuntime,describePlan,exchangeAnthropicCode,fetchAnthropicProfile,parseAnthropicCode,parseCredentialImport,providerLabel,startAnthropicLogin,type ClaudeOAuthIdentity,type ConnectionInput,type ConnectionInfo,type ConnectionIssue,type Model,type ProviderInventoryEntry} from '@agent-os/providers';
import {assertClaudeOAuthReconnect,sameClaudeOAuthIdentity,storedClaudeOAuthIdentity} from '@agent-os/providers/anthropic-oauth';
import {describeProviderFailure,isWorkerFailure,parseProviderFailure} from '@agent-os/providers/provider-errors';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {boundedJson,parseModelRequest} from './model-auth-validation.ts';
import {ModelAuthFlow,loginFailure,type LoginAuthority} from './model-auth-flows.ts';
import {isSecretRef,resolveSecret} from './secret-ref.ts';
import {ProviderHealth,reauthenticationCode,reauthenticationMessage,type ConnectionHealth} from './provider-health.ts';
import {checkModelOrder,type ConnectionCheckResult} from '@agent-os/contracts/model-connection-guide';
import {ollamaFirstCallTimeoutMs} from '@agent-os/contracts/ollama';

type SafeModel=z.infer<typeof ModelSpec>;
type StreamAuthority={signal:AbortSignal;assertCurrent:()=>Promise<void>};
const Id=z.uuid(),ProviderId=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const Input=z.object({providerId:ProviderId,methodId:z.string().min(1).max(256),name:z.string().trim().min(1).max(200).optional(),config:z.object({environment:z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),z.string().max(65536)).optional(),serviceAccount:z.record(z.string(),z.unknown()).optional(),providerConfig:z.record(z.string(),z.unknown()).optional(),allowPrivateNetwork:z.boolean().optional()}).strict().optional()}).strict();
/** A default reasoning level the model's metadata may name (no bundled manifest does yet): used for the `auto` effort when valid. */
function metadataEffort(model:Model):string|undefined{
 const value=model as unknown as {defaultThinkingLevel?:unknown;defaultReasoningEffort?:unknown;compat?:{defaultReasoningEffort?:unknown}};
 const named=[value.defaultThinkingLevel,value.defaultReasoningEffort,value.compat?.defaultReasoningEffort].find(item=>typeof item==='string');
 return typeof named==='string'&&NativeEffort.safeParse(named).success&&supportedEfforts(model).includes(named as NativeEffort)?named:undefined;
}
function safeModel(model:Model):SafeModel{const fallback=metadataEffort(model);return ModelSpec.parse({id:model.id,name:model.name,api:model.api,provider:model.provider,contextWindow:model.contextWindow,maxTokens:model.maxTokens,reasoning:model.reasoning,input:model.input,cost:{input:model.cost.input,output:model.cost.output,cacheRead:model.cost.cacheRead,cacheWrite:model.cost.cacheWrite},efforts:supportedEfforts(model),...fallback?{defaultEffort:fallback}:{}});}
/**
 * The models of a connection that fit AgentOS's model contract; one that does not (an empty name, an input kind or a limit the
 * contract does not take) is left out with a reason instead of failing the whole list.
 */
function safeModels(models:readonly Model[]):{models:SafeModel[];issues:ConnectionIssue[]}{
 const out:SafeModel[]=[],issues:ConnectionIssue[]=[];
 for(const model of models){try{out.push(safeModel(model));}catch{issues.push({code:'model_invalid',message:'모델 정보가 AgentOS 모델 형식과 맞지 않아 뺐습니다',...typeof model?.id==='string'?{modelId:model.id.slice(0,120)}:{}});}}
 return {models:out,issues};
}
function safeConnection(connection:ConnectionInfo){return {id:connection.id,providerId:connection.providerId,label:connection.label,methodId:connection.methodId,status:connection.status,verification:connection.verification,createdAt:connection.createdAt,...(connection.verifiedAt?{verifiedAt:connection.verifiedAt}:{}),...(connection.plan?{plan:connection.plan}:{}),...(connection.account?{account:connection.account}:{}),...(connection.modelAccess?{modelAccess:connection.modelAccess}:{}),...(connection.secretRef?{secretRef:connection.secretRef}:{})};}
function safeInventory(provider:ProviderInventoryEntry){return {id:provider.id,pluginId:provider.pluginId,label:provider.label,aliases:provider.aliases,categories:provider.categories,chat:provider.chat,source:provider.source,packageName:provider.packageName,packageVersion:provider.packageVersion,envVars:provider.envVars,authMethods:provider.authMethods.map(method=>({id:method.id,label:method.label,kind:method.kind})),discovery:provider.discovery,models:provider.models.map(safeModel)};}
function providerError(error:unknown):AppError{
 if(error instanceof AppError)return error;
 const safe=loginFailure(error),messages:Record<string,string>={
  provider_import_invalid:'Unsupported or malformed selected credential. Use inline OpenClaw auth-profiles or Pi auth.json credentials; native CLI stores, secret references, commands and custom OAuth endpoints are not imported.',
  provider_import_reference_invalid:'Command/environment references and non-secret provider markers are unsupported. Supply literal inline credential material; no host command or environment lookup is performed.',
  provider_import_unavailable:'This provider has no official portable OAuth refresh. Use its supported central sign-in or API key; native CLI credentials are not interchangeable.',
  provider_auth_identity_mismatch:'The selected credential provider must match the connection exactly; subscription and API identities are not remapped.',
  provider_reauthentication_required:'The selected credential cannot be refreshed. Supply a current credential or sign in again.',
  provider_quota_unavailable:'The provider did not report quota windows for this connection; sign in again if its token expired.',
  provider_unavailable:'This exact provider identity is not supported by the pinned OpenClaw runtime. Select a supported official profile; credentials are not remapped to another provider.',
  // The host stopped a model stream that stayed silent too long (packages/providers/src/index.ts); the text is fixed words only.
  provider_timeout:'모델 공급자 오류: 응답 대기 시간 초과 — 공급자가 오래 아무것도 보내지 않아 요청을 멈췄습니다. 다시 시도하면 됩니다. [provider_timeout · stream idle timeout]',
 };
 const notConfigured=['provider_not_connected','provider_not_configured','provider_credentials_required'].includes(safe.code);
 // A classified provider failure (provider-diagnosis.ts) says what the owner has to fix: the key, the model, the stored settings.
 const ownerFix=['provider_auth','provider_not_found','provider_invalid_request','provider_billing','provider_connection_unreadable','provider_api_unsupported','provider_storage_error','provider_claude_identity_mismatch','provider_route_changed'].includes(safe.code);
 return new AppError(notConfigured?'provider_not_configured':safe.code,notConfigured?'The selected provider connection is not configured':messages[safe.code]??safe.message,notConfigured||safe.code==='provider_aborted'||safe.code.endsWith('_busy')?409:safe.code==='provider_rate_limited'?429:ownerFix||safe.code==='model_unavailable'||safe.code.endsWith('_invalid')||safe.code.endsWith('_required')||safe.code.endsWith('_unavailable')||safe.code==='provider_auth_identity_mismatch'?422:503);
}

/** A failed quota reading the owner has to act on (sign in again, a refused key); anything else passes and is read again later. */
function quotaNeedsOwner(code:string){return ['provider_reauthentication_required','provider_auth','provider_billing','provider_auth_identity_mismatch'].includes(code);}
/** Short Korean words for a late quota reading, without the model-stream wording of provider_timeout. */
function quotaDelayReason(failure:AppError){
 if(failure.code==='provider_timeout')return '공급자가 제때 답하지 않음';
 if(failure.code==='provider_rate_limited')return '공급자가 잠시 요청을 제한함';
 if(failure.code==='provider_network')return '공급자에 연결하지 못함';
 return failure.message.replace(/\s+/g,' ').trim().slice(0,160)||'일시적인 오류';
}
/** `promise`, or the signal's reason as soon as it aborts (the promise keeps running). */
function untilAborted<T>(promise:Promise<T>,signal:AbortSignal):Promise<T>{
 if(signal.aborted)return Promise.reject(signal.reason);
 return new Promise<T>((resolve,reject)=>{const stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});promise.then(value=>{signal.removeEventListener('abort',stop);resolve(value);},error=>{signal.removeEventListener('abort',stop);reject(error);});});
}

export class ModelConnectionService {
 readonly runtime:ProviderCatalogRuntime;
 private readonly flows=new Map<string,ModelAuthFlow>();
 private readonly epochs=new Map<string,number>();
 private readonly unavailable=new Set<string>();
 private readonly active=new Map<string,Set<AbortController>>();
 private readonly connecting=new Map<string,string>();
 private readonly cancellations=new Map<string,Promise<void>>();
 private readonly inspected=new Set<string>();
 private readonly claudeLogins=new Map<string,{ownerId:string;sessionKey:string;verifier:string;state:string;expiresAt:number;connectionId?:string}>();
 private closed=false;
 /** Connections and models set aside after a failed request (provider-health.ts): the router and failover skip them while others can serve. */
 readonly health:ProviderHealth;
 /**
  * The last quota read that needs the owner (a refused sign-in), shown with the connection as a problem until a reading or a model
  * reply succeeds; it never sets the connection aside.
  */
 private readonly quotaFailures=new Map<string,ConnectionIssue>();
 /**
  * A quota read that failed for a passing reason (no answer in time, network, provider busy): the last good reading stays shown and
  * the card says quietly that it is late and will be read again (agents read again after 10 minutes). Cleared like quotaFailures.
  */
 private readonly quotaDelays=new Map<string,{at:number;reason:string}>();
 /** Records a failed quota reading: the owner's problem (sign in again) as a problem, anything passing as a quiet delay. */
 private noteQuotaFailure(id:string,error:unknown){
  if(error instanceof AppError)return;
  const failure=providerError(error);
  if(['provider_quota_unavailable','provider_aborted','provider_connection_changed','provider_not_configured','provider_runtime_closed'].includes(failure.code))return;
  if(quotaNeedsOwner(failure.code)){this.quotaDelays.delete(id);this.quotaFailures.set(id,{code:'quota_read_failed',message:('한도 조회 실패: '+failure.message).slice(0,300)});return;}
  this.quotaDelays.set(id,{at:Date.now(),reason:quotaDelayReason(failure)});
 }
 /**
  * The last request that worked and the last that failed, per connection (any failure, also quota and billing ones that never set a
  * connection aside), so the connection screen and `agentos connect --check` can say "마지막 성공 10:42 · 마지막 실패 10:51 크레딧 부족".
  * In memory only: a restart starts empty ("확인 전").
  */
 private readonly activity=new Map<string,{lastOkAt?:number;lastFailure?:{at:number;code:string;reason:string}}>();
 private noteOk(id:string){const entry=this.activity.get(id)??{};entry.lastOkAt=Date.now();this.activity.set(id,entry);this.quotaFailures.delete(id);this.quotaDelays.delete(id);}
 protected activityOf(id:string){const entry=this.activity.get(id);if(!entry)return undefined;return {...entry.lastOkAt?{lastOkAt:new Date(entry.lastOkAt).toISOString()}:{},...entry.lastFailure?{lastFailure:{at:new Date(entry.lastFailure.at).toISOString(),code:entry.lastFailure.code,reason:entry.lastFailure.reason}}:{}};}
 /** API keys may be SecretRefs (secret-ref.ts): the provider worker asks this process to resolve them when a request needs the key. */
 private readonly privateRoot:string;
 private readonly secrets:(reference:string)=>Promise<string>;
 private notifyReauthentication:((text:string)=>Promise<unknown>)|undefined;
 setReauthenticationNotice(notify:(text:string)=>Promise<unknown>){this.notifyReauthentication=notify;}
 constructor(privateRoot:string,options:{resolveSecret?:(reference:string)=>Promise<string>;quarantineMs?:number;now?:()=>number}={}){this.privateRoot=privateRoot;this.secrets=options.resolveSecret??resolveSecret;this.runtime=new ProviderCatalogRuntime({privateRoot,resolveSecret:this.secrets});this.health=new ProviderHealth({...options.quarantineMs!==undefined?{ttlMs:options.quarantineMs}:{},...options.now?{now:options.now}:{}});}
 /**
  * Control-internal only, never routed: the plain API key of an API-key connection, for an owner-approved remote agent "모델 연결" job
  * (remote-agents-models.ts), which hands it to SSH stdin. Subscription logins (OAuth, tokens, imported logins) are refused: a second
  * machine refreshing the same token can sign this Mac out. A SecretRef key is resolved here. Errors are fixed words, never the value.
  */
 async remoteApiKey(id:string):Promise<{providerId:string;label:string;key:string}>{
  Id.parse(id);
  const refused=(message:string)=>new AppError('invalid_input',message,422);
  if(this.closed)throw new AppError('service_unavailable','Model connection service is closed',503);
  let raw:unknown;
  try{const file=await open(join(this.privateRoot,id,'connection.json'),constants.O_RDONLY|constants.O_NOFOLLOW);try{raw=JSON.parse(await file.readFile('utf8'));}finally{await file.close();}}
  catch{throw new AppError('provider_not_configured','이 모델 연결을 읽지 못했습니다 (지워졌거나 손상됨)',409);}
  const row=z.object({providerId:ProviderId,label:z.string(),methodId:z.string(),status:z.string(),environment:z.record(z.string(),z.unknown()).default({}),profiles:z.array(z.object({credential:z.object({type:z.string(),provider:z.string().optional(),key:z.unknown().optional()}).loose()}).loose()).default([])}).loose().safeParse(raw);
  if(!row.success)throw new AppError('provider_not_configured','이 모델 연결의 형식을 읽지 못했습니다',409);
  const value=row.data;
  if(value.status!=='configured')throw new AppError('provider_not_configured','이 모델 연결은 지금 끊겨 있습니다',409);
  if(value.methodId!=='api-key'&&value.methodId!=='import-api_key')throw refused('API 키 연결이 아니라 원격에 넣지 않습니다 (구독 로그인·가져온 로그인은 옮기지 않음)');
  if(value.profiles.some(profile=>profile.credential.type!=='api_key'))throw refused('이 연결에는 API 키가 아닌 자격 증명이 있어 원격에 넣지 않습니다');
  const fromProfile=value.profiles.find(profile=>profile.credential.type==='api_key'&&(profile.credential.provider===undefined||profile.credential.provider===value.providerId))?.credential.key;
  const fromEnvironment=Object.entries(value.environment).find(([name,item])=>/_API_KEY$/.test(name)&&typeof item==='string'&&item.trim())?.[1];
  const stored=typeof fromProfile==='string'&&fromProfile.trim()?fromProfile:typeof fromEnvironment==='string'?fromEnvironment:undefined;
  if(!stored)throw refused('이 연결에서 API 키를 찾지 못했습니다');
  let key:string;
  try{key=isSecretRef(stored)?await this.secrets(stored.trim()):stored;}catch{throw new AppError('secret_ref_unresolved','참조 해석 실패: 이 연결의 키 참조를 지금 읽지 못했습니다',422);}
  if(!key.trim())throw refused('이 연결의 API 키가 비어 있습니다');
  return {providerId:value.providerId,label:value.label,key:key.trim()};
 }
 /** One owner-only, empty directory per incident. mkdir claims the notice across overlapping Control generations. */
 private reauthenticationPath(id:string){return join(this.privateRoot,Id.parse(id),'reauthentication-required');}
 private async reauthenticationHealth(id:string,label:string):Promise<ConnectionHealth|undefined>{
  try{
   const marker=await lstat(this.reauthenticationPath(id));
   if(marker.isDirectory())return {state:'reauthentication_required',code:reauthenticationCode,reason:reauthenticationMessage(label),since:marker.mtime.toISOString()};
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 private async markReauthentication(id:string,label:string){
  try{await mkdir(this.reauthenticationPath(id),{mode:0o700});}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')console.error('Could not persist sign-in status for connection '+id);return;}
  // Do not hold the failing request open while owner notification is delivered.
  void this.notifyReauthentication?.(reauthenticationMessage(label)).catch(()=>console.error('Could not deliver sign-in notice for connection '+id));
 }
 private async clearReauthentication(id:string){
  try{await rmdir(this.reauthenticationPath(id));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 private async requireSignedIn(connection:ConnectionInfo){
  const health=await this.reauthenticationHealth(connection.id,connection.label);
  if(health)throw new AppError(reauthenticationCode,health.reason,409);
 }
 async catalog(){try{return {version:'2026.10.9',items:(await this.runtime.inventory()).map(safeInventory)};}catch(error){throw providerError(error);}}
 /**
  * Every connection with its models. Isolation, item by item: a connection whose file cannot be read, or whose models cannot be
  * listed, is shown as disconnected with the reason in `issues`; a model row that does not fit is left out with a reason; a
  * connection a recent request found broken carries `health` (quarantined until …). None of them hides the healthy connections or
  * blocks the agent.
  */
 /** Arena shadow catalogue: local rows and bundled manifests only. Do not call connections(), which inspects provider usage. */
 async arenaConnections():Promise<import('./model-arena-rules.ts').ArenaConnection[]>{
  return Promise.all((await this.runtime.connections()).map(async connection=>{
   const modelList=await this.runtime.modelsChecked(connection.id).then(value=>safeModels(value.models).models,()=>[]);
   const refusals=this.health.unavailable(connection.id)??[];
   const models=modelList.filter(model=>!refusals.some(item=>item.id===model.id&&Date.parse(item.until)>Date.now()));
   const status=this.unavailable.has(connection.id)||(await this.reauthenticationHealth(connection.id,connection.label).catch(()=>undefined))?'disconnected':connection.status;
   return {providerId:connection.providerId,status,models};
  }));
 }
 /** Stored public connection data only; does not inspect accounts or contact providers. */
 async automationConnectionSnapshot(){return this.runtime.connections();}
 async connections(){
  try{
   const items=[];
   for(const connection of await this.runtime.connections()){
    const permanent=await this.reauthenticationHealth(connection.id,connection.label).catch(()=>undefined);
    if(!permanent)this.inspectInBackground(connection);
    const health=permanent??this.health.get(connection.id),quota=this.quotaFailures.get(connection.id),delay=this.quotaDelays.get(connection.id);
    const activity=this.activityOf(connection.id),unavailableModels=this.health.unavailable(connection.id);
    const base={...safeConnection(connection),...(this.unavailable.has(connection.id)?{status:'disconnected' as const}:{}),...(health?{health}:{}),...(unavailableModels?{unavailableModels}:{}),...(activity?{activity}:{}),...(delay?{quotaDelay:{at:new Date(delay.at).toISOString(),reason:delay.reason}}:{})};
    const known=[...connection.issues??[],...quota?[quota]:[]];
    if(connection.status==='disconnected'&&connection.issues?.length){items.push({...base,models:[],issues:known});continue;}
    try{
     const checked=await this.runtime.modelsChecked(connection.id),listed=safeModels(checked.models),issues=[...known,...checked.issues,...listed.issues];
     items.push({...base,models:listed.models,...issues.length?{issues}:{}});
    }catch(error){
     const failure=loginFailure(error);
     console.error('Model connection '+connection.id+' models are unavailable: '+failure.code);
     items.push({...base,status:'disconnected' as const,models:[],issues:[...known,{code:failure.code,message:failure.message}]});
    }
   }
   return {items};
  }catch(error){throw providerError(error);}
 }
 /** Records a failed provider request against the connection (or one of its models) when it is the connection's fault. Never throws. */
 private noteFailure(connectionId:string,providerId:string|undefined,modelId:string|undefined,code:string|null|undefined,message:string|null|undefined,refusal?:unknown){
  try{
   // A failed model reply carries the worker's classification; the reason shown is the Korean description of it.
   // The runtime's code of a failed reply is often only the HTTP status or the provider's status (Gemini answers a refused key
   // with INVALID_ARGUMENT); the worker's classification decides (its type says auth or not found) and gives the code shown.
   const failure=isWorkerFailure(message)?parseProviderFailure(message):undefined;
   // What kind of limit a 429 was (rate-limits.ts): a burst is not shown as a used-up allowance.
   const facts=RateLimitFacts.safeParse(refusal);
   const reason=facts.success&&failure?.type!=='billing_error'?'모델 공급자 오류: '+limitSentence(classifyRateLimit(facts.data,{provider:providerId,model:modelId}),{provider:providerLabel(providerId),model:modelId,now:Date.now()}):failure?describeProviderFailure(failure,providerLabel(providerId)):message;
   const shownCode=failure?.code&&failure.code!=='provider_error'?failure.code:code;
   const entry=this.activity.get(connectionId)??{};entry.lastFailure={at:Date.now(),code:(shownCode||'provider_error').slice(0,100),reason:String(reason||message||shownCode||'연결 문제').replace(/\s+/g,' ').trim().slice(0,300)};this.activity.set(connectionId,entry);
   const level=this.health.fail(connectionId,{code:shownCode,message,reason,modelId});
   if(level)console.error('Model connection '+connectionId+(level==='model'&&modelId?' model '+modelId:'')+' set aside: '+(code??'error'));
  }catch{/* health is advisory */}
 }
 /** A provider stream with its outcome recorded in `health`: a finished reply clears the connection, a failure that is its fault sets it aside. */
 protected async *watched(connectionId:string,providerId:string|undefined,modelId:string,stream:AsyncIterable<ModelStreamEvent>,signal?:AbortSignal):AsyncIterable<ModelStreamEvent>{
  try{
   for await(const event of stream){
    if(event.type==='done'){this.health.ok(connectionId,modelId);this.noteOk(connectionId);}
    else if(event.type==='error'&&event.reason==='error'){const failed=event.error as {errorCode?:string;errorMessage?:string;rateLimit?:unknown};this.noteFailure(connectionId,providerId,modelId,failed.errorCode,failed.errorMessage,failed.rateLimit);}
    yield event;
   }
  }catch(error){
   // Errors the caller raised itself (an AppError from its authority: the agent was switched off, the run was cancelled) are not the connection's.
   if(!(error instanceof AppError)&&!signal?.aborted){
    const failure=loginFailure(error);
    if(failure.code===reauthenticationCode){
     const connection=await this.runtime.getConnection(connectionId).catch(()=>undefined);
     if(connection?.status==='configured'&&!signal?.aborted){
      await this.markReauthentication(connectionId,connection.label);
      throw new AppError(reauthenticationCode,reauthenticationMessage(connection.label),409);
     }
    }
    this.noteFailure(connectionId,providerId,modelId,failure.code,failure.message);
   }
   throw error;
  }
 }
 /** A stored Claude token nobody has asked yet is checked once in the background, so the list can name its account without a new sign-in. */
 private inspectInBackground(connection:ConnectionInfo){
  if(connection.status!=='configured'||connection.providerId!=='anthropic'||connection.account||this.inspected.has(connection.id)||this.unavailable.has(connection.id))return;
  this.inspected.add(connection.id);
  const scoped=this.scoped(connection.id,{assertCurrent:async()=>{if(this.closed)throw new AppError('service_unavailable','Model connection service is closed',503);}});
  void this.runtime.inspectAccount(connection.id,scoped.authority).catch(()=>undefined).finally(()=>scoped.release());
 }
 async inspect(id:string,authority:LoginAuthority){Id.parse(id);await this.connection(id);const scoped=this.scoped(id,authority);try{await scoped.authority.assertCurrent();return safeConnection(await this.runtime.inspectAccount(id,scoped.authority));}catch(error){throw providerError(error);}finally{scoped.release();}}
 /**
  * Reads the subscription quota a connection reports: a Claude sign-in from its quota endpoint (else a one-token request on the
  * cheapest listed model), a ChatGPT sign-in from its quota endpoint. The reading is bounded by its own short timeouts and finishes
  * even when the caller stops waiting (the agents' 20 s); its outcome is recorded when it ends. A passing failure returns the last
  * reading with `quotaDelay` instead of an error; a refused sign-in is an error the owner has to fix.
  * `withoutRequest` never falls back to the one-token request (window-opener.ts: that request would start the window it asks about).
  */
 async usage(id:string,authority:LoginAuthority,{withoutRequest=false}:{withoutRequest?:boolean}={}){
  Id.parse(id);const connection=await this.connection(id);
  await this.requireSignedIn(connection);
  let model:Model|undefined;
  if(connection.providerId==='anthropic'&&!withoutRequest){const models=await this.runtime.models(id);model=models.find(item=>/haiku/i.test(item.id))??models[0];if(!model&&connection.methodId!=='import-oauth')throw new AppError('model_unavailable','This connection lists no model to measure quota with',422);}
  const scoped=this.scoped(id,authority);
  try{
   await scoped.authority.assertCurrent();
   const reading=this.runtime.checkUsage(id,model?.id,{assertCurrent:async()=>{if(this.closed)throw new AppError('service_unavailable','Model connection service is closed',503);}}).then(info=>{
    // A quota reading proves the token works now.
    this.health.ok(id);this.noteOk(id);return safeConnection(info);
   },async error=>{if(!this.closed&&this.epoch(id)===scoped.epoch){
    if(loginFailure(error).code===reauthenticationCode)await this.markReauthentication(id,connection.label);
    this.noteQuotaFailure(id,error);
   }throw error;});
   reading.catch(()=>undefined);
   return await untilAborted(reading,scoped.authority.signal);
  }catch(error){
   const failure=providerError(error);
   if(failure.code===reauthenticationCode)throw new AppError(reauthenticationCode,reauthenticationMessage(connection.label),409);
   const delay=this.quotaDelays.get(id);
   if(!(error instanceof AppError)&&delay&&!quotaNeedsOwner(failure.code))return {...safeConnection(connection),quotaDelay:{at:new Date(delay.at).toISOString(),reason:delay.reason}};
   throw failure;
  }finally{scoped.release();}
 }
 /**
  * Spends one reset pass of a subscription connection (packages/providers reset-passes.ts): one request to the provider, never
  * retried. Only reset-passes.ts calls this, after its own checks (mode, a fresh reading, one use per pass, the audit).
  */
 async useResetPass(id:string,input:{passId:string;requestId:string},authority:LoginAuthority){
  Id.parse(id);await this.connection(id);const scoped=this.scoped(id,authority);
  try{await scoped.authority.assertCurrent();return await this.runtime.useResetPass(id,input,scoped.authority);}catch(error){throw providerError(error);}finally{scoped.release();}
 }
 async rename(id:string,input:unknown,authority:LoginAuthority){
  Id.parse(id);boundedJson(input,4096);const body=z.object({name:z.string().trim().min(1).max(200)}).strict().safeParse(input);
  if(!body.success)throw new AppError('invalid_input','Enter a connection name of 1 to 200 characters',422);
  await this.connection(id);const scoped=this.scoped(id,authority);
  try{await scoped.authority.assertCurrent();return safeConnection(await this.runtime.renameConnection(id,body.data.name,scoped.authority));}catch(error){throw providerError(error);}finally{scoped.release();}
 }
 async models(id:string){try{const connection=await this.connection(Id.parse(id));const {models,issues}=await this.runtime.modelsChecked(id);return {items:safeModels(models).models,...issues.length?{issues}:{},verification:connection.verification,...(connection.verifiedAt?{verifiedAt:connection.verifiedAt}:{})};}catch(error){throw providerError(error);}}
 private async connection(id:string){if(this.closed||this.unavailable.has(id))throw new AppError('provider_not_configured','The selected connection is disconnected or reconnecting',409);const connection=(await this.runtime.connections()).find(item=>item.id===id);if(!connection||connection.status!=='configured')throw new AppError('provider_not_configured','The selected provider connection is not configured',409);return connection;}
 private epoch(id:string){return this.epochs.get(id)??0;}
 private revoke(id:string){this.inspected.delete(id);this.epochs.set(id,this.epoch(id)+1);this.unavailable.add(id);for(const controller of this.active.get(id)??[])controller.abort(new AppError('provider_not_configured','Provider connection was disconnected or replaced',409));}
 private async revokeLogin(id:string){this.revoke(id);const epoch=this.epoch(id);try{await this.runtime.disconnect(id,{assertCurrent:async()=>{if(this.epoch(id)!==epoch)throw new AppError('provider_aborted','Connection revocation was superseded',409);}});}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
 private scoped(id:string,authority:LoginAuthority){const epoch=this.epoch(id),controller=new AbortController();const set=this.active.get(id)??new Set<AbortController>();set.add(controller);this.active.set(id,set);const signal=authority.signal?AbortSignal.any([controller.signal,authority.signal]):controller.signal;return {epoch,authority:{signal,assertCurrent:async()=>{signal.throwIfAborted();await authority.assertCurrent();if(this.closed||this.epoch(id)!==epoch||this.unavailable.has(id))throw new AppError('provider_not_configured','Provider connection authority has changed',409);signal.throwIfAborted();}},release:()=>{set.delete(controller);if(!set.size)this.active.delete(id);}};}
 async resolveProfile(profile:AgentProfile):Promise<AgentProfile['modelSpec']>{
  try{
   if(profile.harness!=='pi'||profile.authMode!=='connection'||!profile.modelConnectionId||!profile.model||profile.modelEndpoint)throw new AppError('invalid_input','A Pi connection profile must pin exactly one connection and model',422);
   const connection=await this.connection(profile.modelConnectionId);
   if(connection.providerId!==profile.provider)throw new AppError('model_unavailable','The profile provider does not match its pinned connection',422);
   const model=await this.runtime.resolveModel(connection.id,profile.model);
   if(!model)throw new AppError('model_unavailable','The selected model is absent from this connection catalog; discover models or select another model',422);
   const spec=safeModels([model]).models[0];
   if(!spec)throw new AppError('model_unavailable','The selected model does not fit the model contract; discover models or select another model',422);
   if(profile.modelSpec&&(profile.modelSpec.id!==spec.id||profile.modelSpec.provider!==spec.provider||profile.modelSpec.api!==spec.api))throw new AppError('model_unavailable','The pinned model routing identity has changed',409);
   return spec;
  }catch(error){throw providerError(error);}
 }
 async *stream(profile:AgentProfile,request:ModelStreamRequest,authority:StreamAuthority):AsyncIterable<ModelStreamEvent>{
  await authority.assertCurrent();if(!profile.modelSpec)throw new AppError('model_unavailable','The session is missing its pinned model snapshot',422);const spec=await this.resolveProfile(profile);if(!spec)throw new AppError('model_unavailable','Selected model is unavailable',422);
  const parsed=parseModelRequest(request,Math.min(spec.maxTokens,profile.limits.maxTokens,2000000));const scoped=this.scoped(profile.modelConnectionId!,authority);
  try{
   await scoped.authority.assertCurrent();
   for await(const event of this.watched(profile.modelConnectionId!,profile.provider,profile.model!,this.runtime.stream(profile.modelConnectionId!,profile.model!,parsed.context,parsed.options,scoped.authority),authority.signal)){
    await scoped.authority.assertCurrent();
    // The provider boundary strips SDK exception bodies before emitting events.
    yield event;
   }
  }catch(error){throw providerError(error);}finally{scoped.release();}
 }
 /** Explicitly consented background requests retain connection revocation without impersonating an agent run. */
 async *streamApproved(connectionId:string,modelId:string,request:ModelStreamRequest,authority:StreamAuthority,outputLimit=8192):AsyncIterable<ModelStreamEvent>{
  Id.parse(connectionId);await authority.assertCurrent();
  let connection:ConnectionInfo,model:Model|undefined;
  try{connection=await this.connection(connectionId);
   await this.requireSignedIn(connection);
   const checked=await this.runtime.modelsChecked(connectionId);
   model=checked.models.find(item=>item.id===modelId);
   const reason=checked.issues.find(issue=>issue.code==='openai_model_unconfirmed'&&issue.modelId===modelId);
   if(!model&&reason)throw new AppError('model_unavailable',reason.message,422);
  }
  catch(error){
   // Capability denial is not a health or billing incident.
   if(error instanceof AppError&&[reauthenticationCode,'model_unavailable'].includes(error.code))throw error;
   // A connection that is gone, not configured or unreadable is set aside, unless it is only being signed in again right now.
   if(!this.closed&&!this.unavailable.has(connectionId)){const failure=loginFailure(error);this.noteFailure(connectionId,undefined,modelId,failure.code,failure.message);}
   throw error instanceof AppError?error:providerError(error);
  }
  if(!model){this.noteFailure(connectionId,connection.providerId,modelId,'model_unavailable',providerLabel(connection.providerId)+': 이 연결의 모델 목록에 '+modelId.slice(0,120)+' 모델이 없습니다');throw new AppError('model_unavailable','The approved model is absent from this connection',422);}
  const parsed=parseModelRequest(request,Math.min(model.maxTokens,outputLimit)),scoped=this.scoped(connectionId,authority);
  try{
   await scoped.authority.assertCurrent();
   for await(const event of this.watched(connectionId,connection.providerId,modelId,this.runtime.stream(connectionId,modelId,parsed.context,parsed.options,scoped.authority),scoped.authority.signal)){
    await scoped.authority.assertCurrent();yield event;
   }
  }catch(error){throw providerError(error);}finally{scoped.release();}
 }
 /** The connection test: lists the provider's models live. Success clears a quarantine; a failure that is the connection's fault sets it aside with the reason. */
 async discover(id:string,authority:LoginAuthority){
  Id.parse(id);const known=await this.connection(id);const scoped=this.scoped(id,authority);
  try{
   await scoped.authority.assertCurrent();
   const items=safeModels(await this.runtime.discover(id,scoped.authority)).models;await scoped.authority.assertCurrent();await this.clearReauthentication(id);this.health.ok(id);this.noteOk(id);
   const connection=await this.connection(id);await scoped.authority.assertCurrent();
   return {items,verification:connection.verification,...(connection.verifiedAt?{verifiedAt:connection.verifiedAt}:{})};
  }catch(error){
   const failure=providerError(error);
   if(!(error instanceof AppError)&&!scoped.authority.signal?.aborted){
    if(failure.code===reauthenticationCode){await this.markReauthentication(id,known.label);throw new AppError(reauthenticationCode,reauthenticationMessage(known.label),409);}
    this.noteFailure(id,known.providerId,undefined,failure.code,failure.message);
   }
   throw failure;
  }finally{scoped.release();}
 }
 /**
  * The connection test of the add wizard, the connection card and `agentos connect --check`: the live model listing (discover), then,
  * unless `inference` is false, one short real request ("OK" in at most a few tokens) on the connection's smallest model, so a key
  * that lists models but has no credit (OpenAI insufficient_quota) fails here instead of in the first agent run. Subscriptions of
  * Claude and ChatGPT also report their 5-hour and 7-day windows. Never throws for a provider failure: the result says where it stopped.
  */
 /** No routing or retry: the owner selected this exact sign-in. */
 async checkModelAccess(id:string,input:unknown,authority:LoginAuthority){
  Id.parse(id);
  const parsed=z.object({modelId:z.string().max(200)}).safeParse(input),gated=parsed.success?gatedModel(parsed.data.modelId):undefined;
  if(!gated)throw new AppError('invalid_input','확인할 모델을 고르세요.',422);
  const connection=await this.connection(id);
  if(!isOpenAIChatGPT(connection))throw new AppError('model_access_not_applicable','ChatGPT 로그인에서만 사용 여부를 확인할 수 있습니다.',422);
  const scoped=this.scoped(id,authority);
  try{
   const result=await this.runtime.checkModelAccess(id,gated.id,scoped.authority);
   const message=result.state==='unchanged'?modelAccessUnchanged:modelAccessText({...connection,models:[],modelAccess:{[gated.id]:{state:result.state,at:result.at??new Date().toISOString()}}},gated.id)!;
   return {...result,message};
  }catch(error){throw providerError(error);}finally{scoped.release();}
 }
 async check(id:string,authority:LoginAuthority,input?:unknown):Promise<ConnectionCheckResult>{
  Id.parse(id);boundedJson(input??{},4096);
  const body=z.object({inference:z.boolean().default(true),model:z.string().min(1).max(200).optional()}).strict().safeParse(input??{});
  if(!body.success)throw new AppError('invalid_input','Check options are { inference?: boolean, model?: string }',422);
  const checkedAt=()=>new Date().toISOString();
  let items:SafeModel[];
  try{items=(await this.discover(id,authority)).items;}
  catch(error){const failure=providerError(error);return {ok:false,stage:'models',models:0,code:failure.code,message:failure.message.slice(0,400),checkedAt:checkedAt()};}
  if(!items.length)return {ok:false,stage:'models',models:0,code:'model_unavailable',message:'공급자가 이 계정에서 쓸 수 있는 모델을 하나도 알려 주지 않았습니다 (로컬 서버라면 모델을 먼저 받으세요)',checkedAt:checkedAt()};
  if(!body.data.inference)return {ok:true,stage:'models',models:items.length,checkedAt:checkedAt()};
  // The smallest model first; a model the account does not have (not found) moves on to the next one, at most three.
  const named=body.data.model?items.find(item=>item.id===body.data.model):undefined;
  const candidates=named?[named]:checkModelOrder(items).slice(0,3);
  // A local Ollama model is loaded into memory by its first request, which can take minutes: its own, longer limit.
  let limitMs=90_000,timeout:AbortSignal|undefined;
  let last:ConnectionCheckResult|undefined;
  try{
   const connection=await this.connection(id);
   if(connection.providerId==='ollama')limitMs=ollamaFirstCallTimeoutMs;
   timeout=AbortSignal.timeout(limitMs);
   const signal=authority.signal?AbortSignal.any([timeout,authority.signal]):timeout;
   for(const spec of candidates){
    last=await this.checkOnce(id,connection.providerId,spec,items.length,signal,authority);
    if(last.ok||!['provider_not_found','model_unavailable','provider_api_unsupported'].includes(last.code??''))break;
   }
   const result=last!;
   if(!result.ok)return result;
   // A subscription that reports its windows (Claude, ChatGPT) says how much is left; a failed read leaves the result as it is.
   if(['anthropic','openai','openai-codex'].includes(connection.providerId)&&(connection.plan||!/api[-_]?key/i.test(connection.methodId))){
    try{
     const read=await this.usage(id,authority) as {quotaDelay?:unknown;account?:{usage?:{fiveHour?:{usedPercent:number;resetsAt?:number};sevenDay?:{usedPercent:number;resetsAt?:number}}}};
     const usage=read.quotaDelay?undefined:read.account?.usage;
     if(usage?.fiveHour||usage?.sevenDay)result.quota={...usage.fiveHour?{fiveHourLeft:100-usage.fiveHour.usedPercent}:{},...usage.sevenDay?{sevenDayLeft:100-usage.sevenDay.usedPercent}:{},...usage.fiveHour?.resetsAt?{resetsAt:usage.fiveHour.resetsAt}:{}};
    }catch{/* the quota read is extra */}
   }
   return result;
  }catch(error){
   const failure=providerError(error);
   return {ok:false,stage:'inference',models:items.length,...last?.model?{model:last.model}:{},code:timeout?.aborted&&!authority.signal?.aborted?'provider_timeout':failure.code,message:(timeout?.aborted&&!authority.signal?.aborted?Math.round(limitMs/1000)+'초 안에 답이 오지 않았습니다'+(limitMs>90_000?' (모델을 메모리에 올리는 중일 수 있습니다 — 서버에서 `ollama ps`로 확인하세요)':''):failure.message).slice(0,400),checkedAt:checkedAt()};
  }
 }
 /** One short request ("OK", a few tokens) on one model of a connection, for check(). Never throws for a provider failure. */
 private async checkOnce(id:string,providerId:string,spec:SafeModel,listed:number,signal:AbortSignal,authority:LoginAuthority):Promise<ConnectionCheckResult>{
  const efforts=spec.efforts??[],lowest=spec.reasoning===false||efforts.includes('off')?undefined:efforts.find(level=>level!=='off');
  const maxTokens=Math.max(1,Math.min(spec.maxTokens,lowest?1024:32));
  const started=Date.now();
  const fail=(code:string,message:string):ConnectionCheckResult=>({ok:false,stage:'inference',models:listed,model:spec.id,code,message:message.slice(0,400),checkedAt:new Date().toISOString()});
  const parsed=parseModelRequest({context:{systemPrompt:'Connection test. Reply with the single word OK.',messages:[{role:'user',content:'ping',timestamp:Date.now()}],tools:[]},options:{maxTokens,...lowest?{reasoning:lowest}:{}}},maxTokens);
  const scoped=this.scoped(id,{signal,assertCurrent:authority.assertCurrent});
  try{
   await scoped.authority.assertCurrent();
   for await(const event of this.watched(id,providerId,spec.id,this.runtime.stream(id,spec.id,parsed.context,parsed.options,scoped.authority),signal)){
    if(event.type==='error'){
     const failed=(event as {error?:{errorCode?:string;errorMessage?:string}}).error??{};
     const classified=isWorkerFailure(failed.errorMessage)?parseProviderFailure(failed.errorMessage):undefined;
     return fail(classified?.code??failed.errorCode??'provider_error',classified?describeProviderFailure(classified,providerLabel(providerId)):String(failed.errorMessage??'모델 요청이 실패했습니다'));
    }
   }
  }catch(error){if(signal.aborted)throw error;const failure=providerError(error);return fail(failure.code,failure.message);}
  finally{scoped.release();}
  return {ok:true,stage:'done',models:listed,model:spec.id,ms:Date.now()-started,checkedAt:new Date().toISOString()};
 }
 async disconnect(id:string,authority:LoginAuthority){Id.parse(id);await authority.assertCurrent();const flowId=this.connecting.get(id),flow=flowId?this.flows.get(flowId):undefined;if(flow&&(flow.state==='running'||flow.state==='waiting'||this.cancellations.has(flow.id))){flow.cancel();try{await this.cancellations.get(flow.id);return {disconnected:true};}catch(error){throw providerError(error);}}this.revoke(id);this.health.reset(id);this.quotaFailures.delete(id);this.quotaDelays.delete(id);try{await this.runtime.disconnect(id,{signal:authority.signal,assertCurrent:authority.assertCurrent});return {disconnected:true};}catch(error){throw providerError(error);}}
 async importCredential(input:unknown,authority:LoginAuthority){return this.storeCredential(input,authority);}
 private async storeCredential(input:unknown,authority:LoginAuthority,claudeOAuth?:{identity?:ClaudeOAuthIdentity;replace:boolean}){
  if(this.closed)throw new AppError('service_unavailable','Model connection service is closed',503);
  await authority.assertCurrent();boundedJson(input,256*1024);
  try{
   const value=parseCredentialImport(input),id=value.connectionId??randomUUID();
   const previous=(await this.runtime.connections()).find(item=>item.id===id);
   if(this.connecting.has(id))throw new AppError('revision_conflict','This connection already has an active credential operation',409);
   if(value.connectionId&&!previous)throw new AppError('not_found','Provider connection not found',404);
   if(previous&&previous.providerId!==value.providerId)throw new AppError('provider_auth_identity_mismatch','Import cannot change the connection provider',422);
   if(previous&&claudeOAuth?.replace)assertClaudeOAuthReconnect(previous,claudeOAuth.identity);
   this.revoke(id);const epoch=this.epoch(id),controller=new AbortController(),marker=randomUUID();
   const set=this.active.get(id)??new Set<AbortController>();set.add(controller);this.active.set(id,set);this.connecting.set(id,marker);
   const signal=authority.signal?AbortSignal.any([controller.signal,authority.signal]):controller.signal;
   const current:LoginAuthority={signal,assertCurrent:async()=>{signal.throwIfAborted();await authority.assertCurrent();if(this.closed||this.epoch(id)!==epoch)throw new AppError('provider_aborted','Credential import was superseded',409);signal.throwIfAborted();}};
   let committed=false;
   try{
    // Browser reconnect validates and replaces in the runtime without first clearing the old sign-in.
    if(previous&&!claudeOAuth)await this.runtime.disconnect(id,current);
    const connection=await this.runtime.importCredential({...input as object,connectionId:id},current,claudeOAuth);committed=true;
    const models=safeModels(await this.runtime.models(id)).models;
    await current.assertCurrent();await this.clearReauthentication(id);this.unavailable.delete(id);this.health.reset(id);this.quotaFailures.delete(id);this.quotaDelays.delete(id);
    return {...safeConnection(connection),models};
   }catch(error){
    if(committed&&this.epoch(id)===epoch)await this.revokeLogin(id);
    throw error;
   }finally{set.delete(controller);if(!set.size)this.active.delete(id);if(this.connecting.get(id)===marker)this.connecting.delete(id);}
  }catch(error){throw providerError(error);}
 }
 /** Browser sign-in with a Claude account: the owner approves on Anthropic's page and pastes back the code it shows. */
 async startClaudeLogin(ownerId:string,sessionKey:string,authority:LoginAuthority,input?:unknown){
  if(this.closed)throw new AppError('service_unavailable','Model connection service is closed',503);
  boundedJson(input??{},1024);const body=z.object({connectionId:Id.optional()}).strict().safeParse(input??{});
  if(!body.success)throw new AppError('invalid_input','Invalid Claude sign-in request',422);
  await authority.assertCurrent();
  // Signing in over an existing Claude connection keeps its id, so agent settings that point at it keep working.
  if(body.data.connectionId){const target=(await this.runtime.connections()).find(item=>item.id===body.data.connectionId);if(!target)throw new AppError('not_found','Provider connection not found',404);if(target.providerId!=='anthropic')throw new AppError('invalid_input','Only a Claude connection can be signed in again here',422);}
  const now=Date.now();for(const [id,login] of this.claudeLogins)if(login.expiresAt<=now)this.claudeLogins.delete(id);
  if(this.claudeLogins.size>=8)throw new AppError('capacity_exceeded','Finish or wait out an active Claude sign-in before starting another',409);
  const {url,verifier,state}=startAnthropicLogin(),id=randomUUID(),expiresAt=now+600000;
  this.claudeLogins.set(id,{ownerId,sessionKey,verifier,state,expiresAt,...(body.data.connectionId?{connectionId:body.data.connectionId}:{})});
  return {id,url,expiresAt:new Date(expiresAt).toISOString()};
 }
 /** Stores the sign-in as a central connection named after the plan Anthropic reports for the account, and reuses only a verified account and organization match. */
 async completeClaudeLogin(id:string,ownerId:string,sessionKey:string,input:unknown,authority:LoginAuthority){
  boundedJson(input,16384);const body=z.object({code:z.string().min(1).max(4096)}).strict().safeParse(input);
  if(!body.success)throw new AppError('invalid_input','Paste the code Anthropic shows after you sign in',422);
  await authority.assertCurrent();
  const login=this.claudeLogins.get(Id.parse(id));
  if(!login||login.expiresAt<=Date.now())throw new AppError('not_found','This Claude sign-in expired or does not exist; start again',404);
  if(login.ownerId!==ownerId||login.sessionKey!==sessionKey)throw new AppError('forbidden','This sign-in belongs to another owner session',403);
  let code:{code:string;state?:string};
  try{code=parseAnthropicCode(body.data.code);}catch(error){throw providerError(error);}
  if(code.state&&code.state!==login.state)throw new AppError('invalid_input','This code is from a different sign-in attempt; start again',422);
  // An authorization code works once, so a failed exchange needs a fresh sign-in.
  this.claudeLogins.delete(id);
  try{
   const tokens=await exchangeAnthropicCode({code:code.code,state:login.state,verifier:login.verifier},authority.signal);
   const profile=await fetchAnthropicProfile(tokens.access,authority.signal);
   const accountId=profile?.accountId??tokens.accountId,email=profile?.email??tokens.email;
   const identity=accountId&&tokens.organizationId&&(!tokens.accountId||tokens.accountId===accountId)?{accountId,organizationId:tokens.organizationId}:undefined;
   const record={type:'oauth' as const,provider:'anthropic',access:tokens.access,refresh:tokens.refresh,expires:tokens.expires,authorizationScope:ANTHROPIC_OAUTH_SCOPE,authFlow:'claude-copy-code',...(email?{email}:{}),...(tokens.organizationName?{displayName:tokens.organizationName}:{}),
    ...(tokens.grantedScope?{grantedScope:tokens.grantedScope}:{}),...(profile?.subscriptionType?{subscriptionType:profile.subscriptionType}:{}),...(profile?.rateLimitTier?{rateLimitTier:profile.rateLimitTier}:{}),...(accountId?{accountId}:{})};
   const plan=describePlan('anthropic',record),name=plan?.known?[plan.name,plan.detail].filter(Boolean).join(' '):'Claude 구독 (플랜 확인 불가)';
   let connectionId=login.connectionId;
   if(!connectionId&&identity){
    const candidates=(await this.runtime.connections()).filter(item=>sameClaudeOAuthIdentity(storedClaudeOAuthIdentity(item),identity));
    // Prefer an already verified connection if older duplicates exist.
    connectionId=(candidates.find(item=>item.claudeOAuthIdentity)??candidates[0])?.id;
   }
   return await this.storeCredential({format:'openclaw-auth-profiles',providerId:'anthropic',profileId:('anthropic:'+(email??accountId??'sign-in')).replace(/[^a-zA-Z0-9._:@+-]/g,'-').slice(0,256),label:(email?name+' · '+email:name).slice(0,200),record,...(connectionId?{connectionId}:{})},authority,{identity,replace:!!connectionId});
  }catch(error){throw providerError(error);}
 }
 async start(input:unknown,ownerId:string,sessionKey:string,authority:LoginAuthority,connectionId?:string){
  if(this.closed)throw new AppError('service_unavailable','Model connection service is closed',503);
  await authority.assertCurrent();boundedJson(input,512*1024);const parsed=Input.safeParse(input);if(!parsed.success)throw new AppError('invalid_input','Invalid provider connection configuration',422);
  const value=parsed.data;
  if(value.methodId.startsWith('import-'))throw new AppError('provider_import_required','Imported credentials must be replaced through /api/model-connections/import',422);
  if(connectionId){
   Id.parse(connectionId);const existing=(await this.runtime.connections()).find(item=>item.id===connectionId);
   if(!existing)throw new AppError('not_found','Provider connection not found',404);
   if(existing.methodId.startsWith('import-'))throw new AppError('provider_import_required','Reconnect this imported connection through /api/model-connections/import',422);
   if(existing.providerId!==value.providerId)throw new AppError('invalid_input','Reconnect cannot change the connection provider',422);
  }
  for(const [id,flow] of this.flows)if(Date.parse(flow.expiresAt)+600000<=Date.now()){flow.close();this.flows.delete(id);this.cancellations.delete(id);}
  if(this.flows.size>=256)throw new AppError('capacity_exceeded','Too many recent provider login flows; wait for expired flows to clear',429);
  if([...this.flows.values()].filter(flow=>flow.state==='running'||flow.state==='waiting').length>=8)throw new AppError('capacity_exceeded','Finish or cancel an active provider login before starting another',409);
  const id=connectionId??randomUUID();if(this.connecting.has(id))throw new AppError('revision_conflict','This connection already has an active login',409);
  this.revoke(id);const epoch=this.epoch(id),flow=new ModelAuthFlow(ownerId,sessionKey,authority);flow.connectionId=id;this.flows.set(flow.id,flow);this.connecting.set(id,flow.id);
  flow.controller.signal.addEventListener('abort',()=>{const cancellation=this.revokeLogin(id);this.cancellations.set(flow.id,cancellation);void cancellation.catch(error=>{flow.error=loginFailure(error);});},{once:true});
  const config=value.config??{};
  const runtimeInput:ConnectionInput={connectionId:id,providerId:value.providerId,methodId:value.methodId,...(value.name?{label:value.name}:{}),...config} as ConnectionInput;
  let committed=false;
  void (async()=>{try{
   if(connectionId)await this.runtime.disconnect(id,{signal:flow.controller.signal,assertCurrent:async()=>{await flow.assertCurrent();if(this.epoch(id)!==epoch)throw new AppError('provider_aborted','Connection login has been superseded',409);}});
   const connection=await this.runtime.connect(runtimeInput,flow.interaction,{signal:flow.controller.signal,assertCurrent:async()=>{await flow.assertCurrent();if(this.epoch(id)!==epoch)throw new AppError('provider_aborted','Connection login has been superseded',409);}});committed=true;
   const connectionDto={...safeConnection(connection),models:safeModels(await this.runtime.models(id)).models};
   await flow.assertCurrent();if(this.epoch(id)!==epoch)throw new AppError('provider_aborted','Connection login has been superseded',409);
   await this.clearReauthentication(id);this.unavailable.delete(id);this.health.reset(id);this.quotaFailures.delete(id);this.quotaDelays.delete(id);flow.finish(connectionDto,id);
  }catch(error){const cancelled=flow.controller.signal.aborted;if(committed&&!cancelled)flow.cancel('Authentication failed before activation');if(flow.controller.signal.aborted){try{await this.cancellations.get(flow.id);}catch(revocationError){flow.error=loginFailure(revocationError);}if(!cancelled){flow.state='failed';flow.error=loginFailure(error);}}else flow.fail(error);}finally{if(this.connecting.get(id)===flow.id)this.connecting.delete(id);}})();
  return flow.snapshot();
 }
 async flow(id:string,ownerId:string,sessionKey:string){const flow=this.ownedFlow(id,ownerId,sessionKey);if(flow.state==='running'||flow.state==='waiting'){try{await flow.assertCurrent();}catch(error){flow.cancel('Owner login is no longer active');throw providerError(error);}}return flow.snapshot();}
 private ownedFlow(id:string,ownerId:string,sessionKey:string){const flow=this.flows.get(Id.parse(id));if(!flow)throw new AppError('not_found','Authentication flow not found',404);flow.assertOwner(ownerId,sessionKey);if(Date.parse(flow.expiresAt)+600000<=Date.now()){flow.close();this.flows.delete(id);throw new AppError('not_found','Authentication flow expired',404);}if(Date.parse(flow.expiresAt)<=Date.now())flow.cancel('Authentication flow expired');return flow;}
 async reply(id:string,ownerId:string,sessionKey:string,input:unknown){boundedJson(input,65536);const value=z.object({promptId:z.string().min(1).max(256),value:z.unknown()}).strict().safeParse(input);if(!value.success)throw new AppError('invalid_input','Invalid authentication reply',422);const flow=this.ownedFlow(id,ownerId,sessionKey);await flow.reply(value.data.promptId,value.data.value);return flow.snapshot();}
 async cancel(id:string,ownerId:string,sessionKey:string){const flow=this.ownedFlow(id,ownerId,sessionKey);flow.cancel();try{await this.cancellations.get(flow.id);}catch(error){throw providerError(error);}return flow.snapshot();}
 async close(){this.closed=true;for(const flow of this.flows.values())flow.close();for(const id of this.active.keys())this.revoke(id);try{await Promise.all(this.cancellations.values());}finally{this.flows.clear();this.cancellations.clear();await this.runtime.close();}}
}

export function registerModelConnectionRoutes(app:FastifyInstance,{models,auth}:{models:ModelConnectionService;auth:AuthService}){
 async function owner(request:FastifyRequest,mutation=false){
  const headers=requestHeaders(request),principal=await (mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));requireOwner(principal);
  const session=await auth.auth.api.getSession({headers});if(!session)throw new AppError('unauthorized','Owner sign-in required',401);
  const sessionKey=createHash('sha256').update(session.session.id).digest('hex');
  const authority:LoginAuthority={assertCurrent:async()=>{const current=await auth.ownerPrincipal(headers);const live=await auth.auth.api.getSession({headers});if(current.id!==principal.id||!live||live.session.id!==session.session.id)throw new AppError('unauthorized','Owner login is no longer active',401);}};
  return {principal,sessionKey,authority};
 }
 const privateRoute={logLevel:'silent' as const,bodyLimit:1024*1024};
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/model-'))reply.header('cache-control','no-store').header('referrer-policy','no-referrer');return payload;});
 app.get('/api/model-providers',async request=>{await owner(request);return models.catalog();});
 app.get('/api/model-connections',async request=>{await owner(request);return models.connections();});
 app.post('/api/model-connections',privateRoute,async(request,reply)=>{const context=await owner(request,true);const flow=await models.start(request.body,context.principal.id,context.sessionKey,context.authority);return reply.code(202).send(flow);});
 app.post('/api/model-connections/claude-login',privateRoute,async(request,reply)=>{const context=await owner(request,true);return reply.code(201).send(await models.startClaudeLogin(context.principal.id,context.sessionKey,context.authority,request.body));});
 app.post<{Params:{id:string}}>('/api/model-connections/claude-login/:id/complete',privateRoute,async request=>{const context=await owner(request,true);return models.completeClaudeLogin(request.params.id,context.principal.id,context.sessionKey,request.body,context.authority);});
 app.post('/api/model-connections/import',privateRoute,async request=>{const context=await owner(request,true);return models.importCredential(request.body,context.authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/connect',privateRoute,async(request,reply)=>{const context=await owner(request,true);return reply.code(202).send(await models.start(request.body,context.principal.id,context.sessionKey,context.authority,request.params.id));});
 app.get<{Params:{id:string}}>('/api/model-connections/:id/models',async request=>{await owner(request);return models.models(request.params.id);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/inspect',privateRoute,async request=>{const context=await owner(request,true);return models.inspect(request.params.id,context.authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/usage',privateRoute,async request=>{const context=await owner(request,true);return models.usage(request.params.id,context.authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/rename',privateRoute,async request=>{const context=await owner(request,true);return models.rename(request.params.id,request.body,context.authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/model-access',privateRoute,async request=>{const context=await owner(request,true);return models.checkModelAccess(request.params.id,request.body,context.authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/check',privateRoute,async request=>{const context=await owner(request,true);return models.check(request.params.id,context.authority,request.body);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/discover',privateRoute,async request=>{const context=await owner(request,true);return models.discover(request.params.id,context.authority);});
 app.post<{Params:{id:string}}>('/api/model-connections/:id/disconnect',privateRoute,async request=>{const context=await owner(request,true);return models.disconnect(request.params.id,context.authority);});
 app.get<{Params:{id:string}}>('/api/model-auth/flows/:id',privateRoute,async request=>{const context=await owner(request);return models.flow(request.params.id,context.principal.id,context.sessionKey);});
 app.post<{Params:{id:string}}>('/api/model-auth/flows/:id/reply',privateRoute,async request=>{const context=await owner(request,true);return models.reply(request.params.id,context.principal.id,context.sessionKey,request.body);});
 app.post<{Params:{id:string}}>('/api/model-auth/flows/:id/cancel',privateRoute,async request=>{const context=await owner(request,true);return models.cancel(request.params.id,context.principal.id,context.sessionKey);});
}
