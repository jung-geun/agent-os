import {StringDecoder} from 'node:string_decoder';
import {cellWidth,graphemes,textWidth} from './text.ts';
import {KeyReader,type Key} from './tui-input.ts';

/*
 * The terminal of the TUI, on node's raw stdin and ANSI sequences only: the alternate screen buffer, raw keyboard input with
 * bracketed paste, mouse reports (for the wheel; setMouse switches them off and on), resize, and a line-diffing frame writer.
 * stop() always restores the terminal (normal screen, cursor, mouse reports off, cooked mode); it also runs on process exit,
 * SIGINT/SIGTERM/SIGHUP and an uncaught error, so a crash never leaves the shell in raw mode or printing mouse reports.
 */

const enter='\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[H\x1b[2J';
/** Button and wheel reports (1000) in the SGR form (1006). Off is part of `leave` whatever the state, so no way out can miss it. */
export const mouseOn='\x1b[?1000h\x1b[?1006h',mouseOff='\x1b[?1006l\x1b[?1000l';
const leave=mouseOff+'\x1b[?2004l\x1b[?25h\x1b[0m\x1b[?1049l';

/** Cuts a line that may contain ANSI colour codes to `width` columns (colour codes kept, a reset appended when any were used). */
export function fitLine(line:string,width:number):string{
 if(textWidth(line)<=width)return line;
 let out='',used=0,styled=false;
 for(const chunk of line.split(/(\x1b\[[\d;]*m)/g)){
  if(chunk.startsWith('\x1b[')){out+=chunk;styled=true;continue;}
  for(const cluster of graphemes(chunk)){
   const w=cellWidth(cluster);if(used+w>width)return styled?out+'\x1b[0m':out;
   out+=cluster;used+=w;
  }
 }
 return styled?out+'\x1b[0m':out;
}

/** The escape sequence that turns the previous frame into `next` (only changed rows are rewritten). */
export function frameDiff(previous:readonly string[]|null,next:readonly string[],width:number):string{
 let out='';
 next.forEach((line,row)=>{
  if(previous&&previous[row]===line)return;
  out+='\x1b['+(row+1)+';1H'+fitLine(line,width)+'\x1b[0m\x1b[K';
 });
 if(previous&&previous.length>next.length)for(let row=next.length;row<previous.length;row++)out+='\x1b['+(row+1)+';1H\x1b[K';
 return out;
}

const signals=['SIGINT','SIGTERM','SIGHUP'] as const;
export class Terminal {
 private previous:string[]|null=null;
 private active=false;
 private mouseWanted=true;
 private readonly decoder=new StringDecoder('utf8');
 private readonly reader=new KeyReader(keys=>this.keys?.(keys));
 private readonly onData=(data:Buffer)=>{this.reader.push(this.decoder.write(data));};
 private readonly onResize=()=>{this.previous=null;this.resize?.();};
 private readonly onExit=()=>this.stop();
 private readonly onSignal=()=>{this.stop();process.exit(130);};
 private keys:((keys:Key[])=>void)|undefined;
 private resize:(()=>void)|undefined;
 constructor(private readonly input:NodeJS.ReadStream=process.stdin,private readonly output:NodeJS.WriteStream=process.stdout){}
 get size(){return {columns:Math.max(20,this.output.columns||80),rows:Math.max(8,this.output.rows||24)};}
 start(onKeys:(keys:Key[])=>void,onResize:()=>void){
  if(!this.input.isTTY||!this.output.isTTY)throw new Error('TUI는 터미널에서만 열 수 있습니다. 다른 명령은 agentos --help 를 보세요.');
  this.keys=onKeys;this.resize=onResize;this.active=true;
  // The ways out first: nothing is switched on that a signal could leave on.
  process.on('exit',this.onExit);
  for(const signal of signals)process.on(signal,this.onSignal);
  this.output.write(enter+(this.mouseWanted?mouseOn:''));
  this.input.setRawMode(true);
  this.input.resume();
  this.input.on('data',this.onData);
  this.output.on('resize',this.onResize);
 }
 get mouse(){return this.mouseWanted;}
 /** Mouse reports on (the wheel scrolls the TUI) or off (the terminal selects text as usual). */
 setMouse(on:boolean){this.mouseWanted=on;if(this.active)this.output.write(on?mouseOn:mouseOff);}
 stop(){
  if(!this.active)return;
  this.active=false;
  this.input.off('data',this.onData);
  this.output.off('resize',this.onResize);
  process.off('exit',this.onExit);
  for(const signal of signals)process.off(signal,this.onSignal);
  this.reader.close();
  try{this.output.write(leave);}catch{/* the terminal is gone */}
  try{this.input.setRawMode(false);}catch{/* not a TTY any more */}
  this.input.pause();
 }
 /** The terminal as the shell left it, for another program; the screen comes back whatever `work` does. Ctrl+C meanwhile is that program's. */
 async suspend<T>(work:()=>Promise<T>):Promise<T>{
  const {keys,resize}=this,ignore=()=>undefined;
  if(!this.active||!keys||!resize)return work();
  process.on('SIGINT',ignore);
  this.stop();
  try{return await work();}
  finally{this.start(keys,resize);process.off('SIGINT',ignore);this.redraw();resize();}
 }
 /** Draws a full frame (one string per row) and places the cursor (shown) or hides it. */
 draw(frame:readonly string[],cursor?:{row:number;col:number}|null){
  if(!this.active)return;
  const {columns}=this.size;
  let out='\x1b[?2026h\x1b[?25l'+frameDiff(this.previous,frame,columns);
  out+=cursor?'\x1b['+(cursor.row+1)+';'+(cursor.col+1)+'H\x1b[?25h':'';
  out+='\x1b[?2026l';
  this.previous=[...frame];
  this.output.write(out);
 }
 redraw(){this.previous=null;if(this.active)this.output.write('\x1b[2J');}
}
