import {useEffect,useId,useRef,useState,type ReactNode,type RefObject} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {MacButton,MacEmptyState,MacSegmented,MacToggle} from './mac-app/index.ts';
import {api} from './api.ts';
import {useAction} from './dev-hosts.tsx';
import {errorText,when,whenShort} from './format.ts';
import {UiModal} from './ui-modal.tsx';
import './cli-accounts.css';

/*
 * 설정 › CLI 계정 (apps/control/src/cli-accounts.ts, cli-account-panes.ts, docs/post-0147-cli-accounts.md): Claude Code and Codex accounts,
 * each with a profile folder of its own, and the one-instruction task panes started on them. The login is the owner's, in a terminal
 * AgentOS has no part in: this screen shows the command to run there and takes back one statement, "done". It never asks for, reads or
 * shows a code, a token or a login's output, and a refused start stays refused (no other account, no paid API).
 */
type Cli='claude-code'|'codex';
export interface CliAccountRow {
 id:string;label:string;cli:Cli;active:boolean;attestedAt:string|null;lastUsedAt:string|null;
 profile:'missing'|'ready'|'changed'|'unsafe';
 /** unknown: AgentOS cannot see this CLI's login without running it. */
 login:'present'|'missing'|'unknown';
}
export interface CliState {cli:Cli;state:'ok'|'missing'|'broken';at:string|null}
export interface CliAccountCheck {hc:boolean;clis:CliState[];accounts:CliAccountRow[]}
export interface CliAccountTask {address:string;name:string|null;account:string;state:'running'|'done'|'failed'|'stopped';exitCode:number|null;startedAt:string|null;endedAt:string|null}
interface TaskList {tasks:CliAccountTask[];unread:number}
interface Prepared {id:string;selector:string;profileDir:string;auth:string;loginCommand:string}

const checkKey=['cli-accounts','check'],tasksKey=['cli-accounts','tasks'],panes='/api/cli-account-panes';
export const cliAccountsQuery=queryOptions({queryKey:checkKey,queryFn:()=>api<CliAccountCheck>(panes+'/check'),retry:false});
const cliNames:Record<Cli,string>={'claude-code':'Claude Code',codex:'Codex'};
const promptLimit=6000;
type Tone='ok'|'warn'|'bad'|'idle';

const cliProblem=(cli:CliState|undefined)=>!cli||cli.state==='ok'?null
 :cli.state==='broken'?`${cliNames[cli.cli]} CLI를 실행할 수 없습니다. ${cli.at??'설치된 파일'} 링크나 파일이 깨져 있습니다. CLI를 다시 설치하세요.`
 :`${cliNames[cli.cli]} CLI가 설치되어 있지 않습니다. 설치하면 자동으로 다시 확인합니다.`;
/** One state per account, the first thing in the way first, and what to do about it. `usable`: a task may start. */
export function cliAccountState(account:CliAccountRow,cli:CliState|undefined):{label:string;tone:Tone;hint:string|null;usable:boolean}{
 const no=(label:string,tone:Tone,hint:string|null)=>({label,tone,hint,usable:false});
 if(cli&&cli.state!=='ok')return no(cli.state==='broken'?'CLI 손상':'CLI 없음','bad',cliProblem(cli));
 if(account.profile==='unsafe')return no('폴더 확인 필요','bad','프로필 폴더가 링크이거나 다른 사용자에게 열려 있어 쓰지 않습니다. "로그인 안내"에서 위치를 확인하세요.');
 if(account.profile==='changed')return no('폴더 바뀜','bad','사용을 켠 뒤 프로필 폴더가 바뀌었습니다. "로그인 안내"에서 확인하고 다시 켜세요.');
 if(account.profile==='missing')return account.active?no('폴더 없음','bad','프로필 폴더가 사라졌습니다. "로그인 안내"에서 폴더를 만들고 다시 로그인하세요.'):no('등록됨','idle','"로그인 안내"에서 폴더를 준비하세요.');
 if(account.login==='missing')return no('로그인 필요','warn','로그인 파일이 없거나 소유자 전용이 아닙니다. 내 터미널에서 로그인하세요.');
 if(!account.active)return no('준비됨','idle','로그인을 마쳤으면 "로그인 안내"에서 사용을 켜세요.');
 return {label:'사용 중',tone:'ok',hint:null,usable:true};
}
/** 12초 · 3분 5초 · 1시간 2분. */
export function elapsedText(ms:number){
 const seconds=Math.max(0,Math.floor(ms/1000)),minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60);
 return hours?`${hours}시간 ${minutes%60}분`:minutes?`${minutes}분 ${seconds%60}초`:`${seconds}초`;
}
const taskStates:Record<CliAccountTask['state'],{label:string;tone:Tone}>={running:{label:'실행 중',tone:'ok'},done:{label:'완료',tone:'idle'},failed:{label:'실패',tone:'bad'},stopped:{label:'중지됨',tone:'warn'}};
function StateLabel({tone,children}:{tone:Tone;children:ReactNode}){return <span className="clia-state" data-tone={tone}>{children}</span>;}

/** The clock of the running rows; it stands still when nothing runs. */
function useNow(running:boolean){
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{if(!running)return;setNow(Date.now());const timer=window.setInterval(()=>setNow(Date.now()),1000);return ()=>window.clearInterval(timer);},[running]);
 return now;
}

function Dialog({title,intro,busy,confirmClose,initialFocus,onClose,children}:{title:string;intro?:ReactNode;busy?:boolean;confirmClose?:string|null;initialFocus?:RefObject<HTMLElement|null>;onClose:()=>void;children:ReactNode}){
 const id=useId();
 return <UiModal labelledBy={id} onClose={onClose} busy={busy} confirmClose={confirmClose} initialFocus={initialFocus} size="md" className="clia-dialog">
  <header><h2 id={id}>{title}</h2>{intro&&<p className="muted">{intro}</p>}</header>
  {children}
 </UiModal>;
}

function CommandField({label,value}:{label:string;value:string}){
 const id=useId(),field=useRef<HTMLTextAreaElement>(null),[note,setNote]=useState('');
 const copy=async()=>{try{await navigator.clipboard.writeText(value);setNote('복사했습니다.');}catch{field.current?.select();setNote('자동으로 복사하지 못했습니다. 선택된 명령을 ⌘C로 복사하세요.');}};
 return <div className="clia-command">
  <div className="clia-command-head"><label htmlFor={id}>{label}</label><button type="button" className="secondary" onClick={()=>void copy()}>명령 복사</button></div>
  <textarea id={id} ref={field} readOnly rows={3} value={value} spellCheck={false} onFocus={event=>event.currentTarget.select()}/>
  <small role="status">{note}</small>
 </div>;
}

function AddDialog({taken,clis,onClose,onAdded}:{taken:readonly string[];clis:readonly CliState[];onClose:()=>void;onAdded:(id:string)=>void}){
 const action=useAction(),first=useRef<HTMLInputElement>(null),[cli,setCli]=useState<Cli>('claude-code'),[label,setLabel]=useState(''),[typedId,setTypedId]=useState<string|null>(null);
 const prefix=cli==='codex'?'codex':'claude';
 let number=1;while(taken.includes(prefix+'-'+number))number++;
 const id=typedId??prefix+'-'+number,problem=cliProblem(clis.find(item=>item.cli===cli)),idHelp=useId();
 return <Dialog title="CLI 계정 추가" intro="별칭만 등록합니다. 로그인은 다음 단계에서 직접 합니다." busy={action.busy} initialFocus={first} confirmClose={label.trim()?'입력한 내용이 저장되지 않았습니다. 닫을까요?':null} onClose={onClose}>
  <form onSubmit={event=>{event.preventDefault();void action.run(async()=>{await api('/api/cli-accounts',{id,label:label.trim(),cli,...cli==='codex'?{storage:'file'}:{}});onAdded(id);});}}>
   <div className="clia-body">
    <div className="clia-field"><span>CLI</span><MacSegmented label="CLI" value={cli} onChange={setCli} options={[{value:'claude-code',label:'Claude Code'},{value:'codex',label:'Codex'}]}/></div>
    {problem&&<p className="clia-warning" role="status">{problem} 등록은 지금 할 수 있습니다.</p>}
    <label className="clia-field"><span>별칭</span><input ref={first} required maxLength={80} value={label} autoComplete="off" placeholder="회사 계정" onChange={event=>setLabel(event.target.value)}/></label>
    <label className="clia-field"><span>ID</span><input required maxLength={48} pattern="[a-z0-9][a-z0-9\-]*" value={id} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={idHelp} onChange={event=>setTypedId(event.target.value)}/></label>
    <p id={idHelp} className="muted">프로필 폴더 이름입니다(영문 소문자·숫자·-). 전에 지운 계정의 ID를 쓰면 그 폴더와 로그인을 다시 씁니다.</p>
    {cli==='codex'&&<p className="muted">Codex는 로그인을 파일로 저장하는 방식만 지원합니다.</p>}
    {action.error&&<p className="error" role="alert">{action.error}</p>}
   </div>
   <footer><button type="button" className="secondary" disabled={action.busy} onClick={onClose}>취소</button><button type="submit" disabled={action.busy||!label.trim()}>{action.busy?'추가하는 중…':'추가'}</button></footer>
  </form>
 </Dialog>;
}

/** Folder, login in the owner's own terminal, then the owner's word that it is done. Nothing here starts a login. */
function LoginDialog({account,cli,onClose,onChanged}:{account:CliAccountRow;cli:CliState|undefined;onClose:()=>void;onChanged:()=>void}){
 const action=useAction(),[prepared,setPrepared]=useState<Prepared|null>(null),[done,setDone]=useState(false),problem=cliProblem(cli);
 const prepare=()=>action.run(async()=>{setPrepared(await api<Prepared>(`${panes}/${account.id}/prepare`,{}));onChanged();});
 const enable=()=>action.run(async()=>{if(!prepared)return;await api(`${panes}/${account.id}/activate`,{auth:prepared.auth});onChanged();onClose();});
 return <Dialog title={`"${account.label}" 로그인 안내`} intro={cliNames[account.cli]+' · '+account.id} busy={action.busy} onClose={onClose}>
  <div className="clia-body">
   {problem&&<p className="clia-warning" role="status">{problem}</p>}
   <ol className="clia-steps">
    <li><h3>프로필 폴더 준비</h3>
     <p className="muted">이 계정만 쓰는 폴더를 만듭니다. 이미 있으면 그대로 씁니다.</p>
     {prepared?<p role="status">준비했습니다. <code>{prepared.profileDir}</code></p>:<button type="button" disabled={action.busy} onClick={()=>void prepare()}>{action.busy?'준비하는 중…':'폴더 준비'}</button>}</li>
    <li><h3>내 터미널에서 로그인</h3>
     {prepared?<>
      <p>Terminal이나 Ghostty를 <strong>직접 열고</strong> 아래 명령을 실행하세요. API 과금 계정이 아니라 구독 계정으로 로그인합니다.</p>
      <CommandField label="로그인 명령" value={prepared.loginCommand}/>
      <p className="clia-warning">AgentOS는 이 명령을 실행하지 않습니다. 에이전트에게 시키거나 로그인 주소·코드·토큰·출력을 AgentOS에 붙여 넣지 마세요.</p>
     </>:<p className="muted">폴더를 준비하면 실행할 명령이 나옵니다.</p>}</li>
    <li><h3>사용 켜기</h3>
     <p className="muted">{account.cli==='codex'?'로그인 파일이 있는지만 확인하고 내용은 열지 않습니다.':'AgentOS는 Claude Code의 로그인 여부를 볼 수 없습니다. 로그인하지 않았으면 작업이 실패로 끝납니다.'}</p>
     <label className="clia-check"><input type="checkbox" checked={done} disabled={!prepared||action.busy} onChange={event=>setDone(event.target.checked)}/><span>내 터미널에서 이 계정의 로그인을 마쳤습니다</span></label></li>
   </ol>
   {action.error&&<p className="error" role="alert">{action.error}</p>}
  </div>
  <footer><button type="button" className="secondary" disabled={action.busy} onClick={onClose}>닫기</button><button type="button" disabled={action.busy||!prepared||!done||!!problem} onClick={()=>void enable()}>사용 켜기</button></footer>
 </Dialog>;
}

function StartDialog({account,folder,onClose,onStarted}:{account:CliAccountRow;folder:string;onClose:()=>void;onStarted:(address:string,folder:string)=>void}){
 const action=useAction(),first=useRef<HTMLTextAreaElement>(null),[prompt,setPrompt]=useState(''),[cwd,setCwd]=useState(folder),note=useId(),count=useId();
 return <Dialog title={`"${account.label}"로 작업 시작`} intro="지시 하나를 처리하고 끝납니다. 실행 중에는 추가로 입력할 수 없습니다." busy={action.busy} initialFocus={first} confirmClose={prompt.trim()?'작성한 작업 지시가 사라집니다. 닫을까요?':null} onClose={onClose}>
  <form onSubmit={event=>{event.preventDefault();void action.run(async()=>{const started=await api<{address:string}>(`${panes}/${account.id}/start`,{prompt:prompt.trim(),cwd:cwd.trim()});onStarted(started.address,cwd.trim());});}}>
   <div className="clia-body">
    <p id={note} className="clia-warning"><strong>비밀번호·토큰·키를 적지 마세요.</strong> 작업 지시는 프로세스 인자로 전달되어 이 컴퓨터의 다른 프로그램이 볼 수 있습니다.</p>
    <label className="clia-field"><span>작업 지시</span><textarea ref={first} required rows={6} maxLength={promptLimit} value={prompt} aria-describedby={note+' '+count} placeholder="테스트를 실행하고 실패 원인을 정리해 줘" onChange={event=>setPrompt(event.target.value)}/></label>
    <small id={count} className="muted">{prompt.length.toLocaleString()} / {promptLimit.toLocaleString()}자</small>
    <label className="clia-field"><span>작업 폴더</span><input required maxLength={4096} pattern="/.*" title="/로 시작하는 절대 경로" value={cwd} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="/Users/me/code/project" onChange={event=>setCwd(event.target.value)}/></label>
    {action.error&&<p className="error" role="alert">{action.error} 다른 계정이나 유료 API로 대신 실행하지 않았습니다.</p>}
   </div>
   <footer><button type="button" className="secondary" disabled={action.busy} onClick={onClose}>취소</button><button type="submit" disabled={action.busy||!prompt.trim()||!cwd.trim()}>{action.busy?'시작하는 중…':'작업 시작'}</button></footer>
  </form>
 </Dialog>;
}

function ConfirmDialog({title,confirm,children,onClose,run}:{title:string;confirm:string;children:ReactNode;onClose:()=>void;run:()=>Promise<unknown>}){
 const action=useAction(),keep=useRef<HTMLButtonElement>(null);
 return <Dialog title={title} busy={action.busy} initialFocus={keep} onClose={onClose}>
  <div className="clia-body">{children}{action.error&&<p className="error" role="alert">{action.error}</p>}</div>
  <footer><button ref={keep} type="button" className="secondary" disabled={action.busy} onClick={onClose}>취소</button><button type="button" className="danger" disabled={action.busy} onClick={()=>void action.run(async()=>{await run();onClose();})}>{confirm}</button></footer>
 </Dialog>;
}

type Panel={kind:'add'}|{kind:'login'|'start'|'remove';id:string}|{kind:'stop';task:CliAccountTask};

export function CliAccounts(){
 const cache=useQueryClient(),list=useQuery({...cliAccountsQuery,refetchInterval:15_000}),action=useAction();
 const tasks=useQuery({queryKey:tasksKey,queryFn:()=>api<TaskList>(panes+'/tasks'),retry:false,refetchInterval:query=>query.state.data?.tasks.some(item=>item.state==='running')?4000:20_000});
 const [panel,setPanel]=useState<Panel|null>(null),[notice,setNotice]=useState(''),[folder,setFolder]=useState('');
 const running=!!tasks.data?.tasks.some(item=>item.state==='running'),now=useNow(running);
 const refresh=()=>void cache.invalidateQueries({queryKey:['cli-accounts']});
 const root=useRef<HTMLDivElement>(null),returnTo=useRef<string|null>(null);
 // The button a dialog was opened from can go away with its row or its state: focus then moves to what took its place.
 useEffect(()=>{
  if(panel||!returnTo.current||document.activeElement!==document.body)return;
  const next=root.current?.querySelector<HTMLElement>(returnTo.current);if(next){returnTo.current=null;next.focus();}
 });
 const open=(next:Panel)=>{setNotice('');returnTo.current=null;setPanel(next);},close=()=>setPanel(null);
 const data=list.data,accounts=data?.accounts??[],cliOf=(cli:Cli)=>data?.clis.find(item=>item.cli===cli);
 const target=panel&&'id' in panel?accounts.find(item=>item.id===panel.id):undefined;
 const name=(id:string)=>accounts.find(item=>item.id===id)?.label;
 const act=(work:()=>Promise<unknown>,done:string)=>void action.run(async()=>{setNotice('');try{await work();setNotice(done);}finally{refresh();}});
 const copyRead=(address:string)=>act(()=>navigator.clipboard.writeText(`hc read ${address} --lines 5000`),`결과를 보는 명령을 복사했습니다. 내 터미널에서 실행하세요: hc read ${address} --lines 5000`);
 return <div className="clia" ref={root}>
  <section aria-labelledby="clia-accounts">
   <div className="clia-head"><h2 id="clia-accounts" tabIndex={-1}>계정</h2><MacButton disabled={!data} onClick={()=>open({kind:'add'})}>계정 추가</MacButton></div>
   <p className="muted">Claude Code와 Codex를 계정마다 다른 프로필 폴더로 실행합니다. 로그인은 내 터미널에서 직접 하고, AgentOS는 토큰과 로그인 화면을 읽지 않습니다.</p>
   {list.error&&<div className="clia-warning" role="alert"><p>CLI 계정을 불러오지 못했습니다: {errorText(list.error)}</p><MacButton role="secondary" small onClick={()=>void list.refetch()}>다시 조회</MacButton></div>}
   {list.isPending&&<p className="muted" role="status">불러오는 중…</p>}
   {data&&!data.hc&&<p className="clia-warning" role="alert">herdr-core(hc)가 설치되어 있지 않아 작업을 시작할 수 없습니다. 설치하면 자동으로 다시 확인합니다.</p>}
   {notice&&<p className="clia-ok" role="status">{notice}</p>}
   {action.error&&<p className="error" role="alert">{action.error}</p>}
   {data&&(accounts.length?<div className="table-scroll"><table className="table-stack table-stack-early clia-accounts"><caption className="visually-hidden">CLI 계정</caption>
    <thead><tr>{['별칭','CLI','상태','마지막 사용','사용','작업'].map(text=><th key={text} scope="col">{text}</th>)}</tr></thead>
    <tbody>{accounts.map(account=>{
     const state=cliAccountState(account,cliOf(account.cli)),nameId='clia-name-'+account.id;
     return <tr key={account.id} data-account={account.id}>
      <td data-label="별칭"><strong id={nameId}>{account.label}</strong><small>{account.id}</small></td>
      <td data-label="CLI" className="nowrap">{cliNames[account.cli]}</td>
      <td data-label="상태"><StateLabel tone={state.tone}>{state.label}</StateLabel>{state.hint&&<small>{state.hint}</small>}</td>
      <td data-label="마지막 사용">{whenShort(account.lastUsedAt)==='—'?'기록 없음':whenShort(account.lastUsedAt)}</td>
      <td data-label="사용"><MacToggle checked={account.active} disabled={action.busy} labelledBy={nameId} onChange={on=>on?open({kind:'login',id:account.id}):act(()=>api(`${panes}/${account.id}/activation`,undefined,'DELETE'),`"${account.label}" 사용을 껐습니다. 실행 중인 작업은 멈추지 않습니다.`)}/></td>
      <td data-label="작업"><div className="cell-actions">
       <button type="button" disabled={!state.usable||!data.hc} aria-label={account.label+' 작업 시작'} onClick={()=>open({kind:'start',id:account.id})}>작업 시작</button>
       <button type="button" className="secondary" aria-label={account.label+' 로그인 안내'} onClick={()=>open({kind:'login',id:account.id})}>로그인 안내</button>
       <button type="button" className="danger" aria-label={account.label+' 삭제'} onClick={()=>open({kind:'remove',id:account.id})}>삭제</button>
      </div></td>
     </tr>;})}</tbody>
   </table></div>:<MacEmptyState icon="terminal" title="등록한 CLI 계정이 없습니다">"계정 추가"로 별칭을 등록한 뒤 로그인 안내를 따르세요.</MacEmptyState>)}
  </section>
  <section aria-labelledby="clia-tasks">
   <h2 id="clia-tasks">작업 패널</h2>
   <p className="muted">여기서 시작한 작업입니다. 지시 하나를 처리하면 끝나고, 결과는 터미널에 남습니다.</p>
   {tasks.error&&<div className="clia-warning" role="alert"><p>{errorText(tasks.error)}</p><MacButton role="secondary" small onClick={()=>void tasks.refetch()}>다시 조회</MacButton></div>}
   {!!tasks.data?.unread&&<p className="clia-warning" role="status">터미널 {tasks.data.unread}개의 상태를 읽지 못해 목록에서 빠졌을 수 있습니다.</p>}
   {tasks.data&&(tasks.data.tasks.length?<div className="table-scroll"><table className="table-stack table-stack-early clia-tasks"><caption className="visually-hidden">작업 패널</caption>
    <thead><tr>{['터미널','계정','상태','경과 시간','시작','작업'].map(text=><th key={text} scope="col">{text}</th>)}</tr></thead>
    <tbody>{tasks.data.tasks.map(task=>{
     const state=taskStates[task.state],from=task.startedAt?Date.parse(task.startedAt):null,to=task.endedAt?Date.parse(task.endedAt):task.state==='running'?now:null;
     return <tr key={task.address} data-task={task.address}>
      <td data-label="터미널"><strong>{task.address}</strong></td>
      <td data-label="계정">{name(task.account)??<>삭제된 계정<small>{task.account}</small></>}</td>
      <td data-label="상태"><StateLabel tone={state.tone}>{state.label}</StateLabel>{task.state==='failed'&&<small>종료 코드 {task.exitCode}. 로그인이 없거나 만료됐을 수도 있습니다. 결과를 확인하고 필요하면 "로그인 안내"를 다시 따르세요.</small>}</td>
      <td data-label="경과 시간" className="nowrap">{from!==null&&to!==null?elapsedText(to-from):'—'}</td>
      <td data-label="시작">{when(task.startedAt,{style:{dateStyle:'short',timeStyle:'short'}})}</td>
      <td data-label="작업"><div className="cell-actions">{task.state==='running'?<>
       <button type="button" className="secondary" disabled={action.busy} aria-label={task.address+' 터미널 열기'} title="이 Mac 화면에 터미널 창을 엽니다" onClick={()=>act(()=>api(`/api/agent-terminals/${task.address}/ghostty`,{}),`${task.address} 터미널을 이 Mac에 열었습니다.`)}>터미널 열기</button>
       <button type="button" className="danger" aria-label={task.address+' 중지'} onClick={()=>open({kind:'stop',task})}>중지</button>
      </>:<button type="button" className="secondary" disabled={action.busy} aria-label={task.address+' 결과 명령 복사'} onClick={()=>copyRead(task.address)}>결과 명령 복사</button>}</div></td>
     </tr>;})}</tbody>
   </table></div>:<p className="muted">아직 시작한 작업이 없습니다.</p>)}
  </section>
  {panel?.kind==='add'&&data&&<AddDialog taken={accounts.map(item=>item.id)} clis={data.clis} onClose={close} onAdded={id=>{void list.refetch().then(()=>setPanel({kind:'login',id}));}}/>}
  {panel?.kind==='login'&&target&&<LoginDialog key={target.id} account={target} cli={cliOf(target.cli)} onClose={close} onChanged={refresh}/>}
  {panel?.kind==='start'&&target&&<StartDialog account={target} folder={folder} onClose={close} onStarted={(address,used)=>{setFolder(used);setNotice(`"${target.label}" 계정으로 ${address} 작업을 시작했습니다.`);close();refresh();}}/>}
  {panel?.kind==='remove'&&target&&<ConfirmDialog title={`"${target.label}" 삭제`} confirm="목록에서 삭제" onClose={close} run={async()=>{
   try{if(target.active)await api(`${panes}/${target.id}/activation`,undefined,'DELETE');await api('/api/cli-accounts/'+target.id,undefined,'DELETE');returnTo.current='#clia-accounts';setNotice(`"${target.label}"을(를) 목록에서 지웠습니다.`);}finally{refresh();}}}>
   <p><strong>AgentOS의 등록 정보만 지웁니다.</strong> 프로필 폴더와 로그인, 실행 중인 작업은 그대로 남습니다.</p><p className="muted">로그인까지 없애려면 내 터미널에서 직접 로그아웃하세요.</p></ConfirmDialog>}
  {panel?.kind==='stop'&&<ConfirmDialog title={panel.task.address+' 작업 중지'} confirm="작업 중지" onClose={close} run={async()=>{try{await api(`/api/agent-terminals/${panel.task.address}/kill`,{});returnTo.current=`[data-task="${panel.task.address}"] button`;setNotice(panel.task.address+' 작업을 중지했습니다.');}finally{refresh();}}}>
   <p>"{name(panel.task.account)??panel.task.account}" 계정의 작업을 바로 끝냅니다. 이미 바꾼 파일은 되돌리지 않습니다.</p></ConfirmDialog>}
 </div>;
}
