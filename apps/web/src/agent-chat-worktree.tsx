import type {RunView} from './task-console-model.ts';
import {taskWorktree} from './agent-chat-tasks.ts';
import {useAgentWorktree} from './agent-chat-repos.tsx';
import './agent-chat-worktree.css';

/** One compact link; file lists and patches belong in the child's side panel. */
export function WorktreeLine({view,onOpen}:{view:RunView;onOpen:(sessionId:string)=>void}){
 // ↓ behind and uncommitted work come from the repository list the sidebar keeps fresh (nothing is asked for here).
 const now=useAgentWorktree(view.run.sessionId,view.worktree?.dir);
 // Behind its original (the main working tree), not behind an upstream the branch may have been pushed to.
 const info=taskWorktree(view,now?{behind:now.behindOriginal??(now.against==='upstream'?null:now.behind),dirty:now.dirty,untracked:now.untracked,against:now.against,compareLabel:now.against==='main'?now.compare?.label:undefined}:null);
 if(!info)return null;
 return <div className="chat-worktree" data-state={info.state}>
  <button type="button" onClick={()=>onOpen(view.run.sessionId)} aria-label={info.text+' · 변경 사항 열기'} className="chat-worktree-line" title={info.title+'\n'+info.text}>
   {info.chips.map(chip=><span key={chip.kind} className="chat-worktree-chip" data-kind={chip.kind} title={chip.title}>
    {chip.kind==='dirty'&&<i className="chat-worktree-dot" aria-hidden="true"/>}
    {chip.kind==='branch'&&<svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="4" cy="3.5" r="1.7"/><circle cx="4" cy="12.5" r="1.7"/><circle cx="12" cy="6" r="1.7"/><path d="M4 5.2v5.6M12 7.7c0 2.6-3 2.4-6.2 3.6"/></svg>}
    <span className="chat-worktree-name">{chip.label}</span>{chip.plus!==undefined&&(chip.plus>0||(chip.minus??0)>0)&&<> <b className="chat-worktree-plus">+{chip.plus}</b> <b className="chat-worktree-minus">−{chip.minus}</b></>}
   </span>)}
  </button>
 </div>;
}
