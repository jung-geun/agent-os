const lineClip=4000,errorLineClip=300;

// CSI (colours, cursor moves), OSC (titles, hyperlinks) and the remaining two-byte escapes.
const ansi=/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;
export function stripAnsi(text:string):string{return text.replace(ansi,'');}

/** Lines worth keeping even from the part of a long output that is left out. */
export const errorLine=/error|fail|warn|traceback|panic|exception|fatal|ERR!|denied|refused|✗|✖/i;
/** A line that only reports progress: percentages, bars, spinners, transfer sizes, package-manager and docker layer status. */
const progressLine=new RegExp([
 String.raw`\b\d{1,3}(?:\.\d+)?\s?%`,
 String.raw`\[[=#>\-.\s*]{4,}\]`,
 '[█▓▒░■□▏▎▍▌▋▊▉⣿⣀]{3,}',
 String.raw`^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷|/\\-]\s+\S`,
 String.raw`(?<!\d)\d+(?:\.\d+)?\s?[kKMG]i?B\s*/\s*\d+(?:\.\d+)?\s?[kKMG]i?B`,
 String.raw`^\s*Progress: resolved \d+`,
 String.raw`^\s*[0-9a-f]{12}: (?:Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)`,
 String.raw`^\s*(?:Downloading|Extracting|Fetching|Resolving|Receiving objects|Resolving deltas|Counting objects|Compressing objects|Writing objects)\b.*\d`,
].join('|'),'i');
const isProgress=(line:string)=>line.trim()!==''&&!errorLine.test(line)&&progressLine.test(line);
/** Two lines of one kind: the same text once numbers, hex ids and durations are taken out. */
const shape=(line:string)=>line.replace(/\b[0-9a-f]{7,64}\b/gi,'x').replace(/\d+(?:[.,:]\d+)*/g,'#').trim();
const bytes=(text:string)=>Buffer.byteLength(text,'utf8');
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max)+'…(이 줄 '+(text.length-max)+'자 생략)':text;

interface Line {text:string;/** 1-based line number in the saved full output, or null for a marker. */line:number|null}

/** One terminal line as it was last drawn: the last frame of a `\r` redraw, backspaces applied, other control characters dropped. */
function drawn(line:string):string{
 let text=line;
 if(text.includes('\r')){const frames=text.split('\r');text=frames.reverse().find(frame=>frame.trim()!=='')??'';}
 if(text.includes('\b')){
  const kept:string[]=[];
  for(const unit of text.split(''))if(unit!=='\b')kept.push(unit);else kept.pop();
  text=kept.join('');
 }
 return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trimEnd();
}

/** The output as plain lines (what is saved and what line numbers refer to). */
export function plainLines(raw:string):string[]{
 return stripAnsi(raw).replace(/(?<!\r)\r+\n/g,'\n').split('\n').map(drawn);
}

/** Folds repeated lines, progress runs and runs of lines of one shape; every kept line keeps its number. */
export function foldLines(lines:readonly string[]):Line[]{
 const out:Line[]=[];
 for(let index=0;index<lines.length;){
  const text=lines[index]!;
  let same=index+1;while(same<lines.length&&lines[same]===text)same++;
  if(same-index>=3){
   out.push({text,line:index+1});
   if(text.trim()!=='')out.push({text:'…(같은 줄 '+(same-index)+'번 반복)',line:null});
   index=same;continue;
  }
  let progress=index;while(progress<lines.length&&isProgress(lines[progress]!))progress++;
  if(progress-index>=4){
   out.push({text,line:index+1},{text:'…(진행 표시 줄 '+(progress-index-3)+'개 접음)',line:null});
   for(let at=progress-2;at<progress;at++)out.push({text:lines[at]!,line:at+1});
   index=progress;continue;
  }
  const kind=shape(text);
  let similar=index+1;
  if(kind!==''&&kind!==text.trim()&&!errorLine.test(text))while(similar<lines.length&&!errorLine.test(lines[similar]!)&&shape(lines[similar]!)===kind)similar++;
  if(similar-index>=5){
   out.push({text,line:index+1},{text:'…(비슷한 줄 '+(similar-index-2)+'개 접음)',line:null},{text:lines[similar-1]!,line:similar});
   index=similar;continue;
  }
  out.push({text,line:index+1});index++;
 }
 return out;
}

export type OutputPlan={cut:false;text:string;changed:boolean;originalBytes:number}|{cut:true;before:string;after:string;firstLine:number|null;full:string|null;originalBytes:number};
export function planOutput(raw:string,limitBytes:number,save:boolean):OutputPlan{
 const originalBytes=bytes(raw),lines=plainLines(raw),folded=foldLines(lines);
 const plain=folded.map(item=>item.text).join('\n');
 if(bytes(plain)<=limitBytes)return {text:plain,changed:plain!==raw,cut:false,originalBytes};
 const limit=Math.max(1024,limitBytes),headBudget=Math.floor(limit*0.45),tailBudget=Math.floor(limit*0.35),errorBudget=limit-headBudget-tailBudget;
 const head:Line[]=[],tail:Line[]=[];let used=0;
 for(const item of folded){
  const text=clip(item.text,Math.min(lineClip,headBudget)),size=bytes(text)+1;
  if(head.length&&used+size>headBudget)break;
  head.push({...item,text});used+=size;
 }
 used=0;
 for(let at=folded.length-1;at>=head.length;at--){
  const item=folded[at]!,text=clip(item.text,Math.min(lineClip,tailBudget)),size=bytes(text)+1;
  if(tail.length&&used+size>tailBudget)break;
  tail.unshift({...item,text});used+=size;
 }
 const middle=folded.slice(head.length,folded.length-tail.length);
 const firstLine=middle.find(item=>item.line!==null)?.line??null,lastLine=middle.findLast(item=>item.line!==null)?.line??null;
 const omitted=firstLine!==null&&lastLine!==null?lastLine-firstLine+1:middle.length;
 const errors:string[]=[];let errorBytes=0,moreErrors=0;
 for(const item of middle){
  if(item.line===null||!errorLine.test(item.text))continue;
  const text='L'+item.line+': '+clip(item.text.trim(),errorLineClip);
  if(errorBytes+bytes(text)+1>errorBudget){moreErrors++;continue;}
  errors.push(text);errorBytes+=bytes(text)+1;
 }
 const marker='…(중간 '+omitted+'줄, 약 '+Math.ceil(bytes(middle.map(item=>item.text).join('\n'))/1024)+'KB 생략 — ';
 const notes=errors.length||moreErrors?['[생략 구간의 오류·경고 줄'+(moreErrors?' (+'+moreErrors+'줄 더 있음)':'')+']',...errors,'[/생략 구간]']:[];
 return {cut:true,originalBytes,firstLine,full:save?lines.join('\n'):null,before:[...head.map(item=>item.text),marker].join('\n'),after:[')',...notes,...tail.map(item=>item.text)].join('\n')};
}
