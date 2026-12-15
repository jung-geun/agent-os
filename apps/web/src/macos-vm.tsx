import {useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {VzSandboxList,type VzSandboxStatus,type VzLease} from '@agent-os/contracts/vz-sandbox';
import {api} from './api.ts';
import {MacWindow} from './mac-app/index.ts';
import {BaseSetupPanel} from './computer-base-setup.tsx';
import {useWebDesktop} from './web-desktop-context.tsx';
import './macos-vm.css';

const base='/api/vm/sandboxes';
const gib=(bytes:number)=>(bytes/1024**3).toLocaleString('ko-KR',{maximumFractionDigits:1})+' GiB';
const states:Record<string,string>={stopped:'중지됨',starting:'시작 중',running:'실행 중',stopping:'종료 중',error:'확인 필요'};
const errorText=(error:unknown)=>error instanceof Error?error.message:'요청을 완료하지 못했습니다.';
export function MacosVmPage(){
 const agent=useWebDesktop()?.agent??false;
 return <MacWindow title="컴퓨터 설정">{agent?<p>필요한 컴퓨터는 승인된 도구의 provision으로 준비하고 start로 시작하세요. 기본 컴퓨터 준비 확인·임의 할당·권한 회수는 소유자만 관리합니다.</p>:<ComputerManager/>}</MacWindow>;
}
function ComputerManager(){
 const desktop=useWebDesktop(),cache=useQueryClient();
 const query=useQuery({queryKey:['vm-sandboxes'],queryFn:async()=>VzSandboxList.parse(await api(base)),refetchInterval:5000,retry:false});
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const capacity=query.data?.capacity,mac=query.data?.platform==='macos',defaultBase=query.data?.base;
 async function perform(task:()=>Promise<unknown>,message:string){if(busy)return;setBusy(true);setError('');setNotice('');try{await task();setNotice(message);await cache.invalidateQueries({queryKey:['vm-sandboxes']});}catch(reason){setError(errorText(reason));}finally{setBusy(false);}}
 function create(event:FormEvent<HTMLFormElement>){event.preventDefault();const form=event.currentTarget,data=new FormData(form);void perform(async()=>{await api(base,{id:crypto.randomUUID(),name:String(data.get('name'))});form.reset();},'컴퓨터를 생성했습니다. 에이전트를 할당하면 승인된 도구로 시작·종료·재시작할 수 있습니다.');}
 return <div className="macos-sandbox">
  <div className="macos-sandbox-heading"><h2>{query.data?(mac?'macOS 컴퓨터 · Apple VZ':'Linux 컴퓨터 · 격리 컨테이너'):'호스트 실행 환경 확인 중…'}</h2><button type="button" className="secondary" onClick={()=>desktop?.openApp('agent-screen')}>에이전트의 컴퓨터 열기</button></div>
  <p className="muted">메인 에이전트의 전용 컴퓨팅 리소스입니다. 게스트 안에서 앱 설치·파일 접근·관리자 작업을 할 수 있습니다. 호스트 폴더·클립보드·마이크는 공유하지 않으며 NAT는 LAN 접근 차단을 보장하지 않습니다.</p>
  {(error||query.error)&&<p role="alert" className="error">{error||errorText(query.error)}</p>}{notice&&<p role="status">{notice}</p>}
  {capacity&&<details><summary>호스트 실행 여유 · {capacity.admitted?'시작 가능':'시작 제한'}</summary><dl className="macos-sandbox-capacity"><div><dt>실행 슬롯</dt><dd>{capacity.activeSlots} / {capacity.maxSlots}</dd></div><div><dt>가용 RAM</dt><dd>{gib(capacity.freeMemoryBytes)}<small>요구 {gib(capacity.requiredMemoryBytes)} · 호스트 여유 포함</small></dd></div><div><dt>디스크 여유</dt><dd>{gib(capacity.freeDiskBytes)}</dd></div></dl>{capacity.reason&&<p role="status">{capacity.reason}</p>}{mac&&!capacity.runtimeAvailable&&<p>이 호스트에서 서명된 런타임을 준비하세요: <code>pnpm vz:build</code></p>}</details>}
  <section><div className="macos-sandbox-heading"><h2>컴퓨터와 에이전트 할당</h2><button type="button" className="secondary" disabled={query.isFetching||busy} onClick={()=>void query.refetch()}>새로고침</button></div>
   {query.data?.items.length===0&&<p>컴퓨터 권한이 승인된 에이전트가 필요할 때 기본 컴퓨터에서 전용 컴퓨터를 만들고 시작합니다. 아래의 직접 생성·할당은 선택 사항입니다.</p>}
   {query.data?.items.map(vm=><ComputerInstance key={vm.id} vm={vm} disabled={busy||!!query.error} perform={perform}/>)}</section>
  {defaultBase&&defaultBase.state!=='ready'&&<BaseSetupPanel base={defaultBase}/>}
  {defaultBase?.image&&<p className="muted">기본 컴퓨터 · {defaultBase.image.name} · {defaultBase.image.cpuCount} CPU · {gib(defaultBase.image.memoryBytes)} RAM. {mac?'Apple 공식 macOS에 AgentOS 제어용 SSH 키와 게스트 전용 관리자 권한만 더한 상태입니다.':'호스트 운영자가 빌드한 Linux 컴퓨터 이미지입니다.'} 새 컴퓨터는 모두 이 기본 상태에서 복제되며, 필요한 앱과 서비스는 에이전트가 게스트 안에 직접 설치합니다.</p>}
  <details><summary>직접 컴퓨터 만들기 · 선택 사항</summary><form onSubmit={create}><fieldset disabled={busy||!!query.error||defaultBase?.state!=='ready'}><legend>기본 컴퓨터에서 새 컴퓨터 만들기</legend><label>컴퓨터 이름<input name="name" required maxLength={100}/></label><button>컴퓨터 생성</button></fieldset></form></details>
 </div>;
}
function ComputerInstance({vm,disabled,perform}:{vm:VzSandboxStatus;disabled:boolean;perform:(task:()=>Promise<unknown>,message:string)=>Promise<void>}){
 const desktop=useWebDesktop(),[grantOpen,setGrantOpen]=useState(false),[kind,setKind]=useState<'main'|'subagent'>('main');
 const leases=useQuery({queryKey:['vm-sandboxes',vm.id,'leases'],queryFn:()=>api<{items:VzLease[]}>(base+'/'+vm.id+'/leases'),enabled:grantOpen,retry:false});
 const sources=useQuery({queryKey:['vm-assignment-sources'],queryFn:()=>api<{items:{id:string;label:string}[]}>('/api/standalone-control'),enabled:grantOpen,retry:false});
 const agents=useQuery({queryKey:['vm-assignment-agents'],queryFn:()=>api<{items:{id:string;name:string}[]}>('/api/agents?limit=100'),enabled:grantOpen&&kind==='subagent',retry:false});
 function grant(event:FormEvent<HTMLFormElement>){event.preventDefault();const data=new FormData(event.currentTarget),id=String(data.get('actor')),ttl=String(data.get('ttl'));void perform(()=>api(base+'/'+vm.id+'/leases',{actor:{kind,id:kind==='main'?'external:'+id:id},permissions:data.getAll('permission'),ttlSeconds:ttl==='persistent'?null:Number(ttl)}),'이 컴퓨터의 에이전트 사용·관리 권한을 승인했습니다.');}
 const actors=kind==='main'?sources.data?.items.map(item=>({id:item.id,name:item.label})):agents.data?.items;
 return <article className="macos-sandbox-instance"><div className="macos-sandbox-heading"><h3>{vm.name}</h3><strong>{states[vm.state]??vm.state}</strong></div><p className="muted">{vm.cpuCount} CPU · {gib(vm.memoryBytes)} RAM · {vm.runtimeKind==='container'?'공유 Docker 저장소':gib(vm.diskSizeBytes)+' 디스크'}{vm.ipAddress?' · '+vm.ipAddress:''}</p>{vm.error&&<p className="error" role="alert">{vm.error}</p>}
  <div className="field-row"><button className="secondary" disabled={disabled} onClick={()=>setGrantOpen(value=>!value)}>에이전트 할당</button><button className="secondary" onClick={()=>desktop?.openApp('agent-screen')}>실행 환경 보기·제어</button><button className="danger" disabled={disabled||vm.state!=='stopped'} onClick={()=>{if(window.confirm(vm.name+' 컴퓨터와 그 안의 파일을 영구 삭제합니다. 기본 컴퓨터는 유지됩니다.'))void perform(()=>api(base+'/'+vm.id,undefined,'DELETE'),'컴퓨터를 삭제했습니다.');}}>컴퓨터 삭제</button></div>
  {grantOpen&&<section><h4>에이전트에 컴퓨터 할당</h4><p>메인 에이전트는 승인된 컴퓨터를 시작·종료·재시작하고 게스트 안에서 관리자 작업을 할 수 있습니다. 원본 연결의 <code>vm:use</code> 도구 권한을 먼저 승인하세요. 기본 할당은 작업이 끝나도 유지됩니다.</p>
   <form onSubmit={grant}><fieldset disabled={disabled}><legend>에이전트와 사용 범위</legend><label>에이전트 종류<select value={kind} onChange={event=>setKind(event.target.value as 'main'|'subagent')}><option value="main">메인 에이전트 · OpenClaw / Hermes</option><option value="subagent">Pi 서브 에이전트</option></select></label><label>에이전트<select name="actor" key={kind} required disabled={!actors?.length}><option value="">선택하세요</option>{actors?.map(actor=><option key={actor.id} value={actor.id}>{actor.name}</option>)}</select></label><label>할당 기간<select name="ttl" defaultValue="persistent"><option value="persistent">회수할 때까지</option><option value="300">5분</option><option value="1800">30분</option><option value="3600">1시간</option></select></label><div className="field-row">{[['exec','명령·관리자 실행'],['screenshot','같이 보기'],['input','화면 입력']].map(([value,label])=><label key={value}><input name="permission" type="checkbox" value={value} defaultChecked/>{label}</label>)}</div><p className="muted">명령·관리자 실행을 승인하면 이 컴퓨터의 시작·종료·재시작도 허용합니다. 화면 관찰·입력만 승인하면 생명주기는 관리할 수 없습니다. 호스트 런타임이나 다른 컴퓨터를 관리하는 권한은 아닙니다.</p><button disabled={!actors?.length||(kind==='main'?!!sources.error:!!agents.error)}>이 컴퓨터 할당 승인</button></fieldset></form>
   {(kind==='main'?sources.isPending:agents.isPending)?<p role="status">할당 가능한 에이전트를 확인하고 있습니다.</p>:(!actors?.length||(kind==='main'?sources.error:agents.error))&&<p role="status">에이전트 목록을 확인할 수 없거나 아직 등록된 연결이 없습니다. 호스트 연결에서 먼저 연결·도구 권한을 확인하세요.</p>}
   {leases.error&&<p className="error" role="alert">{errorText(leases.error)}</p>}{leases.data?.items.map(lease=><div key={lease.id}><p><strong>{(lease.actor.kind==='main'?sources.data?.items.find(source=>'external:'+source.id===lease.actor.id)?.label:agents.data?.items.find(agent=>agent.id===lease.actor.id)?.name)??lease.actor.id}</strong> · {lease.permissions.join(', ')} · {lease.revokedAt?'회수됨':lease.expiresAt??'회수할 때까지'}</p><button className="secondary" disabled={disabled||!!lease.revokedAt} onClick={()=>void perform(()=>api(base+'/'+vm.id+'/leases/'+lease.id,undefined,'DELETE'),'권한을 회수했습니다.')}>할당 회수</button></div>)}
  </section>}
 </article>;
}
