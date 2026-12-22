import {useId,useRef,useState} from 'react';
import {queryOptions,useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import {errorText,when} from './format.ts';
import './dev-hosts.css';

/*
 * The development-computer parts of 설정 › SSH 연결 (ssh-connections.tsx; apps/control/src/dev-hosts*.ts, docs/dev-hosts.md): the aliases of
 * ~/.ssh/config that can be added, the result of a connection test (host key, what the computer is) with the button that pins the key the
 * owner confirms, and this computer's facts. Infrastructure-looking aliases are folded away.
 */
interface Facts {os:string;osVersion:string;arch:string;cpus:number;memoryMb:number;home:string;user:string;shell:string;diskFreeMb:number|null;tools:Record<string,string>}
interface Status {online:boolean;load:number[]|null;memAvailableMb:number|null;checkedAt:string;error:string|null}
export interface DevHost {sandboxFull?:boolean;connection?:{state:'connected'|'reconnecting'|'disconnected';openMs:number|null};alias:string;label:string;enabled:boolean;usable:boolean;workRoot:string;workRootPath:string|null;fingerprint:string|null;facts:Facts|null;status:Status|null;blocked:string|null;updatedAt:string}
interface Candidate {alias:string;registered:boolean;infra:boolean;proxied:boolean;user:string|null;hostname:string|null;port:number|null}
interface Overview {local:{alias:string;facts:Facts;status:Status};hosts:DevHost[];candidates:Candidate[];warnings:string[];truncated:boolean;defaultWorkRoot:string}
type KeyState='pinned'|'changed'|'mismatch'|'known'|'known-only'|'unknown'|'unreachable';
export interface Probe {alias:string;target:{user:string;hostname:string;port:number;proxied:boolean};hostKey:{state:KeyState;knownHostsName:string;keys:{type:string;fingerprint:string;known:boolean;scanned:boolean}[];pinned:string|null;suggested:string|null};facts:Facts|null;status:Status|null;error:string|null}

const key=['dev-hosts'];
export const devHostsQuery=queryOptions({queryKey:key,queryFn:()=>api<Overview>('/api/dev-hosts'),retry:false,refetchOnWindowFocus:false});
const path=(alias:string)=>'/api/dev-hosts/'+encodeURIComponent(alias);
const size=(mb:number)=>mb>=1024?Math.round(mb/1024)+' GB':mb+' MB';
const keyStates:Record<KeyState,string>={pinned:'고정한 키와 같음',changed:'⚠ 고정한 키와 다름',mismatch:'⚠ known_hosts의 키와 다름',known:'known_hosts의 키와 같음','known-only':'known_hosts에 있음 (점프 호스트 경유라 직접 확인 못 함)',unknown:'처음 보는 키 — 지문을 직접 확인하세요',unreachable:'키를 받지 못함 (주소·네트워크 확인)'};

export function useAction(){
 const [busy,setBusy]=useState(false),[error,setError]=useState('');const lock=useRef(false);
 async function run<T>(work:()=>Promise<T>):Promise<T|undefined>{if(lock.current)return undefined;lock.current=true;setBusy(true);setError('');try{return await work();}catch(reason){setError(errorText(reason));return undefined;}finally{lock.current=false;setBusy(false);}}
 return {busy,error,run};
}
export function FactsLine({facts,status}:{facts:Facts|null;status:Status|null}){
 return <dl className="dvh-facts">
  {facts&&<><div><dt>OS</dt><dd>{facts.osVersion||facts.os} · {facts.arch}</dd></div><div><dt>크기</dt><dd>{facts.cpus}코어 · 메모리 {size(facts.memoryMb)}{facts.diskFreeMb!==null&&<> · 홈 여유 {size(facts.diskFreeMb)}</>}</dd></div>
   <div><dt>사용자</dt><dd className="dvh-wrap">{facts.user} · {facts.home}</dd></div>
   <div><dt>도구</dt><dd className="dvh-tools">{Object.keys(facts.tools).length?Object.entries(facts.tools).map(([name,version])=><span key={name} className="dvh-chip" title={version}>{name} {version.match(/\d+(\.\d+)+/)?.[0]??''}</span>):<span className="muted">없음</span>}</dd></div></>}
  {status&&<div><dt>상태</dt><dd>{status.online?<span className="dvh-ok">온라인</span>:<span className="error">연결 안 됨</span>}{status.load&&<> · 부하 {status.load.join(' ')}</>}{status.memAvailableMb!==null&&<> · 여유 메모리 {size(status.memAvailableMb)}</>} · {when(status.checkedAt)}{status.error&&<> · <span className="error">{status.error}</span></>}</dd></div>}
 </dl>;
}

/** `registered`: the computer is in the list; its one switch turns every part on. Otherwise this adds the alias. */
export function ProbePanel({probe,host,registered=false,onSaved}:{probe:Probe;host:DevHost|undefined;registered?:boolean;onSaved:()=>void}){
 const action=useAction(),id=useId();
 const [chosen,setChosen]=useState(probe.hostKey.suggested??''),[workRoot,setWorkRoot]=useState(host?.workRoot??'~/agentos-work'),[label,setLabel]=useState(host?.label??probe.alias);
 // A changed key may be confirmed again, but only a key the server presents now and only after an explicit check.
 const changed=probe.hostKey.state==='changed',blocked=probe.hostKey.state==='mismatch'||probe.hostKey.state==='unreachable'||changed&&(!registered||!probe.hostKey.keys.some(item=>item.scanned));
 const confirmNeeded=probe.hostKey.state==='unknown'||changed,[sure,setSure]=useState(false);
 return <div className="dvh-probe" aria-live="polite">
  <p className="dvh-wrap">{probe.target.user}@{probe.target.hostname}:{probe.target.port}{probe.target.proxied&&' (점프 호스트 경유)'} · 호스트 키: <strong className={blocked?'error':undefined}>{keyStates[probe.hostKey.state]}</strong></p>
  {probe.hostKey.keys.length>0&&<fieldset className="dvh-keys"><legend>호스트 키 지문</legend>{probe.hostKey.keys.map(item=><label key={item.fingerprint} className="dvh-wrap"><input type="radio" name={id+'key'} value={item.fingerprint} checked={chosen===item.fingerprint} disabled={blocked||changed&&!item.scanned} onChange={()=>{setChosen(item.fingerprint);setSure(false);}}/> <code>{item.type} {item.fingerprint}</code>{item.known&&<span className="dvh-chip">known_hosts</span>}{item.scanned&&<span className="dvh-chip">지금 받은 키</span>}</label>)}</fieldset>}
  {probe.hostKey.state==='mismatch'&&<p className="dvh-warning">~/.ssh/known_hosts의 키와 서버가 지금 제시한 키가 다릅니다. 중간자 공격일 수 있어 켤 수 없습니다. 서버를 재설치한 것이 확실하면 터미널에서 <code>ssh-keygen -R {probe.hostKey.knownHostsName}</code> 후 다시 시험하세요.</p>}
  {probe.hostKey.state==='changed'&&<p className="dvh-warning">AgentOS가 고정한 키와 다릅니다. 중간자 공격일 수 있어 연결을 막았습니다. 서버를 재설치했거나 키를 바꾼 것이 확실할 때만 새 지문을 확인하고 켜세요.</p>}
  {probe.hostKey.state==='unknown'&&<p className="dvh-warning">처음 보는 서버입니다. 서버 콘솔에서 <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>로 지문을 확인하고 같은 것을 고르세요.</p>}
  {probe.error&&<p className="error">{probe.error}</p>}
  <FactsLine facts={probe.facts} status={probe.status}/>
  {!blocked&&<form className="dvh-form" onSubmit={event=>{event.preventDefault();void action.run(async()=>{if(registered){const result=await api<{error:{message:string}|null}>('/api/ssh-connections/'+encodeURIComponent(probe.alias)+'/switch',{enabled:true,confirmFingerprint:chosen});if(result.error)throw new Error(result.error.message);}
   else await api(path(probe.alias),{enabled:true,confirmFingerprint:chosen,label:label.trim()||probe.alias,workRoot:workRoot.trim()||'~/agentos-work'});
   onSaved();});}}>
   {!registered&&<><label className="dvh-field"><span>표시 이름</span><input value={label} maxLength={100} onChange={event=>setLabel(event.target.value)}/></label>
   <label className="dvh-field"><span>작업 루트</span><input value={workRoot} spellCheck={false} onChange={event=>setWorkRoot(event.target.value)}/><small className="muted">그 컴퓨터 사용자의 홈 아래가 기본입니다({probe.facts?.home??'홈'}/agentos-work). 에이전트 명령은 여기서 시작하고, 밖에 쓰려 하면 확인을 묻습니다.</small></label></>}
   {confirmNeeded&&<label className="dvh-wrap"><input type="checkbox" checked={sure} disabled={!chosen} onChange={event=>setSure(event.target.checked)}/> 고른 지문이 서버 콘솔에서 확인한 값과 같습니다.</label>}
   <div className="dvh-actions"><button type="submit" disabled={action.busy||!chosen||confirmNeeded&&!sure}>{action.busy?'켜는 중…':confirmNeeded?'이 지문으로 켜기':'켜기'}</button></div>
  </form>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}

function CandidateRow({candidate,onChanged}:{candidate:Candidate;onChanged:()=>void}){
 const action=useAction(),[probe,setProbe]=useState<Probe|null>(null);
 return <li className="dvh-candidate">
  <div className="dvh-head"><div><strong>{candidate.alias}</strong> <span className="muted dvh-wrap">{candidate.user??'?'}@{candidate.hostname??'?'}{candidate.port&&candidate.port!==22?':'+candidate.port:''}{candidate.proxied&&' · 점프 호스트 경유'}</span></div>
   <div className="dvh-actions"><button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>setProbe(await api<Probe>(path(candidate.alias)+'/probe',{})))}>{action.busy?'확인 중…':'연결 시험'}</button></div></div>
  {probe&&<ProbePanel probe={probe} host={undefined} onSaved={()=>{setProbe(null);onChanged();}}/>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </li>;
}

/** Aliases of ~/.ssh/config that are not in the list yet. */
export function ConfigCandidates({onChanged}:{onChanged:()=>void}){
 const overview=useQuery(devHostsQuery);
 if(overview.error)return <div role="alert"><p className="error">~/.ssh/config를 읽지 못했습니다: {errorText(overview.error)}</p><button type="button" className="secondary" onClick={()=>void overview.refetch()}>다시 조회</button></div>;
 if(!overview.data)return <p role="status">~/.ssh/config를 확인하는 중…</p>;
 const data=overview.data,open=data.candidates.filter(item=>!item.registered),regular=open.filter(item=>!item.infra),infra=open.filter(item=>item.infra);
 return <div className="dvh">
  {regular.length?<ul className="dvh-candidates">{regular.map(item=><CandidateRow key={item.alias} candidate={item} onChanged={onChanged}/>)}</ul>:<p className="muted">추가할 수 있는 Host가 없습니다. 와일드카드 Host는 나오지 않습니다.</p>}
  {infra.length>0&&<details className="dvh-infra"><summary>인프라로 보이는 별칭 {infra.length}개</summary><ul className="dvh-candidates">{infra.map(item=><CandidateRow key={item.alias} candidate={item} onChanged={onChanged}/>)}</ul></details>}
  {data.warnings.map(warning=><p key={warning} className="muted dvh-wrap">{warning}</p>)}
 </div>;
}
export function LocalComputer(){
 const overview=useQuery(devHostsQuery);
 return overview.data?<section className="dvh" aria-label="이 컴퓨터"><h3>이 컴퓨터</h3><FactsLine facts={overview.data.local.facts} status={overview.data.local.status}/></section>:null;
}
