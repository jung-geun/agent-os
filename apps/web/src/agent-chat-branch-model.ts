import type {NativeBranchTree} from '@agent-os/contracts/native-branch';

/*
 * Conversation branches in the web chat (agent-chat-branch.tsx, server: apps/control/src/native-branch.ts). Pure helpers: folding the
 * messages a rewind hid, the "< 1/2 >" position of a message among its sibling branches, and the key that tells when to read the tree again.
 */

interface Foldable {run:{id:string;parentRunId:string|null;rewoundAt?:string|null|undefined;rewindId?:string|null|undefined}}
export type BranchItem<T>={kind:'turn';view:T}|{kind:'rewound';rewindId:string|null;views:T[]};

/** Main runs a rewind hid, folded into one item per rewind (consecutive runs of one rewind); everything else stays a turn. */
export function foldRewound<T extends Foldable>(views:readonly T[]):BranchItem<T>[]{
 const out:BranchItem<T>[]=[];
 for(const view of views){
  const hidden=view.run.parentRunId===null&&!!view.run.rewoundAt,last=out.at(-1);
  if(!hidden){out.push({kind:'turn',view});continue;}
  const rewindId=view.run.rewindId??null;
  if(last?.kind==='rewound'&&last.rewindId===rewindId)last.views.push(view);
  else out.push({kind:'rewound',rewindId,views:[view]});
 }
 return out;
}

/** Where a message stands among the branches that grew from the same place ("< 2/3 >"), or null when it is the only one. */
export function branchPosition(tree:NativeBranchTree|undefined,runId:string):{index:number;total:number;previous:string|null;next:string|null}|null{
 const branches=tree?.turns.find(turn=>turn.runId===runId)?.branches??[];
 const index=branches.findIndex(item=>item.rewindId===null);
 if(branches.length<2||index<0)return null;
 return {index,total:branches.length,previous:branches[index-1]?.rewindId??null,next:branches[index+1]?.rewindId??null};
}

/** Changes whenever a main run is added, hidden or brought back: the tree is read again then. */
export function branchKey(views:readonly Foldable[]):string{
 let count=0,hidden=0,last='';
 for(const view of views)if(view.run.parentRunId===null){count++;if(view.run.rewoundAt)hidden++;last=view.run.id;}
 return count+':'+hidden+':'+last;
}

/** The rewind choices (Claude Code's checkpoint menu): the conversation, the conversation and the files, or only the files. */
export const rewindModes=[
 {value:'conversation',label:'대화만',help:'이 메시지부터 뒤를 접어 두고, 에이전트는 그 앞까지만 기억합니다. 파일은 그대로입니다.'},
 {value:'both',label:'대화 + 파일',help:'대화를 되돌리고, 에이전트가 write_file·edit_file로 바꾼 작업 폴더 파일도 이 메시지 전으로 되돌립니다.'},
 {value:'files',label:'파일만',help:'대화와 에이전트의 기억은 그대로 두고 파일만 이 메시지 전으로 되돌립니다.'},
] as const;
export type RewindMode=typeof rewindModes[number]['value'];
export const rewindBody=(runId:string,mode:RewindMode,extra:{force?:boolean;dryRun?:boolean}={})=>({runId,code:mode!=='conversation',conversation:mode!=='files',...extra.force?{force:true}:{},...extra.dryRun?{dryRun:true}:{}});
