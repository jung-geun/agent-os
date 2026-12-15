import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {z} from 'zod';
import {ProviderServiceError,diagnoseProviderError,type OwnerInteraction,type OwnerPrompt,type OwnerNotice} from '@agent-os/providers';
import {boundedJson} from './model-auth-validation.ts';

export type LoginAuthority={signal?:AbortSignal;assertCurrent:()=>Promise<void>};
export type LoginPrompt=OwnerPrompt;
export type LoginNotification=OwnerNotice;
export type LoginInteraction=OwnerInteraction;
const Prompt=z.object({id:z.string().min(1).max(256),type:z.enum(['text','password','select','multiselect','confirm']),label:z.string().max(4096),options:z.array(z.object({value:z.number().int(),label:z.string().max(2048),hint:z.string().max(2048).optional()}).strict()).max(1000).optional(),initialValue:z.unknown().optional(),placeholder:z.string().max(2048).optional()}).strict();
function display(value:unknown):string{return typeof value==='string'?value.slice(0,4096).replace(/https?:\/\/[^\s]+/g,'[link available separately]').replace(/(?:Bearer\s+\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{12,})/g,'[redacted]'):'';}
/**
 * The code and message of a failed provider operation for the owner. A ProviderServiceError's message is AgentOS's own fixed text
 * (or the worker's classification, packages/providers/src/provider-diagnosis.ts), so it is shown as it is; any other exception is
 * classified from its status and allowlisted provider codes, never from its text.
 */
export function loginFailure(error:unknown):{code:string;message:string}{
 if(error instanceof AppError)return {code:error.code,message:error.message};
 const code=error&&typeof error==='object'&&'code'in error&&typeof error.code==='string'&&/^[a-z_]{1,100}$/.test(error.code)?error.code:undefined;
 const own=error instanceof ProviderServiceError||error instanceof Error&&error.name==='ProviderServiceError';
 if(own&&code){
  const message=(error as Error).message.slice(0,512);
  // Older worker builds sent this generic text for every exception; it says nothing, so it keeps the hint to reconnect.
  return {code,message:code==='provider_aborted'?'Provider operation cancelled':message||'Provider operation failed; check the selected connection configuration or reconnect'};
 }
 if(code==='provider_not_configured')return {code,message:'The selected provider connection is not configured'};
 if(code==='model_unavailable')return {code,message:'The selected model is unavailable on this connection'};
 if(code==='provider_aborted')return {code,message:'Provider operation cancelled'};
 return diagnoseProviderError(error);
}
export class ModelAuthFlow {
 readonly id=randomUUID();readonly controller=new AbortController();readonly createdAt=new Date().toISOString();readonly expiresAt=new Date(Date.now()+600000).toISOString();
 state:'running'|'waiting'|'succeeded'|'failed'|'cancelled'='running';
 connectionId?:string;connection?:unknown;error?:{code:string;message:string};
 private prompt?:LoginPrompt;private pending?:{resolve:(value:unknown)=>void;reject:(error:unknown)=>void};
 private url?:string;private deviceCode?:{title:string;code:string;expiresInMinutes?:number;message?:string};private messages:string[]=[];private progress?:string;
 private timer:NodeJS.Timeout;
 private monitor:NodeJS.Timeout;private checking=false;
 constructor(readonly ownerId:string,readonly sessionKey:string,private readonly authority:LoginAuthority){
  this.timer=setTimeout(()=>this.cancel('Authentication flow expired'),600000);this.timer.unref();
  this.monitor=setInterval(()=>{if(this.checking||!['running','waiting'].includes(this.state))return;this.checking=true;void this.assertCurrent().catch(()=>this.cancel('Owner login is no longer active')).finally(()=>{this.checking=false;});},1000);this.monitor.unref();
 }
 async assertCurrent():Promise<void>{this.controller.signal.throwIfAborted();this.authority.signal?.throwIfAborted();await this.authority.assertCurrent();this.controller.signal.throwIfAborted();}
 assertOwner(ownerId:string,sessionKey:string){if(this.ownerId!==ownerId||this.sessionKey!==sessionKey)throw new AppError('not_found','Authentication flow not found',404);}
 readonly interaction:LoginInteraction={
  ask:async input=>{
   await this.assertCurrent();boundedJson(input,262144,true);const parsed=Prompt.safeParse(input);
   if(!parsed.success)throw new AppError('invalid_input','Provider returned an unsupported login prompt',422);
   if(this.pending)throw new AppError('operation_uncertain','Provider issued overlapping login prompts',409);
   const prompt=parsed.data;
   if((prompt.type==='select'||prompt.type==='multiselect')&&(!prompt.options?.length||new Set(prompt.options.map(option=>option.value)).size!==prompt.options.length))throw new AppError('invalid_input','Provider login choices are invalid',422);
   this.prompt={id:prompt.id,type:prompt.type,label:display(prompt.label),...(prompt.options?{options:prompt.options.map(option=>({value:option.value,label:display(option.label),...(option.hint?{hint:display(option.hint)}:{})}))}:{})};
   this.state='waiting';
   const {promise,resolve,reject}=Promise.withResolvers<unknown>();this.pending={resolve,reject};return await promise;
  },
  notify:async event=>{
   await this.assertCurrent();boundedJson(event,65536,true);
   if(event.type==='openUrl'){
    const value=typeof event.url==='string'?event.url:'';let url:URL;
    try{url=new URL(value);}catch{throw new AppError('invalid_input','Provider returned an invalid authorization URL',422);}
    if(url.protocol!=='https:'||url.username||url.password||value.length>16384)throw new AppError('invalid_input','Provider authorization requires a safe HTTPS URL',422);
    this.url=url.href;
   }else if(event.type==='deviceCode'){
    const value=z.object({title:z.string().max(2048),code:z.string().min(1).max(512),expiresInMinutes:z.number().positive().max(60).optional(),message:z.string().max(4096).optional()}).safeParse(event);
    if(!value.success)throw new AppError('invalid_input','Provider returned an invalid device code',422);
    this.deviceCode={...value.data,title:display(value.data.title),...(value.data.message?{message:display(value.data.message)}:{})};
   }else if(event.type==='progress')this.progress=event.stopped?undefined:display(event.message??event.title);
   else if(event.type==='notice'){const message=display(event.message??event.title);if(message){this.messages.push(message);if(this.messages.length>12)this.messages.shift();}}
  },
 };
 async reply(promptId:string,value:unknown):Promise<void>{
  await this.assertCurrent();const prompt=this.prompt,pending=this.pending;
  if(!prompt||!pending||prompt.id!==promptId)throw new AppError('revision_conflict','This login prompt has already been answered or replaced',409);
  boundedJson(value,65536);
  const options=new Set(prompt.options?.map(option=>option.value));
  const valid=prompt.type==='confirm'?typeof value==='boolean':prompt.type==='select'?typeof value==='number'&&options.has(value):prompt.type==='multiselect'?Array.isArray(value)&&value.length<=options.size&&new Set(value).size===value.length&&value.every(item=>typeof item==='number'&&options.has(item)):typeof value==='string'&&value.length<=32768;
  if(!valid)throw new AppError('invalid_input','Reply does not match the current login prompt',422);
  this.pending=undefined;this.prompt=undefined;this.state='running';pending.resolve(value);
 }
 snapshot(){return {id:this.id,flowId:this.id,connectionId:this.connectionId,state:this.state,createdAt:this.createdAt,expiresAt:this.expiresAt,...(this.prompt?{prompt:{id:this.prompt.id,kind:this.prompt.type,label:this.prompt.label,options:this.prompt.options}}:{}),...(this.url?{url:this.url}:{}),...(this.deviceCode?{deviceCode:this.deviceCode}:{}),...(this.messages.length?{messages:[...this.messages]}:{}),...(this.progress?{progress:this.progress}:{}),...(this.error?{error:this.error}:{}),...(this.connection?{connection:this.connection}:{})};}
 finish(connection:unknown,connectionId:string){if(this.controller.signal.aborted)return;this.connectionId=connectionId;this.connection=connection;this.state='succeeded';this.clearPresentation();}
 fail(error:unknown){if(this.controller.signal.aborted)return;this.error=loginFailure(error);this.state='failed';this.clearPresentation();}
 cancel(message='Authentication cancelled'){if(['succeeded','failed','cancelled'].includes(this.state))return;this.state='cancelled';this.error={code:message.includes('expired')?'auth_flow_expired':'provider_aborted',message};const error=new AppError(this.error.code,message,409);this.controller.abort(error);this.pending?.reject(error);this.pending=undefined;this.clearPresentation();}
 private clearPresentation(){clearInterval(this.monitor);this.prompt=undefined;this.url=undefined;this.deviceCode=undefined;this.messages=[];this.progress=undefined;}
 close(){clearTimeout(this.timer);clearInterval(this.monitor);this.cancel();}
}
