import {useEffect,useMemo,useRef} from 'react';
import {createPortal} from 'react-dom';
import {studioContentSchemas,type StudioDocument,type StudioSlides} from '@agent-os/contracts/studio';
import {SlideCanvas,StudioMarkdown,StudioPaper} from './studio-render.tsx';

/*
 * PDF of a document or slides (docs/artifacts.md): the browser's own printing, where the reader picks "PDF로 저장". Only the browser has the
 * fonts for Korean text and draws exactly what the viewer shows, with text that can be selected; a writer of our own would have to carry
 * whole fonts. While this is mounted, only this copy of the content is on the paper (studio.css, @media print). No script or address of the
 * content is in it.
 */
const pause=(ms:number)=>new Promise<void>(done=>setTimeout(done,ms));
export function StudioPrint({kind,source,title,onDone}:{kind:'document'|'slides';source:string;title:string;onDone:()=>void}){
 const root=useRef<HTMLDivElement>(null),done=useRef(onDone),content=useMemo(()=>studioContentSchemas[kind].parse(JSON.parse(source)),[kind,source]);
 done.current=onDone;
 useEffect(()=>{
  let live=true;const before=document.title,html=document.documentElement;
  html.setAttribute('data-studio-print',kind==='slides'&&(content as StudioSlides).aspect==='4:3'?'slides-4-3':kind);
  void (async()=>{
   // Diagrams are drawn after the first paint, pictures are decoded.
   for(let tries=0;tries<100&&live&&root.current?.querySelector('[role=status]');tries++)await pause(100);
   await Promise.all([...root.current?.querySelectorAll('img')??[]].map(image=>image.decode().catch(()=>undefined)));
   await pause(50);
   if(!live)return;
   // The suggested file name.
   document.title=title;
   window.print();
   document.title=before;
   if(live)done.current();
  })();
  return()=>{live=false;html.removeAttribute('data-studio-print');document.title=before;};
 },[kind,content,title]);
 return createPortal(<StudioPaper value={true}><div ref={root} className="window-page studio-print" data-color-scheme="light" data-kind={kind} aria-hidden="true" inert>
  {kind==='document'?(content as StudioDocument).blocks.map((block,index)=><StudioMarkdown key={index} text={block.text} path=""/>):(content as StudioSlides).slides.map((slide,index)=><div key={index} className="studio-print-slide"><SlideCanvas slide={slide} aspect={(content as StudioSlides).aspect} path=""/></div>)}
 </div></StudioPaper>,document.body);
}
