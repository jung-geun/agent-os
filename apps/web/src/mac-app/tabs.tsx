import {useEffect,useRef,type KeyboardEvent,type ReactNode} from 'react';

export interface MacTabItem<T extends string=string>{
 id:T;label:string;
 /** A count beside the name (matches of a search in that tab). */
 count?:number;
 /** A dot beside the name; the text says what it means ("기본값에서 바뀐 설정 2개") for the tooltip and assistive technology. */
 mark?:string;
}
export const macTabId=(base:string,id:string)=>base+'-tab-'+id;
export const macTabPanelId=(base:string,id:string)=>base+'-panel-'+id;
/** ←/→ (wrapping), Home and End in a horizontal tablist: the index to move to, or null for any other key. */
export function macTabKeyTarget(key:string,index:number,count:number):number|null{
 return count<1?null:key==='ArrowRight'?(index+1)%count:key==='ArrowLeft'?(index+count-1)%count:key==='Home'?0:key==='End'?count-1:null;
}

/**
 * The views of one pane as horizontal tabs (설정 › 에이전트, 고급 설정, the settings sidebar's two areas): a tablist with one tab stop;
 * ←/→, Home and End move and select at once. A strip wider than its pane scrolls sideways and keeps the selected tab in view.
 * Panels are MacTabPanel with the same `idBase`.
 */
export function MacTabs<T extends string>({label,tabs,value,onChange,idBase,className}:{label:string;tabs:readonly MacTabItem<T>[];value:T;onChange:(tab:T)=>void;idBase:string;className?:string}){
 const strip=useRef<HTMLDivElement>(null);
 // Only the strip scrolls (never the pane): the selected tab is brought inside its visible part.
 useEffect(()=>{
  const box=strip.current,tab=box?.querySelector<HTMLElement>('[aria-selected="true"]');
  if(!box||!tab||box.scrollWidth<=box.clientWidth)return;
  const left=tab.offsetLeft-box.offsetLeft,right=left+tab.offsetWidth;
  if(left<box.scrollLeft)box.scrollLeft=Math.max(0,left-8);
  else if(right>box.scrollLeft+box.clientWidth)box.scrollLeft=right-box.clientWidth+8;
 },[value,tabs.length]);
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  const next=macTabKeyTarget(event.key,tabs.findIndex(tab=>tab.id===value),tabs.length),target=next===null?undefined:tabs[next];
  if(!target)return;
  event.preventDefault();
  onChange(target.id);
  strip.current?.querySelector<HTMLElement>('#'+CSS.escape(macTabId(idBase,target.id)))?.focus();
 };
 return <div ref={strip} className={'mac-tabs'+(className?' '+className:'')} role="tablist" aria-label={label} onKeyDown={keys}>
  {tabs.map(tab=><button key={tab.id} type="button" role="tab" id={macTabId(idBase,tab.id)} aria-selected={tab.id===value} aria-controls={macTabPanelId(idBase,tab.id)} tabIndex={tab.id===value?0:-1} data-tab={tab.id} onClick={()=>onChange(tab.id)}>
   <span>{tab.label}</span>
   {tab.count!==undefined&&<span className="mac-tab-count">{tab.count}</span>}
   {tab.mark&&<span className="mac-dot" role="img" aria-label={tab.mark} title={tab.mark}/>}
  </button>)}
 </div>;
}

/**
 * One tab's panel. Inactive panels stay mounted and hidden, so a value being typed in one tab is still there after a look at another.
 */
export function MacTabPanel({idBase,id,active,children,className}:{idBase:string;id:string;active:boolean;children:ReactNode;className?:string}){
 return <div role="tabpanel" id={macTabPanelId(idBase,id)} aria-labelledby={macTabId(idBase,id)} hidden={!active} className={'mac-tab-panel'+(className?' '+className:'')}>{children}</div>;
}
