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
}
export interface MacTableSort{key:string;direction:'ascending'|'descending'}

/**
 * List-view table: column headers sort (click again to reverse), rows select on click or with ↑/↓ (accent-coloured row, no zebra
 * stripes), Enter or a double click opens (onOpen), and onContextMenu receives the row for a context menu. Without onSelect it is a
 * plain table.
 */
export function MacTable<T>({caption,columns,rows,rowKey,selected,onSelect,onOpen,onContextMenu,initialSort,empty}:{
 caption:string;columns:readonly MacColumn<T>[];rows:readonly T[];rowKey:(row:T)=>string;selected?:string|null;onSelect?:(key:string,row:T)=>void;
 onOpen?:(row:T)=>void;onContextMenu?:(row:T,event:MouseEvent<HTMLTableRowElement>)=>void;initialSort?:MacTableSort;empty?:ReactNode;
}){
 const [sort,setSort]=useState<MacTableSort|null>(initialSort??null);
 const sorted=useMemo(()=>{
  const column=sort&&columns.find(entry=>entry.key===sort.key);
  if(!sort||!column?.sortValue)return rows;
  const value=column.sortValue,factor=sort.direction==='ascending'?1:-1;
  return [...rows].sort((a,b)=>{const x=value(a),y=value(b);if(x===y)return 0;if(x===null)return 1;if(y===null)return -1;return (typeof x==='number'&&typeof y==='number'?x-y:String(x).localeCompare(String(y),'ko'))*factor;});
 },[rows,columns,sort]);
 if(!rows.length&&empty)return <>{empty}</>;
 const selectable=!!onSelect;
 const keyDown=(event:KeyboardEvent<HTMLTableRowElement>,index:number)=>{
  const row=sorted[index]!;
  if(event.key==='Enter'&&onOpen){event.preventDefault();onOpen(row);return;}
  if(event.key===' '&&onSelect){event.preventDefault();onSelect(rowKey(row),row);return;}
  const target=event.key==='ArrowDown'?index+1:event.key==='ArrowUp'?index-1:event.key==='Home'?0:event.key==='End'?sorted.length-1:-1;
  if(target<0||target>=sorted.length)return;
  event.preventDefault();
  const next=sorted[target]!;onSelect?.(rowKey(next),next);
  (event.currentTarget.parentElement?.children[target] as HTMLElement|undefined)?.focus();
 };
 const tabStop=selectable?(sorted.some(row=>rowKey(row)===selected)?selected:sorted[0]&&rowKey(sorted[0])):null;
 return <div className="mac-table-scroll"><table className="mac-table" role={selectable?'grid':undefined} aria-rowcount={selectable?sorted.length+1:undefined}>
  <caption>{caption}</caption>
  <thead><tr>{columns.map(column=>{
   const state=sort?.key===column.key?sort.direction:column.sortValue?'none':undefined;
   return <th key={column.key} scope="col" aria-sort={state} data-align={column.align}>
    {column.sortValue?<button type="button" onClick={()=>setSort(current=>({key:column.key,direction:current?.key===column.key&&current.direction==='ascending'?'descending':'ascending'}))}>
     {column.label}{state&&state!=='none'&&<span className="mac-table-sort" aria-hidden="true">{state==='ascending'?'▲':'▼'}</span>}
    </button>:<span>{column.label}</span>}
   </th>;
  })}</tr></thead>
  <tbody>{sorted.map((row,index)=>{const key=rowKey(row);return <tr key={key} aria-selected={selectable?key===selected:undefined} tabIndex={selectable?(key===tabStop?0:-1):undefined}
   onClick={selectable?()=>onSelect!(key,row):undefined} onDoubleClick={onOpen?()=>onOpen(row):undefined} onKeyDown={selectable||onOpen?event=>keyDown(event,index):undefined}
   onContextMenu={onContextMenu?event=>{onSelect?.(key,row);onContextMenu(row,event);}:undefined}>
   {columns.map((column,index)=><td key={column.key} data-label={index?column.label:undefined} data-align={column.align} className={column.nowrap?'nowrap':undefined} role={selectable?'gridcell':undefined}>{column.render(row)}</td>)}
  </tr>;})}</tbody>
 </table></div>;
}
