/* Placement for non-modal menus and panels in the native popover top layer. */
type Options={side?:'above'|'below';align?:'left'|'right'|'center';onHidden?:()=>void;closeOnOutsideScroll?:()=>void};
const active=new WeakMap<HTMLElement,()=>void>();
const inset=8, gap=8;
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(value,max));
const clips=(overflow:string)=>/^(hidden|clip|auto|scroll)$/.test(overflow);

function triggerVisible(trigger:HTMLElement,rect:DOMRect,viewport:{left:number;top:number;right:number;bottom:number}){
 if(!trigger.getClientRects().length||getComputedStyle(trigger).visibility!=='visible')return false;
 let left=Math.max(rect.left,viewport.left),right=Math.min(rect.right,viewport.right);
 let top=Math.max(rect.top,viewport.top),bottom=Math.min(rect.bottom,viewport.bottom);
 for(let parent=trigger.parentElement;parent&&left<right&&top<bottom;parent=parent.parentElement){
  const style=getComputedStyle(parent);
  if(!clips(style.overflowX)&&!clips(style.overflowY))continue;
  const box=parent.getBoundingClientRect();
  if(clips(style.overflowX)){left=Math.max(left,box.left+parent.clientLeft);right=Math.min(right,box.left+parent.clientLeft+parent.clientWidth);}
  if(clips(style.overflowY)){top=Math.max(top,box.top+parent.clientTop);bottom=Math.min(bottom,box.top+parent.clientTop+parent.clientHeight);}
 }
 return left<right&&top<bottom;
}

/** Track an open surface; dispose on close or unmount. All coordinates are in the layout viewport. */
export function trackOverlay(surface:HTMLElement,trigger:HTMLElement,options:Options={}):()=>void{
 active.get(surface)?.();
 const {side='below',align='right',onHidden,closeOnOutsideScroll}=options;
 const viewport=window.visualViewport,style=surface.style;
 const saved=surface.getAttribute('style'),{maxHeight,maxWidth}=style;
 const shell=trigger.closest('.web-desktop');
 const headers=shell?.querySelectorAll<HTMLElement>('.desktop-topbar')??[];
 const footers=shell?.querySelectorAll<HTMLElement>('.mobile-tabbar-area,.dos-dock-area,.desktop-taskbar')??[];
 let frame=0,disposed=false;
 const place=()=>{
  if(disposed)return;
  if(!surface.isConnected||!trigger.isConnected){dispose();return;}
  const leftEdge=viewport?.offsetLeft??0,topEdge=viewport?.offsetTop??0;
  const rightEdge=leftEdge+(viewport?.width??innerWidth),bottomEdge=topEdge+(viewport?.height??innerHeight);
  const rect=trigger.getBoundingClientRect();
  if(!triggerVisible(trigger,rect,{left:leftEdge,top:topEdge,right:rightEdge,bottom:bottomEdge})){
   style.visibility='hidden';onHidden?.();return;
  }
  const left=leftEdge+inset,right=rightEdge-inset;
  let top=topEdge+inset,bottom=bottomEdge-inset;
  for(const header of headers)if(header.getClientRects().length)top=Math.max(top,header.getBoundingClientRect().bottom+inset);
  for(const footer of footers)if(footer.getClientRects().length)bottom=Math.min(bottom,footer.getBoundingClientRect().top-inset);
  if(right<=left||bottom<=top){style.visibility='hidden';onHidden?.();return;}

  style.visibility='';style.position='fixed';style.margin='0';style.boxSizing='border-box';
  style.right='auto';style.bottom='auto';style.overflowY='auto';
  // Re-read responsive CSS limits instead of retaining their opening-viewport pixel values.
  style.maxWidth=maxWidth;style.maxHeight=maxHeight;
  style.removeProperty('--popover-room');
  const css=getComputedStyle(surface);
  const widthLimit=css.maxWidth,heightLimit=css.maxHeight;
  const cap=(limit:string,room:number)=>limit==='none'?`${room}px`:`min(${limit}, ${room}px)`;
  style.maxWidth=cap(widthLimit,right-left);
  style.setProperty('--overlay-width',`${right-left}px`);
  const width=surface.offsetWidth,height=surface.offsetHeight;
  const above=Math.max(0,Math.min(rect.top-gap,bottom)-top);
  const below=Math.max(0,bottom-Math.max(rect.bottom+gap,top));
  const preferAbove=side==='above',preferred=preferAbove?above:below,opposite=preferAbove?below:above;
  const up=preferred>=height||preferred>=opposite?preferAbove:!preferAbove;
  const room=up?above:below;
  style.maxHeight=cap(heightLimit,room);
  style.setProperty('--popover-room',`${room}px`);
  const actualHeight=surface.offsetHeight;
  const x=align==='left'?rect.left:align==='center'?rect.left+(rect.width-width)/2:rect.right-width;
  style.left=`${clamp(x,left,right-width)}px`;
  style.top=`${clamp(up?rect.top-gap-actualHeight:rect.bottom+gap,top,bottom-actualHeight)}px`;
  surface.dataset.placed='';
 };
 const schedule=()=>{if(!frame)frame=requestAnimationFrame(()=>{frame=0;place();});};
 // Focus and programmatic scrolling should re-anchor, not dismiss keyboard-opened menus.
 const outsideGesture=(event:Event)=>{
  if(event instanceof WheelEvent&&event.ctrlKey)return; // Pinch zoom repositions via visualViewport.
  if(!event.composedPath().includes(surface))closeOnOutsideScroll?.();
 };
 const resize=new ResizeObserver(schedule);
 for(const element of [surface,trigger,...headers,...footers])resize.observe(element);
 // Observe clipping and display changes even when there is no scroll/resize event.
 const intersection=new IntersectionObserver(schedule);intersection.observe(trigger);
 window.addEventListener('resize',schedule);document.addEventListener('scroll',schedule,true);
 if(closeOnOutsideScroll){
  document.addEventListener('wheel',outsideGesture,{capture:true,passive:true});
  document.addEventListener('touchmove',outsideGesture,{capture:true,passive:true});
 }
 viewport?.addEventListener('resize',schedule);viewport?.addEventListener('scroll',schedule);
 const dispose=()=>{
  if(disposed)return;disposed=true;cancelAnimationFrame(frame);resize.disconnect();intersection.disconnect();
  window.removeEventListener('resize',schedule);document.removeEventListener('scroll',schedule,true);
  document.removeEventListener('wheel',outsideGesture,true);document.removeEventListener('touchmove',outsideGesture,true);
  viewport?.removeEventListener('resize',schedule);viewport?.removeEventListener('scroll',schedule);
  active.delete(surface);delete surface.dataset.placed;
  if(saved===null)surface.removeAttribute('style');else surface.setAttribute('style',saved);
 };
 active.set(surface,dispose);place();return dispose;
}
export function untrackOverlay(surface:HTMLElement){active.get(surface)?.();}
