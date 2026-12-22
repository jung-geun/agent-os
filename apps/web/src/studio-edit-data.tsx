import {useCallback,useMemo,useState} from 'react';
import type {StudioData} from '@agent-os/contracts/studio';
import {Chart} from './studio-chart.tsx';
import {delimitedText,plainText,readDelimited} from './studio-csv.ts';
import {addChart,addColumn,addRow,changeChart,changeColumn,chartRows,chartsOf,chartTypes,clearValues,columnTypes,dataLimits,putValues,removeColumn,removeRows,valueText} from './studio-data-edit.ts';
import {attempt,ChoiceRow,FieldRow,TextRow,ToolButton,ToolGroup,type EditorProps} from './studio-edit-parts.tsx';
import {EditGrid,firstCell,selectedArea,type GridSelection} from './studio-grid.tsx';
import {formatCell} from './studio-sheet.ts';

/* The data editor (docs/artifacts.md): one table and the charts drawn from its columns. The row under the last one adds a row when typed into. */
export function DataEditor({value:data,change,notify}:EditorProps<StudioData>){
 const [selection,setSelection]=useState<GridSelection>(firstCell),{active}=selection,area=selectedArea(selection),column=data.columns[Math.min(active.column,data.columns.length-1)]!,at=data.columns.indexOf(column);
 const cell=useCallback((row:number,index:number)=>{const value=data.rows[row]?.[index];return value === undefined||value === null?null:{text:typeof value==='number'?value.toLocaleString('ko-KR',{maximumFractionDigits:10}):formatCell(value),style:{textAlign:typeof value==='number'?'right' as const:undefined}};},[data]);
 const charts=useMemo(()=>chartsOf(data),[data]),act=(work:(now:StudioData)=>StudioData)=>attempt(notify,()=>change(work)),options=data.columns.map(item=>({value:item.key,label:item.label||item.key}));
 const select=(row:number,index:number)=>{const next={row:Math.max(0,row),column:Math.max(0,index)};setSelection({active:next,anchor:next});};
 return <div className="studio-edit-data">
  <div className="studio-edit-tools">
   <ToolGroup label="행"><span>행</span><ToolButton label="위에 행 추가" onClick={()=>act(now=>addRow(now,Math.min(active.row,now.rows.length)))}>위 +</ToolButton><ToolButton label="아래에 행 추가" onClick={()=>{act(now=>addRow(now,Math.min(active.row+1,now.rows.length)));select(Math.min(active.row+1,data.rows.length),active.column);}}>아래 +</ToolButton><ToolButton label="행 삭제" disabled={area.top>=data.rows.length} onClick={()=>{act(now=>removeRows(now,area.top,area.bottom));select(area.top,active.column);}}>삭제</ToolButton></ToolGroup>
   <ToolGroup label="열"><span>열</span><ToolButton label="왼쪽에 열 추가" onClick={()=>act(now=>addColumn(now,at))}>왼쪽 +</ToolButton><ToolButton label="오른쪽에 열 추가" onClick={()=>{act(now=>addColumn(now,at+1));select(active.row,at+1);}}>오른쪽 +</ToolButton><ToolButton label="열 삭제" disabled={data.columns.length<2} onClick={()=>attempt(notify,()=>{const next=removeColumn(data,at);change(next.data);select(active.row,Math.min(at,next.data.columns.length-1));if(next.charts)notify('이 열만 쓰던 차트 '+next.charts+'개도 지웠습니다. 실행 취소로 되돌릴 수 있습니다.');})}>삭제</ToolButton></ToolGroup>
  </div>
  <div className="studio-edit-fields" role="group" aria-label="선택한 열">
   <TextRow label="열 이름" max={200} value={column.label??column.key} onChange={label=>change(now=>changeColumn(now,at,{label}),'column-name-'+column.key)}/>
   <ChoiceRow label="열 종류" value={column.type} options={columnTypes} onChange={type=>act(now=>changeColumn(now,at,{type}))}/>
  </div>
  <EditGrid label="데이터 표" rows={Math.min(dataLimits.rows,data.rows.length+1)} columns={data.columns.length} maxRows={Math.min(dataLimits.rows,data.rows.length+1)} maxColumns={data.columns.length} head={index=>data.columns[index]!.label||data.columns[index]!.key}
   rowHead={row=>row<data.rows.length?String(row+1):'새 행'} name={point=>(data.columns[point.column]?.label||data.columns[point.column]?.key||'')+' '+(point.row+1)+'행'} cell={cell} raw={point=>valueText(data.rows[point.row]?.[point.column]??null)} selection={{active:{row:Math.min(active.row,data.rows.length),column:Math.min(active.column,data.columns.length-1)},anchor:{row:Math.min(selection.anchor.row,data.rows.length),column:Math.min(selection.anchor.column,data.columns.length-1)}}} onSelect={setSelection}
   onCommit={(point,text)=>{if(text!==valueText(data.rows[point.row]?.[point.column]??null))act(now=>putValues(now,point,[[text]]));}} onClear={cleared=>act(now=>clearValues(now,cleared))}
   onCopy={taken=>delimitedText(data.rows.slice(taken.top,taken.bottom+1).map(row=>row.slice(taken.left,taken.right+1)),'\t','\n')}
   onPaste={(text,point)=>attempt(notify,()=>{const rows=readDelimited(text,{separator:'\t',limit:500_000}).map(row=>row.map(plainText));change(now=>putValues(now,point,rows));setSelection({active:point,anchor:{row:point.row+rows.length-1,column:point.column+Math.max(...rows.map(row=>row.length))-1}});})}/>
  <section className="studio-edit-charts" aria-label="차트"><header><h2>차트</h2><ToolButton onClick={()=>act(addChart)}>차트 추가</ToolButton></header>
   {!charts.length&&<p className="muted studio-note">아직 차트가 없습니다. 차트를 추가하고 종류와 열을 고르세요.</p>}
   {data.rows.length>chartRows&&charts.length>0&&<p className="muted studio-note">차트는 앞 {chartRows.toLocaleString('ko-KR')}행으로 그립니다.</p>}
   <ul>{(data.charts??[]).map((chart,index)=><li key={index}>
    <div className="studio-edit-fields" role="group" aria-label={'차트 '+(index+1)+' 설정'}>
     <TextRow label="제목" value={chart.title??''} onChange={title=>change(now=>changeChart(now,index,{title}),'chart-title-'+index)}/>
     <ChoiceRow label="종류" value={chart.type} options={chartTypes} onChange={type=>change(now=>changeChart(now,index,{type}))}/>
     <ChoiceRow label="가로축 열" value={chart.x} options={options} onChange={x=>change(now=>changeChart(now,index,{x}))}/>
     <FieldRow label={chart.type==='pie'?'값 열 (첫 번째만 그립니다)':'값 열'}>{id=><div id={id} className="studio-checks" role="group" aria-label="값 열">{data.columns.map(item=>{const on=chart.y.includes(item.key);return <label key={item.key}><input type="checkbox" checked={on} disabled={on&&chart.y.length===1||!on&&chart.y.length>=20} onChange={()=>change(now=>changeChart(now,index,{y:on?chart.y.filter(key=>key!==item.key):[...chart.y,item.key]}))}/>{item.label||item.key}</label>;})}</div>}</FieldRow>
     <ToolButton danger label={'차트 '+(index+1)+' 삭제'} onClick={()=>change(now=>changeChart(now,index,null))}>삭제</ToolButton>
    </div>
    <Chart chart={charts[index]!} path={'charts/'+(index+1)}/>
   </li>)}</ul>
  </section>
 </div>;
}
