import {StudioSpreadsheet,studioLimits} from '@agent-os/contracts/studio';
import {plainText,readDelimited} from './studio-csv.ts';
import {cellAt,columnName} from './studio-sheet.ts';
import {addressOf,readInput,sheetLimits,translateFormula,type Cell,type CellFormat,type Sheet} from './studio-sheet-edit.ts';
import {readXml} from './studio-xml.ts';
import {ImportProblem,openZip,zipLimits} from './studio-zip.ts';

/*
 * CSV and XLSX files into a spreadsheet, Markdown into text (docs/artifacts.md). A file is read as data from a stranger: only the parts
 * needed are opened, limits hold for the archive, its XML and the number of cells, and nothing is cut off silently.
 */
export interface Imported {book:StudioSpreadsheet;/** What the owner should know: what was left out or read differently. */notes:string[]}
const refuse=(message:string):never=>{throw new ImportProblem(message);};
export const textFileBytes=studioLimits.versionBytes*2;

/** Text of a file: UTF-8, UTF-16 with its mark, else the Korean code page spreadsheet programs still write CSV in. */
export function fileText(bytes:Uint8Array):string{
 if(bytes.length>textFileBytes)refuse('텍스트 파일은 '+textFileBytes/1024/1024+' MB까지 가져올 수 있습니다.');
 const utf16=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':null;
 let text='';
 if(utf16)text=new TextDecoder(utf16).decode(bytes);
 else try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{try{text=new TextDecoder('euc-kr',{fatal:true}).decode(bytes);}catch{refuse('글자 인코딩을 알 수 없는 파일입니다. UTF-8로 저장해 다시 시도하세요.');}}
 return text.includes('\u0000')?refuse('텍스트 파일이 아닙니다.'):text;
}
const sheetName=(name:string)=>name.replace(/\.[^.]*$/,'').trim().slice(0,100)||'Sheet1';
const finish=(sheets:Sheet[],notes:string[]):Imported=>{
 const parsed=StudioSpreadsheet.safeParse({sheets});
 return parsed.success?{book:parsed.data,notes}:refuse('시트로 만들 수 없는 내용입니다: '+parsed.error.issues[0]!.message);
};

/** A field that starts like a formula stays text: a CSV holds data, not something to calculate. */
export function importCsv(text:string,name:string):Imported{
 const cells:Sheet['cells']={},rows=readDelimited(text,{limit:500_000});
 let count=0,formulas=0;
 rows.forEach((row,r)=>row.forEach((field,c)=>{
  if(field==='')return;
  if(++count>sheetLimits.cells)refuse('채운 칸이 '+sheetLimits.cells.toLocaleString('ko-KR')+'개를 넘어 가져오지 않았습니다.');
  if(c>=sheetLimits.columns)refuse('열이 너무 많습니다.');
  if(field.length>sheetLimits.text)refuse('한 칸의 글이 너무 깁니다 ('+addressOf(r,c)+').');
  const plain=plainText(field),read=plain!==field||/^\s*=/.test(field)?null:readInput(field);
  if(/^\s*=/.test(plain))formulas++;
  cells[addressOf(r,c)]=read&&read.formula === undefined&&!field.startsWith("'")?{value:read.value,...read.percent?{format:{number:Number.isInteger(Number(((read.value as number)*100).toPrecision(12)))?'0%':'0.00%'}}:{}}:{value:plain};
 }));
 if(!count)refuse('가져올 내용이 없습니다.');
 return finish([{name:sheetName(name),cells}],formulas?['=로 시작하는 칸 '+formulas.toLocaleString('ko-KR')+'개는 계산하지 않고 글로 넣었습니다.']:[]);
}

// ---- XLSX ------------------------------------------------------------------------------------------------------------------------------------

const local=(attributes:Readonly<Record<string,string>>,name:string)=>attributes[name]??Object.entries(attributes).find(([key])=>key.endsWith(':'+name))?.[1];
const unescape=(text:string)=>text.replace(/_x([0-9A-Fa-f]{4})_/g,(_,code:string)=>{const char=String.fromCharCode(parseInt(code,16));return char==='\u0000'?'':char;});
const builtin:Readonly<Record<number,string>>={1:'0',2:'0.00',3:'#,##0',4:'#,##0.00',9:'0%',10:'0.00%'};
const color=(attributes:Readonly<Record<string,string>>)=>{const match=/^(?:[0-9a-f]{2})?([0-9a-f]{6})$/i.exec(attributes.rgb??'');return match?'#'+match[1]!.toLowerCase():undefined;};
interface Style {format:CellFormat|undefined;date:'date'|'time'|null}
const dateKind=(id:number,code:string|undefined):Style['date']=>{
 if(id>=14&&id<=17||id>=27&&id<=31||id===36||id>=50&&id<=54||id===57||id===58)return 'date';
 if(id===22||id>=18&&id<=21||id>=45&&id<=47)return 'time';
 const plain=code?.replace(/"[^"]*"|\\.|\[[^\]]*\]/g,'').split(';')[0]??'';
 return /[yd년월일]/i.test(plain)&&/[ymd]/i.test(plain)||/h|ss/i.test(plain)?/h|ss/i.test(plain)?'time':'date':null;
};
function readStyles(source:string|null):Style[]{
 if(!source)return [];
 const codes=new Map<number,string>(),fonts:CellFormat[]=[],fills:(string|undefined)[]=[],out:Style[]=[],path:string[]=[];
 readXml(source,{
  open(name,attributes){
   const parent=path.at(-1);path.push(name);
   if(name==='numFmt'&&parent==='numFmts')codes.set(Number(attributes.numFmtId),attributes.formatCode??'');
   else if(name==='font'&&parent==='fonts')fonts.push({});
   else if(parent==='font'&&path.at(-3)==='fonts'){const font=fonts.at(-1)!,on=attributes.val!=='0'&&attributes.val!=='false';if(name==='b'&&on)font.bold=true;if(name==='i'&&on)font.italic=true;if(name==='color'){const value=color(attributes);if(value&&value!=='#000000')font.color=value;}}
   else if(name==='fill'&&parent==='fills')fills.push(undefined);
   else if(name==='fgColor'&&parent==='patternFill'&&fills.length)fills[fills.length-1]=color(attributes);
   else if(name==='xf'&&parent==='cellXfs'){
    const id=Number(attributes.numFmtId??0),code=builtin[id]??codes.get(id),date=dateKind(id,codes.get(id)),fill=fills[Number(attributes.fillId??0)];
    const format:CellFormat={...fonts[Number(attributes.fontId??0)],...fill?{fill}:{},...!date&&code&&code!=='General'&&code.length<=64?{number:code}:{}};
    out.push({format:Object.keys(format).length?format:undefined,date});
   }
   else if(name==='alignment'&&parent==='xf'&&path.at(-3)==='cellXfs'&&out.length){const side=attributes.horizontal;if(side==='left'||side==='center'||side==='right')out[out.length-1]={...out.at(-1)!,format:{...out.at(-1)!.format,align:side}};}
  },
  close(){path.pop();},
 });
 return out;
}
/** A day number as an ISO date; the day 1900-02-29 of the 1900 system never was. */
function serialDate(serial:number,kind:'date'|'time',from1904:boolean):string|null{
 if(!(serial>=0&&serial<2_958_466))return null;
 if(kind==='time'&&serial<1){const seconds=Math.round(serial*86_400);return new Date(seconds*1000).toISOString().slice(11,seconds%60?19:16);}
 const days=from1904?serial+1_462:serial<60?serial+1:serial,date=new Date(Math.round((days-25_569)*86_400)*1000),iso=date.toISOString();
 return kind==='date'||iso.slice(11,19)==='00:00:00'?iso.slice(0,10):iso.slice(0,10)+' '+iso.slice(11,iso.slice(17,19)==='00'?16:19);
}
const resolvePart=(target:string)=>{const parts:string[]=target.startsWith('/')?[]:['xl'];for(const part of target.replace(/^\//,'').split('/')){if(part==='..')parts.pop();else if(part&&part!=='.')parts.push(part);}return parts.join('/');};

export async function importXlsx(bytes:Uint8Array):Promise<Imported>{
 const zip=openZip(bytes,zipLimits),decoder=new TextDecoder('utf-8',{fatal:true}),notes:string[]=['원본은 변경하지 않습니다. 일부 셀 서식과 수식만 가져옵니다. 매크로·외부 연결·그림·차트 등은 보존되지 않으며 내보낸 파일은 원본과 다를 수 있습니다.'];
 const part=async(name:string)=>{if(!zip.has(name))return null;const data=await zip.read(name);try{return decoder.decode(data);}catch{return refuse(name+'의 글자 인코딩을 읽을 수 없습니다.');}};
 const workbook=await part('xl/workbook.xml')??refuse('XLSX 통합 문서가 아닙니다. (예전 .xls 파일은 .xlsx로 저장한 뒤 가져오세요.)');
 const targets=new Map<string,string>();
 readXml(await part('xl/_rels/workbook.xml.rels')??refuse('시트 목록을 읽을 수 없습니다.'),{open(name,attributes){if(name==='Relationship'&&attributes.TargetMode!=='External'&&attributes.Id&&attributes.Target)targets.set(attributes.Id,resolvePart(attributes.Target));}});
 const listed:{name:string;part:string}[]=[];let from1904=false,hidden=0;
 readXml(workbook,{open(name,attributes){
  if(name==='workbookPr')from1904=attributes.date1904==='1'||attributes.date1904==='true';
  if(name==='sheet'){const target=targets.get(local(attributes,'id')??'');if(target&&/^xl\/worksheets\//.test(target)){listed.push({name:attributes.name??'',part:target});if(attributes.state&&attributes.state!=='visible')hidden++;}}
 }});
 if(!listed.length)refuse('가져올 시트가 없습니다.');
 if(listed.length>sheetLimits.sheets)refuse('시트가 '+sheetLimits.sheets+'개를 넘어 가져오지 않았습니다.');
 const styles=readStyles(await part('xl/styles.xml')),strings:string[]=[],sharedSource=await part('xl/sharedStrings.xml');
 if(sharedSource){let text='',inside=false,phonetic=0;readXml(sharedSource,{open(name){if(name==='si')text='';if(name==='rPh')phonetic++;inside=name==='t'&&!phonetic;},text(value){if(inside)text+=value;},close(name){if(name==='rPh')phonetic--;if(name==='t')inside=false;if(name==='si')strings.push(unescape(text));}});}
 // One shared text may stand in every cell: what the cells hold together must fit a version, before it is ever written out.
 let count=0,dates=0,merged=0,long=0,chars=0;
 const sheets:Sheet[]=[],used=new Set<string>();
 for(const item of listed){
  const source=await part(item.part);if(source === null)continue;
  const cells:Sheet['cells']={},widths:Record<string,number>={},shared=new Map<string,{formula:string;row:number;column:number}>();
  let at:{address:string;row:number;column:number;type:string;style:number}|null=null,value='',formula='',group='',reading:'value'|'formula'|'text'|null=null,row=-1,column=-1,phonetic=0;
  readXml(source,{
   open(name,attributes){
    if(name==='row'){row=attributes.r?Number(attributes.r)-1:row+1;column=-1;if(!(row>=0&&row<sheetLimits.rows))refuse('행 번호가 올바르지 않습니다.');}
    else if(name==='c'){
     const place=attributes.r?cellAt(attributes.r):{row,column:column+1};
     if(!place||place.row>=sheetLimits.rows||place.column>=sheetLimits.columns)return refuse('셀 주소가 올바르지 않습니다.');
     column=place.column;at={...place,address:addressOf(place.row,place.column),type:attributes.t??'n',style:Number(attributes.s??0)};value='';formula='';group='';
    }
    else if(name==='v')reading='value';
    else if(name==='f'){reading='formula';group=attributes.t==='shared'?attributes.si??'':'';}
    else if(name==='rPh')phonetic++;
    else if(name==='t')reading=phonetic?null:'text';
    else if(name==='mergeCell')merged++;
    else if(name==='col'){const width=Number(attributes.width),first=Number(attributes.min),last=Number(attributes.max);if(width>0&&first>=1&&last>=first&&last-first<100&&last<=sheetLimits.columns)for(let index=first;index<=last;index++)widths[columnName(index-1)]=Math.min(2_000,Math.max(10,Math.round(width*7+5)));}
   },
   text(text){if(reading==='formula')formula+=text;else if(reading&&at)value+=text;},
   close(name){
    if(name==='rPh')phonetic--;
    if(name==='v'||name==='f'||name==='t'){reading=null;return;}
    if(name!=='c'||!at)return;
    const place=at,style=styles[place.style];at=null;
    if(group){const master=shared.get(group);if(formula)shared.set(group,{formula:'='+formula,row:place.row,column:place.column});else if(master)formula=translateFormula(master.formula,place.row-master.row,place.column-master.column).slice(1);}
    let content:Cell['value']=undefined;
    if(place.type==='s'){const text=strings[Number(value)];content=text === undefined?refuse('글 목록을 읽을 수 없습니다 ('+place.address+').'):text;}
    else if(place.type==='inlineStr'||place.type==='str')content=unescape(value);
    else if(place.type==='b')content=value.trim()==='1'||value.trim()==='true';
    else if(place.type==='e'||place.type==='d')content=value;
    else if(value.trim()!==''){const number=Number(value);content=Number.isFinite(number)?number:value;if(style?.date&&typeof content==='number'){const date=serialDate(content,style.date,from1904);if(date&&!formula){content=date;dates++;}}}
    if(content==='')content=undefined;
    if(typeof content==='string'&&content.length>sheetLimits.text)refuse('한 칸의 글이 너무 깁니다 ('+place.address+').');
    let written:string|undefined='='+formula.replace(/_xlfn\.(?:_xlws\.)?/g,'');
    if(!formula)written=undefined;else if(written.length>sheetLimits.formula){written=undefined;long++;}
    if(content === undefined&&written === undefined&&!(style?.format?.fill))return;
    if(++count>sheetLimits.cells)refuse('채운 칸이 '+sheetLimits.cells.toLocaleString('ko-KR')+'개를 넘어 가져오지 않았습니다.');
    if((chars+=(typeof content==='string'?content.length:0)+(written?.length??0))>studioLimits.versionBytes)refuse('칸의 글을 모두 합치면 한 버전의 한도('+studioLimits.versionBytes/1024/1024+' MB)를 넘습니다.');
    cells[place.address]={...content === undefined?{}:{value:content},...written === undefined?{}:{formula:written},...style?.format?{format:style.format}:{}};
   },
  });
  let name=sheetName(item.name+'.');for(let number=2;used.has(name.toLowerCase());number++)name=sheetName(item.name+' '+number+'.');
  used.add(name.toLowerCase());
  sheets.push({name,cells,...Object.keys(widths).length?{columnWidths:widths}:{}});
 }
 if(!sheets.length)refuse('가져올 시트가 없습니다.');
 if(dates)notes.push('날짜 '+dates.toLocaleString('ko-KR')+'칸은 2026-12-31 같은 글로 넣었습니다.');
 if(merged)notes.push('병합한 셀은 나누어 첫 칸에 값을 두었습니다.');
 if(long)notes.push('너무 긴 수식 '+long+'개는 값만 넣었습니다.');
 if(hidden)notes.push('숨긴 시트 '+hidden+'개도 보이게 가져왔습니다.');
 if(zip.names.some(name=>/vbaProject|externalLinks|embeddings|\/media\/|charts?\//i.test(name)))notes.push('매크로·외부 연결·그림·차트는 가져오지 않았습니다.');
 return finish(sheets,notes);
}
/** A file picked by the owner, by its name's ending. */
export async function importSheetFile(file:File):Promise<Imported>{
 if(file.size>zipLimits.fileBytes)refuse('파일은 '+zipLimits.fileBytes/1024/1024+' MB까지 가져올 수 있습니다.');
 const bytes=new Uint8Array(await file.arrayBuffer());
 return /\.(?:csv|tsv|txt)$/i.test(file.name)?importCsv(fileText(bytes),file.name):/\.xls[xm]$/i.test(file.name)?importXlsx(bytes):refuse('CSV, TSV, XLSX 파일만 가져올 수 있습니다.');
}
