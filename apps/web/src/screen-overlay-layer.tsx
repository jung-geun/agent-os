import {useEffect,useRef,useSyncExternalStore,type CSSProperties,type SyntheticEvent} from 'react';
import type {OverlayShape,OverlayStyle,OverlayTarget} from '@agent-os/contracts/screen-overlay';
import {overlayView,registerEscapeStop,reportHumanInput,screenOverlayVersion,stopAgentOperation,subscribeScreenOverlay} from './screen-overlay-store.ts';
import './screen-overlay.css';

const pct=(value:number,total:number)=>Math.max(0,Math.min(100,value/total*100))+'%';
const accent=(style:OverlayStyle)=>({'--oc':style.color==='auto'?'var(--screen-overlay-accent,#1266dc)':style.color,'--ob':style.textBackground==='auto'?'var(--screen-overlay-surface,#ffffff)':style.textBackground}) as CSSProperties;
const halt=(event:SyntheticEvent)=>event.stopPropagation();

function Bubble({x,y,width,height,text,kind}:{x:number;y:number;width:number;height:number;text:string;kind:'text'|'label'}){
 const right=x/width>0.6,below=y/height<0.8;
 // Anchored toward the screen centre so a bubble never leaves the viewer, however narrow it is.
 const style:CSSProperties={[right?'right':'left']:right?(100-Math.min(100,x/width*100))+'%':pct(x,width),[below?'top':'bottom']:below?pct(y,height):(100-Math.min(100,y/height*100))+'%'};
 return <div className="screen-overlay-bubble" data-kind={kind} style={style}>{text}</div>;
}

function Shape({shape,width,height}:{shape:OverlayShape;width:number;height:number}){
 if(shape.type==='text')return <Bubble x={shape.x} y={shape.y} {...{width,height}} text={shape.text} kind="text"/>;
 const label=shape.type==='arrow'?undefined:shape.label;
 const anchor=shape.type==='rect'?{x:shape.x,y:shape.y+shape.h}:{x:shape.x,y:shape.y+(shape.type==='circle'?shape.r??28:10)};
 return label?<Bubble x={anchor.x} y={anchor.y} {...{width,height}} text={label} kind="label"/>:null;
}
function Vector({shape}:{shape:OverlayShape}){
 switch(shape.type){
  case 'point':return <g className="screen-overlay-point"><circle className="screen-overlay-pulse" cx={shape.x} cy={shape.y} r={14}/><circle cx={shape.x} cy={shape.y} r={6} fill="var(--oc)"/></g>;
  case 'circle':return <circle className="screen-overlay-stroke" cx={shape.x} cy={shape.y} r={shape.r??28}/>;
  case 'rect':return <rect className="screen-overlay-stroke" x={shape.x} y={shape.y} width={shape.w} height={shape.h} rx={4}/>;
  case 'arrow':{
   const angle=Math.atan2(shape.y2-shape.y,shape.x2-shape.x),head=18,spread=0.45;
   const wing=(sign:number)=>`${shape.x2-head*Math.cos(angle+sign*spread)},${shape.y2-head*Math.sin(angle+sign*spread)}`;
   return <g className="screen-overlay-stroke"><line x1={shape.x} y1={shape.y} x2={shape.x2} y2={shape.y2}/><polyline points={`${wing(1)} ${shape.x2},${shape.y2} ${wing(-1)}`}/></g>;
  }
  default:return null;
 }
}

/**
 * Overlay of one viewer: the agent's drawings, cursor and click ripple, and the stop control while an agent operates the screen.
 * Mount inside the positioned container that holds the screen image; `width`/`height` are the image's logical size.
 * `humanInput` makes pointer/key use inside the container send the human-input pause signal (viewers a person can operate).
 */
export function ScreenOverlayLayer({target,computerId,width,height,active=false,humanInput=false}:{target:OverlayTarget;computerId?:string;width:number;height:number;active?:boolean;humanInput?:boolean}){
 useSyncExternalStore(subscribeScreenOverlay,screenOverlayVersion);
 const probe=useRef(active),root=useRef<HTMLDivElement>(null);probe.current=active;
 useEffect(()=>registerEscapeStop(()=>probe.current),[]);
 useEffect(()=>{
  const host=humanInput?root.current?.parentElement:null;
  if(!host)return;
  const report=()=>reportHumanInput(target,computerId);
  const key=(event:KeyboardEvent)=>{if(event.key!=='Escape')report();};
  host.addEventListener('pointerdown',report);host.addEventListener('wheel',report,{passive:true});host.addEventListener('keydown',key);
  return()=>{host.removeEventListener('pointerdown',report);host.removeEventListener('wheel',report);host.removeEventListener('keydown',key);};
 },[humanInput,target,computerId]);
 const view=overlayView(target,computerId,active);
 const act=view.act;
 const actSpace=act?.space??{width,height};
 const showBar=view.operating||view.paused||!!view.note;
 return <div ref={root} className="screen-overlay-layer" data-target={target} style={{'--ow':width,'--oh':height} as CSSProperties}>
  <div className="screen-overlay-canvas" aria-hidden="true">
   {view.draws.map(draw=>{const space=draw.space??{width,height};return <div key={draw.id} className="screen-overlay-draw" data-pinned={draw.expiresAt===null} style={accent(draw.style)}>
    <svg viewBox={`0 0 ${space.width} ${space.height}`} preserveAspectRatio="none">{draw.shapes.map((shape,index)=><Vector key={index} shape={shape}/>)}</svg>
    {draw.shapes.map((shape,index)=><Shape key={index} shape={shape} width={space.width} height={space.height}/>)}
   </div>;})}
   {act&&act.x!==undefined&&act.y!==undefined&&<div key={act.id} className="screen-overlay-act" data-action={act.action} style={{...accent(act.style),left:pct(act.x,actSpace.width),top:pct(act.y,actSpace.height)}}>
    {['click','double-click','right-click'].includes(act.action)&&<span className="screen-overlay-ripple"/>}
    <svg className="screen-overlay-cursor" viewBox="0 0 16 20" width="18" height="22"><path d="M1 1 L1 16 L5 12 L8 19 L11 17.6 L8 11 L14 11 Z"/></svg>
   </div>}
   {act&&act.x===undefined&&<div key={act.id} className="screen-overlay-typing" style={accent(act.style)}>{act.action==='type'?'입력 중':act.action==='key'?'키 입력':'스크롤'}</div>}
  </div>
  {showBar&&<div className="screen-overlay-bar" role="group" aria-label="에이전트 화면 조작" onPointerDown={halt} onPointerUp={halt} onPointerMove={halt} onContextMenu={halt} onKeyDown={halt}>
   <span role="status">{view.note||(view.paused?'사람 입력 감지 · 에이전트 일시정지':'에이전트가 화면을 조작 중')}</span>
   {view.operating&&<><button type="button" className="danger" disabled={view.stopping} onClick={()=>void stopAgentOperation()}>{view.stopping?'정지 중…':'정지'}</button><kbd>Esc 두 번</kbd></>}
  </div>}
 </div>;
}
