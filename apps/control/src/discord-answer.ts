import {plainCell,splitTables,type Table} from '@agent-os/contracts/markdown-table';
import {clipText} from '@agent-os/contracts/native-activity';
import {formatTable,mayHoldTable,tableLinks} from './discord-tables.ts';
import type {TableRenderer} from './discord-table-image.ts';

/**
 * A final answer whose tables are images: text and tables in their order, each image on the message that ends with the text before
 * it (Discord shows a message's files below its text), its links and the text after it in the next one.
 */
export interface AnswerImage{name:string;data:Buffer;description:string;from:number;to:number}
export type AnswerPart={type:'text';text:string}|{type:'table';table:Table;images:AnswerImage[]|null};

/** Discord's limit for an attachment's description (alt text) is 1024 characters. */
export const altTextLimit=1000;
function altText(table:Table,from:number,to:number,part:string){
 return clipText(['표'+part,table.header.join(' | '),...table.rows.slice(from,to).map(row=>row.join(' | '))].join('\n'),altTextLimit);
}

/**
 * The parts of `text`, or null when it has no table or none could be drawn (it then goes out as text, discordTables). `text` is
 * already redacted; the cells are redacted once more as they are drawn, since removing Markdown from a cell can join what it kept apart.
 */
export async function tableAnswer(text:string,renderer:TableRenderer,redact:(value:string)=>string):Promise<AnswerPart[]|null>{
 if(!mayHoldTable(text))return null;
 const segments=splitTables(text),clean=(cell:string)=>redact(plainCell(cell));
 const drawn=segments.flatMap(segment=>segment.type==='table'?[{header:segment.table.header.map(clean),align:segment.table.align,rows:segment.table.rows.map(row=>row.map(clean))}]:[]);
 if(!drawn.length)return null;
 const images=await renderer.render(drawn).catch(()=>null);
 if(!images?.some(item=>item?.length))return null;
 let index=0;
 return segments.map(segment=>{
  if(segment.type==='text')return segment;
  const at=index++,table=drawn[at]!,parts=images[at];
  return {type:'table',table:segment.table,images:parts?.length?parts.map((image,part)=>({...image,name:'table-'+(at+1)+(parts.length>1?'-'+(part+1):'')+'.png',description:altText(table,image.from,image.to,parts.length>1?' ('+(part+1)+'/'+parts.length+')':'')})):null};
 });
}

export interface AnswerMessage{slot:number;content:string;image?:AnswerImage}
/**
 * Sends message number `slot` of an answer and tells whether it carries its image. When a message with an image failed, the same slot
 * is sent again without it: if the image did arrive after all, nothing new may be posted and the result is true.
 */
export type AnswerSender=(message:AnswerMessage)=>Promise<boolean>;

const joined=(before:string,after:string)=>[before.trimEnd(),after.replace(/^(?:[ \t]*\n)+/,'')].filter(Boolean).join('\n\n');

/** Sends the parts in order. After the first image that fails, the rest of the answer goes out as text. */
export async function sendAnswer(parts:readonly AnswerPart[],split:(text:string)=>string[],send:AnswerSender,refused:(error:unknown)=>void=()=>{}):Promise<void>{
 let slot=0,pending='',pictures=true;
 const chunksOf=(text:string)=>split(text).filter(chunk=>chunk.trim());
 const post=async(chunks:readonly string[])=>{for(const content of chunks)await send({slot:slot++,content});};
 for(const part of parts){
  if(part.type==='text'){pending=joined(pending,part.text);continue;}
  const {table,images}=part,rows=(from:number,to?:number):Table=>({...table,rows:table.rows.slice(from,to)});
  if(!images||!pictures){pending=joined(pending,formatTable(table));continue;}
  let after=tableLinks(table).join('\n');
  for(const image of images){
   const chunks=chunksOf(pending),content=chunks.pop()??'';
   await post(chunks);
   pending='';
   if(await send({slot,content,image}).catch(error=>{refused(error);return false;})){slot++;continue;}
   pictures=false;
   const [first='…',...more]=chunksOf(joined(content,formatTable(rows(image.from))));
   if(await send({slot:slot++,content:first}))after=joined(tableLinks(rows(0,image.to)).join('\n'),image.to<table.rows.length?formatTable(rows(image.to)):'');
   else{await post(more);after=tableLinks(rows(0,image.from)).join('\n');}
   break;
  }
  pending=after;
 }
 await post(chunksOf(pending));
}
