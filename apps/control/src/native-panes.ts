import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {Type} from 'typebox';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import type {RunRole} from '@agent-os/contracts/run-policy';
import {backgroundText,type NativeBackgroundCounts} from '@agent-os/contracts/native-agent';
import {answeredQuestion} from './native-async.ts';

/*
 * Agent sessions as panes (how agents use them: agentos-panes-skill/SKILL.md), after herdr's model: every agent session – a conversation, its sub-agents, an
 * automation's or a project's – is one pane with an id of its own (`s:` and the first 8 characters of its session id; sub-agents sit
 * under their conversation), and runs, waits and ends on its own. The herdr-core terminals (agent-terminals.ts) are panes too
 * (`t:<address>`). One tool, `pane`, lists them, reads what one did, waits for one to settle or print something, puts an instruction
 * into one (steered into its run, or queued as its next message), starts a helper (spawn_agent) and stops one.
 *
 * Who may touch what: an agent's own conversation (itself, its parent, its siblings and children) always; another conversation only
 * from an owner's or manager's run, never a guest's or member's conversation, and writing there (send, interrupt, cancel) asks with a
 * confirmation card unless the owner turned agent.paneConfirm off. Reading and waiting never ask.
 */

export const paneToolName='pane';
export type PaneState='working'|'queued'|'blocked'|'idle'|'done'|'failed';
export const paneStates:readonly PaneState[]=['working','queued','blocked','idle','done','failed'];
export const paneStateLabels:Readonly<Record<PaneState,string>>={working:'작업 중',queued:'대기',blocked:'질문 대기',idle:'쉼',done:'끝남',failed:'실패'};
/** States in which a pane is ready for input or finished (herdr's settled idle/done/blocked). */
const settled:ReadonlySet<PaneState>=new Set(['idle','done','failed','blocked']);
export const paneLimits={listDefault:40,listMax:200,readDefault:40,readMax:200,waitDefaultMs:60_000,waitMaxMs:600_000,foldDone:5,textMax:8000,regexMax:200} as const;

export interface PaneItem {
 pane:string;
 kind:'conversation'|'subagent'|'project'|'terminal';
 sessionId:string|null;
 parentPane:string|null;
 /** The conversation a sub-agent belongs to (the web view opens it). */
 parentSessionId?:string|null;
 title:string;
 state:PaneState;
 /** The run state behind it (queued, running, succeeded …); null for a terminal or a conversation without runs. */
 runState:string|null;
 runId:string|null;
 role:string|null;
 model:string|null;
 channel:string;
 lastAt:string|null;
 /** The last thing it did, on one line. */
 last:string|null;
 /** A guest's or member's conversation (listed for the owner's web view only). */
 restricted?:boolean;
 /** In the caller's own conversation tree. */
 own?:boolean;
 /**
  * Work it started that still runs apart from its last run (native-background.ts). `state` stays the run's own (it says whether the pane
  * takes input, and `wait` settles on it); the lists show this beside it, so a finished run is not read as finished work.
  */
 background?:NativeBackgroundCounts;
 address?:string;
}
export interface PaneSummary {total:number;terminals:number;byState:Record<PaneState,number>}

export interface PaneLiveRun {id:string;sessionId:string;parentId:string|null;role:string;queued?:boolean|undefined}
export interface PaneTerminal {address:string;name:string|null;program:string|null;state:'working'|'blocked'|'idle'|'exited';createdBy:string|null;statusAt:string|null;title:string|null}
export interface PaneTerminals {
 list(all?:boolean):Promise<{available:boolean;reason?:string|null|undefined;terminals:PaneTerminal[]}>;
 get(address:string):Promise<PaneTerminal>;
 screen(address:string,lines?:number):Promise<{text:string}>;
 input(address:string,body:unknown):Promise<unknown>;
 interrupt(address:string):Promise<unknown>;
 wait(address:string,timeoutSec?:number):Promise<PaneTerminal>;
 kill(address:string):Promise<unknown>;
}
/** The terminals as panes, with the owner's terminal.agents policy (off | main | all). */
export interface PaneTerminalSource {terminals:PaneTerminals;policy:()=>'off'|'main'|'all'}

/** What both the tool and the web view read. */
export interface PaneData {
 db:Database;
 active():Iterable<PaneLiveRun>;
 /** Open questions (ask_user, confirmation cards) of a session. */
 openQuestions(sessionId:string):number;
 terminals?:PaneTerminalSource|undefined;
 /** Open background work per session (display only). */
 background?:(()=>Promise<ReadonlyMap<string,NativeBackgroundCounts>>)|undefined;
 /** The effective role of a conversation's requester (its newest run's): guest and member conversations are closed to other agents. */
 sessionRole(sessionId:string):Promise<RunRole>;
}
export interface PaneCaller {
 runId:string;sessionId:string;role:'main'|'coding'|'task';
 /** The run's effective role (run-policy): only owner and manager runs reach other conversations. */
 runRole:RunRole;
 /** The conversation the run belongs to: its own session for a main run, its parent's for a sub-agent. */
 mainSessionId:string;
 /** How the caller is named where it puts words (🤖 <label> → …). */
 label:string;
}
export interface PaneHost extends PaneData {
 caller:PaneCaller;
 inject(sessionId:string,text:string,options:{sender:string;mode:'steer'|'followUp';key:string;child:boolean}):Promise<{runId:string;how:'steered'|'queued'|'resumed';state:string}>;
 cancelRun(runId:string):Promise<string>;
 clearQueue(sessionId:string):Promise<number>;
 /** A confirmation card to the caller's requester; true when approved. */
 confirm(text:string,toolCallId:string,args:unknown):Promise<{ok:boolean;reason?:string|undefined}>;
 confirmOther():Promise<boolean>;
 /** spawn_agent (main runs only). */
 spawn?:((args:Record<string,unknown>,signal:AbortSignal|undefined)=>Promise<string>)|undefined;
 /** Fires when a user message reaches the caller: its waits return so it reads the message first. */
 attention():{arrived:Promise<void>;off:()=>void};
}

const nullable=(value:unknown)=>value==null?null:String(value);
const oneLine=(text:string,max:number)=>{const flat=text.replace(/\s+/g,' ').trim();return flat.length<=max?flat:flat.slice(0,max-1)+'…';};
const payloadOf=(raw:unknown):Record<string,unknown>=>{
 if(typeof raw==='string'){try{return JSON.parse(raw) as Record<string,unknown>;}catch{return {};}}
 return raw&&typeof raw==='object'?raw as Record<string,unknown>:{};
};
export const paneIdOf=(sessionId:string)=>'s:'+sessionId.slice(0,8);
export const terminalPaneId=(address:string)=>'t:'+address;
const isGuestRef=(ref:unknown)=>typeof ref==='string'&&ref.includes('#guest:');
const ago=(at:string|null,now:number)=>{
 if(!at)return '';
 const seconds=Math.max(0,Math.round((now-Date.parse(at))/1000));
 return seconds<60?seconds+'s ago':seconds<3600?Math.round(seconds/60)+'m ago':seconds<86400?Math.round(seconds/3600)+'h ago':Math.round(seconds/86400)+'d ago';
};

/** The state of a pane from its newest run, whether that run waits for a slot, and its open questions. */
export function paneState(run:{state:string}|null,options:{child:boolean;queued?:boolean|undefined;questions:number}):PaneState{
 if(!run)return 'idle';
 if(run.state==='queued'||options.queued)return 'queued';
 if(run.state==='running')return options.questions>0?'blocked':'working';
 if(options.questions>0)return 'blocked';
 if(run.state==='succeeded')return options.child?'done':'idle';
 if(run.state==='cancelled'&&!options.child)return 'idle';
 return 'failed';
}

const readTypes=['run.started','message.final','message.interim','tool.start','run.steered','run.question','run.finished'] as const;
const lastTypes=['message.final','message.interim','tool.start','run.steered','run.question','run.finished'] as const;

/** One journal record as a line of a pane's output. */
export function eventLine(type:string,raw:unknown,prompt?:string|null):string{
 const payload=payloadOf(raw);
 switch(type){
  case 'run.started':return '▶ started'+(payload.model?' on '+String(payload.model):'')+(prompt?' — '+oneLine(prompt,400):'');
  case 'message.final':case 'message.interim':return '🗨 '+oneLine(String(payload.text??''),600);
  case 'tool.start':{
   const input=payload.input,shown=input&&typeof input==='object'?JSON.stringify(input):String(input??'');
   return '🔧 '+String(payload.name??'tool')+' '+oneLine(shown,160);
  }
  case 'run.steered':return '✉ '+(payload.sender?String(payload.sender)+': ':'')+oneLine(String(payload.text??''),400);
  case 'run.question':{
   const ask=payload.ask,text=typeof ask==='string'?ask:ask&&typeof ask==='object'?String((ask as Record<string,unknown>).question??(ask as Record<string,unknown>).text??(ask as Record<string,unknown>).title??''):'';
   return '❓ '+(payload.state?String(payload.state)+' ':'')+oneLine(text,300);
  }
  case 'run.finished':return '■ finished '+String(payload.state??'')+(payload.errorMessage?' — '+oneLine(String(payload.errorMessage),200):'');
  default:return type;
 }
}

interface SessionRow {id:string;title:string;channel:string;externalRef:string|null;parent:string|null;project:string|null;updatedAt:string|null}
const toSession=(row:Record<string,unknown>):SessionRow=>({id:String(row.id),title:String(row.title??''),channel:String(row.channel??'console'),externalRef:nullable(row.external_ref),parent:nullable(row.parent_session_id),project:nullable(row.project_id),updatedAt:row.updated_at?new Date(String(row.updated_at)).toISOString():null});

async function sessionsByIds(db:Database,ids:readonly string[]):Promise<SessionRow[]>{
 if(!ids.length)return [];
 return (await db.sql`SELECT id,title,channel,external_ref,parent_session_id,project_id,updated_at FROM native_sessions WHERE id IN ${db.sql(ids)}`).map(toSession);
}

/** The pane a reference names: s:<id prefix> (or a whole session id), a run id (spawn_agent's runId), t:<address> or tN for a terminal. */
export async function resolvePane(db:Database,reference:string):Promise<{kind:'session';session:SessionRow}|{kind:'terminal';address:string}>{
 const text=reference.trim();
 if(/^t:/i.test(text))return {kind:'terminal',address:text.slice(2)};
 if(/^t\d+$/i.test(text))return {kind:'terminal',address:text};
 const id=text.replace(/^s:/i,'').toLowerCase();
 if(!/^[0-9a-f-]{4,36}$/.test(id))throw new AppError('invalid_input','pane은 s:<세션 id 앞부분>, 하위 에이전트 runId, 또는 t:<터미널 주소>여야 합니다: '+text,422);
 const like=id+'%';
 let rows=await db.sql`SELECT id,title,channel,external_ref,parent_session_id,project_id,updated_at FROM native_sessions WHERE id LIKE ${like} LIMIT 2`;
 if(!rows.length){
  const runs=await db.sql`SELECT session_id FROM native_runs WHERE id LIKE ${like} LIMIT 2`;
  if(runs.length===1)rows=await db.sql`SELECT id,title,channel,external_ref,parent_session_id,project_id,updated_at FROM native_sessions WHERE id=${String(runs[0]!.session_id)}`;
 }
 if(rows.length>1)throw new AppError('invalid_input','패널 id가 여럿과 맞습니다. 더 길게 적으세요: '+text,422);
 if(!rows.length)throw new AppError('not_found','패널을 찾을 수 없습니다: '+text+' (pane list로 확인하세요)',404);
 return {kind:'session',session:toSession(rows[0]!)};
}

/** Newest run of each session (an open one first). */
async function newestRuns(db:Database,ids:readonly string[]):Promise<Map<string,{id:string;state:string;model:string|null;role:string;createdAt:string|null}>>{
 const out=new Map<string,{id:string;state:string;model:string|null;role:string;createdAt:string|null}>();
 if(!ids.length)return out;
 const picks=await db.sql`SELECT s.id AS session_id,(SELECT r.id FROM native_runs r WHERE r.session_id=s.id ORDER BY r.state IN ('running','queued') DESC,r.created_at DESC,r.rowid DESC LIMIT 1) AS run_id FROM native_sessions s WHERE s.id IN ${db.sql(ids)}`;
 const runIds=picks.map(row=>nullable(row.run_id)).filter((id):id is string=>!!id);
 if(!runIds.length)return out;
 const runs=await db.sql`SELECT id,session_id,state,model,role,created_at FROM native_runs WHERE id IN ${db.sql(runIds)}`;
 for(const run of runs)out.set(String(run.session_id),{id:String(run.id),state:String(run.state),model:nullable(run.model),role:String(run.role),createdAt:run.created_at?new Date(String(run.created_at)).toISOString():null});
 return out;
}
async function lastLine(db:Database,sessionId:string):Promise<{at:string|null;line:string|null}>{
 const [row]=await db.sql`SELECT type,payload,created_at FROM native_events WHERE session_id=${sessionId} AND type IN ${db.sql([...lastTypes])} ORDER BY seq DESC LIMIT 1`;
 return row?{at:new Date(String(row.created_at)).toISOString(),line:eventLine(String(row.type),row.payload)}:{at:null,line:null};
}

async function describeSessions(data:PaneData,sessions:readonly SessionRow[],own:(session:SessionRow)=>boolean):Promise<PaneItem[]>{
 const runs=await newestRuns(data.db,sessions.map(session=>session.id));
 const live=new Map<string,PaneLiveRun>();
 for(const run of data.active())if(!live.has(run.sessionId)||!run.queued)live.set(run.sessionId,run);
 return Promise.all(sessions.map(async session=>{
  const run=runs.get(session.id)??null,last=await lastLine(data.db,session.id),child=session.parent!==null;
  const liveRun=live.get(session.id),state=paneState(run,{child,queued:liveRun?.queued===true&&liveRun.id===run?.id,questions:data.openQuestions(session.id)});
  return {pane:paneIdOf(session.id),kind:child?'subagent' as const:session.project?'project' as const:'conversation' as const,sessionId:session.id,parentPane:session.parent?paneIdOf(session.parent):null,parentSessionId:session.parent,
   title:session.title,state,runState:run?.state??null,runId:run?.id??null,role:run?.role??(child?null:'main'),model:run?.model??null,channel:session.channel,
   lastAt:last.at??session.updatedAt,last:state==='queued'?'하위 에이전트 슬롯을 기다리는 중 (agent.limits)':last.line,...own(session)?{own:true}:{}};
 }));
}

export interface PaneListOptions {
 /** The caller (a run): its own conversation first; other conversations only for an owner's or manager's run. Null: the owner's web view. */
 caller:PaneCaller|null;
 state?:PaneState|undefined;
 scope?:'own'|'all'|undefined;
 offset?:number|undefined;
 limit?:number|undefined;
 /** Other conversations: those with an open run or active within this many hours. */
 recentHours?:number|undefined;
}
export interface PaneList {items:PaneItem[];summary:PaneSummary;hidden:number;total:number;offset:number;limit:number}

const emptyCounts=()=>Object.fromEntries(paneStates.map(state=>[state,0])) as Record<PaneState,number>;
const ownTree=(caller:PaneCaller|null)=>(session:SessionRow)=>!!caller&&(session.id===caller.mainSessionId||session.parent===caller.mainSessionId);

/** Every pane the caller may see, its own conversation first, then other conversations newest first, then the terminals. */
export async function listPanes(data:PaneData,options:PaneListOptions):Promise<PaneList>{
 const {db}=data,caller=options.caller,limit=Math.min(paneLimits.listMax,Math.max(1,options.limit??paneLimits.listDefault)),offset=Math.max(0,options.offset??0);
 const others=!caller||(options.scope!=='own'&&(caller.runRole==='owner'||caller.runRole==='manager'));
 const since=new Date(Date.now()-(options.recentHours??24)*3600_000).toISOString();
 const mains=others?(await db.sql`SELECT s.id FROM native_sessions s WHERE s.parent_session_id IS NULL AND s.archived_at IS NULL AND (s.updated_at>=${since} OR EXISTS(SELECT 1 FROM native_runs r WHERE r.session_id=s.id AND r.state IN ('running','queued'))) ORDER BY s.updated_at DESC LIMIT 300`).map(row=>String(row.id)):[];
 if(caller&&!mains.includes(caller.mainSessionId))mains.unshift(caller.mainSessionId);
 else if(caller){mains.splice(mains.indexOf(caller.mainSessionId),1);mains.unshift(caller.mainSessionId);}
 let conversations=await sessionsByIds(db,mains);
 const order=new Map(mains.map((id,index)=>[id,index]));
 conversations.sort((a,b)=>(order.get(a.id)??0)-(order.get(b.id)??0));
 // Guests' and members' conversations are closed to agents (listed, marked, for the owner's own view).
 let hidden=0;
 const restricted=new Set<string>();
 for(const session of conversations){
  if(caller&&session.id===caller.mainSessionId)continue;
  const role=isGuestRef(session.externalRef)?'guest':await data.sessionRole(session.id).catch(()=>'owner' as RunRole);
  if(role==='guest'||role==='member')restricted.add(session.id);
 }
 if(caller){hidden=restricted.size;conversations=conversations.filter(session=>!restricted.has(session.id));}
 const children=conversations.length?(await db.sql`SELECT id,title,channel,external_ref,parent_session_id,project_id,updated_at FROM native_sessions WHERE parent_session_id IN ${db.sql(conversations.map(session=>session.id))} ORDER BY created_at`).map(toSession):[];
 const described=await describeSessions(data,[...conversations,...children],ownTree(caller));
 const work=await data.background?.().catch(()=>null);
 for(const item of described){
  if(item.sessionId&&restricted.has(item.sessionId))item.restricted=true;
  const open=item.sessionId?work?.get(item.sessionId):undefined;
  if(open)item.background=open;
 }
 // A conversation, then its children (working ones first, then by last activity).
 const rank:Record<PaneState,number>={blocked:0,working:1,queued:2,idle:3,failed:4,done:5};
 const placeOf=(item:PaneItem)=>item.background?Math.min(rank[item.state],2.5):rank[item.state];
 const byParent=new Map<string,PaneItem[]>();
 for(const item of described)if(item.parentPane){const list=byParent.get(item.parentPane)??[];list.push(item);byParent.set(item.parentPane,list);}
 const tree:PaneItem[]=[];
 for(const item of described){
  if(item.parentPane)continue;
  tree.push(item);
  tree.push(...(byParent.get(item.pane)??[]).sort((a,b)=>placeOf(a)-placeOf(b)||String(b.lastAt).localeCompare(String(a.lastAt))));
 }
 // Terminals (agent-terminals.ts), as the terminal tool shows them: a sub-agent sees only the ones it made.
 const terminals:PaneItem[]=[];
 const source=data.terminals,policy=source?.policy()??'off';
 if(source&&policy!=='off'&&(!caller||policy==='all'||caller.role==='main')){
  const list=await source.terminals.list(true).catch(()=>({available:false,terminals:[] as PaneTerminal[]}));
  if(list.available)for(const item of list.terminals){
   if(caller&&caller.role!=='main'&&item.createdBy!==caller.sessionId)continue;
   const state:PaneState=item.state==='exited'?'done':item.state;
   terminals.push({pane:terminalPaneId(item.address),kind:'terminal',sessionId:null,parentPane:null,title:item.name??item.title??item.program??item.address,state,runState:null,runId:null,role:null,model:item.program,channel:'terminal',lastAt:item.statusAt,last:item.title,address:item.address,...caller&&item.createdBy&&(item.createdBy===caller.sessionId||item.createdBy===caller.mainSessionId)?{own:true}:{}});
  }
 }
 const all=[...tree,...terminals].filter(item=>!options.state||item.state===options.state);
 const byState=emptyCounts();
 for(const item of [...tree,...terminals])byState[item.state]++;
 return {items:all.slice(offset,offset+limit),summary:{total:tree.length+terminals.length,terminals:terminals.length,byState},hidden,total:all.length,offset,limit};
}

/** The list as the agent reads it: a summary line, the tree (finished children past five folded), and how to see more. */
export function formatPaneList(list:PaneList,options:{state?:PaneState|undefined;now?:number}={}):string{
 const now=options.now??Date.now(),{byState}=list.summary;
 const head='패널 '+list.summary.total+'개 — '+paneStates.filter(state=>byState[state]).map(state=>paneStateLabels[state]+' '+byState[state]).join(' · ')+(list.summary.terminals?' (터미널 '+list.summary.terminals+'개 포함)':'')+(list.hidden?' · 게스트·멤버 대화 '+list.hidden+'개는 다룰 수 없어 뺐습니다':'');
 const lines:string[]=[head];
 const folded=new Map<string,number>();
 for(const item of list.items){
  const child=item.parentPane!==null;
  if(child&&!options.state&&!item.background&&(item.state==='done'||item.state==='failed')){
   const seen=folded.get(item.parentPane!)??0;folded.set(item.parentPane!,seen+1);
   if(seen>=paneLimits.foldDone){if(seen===paneLimits.foldDone)lines.push('  └ … 끝난 하위 에이전트 더 있음 (pane list {state:"done"} 또는 {state:"failed"}로 모두 보기)');continue;}
  }
  const kind=item.kind==='terminal'?'terminal':item.kind==='subagent'?(item.role??'child'):item.kind==='project'?'project':'conversation';
  lines.push((child?'  └ ':'')+item.pane+'  '+item.state+'  '+kind+'  "'+oneLine(item.title,60)+'"'+(item.model?'  ['+item.model+']':'')+(item.lastAt?'  '+ago(item.lastAt,now):'')+(item.background?'  · 백그라운드 작업 중: '+backgroundText(item.background):'')+(item.own?'  (yours)':'')+(item.channel!=='console'&&item.kind!=='terminal'?'  · '+item.channel+' 채널':'')+(item.last?'\n'+(child?'      ':'    ')+oneLine(item.last,160):''));
 }
 if(!list.items.length)lines.push('(조건에 맞는 패널이 없습니다)');
 if(list.offset+list.items.length<list.total)lines.push('… '+(list.total-list.offset-list.items.length)+'개 더: pane list {offset:'+(list.offset+list.items.length)+'}');
 return lines.join('\n');
}

/** A pane's output: its journal as lines (assistant text, tool calls, instructions put in, questions, start and end), oldest first. */
export async function readPane(db:Database,sessionId:string,options:{lines?:number|undefined;since?:number|undefined}):Promise<{lines:string[];next:number}>{
 const lines=Math.min(paneLimits.readMax,Math.max(1,options.lines??paneLimits.readDefault));
 const types=db.sql([...readTypes]);
 const rows=options.since!==undefined
  ?await db.sql`SELECT seq,type,run_id,payload FROM native_events WHERE session_id=${sessionId} AND type IN ${types} AND seq>${options.since} ORDER BY seq LIMIT ${lines}`
  :(await db.sql`SELECT seq,type,run_id,payload FROM native_events WHERE session_id=${sessionId} AND type IN ${types} ORDER BY seq DESC LIMIT ${lines}`).reverse();
 const started=[...new Set(rows.filter(row=>row.type==='run.started').map(row=>String(row.run_id)))];
 const prompts=new Map(started.length?(await db.sql`SELECT id,prompt FROM native_runs WHERE id IN ${db.sql(started)}`).map(row=>[String(row.id),String(row.prompt??'')] as const):[]);
 const [top]=await db.sql`SELECT coalesce(max(seq),0) AS value FROM native_events WHERE session_id=${sessionId}`;
 return {lines:rows.map(row=>'#'+String(row.seq)+' '+eventLine(String(row.type),row.payload,prompts.get(String(row.run_id)))),next:rows.length&&options.since!==undefined?Number(rows.at(-1)!.seq):Number(top?.value??0)};
}

const PaneInput=z.object({
 action:z.enum(['list','read','wait','send','run','interrupt','cancel']),
 pane:z.string().min(2).max(80).optional(),
 // list
 state:z.enum(['working','queued','blocked','idle','done','failed']).optional(),
 scope:z.enum(['own','all']).optional(),
 offset:z.number().int().min(0).max(10_000).optional(),
 limit:z.number().int().min(1).max(paneLimits.listMax).optional(),
 // read
 lines:z.number().int().min(1).max(paneLimits.readMax).optional(),
 since:z.number().int().min(0).optional(),
 // wait
 until:z.string().min(4).max(paneLimits.regexMax+7).optional(),
 timeoutMs:z.number().int().min(1000).max(paneLimits.waitMaxMs).optional(),
 // send
 text:z.string().min(1).max(paneLimits.textMax).optional(),
 mode:z.enum(['steer','followUp']).optional(),
 wait:z.boolean().optional(),
 force:z.boolean().optional(),
 // run (spawn_agent)
 task:z.string().min(1).max(100_000).optional(),
 role:z.enum(['coding','task']).optional(),
 cwd:z.string().max(4096).optional(),
 model:z.string().max(200).optional(),
 tier:z.string().max(40).optional(),
 effort:z.string().max(20).optional(),
 agent:z.string().max(100).optional(),
 isolation:z.enum(['auto','worktree','none']).optional(),
}).strict();
type PaneInput=z.infer<typeof PaneInput>;

export const paneDescription='Agent sessions as panes (herdr-style; skill agentos-panes has recipes). Every conversation, sub-agent and automation is a pane s:<id> (sub-agents under their conversation; a spawn_agent runId works too); terminals are t:<address>. list {state?, scope own|all, offset, limit}: tree and states (working, queued, blocked = waiting on a question, idle, done, failed). read {pane, lines | since}: its recent output (text, tool calls, instructions, end); since = the #seq cursor. wait {pane, until: idle (default; settled) | done | blocked | output:<regex>, timeoutMs}: returns early when the user messages you. send {pane, text, mode steer (into the running turn) | followUp (after it), wait?}: an instruction, shown as from you. run {task, role, cwd, model, tier, agent}: a new child (= spawn_agent). interrupt {pane}: stop its current run; cancel {pane}: also its queued messages. Other conversations: owner/manager runs only, never guests\' or members\'; writing there asks the owner first.';

type Target={kind:'session';session:SessionRow}|{kind:'terminal';address:string};

/** The pane tool of one run. */
export function paneTool(host:PaneHost):AgentTool{
 const {db,caller}=host;
 const ok=(text:string,details:Record<string,unknown>={})=>({content:[{type:'text' as const,text}],details});
 const conversationOf=(session:SessionRow)=>session.parent??session.id;
 const ownConversation=(session:SessionRow)=>conversationOf(session)===caller.mainSessionId;
 const trusted=caller.runRole==='owner'||caller.runRole==='manager';
 /** Reading and waiting: the caller's conversation, or (owner/manager runs) another one that is not a guest's or member's. */
 const mayReach=async(session:SessionRow)=>{
  if(ownConversation(session))return;
  if(!trusted)throw new AppError('forbidden','다른 대화의 패널은 소유자·관리자의 실행에서만 다룰 수 있습니다. 이 실행은 자기 대화의 패널만 다룹니다.',403);
  const [main]=session.parent?await sessionsByIds(db,[session.parent]):[session];
  if(isGuestRef(main?.externalRef))throw new AppError('forbidden','게스트 대화에는 다른 에이전트가 접근할 수 없습니다.',403);
  const role=await host.sessionRole(conversationOf(session)).catch(()=>'guest' as RunRole);
  if(role==='guest'||role==='member')throw new AppError('forbidden',(role==='guest'?'게스트':'멤버')+'의 대화에는 다른 에이전트가 접근할 수 없습니다.',403);
 };
 /** Writing outside the caller's conversation: a confirmation card first (agent.paneConfirm). */
 const mayWrite=async(session:SessionRow,what:string,toolCallId:string,args:unknown)=>{
  await mayReach(session);
  if(ownConversation(session)||!await host.confirmOther())return;
  const answer=await host.confirm('에이전트 "'+caller.label+'"이(가) 다른 대화 "'+oneLine(session.title,80)+'"('+paneIdOf(session.id)+')에 '+what+'. 허용할까요?'+(session.channel!=='console'?' 이 대화는 '+session.channel+' 채널에 묶여 있어 그 채널에도 보입니다.':''),toolCallId,args);
  if(!answer.ok)throw new AppError('forbidden','요청자가 다른 대화에 대한 이 작업을 허용하지 않았습니다'+(answer.reason?' ('+answer.reason+')':'')+'. 다른 방법으로 우회하지 말고 무엇을 하려 했는지 알리세요.',403);
 };
 const terminalSource=()=>{
  const source=host.terminals,policy=source?.policy()??'off';
  if(!source||policy==='off'||(policy==='main'&&caller.role!=='main'))throw new AppError('forbidden','터미널 패널을 쓸 수 없습니다 (terminal.agents 설정).',403);
  return source.terminals;
 };
 const terminal=async(address:string,write:boolean,toolCallId:string,args:unknown)=>{
  const terminals=terminalSource(),item=await terminals.get(address);
  const mine=item.createdBy===caller.sessionId||item.createdBy===caller.mainSessionId;
  if(caller.role!=='main'&&!mine)throw new AppError('forbidden','하위 에이전트는 자기가 만든 터미널만 다룰 수 있습니다.',403);
  if(write&&!mine){
   if(!trusted)throw new AppError('forbidden','다른 대화가 만든 터미널은 소유자·관리자의 실행에서만 다룰 수 있습니다.',403);
   if(await host.confirmOther()){const answer=await host.confirm('에이전트 "'+caller.label+'"이(가) 이 대화가 만들지 않은 터미널 '+address+'에 입력합니다. 허용할까요?',toolCallId,args);if(!answer.ok)throw new AppError('forbidden','요청자가 이 터미널 입력을 허용하지 않았습니다.',403);}
  }
  return {terminals,item};
 };
 const describe=async(session:SessionRow)=>(await describeSessions(host,[session],ownTree(caller)))[0]!;
 const header=(item:PaneItem)=>'['+item.pane+' '+item.state+(item.runState?' ('+item.runState+')':'')+' · "'+oneLine(item.title,60)+'"'+(item.model?' · '+item.model:'')+']';
 /** Where each pane's log stood before this run's last instruction: `wait` for an output starts there, so an answer that came before the wait began is not missed. */
 const sentAt=new Map<string,number>();
 /** The instruction's own echo in the log is not output. */
 const echo=oneLine('🤖 '+caller.label+' → ',400).trim();
 const wait=async(target:Target,input:PaneInput,signal:AbortSignal|undefined)=>{
  const until=input.until??'idle',timeout=input.timeoutMs??paneLimits.waitDefaultMs,deadline=Date.now()+timeout;
  let pattern:RegExp|null=null;
  if(until.startsWith('output:')){
   try{pattern=new RegExp(until.slice(7),'i');}catch{throw new AppError('invalid_input','until output:의 정규식이 올바르지 않습니다.',422);}
  }else if(!['idle','done','blocked'].includes(until))throw new AppError('invalid_input','until은 idle, done, blocked, output:<정규식> 중 하나입니다.',422);
  const message=host.attention();
  try{
   if(target.kind==='terminal'){
    const terminals=terminalSource();
    await terminal(target.address,false,'',{});
    for(;;){
     const item=await terminals.get(target.address),state:PaneState=item.state==='exited'?'done':item.state;
     if(pattern){const screen=await terminals.screen(target.address,200);const hit=screen.text.split('\n').find(line=>pattern.test(line));if(hit)return ok('matched in '+terminalPaneId(target.address)+': '+oneLine(hit,300),{met:true,state});}
     else if(until==='blocked'?state==='blocked':until==='done'?state==='done':settled.has(state))return ok(terminalPaneId(target.address)+' is '+state+'.',{met:true,state});
     if(Date.now()>=deadline)return ok('Timed out after '+timeout+' ms: '+terminalPaneId(target.address)+' is '+state+'. A timeout does not prove nothing happened; read it before acting.',{met:false,state});
     if(await Promise.race([delay(1000,false,{signal}),message.arrived.then(()=>true)]))return ok('A user message arrived; read it first. '+terminalPaneId(target.address)+' is '+state+'.',{met:false,state,interrupted:true});
    }
   }
   const session=target.session;
   await mayReach(session);
   if(session.id===caller.sessionId)throw new AppError('invalid_input','자기 자신의 패널은 기다릴 수 없습니다.',422);
   let cursor=input.since??(pattern?sentAt.get(session.id)??(await readPane(db,session.id,{lines:1})).next:0);
   for(;;){
    const item=await describe(session);
    if(pattern){
     const fresh=await readPane(db,session.id,{since:cursor,lines:paneLimits.readMax});
     const hit=fresh.lines.find(line=>!line.includes(echo)&&pattern.test(line));
     if(hit){if(sentAt.has(session.id))sentAt.set(session.id,fresh.next);return ok(header(item)+'\nmatched: '+hit,{met:true,state:item.state,next:fresh.next});}
     if(fresh.lines.length)cursor=fresh.next;
    }else if(until==='blocked'?item.state==='blocked':until==='done'?item.state==='done'||item.state==='idle'||item.state==='failed':settled.has(item.state)){
     const tail=await readPane(db,session.id,{lines:8});
     return ok(header(item)+'\n'+tail.lines.join('\n'),{met:true,state:item.state,next:tail.next});
    }
    if(Date.now()>=deadline)return ok('Timed out after '+timeout+' ms. '+header(item)+(item.last?'\nnow: '+item.last:'')+'\nA timeout does not mean the instruction was lost; read the pane before sending again.',{met:false,state:item.state});
    if(await Promise.race([delay(500,false,{signal}),message.arrived.then(()=>true)]))return ok('A user message arrived; read it first. '+header(item),{met:false,state:item.state,interrupted:true});
   }
  }finally{message.off();}
 };
 return {
  name:'pane',label:'pane',executionMode:'sequential',replay:'never',
  description:paneDescription,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(PaneInput,{io:'input'})),
  execute:async(toolCallId,args,signal)=>{
   signal?.throwIfAborted();
   const input=PaneInput.parse(args);
   const target=async()=>{if(!input.pane)throw new AppError('invalid_input','pane(패널 id, 예: s:1a2b3c4d 또는 t:t3)이 필요합니다.',422);return resolvePane(db,input.pane);};
   switch(input.action){
    case 'list':{
     const list=await listPanes(host,{caller,state:input.state,scope:input.scope,offset:input.offset,limit:input.limit});
     return ok(formatPaneList(list,{state:input.state}),{summary:list.summary,total:list.total,items:list.items.map(item=>({pane:item.pane,state:item.state,kind:item.kind,parentPane:item.parentPane,title:item.title,...item.background?{background:item.background}:{}}))});
    }
    case 'read':{
     const found=await target();
     if(found.kind==='terminal'){const {terminals,item}=await terminal(found.address,false,toolCallId,args);const screen=await terminals.screen(found.address,input.lines??120);return ok('['+terminalPaneId(found.address)+' '+item.state+' · terminal'+(item.name?' "'+item.name+'"':'')+']\n'+screen.text);}
     await mayReach(found.session);
     const item=await describe(found.session),out=await readPane(db,found.session.id,{lines:input.lines,since:input.since});
     return ok(header(item)+'\n'+(out.lines.join('\n')||'(새 출력 없음)')+'\nnext since: '+out.next,{state:item.state,next:out.next});
    }
    case 'wait':return wait(await target(),input,signal);
    case 'send':{
     if(!input.text?.trim())throw new AppError('invalid_input','text가 필요합니다.',422);
     const found=await target();
     if(found.kind==='terminal'){const {terminals}=await terminal(found.address,true,toolCallId,args);await terminals.input(found.address,{text:input.text,...input.force?{force:true}:{}});return ok('보냈습니다: '+terminalPaneId(found.address));}
     const session=found.session;
     if(session.id===caller.sessionId)throw new AppError('invalid_input','자기 자신의 패널에는 보낼 수 없습니다.',422);
     // An answer to a question or a confirmation card is the requester's to give: never words an agent puts in.
     if(answeredQuestion(input.text)!==null)throw new AppError('forbidden','pane send로는 질문·확인 카드에 답할 수 없습니다("질문:" 줄). 답은 요청자가 직접 합니다.',403);
     await mayWrite(session,'지시를 넣습니다: "'+oneLine(input.text,200)+'"',toolCallId,args);
     const text='🤖 '+caller.label+' → '+input.text.trim();
     const before=(await readPane(db,session.id,{lines:1})).next;
     const sent=await host.inject(session.id,text,{sender:'🤖 '+caller.label,mode:input.mode??'steer',key:'pane:'+caller.runId+':'+(toolCallId||randomUUID()),child:session.parent!==null});
     sentAt.set(session.id,before);
     const channel=session.channel!=='console'?' 이 대화는 '+session.channel+' 채널에 묶여 있어 넣은 글이 그 채널에도 보입니다.':'';
     const how=sent.how==='steered'?'진행 중인 실행에 넣었습니다(다음 단계에서 읽음)':sent.how==='resumed'?'끝난 하위 에이전트를 이 지시로 이어서 실행합니다':'다음 메시지로 대기열에 넣었습니다';
     const line=paneIdOf(session.id)+': '+how+' (run '+sent.runId+').'+channel;
     if(!input.wait)return ok(line+' 결과는 pane wait {pane:"'+paneIdOf(session.id)+'"}로 기다리세요.',{how:sent.how,runId:sent.runId});
     const waited=await wait(found,{...input,until:'idle'},signal);
     return ok(line+'\n'+waited.content[0]!.text,{how:sent.how,runId:sent.runId,...waited.details});
    }
    case 'run':{
     if(!host.spawn)throw new AppError('forbidden','하위 에이전트는 대화의 메인 에이전트만 시작할 수 있습니다.',403);
     if(!input.task)throw new AppError('invalid_input','task가 필요합니다.',422);
     const spawnArgs=Object.fromEntries(Object.entries({role:input.role??'task',task:input.task,cwd:input.cwd,model:input.model,tier:input.tier,effort:input.effort,agent:input.agent,isolation:input.isolation}).filter(([,value])=>value!==undefined));
     const text=await host.spawn(spawnArgs,signal);
     const runId=/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/.exec(text)?.[1];
     const [row]=runId?await db.sql`SELECT session_id FROM native_runs WHERE id=${runId}`:[];
     const pane=row?paneIdOf(String(row.session_id)):null;
     return ok(text+(pane?'\nPane: '+pane+' — pane wait {pane:"'+pane+'", until:"done"} then pane read.':''),{runId:runId??null,pane});
    }
    case 'interrupt':case 'cancel':{
     const found=await target();
     if(found.kind==='terminal'){
      const {terminals,item}=await terminal(found.address,true,toolCallId,args);
      if(input.action==='interrupt'){await terminals.interrupt(found.address);return ok('중단 키를 보냈습니다: '+terminalPaneId(found.address));}
      if(item.createdBy!==caller.sessionId&&item.createdBy!==caller.mainSessionId)throw new AppError('forbidden','이 대화가 만든 터미널만 끝낼 수 있습니다. 다른 터미널은 interrupt만 됩니다.',403);
      await terminals.kill(found.address);return ok('끝냈습니다: '+terminalPaneId(found.address));
     }
     const session=found.session;
     if(session.id===caller.sessionId)throw new AppError('invalid_input','자기 자신의 패널은 멈출 수 없습니다. 작업을 끝내려면 답하고 마치세요.',422);
     if(session.id===caller.mainSessionId)throw new AppError('forbidden','하위 에이전트는 자기 상위 대화를 멈출 수 없습니다.',403);
     await mayWrite(session,input.action==='interrupt'?'진행 중인 실행을 멈춥니다':'진행 중인 실행과 대기 중인 메시지를 모두 취소합니다',toolCallId,args);
     const open=await db.sql`SELECT id,state FROM native_runs WHERE session_id=${session.id} AND state IN ('running','queued') ORDER BY state='running' DESC,created_at`;
     const running=open.filter(row=>row.state==='running'||session.parent!==null);
     const states:string[]=[];
     for(const row of input.action==='interrupt'?running.slice(0,1):running)states.push(String(row.id).slice(0,8)+' '+await host.cancelRun(String(row.id)));
     const cleared=input.action==='cancel'&&session.parent===null?await host.clearQueue(session.id).catch(()=>0):0;
     if(!states.length&&!cleared)return ok(paneIdOf(session.id)+': 멈출 실행이 없습니다.');
     return ok(paneIdOf(session.id)+': '+(states.length?'실행 '+states.join(', '):'')+(cleared?(states.length?', ':'')+'대기 메시지 '+cleared+'개 취소':'')+'.');
    }
   }
  },
 };
}
