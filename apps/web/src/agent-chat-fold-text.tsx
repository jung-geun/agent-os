import {useId,useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode} from 'react';

/**
 * Long text in the side panel: its first lines, then 더 보기. The panel scrolls as one (docs/ui-tokens.md 적응형 레이아웃), so the text
 * never gets a scrollbar of its own. The button shows only when lines are really hidden at the present width.
 */
export function FoldText({as:Tag='div',className,label,height=160,wide=false,children}:{as?:'div'|'p'|'pre';className:string;/** Its name for a screen reader. */label:string;/** px shown while folded. */height?:number;/** Its lines do not wrap: it scrolls sideways, with the keyboard too. */wide?:boolean;children:ReactNode}){
 const box=useRef<HTMLElement>(null),id=useId(),[open,setOpen]=useState(false),[long,setLong]=useState(false);
 useLayoutEffect(()=>{
  const node=box.current;if(!node)return;
  // A few hidden pixels are not worth a button: text just over the height is shown whole.
  const measure=()=>setLong(node.scrollHeight>height+24);
  measure();
  const observer=new ResizeObserver(measure);observer.observe(node);
  return ()=>observer.disconnect();
 },[height,children]);
 const folded=long&&!open;
 return <div className="chat-fold-text">
  <Tag ref={box as never} id={id} className={className} role="region" aria-label={label} tabIndex={wide?0:undefined} data-folded={folded||undefined} style={folded?{'--fold-height':height+'px'} as CSSProperties:undefined}>{children}</Tag>
  {long&&<button type="button" className="chat-link-button chat-fold-more" aria-expanded={open} aria-controls={id} aria-label={label+(open?' 접기':' 더 보기')} onClick={()=>setOpen(value=>!value)}>{open?'접기':'더 보기'}</button>}
 </div>;
}
