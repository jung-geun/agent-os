import {useEffect,useId,useRef,useState} from 'react';
import type {FormEvent} from 'react';
import {useIsMutating,useMutation,useQueryClient} from '@tanstack/react-query';
import {DockerHostOverview as HostOverview,DockerHostContainer as HostContainer,DockerHostInspect as ContainerDetail,DockerHostActionResult,DockerHostLogs} from '@agent-os/contracts/docker-host';
import {ApiError,api} from './api.ts';
import {dockerAuthError,dockerError,useDockerQuery,useDockerVisibility} from './docker-query.ts';
import {DockerHostResourceTable} from './docker-host-resources.tsx';
import {DockerEndpointSettings,EndpointBadge,EngineBar,HealthDot,type EngineHealth} from './docker-host-endpoints.tsx';
import {DockerPrunePanel} from './docker-host-prune.tsx';

type Port=HostContainer['ports'][number];
type Operation='start'|'stop'|'restart';
type Confirmation={target:HostContainer;action:Operation;endpointId:string;endpointName:string};
const labels:Record<Operation,string>={start:'시작',stop:'중지',restart:'재시작'};
const resourceTabs=[{id:'containers',label:'컨테이너'},{id:'images',label:'이미지'},{id:'volumes',label:'볼륨'},{id:'networks',label:'네트워크'},{id:'prune',label:'정리'},{id:'system',label:'시스템'},{id:'engines',label:'엔진 연결'}] as const;
const number=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const memory=(value:number|null|undefined)=>value==null?'측정 불가':value>=1024**3?number.format(value/1024**3)+' GiB':number.format(value/1024**2)+' MiB';
const date=(value:string|number|null)=>value==null?'없음':new Date(value).toLocaleString('ko-KR');
const portText=(port:Port)=>(port.hostPort==null?'미공개 · ':`${port.hostIp??'*'}:${port.hostPort} → `)+`${port.containerPort}/${port.protocol}`;

function QueryIssue({error,cached}:{error:unknown;cached:boolean}){
 return <div className="docker-notice is-error" role="alert"><strong>{dockerAuthError(error)?'소유자 접근 권한을 확인하세요.':'Docker 상태를 읽지 못했습니다.'}</strong><p>{dockerError(error)}</p><p>{dockerAuthError(error)?'자동 조회를 중지했습니다. 소유자로 다시 로그인한 뒤 이 화면을 다시 여세요.':cached?'아래는 마지막 조회 결과이며 현재 상태가 아닐 수 있습니다. 연결을 확인하고 새로 고침하세요.':'엔진 연결을 확인한 뒤 새로 고침하세요.'}</p></div>;
}

function ContainerActions({target,disabled,onConfirm}:{target:HostContainer;disabled:boolean;onConfirm:(target:HostContainer,action:Operation)=>void}){
 const supported=['running','created','exited'].includes(target.state);
 const reason=target.protectedReason??(!supported?'이 상태에서는 수명 주기 작업을 제공하지 않습니다.':null);
 const actions:Operation[]=target.state==='running'?['stop','restart']:['start'];
 return <div className="docker-container-actions"><div className="docker-actions">{actions.map(action=><button key={action} type="button" disabled={disabled||!!reason} title={reason??undefined} onClick={()=>onConfirm(target,action)} aria-label={`${target.name} ${labels[action]}`}>{labels[action]}</button>)}</div>{reason&&<p className="docker-protection">{reason}</p>}</div>;
}

function ConfirmAction({confirmation,busy,onClose,onSubmit}:{confirmation:Confirmation;busy:boolean;onClose:()=>void;onSubmit:(name:string)=>void}){
 const dialog=useRef<HTMLDialogElement>(null),id=useId();
 const [name,setName]=useState('');
 useEffect(()=>{const previous=document.activeElement,element=dialog.current,console=element?.closest<HTMLElement>('.docker-host');element?.showModal();return()=>{element?.close();if(previous instanceof HTMLElement&&previous.isConnected&&!previous.matches(':disabled'))previous.focus();else console?.focus();};},[]);
 function submit(event:FormEvent){event.preventDefault();if(!busy&&name===confirmation.target.name)onSubmit(name);}
 return <dialog ref={dialog} className="docker-confirm" aria-labelledby={id+'-title'} aria-describedby={id+'-description'} onCancel={event=>{event.preventDefault();if(!busy)onClose();}}>
  <form onSubmit={submit}><h2 id={id+'-title'}>컨테이너 {labels[confirmation.action]} 확인</h2><p id={id+'-description'}><strong>{confirmation.target.name}</strong>에 실제 엔진 작업을 요청합니다. {confirmation.action==='stop'?'서비스와 연결이 중단될 수 있습니다.':confirmation.action==='restart'?'서비스와 연결이 일시적으로 중단됩니다.':'컨테이너의 기존 설정으로 프로세스를 시작합니다.'}</p>
  <dl className="docker-facts"><div><dt>대상 엔진</dt><dd>{confirmation.endpointName}</dd></div><div><dt>대상 ID</dt><dd><code>{confirmation.target.id}</code></dd></div><div><dt>확인한 시작 시각</dt><dd>{date(confirmation.target.startedAt)}</dd></div></dl>
  <label htmlFor={id+'-name'}>컨테이너 이름을 정확히 입력하세요: <code>{confirmation.target.name}</code></label><input id={id+'-name'} autoFocus autoComplete="off" spellCheck={false} value={name} onChange={event=>setName(event.target.value)} disabled={busy}/>
  <p className="docker-help">대상이 변경되면 서버가 요청을 거절합니다. 응답이 불확실해도 작업을 자동 재전송하지 않습니다.</p><div className="docker-actions"><button type="button" onClick={onClose} disabled={busy}>취소</button><button type="submit" disabled={busy||name!==confirmation.target.name}>{busy?'결과 확인 중…':labels[confirmation.action]+' 요청'}</button></div></form>
 </dialog>;
}

function ContainerPanel({id,visible,disabled,onClose,onConfirm}:{id:string;visible:boolean;disabled:boolean;onClose:()=>void;onConfirm:(target:HostContainer,action:Operation)=>void}){
 const query=useDockerQuery<ContainerDetail>(['docker-host','container',id],'/api/docker/host/containers/'+id,visible,true,ContainerDetail);
 const [showLogs,setShowLogs]=useState(false),heading=useRef<HTMLHeadingElement>(null);
 const logs=useDockerQuery<DockerHostLogs>(['docker-host','logs',id],'/api/docker/host/containers/'+id+'/logs?tail=200',visible&&showLogs&&!dockerAuthError(query.error),false,DockerHostLogs);
 useEffect(()=>{heading.current?.focus();},[]);
 const item=query.data;
 return <section className="docker-detail" aria-label="컨테이너 상세" data-testid="docker-container-detail"><header><h2 ref={heading} tabIndex={-1}>{item?.name??'컨테이너 상세'}</h2><div className="docker-actions"><button type="button" disabled={!visible||dockerAuthError(query.error)} aria-disabled={query.isFetching} onClick={()=>{if(!query.isFetching)void query.refetch({cancelRefetch:false});}}>상세 새로 고침</button><button type="button" onClick={onClose}>상세 닫기</button></div></header>
  {query.isPending&&<p role="status">컨테이너 정보를 읽는 중입니다.</p>}{query.error&&<QueryIssue error={query.error} cached={!!item}/>}
  {item&&<><dl className="docker-facts"><div><dt>ID</dt><dd><code>{item.id}</code></dd></div><div><dt>이미지</dt><dd><code>{item.image}</code></dd></div><div><dt>상태 / 상태 검사</dt><dd>{item.state} · {item.status} / {item.health??'상태 검사 없음'}</dd></div><div><dt>프로젝트 / 서비스</dt><dd>{item.project??'프로젝트 없음'} / {item.service??'서비스 없음'}</dd></div><div><dt>생성 / 시작</dt><dd>{date(item.createdAt)} / {date(item.startedAt)}</dd></div><div><dt>재시작 정책</dt><dd>{item.restartPolicy||'없음'}</dd></div><div><dt>네트워크</dt><dd>{item.networkNames.join(', ')||'없음'}</dd></div><div><dt>공개 포트</dt><dd>{item.ports.map(portText).join(', ')||'없음'}</dd></div><div><dt>프로세스 수</dt><dd>{item.stats?.pids??'측정 불가'}</dd></div></dl>
  <h3>마운트</h3>{item.mounts.length?<div className="docker-table-scroll" tabIndex={0} role="region" aria-label="마운트 목록"><table className="docker-host-table"><thead><tr><th scope="col">유형</th><th scope="col">원본</th><th scope="col">대상</th><th scope="col">접근</th></tr></thead><tbody>{item.mounts.map((mount,index)=><tr key={index}><td>{mount.type}</td><td><code>{mount.source}</code></td><td><code>{mount.destination}</code></td><td>{mount.readOnly?'읽기 전용':'읽기 / 쓰기'}</td></tr>)}</tbody></table></div>:<p className="docker-help">마운트가 없습니다.</p>}
  <ContainerActions target={item} disabled={disabled||query.isError} onConfirm={onConfirm}/>
  <section className="docker-logs" aria-label="컨테이너 로그"><header><h3>최근 로그 · 최대 200줄</h3><button type="button" disabled={!visible||logs.isFetching||dockerAuthError(logs.error)||dockerAuthError(query.error)} onClick={()=>{if(showLogs)void logs.refetch({cancelRefetch:false});else setShowLogs(true);}}>{logs.isFetching?'로그 읽는 중…':showLogs?'로그 새로 고침':'로그 읽기'}</button></header><p className="docker-help">로그는 자동 조회하지 않습니다. 컨테이너가 출력한 신뢰되지 않은 텍스트입니다.</p>{logs.error&&<QueryIssue error={logs.error} cached={!!logs.data}/>} {logs.data&&<>{logs.data.truncated&&<p role="status" className="docker-help">출력 한도에 도달하여 일부 로그가 생략되었습니다.</p>}<pre tabIndex={0} aria-label={item.name+' 최근 로그'}>{logs.data.logs||'출력된 로그가 없습니다.'}</pre></>}</section>
  </>}
 </section>;
}

export function DockerHostView(){
 const visible=useDockerVisibility(),client=useQueryClient();
 const changingEngine=useIsMutating({mutationKey:['docker-endpoint-change']})>0;
 const overview=useDockerQuery<HostOverview>(['docker-host','overview'],'/api/docker/host',visible,true,HostOverview);
 const [search,setSearch]=useState(''),[project,setProject]=useState('*'),[state,setState]=useState('*'),[selected,setSelected]=useState<string|null>(null),[confirmation,setConfirmation]=useState<Confirmation|null>(null),[notice,setNotice]=useState(''),[operationError,setOperationError]=useState(''),[now,setNow]=useState(Date.now());
 const [resource,setResource]=useState<(typeof resourceTabs)[number]['id']>('containers');
 const sending=useRef(false),returnFocus=useRef<HTMLElement|null>(null);
 useEffect(()=>{if(!visible)return;setNow(Date.now());const timer=window.setInterval(()=>setNow(Date.now()),5000);return()=>clearInterval(timer);},[visible]);
 const refresh=()=>client.refetchQueries({queryKey:['docker-host'],type:'active'},{cancelRefetch:false});
 // Clear engine-specific samples, not the registry returned by the switch.
 const engineChanged=async()=>{setSelected(null);setConfirmation(null);setNotice('');setOperationError('');await client.resetQueries({queryKey:['docker-host'],predicate:query=>query.queryKey[1]!=='endpoints'});};
 const action=useMutation({
  retry:false,
  mutationFn:async(input:{confirmation:Confirmation;confirmName:string})=>DockerHostActionResult.parse(await api('/api/docker/host/containers/'+input.confirmation.target.id+'/actions',{endpointId:input.confirmation.endpointId,action:input.confirmation.action,confirmName:input.confirmName,expectedStartedAt:input.confirmation.target.startedAt})),
  onSuccess:result=>{setNotice(result.outcome==='uncertain'?'작업 결과가 불확실합니다. 자동으로 재전송하지 않았습니다. 새로 고침한 실제 상태를 확인한 뒤 판단하세요.':`서버가 작업 적용을 확인했습니다. 응답 상태: ${result.state}. 최신 엔진 상태를 다시 조회합니다.`);},
  onError:error=>{setOperationError(error instanceof ApiError&&error.status>=400&&error.status<500?dockerError(error)+' 상태를 새로 고친 뒤 다시 확인하세요.':'작업 응답을 확인하지 못했습니다. 적용 여부는 불확실하며 자동 재전송하지 않았습니다. 상태를 새로 고친 뒤 확인하세요.');},
  onSettled:async()=>{await client.invalidateQueries({queryKey:['docker-host'],refetchType:'active'},{cancelRefetch:true});sending.current=false;},
 });
 useEffect(()=>{if(!action.isPending&&(action.isSuccess||action.isError))setConfirmation(null);},[action.isPending,action.isSuccess,action.isError]);
 const data=overview.data,stale=!!data&&(overview.isError||now-overview.dataUpdatedAt>15000),blocked=action.isPending||changingEngine||overview.isError||stale||!visible;
 const health:EngineHealth=changingEngine||overview.isPending?'connecting':overview.isError?'error':stale?'stale':'running';
 const containers=resource==='containers'?data?.containers:undefined;
 const projects=[...new Set(containers?.map(item=>item.project).filter((value):value is string=>value!==null))].sort();
 const states=[...new Set(containers?.map(item=>item.state))].sort();
 const needle=search.toLocaleLowerCase();
 const filtered=containers?.filter(item=>(project==='*'||(project==='-'?item.project===null:item.project===project))&&(state==='*'||item.state===state)&&(!needle||[item.name,item.id,item.image,item.project,item.service].some(value=>value?.toLocaleLowerCase().includes(needle))))??[];
 function confirm(target:HostContainer,operation:Operation){if(blocked||target.protectedReason||!data)return;action.reset();setOperationError('');setNotice('');setConfirmation({target,action:operation,endpointId:data.endpoint.id,endpointName:data.endpoint.name});}
 function closeDetail(){setSelected(null);if(returnFocus.current?.isConnected)returnFocus.current.focus();}
 return <div className="docker-host" data-testid="docker-host-console" tabIndex={-1}>
  <EngineBar visible={visible&&!dockerAuthError(overview.error)} busy={action.isPending||changingEngine} health={health} current={data?.endpoint??null} onChanged={engineChanged} onManage={()=>setResource('engines')}/>
  <nav className="docker-host-nav" aria-label="Docker 호스트 보기">{resourceTabs.map(tab=><button key={tab.id} type="button" aria-pressed={resource===tab.id} onClick={()=>setResource(tab.id)}>{tab.label}{data&&tab.id!=='system'&&tab.id!=='prune'&&tab.id!=='engines'&&<span>{tab.id==='containers'?data.containers.length:data.resources[tab.id]?.length??'조회 불가'}</span>}</button>)}</nav>
  <div className="docker-host-content">
  <header className="docker-header"><div><h2>{resource==='system'?'시스템 개요':resource==='engines'?'Docker 엔진 연결':resourceTabs.find(tab=>tab.id===resource)?.label}</h2>{resource==='containers'&&<p>다른 프로젝트의 컨테이너도 표시합니다. 시작·중지·재시작은 대상을 확인한 뒤 실행합니다.</p>}</div><button type="button" disabled={!visible||action.isPending||changingEngine||dockerAuthError(overview.error)} aria-disabled={overview.isFetching} onClick={()=>{if(!overview.isFetching)void refresh();}}>{overview.isFetching?'새로 고치는 중…':'새로 고침'}</button></header>
  {overview.error&&resource!=='engines'&&<QueryIssue error={overview.error} cached={!!data}/>}{overview.isPending&&resource!=='engines'&&<p role="status" className="docker-empty">Docker 엔진과 컨테이너 표본을 읽는 중입니다.</p>}
  {resource==='system'&&<>
   {data&&<dl className="docker-summary docker-host-summary">
    <div><dt>엔진 / 연결</dt><dd>{data.endpoint.name} <EndpointBadge endpoint={data.endpoint}/></dd><dd>Docker {data.version} · {data.context??`${data.os} / ${data.architecture}`}</dd><dd className="docker-disk-detail">{stale?'현재 상태 확인 필요':'최근 조회 성공'}{data.context?` · ${data.os} / ${data.architecture}`:''}</dd></div>
    <div><dt>엔진에 할당된 리소스</dt><dd>{data.cpus} CPU · {memory(data.memoryBytes)} RAM</dd><dd className="docker-disk-detail">{data.endpoint.isDefault?'Docker 엔진 메모리 한도입니다. Mac 전체 RAM이나 실제 사용량이 아닙니다.':'외부 엔진 호스트가 보고한 값입니다. 이 Mac의 리소스가 아닙니다.'}</dd></div>
    <div><dt>Docker 데이터 공간</dt>{data.disk.availability==='not-local'?<><dd className="is-warning">측정 불가 · 외부 엔진</dd><dd className="docker-disk-detail">외부 엔진의 저장 공간은 추정하지 않으며 이 Mac의 디스크로 표시하지 않습니다.</dd></>:<><dd className={data.disk.ready?'':'is-warning'}>{memory(data.disk.freeBytes)} 가용 · 예약 {memory(data.disk.reserveBytes)}</dd><dd className="docker-disk-detail">VM 데이터 {memory(data.disk.vmBytes)} · Mac 볼륨 즉시 여유 {memory(data.disk.hostBytes)} 중 작은 값 · {data.disk.ready?'생성 여유 충족':'pull·build·생성 차단'}</dd></>}</div>
   </dl>}
   <p className="docker-help">다른 엔진을 연결하거나 바꾸려면 <button type="button" className="docker-link-button" onClick={()=>setResource('engines')}>엔진 연결</button> 화면을 사용하세요.</p>
  </>}
  {resource==='engines'&&<DockerEndpointSettings visible={visible&&!dockerAuthError(overview.error)} busy={action.isPending||changingEngine} onChanged={engineChanged}/>}
  {data&&resource==='containers'&&<>
  <div className="docker-filters"><label>컨테이너 검색<input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="이름, 이미지, ID, 서비스"/></label><label>프로젝트<select value={project} onChange={event=>setProject(event.target.value)}><option value="*">모든 프로젝트</option><option value="-">프로젝트 없음</option>{projects.map(value=><option key={value} value={value}>{value}</option>)}</select></label><label>상태<select value={state} onChange={event=>setState(event.target.value)}><option value="*">모든 상태</option>{states.map(value=><option key={value} value={value}>{value}</option>)}</select></label></div>
  <p className="docker-help">{filtered.length} / {data.containers.length}개 · CPU 100%는 엔진의 논리 코어 1개 기준입니다. RAM은 컨테이너 사용량 / 한도이며, 누락된 측정은 0으로 표시하지 않습니다.</p>
  {!filtered.length?<p className="docker-empty">{data.containers.length?'조건에 맞는 컨테이너가 없습니다. 검색이나 필터를 변경하세요.':'이 엔진에 컨테이너가 없습니다.'}</p>:<div className="docker-table-scroll" tabIndex={0} role="region" aria-label="호스트 컨테이너 목록"><table className="docker-host-table"><thead><tr><th scope="col">컨테이너 / 이미지</th><th scope="col">상태 / 검사</th><th scope="col">프로젝트 / 서비스</th><th scope="col">CPU / RAM</th><th scope="col">포트</th><th scope="col">작업</th></tr></thead><tbody>{filtered.map(item=><tr key={item.id} data-selected={selected===item.id}><td><button type="button" className="docker-name" aria-expanded={selected===item.id} onClick={event=>{returnFocus.current=event.currentTarget;setSelected(item.id);}}>{item.name}</button><code className="docker-cell-secondary">{item.image}</code></td><td className="nowrap"><span className={'docker-state is-'+item.state}>{item.state}</span><span className="docker-cell-secondary">{item.status}</span><span className="docker-cell-secondary">{item.health??'상태 검사 없음'}</span></td><td>{item.project??'프로젝트 없음'}<span className="docker-cell-secondary">{item.service??'서비스 없음'}</span></td><td className="docker-numeric">{item.stats?.cpuPercent==null?'측정 불가':number.format(item.stats.cpuPercent)+'%'}<span className="docker-cell-secondary">{memory(item.stats?.memoryBytes)} / {memory(item.stats?.memoryLimitBytes)}</span></td><td className="nowrap">{item.ports.length?item.ports.map((port,index)=><code key={index} className="docker-cell-secondary">{portText(port)}</code>):'없음'}</td><td><ContainerActions target={item} disabled={blocked} onConfirm={confirm}/></td></tr>)}</tbody></table></div>}
  </>}
  {data&&resource==='prune'&&<DockerPrunePanel endpoint={data.endpoint} blocked={blocked} onApplied={()=>void refresh()}/>}
  {data&&(resource==='images'||resource==='volumes'||resource==='networks')&&<DockerHostResourceTable key={resource} kind={resource} resources={data.resources}/>}
  {notice&&<p className="docker-notice is-information" role="status">{notice}</p>}{operationError&&<p className="docker-notice is-error" role="alert">{operationError}</p>}
  {resource==='containers'&&selected&&<ContainerPanel key={selected} id={selected} visible={visible&&!dockerAuthError(overview.error)} disabled={blocked} onClose={closeDetail} onConfirm={confirm}/>}
  {confirmation&&<ConfirmAction confirmation={confirmation} busy={action.isPending} onClose={()=>setConfirmation(null)} onSubmit={name=>{if(sending.current||blocked)return;sending.current=true;action.mutate({confirmation,confirmName:name});}}/>}
  </div>
  {data&&<footer className={'docker-sample docker-host-status'+(stale?' is-warning':'')}><span className="docker-host-status-engine"><strong>{data.endpoint.name}</strong> <EndpointBadge endpoint={data.endpoint}/> <HealthDot health={health}/></span><span>{stale?'지난 표본 · 현재 상태 확인 필요':'최근 표본'} {date(data.sampledAt)} · {visible?'5초 간격 조회':'자동 조회 중지'}</span></footer>}
 </div>;
}
