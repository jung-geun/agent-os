import {z} from 'zod';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {AppError} from '@agent-os/contracts';
import {worktreePool,WorktreePoolLimit} from '@agent-os/contracts/storage-clean';
import {worktreeLimits,worktreeReport,type NativeWorktrees,type WorktreeRecord} from './native-worktree.ts';

const runId=z.uuid().optional(),branch=z.string().trim().min(1).max(200).optional(),base=z.string().trim().min(1).max(200).optional(),cwd=z.string().min(1).max(4096).optional();
export const WorktreeInput=z.object({
 action:z.enum(['create','list','release','diff','merge','remove','status']),
 /** The worktree to act on: the child's runId, or the id create and list give; diff, merge, release and remove need it. */
 runId,
 /** create: the branch to check out (made at `base`, default HEAD, when there is none) of the repository `cwd` is in. */
 branch,base,cwd,
 /** diff: the whole patch instead of the stat. */
 full:z.boolean().optional(),
 /** merge: how to bring the branch in (a branch on a snapshot of uncommitted changes is always cherry-picked). */
 strategy:z.enum(['merge','cherry-pick']).optional(),
 /** remove: also when it still holds work that was never merged. */
 force:z.boolean().optional(),
}).strict();
/** What a sub-agent gets: folders for branches, not the review and merge of other agents' work. */
const BranchInput=z.object({action:z.enum(['create','list','release']),runId,branch,base,cwd}).strict();

const branchDescription='create {branch, base, cwd}: a folder with that branch of the repository at cwd (a new branch starts at base, default HEAD); cheap, and kept for this conversation: use it instead of git worktree add. release {runId}: give the folder back once everything is committed; the branch stays, and create makes the folder again. list: this conversation\'s worktrees.';
export const worktreeDescription='Git worktrees of this conversation, yours and your child agents\'. '+branchDescription+' diff {runId, full}: what a child changed. merge {runId}: bring a finished child\'s work into the main tree (a conflict is aborted and reported; commit overlapping local changes first). remove {runId, force}: delete the folder and a child\'s branch (force discards unmerged work). status: every AgentOS worktree. A non-git folder works on a copy: diff/merge compare with the original.';

export interface WorktreeToolHost {
 worktrees:NativeWorktrees;
 /** The conversation (main session) whose worktrees this run manages. */
 conversation:string;
 /** A sub-agent: create, list and release only. */
 branchesOnly?:boolean;
 /** Makes a worktree for a branch in the run's name (path rules, hooks). */
 create(input:{branch:string;base?:string;cwd?:string}):Promise<{record:WorktreeRecord;known:boolean}>;
 /** Whether the child of a worktree is running right now. */
 working(record:WorktreeRecord):boolean;
 /** Whether a conversation has a run in progress. */
 conversationBusy(sessionId:string):boolean;
 /** Tells the conversation's view (the child's task card) what changed. */
 changed(record:WorktreeRecord):Promise<void>;
 /** Runs right before a worktree is removed; throwing keeps it. */
 removing?(record:WorktreeRecord):Promise<void>;
}

const heldText=(record:WorktreeRecord)=>record.held?record.held.why+(record.held.files?.length?' '+record.held.files.slice(0,10).join(', '):''):'';
const line=(record:WorktreeRecord,working:boolean)=>record.id+'  '+(working?'working':record.kind==='manual'&&record.state==='active'?'open':record.state)+'  '+(record.mode==='git'?'branch '+record.branch:'copy (not git)')+'  '+(record.releasedAt?'(folder given back)':record.dir)+(record.stat?'  changed '+record.stat.files+' files (+'+record.stat.insertions+' −'+record.stat.deletions+')':'')+(record.kind==='manual'?'':'  "'+record.title+'"')+(record.held?'  kept: '+heldText(record):'');

export function worktreeTool(host:WorktreeToolHost):AgentTool{
 const mine=async(id:string|undefined,close=true)=>{
  if(!id)throw new AppError('invalid_input','runId를 주세요(하위 에이전트의 runId 또는 create·list가 알려 준 id).',422);
  const record=await host.worktrees.get(id);
  if(!record||record.parentSessionId!==host.conversation)throw new AppError('not_found','이 대화의 하위 에이전트 워크트리가 아닙니다: '+id,404);
  // A child that stopped without finishing (a restart): its record is closed first, committing what it left.
  const open=record.state==='active'&&!host.working(record)&&(close||record.kind!=='manual');
  return open?await host.worktrees.finish(record.id,'interrupted')??record:record;
 };
 const run=async(input:z.infer<typeof WorktreeInput>):Promise<string>=>{
  switch(input.action){
   case 'create':{
    if(!input.branch)throw new AppError('invalid_input','create에는 branch가 필요합니다.',422);
    const {record,known}=await host.create({branch:input.branch,...input.base?{base:input.base}:{},...input.cwd?{cwd:input.cwd}:{}});
    return (known?'Already yours: ':'Worktree ')+record.dir+' on branch '+record.branch+' at '+record.base.slice(0,8)+' of '+record.repo+' (id '+record.id+').'+(record.nodeModules.length?' node_modules is linked to the main checkout\'s: do not run package installs there.':'')+' Commit your work there, then release it.';
   }
   case 'release':{
    const record=await mine(input.runId);
    if(record.state==='active')throw new AppError('conflict','하위 에이전트가 아직 이 워크트리에서 일하고 있습니다.',409);
    if(record.mode!=='git')throw new AppError('invalid_input','git 저장소가 아닌 폴더의 복사본은 release할 수 없습니다. merge한 뒤 remove 하세요.',422);
    const now=await host.worktrees.release(record.id,host.removing&&(item=>host.removing!(item)))??record;
    return now.releasedAt?'Released: the folder is gone, branch '+now.branch+' of '+now.repo+' keeps everything.':'Kept '+now.dir+': '+(heldText(now)||'상태를 확인하지 못했습니다.')+' Commit or move that, then release again.';
   }
   case 'list':{
    const records=(await host.worktrees.ofConversation(host.conversation)).filter(record=>record.state!=='removed');
    return records.length?records.map(record=>line(record,record.state==='active'&&host.working(record))).join('\n'):'No worktrees in this conversation.';
   }
   case 'diff':{
    const record=await mine(input.runId,false),diff=await host.worktrees.diff(record,input.full===true,worktreeLimits.toolPatchBytes);
    return worktreeReport(record)+'\n\n'+(diff.stat||'(no changes)')+(input.full?'\n\n'+diff.patch+(diff.truncated?'\n[... patch cut at '+worktreeLimits.toolPatchBytes+' characters; '+(record.releasedAt?'git diff '+record.base.slice(0,12)+' '+record.branch+' -- <path> in '+record.repo+' shows':'read files in '+record.dir+' for')+' the rest ...]':''):'');
   }
   case 'merge':{
    const record=await mine(input.runId);
    try{return await host.worktrees.merge(record,input.strategy?{strategy:input.strategy}:{});}
    finally{const now=await host.worktrees.get(record.id);if(now)await host.changed(now).catch(()=>undefined);}
   }
   case 'remove':{
    const record=await mine(input.runId);
    const text=await host.worktrees.remove(record,input.force===true,host.removing&&(()=>host.removing!(record)));
    const now=await host.worktrees.get(record.id);if(now)await host.changed(now).catch(()=>undefined);
    return text;
   }
   case 'status':{
    const {counts,stale,missing}=await host.worktrees.status(host.conversationBusy);
    return 'AgentOS worktrees: '+counts.active+' active, '+counts.finished+' finished, '+counts.merged+' merged, '+counts.removed+' removed.'
     +(stale.length?'\nOlder than '+worktreeLimits.staleDays+' days in finished conversations, folder still there:\n'+stale.map(record=>'- '+line(record,false)+' (conversation '+record.parentSessionId+')').join('\n'):'\nNothing stale.')
     +(missing.length?'\nRecorded but the folder is gone:\n'+missing.map(record=>'- '+line(record,false)).join('\n'):'');
   }
  }
 };
 const schema=host.branchesOnly?BranchInput:WorktreeInput;
 return {
  name:'worktree',label:'worktree',description:host.branchesOnly?'Folders for branches of a git repository. '+branchDescription:worktreeDescription,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(schema,{io:'input'})),
  executionMode:'sequential',replay:'never',
  execute:async(_id,args,signal)=>{signal?.throwIfAborted();const text=await run(schema.parse(args));return {content:[{type:'text',text}],details:null};},
 };
}

// ---- the owner's number of folders ----
const settingFile='worktree-pool.json';
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export async function readWorktreePool(store:Pick<Store,'get'>):Promise<number>{
 try{const value=WorktreePoolLimit.safeParse((JSON.parse(await store.get(settingFile)??'{}') as {limit?:unknown}).limit);return value.success?value.data:worktreePool.default;}
 catch{return worktreePool.default;}
}
export async function writeWorktreePool(store:Pick<Store,'set'>,limit:number):Promise<void>{await store.set(settingFile,JSON.stringify({limit:WorktreePoolLimit.parse(limit)}));}
/** The agentos_settings row (spread into its list). */
export function worktreePoolSettingRows(store:Store){
 return [{
  key:'agent.worktreePool',group:'에이전트',
  description:'저장소마다 남겨 두는 작업 폴더(git 워크트리) 수. 끝난 폴더를 비워 두었다가 다음 작업이 다시 씁니다. 모두 사용 중이면 더 만들며, 작업을 막지 않습니다. 0이면 끝난 폴더를 바로 지웁니다.',
  values:'0 ~ '+worktreePool.max+', 기본 '+worktreePool.default,who:'owner' as const,
  read:async()=>readWorktreePool(store),
  parse:(input:unknown)=>{
   const value=WorktreePoolLimit.safeParse(typeof input==='string'&&input.trim()!==''?Number(input):input);
   if(!value.success)throw new AppError('invalid_input','0~'+worktreePool.max+' 사이의 정수여야 합니다.',422);
   return value.data;
  },
  write:async(value:unknown)=>{await writeWorktreePool(store,value as number);},
 }];
}
