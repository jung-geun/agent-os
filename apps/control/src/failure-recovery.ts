import {normalizeFixCode} from '@agent-os/contracts/model-connection-guide';
import {isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {AutomationFailureKind} from '@agent-os/contracts/automation';
import {automationFailureLabels} from '@agent-os/contracts/automation';
import {isSecretPath} from './run-taint.ts';
import {readOnlyCommand} from './tool-permissions.ts';

export const failureRecoveryLimits={delaysMs:[20_000,60_000,180_000],windowMs:30*60_000,entries:500,diagnosesPerWindow:8,diagnosisMs:35_000} as const;
export interface FailureFacts {detail?:string|undefined;code?:string|null|undefined;httpStatus?:number|undefined;exitCode?:number|null|undefined;text?:string|null|undefined}
const authCodes=new Set(['provider_auth','provider_reauthentication_required','provider_credentials_required','authentication_error','auth_expired','auth_failed','reauth_required','invalid_api_key','unauthenticated','err_authenticationfailed','eimapauth']);
const networkCodes=new Set(['econnrefused','econnreset','etimedout','enetunreach','ehostunreach','eai_again','und_err_connect_timeout','und_err_socket','provider_network','provider_timeout','provider_overloaded','provider_server_error','network_error','timeout']);

/** Prefer structured failures. Text may veto replay or help diagnosis, never authorize replay. */
export function classifyFailure(facts:FailureFacts):{kind:AutomationFailureKind;transient:boolean}|undefined{
 const {detail,httpStatus,exitCode}=facts,code=normalizeFixCode(facts.code).toLowerCase(),text=(facts.text??'').slice(-32_000);
 const result=(kind:AutomationFailureKind,transient=false)=>({kind,transient});
 if(detail==='cancelled'||detail==='overlap'||detail==='rate_limited'||detail==='filtered')return;
 if(detail==='approval_refused'||/(?:approval|permission).*(?:denied|refused|rejected|required)|^(?:forbidden|hook_refused)$/.test(code)||/\b(?:owner|user|approval|permission)\b[^\n]{0,60}\b(?:denied|refused|rejected)\b|승인[^\n]{0,20}(?:거절|거부)|(?:소유자|사용자)[^\n]{0,60}(?:거절|거부)/i.test(text))return result('approval_refused');
 if(detail==='auth_expired'||httpStatus===401||httpStatus===403||authCodes.has(code)||/\b(?:HTTP )?(?:401 Unauthorized|403 Forbidden)\b|(?:login|sign.in|token|credential|authentication) (?:has expired|expired|failed|required)|not authenticated|invalid (?:api[ -]?key|token)|unauthorized|(?:인증|로그인|토큰)[^\n]{0,25}(?:만료|실패|필요)/i.test(text))return result('auth_expired');
 if(detail==='queue_full'||code==='queue_full'||code==='exec_queue_full'||httpStatus===429)return result('queue_full',true);
 if(detail==='timeout'||networkCodes.has(code)||httpStatus===408||httpStatus===502||httpStatus===503||httpStatus===504)return result('connection',true);
 if(detail==='exit_code'||typeof exitCode==='number'&&exitCode!==0)return result('exit_code');
 if(/\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection (?:refused|reset)|timed out)\b/i.test(text))return result('connection');
 if(/queue (?:is )?full|대기열[^\n]{0,15}(?:포화|가득)/i.test(text))return result('queue_full');
 return result('configuration');
}
export function failureFacts(error:unknown):FailureFacts{
 const err=error as {code?:unknown;status?:unknown;statusCode?:unknown;cause?:{code?:unknown}}|null;
 const code=typeof err?.code==='string'?err.code:typeof err?.cause?.code==='string'?err.cause.code:undefined;
 return {code,httpStatus:typeof err?.status==='number'?err.status:typeof err?.statusCode==='number'?err.statusCode:undefined,text:error instanceof Error?error.message:typeof error==='string'?error:undefined};
}

/** Subset of the permission engine's readers, with no shell syntax, switches that can write, or PATH lookup on replay. */
export function recoveryCommand(command:string,args?:readonly string[]):{file:string;args:string[]}|null{
 const words=args?[command,...args]:command.trim().split(/[ \t]+/);
 if(!words.every(word=>/^[A-Za-z0-9_./:@%+=,-]+$/.test(word)&&!isSecretPath(word)))return null;
 const [file,...rest]=words;
 if(!file)return null;
 const known:Readonly<Record<string,string>>={ls:'/bin/ls',pwd:'/bin/pwd',uname:'/usr/bin/uname',df:'/bin/df',true:'/usr/bin/true'};
 const name=isAbsolute(file)?file.split('/').at(-1)!:file;
 const fixed=known[name];
 if(!fixed||isAbsolute(file)&&file!==fixed||!readOnlyCommand([name,...rest].join(' ')))return null;
 if(rest.some(arg=>arg.startsWith('-')&&!/^-[a-zA-Z]$/.test(arg)))return null;
 return {file:fixed,args:rest};
}
export function waitForFailureRetry(index:number,signal:AbortSignal):Promise<void>{
 const ms=failureRecoveryLimits.delaysMs[index];
 if(ms===undefined)throw new RangeError('Recovery retry budget exhausted');
 return delay(ms,undefined,{signal,ref:false});
}

export interface FailureSample {source:'automation'|'job'|'hook';kind:AutomationFailureKind;attempt:number;exitCode?:number|undefined;text?:string|undefined}
export interface RecoveryNotice {source:FailureSample['source'];kind:AutomationFailureKind;recovered?:true}
interface Incident {count:number;since:number;diagnosed:boolean;source:FailureSample['source'];kind:AutomationFailureKind}
/** A shared, bounded incident gate. No hooks, tool calls, retries or automatic edits can follow a diagnosis. */
export class FailureRecovery {
 private readonly incidents=new Map<string,Incident>();
 private readonly diagnosisTimes:number[]=[];
 private diagnosing=false;
 notify?: (notice:RecoveryNotice)=>Promise<void>;
 constructor(private readonly diagnose?:(sample:FailureSample,signal:AbortSignal)=>Promise<string>,private readonly now=Date.now){}
 observe(key:string,sample:FailureSample,onDiagnosis:(text:string)=>void,notify=true){
  const now=this.now(),id=key+'\0'+sample.kind;
  for(const [entry,item] of this.incidents)if(now-item.since>=failureRecoveryLimits.windowMs)this.incidents.delete(entry);
  let incident=this.incidents.get(id),first=!incident;
  if(!incident){
   this.incidents.set(id,incident={count:0,since:now,diagnosed:false,source:sample.source,kind:sample.kind});
   if(this.incidents.size>failureRecoveryLimits.entries)this.incidents.delete(this.incidents.keys().next().value!);
  }
  incident.count++;
  if(first&&notify)void this.notify?.({source:sample.source,kind:sample.kind}).catch(()=>undefined);
  // Never ask a model to circumvent a refusal, or make another model request on expired authentication.
  if(incident.count<2||incident.diagnosed||this.diagnosing||!this.diagnose||sample.kind==='approval_refused'||sample.kind==='auth_expired')return first;
  while(this.diagnosisTimes.length&&now-this.diagnosisTimes[0]!>=failureRecoveryLimits.windowMs)this.diagnosisTimes.shift();
  if(this.diagnosisTimes.length>=failureRecoveryLimits.diagnosesPerWindow)return first;
  this.diagnosisTimes.push(now);incident.diagnosed=true;this.diagnosing=true;
  void Promise.resolve().then(()=>this.diagnose!(sample,AbortSignal.timeout(failureRecoveryLimits.diagnosisMs))).then(
   text=>onDiagnosis(text.trim()||'읽기 전용 진단을 실행할 모델이 없습니다.'),
   ()=>onDiagnosis('읽기 전용 진단을 완료하지 못했습니다.'),
  ).catch(()=>undefined).finally(()=>{this.diagnosing=false;});
  return first;
 }
 recovered(key:string,notify=true){
  let latest:Incident|undefined;
  for(const [id,incident] of this.incidents)if(id.startsWith(key+'\0')){this.incidents.delete(id);if(this.now()-incident.since<failureRecoveryLimits.windowMs)latest=incident;}
  if(latest&&notify)void this.notify?.({source:latest.source,kind:latest.kind,recovered:true}).catch(()=>undefined);
  return !!latest;
 }
}
export function recoveryNoticeText({source,kind,recovered}:RecoveryNotice){
 const label={automation:'자동화',job:'백그라운드 작업',hook:'수명주기 훅'}[source];
 return recovered?`✅ ${label} 복구됨 · ${automationFailureLabels[kind]} · 실행 기록을 확인하세요.`:`⚠️ ${label} · ${automationFailureLabels[kind]} · ${kind==='auth_expired'?'자동 재시도하지 않습니다. 소유자가 연결을 다시 인증해 주세요.':kind==='approval_refused'?'승인을 우회하지 않습니다.':'실행 기록을 확인하세요.'}`;
}
