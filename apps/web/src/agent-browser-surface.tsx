import {useCallback,useEffect,useRef,useState,type ClipboardEvent,type KeyboardEvent,type MouseEvent} from 'react';
import {BrowserFrameMeta,BrowserMonitor,BrowserStreamEvent,type BrowserOwnerInput,type BrowserStreamInput,type LiveBrowserEngine} from '@agent-os/contracts/browser';
import {api,isAuthError} from './api.ts';
import {useWebWindow} from './web-desktop-context.tsx';
import {AgentBrowserEngineSettings} from './agent-browser-engine.tsx';

const message=(error:unknown)=>error instanceof Error?error.message:'브라우저와 연결하지 못했습니다.';
const buttonNames=['left','middle','right'] as const;
/** CDP modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
const modifierMask=(event:{altKey:boolean;ctrlKey:boolean;metaKey:boolean;shiftKey:boolean})=>(event.altKey?1:0)|(event.ctrlKey?2:0)|(event.metaKey?4:0)|(event.shiftKey?8:0);
type ControlState={mode:'agent'|'owner';epoch:number};
type LiveTab={id:string;title:string;url:string};
interface Live {connected:boolean;running:boolean;engine:LiveBrowserEngine|null;control:ControlState|null;active:string|null;tabs:LiveTab[]|null}
const offline:Live={connected:false,running:false,engine:null,control:null,active:null,tabs:null};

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

/** Shared owner surface for dedicated Chrome and sandbox Chromium. */
export function AgentBrowserSurface(){
 const frame=useWebWindow();
 const [monitor,setMonitor]=useState<BrowserMonitor|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(''),[refresh,setRefresh]=useState(0),[address,setAddress]=useState(''),[editing,setEditing]=useState(false);
 const [live,setLive]=useState<Live>(offline),[hasFrame,setHasFrame]=useState(false),[expanded,setExpanded]=useState(false);
 const root=useRef<HTMLDivElement>(null),gestureVersion=useRef(0);
 const mounted=useRef(true),pending=useRef<Promise<void>|null>(null),queued=useRef(0),keyboard=useRef<HTMLTextAreaElement>(null),composing=useRef(false),surface=useRef<HTMLDivElement>(null);
 const canvas=useRef<HTMLCanvasElement>(null),viewport=useRef<BrowserFrameMeta|null>(null),socket=useRef<WebSocket|null>(null),controlRef=useRef<ControlState|undefined>(undefined),moveFrame=useRef(0);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);

 // Sandbox diagnostics only. Running state, control epochs, tabs, and engine selection come from the socket.
 useEffect(()=>{
  setMonitor(null);
  if(frame?.active===false||live.engine!=='sandbox')return;
  let disposed=false,loading=false,authFailed=false,timer:ReturnType<typeof setTimeout>|undefined;
  const poll=async()=>{
   if(disposed||loading||authFailed||pending.current||document.visibilityState!=='visible'){if(!disposed&&!authFailed)timer=setTimeout(()=>void poll(),3000);return;}
   loading=true;
   try{const value=BrowserMonitor.parse(await api('/api/browser?image=false'));if(!disposed)setMonitor(value);}
   catch(reason){if(!disposed){setError(message(reason));if(isAuthError(reason))authFailed=true;}}
   finally{loading=false;if(!disposed&&!authFailed)timer=setTimeout(()=>void poll(),3000);}
  };
  void poll();
  return()=>{disposed=true;clearTimeout(timer);};
 },[frame?.active,live.engine,refresh]);

 // Live frames. Only the newest undecoded frame is kept, so a slow device skips frames instead of lagging behind.
 useEffect(()=>{
  if(frame?.active===false)return;
  let disposed=false,decoding=false,attempt=0,generation=0,timer:ReturnType<typeof setTimeout>|undefined,next:{meta:BrowserFrameMeta;jpeg:Blob}|null=null;
  const draw=async()=>{
   if(decoding)return;
   decoding=true;
   try{
    while(next&&!disposed){
     const {meta,jpeg}=next,stamp=generation;next=null;
     const bitmap=await createImageBitmap(jpeg),target=canvas.current;
     if(target&&!disposed&&stamp===generation){
      if(target.width!==meta.w||target.height!==meta.h){target.width=meta.w;target.height=meta.h;}
      target.getContext('2d')?.drawImage(bitmap,0,0,meta.w,meta.h);
      viewport.current=meta;setHasFrame(true);
     }
     bitmap.close();
    }
   }catch{}finally{decoding=false;}
  };
  const invalidateGestures=()=>{gestureVersion.current++;if(keyboard.current)keyboard.current.value='';composing.current=false;};
  const clearFrame=()=>{generation++;invalidateGestures();next=null;viewport.current=null;setHasFrame(false);};
  let engine:LiveBrowserEngine|null=null,tab:string|null=null;
  const handle=(event:BrowserStreamEvent)=>{
   switch(event.type){
    case 'hello':
     attempt=0;engine=event.engine??'sandbox';tab=null;clearFrame();setEditing(false);controlRef.current=event.control;setError('');
     setLive({connected:true,running:event.running,engine,control:event.control,active:null,tabs:null});setRefresh(count=>count+1);break;
    case 'control':invalidateGestures();controlRef.current=event.control;setLive(value=>({...value,control:event.control}));break;
    case 'tabs':tab=event.active;setLive(value=>({...value,running:engine==='sandbox'||value.running,active:event.active,tabs:event.tabs}));break;
    case 'started':setError('');setLive(value=>({...value,running:true}));setRefresh(count=>count+1);break;
    case 'ended':tab=null;clearFrame();setLive(value=>({...value,running:false,active:null,tabs:null}));setRefresh(count=>count+1);break;
    case 'frame_reset':clearFrame();break;
    case 'rejected':if(event.reason==='owner_control_required')setError('제어권이 바뀌어 입력이 전달되지 않았습니다.');break;
   }
  };
  const connect=()=>{
   if(disposed)return;
   const url=new URL('/api/browser/stream',location.href);url.protocol=url.protocol==='https:'?'wss:':'ws:';
   const ws=new WebSocket(url);ws.binaryType='arraybuffer';socket.current=ws;
   ws.onmessage=event=>{
    if(disposed||socket.current!==ws)return;
    if(typeof event.data==='string'){
     try{const parsed=BrowserStreamEvent.safeParse(JSON.parse(event.data));if(parsed.success)handle(parsed.data);}catch{}
     return;
    }
    if(event.data instanceof ArrayBuffer){const parsed=parseFrame(event.data);if(parsed&&(engine!=='chrome'||parsed.meta.tab===tab)){next=parsed;void draw();}}
   };
   ws.onclose=event=>{
    if(socket.current===ws)socket.current=null;
    if(disposed)return;
    controlRef.current=undefined;clearFrame();setLive(offline);
    // 1008 means the owner session or origin was refused; retrying would only repeat it.
    if(event.code!==1008)timer=setTimeout(connect,Math.min(10_000,1000*2**attempt++));
   };
  };
  connect();
  return()=>{disposed=true;clearTimeout(timer);socket.current?.close();socket.current=null;controlRef.current=undefined;clearFrame();setLive(offline);};
 },[frame?.active]);

 const {engine,control,running,active:activeTab}=live,owner=control?.mode==='owner';
 const canControl=live.connected&&running&&owner,canPoint=canControl&&hasFrame;
 const tabs=live.tabs??[],activeUrl=tabs.find(tab=>tab.id===activeTab)?.url??'';
 let external:string|undefined;
 try{const url=new URL(activeUrl);if(['https:','http:'].includes(url.protocol)&&url.origin!==location.origin)external=url.href;}catch{}
 useEffect(()=>{if(!editing)setAddress(activeUrl==='about:blank'?'':activeUrl);},[activeUrl,editing]);
 useEffect(()=>{
  const changed=()=>setExpanded(document.fullscreenElement===root.current);
  document.addEventListener('fullscreenchange',changed);
  return()=>document.removeEventListener('fullscreenchange',changed);
 },[]);
 async function expand(){
  try{if(document.fullscreenElement===root.current)await document.exitFullscreen();else await root.current?.requestFullscreen();}
  catch{setError('이 창에서는 전체 화면을 열 수 없습니다.');}
 }
 const emit=useCallback((input:BrowserStreamInput)=>{
  const ws=socket.current,control=controlRef.current,tab=viewport.current?.tab;
  if(!ws||ws.readyState!==WebSocket.OPEN||control?.mode!=='owner'||!tab||ws.bufferedAmount>256*1024)return;
  ws.send(JSON.stringify({type:'input',epoch:control.epoch,tab,input}));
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
  let request=0,stamp=0,dx=0,dy=0,at:{x:number;y:number}|undefined,mods=0;
  const flush=()=>{request=0;const x=Math.max(-5000,Math.min(5000,dx)),y=Math.max(-5000,Math.min(5000,dy));dx=0;dy=0;if(stamp===gestureVersion.current&&at&&(x||y))emit({t:'w',...at,dx:x,dy:y,mods});};
  const wheel=(event:WheelEvent)=>{
   const target=point(event.clientX,event.clientY);if(!target)return;
   event.preventDefault();
   const unit=event.deltaMode===1?40:event.deltaMode===2?(viewport.current?.h??700):1;
   if(stamp!==gestureVersion.current){dx=0;dy=0;stamp=gestureVersion.current;}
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
  const stamp=gestureVersion.current;
  window.addEventListener('mouseup',up=>{if(stamp===gestureVersion.current)emit({t:'m',type:'up',...(point(up.clientX,up.clientY)??at),button,buttons:0,clicks,mods:modifierMask(up)});},{once:true});
 }
 function mouseMove(event:MouseEvent<HTMLDivElement>){
  if(!canPoint||moveFrame.current)return;
  const {clientX,clientY,buttons}=event,mods=modifierMask(event),stamp=gestureVersion.current;
  moveFrame.current=requestAnimationFrame(()=>{moveFrame.current=0;if(stamp!==gestureVersion.current)return;const at=point(clientX,clientY);if(at)emit({t:'m',type:'move',...at,button:'none',buttons,clicks:0,mods});});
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
  if(!engine||!control||pending.current)return;setBusy(label);setError('');
  const task=(async()=>{try{await api('/api/browser/control?engine='+engine,{action,...action==='takeover'||action==='release'?{expectedEpoch:control.epoch}:{}});}catch(reason){if(mounted.current)setError(message(reason)+' 자동 재전송하지 않습니다.');}finally{pending.current=null;if(mounted.current){setBusy('');setRefresh(count=>count+1);}}})();
  pending.current=task;await task;
 }
 /** Address bar, history and tab buttons are single owner commands; pointer, wheel and keyboard use the live socket. */
 function send(value:BrowserOwnerInput){
  if(!canControl||!control||!engine)return;
  if(queued.current>=16){setError('입력 대기가 가득 찼습니다. 화면이 갱신된 뒤 다시 입력하세요.');return;}
  const epoch=control.epoch;queued.current++;setBusy('입력');
  const before=pending.current??Promise.resolve();
  const task=before.then(()=>api('/api/browser/input?engine='+engine,{expectedEpoch:epoch,input:value})).then(()=>undefined).catch(reason=>{if(mounted.current)setError(message(reason)+' 입력을 자동 재전송하지 않습니다.');}).finally(()=>{queued.current--;if(pending.current===task){pending.current=null;if(mounted.current){setBusy('');setRefresh(count=>count+1);}}});
  pending.current=task;
 }

 const showing=running&&hasFrame;
 const state=!live.connected?'실시간 연결 대기 중':!running?'브라우저 대기 중':showing?'실시간 연결':tabs.length?'화면 연결 중…':'표시할 탭 없음';
 return <div ref={root} className="agent-browser" aria-label="AgentOS 브라우저">
  <header className="agent-browser-status">
   <strong>{engine==='chrome'?'Chrome':engine==='sandbox'?'격리 Chromium':'브라우저'}</strong>
   <span role="status">{state}</span>
   {owner?<button type="button" className="agent-browser-button" disabled={!!busy||!live.connected} onClick={()=>void controlAction('에이전트에게 돌려주기','release')}>돌려주기</button>
    :running?<button type="button" className="agent-browser-button" disabled={!!busy} onClick={()=>void controlAction('직접 제어','takeover')}>직접 제어</button>
    :engine==='sandbox'&&<button type="button" className="agent-browser-button" disabled={!!busy} onClick={()=>void controlAction('브라우저 시작','start')}>시작</button>}
  </header>
  <div className="agent-browser-tabstrip">
   <div className="agent-browser-tabs" role="list" aria-label="열린 탭">{tabs.map(tab=><span role="listitem" key={tab.id} data-active={activeTab===tab.id}>
    <button className="agent-browser-button" type="button" disabled={!canControl||!!busy} aria-current={activeTab===tab.id?'true':undefined} onClick={()=>send({kind:'activate',tab:tab.id})} title={tab.url}>{tab.title||tab.url||'새 탭'}</button>
    <button className="agent-browser-button" type="button" aria-label={(tab.title||'탭')+' 닫기'} disabled={!canControl||!!busy} onClick={()=>send({kind:'close',tab:tab.id})}>×</button></span>)}</div>
   <button className="agent-browser-button agent-browser-icon" type="button" title="새 탭" aria-label="새 탭" disabled={!canControl||!!busy} onClick={()=>send({kind:'new'})}>+</button>
  </div>
  <form className="agent-browser-address" onSubmit={event=>{event.preventDefault();const url=address.trim();if(url&&canControl&&!busy){send({kind:'navigate',url:/^[a-z][a-z0-9+.-]*:/i.test(url)?url:'https://'+url});setEditing(false);}}}>
   <button type="button" className="agent-browser-button agent-browser-icon" title="뒤로" aria-label="뒤로" disabled={!canControl||!activeTab||!!busy} onClick={()=>send({kind:'back'})}>←</button>
   <button type="button" className="agent-browser-button agent-browser-icon" title="앞으로" aria-label="앞으로" disabled={!canControl||!activeTab||!!busy} onClick={()=>send({kind:'forward'})}>→</button>
   <button type="button" className="agent-browser-button agent-browser-icon" title="새로 고침" aria-label="새로 고침" disabled={!canControl||!activeTab||!!busy} onClick={()=>send({kind:'reload'})}>↻</button>
   <input type="text" inputMode="url" aria-label="주소" value={address} placeholder="주소" maxLength={4096} readOnly={!canControl||!activeTab} autoComplete="off" spellCheck={false} onFocus={()=>setEditing(true)} onBlur={()=>setEditing(false)} onChange={event=>setAddress(event.target.value)}/>
   {external?<a className="agent-browser-button agent-browser-icon" href={external} target="_blank" rel="noopener noreferrer" title="외부 브라우저에서 열기" aria-label="외부 브라우저에서 열기">↗</a>
    :<button type="button" className="agent-browser-button agent-browser-icon" aria-label="외부 브라우저에서 열기" disabled>↗</button>}
   <button type="button" className="agent-browser-button agent-browser-icon" aria-label={expanded?'화면 축소':'화면 확대'} title={expanded?'화면 축소':'화면 확대'} onClick={()=>void expand()}>{expanded?'↙':'⛶'}</button>
  </form>
  {(error||(engine==='sandbox'&&monitor?.error))&&<p className="agent-screen-error" role="alert">{error||monitor?.error}</p>}
  <figure className="agent-screen-viewport"><div ref={surface} className="guest-computer-surface" data-owner-control={canPoint} tabIndex={canPoint?0:-1} aria-label="AgentOS 브라우저 화면. 제어권을 가져온 후 클릭하고 키보드로 조작하세요."
   onMouseDown={mouseDown} onMouseMove={mouseMove} onContextMenu={event=>{if(canPoint)event.preventDefault();}} onFocus={()=>{if(canPoint)keyboard.current?.focus({preventScroll:true});}}>
   <canvas ref={canvas} hidden={!showing} role="img" aria-label={'브라우저 화면: '+(tabs.find(tab=>tab.id===activeTab)?.title||activeUrl||'빈 페이지')}/>
   {!showing&&<div className="agent-screen-empty"><strong>{state}</strong><p>{!live.connected?'연결되면 에이전트가 보는 화면이 여기에 표시됩니다.':!running?engine==='chrome'?'에이전트가 전용 Chrome을 열면 표시됩니다. 이 패널은 Chrome을 시작하지 않습니다.':'브라우저를 시작하거나 에이전트가 사용할 때까지 기다려 주세요.':tabs.length?'새 프레임을 기다리고 있습니다.':'공유할 수 있는 열린 페이지가 없습니다.'}</p></div>}
   <textarea ref={keyboard} className="guest-keyboard-capture" aria-label="브라우저 키보드 입력" disabled={!canPoint} autoCapitalize="none" autoComplete="off" spellCheck={false} onKeyDown={keyDown} onKeyUp={keyUp} onPaste={paste} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={event=>{composing.current=false;commit(event.currentTarget,event.data);}} onInput={event=>{if(!composing.current)commit(event.currentTarget,event.currentTarget.value);}}/>
  </div><figcaption>{owner?engine==='chrome'?'직접 제어 중 · 에이전트는 화면을 읽거나 조작할 수 없습니다. 코드를 제출하거나 입력란을 지운 뒤 돌려주세요.':'직접 제어 중 · 비밀번호나 개인 계정은 입력하지 마세요.':'보기 전용 · 조작하려면 직접 제어를 선택하세요.'}</figcaption></figure>
  {!expanded&&<footer className="agent-browser-footer">
   {engine==='sandbox'&&running&&<button type="button" className="agent-browser-button" disabled={!!busy} onClick={()=>{if(window.confirm('브라우저를 중지합니다. 열린 탭과 임시 프로필은 사라집니다.'))void controlAction('브라우저 중지','stop');}}>중지</button>}
   <AgentBrowserEngineSettings/>
  </footer>}
 </div>;
}
