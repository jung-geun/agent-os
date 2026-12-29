import type {Database} from '@agent-os/db';
import {NativeTodo,type NativeTodoList} from '@agent-os/contracts/native-agent';
import {z} from 'zod';
import {modeCall} from './native-permission-mode.ts';
import {readOnlyCommand} from './tool-permissions.ts';

/*
 * Keep going until the work is done, for every model alike (hooked from NativeAgentService):
 *
 * - The work ledger: a conversation's todo list outlives the run that wrote it (native_work_ledgers). A new list may leave an open item
 *   out only by naming it in `dropped` with a reason.
 * - The finish gate: a main run that stops with open items goes on, unless each of them waits for the owner or for work still running.
 *   It goes on only while something moves: after `stallLimit` continuations in a row without progress the run ends and says what is left.
 */
export const stallLimit=2;

// Loose on length: a masked secret can be longer than what it hides.
const Stored=z.array(z.object({...NativeTodo.shape,content:z.string().min(1)}));
export interface WorkLedger {todos:NativeTodo[];/** The owner stopped the conversation's work after this list was written: nothing pushes it on until a run writes the list again. */stopped:boolean}

/** The conversation's current list: the newest one of a run that was not rewound. */
export async function readLedger(db:Database,sessionId:string):Promise<WorkLedger>{
 const [row]=await db.sql`SELECT l.todos,l.updated_at FROM native_work_ledgers l JOIN native_runs r ON r.id=l.run_id
  WHERE l.session_id=${sessionId} AND r.rewound_at IS NULL ORDER BY l.updated_at DESC,l.rowid DESC LIMIT 1`;
 if(!row)return {todos:[],stopped:false};
 const raw:unknown=typeof row.todos==='string'?JSON.parse(row.todos):row.todos,todos=Stored.parse(raw);
 // A run cancelled while it worked, or `/stop`. A waiting message taken back stopped no work.
 const [stop]=await db.sql`SELECT max(finished_at) AS at FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL
  AND (state='cancelled' AND started_at IS NOT NULL OR trim(prompt)='/stop' AND final_text LIKE '⏹%')`;
 const at=(value:unknown)=>value?new Date(value as string|Date).getTime():0;
 return {todos,stopped:at(stop?.at)>=at(row.updated_at)};
}
export const openTodos=(todos:readonly NativeTodo[])=>todos.filter(todo=>todo.status!=='completed');
const key=(content:string)=>content.normalize('NFC').replace(/\s+/g,' ').trim().toLowerCase();
interface TaskChange {key:string;title:string;status:string;at:string;reason?:string;nextStep?:string}
/** Keep deltas, not a second task store. Closed items omitted from a later list remain visible. */
export async function writeLedger(db:Database,run:{id:string;sessionId:string},todos:readonly NativeTodo[],dropped:NativeTodoList['dropped']=[]):Promise<void>{
 const now=new Date().toISOString(),list=JSON.stringify(todos);
 await db.tx(async sql=>{
  const [previous]=await sql`SELECT l.todos FROM native_work_ledgers l JOIN native_runs r ON r.id=l.run_id
   WHERE l.session_id=${run.sessionId} AND r.rewound_at IS NULL ORDER BY l.updated_at DESC,l.rowid DESC LIMIT 1`;
  const [current]=await sql`SELECT task_changes,todos,updated_at FROM native_work_ledgers WHERE run_id=${run.id}`;
  const parse=(raw:unknown)=>typeof raw==='string'?JSON.parse(raw):raw;
  const before=new Map(Stored.parse(parse(previous?.todos)??[]).map(todo=>[key(todo.content),todo]));
  const change=(todo:NativeTodo,at:string):TaskChange=>({key:key(todo.content),title:todo.content,at,status:todo.status==='completed'?'done':todo.blockedReason?'blocked':todo.waitingOn==='owner'?'waiting_on_owner':todo.waitingOn==='work'?'waiting_on_work':todo.status==='pending'?'planned':'in_progress',...todo.blockedReason?{reason:todo.blockedReason}:{},...todo.nextStep?{nextStep:todo.nextStep}:{}});
  const prior=(parse(current?.task_changes)??(current?Stored.parse(parse(current.todos)).map(todo=>change(todo,String(current.updated_at))):[])) as TaskChange[];
  const changes=new Map(prior.map(item=>[item.key,item]));
  for(const todo of todos){
   const old=before.get(key(todo.content)),item=change(todo,now);
   if(!old||JSON.stringify(change(old,now))!==JSON.stringify(item))changes.set(item.key,item);
  }
  for(const item of dropped)changes.set(key(item.content),{key:key(item.content),title:item.content,status:'dropped',at:now,reason:item.reason});
  const json=JSON.stringify([...changes.values()]);
  await sql`INSERT INTO native_work_ledgers(run_id,session_id,todos,updated_at,task_changes) VALUES(${run.id},${run.sessionId},${list},${now},${json})
   ON CONFLICT(run_id) DO UPDATE SET todos=excluded.todos,updated_at=excluded.updated_at,task_changes=excluded.task_changes`;
 });
}

/** Why a new list may not replace the old one: open items it neither keeps nor drops with a reason; null when it may. */
export function lostItems(before:readonly NativeTodo[],next:NativeTodoList):string|null{
 const named=new Set([...next.todos,...next.dropped??[]].map(item=>key(item.content)));
 const lost=openTodos(before).filter(todo=>!named.has(key(todo.content)));
 return lost.length?'Not saved: open items are missing from the new list. Keep them, or name them in dropped with a short reason:\n'+lost.map(todo=>'- '+todo.content).join('\n'):null;
}

/** Whether every open item waits for something that is really there: an open question to the owner, or work still running. */
export function allWaiting(open:readonly NativeTodo[],now:{owner:boolean;work:boolean}):boolean{
 return open.every(todo=>todo.waitingOn==='owner'?now.owner:todo.waitingOn==='work'&&now.work);
}

/** Whether a call that succeeded changed something (as plan mode judges it; a command by its own words). */
export function changesState(name:string,args:unknown,root:string,details?:unknown):boolean{
 const exitCode=(details as {exitCode?:unknown}|null|undefined)?.exitCode;
 if(typeof exitCode==='number'&&exitCode!==0)return false;
 if(name==='exec')return !readOnlyCommand(String((args as {command?:unknown}|null)?.command??''));
 return modeCall('plan',name,args,{root}).decision!=='allow';
}
/** The Antigravity CLI's own tools, known only by name: whether it wrote something or ran a command. */
export const cliToolChanges=(name:string)=>/write|edit|replace|create|delete|patch|command|exec|shell|bash/i.test(name);

export class FinishGate {
 private readonly seen=new Set<string>();
 private moved=false;
 private stalls=0;
 constructor(todos:readonly NativeTodo[]){this.seen.add(JSON.stringify(todos));}
 /** A saved list is progress when this run did not have it before (turning a status back and forth is none). */
 written(todos:readonly NativeTodo[]){const list=JSON.stringify(todos);if(!this.seen.has(list)){this.seen.add(list);this.moved=true;}}
 acted(){this.moved=true;}
 /** The run stops with open items: whether it goes on. */
 goesOn():boolean{
  if(this.moved){this.moved=false;this.stalls=0;}
  if(this.stalls>=stallLimit)return false;
  this.stalls++;return true;
 }
}
