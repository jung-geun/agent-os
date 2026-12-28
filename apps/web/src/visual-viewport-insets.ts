import {useLayoutEffect} from 'react';

/** Fixed layers use the layout viewport; keep their contents in the visible part when a keyboard or zoom shrinks it. */
export function useVisualViewportInsets(element:HTMLElement|null){
 useLayoutEffect(()=>{
  const viewport=window.visualViewport;
  if(!element||!viewport)return;
  const names=['top','right','bottom','left'] as const;
  const update=()=>{
   const root=document.documentElement;
   const {offsetTop:top,offsetLeft:left,width,height}=viewport;
   const values=[top,root.clientWidth-left-width,root.clientHeight-top-height,left];
   names.forEach((name,index)=>element.style.setProperty('--visual-inset-'+name,Math.max(0,values[index]!)+'px'));
  };
  update();
  viewport.addEventListener('resize',update);viewport.addEventListener('scroll',update);window.addEventListener('resize',update);
  return()=>{
   viewport.removeEventListener('resize',update);viewport.removeEventListener('scroll',update);window.removeEventListener('resize',update);
   for(const name of names)element.style.removeProperty('--visual-inset-'+name);
  };
 },[element]);
}
