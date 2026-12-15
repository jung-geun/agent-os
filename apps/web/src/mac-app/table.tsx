import {useMemo,useState,type KeyboardEvent,type MouseEvent,type ReactNode} from 'react';

export interface MacColumn<T>{
 key:string;
 label:string;
 render:(row:T)=>ReactNode;
 /** Makes the column sortable by its header. */
 sortValue?:(row:T)=>string|number|null;
 align?:'start'|'end';
 /** Keeps the cell on one line. */
 nowrap?:boolean;
 /** The header sorts through the table's controlled `sort`/`onSortChange` (the caller orders the rows) instead of `sortValue`. */
 sortable?:boolean;
 /** An actions column: the header text is visually hidden and a narrow card shows the cell without a label. */
 hideLabel?:boolean;
 /** Extra class of the column's cells (and header), e.g. a wide command-line column. */
 className?:string;
}
export interface MacTableSort{key:string;direction:'ascending'|'descending'}

/**
 * List-view table: column headers sort (click again to reverse), rows select on click or with ↑/↓ (accent-coloured row, no zebra
 * stripes), Enter or a double click opens (onOpen), and onContextMenu receives the row for a context menu. Without onSelect it is a
 * plain table. Keys pressed inside a control in a row (a button in a cell) stay with that control.
 * Controlled sorting: pass `sort` and `onSortChange` (a header click reports its column key) and order `rows` yourself — a tree or a
 * list that is sorted and capped elsewhere. `onMenuKey` is the keyboard way to the context menu (the Menu key, Shift+F10).
 */
export function MacTable<T>({caption,columns,rows,rowKey,selected,onSelect,onOpen,onContextMenu,onMenuKey,initialSort,sort:controlledSort,onSortChange,empty,className}:{
 caption:string;columns:readonly MacColumn<T>[];rows:readonly T[];rowKey:(row:T)=>string;selected?:string|null;onSelect?:(key:string,row:T)=>void;
 onOpen?:(row:T)=>void;onContextMenu?:(row:T,event:MouseEvent<HTMLTableRowElement>)=>void;onMenuKey?:(row:T,element:HTMLTableRowElement)=>void;initialSort?:MacTableSort;
 sort?:MacTableSort|null;onSortChange?:(key:string)=>void;empty?:ReactNode;className?:string;
}){
 const [ownSort,setSort]=useState<MacTableSort|null>(initialSort??null);
 const controlled=onSortChange!==undefined,sort=controlled?controlledSort??null:ownSort;
 const sorted=useMemo(()=>{
  const column=sort&&columns.find(entry=>entry.key===sort.key);
  if(controlled||!sort||!column?.sortValue)return rows;
  const value=column.sortValue,factor=sort.direction==='ascending'?1:-1;
  return [...rows].sort((a,b)=>{const x=value(a),y=value(b);if(x===y)return 0;if(x===null)return 1;if(y===null)return -1;return (typeof x==='number'&&typeof y==='number'?x-y:String(x).localeCompare(String(y),'ko'))*factor;});
 },[rows,columns,sort,controlled]);
 if(!rows.length&&empty)return <>{empty}</>;
 const selectable=!!onSelect;
 const keyDown=(event:KeyboardEvent<HTMLTableRowElement>,index:number)=>{
  if(event.target!==event.currentTarget)return;
  const row=sorted[index]!;
  if(onMenuKey&&(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10'))){event.preventDefault();onMenuKey(row,event.currentTarget);return;}
  if(event.key==='Enter'&&onOpen){event.preventDefault();onOpen(row);return;}
  if(event.key===' '&&onSelect){event.preventDefault();onSelect(rowKey(row),row);return;}
  const target=event.key==='ArrowDown'?index+1:event.key==='ArrowUp'?index-1:event.key==='Home'?0:event.key==='End'?sorted.length-1:-1;
  if(target<0||target>=sorted.length)return;
  event.preventDefault();
  const next=sorted[target]!;onSelect?.(rowKey(next),next);
  (event.currentTarget.parentElement?.children[target] as HTMLElement|undefined)?.focus();
 };
 const tabStop=selectable?(sorted.some(row=>rowKey(row)===selected)?selected:sorted[0]&&rowKey(sorted[0])):null;
 return <div className="mac-table-scroll"><table className={'mac-table'+(className?' '+className:'')} role={selectable?'grid':undefined} aria-rowcount={selectable?sorted.length+1:undefined}>
  <caption>{caption}</caption>
  <thead><tr>{columns.map(column=>{
   const sortable=controlled?!!column.sortable:!!column.sortValue,state=sort?.key===column.key?sort.direction:sortable?'none':undefined;
   return <th key={column.key} scope="col" aria-sort={state} data-align={column.align} data-col={column.key} className={column.className}>
    {sortable?<button type="button" onClick={()=>controlled?onSortChange(column.key):setSort(current=>({key:column.key,direction:current?.key===column.key&&current.direction==='ascending'?'descending':'ascending'}))}>
     {column.label}{state&&state!=='none'&&<span className="mac-table-sort" aria-hidden="true">{state==='ascending'?'▲':'▼'}</span>}
    </button>:<span className={column.hideLabel?'mac-sr-only':undefined}>{column.label}</span>}
   </th>;
  })}</tr></thead>
  <tbody>{sorted.map((row,index)=>{const key=rowKey(row);return <tr key={key} aria-selected={selectable?key===selected:undefined} tabIndex={selectable?(key===tabStop?0:-1):undefined}
   onClick={selectable?()=>onSelect!(key,row):undefined} onDoubleClick={onOpen?()=>onOpen(row):undefined} onKeyDown={selectable||onOpen?event=>keyDown(event,index):undefined}
   onContextMenu={onContextMenu?event=>{onSelect?.(key,row);onContextMenu(row,event);}:undefined}>
   {columns.map((column,index)=><td key={column.key} data-label={index&&!column.hideLabel?column.label:undefined} data-col={column.key} data-align={column.align} className={[column.nowrap?'nowrap':'',column.className??''].filter(Boolean).join(' ')||undefined} role={selectable?'gridcell':undefined}>{column.render(row)}</td>)}
  </tr>;})}</tbody>
 </table></div>;
}
