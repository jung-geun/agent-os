import {ReportedReply,externalToolReply,ModelReply,ReplyPurpose,sumModelReplies,sumExternalReplies,redactReplyAccounts} from '@agent-os/contracts/native-reply';
import {randomUUID} from 'node:crypto';
import type {FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeQuestion,type NativeEffort,type NativeEvent,type NativeRequester} from '@agent-os/contracts/native-agent';
import {toolBrief,toolOutcome} from '@agent-os/contracts/native-activity';
import type {PermissionMode} from '@agent-os/contracts/permission-mode';
import {
 ExecRequest,OutputSchemaError,checkStructuredAnswer,compileOutputSchema,execLimits,execMessage,exitCodeOf,structuredRetry,
 type ExecEvent,type ExecResult,type ExecStatus,
} from '@agent-os/contracts/native-exec';
import {isConfirmCard} from './native-async.ts';
import {matchesAny} from './llm-router.ts';
import type {NativeAgentService} from './native-agent.ts';

/*
 * One non-interactive run of the native agent (`agentos exec`, POST /api/cli/exec, POST /v1/agentos/exec; contracts in
 * packages/contracts/src/native-exec.ts). It uses the agent's ordinary public methods: a conversation (new, named or the caller's
 * last one), its permission mode and model, one message, the run's events and its completion. What it adds:
 *  - Unattended: a confirmation card (or an ask_user question that waits) cannot be answered, so the run is stopped and the result
 *    is `blocked` with the question (exit code 3). With mode `full` no card is asked (except the few full keeps, which block too).
 *    Claude Code `-p` denies a prompt it cannot show; Codex `exec` runs with approvals "never". Both end instead of waiting forever.
 *  - `maxTurns`: the main run stops before a model reply beyond the limit would be needed (`max_turns`, exit code 4).
 *  - `outputSchema`: validated here with one corrective follow-up in the same conversation (`schema_failed`, exit code 5).
 *  - `effort`: for this run only (NativeAgentService.execEfforts), never the shared agent.effort setting.
 *  - `mode`: switches the conversation as `/mode` would; `full` is switched back when the run ends, so it never outlives the call.
 * Who may do what: the local owner CLI is the owner. An API token (scope agent|both, compat-api-routes.ts) works only in the
 * conversations it created (the same rule as X-AgentOS-Session), may not switch on `full`, and may choose only models its allowed
 * model list names; its runs are `automation` requesters like the token's /v1/chat/completions runs.
 */

export type ExecCaller={kind:'owner'}|{kind:'token';id:string;name:string;allowedModels:string[]|null};
export type ExecAgent=Pick<NativeAgentService,'createSession'|'getSession'|'submit'|'completion'|'cancel'|'subscribe'|'permissionMode'|'setSessionPermissionMode'|'chooseSessionModel'|'execEfforts'|'db'>;
export interface ExecDeps {
 agent:ExecAgent;
 /** Where the caller's last exec conversation is kept (<home>/private, `native-exec.json`), for `continue`. */
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 tokens?:{ownsSession(tokenId:string,sessionId:string):Promise<boolean>;rememberSession(tokenId:string,sessionId:string):Promise<void>}|undefined;
 onError?:(error:unknown)=>void;
}
/** Masks what leaves through a token (safety.apiGuard); the owner's own CLI sees the text as the chat does. */
export type ExecGuard=(text:string)=>string;

const storeFile='native-exec.json';
const LastFile=z.object({version:z.literal(1),last:z.record(z.string(),z.uuid())}).catch({version:1,last:{}});
const callerKey=(caller:ExecCaller)=>caller.kind==='owner'?'owner':'token:'+caller.id;
const preview=(text:string,max:number)=>{const line=text.replace(/\s+/g,' ').trim();return line.length>max?line.slice(0,max-1)+'…':line;};
const str=(value:unknown)=>typeof value==='string'?value:'';
const num=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.floor(value):0;

export interface ExecPrepared {request:ExecRequest;message:string;caller:ExecCaller;session:{id:string;continued:boolean};restore:PermissionMode|null}
interface Stop {status:Extract<ExecStatus,'blocked'|'max_turns'|'cancelled'>;text:string;error:string}

export class NativeExecService {
 private writing:Promise<unknown>=Promise.resolve();
 constructor(private readonly deps:ExecDeps){}

 private async lastSessions(){
  const text=await this.deps.store.get(storeFile).catch(()=>undefined);
  try{return LastFile.parse(text?JSON.parse(text):{});}catch{return {version:1 as const,last:{}};}
 }
 private remember(caller:ExecCaller,sessionId:string){
  const next=this.writing.then(async()=>{const data=await this.lastSessions();data.last[callerKey(caller)]=sessionId;await this.deps.store.set(storeFile,JSON.stringify(data));});
  this.writing=next.catch(error=>this.deps.onError?.(error));
  return next;
 }

 /** Checks the request before anything is created: errors here are 4xx answers, not a started run. */
 prepare(input:unknown,caller:ExecCaller){
  const request=ExecRequest.parse(input);
  let message:string;
  try{
   if(request.outputSchema)compileOutputSchema(request.outputSchema);
   message=execMessage(request);
  }catch(error){
   if(error instanceof OutputSchemaError)throw new AppError('invalid_output_schema',error.message,422);
   throw error;
  }
  if(caller.kind==='token'){
   if(request.mode==='full')throw new AppError('forbidden','API 토큰으로는 전체 권한(full) 모드를 켤 수 없습니다. 확인 카드가 필요한 작업은 소유자가 이 컴퓨터의 agentos exec --mode full 이나 웹에서 실행하세요.',403);
   if(request.model&&caller.allowedModels&&!matchesAny(caller.allowedModels,[request.model]))throw new AppError('model_not_allowed','이 토큰은 모델 "'+preview(request.model,80)+'"을(를) 쓸 수 없습니다 (토큰의 허용 모델 목록 밖).',403);
  }
  return {request,message};
 }

 /** Which conversation the run goes to (created or checked), remembered as the caller's last. */
 private async session(request:ExecRequest,caller:ExecCaller):Promise<{id:string;continued:boolean}>{
  const {agent}=this.deps;
  const owned=async(id:string)=>{
   const session=await agent.getSession(id);
   if(session.parentSessionId!==null)throw new AppError('invalid_input','하위 에이전트의 세션에는 exec로 보낼 수 없습니다. 상위 대화 ID를 쓰세요.',422);
   if(caller.kind==='token'&&!await this.deps.tokens?.ownsSession(caller.id,id))throw new AppError('not_found','이 토큰으로 만든 대화가 아닙니다.',404);
   return session.id;
  };
  if(request.sessionId)return {id:await owned(request.sessionId),continued:true};
  if(request.continue){
   const last=(await this.lastSessions()).last[callerKey(caller)];
   if(!last)throw new AppError('not_found','이어갈 exec 대화가 없습니다. 먼저 --continue 없이 실행하세요.',404);
   return {id:await owned(last),continued:true};
  }
  const title=request.title??('exec · '+preview(request.prompt,60));
  const created=await agent.createSession({title:caller.kind==='token'?preview('API · '+caller.name+' · '+title,200):title});
  if(caller.kind==='token')await this.deps.tokens?.rememberSession(caller.id,created.id);
  return {id:created.id,continued:false};
 }

 private async chooseModel(sessionId:string,name:string){
  const {agent}=this.deps,before=await agent.getSession(sessionId);
  const reply=await agent.chooseSessionModel(sessionId,name);
  if(['default','기본'].includes(name.trim().toLowerCase()))return;
  const after=await agent.getSession(sessionId);
  const changed=after.model!==null&&(after.model!==before.model||after.connectionId!==before.connectionId);
  if(!changed&&!(after.model!==null&&reply.startsWith('이미')))throw new AppError('model_not_found',reply.replaceAll('`','').slice(0,600),422);
 }

 /** begin, then execute: the whole run. */
 async run(input:unknown,caller:ExecCaller,emit:(event:ExecEvent)=>void,signal:AbortSignal,guard:ExecGuard=text=>text):Promise<ExecResult>{
  return this.execute(await this.begin(input,caller),emit,signal,guard);
 }
 /**
  * Everything before the run: validation, the conversation, its model and mode. Errors here are the request's (4xx), so a route
  * answers them before it opens a stream. Always follow with execute (it switches a `full` mode back).
  */
 async begin(input:unknown,caller:ExecCaller):Promise<ExecPrepared>{
  const {agent}=this.deps;
  const {request,message}=this.prepare(input,caller);
  const session=await this.session(request,caller);
  await this.remember(caller,session.id).catch(()=>undefined);
  const [open]=await agent.db.sql`SELECT count(*) AS value FROM native_runs WHERE session_id=${session.id} AND role='main' AND state IN ('queued','running')`;
  if(Number(open?.value??0)>0)throw new AppError('session_busy','이 대화에서 다른 작업이 아직 실행 중입니다. 끝난 뒤 다시 실행하세요.',409);
  if(request.model)await this.chooseModel(session.id,request.model);
  let restore:PermissionMode|null=null;
  if(request.mode){
   const before=await agent.permissionMode(session.id);
   if(before.mode!==request.mode){
    await agent.setSessionPermissionMode(session.id,{mode:request.mode});
    if(request.mode==='full')restore=before.mode;
   }
  }
  return {request,message,caller,session,restore};
 }
 /** Runs a prepared request to its end. `emit` gets every event line, the `result` last; `signal` (the client went away) cancels the run. */
 async execute(prepared:ExecPrepared,emit:(event:ExecEvent)=>void,signal:AbortSignal,guard:ExecGuard=text=>text):Promise<ExecResult>{
  const {agent}=this.deps,{request,message,caller,session,restore}=prepared;
  const requester:NativeRequester=caller.kind==='owner'?{kind:'owner'}:{kind:'automation',id:'api-token:'+caller.id};
  const effort:NativeEffort|undefined=request.effort&&request.effort!=='auto'?request.effort:undefined;
  const keys:string[]=[];
  // Everything the session (and its sub-sessions) publishes; only the runs of this call are looked at.
  const tree=new Set<string>();
  let root='',turns=0,tokens=0,totalTurns=0,totalTokens=0,stop:Stop|null=null;
  const early:NativeEvent[]=[];
  const attributed:Parameters<typeof sumModelReplies>[0] extends Iterable<infer T>?T[]:never=[];
  const elsewhere:Parameters<typeof sumExternalReplies>[0] extends Iterable<infer T>?T[]:never=[];
  const halt=(next:Stop)=>{if(stop||!root)return;stop=next;void agent.cancel(root).catch(error=>this.deps.onError?.(error));};
  const see=(event:NativeEvent)=>{
   if(!root){early.push(event);return;}
   if(event.parentRunId&&tree.has(event.parentRunId))tree.add(event.runId);
   if(!tree.has(event.runId))return;
   const p=event.payload as Record<string,unknown>,mine=event.runId===root;
   try{
    if(event.type==='message.final'||event.type==='tool.result'||event.type==='run.advice')elsewhere.push({type:event.type,payload:caller.kind==='owner'?p:redactReplyAccounts(p)});
    switch(event.type){
     case 'message.interim':case 'message.final':{
      const report=ReportedReply.safeParse((caller.kind==='owner'?p:redactReplyAccounts(p)).reportedReply).data;
      if(mine&&str(p.text).trim())emit({type:'text',runId:root,text:guard(str(p.text)),final:event.type==='message.final',...report?{reportedReply:report}:{}});
      break;
     }
     case 'tool.start':{
      if(p.source!=='antigravity-cli'&&mine&&request.maxTurns&&turns>=request.maxTurns){halt({status:'max_turns',text:'',error:'최대 턴 수('+request.maxTurns+')에 도달해 멈췄습니다.'});break;}
      const name=str(p.name),brief=p.source==='antigravity-cli'?{name:name+' (Antigravity CLI)',arg:str(p.input).replace(/\s+/g,' ').slice(0,160)}:toolBrief(name,p.input,{max:160});
      emit({type:'tool.start',runId:event.runId,toolCallId:str(p.toolCallId),name,brief:guard(brief.arg?brief.name+' '+brief.arg:brief.name)});
      break;
     }
     case 'tool.result':{
      const name=str(p.name),failed=p.isError===true||p.externalFailed===true;
      const external=externalToolReply(caller.kind==='owner'?p:redactReplyAccounts(p));
      emit({type:'tool.end',runId:event.runId,toolCallId:str(p.toolCallId),name,ok:!failed,summary:guard(toolOutcome(name,p.summary,failed,p.exitCode,200)),...external?{external}:{},durationMs:typeof p.durationMs==='number'?p.durationMs:null});
      break;
     }
     case 'run.advice':{
      const text=str(p.advice)||str(p.text),reply=ModelReply.safeParse((caller.kind==='owner'?p:redactReplyAccounts(p)).reply).data;
      if(text)emit({type:'advice',runId:event.runId,source:p.source==='neon'?'neon':'advisor',text:guard(text),...reply?{reply}:{}});
      break;
     }
     case 'run.aux_reply':{
      const reply=ModelReply.safeParse(caller.kind==='owner'?p.reply:redactReplyAccounts(p).reply),purpose=ReplyPurpose.safeParse(p.purpose);
      if(reply.success&&purpose.success){attributed.push({reply:reply.data,purpose:purpose.data});emit({type:'aux_reply',runId:event.runId,purpose:purpose.data,reply:reply.data});}
      break;
     }
     case 'run.usage':{
      const {data:reply}=ModelReply.safeParse(caller.kind==='owner'?p.reply:redactReplyAccounts(p).reply);
      if(reply&&p.provisional!==true)attributed.push({reply});
      if(!mine){if(reply)emit({type:'turn',runId:event.runId,turns:num(p.turns),tokens:num(p.totalTokens),reply});break;}
      const now=num(p.turns);
      const measured=num(p.totalTokens);
      if(now!==turns||measured!==tokens){turns=now;tokens=measured;emit({type:'turn',runId:root,turns,tokens,...reply?{reply}:{},...typeof p.changeReason==='string'?{changeReason:p.changeReason}:{}});}
      if(p.provisional!==true&&request.maxTurns&&turns>request.maxTurns)halt({status:'max_turns',text:'',error:'최대 턴 수('+request.maxTurns+')를 넘어 멈췄습니다.'});
      break;
     }
     case 'run.question':{
      if(p.state!=='asked')break;
      const ask=NativeQuestion.safeParse(p.ask);
      if(!ask.success)break;
      const confirm=isConfirmCard(ask.data),waits=confirm||(ask.data.wait??!(ask.data.kind==='poll'||ask.data.kind==='survey'));
      if(!waits)break;
      const question=guard(ask.data.question.slice(0,2000));
      emit({type:'blocked',runId:root,reason:confirm?'confirmation_required':'question',question});
      halt({status:'blocked',text:question,error:confirm
       ?'확인 카드가 필요한 작업이라 비대화형 실행을 멈췄습니다. 허용 규칙(agentos permissions add)을 더하거나, 믿을 수 있는 작업이면 --mode full 로 다시 실행하세요.'
       :'에이전트가 답을 기다리는 질문을 해서 비대화형 실행을 멈췄습니다. 지시에 필요한 정보를 더 적어 다시 실행하세요.'});
      break;
     }
    }
   }catch(error){this.deps.onError?.(error);}
  };
  const unsubscribe=agent.subscribe(session.id,see);
  const cancelOnAbort=()=>{if(root)halt({status:'cancelled',text:'',error:'요청한 쪽이 연결을 끊어 실행을 멈췄습니다.'});};
  signal.addEventListener('abort',cancelOnAbort,{once:true});
  const start=async(text:string)=>{
   const key='exec:'+randomUUID();keys.push(key);
   if(effort)agent.execEfforts.set(key,effort);
   root='';early.length=0;
   const accepted=await agent.submit(session.id,{message:text,idempotencyKey:key,queueMode:'followUp'},requester);
   root=accepted.runId;tree.clear();tree.add(root);turns=0;tokens=0;
   for(const event of early.splice(0))see(event);
   return accepted.runId;
  };
  let status:ExecStatus='failed',text='',output:unknown,errors:string[]|undefined,error:string|null=null,runId:string|null=null;
  try{
   runId=await start(message);
   const mode=(await agent.permissionMode(session.id).catch(()=>({mode:'auto' as PermissionMode}))).mode;
   const current=await agent.getSession(session.id).catch(()=>null);
   emit({type:'started',sessionId:session.id,runId,mode,model:current?.model??null,continued:session.continued});
   if(signal.aborted)cancelOnAbort();
   for(let attempt=0;;attempt++){
    const outcome=await agent.completion(runId);
    totalTurns+=turns;totalTokens+=tokens;
    const stopped=stop as Stop|null;
    if(stopped){status=stopped.status;text=stopped.text;error=stopped.error;break;}
    if(outcome.state!=='succeeded'){status=outcome.state==='queued'||outcome.state==='running'?'failed':outcome.state;error=outcome.errorMessage??(outcome.state==='cancelled'?'실행이 취소되었습니다.':'실행이 끝나지 못했습니다.');text=guard(outcome.finalText??'');break;}
    const answer=outcome.finalText??'',asked=outcome.ask?.question??outcome.question??'';
    if(!answer.trim()&&asked){status='blocked';text=guard(asked);error='에이전트가 질문으로 실행을 끝냈습니다. 지시에 필요한 정보를 더 적어 다시 실행하세요.';emit({type:'blocked',runId,reason:'question',question:text});break;}
    text=guard(answer);
    if(!request.outputSchema){status='succeeded';break;}
    const checked=checkStructuredAnswer(text,request.outputSchema);
    if(checked.ok){status='succeeded';output=checked.value;errors=undefined;break;}
    errors=checked.errors;
    if(attempt>=execLimits.schemaRetries){status='schema_failed';error='최종 답이 출력 스키마에 맞지 않습니다 (재요청 '+execLimits.schemaRetries+'회 후).';break;}
    runId=await start(structuredRetry(request.outputSchema,checked.errors));
    emit({type:'retry',reason:'output_schema',runId,errors:checked.errors});
   }
  }finally{
   signal.removeEventListener('abort',cancelOnAbort);
   unsubscribe();
   for(const key of keys)agent.execEfforts.delete(key);
   if(restore)await agent.setSessionPermissionMode(session.id,{mode:restore}).catch(failure=>this.deps.onError?.(failure));
  }
  const replies=sumModelReplies(attributed),externalReplies=sumExternalReplies(elsewhere);
  const result:ExecResult={ok:status==='succeeded',status,exitCode:exitCodeOf(status),sessionId:session.id,runId,text,...output!==undefined?{output}:{},...errors&&status!=='succeeded'?{errors}:{},turns:totalTurns,tokens:totalTokens,error,...replies.length?{replies}:{},...externalReplies.length?{externalReplies}:{}};
  emit({type:'result',...result});
  return result;
 }
}

/**
 * POST /api/cli/exec and /v1/agentos/exec: errors before the run are ordinary HTTP errors; then either the result as one JSON answer
 * or, with `stream: true`, JSON Lines (application/x-ndjson): one ExecEvent per line, an empty line every 15 s to keep proxies from
 * closing a quiet connection, the `result` line last. A client that goes away cancels the run.
 */
export async function serveExec(request:FastifyRequest,reply:FastifyReply,exec:NativeExecService,caller:ExecCaller,guard?:ExecGuard){
 const prepared=await exec.begin(request.body??{},caller);
 const controller=new AbortController();
 reply.raw.once('close',()=>{if(!reply.raw.writableFinished)controller.abort();});
 if(!prepared.request.stream){
  const result=await exec.execute(prepared,()=>{},controller.signal,guard);
  return reply.code(200).header('cache-control','no-store').send(result);
 }
 const stream=reply.raw;
 reply.hijack();
 const inherited=Object.fromEntries(Object.entries(reply.getHeaders()).filter(([,value])=>typeof value==='string').map(([key,value])=>[key,String(value)]));
 stream.writeHead(200,{...inherited,'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no'});
 const line=(value:unknown)=>{if(!stream.destroyed&&!stream.writableEnded)stream.write(JSON.stringify(value)+'\n');};
 const heartbeat=setInterval(()=>{if(!stream.destroyed&&!stream.writableEnded)stream.write('\n');},15_000);heartbeat.unref();
 try{await exec.execute(prepared,line,controller.signal,guard);}
 catch(error){line({type:'error',code:error instanceof AppError?error.code:'internal_error',message:error instanceof AppError?error.message:'실행을 마치지 못했습니다.'});}
 // A caller that went away gets no tidy end: the socket is dropped, so it never lingers as a busy keep-alive connection.
 finally{clearInterval(heartbeat);if(controller.signal.aborted)stream.destroy();else if(!stream.writableEnded)stream.end();}
 return reply;
}
