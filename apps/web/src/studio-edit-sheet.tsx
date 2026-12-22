import {useCallback,useId,useMemo,useRef,useState} from 'react';
import type {StudioSpreadsheet} from '@agent-os/contracts/studio';
import {MacPopup,MacTabs,macTabId,macTabPanelId} from './mac-app/index.ts';
import {delimitedText,readDelimited} from './studio-csv.ts';
import {AskDialog,attempt,FileButton,ToolButton,ToolGroup,type EditorProps} from './studio-edit-parts.tsx';
import {EditGrid,firstCell,selectedArea,type GridSelection} from './studio-grid.tsx';
import {importSheetFile} from './studio-import.ts';
import {cellStyle} from './studio-render.tsx';
import {columnName,evaluateBook,formatCell,usedRange} from './studio-sheet.ts';
import {addressOf,addSheets,areaValues,clearArea,copyCells,EditProblem,formatArea,freeName,inputText,moveLines,numberFormats,pasteCopied,putTexts,removeSheet,renameSheet,sheetLimits,type Axis,type CellFormat,type Copied} from './studio-sheet-edit.ts';

/* The spreadsheet editor (docs/artifacts.md): studio-grid.tsx on studio-sheet-edit.ts. */
export function SheetEditor({value:book,change,notify}:EditorProps<StudioSpreadsheet>){
 const [at,setAt]=useState(0),[selection,setSelection]=useState<GridSelection>(firstCell),[dialog,setDialog]=useState(false),[busy,setBusy]=useState(false),copied=useRef<Copied|null>(null),base=useId();
 const index=Math.min(at,book.sheets.length-1),sheet=book.sheets[index]!,area=selectedArea(selection),{active}=selection;
 const value=useMemo(()=>evaluateBook(book),[book]),used=useMemo(()=>usedRange(sheet),[sheet]);
 const cell=useCallback((row:number,column:number)=>{
  const address=addressOf(row,column),item=sheet.cells[address];if(!item)return null;
  const result=value(sheet.name,address);
  return {text:result.error??formatCell(result.value,item.format?.number),style:cellStyle(item.format,result.value),error:!!result.error,...item.formula?{title:item.formula+(result.from==='stored'?' (저장된 값)':result.from==='text'?' (계산하지 않는 수식)':'')}:{}};
 },[sheet,value]);
 const act=(work:(now:StudioSpreadsheet)=>StudioSpreadsheet)=>attempt(notify,()=>change(work));
 const current=sheet.cells[addressOf(active.row,active.column)]?.format,format=(patch:{[K in keyof CellFormat]?:CellFormat[K]|undefined})=>act(now=>formatArea(now,index,area,patch));
 const lines=(axis:Axis,place:'before'|'after'|'delete')=>{
  const [first,last]=axis==='row'?[area.top,area.bottom]:[area.left,area.right],count=last-first+1;
  act(now=>moveLines(now,index,axis,place==='after'?last+1:first,place==='delete'?-count:count));
  if(place==='after'){const next={...active,[axis]:last+1};setSelection({active:next,anchor:next});}
  else setSelection({active:{...active,[axis]:first},anchor:{...active,[axis]:first}});
 };
 const show=(next:number)=>{setAt(next);setSelection(firstCell);};
 const pickFile=async(file:File)=>{setBusy(true);try{const {book:made,notes}=await importSheetFile(file);change(now=>addSheets(now,made.sheets));show(book.sheets.length);notify('“'+file.name+'”의 시트 '+made.sheets.length+'개를 추가했습니다. '+notes.join(' '));}catch(reason){notify(reason instanceof Error?reason.message:'파일을 읽지 못했습니다.');}finally{setBusy(false);}};
 const formats=numberFormats.some(item=>item.value===(current?.number??''))?numberFormats:[...numberFormats,{value:current!.number!,label:current!.number!}];
 const alignments:readonly {value:''|'left'|'center'|'right';label:string}[]=[{value:'',label:'자동 맞춤'},{value:'left',label:'왼쪽'},{value:'center',label:'가운데'},{value:'right',label:'오른쪽'}];
 return <div className="studio-edit-sheet">
  <div className="studio-edit-tools">
   <ToolGroup label="서식"><MacPopup label="숫자 형식" value={current?.number??''} options={formats} onChange={number=>format({number:number||undefined})}/><ToolButton label="굵게" pressed={!!current?.bold} onClick={()=>format({bold:current?.bold?undefined:true})}><b>가</b></ToolButton><ToolButton label="기울임" pressed={!!current?.italic} onClick={()=>format({italic:current?.italic?undefined:true})}><i>가</i></ToolButton><MacPopup label="맞춤" value={current?.align??''} options={alignments} onChange={align=>format({align:align||undefined})}/></ToolGroup>
   <ToolGroup label="행"><span>행</span><ToolButton label="위에 행 추가" onClick={()=>lines('row','before')}>위 +</ToolButton><ToolButton label="아래에 행 추가" onClick={()=>lines('row','after')}>아래 +</ToolButton><ToolButton label="행 삭제" onClick={()=>lines('row','delete')}>삭제</ToolButton></ToolGroup>
   <ToolGroup label="열"><span>열</span><ToolButton label="왼쪽에 열 추가" onClick={()=>lines('column','before')}>왼쪽 +</ToolButton><ToolButton label="오른쪽에 열 추가" onClick={()=>lines('column','after')}>오른쪽 +</ToolButton><ToolButton label="열 삭제" onClick={()=>lines('column','delete')}>삭제</ToolButton></ToolGroup>
   <ToolGroup label="시트"><span>시트</span><ToolButton label="시트 추가" onClick={()=>attempt(notify,()=>{change(now=>addSheets(now,[{name:freeName(now,'Sheet'+(now.sheets.length+1)),cells:{}}]));show(book.sheets.length);})}>추가</ToolButton><ToolButton label="시트 이름 바꾸기" onClick={()=>setDialog(true)}>이름</ToolButton><ToolButton label="시트 삭제" disabled={book.sheets.length<2} onClick={()=>{act(now=>removeSheet(now,index));show(Math.max(0,index-1));notify('“'+sheet.name+'” 시트를 지웠습니다. 실행 취소로 되돌릴 수 있습니다.');}}>삭제</ToolButton><FileButton accept=".csv,.tsv,.txt,.xlsx,.xlsm" label="CSV·XLSX 가져오기" disabled={busy} onFile={file=>void pickFile(file)}>{busy?'읽는 중…':'가져오기'}</FileButton></ToolGroup>
  </div>
  <MacTabs idBase={base} label="시트" tabs={book.sheets.map((item,tab)=>({id:String(tab),label:item.name}))} value={String(index)} onChange={tab=>show(Number(tab))}/>
  <div className="studio-edit-main" role="tabpanel" id={macTabPanelId(base,String(index))} aria-labelledby={macTabId(base,String(index))}>
   <EditGrid key={index} label={sheet.name+' 시트'} rows={Math.min(sheetLimits.rows,Math.max(used.rows+10,24))} columns={Math.min(sheetLimits.columns,Math.max(used.columns+1,8))} maxRows={sheetLimits.rows} maxColumns={sheetLimits.columns}
    head={columnName} width={column=>sheet.columnWidths?.[columnName(column)]} name={point=>addressOf(point.row,point.column)} cell={cell} raw={point=>inputText(sheet.cells[addressOf(point.row,point.column)])} selection={selection} onSelect={setSelection}
    onCommit={(point,text)=>{if(text!==inputText(sheet.cells[addressOf(point.row,point.column)]))act(now=>putTexts(now,index,point,[[text]]));}} onClear={cleared=>act(now=>clearArea(now,index,cleared))}
    onCopy={taken=>{try{const text=delimitedText(areaValues(book,index,taken),'\t','\n');copied.current={text,area:taken,cells:copyCells(book,index,taken)};return text;}catch(reason){notify(reason instanceof Error?reason.message:'복사하지 못했습니다.');return null;}}}
    onPaste={(text,point)=>attempt(notify,()=>{
     const own=copied.current&&copied.current.text===text.replaceAll('\r\n','\n')?copied.current:null,rows=own?null:readDelimited(text,{separator:'\t'});
     if(!own&&!rows!.length)throw new EditProblem('붙여넣을 내용이 없습니다.');
     change(now=>own?pasteCopied(now,index,point,own):putTexts(now,index,point,rows!));
     const height=own?own.cells.length:rows!.length,width=own?own.cells[0]!.length:Math.max(...rows!.map(row=>row.length));
     setSelection({active:point,anchor:{row:point.row+height-1,column:point.column+width-1}});
    })}
    onShortcut={key=>{if(key==='b'){format({bold:current?.bold?undefined:true});return true;}if(key==='i'){format({italic:current?.italic?undefined:true});return true;}return false;}}/>
  </div>
  {dialog&&<AskDialog title="시트 이름 바꾸기" action="바꾸기" fields={[{label:'시트 이름',value:sheet.name}]} onClose={()=>setDialog(false)} check={([name])=>{try{renameSheet(book,index,name!);return null;}catch(reason){return reason instanceof Error?reason.message:'바꾸지 못했습니다.';}}} onDone={([name])=>{setDialog(false);act(now=>renameSheet(now,index,name!));}}/>}
 </div>;
}
