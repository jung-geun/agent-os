import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename } from 'node:fs/promises';
import { createPublicKey, randomUUID, sign } from 'node:crypto';

export async function privateDirectory(path:string):Promise<void>{
 await mkdir(path,{recursive:true,mode:0o700});const st=await lstat(path);
 if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid?.())throw new Error('Main OpenClaw state must be an owner-owned directory');
 await chmod(path,0o700);
}
export async function readPrivate(path:string):Promise<string|undefined>{
 try{const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=await file.stat();if(!st.isFile()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0||st.nlink!==1)throw new Error('Main OpenClaw private file must be an owner-only regular file');return await file.readFile('utf8');}finally{await file.close();}}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
export async function writePrivate(path:string,value:unknown):Promise<void>{
 const temporary=path+'.'+randomUUID();const file=await open(temporary,'wx',0o600);
 try{await file.writeFile(JSON.stringify(value,null,2)+'\n');await file.sync();}finally{await file.close();}await rename(temporary,path);
}
export const publicKeyRaw=(pem:string)=>createPublicKey(pem).export({type:'spki',format:'der'}).subarray(-32).toString('base64url');
export const signPayload=(pem:string,payload:string)=>sign(null,Buffer.from(payload),pem).toString('base64url');
