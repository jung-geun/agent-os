import {useState} from 'react';
import type {RunView} from './task-console-model.ts';
import {taskWorktree} from './agent-chat-tasks.ts';
import './agent-chat-worktree.css';

/**
 * Under a sub-agent that works in an isolated worktree: "워크트리 · 브랜치 · 변경 n파일", and once it ended a button that shows
 * its diff (commits, stat and patch) as read-only text. Merging and removing stay with the agent (its worktree tool).
 */
export function WorktreeLine({view}:{view:RunView}){
 const [open,setOpen]=useState(false);
 const info=taskWorktree(view);
 if(!info)return null;
 return <div className="chat-worktree" data-state={info.state}>
  <span className="chat-worktree-line" title={info.title+'\n'+info.text}>
   {info.chips.map(chip=><span key={chip.kind} className="chat-worktree-chip" data-kind={chip.kind} title={chip.title}>
    {chip.kind==='branch'&&<svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="4" cy="3.5" r="1.7"/><circle cx="4" cy="12.5" r="1.7"/><circle cx="12" cy="6" r="1.7"/><path d="M4 5.2v5.6M12 7.7c0 2.6-3 2.4-6.2 3.6"/></svg>}
    {chip.label}{chip.plus!==undefined&&(chip.plus>0||(chip.minus??0)>0)&&<> <b className="chat-worktree-plus">+{chip.plus}</b> <b className="chat-worktree-minus">−{chip.minus}</b></>}
   </span>)}
  </span>
  {info.diff&&<button type="button" className="chat-worktree-toggle" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'diff 닫기':'diff 보기'}</button>}
  {open&&info.diff&&<pre className="chat-worktree-diff" tabIndex={0} aria-label="변경 내용(읽기 전용)">{info.diff}{info.truncated?'\n[… 길어서 잘렸습니다. 전체는 에이전트의 worktree diff로 볼 수 있습니다 …]':''}</pre>}
 </div>;
}
