import {setTimeout as delay} from 'node:timers/promises';
import {nativeTerminalStates,parseQueuePrefix,type NativeQueueMode,type NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {branchNumber} from '@agent-os/contracts/native-branch';
import {activeRun,applyEvent,chatFromDetail,emptyChat,needsSnapshot,notePrompt,type ChatModel} from './chat-model.ts';
import {ControlError,type ControlClient} from './client.ts';

/*
 * One conversation as the CLI drives it: the snapshot, the live event stream (reconnecting after a gap without losing events, since
 * the stream replays everything after the last seq seen), sending messages and the chat commands of the terminal
 * (/new, /resume [메모], /stop, /fork [n] · /clone (moves into the fork); other slash commands Control answers on the side, e.g. /help,
 * /usage, /model, /tree, or records, e.g. /rewind).
 */

export type ChatCommandResult={kind:'sent';runId:string;steered:boolean;followUp?:boolean}|{kind:'info';text:string}|{kind:'new';sessionId:string}|{kind:'stopped';runId:string|null};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The session `agentos chat` uses when none is named: the newest console conversation, else none (a new one is made). */
export function defaultSession(items:readonly NativeSessionSummary[]):NativeSessionSummary|null{
 return [...items].filter(item=>item.parentSessionId===null&&item.channel==='console').sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0]??null;
}

/** A console conversation nobody wrote in for an hour or more (so not one another terminal just opened), with nothing chosen for it; else null. */
export function unusedSession(items:readonly NativeSessionSummary[],now=Date.now()):NativeSessionSummary|null{
 return items.find(item=>item.parentSessionId===null&&item.channel==='console'&&item.lastState===null&&!item.background&&item.connectionId===null&&!item.pinnedAt&&!item.archivedAt&&!item.forkedFrom&&!item.traits?.length&&now-Date.parse(item.updatedAt)>3_600_000)??null;
}

export class ChatSession {
 model:ChatModel;
 connected=false;
 lastError:string|null=null;
 private abort=new AbortController();
 private streaming:Promise<void>|null=null;
 private refreshing:Promise<void>|null=null;
 constructor(private readonly client:ControlClient,readonly sessionId:string,private readonly onChange:()=>void=()=>{}){this.model=emptyChat(sessionId);}

 /** Reads the snapshot (runs, prompts, recorded events). Call before start(): the stream then continues after the snapshot's last seq. */
 async load(){
  this.model=chatFromDetail(await this.client.detail(this.sessionId));
  this.onChange();
 }
 /** Streams events until close(); reconnects after a dropped connection. */
 start(){
  if(this.streaming)return;
  const signal=this.abort.signal;
  this.streaming=(async()=>{
   let failures=0;
   while(!signal.aborted){
    try{
     this.connected=true;this.onChange();
     await this.client.events(this.sessionId,this.model.lastSeq,event=>{
      const {newRun}=applyEvent(this.model,event);
      if(newRun&&needsSnapshot(this.model))this.refresh();
      this.onChange();
     },signal);
     failures=0;
    }catch(error){
     failures++;
     this.lastError=error instanceof Error?error.message:'연결 오류';
    }
    this.connected=false;
    if(signal.aborted)break;
    this.onChange();
    await delay(Math.min(5000,500*2**Math.min(failures,4)),undefined,{signal}).catch(()=>undefined);
   }
  })();
 }
 /** Reads the snapshot again (prompts of runs that the stream announced), at most one at a time. */
 refresh(){
  if(this.refreshing)return;
  this.refreshing=this.client.detail(this.sessionId).then(detail=>{
   const fresh=chatFromDetail(detail);
   for(const run of fresh.runs){const known=this.model.runs.find(item=>item.id===run.id);if(known&&!known.prompt)known.prompt=run.prompt;if(known&&run.wake)known.wake=run.wake;}
   if(fresh.title)this.model.title=fresh.title;
   this.onChange();
  },()=>undefined).finally(()=>{this.refreshing=null;});
 }
 async close(){this.abort.abort();await this.streaming?.catch(()=>undefined);}

 /** Sends what the owner typed: a chat command or a message to the agent. */
 async input(text:string,mode?:NativeQueueMode):Promise<ChatCommandResult>{
  const trimmed=text.trim();
  if(!trimmed)return {kind:'info',text:''};
  const [name,...rest]=trimmed.split(/\s+/),args=rest.join(' ');
  if(name==='/new')return {kind:'new',sessionId:(await this.client.createSession(args||undefined)).id};
  if(name==='/stop'||name==='/cancel'){
   const run=activeRun(this.model);
   if(!run)return {kind:'stopped',runId:null};
   await this.client.cancel(run.id);
   return {kind:'stopped',runId:run.id};
  }
  // `/fork [n]` and `/clone` (native-branch.ts): a new conversation with this one up to message n (all of it without); the terminal
  // moves into it, the original stays as it is. `/tree` shows the numbers (a side command); `/rewind` goes to Control as a command.
  if(name==='/fork'||name==='/clone'){
   const number=name==='/fork'?branchNumber(args):null;
   if(name==='/fork'&&args&&number===null)return {kind:'info',text:'`/fork <메시지 번호>`처럼 번호를 적으세요. 번호는 /tree 로 봅니다.'};
   const runId=number===null?null:(await this.client.branches(this.sessionId)).turns.find(turn=>turn.number===number)?.runId??null;
   if(number!==null&&!runId)return {kind:'info',text:number+'번 메시지가 없습니다. /tree 로 번호를 확인하세요.'};
   return {kind:'new',sessionId:(await this.client.fork(this.sessionId,runId??void 0)).sessionId};
  }
  if(name==='/resume'&&!uuid.test(args)){
   await this.client.resume(this.sessionId,args||undefined);
   return {kind:'info',text:'이어서 진행하도록 요청했습니다.'};
  }
  if(name?.startsWith('/')&&name.length>1&&!name.includes('/',1)){
   try{const answer=await this.client.side(trimmed,this.sessionId);return {kind:'info',text:answer.text};}
   catch(error){if(!(error instanceof ControlError)||error.status!==422)throw error;/* not a side command: it goes to the agent */}
  }
  const accepted=await this.client.send(this.sessionId,trimmed,undefined,mode);
  // A prefix (>>, /later, /now) chose the delivery; Control keeps the message without it.
  const prefixed=parseQueuePrefix(trimmed),shown=prefixed.mode&&prefixed.text.trim()?prefixed.text.trim():trimmed;
  notePrompt(this.model,accepted.runId,shown,Boolean(accepted.steered));
  this.onChange();
  return {kind:'sent',runId:accepted.runId,steered:Boolean(accepted.steered),...accepted.followUp?{followUp:true}:{}};
 }
 /** The delivery a message sent now would get by default (agent.queueMode), for Alt+Enter's "the other way". */
 async defaultQueueMode():Promise<NativeQueueMode>{
  try{return (await this.client.queue(this.sessionId)).defaultMode;}catch{return 'steer';}
 }
 /** Resolves when `runId` (or, for a steered message, the run it joined) has finished. */
 async waitFor(runId:string,timeoutMs=60*60_000):Promise<string>{
  const until=Date.now()+timeoutMs;
  for(;;){
   const run=this.model.runs.find(item=>item.id===runId);
   if(run&&nativeTerminalStates.includes(run.state))return run.state;
   if(Date.now()>until)throw new Error('답을 기다리다 시간이 초과되었습니다.');
   await delay(200);
  }
 }
}
