import {useState,type ReactNode} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {KubeContexts,KubeLogText,KubeProposal,KubeSnapshot,type KubeAction} from '@agent-os/contracts/kubernetes';
import {api} from './api.ts';
import {useDockerQuery,useDockerVisibility} from './docker-query.ts';
import {ConfirmSheet,errorText,FieldSheet,type ConfirmSpec} from './docker-host-dialogs.tsx';
import {MacIconButton,MacWindow} from './mac-app/index.ts';
import './docker.css';
import {gib} from './format.ts';

/* Kubernetes (incl. k3s) beside the Docker console. Every change is a server proposal the owner confirms by typing the target name. */
type Proposal=ReturnType<typeof KubeProposal.parse>;
type Workload=KubeSnapshot['workloads']['items'][number];
const actions={restart:'재시작',scale:'크기 조정',delete:'삭제'} as const;
const proposalSchema={safeParse:(value:unknown)=>{const items=KubeProposal.array().safeParse((value as {items?:unknown}|null)?.items);return items.success?{success:true as const,data:{items:items.data}}:{success:false as const};}};

function Section<T>({title,part,head,row,empty,unavailable}:{title:string;part:{state:'ready'|'unavailable';items:T[];truncated:boolean};head:string[];row:(item:T)=>ReactNode;empty:string;unavailable?:string}){
 return <section className="docker-tenant" aria-label={title}><h2>{title}{part.truncated&&<span>일부만 표시</span>}</h2>
  {part.state!=='ready'?<p className="docker-empty">{unavailable??'조회할 수 없습니다. 연결 상태와 RBAC 권한을 확인하세요.'}</p>:!part.items.length?<p className="docker-empty">{empty}</p>:
  <div className="docker-table-scroll" tabIndex={0} role="region" aria-label={title+' 표'}><table><thead><tr>{head.map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{part.items.map(row)}</tbody></table></div>}
 </section>;
}

export function KubernetesView({scope}:{scope?:ReactNode}){
 const client=useQueryClient(),visible=useDockerVisibility();
 const [chosen,setContext]=useState(''),[namespace,setNamespace]=useState('default'),[confirm,setConfirm]=useState<ConfirmSpec|null>(null),[scaling,setScaling]=useState<Workload|null>(null),[logs,setLogs]=useState<{title:string;text:string}|null>(null),[message,setMessage]=useState(''),[error,setError]=useState('');
 const contexts=useDockerQuery(['kubernetes','contexts'],'/api/kubernetes/contexts',visible,false,KubeContexts);
 const context=contexts.data?.contexts.includes(chosen)?chosen:contexts.data?.contexts[0]??'';
 const query=new URLSearchParams({context,namespace}).toString();
 const status=useDockerQuery(['kubernetes','status',context,namespace],'/api/kubernetes/status?'+query,visible&&!!context,true,KubeSnapshot);
 const proposals=useDockerQuery(['kubernetes','proposals'],'/api/kubernetes/proposals',visible,true,proposalSchema);
 const data=context?status.data:undefined,refresh=()=>void client.invalidateQueries({queryKey:['kubernetes']});

 const review=(proposal:Proposal)=>{
  const {input}=proposal;
  setConfirm({title:input.name+' '+actions[input.action],description:proposal.source==='agent'?'에이전트가 제안한 변경입니다. 대상을 확인하세요.':'아래 대상에 적용합니다.',
   facts:[['컨텍스트',input.context],['네임스페이스',input.namespace],['대상',input.kind+'/'+input.name],...input.action==='scale'?[['복제본 수',String(input.replicas)] as [string,ReactNode]]:[]],
   confirmLabel:actions[input.action],danger:input.action==='delete',typeName:input.name,typeAlways:true,
   run:async()=>{await api('/api/kubernetes/apply',{id:proposal.id,confirmName:input.name});return input.name+' '+actions[input.action]+' 요청이 접수됐습니다.';}});
 };
 const propose=async(input:KubeAction)=>{setError('');setMessage('');try{review(KubeProposal.parse(await api('/api/kubernetes/proposals',input)));}catch(caught){setError(errorText(caught));}};
 const readLogs=async(pod:string)=>{setError('');setLogs(null);try{const result=KubeLogText.parse(await api('/api/kubernetes/logs?'+new URLSearchParams({context,namespace,pod})));setLogs({title:pod,text:result.text});}catch(caught){setError(errorText(caught));}};
 const target=(item:Workload)=>({context,namespace,name:item.name});

 const toolbar=<>{scope}
  {!!contexts.data?.contexts.length&&<label>컨텍스트 <select value={context} onChange={event=>{setContext(event.target.value);setLogs(null);}}>{contexts.data.contexts.map(name=><option key={name}>{name}</option>)}</select></label>}
  {!!context&&<label>네임스페이스 <select value={namespace} onChange={event=>{setNamespace(event.target.value);setLogs(null);}}>{[...new Set([namespace,...data?.namespaces.items.map(item=>item.name)??[]])].map(name=><option key={name}>{name}</option>)}</select></label>}
  <MacIconButton icon="refresh" label="새로 고침" onClick={refresh} disabled={!visible}/></>;
 return <MacWindow className="docker-app" title="Kubernetes" windowTitle="컨테이너 시스템" toolbar={toolbar} contentLabel="Kubernetes"><div className="docker-pane docker-tenant-view">
  {contexts.isError&&<p className="docker-notice is-error" role="alert">{errorText(contexts.error)}</p>}
  {contexts.isPending&&<p className="docker-empty" role="status">kubectl 컨텍스트를 확인하는 중입니다.</p>}
  {contexts.data?.state==='missing'&&<p className="docker-empty">kubectl(또는 k3s)이 없습니다. 설치하고 클러스터를 연결하면 여기에 표시됩니다.</p>}
  {contexts.data?.state==='error'&&<p className="docker-notice is-error" role="alert">kubectl 설정을 읽지 못했습니다.</p>}
  {contexts.data?.state==='ready'&&!context&&<p className="docker-empty">연결된 클러스터가 없습니다. kubectl 컨텍스트를 만들면 여기에 표시됩니다.</p>}
  {error&&<p className="docker-notice is-error" role="alert">{error}</p>}
  {message&&<p className="docker-notice" role="status">{message}</p>}
  {!!proposals.data?.items.length&&<section className="docker-tenant" aria-label="확인 대기 제안"><h2>확인 대기 제안</h2><ul>{proposals.data.items.map(item=><li key={item.id}>{item.source==='agent'?'에이전트':'소유자'} · {actions[item.input.action]} <code>{item.input.kind}/{item.input.name}</code> · {item.input.context} / {item.input.namespace} <button type="button" onClick={()=>review(item)}>확인…</button></li>)}</ul></section>}
  {context&&status.isPending&&<p className="docker-empty" role="status">클러스터 상태를 확인하는 중입니다.</p>}
  {context&&status.isError&&<p className="docker-notice is-error" role="alert">클러스터를 읽지 못했습니다. {errorText(status.error)}</p>}
  {data&&<>
   <Section title="노드" part={data.nodes} head={['이름','상태']} empty="노드가 없습니다." row={item=><tr key={item.name}><td><code>{item.name}</code></td><td>{item.status}</td></tr>}/>
   <Section title="워크로드와 파드" part={data.workloads} head={['종류','이름','상태','준비','작업']} empty="이 네임스페이스에는 워크로드가 없습니다." row={item=><tr key={item.kind+'/'+item.name}><td>{item.kind}</td><td><code>{item.name}</code></td><td>{item.status}</td><td>{item.desired===null?'-':(item.ready??0)+'/'+item.desired}</td><td className="docker-actions">
    {item.kind==='pod'&&<button type="button" onClick={()=>void readLogs(item.name)}>로그</button>}
    {(item.kind==='deployment'||item.kind==='statefulset'||item.kind==='daemonset')&&<button type="button" onClick={()=>void propose({...target(item),action:'restart',kind:item.kind as 'deployment'})}>재시작</button>}
    {(item.kind==='deployment'||item.kind==='statefulset')&&<button type="button" onClick={()=>setScaling(item)}>크기</button>}
    <button type="button" className="is-danger" onClick={()=>void propose({...target(item),action:'delete',kind:item.kind})}>삭제</button></td></tr>}/>
   {logs&&<section className="docker-logs" aria-label={logs.title+' 로그'}><header><h2>{logs.title} 로그 · 최근 100줄 (비밀값 형태는 가림)</h2><button type="button" onClick={()=>setLogs(null)}>닫기</button></header><pre tabIndex={0}>{logs.text||'로그가 없습니다.'}</pre></section>}
   <Section title="이벤트" part={data.events} head={['유형','이유','횟수','이벤트','시각']} empty="이벤트가 없습니다." row={item=><tr key={item.name}><td>{item.type}</td><td>{item.reason}</td><td>{item.count}</td><td><code>{item.name}</code></td><td>{item.time}</td></tr>}/>
   {([['노드 사용량',data.nodeUsage],['파드 사용량',data.podUsage]] as const).map(([title,part])=><Section key={title} title={title} part={part} head={['이름','CPU','메모리']} empty="측정값이 없습니다." unavailable="metrics-server가 없거나 응답하지 않습니다." row={item=><tr key={item.name}><td><code>{item.name}</code></td><td>{Math.round(item.cpuMillicores)}m</td><td>{gib(item.memoryBytes)}</td></tr>}/>)}
  </>}
  {scaling&&<FieldSheet title={scaling.name+' 크기 조정'} label="복제본 수" initial={String(scaling.desired??1)} confirmLabel="다음" onClose={()=>setScaling(null)} run={async value=>{if(!/^\d{1,5}$/.test(value)||Number(value)>10000)throw new Error('0~10000 사이 정수를 입력하세요.');return value;}} onDone={value=>{const item=scaling;setScaling(null);void propose({...target(item),action:'scale',kind:item.kind as 'deployment',replicas:Number(value)});}}/>}
  {confirm&&<ConfirmSheet spec={confirm} onClose={()=>{setConfirm(null);refresh();}} onDone={text=>{setConfirm(null);setMessage(text);refresh();}}/>}
 </div></MacWindow>;
}
