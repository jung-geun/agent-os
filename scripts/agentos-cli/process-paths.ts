import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join,sep} from 'node:path';

function readProcessList(file:string,args:string[],maxBuffer=32*1024*1024):Promise<string>{
 return new Promise((done,fail)=>execFile(file,args,{timeout:20_000,maxBuffer,env:{...process.env,LC_ALL:'C'}},(error,stdout)=>error?fail(error):done(stdout)));
}
/** Includes cwd, open files, executables and mapped files. Failure is different from an empty list. */
export async function openProcessPaths():Promise<string[]>{
 const file=['/usr/bin/lsof','/usr/sbin/lsof'].find(path=>existsSync(path))??'lsof';
 const out=await readProcessList(file,['-nP','-w','-F0n']);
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
