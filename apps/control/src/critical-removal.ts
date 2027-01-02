import {homedir} from 'node:os';
import {basename,dirname,isAbsolute,resolve} from 'node:path';
import {pathInside} from './path-inside.ts';
import {unfoldShell} from './shell-unfold.ts';
import {behindPrefix,parseShell,withoutKeywords,type ShellWord} from './tool-permissions.ts';

/*
 * The one removal 전체 권한 still asks about, as Claude Code's bypassPermissions does ("critical paths"): `rm` or `rmdir` of the
 * filesystem root, a top-level folder, a home folder, the work folder or a folder that holds it – also when an unset variable would
 * make it one (`rm -rf "$DIR"/*`). Every other delete or overwrite runs at once and is recorded. Best effort, not a sandbox: a script's
 * contents and other programs that delete are not read.
 */
const removers=new Set(['rm','rmdir','grm','grmdir','srm']);
/** Commands that run their own words, or a command line given as one word. */
const runners=new Set(['sudo','doas','su','env','xargs','eval','exec','command','builtin','nohup','nice','time','timeout','watch','sh','bash','zsh','fish','dash','ksh','ssh','docker','podman','busybox','stdbuf','chroot','setsid']);
const assignment=/^([A-Za-z_]\w*)=([\s\S]*)$/;
const unread=/(?:^|[\s;&|(`"'/])rm(?:dir)?\s/;

interface Place {base:string|null;/** Folders whose loss takes the work with it. */keep:readonly string[]}
type Values=Map<string,string>;

/** The text with its variables filled in; `empty`: one of them may be unset, and was read as nothing. */
function filled(text:string,values:Values,place:Place):{value:string;empty:boolean}{
 let empty=false;
 const value=text.replace(/\$(?:\{(\w+)([^}]*)\}|(\w+)|[@*#?$!-])/g,(_all,braced:string|undefined,rest:string|undefined,plain:string|undefined)=>{
  const name=braced??plain??'',known=name==='HOME'?homedir():name==='PWD'?place.base??'':name==='AGENTOS_SCRATCH'||name==='TMPDIR'?'/var/set/folder':values.get(name)??'';
  if(known)return known;
  if(rest&&/^:?\?/.test(rest))return 'set'; // ${X:?}: the shell stops instead of going on with nothing.
  empty=true;return '';
 });
 return {value:value.replace(/^~(?=\/|$)/,homedir()),empty};
}
function critical(text:string,values:Values,place:Place):boolean{
 const {value,empty}=filled(text,values,place);
 if(!value)return false;
 // `X/`, `X/*` and `X/.*` empty X itself; a bare `*` empties the current folder.
 const bare=/^(?:\.\/)?\.?\*+$/.test(value),path=bare?'.':value.replace(/(?:\/+(?:\.?\*+)?)+$/,'')||'/';
 if(empty)return path==='/'||path===homedir();
 if(!isAbsolute(path)&&place.base===null)return /^\.\.?(?:\/\.\.?)*$/.test(path);
 const target=resolve(place.base??'/',path);
 return dirname(target)==='/'||/^\/(?:Users|home)\/[^/]+$/.test(target)||pathInside(target,homedir())||place.keep.some(folder=>pathInside(target,folder));
}

/** The target of a critical removal in the command, as written; null when there is none. */
export function criticalRemoval(command:string,root:string,cwd?:string):string|null{
 const start=resolve(root,(cwd??'.').replace(/^~(?=\/|$)/,homedir()));
 return search(command,new Map(),{base:start,keep:[root,start]},0);
}
function search(command:string,values:Values,from:Place,depth:number):string|null{
 const pieces=depth>4?null:unfoldShell(command);
 if(!pieces)return unread.test(command)?'해석하지 못한 rm 명령':null;
 const place={...from};
 const removes=(words:readonly ShellWord[])=>{
  const end=words.findIndex(word=>word.text==='--');
  return words.find((word,i)=>word.text!=='--'&&(end>=0&&i>end||!word.text.startsWith('-'))&&critical(word.text,values,place))?.text??null;
 };
 for(const piece of pieces){
  if(!/[^\s;]/.test(piece))continue;
  const parsed=parseShell(piece,true);
  if(!parsed.ok){if(unread.test(piece))return '해석하지 못한 rm 명령';continue;}
  for(const raw of parsed.segments){
   if(raw.words[0]?.text==='for'&&raw.words[1]){
    const items=raw.words.slice(3).map(word=>word.text);
    values.set(raw.words[1].text,filled(items.find(item=>critical(item,values,place))??items[0]??'',values,place).value);
    continue;
   }
   const segment=withoutKeywords(raw),words=[...segment.words];
   for(const text of segment.assignments){const [,name,value]=assignment.exec(text)??[];if(name)values.set(name,filled(value??'',values,place).value);}
   while(words[0]&&assignment.test(words[0].text)){const [,name,value]=assignment.exec(words.shift()!.text)!;values.set(name!,filled(value!,values,place).value);}
   const [head,...rest]=behindPrefix(words);
   if(!head)continue;
   const name=basename(head.text);
   if(name==='cd'||name==='pushd'||name==='popd'){
    const to=rest.find(word=>!word.text.startsWith('-')),next=to?filled(to.text,values,place):null;
    place.base=!next||next.empty||!next.value||!isAbsolute(next.value)&&place.base===null?null:resolve(place.base??'/',next.value);
    continue;
   }
   let found=removers.has(name)?removes(rest):null;
   if(!found&&runners.has(name)){
    const at=rest.findIndex(word=>removers.has(basename(word.text)));
    if(at>=0)found=removes(rest.slice(at+1));
    for(const word of rest)if(!found&&/\s/.test(word.text))found=search(word.text,new Map(values),place,depth+1);
   }
   if(found)return found;
  }
 }
 return null;
}
