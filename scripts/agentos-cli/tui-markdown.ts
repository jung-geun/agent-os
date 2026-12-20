import {ui} from './tui-style.ts';
import {graphemes,cellWidth,textWidth,type Paint,type Tone} from './text.ts';

/*
 * Markdown → terminal rows for the agent TUI (docs/tui.md): what the assistant writes, as Claude Code and omp show it — headings and
 * **bold** in bold, `code` in the accent colour, fenced code blocks in a thin frame with their language (never re-wrapped by words,
 * only cut at the width), lists with a hanging indent, quotes with a bar, rules, tables kept as rows. Streaming-aware: an unclosed
 * fence (the answer is still arriving) is drawn as code up to the end.
 * Only the terminal's own 16 colours plus bold/dim are used, so it reads on dark and light themes alike. Pure functions, no terminal.
 */

export interface Span {text:string;tones?:readonly Tone[]|undefined}
interface Token {text:string;tones:readonly Tone[];space:boolean}

const styled=(paint:Paint,text:string,tones:readonly Tone[])=>tones.reduce((out,tone)=>paint(tone,out),text);
const sameTones=(a:readonly Tone[],b:readonly Tone[])=>a.length===b.length&&a.every((tone,index)=>tone===b[index]);
function draw(tokens:readonly Token[],paint:Paint):string{
 let out='',run='',tones:readonly Tone[]=[];
 for(const token of tokens){
  if(run&&!sameTones(token.tones,tones)){out+=styled(paint,run,tones);run='';}
  tones=token.tones;run+=token.text;
 }
 return out+(run?styled(paint,run,tones):'');
}

/**
 * Wraps styled spans to `width` columns (prefix included): breaks at spaces, cuts a word wider than a row by characters (Korean and
 * emoji count two columns), drops spaces at row ends. Every row starts with `first` (row 0) or `rest` (the others).
 */
export function wrapSpans(spans:readonly Span[],width:number,paint:Paint,prefix:{first:string;rest:string}={first:'',rest:''}):string[]{
 const rows:string[]=[];
 let row:Token[]=[],used=0;
 const room=()=>Math.max(2,width-textWidth(rows.length===0?prefix.first:prefix.rest));
 const flush=()=>{while(row.length&&row.at(-1)!.space)row.pop();rows.push((rows.length===0?prefix.first:prefix.rest)+draw(row,paint));row=[];used=0;};
 for(const span of spans){
  const tones=span.tones??[];
  for(const part of span.text.replace(/\t/g,'  ').split(/(\s+)/)){
   if(!part)continue;
   const space=/^\s+$/.test(part),w=textWidth(part);
   if(space){if(used===0)continue;if(used+w>room()){flush();continue;}row.push({text:part,tones,space});used+=w;continue;}
   if(used+w<=room()){row.push({text:part,tones,space});used+=w;continue;}
   if(w<=room()){flush();row.push({text:part,tones,space});used=w;continue;}
   // A word wider than a whole row (a URL, a long path, Korean without spaces): cut by characters.
   let piece='',pieceWidth=0;
   for(const char of graphemes(part)){
    const cw=cellWidth(char);
    if(used+pieceWidth+cw>room()){if(piece)row.push({text:piece,tones,space:false});flush();piece='';pieceWidth=0;}
    piece+=char;pieceWidth+=cw;
   }
   if(piece){row.push({text:piece,tones,space:false});used+=pieceWidth;}
  }
 }
 if(row.length||rows.length===0)flush();
 return rows;
}

/** Inline Markdown: `code`, **bold** / __bold__, [text](url), *emphasis* (markers removed). */
export function inlineSpans(text:string,base:readonly Tone[]=[]):Span[]{
 const spans:Span[]=[];
 const pattern=/(`+)([^`]+?)\1|\*\*([^*]+)\*\*|__([^_]+)__|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*([^*\s][^*]*)\*(?![\w*])/g;
 let last=0;
 for(const match of text.matchAll(pattern)){
  if(match.index>last)spans.push({text:text.slice(last,match.index),tones:base});
  if(match[2]!==undefined)spans.push({text:match[2],tones:[...base,'accent']});
  else if(match[3]!==undefined||match[4]!==undefined)spans.push({text:(match[3]??match[4])!,tones:[...base,'bold']});
  else if(match[5]!==undefined){spans.push({text:match[5],tones:[...base,'accent']});if(match[6]!==match[5])spans.push({text:' ('+match[6]+')',tones:[...base,'muted']});}
  else spans.push({text:match[7]!,tones:base});
  last=match.index+match[0].length;
 }
 if(last<text.length)spans.push({text:text.slice(last),tones:base});
 return spans;
}

/** Cuts a code line into rows of `width` columns (code is never re-wrapped at words). */
function hardWrap(line:string,width:number):string[]{
 const rows:string[]=[];let row='',used=0;
 for(const char of graphemes(line.replace(/\t/g,'    '))){
  const w=cellWidth(char);
  if(used+w>width){rows.push(row);row='';used=0;}
  row+=char;used+=w;
 }
 rows.push(row);
 return rows;
}

/** A Markdown text as rows of at most `width` columns, each starting with `indent`. */
export function renderMarkdown(text:string,width:number,paint:Paint,indent=''):string[]{
 const out:string[]=[],inner=Math.max(8,width-textWidth(indent));
 let fence:{marker:string}|null=null;
 const lines=text.replace(/\r\n?/g,'\n').split('\n');
 for(const raw of lines){
  const opener=/^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(raw);
  if(fence){
   if(opener&&opener[1]!.startsWith(fence.marker[0]!)&&opener[1]!.length>=fence.marker.length&&!opener[2]){out.push(indent+paint('muted',ui('╰')+ui('─').repeat(Math.min(inner-1,40))));fence=null;continue;}
   for(const row of hardWrap(raw,inner-2))out.push(indent+paint('muted',ui('│ '))+row);
   continue;
  }
  if(opener){fence={marker:opener[1]!};const label=opener[2]?ui('─ ')+opener[2]+' ':'';out.push(indent+paint('muted',ui('╭')+label+ui('─').repeat(Math.max(1,Math.min(inner-1,40)-textWidth(label)))));continue;}
  if(!raw.trim()){if(out.length&&out.at(-1)!==indent)out.push(indent);continue;}
  const heading=/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
  if(heading){out.push(...wrapSpans(inlineSpans(heading[2]!,['bold']),width,paint,{first:indent,rest:indent}));continue;}
  if(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)){out.push(indent+paint('muted',ui('─').repeat(Math.min(inner,40))));continue;}
  const quote=/^\s*>\s?(.*)$/.exec(raw);
  if(quote){out.push(...wrapSpans(inlineSpans(quote[1]!,['muted']),width,paint,{first:indent+paint('muted',ui('▎ ')),rest:indent+paint('muted',ui('▎ '))}));continue;}
  const item=/^(\s*)([-*+]|\d{1,3}[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(raw);
  if(item){
   const depth=Math.min(6,Math.floor(item[1]!.replace(/\t/g,'  ').length/2)),lead=indent+'  '.repeat(depth);
   const bullet=/\d/.test(item[2]!)?item[2]!:ui('•'),box=item[3]===undefined?'':item[3]===' '?ui('☐ '):ui('☑ ');
   const head=bullet+' '+box;
   out.push(...wrapSpans(inlineSpans(item[4]!),width,paint,{first:lead+(item[3]===undefined?head:paint(item[3]===' '?'muted':'ok',head)),rest:lead+' '.repeat(textWidth(head))}));
   continue;
  }
  if(/^\s*\|.*\|\s*$/.test(raw)){
   // A table row stays one row (cut at the width); the |---| separator becomes a thin rule.
   if(/^\s*\|?\s*:?-{2,}/.test(raw)&&/^[\s|:-]+$/.test(raw)){out.push(indent+paint('muted',ui('─').repeat(Math.min(inner,60))));continue;}
   const cells=raw.trim().replace(/^\||\|$/g,'').split('|').map(cell=>cell.trim());
   const line=cells.join(ui(' │ '));
   out.push(indent+(textWidth(line)>inner?hardWrap(line,inner-1)[0]+ui('…'):line));
   continue;
  }
  out.push(...wrapSpans(inlineSpans(raw.trim()),width,paint,{first:indent,rest:indent}));
 }
 while(out.length&&out.at(-1)===indent)out.pop();
 return out;
}
