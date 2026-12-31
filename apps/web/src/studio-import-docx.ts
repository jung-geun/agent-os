import {StudioDocument,studioLimits,studioFilesBytes} from '@agent-os/contracts/studio';
import {tableAt} from '@agent-os/contracts/markdown-table';
import {parseMarkdown} from './agent-chat-model.ts';
import {textRuns} from './studio-export-docx.ts';
import {readXml} from './studio-xml.ts';
import {ImportProblem,openZip,zipLimits,type ZipArchive} from './studio-zip.ts';

/*
 * A Word file as a Studio document (docs/office-artifacts.md): headings, quotes, lists, tables, bold and italic become Markdown, the rest is
 * text. Not a round-trip editor. Only word/document.xml, styles.xml and numbering.xml are read; no relationship is followed.
 */
const refuse=(message:string):never=>{throw new ImportProblem(message);};
const limits={text:200_000,blocks:2_000,/** Word's own limit. */columns:63,cells:50_000,/** Longer paragraphs come without bold and italic. */marked:20_000};
export const docxNote='원본은 변경하지 않습니다. 제목·인용·목록·표와 굵게·기울임만 구조로 가져오고 나머지는 글자만 가져옵니다. 제목은 4단계까지이고, 목록의 들여쓰기와 번호, 셀 안의 줄바꿈은 다르게 보일 수 있으며 표의 첫 행은 머리글이 됩니다. 글꼴·색·밑줄·정렬·머리글/바닥글·주석·그림·차트·도형·수식 등은 보존되지 않습니다. 매크로와 외부 연결은 읽거나 실행하지 않습니다. 글자의 Markdown 기호와 URL은 서식이나 링크로 해석될 수 있습니다. 내보낸 파일은 원본과 다르므로 확인하세요.';

const part=async(zip:ZipArchive,name:string)=>{
 try{return new TextDecoder('utf-8',{fatal:true}).decode(await zip.read(name));}catch(error){if(error instanceof ImportProblem)throw error;return refuse('문서의 글자 인코딩을 읽을 수 없습니다.');}
};
type Attributes=Readonly<Record<string,string>>;
const value=(attributes:Attributes)=>attributes['w:val'];
const isOn=(attributes:Attributes)=>!['0','false','off','none'].includes(value(attributes)??'1');
const levelOf=(text:string|undefined)=>{const level=Number(text??0);return Number.isInteger(level)&&level>=0?Math.min(level,8):0;};

// ---- Styles and numbering ------------------------------------------------------------------------------------------------------

interface Style {name:string;basedOn?:string|undefined;outline?:number;numId?:string|undefined;level?:number;bold?:boolean;italic?:boolean}
/** What earlier versions of the text (tracked changes) and duplicated content say is not part of the document. */
const skipped=new Set(['Fallback','moveFrom','del','pPrChange','rPrChange','tblPrChange','tblGridChange','trPrChange','tcPrChange','sectPrChange']);
/** As readXml, without the elements in `skipped` and all they hold. */
function readWord(source:string,handler:Required<Parameters<typeof readXml>[1]>){
 let skip=0;
 readXml(source,{
  open(name,attributes){if(skip||skipped.has(name))skip++;else handler.open(name,attributes);},
  text(text){if(!skip)handler.text(text);},
  close(name){if(skip)skip--;else handler.close(name);},
 });
}
const nothing=()=>{};
function readStyles(source:string|null){
 const styles=new Map<string,Style>();
 let style:Style|null=null;
 if(source)readWord(source,{text:nothing,
  open(name,a){
   if(name==='style'){style={name:(a['w:styleId']??'').toLowerCase()};if(a['w:styleId'])styles.set(a['w:styleId'],style);}
   else if(!style)return;
   else if(name==='name')style.name=(value(a)??style.name).toLowerCase();
   else if(name==='basedOn')style.basedOn=value(a);
   else if(name==='outlineLvl')style.outline=Number(value(a));
   else if(name==='numId')style.numId=value(a);
   else if(name==='ilvl')style.level=levelOf(value(a));
   else if(name==='b')style.bold=isOn(a);
   else if(name==='i')style.italic=isOn(a);
  },
  close(name){if(name==='style')style=null;},
 });
 /** The first answer along the basedOn chain; a style the file does not describe is known by its id. */
 return <T,>(id:string|undefined,pick:(style:Style)=>T|undefined):T|undefined=>{
  for(let depth=0;id&&depth<12;depth++){
   const found:Style=styles.get(id)??{name:id.toLowerCase()},answer=pick(found);
   if(answer!==undefined)return answer;
   id=found.basedOn;
  }
  return undefined;
 };
}
const headingLevel=(style:Style)=>{
 const named=/^heading\s*([1-9])$/.exec(style.name);
 if(named)return Number(named[1]);
 if(style.name==='title')return 1;
 if(style.name==='subtitle')return 2;
 // 9 is "body text".
 return style.outline===undefined||!Number.isInteger(style.outline)?undefined:style.outline>=0&&style.outline<9?style.outline+1:0;
};
const isQuote=(style:Style)=>/^(?:intense )?quote$/.test(style.name)||undefined;

/** The mark of the next item of a list: a counted number, a bullet, or null for a level that shows nothing. */
function readNumbering(source:string|null){
 const formats=new Map<string,Map<number,string>>(),lists=new Map<string,string>(),counters=new Map<string,number[]>();
 let levels:Map<number,string>|null=null,level=0,list:string|null=null;
 if(source)readWord(source,{text:nothing,
  open(name,a){
   if(name==='abstractNum'){levels=new Map();formats.set(a['w:abstractNumId']??'',levels);}
   else if(name==='lvl')level=levelOf(a['w:ilvl']);
   else if(name==='numFmt')levels?.set(level,value(a)??'bullet');
   else if(name==='num')list=a['w:numId']??'';
   else if(name==='abstractNumId'&&list!==null)lists.set(list,value(a)??'');
  },
  close(name){if(name==='abstractNum')levels=null;else if(name==='num')list=null;},
 });
 return (id:string,at:number):string|null=>{
  const format=formats.get(lists.get(id)??'')?.get(at)??'bullet';
  if(format==='none')return null;
  if(format==='bullet')return '- ';
  const counts=(counters.get(id)??[]).slice(0,at+1);
  while(counts.length<=at)counts.push(0);
  counts[at]!++;counters.set(id,counts);
  return counts[at]+'. ';
 };
}

// ---- The body ------------------------------------------------------------------------------------------------------------------

interface Run {text:string;bold:boolean;italic:boolean}
interface Paragraph {type:'paragraph';runs:Run[];length:number;style?:string|undefined;outline?:number;numId?:string|undefined;level?:number|undefined}
interface Table {type:'table';rows:Item[][][];cells:number;merged:boolean}
type Item=Paragraph|Table;

function readBody(source:string,style:ReturnType<typeof readStyles>):Item[]{
 const root:Item[]=[];
 // Text boxes put paragraphs inside a paragraph, and cells put tables inside tables: each place collects its own items.
 const places:Item[][]=[root],paragraphs:{at:Paragraph;boxes:Item[]}[]=[],tables:Table[]=[],runs:Run[]=[];
 let body=false,reading=false,paragraphProperties=0,runProperties=0;
 const add=(text:string)=>{
  const paragraph=paragraphs.at(-1)?.at;if(!paragraph)return;
  if((paragraph.length+=text.length)>limits.text)refuse('문단이 너무 깁니다.');
  const {bold,italic}=runs.at(-1)??{bold:false,italic:false},last=paragraph.runs.at(-1);
  if(last&&last.bold===bold&&last.italic===italic)last.text+=text;else paragraph.runs.push({text,bold,italic});
 };
 const pad=(row:Item[][],table:Table,count:number)=>{for(let left=Math.min(count||0,limits.columns-row.length);left>0;left--){row.push([]);table.cells++;}};
 readWord(source,{
  open(name,a){
   if(name==='body'){body=true;return;}
   if(!body)return;
   const paragraph=paragraphs.at(-1)?.at,run=runs.at(-1),table=tables.at(-1),row=table?.rows.at(-1);
   switch(name){
    case 'p':paragraphs.push({at:{type:'paragraph',runs:[],length:0},boxes:[]});return;
    case 'pPr':paragraphProperties++;return;
    case 'rPr':runProperties++;return;
    case 'r':runs.push({text:'',bold:false,italic:false});return;
    case 'txbxContent':places.push(paragraphs.at(-1)?.boxes??places.at(-1)!);return;
    case 'tbl':tables.push({type:'table',rows:[],cells:0,merged:false});return;
    case 'tr':table?.rows.push([]);return;
    case 'gridBefore':if(row&&table)pad(row,table,Number(value(a)));return;
    case 'tc':{const cell:Item[]=[];places.push(cell);if(table&&row){row.push(cell);table.cells++;}return;}
    case 'gridSpan':{const span=Number(value(a));if(row&&table&&span>1){pad(row,table,span-1);table.merged=true;}return;}
    case 'vMerge':if(table)table.merged=true;return;
   }
   if(!paragraph)return;
   if(paragraphProperties){
    if(name==='pStyle')paragraph.style=value(a);
    else if(name==='outlineLvl')paragraph.outline=Number(value(a));
    else if(name==='numId')paragraph.numId=value(a);
    else if(name==='ilvl')paragraph.level=levelOf(value(a));
   }else if(runProperties){
    if(!run)return;
    if(name==='rStyle'){run.bold=style(value(a),item=>item.bold)??false;run.italic=style(value(a),item=>item.italic)??false;}
    else if(name==='b')run.bold=isOn(a);
    else if(name==='i')run.italic=isOn(a);
   }else if(name==='t')reading=true;
   else if(name==='br'||name==='cr')add('\n');
   else if(name==='tab')add('\t');
   else if(name==='noBreakHyphen')add('-');
  },
  text(text){if(reading)add(text.replace(/\r/g,''));},
  close(name){
   if(name==='body')body=false;
   if(!body)return;
   switch(name){
    case 't':reading=false;return;
    case 'pPr':paragraphProperties--;return;
    case 'rPr':runProperties--;return;
    case 'r':runs.pop();return;
    case 'txbxContent':case 'tc':places.pop();return;
    case 'p':{const done=paragraphs.pop()!;places.at(-1)!.push(done.at);for(const item of done.boxes)places.at(-1)!.push(item);return;}
    case 'tbl':places.at(-1)!.push(tables.pop()!);return;
   }
  },
 });
 return root;
}

// ---- As Markdown ---------------------------------------------------------------------------------------------------------------

const plain=(runs:readonly Run[])=>runs.map(run=>run.text).join('');
const squeeze=(text:string)=>text.replace(/\s+/g,' ').trim();
/** The words a piece of Markdown shows. */
const shown=(markdown:string)=>squeeze(parseMarkdown(markdown,{emphasis:true}).map(block=>block.type==='list'?block.items.map(item=>textRuns(item).map(piece=>piece.text).join('')).join('\n'):'inline' in block?textRuns(block.inline).map(piece=>piece.text).join(''):JSON.stringify(block)).join('\n'));
/**
 * Runs with ** and * around the bold and italic words. Studio's Markdown has no escape, so marks that would not be read back as marks
 * (a star in the text, italic inside a word) are left out: words never change for the sake of formatting. `lead` is what stands before it.
 */
function marked(source:readonly Run[],lead:string,{bold=true}={}):string{
 const text=plain(source);
 if(text.length>limits.marked||!source.some(run=>(run.bold&&bold||run.italic)&&run.text.trim()))return text;
 const write=(useBold:boolean,useItalic:boolean)=>{
  const runs:Run[]=[];
  for(const run of source){
   // A space has no visible weight; it joins the words before it, so "**a** **b**" is one bold phrase.
   const last=runs.at(-1),blank=!run.text.trim(),next={text:run.text,bold:useBold&&(blank?last?.bold??false:run.bold),italic:useItalic&&(blank?last?.italic??false:run.italic)};
   if(last&&last.bold===next.bold&&last.italic===next.italic)last.text+=next.text;else runs.push(next);
  }
  return runs.map(run=>{const mark=(run.bold?'**':'')+(run.italic?'*':'');return mark?run.text.replace(/[^\n]+/g,line=>{const words=line.trim(),from=line.indexOf(words);return words?line.slice(0,from)+mark+words+mark+line.slice(from+words.length):line;}):run.text;}).join('');
 };
 const wanted=[squeeze(text),shown(lead+text)];
 for(const [useBold,useItalic] of [[bold,true],[bold,false],[false,true]] as const){const result=write(useBold,useItalic);if(result!==text&&wanted.includes(shown(lead+result)))return result;}
 return text;
}

/** Everything written in a cell, on one line; a table inside it becomes its words. */
const cellRuns=(items:readonly Item[]):Run[]=>items.flatMap(item=>{
 const runs=item.type==='paragraph'?item.runs:item.rows.flatMap(row=>row.flatMap(cellRuns));
 return runs.some(run=>run.text.trim())?[...runs.map(run=>({...run,text:run.text.replace(/\s+/g,' ')})),{text:' ',bold:false,italic:false}]:[];
});
/** A table as Markdown, or null when a Markdown table would not show the same words in the same cells. */
function tableText(table:Table):string|null{
 const width=Math.max(0,...table.rows.map(row=>row.length));
 if(table.rows.length*width>limits.cells||table.cells>limits.cells||table.rows.length<2&&width<2)return null;
 const runs=table.rows.map(row=>Array.from({length:width},(_,index)=>cellRuns(row[index]??[])));
 const words=runs.map(row=>row.map(cell=>squeeze(plain(cell))));
 // The header is shown bold already.
 const cells=runs.map((row,index)=>row.map(cell=>squeeze(marked(cell,'- ',{bold:index>0}))));
 const lines=cells.map(row=>'| '+row.map(cell=>cell.replaceAll('|','\\|')).join(' | ')+' |');
 lines.splice(1,0,'|'+' --- |'.repeat(width));
 const text=lines.join('\n');
 if(text.length>limits.text)return null;
 const read=tableAt(lines,0);
 if(!read||read.end!==lines.length)return null;
 const back=[read.table.header,...read.table.rows];
 return back.length===cells.length&&back.every((row,at)=>row.length===width&&row.every((cell,index)=>squeeze(cell)===cells[at]![index]))&&words.some(row=>row.some(Boolean))?text:null;
}

export async function importDocx(bytes:Uint8Array):Promise<{content:string;notes:string[]}>{
 const zip=openZip(bytes,zipLimits),optional=async(name:string)=>zip.has(name)?part(zip,name):null;
 if(!zip.has('word/document.xml'))refuse('문서에 필요한 부분이 없습니다: word/document.xml');
 const style=readStyles(await optional('word/styles.xml')),mark=readNumbering(await optional('word/numbering.xml'));
 const items=readBody(await part(zip,'word/document.xml'),style);
 const blocks:{type:'markdown';text:string}[]=[],notes=[docxNote];
 let list:{lines:string[];length:number;ordered:boolean}|null=null,merged=0,loose=0;
 const push=(text:string)=>{if(blocks.length>=limits.blocks)refuse('문단이 너무 많습니다.');blocks.push({type:'markdown',text:text.length>limits.text?refuse('문단이 너무 깁니다.'):text});};
 const endList=()=>{if(list)push(list.lines.join('\n'));list=null;};
 const paragraph=(item:Paragraph)=>{
  const text=plain(item.runs);if(!text.trim())return;
  const direct=item.outline!==undefined&&Number.isInteger(item.outline)&&item.outline>=0?item.outline<9?item.outline+1:0:undefined;
  const heading=direct??style(item.style,headingLevel)??0;
  if(heading){
   endList();
   const lead='#'.repeat(Math.min(4,heading))+' ',words=squeeze(marked(item.runs.map(run=>({...run,text:run.text.replace(/\s+/g,' ')})),lead,{bold:false}));
   // Closing hashes are dropped when a heading is read: "C#" needs one more.
   push(lead+words+(words.endsWith('#')?' #':''));return;
  }
  const numId=item.numId??style(item.style,found=>found.numId),level=item.level??style(item.style,found=>found.level)??0,sign=numId&&numId!=='0'?mark(numId,level):null;
  if(sign){
   const line='  '.repeat(level)+sign+squeeze(marked(item.runs.map(run=>({...run,text:run.text.replace(/\s+/g,' ')})),'- ')),ordered=sign!=='- ';
   if(list&&(list.length+line.length+1>limits.text||level===0&&list.ordered!==ordered))endList();
   list??={lines:[],length:0,ordered};list.lines.push(line);list.length+=line.length+1;return;
  }
  endList();
  if(style(item.style,isQuote)){push(marked(item.runs,'> ').split('\n').map(line=>'> '+line).join('\n'));return;}
  push(marked(item.runs,''));
 };
 const table=(item:Table)=>{
  endList();
  const text=tableText(item);
  if(text!==null){push(text);if(item.merged)merged++;return;}
  // The words matter more than the grid: one paragraph for each paragraph of each cell.
  const before=blocks.length;
  for(const row of item.rows)for(const cell of row)walk(cell);
  endList();
  if(blocks.length>before&&(item.rows.length>1||(item.rows[0]?.length??0)>1))loose++;
 };
 const walk=(from:readonly Item[])=>{for(const item of from)if(item.type==='paragraph')paragraph(item);else table(item);};
 walk(items);endList();
 if(!blocks.length)refuse('가져올 본문 글자가 없습니다.');
 if(merged)notes.push('병합한 셀이 있는 표 '+merged+'개는 셀을 나누어 첫 칸에 글을 두었습니다.');
 if(loose)notes.push('표로 옮길 수 없는 표 '+loose+'개는 셀마다 문단으로 가져왔습니다.');
 const doc=StudioDocument.safeParse({blocks});if(!doc.success)return refuse('문서가 Studio의 크기 한도를 넘습니다.');
 const content=JSON.stringify(doc.data);
 if(studioFilesBytes({'document.json':content})>studioLimits.versionBytes)refuse('가져온 내용이 한 버전의 한도를 넘습니다.');
 return {content,notes};
}
