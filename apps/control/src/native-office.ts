import {attr,find,findAll,isNode,kid,kids,parseXml,textOf,type XmlNode} from './native-xml.ts';
import type {ZipReader} from './native-zip.ts';

/*
 * Text of the ZIP+XML document formats, kept in shape: headings as Markdown headings, list items as "- ", tables as Markdown
 * tables, slides and sheets as their own parts. Word (docx), PowerPoint (pptx), Excel (xlsx), 한글 HWPX and OpenDocument
 * (odt, odp, ods). Formulas give their saved value; pictures, charts and drawings give nothing (a picture's alt text at most).
 */

export interface DocPart {index:number;title?:string;text:string}
export interface OfficeText {parts:DocPart[];total:number;metadata:Record<string,string>;notes:string[]}
export interface OfficeOptions {
 /** Whether part n (1-based) is asked for; the others are counted but never parsed. */
 want:(index:number)=>boolean;
 /** Throws once the time is up (called while parsing). */
 check:()=>void;
}

const cell=(text:string)=>text.replace(/\|/g,'\\|').replace(/\s*\n\s*/g,'<br>').replace(/\t/g,' ').trim();
/** Rows of cells as a Markdown table (the first row as its header); empty rows dropped, rows padded to one width. */
export function markdownTable(rows:string[][]):string{
 const kept=rows.filter(row=>row.some(value=>value.trim()));
 if(!kept.length)return '';
 const width=Math.max(...kept.map(row=>row.length));
 const line=(row:string[])=>'| '+Array.from({length:width},(_,index)=>cell(row[index]??'')).join(' | ')+' |';
 return [line(kept[0]!),'|'+' --- |'.repeat(width),...kept.slice(1).map(line)].join('\n');
}
const tidy=(lines:string[])=>lines.join('\n').replace(/[ \t]+$/gm,'').replace(/\n{3,}/g,'\n\n').trim();

function xmlOf(zip:ZipReader,name:string,check:()=>void):XmlNode|null{
 const text=zip.text(name);
 return text===null?null:parseXml(text,check);
}
/** A part a relationship points to, from the folder of the part that holds the relationship; null for external targets. */
export function partPath(base:string,target:string):string|null{
 if(/^[a-z][a-z0-9+.-]*:/i.test(target))return null;
 const out:string[]=[];
 for(const piece of (target.startsWith('/')?target.slice(1):base+target).split('/')){if(piece==='..')out.pop();else if(piece&&piece!=='.')out.push(piece);}
 return out.join('/');
}
const folderOf=(name:string)=>name.includes('/')?name.slice(0,name.lastIndexOf('/')+1):'';
/** The relationships of a part (`<folder>/_rels/<file>.rels`): id → part name and type. */
function relationships(zip:ZipReader,part:string,check:()=>void){
 const out=new Map<string,{target:string;type:string}>();
 const folder=folderOf(part),xml=xmlOf(zip,folder+'_rels/'+part.slice(folder.length)+'.rels',check);
 if(!xml)return out;
 for(const rel of findAll(xml,'Relationship')){
  const id=attr(rel,'Id'),target=attr(rel,'Target');
  if(!id||!target||attr(rel,'TargetMode')==='External')continue;
  const path=partPath(folder,target);
  if(path)out.set(id,{target:path,type:attr(rel,'Type')??''});
 }
 return out;
}
/** Title, author and dates of an OOXML package (docProps/core.xml). */
function coreProperties(zip:ZipReader,check:()=>void){
 const out:Record<string,string>={},xml=xmlOf(zip,'docProps/core.xml',check);
 if(!xml)return out;
 for(const [key,local] of [['Title','title'],['Subject','subject'],['Author','creator'],['Modified','modified']] as const){const value=find(xml,local);const text=value?textOf(value).trim():'';if(text)out[key]=text.slice(0,300);}
 return out;
}

// ---- Word (docx) ---------------------------------------------------------------------------------------------------------------

interface WordStyle {name:string;basedOn?:string;outline?:number;list:boolean}
function wordStyles(zip:ZipReader,check:()=>void){
 const styles=new Map<string,WordStyle>(),xml=xmlOf(zip,'word/styles.xml',check);
 if(xml)for(const style of findAll(xml,'style')){
  const id=attr(style,'w:styleId');if(!id)continue;
  const pPr=kid(style,'pPr'),outline=attr(kid(pPr??style,'outlineLvl'),'w:val');
  styles.set(id,{name:(attr(kid(style,'name'),'w:val')??id).toLowerCase(),basedOn:attr(kid(style,'basedOn'),'w:val'),...outline!==undefined?{outline:Number(outline)}:{},list:!!pPr&&!!kid(pPr,'numPr')});
 }
 /** The heading level (1-6) a style gives, through its basedOn chain, or 0. */
 const heading=(id:string|undefined)=>{
  for(let depth=0;id&&depth<8;depth++){
   const style=styles.get(id);if(!style)break;
   const named=/^heading\s*(\d)$/.exec(style.name);
   if(named)return Math.min(6,Number(named[1]));
   if(style.name==='title')return 1;
   if(style.name==='subtitle')return 2;
   if(style.outline!==undefined&&style.outline<9)return Math.min(6,style.outline+1);
   id=style.basedOn;
  }
  return 0;
 };
 return {heading,list:(id:string|undefined)=>!!id&&!!styles.get(id)?.list};
}
/** Whether each list (numId, level) counts (decimal, letters…) or shows a bullet; counters as the document goes. */
function wordNumbering(zip:ZipReader,check:()=>void){
 const xml=xmlOf(zip,'word/numbering.xml',check),abstract=new Map<string,Map<number,string>>(),nums=new Map<string,string>();
 if(xml){
  for(const item of findAll(xml,'abstractNum')){
   const levels=new Map<number,string>();
   for(const level of kids(item,'lvl'))levels.set(Number(attr(level,'w:ilvl')??0),attr(kid(level,'numFmt'),'w:val')??'bullet');
   abstract.set(attr(item,'w:abstractNumId')??'',levels);
  }
  for(const num of findAll(xml,'num'))nums.set(attr(num,'w:numId')??'',attr(kid(num,'abstractNumId'),'w:val')??'');
 }
 const counters=new Map<string,number[]>();
 return (numId:string,level:number)=>{
  const format=abstract.get(nums.get(numId)??'')?.get(level)??'bullet';
  if(format==='bullet'||format==='none')return '- ';
  const counts=counters.get(numId)??[];counts.length=level+1;counts[level]=(counts[level]??0)+1;counters.set(numId,counts);
  return counts[level]+'. ';
 };
}

class WordRenderer {
 constructor(private readonly styles:ReturnType<typeof wordStyles>,private readonly numbering:ReturnType<typeof wordNumbering>,private readonly check:()=>void){}
 #count=0;
 blocks(node:XmlNode,inline=false):string[]{
  const lines:string[]=[];
  for(const child of kids(node)){
   if(child.local==='p')lines.push(...this.paragraph(child,inline));
   else if(child.local==='tbl')lines.push(...this.table(child,inline));
   else if(['sdt','sdtContent','customXml','ins','smartTag'].includes(child.local))lines.push(...this.blocks(child,inline));
  }
  return lines;
 }
 paragraph(node:XmlNode,inline:boolean):string[]{
  if((++this.#count&511)===0)this.check();
  const extra:string[]=[];
  const walk=(item:XmlNode):string=>{
   let out='';
   for(const child of item.children){
    if(!isNode(child))continue;
    switch(child.local){
     case 't':out+=textOf(child);break;
     case 'tab':out+='\t';break;
     case 'br':case 'cr':out+='\n';break;
     // Both branches of an AlternateContent carry the same thing: the first choice only.
     case 'AlternateContent':{const choice=kid(child,'Choice')??kid(child,'Fallback');if(choice)out+=walk(choice);break;}
     case 'noBreakHyphen':out+='-';break;
     case 'sym':{const code=attr(child,'w:char');if(code&&/^[0-9a-f]{4}$/i.test(code)&&parseInt(code,16)<0xf000)out+=String.fromCharCode(parseInt(code,16));break;}
     // Deleted text, field instructions, the paragraph's own properties and comments are not the text.
     case 'del':case 'delText':case 'instrText':case 'pPr':case 'rPr':case 'commentReference':break;
     case 'txbxContent':extra.push(...this.blocks(child,true));break;
     case 'drawing':case 'pict':{
      for(const box of findAll(child,'txbxContent'))extra.push(...this.blocks(box,true));
      const description=findAll(child,'docPr').map(item=>attr(item,'descr')??'').find(Boolean);
      if(description)extra.push('[그림: '+description.replace(/\s+/g,' ').slice(0,200)+']');
      break;
     }
     default:out+=walk(child);
    }
   }
   return out;
  };
  const text=walk(node).replace(/[ \t]+$/gm,'');
  const pPr=kid(node,'pPr'),style=attr(kid(pPr??node,'pStyle'),'w:val'),numPr=pPr?kid(pPr,'numPr'):undefined;
  const lines:string[]=[];
  if(text.trim()){
   const level=inline?0:this.styles.heading(style);
   if(level)lines.push('','#'.repeat(level)+' '+text.replace(/\s*\n\s*/g,' ').trim(),'');
   else if(numPr||this.styles.list(style)){
    const depth=Number(attr(kid(numPr??node,'ilvl'),'w:val')??0),id=attr(kid(numPr??node,'numId'),'w:val')??'';
    lines.push((inline?'':'  '.repeat(Math.min(depth,8)))+(id==='0'?'':this.numbering(id,depth))+text.trim());
   }else lines.push(text);
  }
  return [...lines,...extra];
 }
 table(node:XmlNode,inline:boolean):string[]{
  const rows:string[][]=[];
  for(const row of kids(node,'tr')){
   const values:string[]=[];
   for(const item of kids(row).filter(child=>child.local==='tc'||child.local==='sdt')){
    const tc=item.local==='sdt'?find(item,'tc'):item;if(!tc)continue;
    const span=Number(attr(find(tc,'gridSpan'),'w:val')??1);
    values.push(this.blocks(tc,true).join('\n'));
    for(let index=1;index<Math.min(span,50);index++)values.push('');
   }
   rows.push(values);
  }
  if(inline)return [rows.map(row=>row.filter(value=>value.trim()).join(' / ')).filter(Boolean).join(' // ')];
  const table=markdownTable(rows);
  return table?['',table,'']:[];
 }
}

export function readDocx(zip:ZipReader,options:OfficeOptions):OfficeText{
 const {check}=options;
 const main=[...relationships(zip,'',check).values()].find(rel=>/officeDocument$/.test(rel.type))?.target??'word/document.xml';
 const xml=xmlOf(zip,main,check)??xmlOf(zip,'word/document.xml',check);
 if(!xml)throw new Error('word/document.xml이 없습니다');
 const body=find(xml,'body')??xml;
 const renderer=new WordRenderer(wordStyles(zip,check),wordNumbering(zip,check),check);
 const lines=renderer.blocks(body);
 // Footnotes and endnotes after the body, each with its number.
 for(const [file,label] of [['word/footnotes.xml','각주'],['word/endnotes.xml','미주']] as const){
  const notes=xmlOf(zip,file,check);if(!notes)continue;
  const items=findAll(notes,file.includes('foot')?'footnote':'endnote').filter(item=>!attr(item,'w:type')).map(item=>({id:attr(item,'w:id')??'',text:renderer.blocks(item,true).join(' ').trim()})).filter(item=>item.text);
  if(items.length)lines.push('','## '+label,...items.map(item=>'['+item.id+'] '+item.text));
 }
 return {parts:[{index:1,text:tidy(lines)}],total:1,metadata:coreProperties(zip,check),notes:[]};
}

// ---- PowerPoint (pptx) ---------------------------------------------------------------------------------------------------------

function slideParagraphs(body:XmlNode,prefix:(level:number)=>string):string[]{
 const lines:string[]=[];
 for(const paragraph of kids(body,'p')){
  let text='';
  for(const child of kids(paragraph)){
   if(child.local==='r'||child.local==='fld')text+=textOf(kid(child,'t')??{name:'',local:'',attrs:{},children:[]});
   else if(child.local==='br')text+='\n';
  }
  if(text.trim())lines.push(prefix(Number(attr(kid(paragraph,'pPr'),'lvl')??0))+text.trim());
 }
 return lines;
}
function slideShapes(tree:XmlNode,lines:string[]){
 for(const shape of kids(tree)){
  if(shape.local==='grpSp'){slideShapes(shape,lines);continue;}
  if(shape.local==='AlternateContent'){const choice=kid(shape,'Choice')??kid(shape,'Fallback');if(choice)slideShapes(choice,lines);continue;}
  if(shape.local==='sp'){
   const placeholder=find(kid(shape,'nvSpPr')??shape,'ph'),type=placeholder?attr(placeholder,'type')??'body':'';
   const body=kid(shape,'txBody');if(!body)continue;
   if(['sldNum','dt','ftr','hdr'].includes(type))continue;
   if(type==='title'||type==='ctrTitle'){const title=slideParagraphs(body,()=>'').join(' ').replace(/\s+/g,' ').trim();if(title)lines.push('### '+title);continue;}
   lines.push(...slideParagraphs(body,level=>type==='body'||type==='obj'?'  '.repeat(Math.min(level,8))+'- ':''));
   continue;
  }
  if(shape.local==='graphicFrame'){
   const table=find(shape,'tbl');
   if(table){
    const rows=kids(table,'tr').map(row=>kids(row,'tc').map(item=>{const body=kid(item,'txBody');return body?slideParagraphs(body,()=>'').join('\n'):'';}));
    const rendered=markdownTable(rows);if(rendered)lines.push('',rendered,'');
   }
   continue;
  }
  if(shape.local==='pic'){const description=attr(find(shape,'cNvPr'),'descr');if(description?.trim())lines.push('[그림: '+description.replace(/\s+/g,' ').trim().slice(0,200)+']');}
 }
}
export function readPptx(zip:ZipReader,options:OfficeOptions):OfficeText{
 const {check,want}=options;
 const presentation=xmlOf(zip,'ppt/presentation.xml',check);
 const rels=relationships(zip,'ppt/presentation.xml',check);
 let slides=presentation?findAll(presentation,'sldId').map(item=>rels.get(attr(item,'r:id')??'')?.target).filter((name):name is string=>!!name&&zip.has(name)):[];
 if(!slides.length)slides=zip.names().filter(name=>/^ppt\/slides\/slide\d+\.xml$/i.test(name)).sort((a,b)=>Number(/(\d+)\.xml$/i.exec(a)![1])-Number(/(\d+)\.xml$/i.exec(b)![1]));
 const parts:DocPart[]=[];
 slides.forEach((name,position)=>{
  const index=position+1;if(!want(index))return;
  check();
  const xml=xmlOf(zip,name,check);if(!xml)return;
  const lines:string[]=[];
  const tree=find(xml,'spTree');if(tree)slideShapes(tree,lines);
  const notesPart=[...relationships(zip,name,check).values()].find(rel=>/notesSlide$/.test(rel.type))?.target;
  const notes=notesPart?xmlOf(zip,notesPart,check):null;
  if(notes){
   const text=findAll(notes,'sp').filter(shape=>attr(find(shape,'ph'),'type')==='body').flatMap(shape=>{const body=kid(shape,'txBody');return body?slideParagraphs(body,()=>''):[];});
   if(text.length)lines.push('','> 발표자 노트: '+text.join('\n> '));
  }
  const hidden=attr(find(xml,'sld')??xml,'show')==='0';
  parts.push({index,...hidden?{title:'숨김'}:{},text:tidy(lines)});
 });
 return {parts,total:slides.length,metadata:coreProperties(zip,check),notes:[]};
}

// ---- Excel (xlsx) --------------------------------------------------------------------------------------------------------------

const builtinDates=new Set([14,15,16,17,18,19,20,21,22,27,28,29,30,31,32,33,34,35,36,45,46,47,50,51,52,53,54,55,56,57,58]);
function isDateFormat(code:string){
 const bare=code.replace(/"[^"]*"/g,'').replace(/\[[^\]]*\]/g,'').replace(/\\./g,'');
 return /[dy]/i.test(bare)||/h|s/i.test(bare)&&/:/.test(bare);
}
function serialDate(value:number,base1904:boolean){
 if(!Number.isFinite(value)||value<0||value>2958465)return String(value);
 const ms=Math.round((value+(base1904?1462:0))*86400000)+Date.UTC(1899,11,30);
 const iso=new Date(ms).toISOString();
 if(value<1)return iso.slice(11,19);
 return Number.isInteger(value)?iso.slice(0,10):iso.slice(0,10)+' '+iso.slice(11,19).replace(/:00$/,'');
}
export const columnName=(index:number)=>{let name='';for(let value=index+1;value>0;value=Math.floor((value-1)/26))name=String.fromCharCode(65+(value-1)%26)+name;return name;};
const columnIndex=(ref:string)=>{let value=0;for(const c of ref.toUpperCase()){const code=c.charCodeAt(0);if(code<65||code>90)break;value=value*26+code-64;}return value-1;};
const maxColumns=100;
/** A sheet as a table with column letters and row numbers, so cells can be named ("B7"). */
export function sheetTable(cells:Map<number,Map<number,string>>,notes:string[],name:string):string{
 const rows=[...cells.keys()].sort((a,b)=>a-b).filter(row=>[...cells.get(row)!.values()].some(value=>value.trim()));
 if(!rows.length)return '(빈 시트)';
 let width=0;for(const row of rows)for(const col of cells.get(row)!.keys())if(cells.get(row)!.get(col)!.trim())width=Math.max(width,col+1);
 if(width>maxColumns){notes.push(name+': 열이 '+width+'개라 앞 '+maxColumns+'개(A–'+columnName(maxColumns-1)+')만 표로 옮겼습니다.');width=maxColumns;}
 const line=(values:string[])=>'| '+values.map(cell).join(' | ')+' |';
 return [line(['',...Array.from({length:width},(_,index)=>columnName(index))]),'|'+' --- |'.repeat(width+1),...rows.map(row=>line([String(row+1),...Array.from({length:width},(_,col)=>cells.get(row)!.get(col)??'')]))].join('\n');
}
export function readXlsx(zip:ZipReader,options:OfficeOptions):OfficeText{
 const {check,want}=options;
 const workbook=xmlOf(zip,'xl/workbook.xml',check);
 if(!workbook)throw new Error('xl/workbook.xml이 없습니다');
 const rels=relationships(zip,'xl/workbook.xml',check);
 const base1904=['1','true'].includes(attr(find(workbook,'workbookPr'),'date1904')??'');
 const shared:string[]=[];
 const strings=xmlOf(zip,'xl/sharedStrings.xml',check);
 // A shared string is its text runs; phonetic guides (rPh) are not part of it.
 if(strings)for(const item of kids(find(strings,'sst')??strings,'si'))shared.push(kids(item).filter(child=>child.local==='t'||child.local==='r').map(child=>child.local==='t'?textOf(child):textOf(kid(child,'t')??child)).join(''));
 const dateStyles=new Set<number>(),styles=xmlOf(zip,'xl/styles.xml',check);
 if(styles){
  const custom=new Map<number,string>();
  for(const format of findAll(styles,'numFmt'))custom.set(Number(attr(format,'numFmtId')),attr(format,'formatCode')??'');
  const xfs=find(styles,'cellXfs');
  if(xfs)kids(xfs,'xf').forEach((xf,index)=>{const id=Number(attr(xf,'numFmtId')??0);if(builtinDates.has(id)||custom.has(id)&&isDateFormat(custom.get(id)!))dateStyles.add(index);});
 }
 const sheets=kids(find(workbook,'sheets')??workbook,'sheet');
 const parts:DocPart[]=[],notes:string[]=[];
 sheets.forEach((sheet,position)=>{
  const index=position+1;if(!want(index))return;
  check();
  const name=attr(sheet,'name')??'Sheet'+index,target=rels.get(attr(sheet,'r:id')??'')?.target;
  const xml=target?xmlOf(zip,target,check):null;
  const cells=new Map<number,Map<number,string>>();
  if(xml){
   let nextRow=0;
   for(const row of findAll(xml,'row')){
    const rowIndex=attr(row,'r')?Number(attr(row,'r'))-1:nextRow;nextRow=rowIndex+1;
    let nextCol=0;
    for(const c of kids(row,'c')){
     const ref=attr(c,'r'),col=ref?columnIndex(ref):nextCol;nextCol=col+1;
     const type=attr(c,'t')??'n',raw=kid(c,'v')?textOf(kid(c,'v')!):'';
     let value='';
     if(type==='s')value=shared[Number(raw)]??'';
     else if(type==='inlineStr'){const is=kid(c,'is');value=is?kids(is).filter(child=>child.local==='t'||child.local==='r').map(child=>child.local==='t'?textOf(child):textOf(kid(child,'t')??child)).join(''):'';}
     else if(type==='b')value=raw==='1'?'TRUE':raw==='0'?'FALSE':raw;
     else if(type==='n'&&raw&&dateStyles.has(Number(attr(c,'s')??-1)))value=serialDate(Number(raw),base1904);
     else value=raw;
     if(value!=='')(cells.get(rowIndex)??cells.set(rowIndex,new Map()).get(rowIndex)!).set(col,value);
    }
   }
  }
  parts.push({index,title:name+(attr(sheet,'state')&&attr(sheet,'state')!=='visible'?' (숨김)':''),text:sheetTable(cells,notes,name)});
 });
 return {parts,total:sheets.length,metadata:coreProperties(zip,check),notes};
}

// ---- 한글 HWPX ---------------------------------------------------------------------------------------------------------------------

class HwpxRenderer {
 constructor(private readonly headings:Map<string,number>,private readonly check:()=>void){}
 #count=0;
 blocks(node:XmlNode,inline:boolean):string[]{
  const lines:string[]=[];
  for(const child of kids(node)){if(child.local==='p')lines.push(...this.paragraph(child,inline));else if(child.local==='subList')lines.push(...this.blocks(child,inline));}
  return lines;
 }
 paragraph(node:XmlNode,inline:boolean):string[]{
  if((++this.#count&511)===0)this.check();
  const after:string[]=[];let text='';
  const textRun=(item:XmlNode)=>{for(const child of item.children){
   if(!isNode(child)){text+=child;continue;}
   if(child.local==='tab')text+='\t';else if(child.local==='lineBreak')text+='\n';else if(child.local==='nbSpace'||child.local==='fwSpace')text+=' ';else if(child.local==='hyphen')text+='-';
   else if(child.local!=='markpenBegin'&&child.local!=='markpenEnd'&&child.local!=='titleMark')textRun(child);
  }};
  const walk=(item:XmlNode)=>{for(const child of kids(item)){
   switch(child.local){
    case 't':textRun(child);break;
    case 'tbl':after.push(...this.table(child,inline));break;
    case 'header':case 'footer':case 'secPr':case 'colPr':case 'pageNum':case 'fieldBegin':case 'fieldEnd':case 'linesegarray':break;
    case 'footNote':case 'endNote':{const inner=this.blocks(find(child,'subList')??child,true).join(' ').trim();if(inner)after.push('[주석] '+inner);break;}
    case 'run':case 'ctrl':walk(child);break;
    default:{
     // Text boxes and other objects: their own paragraphs (drawText/subList).
     for(const list of findAll(child,'subList'))after.push(...this.blocks(list,true));
    }
   }
  }};
  walk(node);
  const lines:string[]=[],clean=text.replace(/[ \t]+$/gm,'');
  if(clean.trim()){
   const level=inline?0:this.headings.get(attr(node,'styleIDRef')??'')??0;
   lines.push(level?'\n'+'#'.repeat(level)+' '+clean.replace(/\s*\n\s*/g,' ').trim()+'\n':clean);
  }
  return [...lines,...after];
 }
 table(node:XmlNode,inline:boolean):string[]{
  const grid:string[][]=[];let sequence=0;
  const width=Number(attr(node,'colCnt')??0)||1;
  for(const row of kids(node,'tr'))for(const tc of kids(row,'tc')){
   const address=kid(tc,'cellAddr'),list=kid(tc,'subList')??tc;
   const text=this.blocks(list,true).join('\n');
   let r=address?Number(attr(address,'rowAddr')):NaN,c=address?Number(attr(address,'colAddr')):NaN;
   if(!Number.isInteger(r)||!Number.isInteger(c)||r<0||c<0||r>5000||c>200){r=Math.floor(sequence/width);c=sequence%width;}
   (grid[r]??=[])[c]=text;sequence=r*width+c+1;
  }
  const rows=Array.from({length:grid.length},(_,index)=>Array.from({length:Math.max(width,grid[index]?.length??0)},(_,col)=>grid[index]?.[col]??''));
  if(inline)return [rows.map(row=>row.filter(value=>value.trim()).join(' / ')).filter(Boolean).join(' // ')];
  const table=markdownTable(rows);
  return table?['',table,'']:[];
 }
}
export function readHwpx(zip:ZipReader,options:OfficeOptions):OfficeText{
 const {check,want}=options;
 const manifest=xmlOf(zip,'Contents/content.hpf',check);
 let sections:string[]=[];
 if(manifest){
  const items=new Map(findAll(manifest,'item').map(item=>[attr(item,'id')??'',attr(item,'href')??'']));
  sections=findAll(manifest,'itemref').map(ref=>items.get(attr(ref,'idref')??'')??'').map(href=>partPath(href.startsWith('Contents/')?'':'Contents/',href)??'').filter(name=>/section\d*\.xml$/i.test(name)&&zip.has(name));
 }
 if(!sections.length)sections=zip.names().filter(name=>/^Contents\/section\d+\.xml$/i.test(name)).sort((a,b)=>Number(/(\d+)\.xml$/i.exec(a)![1])-Number(/(\d+)\.xml$/i.exec(b)![1]));
 // Styles named 개요 N / Outline N are the document's headings.
 const headings=new Map<string,number>(),header=xmlOf(zip,'Contents/header.xml',check);
 if(header)for(const style of findAll(header,'style')){const match=/^(?:개요|outline)\s*(\d+)/i.exec(attr(style,'name')??'')??/^outline\s*(\d+)/i.exec(attr(style,'engName')??'');if(match)headings.set(attr(style,'id')??'',Math.min(6,Number(match[1])));}
 const metadata:Record<string,string>={};
 if(manifest){const title=find(manifest,'title');const value=title?textOf(title).trim():'';if(value)metadata.Title=value.slice(0,300);for(const meta of findAll(manifest,'meta')){const name=attr(meta,'name'),value=textOf(meta).trim();if(name==='creator'&&value)metadata.Author=value.slice(0,200);}}
 const parts:DocPart[]=[];
 sections.forEach((name,position)=>{
  const index=position+1;if(!want(index))return;
  check();
  const xml=xmlOf(zip,name,check);if(!xml)return;
  parts.push({index,text:tidy(new HwpxRenderer(headings,check).blocks(find(xml,'sec')??xml,false))});
 });
 return {parts,total:sections.length,metadata,notes:[]};
}

// ---- OpenDocument (odt, odp, ods) --------------------------------------------------------------------------------------------------

const repeatCap=200;
class OdfRenderer {
 constructor(private readonly check:()=>void){}
 #count=0;
 inline(node:XmlNode,after:string[]):string{
  let out='';
  for(const child of node.children){
   if(!isNode(child)){out+=child.replace(/\s+/g,' ');continue;}
   switch(child.local){
    case 's':out+=' '.repeat(Math.min(Number(attr(child,'text:c')??1)||1,100));break;
    case 'tab':out+='\t';break;
    case 'line-break':out+='\n';break;
    case 'note':{const body=kid(child,'note-body');const inner=body?this.blocks(body,true).join(' ').trim():'';if(inner)after.push('[주석] '+inner);break;}
    case 'annotation':case 'bookmark':case 'bookmark-start':case 'bookmark-end':case 'soft-page-break':break;
    case 'frame':{for(const box of findAll(child,'text-box'))after.push(...this.blocks(box,true));break;}
    default:out+=this.inline(child,after);
   }
  }
  return out;
 }
 blocks(node:XmlNode,inline:boolean,depth=0):string[]{
  const lines:string[]=[];
  for(const child of kids(node)){
   if((++this.#count&511)===0)this.check();
   if(child.local==='p'||child.local==='h'){
    const after:string[]=[],text=this.inline(child,after).replace(/[ \t]+$/gm,'').trim();
    const level=child.local==='h'&&!inline?Math.min(6,Number(attr(child,'text:outline-level')??1)||1):0;
    if(text)lines.push(level?'\n'+'#'.repeat(level)+' '+text.replace(/\s*\n\s*/g,' ')+'\n':text);
    lines.push(...after);
   }else if(child.local==='list'){
    // Each item: its first paragraph after a bullet, more paragraphs indented, a nested list one level deeper.
    for(const item of kids(child).filter(entry=>entry.local==='list-item'||entry.local==='list-header')){
     let first=true;
     for(const part of kids(item)){
      const one={...item,children:[part]};
      if(part.local==='list'){lines.push(...this.blocks(one,inline,depth+1));continue;}
      for(const line of this.blocks(one,true,depth)){if(!line.trim())continue;lines.push(inline?line:'  '.repeat(Math.min(depth,8))+(first?'- ':'  ')+line);first=false;}
     }
    }
   }else if(child.local==='table')lines.push(...this.table(child,inline).lines);
   else if(['section','index-body','text-content','deletion'].includes(child.local)){if(child.local!=='deletion')lines.push(...this.blocks(child,inline,depth));}
   else if(child.local==='frame'||child.local==='custom-shape'||child.local==='g'){for(const box of findAll(child,'text-box'))lines.push(...this.blocks(box,true));if(child.local==='custom-shape'||child.local==='g')lines.push(...this.blocks(child,true));}
  }
  return lines;
 }
 /** A table's rows (repeated rows and cells expanded within bounds; trailing empties dropped). */
 rows(table:XmlNode):string[][]{
  const rows:string[][]=[];
  const collect=(node:XmlNode)=>{for(const child of kids(node)){
   if(child.local==='table-row'){
    const values:string[]=[];
    for(const item of kids(child).filter(entry=>entry.local==='table-cell'||entry.local==='covered-table-cell')){
     const text=this.blocks(item,true).join('\n');
     const repeat=Math.min(Number(attr(item,'table:number-columns-repeated')??1)||1,repeatCap);
     for(let index=0;index<repeat&&values.length<repeatCap;index++)values.push(text);
    }
    while(values.length&&!values.at(-1)!.trim())values.pop();
    const repeat=Math.min(Number(attr(child,'table:number-rows-repeated')??1)||1,values.length?1000:20);
    for(let index=0;index<repeat;index++)rows.push(values);
    this.check();
   }else if(['table-header-rows','table-rows','table-row-group'].includes(child.local))collect(child);
  }};
  collect(table);
  while(rows.length&&!rows.at(-1)!.length)rows.pop();
  return rows;
 }
 table(table:XmlNode,inline:boolean):{lines:string[]}{
  const rows=this.rows(table);
  if(inline)return {lines:[rows.map(row=>row.filter(value=>value.trim()).join(' / ')).filter(Boolean).join(' // ')]};
  const rendered=markdownTable(rows);
  return {lines:rendered?['',rendered,'']:[]};
 }
}
export function readOdf(zip:ZipReader,kind:'odt'|'odp'|'ods',options:OfficeOptions):OfficeText{
 const {check,want}=options;
 const content=xmlOf(zip,'content.xml',check);
 if(!content)throw new Error('content.xml이 없습니다');
 const metadata:Record<string,string>={},meta=xmlOf(zip,'meta.xml',check);
 if(meta){for(const [key,local] of [['Title','title'],['Author','initial-creator'],['Modified','date']] as const){const value=find(meta,local);const text=value?textOf(value).trim():'';if(text)metadata[key]=text.slice(0,300);}}
 const renderer=new OdfRenderer(check),body=find(content,'body')??content,parts:DocPart[]=[],notes:string[]=[];
 if(kind==='odt'){
  const text=find(body,'text')??body;
  return {parts:[{index:1,text:tidy(renderer.blocks(text,false))}],total:1,metadata,notes};
 }
 if(kind==='odp'){
  const pages=findAll(body,'page');
  pages.forEach((page,position)=>{
   const index=position+1;if(!want(index))return;
   check();
   const lines:string[]=[];
   for(const frame of kids(page).filter(item=>item.local==='frame'||item.local==='custom-shape'||item.local==='g')){
    const kind=attr(frame,'presentation:class')??'';
    const table=find(frame,'table');
    if(table){lines.push(...renderer.table(table,false).lines);continue;}
    const inner=findAll(frame,'text-box').flatMap(box=>renderer.blocks(box,false));
    if(frame.local!=='frame')inner.push(...renderer.blocks(frame,false));
    if(kind==='title'){const title=inner.join(' ').replace(/\s+/g,' ').trim();if(title)lines.push('### '+title);}
    else lines.push(...inner.map(line=>kind==='outline'&&line&&!line.startsWith('  ')&&!line.startsWith('- ')?'- '+line:line));
   }
   const speaker=kid(page,'notes');
   if(speaker){const text=findAll(speaker,'text-box').flatMap(box=>renderer.blocks(box,true)).filter(line=>line.trim());if(text.length)lines.push('','> 발표자 노트: '+text.join('\n> '));}
   parts.push({index,title:attr(page,'draw:name'),text:tidy(lines)});
  });
  return {parts:parts.map(part=>part.title&&/^(page|슬라이드)\s*\d+$/i.test(part.title)?{index:part.index,text:part.text}:part),total:pages.length,metadata,notes};
 }
 const sheets=kids(find(body,'spreadsheet')??body,'table');
 sheets.forEach((sheet,position)=>{
  const index=position+1;if(!want(index))return;
  check();
  const cells=new Map<number,Map<number,string>>(),name=attr(sheet,'table:name')??'Sheet'+index;
  renderer.rows(sheet).forEach((row,rowIndex)=>{if(row.some(value=>value.trim()))cells.set(rowIndex,new Map(row.map((value,col)=>[col,value] as const).filter(([,value])=>value!=='')));});
  parts.push({index,title:name,text:sheetTable(cells,notes,name)});
 });
 return {parts,total:sheets.length,metadata,notes};
}
