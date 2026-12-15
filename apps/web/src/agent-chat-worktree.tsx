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
  <span className="chat-worktree-line" title={info.title}>{info.text}</span>
  {info.diff&&<button type="button" className="chat-worktree-toggle" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?'diff 닫기':'diff 보기'}</button>}
  {open&&info.diff&&<pre className="chat-worktree-diff" tabIndex={0} aria-label="변경 내용(읽기 전용)">{info.diff}{info.truncated?'\n[… 길어서 잘렸습니다. 전체는 에이전트의 worktree diff로 볼 수 있습니다 …]':''}</pre>}
 </div>;
}
