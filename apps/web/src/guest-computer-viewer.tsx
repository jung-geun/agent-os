import {useEffect,useRef,useState,type KeyboardEvent,type PointerEvent} from 'react';
import {VzMonitor,type VzInputRequest,type VzSandboxStatus} from '@agent-os/contracts/vz-sandbox';
import {api,ApiError} from './api.ts';
import {ScreenOverlayLayer} from './screen-overlay-layer.tsx';
import {useWebWindow,useWindowCloseGuard} from './web-desktop-context.tsx';

type GuestInput=VzInputRequest['input'];
const states:Record<string,string>={stopped:'중지됨',starting:'시작 중',running:'실행 중',stopping:'종료 중',error:'확인 필요'};
const message=(error:unknown)=>error instanceof Error?error.message:'컴퓨터와 연결하지 못했습니다.';
export function GuestComputerViewer({computer,onRemoved}:{computer:VzSandboxStatus;onRemoved?:()=>void}){
 const frame=useWebWindow(),root='/api/vm/sandboxes/'+computer.id;
 const [monitor,setMonitor]=useState<ReturnType<typeof VzMonitor.parse>|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[fresh,setFresh]=useState(false),[busy,setBusy]=useState(''),[refresh,setRefresh]=useState(0),[text,setText]=useState('');
 const pending=useRef<Promise<void>|null>(null),revision=useRef(0),mounted=useRef(true),keyboard=useRef<HTMLTextAreaElement>(null),surface=useRef<HTMLDivElement>(null),composing=useRef(false),queued=useRef(0),clickTimer=useRef<ReturnType<typeof setTimeout>|null>(null),pointer=useRef<{id:number;start:{x:number;y:number};clientX:number;clientY:number;dragged:boolean}|null>(null);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;revision.current++;if(clickTimer.current)clearTimeout(clickTimer.current);};},[]);
 useWindowCloseGuard(async()=>{await pending.current;});
 useEffect(()=>{
  if(frame?.active===false||frame?.acceptingInput===false){setFresh(false);return;}
  let disposed=false,loading=false,authFailed=false,timer:ReturnType<typeof setTimeout>|undefined;
  const poll=async()=>{
   if(disposed||loading||authFailed||pending.current||document.visibilityState!=='visible'){if(!disposed&&!authFailed)timer=setTimeout(()=>void poll(),1250);return;}
   loading=true;const version=revision.current;
   try{const value=VzMonitor.parse(await api(root+'/monitor'));if(!disposed&&version===revision.current){setMonitor(value);setFresh(true);setError('');}}
   catch(reason){if(!disposed){setFresh(false);setError(message(reason));if(reason instanceof ApiError&&[401,403].includes(reason.status))authFailed=true;}}
   finally{loading=false;if(!disposed&&!authFailed)timer=setTimeout(()=>void poll(),1250);}
  };
  const visibility=()=>{clearTimeout(timer);setFresh(false);if(document.visibilityState==='visible')void poll();};
  document.addEventListener('visibilitychange',visibility);void poll();
  return()=>{disposed=true;clearTimeout(timer);document.removeEventListener('visibilitychange',visibility);};
 },[root,frame?.active,frame?.acceptingInput,refresh]);
 const owner=monitor?.control.mode==='owner',running=monitor?.sandbox.state==='running',canInput=!!monitor&&fresh&&!error&&owner&&running;
 useEffect(()=>{
  const element=surface.current;if(!element||!canInput)return;
  let disposed=false,flushing=false,delta=0,timer:number|undefined,position:{x:number;y:number}|undefined;
  const flush=async()=>{
   timer=undefined;flushing=true;
   try{await pending.current;if(disposed)return;const amount=Math.round(delta);delta=0;if(amount&&position){input({kind:'move',...position});input({kind:'scroll',deltaY:amount});}}
   finally{flushing=false;}
  };
  const wheel=(event:WheelEvent)=>{
   event.preventDefault();position=point(event,element);const scale=event.deltaMode===1?16:event.deltaMode===2?element.clientHeight:1;delta=Math.max(-1000,Math.min(1000,delta+event.deltaY*scale));
   if(timer===undefined&&!flushing)timer=window.setTimeout(()=>void flush(),40);
  };
  element.addEventListener('wheel',wheel,{passive:false});
  return()=>{disposed=true;clearTimeout(timer);element.removeEventListener('wheel',wheel);};
 },[canInput,monitor?.control.epoch]);
 async function perform(label:string,path:string,body:Record<string,unknown>){
  if(!monitor||pending.current)return;revision.current++;setBusy(label);setError('');setNotice('');setFresh(false);
  const task=(async()=>{let temporaryEpoch:number|undefined;try{
   let epoch=monitor.control.epoch;
   if(path==='/actions'&&monitor.control.mode!=='owner'){
    const controlled=VzMonitor.parse(await api(root+'/control',{action:'takeover',expectedEpoch:epoch}));
    epoch=controlled.control.epoch;
    if(monitor.control.mode==='agent'&&body.action!=='stop')temporaryEpoch=epoch;
   }
   await api(root+path,{...body,expectedEpoch:epoch});
   if(temporaryEpoch!==undefined){await api(root+'/control',{action:'release',expectedEpoch:temporaryEpoch});temporaryEpoch=undefined;}
   if(mounted.current)setNotice(label+' 요청을 처리했습니다. 실제 화면을 다시 확인하세요.');
  }catch(reason){
   let handoff='';
   if(temporaryEpoch!==undefined){
    try{const current=VzMonitor.parse(await api(root+'/monitor'));if(current.control.mode==='owner'&&current.control.epoch===temporaryEpoch&&current.sandbox.state==='stopped'){await api(root+'/control',{action:'release',expectedEpoch:temporaryEpoch});handoff=' 에이전트에게 제어를 돌려주었습니다.';}else handoff=' 컴퓨터 또는 제어 상태가 불확실해 제어권을 유지했습니다.';}
    catch{handoff=' 제어권 반환을 확인하지 못했습니다. 컴퓨터 상태를 확인하세요.';}
   }
   if(mounted.current)setError(message(reason)+' 자동 재전송하지 않습니다.'+handoff);
  }finally{pending.current=null;if(mounted.current){setBusy('');setRefresh(value=>value+1);}}})();pending.current=task;await task;
 }
 async function remove(){
  if(!monitor||pending.current||monitor.sandbox.state!=='stopped'||!window.confirm(computer.name+' 컴퓨터와 그 안의 파일을 영구 삭제합니다. 기본 컴퓨터는 유지됩니다.'))return;
  revision.current++;setBusy('컴퓨터 삭제');setFresh(false);setError('');
  const task=(async()=>{try{await api(root,undefined,'DELETE');onRemoved?.();}catch(reason){if(mounted.current)setError(message(reason)+' 삭제를 자동 재전송하지 않습니다.');}finally{pending.current=null;if(mounted.current){setBusy('');setRefresh(value=>value+1);}}})();pending.current=task;await task;
 }
 function input(value:GuestInput){
  if(!canInput||!monitor)return;
  if(queued.current>=32){setError('입력 대기가 가득 찼습니다. 화면이 갱신된 뒤 다시 입력하세요.');setFresh(false);return;}
  const epoch=monitor.control.epoch,version=revision.current;queued.current++;setBusy('입력');
  const before=pending.current??Promise.resolve();
  const task=before.then(async()=>{if(version!==revision.current)return;await api(root+'/input',{input:value,expectedEpoch:epoch});}).catch(reason=>{revision.current++;if(mounted.current){setFresh(false);setError(message(reason)+' 입력을 자동 재전송하지 않습니다.');}}).finally(()=>{queued.current--;if(pending.current===task){pending.current=null;if(mounted.current){setBusy('');setRefresh(value=>value+1);}}});
  pending.current=task;
 }
 function point(event:{clientX:number;clientY:number},element:HTMLElement){const bounds=element.getBoundingClientRect(),width=monitor?.logicalWidth??1280,height=monitor?.logicalHeight??800,contentWidth=Math.min(bounds.width,bounds.height*width/height),contentHeight=Math.min(bounds.height,bounds.width*height/width),left=bounds.left+(bounds.width-contentWidth)/2,top=bounds.top+(bounds.height-contentHeight)/2;return {x:Math.max(0,Math.min(width-1,(event.clientX-left)/contentWidth*width)),y:Math.max(0,Math.min(height-1,(event.clientY-top)/contentHeight*height))};}
 function pointerDown(event:PointerEvent<HTMLDivElement>){if(!canInput||event.button!==0)return;event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);pointer.current={id:event.pointerId,start:point(event,event.currentTarget),clientX:event.clientX,clientY:event.clientY,dragged:false};}
 function pointerMove(event:PointerEvent<HTMLDivElement>){const current=pointer.current;if(current?.id===event.pointerId&&Math.hypot(event.clientX-current.clientX,event.clientY-current.clientY)>5)current.dragged=true;}
 function pointerUp(event:PointerEvent<HTMLDivElement>){const current=pointer.current;if(!current||current.id!==event.pointerId)return;pointer.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);keyboard.current?.focus({preventScroll:true});const end=point(event,event.currentTarget);if(current.dragged){input({kind:'drag',start:current.start,...end});return;}
  if(clickTimer.current){clearTimeout(clickTimer.current);clickTimer.current=null;input({kind:'click',...end,clicks:2});}else clickTimer.current=setTimeout(()=>{clickTimer.current=null;input({kind:'click',...end});},240);
 }
 function key(event:KeyboardEvent<HTMLTextAreaElement>){if(event.nativeEvent.isComposing||composing.current)return;const modifiers=event.metaKey?'cmd+':event.ctrlKey?'ctrl+':event.shiftKey&&event.key==='Tab'?'shift+':'';const value=modifiers+(event.key===' '?'space':event.key.toLowerCase());const allowed=['enter','tab','escape','backspace','delete','arrowleft','arrowright','arrowup','arrowdown','home','end','pageup','pagedown','cmd+a','cmd+c','cmd+v','cmd+l','cmd+w','cmd+q','cmd+tab','cmd+space','ctrl+c','shift+tab'];if(allowed.includes(value)){event.preventDefault();input({kind:'key',key:value as Extract<GuestInput,{kind:'key'}>['key']});}else if(event.metaKey||event.ctrlKey||event.altKey)event.preventDefault();}
 const showing=fresh&&!error&&running&&!!monitor?.image;
 return <div className="guest-computer" aria-label={computer.name+' 실행 환경'}>
  <div className="agent-screen-toolbar"><div><strong role="status">{states[monitor?.sandbox.state??computer.state]??computer.state}</strong><span className="guest-controller">{!monitor?'연결 확인 중…':owner?'내가 제어 중':monitor.control.mode==='transition'?'제어 전환 중':'에이전트 제어 허용'}</span></div><div className="agent-screen-controls">
   {owner?<button disabled={!fresh||!!busy} onClick={()=>void perform('에이전트에게 제어 넘기기','/control',{action:'release'})}>에이전트에게 제어 넘기기</button>:<button disabled={!fresh||!!busy||monitor?.control.mode==='transition'} onClick={()=>void perform('제어권 가져오기','/control',{action:'takeover'})}>제어권 가져오기</button>}
   {!running&&<button disabled={!fresh||!!busy||!monitor||['starting','stopping'].includes(monitor.sandbox.state)||monitor.control.mode==='transition'} onClick={()=>void perform('컴퓨터 시작','/actions',{action:'start'})}>컴퓨터 시작</button>}
   {running&&<button disabled={!fresh||!!busy||monitor?.control.mode==='transition'} onClick={()=>{if(window.confirm('게스트를 재시작합니다. 저장하지 않은 작업은 손실될 수 있습니다.'))void perform('컴퓨터 재시작','/actions',{action:'restart'});}}>재시작</button>}
   {running&&<button className="danger" disabled={!fresh||!!busy||monitor?.control.mode==='transition'} onClick={()=>{if(window.confirm('게스트를 중지합니다. 저장하지 않은 작업은 손실될 수 있습니다. 제어권을 가져와 에이전트 작업을 정산합니다.'))void perform('컴퓨터 중지','/actions',{action:'stop'});}}>컴퓨터 중지</button>}
   {monitor?.sandbox.state==='stopped'&&<button className="danger" disabled={!fresh||!!busy} onClick={()=>void remove()}>컴퓨터 제거</button>}
   <button disabled={!!busy} onClick={()=>void surface.current?.requestFullscreen().catch(reason=>setError(message(reason)))}>전체 화면</button>
  </div></div>
  {error&&<p className="agent-screen-error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <figure className="agent-screen-viewport"><div ref={surface} className="guest-computer-surface" data-owner-control={canInput} tabIndex={canInput?0:-1} aria-label="게스트 컴퓨터 화면. 제어권을 가져온 후 클릭하고 키보드로 조작하세요."
   onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={()=>{pointer.current=null;}}
   onContextMenu={event=>{event.preventDefault();if(canInput){input({kind:'click',...point(event,event.currentTarget),button:'right'});keyboard.current?.focus({preventScroll:true});}}}
   onFocus={()=>{if(canInput)keyboard.current?.focus({preventScroll:true});}}>
   {showing?<img draggable={false} src={'data:image/png;base64,'+monitor!.image!.data} alt={computer.name+'의 실제 실행 화면'} onError={()=>{setFresh(false);setError('현재 게스트 이미지를 표시하지 못했습니다.');}}/>:<div className="agent-screen-empty" style={{aspectRatio:'1280 / 800'}}><strong>{error?'실행 화면을 확인할 수 없습니다.':running?'게스트 화면 연결 중…':'컴퓨터가 중지되어 있습니다.'}</strong><p>{running?'실제 게스트 화면이 준비되면 자동으로 표시됩니다.':'위의 컴퓨터 시작을 누르면 이 자리에서 실제 화면이 연결됩니다. 에이전트도 승인된 도구로 필요할 때 직접 시작할 수 있습니다.'}</p></div>}
   {showing&&<ScreenOverlayLayer target="computer" computerId={computer.id} width={monitor?.logicalWidth??1280} height={monitor?.logicalHeight??800} humanInput={canInput}/>}
   <textarea ref={keyboard} className="guest-keyboard-capture" aria-label="게스트 키보드 입력" disabled={!canInput} autoCapitalize="none" autoComplete="off" spellCheck={false} onKeyDown={key} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={event=>{composing.current=false;const value=event.currentTarget.value;if(value){input({kind:'type',text:value});event.currentTarget.value='';}}} onInput={event=>{if(composing.current)return;const value=event.currentTarget.value;if(value){input({kind:'type',text:value});event.currentTarget.value='';}}}/>
  </div><figcaption>{owner?'직접 제어 · 클릭·오른쪽 클릭·두 번 클릭·드래그·키보드·스크롤':'같이 보기 · 에이전트가 사용하는 실제 게스트 화면'} · 약 1.25초 간격 PNG 관찰 · 입력 후 실제 결과를 확인하세요.</figcaption></figure>
  <p className="agent-screen-sizing">{monitor?.platform==='macos'?'Apple VZ의 독립 macOS 게스트':monitor?.platform==='linux'?'격리 Linux 컴퓨터':'격리 게스트 컴퓨터'} · {monitor?.logicalWidth??1280} × {monitor?.logicalHeight??800} 입력 좌표. 호스트의 화면·파일·클립보드를 공유하지 않습니다. 전체 화면을 닫으려면 Esc를 누르세요.</p>
  <details className="agent-screen-help"><summary>게스트 시스템 단축키</summary><p>브라우저나 호스트 OS가 가로채는 키는 여기서 게스트에 직접 보내세요.</p><div className="agent-screen-controls">{([['cmd+space','게스트 앱 찾기'],['cmd+tab','게스트 앱 전환'],['escape','게스트 Esc'],['ctrl+c','게스트 Ctrl+C']] as const).map(([key,label])=><button type="button" key={key} disabled={!canInput||!!busy} onClick={()=>input({kind:'key',key})}>{label}</button>)}</div></details>
  <form className="guest-text-input" onSubmit={event=>{event.preventDefault();if(text){input({kind:'type',text});setText('');}}}><label>게스트에 텍스트 입력<textarea rows={2} value={text} onChange={event=>setText(event.target.value)} maxLength={4096} disabled={!canInput}/></label><button disabled={!canInput||!text||!!busy}>게스트에 입력</button></form>
  <details className="agent-screen-help"><summary>게스트의 권한과 제어 방식</summary><p>승인된 에이전트는 이 컴퓨터 안에서 앱 설치·파일 접근·관리자 명령을 수행할 수 있습니다. 에이전트의 새 컴퓨터 준비와 시작·중지·재시작은 작업 모드의 소유자 승인을 따릅니다. 승인 알림은 실행이 아니며 에이전트가 유효한 원본 권한으로 동일 요청을 다시 보내야 합니다. 소유자의 이 창 버튼은 별도 직접 작업입니다. 제어권을 가져오면 에이전트 입력을 차단하고 대기 작업을 정산합니다. 실행 중인 명령 취소는 게스트를 종료할 수 있으며, 제어를 다시 넘겨도 이전 입력을 재생하지 않습니다. 게스트 관리자 권한은 호스트 권한이 아니며 NAT는 호스트·LAN 접근 차단을 보장하지 않습니다.</p></details>
 </div>;
}
