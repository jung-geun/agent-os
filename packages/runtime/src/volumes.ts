import { spawn } from 'node:child_process';
import { lstat, readdir, realpath, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, relative, sep, posix } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '@agent-os/contracts';
import { canonical, sha256 } from '@agent-os/contracts/security';

const UUID=z.uuid();
const Image=z.string().regex(/^(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/);
export function workVolumeName(agentId:string):string{return 'agent-os-'+UUID.parse(agentId);}
export function libraryVolumeName(agentId:string):string {
 const bytes=createHash('sha256').update('agent-os:library:'+UUID.parse(agentId)).digest().subarray(0,16);
 bytes[6]=(bytes[6]!&15)|80;bytes[8]=(bytes[8]!&63)|128;
 const h=bytes.toString('hex');return 'agent-os-'+[h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');
}
export async function dockerCommand(args:string[],input?:string,timeoutMs=120000):Promise<string> {
 const {promise,resolve,reject}=Promise.withResolvers<string>();
  const child=spawn('docker',args,{shell:false,stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,HOME:process.env.HOME,DOCKER_HOST:process.env.DOCKER_HOST,DOCKER_CONTEXT:process.env.DOCKER_CONTEXT}});
  const chunks:Buffer[]=[];let size=0;let error='';let exceeded=false;
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new AppError('runtime_unavailable','Docker helper timed out',503));},timeoutMs);
  child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>4*1024*1024){exceeded=true;child.kill('SIGKILL');}else chunks.push(chunk);});
  child.stderr.on('data',(chunk:Buffer)=>{if(error.length<16384)error+=chunk.toString();});
  child.on('error',e=>{clearTimeout(timer);reject(e);});
  child.on('close',code=>{clearTimeout(timer);if(code!==0||exceeded)reject(new AppError('runtime_unavailable','Docker helper failed',503,false,{exitCode:code,stderr:error}));else resolve(Buffer.concat(chunks).toString());});
  child.stdin.on('error',()=>{});child.stdin.end(input);
 return promise;
}
const VolumeInfo=z.object({Name:z.string(),Driver:z.literal('local'),Options:z.record(z.string(),z.string()).nullable().optional(),Labels:z.record(z.string(),z.string()).nullable()});
export class NamedVolumeStore {
 /** Set by NamedVolumeStore.unavailable: the agent image is not used on this host and every volume operation is refused. */
 readonly unavailableReason:string|undefined;
 constructor(readonly helperImage:string,unavailableReason?:string){Image.parse(helperImage);this.unavailableReason=unavailableReason;}
 /** A store for hosts without the sandbox gateway: nothing touches Docker, every operation fails with runtime_unavailable. */
 static unavailable(reason:string):NamedVolumeStore{return new NamedVolumeStore('sha256:'+'0'.repeat(64),reason);}
 private assertAvailable():void{if(this.unavailableReason!==undefined)throw new AppError('runtime_unavailable',this.unavailableReason,503);}
 private labels(agentId:string,kind:'work'|'library'):Record<string,string>{return {'openshell.ai/sandbox-attachable':'true','openshell.ai/sandbox-attachable-workspace':'default','agent-os.agent-id':UUID.parse(agentId),'agent-os.kind':kind};}
 async assertOwned(agentId:string,kind:'work'|'library',name:string):Promise<void>{
  this.assertAvailable();
  const expected=kind==='work'?workVolumeName(agentId):libraryVolumeName(agentId);
  if(name!==expected)throw new AppError('runtime_identity_mismatch','Named volume does not belong to agent',409);
  const volumes=z.array(VolumeInfo).parse(JSON.parse(await dockerCommand(['volume','inspect',name])));
  const info=volumes[0];
  if(!info||info.Name!==name||Object.keys(info.Options??{}).length||Object.entries(this.labels(agentId,kind)).some(([k,v])=>info.Labels?.[k]!==v))throw new AppError('runtime_identity_mismatch','Unapproved or bind-backed Docker volume',409);
 }
 async ensure(agentId:string):Promise<{workVolume:string;libraryVolume:string}>{
  this.assertAvailable();
  for(const kind of ['work','library'] as const){
   const name=kind==='work'?workVolumeName(agentId):libraryVolumeName(agentId);
   // Docker volume create is idempotent but never alters existing volume labels/options.
   await dockerCommand(['volume','create','--driver','local',...Object.entries(this.labels(agentId,kind)).flatMap(([k,v])=>['--label',k+'='+v]),name]);
   await this.assertOwned(agentId,kind,name);
  }
  const name=workVolumeName(agentId);
  await dockerCommand(['run','--rm','--network','none','--read-only','--cap-drop','ALL','--cap-add','CHOWN','--cap-add','DAC_OVERRIDE','--security-opt','no-new-privileges','--user','0:0','--mount',`type=volume,source=${name},target=/work,volume-nocopy`,'--entrypoint','/usr/local/bin/node',this.helperImage,'-e',INIT_WORK]);
  return {workVolume:name,libraryVolume:libraryVolumeName(agentId)};
 }
 async appendSnapshot(agentId:string,snapshot:LibrarySnapshot):Promise<string>{
  this.assertAvailable();
  const parsed=Snapshot.parse(snapshot);const {profileHash,files}=parsed;
  if(new Set(files.map(file=>file.path)).size!==files.length||files.reduce((bytes,file)=>bytes+file.content.length,0)>120*1024*1024)throw new AppError('invalid_input','Library snapshot duplicates paths or exceeds 90 MiB');
  if(sha256(canonical(files.map(({path,sha256})=>({path,sha256}))))!==profileHash)throw new AppError('invalid_input','Library profile hash mismatch');
  for(const file of files)if(sha256(Buffer.from(file.content,'base64'))!==file.sha256)throw new AppError('invalid_input','Library file hash mismatch');
  await this.assertOwned(agentId,'library',libraryVolumeName(agentId));
  await dockerCommand(['run','--rm','-i','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user','0:0','--mount',`type=volume,source=${libraryVolumeName(agentId)},target=/library,volume-nocopy`,'--entrypoint','/usr/local/bin/node',this.helperImage,'-e',APPEND_SNAPSHOT],JSON.stringify(parsed));
  return '/sandbox/library/profiles/'+profileHash;
 }
 async inspectImage():Promise<{id:string;architecture:'arm64';user:string;workingDir:string;executables:Record<string,string>}>{
  this.assertAvailable();
  const data=z.array(z.object({Id:z.string(),Architecture:z.literal('arm64'),Os:z.literal('linux'),Config:z.object({User:z.string(),WorkingDir:z.string(),Volumes:z.record(z.string(),z.unknown()).nullable().optional()})})).parse(JSON.parse(await dockerCommand(['image','inspect',this.helperImage])))[0];
  if(!data||!['agent','agent:agent','1000','1000:1000'].includes(data.Config.User)||data.Config.WorkingDir!=='/sandbox'||Object.keys(data.Config.Volumes??{}).length)throw new AppError('runtime_qualification_failed','Agent image must be ARM64 Linux, agent UID1000, WORKDIR /sandbox, without declared volumes',503);
  const executables=z.record(z.string(),z.string()).parse(JSON.parse(await dockerCommand(['run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--entrypoint','/usr/local/bin/node',this.helperImage,'-e',INSPECT_EXECUTABLES])));
  return {id:data.Id,architecture:'arm64',user:data.Config.User,workingDir:data.Config.WorkingDir,executables};
 }
}
const SafePath=z.string().min(1).refine(path=>!path.includes('\\')&&!path.includes('\0')&&!path.startsWith('/')&&path.split('/').every(p=>p!=='.'&&p!=='..'&&p!==''));
const Snapshot=z.object({profileHash:z.string().regex(/^[a-f0-9]{64}$/),files:z.array(z.object({path:SafePath,sha256:z.string().regex(/^[a-f0-9]{64}$/),content:z.string()})).min(1).max(10000)}).strict();
export type LibrarySnapshot=z.infer<typeof Snapshot>;
/** exclude(path,entry) returns a reason to skip an entry (directories before descending, files before reading); excluded entries are reported, never read. */
export interface SnapshotCollection {exclude?:(path:string,entry:{directory:boolean;size:number})=>string|undefined;onExcluded?:(path:string,reason:string)=>void}
export async function collectLibrarySnapshot(root:string,options:SnapshotCollection={}):Promise<LibrarySnapshot>{
 const input=resolve(root);if((await lstat(input)).isSymbolicLink())throw new AppError('invalid_input','Library root symlinks are forbidden');
 const base=await realpath(input);if(base!==input)throw new AppError('invalid_input','Library root has symlink components');
 const files:LibrarySnapshot['files']=[];let encoded=0;
 async function walk(dir:string):Promise<void>{for(const name of (await readdir(dir)).sort()){
  const full=resolve(dir,name),stat=await lstat(full),path=relative(base,full).split(sep).join(posix.sep);
  const excluded=options.exclude?.(path,{directory:stat.isDirectory(),size:stat.size});if(excluded){options.onExcluded?.(path,excluded);continue;}
  if(stat.isSymbolicLink())throw new AppError('invalid_input','Library symlinks are forbidden: '+path);
  const checked=await realpath(full);if(checked!==full||!checked.startsWith(base+sep))throw new AppError('invalid_input','Library escaped source root');
  if(stat.isDirectory())await walk(full);else if(stat.isFile()){
   if(stat.size>8*1024*1024)throw new AppError('invalid_input','Library resource exceeds 8 MiB: '+path);
   if(files.length>=10000)throw new AppError('capacity_exceeded','Snapshot exceeds 10,000 files',413);
   const handle=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);
   let bytes:Buffer;
   try{
    const opened=await handle.stat();
    if(!opened.isFile()||opened.ino!==stat.ino||opened.dev!==stat.dev)throw new AppError('revision_conflict','Library changed while snapshotting',409);
    bytes=await handle.readFile();
    const after=await handle.stat();
    if(after.size!==opened.size||after.mtimeMs!==opened.mtimeMs||await realpath(full)!==full)throw new AppError('revision_conflict','Library changed while snapshotting',409);
   }finally{await handle.close();}
   const content=bytes.toString('base64');encoded+=content.length;
   if(encoded>120*1024*1024)throw new AppError('capacity_exceeded','Snapshot exceeds 120 MiB of base64-encoded content',413);
   files.push({path:SafePath.parse(path),sha256:sha256(bytes),content});
  }else throw new AppError('invalid_input','Library only accepts regular files: '+path);
 }}
 await walk(base);
 // Code-point order, independent of the host locale: the runner and helpers recompute this exact manifest hash.
 files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 if(new Set(files.map(f=>f.path)).size!==files.length)throw new AppError('invalid_input','Duplicate library paths');
 return Snapshot.parse({profileHash:sha256(canonical(files.map(({path,sha256})=>({path,sha256})))),files});
}
const INIT_WORK=String.raw`
const fs=require('node:fs');
for(const name of ['','state','memory','home']){
 const p='/work'+(name?'/'+name:'');
 let created=false;
 if(!fs.existsSync(p)){fs.mkdirSync(p,{mode:448});created=true}
 const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
 try{
  const stat=fs.fstatSync(fd);
  if(!stat.isDirectory())throw Error('unsafe work directory');
  if(stat.uid===1000&&stat.gid===1000){
   if((stat.mode&511)!==448)throw Error('existing agent directory must be owner-only; no automatic permission reset');
  }else if(stat.uid===0&&stat.gid===0&&(created||name==='')){
   fs.fchmodSync(fd,448);fs.fchownSync(fd,1000,1000);
  }else throw Error('unexpected work directory ownership');
 }finally{fs.closeSync(fd)}
}`;
// Existing profile directories are compared and never overwritten; atomic directory publication rejects nonempty winners.
const APPEND_SNAPSHOT=String.raw`
const fs=require('node:fs'),p=require('node:path'),crypto=require('node:crypto');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
function safeDir(dir){
 if(fs.existsSync(dir)){if(!fs.lstatSync(dir).isDirectory()||fs.lstatSync(dir).isSymbolicLink())throw Error('unsafe directory')}
 else{safeDir(p.dirname(dir));fs.mkdirSync(dir,{mode:493})}
}
function syncDir(dir){const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}}
let raw='';process.stdin.setEncoding('utf8');
process.stdin.on('data',s=>{raw+=s;if(raw.length>128*1024*1024)throw Error('snapshot too large')});
process.stdin.on('end',()=>{
 const s=JSON.parse(raw);
 if(hash(canonical(s.files.map(({path,sha256})=>({path,sha256}))))!==s.profileHash)throw Error('profile hash');
 safeDir('/library/profiles');const target='/library/profiles/'+s.profileHash;
 const verify=()=>{
  const stat=fs.lstatSync(target);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('unsafe snapshot');
  const expected=new Set(s.files.map(f=>f.path));
  if(expected.size!==s.files.length)throw Error('duplicate paths');
  const walk=dir=>{for(const n of fs.readdirSync(dir)){
   const full=p.join(dir,n),st=fs.lstatSync(full);if(st.isSymbolicLink())throw Error('symlink');
   if(st.isDirectory())walk(full);else if(!st.isFile()||!expected.delete(p.relative(target,full)))throw Error('unexpected file');
  }};
  walk(target);if(expected.size)throw Error('missing files');
  for(const f of s.files)if(hash(fs.readFileSync(p.join(target,f.path)))!==f.sha256)throw Error('existing snapshot differs');
 };
 if(fs.existsSync(target)){verify();return}
 const stage='/library/profiles/.stage-'+crypto.randomUUID();fs.mkdirSync(stage,{mode:493});
 try{
  const dirs=new Set([stage]);
  for(const f of s.files){
   if(p.isAbsolute(f.path)||f.path.split('/').some(x=>!x||x==='.'||x==='..')||f.path.includes('\\'))throw Error('path');
   const bytes=Buffer.from(f.content,'base64');if(hash(bytes)!==f.sha256)throw Error('file hash');
   const full=p.join(stage,f.path);safeDir(p.dirname(full));
   for(let dir=p.dirname(full);dir.startsWith(stage);dir=p.dirname(dir))dirs.add(dir);
   const fd=fs.openSync(full,'wx',292);try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  }
  for(const dir of [...dirs].sort((a,b)=>b.length-a.length))syncDir(dir);
  try{fs.renameSync(stage,target)}catch(e){if(!fs.existsSync(target))throw e;verify()}
  syncDir('/library/profiles');
 }finally{if(fs.existsSync(stage))fs.rmSync(stage,{recursive:true})}
});`;
const INSPECT_EXECUTABLES=String.raw`const fs=require('node:fs'),p=require('node:path');const out={node:fs.realpathSync(process.execPath)};for(const name of ['claude','codex']){let found;for(const dir of process.env.PATH.split(':')){const file=p.join(dir,name);try{fs.accessSync(file,fs.constants.X_OK);found=fs.realpathSync(file);break}catch{}}if(!found)throw Error(name+' missing');out[name]=found}console.log(JSON.stringify(out))`;
