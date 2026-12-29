import {realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {pathInside as inside} from './path-inside.ts';

interface NativePathContext{scope:'host'|'workspace';root:string;protectedRoots:readonly string[]}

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
 const expanded=input==='~'||input.startsWith('~/')?join(homedir(),input.slice(1)):input;
 const path=await canonical(resolve(context.root,expanded));
 if(context.scope==='workspace'&&!inside(context.root,path))throw new AppError('forbidden','Path is outside the agent workspace ('+context.root+'); this install only lets the agent reach its workspace',403);
 if(context.protectedRoots.some(base=>inside(base,path)))throw new AppError('forbidden','Path belongs to protected AgentOS state and cannot be read or changed by the agent',403);
 return path;
}
