import {graphemes,cellWidth} from './text.ts';

/*
 * Keyboard input of the TUI as pure functions: raw terminal bytes → keys, and a small multi-line text editor (the chat box and the
 * settings value field). Kept free of the terminal so they are unit-tested directly.
 */

export type KeyName='char'|'paste'|'enter'|'newline'|'tab'|'backtab'|'escape'|'backspace'|'delete'|'up'|'down'|'left'|'right'|'pageup'|'pagedown'|'home'|'end'|'ctrl'|'f5'|'wheelup'|'wheeldown'|'unknown';
export interface Key {name:KeyName;text?:string;ctrl?:boolean;shift?:boolean;alt?:boolean;
 /** For name 'ctrl': the letter (c for Ctrl+C). */
 letter?:string}

const csiNames:Record<string,KeyName>={A:'up',B:'down',C:'right',D:'left',H:'home',F:'end',Z:'backtab'};
const tildeNames:Record<string,KeyName>={'1':'home','7':'home','4':'end','8':'end','3':'delete','5':'pageup','6':'pagedown','15':'f5'};
const pasteStart='\x1b[200~',pasteEnd='\x1b[201~';

/** The wheel notch of a mouse report's button code; null for every other mouse event (clicks, motion, a sideways wheel). */
const wheelKey=(code:number):Key|null=>(code&0xc0)===0x40&&(code&3)<2?{name:(code&3)===0?'wheelup':'wheeldown'}:null;
/** A sequence whose end has not arrived yet (its chunk was cut): a lone ESC, an open CSI/SS3, a legacy mouse report, an open paste. */
const unfinished=(rest:string)=>rest==='\x1b'||rest==='\x1bO'||rest==='\x1b[['||rest.length<64&&/^\x1b\[[0-?]*[ -/]*$/.test(rest)
 ||rest.startsWith('\x1b[M')&&rest.length<6||rest.startsWith(pasteStart)&&!rest.includes(pasteEnd,pasteStart.length);

/** The keys in `data`, and the unfinished sequence at its end (`final`: nothing follows, so that end is read as it is). */
function scan(data:string,final:boolean):{keys:Key[];rest:string}{
 const keys:Key[]=[];
 let index=0;
 while(index<data.length){
  const rest=data.slice(index),char=rest[0]!;
  if(char==='\x1b'){
   if(!final&&unfinished(rest))return {keys,rest};
   if(rest.startsWith(pasteStart)){
    const end=rest.indexOf(pasteEnd,pasteStart.length);
    const text=end<0?rest.slice(pasteStart.length):rest.slice(pasteStart.length,end);
    keys.push({name:'paste',text:text.replace(/\r\n?/g,'\n')});
    index+=end<0?rest.length:end+pasteEnd.length;
    continue;
   }
   if(rest.length===1){keys.push({name:'escape'});index++;continue;}
   // Mouse reports: SGR (?1006h) and the older three-byte form of a terminal without it. Only the wheel is a key; nothing is typed.
   const mouse=/^\x1b\[<(\d+);\d+;\d+([Mm])/.exec(rest);
   if(mouse){const key=mouse[2]==='M'?wheelKey(Number(mouse[1])):null;if(key)keys.push(key);index+=mouse[0].length;continue;}
   if(rest.startsWith('\x1b[M')){const key=rest.length>=6?wheelKey(rest.charCodeAt(3)-32):null;if(key)keys.push(key);index+=Math.min(6,rest.length);continue;}
   const linux=/^\x1b\[\[([A-E])/.exec(rest);   // F1–F5 of the Linux console
   if(linux){keys.push({name:linux[1]==='E'?'f5':'unknown'});index+=4;continue;}
   const csi=/^\x1b\[([0-?]*)[ -/]*([@-~])/.exec(rest);
   if(csi){
    const [, params='',final]=csi,parts=params.split(';');
    const modifier=parts[1]?Number.parseInt(parts[1],10)-1:0;
    const mods={...modifier&1?{shift:true}:{},...modifier&2?{alt:true}:{},...modifier&4?{ctrl:true}:{}};
    if(!/^[\d;:]*$/.test(params)){index+=csi[0].length;continue;}                                  // a private report, never a key
    if(final==='u'&&parts[0]==='13')keys.push({name:modifier?'newline':'enter',...mods});        // kitty: Shift+Enter
    else if(final==='~'&&parts[0]==='27'&&parts[2]==='13')keys.push({name:'newline',...mods}); // xterm modifyOtherKeys
    else if(final==='~')keys.push({name:tildeNames[parts[0]??'']??'unknown',...mods});
    else keys.push({name:csiNames[final!]??'unknown',...mods});
    index+=csi[0].length;continue;
   }
   // The start of a sequence that never ended: dropped whole, so none of it is typed.
   const open=/^\x1b\[[0-?]*[ -/]*/.exec(rest);
   if(open){keys.push({name:'unknown'});index+=open[0].length;continue;}
   const ss3=/^\x1bO([A-DHFt])/.exec(rest);
   if(ss3){keys.push({name:ss3[1]==='t'?'f5':csiNames[ss3[1]!]!});index+=3;continue;}               // \x1bOt: F5 of a VT100-style keypad
   if(rest[1]==='\r'||rest[1]==='\n'){keys.push({name:'newline',alt:true});index+=2;continue;}  // Alt/Option+Enter
   if(rest[1]==='\x7f'){keys.push({name:'backspace',alt:true});index+=2;continue;}
   keys.push({name:'escape'});index++;continue;
  }
  if(char==='\r'){keys.push({name:'enter'});index+=rest[1]==='\n'?2:1;continue;}
  if(char==='\n'){keys.push({name:'newline'});index++;continue;}
  if(char==='\t'){keys.push({name:'tab'});index++;continue;}
  if(char==='\x7f'||char==='\b'){keys.push({name:'backspace'});index++;continue;}
  const code=char.charCodeAt(0);
  if(code<32){keys.push({name:'ctrl',ctrl:true,letter:String.fromCharCode(code+96)});index++;continue;}
  const point=String.fromCodePoint(rest.codePointAt(0)!);
  keys.push({name:'char',text:point});
  index+=point.length;
 }
 return {keys,rest:''};
}
/** Splits one whole piece of terminal input into keys. Pasted text (bracketed paste) arrives as one 'paste' key with its newlines. */
export const parseKeys=(data:string):Key[]=>scan(data,true).keys;

/** How long an unfinished sequence waits for its rest: a lone ESC is the Esc key after 30 ms (not noticeable), a cut paste waits longer. */
export const keyWaits={escape:30,sequence:500,paste:2000} as const;
/**
 * Terminal input as it arrives, chunk by chunk. A sequence cut between two chunks is put together again (a wheel report in a burst, a
 * long paste), so its tail is never typed into the input.
 */
export class KeyReader {
 private pending='';private timer:NodeJS.Timeout|undefined;private escapedAt=Number.NEGATIVE_INFINITY;
 constructor(private readonly emit:(keys:Key[])=>void){}
 push(data:string){
  clearTimeout(this.timer);
  // The ESC of a mouse report came alone and was already taken as Esc: the rest is still a report, not text.
  if(!this.pending&&/^\[<\d/.test(data)&&Date.now()-this.escapedAt<1000)data='\x1b'+data;
  this.escapedAt=Number.NEGATIVE_INFINITY;
  const {keys,rest}=scan(this.pending+data,false);
  this.pending=rest;
  // The start of a mouse report has no meaning of its own: it waits for its end however long that takes.
  if(rest&&!rest.startsWith('\x1b[<')){this.timer=setTimeout(()=>this.flush(),rest==='\x1b'?keyWaits.escape:rest.startsWith(pasteStart)?keyWaits.paste:keyWaits.sequence);this.timer.unref?.();}
  if(keys.length)this.emit(keys);
 }
 /** The unfinished end is all there is: read it as it is. */
 private flush(){
  const rest=this.pending;this.pending='';
  if(rest==='\x1b')this.escapedAt=Date.now();
  const {keys}=scan(rest,true);
  if(keys.length)this.emit(keys);
 }
 close(){clearTimeout(this.timer);this.pending='';}
}

/** A text field: the text and the cursor as a UTF-16 index (always on a code point boundary). */
export interface Editor {text:string;cursor:number}
export const emptyEditor=():Editor=>({text:'',cursor:0});
const prevPoint=(text:string,index:number)=>{if(index<=0)return 0;const low=text.charCodeAt(index-1);return low>=0xdc00&&low<=0xdfff&&index>=2?index-2:index-1;};
const nextPoint=(text:string,index:number)=>{if(index>=text.length)return text.length;const code=text.codePointAt(index)!;return index+(code>0xffff?2:1);};
// lastIndexOf with a negative start still looks at index 0, so the first line is handled apart.
const lineStart=(text:string,index:number)=>index<=0?0:text.lastIndexOf('\n',index-1)+1;
const lineEnd=(text:string,index:number)=>{const end=text.indexOf('\n',index);return end<0?text.length:end;};

/** Applies one key to the editor. Returns the new editor, or null when the key is not an editing key (the screen handles it). */
export function editKey(editor:Editor,key:Key):Editor|null{
 const {text,cursor}=editor;
 const insert=(value:string):Editor=>({text:text.slice(0,cursor)+value+text.slice(cursor),cursor:cursor+value.length});
 switch(key.name){
  case 'char':return insert(key.text??'');
  case 'paste':return insert(key.text??'');
  case 'newline':return insert('\n');
  case 'backspace':{
   if(key.alt)return deleteWord(editor);
   const from=prevPoint(text,cursor);return {text:text.slice(0,from)+text.slice(cursor),cursor:from};
  }
  case 'delete':{const to=nextPoint(text,cursor);return {text:text.slice(0,cursor)+text.slice(to),cursor};}
  case 'left':return {text,cursor:key.ctrl||key.alt?wordLeft(text,cursor):prevPoint(text,cursor)};
  case 'right':return {text,cursor:key.ctrl||key.alt?wordRight(text,cursor):nextPoint(text,cursor)};
  case 'home':return {text,cursor:lineStart(text,cursor)};
  case 'end':return {text,cursor:lineEnd(text,cursor)};
  case 'up':case 'down':{
   const start=lineStart(text,cursor),column=cursor-start;
   if(key.name==='up'){if(start===0)return null;const prev=lineStart(text,start-1);return {text,cursor:Math.min(prev+column,start-1)};}
   const end=lineEnd(text,cursor);if(end===text.length)return null;
   const nextEnd=lineEnd(text,end+1);return {text,cursor:Math.min(end+1+column,nextEnd)};
  }
  case 'ctrl':
   switch(key.letter){
    case 'a':return {text,cursor:lineStart(text,cursor)};
    case 'e':return {text,cursor:lineEnd(text,cursor)};
    case 'u':{const start=lineStart(text,cursor);return {text:text.slice(0,start)+text.slice(cursor),cursor:start};}
    case 'k':{const end=lineEnd(text,cursor);return {text:text.slice(0,cursor)+text.slice(end===cursor&&end<text.length?end+1:end),cursor};}
    case 'w':return deleteWord(editor);
    default:return null;
   }
  default:return null;
 }
}
function wordLeft(text:string,cursor:number){let index=cursor;while(index>0&&/\s/.test(text[index-1]!))index--;while(index>0&&!/\s/.test(text[index-1]!))index--;return index;}
function wordRight(text:string,cursor:number){let index=cursor;while(index<text.length&&/\s/.test(text[index]!))index++;while(index<text.length&&!/\s/.test(text[index]!))index++;return index;}
function deleteWord(editor:Editor):Editor{const from=wordLeft(editor.text,editor.cursor);return {text:editor.text.slice(0,from)+editor.text.slice(editor.cursor),cursor:from};}

/** The field laid out in rows of at most `width` columns, and where the cursor is (row, column). */
export function layoutEditor(editor:Editor,width:number):{rows:string[];cursorRow:number;cursorCol:number}{
 const limit=Math.max(4,width),rows:string[]=[];
 let line='',col=0,cursorRow=0,cursorCol=0,index=0;
 for(const char of graphemes(editor.text)){
  if(index<=editor.cursor&&editor.cursor<index+char.length){cursorRow=rows.length;cursorCol=col;}
  index+=char.length;
  if(char==='\n'){rows.push(line);line='';col=0;continue;}
  const w=cellWidth(char);
  if(col+w>limit){rows.push(line);line='';col=0;if(index-char.length===editor.cursor){cursorRow=rows.length;cursorCol=0;}}
  line+=char;col+=w;
 }
 if(editor.cursor>=editor.text.length){
  if(col>=limit){rows.push(line);line='';col=0;}
  cursorRow=rows.length;cursorCol=col;
 }
 rows.push(line);
 return {rows,cursorRow,cursorCol};
}
