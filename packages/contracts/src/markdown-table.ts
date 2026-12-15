/**
 * Markdown (GFM) pipe tables, shared by the web chat and the Discord channel. Pure functions, no dependencies.
 * A table is a header row, a delimiter row (`|---|:--:|`) and body rows. A table is also recognised when a fenced code block
 * holds nothing but a table (```, ```markdown, ```md, ```table; ```csv and ```tsv for delimited text).
 */
export type TableAlign='left'|'center'|'right'|null;
export type Table={header:string[];align:TableAlign[];rows:string[][]};
/** A run of whole lines: untouched text, or a table that replaced the lines it came from. */
export type TableSegment={type:'text';text:string}|{type:'table';table:Table};

/** Cells of one table row. Pipes inside `code` or escaped as `\|` do not separate cells; `\|` becomes `|`. */
export function splitRow(line:string):string[]{
 const text=line.trim(),cells:string[]=[];
 let cell='',i=0,lastWasSeparator=false;
 while(i<text.length){
  const ch=text[i]!;
  lastWasSeparator=false;
  if(ch==='\\'&&text[i+1]==='|'){cell+='|';i+=2;continue;}
  if(ch==='`'){
   let run=1;
   while(text[i+run]==='`')run++;
   const ticks='`'.repeat(run);
   // A code span ends at a run of the same length; without one the backticks are plain text.
   let close=-1;
   for(let at=text.indexOf(ticks,i+run);at>=0;at=text.indexOf(ticks,at+1)){
    if(text[at-1]!=='`'&&text[at+run]!=='`'){close=at;break;}
   }
   if(close>=0){cell+=text.slice(i,close+run).replaceAll('\\|','|');i=close+run;continue;}
   cell+=ticks;i+=run;continue;
  }
  if(ch==='|'){cells.push(cell);cell='';i++;lastWasSeparator=true;continue;}
  cell+=ch;i++;
 }
 cells.push(cell);
 if(text.startsWith('|'))cells.shift();
 if(lastWasSeparator)cells.pop();
 return cells.map(value=>value.trim().replace(/<br\s*\/?>/gi,' '));
}

const delimiterCell=/^:?-+:?$/;
/** The alignment of each column when `line` is a delimiter row, otherwise null. */
export function delimiterRow(line:string):TableAlign[]|null{
 if(!/^[\s|:\-]+$/.test(line)||!line.includes('-'))return null;
 const cells=splitRow(line);
 if(!cells.length||!cells.every(cell=>delimiterCell.test(cell)))return null;
 return cells.map(cell=>cell.startsWith(':')?(cell.endsWith(':')?'center':'left'):cell.endsWith(':')?'right':null);
}
const hasPipe=(line:string)=>line.includes('|');

/** A table starting at `lines[start]`: its end (exclusive) and content, or null (also while the delimiter row is still unwritten). */
export function tableAt(lines:readonly string[],start:number):{table:Table;end:number}|null{
 const head=lines[start],next=lines[start+1];
 if(head===undefined||next===undefined||!hasPipe(head)||!head.trim())return null;
 const align=delimiterRow(next);
 if(!align)return null;
 const header=splitRow(head);
 if(header.length!==align.length)return null;
 const rows:string[][]=[];
 let end=start+2;
 while(end<lines.length&&lines[end]!.trim()&&hasPipe(lines[end]!)){rows.push(splitRow(lines[end]!));end++;}
 // Uneven rows keep every cell: the table is as wide as its widest row.
 const width=Math.max(header.length,...rows.map(row=>row.length));
 const pad=<T,>(items:T[],fill:T)=>items.concat(Array<T>(width-items.length).fill(fill));
 return {table:{header:pad(header,''),align:pad(align,null),rows:rows.map(row=>pad(row,''))},end};
}

function delimited(lines:string[],separator:string):Table|null{
 const rows=lines.filter(line=>line.trim()).map(line=>parseDelimitedLine(line,separator));
 if(rows.length<2)return null;
 const width=rows[0]!.length;
 if(width<2||rows.some(row=>row.length!==width))return null;
 return {header:rows[0]!,align:Array(width).fill(null),rows:rows.slice(1)};
}
function parseDelimitedLine(line:string,separator:string):string[]{
 const cells:string[]=[];
 let cell='',quoted=false;
 for(let i=0;i<line.length;i++){
  const ch=line[i]!;
  if(quoted){if(ch==='"'&&line[i+1]==='"'){cell+='"';i++;}else if(ch==='"')quoted=false;else cell+=ch;}
  else if(ch==='"'&&!cell)quoted=true;
  else if(ch===separator){cells.push(cell.trim());cell='';}
  else cell+=ch;
 }
 cells.push(cell.trim());
 return cells;
}

const tableLanguages=new Set(['','markdown','md','table']);
/** The table a fenced block consists of, when its whole content is one table; null leaves the block as code. */
export function fencedTable(body:string,language:string):Table|null{
 const lang=language.toLowerCase(),lines=body.replace(/\r\n?/g,'\n').split('\n');
 while(lines.length&&!lines[0]!.trim())lines.shift();
 while(lines.length&&!lines.at(-1)!.trim())lines.pop();
 if(!lines.length)return null;
 if(tableLanguages.has(lang)){
  const found=tableAt(lines,0);
  return found&&found.end===lines.length?found.table:null;
 }
 if(lang==='csv')return delimited(lines,',');
 if(lang==='tsv')return delimited(lines,'\t');
 return null;
}

const openFence=/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
/** Splits text into untouched lines and tables, both in plain Markdown and in fenced blocks that contain only a table. */
export function splitTables(source:string):TableSegment[]{
 const lines=source.split('\n'),out:TableSegment[]=[];
 let text:string[]=[];
 const flush=()=>{if(text.length){out.push({type:'text',text:text.join('\n')});text=[];}};
 let i=0;
 while(i<lines.length){
  const line=lines[i]!,open=openFence.exec(line);
  if(open){
   const marker=open[1]!;
   let end=i+1;
   while(end<lines.length){
    const close=/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(lines[end]!);
    if(close&&close[1]![0]===marker[0]&&close[1]!.length>=marker.length)break;
    end++;
   }
   const closed=end<lines.length,table=closed?fencedTable(lines.slice(i+1,end).join('\n'),open[2]!):null;
   if(table){flush();out.push({type:'table',table});}
   else text.push(...lines.slice(i,closed?end+1:end));
   i=closed?end+1:end;
   continue;
  }
  const found=tableAt(lines,i);
  if(found){flush();out.push({type:'table',table:found.table});i=found.end;continue;}
  text.push(line);i++;
 }
 flush();
 return out;
}

const wide:[number,number][]=[[0x1100,0x115f],[0x231a,0x231b],[0x2329,0x232a],[0x23e9,0x23ec],[0x23f0,0x23f0],[0x23f3,0x23f3],[0x25fd,0x25fe],[0x2614,0x2615],[0x2648,0x2653],[0x267f,0x267f],[0x2693,0x2693],[0x26a1,0x26a1],[0x26aa,0x26ab],[0x26bd,0x26be],[0x26c4,0x26c5],[0x26ce,0x26ce],[0x26d4,0x26d4],[0x26ea,0x26ea],[0x26f2,0x26f3],[0x26f5,0x26f5],[0x26fa,0x26fa],[0x26fd,0x26fd],[0x2705,0x2705],[0x270a,0x270b],[0x2728,0x2728],[0x274c,0x274c],[0x274e,0x274e],[0x2753,0x2755],[0x2757,0x2757],[0x2795,0x2797],[0x27b0,0x27b0],[0x27bf,0x27bf],[0x2b1b,0x2b1c],[0x2b50,0x2b50],[0x2b55,0x2b55],[0x2e80,0x303e],[0x3041,0x33ff],[0x3400,0x4dbf],[0x4e00,0xa4cf],[0xa960,0xa97f],[0xac00,0xd7a3],[0xf900,0xfaff],[0xfe30,0xfe6f],[0xff00,0xff60],[0xffe0,0xffe6],[0x1f004,0x1f004],[0x1f0cf,0x1f0cf],[0x1f18e,0x1f18e],[0x1f191,0x1f19a],[0x1f200,0x1f64f],[0x1f680,0x1f6ff],[0x1f7e0,0x1f7eb],[0x1f90c,0x1f9ff],[0x1fa70,0x1faff],[0x20000,0x3fffd]];
const zeroWidth=/^[\p{M}\u200b-\u200f\u2060\ufe00-\ufe0f]$/u;
const pictographic=/^\p{Extended_Pictographic}$/u;
/** Columns a text takes in a monospace font: East Asian wide/fullwidth characters and emoji count 2, combining marks 0. */
export function displayWidth(text:string):number{
 const points=Array.from(text);
 let total=0;
 for(let i=0;i<points.length;i++){
  const ch=points[i]!,cp=ch.codePointAt(0)!;
  if(zeroWidth.test(ch)||cp<32)continue;
  if(cp<0x1100){total+=pictographic.test(ch)&&points[i+1]==='\ufe0f'?2:1;continue;}
  total+=wide.some(([from,to])=>cp>=from&&cp<=to)?2:1;
 }
 return total;
}

/** A cell as plain text: inline Markdown markers removed (links keep their label). */
export function plainCell(value:string):string{
 return value
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g,'$1')
  .replace(/`+([^`]*)`+/g,'$1')
  .replace(/(\*\*|__)(.+?)\1/g,'$2')
  .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g,'$1$2')
  .replace(/~~(.+?)~~/g,'$1')
  .replace(/\\([\\`*_{}\[\]()#+\-.!|])/g,'$1')
  .replace(/`/g,'')
  .replace(/\s+/g,' ')
  .trim();
}
