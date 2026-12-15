import {displayWidth,plainCell,splitTables,type Table} from '@agent-os/contracts/markdown-table';

/**
 * Discord does not render Markdown tables. A table becomes a monospace aligned text table in a code block, or, when it is too
 * wide for a phone-sized message, a list of cards (one per row).
 */
export const maxTableColumns=60;

function pad(text:string,width:number,align:Table['align'][number]){
 const gap=Math.max(0,width-displayWidth(text));
 if(align==='right')return ' '.repeat(gap)+text;
 if(align==='center'){const left=Math.floor(gap/2);return ' '.repeat(left)+text+' '.repeat(gap-left);}
 return text+' '.repeat(gap);
}

/** The aligned box form: header, a `─┼─` rule, rows. Null when it is wider than `maxTableColumns`. */
export function boxTable(table:Table):string|null{
 const rows=[table.header,...table.rows].map(row=>row.map(plainCell));
 const widths=table.header.map((_,column)=>Math.max(1,...rows.map(row=>displayWidth(row[column]??''))));
 const total=widths.reduce((sum,width)=>sum+width,0)+3*(widths.length-1);
 if(total>maxTableColumns)return null;
 const line=(row:string[])=>widths.map((width,column)=>pad(row[column]??'',width,table.align[column]??null)).join(' │ ').trimEnd();
 const fixed=widths.map((width,column)=>'─'.repeat(width+(column===0?1:column===widths.length-1?1:2))).join('┼');
 return '```\n'+[line(rows[0]!),fixed,...rows.slice(1).map(line)].join('\n')+'\n```';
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

export function formatTable(table:Table):string{
 return boxTable(table)??(table.rows.length?cardTable(table):'**'+plainCell(table.header.join(' · '))+'**');
}

/** `text` with every Markdown table (also one alone in a code block) replaced by its Discord form. */
export function discordTables(text:string):string{
 if(!text.includes('|')&&!/```\s*(csv|tsv)/i.test(text))return text;
 const segments=splitTables(text);
 if(segments.every(segment=>segment.type==='text'))return text;
 return segments.map(segment=>segment.type==='text'?segment.text:formatTable(segment.table)).join('\n');
}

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
