import {automationFailureLabels,type AutomationFailureKind} from '@agent-os/contracts/automation';
import {useId,useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import './hooks-settings.css';
import {errorText,when,shortDateSeconds} from './format.ts';

/*
 * 설정 → 훅 (apps/control/src/lifecycle-hooks.ts, docs/hooks.md): the lifecycle hooks the agent runs (PreToolUse, PostToolUse,
 * UserPromptSubmit, Stop …) in Claude Code's settings.json format, where each comes from, the project files waiting for the owner's
 * approval (an exact content hash; a changed file waits again), adding hooks to and removing them from the global file, switching single
 * hooks or all of them off, and the latest runs.
 * The owner's alone (GET/PUT /api/agent-hooks…, agent-route-policy 'deny').
 */
type Status='active'|'pending'|'changed'|'refused'|'invalid'|'missing';
type HookType='command'|'http'|'mcp_tool'|'prompt'|'agent';
interface Handler {id:string;event:string;matcher:string;command:string;timeoutSec:number;source:'global'|'project';file:string;disabled:boolean;type?:HookType;args?:string[];condition?:string;background?:'async'|'rewake';statusMessage?:string;onFailure?:'block';headers?:Record<string,string>;allowedEnvVars?:string[];input?:Record<string,unknown>;model?:string;continueOnBlock?:boolean}
interface FileView {path:string;kind:'global'|'project';status:Status;hash:string|null;problem?:string;handlers:Handler[];unsupported:string[];disablesAll?:boolean}
interface RunRecord {failure?:AutomationFailureKind;attempt?:number;diagnosis?:string;type?:HookType;background?:boolean;at:string;event:string;source:string;file:string;hookId:string;command:string;matcher:string;tool?:string;exitCode:number|null;timedOut:boolean;durationMs:number;outcome:string;message:string}
interface Listing {off:boolean;globalPath:string;files:FileView[];recent:RunRecord[];events:string[];types?:HookType[];background?:number;http?:{urls:string[]|null;env:string[]}}

export const hooksQuery=queryOptions({queryKey:['agent-hooks'],queryFn:()=>api<Listing>('/api/agent-hooks')});
const statusLabel:Record<Status,string>={active:'적용 중',pending:'승인 대기',changed:'바뀜 · 다시 승인 필요',refused:'거부됨',invalid:'읽을 수 없음',missing:'파일 없음'};
const outcomeLabel:Record<string,string>={ok:'통과',allow:'허용(넓히지 않음)',deny:'거부',ask:'확인 요청',block:'차단',stop:'중지',warning:'경고',timeout:'시간 초과',error:'실행 실패',cancelled:'취소'};
const typeLabel:Record<HookType,string>={command:'명령',http:'HTTP',mcp_tool:'MCP 도구',prompt:'프롬프트',agent:'에이전트'};
const failed=new Set(['error','timeout','warning']);
/** What a hook does beside its command, URL or prompt: everything the owner approves with the file. */
function details(handler:Handler):string[]{
 return [
  ...handler.args?['인수 '+JSON.stringify(handler.args)+' (셸 없이 실행)']:[],
  ...handler.condition?['조건 '+handler.condition]:[],
  ...handler.background?[handler.background==='rewake'?'백그라운드 · 종료 코드 2면 대화를 깨움':'백그라운드']:[],
  ...handler.onFailure?['실패하면 차단']:[],
  // A value written out in a header may be a key: only that it is there is shown.
  ...handler.headers?['헤더 '+Object.entries(handler.headers).map(([name,value])=>name+': '+(value.includes('$')?value:'(고정값)')).join(', ')]:[],
  ...handler.allowedEnvVars?.length?['헤더 변수 '+handler.allowedEnvVars.join(', ')]:[],
  ...handler.input?['입력 '+JSON.stringify(handler.input)]:[],
  ...handler.model?['모델 '+handler.model]:[],
  ...handler.continueOnBlock?['막아도 실행은 계속']:[],
  ...handler.statusMessage?['진행 문구 '+handler.statusMessage]:[],
 ];
}

interface TestResult {outcome:string;exitCode:number|null;durationMs:number;output:string;effect:string}
/** Runs one command hook once with a made-up event: no conversation is blocked or woken by it. */
function HookTest({handler,busy}:{handler:Handler;busy:boolean}){
 const [running,setRunning]=useState(false),[result,setResult]=useState<TestResult|null>(null),[error,setError]=useState(''),cache=useQueryClient();
 async function run(){
  if(!window.confirm('이 훅의 명령을 지금 한 번 실행할까요?\n대화에는 영향이 없지만, 명령이 하는 일(파일 수정, 요청 등)은 실제로 일어납니다.\n\n'+handler.command))return;
  setRunning(true);setResult(null);setError('');
  try{setResult(await api<TestResult>('/api/agent-hooks/hooks/'+encodeURIComponent(handler.id)+'/test',{},'POST'));void cache.invalidateQueries({queryKey:['agent-hooks']});}
  catch(caught){setError(errorText(caught));}
  finally{setRunning(false);}
 }
 return <>
  <button type="button" className="secondary" disabled={busy||running} aria-label={'시험: '+handler.event+' '+handler.command} onClick={()=>void run()}>{running?'시험 중…':'시험'}</button>
  {error&&<p className="error" role="alert">{error}</p>}
  {result&&<div className="hooks-test" role="status"><strong>{outcomeLabel[result.outcome]??result.outcome} · {result.exitCode===null?'종료 코드 없음':'종료 코드 '+result.exitCode} · {(result.durationMs/1000).toFixed(1)}초</strong><p>{result.effect}</p>{result.output&&<pre tabIndex={0} aria-label="시험 출력">{result.output}</pre>}</div>}
 </>;
}

/** What `gh` says about the checks of the pushed branch, waited for in the background; it wakes the conversation only when they fail. */
export const ciExample='input=$(cat); printf %s "$input" | grep -q "git push" || exit 0; out=$(gh pr checks --watch --fail-fast 2>&1) && exit 0; printf "CI가 실패했습니다. 원인을 확인하고 고치세요.\\n%s\\n" "$(printf %s "$out" | tail -n 20)" >&2; exit 2';
/** The three things a hook can do with the agent's work, in plain words, and one that can be added as it is. */
function HookWays({busy,act}:{busy:boolean;act:(run:()=>Promise<unknown>)=>Promise<void>}){
 return <details className="hooks-ways">
  <summary>훅으로 할 수 있는 세 가지</summary>
  <dl>
   <dt>끝내지 못하게 막기</dt><dd>에이전트가 답을 마치려 할 때 확인하고, 모자라면 이유를 주어 계속 일하게 합니다. 예: 테스트가 실패하면 고칠 때까지. <code>Stop</code> 이벤트에서 종료 코드 2.</dd>
   <dt>백그라운드로 실행</dt><dd>에이전트를 기다리게 하지 않고 옆에서 실행합니다. 예: 기록 남기기, 알림 보내기. <code>async</code>.</dd>
   <dt>끝나면 깨우기</dt><dd>백그라운드로 기다리다가 알릴 일이 생기면 쉬고 있는 대화도 다시 시작합니다. 예: CI 실패. <code>asyncRewake</code>에서 종료 코드 2. 사람이 다시 말하기 전까지 3번만 깨웁니다.</dd>
  </dl>
  <p>예시: <code>git push</code> 뒤에 GitHub CI를 백그라운드로 기다리고, 실패하면 대화를 깨웁니다. <code>gh</code> 로그인과 열린 PR이 필요하며 10분까지 기다립니다.</p>
  <pre tabIndex={0} aria-label="CI 대기 훅 예시">{ciExample}</pre>
  <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/hooks',{event:'PostToolUse',matcher:'Bash',handler:{type:'command',command:ciExample,if:'Bash(git push *)',asyncRewake:true},timeoutSec:600},'POST'))}>이 예시를 전역 훅으로 추가</button>
 </details>;
}

function HookFile({file,busy,act}:{file:FileView;busy:boolean;act:(run:()=>Promise<unknown>)=>Promise<void>}){
 const waiting=file.kind==='project'&&(file.status==='pending'||file.status==='changed')&&!!file.hash;
 return <li className="hooks-file" data-status={file.status}>
  <div className="hooks-file-head">
   <span className="hooks-kind">{file.kind==='global'?'전역':'프로젝트'}</span>
   <code className="hooks-path">{file.path}</code>
   <span className="hooks-status" data-status={file.status}>{statusLabel[file.status]}</span>
  </div>
  {file.problem&&<p className="hooks-problem">{file.problem}</p>}
  {file.disablesAll&&<p className="hooks-problem">disableAllHooks가 켜져 있어 {file.kind==='global'?'모든 훅이':'이 폴더의 프로젝트 훅이'} 실행되지 않습니다.</p>}
  {waiting&&<div className="hooks-approve">
   <p>이 파일의 훅은 소유자가 승인하기 전까지 실행하지 않습니다. 아래 유형·이벤트·명령·조건을 확인한 뒤 승인하세요. 파일이 바뀌면 다시 승인해야 합니다.</p>
   <button type="button" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/trust',{path:file.path,hash:file.hash,trusted:true},'PUT'))} aria-label={'승인: '+file.path}>이 내용으로 승인</button>
  </div>}
  {file.kind==='project'&&file.status==='active'&&file.hash&&<div className="hooks-actions">
   <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/trust',{path:file.path,hash:file.hash,trusted:false},'PUT'))} aria-label={'승인 취소: '+file.path}>승인 취소</button>
  </div>}
  {file.handlers.length>0&&<ul className="hooks-handlers" aria-label={file.path+'의 훅 '+file.handlers.length+'개'}>
   {file.handlers.map(handler=><li key={handler.id} className="hooks-handler" data-disabled={handler.disabled||undefined}>
    <div className="hooks-handler-main">
     <span className="hooks-event">{handler.event}</span>
     <span className="hooks-kind">{typeLabel[handler.type??'command']}</span>
     {handler.matcher&&<code className="hooks-matcher" title="matcher">{handler.matcher}</code>}
     <code className="hooks-command">{handler.command}</code>
     {details(handler).length>0&&<small className="hooks-details">{details(handler).join(' · ')}</small>}
    </div>
    <div className="hooks-handler-side">
     <small>{handler.timeoutSec}초{handler.disabled?' · 꺼짐':''}</small>
     <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/hooks/'+encodeURIComponent(handler.id),{disabled:!handler.disabled},'PUT'))} aria-label={(handler.disabled?'켜기: ':'끄기: ')+handler.event+' '+handler.command}>{handler.disabled?'켜기':'끄기'}</button>
     {file.status==='active'&&(handler.type??'command')==='command'&&<HookTest handler={handler} busy={busy}/>}
     {file.kind==='global'&&file.status==='active'&&<button type="button" className="secondary" disabled={busy} onClick={()=>{if(window.confirm('이 훅을 전역 훅 파일에서 지울까요?\n'+handler.event+': '+handler.command))void act(()=>api('/api/agent-hooks/hooks/'+encodeURIComponent(handler.id),undefined,'DELETE'));}} aria-label={'삭제: '+handler.event+' '+handler.command}>삭제</button>}
    </div>
   </li>)}
  </ul>}
  {file.unsupported.length>0&&<p className="hooks-unsupported">지원하지 않아 건너뛰는 항목: {file.unsupported.join(', ')}</p>}
 </li>;
}

const defaultEvents=['PreToolUse','PostToolUse','UserPromptSubmit','Stop','SubagentStop','SessionStart','SessionEnd','PreCompact','Notification'];
const toolHint='도구 이름 (예: Bash, Write|Edit, mcp__.*) · 비우면 모두',childHint='하위 에이전트 유형 (예: task, coding) · 비우면 모두',modelHint='모델 이름 (예: claude-opus-5) · 비우면 모두';
const matcherHint:Record<string,string>={PreToolUse:toolHint,PostToolUse:toolHint,PostToolUseFailure:toolHint,PermissionRequest:toolHint,PermissionDenied:toolHint,SubagentStart:childHint,SubagentStop:childHint,PreModelSwitch:modelHint,PostModelSwitch:modelHint,PostCompact:'manual 또는 auto · 비우면 모두',StopFailure:'오류 유형 (예: rate_limit|server_error) · 비우면 모두',Interrupt:'user 또는 system · 비우면 모두',InstructionsLoaded:'session_start 또는 include · 비우면 모두',ConfigChange:'user_settings 또는 project_settings · 비우면 모두',UserPromptExpansion:'명령 이름 (예: deploy) · 비우면 모두',SessionStart:'startup, resume, clear, compact · 비우면 모두',SessionEnd:'clear · 비우면 모두',PreCompact:'manual 또는 auto · 비우면 모두',Notification:'permission_prompt 또는 elicitation_dialog · 비우면 모두'};

/** A new hook in the global file: the owner's own command, applied at once (no approval step: only the owner reaches this screen). */
function AddHook({events,types,busy,act}:{events:string[];types:HookType[];busy:boolean;act:(run:()=>Promise<unknown>)=>Promise<void>}){
 const base=useId();
 const [event,setEvent]=useState('PreToolUse'),[matcher,setMatcher]=useState(''),[command,setCommand]=useState(''),[timeout,setTimeoutSec]=useState('');
 const [type,setType]=useState<HookType>('command'),[server,setServer]=useState(''),[condition,setCondition]=useState(''),[blockOnFailure,setBlock]=useState(false),[background,setBackground]=useState(false),[rewake,setRewake]=useState(false);
 const field={command:{label:'명령',hint:'~/.agentos-hooks/guard.sh'},http:{label:'URL',hint:'https://hooks.example.com/pre-tool-use'},mcp_tool:{label:'도구',hint:'security_scan'},prompt:{label:'프롬프트',hint:'.env를 읽는 명령을 막으세요. $ARGUMENTS'},agent:{label:'프롬프트',hint:'모든 문서에 제목이 있어야 합니다. $ARGUMENTS'}}[type];
 const toolEvent=['PreToolUse','PostToolUse','PostToolUseFailure','PermissionRequest','PermissionDenied'].includes(event),canBlock=type==='command'||type==='http'||type==='mcp_tool';
 const usesMatcher=event in matcherHint;
 async function submit(form:React.FormEvent){
  form.preventDefault();
  if(!command.trim()||type==='mcp_tool'&&!server.trim())return;
  const text=command.trim(),main=type==='command'?{command:text}:type==='http'?{url:text}:type==='mcp_tool'?{server:server.trim(),tool:text}:{prompt:text};
  const handler={type,...main,...toolEvent&&condition.trim()?{if:condition.trim()}:{},...canBlock&&blockOnFailure?{onFailure:'block'}:{},...type==='command'&&background?rewake?{asyncRewake:true}:{async:true}:{}};
  const seconds=Number(timeout);
  await act(async()=>{
   await api('/api/agent-hooks/hooks',{event,matcher:usesMatcher?matcher.trim():'',handler,...timeout.trim()&&Number.isInteger(seconds)&&seconds>0?{timeoutSec:seconds}:{}},'POST');
   setCommand('');setMatcher('');setTimeoutSec('');setServer('');setCondition('');setBlock(false);setBackground(false);setRewake(false);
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
   <label htmlFor={base+'type'}>유형</label>
   <select id={base+'type'} value={type} onChange={change=>setType(change.target.value as HookType)} disabled={busy}>{types.map(item=><option key={item} value={item}>{typeLabel[item]}</option>)}</select>
  </div>
  {type==='mcp_tool'&&<div className="hooks-add-row">
   <label htmlFor={base+'server'}>MCP 서버</label>
   <input id={base+'server'} value={server} onChange={change=>setServer(change.target.value)} placeholder="my-server" maxLength={100} required disabled={busy}/>
  </div>}
  <div className="hooks-add-row">
   <label htmlFor={base+'command'}>{field.label}</label>
   <input id={base+'command'} value={command} onChange={change=>setCommand(change.target.value)} placeholder={field.hint} maxLength={4000} required disabled={busy}/>
  </div>
  {toolEvent&&<div className="hooks-add-row">
   <label htmlFor={base+'if'}>조건(if)</label>
   <input id={base+'if'} value={condition} onChange={change=>setCondition(change.target.value)} placeholder="Bash(git push *) · 비우면 항상" maxLength={500} disabled={busy}/>
  </div>}
  <div className="hooks-add-row">
   <label htmlFor={base+'timeout'}>시간 제한(초)</label>
   <input id={base+'timeout'} type="number" min={1} max={600} value={timeout} onChange={change=>setTimeoutSec(change.target.value)} placeholder={type==='prompt'?'30':type==='agent'?'60':'기본값'} disabled={busy}/>
  </div>
  {canBlock&&<label className="hooks-add-check"><input type="checkbox" checked={blockOnFailure} onChange={change=>setBlock(change.target.checked)} disabled={busy}/> 훅이 실패하면 작업을 막기</label>}
  {type==='command'&&<label className="hooks-add-check"><input type="checkbox" checked={background} onChange={change=>setBackground(change.target.checked)} disabled={busy}/> 기다리지 않고 백그라운드에서 실행</label>}
  {type==='command'&&background&&<label className="hooks-add-check"><input type="checkbox" checked={rewake} onChange={change=>setRewake(change.target.checked)} disabled={busy}/> 종료 코드 2로 끝나면 대화를 깨우기</label>}
  <p className="hooks-add-note">{type==='command'?<>명령은 작업 폴더에서 <code>/bin/sh -c</code>로, 이벤트 JSON을 표준 입력으로 받아 실행됩니다. 종료 코드 2는 막기(이유는 stderr)입니다.</>
   :type==='http'?<>이벤트 JSON을 POST로 보내고 응답 JSON을 읽습니다. 사설 주소와 <code>http://</code>는 전역 파일의 <code>allowedHttpHookUrls</code>에 적은 URL만 부릅니다.</>
   :type==='mcp_tool'?'켜져 있는 MCP 서버의 승인이 필요 없는 도구만 부를 수 있습니다.'
   :'대화가 쓰는 연결의 작은 모델이 판정하고, 사용량에 집계됩니다.'+(type==='agent'?' 작업 폴더의 파일을 읽기만 합니다.':'')}</p>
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
  catch(caught){setError(errorText(caught));}
  finally{setBusy(false);}
 }
 const data=list.data,pending=data?data.files.filter(file=>file.status==='pending'||file.status==='changed').length:0,failures=data?data.recent.filter(item=>failed.has(item.outcome)).length:0;
 return <section className="hooks-settings" aria-labelledby={base+'title'}>
  <header className="hooks-head">
   <h3 id={base+'title'}>훅</h3>
   <p>도구 호출 전후·메시지 제출·작업 종료 때 실행하는 셸 명령, HTTP 요청, MCP 도구, 모델 판정입니다. Claude Code <code>settings.json</code>의 <code>hooks</code> 형식을 그대로 읽습니다. 훅은 막거나(거부·확인 요청) 맥락을 덧붙일 수 있지만, 허용(allow)으로 역할 정책·거부 규칙·계획 모드를 넓히지는 못합니다. 권한 모드만 묻는 카드에는 PermissionRequest 훅이 대신 답할 수 있습니다.</p>
   <p className="hooks-sources">전역: <code>{data?.globalPath??'<AgentOS 홈>/hooks.json'}</code> (권한 600, 승인 없이 적용) · 프로젝트: 작업 폴더의 <code>.claude/settings.json</code>, <code>.agents/settings.json</code>, <code>.agents/hooks.json</code> (소유자 승인 후 적용, 게스트·멤버·자동화의 말이 섞인 실행에는 적용 안 함)</p>
  </header>
  {data&&<div className="hooks-toolbar">
   <p role="status">{data.off?'모든 훅이 꺼져 있습니다.':'훅이 켜져 있습니다.'}{pending?' 승인 대기 '+pending+'개.':''}{data.background?' 백그라운드 '+data.background+'개 실행 중.':''}{failures?' 최근 실패 '+failures+'건.':''}</p>
   <button type="button" className={data.off?undefined:'secondary'} disabled={busy} onClick={()=>void act(()=>api('/api/agent-hooks/state',{off:!data.off},'PUT'))}>{data.off?'훅 다시 켜기':'모든 훅 끄기'}</button>
  </div>}
  {list.isPending&&<p role="status">불러오는 중…</p>}
  {list.error&&<p className="error" role="alert">{errorText(list.error)}</p>}
  {error&&<p className="error" role="alert">{error}</p>}
  <HookWays busy={busy} act={act}/>
  {data&&<ul className="hooks-files" aria-label="훅 파일">{data.files.map(file=><HookFile key={file.path} file={file} busy={busy} act={act}/>)}</ul>}
  {data&&<AddHook events={data.events.length?data.events:defaultEvents} types={data.types??['command']} busy={busy} act={act}/>}
  {data&&<section className="hooks-recent" aria-labelledby={base+'recent'}>
   <h4 id={base+'recent'}>최근 실행</h4>
   {data.recent.length
    ?<ol className="hooks-runs">{data.recent.map((item,index)=><li key={item.at+index} data-outcome={item.outcome}>
     <span className="hooks-run-outcome" data-outcome={item.outcome}>{outcomeLabel[item.outcome]??item.outcome}</span>
     <strong>{item.event}{item.tool?' · '+item.tool:''}</strong>
     <span className="hooks-kind">{typeLabel[item.type??'command']}{item.background?' · 백그라운드':''}{item.attempt?' · 복구 재시도 '+item.attempt+'회':''}{item.failure?' · '+automationFailureLabels[item.failure]:''}</span>
     <code className="hooks-command">{item.command}</code>
     <small>{when(item.at,{empty:'',style:shortDateSeconds})} · {item.timedOut?'시간 초과':item.exitCode===null?'종료 코드 없음':'종료 코드 '+item.exitCode} · {(item.durationMs/1000).toFixed(1)}초{item.source==='project'?' · 프로젝트 ':' · 전역 '}<code className="hooks-source">{item.file}</code></small>
     {item.diagnosis&&<p className="hooks-run-message">읽기 전용 진단: {item.diagnosis}</p>}
     {item.message&&<p className="hooks-run-message">{item.message}</p>}
    </li>)}</ol>
    :<p className="hooks-empty">아직 실행 기록이 없습니다 (AgentOS가 다시 시작하면 비워집니다).</p>}
  </section>}
  <p className="hooks-hint">채팅에서는 <code>/hooks</code>로 목록을 봅니다. 형식과 예시는 docs/hooks.md에 있습니다.</p>
 </section>;
}
