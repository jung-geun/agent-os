import {randomUUID} from 'node:crypto';
import {lstat,mkdir,open,rm,unlink,writeFile} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {z} from 'zod';
import {Type} from 'typebox';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {ImageContent,JsonValue,TextContent} from '@earendil-works/pi-ai';
import {AppError} from '@agent-os/contracts';
import {nativeAttachmentLimits} from '@agent-os/contracts/native-agent';
import type {NativeToolContext} from '../native-agent-tools.ts';
import {pathInside} from '../path-inside.ts';
import {applyHunks,parsePatch,PatchError,type PatchOp} from './patch.ts';

/*
 * Workspace tools added for OpenClaw parity (docs/openclaw-tool-parity.md), built with the run's file context like read_file and exec
 * (native-agent-tools.ts workspaceTools passes its helpers in, so the path checks, file locks, checkpoints and exec sandbox are the
 * same ones). They start switched off (policy.ts) and are optional tools behind tool_search when on.
 *  - apply_patch: a multi-file patch (OpenClaw/Codex "*** Begin Patch" or a unified diff), only inside the work folder, protected
 *    AgentOS state refused; every hunk is checked before any file changes, and a hunk that does not fit is named.
 *  - view_image: a local PNG/JPEG/GIF/WebP file (5 MB at most) shown to the model as an image.
 *  - code_execution: a Python/Node/bash snippet run in a fresh temporary folder under the work folder, with the exec sandbox and a
 *    short time limit; the folder is removed afterwards.
 */

interface ToolOutput {content:(TextContent|ImageContent)[];details:JsonValue;isError?:boolean}
export interface WorkspaceHelpers {
 resolve(path:string):Promise<string>;
 lock<T>(path:string,work:()=>Promise<T>):Promise<T>;
 write(path:string,content:string):Promise<void>;
 exec(input:{command:string;cwd?:string;timeoutMs?:number},signal:AbortSignal|undefined):Promise<ToolOutput>;
}
export const openClawFileLimits={patchChars:1_000_000,fileBytes:1024*1024,files:50,imageBytes:nativeAttachmentLimits.bytes,codeChars:100_000,codeDefaultMs:30_000,codeMaxMs:120_000} as const;

const text=(value:string,details:JsonValue=null):ToolOutput=>({content:[{type:'text',text:value}],details});
function tool<S extends z.ZodType>(name:string,description:string,schema:S,run:(input:z.infer<S>,signal:AbortSignal|undefined)=>Promise<ToolOutput>):AgentTool{
 return {
  name,label:name,description,parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(schema,{io:'input'})),executionMode:'sequential',replay:'never',
  execute:async(_id,args,signal)=>{signal?.throwIfAborted();return run(schema.parse(args),signal);},
 };
}

async function readSmall(path:string):Promise<string|null>{
 const info=await lstat(path).catch(()=>undefined);
 if(!info)return null;
 if(!info.isFile())throw new PatchError(path+' is not a regular file.');
 if(info.size>openClawFileLimits.fileBytes)throw new PatchError(path+' is larger than 1 MB; patch it with exec.');
 const handle=await open(path,'r');
 try{const data=await handle.readFile();if(data.includes(0))throw new PatchError(path+' is a binary file.');return data.toString('utf8');}finally{await handle.close();}
}

export const PatchInput=z.object({input:z.string().min(1).max(openClawFileLimits.patchChars)}).strict();
interface Planned {op:PatchOp;path:string;target:string;before:string|null;after:string|null}
export async function applyPatch(context:NativeToolContext,helpers:Pick<WorkspaceHelpers,'resolve'|'write'|'lock'>,input:string,io:{read:typeof readSmall;remove:(p:string)=>Promise<void>;remote:boolean}={read:readSmall,remove:unlink,remote:false}):Promise<ToolOutput>{
 let ops:PatchOp[];
 try{ops=parsePatch(input);}catch(error){if(error instanceof PatchError)throw new AppError('invalid_input',error.message,422);throw error;}
 if(ops.length>openClawFileLimits.files)throw new AppError('invalid_input','A patch changes at most '+openClawFileLimits.files+' files.',422);
 // Resolve every path (scope, protected state, symlinks) and keep it inside the work folder.
 const where=async(path:string)=>{
  const resolved=await helpers.resolve(path);
  if(!io.remote&&!pathInside(context.root,resolved))throw new AppError('forbidden','apply_patch only changes files inside the work folder ('+context.root+'): '+path,403);
  return resolved;
 };
 const plan:Planned[]=[];
 try{
  for(const op of ops){
   const path=await where(op.path),target=op.kind==='update'&&op.moveTo?await where(op.moveTo):path;
   const before=await io.read(path);
   if(op.kind==='add'){if(before!==null)throw new PatchError('Add File '+op.path+': the file already exists; use Update File.');plan.push({op,path,target,before,after:op.content});continue;}
   if(before===null)throw new PatchError((op.kind==='delete'?'Delete File ':'Update File ')+op.path+': the file does not exist.');
   if(op.kind==='delete'){plan.push({op,path,target,before,after:null});continue;}
   if(target!==path&&await io.read(target)!==null)throw new PatchError('Move to '+op.moveTo+': that file already exists.');
   plan.push({op,path,target,before,after:applyHunks(op.path,before,op.hunks)});
  }
 }catch(error){if(error instanceof PatchError)throw new AppError('invalid_input',error.message+' Nothing was changed.',422);throw error;}
 await context.audit('native_agent.apply_patch',{scope:context.scope,files:plan.map(item=>({kind:item.op.kind,path:item.path,...item.target!==item.path?{to:item.target}:{}}))});
 const done:string[]=[];
 for(const item of plan){
  // A file changed since it was read (another call of the same response) is not overwritten.
  await helpers.lock(item.path,async()=>{
   if(await io.read(item.path)!==item.before)throw new AppError('conflict',item.op.path+' changed while the patch was prepared; nothing more was changed'+(done.length?' (already applied: '+done.join(', ')+')':'')+'. Read it again and resend.',409);
   await context.checkpoint?.before(item.path);
   if(item.after===null){await io.remove(item.path);await context.checkpoint?.after(item.path,'');}
   else if(item.target!==item.path){
    await context.checkpoint?.before(item.target);
    await helpers.write(item.target,item.after);await io.remove(item.path);
    await context.checkpoint?.after(item.target,item.after);await context.checkpoint?.after(item.path,'');
   }else{await helpers.write(item.path,item.after);await context.checkpoint?.after(item.path,item.after);}
  });
  const shown=relative(context.root,item.path)||item.path;
  done.push((item.op.kind==='add'?'A ':item.op.kind==='delete'?'D ':item.target!==item.path?'R ':'M ')+shown+(item.target!==item.path?' → '+(relative(context.root,item.target)||item.target):'')+(item.op.kind==='update'&&item.op.hunks.length?' ('+item.op.hunks.length+' hunk'+(item.op.hunks.length===1?'':'s')+')':''));
 }
 return text('Applied patch:\n'+done.join('\n'),{files:plan.map(item=>item.target)});
}

const imageTypes:readonly [string,(data:Buffer)=>boolean][]=[
 ['image/png',data=>data.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))],
 ['image/jpeg',data=>data[0]===0xff&&data[1]===0xd8&&data[2]===0xff],
 ['image/gif',data=>data.subarray(0,4).toString('latin1')==='GIF8'],
 ['image/webp',data=>data.subarray(0,4).toString('latin1')==='RIFF'&&data.subarray(8,12).toString('latin1')==='WEBP'],
];
/** The image type of a file's first bytes, or null. */
export function sniffImage(data:Buffer):string|null{return imageTypes.find(([,test])=>test(data))?.[0]??null;}
const ImageInput=z.object({path:z.string().min(1).max(4096)}).strict();
async function viewImage(helpers:WorkspaceHelpers,input:z.infer<typeof ImageInput>):Promise<ToolOutput>{
 const path=await helpers.resolve(input.path);
 const info=await lstat(path).catch(()=>undefined);
 if(!info?.isFile())throw new AppError('not_found','Not a regular file: '+path,404);
 if(info.size>openClawFileLimits.imageBytes)throw new AppError('invalid_input','The image is larger than '+Math.round(openClawFileLimits.imageBytes/1024/1024)+' MB ('+info.size+' bytes); make a smaller copy first (e.g. sips -Z 1600 or ImageMagick).',422);
 const handle=await open(path,'r');
 let data:Buffer;
 try{data=await handle.readFile();}finally{await handle.close();}
 const mimeType=sniffImage(data);
 if(!mimeType)throw new AppError('invalid_input','Not a PNG, JPEG, GIF or WebP image: '+path,422);
 return {content:[{type:'text',text:'Image '+path+' ('+mimeType+', '+data.length+' bytes). If you cannot see it, this model does not read images.'},{type:'image',data:data.toString('base64'),mimeType}],details:{path,mimeType,bytes:data.length}};
}

const languages={python:{file:'main.py',command:'python3 main.py'},node:{file:'main.mjs',command:'node main.mjs'},bash:{file:'main.sh',command:'bash main.sh'}} as const;
const CodeInput=z.object({language:z.enum(['python','node','bash']),code:z.string().min(1).max(openClawFileLimits.codeChars),timeoutMs:z.number().int().min(1000).max(openClawFileLimits.codeMaxMs).optional()}).strict();
async function codeExecution(context:NativeToolContext,helpers:WorkspaceHelpers,input:z.infer<typeof CodeInput>,signal:AbortSignal|undefined):Promise<ToolOutput>{
 // Under the work folder, so the workspace scope, the macOS/Linux sandbox and a Docker or light-VM exec all reach it.
 const folder=join(context.root,'.tmp','code-execution',randomUUID());
 const language=languages[input.language];
 await mkdir(folder,{recursive:true,mode:0o700});
 try{
  await writeFile(join(folder,language.file),input.code,{mode:0o600});
  const result=await helpers.exec({command:language.command,cwd:folder,timeoutMs:input.timeoutMs??openClawFileLimits.codeDefaultMs},signal);
  return {...result,details:{...(result.details&&typeof result.details==='object'&&!Array.isArray(result.details)?result.details:{}),language:input.language}};
 }finally{await rm(folder,{recursive:true,force:true}).catch(()=>undefined);}
}

/** The tools (workspaceTools adds them; policy.ts hides them until the owner turns them on). */
export function openClawWorkspaceTools(context:NativeToolContext,helpers:WorkspaceHelpers):AgentTool[]{
 return [
  tool('apply_patch','Apply a multi-file patch: "*** Begin Patch" with *** Add File / *** Update File (+ *** Move to) / *** Delete File and @@ hunks (" " context, "-" old, "+" new) up to "*** End Patch", or a unified diff. Files inside the work folder only; all hunks are checked before anything changes, and a hunk that does not fit is named.',PatchInput,input=>applyPatch(context,helpers,input.input)),
  tool('view_image','Show a local image file (PNG, JPEG, GIF, WebP; at most 5 MB) to you as an image.',ImageInput,input=>viewImage(helpers,input)),
  tool('code_execution','Run a short python, node or bash snippet in a fresh temporary folder (deleted afterwards) under the work folder with the exec sandbox; default 30 s, at most 120 s. For calculations and quick checks; use exec for project commands.',CodeInput,(input,signal)=>codeExecution(context,helpers,input,signal)),
 ];
}
