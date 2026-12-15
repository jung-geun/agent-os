import {useCallback,useEffect,useState} from 'react';
import type {MouseEvent as ReactMouseEvent,ReactNode} from 'react';
import {useIsMutating,useQueryClient} from '@tanstack/react-query';
import {DockerHostOverview as HostOverview,DockerHostActionResult,DockerJob,DockerManageResult,type DockerHostContainer as HostContainer,type DockerHostImage,type DockerHostNetwork,type DockerHostVolume,type DockerHostAction} from '@agent-os/contracts/docker-host';
import {api} from './api.ts';
import {dockerAuthError,dockerError,useDockerQuery,useDockerVisibility} from './docker-query.ts';
import {DockerEndpointSettings,EndpointBadge,EngineBar,HealthDot,type EngineHealth} from './docker-host-endpoints.tsx';
import {DockerPrunePanel} from './docker-host-prune.tsx';
import {ConfirmSheet,ContainerSheet,ContextMenu,FieldSheet,Icon,IconButton,JobTray,NetworkSheet,Sheet,errorText,type ConfirmSpec,type MenuItem} from './docker-host-dialogs.tsx';
import {ContainerInspector,ImageInspector,NetworkInspector,VolumeInspector,date,portText,size} from './docker-host-inspector.tsx';
import './docker-host-mac.css';

/*
 * Host engine console laid out like a macOS app: a toolbar (engine popup, +, search, refresh), a sidebar of sections with counts,
 * a selectable table in the middle and an inspector on the right. Rows carry small icon buttons and a context menu; destructive
 * actions confirm with the target's name (volumes and forced removals by typing it). The server re-checks everything.
 */
type Section='containers'|'images'|'volumes'|'networks'|'prune'|'system'|'engines';
type Kind='container'|'image'|'volume'|'network';
type Selection={kind:Kind;id:string}|null;
type SheetState={kind:'confirm';spec:ConfirmSpec}|{kind:'container';image?:string}|{kind:'pull';reference?:string}|{kind:'volume'}|{kind:'network'}|{kind:'tag';image:DockerHostImage}|{kind:'rename';container:HostContainer}|{kind:'connect';network:{id:string;name:string}};
const sections:{id:Section;label:string;group:'resources'|'manage'}[]=[{id:'containers',label:'컨테이너',group:'resources'},{id:'images',label:'이미지',group:'resources'},{id:'volumes',label:'볼륨',group:'resources'},{id:'networks',label:'네트워크',group:'resources'},{id:'prune',label:'정리',group:'manage'},{id:'system',label:'시스템',group:'manage'},{id:'engines',label:'엔진 연결',group:'manage'}];
const creates:Partial<Record<Section,string>>={containers:'새 컨테이너',images:'새 이미지 받기',volumes:'새 볼륨',networks:'새 네트워크'};
const actionLabels:Record<DockerHostAction,string>={start:'시작',stop:'중지',restart:'재시작',pause:'일시정지',unpause:'재개',kill:'강제 종료'};
const number=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const matches=(needle:string,...values:(string|null|undefined)[])=>!needle||values.some(value=>value?.toLocaleLowerCase().includes(needle));

function QueryIssue({error,cached}:{error:unknown;cached:boolean}){
 return <div className="docker-notice is-error" role="alert"><strong>{dockerAuthError(error)?'소유자 접근 권한을 확인하세요.':'Docker 상태를 읽지 못했습니다.'}</strong><p>{dockerError(error)}</p><p>{dockerAuthError(error)?'자동 조회를 중지했습니다. 소유자로 다시 로그인한 뒤 이 화면을 다시 여세요.':cached?'아래는 마지막 조회 결과이며 현재 상태가 아닐 수 있습니다. 연결을 확인하고 새로 고침하세요.':'엔진 연결을 확인한 뒤 새로 고침하세요.'}</p></div>;
}
function RowButtons({label,items,onMenu,children}:{label:string;items:(MenuItem|'separator')[];onMenu:(event:ReactMouseEvent,label:string,items:(MenuItem|'separator')[])=>void;children?:ReactNode}){
 return <div className="docker-row-actions">{children}<IconButton icon="more" label={label+' 작업 메뉴'} onClick={event=>onMenu(event,label+' 작업',items)}/></div>;
}
function LockMark({reason}:{reason:string|null}){return reason?<span className="docker-lock" title={'보호됨: '+reason} aria-label={'보호됨: '+reason} role="img"><Icon name="lock"/></span>:null;}

export function DockerHostView(){
 const visible=useDockerVisibility(),client=useQueryClient();
 const changingEngine=useIsMutating({mutationKey:['docker-endpoint-change']})>0;
 const overview=useDockerQuery<HostOverview>(['docker-host','overview'],'/api/docker/host',visible,true,HostOverview);
 const [section,setSection]=useState<Section>('containers'),[selection,setSelection]=useState<Selection>(null),[search,setSearch]=useState(''),[project,setProject]=useState('*'),[state,setState]=useState('*');
 const [sheet,setSheet]=useState<SheetState|null>(null),[menu,setMenu]=useState<{x:number;y:number;label:string;items:(MenuItem|'separator')[]}|null>(null);
 const [notice,setNotice]=useState(''),[problem,setProblem]=useState(''),[now,setNow]=useState(Date.now()),[pending,setPending]=useState(false);
 useEffect(()=>{if(!visible)return;setNow(Date.now());const timer=window.setInterval(()=>setNow(Date.now()),5000);return()=>clearInterval(timer);},[visible]);
 const refresh=()=>client.refetchQueries({queryKey:['docker-host'],type:'active'},{cancelRefetch:false});
 const changed=useCallback(()=>{void client.invalidateQueries({queryKey:['docker-host'],refetchType:'active'});},[client]);
 const engineChanged=async()=>{setSelection(null);setSheet(null);setMenu(null);setNotice('');setProblem('');await client.resetQueries({queryKey:['docker-host'],predicate:query=>query.queryKey[1]!=='endpoints'});};
 const data=overview.data,stale=!!data&&(overview.isError||now-overview.dataUpdatedAt>15000),blocked=pending||changingEngine||overview.isError||stale||!visible;
 const health:EngineHealth=changingEngine||overview.isPending?'connecting':overview.isError?'error':stale?'stale':'running';
 const endpointId=data?.endpoint.id??'local',needle=search.trim().toLocaleLowerCase();
 const closeSheet=()=>setSheet(null),done=(message:string)=>{setSheet(null);setProblem('');setNotice(message);changed();};
 const jobStarted=(job:DockerJob)=>{setSheet(null);setProblem('');setNotice(`작업을 시작했습니다: ${job.target}. 진행 상황은 왼쪽 ‘작업’에 표시됩니다.`);void client.invalidateQueries({queryKey:['docker-host','jobs']});};
 const go=(next:Section)=>{setSection(next);setSelection(null);setMenu(null);setSearch('');};
 useEffect(()=>{setNotice('');setProblem('');},[section]);
 const openMenu=(event:ReactMouseEvent,label:string,items:(MenuItem|'separator')[])=>{event.preventDefault();const rect=(event.currentTarget as HTMLElement).getBoundingClientRect();setMenu({x:event.type==='contextmenu'?event.clientX:rect.right-220,y:event.type==='contextmenu'?event.clientY:rect.bottom+4,label,items});};

 // ---- actions ----
 async function lifecycle(target:HostContainer,action:DockerHostAction){
  const result=DockerHostActionResult.parse(await api(`/api/docker/host/containers/${target.id}/actions`,{endpointId,action,confirmName:target.name,expectedStartedAt:target.startedAt}));
  return result.outcome==='uncertain'?'작업 결과가 불확실합니다. 자동으로 다시 보내지 않았습니다. 새로 고친 상태를 확인하세요.':`${target.name}: ${actionLabels[action]} 완료 (상태 ${result.state}).`;
 }
 function runLifecycle(target:HostContainer,action:DockerHostAction){
  if(blocked||target.protectedReason)return;
  if(action==='start'||action==='unpause'){setPending(true);setProblem('');void lifecycle(target,action).then(done,error=>setProblem(errorText(error))).finally(()=>setPending(false));return;}
  setSheet({kind:'confirm',spec:{title:`컨테이너 ${actionLabels[action]}`,confirmLabel:actionLabels[action],danger:action==='kill',
   description:<p><strong>{target.name}</strong>{action==='stop'?' 컨테이너를 중지합니다(10초 뒤 강제 종료). 서비스와 연결이 끊깁니다.':action==='restart'?' 컨테이너를 재시작합니다. 서비스가 잠시 끊깁니다.':action==='pause'?' 컨테이너의 모든 프로세스를 일시정지합니다.':' 컨테이너를 즉시 강제 종료(SIGKILL)합니다. 저장하지 않은 데이터가 사라질 수 있습니다.'}</p>,
   facts:[['대상 엔진',data?.endpoint.name??''],['컨테이너 ID',<code key="i">{target.id.slice(0,12)}</code>]],run:()=>lifecycle(target,action)}});
 }
 function removeContainer(target:HostContainer){
  const running=['running','paused','restarting'].includes(target.state);
  setSheet({kind:'confirm',spec:{title:'컨테이너 삭제',confirmLabel:'삭제',danger:true,typeName:target.name,
   description:<p><strong>{target.name}</strong> 컨테이너를 지웁니다. 되돌릴 수 없습니다.{running?' 실행 중이므로 강제 삭제를 선택해야 합니다.':''}</p>,
   facts:[['대상 엔진',data?.endpoint.name??''],['이미지',<code key="i">{target.image}</code>]],
   options:[{id:'force',label:'강제 삭제',hint:'실행 중이어도 멈추고 지웁니다. 이름을 입력해야 합니다.',typeToConfirm:true},{id:'volumes',label:'익명 볼륨도 함께 삭제',hint:'이름 있는 볼륨은 남습니다.'}],
   run:async options=>DockerManageResult.parse(await api(`/api/docker/host/containers/${target.id}/remove`,{endpointId,confirmName:target.name,force:!!options.force,volumes:!!options.volumes})).message}});
 }
 function recreate(target:HostContainer){
  setSheet({kind:'confirm',spec:{title:'컨테이너 갱신',confirmLabel:'갱신',
   description:<p><strong>{target.name}</strong>의 이미지 <code>{target.image}</code>를 다시 받아, 같은 설정(환경 변수·포트·마운트·네트워크·재시작 정책)으로 새로 만듭니다. 중지 → 새로 만들기 → 시작 순서이며, 중간에 실패하면 원래 컨테이너로 되돌립니다. 익명 볼륨 데이터는 새 컨테이너로 이어집니다.</p>,
   facts:[['대상 엔진',data?.endpoint.name??''],['현재 상태',target.status]],
   options:[{id:'skipPull',label:'이미지를 다시 받지 않음',hint:'이미 받아 둔 같은 태그 이미지로 다시 만듭니다.'},{id:'always',label:'이미지가 같아도 다시 만들기'}],
   run:async options=>{const job=DockerJob.parse(await api(`/api/docker/host/containers/${target.id}/recreate`,{endpointId,confirmName:target.name,pull:!options.skipPull,recreateIfUnchanged:!!options.always}));jobStarted(job);return '갱신 작업을 시작했습니다.';}}});
 }
 const pullJob=async(reference:string)=>{const job=DockerJob.parse(await api('/api/docker/host/images/pull',{endpointId,reference}));jobStarted(job);return '';};
 function removeImage(image:DockerHostImage,reference:string|null){
  const name=reference??image.tags[0]??image.id.slice(7,19),confirmName=reference??image.id;
  setSheet({kind:'confirm',spec:{title:reference?'이미지 태그 제거':'이미지 삭제',confirmLabel:reference?'태그 제거':'삭제',danger:true,typeName:confirmName,
   description:<p><strong>{name}</strong>{reference&&image.tags.length>1?' 태그만 떼어 냅니다. 이미지는 다른 태그로 남습니다.':' 이미지를 지웁니다.'}{image.containerNames.length?` 사용 중인 컨테이너: ${image.containerNames.join(', ')}. 컨테이너를 먼저 지우거나 강제 삭제가 필요합니다.`:''}</p>,
   facts:[['대상 엔진',data?.endpoint.name??''],['이미지 ID',<code key="i">{image.id.slice(7,19)}</code>],['크기',size(image.sizeBytes)]],
   options:[{id:'force',label:'강제 삭제',hint:'중지된 컨테이너가 쓰거나 태그가 여러 개여도 지웁니다. 실행 중인 컨테이너가 쓰면 엔진이 거절합니다. 확인을 위해 이름을 입력해야 합니다.',typeToConfirm:true}],
   run:async options=>DockerManageResult.parse(await api(`/api/docker/host/images/${image.id}/remove`,{endpointId,reference,force:!!options.force,confirmName})).message}});
 }
 function removeVolume(volume:DockerHostVolume){
  setSheet({kind:'confirm',spec:{title:'볼륨 삭제',confirmLabel:'영구 삭제',danger:true,typeName:volume.name,typeAlways:true,
   description:<p><strong>{volume.name}</strong> 볼륨과 그 안의 데이터를 영구히 지웁니다. 되돌릴 수 없습니다.{volume.containerNames.length?` 마운트한 컨테이너(${volume.containerNames.join(', ')})가 있으면 서버가 거절합니다.`:''}</p>,
   facts:[['대상 엔진',data?.endpoint.name??''],['드라이버',volume.driver],['크기',size(volume.sizeBytes)]],
   run:async()=>DockerManageResult.parse(await api(`/api/docker/host/volumes/${encodeURIComponent(volume.name)}/remove`,{endpointId,confirmName:volume.name})).message}});
 }
 function removeNetwork(network:{id:string;name:string;containerNames?:string[]}){
  setSheet({kind:'confirm',spec:{title:'네트워크 삭제',confirmLabel:'삭제',danger:true,
   description:<p><strong>{network.name}</strong> 네트워크를 지웁니다.{network.containerNames?.length?` 연결된 컨테이너(${network.containerNames.join(', ')})가 있으면 먼저 끊어야 합니다.`:''}</p>,facts:[['대상 엔진',data?.endpoint.name??'']],
   run:async()=>DockerManageResult.parse(await api(`/api/docker/host/networks/${network.id}/remove`,{endpointId,confirmName:network.name})).message}});
 }
 function disconnect(network:{id:string;name:string},container:{id:string;name:string}){
  setSheet({kind:'confirm',spec:{title:'네트워크 연결 끊기',confirmLabel:'연결 끊기',description:<p><strong>{container.name}</strong>을(를) <strong>{network.name}</strong>에서 끊습니다. 이 네트워크로 통신하던 연결이 끊깁니다.</p>,
   options:[{id:'force',label:'강제로 끊기'}],run:async options=>DockerManageResult.parse(await api(`/api/docker/host/networks/${network.id}/disconnect`,{endpointId,containerId:container.id,force:!!options.force})).message}});
 }

 // ---- menus and row buttons ----
 const lockedTitle=(reason:string|null)=>reason?'보호됨: '+reason:undefined;
 function containerMenu(item:HostContainer):(MenuItem|'separator')[]{
  const locked=!!item.protectedReason||blocked,running=item.state==='running',paused=item.state==='paused',title=lockedTitle(item.protectedReason);
  return [{label:'정보 보기',icon:'search',onSelect:()=>setSelection({kind:'container',id:item.id})},'separator',
   {label:'시작',icon:'play',disabled:locked||!['created','exited'].includes(item.state),title,onSelect:()=>runLifecycle(item,'start')},{label:'중지',icon:'stop',disabled:locked||!running,title,onSelect:()=>runLifecycle(item,'stop')},
   {label:'재시작',icon:'restart',disabled:locked||!running,title,onSelect:()=>runLifecycle(item,'restart')},{label:paused?'재개':'일시정지',icon:paused?'play':'pause',disabled:locked||!(running||paused),title,onSelect:()=>runLifecycle(item,paused?'unpause':'pause')},
   {label:'강제 종료 (kill)',icon:'kill',disabled:locked||!running,title,onSelect:()=>runLifecycle(item,'kill')},'separator',
   {label:'이름 변경…',icon:'tag',disabled:locked,title,onSelect:()=>setSheet({kind:'rename',container:item})},{label:'갱신 (이미지 다시 받아 재생성)…',icon:'update',disabled:locked,title,onSelect:()=>recreate(item)},'separator',
   {label:'삭제…',icon:'trash',danger:true,disabled:locked,title,onSelect:()=>removeContainer(item)}];
 }
 function imageMenu(item:DockerHostImage):(MenuItem|'separator')[]{
  const locked=!!item.protectedReason||blocked,title=lockedTitle(item.protectedReason);
  return [{label:'정보 보기',icon:'search',onSelect:()=>setSelection({kind:'image',id:item.id})},{label:'이 이미지로 컨테이너 만들기…',icon:'plus',disabled:blocked||!item.tags.length,onSelect:()=>setSheet({kind:'container',image:item.tags[0]})},'separator',
   ...item.tags.map(tag=>({label:`${tag} 다시 받기`,icon:'download',disabled:locked,title,onSelect:()=>{setPending(true);void pullJob(tag).catch(error=>setProblem(errorText(error))).finally(()=>setPending(false));}})),
   {label:'태그 추가…',icon:'tag',disabled:blocked,onSelect:()=>setSheet({kind:'tag',image:item})},'separator',
   ...(item.tags.length>1?item.tags.map(tag=>({label:`${tag} 태그 제거…`,icon:'trash',danger:true,disabled:locked,title,onSelect:()=>removeImage(item,tag)})):[]),
   {label:'이미지 삭제…',icon:'trash',danger:true,disabled:locked,title,onSelect:()=>removeImage(item,null)}];
 }
 const volumeMenu=(item:DockerHostVolume):(MenuItem|'separator')[]=>[{label:'정보 보기',icon:'search',onSelect:()=>setSelection({kind:'volume',id:item.name})},'separator',{label:'볼륨 삭제…',icon:'trash',danger:true,disabled:!!item.protectedReason||blocked,title:lockedTitle(item.protectedReason),onSelect:()=>removeVolume(item)}];
 const networkMenu=(item:DockerHostNetwork):(MenuItem|'separator')[]=>[{label:'정보 보기',icon:'search',onSelect:()=>setSelection({kind:'network',id:item.id})},{label:'컨테이너 연결…',icon:'plus',disabled:blocked||(!!item.protectedReason&&item.name!=='bridge'),title:lockedTitle(item.protectedReason),onSelect:()=>setSheet({kind:'connect',network:item})},'separator',
  {label:'네트워크 삭제…',icon:'trash',danger:true,disabled:!!item.protectedReason||blocked,title:lockedTitle(item.protectedReason),onSelect:()=>removeNetwork(item)}];
 function containerButtons(item:HostContainer){
  const locked=!!item.protectedReason||blocked,title=item.protectedReason?'보호됨: '+item.protectedReason:undefined,running=item.state==='running',paused=item.state==='paused';
  return <RowButtons onMenu={openMenu} label={item.name} items={containerMenu(item)}>
   {running?<IconButton icon="stop" label={item.name+' 중지'} title={title} disabled={locked} onClick={()=>runLifecycle(item,'stop')}/>:paused?<IconButton icon="play" label={item.name+' 재개'} title={title} disabled={locked} onClick={()=>runLifecycle(item,'unpause')}/>:<IconButton icon="play" label={item.name+' 시작'} title={title} disabled={locked||!['created','exited'].includes(item.state)} onClick={()=>runLifecycle(item,'start')}/>}
   <IconButton icon="restart" label={item.name+' 재시작'} title={title} disabled={locked||!running} onClick={()=>runLifecycle(item,'restart')}/>
   <IconButton icon="trash" danger label={item.name+' 삭제'} title={title} disabled={locked} onClick={()=>removeContainer(item)}/>
  </RowButtons>;
 }
 const rowProps=(kind:Kind,id:string,label:string,items:(MenuItem|'separator')[])=>({tabIndex:0,'aria-selected':selection?.kind===kind&&selection.id===id,'data-selected':selection?.kind===kind&&selection.id===id,
  onClick:()=>setSelection({kind,id}),onKeyDown:(event:React.KeyboardEvent)=>{if(event.target!==event.currentTarget)return;if(event.key==='Enter'||event.key===' '){event.preventDefault();setSelection({kind,id});}else if(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10')){event.preventDefault();const rect=event.currentTarget.getBoundingClientRect();setMenu({x:rect.left+24,y:rect.bottom,label:label+' 작업',items});}},
  onContextMenu:(event:ReactMouseEvent)=>{setSelection({kind,id});openMenu(event,label+' 작업',items);}});

 // ---- content ----
 const containers=data?.containers??[],resources=data?.resources;
 const projects=[...new Set(containers.map(item=>item.project).filter((value):value is string=>value!==null))].sort(),states=[...new Set(containers.map(item=>item.state))].sort();
 const filteredContainers=containers.filter(item=>(project==='*'||(project==='-'?item.project===null:item.project===project))&&(state==='*'||item.state===state)&&matches(needle,item.name,item.id,item.image,item.project,item.service));
 const images=resources?.images?.filter(item=>matches(needle,item.id,...item.tags,...item.digests,...item.containerNames));
 const volumes=resources?.volumes?.filter(item=>matches(needle,item.name,item.driver,...item.containerNames));
 const networks=resources?.networks?.filter(item=>matches(needle,item.id,item.name,item.driver,...item.subnets,...item.containerNames));
 const count=(id:Section)=>!data?null:id==='containers'?data.containers.length:id==='images'||id==='volumes'||id==='networks'?data.resources[id]?.length??'?':null;
 const label=sections.find(entry=>entry.id===section)!.label;
 const unavailable=(what:string)=><div className="docker-notice is-error" role="alert"><strong>{what} 목록을 읽지 못했습니다.</strong><p>조회 실패나 지원되지 않는 엔진 응답은 빈 목록으로 표시하지 않습니다. 엔진 연결을 확인하고 새로 고침하세요.</p></div>;
 const empty=(total:number,what:string)=><p className="docker-empty">{total?`조건에 맞는 ${what}가 없습니다. 검색어를 바꾸세요.`:`이 엔진에 ${what}가 없습니다.`}</p>;
 const inspector=selection&&data&&(section==='containers'||section==='images'||section==='volumes'||section==='networks');
 const inspectorVisible=visible&&!dockerAuthError(overview.error);

 return <div className={'docker-host docker-mac'+(inspector?' has-inspector':'')} data-testid="docker-host-console" tabIndex={-1}>
  <header className="docker-toolbar">
   <EngineBar visible={inspectorVisible} busy={pending||changingEngine} health={health} current={data?.endpoint??null} onChanged={engineChanged} onManage={()=>go('engines')}/>
   <div className="docker-toolbar-main">
    <div className="docker-toolbar-title"><h2>{section==='system'?'시스템 개요':section==='engines'?'Docker 엔진 연결':label}</h2>{count(section)!==null&&<span className="docker-badge">{count(section)}</span>}</div>
    <div className="docker-toolbar-tools">
     {creates[section]&&<IconButton icon="plus" label={creates[section]!} disabled={blocked||!data} onClick={()=>setSheet(section==='containers'?{kind:'container'}:section==='images'?{kind:'pull'}:section==='volumes'?{kind:'volume'}:{kind:'network'})}/>}
     {(section==='containers'||section==='images'||section==='volumes'||section==='networks')&&<label className="docker-search"><Icon name="search"/><span className="visually-hidden">{label} 검색</span><input type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="검색"/></label>}
     <IconButton icon="refresh" label={overview.isFetching?'새로 고치는 중':'새로 고침'} disabled={!visible||changingEngine||dockerAuthError(overview.error)} onClick={()=>{if(!overview.isFetching)void refresh();}}/>
    </div>
   </div>
  </header>
  <nav className="docker-sidebar docker-host-nav" aria-label="Docker 호스트 보기">
   {(['resources','manage'] as const).map(group=><div key={group} className="docker-sidebar-group"><p aria-hidden="true">{group==='resources'?'리소스':'관리'}</p>
    {sections.filter(entry=>entry.group===group).map(entry=><button key={entry.id} type="button" aria-pressed={section===entry.id} onClick={()=>go(entry.id)}>{entry.label}{count(entry.id)!==null&&<span>{count(entry.id)}</span>}</button>)}</div>)}
   <JobTray visible={inspectorVisible} onFinished={changed}/>
  </nav>
  <main className="docker-main docker-host-content">
   {overview.error&&section!=='engines'&&<QueryIssue error={overview.error} cached={!!data}/>}{overview.isPending&&section!=='engines'&&<p role="status" className="docker-empty">Docker 엔진과 컨테이너 표본을 읽는 중입니다.</p>}
   {notice&&<p className="docker-notice is-information" role="status">{notice}<button type="button" className="docker-link-button" onClick={()=>setNotice('')}>닫기</button></p>}{problem&&<p className="docker-notice is-error" role="alert">{problem}</p>}
   {section==='system'&&data&&<>
    <dl className="docker-summary docker-host-summary">
     <div><dt>엔진 / 연결</dt><dd>{data.endpoint.name} <EndpointBadge endpoint={data.endpoint}/></dd><dd>Docker {data.version} · {data.context??`${data.os} / ${data.architecture}`}</dd><dd className="docker-disk-detail">{stale?'현재 상태 확인 필요':'최근 조회 성공'}{data.context?` · ${data.os} / ${data.architecture}`:''}</dd></div>
     <div><dt>엔진에 할당된 리소스</dt><dd>{data.cpus} CPU · {size(data.memoryBytes)} RAM</dd><dd className="docker-disk-detail">{data.endpoint.isDefault?'Docker 엔진 메모리 한도입니다. Mac 전체 RAM이나 실제 사용량이 아닙니다.':'외부 엔진 호스트가 보고한 값입니다. 이 Mac의 리소스가 아닙니다.'}</dd></div>
     <div><dt>Docker 데이터 공간</dt>{data.disk.availability==='not-local'?<><dd className="is-warning">측정 불가 · 외부 엔진</dd><dd className="docker-disk-detail">외부 엔진의 저장 공간은 추정하지 않으며 이 Mac의 디스크로 표시하지 않습니다.</dd></>:<><dd className={data.disk.ready?'':'is-warning'}>{size(data.disk.freeBytes)} 가용 · 예약 {size(data.disk.reserveBytes)}</dd><dd className="docker-disk-detail">VM 데이터 {size(data.disk.vmBytes)} · Mac 볼륨 즉시 여유 {size(data.disk.hostBytes)} 중 작은 값 · {data.disk.ready?'생성 여유 충족':'pull·build·생성 차단'}</dd></>}</div>
    </dl>
    <p className="docker-help">보호 규칙: AgentOS·OpenShell 객체(agent-os 이름·라벨, Compose 프로젝트 agent-os, AgentOS가 기록한 이미지, 격리 tenant 객체)와 Docker 기본 네트워크(bridge·host·none)는 이 화면에서 지우거나 갱신할 수 없습니다. 다른 엔진은 <button type="button" className="docker-link-button" onClick={()=>go('engines')}>엔진 연결</button>에서 바꿉니다.</p>
   </>}
   {section==='engines'&&<DockerEndpointSettings visible={inspectorVisible} busy={pending||changingEngine} onChanged={engineChanged}/>}
   {section==='prune'&&data&&<DockerPrunePanel endpoint={data.endpoint} blocked={blocked} onApplied={()=>void refresh()}/>}
   {section==='containers'&&data&&<>
    <div className="docker-filterbar"><label>프로젝트<select value={project} onChange={event=>setProject(event.target.value)}><option value="*">모든 프로젝트</option><option value="-">프로젝트 없음</option>{projects.map(value=><option key={value} value={value}>{value}</option>)}</select></label><label>상태<select value={state} onChange={event=>setState(event.target.value)}><option value="*">모든 상태</option>{states.map(value=><option key={value} value={value}>{value}</option>)}</select></label><span className="docker-help">{filteredContainers.length} / {containers.length}개 · CPU 100% = 코어 1개</span></div>
    {!filteredContainers.length?empty(containers.length,'컨테이너'):<div className="docker-table-scroll docker-mac-scroll" role="region" aria-label="호스트 컨테이너 목록"><table className="docker-mac-table"><thead><tr><th scope="col">이름 / 이미지</th><th scope="col">상태</th><th scope="col">프로젝트</th><th scope="col">CPU / RAM</th><th scope="col">포트</th><th scope="col"><span className="visually-hidden">작업</span></th></tr></thead>
     <tbody>{filteredContainers.map(item=><tr key={item.id} {...rowProps('container',item.id,item.name,containerMenu(item))}>
      <td data-label="이름"><span className="docker-name-cell"><span className={'docker-dot is-'+item.state} aria-hidden="true"/><strong>{item.name}</strong><LockMark reason={item.protectedReason}/></span><code className="docker-cell-secondary">{item.image}</code></td>
      <td data-label="상태" className="nowrap"><span className={'docker-state is-'+item.state}>{item.state}</span><span className="docker-cell-secondary">{item.status}</span></td>
      <td data-label="프로젝트" className="nowrap">{item.project??'—'}<span className="docker-cell-secondary">{item.service??''}</span></td>
      <td data-label="CPU / RAM" className="docker-numeric">{item.stats?.cpuPercent==null?'—':number.format(item.stats.cpuPercent)+'%'}<span className="docker-cell-secondary">{item.stats?`${size(item.stats.memoryBytes)} / ${size(item.stats.memoryLimitBytes)}`:'측정 안 됨'}</span></td>
      <td data-label="포트" className="nowrap">{item.ports.filter(port=>port.hostPort!=null).map((port,index)=><code key={index} className="docker-cell-secondary">{portText(port)}</code>)}{!item.ports.some(port=>port.hostPort!=null)&&'—'}</td>
      <td className="docker-actions-cell">{containerButtons(item)}</td></tr>)}</tbody></table></div>}
   </>}
   {section==='images'&&data&&(images===undefined?unavailable('이미지'):<>
    <div className="docker-filterbar"><span className="docker-help">{images.length} / {resources!.images!.length}개 · 크기 합계는 공유 레이어 때문에 실제 점유량과 다를 수 있습니다.</span><button type="button" className="docker-small-button" onClick={()=>go('prune')}>안 쓰는 이미지 정리…</button></div>
    {!images.length?empty(resources!.images!.length,'이미지'):<div className="docker-table-scroll docker-mac-scroll" role="region" aria-label="호스트 이미지 목록"><table className="docker-mac-table"><thead><tr><th scope="col">태그 / ID</th><th scope="col">크기</th><th scope="col">생성</th><th scope="col">사용 중</th><th scope="col"><span className="visually-hidden">작업</span></th></tr></thead>
     <tbody>{images.map(item=>{const locked=!!item.protectedReason||blocked,title=item.protectedReason?'보호됨: '+item.protectedReason:undefined,name=item.tags[0]??item.id.slice(7,19);return <tr key={item.id} {...rowProps('image',item.id,name,imageMenu(item))}>
      <td data-label="태그"><span className="docker-name-cell"><strong>{item.tags[0]??'<태그 없음>'}</strong><LockMark reason={item.protectedReason}/></span>{item.tags.slice(1).map(tag=><code key={tag} className="docker-cell-secondary">{tag}</code>)}<code className="docker-cell-secondary">{item.id.slice(7,19)}</code></td>
      <td data-label="크기" className="docker-numeric">{size(item.sizeBytes)}</td><td data-label="생성" className="docker-numeric">{date(item.createdAt)}</td><td data-label="사용 중">{item.containerNames.join(', ')||'—'}</td>
      <td className="docker-actions-cell"><RowButtons onMenu={openMenu} label={name} items={imageMenu(item)}>{item.tags[0]&&<IconButton icon="download" label={name+' 다시 받기'} title={title??'같은 태그를 다시 받습니다'} disabled={locked} onClick={()=>{setPending(true);void pullJob(item.tags[0]!).catch(error=>setProblem(errorText(error))).finally(()=>setPending(false));}}/>}<IconButton icon="trash" danger label={name+' 삭제'} title={title} disabled={locked} onClick={()=>removeImage(item,null)}/></RowButtons></td></tr>;})}</tbody></table></div>}
   </>)}
   {section==='volumes'&&data&&(volumes===undefined?unavailable('볼륨'):<>
    <div className="docker-filterbar"><span className="docker-help">{volumes.length} / {resources!.volumes!.length}개 · 사용량은 엔진이 보고할 때만 표시합니다.</span><button type="button" className="docker-small-button" onClick={()=>go('prune')}>안 쓰는 볼륨 정리…</button></div>
    {!volumes.length?empty(resources!.volumes!.length,'볼륨'):<div className="docker-table-scroll docker-mac-scroll" role="region" aria-label="호스트 볼륨 목록"><table className="docker-mac-table"><thead><tr><th scope="col">이름</th><th scope="col">드라이버</th><th scope="col">크기 / 생성</th><th scope="col">사용 중</th><th scope="col"><span className="visually-hidden">작업</span></th></tr></thead>
     <tbody>{volumes.map(item=><tr key={item.name} {...rowProps('volume',item.name,item.name,volumeMenu(item))}>
      <td data-label="이름"><span className="docker-name-cell"><strong>{item.name}</strong><LockMark reason={item.protectedReason}/></span></td><td data-label="드라이버" className="nowrap">{item.driver||'?'}<span className="docker-cell-secondary">{item.scope}</span></td>
      <td data-label="크기" className="docker-numeric">{size(item.sizeBytes)}<span className="docker-cell-secondary">{date(item.createdAt)}</span></td><td data-label="사용 중">{item.containerNames.join(', ')||'—'}</td>
      <td className="docker-actions-cell"><RowButtons onMenu={openMenu} label={item.name} items={volumeMenu(item)}><IconButton icon="trash" danger label={item.name+' 삭제'} title={item.protectedReason?'보호됨: '+item.protectedReason:undefined} disabled={!!item.protectedReason||blocked} onClick={()=>removeVolume(item)}/></RowButtons></td></tr>)}</tbody></table></div>}
   </>)}
   {section==='networks'&&data&&(networks===undefined?unavailable('네트워크'):<>
    <div className="docker-filterbar"><span className="docker-help">{networks.length} / {resources!.networks!.length}개 · bridge·host·none은 Docker 기본 네트워크라 지울 수 없습니다.</span></div>
    {!networks.length?empty(resources!.networks!.length,'네트워크'):<div className="docker-table-scroll docker-mac-scroll" role="region" aria-label="호스트 네트워크 목록"><table className="docker-mac-table"><thead><tr><th scope="col">이름</th><th scope="col">드라이버 / 범위</th><th scope="col">서브넷</th><th scope="col">연결</th><th scope="col"><span className="visually-hidden">작업</span></th></tr></thead>
     <tbody>{networks.map(item=><tr key={item.id} {...rowProps('network',item.id,item.name,networkMenu(item))}>
      <td data-label="이름"><span className="docker-name-cell"><strong>{item.name}</strong><LockMark reason={item.protectedReason}/></span><code className="docker-cell-secondary">{item.id.slice(0,12)}</code></td><td data-label="드라이버" className="nowrap">{item.driver}<span className="docker-cell-secondary">{item.scope}{item.internal?' · 내부 전용':''}</span></td>
      <td data-label="서브넷" className="nowrap">{item.subnets.join(', ')||'—'}</td><td data-label="연결">{item.containerNames.join(', ')||'—'}</td>
      <td className="docker-actions-cell"><RowButtons onMenu={openMenu} label={item.name} items={networkMenu(item)}><IconButton icon="trash" danger label={item.name+' 삭제'} title={item.protectedReason?'보호됨: '+item.protectedReason:undefined} disabled={!!item.protectedReason||blocked} onClick={()=>removeNetwork(item)}/></RowButtons></td></tr>)}</tbody></table></div>}
   </>)}
  </main>
  {inspector&&selection.kind==='container'&&<ContainerInspector key={selection.id} id={selection.id} visible={inspectorVisible} onClose={()=>setSelection(null)} actions={detail=>{const item=containers.find(entry=>entry.id===detail.id)??detail;return <>{containerButtons(item)}</>;}}/>}
  {inspector&&selection.kind==='image'&&<ImageInspector key={selection.id} id={selection.id} visible={inspectorVisible} onClose={()=>setSelection(null)} actions={detail=>{const item=resources?.images?.find(entry=>entry.id===detail.id)??detail;return <><button type="button" className="docker-small-button" disabled={blocked||!item.tags.length} onClick={()=>setSheet({kind:'container',image:item.tags[0]})}>컨테이너 만들기</button><RowButtons onMenu={openMenu} label={item.tags[0]??item.id.slice(7,19)} items={imageMenu(item)}/></>;}}/>}
  {inspector&&selection.kind==='volume'&&<VolumeInspector key={selection.id} name={selection.id} visible={inspectorVisible} onClose={()=>setSelection(null)} actions={detail=><RowButtons onMenu={openMenu} label={detail.name} items={volumeMenu(resources?.volumes?.find(entry=>entry.name===detail.name)??detail)}/>}/>}
  {inspector&&selection.kind==='network'&&<NetworkInspector key={selection.id} id={selection.id} visible={inspectorVisible} onClose={()=>setSelection(null)} onDisconnect={(network,container)=>disconnect(network,container)} actions={detail=>{const item=resources?.networks?.find(entry=>entry.id===detail.id)??detail;return <><button type="button" className="docker-small-button" disabled={blocked||(!!item.protectedReason&&item.name!=='bridge')} onClick={()=>setSheet({kind:'connect',network:item})}>컨테이너 연결</button><RowButtons onMenu={openMenu} label={item.name} items={networkMenu(item)}/></>;}}/>}
  {data&&<footer className={'docker-sample docker-host-status'+(stale?' is-warning':'')}><span className="docker-host-status-engine"><strong>{data.endpoint.name}</strong> <EndpointBadge endpoint={data.endpoint}/> <HealthDot health={health}/></span><span>{stale?'지난 표본 · 현재 상태 확인 필요':'최근 표본'} {date(data.sampledAt)} · {visible?'5초 간격 조회':'자동 조회 중지'}</span></footer>}
  {menu&&<ContextMenu {...menu} onClose={()=>setMenu(null)}/>}
  {sheet?.kind==='confirm'&&<ConfirmSheet spec={sheet.spec} onClose={closeSheet} onDone={message=>message?done(message):setSheet(null)}/>}
  {sheet?.kind==='container'&&data&&<ContainerSheet overview={data} initialImage={sheet.image} onClose={closeSheet} onStarted={jobStarted}/>}
  {sheet?.kind==='pull'&&<FieldSheet title="이미지 받기" label="이미지 (저장소[:태그])" placeholder="nginx:1.27" confirmLabel="받기" initial={sheet.reference} description={<p>태그를 생략하면 <code>latest</code>를 받습니다. 비공개 레지스트리 인증은 지원하지 않습니다(엔진에 이미 로그인된 경우에도 이 화면에서는 인증 정보를 보내지 않음).</p>} onClose={closeSheet} run={pullJob} onDone={()=>undefined}/>}
  {sheet?.kind==='volume'&&<FieldSheet title="새 볼륨" label="볼륨 이름" placeholder="app-data" confirmLabel="만들기" description={<p>local 드라이버로 만듭니다. 이름은 영문·숫자로 시작하고 영문·숫자·_.- 만 쓸 수 있습니다.</p>} onClose={closeSheet}
   run={async name=>DockerManageResult.parse(await api('/api/docker/host/volumes',{endpointId,name,driver:'local',labels:{}})).message} onDone={done}/>}
  {sheet?.kind==='network'&&<NetworkSheet endpointId={endpointId} onClose={closeSheet} onDone={done}/>}
  {sheet?.kind==='tag'&&<FieldSheet title="태그 추가" label="새 태그 (저장소:태그)" placeholder="example/app:stable" confirmLabel="태그 추가" description={<p><code>{sheet.image.tags[0]??sheet.image.id.slice(7,19)}</code> 이미지에 태그를 하나 더 붙입니다. 같은 태그가 다른 이미지에 있으면 이 이미지로 옮겨집니다.</p>} onClose={closeSheet}
   run={async target=>DockerManageResult.parse(await api(`/api/docker/host/images/${sheet.image.id}/tag`,{endpointId,target})).message} onDone={done}/>}
  {sheet?.kind==='rename'&&<FieldSheet title="컨테이너 이름 변경" label="새 이름" initial={sheet.container.name} confirmLabel="이름 변경" description={<p><strong>{sheet.container.name}</strong>의 이름을 바꿉니다. 이름으로 이 컨테이너를 찾는 스크립트나 링크가 있으면 함께 바꿔야 합니다.</p>} onClose={closeSheet}
   run={async name=>DockerManageResult.parse(await api(`/api/docker/host/containers/${sheet.container.id}/rename`,{endpointId,confirmName:sheet.container.name,name})).message} onDone={done}/>}
  {sheet?.kind==='connect'&&<ConnectSheet network={sheet.network} containers={containers} endpointId={endpointId} onClose={closeSheet} onDone={done}/>}
 </div>;
}

function ConnectSheet({network,containers,endpointId,onClose,onDone}:{network:{id:string;name:string};containers:HostContainer[];endpointId:string;onClose:()=>void;onDone:(message:string)=>void}){
 const choices=containers.filter(item=>!item.protectedReason),[target,setTarget]=useState(choices[0]?.id??''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function submit(){if(!target||busy)return;setBusy(true);setError('');try{onDone(DockerManageResult.parse(await api(`/api/docker/host/networks/${network.id}/connect`,{endpointId,containerId:target})).message);}catch(caught){setError(errorText(caught));setBusy(false);}}
 return <Sheet title="네트워크에 컨테이너 연결" description={<p><strong>{network.name}</strong>에 연결할 컨테이너를 고르세요. 보호된 AgentOS 컨테이너는 목록에 없습니다.</p>} busy={busy} onClose={onClose} onSubmit={()=>void submit()} footer={<><button type="button" onClick={onClose} disabled={busy}>취소</button><button type="submit" className="is-primary" disabled={busy||!target}>{busy?'연결 중…':'연결'}</button></>}>
  <label>컨테이너<select value={target} onChange={event=>setTarget(event.target.value)} autoFocus>{choices.map(item=><option key={item.id} value={item.id}>{item.name} · {item.state}</option>)}</select></label>
  {!choices.length&&<p className="docker-help">연결할 수 있는 컨테이너가 없습니다.</p>}{error&&<p className="docker-notice is-error" role="alert">{error}</p>}
 </Sheet>;
}
