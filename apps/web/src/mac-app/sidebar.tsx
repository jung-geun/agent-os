import {useId,type KeyboardEvent,type ReactNode} from 'react';
import {Link} from 'react-router';

export interface MacSourceItem{
 id:string;
 label:ReactNode;
 /** Plain text of the label when `label` is not a string (search results, tooltips). */
 text?:string;
 icon?:ReactNode;
 /** Count or short status at the end of the row. */
 badge?:ReactNode;
 /** A router link, or a button calling onSelect(id). */
 to?:string;
 state?:unknown;
}
export interface MacSourceGroup{id:string;title?:string;items:readonly MacSourceItem[]}

/** Up/Down/Home/End move between items of a source list (focus follows the keys, selection follows focus like macOS). */
function moveSelection(event:KeyboardEvent<HTMLElement>,activate:boolean){
 if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
 const items=[...event.currentTarget.querySelectorAll<HTMLElement>('[data-mac-item]')].filter(item=>item.getClientRects().length>0);
 const index=items.findIndex(item=>item===document.activeElement);
 if(index<0)return;
 const next=event.key==='Home'?items[0]:event.key==='End'?items.at(-1):items[index+(event.key==='ArrowDown'?1:-1)];
 if(!next)return;
 event.preventDefault();next.focus();
 if(activate)next.click();
}

/**
 * The sidebar's source list: optional group captions, each item an icon, a name and a count badge; the selected one is the
 * accent-coloured rounded row (aria-current). Items are links (`to`) or buttons (onSelect). One tab stop: the selected item.
 */
export function MacSourceList({groups,selected,onSelect,label,activateOnArrow=true,tabs}:{groups:readonly MacSourceGroup[];selected:string|null;onSelect?:(id:string)=>void;label?:string;activateOnArrow?:boolean;
 /** The list switches views of one panel: a vertical tablist (role=tab, aria-selected, aria-controls) instead of navigation items. */
 tabs?:{id:(item:string)=>string;panel:(item:string)=>string}}){
 const base=useId();
 const visible=groups.filter(group=>group.items.length>0);
 const tabStop=visible.flatMap(group=>group.items).some(item=>item.id===selected)?selected:visible[0]?.items[0]?.id;
 if(tabs)return <div className="mac-source-list" role="tablist" aria-orientation="vertical" aria-label={label} onKeyDown={event=>moveSelection(event,activateOnArrow)}>
  {visible.map(group=><div key={group.id} className="mac-source-group" role="presentation"><div role="presentation" className="mac-source-tabs">{group.items.map(item=>
   <button key={item.id} type="button" role="tab" id={tabs.id(item.id)} aria-controls={tabs.panel(item.id)} aria-selected={item.id===selected} className="mac-source-item" data-mac-item={item.id} tabIndex={item.id===tabStop?0:-1} onClick={()=>onSelect?.(item.id)}>
    {item.icon&&<span className="mac-source-icon">{item.icon}</span>}<span className="mac-source-label">{item.label}</span>{item.badge!==undefined&&item.badge!==null&&<span className="mac-source-badge">{item.badge}</span>}
   </button>)}</div></div>)}
 </div>;
 return <div className="mac-source-list" role={label?'group':undefined} aria-label={label} onKeyDown={event=>moveSelection(event,activateOnArrow)}>
  {visible.map(group=>{const title=group.title?base+group.id:undefined;return <div key={group.id} className="mac-source-group">
   {group.title&&<div className="mac-source-group-title" id={title}>{group.title}</div>}
   <ul aria-labelledby={title}>{group.items.map(item=>{
    const current=item.id===selected,inner=<>{item.icon&&<span className="mac-source-icon">{item.icon}</span>}<span className="mac-source-label">{item.label}</span>{item.badge!==undefined&&item.badge!==null&&<span className="mac-source-badge">{item.badge}</span>}</>;
    const common={className:'mac-source-item','data-mac-item':item.id,tabIndex:item.id===tabStop?0:-1,title:item.text??(typeof item.label==='string'?item.label:undefined)};
    return <li key={item.id}>{item.to!==undefined
     ?<Link to={item.to} state={item.state} aria-current={current?'page':undefined} onClick={()=>onSelect?.(item.id)} {...common}>{inner}</Link>
     :<button type="button" aria-current={current?'true':undefined} onClick={()=>onSelect?.(item.id)} {...common}>{inner}</button>}</li>;
   })}</ul>
  </div>;})}
 </div>;
}
