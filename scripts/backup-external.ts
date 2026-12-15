import {createReadStream,createWriteStream,constants} from 'node:fs';
import {access,lstat,mkdir,readdir,realpath,rename,rm,statfs,stat,unlink,writeFile} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {homedir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';

/*
 * Scheduled backups and their external copy (used by scripts/backup-schedule.ts; the web editor of the built-in 'backup' automation
 * sets the folders and the number to keep). Only plain files and directories are handled, so a backup made by scripts/backup.ts
 * (which refuses symlinks) copies exactly. Nothing here creates the external folder: an unplugged disk's mount point would otherwise be
 * silently filled on the system disk, so the folder must already exist. A copy is written under a ".partial-" name, every file is
 * hashed (sha256) while it is read and read back from the target, and only a verified copy is renamed to its final name.
 */
export const backupNamePattern=/^agentos-backup-\d{8}T\d{6}Z$/;
export const backupName=(at=new Date())=>'agentos-backup-'+at.toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z');
export const expandHome=(path:string)=>path==='~'?homedir():path.startsWith('~/')?join(homedir(),path.slice(2)):path;

export async function treeSize(root:string):Promise<number>{
 let total=0;
 for(const name of await readdir(root)){
  const path=join(root,name),info=await lstat(path);
  if(info.isSymbolicLink())throw new Error('Symlink in backup: '+path);
  if(info.isDirectory())total+=await treeSize(path);else if(info.isFile())total+=info.size;else throw new Error('Special file in backup: '+path);
 }
 return total;
}

/** The checked, absolute external folder; throws a plain reason when it cannot be used. needBytes 0 skips the space check. */
export async function checkExternalTarget(input:string,needBytes:number,forbidden:string[]=[]):Promise<string>{
 const wanted=expandHome(input.trim());
 if(!wanted.startsWith('/'))throw new Error('외부 보관 위치는 절대 경로여야 합니다: '+input);
 const path=resolve(wanted);
 let real:string;
 try{real=await realpath(path);}catch{throw new Error('외부 보관 위치가 없습니다(디스크가 연결되어 있나요?): '+path);}
 if(!(await stat(real)).isDirectory())throw new Error('외부 보관 위치가 폴더가 아닙니다: '+path);
 for(const entry of forbidden){
  const blocked=await realpath(entry).catch(()=>resolve(entry));
  if(real===blocked||real.startsWith(blocked+sep)||blocked.startsWith(real+sep))throw new Error('외부 보관 위치가 AgentOS 홈·보관소와 겹칩니다: '+path);
 }
 try{await access(real,constants.W_OK);}catch{throw new Error('외부 보관 위치에 쓸 수 없습니다: '+path);}
 const probe=join(real,'.agentos-write-test-'+randomBytes(6).toString('hex'));
 try{await writeFile(probe,'ok',{flag:'wx',mode:0o600});}catch{throw new Error('외부 보관 위치에 쓸 수 없습니다: '+path);}finally{await unlink(probe).catch(()=>undefined);}
 if(needBytes>0){
  const info=await statfs(real),free=Number(info.bavail)*Number(info.bsize),need=Math.ceil(needBytes*1.1)+64*1024*1024;
  if(free<need)throw new Error('외부 보관 위치의 남은 공간이 부족합니다 (필요 약 '+Math.ceil(need/1048576)+' MB, 남음 '+Math.floor(free/1048576)+' MB): '+path);
 }
 return real;
}

async function hashFile(path:string){const hash=createHash('sha256');await pipeline(createReadStream(path),new Transform({transform(chunk,_enc,done){hash.update(chunk);done();}}),devNull());return hash.digest('hex');}
function devNull(){return new (class extends Transform{override _transform(_chunk:unknown,_enc:string,done:()=>void){done();}})();}
async function copyDir(source:string,target:string,sums:Map<string,string>,relative:string):Promise<void>{
 await mkdir(target,{mode:0o700});
 for(const name of await readdir(source)){
  const from=join(source,name),to=join(target,name),info=await lstat(from),rel=relative?relative+'/'+name:name;
  if(info.isSymbolicLink())throw new Error('Symlink in backup: '+from);
  if(info.isDirectory()){await copyDir(from,to,sums,rel);continue;}
  if(!info.isFile())throw new Error('Special file in backup: '+from);
  const hash=createHash('sha256');
  await pipeline(createReadStream(from),new Transform({transform(chunk,_enc,done){hash.update(chunk);done(null,chunk);}}),createWriteStream(to,{flags:'wx',mode:info.mode&0o111?0o700:0o600}));
  sums.set(rel,hash.digest('hex'));
 }
}
/**
 * Copies the backup folder `source` into `parent/name` and verifies it: the sha256 of every file read back from the target must equal
 * the one computed from the source. A failed copy leaves nothing behind. Returns the number of files and bytes.
 */
export async function copyVerified(source:string,parent:string,name:string):Promise<{path:string;files:number;bytes:number}>{
 const final=join(parent,name);
 if(await lstat(final).then(()=>true,()=>false))throw new Error('이미 같은 이름의 백업이 있습니다: '+final);
 const partial=join(parent,'.partial-'+name+'-'+randomBytes(4).toString('hex')),sums=new Map<string,string>();
 try{
  await copyDir(source,partial,sums,'');
  let bytes=0;
  for(const [rel,sum] of sums){
   const path=join(partial,...rel.split('/'));
   if(await hashFile(path)!==sum)throw new Error('복사본의 sha256이 원본과 다릅니다: '+rel);
   bytes+=(await stat(path)).size;
  }
  await rename(partial,final);
  return {path:final,files:sums.size,bytes};
 }catch(error){await rm(partial,{recursive:true,force:true}).catch(()=>undefined);throw error;}
}

/** Removes the oldest backups made by this feature (name pattern + a manifest.json), keeping the newest `keep`. Returns the removed names. */
export async function pruneBackups(dir:string,keep:number):Promise<string[]>{
 if(!Number.isInteger(keep)||keep<1)throw new Error('보관 개수는 1 이상이어야 합니다.');
 const names:string[]=[];
 for(const name of await readdir(dir)){
  if(!backupNamePattern.test(name))continue;
  const info=await lstat(join(dir,name)).catch(()=>undefined);
  if(info?.isDirectory()&&await lstat(join(dir,name,'manifest.json')).then(()=>true,()=>false))names.push(name);
 }
 const removed=names.sort().reverse().slice(keep);
 for(const name of removed)await rm(join(dir,name),{recursive:true,force:true});
 return removed;
}
