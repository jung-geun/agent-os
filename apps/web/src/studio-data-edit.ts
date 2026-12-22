import type {StudioData} from '@agent-os/contracts/studio';
import type {ChartData} from './studio-chart.tsx';
import {EditProblem,type Area,type Point} from './studio-sheet-edit.ts';

/* What the data editor does to a table and its charts (docs/artifacts.md): pure functions, each answers new data. */
export type Column=StudioData['columns'][number];
export type DataChart=NonNullable<StudioData['charts']>[number];
type Scalar=StudioData['rows'][number][number];
export const dataLimits={rows:50_000,columns:200,charts:50} as const;
export const columnTypes:readonly {value:Column['type'];label:string}[]=[{value:'text',label:'글'},{value:'number',label:'숫자'},{value:'boolean',label:'예/아니요'},{value:'date',label:'날짜'}];
export const chartTypes:readonly {value:DataChart['type'];label:string}[]=[{value:'bar',label:'막대'},{value:'line',label:'선'},{value:'area',label:'영역'},{value:'pie',label:'원'},{value:'scatter',label:'분산'}];
export const chartRows=1_000;

export const columnTitle=(data:StudioData,key:string)=>data.columns.find(column=>column.key===key)?.label||key;
/** The charts of a data artifact with their numbers, from the first rows. */
export const chartsOf=(data:StudioData):ChartData[]=>(data.charts??[]).map(chart=>{
 const at=(key:string)=>data.columns.findIndex(column=>column.key===key),rows=data.rows.slice(0,chartRows),x=at(chart.x);
 return {type:chart.type,title:chart.title,categories:rows.map(row=>String(row[x]??'')),series:chart.y.map(key=>{const y=at(key);return {name:columnTitle(data,key),values:rows.map(row=>typeof row[y]==='number'?row[y]:null)};})};
});

/** Typed text as a value of a column. What does not fit the column's type stays as text: nothing typed is lost. */
export function readValue(text:string,type:Column['type']):Scalar{
 if(text==='')return null;
 if(text.length>32_000)throw new EditProblem('한 칸에는 32,000자까지 넣을 수 있습니다.');
 const trimmed=text.trim();
 if(type==='number'){const number=Number(trimmed.replaceAll(',',''));return trimmed&&Number.isFinite(number)?number:text;}
 if(type==='boolean')return /^(?:true|예|참|y|yes)$/i.test(trimmed)?true:/^(?:false|아니요|거짓|n|no)$/i.test(trimmed)?false:text;
 return text;
}
export const valueText=(value:Scalar):string=>value === null?'':typeof value==='boolean'?value?'TRUE':'FALSE':String(value);
const emptyRow=(data:StudioData):Scalar[]=>data.columns.map(()=>null);

/** Puts texts from `at` on. Rows below the table are added; columns are not. */
export function putValues(data:StudioData,at:Point,rows:readonly (readonly string[])[]):StudioData{
 if(at.row+rows.length>dataLimits.rows)throw new EditProblem('행은 '+dataLimits.rows.toLocaleString('ko-KR')+'개까지입니다. 바꾸지 않았습니다.');
 if(rows.some(row=>at.column+row.length>data.columns.length))throw new EditProblem('붙여넣을 열이 표보다 많습니다. 먼저 열을 추가하세요.');
 const next=[...data.rows];
 while(next.length<at.row+rows.length)next.push(emptyRow(data));
 rows.forEach((row,r)=>{const line=[...next[at.row+r]!];row.forEach((text,c)=>{line[at.column+c]=readValue(text,data.columns[at.column+c]!.type);});next[at.row+r]=line;});
 return {...data,rows:next};
}
export const clearValues=(data:StudioData,area:Area):StudioData=>({...data,rows:data.rows.map((row,index)=>index>=area.top&&index<=area.bottom?row.map((value,column)=>column>=area.left&&column<=area.right?null:value):row)});
const put=<T,>(items:readonly T[],at:number,item:T):T[]=>[...items.slice(0,at),item,...items.slice(at)],drop=<T,>(items:readonly T[],at:number):T[]=>items.filter((_,index)=>index!==at);
export function addRow(data:StudioData,at:number):StudioData{
 if(data.rows.length>=dataLimits.rows)throw new EditProblem('행은 '+dataLimits.rows.toLocaleString('ko-KR')+'개까지입니다.');
 return {...data,rows:put(data.rows,at,emptyRow(data))};
}
export const removeRows=(data:StudioData,from:number,to:number):StudioData=>({...data,rows:data.rows.filter((_,index)=>index<from||index>to)});
export function addColumn(data:StudioData,at:number):StudioData{
 if(data.columns.length>=dataLimits.columns)throw new EditProblem('열은 '+dataLimits.columns+'개까지입니다.');
 const used=new Set(data.columns.map(column=>column.key));let number=data.columns.length+1;while(used.has('col'+number))number++;
 return {...data,columns:put<Column>(data.columns,at,{key:'col'+number,label:'열 '+number,type:'text'}),rows:data.rows.map(row=>put<Scalar>(row,at,null))};
}
/** A chart loses the deleted column; one that is left without an axis or a value goes too (`charts`: how many). */
export function removeColumn(data:StudioData,at:number):{data:StudioData;charts:number}{
 if(data.columns.length<2)throw new EditProblem('마지막 열은 지울 수 없습니다.');
 const {key}=data.columns[at]!,charts=(data.charts??[]).map(chart=>({...chart,y:chart.y.filter(item=>item!==key)})).filter(chart=>chart.x!==key&&chart.y.length);
 return {data:{...data,columns:drop(data.columns,at),rows:data.rows.map(row=>drop(row,at)),...data.charts?{charts}:{}},charts:(data.charts?.length??0)-charts.length};
}
export function changeColumn(data:StudioData,at:number,patch:Partial<Pick<Column,'label'|'type'>>):StudioData{
 const old=data.columns[at]!,columns=data.columns.map((column,index)=>index===at?{...column,...patch}:column),type=patch.type;
 return {...data,columns,rows:type&&type!==old.type?data.rows.map(row=>row.map((value,index)=>index===at?readValue(valueText(value),type):value)):data.rows};
}
export function addChart(data:StudioData):StudioData{
 if((data.charts?.length??0)>=dataLimits.charts)throw new EditProblem('차트는 '+dataLimits.charts+'개까지입니다.');
 const x=data.columns.find(column=>column.type!=='number')??data.columns[0]!,y=data.columns.find(column=>column.type==='number'&&column!==x)??data.columns.find(column=>column!==x)??x;
 return {...data,charts:[...data.charts??[],{type:'bar',x:x.key,y:[y.key]}]};
}
export const changeChart=(data:StudioData,at:number,patch:Partial<DataChart>|null):StudioData=>({...data,charts:(data.charts??[]).flatMap((chart,index)=>index!==at?[chart]:patch?[{...chart,...patch}]:[])});
