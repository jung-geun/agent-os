import {modelRefusalReason,parseProviderFailure,isWorkerFailure} from '@agent-os/providers/provider-errors';

/*
 * Health of the model connections: one broken connection is set aside, the others keep working.
 *
 * A real request (a model stream, a discovery, a quota read) that fails because of the connection's setup — its key was refused
 * (401/403, Gemini API_KEY_INVALID), its stored file or settings do not parse, the provider operation failed in a way AgentOS could
 * not classify, the connection is not configured — puts the connection in quarantine for `ttlMs` (10 minutes). A failure that
 * belongs to one model only (model_unavailable, 404 NOT_FOUND, an api the runtime cannot stream) quarantines that model on that
 * connection. A success clears it at once (a connection-level success clears the connection, a model's success that model too).
 *
 * Quarantine does not switch anything off: the account balancer weighs a quarantined account 0 and the failover chain skips it, but
 * only while another healthy candidate exists; when it is the only one left it is still tried. The reason is shown on the
 * connection screen, in /usages and in the status bar. Recorded at the source (ModelConnectionService), so an error the caller
 * raised itself (the agent was switched off, the conversation moved to another model) never quarantines a connection.
 */

/** The health of a connection as the connection list, the router and /usages carry it; absent while it is healthy. */
export interface ConnectionHealth {
 state:'quarantined'|'reauthentication_required';
 /** AgentOS code of the failure that set it aside (`provider_auth`, `model_unavailable` …). */
 code:string;
 /** Fixed words: what failed, e.g. "Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)". */
 reason:string;
 since:string;until?:string;
 /** Set when only these models are set aside (a model-level failure); absent: the whole connection. */
 models?:string[];
}
export type FaultLevel='connection'|'model';
/** A model the connection's account answered it cannot serve (see the top), as the connection list carries it. */
export interface UnavailableModel {id:string;code:string;reason:string;since:string;until:string}

/** Codes that mean the connection itself is broken (its key, its stored settings, its sign-in). */
export const connectionFaultCodes:ReadonlySet<string>=new Set([
 'provider_auth','auth_failed','provider_request_failed','provider_not_configured','provider_config_invalid','provider_catalog_invalid',
 'provider_connection_unreadable','provider_plugin_unavailable','provider_plugin_version_mismatch','provider_reauthentication_required',
 'provider_credentials_required','provider_unavailable','provider_storage_error','secret_ref_unresolved','provider_environment_invalid',
 'provider_auth_method_unavailable','provider_auth_identity_mismatch',
]);
/** Codes that mean one model is unavailable on the connection. */
export const modelFaultCodes:ReadonlySet<string>=new Set(['model_unavailable','provider_not_found','provider_api_unsupported']);

/**
 * Whether a failure is the connection's (or one model's) fault, from its code and, for a failed model reply, the worker's
 * classification in the message (`authentication_error (400): API key invalid (API_KEY_INVALID)` or the host's
 * "[provider_auth · …]" bracket). Quota, overload, timeouts, network trouble, bad requests and content policy are not.
 */
export function faultOf(code:string|null|undefined,message?:string|null):FaultLevel|null{
 const key=code??'',text=message??'';
 // A generic HTTP-based worker code (403/auth_failed) can accompany a classified model refusal.
 if(isWorkerFailure(text)&&parseProviderFailure(text).reason.startsWith(modelRefusalReason)||text.includes('[provider_not_found · '+modelRefusalReason))return 'model';
 if(connectionFaultCodes.has(key))return 'connection';
 if(modelFaultCodes.has(key))return 'model';
 const bracket=/\[(provider_[a-z_]+) ·/.exec(text)?.[1];
 if(bracket==='provider_auth')return 'connection';
 if(bracket==='provider_not_found')return 'model';
 if(isWorkerFailure(text)){
  const failure=parseProviderFailure(text);
  if(failure.type==='authentication_error'||failure.type==='permission_error')return 'connection';
  if(failure.type==='not_found_error')return 'model';
 }
 return null;
}

export const reauthenticationCode='provider_reauthentication_required';
export const reauthenticationRequired=(connection:{health?:ConnectionHealth|undefined}|undefined)=>connection?.health?.state==='reauthentication_required';
export const reauthenticationMessage=(label:string)=>'‘'+label+'’ 계정에 다시 로그인해야 합니다. 설정 → 모델 연결에서 이 계정을 다시 로그인하거나 연결 시험을 실행하세요.';

/** Whether `connection` is set aside now for `model` (any model when omitted). */
export function quarantined(connection:{health?:ConnectionHealth|undefined}|undefined,model?:string,now=Date.now()):boolean{
 const health=connection?.health;
 if(!health)return false;
 if(health.state==='reauthentication_required')return true;
 if(!health.until||Date.parse(health.until)<=now)return false;
 return !health.models||model===undefined||health.models.includes(model);
}

interface Entry {code:string;reason:string;since:number;until:number}
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;

/** The quarantine book of one ModelConnectionService. */
export class ProviderHealth {
 private readonly connections=new Map<string,Entry>();
 private readonly models=new Map<string,Map<string,Entry>>();
 /** Models an account answered it does not have, by connection: remembered longer than the quarantine, for the automatic choices. */
 private readonly refused=new Map<string,Map<string,Entry>>();
 readonly ttlMs:number;
 readonly refusalMs:number;
 private readonly now:()=>number;
 constructor({ttlMs=10*60_000,refusalMs=24*60*60_000,now=Date.now}:{ttlMs?:number;refusalMs?:number;now?:()=>number}={}){this.ttlMs=ttlMs;this.refusalMs=refusalMs;this.now=now;}
 /**
  * Records a failed request; returns the level it was recorded at, or null when the failure is not the connection's fault.
  * `message` decides (faultOf); `reason`, when given, is what the owner reads instead (the Korean description of `message`).
  */
 fail(connectionId:string,{code,message,reason,modelId}:{code:string|null|undefined;message?:string|null|undefined;reason?:string|null|undefined;modelId?:string|undefined}):FaultLevel|null{
  const level=faultOf(code,message);
  if(!level)return null;
  const at=this.now(),entry:Entry={code:clip(code||'provider_error',100),reason:clip((reason||message||code||'연결 문제').replace(/\s+/g,' ').trim(),300),since:at,until:at+this.ttlMs};
  if(level==='connection'||!modelId){this.connections.set(connectionId,{...entry,since:this.connections.get(connectionId)?.since??at});return 'connection';}
  const models=this.models.get(connectionId)??new Map<string,Entry>();
  models.set(modelId,{...entry,since:models.get(modelId)?.since??at});
  this.models.set(connectionId,models);
  // The longer exclusion is for a plan refusal, not a local catalog or runtime fault.
  if(message&&parseProviderFailure(message).reason.startsWith(modelRefusalReason)){
   const refused=this.refused.get(connectionId)??new Map<string,Entry>();
   refused.set(modelId,{...entry,since:refused.get(modelId)?.since??at,until:at+this.refusalMs});
   this.refused.set(connectionId,refused);
  }
  return 'model';
 }
 /** A request that worked: the connection is healthy again (and the model, when given). */
 ok(connectionId:string,modelId?:string){
  this.connections.delete(connectionId);
  if(modelId){
   const models=this.models.get(connectionId);models?.delete(modelId);if(models&&!models.size)this.models.delete(connectionId);
   const refused=this.refused.get(connectionId);refused?.delete(modelId);if(refused&&!refused.size)this.refused.delete(connectionId);
  }
 }
 /** Forgets everything about a connection (it was signed in again, replaced or disconnected). */
 reset(connectionId:string){this.connections.delete(connectionId);this.models.delete(connectionId);this.refused.delete(connectionId);}
 /** The models this connection's account answered it does not have and that are still remembered, or undefined. */
 unavailable(connectionId:string):UnavailableModel[]|undefined{
  const refused=this.refused.get(connectionId),at=this.now(),iso=(value:number)=>new Date(value).toISOString();
  if(!refused)return undefined;
  for(const [id,entry] of refused)if(entry.until<=at)refused.delete(id);
  if(!refused.size){this.refused.delete(connectionId);return undefined;}
  return [...refused.entries()].map(([id,entry])=>({id,code:entry.code,reason:entry.reason,since:iso(entry.since),until:iso(entry.until)}));
 }
 /** The connection's health now, or undefined while it is healthy. */
 get(connectionId:string):ConnectionHealth|undefined{
  const at=this.now(),iso=(value:number)=>new Date(value).toISOString();
  const whole=this.connections.get(connectionId);
  if(whole&&whole.until<=at)this.connections.delete(connectionId);
  else if(whole)return {state:'quarantined',code:whole.code,reason:whole.reason,since:iso(whole.since),until:iso(whole.until)};
  const models=this.models.get(connectionId);
  if(!models)return undefined;
  for(const [id,entry] of models)if(entry.until<=at)models.delete(id);
  if(!models.size){this.models.delete(connectionId);return undefined;}
  const entries=[...models.entries()],first=entries[0]![1];
  return {state:'quarantined',code:first.code,reason:first.reason,since:iso(Math.min(...entries.map(([,entry])=>entry.since))),until:iso(Math.max(...entries.map(([,entry])=>entry.until))),models:entries.map(([id])=>id)};
 }
}

/** One line for /usages and the status bar: "연결 문제로 잠시 제외 (16:40까지): <reason>". */
export function healthText(health:ConnectionHealth|undefined):string|null{
 if(!health)return null;
 if(health.state==='reauthentication_required'||!health.until)return health.reason;
 const until=new Date(health.until).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
 return (health.models?'모델 '+health.models.slice(0,3).join(', ')+' 문제로 잠시 제외':'연결 문제로 잠시 제외')+' ('+until+' KST까지): '+health.reason;
}
