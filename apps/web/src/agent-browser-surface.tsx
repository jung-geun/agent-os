import {useCallback,useEffect,useRef,useState,type ClipboardEvent,type KeyboardEvent,type MouseEvent} from 'react';
import {BrowserFrameMeta,BrowserMonitor,BrowserStreamEvent,type BrowserOwnerInput,type BrowserStreamInput} from '@agent-os/contracts/browser';
import {api,ApiError} from './api.ts';
import {useWebWindow} from './web-desktop-context.tsx';
import {AgentBrowserEngineSettings} from './agent-browser-engine.tsx';

const states={stopped:'중지됨',running:'실행 중',error:'확인 필요'} as const;
const message=(error:unknown)=>error instanceof Error?error.message:'브라우저와 연결하지 못했습니다.';
const buttonNames=['left','middle','right'] as const;
/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
const modifierMask=(event:{altKey:boolean;ctrlKey:boolean;metaKey:boolean;shiftKey:boolean})=>(event.altKey?1:0)|(event.ctrlKey?2:0)|(event.metaKey?4:0)|(event.shiftKey?8:0);
type ControlState={mode:'agent'|'owner';epoch:number};
type LiveTab={id:string;title:string;url:string};
interface Live {connected:boolean;control:ControlState|null;active:string|null;tabs:LiveTab[]|null}
const offline:Live={connected:false,control:null,active:null,tabs:null};

/** One binary message: 0x01, u16 BE metadata length, metadata JSON, JPEG bytes. */
function parseFrame(data:ArrayBuffer):{meta:BrowserFrameMeta;jpeg:Blob}|null{
 const view=new DataView(data);
 if(data.byteLength<3||view.getUint8(0)!==1)return null;
 const metaLength=view.getUint16(1);
 if(3+metaLength>data.byteLength)return null;
 try{
  const meta=BrowserFrameMeta.safeParse(JSON.parse(new TextDecoder().decode(new Uint8Array(data,3,metaLength))));
  return meta.success?{meta:meta.data,jpeg:new Blob([new Uint8Array(data,3+metaLength)],{type:'image/jpeg'})}:null;
 }catch{return null;}
}
/** Editing shortcuts that Chromium runs from a command name. Other Ctrl/Cmd combinations are not forwarded. */
function editingCommands(event:KeyboardEvent<HTMLTextAreaElement>):('selectAll'|'undo'|'redo')[]|undefined{
 if(!event.ctrlKey&&!event.metaKey)return undefined;
 const key=event.key.toLowerCase();
 if(key==='a')return ['selectAll'];
 if(key==='z')return [event.shiftKey?'redo':'undo'];
 if(key==='y')return ['redo'];
 return undefined;
}

/** Sandboxed Chromium that needs no guest computer. Frames are pushed by Chromium itself; input goes straight back over the same socket. */
export function AgentBrowserSurface(){
 const frame=useWebWindow();
 const [monitor,setMonitor]=useState<BrowserMonitor|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(''),[refresh,setRefresh]=useState(0),[address,setAddress]=useState(''),[editing,setEditing]=useState(false);
 const [live,setLive]=useState<Live>(offline),[hasFrame,setHasFrame]=useState(false);
 const mounted=useRef(true),pending=useRef<Promise<void>|null>(null),queued=useRef(0),keyboard=useRef<HTMLTextAreaElement>(null),composing=useRef(false),surface=useRef<HTMLDivElement>(null);
 const canvas=useRef<HTMLCanvasElement>(null),viewport=useRef<{w:number;h:number}|null>(null),socket=useRef<WebSocket|null>(null),controlRef=useRef<ControlState|undefined>(undefined),moveFrame=useRef(0);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);

 // Slow state: running/stopped, errors and a fallback for control and tabs while the socket is down.
 useEffect(()=>{
  if(frame?.active===false)return;
  let disposed=false,loading=false,authFailed=false,timer:ReturnType<typeof setTimeout>|undefined;
  const poll=async()=>{
   if(disposed||loading||authFailed||pending.current||document.visibilityState!=='visible'){if(!disposed&&!authFailed)timer=setTimeout(()=>void poll(),3000);return;}
   loading=true;
   try{const value=BrowserMonitor.parse(await api('/api/browser?image=false'));if(!disposed){setMonitor(value);setError('');}}
   catch(reason){if(!disposed){setError(message(reason));if(reason instanceof ApiError&&[401,403].includes(reason.status))authFailed=true;}}
   finally{loading=false;if(!disposed&&!authFailed)timer=setTimeout(()=>void poll(),3000);}
  };
  void poll();
  return()=>{disposed=true;clearTimeout(timer);};
 },[frame?.active,refresh]);

 // Live frames. Only the newest undecoded frame is kept, so a slow device skips frames instead of lagging behind.
 useEffect(()=>{
  if(frame?.active===false)return;
  let disposed=false,decoding=false,attempt=0,timer:ReturnType<typeof setTimeout>|undefined,next:{meta:BrowserFrameMeta;jpeg:Blob}|null=null;
  const draw=async()=>{
   if(decoding)return;
   decoding=true;
   try{
    while(next&&!disposed){
     const {meta,jpeg}=next;next=null;
     const bitmap=await createImageBitmap(jpeg),target=canvas.current;
     if(target&&!disposed){
      if(target.width!==meta.w||target.height!==meta.h){target.width=meta.w;target.height=meta.h;}
      target.getContext('2d')?.drawImage(bitmap,0,0,meta.w,meta.h);
      viewport.current={w:meta.w,h:meta.h};setHasFrame(true);
     }
     bitmap.close();
    }
   }catch{}finally{decoding=false;}
  };
  const handle=(event:BrowserStreamEvent)=>{
   if(event.type==='hello'){setLive({connected:true,control:event.control,active:null,tabs:null});setRefresh(count=>count+1);}
   else if(event.type==='control')setLive(value=>({...value,control:event.control}));
   else if(event.type==='tabs')setLive(value=>({...value,active:event.active,tabs:event.tabs}));
   else if(event.type==='started')setRefresh(count=>count+1);
   else if(event.type==='ended'){next=null;setHasFrame(false);setLive(value=>({...value,active:null,tabs:null}));setRefresh(count=>count+1);}
   else if(event.reason==='owner_control_required')setError('제어권이 바뀌어 입력을 보내지 않았습니다. 자동으로 다시 보내지 않습니다.');
  };
  const connect=()=>{
   if(disposed)return;
   const url=new URL('/api/browser/stream',location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';
   const ws=new WebSocket(url);ws.binaryType='arraybuffer';socket.current=ws;
   ws.onopen=()=>{attempt=0;};
   ws.onmessage=event=>{
    if(typeof event.data==='string'){
     try{const parsed=BrowserStreamEvent.safeParse(JSON.parse(event.data));if(parsed.success)handle(parsed.data);}catch{}
     return;
    }
    if(event.data instanceof ArrayBuffer){const parsed=parseFrame(event.data);if(parsed){next=parsed;void draw();}}
   };
   ws.onclose=event=>{
    if(socket.current===ws)socket.current=null;
    if(disposed)return;
    setLive(offline);
    // 1008 means the owner session or origin was refused; retrying would only repeat it.
    if(event.code!==1008)timer=setTimeout(connect,Math.min(10_000,1000*2**attempt++));
   };
  };
  connect();
  return()=>{disposed=true;clearTimeout(timer);socket.current?.close();socket.current=null;setLive(offline);setHasFrame(false);};
 },[frame?.active]);

 const control=live.control??monitor?.control,running=monitor?.state==='running',owner=control?.mode==='owner';
 const canControl=running&&owner&&!error,canPoint=canControl&&live.connected;
 useEffect(()=>{controlRef.current=control;},[control]);
 const tabs=live.tabs??monitor?.tabs.map(tab=>({id:tab.id,title:tab.title,url:tab.url}))??[];
 const activeTab=live.tabs?live.active:monitor?.page?.tab??null,activeUrl=tabs.find(tab=>tab.id===activeTab)?.url??'';
 useEffect(()=>{if(!editing)setAddress(activeUrl==='about:blank'?'':activeUrl);},[activeUrl,editing]);

 const emit=useCallback((input:BrowserStreamInput)=>{
  const ws=socket.current,epoch=controlRef.current?.epoch;
  if(!ws||ws.readyState!==WebSocket.OPEN||epoch===undefined)return;
  ws.send(JSON.stringify({type:'input',epoch,input}));
 },[]);
 // Pointer positions are CSS pixels of the streamed page, not of the scaled canvas.
 const point=useCallback((clientX:number,clientY:number)=>{
  const element=canvas.current,size=viewport.current;if(!element||!size)return;
  const bounds=element.getBoundingClientRect();if(!bounds.width||!bounds.height)return;
  return {x:Math.max(0,Math.min(size.w-1,(clientX-bounds.left)/bounds.width*size.w)),y:Math.max(0,Math.min(size.h-1,(clientY-bounds.top)/bounds.height*size.h))};
 },[]);
 const typeText=useCallback((text:string)=>{for(const part of text.match(/[\s\S]{1,2000}/gu)??[])emit({t:'x',text:part});},[emit]);

 useEffect(()=>{
  const element=surface.current;if(!element||!canPoint)return;
  let request=0,dx=0,dy=0,at:{x:number;y:number}|undefined,mods=0;
  const flush=()=>{request=0;const x=Math.max(-5000,Math.min(5000,dx)),y=Math.max(-5000,Math.min(5000,dy));dx=0;dy=0;if(at&&(x||y))emit({t:'w',...at,dx:x,dy:y,mods});};
  const wheel=(event:WheelEvent)=>{
   const target=point(event.clientX,event.clientY);if(!target)return;
   event.preventDefault();
   const unit=event.deltaMode===1?40:event.deltaMode===2?(viewport.current?.h??700):1;
   dx+=event.deltaX*unit;dy+=event.deltaY*unit;at=target;mods=modifierMask(event);
   request||=requestAnimationFrame(flush);
  };
  element.addEventListener('wheel',wheel,{passive:false});
  return()=>{cancelAnimationFrame(request);element.removeEventListener('wheel',wheel);};
 },[canPoint,emit,point]);

 function mouseDown(event:MouseEvent<HTMLDivElement>){
  const at=canPoint&&event.button<=2?point(event.clientX,event.clientY):undefined;if(!at)return;
  event.preventDefault();keyboard.current?.focus({preventScroll:true});
  const button=buttonNames[event.button]??'left',clicks=Math.min(3,Math.max(1,event.detail));
  emit({t:'m',type:'down',...at,button,buttons:event.buttons,clicks,mods:modifierMask(event)});
  // The release can happen outside the viewport, so it is observed on the window.
  window.addEventListener('mouseup',up=>emit({t:'m',type:'up',...(point(up.clientX,up.clientY)??at),button,buttons:0,clicks,mods:modifierMask(up)}),{once:true});
 }
 function mouseMove(event:MouseEvent<HTMLDivElement>){
  if(!canPoint||moveFrame.current)return;
  const {clientX,clientY,buttons}=event,mods=modifierMask(event);
  moveFrame.current=requestAnimationFrame(()=>{moveFrame.current=0;const at=point(clientX,clientY);if(at)emit({t:'m',type:'move',...at,button:'none',buttons,clicks:0,mods});});
 }
 function keyDown(event:KeyboardEvent<HTMLTextAreaElement>){
  if(!canPoint||event.nativeEvent.isComposing||composing.current||event.keyCode===229)return;
  const shortcut=event.ctrlKey||event.metaKey,lower=event.key.toLowerCase();
  // Paste is handled by the paste event, which carries the clipboard text.
  if(shortcut&&lower==='v')return;
  event.preventDefault();event.stopPropagation();
  // The remote page's clipboard never reaches this device.
  if(shortcut&&(lower==='c'||lower==='x'))return;
  const text=event.key.length===1&&!shortcut?event.key:event.key==='Enter'?'\r':undefined,commands=editingCommands(event);
  emit({t:'k',type:'down',key:event.key,code:event.code,vk:Math.min(255,event.keyCode),...text?{text}:{},mods:modifierMask(event),...commands?{commands}:{}});
 }
 function keyUp(event:KeyboardEvent<HTMLTextAreaElement>){
  if(!canPoint||event.nativeEvent.isComposing||composing.current||event.keyCode===229)return;
  event.preventDefault();event.stopPropagation();
  emit({t:'k',type:'up',key:event.key,code:event.code,vk:Math.min(255,event.keyCode),mods:modifierMask(event)});
 }
 function paste(event:ClipboardEvent<HTMLTextAreaElement>){
  event.preventDefault();
  const text=event.clipboardData.getData('text/plain');
  if(canPoint&&text)typeText(text);
 }
 function commit(target:HTMLTextAreaElement,value:string){
  target.value='';
  if(canPoint&&value)typeText(value);
 }

 async function controlAction(label:string,action:'start'|'stop'|'takeover'|'release'){
  if(!control||pending.current)return;setBusy(label);setError('');
  const task=(async()=>{try{await api('/api/browser/control',{action,...action==='takeover'||action==='release'?{expectedEpoch:control.epoch}:{}});}catch(reason){if(mounted.current)setError(message(reason)+' 자동 재전송하지 않습니다.');}finally{pending.current=null;if(mounted.current){setBusy('');setRefresh(count=>count+1);}}})();
  pending.current=task;await task;
 }
 /** Address bar, history and tab buttons are single owner commands; pointer, wheel and keyboard use the live socket. */
 function send(value:BrowserOwnerInput){
  if(!canControl||!control)return;
  if(queued.current>=16){setError('입력 대기가 가득 찼습니다. 화면이 갱신된 뒤 다시 입력하세요.');return;}
  const epoch=control.epoch;queued.current++;setBusy('입력');
  const before=pending.current??Promise.resolve();
  const task=before.then(()=>api('/api/browser/input',{expectedEpoch:epoch,input:value})).then(()=>undefined).catch(reason=>{if(mounted.current)setError(message(reason)+' 입력을 자동 재전송하지 않습니다.');}).finally(()=>{queued.current--;if(pending.current===task){pending.current=null;if(mounted.current){setBusy('');setRefresh(count=>count+1);}}});
  pending.current=task;
 }

 const showing=running&&hasFrame;
 return <div className="agent-browser" aria-label="AgentOS 브라우저">
  <AgentBrowserEngineSettings/>
  <p className="agent-screen-boundary">컴퓨터를 시작하지 않고 쓰는 격리 Chromium입니다. 에이전트가 승인된 도구로 직접 조작하고 이 화면에서 같은 페이지를 실시간으로 볼 수 있습니다. 저장된 로그인·쿠키·호스트 파일은 없고 이 기기의 클립보드는 붙여넣기에만 쓰입니다. NAT는 호스트·LAN 접근 차단을 보장하지 않습니다. 비밀번호나 개인 계정은 입력하지 마세요.</p>
  <div className="agent-screen-toolbar"><div><strong role="status">{monitor?states[monitor.state]:'연결 확인 중…'}</strong><span className="guest-controller">{!control?'':owner?'내가 제어 중':'에이전트 제어 허용'}</span></div><div className="agent-screen-controls">
   {!running&&<button type="button" disabled={!monitor||!!busy} onClick={()=>void controlAction('브라우저 시작','start')}>브라우저 시작</button>}
   {running&&(owner?<button type="button" disabled={!!busy} onClick={()=>void controlAction('에이전트에게 제어 넘기기','release')}>에이전트에게 제어 넘기기</button>:<button type="button" disabled={!!busy} onClick={()=>void controlAction('제어권 가져오기','takeover')}>제어권 가져오기</button>)}
   {running&&<button type="button" className="danger" disabled={!!busy} onClick={()=>{if(window.confirm('브라우저를 중지합니다. 열린 탭과 임시 프로필은 사라집니다.'))void controlAction('브라우저 중지','stop');}}>브라우저 중지</button>}
  </div></div>
  {(error||monitor?.error)&&<p className="agent-screen-error" role="alert">{error||monitor?.error}</p>}
  {running&&<form className="agent-browser-address" onSubmit={event=>{event.preventDefault();const url=address.trim();if(url){send({kind:'navigate',url:/^[a-z][a-z0-9+.-]*:/i.test(url)?url:'https://'+url});setEditing(false);}}}>
   <button type="button" aria-label="뒤로" disabled={!canControl||!!busy} onClick={()=>send({kind:'back'})}>←</button>
   <button type="button" aria-label="앞으로" disabled={!canControl||!!busy} onClick={()=>send({kind:'forward'})}>→</button>
   <button type="button" aria-label="새로 고침" disabled={!canControl||!!busy} onClick={()=>send({kind:'reload'})}>↻</button>
   <input type="text" inputMode="url" aria-label="주소" value={address} placeholder={owner?'주소를 입력하세요':'제어권을 가져오면 주소를 입력할 수 있습니다'} maxLength={2048} disabled={!canControl} onFocus={()=>setEditing(true)} onBlur={()=>setEditing(false)} onChange={event=>setAddress(event.target.value)}/>
   <button disabled={!canControl||!address.trim()||!!busy}>이동</button>
   <button type="button" disabled={!canControl||!!busy} onClick={()=>send({kind:'new'})}>새 탭</button>
  </form>}
  {running&&!!tabs.length&&<div className="agent-browser-tabs" role="list" aria-label="열린 탭">{tabs.map(tab=><span role="listitem" key={tab.id} data-active={activeTab===tab.id}>
   <button type="button" disabled={!canControl||!!busy} onClick={()=>send({kind:'activate',tab:tab.id})} title={tab.url}>{tab.title||tab.url||'새 탭'}</button>
   <button type="button" aria-label={(tab.title||'탭')+' 닫기'} disabled={!canControl||!!busy} onClick={()=>send({kind:'close',tab:tab.id})}>×</button></span>)}</div>}
  <figure className="agent-screen-viewport"><div ref={surface} className="guest-computer-surface" data-owner-control={canPoint} tabIndex={canPoint?0:-1} aria-label="AgentOS 브라우저 화면. 제어권을 가져온 후 클릭하고 키보드로 조작하세요."
   onMouseDown={mouseDown} onMouseMove={mouseMove} onContextMenu={event=>{if(canPoint)event.preventDefault();}} onFocus={()=>{if(canPoint)keyboard.current?.focus({preventScroll:true});}}>
   <canvas ref={canvas} hidden={!showing} role="img" aria-label={'브라우저 화면: '+(tabs.find(tab=>tab.id===activeTab)?.title||activeUrl||'빈 페이지')}/>
   {!showing&&<div className="agent-screen-empty" style={{aspectRatio:'1280 / 713'}}><strong>{running?'브라우저 화면 연결 중…':'브라우저가 중지되어 있습니다.'}</strong><p>{running?'실제 화면이 준비되면 자동으로 표시됩니다.':'위의 브라우저 시작을 누르면 이 자리에서 실제 화면이 연결됩니다. 승인된 에이전트도 필요할 때 직접 시작합니다.'}</p></div>}
   <textarea ref={keyboard} className="guest-keyboard-capture" aria-label="브라우저 키보드 입력" disabled={!canPoint} autoCapitalize="none" autoComplete="off" spellCheck={false} onKeyDown={keyDown} onKeyUp={keyUp} onPaste={paste} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={event=>{composing.current=false;commit(event.currentTarget,event.data);}} onInput={event=>{if(!composing.current)commit(event.currentTarget,event.currentTarget.value);}}/>
  </div><figcaption>{live.connected?'실시간 연결':'실시간 연결 대기 중'} · {owner?'직접 제어 · 마우스·키보드·스크롤은 바로 전달됩니다':'같이 보기 · 에이전트가 쓰는 실제 페이지'} · 유휴 10분 뒤 자동으로 중지됩니다.</figcaption></figure>
 </div>;
}
