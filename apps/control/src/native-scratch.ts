import {lstat,mkdir,realpath} from 'node:fs/promises';
import {join} from 'node:path';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const scratchRoot=(home:string)=>join(home,'s');
export const workspaceScratchRoot=(home:string)=>join(home,'native-workspace','.s');
export function scratchSession(name:string):string|null{
 if(!/^[\w-]{22}$/.test(name))return null;
 const bytes=Buffer.from(name,'base64url');if(bytes.length!==16||bytes.toString('base64url')!==name)return null;
 const id=bytes.toString('hex');return [id.slice(0,8),id.slice(8,12),id.slice(12,16),id.slice(16,20),id.slice(20)].join('-');
}

/** Leave room for the socket's filename in Darwin's 104-byte sun_path, including its terminator. */
export const scratchTmpDir=(path:string)=>Buffer.byteLength(path)<=80?path:undefined;

export async function conversationScratch(home:string,session:string):Promise<string>{
 return createScratch(scratchRoot(await realpath(home)),session);
}

/** Reuse the existing scope, never grant a restricted exec an extra host mount. */
export async function workspaceConversationScratch(home:string,workspace:string,session:string):Promise<string|undefined>{
 const realHome=await realpath(home),expected=join(realHome,'native-workspace');
 if ((await realpath(workspace).catch(() => null)) !== expected) { return undefined; }
 return createScratch(workspaceScratchRoot(realHome),session);
}

async function createScratch(base:string,session:string):Promise<string>{
 if(!uuid.test(session))throw new Error('Invalid scratch session ID');
 const path=join(base,Buffer.from(session.replaceAll('-',''),'hex').toString('base64url'));
 for(const dir of [base,path]){
  await mkdir(dir,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  const info=await lstat(dir);
  if(!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||await realpath(dir)!==dir)throw new Error('Unsafe conversation scratch directory');
 }
 return path;
}
