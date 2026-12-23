import {displayWidth,plainCell,splitTables,type Table} from '@agent-os/contracts/markdown-table';

/**
 * Text forms of Markdown tables for chats that do not render them. Discord's client draws Hangul and box characters at widths no
 * padding can match, so there only a table of plain ASCII cells stays an aligned code block (drawn with - and |) and every other
 * one becomes a list of cards; a final answer shows its tables as images instead (discord-answer.ts). Telegram and Slack get the
 * box form for every table that fits. Long cells wrap inside their column so a box stays within a phone-sized message.
 */
export const maxTableColumns=60;
/** A column is never wrapped narrower than this (or its own width, when that is smaller). */
const minColumn=6;

function pad(text:string,width:number,align:Table['align'][number]){
 const gap=Math.max(0,width-displayWidth(text));
 if(align==='right')return ' '.repeat(gap)+text;
 if(align==='center'){const left=Math.floor(gap/2);return ' '.repeat(left)+text+' '.repeat(gap-left);}
 return text+' '.repeat(gap);
}

/** `text` in lines of at most `width` columns, broken at spaces where possible, inside a word otherwise. */
function wrapCell(text:string,width:number):string[]{
 const lines:string[]=[];
 let line='';
 for(const word of text.split(' ')){
  const joined=line?line+' '+word:word;
  if(displayWidth(joined)<=width){line=joined;continue;}
  if(line){lines.push(line);line='';}
  for(const {segment} of new Intl.Segmenter('ko',{granularity:'grapheme'}).segment(word)){
   if(line&&displayWidth(line+segment)>width){lines.push(line);line='';}
   line+=segment;
  }
 }
 if(line||!lines.length)lines.push(line);
 return lines;
}

/** Column widths that fit `maxTableColumns`, taking from the widest column first. Null when there are too many columns. */
function fitWidths(natural:number[]):number[]|null{
 const widths=[...natural],room=maxTableColumns-3*(widths.length-1);
 let total=widths.reduce((sum,width)=>sum+width,0);
 if(widths.reduce((sum,width)=>sum+Math.min(width,minColumn),0)>room)return null;
 while(total>room){widths[widths.indexOf(Math.max(...widths))]!--;total--;}
 return widths;
}

/** The addresses a code block would lose or make unclickable, as Markdown links. */
export function tableLinks(table:Table):string[]{
 const found=new Map<string,string>();
 for(const cell of [table.header,...table.rows].flat()){
  const rest=cell.replace(/!?\[([^\]]*)\]\(<?(https?:\/\/[^)>\s]+)>?[^)]*\)/g,(_,label:string,url:string)=>{if(!found.has(url))found.set(url,plainCell(label)||url);return ' ';});
  for(const url of rest.match(/https?:\/\/[^\s<>)`|]+/g)??[])if(!found.has(url))found.set(url,url);
 }
 return [...found].map(([url,label])=>label===url?'- <'+url+'>':'- ['+label+'](<'+url+'>)');
}

// The ASCII rule has no | in it: a text that is converted twice (a child's result) must not take the block for a Markdown table again.
const boxLines={bar:' │ ',rule:'─',cross:'┼'},asciiLines={bar:' | ',rule:'-',cross:'-'};
/** The aligned box form: header, a `─┼─` rule, rows (ruled apart when a cell wraps). Null when it has too many columns to fit. */
export function boxTable(table:Table,lines=boxLines):string|null{
 const rows=[table.header,...table.rows].map(row=>row.map(plainCell));
 const widths=fitWidths(table.header.map((_,column)=>Math.max(1,...rows.map(row=>displayWidth(row[column]??'')))));
 if(!widths)return null;
 const cells=rows.map(row=>widths.map((width,column)=>wrapCell(row[column]??'',width)));
 const height=(row:string[][])=>Math.max(...row.map(cell=>cell.length));
 const draw=(row:string[][])=>Array.from({length:height(row)},(_,at)=>widths.map((width,column)=>pad(row[column]![at]??'',width,table.align[column]??null)).join(lines.bar).trimEnd()).join('\n');
 const rule=widths.map((width,column)=>lines.rule.repeat(width+(column===0||column===widths.length-1?1:2))).join(lines.cross);
 const [head,...body]=cells,wrapped=body.some(row=>height(row)>1),links=tableLinks(table);
 return ['```',draw(head!),rule,...body.flatMap((row,index)=>wrapped&&index?[rule,draw(row)]:[draw(row)]),'```',...links].join('\n');
}

/** The card form: `**first cell**` followed by `- header: value` lines, one card per row. */
export function cardTable(table:Table):string{
 const clean=(value:string)=>value.replace(/\s+/g,' ').trim();
 return table.rows.map(row=>{
  const title=clean(row[0]??'')||'-';
  const lines=row.slice(1).flatMap((value,index)=>{
   const text=clean(value),name=clean(plainCell(table.header[index+1]??''));
   return text?['- '+(name?name+': ':'')+text]:[];
  });
  return ['**'+title.replace(/^\*\*(.+)\*\*$/,'$1')+'**',...lines].join('\n');
 }).join('\n\n');
}

const ascii=/^[\x20-\x7e]*$/;
/** A table as Discord text: the aligned form for pure ASCII cells, cards (no column alignment) for anything else. */
export function formatTable(table:Table):string{
 const aligned=[table.header,...table.rows].flat().every(cell=>ascii.test(plainCell(cell)))?boxTable(table,asciiLines):null;
 return aligned??cardForm(table);
}
const cardForm=(table:Table)=>table.rows.length?cardTable(table):'**'+plainCell(table.header.join(' · '))+'**';

function convertTables(text:string,form:(table:Table)=>string):string{
 if(!mayHoldTable(text))return text;
 const segments=splitTables(text);
 if(segments.every(segment=>segment.type==='text'))return text;
 return segments.map(segment=>segment.type==='text'?segment.text:form(segment.table)).join('\n');
}
/** Cheap check before the text is parsed for tables. */
export const mayHoldTable=(text:string)=>text.includes('|')||/```\s*(csv|tsv)/i.test(text);
/** `text` with every Markdown table (also one alone in a code block) replaced by its Discord text form. */
export const discordTables=(text:string)=>convertTables(text,formatTable);
/** The same for Telegram and Slack: the aligned box, or cards with too many columns. */
export const boxTables=(text:string)=>convertTables(text,table=>boxTable(table)??cardForm(table));

const fenceLine=/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
/** The opening line of a code block still open at the end of `text`, or undefined. */
export function openFenceOf(text:string):string|undefined{
 let open:{marker:string;line:string}|undefined;
 for(const line of text.split('\n')){
  const match=fenceLine.exec(line);
  if(!match)continue;
  const marker=match[1]!;
  if(!open){if(!(marker[0]==='`'&&match[2]!.includes('`')))open={marker,line:line.trim()};}
  else if(marker[0]===open.marker[0]&&marker.length>=open.marker.length&&!match[2]!.trim())open=undefined;
 }
 return open?.line;
}

/** Cuts a message at `max` characters, closing a code block the cut left open. */
export function clipFenced(value:string,max:number){
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-5)break;out+=point;}
 out+='…';
 return openFenceOf(out)?out+'\n```':out;
}

/** Makes every message of a split text stand alone: a code block cut by a split is closed and opened again in the next one. */
export function* balanceFences(chunks:Iterable<string>):Generator<string>{
 let reopen:string|undefined;
 for(const chunk of chunks){
  const text=reopen?reopen+'\n'+chunk:chunk;
  const open=openFenceOf(text);
  reopen=open;
  yield open?text.replace(/\n+$/,'')+'\n```':text;
 }
}
