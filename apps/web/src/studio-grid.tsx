import {memo,useCallback,useEffect,useLayoutEffect,useRef,useState,type ClipboardEvent,type CSSProperties,type KeyboardEvent,type ReactNode} from 'react';
import {Pager} from './studio-render.tsx';
import {areaOf,type Area,type Point} from './studio-sheet-edit.ts';

/*
 * The table that is typed into (docs/artifacts.md), for spreadsheets, data tables and the numbers of a slide's chart. One text field moves
 * with the chosen cell and always has the focus, so typing (also through an input method such as Korean), pasting and screen readers
 * work the same in every cell. Enter, F2 or a double click edits what is there; typing replaces it.
 */
export interface GridCell {text:string;style?:CSSProperties;error?:boolean;title?:string}
export interface GridSelection {active:Point;anchor:Point}
export const firstCell:GridSelection={active:{row:0,column:0},anchor:{row:0,column:0}};
export const selectedArea=({active,anchor}:GridSelection)=>areaOf(active,anchor);
const pageRows=100,pageColumns=40;

export interface GridProps {
 label:string;
 /** What is drawn at least; the page of the chosen cell is always drawn. */
 rows:number;columns:number;
 /** How far the choice may move. */
 maxRows:number;maxColumns:number;
 head:(column:number)=>ReactNode;rowHead?:(row:number)=>string;width?:(column:number)=>number|undefined;
 /** A cell's name for assistive technology and the field above the table ("B3"). */
 name:(at:Point)=>string;
 /** Must change when the content does: rows are drawn again only then. */
 cell:(row:number,column:number)=>GridCell|null;
 raw:(at:Point)=>string;
 selection:GridSelection;onSelect:(next:GridSelection)=>void;
 onCommit:(at:Point,text:string)=>void;onClear:(area:Area)=>void;
 onCopy?:(area:Area)=>string|null;onPaste?:(text:string,at:Point)=>void;
 /** Ctrl/⌘ + a letter that is not handled here (bold, italic); true when used. */
 onShortcut?:(key:string)=>boolean;
 /** Hides the field above the table. */
 compact?:boolean;
}
interface Draft {text:string;/** `type`: replaces the cell and arrows leave it; `edit`: arrows move in the text. */mode:'type'|'edit'}

interface RowProps {row:number;from:number;columns:number;head:string;cell:GridProps['cell'];active:number;left:number;right:number;field:ReactNode}
const GridRow=memo(function GridRow({row,from,columns,head,cell,active,left,right,field}:RowProps){
 return <tr aria-rowindex={row+2}><th scope="row">{head}</th>{Array.from({length:columns},(_,offset)=>{
  const column=from+offset,shown=cell(row,column),chosen=column===active,selected=chosen||column>=left&&column<=right;
  return <td key={column} role="gridcell" data-at={row+','+column} data-error={shown?.error?'':undefined} data-active={chosen||undefined} data-selected={selected&&!chosen||undefined} aria-selected={selected} title={shown?.title} style={shown?.style}><span className="studio-cell-text">{shown?.text}</span>{chosen&&field}</td>;
 })}</tr>;
});

export function EditGrid(props:GridProps){
 const {label,rows,columns,maxRows,maxColumns,head,width,name,cell,raw,selection,onSelect,onCommit,onClear,onCopy,onPaste,onShortcut,compact}=props,{active}=selection,area=selectedArea(selection);
 const [draft,setDraftState]=useState<Draft|null>(null),current=useRef<Draft|null>(null),root=useRef<HTMLDivElement>(null),field=useRef<HTMLInputElement>(null),bar=useRef<HTMLInputElement>(null),holds=useRef(false),caret=useRef(false),dragging=useRef(false);
 const setDraft=(next:Draft|null)=>{current.current=next;setDraftState(next);};
 const pages=Math.max(1,Math.ceil(Math.max(rows,active.row+1)/pageRows)),page=Math.floor(active.row/pageRows),first=page*pageRows,last=Math.min(maxRows,Math.max(first+1,Math.min(first+pageRows,Math.max(rows,active.row+1))));
 const sides=Math.max(1,Math.ceil(Math.max(columns,active.column+1)/pageColumns)),side=Math.floor(active.column/pageColumns),from=side*pageColumns,shown=Math.min(maxColumns-from,Math.max(1,Math.min(pageColumns,Math.max(columns,active.column+1)-from)));
 const rowHead=props.rowHead??((row:number)=>String(row+1));

 const commit=useCallback(()=>{const text=current.current?.text;if(text === undefined)return;current.current=null;setDraftState(null);onCommit(active,text);},[active,onCommit]);
 // A page that is being left: what is typed goes into the content first, so that the editor can keep it.
 useEffect(()=>{if(!draft)return;const keep=(event:Event)=>{commit();if(event.type==='beforeunload')event.preventDefault();};window.addEventListener('beforeunload',keep,true);window.addEventListener('pagehide',keep,true);return()=>{window.removeEventListener('beforeunload',keep,true);window.removeEventListener('pagehide',keep,true);};},[draft,commit]);
 const go=(row:number,column:number,extend=false)=>{
  const next={row:Math.min(maxRows-1,Math.max(0,row)),column:Math.min(maxColumns-1,Math.max(0,column))};
  onSelect({active:next,anchor:extend?selection.anchor:next});
 };
 // The field follows the choice while the table has the focus.
 useLayoutEffect(()=>{
  if(!holds.current)return;
  if(document.activeElement!==bar.current)field.current?.focus({preventScroll:true});
  field.current?.closest('td')?.scrollIntoView({block:'nearest',inline:'nearest'});
 },[active.row,active.column]);
 useEffect(()=>{if(caret.current){caret.current=false;const input=document.activeElement===bar.current?bar.current:field.current;input?.setSelectionRange(input.value.length,input.value.length);}},[draft]);
 const edit=()=>{caret.current=true;setDraft({text:raw(active),mode:'edit'});};

 const keys=(event:KeyboardEvent<HTMLInputElement>,inBar=false)=>{
  if(event.nativeEvent.isComposing)return;
  const control=event.ctrlKey||event.metaKey,{key,shiftKey:shift}=event,typing=current.current,use=()=>{event.preventDefault();event.stopPropagation();};
  if(typing){
   if(key==='Escape'){use();setDraft(null);if(inBar)field.current?.focus();return;}
   if(key==='Enter'){use();commit();holds.current=true;if(inBar)field.current?.focus();go(active.row+(shift?-1:1),active.column);return;}
   if(key==='Tab'){use();commit();holds.current=true;if(inBar)field.current?.focus();go(active.row,active.column+(shift?-1:1));return;}
   // Leaves the text alone: the first undo while typing gives the cell back.
   if(control&&key.toLowerCase()==='z'){use();setDraft(null);return;}
   const by=typing.mode==='type'&&!inBar&&!control&&!shift?{ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1]}[key]:undefined;
   if(by){use();commit();go(active.row+by[0]!,active.column+by[1]!);}
   return;
  }
  if(inBar)return;
  if(control){
   const letter=key.toLowerCase();
   if(letter==='a'){use();onSelect({active:{row:0,column:0},anchor:{row:Math.max(0,rows-1),column:Math.max(0,columns-1)}});}
   else if(key==='Home'){use();go(0,0,shift);}
   else if(key==='End'){use();go(rows-1,columns-1,shift);}
   else if(key.startsWith('Arrow')){use();go(key==='ArrowUp'?0:key==='ArrowDown'?rows-1:active.row,key==='ArrowLeft'?0:key==='ArrowRight'?columns-1:active.column,shift);}
   else if(!shift&&letter.length===1&&onShortcut?.(letter))use();
   return;
  }
  const by={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1],PageUp:[-20,0],PageDown:[20,0]}[key];
  if(by){use();go(active.row+by[0]!,active.column+by[1]!,shift);}
  else if(key==='Home'){use();go(active.row,0,shift);}
  else if(key==='End'){use();go(active.row,columns-1,shift);}
  else if(key==='Enter'||key==='F2'){use();edit();}
  else if(key==='Delete'||key==='Backspace'){use();onClear(area);}
  else if(key==='Escape'&&(area.top!==area.bottom||area.left!==area.right)){use();onSelect({active,anchor:active});}
 };
 const copy=(event:ClipboardEvent,cut:boolean)=>{
  if(current.current||event.target===bar.current||!onCopy)return;
  const text=onCopy(area);if(text === null)return;
  event.preventDefault();event.clipboardData.setData('text/plain',text);
  if(cut)onClear(area);
 };
 const paste=(event:ClipboardEvent)=>{
  if(current.current||event.target===bar.current||!onPaste)return;
  event.preventDefault();const text=event.clipboardData.getData('text/plain');if(text)onPaste(text,{row:area.top,column:area.left});
 };
 const cellOf=(target:EventTarget)=>{const at=target instanceof Element?target.closest('[data-at]')?.getAttribute('data-at')?.split(',').map(Number):null;return at?{row:at[0]!,column:at[1]!}:null;};
 useEffect(()=>{const stop=()=>{dragging.current=false;};window.addEventListener('mouseup',stop);return()=>window.removeEventListener('mouseup',stop);},[]);
 const input=<input ref={field} className="studio-cell-input" type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} data-editing={draft?'':undefined} aria-label={name(active)+(draft?' 편집':': '+(raw(active)||'빈 칸'))} value={draft?.text??''}
  onChange={event=>setDraft({text:event.target.value,mode:current.current?.mode??'type'})} onKeyDown={event=>keys(event)} onDoubleClick={()=>{if(!current.current)edit();}}/>;
 return <div ref={root} className="studio-edit-grid" onCopy={event=>copy(event,false)} onCut={event=>copy(event,true)} onPaste={paste} onFocus={()=>{holds.current=true;}}
  onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget)){holds.current=false;commit();}}}>
  {!compact&&<div className="studio-grid-bar"><output aria-label="선택한 칸">{area.top===area.bottom&&area.left===area.right?name(active):name({row:area.top,column:area.left})+':'+name({row:area.bottom,column:area.right})}</output>
   <input ref={bar} type="text" aria-label="칸의 내용" autoComplete="off" spellCheck={false} value={draft?.text??raw(active)} onChange={event=>setDraft({text:event.target.value,mode:'edit'})} onKeyDown={event=>keys(event,true)}/></div>}
  <div className="studio-grid-scroll" onMouseDown={event=>{
   const at=cellOf(event.target);if(!at||event.button!==0)return;
   if(at.row===active.row&&at.column===active.column&&!event.shiftKey&&event.target===field.current&&document.activeElement===field.current){dragging.current=!current.current;return;}
   event.preventDefault();commit();holds.current=true;dragging.current=true;
   onSelect({active:event.shiftKey?selection.active:at,anchor:at});
   if(at.row===active.row&&at.column===active.column)field.current?.focus({preventScroll:true});
  }} onMouseOver={event=>{if(!dragging.current||!(event.buttons&1)||current.current)return;const at=cellOf(event.target);if(at)onSelect({active:selection.active,anchor:at});}} onDoubleClick={event=>{const at=cellOf(event.target);if(at&&!current.current&&at.row===active.row&&at.column===active.column)edit();}}>
   <table className="studio-grid" style={compact?{minWidth:28+shown*52}:undefined} role="grid" aria-label={label} aria-multiselectable="true" aria-rowcount={Math.max(rows,active.row+1)+1}>
    <thead><tr aria-rowindex={1}><th aria-label="행"/>{Array.from({length:shown},(_,offset)=><th key={from+offset} scope="col" data-active={from+offset===active.column||undefined} style={{minWidth:width?.(from+offset)}}>{head(from+offset)}</th>)}</tr></thead>
    <tbody>{Array.from({length:last-first},(_,offset)=>{const row=first+offset,within=row>=area.top&&row<=area.bottom;return <GridRow key={row} row={row} from={from} columns={shown} head={rowHead(row)} cell={cell} active={row===active.row?active.column:-1} left={within?area.left:1} right={within?area.right:0} field={row===active.row?input:null}/>;})}</tbody>
   </table>
  </div>
  {(pages>1||sides>1)&&<div className="studio-grid-pages"><Pager page={page} pages={pages} label="행 쪽 이동" onPage={next=>go(next*pageRows,active.column)}/><Pager page={side} pages={sides} label="열 쪽 이동" onPage={next=>go(active.row,next*pageColumns)}/></div>}
 </div>;
}
