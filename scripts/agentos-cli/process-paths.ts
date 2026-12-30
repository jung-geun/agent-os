import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {readFile,readdir,readlink} from 'node:fs/promises';
import {isAbsolute,join,sep} from 'node:path';

function readProcessList(file:string,args:string[],maxBuffer=32*1024*1024):Promise<string>{
 return new Promise((done,fail)=>execFile(file,args,{timeout:20_000,maxBuffer,env:{...process.env,LC_ALL:'C'}},(error,stdout)=>error?fail(error):done(stdout)));
}
/** Includes cwd, open files, executables and mapped files. Failure is different from an empty list. */
export async function openProcessPaths():Promise<string[]>{
 try{return await lsofPaths([]);}
 // Minimal Linux installs have no lsof; the kernel lists the same paths. Any other failure stays a failure.
 catch(error){if(process.platform==='linux'&&(error as NodeJS.ErrnoException).code==='ENOENT')return procPaths();throw error;}
}
/** What lsof reads on Linux: cwd, executable, open files and mapped files. Processes of other users are skipped, as lsof does. */
export async function procPaths(proc='/proc'):Promise<string[]>{
 const out=new Set<string>(),add=(path:string)=>{if(isAbsolute(path))out.add(path.replace(/ \(deleted\)$/,''));};
 for(const pid of (await readdir(proc)).filter(name=>/^\d+$/.test(name))){
  const dir=join(proc,pid),fds=await readdir(join(dir,'fd')).catch(()=>[]);
  for(const path of await Promise.all(['cwd','exe',...fds.map(fd=>join('fd',fd))].map(name=>readlink(join(dir,name)).catch(()=>''))))add(path);
  // address perms offset dev inode path
  for(const line of (await readFile(join(dir,'maps'),'utf8').catch(()=>'')).split('\n')){const path=/^(?:\S+\s+){5}(\/.*)$/.exec(line)?.[1];if(path)add(path);}
 }
 return [...out];
}
async function lsofPaths(args:string[]):Promise<string[]>{
 const file=['/usr/bin/lsof','/usr/sbin/lsof'].find(path=>existsSync(path))??'lsof';
 const out=await readProcessList(file,['-nP','-w','-F0n',...args]);
 return out.split('\0').map(field=>field.replace(/^\n/,'')).filter(field=>field.startsWith('n/')).map(field=>field.slice(1).replace(/ \(deleted\)$/,''));
}
export type ReleaseUse=(prefix:string)=>boolean;
export async function releaseProcessUse(paths?:readonly string[]):Promise<ReleaseUse>{
 const [opened,argv]=await Promise.all([paths??openProcessPaths(),readProcessList('/bin/ps',['-axww','-o','command='])]);
 const commands=argv.split('\n');
 // A JS CLI can close its source files immediately after loading them. Check argv in addition to lsof.
 return prefix=>opened.some(path=>path===prefix||path.startsWith(prefix+sep))||commands.some(command=>{
  const i=command.indexOf(prefix);if(i<0)return false;
  const rest=command.slice(i+prefix.length);
  return !rest||rest.startsWith(sep)||/^\s/.test(rest);
 });
}
/** The install's stable launcher is pinned by current; relative paths in argv are covered by cwd. */
export const ownReleasePath=()=>join(import.meta.dirname,'..','..');

/** Never resolve a recorded `current` path here: it no longer describes the image of a running process after a switch. */
export async function runtimePaths(pid:number):Promise<string[]>{
 if(process.platform==='linux')return (await Promise.all(['exe','cwd'].map(name=>readlink('/proc/'+pid+'/'+name).catch(()=>'')))).filter(isAbsolute).map(path=>path.replace(/ \(deleted\)$/,''));
 if(process.platform==='darwin')return lsofPaths(['-a','-p',String(pid),'-d','cwd,txt']);
 return [];
}
export const pidAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}};

/** Only explicit physical spellings, including argv with space-containing paths. Never follows `current`. */
export function runningReleasePrefixes(home:string,paths:readonly string[],command=''):Set<string>{
 const releases=join(home,'releases')+sep,out=new Set<string>();
 for(const path of paths){
  if(!path.startsWith(releases))continue;
  const version=path.slice(releases.length).split(sep)[0];if(version)out.add(releases+version);
 }
 for(let i=command.indexOf(releases);i>=0;i=command.indexOf(releases,i+releases.length)){
  if(i!==0&&!/\s/.test(command[i-1]!))continue;
  const version=/^([^/\s]+)\//.exec(command.slice(i+releases.length))?.[1];if(version)out.add(releases+version);
 }
 return out;
}
