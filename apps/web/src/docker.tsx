import {useRef,useState,type ReactNode} from 'react';
import {useMutation,useQueryClient} from '@tanstack/react-query';
import {api,isAuthError} from './api.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import {DockerHostView} from './docker-host.tsx';
import {KubernetesView} from './kubernetes.tsx';
import {MacIconButton,MacSegmented,MacSourceList,MacWindow} from './mac-app/index.ts';
import {useDockerQuery,useDockerVisibility} from './docker-query.ts';
import './docker.css';
import {gib} from './format.ts';

type Tenant={kind:'main'|'agent';id:string;generation:string|number};
type Container={Id:string;Names?:string[];Image?:string;State?:string;Status?:string};
type Image={Id:string;RepoTags?:string[];Size?:number};
type Volume={Name:string;Driver?:string;CreatedAt?:string};
type Network={Id:string;Name:string;Driver?:string;Internal?:boolean};
type Overview={version:string;disk:{freeBytes:number|null;vmBytes:number|null;hostBytes:number|null;reserveBytes:number;ready:boolean};tenants:{tenant:Tenant;containers:Container[];images:Image[];volumes:Volume[];networks:Network[]}[]};
type Kind='containers'|'images'|'volumes'|'networks';
const tabs:{id:Kind;label:string}[]=[{id:'containers',label:'컨테이너'},{id:'images',label:'이미지'},{id:'volumes',label:'볼륨'},{id:'networks',label:'네트워크'}];
const size=(value:number|null|undefined)=>value==null?'측정 불가':gib(value);
const display=(name?:string)=>(name??'').replace(/^\/?aos-[a-f0-9]{20}-/,'');

export function DockerPage(){
 const agent=useWebDesktop()?.agent??false,[view,setView]=useState<'host'|'tenant'|'kubernetes'>('host');
 if(agent)return <section className="docker-app docker-agent"><h1>컨테이너 시스템</h1><p role="alert">호스트와 격리 컨테이너 관측·관리는 소유자 전용 화면입니다. 에이전트 화면에서는 사용할 수 없습니다.</p></section>;
 const scope=<MacSegmented label="관측할 컨테이너 범위" value={view} onChange={setView} options={[{value:'host',label:'호스트 엔진',title:'Docker · 호스트 엔진'},{value:'tenant',label:'AgentOS 격리 객체',title:'Docker · AgentOS 격리 객체'},{value:'kubernetes',label:'Kubernetes',title:'Kubernetes · k3s'}]}/>;
 return view==='kubernetes'?<KubernetesView scope={scope}/>:view==='host'?<DockerHostView scope={scope}/>:<TenantDockerView scope={scope}/>;
}

function TenantDockerView({scope}:{scope:ReactNode}){
 const client=useQueryClient(),visible=useDockerVisibility(),sending=useRef(false),[tab,setTab]=useState<Kind>('containers'),[logs,setLogs]=useState<{title:string;text:string}|null>(null),[error,setError]=useState('');
 const overview=useDockerQuery<Overview>(['docker'],'/api/docker',visible);
 const action=useMutation({retry:false,mutationFn:(input:{tenant:Tenant;kind:Kind;id:string;action:'start'|'stop'|'restart'|'remove'|'logs';title:string})=>api<{logs?:string}>('/api/docker/action',{tenant:input.tenant,kind:input.kind,id:input.id,action:input.action}),
  onMutate:()=>setError(''),onSuccess:(result,input)=>{if(input.action==='logs')setLogs({title:input.title,text:result.logs??''});return client.refetchQueries({queryKey:['docker'],type:'active'},{cancelRefetch:false});},onError:value=>setError((value instanceof Error?value.message:'Docker 작업에 실패했습니다.')+' 자동 재시도하지 않았습니다. 상태를 새로 고쳐 확인하세요.'),onSettled:()=>{sending.current=false;}});
 const data=overview.data,count=(kind:Kind)=>data?.tenants.reduce((sum,entry)=>sum+entry[kind].length,0)??0;
 const run=(tenant:Tenant,kind:Kind,id:string,name:string,operation:'start'|'stop'|'restart'|'remove'|'logs')=>{if(sending.current||action.isPending||overview.isError||!visible)return;if(operation!=='logs'&&!window.confirm(operation==='remove'?`${name}을(를) 삭제합니다. 되돌릴 수 없습니다.`:`${name} 컨테이너를 ${operation==='start'?'시작':operation==='stop'?'중지':'재시작'}합니다. 실제 서비스에 영향을 줄 수 있습니다. 계속할까요?`))return;sending.current=true;action.mutate({tenant,kind,id,action:operation,title:name});};
 const toolbar=<>{scope}<MacIconButton icon="refresh" label={overview.isFetching?'새로 고치는 중':'새로 고침'} onClick={()=>void overview.refetch({cancelRefetch:false})} disabled={!visible||overview.isFetching||action.isPending||isAuthError(overview.error)}/></>;
 const sidebar=<MacSourceList label="격리 Docker 객체" selected={tab} onSelect={id=>setTab(id as Kind)} groups={[{id:'objects',title:'격리 객체',items:tabs.map(entry=>({id:entry.id,label:entry.label,badge:count(entry.id)}))}]}/>;
 return <MacWindow className="docker-app" title="AgentOS 격리 객체" windowTitle="컨테이너 시스템" toolbar={toolbar} sidebar={sidebar} sidebarLabel="격리 Docker 객체" contentLabel="AgentOS 격리 객체"><div className="docker-pane docker-tenant-view">
  <p className="docker-help">AgentOS가 만든 격리 객체만 표시합니다. 이 범위에서는 다른 프로젝트와 호스트 Docker 객체를 조회하거나 변경하지 않습니다.</p>
  {overview.isError&&<p className="docker-notice is-error" role="alert">Docker 상태를 읽지 못했습니다. {data?'아래는 지난 조회 결과입니다. ':''}{isAuthError(overview.error)?'소유자 로그인과 권한을 확인하고 화면을 다시 여세요. 자동 조회를 중지했습니다.':'엔진 연결을 확인한 뒤 새로 고침하세요. 자동 조회를 중지했습니다.'}</p>}
  {data&&<dl className="docker-summary"><div><dt>엔진</dt><dd>Docker {data.version}</dd></div><div><dt>AgentOS 객체</dt><dd>컨테이너 {count('containers')} · 이미지 {count('images')} · 볼륨 {count('volumes')} · 네트워크 {count('networks')}</dd></div><div><dt>데이터 공간</dt><dd className={data.disk.ready?'':'is-warning'}>{size(data.disk.freeBytes)} 사용 가능 · 예약 {size(data.disk.reserveBytes)} · {data.disk.ready?'생성 가능':'pull·build·생성 차단'}</dd><dd className="docker-disk-detail">VM 데이터 {size(data.disk.vmBytes)} · Mac 볼륨 즉시 여유 {size(data.disk.hostBytes)} 중 작은 값</dd></div></dl>}
  {error&&<p className="docker-notice is-error" role="alert">{error}</p>}
  {overview.isPending&&<p className="docker-empty" role="status">실제 Docker 상태를 확인하는 중입니다.</p>}
  {data&&!data.tenants.some(entry=>entry[tab].length)&&<p className="docker-empty">{tabs.find(entry=>entry.id===tab)!.label}가 없습니다. 격리 에이전트가 Docker를 사용하면 여기에 표시됩니다.</p>}
  {data?.tenants.filter(entry=>entry[tab].length).map(entry=><section className="docker-tenant" key={entry.tenant.kind+entry.tenant.id+entry.tenant.generation}>
   <h2>{entry.tenant.kind==='main'?'기존 격리 객체':'서브 에이전트'} <code>{entry.tenant.id}</code><span>세대 {entry.tenant.generation}</span></h2>
   <fieldset className="docker-tenant-controls" disabled={action.isPending||overview.isError||!visible}><legend className="visually-hidden">격리 객체 작업</legend><div className="docker-table-scroll" tabIndex={0} role="region" aria-label="격리 객체 목록"><table><thead>{tab==='containers'?<tr><th scope="col">이름</th><th scope="col">이미지</th><th scope="col">상태</th><th scope="col"><span className="visually-hidden">작업</span></th></tr>:<tr><th scope="col">이름</th><th scope="col">{tab==='images'?'크기':'드라이버'}</th><th scope="col"><span className="visually-hidden">작업</span></th></tr>}</thead><tbody>
    {tab==='containers'&&entry.containers.map(item=>{const name=display(item.Names?.[0]),image=entry.images.find(candidate=>candidate.Id===item.Image),imageName=display(image?.RepoTags?.find(tag=>/^aos-[a-f0-9]{20}-/.test(tag))??image?.RepoTags?.[0])||(item.Image??'').replace(/^sha256:/,'').slice(0,12);return <tr key={item.Id}><td><code>{name}</code></td><td><code>{imageName}</code></td><td><span className={'docker-state is-'+(item.State??'unknown')}>{item.Status??item.State}</span></td><td className="docker-actions">{item.State==='running'?<><button type="button" onClick={()=>run(entry.tenant,'containers',item.Id,name,'stop')}>중지</button><button type="button" onClick={()=>run(entry.tenant,'containers',item.Id,name,'restart')}>재시작</button></>:<button type="button" onClick={()=>run(entry.tenant,'containers',item.Id,name,'start')}>시작</button>}<button type="button" onClick={()=>run(entry.tenant,'containers',item.Id,name,'logs')}>로그</button><button type="button" className="is-danger" onClick={()=>run(entry.tenant,'containers',item.Id,name,'remove')} disabled={item.State==='running'} title={item.State==='running'?'실행 중인 컨테이너는 먼저 중지하세요':undefined}>삭제</button></td></tr>;})}
    {tab==='images'&&entry.images.map(item=>{const name=display(item.RepoTags?.find(tag=>/^aos-[a-f0-9]{20}-/.test(tag)))||item.Id.slice(7,19);return <tr key={item.Id}><td><code>{name}</code></td><td>{size(item.Size)}</td><td className="docker-actions"><button type="button" className="is-danger" onClick={()=>run(entry.tenant,'images',item.Id,name,'remove')}>삭제</button></td></tr>;})}
    {tab==='volumes'&&entry.volumes.map(item=>{const name=display(item.Name);return <tr key={item.Name}><td><code>{name}</code></td><td>{item.Driver}</td><td className="docker-actions"><button type="button" className="is-danger" onClick={()=>run(entry.tenant,'volumes',item.Name,name,'remove')}>삭제</button></td></tr>;})}
    {tab==='networks'&&entry.networks.map(item=>{const name=display(item.Name);return <tr key={item.Id}><td><code>{name}</code></td><td>{item.Driver}{item.Internal?' · 내부 전용':''}</td><td className="docker-actions"><button type="button" className="is-danger" onClick={()=>run(entry.tenant,'networks',item.Id,name,'remove')}>삭제</button></td></tr>;})}
   </tbody></table></div></fieldset>
  </section>)}
  {logs&&<section className="docker-logs" aria-label={logs.title+' 로그'}><header><h2>{logs.title} 로그 · 최근 200줄</h2><button type="button" onClick={()=>setLogs(null)}>닫기</button></header><pre tabIndex={0} aria-label={logs.title+' 최근 로그'}>{logs.text||'출력된 로그가 없습니다.'}</pre></section>}
 </div></MacWindow>;
}
