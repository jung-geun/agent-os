import {inflateRawSync,inflateSync} from 'node:zlib';
import {AppError} from '@agent-os/contracts';
import {CfbReader} from './native-cfb.ts';

/*
 * Text of an HWP 5.x document (한글's binary format): a CFB container whose FileHeader says whether the BodyText/Section* streams
 * are compressed (raw deflate) and whether the document is password-protected or a distribution (배포용) copy, whose body is
 * encrypted. Each section is a sequence of records (tag, level, size); a paragraph's text is the PARA_TEXT record (UTF-16LE with
 * control characters that take one or eight code units), and a table is a CTRL_HEADER "tbl " with a TABLE record and one
 * LIST_HEADER per cell, followed by the cell's paragraphs.
 */

const TAG={paraHeader:66,paraText:67,ctrlHeader:71,listHeader:72,table:77} as const;
const ctrl=(id:string)=>((id.charCodeAt(0)<<24)|(id.charCodeAt(1)<<16)|(id.charCodeAt(2)<<8)|id.charCodeAt(3))>>>0;
const CTRL={table:ctrl('tbl '),header:ctrl('head'),footer:ctrl('foot'),footnote:ctrl('fn  '),endnote:ctrl('en  '),comment:ctrl('tcmt')} as const;
export const hwpFlags={compressed:1,password:2,distribution:4,drm:16} as const;

interface HwpRecord {tag:number;level:number;data:Buffer;children:HwpRecord[]}

export interface HwpDocument {version:string;sections:string[];metadata:Record<string,string>}

/** Records of one section as a tree by their level. */
export function hwpRecords(body:Buffer):HwpRecord[]{
 const root:HwpRecord={tag:-1,level:-1,data:Buffer.alloc(0),children:[]},stack=[root];
 let at=0;
 while(at+4<=body.length){
  const head=body.readUInt32LE(at);at+=4;
  const tag=head&0x3ff,level=(head>>>10)&0x3ff;let size=head>>>20;
  if(size===0xfff){if(at+4>body.length)break;size=body.readUInt32LE(at);at+=4;}
  if(at+size>body.length)size=body.length-at;
  const record:HwpRecord={tag,level,data:body.subarray(at,at+size),children:[]};at+=size;
  while(stack.length>1&&stack.at(-1)!.level>=level)stack.pop();
  stack.at(-1)!.children.push(record);stack.push(record);
 }
 return root.children;
}

// Control characters of PARA_TEXT: char controls take one code unit, inline and extended controls eight (the code, six units of
// data, the code again).
const charControls=new Set([0,10,13,24,25,26,27,28,29,30,31]);
/** A paragraph's text with its control characters turned into text (tab, line break, spaces) or left out (objects, fields). */
export function paragraphText(data:Buffer){
 let out='';
 for(let at=0;at+1<data.length;){
  const code=data.readUInt16LE(at);
  if(code>=32){out+=String.fromCharCode(code);at+=2;continue;}
  if(charControls.has(code)){
   if(code===10)out+='\n';else if(code===24)out+='-';else if(code===30||code===31)out+=' ';
   at+=2;continue;
  }
  if(code===9)out+='\t';
  at+=16;
 }
 return out;
}

const cellText=(text:string)=>text.replace(/\|/g,'\\|').replace(/\s*\n\s*/g,'<br>').trim();

class Renderer {
 constructor(private readonly check:()=>void){}
 #count=0;
 paragraphs(nodes:readonly HwpRecord[],inline:boolean):string[]{
  const lines:string[]=[];
  for(const node of nodes){
   if(node.tag===TAG.paraHeader)lines.push(...this.paragraph(node,inline));
   else if(node.tag===TAG.ctrlHeader)lines.push(...this.control(node,inline));
  }
  return lines;
 }
 paragraph(node:HwpRecord,inline:boolean):string[]{
  if((++this.#count&255)===0)this.check();
  const lines:string[]=[];
  const text=node.children.filter(child=>child.tag===TAG.paraText).map(child=>paragraphText(child.data)).join('').replace(/[ \t]+$/gm,'');
  if(text.trim())lines.push(text);
  for(const child of node.children)if(child.tag===TAG.ctrlHeader)lines.push(...this.control(child,inline));
  return lines;
 }
 control(node:HwpRecord,inline:boolean):string[]{
  const id=node.data.length>=4?node.data.readUInt32LE(0):0;
  if(id===CTRL.header||id===CTRL.footer||id===CTRL.comment)return [];
  if(id===CTRL.table)return this.table(node,inline);
  const inner=this.paragraphs(this.#paragraphsBelow(node),true);
  if(!inner.length)return [];
  if(id===CTRL.footnote||id===CTRL.endnote)return ['[주석] '+inner.join(' ')];
  return inner;
 }
 /** The first paragraphs below a control (text boxes, notes), without going into those paragraphs' own controls. */
 #paragraphsBelow(node:HwpRecord):HwpRecord[]{
  const out:HwpRecord[]=[],stack=[...node.children].reverse();
  while(stack.length){const item=stack.pop()!;if(item.tag===TAG.paraHeader){out.push(item);continue;}for(let index=item.children.length-1;index>=0;index--)stack.push(item.children[index]!);}
  return out;
 }
 table(node:HwpRecord,inline:boolean):string[]{
  const info=node.children.find(child=>child.tag===TAG.table);
  const rows=info&&info.data.length>=8?info.data.readUInt16LE(4):0,cols=info&&info.data.length>=8?info.data.readUInt16LE(6):0;
  const cells:{row:number;col:number;text:string}[]=[];
  let current:{row:number;col:number;paragraphs:HwpRecord[]}|undefined;
  const flush=()=>{if(current)cells.push({row:current.row,col:current.col,text:this.paragraphs(current.paragraphs,true).join('\n')});current=undefined;};
  for(const child of node.children){
   if(child.tag===TAG.listHeader){
    flush();
    // The cell's address follows the list header (8 bytes in the files written by 한글; 6 in the format document): whichever fits.
    const address=[8,6].map(offset=>child.data.length>=offset+4?{col:child.data.readUInt16LE(offset),row:child.data.readUInt16LE(offset+2)}:null).find(value=>value&&value.row<Math.max(rows,1)&&value.col<Math.max(cols,1));
    current={row:address?.row??-1,col:address?.col??-1,paragraphs:child.children.filter(item=>item.tag===TAG.paraHeader)};
   }else if(child.tag===TAG.paraHeader&&current)current.paragraphs.push(child);
  }
  flush();
  if(!cells.length)return [];
  if(inline)return [cells.map(cell=>cell.text.replace(/\s+/g,' ').trim()).filter(Boolean).join(' / ')];
  // A cell without a usable address takes the next free place, row by row.
  const width=Math.max(1,cols,...cells.map(cell=>cell.col+1)),grid:string[][]=[];
  let next=0;
  for(const cell of cells){
   let row=cell.row,col=cell.col;
   if(row<0||col<0||grid[row]?.[col]!==undefined){while(grid[Math.floor(next/width)]?.[next%width]!==undefined)next++;row=Math.floor(next/width);col=next%width;}
   (grid[row]??=[])[col]=cellText(cell.text);
   next=Math.max(next,row*width+col+1);
  }
  const height=Math.max(rows,grid.length),table:string[]=[];
  for(let row=0;row<height;row++){
   const values=Array.from({length:width},(_,col)=>grid[row]?.[col]??'');
   table.push('| '+values.join(' | ')+' |');
   if(row===0)table.push('|'+' --- |'.repeat(width));
  }
  return ['',...table,''];
 }
}

function inflate(raw:Buffer,limit:number){
 try{return inflateRawSync(raw,{maxOutputLength:limit});}
 catch(error){
  if((error as {code?:string}).code==='ERR_BUFFER_TOO_LARGE'||error instanceof RangeError)throw new AppError('invalid_input','압축을 풀면 너무 커지는 HWP 구역이라 읽지 않았습니다.',422);
  // A few writers keep the zlib header.
  try{return inflateSync(raw,{maxOutputLength:limit});}catch{throw new AppError('invalid_input','HWP 본문의 압축을 풀지 못했습니다(손상된 문서).',422);}
 }
}

/** The sections of an HWP 5.x file as Markdown-like text (paragraphs, tables as Markdown tables, notes marked). */
export function readHwp(data:Buffer,options:{check?:()=>void;sectionBytes?:number}={}):HwpDocument{
 if(data.subarray(0,32).toString('latin1').startsWith('HWP Document File V'))throw new AppError('invalid_input','HWP 3.x(한글 97 이전) 형식은 읽을 수 없습니다. 한글에서 HWP 5.0 이상이나 HWPX·PDF로 저장해 보내 주세요.',422);
 const check=options.check??(()=>undefined),limit=options.sectionBytes??64*1024*1024;
 const cfb=new CfbReader(data);
 const header=cfb.read('FileHeader');
 if(!header||header.length<40||!header.toString('latin1',0,17).startsWith('HWP Document File'))throw new AppError('invalid_input','HWP 문서가 아닙니다(FileHeader 서명이 없음). 구버전 Office 문서(doc·xls·ppt)일 수 있습니다.',422);
 const raw=header.readUInt32LE(32),flags=header.readUInt32LE(36);
 const version=[raw>>>24,(raw>>>16)&0xff,(raw>>>8)&0xff,raw&0xff].join('.');
 if(flags&hwpFlags.password)throw new AppError('invalid_input','암호가 걸린 한글 문서라 읽을 수 없습니다. 암호를 푼 뒤 다시 보내 주세요.',422);
 if(flags&hwpFlags.distribution)throw new AppError('invalid_input','배포용(보기 전용) 한글 문서라 본문이 암호화되어 있어 읽을 수 없습니다. 한글에서 일반 문서나 PDF로 저장해 보내 주세요.',422);
 if(flags&hwpFlags.drm)throw new AppError('invalid_input','DRM이 걸린 한글 문서라 읽을 수 없습니다.',422);
 const names=cfb.list().filter(name=>/^BodyText\/Section\d+$/i.test(name)).sort((a,b)=>Number(/\d+$/.exec(a)![0])-Number(/\d+$/.exec(b)![0]));
 const sections:string[]=[];
 for(const name of names){
  check();
  const stream=cfb.read(name)!,body=flags&hwpFlags.compressed?inflate(stream,limit):stream;
  sections.push(new Renderer(check).paragraphs(hwpRecords(body),false).join('\n').replace(/\n{3,}/g,'\n\n').trim());
 }
 // No body at all (a damaged file): the preview text 한글 keeps beside it is better than nothing.
 if(!sections.length){
  const preview=cfb.read('PrvText');
  if(preview)sections.push('[본문(BodyText)이 없어 한글이 저장한 미리보기 텍스트만 읽었습니다]\n'+preview.toString('utf16le').replace(/\0+$/,'').trim());
  else throw new AppError('invalid_input','HWP 본문(BodyText)이 없는 문서입니다.',422);
 }
 return {version,sections,metadata:{}};
}
