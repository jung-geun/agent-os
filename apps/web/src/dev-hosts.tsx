import {useId,useRef,useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';
import {errorText,when} from './format.ts';
import './dev-hosts.css';

/*
 * 설정 › 에이전트 › 개발 컴퓨터 (apps/control/src/dev-hosts*.ts, docs/sandboxes.md): Mac minis and SSH servers from ~/.ssh/config that
 * agents may use as development environments. 연결 시험 shows the host key and what the computer is; 켜기 pins the key the owner
 * confirms. Infrastructure-looking aliases are folded away. Shared tokens only, light and dark alike.
 */
interface Facts {os:string;osVersion:string;arch:string;cpus:number;memoryMb:number;home:string;user:string;shell:string;diskFreeMb:number|null;tools:Record<string,string>}
interface Status {online:boolean;load:number[]|null;memAvailableMb:number|null;checkedAt:string;error:string|null}
interface Host {sandboxFull?:boolean;connection?:{state:'connected'|'reconnecting'|'disconnected';openMs:number|null};alias:string;label:string;enabled:boolean;usable:boolean;workRoot:string;workRootPath:string|null;fingerprint:string|null;facts:Facts|null;status:Status|null;blocked:string|null;updatedAt:string}
interface Candidate {alias:string;registered:boolean;infra:boolean;proxied:boolean;user:string|null;hostname:string|null;port:number|null}
interface Overview {local:{alias:string;facts:Facts;status:Status};hosts:Host[];candidates:Candidate[];warnings:string[];truncated:boolean;defaultWorkRoot:string}
type KeyState='pinned'|'changed'|'mismatch'|'known'|'known-only'|'unknown'|'unreachable';
interface Probe {alias:string;target:{user:string;hostname:string;port:number;proxied:boolean};hostKey:{state:KeyState;knownHostsName:string;keys:{type:string;fingerprint:string;known:boolean;scanned:boolean}[];pinned:string|null;suggested:string|null};facts:Facts|null;status:Status|null;error:string|null}

const key=['dev-hosts'];
export const devHostsQuery=queryOptions({queryKey:key,queryFn:()=>api<Overview>('/api/dev-hosts'),retry:false,refetchOnWindowFocus:false});
const path=(alias:string)=>'/api/dev-hosts/'+encodeURIComponent(alias);
const size=(mb:number)=>mb>=1024?Math.round(mb/1024)+' GB':mb+' MB';
const keyStates:Record<KeyState,string>={pinned:'고정한 키와 같음',changed:'⚠ 고정한 키와 다름',mismatch:'⚠ known_hosts의 키와 다름',known:'known_hosts의 키와 같음','known-only':'known_hosts에 있음 (점프 호스트 경유라 직접 확인 못 함)',unknown:'처음 보는 키 — 지문을 직접 확인하세요',unreachable:'키를 받지 못함 (주소·네트워크 확인)'};

function useAction(){
 const [busy,setBusy]=useState(false),[error,setError]=useState('');const lock=useRef(false);
 async function run<T>(work:()=>Promise<T>):Promise<T|undefined>{if(lock.current)return undefined;lock.current=true;setBusy(true);setError('');try{return await work();}catch(reason){setError(errorText(reason));return undefined;}finally{lock.current=false;setBusy(false);}}
 return {busy,error,run};
}
function FactsLine({facts,status}:{facts:Facts|null;status:Status|null}){
 return <dl className="dvh-facts">
  {facts&&<><div><dt>OS</dt><dd>{facts.osVersion||facts.os} · {facts.arch}</dd></div><div><dt>크기</dt><dd>{facts.cpus}코어 · 메모리 {size(facts.memoryMb)}{facts.diskFreeMb!==null&&<> · 홈 여유 {size(facts.diskFreeMb)}</>}</dd></div>
   <div><dt>사용자</dt><dd className="dvh-wrap">{facts.user} · {facts.home}</dd></div>
   <div><dt>도구</dt><dd className="dvh-tools">{Object.keys(facts.tools).length?Object.entries(facts.tools).map(([name,version])=><span key={name} className="dvh-chip" title={version}>{name} {version.match(/\d+(\.\d+)+/)?.[0]??''}</span>):<span className="muted">없음</span>}</dd></div></>}
  {status&&<div><dt>상태</dt><dd>{status.online?<span className="dvh-ok">온라인</span>:<span className="error">연결 안 됨</span>}{status.load&&<> · 부하 {status.load.join(' ')}</>}{status.memAvailableMb!==null&&<> · 여유 메모리 {size(status.memAvailableMb)}</>} · {when(status.checkedAt)}{status.error&&<> · <span className="error">{status.error}</span></>}</dd></div>}
 </dl>;
}

function ProbePanel({probe,host,onSaved}:{probe:Probe;host:Host|undefined;onSaved:()=>void}){
 const action=useAction(),id=useId();
 const [chosen,setChosen]=useState(probe.hostKey.suggested??''),[workRoot,setWorkRoot]=useState(host?.workRoot??'~/agentos-work'),[label,setLabel]=useState(host?.label??probe.alias);
 const blocked=probe.hostKey.state==='mismatch'||probe.hostKey.state==='changed'||probe.hostKey.state==='unreachable';
 const confirmNeeded=probe.hostKey.state==='unknown';
 return <div className="dvh-probe" aria-live="polite">
  <p className="dvh-wrap">{probe.target.user}@{probe.target.hostname}:{probe.target.port}{probe.target.proxied&&' (점프 호스트 경유)'} · 호스트 키: <strong className={blocked?'error':undefined}>{keyStates[probe.hostKey.state]}</strong></p>
  {probe.hostKey.keys.length>0&&<fieldset className="dvh-keys"><legend>호스트 키 지문</legend>{probe.hostKey.keys.map(item=><label key={item.fingerprint} className="dvh-wrap"><input type="radio" name={id+'key'} value={item.fingerprint} checked={chosen===item.fingerprint} disabled={blocked} onChange={()=>setChosen(item.fingerprint)}/> <code>{item.type} {item.fingerprint}</code>{item.known&&<span className="dvh-chip">known_hosts</span>}{item.scanned&&<span className="dvh-chip">지금 받은 키</span>}</label>)}</fieldset>}
  {probe.hostKey.state==='mismatch'&&<p className="dvh-warning">~/.ssh/known_hosts의 키와 서버가 지금 제시한 키가 다릅니다. 중간자 공격일 수 있어 켤 수 없습니다. 서버를 재설치한 것이 확실하면 터미널에서 <code>ssh-keygen -R {probe.hostKey.knownHostsName}</code> 후 다시 시험하세요.</p>}
  {probe.hostKey.state==='changed'&&<p className="dvh-warning">AgentOS가 고정한 키와 다릅니다. 서버 관리자에게 키 변경을 확인한 뒤, 이 컴퓨터를 제거하고 다시 등록하세요.</p>}
  {confirmNeeded&&<p className="dvh-warning">처음 보는 서버입니다. 서버 콘솔에서 <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>로 지문을 확인하고 같은 것을 고르세요.</p>}
  {probe.error&&<p className="error">{probe.error}</p>}
  <FactsLine facts={probe.facts} status={probe.status}/>
  {!blocked&&<form className="dvh-form" onSubmit={event=>{event.preventDefault();void action.run(async()=>{await api(path(probe.alias),{enabled:true,confirmFingerprint:chosen,label:label.trim()||probe.alias,workRoot:workRoot.trim()||'~/agentos-work'});onSaved();});}}>
   <label className="dvh-field"><span>표시 이름</span><input value={label} maxLength={100} onChange={event=>setLabel(event.target.value)}/></label>
   <label className="dvh-field"><span>작업 루트</span><input value={workRoot} spellCheck={false} onChange={event=>setWorkRoot(event.target.value)}/><small className="muted">그 컴퓨터 사용자의 홈 아래가 기본입니다({probe.facts?.home??'홈'}/agentos-work). 에이전트 명령은 여기서 시작하고, 밖에 쓰려 하면 확인을 묻습니다.</small></label>
   <div className="dvh-actions"><button type="submit" disabled={action.busy||!chosen}>{action.busy?'켜는 중…':confirmNeeded?'이 지문을 확인했고 켭니다':'켜기'}</button></div>
  </form>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}

function HostCard({host,onChanged}:{host:Host;onChanged:()=>void}){
 const action=useAction(),[probe,setProbe]=useState<Probe|null>(null),titleId=useId();
 const state=host.blocked?'멈춤':host.enabled?'켜짐':'꺼짐';
 return <section className={'dvh-card'+(host.usable?' on':'')} aria-labelledby={titleId}>
  <div className="dvh-head"><div><h3 id={titleId}>{host.label}<span className={'dvh-badge'+(host.usable?' on':host.blocked?' bad':'')}>{state}</span></h3><p className="muted dvh-wrap">ssh {host.alias} · 작업 루트 {host.workRootPath??host.workRoot}{host.fingerprint&&<> · 키 {host.fingerprint}</>}</p></div>
   <div className="dvh-actions">
    <button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{setProbe(await api<Probe>(path(host.alias)+'/probe',{}));onChanged();})}>{action.busy?'확인 중…':'연결 시험'}</button>
    {host.enabled&&<button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(path(host.alias),{enabled:false});onChanged();})}>끄기</button>}
    <button type="button" className="secondary" disabled={action.busy} onClick={()=>{if(window.confirm(host.label+'('+host.alias+')을(를) 개발 컴퓨터 목록에서 뺄까요? 그 컴퓨터의 파일은 건드리지 않습니다.'))void action.run(async()=>{await api(path(host.alias),undefined,'DELETE');onChanged();});}}>제거</button>
   </div></div>
  {host.usable&&typeof host.sandboxFull==='boolean'&&<label><input type="checkbox" checked={host.sandboxFull} disabled={action.busy} onChange={e=>{const value=e.currentTarget.checked;void action.run(async()=>{await api(path(host.alias),{sandboxFull:value});onChanged();});}}/> 전체 권한 샌드박스로 허용 (원격 셸·파일 작업)</label>}
  {host.usable&&host.connection&&<div className="dvh-actions"><span role="status">{host.connection.state==='connected'?'연결됨 · 연결 시간 '+host.connection.openMs+' ms':host.connection.state==='reconnecting'?'재연결 중':'끊김'}</span>
   <button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{try{await api(path(host.alias)+'/connection',{action:host.connection?.state==='disconnected'?'open':'close'});}finally{onChanged();}})}>{host.connection.state==='disconnected'?'연결 열기':'연결 닫기'}</button></div>}
  {host.blocked&&<p className="dvh-warning">{host.blocked}</p>}
  <FactsLine facts={host.facts} status={host.status}/>
  {probe&&<ProbePanel probe={probe} host={host} onSaved={()=>{setProbe(null);onChanged();}}/>}
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </section>;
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

export function DevHostsSettings(){
 const cache=useQueryClient(),overview=useQuery(devHostsQuery);
 const live=useQuery({queryKey:[...key,'connections'],queryFn:()=>api<Record<string,NonNullable<Host['connection']>>>('/api/dev-hosts/connections'),enabled:overview.data?.hosts.some(h=>!!h.connection)??false,refetchInterval:3000,retry:false});
 const refresh=()=>void cache.invalidateQueries({queryKey:key});
 if(overview.error)return <div role="alert"><p className="error">개발 컴퓨터 목록을 불러오지 못했습니다: {errorText(overview.error)}</p><button type="button" className="secondary" onClick={()=>void overview.refetch()}>다시 조회</button></div>;
 if(!overview.data)return <p role="status">개발 컴퓨터를 확인하는 중…</p>;
 const data=overview.data,open=data.candidates.filter(item=>!item.registered),regular=open.filter(item=>!item.infra),infra=open.filter(item=>item.infra);
 return <div className="dvh">
  <p className="muted">로컬에 연결한 Mac mini나 SSH 서버를 에이전트의 개발 환경으로 씁니다. 에이전트는 켜진 컴퓨터에서 명령을 실행하고(exec host), 작업 사본을 rsync로 주고받으며(dev_sync), 무거운 빌드·테스트는 큰 컴퓨터로 보냅니다. 소유자·관리자는 /sandbox 별칭으로 대화의 셸과 파일 위치를 옮길 수 있습니다. 이 컴퓨터의 권한 모드는 바뀌지 않습니다. AgentOS는 ~/.ssh/config와 ssh-agent를 그대로 쓰며 키 파일을 읽지 않습니다.</p>
  <section className="dvh-card" aria-label="이 컴퓨터"><h3>이 컴퓨터 <span className="dvh-badge on">local</span></h3><FactsLine facts={data.local.facts} status={data.local.status}/></section>
  {data.hosts.length>0&&<section className="dvh-list" aria-label="등록한 개발 컴퓨터">{data.hosts.map(host=><HostCard key={host.alias} host={live.data?.[host.alias]?{...host,connection:live.data[host.alias]}:host} onChanged={refresh}/>)}</section>}
  <section className="dvh-card" aria-labelledby="dvh-candidates"><h3 id="dvh-candidates">~/.ssh/config의 후보</h3>
   {regular.length?<ul className="dvh-candidates">{regular.map(item=><CandidateRow key={item.alias} candidate={item} onChanged={refresh}/>)}</ul>:<p className="muted">새로 켤 수 있는 별칭이 없습니다. ~/.ssh/config에 Host를 추가하세요 (와일드카드 Host는 후보가 아닙니다).</p>}
   {infra.length>0&&<details className="dvh-infra"><summary>인프라로 보이는 별칭 {infra.length}개 (점프 호스트 경유·node/storage 이름, 기본 제외)</summary><ul className="dvh-candidates">{infra.map(item=><CandidateRow key={item.alias} candidate={item} onChanged={refresh}/>)}</ul></details>}
   {data.warnings.map(warning=><p key={warning} className="muted dvh-wrap">{warning}</p>)}
  </section>
 </div>;
}
