import {useEffect,useRef,useState} from 'react';
import type {ReactNode} from 'react';
import {DockerHostInspect,DockerHostLogs,DockerImageDetail,DockerNetworkDetail,DockerRawInspect,DockerVolumeDetail,type DockerHostContainer} from '@agent-os/contracts/docker-host';
import {dockerAuthError,dockerError,useDockerQuery} from './docker-query.ts';
import {Icon} from './docker-host-dialogs.tsx';

/* Right-hand inspector: details of the selected object, its actions, logs and the engine JSON (folded). */
const number=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
export const size=(value:number|null|undefined)=>value==null?'측정 불가':value>=1024**3?number.format(value/1024**3)+' GiB':value>=1024**2?number.format(value/1024**2)+' MiB':number.format(value/1024)+' KiB';
export const date=(value:string|number|null|undefined)=>value==null||value===''?'없음':new Date(value).toLocaleString('ko-KR');
export const portText=(port:DockerHostContainer['ports'][number])=>(port.hostPort==null?'미공개 · ':`${port.hostIp??'*'}:${port.hostPort} → `)+`${port.containerPort}/${port.protocol}`;

export function Locked({reason}:{reason:string}){return <p className="docker-locked" role="note"><Icon name="lock"/><span><strong>보호됨</strong> · {reason}. 제거·갱신은 서버가 거부합니다.</span></p>;}
function Facts({items}:{items:[string,ReactNode][]}){return <dl className="docker-inspector-facts">{items.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;}
function Issue({error}:{error:unknown}){return <p className="docker-notice is-error" role="alert">{dockerAuthError(error)?'소유자 권한을 확인하세요. ':''}{dockerError(error)}</p>;}
/** The engine's own JSON, folded; fetched only when opened. Secret-looking environment values arrive masked. */
function RawJson({path,visible,label}:{path:string;visible:boolean;label:string}){
 const [open,setOpen]=useState(false),query=useDockerQuery<DockerRawInspect>(['docker-host','raw',path],path,visible&&open,false,DockerRawInspect);
 return <details className="docker-raw" onToggle={event=>setOpen(event.currentTarget.open)}><summary>검사 (엔진 JSON)</summary>
  {query.isPending&&open&&<p role="status" className="docker-help">읽는 중…</p>}{query.error&&<Issue error={query.error}/>}
  {query.data&&<pre tabIndex={0} aria-label={label+' 엔진 JSON'}>{JSON.stringify(query.data.raw,null,2)}</pre>}
  <small className="docker-help">비밀번호·토큰처럼 보이는 환경 변수 값은 가려서 보여 줍니다.</small>
 </details>;
}
function InlineJson({value,label}:{value:unknown;label:string}){return <details className="docker-raw"><summary>검사 (엔진 JSON)</summary><pre tabIndex={0} aria-label={label+' 엔진 JSON'}>{JSON.stringify(value,null,2)}</pre></details>;}

export function InspectorShell({title,subtitle,actions,children,onClose}:{title:string;subtitle?:ReactNode;actions?:ReactNode;children:ReactNode;onClose:()=>void}){
 const heading=useRef<HTMLHeadingElement>(null);
 return <aside className="docker-inspector" aria-label="선택한 항목 정보"><header><div><h2 ref={heading} tabIndex={-1}>{title}</h2>{subtitle&&<p>{subtitle}</p>}</div><button type="button" className="docker-icon-button" aria-label="정보 닫기" title="정보 닫기" onClick={onClose}><Icon name="kill"/></button></header>
  {actions&&<div className="docker-inspector-actions">{actions}</div>}<div className="docker-inspector-body">{children}</div></aside>;
}

export function ContainerInspector({id,visible,actions,onClose}:{id:string;visible:boolean;actions:(item:DockerHostInspect)=>ReactNode;onClose:()=>void}){
 const query=useDockerQuery<DockerHostInspect>(['docker-host','container',id],'/api/docker/host/containers/'+id,visible,true,DockerHostInspect);
 const [tab,setTab]=useState<'info'|'logs'>('info'),[tail,setTail]=useState(200),[follow,setFollow]=useState(false),pre=useRef<HTMLPreElement>(null);
 const logs=useDockerQuery<DockerHostLogs>(['docker-host','logs',id,String(tail)],`/api/docker/host/containers/${id}/logs?tail=${tail}`,visible&&tab==='logs',false,DockerHostLogs);
 // Follow = re-read the tail every two seconds and keep the view at the end (the engine log stream is not proxied).
 const reread=useRef(logs.refetch);reread.current=logs.refetch;
 useEffect(()=>{if(!follow||tab!=='logs'||!visible)return;const timer=window.setInterval(()=>void reread.current({cancelRefetch:false}),2000);return()=>clearInterval(timer);},[follow,tab,visible]);
 useEffect(()=>{if(follow&&pre.current)pre.current.scrollTop=pre.current.scrollHeight;},[logs.data,follow]);
 const item=query.data;
 return <InspectorShell title={item?.name??'컨테이너'} subtitle={item?<><span className={'docker-state is-'+item.state}>{item.state}</span> · {item.image}</>:undefined} actions={item?actions(item):undefined} onClose={onClose}>
  {query.isPending&&<p role="status" className="docker-help">컨테이너 정보를 읽는 중입니다.</p>}{query.error&&<Issue error={query.error}/>}
  {item&&<>
   {item.protectedReason&&<Locked reason={item.protectedReason}/>}
   <div className="docker-segmented" role="group" aria-label="컨테이너 정보 보기"><button type="button" aria-pressed={tab==='info'} onClick={()=>setTab('info')}>정보</button><button type="button" aria-pressed={tab==='logs'} onClick={()=>setTab('logs')}>로그</button></div>
   {tab==='info'?<>
    <Facts items={[['ID',<code key="id">{item.id.slice(0,12)}</code>],['상태',`${item.status}${item.health?'':' · 상태 검사 없음'}`],['프로젝트 / 서비스',`${item.project??'없음'} / ${item.service??'없음'}`],['생성',date(item.createdAt)],['시작',date(item.startedAt)],['재시작 정책',item.restartPolicy||'없음'],['네트워크',item.networkNames.join(', ')||'없음'],['포트',item.ports.map(portText).join(', ')||'없음'],['CPU / RAM',item.stats?`${item.stats.cpuPercent==null?'측정 불가':number.format(item.stats.cpuPercent)+'%'} / ${size(item.stats.memoryBytes)}`:'측정 불가'],['프로세스',String(item.stats?.pids??'측정 불가')]]}/>
    <h3>마운트</h3>{item.mounts.length?<ul className="docker-inspector-list">{item.mounts.map((mount,index)=><li key={index}><code>{mount.destination}</code><span>{mount.type} · {mount.source||'익명'}{mount.readOnly?' · 읽기 전용':''}</span></li>)}</ul>:<p className="docker-help">마운트가 없습니다.</p>}
    <RawJson path={`/api/docker/host/containers/${id}/inspect`} visible={visible} label={item.name}/>
   </>:<section className="docker-logs" aria-label="컨테이너 로그">
    <div className="docker-log-controls"><label>꼬리<select value={tail} onChange={event=>setTail(Number(event.target.value))}>{[100,200,500,1000].map(value=><option key={value} value={value}>{value}줄</option>)}</select></label>
     <label className="docker-check is-inline"><input type="checkbox" checked={follow} onChange={event=>setFollow(event.target.checked)}/>따라가기</label>
     <button type="button" disabled={logs.isFetching} onClick={()=>void logs.refetch()}>{logs.isFetching?'읽는 중…':'다시 읽기'}</button></div>
    {logs.error&&<Issue error={logs.error}/>}{logs.data?.truncated&&<p className="docker-help">출력 한도(256 KiB)에 닿아 앞부분을 생략했습니다.</p>}
    <pre ref={pre} tabIndex={0} aria-label={item.name+' 로그'}>{logs.isPending?'로그를 읽는 중…':logs.data?.logs||'출력된 로그가 없습니다.'}</pre>
    <p className="docker-help">컨테이너가 출력한 신뢰되지 않은 텍스트입니다.{follow?' 2초마다 다시 읽습니다.':''}</p>
   </section>}
  </>}
 </InspectorShell>;
}

export function ImageInspector({id,visible,actions,onClose}:{id:string;visible:boolean;actions:(item:DockerImageDetail)=>ReactNode;onClose:()=>void}){
 const query=useDockerQuery<DockerImageDetail>(['docker-host','image',id],'/api/docker/host/images/'+id,visible,false,DockerImageDetail),item=query.data;
 return <InspectorShell title={item?.tags[0]??'이미지'} subtitle={item?<code>{item.id.slice(7,19)}</code>:undefined} actions={item?actions(item):undefined} onClose={onClose}>
  {query.isPending&&<p role="status" className="docker-help">이미지 정보를 읽는 중입니다.</p>}{query.error&&<Issue error={query.error}/>}
  {item&&<>{item.protectedReason&&<Locked reason={item.protectedReason}/>}
   <Facts items={[['태그',item.tags.join(', ')||'없음 (dangling)'],['크기',size(item.sizeBytes)],['생성',date(item.createdAt)],['플랫폼',`${item.os||'?'} / ${item.architecture||'?'}`],['명령',[...item.entrypoint,...item.cmd].join(' ')||'없음'],['공개 포트',item.exposedPorts.join(', ')||'없음'],['사용 중인 컨테이너',item.containerNames.join(', ')||'없음']]}/>
   <h3>레이어 {item.layers?`(${item.layers.length})`:''}</h3>
   {item.layers?<ol className="docker-layers">{item.layers.map((layer,index)=><li key={index}><span className="docker-numeric">{size(layer.sizeBytes)}</span><code>{layer.createdBy||'(기록 없음)'}</code></li>)}</ol>:<p className="docker-help">엔진이 레이어 기록을 주지 않았습니다.</p>}
   <InlineJson value={item.raw} label={item.tags[0]??item.id}/>
  </>}
 </InspectorShell>;
}

export function VolumeInspector({name,visible,actions,onClose}:{name:string;visible:boolean;actions:(item:DockerVolumeDetail)=>ReactNode;onClose:()=>void}){
 const [measure,setMeasure]=useState(false);
 const query=useDockerQuery<DockerVolumeDetail>(['docker-host','volume',name,String(measure)],`/api/docker/host/volumes/${encodeURIComponent(name)}${measure?'?size=1':''}`,visible,false,DockerVolumeDetail),item=query.data;
 return <InspectorShell title={name} subtitle={item?.driver} actions={item?actions(item):undefined} onClose={onClose}>
  {query.isPending&&<p role="status" className="docker-help">볼륨 정보를 읽는 중입니다.</p>}{query.error&&<Issue error={query.error}/>}
  {item&&<>{item.protectedReason&&<Locked reason={item.protectedReason}/>}
   <Facts items={[['마운트 위치',<code key="m">{item.mountpoint||'엔진이 보고하지 않음'}</code>],['크기',item.sizeBytes!=null?size(item.sizeBytes):<button key="s" type="button" className="docker-link-button" disabled={measure&&query.isFetching} onClick={()=>setMeasure(true)}>{measure&&query.isFetching?'계산 중…':'크기 계산 (느릴 수 있음)'}</button>],['생성',date(item.createdAt)],['범위',item.scope||'?'],['사용 중인 컨테이너',item.containerNames.join(', ')||'없음'],['라벨',Object.entries(item.labels).map(([key,value])=>`${key}=${value}`).join(', ')||'없음']]}/>
   <InlineJson value={item.raw} label={name}/>
  </>}
 </InspectorShell>;
}

export function NetworkInspector({id,visible,actions,onDisconnect,onClose}:{id:string;visible:boolean;actions:(item:DockerNetworkDetail)=>ReactNode;onDisconnect:(item:DockerNetworkDetail,container:{id:string;name:string})=>void;onClose:()=>void}){
 const query=useDockerQuery<DockerNetworkDetail>(['docker-host','network',id],'/api/docker/host/networks/'+id,visible,false,DockerNetworkDetail),item=query.data;
 return <InspectorShell title={item?.name??'네트워크'} subtitle={item?`${item.driver} · ${item.scope}`:undefined} actions={item?actions(item):undefined} onClose={onClose}>
  {query.isPending&&<p role="status" className="docker-help">네트워크 정보를 읽는 중입니다.</p>}{query.error&&<Issue error={query.error}/>}
  {item&&<>{item.protectedReason&&<Locked reason={item.protectedReason}/>}
   <Facts items={[['서브넷',item.subnets.join(', ')||'없음'],['게이트웨이',item.gateways.join(', ')||'없음'],['내부 전용',item.internal?'예':'아니요'],['IPv6',item.ipv6?'사용':'사용 안 함'],['수동 연결',item.attachable?'허용':'허용 안 함']]}/>
   <h3>연결된 컨테이너 ({item.containers.length})</h3>
   {item.containers.length?<ul className="docker-inspector-list">{item.containers.map(entry=><li key={entry.id}><code>{entry.name||entry.id.slice(0,12)}</code><span>{entry.ipv4||'IP 없음'}</span>{(!item.protectedReason||item.name==='bridge')&&<button type="button" className="docker-small-button" onClick={()=>onDisconnect(item,entry)}>연결 끊기</button>}</li>)}</ul>:<p className="docker-help">연결된 컨테이너가 없습니다.</p>}
   <InlineJson value={item.raw} label={item.name}/>
  </>}
 </InspectorShell>;
}
