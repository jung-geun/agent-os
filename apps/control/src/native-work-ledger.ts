import type {Database} from '@agent-os/db';
import {createHash} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {NativeRequester,NativeTodo,TodoId,TodoRemovalCategory,TodoCommand} from '@agent-os/contracts/native-agent';
import {z} from 'zod';
import {requesterRank} from './native-requester.ts';
import {modeCall} from './native-permission-mode.ts';
import {readOnlyCommand} from './tool-permissions.ts';

export const stallLimit=3;
const key=(content:string)=>content.normalize('NFC').replace(/\s+/g,' ').trim().toLowerCase();
const identifier=(sessionId:string,content:string)=>createHash('sha256').update(sessionId+'\n'+key(content)).digest('hex').slice(0,32);
const StoredItem=z.object({...NativeTodo.shape,content:z.string().min(1),id:TodoId.optional(),parentId:TodoId.optional(),
 phase:z.enum(['deferred','removed']).optional(),reason:z.string().optional(),category:TodoRemovalCategory.optional(),relatedId:TodoId.optional(),autoEligible:z.boolean().optional(),
 /** Server-recorded: the lowest requester that ever wrote the item (null: unknown). An automatic return runs with no more than this. */
 by:NativeRequester.nullable().optional(),
 /** Automatic returns so far: each doubles the idle time of the next one. */
 wakes:z.number().int().min(0).optional(),
 /** What the item was before it was taken up again (finished or removed), newest last: asking again never erases the record. */
 history:z.array(z.object({status:z.string(),reason:z.string().optional(),category:z.string().optional(),relatedId:z.string().optional(),evidence:z.string().optional()})).optional(),
});
const Stored=z.array(StoredItem);
export type LedgerTodo=z.infer<typeof StoredItem>&{id:string};
export interface WorkLedger {todos:LedgerTodo[];stopped:boolean}
const json=(raw:unknown):unknown=>typeof raw==='string'?JSON.parse(raw):raw;
const at=(value:unknown)=>value?new Date(value as string|Date).getTime():0;

export async function readLedger(db:Pick<Database,'sql'>,sessionId:string):Promise<WorkLedger>{
 const [row]=await db.sql`SELECT l.todos,l.updated_at FROM native_work_ledgers l JOIN native_runs r ON r.id=l.run_id
  WHERE l.session_id=${sessionId} AND r.rewound_at IS NULL ORDER BY l.updated_at DESC,l.rowid DESC LIMIT 1`;
 if(!row)return {todos:[],stopped:false};
 const todos=Stored.parse(json(row.todos)).map(todo=>({...todo,id:todo.id??identifier(sessionId,todo.content)}));
 const [stop]=await db.sql`SELECT max(finished_at) AS at FROM native_runs WHERE session_id=${sessionId} AND role='main' AND rewound_at IS NULL
  AND ((state='cancelled' AND started_at IS NOT NULL) OR (trim(prompt)='/stop' AND final_text LIKE '⏹%'))`;
 return {todos,stopped:at(stop?.at)>=at(row.updated_at)};
}
export const openTodos=<T extends NativeTodo&{phase?:string}>(todos:readonly T[])=>todos.filter(todo=>!todo.phase&&todo.status!=='completed');
const invalid=(message:string):never=>{throw new AppError('invalid_input',message,422);};
interface TaskChange {key:string;title:string;status:string;at:string;id?:string;reason?:string;nextStep?:string}
function delta(todo:LedgerTodo,now:string):TaskChange{
 return {key:key(todo.content),id:todo.id,title:todo.content,at:now,
  status:todo.phase??(todo.status==='completed'?'done':todo.waitingOn==='owner'?'waiting_on_owner':todo.blockedReason?'blocked':todo.waitingOn==='work'?'waiting_on_work':todo.status==='pending'?'planned':'in_progress'),
  reason:todo.phase==='removed'?[todo.category,todo.relatedId,todo.reason].filter(Boolean).join(' '):todo.reason??todo.blockedReason,nextStep:todo.nextStep};
}

/**
 * What a request still has to add to the list at the end of its run. Nothing when the run put new items on the list itself (its own
 * words for the same request); an item already open or deferred, or one this run finished, stays as it is.
 */
async function intakeItems<T extends {content:string}>(sql:Database['sql'],run:{id:string;sessionId:string},before:readonly LedgerTodo[],items:readonly T[]):Promise<T[]>{
 const ids=(raw:unknown)=>new Set(Stored.parse(json(raw)??[]).map(todo=>todo.id??identifier(run.sessionId,todo.content)));
 const [own]=await sql`SELECT todos FROM native_work_ledgers WHERE run_id=${run.id}`;
 if(own){
  const [earlier]=await sql`SELECT l.todos FROM native_work_ledgers l JOIN native_runs r ON r.id=l.run_id
   WHERE l.session_id=${run.sessionId} AND l.run_id<>${run.id} AND r.rewound_at IS NULL ORDER BY l.updated_at DESC,l.rowid DESC LIMIT 1`;
  const known=ids(earlier?.todos);
  if([...ids(own.todos)].some(id=>!known.has(id)))return [];
 }
 return items.filter(item=>{
  const old=before.find(todo=>todo.id===identifier(run.sessionId,item.content));
  return !old||!own&&(old.phase==='removed'||!old.phase&&old.status==='completed');
 });
}
/** A finished or removed item taken up again: open once more, with what it was kept in its history. */
function reopened(old:LedgerTodo,status:NativeTodo['status']):LedgerTodo{
 const past={status:old.phase??old.status,...old.reason?{reason:old.reason}:{},...old.category?{category:old.category}:{},...old.relatedId?{relatedId:old.relatedId}:{},...old.evidence?{evidence:old.evidence}:{}};
 return {id:old.id,content:old.content,status,...old.parentId?{parentId:old.parentId}:{},...old.by!==undefined?{by:old.by}:{},history:[...old.history??[],past].slice(-10)};
}

/** One mutation, applied to the latest snapshot inside the existing ledger transaction. */
export async function mutateLedger(sql:Database['sql'],run:{id:string;sessionId:string},command:TodoCommand,
 options:{canRemove?:boolean;auto?:boolean;requester?:NativeRequester|null;wake?:'auto'|'owner';validate?:(before:LedgerTodo[],after:LedgerTodo[])=>Promise<string|null>;intake?:{deferred:ReadonlySet<string>}}={}):Promise<LedgerTodo[]>{
 const {todos:before}=await readLedger({sql},run.sessionId);
 if(options.intake&&'action' in command&&command.action==='add'){
  const items=await intakeItems(sql,run,before,command.items);
  if(!items.length)return before;
  command={...command,items};
 }
 const next=applyTodo(before,run.sessionId,command,options),taken=new Set('action' in command&&command.action==='add'?command.items.map(item=>identifier(run.sessionId,item.content)):[]);
 const todos=options.intake?next.map(todo=>taken.has(todo.id)&&options.intake!.deferred.has(todo.content)?{...todo,phase:'deferred' as const,reason:'요청자가 나중으로 미뤘습니다.',autoEligible:false}:todo):next;
 if(todos===before||JSON.stringify(todos)===JSON.stringify(before))return before;
 const refused=await options.validate?.(before,todos);
 if(refused)invalid(refused);
 const [current]=await sql`SELECT task_changes,todos,updated_at FROM native_work_ledgers WHERE run_id=${run.id}`;
 const now=new Date().toISOString();
 const prior=(json(current?.task_changes)??(current?Stored.parse(json(current.todos)).map(todo=>delta({...todo,id:todo.id??identifier(run.sessionId,todo.content)},String(current.updated_at))):[])) as TaskChange[];
 const changes=new Map(prior.map(change=>[change.key,change]));
 const old=new Map(before.map(todo=>[todo.id,todo]));
 for(const todo of todos)if(JSON.stringify(old.get(todo.id))!==JSON.stringify(todo))changes.set(key(todo.content),delta(todo,now));
 const list=JSON.stringify(todos),changeList=JSON.stringify([...changes.values()]);
 await sql`INSERT INTO native_work_ledgers(run_id,session_id,todos,updated_at,task_changes) VALUES(${run.id},${run.sessionId},${list},${now},${changeList})
  ON CONFLICT(run_id) DO UPDATE SET todos=excluded.todos,updated_at=excluded.updated_at,task_changes=excluded.task_changes`;
 return todos;
}

export function applyTodo(before:LedgerTodo[],sessionId:string,command:TodoCommand,options:{canRemove?:boolean;auto?:boolean;requester?:NativeRequester|null;wake?:'auto'|'owner'}={}):LedgerTodo[]{
 const after=patch(before,sessionId,command,options),{requester}=options;
 const working=(list:LedgerTodo[])=>openTodos(list).filter(todo=>todo.status==='in_progress').length;
 if(working(after)>1&&working(after)>working(before))invalid('Only one item can be in_progress at a time; set the other one to pending first.');
 if(after===before||requester===undefined)return after;
 const old=new Map(before.map(todo=>[todo.id,JSON.stringify(todo)]));
 return after.map(todo=>old.get(todo.id)===JSON.stringify(todo)||todo.by!==undefined&&requesterRank(todo.by)<=requesterRank(requester)?todo:{...todo,by:requester});
}
function patch(before:LedgerTodo[],sessionId:string,command:TodoCommand,{canRemove=false,auto=false,wake}:{canRemove?:boolean;auto?:boolean;wake?:'auto'|'owner'}):LedgerTodo[]{
 const todos=[...before];
 const find=(id:string)=>todos.find(todo=>todo.id===id)??invalid('Unknown TODO ID: '+id);
 const add=(todo:NativeTodo,parentId?:string)=>{
  const id=identifier(sessionId,todo.content),index=todos.findIndex(item=>item.id===id),old=todos[index];
  // A finished or removed title asked for again is new work; it keeps its own protection, never gains a parent.
  if(old){
   if(old.phase==='removed'||!old.phase&&old.status==='completed'&&todo.status==='pending')todos[index]=reopened(old,todo.status);
   return;
  }
  if(parentId){const parent=find(parentId);if(parent.phase||parent.status==='completed')invalid('A subtask needs a current parent.');}
  todos.push({...todo,id,...parentId?{parentId}:{}});
 };
 if('todos' in command){
  let updated=0;
  for(const todo of command.todos){
   const old=before.find(item=>item.id===identifier(sessionId,todo.content));
   if(!old){add(todo);continue;}
   if(old.phase)continue;
   const next=old.status==='completed'&&todo.status!=='completed'?reopened(old,todo.status):{...old,status:todo.status};
   for(const field of ['waitingOn','blockedReason','nextStep','evidence'] as const)if(todo[field]!==undefined)Object.assign(next,{[field]:todo[field]});
   if(JSON.stringify(old)===JSON.stringify(next))continue;
   if(++updated>1)invalid('Update exactly one existing TODO per call. Omitted items are unchanged.');
   todos[todos.indexOf(old)]=next;
  }
 }else if(command.action==='list')return before;
 else if(command.action==='add')for(const item of command.items)add({content:item.content,status:'pending'},item.parentId);
 else{
  const old=find(command.id),next=command.action==='update'&&!old.phase&&old.status==='completed'&&command.changes.status&&command.changes.status!=='completed'?reopened(old,command.changes.status):{...old};
  if(old.phase==='removed')invalid('Removed TODOs are read-only.');
  switch(command.action){
   case 'update':
    if(old.phase)invalid('Resume a deferred TODO before updating it.');
    for(const [field,value] of Object.entries(command.changes)){
     if(value===null)Reflect.deleteProperty(next,field);else Object.assign(next,{[field]:value});
    }
    break;
   case 'defer':
    if(old.status==='completed')invalid('Completed TODOs cannot be deferred.');
    // An automatic run cannot arm another wake, even through a newly created item.
    next.phase='deferred';next.reason=command.reason;next.autoEligible=old.phase==='deferred'?old.autoEligible:!auto;
    break;
   case 'resume':
    if(old.phase!=='deferred')invalid('Only deferred TODOs can be resumed.');
    delete next.phase;delete next.reason;delete next.autoEligible;next.status='pending';
    if(wake==='auto')next.wakes=(old.wakes??0)+1;else if(wake==='owner')delete next.wakes;
    break;
   case 'remove': {
    // Subtasks too: an agent that could remove its own items dropped work nobody had decided to drop.
    if(!canRemove)throw new AppError('forbidden','Protected TODO: the owner or a manager must start this run with /todo-remove '+old.id+'. Otherwise defer it with the reason, or mark it completed with its evidence.',403);
    const linked=command.category==='duplicate-of'||command.category==='superseded-by';
    if(linked){
     if(!command.relatedId||command.relatedId===old.id)invalid('A different, existing related TODO ID is required.');
     const related=find(command.relatedId!);if(related.phase==='removed')invalid('The related TODO was removed.');
    }else if(command.relatedId)invalid('This removal category does not take a related ID.');
    next.phase='removed';next.reason=command.reason;next.category=command.category;next.relatedId=command.relatedId;
    break;
   }
  }
  todos[todos.indexOf(old)]=next;
 }
 return todos;
}

export function todoDigest(todos:readonly LedgerTodo[],includeRemoved=false,offset=0){
 const visible=todos.filter(todo=>todo.phase==='deferred'||(!todo.phase&&todo.status!=='completed')||(includeRemoved&&todo.phase==='removed'));
 return visible.slice(offset,offset+25).map(todo=>`- [${todo.phase??todo.status}${todo.waitingOn?', waiting on '+todo.waitingOn:''}] ${todo.content} (${todo.id})${todo.reason?' — '+todo.reason:''}`).join('\n')
  +(visible.length>offset+25?`\n… ${visible.length-offset-25} more items. Use list with offset ${offset+25}.`:'');
}

/**
 * The open items the run can go on with now. Left out: those waiting for something that is really there – the owner, once told what is
 * needed (an open question, or this answer's text), or work still running.
 */
export function actionable<T extends NativeTodo>(open:readonly T[],now:{owner:boolean;work:boolean}):T[]{
 return open.filter(todo=>!(todo.waitingOn==='owner'?now.owner:todo.waitingOn==='work'&&now.work));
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

/** Go on with any item; change the approach; hand the hard part to a stronger model. */
export type StallStep='continue'|'change'|'escalate';
const stallSteps:readonly StallStep[]=['continue','change','escalate'];
/** Items a later look at the list may take up: still open, or deferred by the agent (not by the requester, nor for an answer). */
export const leftOver=(todos:readonly LedgerTodo[])=>todos.filter(todo=>todo.phase?todo.phase==='deferred'&&todo.autoEligible!==false&&todo.waitingOn!=='owner':todo.status!=='completed');
/** A command that does more than read (a test, a build, a deployment) and whether it failed; null for anything else. */
export function checkOutcome(name:string,args:unknown,isError:boolean,details?:unknown):{command:string;failed:boolean}|null{
 const command=name==='exec'?String((args as {command?:unknown}|null)?.command??'').trim():'';
 if(!command||readOnlyCommand(command))return null;
 const exitCode=(details as {exitCode?:unknown}|null|undefined)?.exitCode;
 return {command,failed:isError||typeof exitCode==='number'&&exitCode!==0};
}
export class FinishGate {
 private readonly failed=new Set<string>();
 private readonly seen=new Set<string>();
 private moved=false;
 private stalls=0;
 private fresh=false;
 private reviews=0;
 constructor(todos:readonly NativeTodo[]){this.seen.add(JSON.stringify(todos));}
 /** A saved list is progress when this run did not have it before (turning a status back and forth is none). */
 written(todos:readonly NativeTodo[]){const list=JSON.stringify(todos);if(!this.seen.has(list)){this.seen.add(list);this.moved=true;}}
 acted(){this.moved=true;this.fresh=true;}
 /** A command failed and has not succeeded since (until the next look, which names it as something to check). */
 checked(outcome:{command:string;failed:boolean}|null){if(!outcome)return;if(outcome.failed){this.failed.add(outcome.command);this.fresh=true;}else this.failed.delete(outcome.command);}
 get unchecked():boolean{return this.failed.size>0;}
 /**
  * The list is done (or only waits): whether the agent looks for the next task once more. Only after something changed since the last
  * look, so a look that leads to no work ends the run; `max` bounds them in one run.
  */
 looksOn(max:number):boolean{
  if(!this.fresh||this.reviews>=max)return false;
  this.fresh=false;this.failed.clear();this.reviews++;return true;
 }
 /** The run stops with items it could go on with: what it does next (each step without progress is a different one), or null to end. */
 next():StallStep|null{
  if(this.moved){this.moved=false;this.stalls=0;}
  return this.stalls>=stallLimit?null:stallSteps[this.stalls++]!;
 }
}

export const todoWakeIdleMs=(value=process.env.AGENTOS_TODO_IDLE_MINUTES)=>{
 const minutes=Number(value);
 return Number.isFinite(minutes)&&minutes>=1?Math.min(minutes,7*24*60)*60_000:2*60*60_000;
};

// Shared by the scanner and its transactional recheck. The latest unrewound snapshot alone is authoritative.
const wakeCandidates=`WITH snapshots AS (
 SELECT l.*,row_number() OVER (PARTITION BY l.session_id ORDER BY l.updated_at DESC,l.rowid DESC) AS newest
 FROM native_work_ledgers l JOIN native_runs r ON r.id=l.run_id WHERE r.rewound_at IS NULL
), eligible AS (
 SELECT l.session_id,l.run_id,l.updated_at,json_extract(j.value,'$.id') AS item_id
 FROM snapshots l JOIN native_sessions s ON s.id=l.session_id JOIN json_each(l.todos) j
 LEFT JOIN project_sessions ps ON ps.session_id=s.id LEFT JOIN projects p ON p.id=coalesce(s.project_id,ps.project_id)
 WHERE l.newest=1 AND s.parent_session_id IS NULL AND s.archived_at IS NULL AND s.voice_owner_id IS NULL
 AND (p.id IS NULL OR p.state<>'archived') AND l.updated_at<=$1
 AND ($2 IS NULL OR s.id=$2) AND ($3 IS NULL OR json_extract(j.value,'$.id')=$3)
 AND json_extract(j.value,'$.phase')='deferred' AND json_extract(j.value,'$.autoEligible')=1
 AND coalesce(json_extract(j.value,'$.waitingOn'),'')<>'owner'
 AND NOT EXISTS(SELECT 1 FROM native_runs r WHERE r.session_id=s.id AND r.rewound_at IS NULL AND r.role='main'
  AND (r.state IN ('queued','running') OR coalesce(r.finished_at,r.started_at,r.created_at)>$1
   OR (r.finished_at>=l.updated_at AND ((r.state='cancelled' AND r.started_at IS NOT NULL) OR (trim(r.prompt)='/stop' AND r.final_text LIKE '⏹%')))))
 AND NOT EXISTS(SELECT 1 FROM native_events e WHERE e.session_id=s.id AND e.type='run.question' AND json_extract(e.payload,'$.state')='asked'
  AND NOT EXISTS (SELECT 1 FROM native_events d WHERE d.session_id=e.session_id AND d.type='run.question' AND d.seq>e.seq
   AND json_extract(d.payload,'$.askId')=json_extract(e.payload,'$.askId') AND json_extract(d.payload,'$.state') IN ('answered','closed','refused')))
) SELECT session_id,run_id,item_id,updated_at FROM eligible ORDER BY updated_at,session_id,item_id`;
export async function idleTodos(sql:Database['sql'],before:string,sessionId:string|null=null,id:string|null=null){
 return sql.unsafe<{session_id:string;run_id:string;item_id:string;updated_at:string}[]>(wakeCandidates,[before,sessionId,id]);
}
export async function verifyIdleTodo(sql:Database['sql'],sessionId:string,id:string,before:string){
 if(!(await idleTodos(sql,before,sessionId,id)).length)throw new AppError('task_changed','TODO is no longer eligible for an idle wake.',409);
}

export const todoWakeLimit=3;
/** Whether an eligible item is due: the idle time doubles with each automatic return, and ends after `todoWakeLimit`. */
export function wakeDue(todo:LedgerTodo,updatedAt:string,now:number,idleMs:number):boolean{
 const wakes=todo.wakes??0;
 return wakes<todoWakeLimit&&at(updatedAt)<=now-idleMs*2**wakes;
}

/** External CLI events are advisory data: accept only the non-destructive compatibility patch. */
export function cliTodoPatch(name:string,input:unknown):Extract<TodoCommand,{todos:NativeTodo[]}>|null{
 if(!/^(?:todo_?write|write_todos)$/i.test(name))return null;
 const parsed=TodoCommand.safeParse(input);
 return parsed.success&&'todos' in parsed.data?parsed.data:null;
}
