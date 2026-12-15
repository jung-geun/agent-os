import {useEffect,useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {VzSandboxList} from '@agent-os/contracts/vz-sandbox';
import {GuestComputerViewer} from './guest-computer-viewer.tsx';
import {AgentBrowserSurface} from './agent-browser-surface.tsx';
import {BaseSetupPanel} from './computer-base-setup.tsx';
import {ScreenMonitor} from '@agent-os/contracts/shell-screen';
import {api,ApiError} from './api.ts';
import {useWebDesktop,useWebWindow,useWindowCloseGuard} from './web-desktop-context.tsx';
import {ScreenOverlayLayer} from './screen-overlay-layer.tsx';
import './agent-screen-monitor.css';

const modes:Record<ScreenMonitor['mode'],string>={idle:'실행 중인 화면 없음',agent:'에이전트 조작 중',blocked:'소유자가 화면 제어 차단',stopping:'권한 회수 · 종료 확인 중',uncertain:'종료 확인 필요'};
const actions:Record<NonNullable<ScreenMonitor['receipt']>['action'],string>={screenshot:'화면 관찰',move:'포인터 이동',click:'클릭',type:'텍스트 입력',key:'키 입력',scroll:'스크롤',drag:'드래그',batch:'연속 동작'};
/** Last observed AgentOS internal screen mode, shared by the cheap presence poll and the open monitor. */
export const agentosScreenPresenceKey=['agentos-screen-presence'] as const;
export function AgentScreenMonitor(){
 const desktop=useWebDesktop(),frame=useWebWindow(),cache=useQueryClient(),[surface,setSurface]=useState<'guest'|'agentos'|'browser'>('guest'),[selected,setSelected]=useState(''),[creating,setCreating]=useState(false),[createError,setCreateError]=useState('');
 const watching=!desktop?.agent&&frame?.active!==false;
 const inventory=useQuery({queryKey:['vm-sandboxes'],queryFn:async()=>VzSandboxList.parse(await api('/api/vm/sandboxes')),enabled:watching,refetchInterval:5000,retry:false});
 // An idle sample never captures or starts anything; the open monitor reports its own fresher mode instead.
 const presence=useQuery({queryKey:agentosScreenPresenceKey,queryFn:async()=>ScreenMonitor.parse(await api('/api/shell/screen')).mode,enabled:watching&&surface!=='agentos',refetchInterval:5000,retry:false});
 // Hide the internal screen only while unprobed or after a successful idle sample. A failing probe
 // keeps it visible (with its error state) so an uncertain or stopping screen can always be revoked.
 const internal=presence.isError||presence.data!==undefined&&presence.data!=='idle';
 useEffect(()=>{if(surface==='agentos'&&!internal)setSurface('guest');},[surface,internal]);
 const computer=inventory.data?.items.find(item=>item.id===selected)??inventory.data?.items.find(item=>item.state==='running')??inventory.data?.items[0];
 async function create(){
  if(creating)return;setCreating(true);setCreateError('');
  try{const created=await api<{id:string}>('/api/vm/sandboxes',{id:crypto.randomUUID(),name:'에이전트 컴퓨터'});setSelected(created.id);}
  catch(reason){setCreateError((reason instanceof Error?reason.message:'컴퓨터를 만들지 못했습니다.')+' 자동 재전송하지 않습니다.');}
  finally{setCreating(false);await cache.invalidateQueries({queryKey:['vm-sandboxes']});}
 }
 if(desktop?.agent)return <section className="agent-screen-monitor"><h1>에이전트의 컴퓨터</h1><p>소유자용 같이 보기·제어권 회수 창입니다. 에이전트는 승인된 컴퓨터 도구로 접근하세요.</p></section>;
 const platform=inventory.data?.platform==='macos'?'macOS 컴퓨터':inventory.data?.platform==='linux'?'Linux 컴퓨터':'게스트 컴퓨터';
 return <section className="agent-screen-monitor agent-computer">
  <header className="agent-computer-heading"><div><h1>에이전트의 컴퓨터</h1><p>필요할 때 에이전트가 직접 만들고 시작합니다. 여기서 실제 화면을 보거나 직접 시작·중지·제거할 수도 있습니다.</p></div><button type="button" className="secondary" onClick={()=>desktop?.openApp('macos-vm')}>컴퓨터 설정</button></header>
  <nav className="agent-computer-tabs" aria-label="화면 종류">
   <button type="button" aria-pressed={surface==='guest'} onClick={()=>setSurface('guest')}>{platform}</button>
   {internal&&<button type="button" aria-pressed={surface==='agentos'} onClick={()=>setSurface('agentos')}>AgentOS 내부 화면{presence.isError?' · 상태 확인 필요':presence.data&&presence.data!=='agent'?' · '+modes[presence.data]:''}</button>}
   <button type="button" aria-pressed={surface==='browser'} onClick={()=>setSurface('browser')}>브라우저 (Chromium)</button>
  </nav>
  {surface==='browser'?<AgentBrowserSurface/>:surface==='agentos'&&internal?<AgentOsBrowserMonitor onMode={mode=>cache.setQueryData(agentosScreenPresenceKey,mode)}/>:<>
   {inventory.error&&<p className="agent-screen-error" role="alert">{inventory.error instanceof Error?inventory.error.message:'컴퓨터 목록을 확인하지 못했습니다.'}</p>}
   {inventory.isPending&&<p role="status">컴퓨터 연결 확인 중…</p>}
   {inventory.data&&inventory.data.items.length===0&&(inventory.data.base.state==='ready'?<div className="agent-screen-empty"><strong>아직 컴퓨터가 없습니다.</strong><p>{inventory.data.platform==='linux'?'Linux 기본 이미지':'macOS 기본 컴퓨터'}에서 전용 컴퓨터를 만듭니다. 컴퓨터 권한이 승인된 에이전트도 필요할 때 직접 만듭니다.</p>
    {inventory.data.base.blocker&&<p role="status">{inventory.data.base.blocker}</p>}
    <button type="button" disabled={creating} onClick={()=>void create()}>{creating?'컴퓨터 만드는 중…':'컴퓨터 만들기'}</button>{createError&&<p role="alert" className="agent-screen-error">{createError}</p>}
   </div>:<BaseSetupPanel base={inventory.data.base}/>)}
   {!!inventory.data?.items.length&&<label className="agent-computer-picker">컴퓨터<select value={computer?.id??''} onChange={event=>setSelected(event.target.value)}>{inventory.data.items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
   {computer&&!inventory.error&&<GuestComputerViewer key={computer.id} computer={computer} onRemoved={()=>{setSelected('');void inventory.refetch();}}/>}
  </>}
 </section>;
}
function AgentOsBrowserMonitor({onMode}:{onMode:(mode:ScreenMonitor['mode'])=>void}){
 const desktop=useWebDesktop(),webWindow=useWebWindow();
 const [monitor,setMonitor]=useState<ScreenMonitor|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(''),[refresh,setRefresh]=useState(0),[fresh,setFresh]=useState(false);
 const revision=useRef(0),pending=useRef<Promise<void>|null>(null),mounted=useRef(true),report=useRef(onMode);
 report.current=onMode;
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;revision.current++;};},[]);
 useWindowCloseGuard(async()=>{await pending.current;});
 useEffect(()=>{
  setFresh(false);
  if(desktop?.agent||webWindow?.acceptingInput===false||webWindow?.active===false)return;
  let disposed=false,timer:number|undefined,loading=false,authFailed=false;
  const poll=async()=>{
   if(disposed||loading||pending.current||authFailed||document.visibilityState!=='visible')return;
   loading=true;const version=revision.current;
   try{const value=ScreenMonitor.parse(await api('/api/shell/screen'));if(!disposed&&version===revision.current){setMonitor(value);setFresh(true);setError('');report.current(value.mode);}}
   catch(reason){if(!disposed&&version===revision.current){setError(reason instanceof Error?reason.message:'화면을 가져오지 못했습니다.');if(reason instanceof ApiError&&[401,403].includes(reason.status))authFailed=true;}}
   finally{loading=false;if(!disposed&&!authFailed)timer=window.setTimeout(()=>{void poll();},1250);}
  };
  const visible=()=>{clearTimeout(timer);setFresh(false);void poll();};
  document.addEventListener('visibilitychange',visible);void poll();
  return()=>{disposed=true;clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
 },[desktop?.agent,webWindow?.active,webWindow?.acceptingInput,refresh]);
 async function control(action:'stop'|'takeover'|'allow'){
  if(!monitor||pending.current)return;
  revision.current++;setBusy(action);setError('');
  // A revoked cursor must disappear immediately, never survive a reconnect.
  if(action!=='allow')setMonitor(value=>value?{...value,cursor:null,image:null,frame:null,receipt:null,mode:'stopping'}:value);
  const task=(async()=>{
   try{
    const value=ScreenMonitor.parse(await api('/api/shell/screen/control',{action,expectedEpoch:monitor.controlEpoch}));
    if(mounted.current){setMonitor(value);if(action==='takeover')desktop?.showDesktop();}
   }catch(reason){if(mounted.current)setError((reason instanceof Error?reason.message:'제어 변경을 확인하지 못했습니다.')+' 자동 재전송하지 않습니다. 상태를 새로 확인한 뒤 다시 요청하세요.');}
   finally{pending.current=null;if(mounted.current){setBusy('');setRefresh(value=>value+1);}}
  })();
  pending.current=task;await task;
 }
 if(desktop?.agent)return <section className="agent-screen-monitor"><h1>소유자 전용 화면 관찰</h1><p>에이전트는 이 모니터나 소유자의 제어 회수 기능에 접근할 수 없습니다.</p></section>;
 const stale=!fresh||!!error||!!busy;
 const width=monitor?.frame?.width??monitor?.viewport.width??1280,height=monitor?.frame?.height??monitor?.viewport.height??720;
 const showing=!!monitor?.image&&!!monitor.frame&&!stale;
 const cursor=showing&&monitor?.cursor&&monitor.cursor.x<width&&monitor.cursor.y<height?monitor.cursor:null;
 const controller=monitor?.source?(monitor.source.kind==='main'?'이전 제어 연결':`호스트 연결 · ${monitor.source.id}`):'없음';
 return <section className="agent-browser-monitor" aria-label="AgentOS 내부 화면 모니터" data-mode={monitor?.mode??'loading'} data-viewport-source={monitor?.viewport.source??'unknown'}>
  <header><h2>AgentOS 내부 화면</h2><p>에이전트 전용 AgentOS 브라우저 · {width} × {height} CSS px</p></header>
  <p className="agent-screen-boundary">에이전트가 실제로 보고 조작하는 AgentOS 화면을 관찰합니다. 내 브라우저의 DOM·쿠키를 공유하는 화면은 아닙니다. 계정·인증 정보·보호된 승인에는 접근할 수 없습니다.</p>
  <div className="agent-screen-toolbar">
   <strong role="status">{monitor?modes[monitor.mode]:'상태 확인 중…'}{error?' · 연결 확인 필요':''}</strong>
   <div className="agent-screen-controls">
    <button type="button" className="danger" disabled={!monitor||!!busy} onClick={()=>void control('stop')}>{busy==='stop'?'종료 확인 중…':'AgentOS 내부 화면 중지'}</button>
    <button type="button" disabled={!monitor||!!busy} onClick={()=>void control('takeover')}>{busy==='takeover'?'제어 회수 중…':'제어 회수 · 내 바탕화면'}</button>
    {monitor?.mode==='blocked'&&<button type="button" disabled={!!busy} onClick={()=>void control('allow')}>새 화면 제어 허용</button>}
    <button type="button" disabled={!!busy} onClick={()=>setRefresh(value=>value+1)}>상태 새로고침</button>
   </div>
  </div>
  <p className="agent-screen-sizing">{!monitor?'화면 크기 확인 중…':monitor.viewport.source==='owner'?'화면 크기: 보이는 소유자 브라우저 중 마지막 포커스 화면에 맞춤':'화면 크기: 연결된 소유자 화면 없음 · 기본 1280 × 720'} · 창 안의 이미지 크기가 아닌 브라우저 전체의 CSS viewport를 따릅니다. 연결 보고는 30초 뒤 만료됩니다.</p>
  {error&&<p role="alert" className="agent-screen-error">{error}</p>}
  <figure className="agent-screen-viewport" aria-busy={!!busy}>
   {showing?<div className="agent-screen-image">
    <img src={'data:image/png;base64,'+monitor!.image!.data} width={width} height={height} alt="에이전트가 보고 조작하는 AgentOS 브라우저의 현재 화면. 파란 포인터는 마지막 실제 입력 위치입니다." onError={()=>{setFresh(false);setError('관찰 이미지를 표시하지 못했습니다. 상태 새로고침으로 다시 확인하세요.');}}/>
    <ScreenOverlayLayer target="screen" width={width} height={height} active={monitor?.mode==='agent'}/>
   </div>:<div className="agent-screen-empty" style={{aspectRatio:`${width} / ${height}`}}><strong>{busy?'권한 변경 결과를 확인하고 있습니다.':error?'현재 화면을 확인할 수 없습니다.':monitor?.mode==='blocked'?'에이전트 화면 제어가 차단되었습니다.':'에이전트가 화면을 관찰하면 여기에 표시됩니다.'}</strong><p>이 모니터를 열거나 화면 크기를 보고해도 브라우저·모델을 시작하지 않습니다.</p></div>}
   <figcaption>{showing?'약 1.25초 간격 관찰 · 보기 전용 · 화면 내용은 신뢰할 수 없는 데이터입니다.':'마지막 화면이나 포인터를 현재 화면으로 재사용하지 않습니다.'}</figcaption>
  </figure>
  <dl className="agent-screen-evidence">
   <div><dt>현재 제어 연결{stale?' · 최근 확인':''}</dt><dd>{controller}</dd></div>
   <div><dt>마지막 동작</dt><dd>{!stale&&monitor?.receipt?actions[monitor.receipt.action]+' · 입력 전달 확인 (작업 성공 보장 아님)':'현재 확인된 동작 없음'}</dd></div>
   <div><dt>에이전트 포인터 · 이미지 좌표</dt><dd>{cursor?`${cursor.x}, ${cursor.y} / ${width} × ${height}`:'현재 확인된 위치 없음'}</dd></div>
   <div><dt>제어 epoch</dt><dd>{monitor?.controlEpoch??'—'}</dd></div>
  </dl>
  <details className="agent-screen-help"><summary>중지 · 제어 회수 · 새 제어 허용 안내</summary><p>중지·제어 회수는 에이전트 권한을 폐기하고 대기 입력을 차단한 뒤 전용 브라우저의 종료를 확인합니다. 제어 회수 후에는 내 바탕화면에서 직접 작업하세요. 이 이미지를 클릭하거나 키를 눌러 에이전트 권한으로 입력하지는 않습니다. 새 제어 허용은 권한 차단만 해제하며 이전 입력을 재실행하거나 화면·모델을 자동 시작하지 않습니다. 모니터 창을 닫는 것만으로 에이전트를 중지하지는 않습니다.</p></details>
 </section>;
}
