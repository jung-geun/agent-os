import {z} from 'zod';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {AppError} from '@agent-os/contracts';
import {worktreeLimits,worktreeReport,type NativeWorktrees,type WorktreeRecord} from './native-worktree.ts';

export const WorktreeInput=z.object({
 action:z.enum(['list','diff','merge','remove','status']),
 /** The child (its runId) whose worktree to act on; diff, merge and remove need it. */
 runId:z.uuid().optional(),
 /** diff: the whole patch instead of the stat. */
 full:z.boolean().optional(),
 /** merge: how to bring the branch in (a branch on a snapshot of uncommitted changes is always cherry-picked). */
 strategy:z.enum(['merge','cherry-pick']).optional(),
 /** remove: also when it still holds work that was never merged. */
 force:z.boolean().optional(),
}).strict();

export const worktreeDescription='Isolated worktrees of your child agents. list: this conversation\'s worktrees. diff {runId, full}: what a child changed. merge {runId}: bring a finished child\'s work into the main tree (a conflict is aborted and reported; commit overlapping local changes first). remove {runId, force}: delete worktree and branch (force discards unmerged work). status: every AgentOS worktree, with stale ones. A non-git folder works on a copy: diff/merge compare with the original.';

export interface WorktreeToolHost {
 worktrees:NativeWorktrees;
 /** The conversation (main session) whose worktrees this run manages. */
 conversation:string;
 /** Whether the child of a worktree is running right now. */
 working(record:WorktreeRecord):boolean;
 /** Whether a conversation has a run in progress. */
 conversationBusy(sessionId:string):boolean;
 /** Tells the conversation's view (the child's task card) what changed. */
 changed(record:WorktreeRecord):Promise<void>;
 /** Runs right before a worktree is removed; throwing keeps it. */
 removing?(record:WorktreeRecord):Promise<void>;
}

const line=(record:WorktreeRecord,working:boolean)=>record.id+'  '+(working?'working':record.state)+'  '+(record.mode==='git'?'branch '+record.branch:'copy (not git)')+'  '+record.dir+(record.stat?'  changed '+record.stat.files+' files (+'+record.stat.insertions+' −'+record.stat.deletions+')':'')+'  "'+record.title+'"';

export function worktreeTool(host:WorktreeToolHost):AgentTool{
 const mine=async(runId:string|undefined)=>{
  if(!runId)throw new AppError('invalid_input','runId를 주세요(하위 에이전트의 runId).',422);
  const record=await host.worktrees.get(runId);
  if(!record||record.parentSessionId!==host.conversation)throw new AppError('not_found','이 대화의 하위 에이전트 워크트리가 아닙니다: '+runId,404);
  // A child that stopped without finishing (a restart): its record is closed first, committing what it left.
  if(record.state==='active'&&!host.working(record))return await host.worktrees.finish(record.id,'interrupted')??record;
  return record;
 };
 const run=async(input:z.infer<typeof WorktreeInput>):Promise<string>=>{
  switch(input.action){
   case 'list':{
    const records=(await host.worktrees.ofConversation(host.conversation)).filter(record=>record.state!=='removed');
    return records.length?records.map(record=>line(record,record.state==='active'&&host.working(record))).join('\n'):'No worktrees in this conversation.';
   }
   case 'diff':{
    const record=await mine(input.runId),diff=await host.worktrees.diff(record,input.full===true,worktreeLimits.toolPatchBytes);
    return worktreeReport(record)+'\n\n'+(diff.stat||'(no changes)')+(input.full?'\n\n'+diff.patch+(diff.truncated?'\n[... patch cut at '+worktreeLimits.toolPatchBytes+' characters; read files in '+record.dir+' for the rest ...]':''):'');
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
     +(stale.length?'\nOlder than '+worktreeLimits.staleDays+' days in finished conversations (not deleted automatically; remove them from their conversation, or with git worktree remove):\n'+stale.map(record=>'- '+line(record,false)+' (conversation '+record.parentSessionId+')').join('\n'):'\nNothing stale.')
     +(missing.length?'\nRecorded but the folder is gone (run git worktree prune in the repository):\n'+missing.map(record=>'- '+line(record,false)).join('\n'):'');
   }
  }
 };
 return {
  name:'worktree',label:'worktree',description:worktreeDescription,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(WorktreeInput,{io:'input'})),
  executionMode:'sequential',replay:'never',
  execute:async(_id,args,signal)=>{signal?.throwIfAborted();const text=await run(WorktreeInput.parse(args));return {content:[{type:'text',text}],details:null};},
 };
}
