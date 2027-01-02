import {DashboardUsage,type DashboardUsagePeriod} from '@agent-os/contracts/native-dashboard';
import {CliModelTiers,CliUsageStats,CliTasks,type CliModelTierChange,type CliUsageRange} from '@agent-os/contracts/cli-models';
import type {NativeTier} from '@agent-os/contracts/native-agent';
import {request as httpRequest,type IncomingMessage} from 'node:http';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {CliOverview,CliSettingResult,CliSettings,cliTokenFile} from '@agent-os/contracts/local-cli';
import {CliComposerStatus} from '@agent-os/contracts/cli-composer';
import {NativeAccepted,NativeQueue,type NativeQueueMode,NativeEvent,NativeQueueResult,NativeSession,NativeSessionDetail,NativeSessionSummary,NativeSideAnswer} from '@agent-os/contracts/native-agent';
import {NativeBranchTree} from '@agent-os/contracts/native-branch';
import {ExecEvent,type ExecResult} from '@agent-os/contracts/native-exec';
import {PrivateStore,readPrivateConfig} from '../../apps/control/src/config.ts';

/*
 * The agentos CLI's connection to the local Control: plain node:http to 127.0.0.1:<controlPort> (no browser-like headers, which the CLI
 * routes refuse), with the owner token Control wrote to <home>/private/cli-owner-token. The token is never printed or logged.
 */

export class ControlError extends Error {
 constructor(readonly status:number,readonly code:string,message:string,readonly details?:unknown){super(message);this.name='ControlError';}
}
export interface Endpoint {port:number;token:string|null;tokenProblem:string|null}

/** Where Control listens for this home and the CLI token, if this account can read it. */
export async function locateControl(home:string):Promise<Endpoint>{
 const stored=await readPrivateConfig(home);
 let token:string|null=null,tokenProblem:string|null=null;
 try{token=(await new PrivateStore(join(home,'private')).get(cliTokenFile))?.trim()??null;if(!token)tokenProblem='CLI 토큰이 없습니다. Control이 이 기능 이전 버전이거나 아직 시작되지 않았습니다.';}
 catch(error){tokenProblem='CLI 토큰을 읽지 못했습니다: '+(error instanceof Error?error.message:'알 수 없는 오류');}
 return {port:stored.controlPort,token,tokenProblem};
}

interface RawResponse {status:number;body:string}
function send(port:number,method:string,path:string,headers:Record<string,string>,body:string|undefined,timeoutMs:number):Promise<RawResponse>{
 const {promise,resolve,reject}=Promise.withResolvers<RawResponse>();
 const request=httpRequest({host:'127.0.0.1',port,method,path,headers:{...headers,...body!==undefined?{'content-type':'application/json','content-length':String(Buffer.byteLength(body))}:{}}},response=>{
  const chunks:Buffer[]=[];let size=0;
  response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>16*1024*1024){request.destroy(new Error('응답이 너무 큽니다.'));return;}chunks.push(chunk);});
  response.on('end',()=>resolve({status:response.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
  response.on('error',reject);
 });
 request.setTimeout(timeoutMs,()=>request.destroy(new Error('Control이 '+Math.round(timeoutMs/1000)+'초 안에 응답하지 않았습니다.')));
 request.on('error',reject);
 request.end(body);
 return promise;
}

export class ControlClient {
 constructor(readonly port:number,private token:string|null,readonly timeoutMs=30_000,private readonly home?:string){}
 static async forHome(home:string){const endpoint=await locateControl(home);return {client:new ControlClient(endpoint.port,endpoint.token,30_000,home),endpoint};}
 get hasToken(){return this.token!==null;}
 /** Control writes a new token on every start: after a 401 (or with no token yet) the file is read again. True when it changed. */
 private async renewToken():Promise<boolean>{
  if(!this.home)return false;
  const endpoint=await locateControl(this.home).catch(()=>null);
  if(!endpoint?.token||endpoint.token===this.token||endpoint.port!==this.port)return false;
  this.token=endpoint.token;return true;
 }

 /** GET /api/health without credentials: whether Control answers at all. */
 async health():Promise<{ok:boolean;status:number;detail:string}>{
  try{const response=await send(this.port,'GET','/api/health',{host:'127.0.0.1:'+this.port},undefined,5000);return {ok:response.status===200,status:response.status,detail:response.status===200?'응답함':'HTTP '+response.status};}
  catch(error){return {ok:false,status:0,detail:error instanceof Error?error.message:'연결 실패'};}
 }
 /** GET /health/ready: 503 while Control reconciles or is paused for maintenance. */
 async ready():Promise<{ok:boolean;status:number}>{
  try{const response=await send(this.port,'GET','/health/ready',{host:'127.0.0.1:'+this.port},undefined,5000);return {ok:response.status===200,status:response.status};}
  catch{return {ok:false,status:0};}
 }
 async call<T>(method:string,path:string,schema:z.ZodType<T>,body?:unknown,retried=false):Promise<T>{
  if(!this.token&&!await this.renewToken())throw new ControlError(401,'no_token','CLI 토큰이 없습니다. Control이 실행 중인지, 이 기능이 포함된 버전인지 확인하세요 (agentos doctor).');
  let response:RawResponse;
  try{response=await send(this.port,method,path,{host:'127.0.0.1:'+this.port,authorization:'Bearer '+this.token,accept:'application/json'},body===undefined?undefined:JSON.stringify(body),this.timeoutMs);}
  catch(error){throw new ControlError(0,'unreachable','Control(127.0.0.1:'+this.port+')에 연결하지 못했습니다: '+(error instanceof Error?error.message:'알 수 없는 오류'));}
  if(response.status===401&&!retried&&await this.renewToken())return this.call(method,path,schema,body,true);
  let data:unknown=null;
  try{data=response.body?JSON.parse(response.body):null;}catch{/* not JSON */}
  if(response.status<200||response.status>=300){
   const error=z.object({error:z.object({code:z.string(),message:z.string(),details:z.unknown().optional()})}).safeParse(data);
   if(response.status===404&&!error.success)throw new ControlError(404,'not_found','Control이 이 CLI 경로를 모릅니다(이전 버전). 업그레이드 후 다시 시도하세요.');
   throw new ControlError(response.status,error.success?error.data.error.code:'http_'+response.status,error.success?error.data.error.message:'Control이 HTTP '+response.status+'로 답했습니다.',error.success?error.data.error.details:undefined);
  }
  return schema.parse(data);
 }
 /** A POST answered with bytes (the sealed stream of `agentos remote clone`); an error answer is a ControlError as in `call`. */
 async bytes(path:string,body:unknown,limit:number):Promise<Buffer>{
  if(!this.token&&!await this.renewToken())throw new ControlError(401,'no_token','CLI 토큰이 없습니다. Control이 실행 중인지 확인하세요 (agentos doctor).');
  const payload=JSON.stringify(body),{promise,resolve,reject}=Promise.withResolvers<{status:number;body:Buffer}>();
  const request=httpRequest({host:'127.0.0.1',port:this.port,method:'POST',path,headers:{host:'127.0.0.1:'+this.port,authorization:'Bearer '+this.token,'content-type':'application/json','content-length':String(Buffer.byteLength(payload))}},response=>{
   const chunks:Buffer[]=[];let size=0;
   response.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>limit){request.destroy(new Error('응답이 너무 큽니다.'));return;}chunks.push(chunk);});
   response.on('end',()=>resolve({status:response.statusCode??0,body:Buffer.concat(chunks)}));
   response.on('error',reject);
  });
  request.setTimeout(this.timeoutMs,()=>request.destroy(new Error('Control이 '+Math.round(this.timeoutMs/1000)+'초 안에 응답하지 않았습니다.')));
  request.on('error',error=>reject(new ControlError(0,'unreachable','Control(127.0.0.1:'+this.port+')에 연결하지 못했습니다: '+error.message)));
  request.end(payload);
  const answer=await promise;
  if(answer.status===200)return answer.body;
  const error=z.object({error:z.object({code:z.string(),message:z.string()})}).safeParse((()=>{try{return JSON.parse(answer.body.toString('utf8')) as unknown;}catch{return null;}})());
  throw new ControlError(answer.status,error.success?error.data.error.code:'http_'+answer.status,error.success?error.data.error.message:'Control이 HTTP '+answer.status+'로 답했습니다.');
 }
 checkModelAccess(connectionId:string,modelId:string){return this.call('POST','/api/cli/model-connections/'+encodeURIComponent(connectionId)+'/model-access',z.object({state:z.enum(['confirmed','refused','unchanged']),message:z.string()}),{modelId});}
 modelTiers(){return this.call('GET','/api/cli/model-tiers',CliModelTiers);}
 setModelTier(tier:NativeTier,change:CliModelTierChange){return this.call('PUT','/api/cli/model-tiers/'+encodeURIComponent(tier),CliModelTiers,change);}
 refreshProvider(key:string){return this.call('POST','/api/cli/model-providers/'+encodeURIComponent(key)+'/refresh',CliModelTiers);}
 resources(){return this.call('GET','/api/cli/resources',z.array(z.object({provider:z.string(),name:z.string(),state:z.string(),account_id:z.string(),flags:z.array(z.string()),dailyUsd:z.number().nullable()}).passthrough()));}
 dashboardUsage(period:DashboardUsagePeriod){return this.call('GET',`/api/cli/usage?period=${period}&tzOffset=${new Date().getTimezoneOffset()}`,DashboardUsage);}
 usageStats(range:CliUsageRange){return this.call('GET','/api/cli/stats?range='+encodeURIComponent(range),CliUsageStats);}
 /** The sub-agents and background jobs of all conversations, those of `sessionId` first (← ←). A Control without the route answers 404. */
 tasks(sessionId?:string){return this.call('GET','/api/cli/tasks'+(sessionId?'?session='+encodeURIComponent(sessionId):''),CliTasks);}
 overview(options:{summary?:boolean}={}){return this.call('GET','/api/cli/overview'+(options.summary?'?view=summary':''),CliOverview);}
 sessions(){return this.call('GET','/api/cli/sessions?background=1',z.object({items:z.array(NativeSessionSummary)}));}
 createSession(title?:string){return this.call('POST','/api/cli/sessions',NativeSession,title?{title}:{});}
 detail(id:string){return this.call('GET','/api/cli/sessions/'+encodeURIComponent(id),NativeSessionDetail);}
 /** `queueMode`: how it is delivered while a run works (Alt+Enter: the other way than agent.queueMode); omitted, Control's default. */
 send(id:string,message:string,idempotencyKey='cli:'+randomUUID(),queueMode?:NativeQueueMode){return this.call('POST','/api/cli/sessions/'+encodeURIComponent(id)+'/messages',NativeAccepted,{message,idempotencyKey,...queueMode?{queueMode}:{}});}
 /** The conversation's waiting messages (and those already steered into its working run). */
 queue(id:string){return this.call('GET','/api/cli/sessions/'+encodeURIComponent(id)+'/queue',NativeQueue);}
 cancel(runId:string){return this.call('POST','/api/cli/runs/'+encodeURIComponent(runId)+'/cancel',z.unknown());}
 /** Stops one background job or monitor, as the web's 멈추기. */
 stopJob(id:string,runId:string,jobId:string){return this.call('POST','/api/cli/sessions/'+encodeURIComponent(id)+'/background/stop',z.object({stopped:z.boolean()}),{runId,jobId});}
 resume(id:string,note?:string,expectedRunId?:string){return this.call('POST','/api/cli/sessions/'+encodeURIComponent(id)+'/resume',z.unknown(),{...note?{note}:{},...expectedRunId?{expectedRunId}:{}});}
 /** Conversation branches (native-branch.ts): the numbered messages, and a fork up to one of them (all without). */
 branches(id:string){return this.call('GET','/api/cli/sessions/'+encodeURIComponent(id)+'/branches',NativeBranchTree);}
 fork(id:string,runId?:string){return this.call('POST','/api/cli/sessions/'+encodeURIComponent(id)+'/fork',z.object({sessionId:z.uuid(),runs:z.number(),messages:z.number(),summaryOnly:z.boolean()}).loose(),runId?{runId}:{});}
 /** Answers questions and confirmation cards by askId (apps/control/src/cli-question-routes.ts → the question queue, as the web cards do). */
 answerQuestions(items:{askId:string;answer?:string;values?:string[]}[]){return this.call('POST','/api/cli/questions/answer',z.object({results:z.array(NativeQueueResult)}),{items});}
 /** What the agent TUI shows around its input : providers, quota, context, model, git, folder. A Control without the route answers 404. */
 composerStatus(sessionId?:string){return this.call('GET','/api/cli/composer-status'+(sessionId?'?session='+encodeURIComponent(sessionId):''),CliComposerStatus);}
 side(message:string,sessionId?:string){return this.call('POST','/api/cli/side',NativeSideAnswer,{message,...sessionId?{sessionId}:{}});}
 settings(){return this.call('GET','/api/cli/settings',CliSettings.extend({history:z.array(z.record(z.string(),z.unknown())).default([])}));}
 setSetting(key:string,value:unknown,options:{confirm?:boolean;reason?:string}={}){return this.call('PUT','/api/cli/settings/'+encodeURIComponent(key),CliSettingResult,{value,...options.reason?{reason:options.reason}:{},...options.confirm?{confirm:true}:{}});}

 /**
  * `agentos exec` (POST /api/cli/exec with stream:true): one non-interactive run, its JSON Lines handed to `onEvent` as they come.
  * Resolves with the `result` line (null when the stream ended without one). An HTTP error before the run is a ControlError; `signal`
  * (Ctrl+C) closes the connection, which makes Control cancel the run. No overall timeout: a run may work for hours (Control sends an
  * empty line every 15 s, so only a silent connection of 2 minutes counts as lost).
  */
 async exec(body:Record<string,unknown>,onEvent:(event:ExecEvent)=>void,signal?:AbortSignal):Promise<ExecResult|null>{
  if(!this.token&&!await this.renewToken())throw new ControlError(401,'no_token','CLI 토큰이 없습니다. Control이 실행 중인지 확인하세요 (agentos doctor).');
  const payload=JSON.stringify({...body,stream:true});
  const {promise,resolve,reject}=Promise.withResolvers<ExecResult|null>();
  let result:ExecResult|null=null,buffer='';
  const request=httpRequest({host:'127.0.0.1',port:this.port,method:'POST',path:'/api/cli/exec',headers:{host:'127.0.0.1:'+this.port,authorization:'Bearer '+this.token,accept:'application/x-ndjson','content-type':'application/json','content-length':String(Buffer.byteLength(payload))}},(response:IncomingMessage)=>{
   if(response.statusCode!==200){
    const chunks:Buffer[]=[];response.on('data',(chunk:Buffer)=>chunks.push(chunk));
    response.on('end',()=>{
     let code='http_'+response.statusCode,message='Control이 HTTP '+response.statusCode+'로 답했습니다.',details:unknown;
     try{const error=(JSON.parse(Buffer.concat(chunks).toString('utf8')) as {error:{code:string;message:string;details?:unknown}}).error;code=error.code;message=error.message;details=error.details;}catch{if(response.statusCode===404)message='Control이 exec 경로를 모릅니다(이전 버전). 업그레이드 후 다시 시도하세요.';}
     if(response.statusCode===401)void this.renewToken();
     reject(new ControlError(response.statusCode??0,code,message,details));
    });
    return;
   }
   response.setEncoding('utf8');
   const take=(line:string)=>{
    if(!line.trim())return;
    let event:ExecEvent;
    try{event=ExecEvent.parse(JSON.parse(line));}catch{return;/* a line this CLI does not understand */}
    if(event.type==='result'){const {type:_type,...rest}=event;result=rest;}
    onEvent(event);
   };
   response.on('data',(chunk:string)=>{buffer+=chunk;for(let end=buffer.indexOf('\n');end>=0;end=buffer.indexOf('\n')){take(buffer.slice(0,end));buffer=buffer.slice(end+1);}});
   response.on('end',()=>{take(buffer);resolve(result);});
   response.on('error',()=>resolve(result));
  });
  request.setTimeout(120_000,()=>request.destroy(new Error('Control이 2분 동안 아무것도 보내지 않아 연결을 끊었습니다.')));
  request.on('error',error=>{if(signal?.aborted)resolve(result);else reject(new ControlError(0,'unreachable','Control(127.0.0.1:'+this.port+')에 연결하지 못했습니다: '+error.message));});
  signal?.addEventListener('abort',()=>{request.destroy();resolve(result);},{once:true});
  request.end(payload);
  return promise;
 }

 /**
  * Streams a session's events (replay after `after`, then live) until `signal` aborts or the connection ends. Resolves with the last
  * seq seen, so a caller can reconnect without gaps.
  */
 async events(sessionId:string,after:number,onEvent:(event:NativeEvent)=>void,signal:AbortSignal):Promise<number>{
  if(!this.token)await this.renewToken();
  const {promise,resolve,reject}=Promise.withResolvers<number>();
  if(!this.token){reject(new ControlError(401,'no_token','CLI 토큰이 없습니다.'));return promise;}
  let last=after,buffer='';
  const request=httpRequest({host:'127.0.0.1',port:this.port,method:'GET',path:'/api/cli/sessions/'+encodeURIComponent(sessionId)+'/events?after='+after,headers:{host:'127.0.0.1:'+this.port,authorization:'Bearer '+this.token,accept:'text/event-stream'}},(response:IncomingMessage)=>{
   if(response.statusCode!==200){
    const chunks:Buffer[]=[];response.on('data',(chunk:Buffer)=>chunks.push(chunk));
    response.on('end',()=>{if(response.statusCode===401)void this.renewToken();let message='이벤트 스트림을 열지 못했습니다 (HTTP '+response.statusCode+').';try{message=(JSON.parse(Buffer.concat(chunks).toString('utf8')) as {error:{message:string}}).error.message;}catch{/* keep */}reject(new ControlError(response.statusCode??0,'stream_failed',message));});
    return;
   }
   response.setEncoding('utf8');
   response.on('data',(chunk:string)=>{
    buffer+=chunk;
    for(let end=buffer.indexOf('\n\n');end>=0;end=buffer.indexOf('\n\n')){
     const block=buffer.slice(0,end);buffer=buffer.slice(end+2);
     const type=/^event: (.*)$/m.exec(block)?.[1],data=block.split('\n').filter(line=>line.startsWith('data: ')).map(line=>line.slice(6)).join('\n');
     if(type!=='native'||!data)continue;
     try{const event=NativeEvent.parse(JSON.parse(data));if(event.seq>last){last=event.seq;onEvent(event);}}catch{/* an event this CLI does not understand is skipped */}
    }
   });
   response.on('end',()=>resolve(last));
   response.on('error',()=>resolve(last));
  });
  request.on('error',error=>{if(signal.aborted)resolve(last);else reject(new ControlError(0,'unreachable',error.message));});
  signal.addEventListener('abort',()=>{request.destroy();resolve(last);},{once:true});
  request.end();
  return promise;
 }
}
