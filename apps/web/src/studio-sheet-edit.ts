import type {StudioSpreadsheet} from '@agent-os/contracts/studio';
import {cellAt,columnName,evaluateBook,formatCell} from './studio-sheet.ts';

/*
 * What the spreadsheet editor does to a workbook (docs/artifacts.md): pure functions, each answers a new workbook. Formulas follow the
 * cells they point at when rows, columns or sheets move.
 */
export type Sheet=StudioSpreadsheet['sheets'][number];
export type Cell=Sheet['cells'][string];
export type CellFormat=NonNullable<Cell['format']>;
export interface Point {row:number;column:number}
export interface Area {top:number;bottom:number;left:number;right:number}
export const sheetLimits={cells:50_000,rows:1_048_576,columns:16_384,sheets:50,formula:8_000,text:32_000} as const;
export class EditProblem extends Error{}
const refuse=(message:string):never=>{throw new EditProblem(message);};

export const addressOf=(row:number,column:number)=>columnName(column)+(row+1);
export const areaOf=(a:Point,b:Point):Area=>({top:Math.min(a.row,b.row),bottom:Math.max(a.row,b.row),left:Math.min(a.column,b.column),right:Math.max(a.column,b.column)});
const inside=(area:Area,at:Point)=>at.row>=area.top&&at.row<=area.bottom&&at.column>=area.left&&at.column<=area.right;

// ---- what is typed into a cell -------------------------------------------------------------------------------------------------------------

/** Typed text as a cell's content: `=…` is a formula, numbers, percentages and TRUE/FALSE are values, a leading apostrophe keeps text as text. */
export function readInput(text:string):Pick<Cell,'value'|'formula'>&{percent?:boolean}|null{
 if(text==='')return null;
 if(text.startsWith("'"))return {value:text.slice(1)};
 const trimmed=text.trim();
 if(/^=./s.test(trimmed)){if(trimmed.length>sheetLimits.formula)refuse('수식은 '+sheetLimits.formula.toLocaleString('ko-KR')+'자까지입니다.');return {formula:trimmed};}
 if(/^(?:true|false)$/i.test(trimmed))return {value:trimmed.toUpperCase()==='TRUE'};
 const match=/^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:e[+-]?\d{1,3})?)(%?)$/i.exec(trimmed);
 // More digits than a number keeps (card numbers, ids) and leading zeros (phone numbers) stay text.
 if(match&&/\d/.test(match[1]!)&&!/^[+-]?0\d/.test(trimmed)&&trimmed.replace(/\D/g,'').length<=15){
  const number=Number(match[1]!.replaceAll(',',''));
  if(Number.isFinite(number))return match[2]?{value:Number((number/100).toPrecision(15)),percent:true}:{value:number};
 }
 if(text.length>sheetLimits.text)refuse('한 칸에는 '+sheetLimits.text.toLocaleString('ko-KR')+'자까지 넣을 수 있습니다.');
 return {value:text};
}
/** The text that readInput turns back into the same cell. */
export function inputText(cell:Pick<Cell,'value'|'formula'>|undefined):string{
 if(!cell)return '';
 if(cell.formula !== undefined)return cell.formula;
 const value=cell.value;
 if(value === undefined||value === null)return '';
 if(typeof value==='boolean')return value?'TRUE':'FALSE';
 if(typeof value==='number')return String(value);
 const read=readInput(value);
 return read&&read.formula === undefined&&read.value===value?value:"'"+value;
}

// ---- changing cells -------------------------------------------------------------------------------------------------------------------------

const withSheet=(book:StudioSpreadsheet,index:number,change:(sheet:Sheet)=>Sheet):StudioSpreadsheet=>({sheets:book.sheets.map((sheet,at)=>at===index?change(sheet):sheet)});
const count=(book:StudioSpreadsheet)=>book.sheets.reduce((sum,sheet)=>sum+Object.keys(sheet.cells).length,0);
const checked=(book:StudioSpreadsheet)=>count(book)>sheetLimits.cells?refuse('셀은 모두 '+sheetLimits.cells.toLocaleString('ko-KR')+'개까지입니다. 바꾸지 않았습니다.'):book;
const tidy=(cell:Cell):Cell|null=>{const format=cell.format&&Object.values(cell.format).some(value=>value !== undefined)?cell.format:undefined;return cell.value === undefined&&cell.formula === undefined&&!format?null:{...cell.value === undefined?{}:{value:cell.value},...cell.formula === undefined?{}:{formula:cell.formula},...format?{format}:{}};};

/** Puts typed texts into cells from `at` on; an empty text clears a cell's content and keeps its format. */
export function putTexts(book:StudioSpreadsheet,index:number,at:Point,rows:readonly (readonly string[])[]):StudioSpreadsheet{
 return checked(withSheet(book,index,sheet=>{
  const cells={...sheet.cells};
  rows.forEach((row,r)=>row.forEach((text,c)=>{
   if(at.row+r>=sheetLimits.rows||at.column+c>=sheetLimits.columns)refuse('시트의 끝을 넘어갑니다. 바꾸지 않았습니다.');
   const address=addressOf(at.row+r,at.column+c),old=cells[address],read=readInput(text);
   const format=read?.percent&&!old?.format?.number?{...old?.format,number:Number.isInteger(Number(((read.value as number)*100).toPrecision(12)))?'0%':'0.00%'}:old?.format;
   const next=tidy({...read?read.formula === undefined?{value:read.value}:{formula:read.formula}:{},...format?{format}:{}});
   if(next)cells[address]=next;else delete cells[address];
  }));
  return {...sheet,cells};
 }));
}
const addressesIn=(sheet:Sheet,area:Area)=>Object.keys(sheet.cells).filter(address=>inside(area,cellAt(address)!));
export function clearArea(book:StudioSpreadsheet,index:number,area:Area):StudioSpreadsheet{
 return withSheet(book,index,sheet=>{const cells={...sheet.cells};for(const address of addressesIn(sheet,area)){const next=tidy(cells[address]!.format?{format:cells[address]!.format}:{});if(next)cells[address]=next;else delete cells[address];}return {...sheet,cells};});
}
const formatCells=5_000;
/** `undefined` in the patch removes that part of the format. */
export function formatArea(book:StudioSpreadsheet,index:number,area:Area,patch:{[K in keyof CellFormat]?:CellFormat[K]|undefined}):StudioSpreadsheet{
 if((area.bottom-area.top+1)*(area.right-area.left+1)>formatCells)refuse('서식은 한 번에 '+formatCells.toLocaleString('ko-KR')+'칸까지 바꿀 수 있습니다.');
 return checked(withSheet(book,index,sheet=>{
  const cells={...sheet.cells};
  for(let row=area.top;row<=area.bottom;row++)for(let column=area.left;column<=area.right;column++){
   const address=addressOf(row,column),old=cells[address]??{},format=Object.fromEntries(Object.entries({...old.format,...patch}).filter(([,value])=>value !== undefined)) as CellFormat,next=tidy({...old,format});
   if(next)cells[address]=next;else delete cells[address];
  }
  return {...sheet,cells};
 }));
}

// ---- formulas that follow their cells ---------------------------------------------------------------------------------------------------------

const piece=/"(?:[^"]|"")*"|(?:'((?:[^']|'')+)'!|([\p{L}_][\p{L}\p{N}_.]*)!)?(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d{0,6})(?::(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d{0,6}))?(?![\p{L}\p{N}_.(!])|'((?:[^']|'')+)'!|([\p{L}_][\p{L}\p{N}_.]*)!|[\p{L}_][\p{L}\p{N}_.$]*|[\s\S]/gu;
interface Ref extends Point {fixedRow:boolean;fixedColumn:boolean}
type Move=(from:Ref,to:Ref|null,sheet:string|null)=>[Ref,Ref|null]|null;
/** Rewrites every cell reference of a formula (`null`: it points at nothing any more) and, with `rename`, the sheets it names. */
function rewrite(formula:string,move:Move,rename:(sheet:string)=>string=sheet=>sheet):string{
 const ref=(fixedColumn:string|undefined,column:string,fixedRow:string|undefined,row:string):Ref=>({...cellAt(column+row)!,fixedColumn:!!fixedColumn,fixedRow:!!fixedRow});
 const show=(at:Ref)=>(at.fixedColumn?'$':'')+columnName(at.column)+(at.fixedRow?'$':'')+(at.row+1),fits=(at:Ref)=>at.row>=0&&at.column>=0&&at.row<sheetLimits.rows&&at.column<sheetLimits.columns;
 const named=(quoted:string|undefined,plain:string|undefined)=>{const old=quoted?.replaceAll("''","'")??plain;if(old === undefined)return '';const next=rename(old);return next===old?quoted === undefined?plain+'!':"'"+quoted+"'!":sheetPrefix(next);};
 const out=formula.replace(piece,(whole,quoted?:string,plain?:string,fc?:string,column?:string,fr?:string,row?:string,fc2?:string,column2?:string,fr2?:string,row2?:string,onlyQuoted?:string,onlyPlain?:string)=>{
  if(onlyQuoted !== undefined||onlyPlain !== undefined)return named(onlyQuoted,onlyPlain);
  if(column === undefined||row === undefined)return whole;
  const moved=move(ref(fc,column,fr,row),column2 === undefined||row2 === undefined?null:ref(fc2,column2,fr2,row2),quoted?.replaceAll("''","'")??plain??null);
  return moved&&fits(moved[0])&&(!moved[1]||fits(moved[1]))?named(quoted,plain)+show(moved[0])+(moved[1]?':'+show(moved[1]):''):'#REF!';
 });
 return out.length>sheetLimits.formula?refuse('수식이 너무 길어집니다. 바꾸지 않았습니다.'):out;
}
export const sheetPrefix=(name:string)=>/^[\p{L}_][\p{L}\p{N}_.]*$/u.test(name)&&!cellAt(name)?name+'!':"'"+name.replaceAll("'","''")+"'!";
/** A copied formula at another place: its relative references move along. */
export const translateFormula=(formula:string,rows:number,columns:number)=>{
 const shift=(at:Ref):Ref=>({...at,row:at.fixedRow?at.row:at.row+rows,column:at.fixedColumn?at.column:at.column+columns});
 return rewrite(formula,(from,to)=>[shift(from),to&&shift(to)]);
};
const mapFormulas=(book:StudioSpreadsheet,change:(formula:string,home:string)=>string):StudioSpreadsheet=>({sheets:book.sheets.map(sheet=>{
 let cells:Sheet['cells']|null=null;
 for(const [address,cell] of Object.entries(sheet.cells))if(cell.formula !== undefined){const next=change(cell.formula,sheet.name);if(next!==cell.formula){cells??={...sheet.cells};cells[address]={...cell,formula:next};}}
 return cells?{...sheet,cells}:sheet;
})});

export type Axis='row'|'column';
/** Inserts (`by` > 0) or deletes (`by` < 0) whole rows or columns at `at`; formulas in every sheet follow. */
export function moveLines(book:StudioSpreadsheet,index:number,axis:Axis,at:number,by:number):StudioSpreadsheet{
 const name=book.sheets[index]!.name.toLowerCase(),end=at-by;
 // Where a line goes; null: it is deleted.
 const line=(value:number)=>value<at?value:by>0?value+by:value<end?null:value+by;
 const placed=withSheet(book,index,sheet=>{
  const cells:Sheet['cells']={};
  for(const [address,cell] of Object.entries(sheet.cells)){
   const from=cellAt(address)!,to=line(from[axis]);
   if(to === null)continue;
   if(to>=(axis==='row'?sheetLimits.rows:sheetLimits.columns))refuse('시트의 끝에 있는 칸이 밀려납니다. 바꾸지 않았습니다.');
   cells[axis==='row'?addressOf(to,from.column):addressOf(from.row,to)]=cell;
  }
  if(axis==='row'||!sheet.columnWidths)return {...sheet,cells};
  const columnWidths=Object.fromEntries(Object.entries(sheet.columnWidths).flatMap(([column,width])=>{const to=line(cellAt(column+'1')?.column??0);return to === null||to>=sheetLimits.columns?[]:[[columnName(to),width]];}));
  return {...sheet,cells,columnWidths};
 });
 return mapFormulas(placed,(formula,home)=>rewrite(formula,(from,to,sheet)=>{
  if((sheet??home).toLowerCase()!==name)return [from,to];
  if(!to){const next=line(from[axis]);return next === null?null:[{...from,[axis]:next},null];}
  // A range keeps what is left of it.
  const [low,high]=from[axis]<=to[axis]?[from,to]:[to,from],first=line(low[axis])??at,last=line(high[axis])??at-1;
  return last<first?null:[{...low,[axis]:first},{...high,[axis]:last}];
 }));
}

// ---- sheets ----------------------------------------------------------------------------------------------------------------------------------

/** A sheet name no other sheet of the workbook has. */
export function freeName(book:StudioSpreadsheet,wanted:string):string{
 const used=new Set(book.sheets.map(sheet=>sheet.name.toLowerCase())),base=wanted.trim().slice(0,90)||'Sheet';
 if(!used.has(base.toLowerCase()))return base;
 for(let number=2;;number++)if(!used.has((base+' '+number).toLowerCase()))return base+' '+number;
}
export function addSheets(book:StudioSpreadsheet,sheets:readonly Sheet[]):StudioSpreadsheet{
 if(book.sheets.length+sheets.length>sheetLimits.sheets)refuse('시트는 '+sheetLimits.sheets+'개까지입니다.');
 let next=book;
 for(const sheet of sheets)next={sheets:[...next.sheets,{...sheet,name:freeName(next,sheet.name)}]};
 return checked(next);
}
export function removeSheet(book:StudioSpreadsheet,index:number):StudioSpreadsheet{
 if(book.sheets.length<2)refuse('마지막 시트는 지울 수 없습니다.');
 return {sheets:book.sheets.filter((_,at)=>at!==index)};
}
export function renameSheet(book:StudioSpreadsheet,index:number,wanted:string):StudioSpreadsheet{
 const name=wanted.trim(),old=book.sheets[index]!.name;
 if(!name||name.length>100)refuse('시트 이름은 1–100자입니다.');
 if(book.sheets.some((sheet,at)=>at!==index&&sheet.name.toLowerCase()===name.toLowerCase()))refuse('같은 이름의 시트가 있습니다.');
 const same=(sheet:string)=>sheet.toLowerCase()===old.toLowerCase()?name:sheet;
 return mapFormulas(withSheet(book,index,sheet=>({...sheet,name})),formula=>rewrite(formula,(from,to)=>[from,to],same));
}

// ---- copy and paste ----------------------------------------------------------------------------------------------------------------------------

/** What was copied, with formulas and formats, for pasting inside AgentOS; `text` is what the clipboard got. */
export interface Copied {text:string;area:Area;cells:readonly (readonly (Cell|undefined)[])[]}
const pasteCells=200_000;
export function areaValues(book:StudioSpreadsheet,index:number,area:Area):(string|number|boolean|null)[][]{
 if((area.bottom-area.top+1)*(area.right-area.left+1)>pasteCells)refuse('한 번에 '+pasteCells.toLocaleString('ko-KR')+'칸까지 복사할 수 있습니다.');
 const sheet=book.sheets[index]!,value=evaluateBook(book);
 return Array.from({length:area.bottom-area.top+1},(_,r)=>Array.from({length:area.right-area.left+1},(_,c)=>{const address=addressOf(area.top+r,area.left+c);if(!sheet.cells[address])return null;const result=value(sheet.name,address);return result.error??result.value;}));
}
export const copyCells=(book:StudioSpreadsheet,index:number,area:Area):Copied['cells']=>Array.from({length:area.bottom-area.top+1},(_,r)=>Array.from({length:area.right-area.left+1},(_,c)=>book.sheets[index]!.cells[addressOf(area.top+r,area.left+c)]));
export function pasteCopied(book:StudioSpreadsheet,index:number,at:Point,copied:Copied):StudioSpreadsheet{
 return checked(withSheet(book,index,sheet=>{
  const cells={...sheet.cells};
  copied.cells.forEach((row,r)=>row.forEach((cell,c)=>{
   if(at.row+r>=sheetLimits.rows||at.column+c>=sheetLimits.columns)refuse('시트의 끝을 넘어갑니다. 바꾸지 않았습니다.');
   const address=addressOf(at.row+r,at.column+c);
   if(!cell)delete cells[address];
   else cells[address]=cell.formula === undefined?cell:{...cell,formula:translateFormula(cell.formula,at.row-copied.area.top,at.column-copied.area.left)};
  }));
  return {...sheet,cells};
 }));
}

/** Every value of a sheet as shown rows, for CSV; `limit` refuses a sheet whose few cells lie very far apart. */
export function sheetRows(book:StudioSpreadsheet,sheet:Sheet,limit=2_000_000):(string|number|boolean|null)[][]{
 let rows=0,columns=0;const value=evaluateBook(book),places=Object.keys(sheet.cells).filter(address=>sheet.cells[address]!.value !== undefined||sheet.cells[address]!.formula !== undefined).map(address=>({address,...cellAt(address)!}));
 for(const at of places){rows=Math.max(rows,at.row+1);columns=Math.max(columns,at.column+1);}
 if(rows*columns>limit)refuse('“'+sheet.name+'” 시트는 채운 칸이 너무 멀리 떨어져 있어 CSV로 만들지 않았습니다.');
 const out:(string|number|boolean|null)[][]=Array.from({length:rows},()=>Array<null>(columns).fill(null));
 for(const at of places){const result=value(sheet.name,at.address);out[at.row]![at.column]=result.error??result.value;}
 return out;
}
export const numberFormats=[{value:'',label:'일반'},{value:'#,##0',label:'1,234'},{value:'#,##0.00',label:'1,234.50'},{value:'0%',label:'12%'},{value:'0.0%',label:'12.3%'},{value:'₩#,##0',label:'₩1,234'},{value:'$#,##0.00',label:'$1,234.50'}] as const;
export {formatCell};
