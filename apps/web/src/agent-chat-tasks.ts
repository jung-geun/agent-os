import {nativeTerminalStates,type NativeRun,type NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {newRunStatus,runSummaryLine,type RunStatus} from '@agent-os/contracts/native-run-status';
import {attemptLabel,formatElapsed,isLiveState,plainText,toolLabel} from './agent-chat-model.ts';
import type {RunView} from './task-console-model.ts';

/** What a sub-agent's work is called when nothing better is known. */
export const fallbackTaskTitle='하위 에이전트 작업';
const titleMax=72;

// Instructions a main agent copies into every task it hands out: they say where to work, not what the task is.
const boilerplate:readonly RegExp[]=[
 // "Working directory: <path>" up to the end of its line (a path may contain spaces).
 /^working directory:[^\n]*(?:\n|$)/i,
 // "You work in a private working copy of AgentOS (…)." up to the closing ")." (the parentheses nest), or to the end of the line when cut short.
 // The closing ")." is looked for within the same paragraph only.
 /^you work in a private working copy of agentos\b(?:(?:[^\n]|\n(?!\s*\n))*?\)\.|[^\n]*(?:\n|$))/i,
];
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1).trimEnd()+'…':value;

/** One line of text with the copied boilerplate taken off its start; empty when nothing else is there. */
export function stripTaskBoilerplate(text:string):string{
 let rest=text.replace(/\r\n?/g,'\n').trim();
 for(let changed=true;changed;){
  changed=false;
  for(const pattern of boilerplate){
   const next=rest.replace(pattern,'').trim();
   if(next!==rest){rest=next;changed=true;}
  }
 }
 const line=rest.split('\n').map(part=>plainText(part)).find(part=>part&&part!=='…')??'';
 return clip(line,titleMax);
}

/**
 * The name a sub-agent's work is shown under: its session title. Older sub-sessions were titled with the start of the raw
 * instruction ("Working directory: /Users/…"), so boilerplate is taken off and, when nothing is left, the full prompt is
 * read the same way; failing both it is "하위 에이전트 작업".
 */
export function subAgentTitle(title:string|null|undefined,prompt?:string|null):string{
 for(const candidate of [title,prompt]){
  const shown=candidate?stripTaskBoilerplate(candidate):'';
  if(shown)return shown;
 }
 return fallbackTaskTitle;
}

/** At work: its agent runs, or a terminal it made still does. */
export const subsessionLive=(child:NativeSessionSummary)=>isLiveState(child.lastState)||child.background!=null;
/** A sub-session is listed under its main session only while its agent (or work it started) is still queued or running; finished ones live in the task list. */
export function visibleSubsessions(children:readonly NativeSessionSummary[],selectedId:string|null):NativeSessionSummary[]{
 // The sub-session being read stays listed, so the reader can still see where they are.
 return children.filter(child=>subsessionLive(child)||child.id===selectedId);
}

/** Tool calls a sub-agent made (retries are not tool calls). */
export const toolCount=(view:RunView)=>view.timeline.filter(step=>step.kind==='tool'&&step.name!=='run_retry').length;

/** Every sub-agent the conversation started, at any depth: the runs below the conversation's own runs. */
export function subAgentViews(roots:readonly RunView[]):RunView[]{
 const out:RunView[]=[];
 const walk=(view:RunView)=>{out.push(view);view.children.forEach(walk);};
 for(const root of roots)root.children.forEach(walk);
 // A sub-agent that was resumed ("이어서 진행") has several runs in its sub-session: it is one task, shown by its newest run.
 const newest=new Map<string,RunView>();
 for(const view of out){const seen=newest.get(view.run.sessionId);if(!seen||Date.parse(view.run.createdAt)>=Date.parse(seen.run.createdAt))newest.set(view.run.sessionId,view);}
 return out.filter(view=>newest.get(view.run.sessionId)===view);
}

const finishedAt=(run:NativeRun)=>Date.parse(run.finishedAt??run.startedAt??run.createdAt);
/** Still queued or running first (oldest first, as they started), then finished ones newest first. */
export function sortTasks(views:readonly RunView[]):RunView[]{
 const live=views.filter(view=>isLiveState(view.run.state)).sort((a,b)=>Date.parse(a.run.createdAt)-Date.parse(b.run.createdAt));
 const done=views.filter(view=>!isLiveState(view.run.state)).sort((a,b)=>finishedAt(b.run)-finishedAt(a.run));
 return [...live,...done];
}

export interface TaskSummary {total:number;live:number}
export const taskSummary=(views:readonly RunView[]):TaskSummary=>({total:views.length,live:views.filter(view=>isLiveState(view.run.state)).length});

/** What the sub-agent works with ("model · effort · tier"), or the model its run row names. */
export const taskModel=(view:RunView)=>attemptLabel(view.attempt)||view.run.model||'';

/** How long the sub-agent worked (still counting while it runs). */
export function taskDuration(run:NativeRun,nowMs:number):string{
 const start=Date.parse(run.startedAt??run.createdAt),end=run.finishedAt?Date.parse(run.finishedAt):nowMs;
 return Number.isFinite(start)&&Number.isFinite(end)?formatElapsed(start,end):'';
}

const firstLine=(text:string|null|undefined,max=160)=>clip((text??'').split('\n').map(part=>plainText(part)).find(Boolean)??'',max);
/**
 * One line about the outcome: the first line of the answer, or of the failure, for a finished sub-agent; what it is doing
 * now for one still running. `tone` says how to show it.
 */
export function taskResult(view:RunView):{text:string;tone:'ok'|'bad'|'warn'|'live'}{
 const {run}=view;
 if(!nativeTerminalStates.includes(run.state)){
  if(view.streaming)return {text:'답변 작성 중…',tone:'live'};
  const last=view.timeline.at(-1);
  if(last?.kind==='tool'){const {verb,detail}=toolLabel(last);return {text:detail?`${verb} · ${clip(detail,120)}`:verb,tone:'live'};}
  if(last?.kind==='text')return {text:firstLine(last.text),tone:'live'};
  return {text:run.state==='queued'?'시작을 기다리는 중':'생각 중',tone:'live'};
 }
 if(run.state==='failed')return {text:firstLine(run.errorMessage)||(run.errorCode?'실패: '+run.errorCode:'실행이 실패했습니다.'),tone:'bad'};
 if(run.state==='interrupted')return {text:firstLine(run.errorMessage)||'실행이 중단되었습니다.',tone:'bad'};
 if(run.state==='cancelled')return {text:firstLine(run.errorMessage)||'취소되었습니다.',tone:'warn'};
 const answer=run.finalText??view.timeline.filter(step=>step.kind==='text').at(-1)?.text;
 return {text:firstLine(answer)||'답변 없이 끝났습니다.',tone:'ok'};
}

/**
 * The one line a child in an isolated worktree shows ("워크트리 · agentos/fix-login-1a2b3c4d · 변경 3파일"), with what the diff
 * view needs; null for a child that works in its directory as given.
 */
export interface WorktreeChip {kind:'branch'|'commits'|'files'|'base'|'state'|'behind'|'dirty';label:string;title:string;/** Only for `files`: the lines added and removed. */plus?:number;minus?:number}
/** What the repository list (GET /api/native-agent/git/repos) says about the worktree right now: how far its original went on, and what is not committed. */
export interface WorktreeLive {behind:number|null;dirty:number|null;untracked:number|null;against?:string|null|undefined;compareLabel?:string|undefined}
export function taskWorktree(view:RunView,live?:WorktreeLive|null):{text:string;title:string;state:string;chips:WorktreeChip[]}|null{
 const info=view.worktree;
 if(!info)return null;
 const kind=info.mode==='git'?'워크트리':'복사본',name=info.mode==='git'?info.branch??'':info.dir.split('/').filter(Boolean).slice(-2).join('/');
 const state={active:'',finished:'',merged:'병합됨',removed:'제거됨'}[info.state];
 const text=[kind,name,'변경 '+info.files+'파일',state].filter(Boolean).join(' · ');
 // What the card shows (owner, 2026-12-20: the original's commits and files changed, like the Spaces list's ↑ marks): the branch it
 // works on, commits it is ahead of its base, files changed with the lines added and removed, the base it started from.
 const chips:WorktreeChip[]=[];
 chips.push({kind:'branch',label:info.mode==='git'?(info.branch??'브랜치 없음'):'복사본',title:info.mode==='git'?'브랜치':'git 저장소가 아니라 폴더 복사본에서 일합니다'});
 if(info.mode==='git')chips.push({kind:'commits',label:'↑'+info.commits.length+(info.commits.length>=20?'+':'')+' 커밋',title:'원본('+info.base.slice(0,8)+')보다 앞선 커밋 '+info.commits.length+'개'+(info.commits.length>=20?' 이상':'')});
 chips.push({kind:'files',label:info.files+'파일',title:'원본 대비 바뀐 파일 '+info.files+'개 · 추가 '+info.insertions+'줄 · 삭제 '+info.deletions+'줄',plus:info.insertions,minus:info.deletions});
 // Live, while the worktree still exists: ↓ commits its original made since it branched off (merging may need them first), and
 // work not committed yet. Not part of the `run.worktree` event (an older console would refuse new fields); read from the repository list.
 if(live&&(info.state==='active'||info.state==='finished')){
  if(live.behind)chips.push({kind:'behind',label:'↓'+live.behind+' 뒤처짐',title:'원본'+(live.compareLabel?'('+live.compareLabel+')':'')+'이 갈라진 뒤 '+live.behind+'커밋 앞서 나갔습니다. 병합할 때 충돌할 수 있습니다.'});
  const dirty=(live.dirty??0)+(live.untracked??0);
  if(dirty)chips.push({kind:'dirty',label:'미커밋 '+dirty,title:'아직 커밋하지 않은 변경 '+dirty+'개 (수정 '+(live.dirty??0)+' · 새 파일 '+(live.untracked??0)+'). 하위 에이전트가 끝나면 자동으로 커밋됩니다.'});
 }
 if(info.mode==='git'&&info.base)chips.push({kind:'base',label:'기준 '+info.base.slice(0,7),title:'이 커밋에서 갈라져 나왔습니다 · '+info.repo});
 if(state)chips.push({kind:'state',label:state,title:'워크트리 상태'});
 return {text,title:(info.mode==='git'?'브랜치 '+info.branch+' · ':'')+info.dir+' (원본 '+info.repo+')',state:info.state,chips};
}

/**
 * A sub-agent's status folded from its run row and what its events said it works with (native-run-status.ts, the shape the main
 * run's status line uses): the words every surface shares come from runSummaryLine.
 */
export function taskStatus(view:RunView):RunStatus{
 const status=newRunStatus(),{run,attempt}=view;
 status.model=attempt?.model??run.model??null;
 status.effort=attempt?.effort??null;
 status.turns=run.turns;status.tokens=run.totalTokens;
 return status;
}
/** "effort high · 턴 7 · 토큰 3.8M · 2분 3초" (the model is printed beside it); '' while nothing is known. */
export function taskStats(view:RunView,nowMs:number,model=false):string{
 const {run}=view,start=Date.parse(run.startedAt??run.createdAt),end=run.finishedAt?Date.parse(run.finishedAt):nowMs;
 return runSummaryLine(taskStatus(view),{model,elapsedMs:Number.isFinite(start)&&Number.isFinite(end)?Math.max(0,end-start):null});
}

const startedId=/\bagent ([\w-]{3,})/i;
/**
 * Where each child of a run sits in its timeline: at the spawn_agent call that started it ("Started coding agent <runId> …" is the
 * call's result). A call still running has no result yet, so it takes the oldest child no call claimed. Children no call names
 * (a project worker started by an earlier run) are `orphans`: the message shows them after its steps.
 */
export function spawnPlacement(timeline:RunView['timeline'],children:readonly RunView[]):{bySpawn:Map<string,RunView>;orphans:RunView[]}{
 const bySpawn=new Map<string,RunView>(),claimed=new Set<string>(),spawns=timeline.filter(step=>step.kind==='tool'&&!step.source&&step.name==='spawn_agent');
 for(const step of spawns){
  if(step.kind!=='tool')continue;
  const id=startedId.exec(step.summary??'')?.[1]?.toLowerCase(),child=id?children.find(item=>item.run.id.toLowerCase()===id):undefined;
  if(child&&!claimed.has(child.run.id)){bySpawn.set(step.id,child);claimed.add(child.run.id);}
 }
 const free=children.filter(child=>!claimed.has(child.run.id)).sort((a,b)=>Date.parse(a.run.createdAt)-Date.parse(b.run.createdAt));
 for(const step of spawns){
  if(step.kind!=='tool'||step.state!=='running'||bySpawn.has(step.id))continue;
  const child=free.shift();
  if(child){bySpawn.set(step.id,child);claimed.add(child.run.id);}
 }
 return {bySpawn,orphans:children.filter(child=>!claimed.has(child.run.id))};
}
