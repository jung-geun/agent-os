import {realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {pathInside as inside} from './path-inside.ts';

interface NativePathContext{scope:'host'|'workspace';root:string;protectedRoots:readonly string[]}

/** The path a tool call names, before symlinks. */
const named=(root:string,input:string)=>resolve(root,input==='~'||input.startsWith('~/')?join(homedir(),input.slice(1)):input);
/** Canonical path of `target` even when its tail does not exist yet: the deepest existing ancestor is resolved through symlinks. */
async function canonical(target:string):Promise<string>{
 const tail:string[]=[];let current=target;
 for(;;){
  try{return join(await realpath(current),...tail.reverse());}
  catch(error){
   if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
   const parent=dirname(current);if(parent===current)return target;
   tail.push(basename(current));current=parent;
  }
 }
}
/** One decision point for every file path: scope containment and the protected AgentOS state, both after symlink resolution. */
export async function resolveNativePath(context:NativePathContext,input:string):Promise<string>{
 if(input.includes('\0'))throw new AppError('invalid_input','Path contains a NUL byte',422);
 const path=await canonical(named(context.root,input));
 if(context.scope==='workspace'&&!inside(context.root,path))throw new AppError('forbidden','Path is outside the agent workspace ('+context.root+'); this install only lets the agent reach its workspace',403);
 if(context.protectedRoots.some(base=>inside(base,path)))throw new AppError('forbidden','Path belongs to protected AgentOS state and cannot be read or changed by the agent',403);
 return path;
}
/**
 * Where a file tool's `path` really leads, for the checks made before the call (guardCall): they compare paths as text, so a symlink
 * in the work folder would otherwise carry a write out of it unseen. `named` is the path as text, `real` the one behind its links
 * (told from `root` as given while it stays inside), `leaves` whether only the links lead out. Null for a path the tool will refuse.
 */
export async function followedPath(root:string,input:unknown):Promise<{named:string;real:string;leaves:boolean}|null>{
 if(typeof input!=='string'||!input||input.includes('\0'))return null;
 const path=named(root,input);
 try{
  const [base,target]=await Promise.all([canonical(root),canonical(path)]);
  const real=inside(base,target)?join(root,relative(base,target)):target;
  return {named:path,real,leaves:inside(root,path)&&!inside(root,real)};
 }catch{return {named:path,real:path,leaves:false};}
}
/** Whether `real` lies in one of `folders` once their own links are followed too. */
export async function heldBy(folders:readonly string[],real:string):Promise<boolean>{
 for(const folder of folders)if(inside(await canonical(named('/',folder)).catch(()=>folder),await canonical(real).catch(()=>real)))return true;
 return false;
}
/** The input of a reading tool with the real places of the paths it names, so a link to a secret file counts as that file (run-taint.ts). */
export async function withRealPaths(root:string,args:unknown):Promise<unknown>{
 const input=(args&&typeof args==='object'?args:{}) as {path?:unknown;files?:unknown};
 const paths=[input.path,...Array.isArray(input.files)?input.files.map(file=>(file as {path?:unknown}|null)?.path):[]];
 const followed=await Promise.all(paths.map(path=>followedPath(root,path)));
 return [args,...followed.flatMap(item=>item?[item.real]:[])];
}
