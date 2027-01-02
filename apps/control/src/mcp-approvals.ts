import type {PipelineActor} from '@agent-os/contracts/dev-pipeline';
import {meetApprovalServer,meetApprovalTool} from './meet-calendar.ts';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';

/*
 * Approval of MCP tool calls. A server the owner marked "승인 필요" (requireApproval) no longer has its calls refused: the call waits
 * here, as a request, until the owner or a manager decides (web console, Discord or Telegram buttons). A request never expires: after
 * `waitMs` the call ends unrun (`waiting`) so the run can go on, and the same call later adopts the request or its answer. A run
 * cancelled while its call waits cancels the request.
 *
 * Requests are kept in Control's private store (`mcp-approvals.json`), so a pending request is still listed (and can be decided,
 * with its buttons) after a restart. The call itself lives in the run that made it: when Control restarts the run is resumed or
 * gone; a resumed run that asks for the very same call again (same session, server, tool and arguments) adopts the waiting or
 * already decided request instead of asking twice. Only a display copy of the arguments is stored, secret values masked.
 *
 * Deciding: the console owner always; a Discord/Telegram/Slack user only when `isManager(kind,userId)` says so. Every request and
 * decision is audited (who, when, what). "approve-always-this-tool" approves the same server+tool for the rest of that session.
 */

export const mcpApprovalDefaults={waitMs:3*60_000,keepDecided:100,displayMax:1500} as const;
export const McpApprovalDecision=z.enum(['approve-once','approve-always-this-tool','deny']);
export type McpApprovalDecision=z.infer<typeof McpApprovalDecision>;
export const McpApprovalStatus=z.enum(['pending','approved','denied','expired','cancelled']);
export type McpApprovalStatus=z.infer<typeof McpApprovalStatus>;
export const McpApprovalDecisionBody=z.object({decision:McpApprovalDecision,reason:z.string().trim().max(500).optional()}).strict();

const Who=z.object({kind:z.enum(['owner','discord','telegram','slack','googlechat','automation','unknown']),userId:z.string().max(40).optional()}).strict();
export type McpApprovalWho=z.infer<typeof Who>;
const MessageRef=z.object({platform:z.enum(['discord','telegram']),channelId:z.string().max(40),messageId:z.string().max(40)}).strict();
export const McpApprovalRecord=z.object({
 id:z.uuid(),runId:z.string().max(100),sessionId:z.string().max(100),server:z.string().max(40),tool:z.string().max(200),
 /** The arguments as shown to the decider: pretty JSON, secret values masked, cut to a few KB. */
 args:z.string().max(4000),argsHash:z.string().max(64),
 requestedAt:z.string(),expiresAt:z.string(),
 /** Who the run works for (the requester of its message). */
 origin:Who,singleUse:z.boolean().optional(),
 status:McpApprovalStatus,
 decision:z.object({mode:McpApprovalDecision.or(z.literal('expired')).or(z.literal('cancelled')).or(z.literal('session-grant')),by:Who.nullable(),at:z.string(),reason:z.string().max(500).optional()}).strict().nullable().default(null),
 /** The call was handed its answer (a decided request nobody waited for, e.g. after a restart, is not consumed). */
 consumed:z.boolean().default(false),
 messages:z.array(MessageRef).max(10).default([]),
 /** What each platform's message shows now (hash), so it is edited only when something changed. */
 rendered:z.record(z.string(),z.string().max(64)).default({}),
}).strict();
export type McpApprovalRecord=z.infer<typeof McpApprovalRecord>;
const Saved=z.object({items:z.record(z.string(),McpApprovalRecord).default({}),grants:z.record(z.string(),z.array(z.string().max(300)).max(200)).default({})});

export type McpApprovalOutcome=
 |{approved:true;via:'once'|'always'|'session'}
 |{approved:false;reason:'denied'|'expired'|'cancelled'|'waiting';note?:string};
export interface McpApprovalRequest {
 runId:string;sessionId:string;server:string;tool:string;args:unknown;
 /** Secret values of the server's configuration, masked wherever they appear in the arguments. */
 secrets?:readonly string[];
 /** Requires a fresh, individual approval; never grants or adopts approval across calls. */
 singleUse?:boolean;
 origin?:McpApprovalWho;
 signal?:AbortSignal|undefined;
}
export interface McpApprovalView extends Omit<McpApprovalRecord,'argsHash'|'rendered'|'consumed'>{}
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export interface McpApprovalOptions {
 decision?:(input:{id:string;runId:string;sessionId:string;server:string;tool:string;answer:string;actor:PipelineActor;at:string})=>Promise<void>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 onError?:(error:unknown)=>void;
 now?:()=>number;
 /** How long a call waits before its run goes on without it (the request stays open). */
 waitMs?:number;
 /** Whether a chat-channel user may decide (a manager of that channel). The console owner needs no check. */
 isManager?:(kind:'discord'|'telegram'|'slack'|'googlechat',userId:string)=>boolean;
}
export type McpApprovalListener=(record:McpApprovalRecord)=>void;

const secretKey=/pass(?:word|wd)?|secret|token|api[-_]?key|apikey|authori[sz]ation|cookie|credential|private[-_]?key|bearer|session[-_]?id|signature|otp|pin$/i;
const secretValue:[RegExp,string][]=[
 [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,'Bearer ***'],
 [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,'***'],
 [/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|AIza|glpat|npm|ya29)[-_.A-Za-z0-9]{12,}/g,'***'],
 [/(:\/\/)[^\s/@:]+:[^\s/@]+@/g,'$1***@'],
 [/\b[A-Fa-f0-9]{40,}\b/g,'***'],
 [/\b[A-Za-z0-9+/_-]{48,}={0,2}/g,'***'],
];
const clipText=(value:string,max:number)=>value.length<=max?value:value.slice(0,max-1)+'…';
/** The arguments as text for a human: secret-looking keys and values, and the configured secrets, replaced by ***. */
export function maskArgs(args:unknown,secrets:readonly string[]=[],max:number=mcpApprovalDefaults.displayMax):string{
 const known=secrets.filter(value=>value.length>=4);
 const maskString=(value:string)=>{
  let out=value;
  for(const secret of known)out=out.split(secret).join('***');
  for(const [pattern,replacement] of secretValue)out=out.replace(pattern,replacement);
  return out;
 };
 const walk=(value:unknown,depth:number):unknown=>{
  if(typeof value==='string')return clipText(maskString(value),400);
  if(value===null||typeof value==='number'||typeof value==='boolean')return value;
  if(depth>5)return '…';
  if(Array.isArray(value))return [...value.slice(0,30).map(item=>walk(item,depth+1)),...value.length>30?['… +'+(value.length-30)+' more']:[]];
  if(typeof value==='object'){
   const out:Record<string,unknown>={};
   for(const [key,item] of Object.entries(value as Record<string,unknown>).slice(0,40))out[maskString(key)]=secretKey.test(key)&&item!==null&&item!==''?'***':walk(item,depth+1);
   return out;
  }
  return String(value);
 };
 try{return clipText(JSON.stringify(walk(args??{},0),null,1)??'{}',max);}catch{return '(표시할 수 없는 인자)';}
}
const hashOf=(args:unknown)=>{let text='';try{text=JSON.stringify(args??{})??'';}catch{/* unhashable arguments never match another call */text=randomUUID();}return createHash('sha256').update(text).digest('hex').slice(0,32);};
const whoLabel=(who:McpApprovalWho|null)=>!who?'시스템':who.kind==='owner'?'웹 콘솔 소유자':who.kind+' 사용자 '+(who.userId??'?');
export const mcpApprovalWhoLabel=whoLabel;

export class McpApprovals {
 #records=new Map<string,McpApprovalRecord>();
 #grants=new Map<string,Set<string>>();
 #waiters=new Map<string,(outcome:McpApprovalOutcome)=>void>();
 #listeners=new Set<McpApprovalListener>();
 #loaded:Promise<void>|undefined;
 #writes:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Store,private readonly options:McpApprovalOptions={}){}

 #now(){return (this.options.now??Date.now)();}
 #report(error:unknown){try{this.options.onError?.(error);}catch{/* an observer never breaks approvals */}}
 #audit(type:string,payload:Record<string,unknown>){void this.options.audit?.(type,payload).catch(error=>this.#report(error));}

 /** Reads the stored requests. Safe to call twice. */
 start():Promise<void>{
  return this.#loaded??=(async()=>{
   try{
    const text=await this.store.get('mcp-approvals.json');
    const parsed=text===undefined?undefined:Saved.parse(JSON.parse(text));
    if(parsed){
     for(const [id,item] of Object.entries(parsed.items))this.#records.set(id,item);
     for(const [session,keys] of Object.entries(parsed.grants))this.#grants.set(session,new Set(keys));
    }
   }catch(error){this.#report(error);}
  })();
 }
 async close(){await this.#writes.catch(()=>undefined);}

 /** Called after every change of a request (created, decided, expired, cancelled, message attached). */
 onChange(listener:McpApprovalListener){this.#listeners.add(listener);return ()=>{this.#listeners.delete(listener);};}
 #emit(record:McpApprovalRecord){for(const listener of this.#listeners){try{listener(record);}catch(error){this.#report(error);}}}
 #persist(){
  const pending=[...this.#records.values()].filter(item=>item.status==='pending');
  const decided=[...this.#records.values()].filter(item=>item.status!=='pending').sort((a,b)=>b.requestedAt.localeCompare(a.requestedAt)).slice(0,mcpApprovalDefaults.keepDecided);
  this.#records=new Map([...pending,...decided].map(item=>[item.id,item]));
  const grants=Object.fromEntries([...this.#grants.entries()].slice(-200).map(([session,keys])=>[session,[...keys].slice(-200)]));
  const body=JSON.stringify({items:Object.fromEntries(this.#records),grants});
  const write=this.#writes.catch(()=>undefined).then(()=>this.store.set('mcp-approvals.json',body));
  this.#writes=write;
  write.catch(error=>this.#report(error));
  return write;
 }
 static grantKey(server:string,tool:string){return server+'\t'+tool;}
 /** Moves a pending request to its final state and wakes the call waiting for it. */
 async #finish(id:string,status:'approved'|'denied'|'expired'|'cancelled',by:McpApprovalWho|null,extra:{mode?:NonNullable<McpApprovalRecord['decision']>['mode'];reason?:string;note?:string}={}){
  const record=this.#records.get(id);
  if(!record||record.status!=='pending')return false;
  const mode=extra.mode??(status==='expired'||status==='cancelled'?status:status==='denied'?'deny':'approve-once');
  record.status=status;
  record.decision={mode,by,at:new Date(this.#now()).toISOString(),...extra.reason?{reason:extra.reason}:{}};
  if(by&&(status==='approved'||status==='denied')){
   const actor:PipelineActor=by.kind==='owner'?{kind:'human',role:'owner',channel:'web'}:{kind:'human',role:'manager',channel:by.kind,name:by.userId??null};
   const answer=status==='denied'?'거절':mode==='approve-always-this-tool'?'이 세션 동안 허용':'한 번 허용';
   await this.options.decision?.({id,runId:record.runId,sessionId:record.sessionId,server:record.server,tool:record.tool,answer,actor,at:record.decision.at}).catch(error=>this.#report(error));
  }
  const waiter=this.#waiters.get(id);
  this.#waiters.delete(id);
  if(waiter){
   record.consumed=true;
   waiter(status==='approved'?{approved:true,via:mode==='approve-always-this-tool'?'always':'once'}:{approved:false,reason:status==='denied'?'denied':status,...extra.reason||extra.note?{note:extra.reason??extra.note}:{}});
  }
  this.#audit('mcp_approval.'+(status==='approved'?'approved':status==='denied'?'denied':status),{id,runId:record.runId,sessionId:record.sessionId,server:record.server,tool:record.tool,mode,by:whoLabel(by),...by?{byKind:by.kind,byUserId:by.userId??null}:{},at:record.decision.at,...extra.reason?{reason:extra.reason}:{}});
  await this.#persist().catch(()=>undefined);
  this.#emit(record);
  return true;
 }

 /**
  * Asks for approval of one call and waits for the answer. A session grant ("이 세션 동안") answers at once; an aborted `signal`
  * cancels the request; the answer of a request adopted after a restart may already be known.
  */
 async request(input:McpApprovalRequest):Promise<McpApprovalOutcome>{
  await this.start();
  const key=McpApprovals.grantKey(input.server,input.tool);
  if(!input.singleUse&&this.#grants.get(input.sessionId)?.has(key)){
   this.#audit('mcp_approval.auto_approved',{runId:input.runId,sessionId:input.sessionId,server:input.server,tool:input.tool,reason:'session grant'});
   await this.options.decision?.({id:randomUUID(),runId:input.runId,sessionId:input.sessionId,server:input.server,tool:input.tool,answer:'허용',
    actor:{kind:'rule',name:'MCP 세션 허용 규칙'},at:new Date(this.#now()).toISOString()}).catch(error=>this.#report(error));
   return {approved:true,via:'session'};
  }
  if(input.signal?.aborted)return {approved:false,reason:'cancelled'};
  const hash=hashOf(input.args);
  let record=input.singleUse?undefined:[...this.#records.values()].find(item=>!item.singleUse&&!this.#waiters.has(item.id)&&!item.consumed&&item.sessionId===input.sessionId&&item.server===input.server&&item.tool===input.tool&&item.argsHash===hash&&(item.status==='pending'||item.status==='approved'||item.status==='denied'));
  if(record&&record.status!=='pending'){
   record.consumed=true;
   void this.#persist().catch(()=>undefined);
   return record.status==='approved'?{approved:true,via:record.decision?.mode==='approve-always-this-tool'?'always':'once'}:{approved:false,reason:'denied',...record.decision?.reason?{note:record.decision.reason}:{}};
  }
  if(record)record.runId=input.runId;
  else{
   const now=this.#now();
   record=McpApprovalRecord.parse({
    id:randomUUID(),runId:input.runId,sessionId:input.sessionId,server:input.server,tool:input.tool,args:maskArgs(input.args,input.secrets??[]),argsHash:hash,
    requestedAt:new Date(now).toISOString(),// Not used: only a version before 0.1.66 (a rollback) reads it.
    expiresAt:new Date(now+7*24*3600_000).toISOString(),
    origin:input.origin??{kind:'unknown'},status:'pending',...input.singleUse?{singleUse:true}:{},
   });
   this.#records.set(record.id,record);
   this.#audit('mcp_approval.requested',{id:record.id,runId:record.runId,sessionId:record.sessionId,server:record.server,tool:record.tool,args:record.args,origin:whoLabel(record.origin),at:record.requestedAt});
  }
  const id=record.id;
  const answer=new Promise<McpApprovalOutcome>(resolve=>{
   let timer:NodeJS.Timeout|undefined;
   const abort=()=>{void this.#finish(id,'cancelled',null,{note:'실행이 취소되었습니다.'});};
   const done=(outcome:McpApprovalOutcome)=>{clearTimeout(timer);input.signal?.removeEventListener('abort',abort);resolve(outcome);};
   this.#waiters.set(id,done);
   input.signal?.addEventListener('abort',abort,{once:true});
   // A single-use request is never adopted by a later call, so its call waits for the answer itself.
   if(!input.singleUse){
    timer=setTimeout(()=>{if(this.#waiters.get(id)===done){this.#waiters.delete(id);done({approved:false,reason:'waiting'});}},this.options.waitMs??mcpApprovalDefaults.waitMs);
    timer.unref?.();
   }
  });
  await this.#persist().catch(()=>undefined);
  this.#emit(record);
  return answer;
 }

 view(record:McpApprovalRecord):McpApprovalView{const {argsHash:_hash,rendered:_rendered,consumed:_consumed,...view}=record;return view;}
 get(id:string):McpApprovalRecord|undefined{return this.#records.get(id);}
 /** Pending requests (oldest first) and the latest decided ones. */
 async list():Promise<{items:McpApprovalView[];recent:McpApprovalView[]}>{
  await this.start();
  const all=[...this.#records.values()];
  return {
   items:all.filter(item=>item.status==='pending').sort((a,b)=>a.requestedAt.localeCompare(b.requestedAt)).map(item=>this.view(item)),
   recent:all.filter(item=>item.status!=='pending').sort((a,b)=>(b.decision?.at??'').localeCompare(a.decision?.at??'')).slice(0,10).map(item=>this.view(item)),
  };
 }
 /** Records of every status, for the channel renderers. */
 records():McpApprovalRecord[]{return [...this.#records.values()];}
 /** Whether `actor` may decide: the console owner, or a manager of the channel they come from. */
 mayDecide(actor:McpApprovalWho):boolean{
  if(actor.kind==='owner')return true;
  if((actor.kind==='discord'||actor.kind==='telegram'||actor.kind==='slack'||actor.kind==='googlechat')&&actor.userId)return (this.#managers.get(actor.kind)??this.options.isManager)?.(actor.kind,actor.userId)===true;
  return false;
 }
 #managers=new Map<string,NonNullable<McpApprovalOptions['isManager']>>();
 /** The chat channel says who its managers are (Discord/Telegram connect after Control starts). */
 setManagerCheck(kind:'discord'|'telegram'|'slack'|'googlechat',check:NonNullable<McpApprovalOptions['isManager']>){this.#managers.set(kind,check);}
 /** The decision of the owner or a manager. The first decision wins; a second one is refused with a conflict. */
 async decide(id:string,body:unknown,actor:McpApprovalWho):Promise<McpApprovalView>{
  await this.start();
  const input=McpApprovalDecisionBody.parse(body);
  if(!this.mayDecide(actor))throw new AppError('forbidden','MCP 도구 승인은 소유자 또는 관리자만 결정할 수 있습니다.',403);
  const record=this.#records.get(id);
  if(!record)throw new AppError('not_found','승인 요청을 찾을 수 없습니다.',404);
  if(record.server===meetApprovalServer&&record.tool===meetApprovalTool&&actor.kind!=='owner')throw new AppError('forbidden','Meet 일정은 소유자만 승인할 수 있습니다.',403);
  if(record.status!=='pending')throw new AppError('conflict','이미 처리된 요청입니다 ('+record.status+').',409);
  if(record.singleUse&&input.decision==='approve-always-this-tool')throw new AppError('invalid_input','This MCP tool requires individual approval.',422);
  if(input.decision==='deny'){await this.#finish(id,'denied',actor,{mode:'deny',...input.reason?{reason:input.reason}:{}});}
  else{
   if(input.decision==='approve-always-this-tool'){
    const grants=this.#grants.get(record.sessionId)??new Set<string>();
    grants.add(McpApprovals.grantKey(record.server,record.tool));
    this.#grants.set(record.sessionId,grants);
   }
   await this.#finish(id,'approved',actor,{mode:input.decision});
   if(input.decision==='approve-always-this-tool'){
    // Other calls of the same session waiting for the same tool are covered by the grant.
    for(const other of [...this.#records.values()])if(!other.singleUse&&other.status==='pending'&&other.sessionId===record.sessionId&&other.server===record.server&&other.tool===record.tool)await this.#finish(other.id,'approved',actor,{mode:'approve-always-this-tool'});
   }
  }
  return this.view(this.#records.get(id)!);
 }
 /** Remembers a chat message that shows a request (so it is edited after a restart too), or what a platform shows now. */
 attachMessage(id:string,ref:z.infer<typeof MessageRef>){
  const record=this.#records.get(id);
  if(!record||record.messages.length>=10||record.messages.some(item=>item.platform===ref.platform&&item.messageId===ref.messageId))return;
  record.messages.push(ref);
  void this.#persist().catch(()=>undefined);
 }
 setRendered(id:string,platform:string,hash:string){
  const record=this.#records.get(id);
  if(!record||record.rendered[platform]===hash)return;
  record.rendered[platform]=hash;
  void this.#persist().catch(()=>undefined);
 }
 /** Cancels the pending requests of a run (the run ended or was cancelled). */
 async cancelRun(runId:string,note='실행이 끝났거나 취소되었습니다.'){
  for(const record of [...this.#records.values()])if(record.runId===runId&&record.status==='pending')await this.#finish(record.id,'cancelled',null,{note});
 }
}

/** What the agent is told when a call is not approved. */
export function refusalText(server:string,tool:string,outcome:Extract<McpApprovalOutcome,{approved:false}>):string{
 const what='MCP tool "'+server+'/'+tool+'"';
 if(outcome.reason==='expired')return 'Not run: the owner did not approve '+what+' within the time limit (the request expired and counts as denied). Do not retry it unless the owner asks; tell them what you wanted to run and why.';
 if(outcome.reason==='waiting')return 'Not run yet: nobody has decided about '+what+'. That is not a refusal – the request stays open with no time limit. Do not do it another way. Go on with work that does not need it; once approved, the same call with the same input runs without asking again. If nothing else is left, tell the owner which approval waits and why.';
 if(outcome.reason==='cancelled')return 'Not run: the approval request for '+what+' was cancelled'+(outcome.note?' ('+outcome.note+')':'')+'.';
 return 'Denied: the owner refused to run '+what+(outcome.note?' (reason: '+outcome.note+')':'')+'. Do not retry the same call; tell the owner what you could not do, or ask what they would rather have.';
}
