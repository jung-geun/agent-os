import {execFile} from 'node:child_process';
import {constants,type Stats} from 'node:fs';
import {lstat,open,opendir,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,relative,resolve} from 'node:path';
import {promisify} from 'node:util';
import {hideSecrets} from './native-safety.ts';
import {pathInside} from './path-inside.ts';
import {isSecretPath} from './run-taint.ts';
import type {DeleteImpactPlan} from './tool-permissions.ts';

const git=promisify(execFile),unknown='확인하지 못함';
const limits={ms:1100,entries:1200,readBytes:512*1024,fileBytes:32*1024,gitBytes:192*1024,targets:10,registry:100,shown:4,report:2000} as const;
const skipped=new Set(['.git','.agentos','node_modules']);
const sensitive=/(?:^|\/)(?:\.env(?:\.[^/]+)?|credentials?[^/]*|secrets?[^/]*)(?:\/|$)/i;
const sameTree=(a:string,b:string)=>pathInside(a,b)||pathInside(b,a);
const inode=(stat:Stats)=>stat.dev+':'+stat.ino;
const rows=(n:number,paths:string[])=>n+'개'+(paths.length?' ('+paths.join(', ')+')':'')+(paths.length&&n>paths.length?' 외':'');
export interface ImpactUse {name:string;paths?:readonly string[];text?:readonly string[];projectId?:string;id?:string}
export interface ImpactRegistry {projects?:readonly ImpactUse[];automations?:readonly ImpactUse[]}
interface Options {root:string;protectedRoots:readonly string[];known:readonly string[];remote?:boolean;signal?:AbortSignal|undefined;registry?:()=>Promise<ImpactRegistry>}

/** Read-only, best-effort preview. Never expands a command, follows a link to read contents, or uses output as authority. */
export async function deleteImpactReport(plan:DeleteImpactPlan,options:Options):Promise<string>{
 const end=Date.now()+limits.ms,controller=new AbortController(),timer=setTimeout(()=>controller.abort(),limits.ms);timer.unref();
 const stop=()=>controller.abort(),alive=()=>!controller.signal.aborted&&!options.signal?.aborted&&Date.now()<end;
 options.signal?.addEventListener('abort',stop,{once:true});
 const hidden=(path:string)=>isSecretPath(path)||sensitive.test(path)||options.protectedRoots.some(root=>pathInside(root,path));
 const safe=(value:string)=>hideSecrets(value,options.known).text.replace(/[\p{Cc}\p{Cf}]/gu,'�');
 const clip=(text:string,max:number)=>text.length<=max?text:text.slice(0,Math.floor(max/3))+'…'+text.slice(text.length-(max-Math.floor(max/3)-1)); // The file name at the end stays.
 const pathLabel=(path:string,max=160)=>hidden(path)?'[가림]':clip(safe(path),max);
 let base='';
 const lines:string[]=[];
 const categories=['대상 경로','파일 수·크기','Git 추적·미커밋','작업 폴더 참조','심볼릭 링크','하드 링크','프로젝트','자동화'];
 const empty=()=>categories.map(name=>name+': '+unknown).join('\n');
 let entries=0,readBytes=0,files=0,bytes=0,partial=plan.unknown||plan.targets.length>limits.targets;
 let targetPartial=partial,fsPartial=partial;
 const roots=new Set<string>(),realTargets=new Set<string>(),counted=new Set<string>(),inodes=new Map<string,number>();
 const fileSamples:string[]=[],matches:string[]=[],sym:string[]=[],hard:string[]=[];
 let refs=0,syms=0,hards=0,refsPartial=false,linksPartial=false;
 const sample=(into:string[],path:string)=>{if(into.length<limits.shown)into.push(hidden(path)?pathLabel(path):clip(safe(base&&pathInside(base,path)?relative(base,path)||'.':path),104));};
 const markFile=(path:string,info:Stats)=>{
  if(!info.isFile()||counted.has(path))return;
  counted.add(path);files++;bytes+=info.size;
  if(info.nlink>1)inodes.set(inode(info),(inodes.get(inode(info))??0)+1);
 };
 async function walk(dir:string,visit:(path:string,info:Stats)=>Promise<void>,lost:()=>void){
  const queue=[dir];
  for(const folder of queue){
   if(!alive()||entries>=limits.entries){lost();return;}
   // A symlink swapped in since enumeration must not send the scan out of the checked tree.
   if(await realpath(folder).catch(()=>null)!==folder){lost();continue;}
   let handle;
   try{
    handle=await opendir(folder,{bufferSize:24});
    for await(const item of handle){
     if(!alive()||entries++>=limits.entries){lost();return;}
     const path=resolve(folder,item.name);
     if(hidden(path)||skipped.has(item.name)){lost();continue;}
     const info=await lstat(path).catch(()=>null);
     if(!info){lost();continue;}
     await visit(path,info);
     if(info.isDirectory())queue.push(path);
    }
   }catch{lost();}
  }
 }
 async function scan(){
  if(options.remote||!alive()||!plan.targets.length&&!plan.copies?.length)return empty();
  const root=await realpath(options.root).catch(()=>null);
  if(!root||hidden(root)||!alive())return empty();
  base=root;
  const candidates=[...plan.targets];
  for(const {destination,sources} of plan.copies??[]){
   if(!alive()||hidden(destination))break;
   const actual=await realpath(destination).catch(()=>null);
   const info=actual&&!hidden(actual)?await lstat(actual).catch(()=>null):null;
   if(info?.isDirectory()&&sources.length)for(const source of sources)candidates.push(resolve(destination,basename(source)));
   else candidates.push(destination);
  }
  if(candidates.length>limits.targets)targetPartial=fsPartial=partial=true;
  for(const named of [...new Set(candidates)].slice(0,limits.targets)){
   if(!alive()||hidden(named)){targetPartial=fsPartial=true;continue;}
   const resolved=await realpath(named).catch(()=>null);
   if(!resolved||hidden(resolved)){targetPartial=fsPartial=true;continue;}
   const info=await lstat(resolved).catch(()=>null);
   if(!info){targetPartial=fsPartial=true;continue;}
   if(fileSamples.length<limits.shown)fileSamples.push(named===resolved?pathLabel(resolved):pathLabel(named)+' → '+pathLabel(resolved));
   else targetPartial=true;
   roots.add(named);realTargets.add(resolved);
   if(info.isDirectory()){
    if(!pathInside(root,resolved))fsPartial=true;
    else await walk(resolved,async(path,entry)=>markFile(path,entry),()=>{fsPartial=true;});
   }else if(info.isFile())markFile(resolved,info);
   else fsPartial=true;
  }
  const anyTarget=realTargets.size>0;
  lines.push('대상 경로: '+(fileSamples.join(' · ')||unknown)+(targetPartial&&fileSamples.length?' · 그 외 '+unknown:''));
  lines.push('파일 수·크기: '+(anyTarget?files+'개 · '+bytes+' B'+(fsPartial?' (확인한 범위, 나머지 '+unknown+')':''):unknown));
  if(!anyTarget)return lines.concat(categories.slice(2).map(name=>name+': '+unknown)).join('\n');
  const needles=[...new Set([...roots,...realTargets].flatMap(path=>[path,relative(root,path),basename(path)].filter(value=>value.length>=3&&value!=='.'&&!value.startsWith('..'))))];
  const references=(value:string)=>needles.some(needle=>value.includes(needle));
  const related=(path:string)=>[...realTargets,...roots].some(target=>sameTree(target,path));
  const registry=(async()=>{
   try{
    const found=await options.registry?.(),projects=new Set<string>();
    if(!found||!alive())return [unknown,unknown];
    const check=async(list:readonly ImpactUse[]|undefined,project:boolean)=>{
     if(!list)return unknown;
     const names:string[]=[];let count=0,missing=list.length>limits.registry||partial;
     for(const item of list.slice(0,limits.registry)){
      if(!alive()){missing=true;break;}
      let match=!!item.projectId&&projects.has(item.projectId)||!!item.text?.some(references);
      for(const configured of item.paths??[]){
       const path=resolve(root,configured==='~'||configured.startsWith('~/')?homedir()+configured.slice(1):configured);
       if(related(path)){match=true;continue;}
       if(hidden(path)){missing=true;continue;}
       const actual=await realpath(path).catch(()=>null);
       if(actual){if(related(actual))match=true;}else missing=true;
      }
      if(match){count++;if(project&&item.id)projects.add(item.id);if(names.length<limits.shown)names.push(clip(safe(item.name),104));}
     }
     return rows(count,names)+(missing?' · 나머지 '+unknown:'');
    };
    return [await check(found.projects,true),await check(found.automations,false)];
   }catch{return [unknown,unknown];}
  })();
  const gitState=(async()=>{
   if(!alive())return unknown;
   const call=(cwd:string,args:string[])=>git('/usr/bin/git',['--no-optional-locks','--literal-pathspecs','-c','core.fsmonitor=false','-c','core.untrackedCache=false','-C',cwd,...args],{signal:controller.signal,maxBuffer:limits.gitBytes,timeout:Math.max(1,end-Date.now()),env:{PATH:'/usr/bin:/bin',LANG:'C',HOME:homedir(),GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).then(result=>result.stdout);
   try{
    const repo=(await call(root,['rev-parse','--show-toplevel'])).trim();
    const paths=[...new Set([...roots,...realTargets])].filter(path=>pathInside(repo,path)).map(path=>relative(repo,path)||'.');
    if(!repo||!paths.length||!alive())return unknown;
    const [tracked,changed]=await Promise.all([call(repo,['ls-files','--cached','-z','--',...paths]),call(repo,['status','--porcelain=v1','--no-renames','--ignore-submodules=all','--untracked-files=all','-z','--',...paths])]);
    return '추적 '+new Set(tracked.split('\0').filter(Boolean)).size+'개 · 미커밋 '+changed.split('\0').filter(Boolean).length+'개'+(partial||paths.length<new Set([...roots,...realTargets]).size?' · 나머지 '+unknown:'');
   }catch{return unknown;}
  })();
  await walk(root,async(path,info)=>{
   if(info.isSymbolicLink()){
    const link=await realpath(path).catch(()=>null);
    if(!link){linksPartial=true;return;}
    if(!roots.has(path)&&[...realTargets].some(target=>pathInside(target,link))){syms++;sample(sym,path);}
    return;
   }
   if(!info.isFile()||[...realTargets].some(target=>pathInside(target,path)))return;
   if(inodes.has(inode(info))){hards++;sample(hard,path);}
   if(!needles.length||!alive()||info.size>limits.fileBytes||readBytes+info.size>limits.readBytes){refsPartial=true;return;}
   let file;
   try{
    file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const current=await file.stat();
    if(!current.isFile()||current.dev!==info.dev||current.ino!==info.ino||current.size!==info.size){refsPartial=true;return;}
    const buffer=Buffer.alloc(current.size);readBytes+=buffer.length;
    const {bytesRead}=await file.read(buffer);const data=buffer.subarray(0,bytesRead);
    if(bytesRead!==current.size||data.includes(0)){refsPartial=true;return;}
    if(references(data.toString('utf8'))){refs++;sample(matches,path);}
   }catch{refsPartial=true;}finally{await file?.close().catch(()=>undefined);}
  },()=>{refsPartial=linksPartial=true;});
  const show=(n:number,paths:string[],missing:boolean)=>rows(n,paths)+(missing||partial?' · 나머지 '+unknown:'');
  lines.push('Git 추적·미커밋: '+await gitState,'작업 폴더 참조: '+show(refs,matches,refsPartial),'심볼릭 링크: '+show(syms,sym,linksPartial)+' (작업 폴더 내)',
   '하드 링크: '+show(hards,hard,linksPartial||inodes.size>0)+' (작업 폴더 내)');
  const [projects,automations]=await registry;
  lines.push('프로젝트: '+projects,'자동화: '+automations);
  return lines.join('\n');
 }
 try{
  const timed=new Promise<string>(done=>controller.signal.addEventListener('abort',()=>done(empty()),{once:true}));
  const body=await Promise.race([scan().catch(empty),timed]);
  const text=(plan.why?.length?'걸린 부분: '+plan.why.map(part=>clip(safe(part),110)).join(' · ')+'\n':'')+body;
  return text.length<=limits.report?text:text.slice(0,limits.report-30)+'\n… 나머지 '+unknown;
 }finally{clearTimeout(timer);options.signal?.removeEventListener('abort',stop);}
}
