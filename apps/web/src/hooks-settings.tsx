import {useId,useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import './hooks-settings.css';

/*
 * 설정 → 훅 (apps/control/src/lifecycle-hooks.ts, docs/hooks.md): the lifecycle hooks the agent runs (PreToolUse, PostToolUse,
 * UserPromptSubmit, Stop …) in Claude Code's settings.json format, where each comes from, the project files waiting for the owner's
 * approval (an exact content hash; a changed file waits again), adding hooks to and removing them from the global file, switching single
 * hooks or all of them off, and the latest runs.
 * The owner's alone (GET/PUT /api/agent-hooks…, agent-route-policy 'deny').
 */
type Status='active'|'pending'|'changed'|'refused'|'invalid'|'missing';
interface Handler {id:string;event:string;matcher:string;command:string;timeoutSec:number;source:'global'|'project';file:string;disabled:boolean}
interface FileView {path:string;kind:'global'|'project';status:Status;hash:string|null;problem?:string;handlers:Handler[];unsupported:string[]}
interface RunRecord {at:string;event:string;source:string;file:string;hookId:string;command:string;matcher:string;tool?:string;exitCode:number|null;timedOut:boolean;durationMs:number;outcome:string;message:string}
interface Listing {off:boolean;globalPath:string;files:FileView[];recent:RunRecord[];events:string[]}

export const hooksQuery=queryOptions({queryKey:['agent-hooks'],queryFn:()=>api<Listing>('/api/agent-hooks')});
const statusLabel:Record<Status,string>={active:'적용 중',pending:'승인 대기',changed:'바뀜 · 다시 승인 필요',refused:'거부됨',invalid:'읽을 수 없음',missing:'파일 없음'};
const outcomeLabel:Record<string,string>={ok:'통과',allow:'허용(넓히지 않음)',deny:'거부',ask:'확인 요청',block:'차단',stop:'중지',warning:'경고',timeout:'시간 초과',error:'실행 실패'};
const failure=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const when=(value:string)=>{const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'medium'});};

function HookFile({file,busy,act}:{file:FileView;busy:boolean;act:(run:()=>Promise<unknown>)=>Promise<void>}){
 const waiting=file.kind==='project'&&(file.status==='pending'||file.status==='changed')&&!!file.hash;
 return <li className="hooks-file" data-status={file.status}>
  <div className="hooks-file-head">
   <span className="hooks-kind">{file.kind==='global'?'전역':'프로젝트'}</span>
   <code className="hooks-path">{file.path}</code>
   <span className="hooks-status" data-status={file.status}>{statusLabel[file.status]}</span>
  </div>
  {file.problem&&<p className="hooks-problem">{file.problem}</p>}
  {waiting&&<div className="hooks-approve">
   <p>이 파일의 훅은 소유자가 승인하기 전까지 실행하지 않습니다. 아래 명령을 확인한 뒤 승인하세요. 파일이 바뀌면 다시 승인해야 합니다.</p>
   <button type="button" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/trust',{path:file.path,hash:file.hash,trusted:true},'PUT'))} aria-label={'승인: '+file.path}>이 내용으로 승인</button>
  </div>}
  {file.kind==='project'&&file.status==='active'&&file.hash&&<div className="hooks-actions">
   <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/trust',{path:file.path,hash:file.hash,trusted:false},'PUT'))} aria-label={'승인 취소: '+file.path}>승인 취소</button>
  </div>}
  {file.handlers.length>0&&<ul className="hooks-handlers" aria-label={file.path+'의 훅 '+file.handlers.length+'개'}>
   {file.handlers.map(handler=><li key={handler.id} className="hooks-handler" data-disabled={handler.disabled||undefined}>
    <div className="hooks-handler-main">
     <span className="hooks-event">{handler.event}</span>
     {handler.matcher&&<code className="hooks-matcher" title="matcher (정규식)">{handler.matcher}</code>}
     <code className="hooks-command">{handler.command}</code>
    </div>
    <div className="hooks-handler-side">
     <small>{handler.timeoutSec}초{handler.disabled?' · 꺼짐':''}</small>
     <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/hooks/'+encodeURIComponent(handler.id),{disabled:!handler.disabled},'PUT'))} aria-label={(handler.disabled?'켜기: ':'끄기: ')+handler.event+' '+handler.command}>{handler.disabled?'켜기':'끄기'}</button>
     {file.kind==='global'&&file.status==='active'&&<button type="button" className="secondary" disabled={busy} onClick={()=>{if(window.confirm('이 훅을 전역 훅 파일에서 지울까요?\n'+handler.event+': '+handler.command))void act(()=>api('/api/agent-hooks/hooks/'+encodeURIComponent(handler.id),undefined,'DELETE'));}} aria-label={'삭제: '+handler.event+' '+handler.command}>삭제</button>}
    </div>
   </li>)}
  </ul>}
  {file.unsupported.length>0&&<p className="hooks-unsupported">지원하지 않아 건너뛰는 항목: {file.unsupported.join(', ')}</p>}
 </li>;
}

const defaultEvents=['PreToolUse','PostToolUse','UserPromptSubmit','Stop','SubagentStop','SessionStart','SessionEnd','PreCompact','Notification'];
const matcherHint:Record<string,string>={PreToolUse:'도구 이름 정규식 (예: Bash|exec, Write|Edit) · 비우면 모두',PostToolUse:'도구 이름 정규식 (예: Write|Edit) · 비우면 모두',SessionStart:'startup 또는 resume · 비우면 모두',SessionEnd:'clear · 비우면 모두',PreCompact:'manual 또는 auto · 비우면 모두',Notification:'permission_prompt 또는 elicitation_dialog · 비우면 모두'};

/** A new hook in the global file: the owner's own command, applied at once (no approval step: only the owner reaches this screen). */
function AddHook({events,busy,act}:{events:string[];busy:boolean;act:(run:()=>Promise<unknown>)=>Promise<void>}){
 const base=useId();
 const [event,setEvent]=useState('PreToolUse'),[matcher,setMatcher]=useState(''),[command,setCommand]=useState(''),[timeout,setTimeoutSec]=useState('');
 const usesMatcher=event in matcherHint;
 async function submit(form:React.FormEvent){
  form.preventDefault();
  if(!command.trim())return;
  const seconds=Number(timeout);
  await act(async()=>{
   await api('/api/agent-hooks/hooks',{event,matcher:usesMatcher?matcher.trim():'',command:command.trim(),...timeout.trim()&&Number.isInteger(seconds)&&seconds>0?{timeoutSec:seconds}:{}},'POST');
   setCommand('');setMatcher('');setTimeoutSec('');
  });
 }
 return <form className="hooks-add" onSubmit={form=>void submit(form)} aria-labelledby={base+'title'}>
  <h4 id={base+'title'}>전역 훅 추가</h4>
  <div className="hooks-add-row">
   <label htmlFor={base+'event'}>이벤트</label>
   <select id={base+'event'} value={event} onChange={change=>setEvent(change.target.value)} disabled={busy}>{events.map(item=><option key={item} value={item}>{item}</option>)}</select>
  </div>
  {usesMatcher&&<div className="hooks-add-row">
   <label htmlFor={base+'matcher'}>matcher</label>
   <input id={base+'matcher'} value={matcher} onChange={change=>setMatcher(change.target.value)} placeholder={matcherHint[event]} maxLength={500} disabled={busy}/>
  </div>}
  <div className="hooks-add-row">
   <label htmlFor={base+'command'}>명령</label>
   <input id={base+'command'} value={command} onChange={change=>setCommand(change.target.value)} placeholder="~/.agentos-hooks/guard.sh" maxLength={4000} required disabled={busy}/>
  </div>
  <div className="hooks-add-row">
   <label htmlFor={base+'timeout'}>시간 제한(초)</label>
   <input id={base+'timeout'} type="number" min={1} max={600} value={timeout} onChange={change=>setTimeoutSec(change.target.value)} placeholder="60" disabled={busy}/>
  </div>
  <p className="hooks-add-note">명령은 작업 폴더에서 <code>/bin/sh -c</code>로, 이벤트 JSON을 표준 입력으로 받아 실행됩니다. 종료 코드 2는 막기(이유는 stderr)입니다.</p>
  <button type="submit" disabled={busy||!command.trim()}>추가</button>
 </form>;
}

export function LifecycleHooksSettings(){
 const list=useQuery(hooksQuery),cache=useQueryClient(),base=useId();
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 async function act(run:()=>Promise<unknown>){
  if(busy)return;
  setBusy(true);setError('');
  try{await run();await cache.invalidateQueries({queryKey:['agent-hooks']});}
  catch(caught){setError(failure(caught));}
  finally{setBusy(false);}
 }
 const data=list.data,pending=data?data.files.filter(file=>file.status==='pending'||file.status==='changed').length:0;
 return <section className="hooks-settings" aria-labelledby={base+'title'}>
  <header className="hooks-head">
   <h3 id={base+'title'}>훅</h3>
   <p>도구 호출 전후·메시지 제출·작업 종료 때 실행하는 셸 명령입니다. Claude Code <code>settings.json</code>의 <code>hooks</code> 형식을 그대로 읽습니다. 훅은 막거나(거부·확인 요청) 맥락을 덧붙일 수 있지만, 허용(allow)으로 권한 모드·역할 정책을 넓히지는 못합니다.</p>
   <p className="hooks-sources">전역: <code>{data?.globalPath??'<AgentOS 홈>/hooks.json'}</code> (권한 600, 승인 없이 적용) · 프로젝트: 작업 폴더의 <code>.claude/settings.json</code>, <code>.agents/settings.json</code>, <code>.agents/hooks.json</code> (소유자 승인 후 적용, 게스트·멤버·자동화의 말이 섞인 실행에는 적용 안 함)</p>
  </header>
  {data&&<div className="hooks-toolbar">
   <p role="status">{data.off?'모든 훅이 꺼져 있습니다.':'훅이 켜져 있습니다.'}{pending?' 승인 대기 '+pending+'개.':''}</p>
   <button type="button" className={data.off?undefined:'secondary'} disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/state',{off:!data.off},'PUT'))}>{data.off?'훅 다시 켜기':'모든 훅 끄기'}</button>
  </div>}
  {list.isPending&&<p role="status">불러오는 중…</p>}
  {list.error&&<p className="error" role="alert">{failure(list.error)}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
  {data&&<ul className="hooks-files" aria-label="훅 파일">{data.files.map(file=><HookFile key={file.path} file={file} busy={busy} act={act}/>)}</ul>}
  {data&&<AddHook events={data.events.length?data.events:defaultEvents} busy={busy} act={act}/>}
  {data&&<section className="hooks-recent" aria-labelledby={base+'recent'}>
   <h4 id={base+'recent'}>최근 실행</h4>
   {data.recent.length
    ?<ol className="hooks-runs">{data.recent.map((item,index)=><li key={item.at+index} data-outcome={item.outcome}>
     <span className="hooks-run-outcome" data-outcome={item.outcome}>{outcomeLabel[item.outcome]??item.outcome}</span>
     <strong>{item.event}{item.tool?' · '+item.tool:''}</strong>
     <code className="hooks-command">{item.command}</code>
     <small>{when(item.at)} · {item.timedOut?'시간 초과':item.exitCode===null?'종료 코드 없음':'종료 코드 '+item.exitCode} · {(item.durationMs/1000).toFixed(1)}초{item.source==='project'?' · 프로젝트':' · 전역'}</small>
     {item.message&&<p className="hooks-run-message">{item.message}</p>}
    </li>)}</ol>
    :<p className="hooks-empty">아직 실행 기록이 없습니다 (AgentOS가 다시 시작하면 비워집니다).</p>}
  </section>}
  <p className="hooks-hint">채팅에서는 <code>/hooks</code>로 목록을 봅니다. 형식과 예시는 docs/hooks.md에 있습니다.</p>
 </section>;
}
