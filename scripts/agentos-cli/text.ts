/*
 * Terminal text helpers for the agentos CLI/TUI: display width of Korean/emoji text, clipping, wrapping and optional colour.
 * No dependencies: Node's readline plus raw ANSI sequences. Colour is only an accent (every state also has a word or symbol) and is
 * off when NO_COLOR is set, TERM is dumb or output is not a terminal.
 */

import {stripVTControlCharacters} from 'node:util';
export const stripAnsi=stripVTControlCharacters;
const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
export function* graphemes(text:string):Generator<string>{
 if(/^[\x20-\x7e]*$/.test(text)){yield* text;return;}
 for(const part of segmenter.segment(text))yield part.segment;
}
/** Columns one code point takes: 0 for combining marks and joiners, 2 for wide East Asian characters and emoji, else 1. */
export function charWidth(code:number):number{
 if(code===0||code===0x200b||code===0x200c||code===0x200d||code===0xfe0e||code===0xfe0f)return 0;
 if(code<32||(code>=0x7f&&code<0xa0))return 0;
 if((code>=0x300&&code<=0x36f)||(code>=0x1ab0&&code<=0x1aff)||(code>=0x1dc0&&code<=0x1dff)||(code>=0x20d0&&code<=0x20ff)||(code>=0xfe20&&code<=0xfe2f))return 0;
 if((code>=0x1160&&code<=0x11ff))return 0; // Hangul medial vowels and final consonants (conjoining jamo)
 if((code>=0x1100&&code<=0x115f)||code===0x2329||code===0x232a||(code>=0x231a&&code<=0x231b)||(code>=0x23e9&&code<=0x23ec)||code===0x23f0||code===0x23f3||(code>=0x25fd&&code<=0x25fe)||(code>=0x2614&&code<=0x2615)||(code>=0x2648&&code<=0x2653)||code===0x267f||code===0x2693||code===0x26a1||(code>=0x26aa&&code<=0x26ab)||(code>=0x26bd&&code<=0x26be)||(code>=0x26c4&&code<=0x26c5)||code===0x26ce||code===0x26d4||code===0x26ea||(code>=0x26f2&&code<=0x26f3)||code===0x26f5||code===0x26fa||code===0x26fd||code===0x2705||(code>=0x270a&&code<=0x270b)||code===0x2728||code===0x274c||code===0x274e||(code>=0x2753&&code<=0x2755)||code===0x2757||(code>=0x2795&&code<=0x2797)||code===0x27b0||code===0x27bf||(code>=0x2b1b&&code<=0x2b1c)||code===0x2b50||code===0x2b55)return 2;
 if((code>=0x2e80&&code<=0x303e)||(code>=0x3041&&code<=0x33ff)||(code>=0x3400&&code<=0x4dbf)||(code>=0x4e00&&code<=0x9fff)||(code>=0xa000&&code<=0xa4cf)||(code>=0xa960&&code<=0xa97f)||(code>=0xac00&&code<=0xd7a3)||(code>=0xf900&&code<=0xfaff)||(code>=0xfe30&&code<=0xfe4f)||(code>=0xff00&&code<=0xff60)||(code>=0xffe0&&code<=0xffe6))return 2;
 if((code>=0x1f300&&code<=0x1f64f)||(code>=0x1f680&&code<=0x1f6ff)||(code>=0x1f900&&code<=0x1f9ff)||(code>=0x1fa70&&code<=0x1faff)||(code>=0x1f1e6&&code<=0x1f1ff)||(code>=0x20000&&code<=0x3fffd))return 2;
 return 1;
}
/** Width of one grapheme, not the sum of the pictographs in a ZWJ family or a flag. */
export function cellWidth(cluster:string):number{
 if(/[\ufe0f\u20e3]|\p{Emoji_Presentation}/u.test(cluster))return 2;
 if(/^\p{Mark}+$/u.test(cluster))return 0;
 return charWidth(cluster.codePointAt(0)??0);
}
export function textWidth(text:string):number{
 const plain=stripAnsi(text);
 if(/^[\x20-\x7e]*$/.test(plain))return plain.length;
 let width=0;for(const cluster of graphemes(plain))width+=cellWidth(cluster);return width;
}
/** Cuts plain text to at most `width` columns, ending with … when cut. */
export function clip(text:string,width:number):string{
 if(width<=0)return '';
 const plain=stripAnsi(text).replace(/[\r\n\t]+/g,' ');
 if(textWidth(plain)<=width)return plain;
 let out='',used=0;
 for(const char of graphemes(plain)){
  const w=cellWidth(char);
  if(used+w>width-1)break;
  out+=char;used+=w;
 }
 return out+(process.env.AGENTOS_TUI_ASCII==='1'?'~':'…');
}
/** Pads (or clips) to exactly `width` columns. */
export function pad(text:string,width:number):string{
 const value=textWidth(text)>width?clip(text,width):text;
 return value+' '.repeat(Math.max(0,width-textWidth(value)));
}
/** Wraps plain text to `width` columns, breaking at spaces where possible; keeps explicit newlines. */
export function wrap(text:string,width:number):string[]{
 const lines:string[]=[];
 const limit=Math.max(4,width);
 for(const raw of stripAnsi(text).replace(/\t/g,'  ').split('\n')){
  if(textWidth(raw)<=limit){lines.push(raw);continue;}
  let line='',used=0;
  const words=raw.split(/(\s+)/);
  for(const word of words){
   const w=textWidth(word);
   if(used+w<=limit){line+=word;used+=w;continue;}
   if(w>limit){
    for(const char of graphemes(word)){const cw=cellWidth(char);if(used+cw>limit){lines.push(line);line='';used=0;}line+=char;used+=cw;}
    continue;
   }
   lines.push(line.trimEnd());
   line=/^\s+$/.test(word)?'':word;used=textWidth(line);
  }
  lines.push(line.trimEnd());
 }
 return lines;
}

export type Tone='ok'|'warn'|'error'|'muted'|'accent'|'bold'|'inverse'|'selected'|'info';
const codes:Record<Tone,[string,string]>={selected:['1;4','0'],info:['34','39'],ok:['32','39'],warn:['33','39'],error:['31','39'],muted:['2','22'],accent:['36','39'],bold:['1','22'],inverse:['7','27']};
/** Whether colour may be used on a stream: a terminal, NO_COLOR unset, TERM not dumb. */
export function colourEnabled(stream:{isTTY?:boolean}=process.stdout,env:NodeJS.ProcessEnv=process.env):boolean{
 return Boolean(stream.isTTY)&&env.NO_COLOR===undefined&&env.TERM!=='dumb';
}
export interface Paint {(tone:Tone,text:string):string;enabled:boolean}
export function painter(enabled:boolean,env:NodeJS.ProcessEnv=process.env):Paint{
 enabled=enabled&&env.NO_COLOR===undefined&&env.TERM!=='dumb';
 const rich=/truecolor|24bit/i.test(env.COLORTERM??''),indexed=/256color/i.test(env.TERM??'');
 const light=Number(env.COLORFGBG?.split(';').at(-1)??0)>=7;
 const colors:Partial<Record<Tone,[number,string]>>=light?
  {ok:[28,'0;112;56'],warn:[130,'150;86;0'],error:[124,'164;47;44'],info:[25,'36;92;151'],accent:[24,'20;99;124'],muted:[241,'94;94;94']}:
  {ok:[71,'65;154;102'],warn:[172,'181;130;45'],error:[167,'210;87;83'],info:[68,'77;141;190'],accent:[73,'71;151;162'],muted:[245,'130;130;130']};
 const paint=((tone:Tone,text:string)=>{
  // Inverse stays even without colour: it is how the selected row is shown, and it is not a colour.
  if(!enabled&&tone!=='inverse'&&tone!=='bold'&&tone!=='selected')return text;
  const color=colors[tone];const [on,off]=color&&(rich||indexed)?[rich?'38;2;'+color[1]:'38;5;'+color[0],'39']:codes[tone];return '\x1b['+on+'m'+text+'\x1b['+off+'m';
 }) as Paint;
 paint.enabled=enabled;
 return paint;
}

/** Hides what looks like a credential in text shown to the owner (log lines, error messages). */
export function redact(text:string):string{
 return text
  .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,'$1 [가림]')
  .replace(/\b(aos_(?:agent|cli)_)[A-Za-z0-9_-]{10,}/g,'$1[가림]')
  .replace(/\b(sk-|xox[abpr]-|ghp_|gho_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}/g,'$1[가림]')
  .replace(/("?(?:token|password|secret|api[_-]?key|authorization|cookie)"?\s*[:=]\s*)("[^"]*"|[^\s,}]+)/gi,'$1[가림]')
  .replace(/\b[A-Za-z0-9_-]{48,}\b/g,'[가림]');
}

/** "2 GiB" style sizes. */
export function bytes(value:number):string{
 const units=['B','KiB','MiB','GiB','TiB'];let size=value,unit=0;
 while(size>=1024&&unit<units.length-1){size/=1024;unit++;}
 return (unit===0?String(size):size.toFixed(size>=100?0:1))+' '+units[unit];
}
