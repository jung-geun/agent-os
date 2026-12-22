import type {StudioDocument} from '@agent-os/contracts/studio';
import {tableAt,type TableAlign} from '@agent-os/contracts/markdown-table';
import {parseMarkdown} from './agent-chat-model.ts';
import {ImportProblem} from './studio-zip.ts';

/*
 * The document editor's view of a document (docs/artifacts.md): one entry for each heading, paragraph, list … of its Markdown. A block that
 * is not touched is written back exactly as it was.
 */
export type DocType='paragraph'|'h1'|'h2'|'h3'|'h4'|'ul'|'ol'|'quote'|'code'|'table'|'rule';
export const docTypes:readonly {value:DocType;label:string}[]=[{value:'paragraph',label:'본문'},{value:'h1',label:'제목 1'},{value:'h2',label:'제목 2'},{value:'h3',label:'제목 3'},{value:'h4',label:'제목 4'},{value:'ul',label:'글머리 목록'},{value:'ol',label:'번호 목록'},{value:'quote',label:'인용'},{value:'code',label:'코드'},{value:'table',label:'표'},{value:'rule',label:'구분선'}];
export interface DocTable {align:TableAlign[];/** The header row first. */rows:string[][]}
export interface DocBlock {key:string;id?:string|undefined;type:DocType;/** Inline Markdown; a list has one item per line. */text:string;language?:string|undefined;table?:DocTable|undefined;/** The Markdown it was read from, until it is changed. */source?:string|undefined}

let made=0;
export const newBlock=(type:DocType='paragraph',text=''):DocBlock=>({key:'n'+(++made),type,text,...type==='table'?{table:{align:[null,null],rows:[['제목 1','제목 2'],['','']]}}:{}});

const bullet=/^\s*[-*+]\s+(.*)$/,numbered=/^\s*\d+[.)]\s+(.*)$/;
/** The Markdown source of each block of a text, in order. */
export function splitMarkdown(text:string):string[]{
 const lines=text.replace(/\r\n?/g,'\n').split('\n'),ends:number[]=[];
 parseMarkdown(text,{ends});
 return ends.map((end,index)=>{let from=ends[index-1]??0;while(from<end&&!lines[from]!.trim())from++;let to=end;while(to>from&&!lines[to-1]!.trim())to--;return lines.slice(from,to).join('\n');}).filter(source=>source!=='');
}
function readBlock(source:string):Pick<DocBlock,'type'|'text'|'language'|'table'>{
 const lines=source.split('\n'),fence=/^\s*```\s*([\w+-]*)\s*$/.exec(lines[0]!),[block]=parseMarkdown(source);
 if(fence)return {type:'code',language:fence[1]??'',text:lines.slice(1,lines.length>1&&/^\s*```\s*$/.test(lines.at(-1)!)?-1:undefined).join('\n')};
 switch(block?.type){
  case 'heading':return {type:('h'+block.level) as DocType,text:/^#{1,4}\s+(.+?)\s*#*\s*$/.exec(source)?.[1]??source};
  case 'rule':return {type:'rule',text:''};
  case 'table':{const found=tableAt(lines,0);return found?{type:'table',text:'',table:{align:found.table.align,rows:[found.table.header,...found.table.rows]}}:{type:'paragraph',text:source};}
  case 'list':{
   const items:string[]=[];
   for(const line of lines){const item=(block.ordered?numbered:bullet).exec(line)?.[1];if(item !== undefined)items.push(item);else if(items.length)items[items.length-1]+=' '+line.trim();}
   return {type:block.ordered?'ol':'ul',text:items.join('\n')};
  }
  case 'quote':return {type:'quote',text:lines.map(line=>line.replace(/^\s*>\s?/,'')).join('\n')};
  default:return {type:'paragraph',text:source};
 }
}
export const readMarkdown=(text:string,id?:string):DocBlock[]=>splitMarkdown(text).map((source,index)=>({key:'n'+(++made),...index===0&&id?{id}:{},...readBlock(source),source}));
export const readDocument=(document:StudioDocument):DocBlock[]=>document.blocks.flatMap(block=>readMarkdown(block.text,block.id));

const cellText=(text:string)=>text.replace(/\s*\n\s*/g,' ').replaceAll('|','\\|').trim();
export const tableMarkdown=({align,rows}:DocTable):string=>{
 const row=(cells:readonly string[])=>'| '+cells.map(cellText).join(' | ')+' |',[header,...body]=rows;
 return [row(header!),'|'+align.map(side=>side==='center'?':---:':side==='right'?'---:':side==='left'?':---':'---').join('|')+'|',...body.map(row)].join('\n');
};
const fenceLanguage=(text:string)=>text.replace(/[^\w+-]/g,'');
/** A block as Markdown; '' when there is nothing in it. */
export function blockMarkdown(block:DocBlock):string{
 if(block.source !== undefined)return block.source;
 const text=block.text.replace(/\r\n?/g,'\n'),lines=text.split('\n').map(line=>line.trim()).filter(Boolean);
 switch(block.type){
  case 'paragraph':return text.trim();
  case 'ul':return lines.map(line=>'- '+line).join('\n');
  case 'ol':return lines.map((line,index)=>index+1+'. '+line).join('\n');
  case 'quote':return text.trim()?text.trim().split('\n').map(line=>line?'> '+line:'>').join('\n'):'';
  case 'code':return '```'+fenceLanguage(block.language??'')+'\n'+text+'\n```';
  case 'rule':return '---';
  case 'table':return block.table?tableMarkdown(block.table):'';
  default:return lines.length?'#'.repeat(Number(block.type[1]))+' '+lines.join(' '):'';
 }
}
/** A block as another type, with its words: a table takes a line for each row, and gives its rows back as lines. */
export function convertBlock(block:DocBlock,type:DocType):DocBlock{
 const text=block.type==='table'&&block.table?block.table.rows.map(row=>row.filter(Boolean).join(' | ')).filter(Boolean).join('\n'):block.text,lines=text.split('\n').filter(line=>line.trim());
 if(type===block.type)return block;
 return type==='table'?{...block,type,text:'',source:undefined,table:{align:[null,null],rows:[...lines.map(line=>[line,'']),...Array.from({length:Math.max(0,2-lines.length)},()=>['',''])]}}:{...block,type,text,table:undefined,source:undefined};
}
const most={blocks:2_000,text:200_000} as const;
/** The stored form. A document of more blocks than a version may have keeps neighbours together in one Markdown block. */
export function writeDocument(blocks:readonly DocBlock[]):StudioDocument{
 const parts=blocks.map(block=>({id:block.id,text:blockMarkdown(block)})).filter(part=>part.text!==''),seen=new Set<string>();
 const size=Math.ceil(parts.length/most.blocks)||1,out:StudioDocument['blocks']=[];
 for(let at=0;at<parts.length;at+=size){
  const group=parts.slice(at,at+size),id=group[0]!.id;
  out.push({...id&&!seen.has(id)?{id}:{},type:'markdown',text:group.map(part=>part.text).join('\n\n')});
  if(id)seen.add(id);
 }
 return {blocks:out};
}
/** A Markdown file as the blocks of a document: read as text only, raw HTML in it stays text. */
export function importMarkdown(source:string):DocBlock[]{
 const text=source.replace(/^\ufeff/,'');
 if(text.includes('\u0000'))throw new ImportProblem('텍스트 파일이 아닙니다.');
 const blocks=readMarkdown(text);
 if(!blocks.length)throw new ImportProblem('가져올 내용이 없습니다.');
 if(blocks.some(block=>block.source!.length>most.text))throw new ImportProblem('한 문단이나 코드 블록이 너무 깁니다 (최대 '+most.text.toLocaleString('ko-KR')+'자).');
 return blocks;
}
export const documentMarkdown=(document:StudioDocument)=>document.blocks.map(block=>block.text.trim()).filter(Boolean).join('\n\n')+'\n';

// ---- typing ----------------------------------------------------------------------------------------------------------------------------------

export interface TextRange {text:string;from:number;to:number}
/** Puts `mark` around the selected text, or takes it away when it is there. */
export function toggleMark({text,from,to}:TextRange,mark:'**'|'*'|'`'):TextRange{
 while(from<to&&/\s/.test(text[from]!))from++;
 while(to>from&&/\s/.test(text[to-1]!))to--;
 const size=mark.length,run=(at:number,by:1|-1)=>{let count=0;while(text[at+count*by]===mark[0])count++;return count;};
 const around=Math.min(run(from-1,-1),run(to,1)),has=mark==='**'?around>=2:mark==='*'?around===1||around>=3:around>=1;
 if(has)return {text:text.slice(0,from-size)+text.slice(from,to)+text.slice(to+size),from:from-size,to:to-size};
 return {text:text.slice(0,from)+mark+text.slice(from,to)+mark+text.slice(to),from:from+size,to:to+size};
}
/** An http(s) address safe inside a Markdown link, or null. */
export function linkAddress(value:string):string|null{
 const text=value.trim();
 try{const url=new URL(/^[a-z][a-z0-9+.-]*:/i.test(text)&&!/^[^/:]+:\d/.test(text)?text:'https://'+text);return /^https?:$/.test(url.protocol)&&url.hostname.includes('.')?url.href.replaceAll('(','%28').replaceAll(')','%29'):null;}catch{return null;}
}
export function putLink({text,from,to}:TextRange,label:string,address:string):TextRange{
 const link='['+(label.replace(/[\[\]\n]/g,' ').trim()||address)+']('+address+')';
 return {text:text.slice(0,from)+link+text.slice(to),from:from+link.length,to:from+link.length};
}
