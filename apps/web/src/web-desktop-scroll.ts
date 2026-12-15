import {useLayoutEffect,useRef,type RefObject} from 'react';
import type {WindowScrollPosition} from './web-desktop-persistence.ts';

interface WindowScrollOptions {
 element:RefObject<HTMLElement|null>;
 path:string;
 enabled:boolean;
 position:WindowScrollPosition|undefined;
 onPosition:(position:WindowScrollPosition)=>void;
}
interface ScrollSession {path:string;left:number;top:number}

/** Persist only the window's scroll root, never nested controls or document state. */
export function useWindowScroll({element,path,enabled,position,onPosition}:WindowScrollOptions):void {
 const latest=useRef({position,onPosition}),session=useRef<ScrollSession|null>(null);
 latest.current={position,onPosition};
 useLayoutEffect(()=>{
  const root=element.current;
  if(!enabled||!root)return;
  const view=root.ownerDocument.defaultView;
  if(!view)return;
  let fresh=false;
  if(session.current?.path!==path){
   const saved=latest.current.position;
   const matching=saved?.path===path&&Number.isFinite(saved.left)&&saved.left>=0&&Number.isFinite(saved.top)&&saved.top>=0;
   session.current={path,left:matching?saved.left:0,top:matching?saved.top:0};
   fresh=!matching;
  }
  const desired=session.current!;
  let restoring=true,disposed=false,frame:number|null=null;
  let programmed:{left:number;top:number}|null=null;
  const observed=new Set<Element>();
  const visible=()=>root.isConnected&&root.getClientRects().length>0;
  const save=()=>{
   desired.left=root.scrollLeft;desired.top=root.scrollTop;
   latest.current.onPosition({path,left:desired.left,top:desired.top});
  };
  const stopRestoring=()=>{
   restoring=false;
   resize.disconnect();mutation.disconnect();observed.clear();
   root.removeEventListener('load',schedule,true);
   if(frame!==null){view.cancelAnimationFrame(frame);frame=null;}
  };
  const restore=()=>{
   frame=null;
   if(disposed||!restoring||!visible())return;
   // An initially empty page can clamp both offsets to zero. Keep the desired
   // position until content can accommodate it, without publishing the clamp.
   if(root.scrollLeft!==desired.left||root.scrollTop!==desired.top){
    root.scrollTo({left:desired.left,top:desired.top,behavior:'instant'});
    programmed={left:root.scrollLeft,top:root.scrollTop};
   }
   if(Math.abs(root.scrollLeft-desired.left)<1&&Math.abs(root.scrollTop-desired.top)<1)stopRestoring();
  };
  const schedule=()=>{
   if(!disposed&&restoring&&frame===null)frame=view.requestAnimationFrame(restore);
  };
  const resize=new ResizeObserver(schedule);
  const observeContent=()=>{
   // Root size alone does not change when ordinary block content grows. Watch
   // its immediate content boxes, not every descendant or another window.
   for(const child of observed)if(child.parentElement!==root){resize.unobserve(child);observed.delete(child);}
   for(const child of root.children)if(!observed.has(child)){resize.observe(child);observed.add(child);}
  };
  const mutation=new MutationObserver(()=>{observeContent();schedule();});
  const interact=()=>{
   if(disposed||!visible()||!restoring)return;
   stopRestoring();programmed=null;save();
  };
  const scroll=(event:Event)=>{
   if(disposed||event.target!==root||!visible())return;
   if(programmed&&Math.abs(root.scrollLeft-programmed.left)<1&&Math.abs(root.scrollTop-programmed.top)<1){programmed=null;return;}
   if(restoring){
    const clampedLeft=Math.min(desired.left,Math.max(0,root.scrollWidth-root.clientWidth));
    const clampedTop=Math.min(desired.top,Math.max(0,root.scrollHeight-root.clientHeight));
    if(Math.abs(root.scrollLeft-clampedLeft)<1&&Math.abs(root.scrollTop-clampedTop)<1)return;
    // Scrollbars, focus navigation, and assistive tools may move the root
    // without a preceding wheel/pointer/key event inside the content.
    stopRestoring();
   }
   programmed=null;save();
  };
  root.addEventListener('scroll',scroll,{passive:true});
  const interactions=['wheel','touchstart','pointerdown','keydown','click'] as const;
  for(const name of interactions)root.addEventListener(name,interact,{capture:true,passive:true});
  resize.observe(root);observeContent();
  mutation.observe(root,{childList:true,subtree:true,characterData:true,attributes:true});
  root.addEventListener('load',schedule,true);
  // Synchronous layout restoration handles cached content before paint;
  // observers coalesce later asynchronous growth into one animation frame.
  restore();
  if(fresh&&visible())latest.current.onPosition({path,left:0,top:0});
  return()=>{
   disposed=true;stopRestoring();
   root.removeEventListener('scroll',scroll);
   for(const name of interactions)root.removeEventListener(name,interact,true);
  };
 },[element,enabled,path]);
}
