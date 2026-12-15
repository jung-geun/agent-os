import {charWidth,textWidth} from './text.ts';
import {parseKeys,type Key} from './tui-input.ts';

/*
 * The terminal of the TUI, on node's raw stdin and ANSI sequences only: the alternate screen buffer, raw keyboard input with
 * bracketed paste, resize, and a line-diffing frame writer. stop() always restores the terminal (normal screen, cursor, cooked mode);
 * it also runs on process exit, SIGTERM/SIGHUP and an uncaught error, so a crash never leaves the shell in raw mode.
 */

const enter='\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[H\x1b[2J';
const leave='\x1b[?2004l\x1b[?25h\x1b[0m\x1b[?1049l';

/** Cuts a line that may contain ANSI colour codes to `width` columns (colour codes kept, a reset appended when any were used). */
export function fitLine(line:string,width:number):string{
 if(textWidth(line)<=width)return line;
 let out='',used=0,index=0,styled=false;
 while(index<line.length){
  const ansi=/^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(line.slice(index));
  if(ansi){out+=ansi[0];styled=true;index+=ansi[0].length;continue;}
  const point=String.fromCodePoint(line.codePointAt(index)!);
  let w=charWidth(point.codePointAt(0)!);
  if(line[index+point.length]==='\ufe0f'&&w===1)w=2;
  if(used+w>width)break;
  out+=point;used+=w;index+=point.length;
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

export interface TerminalStreams {input:NodeJS.ReadStream;output:NodeJS.WriteStream}
export class Terminal {
 private previous:string[]|null=null;
 private active=false;
 private readonly onData=(data:Buffer)=>{this.keys?.(parseKeys(data.toString('utf8')));};
 private readonly onResize=()=>{this.previous=null;this.output.write('\x1b[2J');this.resize?.();};
 private readonly onExit=()=>this.stop();
 private readonly onSignal=()=>{this.stop();process.exit(130);};
 private keys:((keys:Key[])=>void)|undefined;
 private resize:(()=>void)|undefined;
 constructor(private readonly input:NodeJS.ReadStream=process.stdin,private readonly output:NodeJS.WriteStream=process.stdout){}
 get size(){return {columns:Math.max(20,this.output.columns||80),rows:Math.max(8,this.output.rows||24)};}
 start(onKeys:(keys:Key[])=>void,onResize:()=>void){
  if(!this.input.isTTY||!this.output.isTTY)throw new Error('TUI는 터미널에서만 열 수 있습니다. 다른 명령은 agentos --help 를 보세요.');
  this.keys=onKeys;this.resize=onResize;this.active=true;
  this.output.write(enter);
  this.input.setRawMode(true);
  this.input.resume();
  this.input.on('data',this.onData);
  this.output.on('resize',this.onResize);
  process.on('exit',this.onExit);
  process.on('SIGTERM',this.onSignal);process.on('SIGHUP',this.onSignal);
 }
 stop(){
  if(!this.active)return;
  this.active=false;
  this.input.off('data',this.onData);
  this.output.off('resize',this.onResize);
  process.off('exit',this.onExit);
  process.off('SIGTERM',this.onSignal);process.off('SIGHUP',this.onSignal);
  try{this.input.setRawMode(false);}catch{/* not a TTY any more */}
  this.input.pause();
  this.output.write(leave);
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
