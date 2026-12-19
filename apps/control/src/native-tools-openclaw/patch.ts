/*
 * The patch formats apply_patch takes (pure: parsing and applying to text, no files):
 *  - OpenClaw/Codex: `*** Begin Patch` … `*** Add File: p` (+lines) | `*** Update File: p` [`*** Move to: q`] `@@ [context]` hunks
 *    (` ` context, `-` removed, `+` added, `*** End of File`) | `*** Delete File: p` … `*** End Patch`;
 *  - a unified diff (`git diff`, `diff -u`): `--- a/p` `+++ b/p` and `@@ -l,c +l,c @@` hunks; /dev/null creates or deletes.
 * A hunk is found by its old lines (context and removed) at or after the previous hunk of the same file, first exactly, then
 * ignoring trailing whitespace; the unified diff's line number is only where the search starts. Every failure names the file and
 * the hunk, so the agent can fix exactly that part.
 */

export interface PatchLine {op:' '|'-'|'+';text:string}
export interface Hunk {header:string;lines:PatchLine[];/** 1-based old start line (unified diff), a search hint. */start?:number;/** The hunk runs to the end of the file. */eof?:boolean}
export type PatchOp=
 |{kind:'add';path:string;content:string}
 |{kind:'delete';path:string}
 |{kind:'update';path:string;moveTo?:string;hunks:Hunk[]};
export class PatchError extends Error {}

const stripPrefix=(path:string)=>path.replace(/^"(.*)"$/,'$1').replace(/^[ab]\//,'').replace(/\t.*$/,'').trim();

function parseCodex(lines:string[]):PatchOp[]{
 const ops:PatchOp[]=[];
 let index=lines.findIndex(line=>line.trim()==='*** Begin Patch');
 if(index<0)throw new PatchError('The patch must start with "*** Begin Patch".');
 index++;
 const end=lines.findIndex((line,at)=>at>=index&&line.trim()==='*** End Patch');
 if(end<0)throw new PatchError('The patch must end with "*** End Patch".');
 while(index<end){
  const line=lines[index]!;
  let match:RegExpExecArray|null;
  if((match=/^\*\*\* Add File: (.+)$/.exec(line))){
   const body:string[]=[];index++;
   while(index<end&&!lines[index]!.startsWith('*** ')){
    const item=lines[index]!;
    if(!item.startsWith('+'))throw new PatchError('Add File '+match[1]+': every line must start with "+" (line '+(index+1)+').');
    body.push(item.slice(1));index++;
   }
   ops.push({kind:'add',path:match[1]!.trim(),content:body.length?body.join('\n')+'\n':''});
   continue;
  }
  if((match=/^\*\*\* Delete File: (.+)$/.exec(line))){ops.push({kind:'delete',path:match[1]!.trim()});index++;continue;}
  if((match=/^\*\*\* Update File: (.+)$/.exec(line))){
   const op:Extract<PatchOp,{kind:'update'}>={kind:'update',path:match[1]!.trim(),hunks:[]};index++;
   const move=/^\*\*\* Move to: (.+)$/.exec(lines[index]??'');
   if(move){op.moveTo=move[1]!.trim();index++;}
   let hunk:Hunk|null=null;
   while(index<end&&!/^\*\*\* (Add|Delete|Update) File: /.test(lines[index]!)){
    const item=lines[index]!;
    if(item.startsWith('@@')){hunk={header:item.slice(2).trim(),lines:[]};op.hunks.push(hunk);index++;continue;}
    if(item.trim()==='*** End of File'){if(hunk)hunk.eof=true;index++;continue;}
    if(!hunk){hunk={header:'',lines:[]};op.hunks.push(hunk);}
    const sign=item[0];
    if(sign===' '||sign==='-'||sign==='+')hunk.lines.push({op:sign,text:item.slice(1)});
    else if(item==='')hunk.lines.push({op:' ',text:''});
    else throw new PatchError('Update File '+op.path+': unexpected line '+(index+1)+' "'+item.slice(0,80)+'" (hunk lines start with " ", "-" or "+").');
    index++;
   }
   if(!op.hunks.length&&!op.moveTo)throw new PatchError('Update File '+op.path+' has no hunk.');
   ops.push(op);
   continue;
  }
  if(line.trim()===''){index++;continue;}
  throw new PatchError('Unexpected line '+(index+1)+': "'+line.slice(0,80)+'" (expected *** Add File / Update File / Delete File).');
 }
 return ops;
}

function parseUnified(lines:string[]):PatchOp[]{
 const ops:PatchOp[]=[];
 for(let index=0;index<lines.length;){
  if(!lines[index]!.startsWith('--- ')||!lines[index+1]?.startsWith('+++ ')){index++;continue;}
  const from=stripPrefix(lines[index]!.slice(4)),to=stripPrefix(lines[index+1]!.slice(4));
  index+=2;
  const hunks:Hunk[]=[];
  while(index<lines.length&&!lines[index]!.startsWith('--- ')){
   const head=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(lines[index]!);
   if(!head){index++;continue;}
   let oldLeft=head[2]===undefined?1:Number(head[2]),newLeft=head[4]===undefined?1:Number(head[4]);
   const hunk:Hunk={header:head[5]!.trim(),lines:[],start:Number(head[1])};index++;
   while(index<lines.length&&(oldLeft>0||newLeft>0)){
    const item=lines[index]!;
    if(item.startsWith('\\')){index++;continue;}
    const sign=item===''?' ':item[0];
    if(sign===' '){hunk.lines.push({op:' ',text:item.slice(1)});oldLeft--;newLeft--;}
    else if(sign==='-'){hunk.lines.push({op:'-',text:item.slice(1)});oldLeft--;}
    else if(sign==='+'){hunk.lines.push({op:'+',text:item.slice(1)});newLeft--;}
    else break;
    index++;
   }
   if(lines[index]?.startsWith('\\'))index++;
   hunks.push(hunk);
  }
  if(from==='/dev/null')ops.push({kind:'add',path:to,content:hunks.flatMap(hunk=>hunk.lines.filter(line=>line.op!=='-').map(line=>line.text+'\n')).join('')});
  else if(to==='/dev/null')ops.push({kind:'delete',path:from});
  else ops.push({kind:'update',path:from,...to!==from?{moveTo:to}:{},hunks});
 }
 if(!ops.length)throw new PatchError('No file in the patch: use "*** Begin Patch … *** End Patch" or a unified diff with ---/+++ headers and @@ hunks.');
 return ops;
}

/** The operations of a patch in either format. */
export function parsePatch(input:string):PatchOp[]{
 const lines=input.replace(/\r\n/g,'\n').split('\n');
 const ops=lines.some(line=>line.trim()==='*** Begin Patch')?parseCodex(lines):parseUnified(lines);
 const seen=new Set<string>();
 for(const op of ops){
  if(!op.path)throw new PatchError('A file operation has no path.');
  if(seen.has(op.path))throw new PatchError('The patch changes '+op.path+' twice; merge its hunks into one file operation.');
  seen.add(op.path);
 }
 return ops;
}

const findAt=(lines:readonly string[],needle:readonly string[],from:number,loose:boolean,eof:boolean)=>{
 const same=(a:string,b:string)=>loose?a.trimEnd()===b.trimEnd():a===b;
 const last=lines.length-needle.length;
 if(eof)return last>=from&&needle.every((line,at)=>same(lines[last+at]!,line))?last:-1;
 for(let at=from;at<=last;at++)if(needle.every((line,offset)=>same(lines[at+offset]!,line)))return at;
 return -1;
};
/** Applies the hunks of one file to its text; throws a PatchError naming the hunk that does not fit. */
export function applyHunks(path:string,original:string,hunks:readonly Hunk[]):string{
 const trailing=original.endsWith('\n');
 const lines=original===''?[]:(trailing?original.slice(0,-1):original).split('\n');
 let cursor=0;
 hunks.forEach((hunk,number)=>{
  const old=hunk.lines.filter(line=>line.op!=='+').map(line=>line.text),fresh=hunk.lines.filter(line=>line.op!=='-').map(line=>line.text);
  let at:number;
  if(!old.length){
   // Pure insertion: at the end of the file (End of File or nothing to anchor to), else after the header's context line.
   const anchor=hunk.header?lines.findIndex((line,index)=>index>=cursor&&line.includes(hunk.header)):-1;
   at=hunk.eof||anchor<0?(hunk.start!==undefined&&!hunk.eof?Math.min(lines.length,Math.max(0,hunk.start)):lines.length):anchor+1;
  }else{
   const hint=hunk.start!==undefined?Math.max(cursor,hunk.start-1-3):cursor;
   const headerAt=hunk.header?lines.findIndex((line,index)=>index>=cursor&&line.includes(hunk.header)):-1;
   const from=headerAt>=0?headerAt:hint;
   at=findAt(lines,old,from,false,!!hunk.eof);
   if(at<0)at=findAt(lines,old,cursor,false,!!hunk.eof);
   if(at<0)at=findAt(lines,old,cursor,true,!!hunk.eof);
   if(at<0){
    const first=old.find(line=>line.trim())??old[0]??'';
    throw new PatchError(path+': hunk '+(number+1)+' of '+hunks.length+(hunk.header?' (@@ '+hunk.header.slice(0,60)+')':'')+' does not match the file: '+old.length+' old line(s) starting with "'+first.slice(0,100)+'" were not found'+(cursor?' after line '+cursor:'')+'. Read the file again and resend that hunk with the exact current lines.');
   }
  }
  lines.splice(at,old.length,...fresh);
  cursor=at+fresh.length;
 });
 const text=lines.join('\n');
 return lines.length?text+(trailing||original===''?'\n':''):'';
}
