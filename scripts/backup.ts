import {activeMaintenanceMarker,removeMaintenanceMarker,transientMaintenanceMarker} from '../apps/control/src/operator.ts';
import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {open,mkdir,mkdtemp,readdir,lstat,realpath,readFile,rename,rm,unlink,chmod,copyFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {join,resolve,relative,dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {Database,type Sql} from '@agent-os/db';
import {createSandboxRuntime,gatewayPaths,stopGateway,workVolumeName,libraryVolumeName} from '@agent-os/runtime';
import {DesktopRef,DesktopSpec,DesktopImageDigests,RestoredDesktopMarker,assertRestoredDesktopStopped,desktopVolumeNames,assertArchivedDesktopStopped} from '../packages/runtime/src/retired-desktop.ts';
import {loadConfig,defaultHome,PrivateStore,type AppConfig} from '../apps/control/src/config.ts';
import {checked,compose,composeEnvironment,configuredHostEnvironment,gatewayConfiguration,repoRoot,quiesceForShutdown,pauseSupervision,operator,inspectService,stopService,assertRetiredMediaStopped,up,controlDatabasePresent} from './services.ts';
import {hostEnvironment} from './doctor.ts';
import {releaseComputeReservation,mainSandboxRecord,type MainSandboxRecord} from '../apps/control/src/compute-budget.ts';
import {BackupMain,MAIN_TRANSIENT_PATHS,restoreMainRecord,sameJson} from './backup-main.ts';
import {BackupNativeRuntime,NativeRetiredState,NATIVE_TRANSIENT_PATHS,captureNativeRuntime,captureRetiredNativeStates,restoreNativeRuntime,validateNativeRuntimeArchive,restoreNativeJournals,withNativeBackupCustody,backupCustodyLock} from './backup-native.ts';
import {resolveSelectedNativeRuntime} from '../apps/control/src/main-gateway/native-selection.ts';
import type {NativeOpenClawRuntime} from '../apps/control/src/main-gateway/native-release.ts';
import {NativeDerivedSkill,nativeSkillIdentity} from '../apps/control/src/main-gateway/native-derived.ts';
import {writePrivate} from '../apps/control/src/main-gateway/private-state.ts';

export const DESKTOP_TRANSIENT_PATHS=['.config/chromium/Singleton*','.config/chromium/DevToolsActivePort','.Xauthority','.ICEauthority','.X[0-9]*-lock','.pulse','.pulse-cookie','.dbus/session-bus','.cache/sessions','.cache/ibus','.config/ibus/bus','.config/pulse/cookie','.config/pulse/*-runtime'] as const;
const ArchivePath=z.string().min(1).refine(value=>!value.startsWith('/')&&!value.includes('\\')&&!value.split('/').some(part=>!part||part==='.'||part==='..')&&!value.includes('\0'),'Unsafe backup relative path');
const Sha256=z.string().regex(/^[a-f0-9]{64}$/);
export const BackupDesktop=z.discriminatedUnion('state',[z.object({state:z.literal('unallocated')}).strict(),z.object({state:z.literal('stored'),id:z.uuid(),generation:z.number().int().min(1).max(2147483646),imageDigests:DesktopImageDigests,dataVolume:z.string().min(1),archive:ArchivePath,sha256:Sha256}).strict()]);
const AbsolutePath=z.string().refine(value=>value.startsWith('/')&&resolve(value)===value,'Backup source path must be canonical absolute');
const ImageIdentity=z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const CONTROL_DATABASE_ARCHIVE='databases/agent-os.db',MEM0_DATABASE_ARCHIVE='databases/mem0.dump';
/** Pre-SQLite backups (no `control_database`) carry `databases/agent_os.dump` from pg_dump; they parse for recognition but restore refuses them. */
const ControlDatabase=z.object({engine:z.literal('sqlite'),file:z.literal(CONTROL_DATABASE_ARCHIVE),sha256:Sha256,integrity:z.literal('ok'),migrations:z.array(z.string().regex(/^\d{4}_[a-z0-9_]+\.sql$/)).min(1)}).strict();
const ManifestFields={id:z.uuid(),created_at:z.string(),source_home:AbsolutePath,source_vault:AbsolutePath,image:ImageIdentity,postgres_image:ImageIdentity.optional(),mem0_image:ImageIdentity,control_database:ControlDatabase.optional(),mem0_database:z.enum(['stored','not_configured']).optional(),mem0_history:z.enum(['stored','not_configured']).optional(),main_workspace:z.literal('stored').optional(),native_state:z.literal('stored').optional(),native_runtime:BackupNativeRuntime.optional(),native_retired_states:z.array(NativeRetiredState).optional(),native_derived_skills:z.array(NativeDerivedSkill).optional(),native_transient_excluded:z.array(z.enum(NATIVE_TRANSIENT_PATHS)).optional(),unallocated_volumes:z.array(z.object({agent_id:z.uuid(),kind:z.enum(['work','library']),name:z.string()}).strict()).optional(),gateway_sqlite:z.array(ArchivePath),volumes:z.array(z.object({agent_id:z.uuid(),kind:z.enum(['work','library']),name:z.string(),file:ArchivePath}).strict()),files:z.record(ArchivePath,Sha256)};
const OperationalFields={desktop:BackupDesktop,voice_capture_stopped:z.boolean(),desktop_transient_excluded:z.array(z.enum(DESKTOP_TRANSIENT_PATHS)).refine(value=>JSON.stringify(value)===JSON.stringify(DESKTOP_TRANSIENT_PATHS),'Desktop transient exclusion contract changed')};
export const BackupManifest=z.discriminatedUnion('version',[z.object({...ManifestFields,version:z.literal(1)}).strict(),z.object({...ManifestFields,...OperationalFields,version:z.literal(2)}).strict(),z.object({...ManifestFields,...OperationalFields,version:z.literal(3),main:BackupMain}).strict()]).refine(value=>(value.main_workspace===undefined)===(value.native_state===undefined)&&(!(value.native_derived_skills||value.native_transient_excluded)||value.native_state==='stored'),'Native Main state and workspace must be declared together').refine(value=>value.version===1||!Object.keys(value.files).some(path=>/^private\/desktop-[a-f0-9-]{36}-[0-9]+\.json$/.test(path)||path==='private/restore-desktop.json'),'Desktop runtime credentials/stopped-proof files must not be archived').superRefine((value,ctx)=>{
 if(value.native_runtime&&value.native_state!=='stored')ctx.addIssue({code:'custom',message:'Selected native package requires active host Main state'});
 if(value.native_runtime?.source==='managed'&&value.files[value.native_runtime.archive]!==value.native_runtime.sha256)ctx.addIssue({code:'custom',message:'Selected native package archive is missing or has a different hash'});
 const retired=new Set((value.native_retired_states??[]).map(state=>state.archive));
 if(retired.size!==(value.native_retired_states??[]).length||Object.keys(value.files).some(path=>path.startsWith('retired-native/')&&!retired.has(path)))ctx.addIssue({code:'custom',message:'Retired native state archives require unique explicit identities'});
 for(const state of value.native_retired_states??[])if(value.files[state.archive]!==state.sha256)ctx.addIssue({code:'custom',message:'Retired native state archive hash is missing or inconsistent'});
 if(value.control_database){
  if(value.files[value.control_database.file]!==value.control_database.sha256||value.files['databases/agent_os.dump']!==undefined)ctx.addIssue({code:'custom',message:'SQLite Control database archive is missing, has a different hash, or is mixed with a PostgreSQL dump'});
  const mem0=value.mem0_database==='stored';if(value.mem0_database===undefined||mem0!==(value.postgres_image!==undefined)||mem0!==(value.files[MEM0_DATABASE_ARCHIVE]!==undefined))ctx.addIssue({code:'custom',message:'Mem0 PostgreSQL dump, image and declaration must agree'});
 }else if(value.postgres_image===undefined||value.mem0_database!==undefined)ctx.addIssue({code:'custom',message:'Legacy PostgreSQL-format backup requires its PostgreSQL image and no SQLite declarations'});
 if(value.version!==3)return;
 if(value.native_state||value.main_workspace||value.native_derived_skills||value.native_transient_excluded)ctx.addIssue({code:'custom',message:'Sandbox Main cannot declare host files as active native state'});
 for(const archive of [value.main.work,value.main.library,...value.main.image_archive?[value.main.image_archive]:[]])if(value.files[archive.archive]!==archive.sha256)ctx.addIssue({code:'custom',message:'Main archive is missing or has a different hash'});
 if((value.main.source.imageDigest!==value.image)!==Boolean(value.main.image_archive))ctx.addIssue({code:'custom',message:'Distinct Main image requires its exact image archive'});
 if(value.main.historical_host==='absent'&&Object.keys(value.files).some(path=>path.startsWith('historical-host/')))ctx.addIssue({code:'custom',message:'Historical host files must be explicitly declared'});
});
type Manifest=z.infer<typeof BackupManifest>;
/** Restore transaction only: relocates restored execution state to stopped/uncertain and closes admission. All-or-nothing with the caller's transaction. */
export async function restoreOperational(sql:Sql,manifest:Manifest):Promise<void>{
 const stored=manifest.version!==1&&manifest.desktop.state==='stored'?manifest.desktop:undefined,idle=manifest.version!==1&&manifest.voice_capture_stopped;
 const present=async(table:string)=>(await sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name=${table}`).length>0,desktops=await present('main_desktops'),voice=await present('voice_focus');
 if(manifest.version!==1&&(!desktops||!voice))throw new Error('Version2 operational state missing');
 if(manifest.version===3)await restoreMainRecord(sql,manifest.main,manifest.id);
 await restoreNativeJournals(sql,manifest.id);
 if(!idle){await sql`UPDATE settings SET value=${sql.json({backupId:manifest.id})},revision=revision+1 WHERE key='voice-restore-uncertain'`;await sql`INSERT INTO settings(key,value) SELECT 'voice-restore-uncertain',${sql.json({backupId:manifest.id})} WHERE NOT EXISTS(SELECT 1 FROM settings WHERE key='voice-restore-uncertain')`;}
 if(desktops){
  const rows=await sql`SELECT id,generation,observed,runtime_ref,spec FROM main_desktops`;
  if(stored){
   const row=rows.length===1?rows[0]!:undefined,ref=row?.runtime_ref as {dataVolume?:unknown}|null|undefined;
   if(!row||row.id!==stored.id||Number(row.generation)!==stored.generation||row.observed!=='stopped'||!(ref===null||ref?.dataVolume===stored.dataVolume)||!sameJson(row.spec,{id:stored.id,generation:stored.generation,imageDigests:stored.imageDigests}))throw new Error('Desktop manifest/database identity mismatch');
   await sql`UPDATE main_desktops SET generation=${stored.generation+1},spec=${sql.json({id:stored.id,generation:stored.generation+1,imageDigests:stored.imageDigests})}`;
  }else if(rows.some(row=>Number(row.generation)!==0||row.runtime_ref!==null))throw new Error('Desktop files absent from manifest');
  await sql`UPDATE main_desktops SET desired='stopped',observed=CASE WHEN generation=0 THEN 'unallocated' ELSE 'stopped' END,runtime_ref=NULL,control_epoch=control_epoch+1,mode='paused',controller_client_id=NULL,native_session_key=NULL,native_session_id=NULL,native_execution_run_id=NULL,automation_grant=NULL,last_error=NULL,updated_at=now()`;
  await sql`UPDATE desktop_operations SET state='uncertain',error=${sql.json({code:'restored_execution',message:'Original desktop input effect is not replayed'})},completed_at=COALESCE(completed_at,now()),updated_at=now() WHERE state='running'`;
 }
 if(voice){
  await sql`UPDATE voice_focus SET state=CASE WHEN ${idle} AND state='idle' AND capture_obligation IS NULL THEN 'idle' ELSE 'uncertain' END,epoch=epoch+1,lease_id=NULL,client_id=NULL,device_id=NULL,auth_session_id=NULL,boot_id=NULL,expires_at=NULL,pending_client_id=NULL,updated_at=now()`;
  await sql`UPDATE voice_devices SET revoked_at=COALESCE(revoked_at,now()),updated_at=now()`;
  await sql`UPDATE voice_settings SET selected_device_id=NULL,revision=revision+1,updated_at=now()`;
  await sql`DELETE FROM voice_pairings`;
  await sql`UPDATE voice_turns SET state='uncertain',updated_at=now() WHERE state IN ('transcribing','submitting')`;
 }
 if(await present('compute_reservations'))await sql`UPDATE compute_reservations SET state='released',released_at=now(),updated_at=now() WHERE state='held' AND ((resource_kind='desktop' AND EXISTS(SELECT 1 FROM main_desktops d WHERE d.id=resource_id AND d.desired='stopped' AND d.runtime_ref IS NULL)) OR (resource_kind='sandbox' AND EXISTS(SELECT 1 FROM sandboxes s WHERE s.id=resource_id AND s.generation=compute_reservations.generation AND s.observed_state IN ('stopped','deleted'))))`;
 await sql`DELETE FROM settings WHERE key='compute-capacity'`;
 await sql`UPDATE settings SET value=${sql.json({accepting:false})},revision=revision+1 WHERE key='admission'`;
 await sql`INSERT INTO settings(key,value) SELECT 'admission',${sql.json({accepting:false})} WHERE NOT EXISTS(SELECT 1 FROM settings WHERE key='admission')`;
}
async function assertPath(path:string,directory:boolean){const value=resolve(path),info=await lstat(value);if(info.isSymbolicLink()||(directory?!info.isDirectory():!info.isFile()))throw new Error('Backup paths must be regular files/directories: '+value);if(await realpath(value)!==value)throw new Error('Symlink components are forbidden: '+value);return value;}
/** VACUUM INTO writes a consistent compacted copy through a read-only connection; the source database is never modified and an existing target is refused by SQLite. */
export async function snapshotControlDatabase(source:string,file:string){
 await assertPath(source,false);const reader=new DatabaseSync(source,{readOnly:true});
 try{reader.exec("VACUUM INTO '"+file.replaceAll("'","''")+"'");}finally{reader.close();}
 await chmod(file,0o600);return verifyControlDatabase(file);
}
export function verifyControlDatabase(file:string){
 const db=new DatabaseSync(file,{readOnly:true});
 try{
  const integrity=db.prepare('PRAGMA integrity_check').all().map(row=>row.integrity_check);if(integrity.length!==1||integrity[0]!=='ok')throw new Error('Control database integrity check failed: '+file);
  const violations=db.prepare('PRAGMA foreign_key_check').all().length;if(violations)throw new Error('Control database has '+violations+' foreign-key violations: '+file);
  return {integrity:'ok' as const,migrations:db.prepare('SELECT name FROM aos_migrations ORDER BY name').all().map(row=>String(row.name))};
 }finally{db.close();}
}
/** A fresh host-connector installation has no private managed-agent state to archive. */
export async function retainedNativeHostState(home:string,privateDir:string):Promise<boolean>{
 const paths=[join(privateDir,'main-openclaw'),join(home,'main-workspace')],present:boolean[]=[];
 for(const path of paths){try{await assertPath(path,true);present.push(true);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;present.push(false);}}
 if(present[0]!==present[1])throw new Error('Retired native state/workspace is incomplete; refusing to silently omit historical data');
 if(present[0])await assertPath(join(paths[0]!,'openclaw.json'),false);
 return present[0]!;
}
/** Optional trees (absent on installs that never used the feature) are skipped; a present tree is copied under the same strict rules, symlinks included. */
export async function copyTreeIfPresent(source:string,target:string){
 if(await lstat(source).then(()=>true,error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}))await copyTree(source,target);
}
/** Owner-only copy (files 0600, or 0700 when executable; folders 0700) that refuses symlinks and special files; also used by `agentos switch-install --export`. */
export async function copyTree(source:string,target:string,omit=new Set<string>(),initialize?:(target:string)=>Promise<void>){
 await assertPath(source,true);await mkdir(target,{mode:0o700});await initialize?.(target);
 for(const name of await readdir(source)){
  const path=join(source,name);if(omit.has(path))continue;const info=await lstat(path);if(info.isSymbolicLink())throw new Error('Symlink backup is unsupported: '+path+'. No data was skipped; use a regular-file workspace or an explicitly reviewed symlink-aware backup procedure.');
  if(info.isDirectory()){await copyTree(path,join(target,name),omit);continue;}
  if(!info.isFile())throw new Error('Special file rejected: '+path);
  const input=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const before=await input.stat();if(!before.isFile()||before.ino!==info.ino||before.dev!==info.dev)throw new Error('Backup source changed: '+path);
   const output=await open(join(target,name),'wx',info.mode&0o111?0o700:0o600);
   try{for await(const chunk of input.createReadStream({autoClose:false}))await output.writeFile(chunk);await output.sync();}finally{await output.close();}
   const after=await input.stat();if(after.mtimeMs!==before.mtimeMs||after.size!==before.size||await realpath(path)!==path)throw new Error('Backup source changed while copying: '+path);
  }finally{await input.close();}
 }
}
async function hashTree(root:string):Promise<Record<string,string>>{const files:Record<string,string>={};async function walk(path:string){for(const name of await readdir(path)){const full=join(path,name),info=await lstat(full);if(info.isSymbolicLink())throw new Error('Symlink rejected');if(info.isDirectory())await walk(full);else if(info.isFile()){const hash=createHash('sha256'),file=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);try{for await(const chunk of file.createReadStream({autoClose:false}))hash.update(chunk);}finally{await file.close();}files[relative(root,full)]=hash.digest('hex');}else throw new Error('Special file rejected');}}await walk(root);return files;}
export async function copyNativeMainState(source:string,target:string,runtime?:NativeOpenClawRuntime):Promise<z.infer<typeof NativeDerivedSkill>[]>{
 const omit=new Set<string>([join(source,'host-lifecycle.json'),...NATIVE_TRANSIENT_PATHS.map(path=>join(source,path))]),links:z.infer<typeof NativeDerivedSkill>[]=[];const directory=join(source,'plugin-skills');let names:string[]=[];
 // Main owns TMPDIR. Pinned Codex 0.166.0 arg0/src/lib.rs creates/cleans only the OS-specific arg0 TempDir aliases; auth.json and other Codex state remain durable.
 for(const path of NATIVE_TRANSIENT_PATHS)try{await assertPath(join(source,path),true);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 try{await assertPath(directory,true);names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 // Upstream's backup contract excludes this generated exposure and rebuilds it via `openclaw skills list` or an agent session.
 for(const name of names){const path=join(directory,name),info=await lstat(path);if(!info.isSymbolicLink())continue;const managed=await nativeSkillIdentity(name,runtime);if(await realpath(path)!==managed.target)throw new Error('Native generated skill link points outside its selected package: '+path);omit.add(path);links.push(managed.identity);}
 await copyTree(source,target,omit);return links;
}
async function pipeFile(program:string,args:string[],path:string,direction:'in'|'out',env:NodeJS.ProcessEnv){
 if(direction==='in')await assertPath(path,false);
 const file=await open(path,direction==='out'?'wx':constants.O_RDONLY|constants.O_NOFOLLOW,0o600);
 try{const before=await file.stat();if(!before.isFile()||before.nlink!==1)throw new Error('Backup stream requires an unlinked regular file identity');
  const child=spawn(program,args,{env,cwd:repoRoot,shell:false,stdio:[direction==='in'?file.fd:'ignore',direction==='out'?file.fd:'ignore','pipe']}),done=Promise.withResolvers<void>();child.stderr?.resume();child.once('error',done.reject);child.once('close',code=>code===0?done.resolve():done.reject(new Error(program+' backup stream failed (exit '+code+'); output withheld')));
  const timer=setTimeout(()=>child.kill('SIGTERM'),600000);
  try{await done.promise;if(direction==='out')await file.sync();else{const after=await file.stat();if(after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeMs!==before.mtimeMs||await realpath(path)!==path)throw new Error('Backup source changed during restore');}}finally{clearTimeout(timer);}
 }finally{await file.close();}
}
export const volumeArchiveProgram=String.raw`import os,sys,tarfile,stat,posixpath,fnmatch,json
mode=sys.argv[1]
root=os.path.abspath(sys.argv[2]) if len(sys.argv)>2 else '/volume'
desktop_excluded=json.loads(${JSON.stringify(JSON.stringify(DESKTOP_TRANSIENT_PATHS))})
main_excluded=json.loads(${JSON.stringify(JSON.stringify(MAIN_TRANSIENT_PATHS))})
def excluded(name):
 parts=posixpath.normpath(name).split('/')
 return any(fnmatch.fnmatchcase('/'.join(parts[:end]),pattern) for end in range(1,len(parts)+1) for pattern in desktop_excluded)
def main_transient(name):
 return any(posixpath.normpath(name)==path or posixpath.normpath(name).startswith(path+'/') for path in main_excluded)
def archive_filter(member):
 name=member.name.removeprefix('./')
 if mode=='save-desktop' and excluded(name) or mode=='save-main' and main_transient(name): return None
 if not (member.isfile() or member.isdir() or member.issym() or member.islnk()): raise RuntimeError('special volume entry rejected')
 return member
if mode in ('save','save-desktop','save-main'):
 for base,dirs,files in os.walk(root,followlinks=False):
  dirs[:]=[name for name in dirs if not(mode=='save-desktop' and excluded(os.path.relpath(os.path.join(base,name),root)) or mode=='save-main' and main_transient(os.path.relpath(os.path.join(base,name),root)))]
  for name in dirs+files:
   relative=os.path.relpath(os.path.join(base,name),root)
   if mode=='save-desktop' and excluded(relative) or mode=='save-main' and main_transient(relative): continue
   info=os.lstat(os.path.join(base,name))
   if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode)): raise RuntimeError('special volume entry rejected')
 with tarfile.open(fileobj=sys.stdout.buffer,mode='w|',dereference=False) as archive: archive.add(root,arcname='.',recursive=True,filter=archive_filter)
else:
 if os.listdir(root): raise RuntimeError('restore volume must be empty')
 links=[]
 directories=[]
 def attributes(member,path):
  if os.geteuid()==0: os.chown(path,member.uid,member.gid)
  os.chmod(path,member.mode & 0o7777)
  os.utime(path,(member.mtime,member.mtime),follow_symlinks=False)
 seen=set()
 def safe(name):
  if name.startswith('/') or '..' in name.split('/') or '\x00' in name: raise RuntimeError('unsafe archive path')
  return posixpath.normpath(name)
 with tarfile.open(fileobj=sys.stdin.buffer,mode='r|') as archive:
  for member in archive:
   name=safe(member.name)
   if mode=='load-desktop' and excluded(name): raise RuntimeError('desktop process-ephemeral archive member rejected')
   if mode=='load-main' and main_transient(name): raise RuntimeError('Main process-ephemeral archive member rejected')
   if name in seen: raise RuntimeError('duplicate archive member')
   seen.add(name)
   if member.issym() or member.islnk(): links.append((member,name)); continue
   if not (member.isfile() or member.isdir()): raise RuntimeError('unsafe archive member')
   archive.extract(member,root,numeric_owner=True,set_attrs=False)
   path=os.path.join(root,name)
   if member.isdir(): directories.append((member,path))
   else: attributes(member,path)
 # Materialize links only after regular files/directories: no extracted path can traverse one.
 for member,name in links:
  path=os.path.join(root,name)
  parent=os.path.dirname(path)
  if os.path.realpath(parent)!=parent or not parent.startswith(root+'/') and parent!=root: raise RuntimeError('link parent escape')
  if member.issym():
   os.symlink(member.linkname,path)
   if os.geteuid()==0: os.chown(path,member.uid,member.gid,follow_symlinks=False)
  else:
   target=os.path.join(root,safe(member.linkname))
   if os.path.realpath(target)!=target or not os.path.isfile(target): raise RuntimeError('hardlink escape')
   os.link(target,path,follow_symlinks=False)
 for member,path in sorted(directories,key=lambda item:item[1].count('/'),reverse=True): attributes(member,path)
`;
// A pruned image (e.g. `docker image prune -a` while no container used it) used to surface only as "docker failed (exit 1)"; name it and the fix.
async function imageId(tag:string,env:NodeJS.ProcessEnv){let text:string;try{text=await checked('docker',['image','inspect',tag],{env});}catch(error){const listed=await checked('docker',['image','ls','-q',tag],{env}).catch(()=>null);if(listed!==null&&!listed.trim())throw new Error('Docker image '+tag+' is missing (it may have been pruned); rebuild it with `pnpm images:build`, then retry the backup or upgrade');throw error;}
 const raw=JSON.parse(text) as {Id:string;Architecture:string;Os:string}[];if(raw.length!==1||raw[0]!.Architecture!=='arm64'||raw[0]!.Os!=='linux')throw new Error('Backup helper image must be Linux ARM64');return raw[0]!.Id;}
export async function saveVolume(name:string,file:string,image:string,env:NodeJS.ProcessEnv,kind:'sandbox'|'desktop'|'main'='sandbox'){await pipeFile('docker',['run','--rm','--network','none','--read-only','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--user','0:0','--mount','type=volume,source='+name+',target=/volume,readonly,volume-nocopy','--entrypoint','python3',image,'-c',volumeArchiveProgram,kind==='sandbox'?'save':'save-'+kind],file,'out',env);}
async function volumeInfo(name:string,env:NodeJS.ProcessEnv){const parsed=JSON.parse(await checked('docker',['volume','inspect',name],{env})) as {Name:string;Driver:string;Options:Record<string,string>|null;Labels:Record<string,string>}[];if(parsed.length!==1||parsed[0]!.Name!==name||parsed[0]!.Driver!=='local'||Object.keys(parsed[0]!.Options??{}).length)throw new Error('Volume is not a local owned volume');return parsed[0]!;}
export async function loadVolume(name:string,file:string,image:string,env:NodeJS.ProcessEnv,kind:'sandbox'|'desktop'|'main'='sandbox'){await pipeFile('docker',['run','--rm','-i','--network','none','--read-only','--cap-drop','ALL','--cap-add','CHOWN','--cap-add','DAC_OVERRIDE','--cap-add','FOWNER','--user','0:0','--mount','type=volume,source='+name+',target=/volume,volume-nocopy','--entrypoint','python3',image,'-c',volumeArchiveProgram,kind==='sandbox'?'load':'load-'+kind],file,'in',env);}
async function listGatewaySqlite(root:string):Promise<string[]>{const result:string[]=[];async function walk(path:string){for(const name of await readdir(path)){const full=join(path,name),info=await lstat(full);if(info.isSymbolicLink())throw new Error('Gateway state symlink rejected');if(info.isDirectory())await walk(full);else if(info.isFile()&&info.size>=16){const file=await open(full,'r');const bytes=Buffer.alloc(16);try{await file.read(bytes,0,16,0);}finally{await file.close();}if(bytes.toString()==='SQLite format 3\0')result.push(full);}}}await walk(root);return result;}
export async function retainedBackupSandboxes(db:Database){
 // AgentService persists sandbox-spec before runtime.create and retains it through deletion. Terminal deletion alone is not allocation evidence.
 return db.sql`SELECT a.id,a.sandbox_id,s.name,s.upstream_id,s.generation,s.observed_state,(s.upstream_id IS NULL AND ((s.desired_state='stopped' AND s.observed_state IN ('pending','stopped')) OR (s.desired_state='deleted' AND s.observed_state='deleted')) AND a.active_run_id IS NULL AND NOT EXISTS(SELECT 1 FROM settings WHERE key='sandbox-spec:'||s.id::text) AND NOT EXISTS(SELECT 1 FROM runs WHERE agent_id=a.id)) AS never_started FROM agents a JOIN workspaces w ON w.agent_id=a.id LEFT JOIN sandboxes s ON s.id=a.sandbox_id WHERE w.state='retained'`;
}
async function assertMainContainersStopped(main:MainSandboxRecord,env:NodeJS.ProcessEnv,restoring=false){
 const ids=(await checked('docker',['ps','-a','--no-trunc','-q'],{env})).trim().split('\n').filter(Boolean);if(!ids.length)return;
 const containers=z.array(z.object({Id:z.string(),Image:z.string(),State:z.object({Running:z.boolean()}),Config:z.object({Labels:z.record(z.string(),z.string()).nullable()}),HostConfig:z.object({Memory:z.number()}),Mounts:z.array(z.object({Type:z.string(),Name:z.string().optional(),Destination:z.string()}))})).parse(JSON.parse(await checked('docker',['inspect',...ids],{env})));
 for(const container of containers){
  const labels=container.Config.Labels??{},identity=main.ref&&(labels['openshell.ai/sandbox-id']===main.ref.id||labels['openshell.ai/sandbox-name']===main.ref.name),mount=container.Mounts.some(value=>value.Type==='volume'&&[workVolumeName(main.mainId),libraryVolumeName(main.mainId)].includes(value.Name??''));
  if(!identity&&!mount)continue;
  if(restoring)throw new Error('Source Main physical identity is present on the restore engine; use an independent engine');
  if(!main.ref||!identity||labels['openshell.ai/managed-by']!=='openshell'||labels['openshell.ai/sandbox-id']!==main.ref.id||labels['openshell.ai/sandbox-name']!==main.ref.name||labels['openshell.ai/isolation-role']!=='sandbox'||container.Image!==main.imageDigest||container.HostConfig.Memory!==main.memoryMiB*1048576||container.State.Running||!container.Mounts.some(value=>value.Name===workVolumeName(main.mainId)&&value.Destination==='/sandbox/work')||!container.Mounts.some(value=>value.Name===libraryVolumeName(main.mainId)&&value.Destination==='/sandbox/library'))throw new Error('Main physical stop/image/volume identity mismatch');
 }
}
/** Never emit a partial backup that omits native disks or Linux rootfs/home storage. */
export async function assertBackupComputerStorageAbsent(db:Database,home:string){
 const [stored]=await db.sql`SELECT EXISTS(SELECT 1 FROM vz_golden_images) OR EXISTS(SELECT 1 FROM vz_sandboxes) AS present`;
 if(stored?.present)throw new Error('Portable backup refuses registered VZ images or sandboxes: native disk and guest-identity archival is not included in this backup format. Preserve the complete cold AgentOS home separately.');
 const [linux]=await db.sql`SELECT EXISTS(SELECT 1 FROM linux_computers) AS present`;
 if(linux?.present)throw new Error('Portable backup refuses registered Linux computers: container rootfs and dedicated home volumes are not included in this format. Preserve their complete cold Docker storage separately; no computer data was skipped.');
 for(const kind of ['golden','instances']){let entries:string[];try{entries=await readdir(join(home,'vz',kind));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}if(entries.length)throw new Error('Portable backup refuses unarchived VZ storage, including orphaned bundles; no VM data was skipped');}
}
export async function createBackup(config:AppConfig,destination:string,stopActive=false){
 const dockerEnv=configuredHostEnvironment(config);
 const target=resolve(destination);if(target.startsWith(config.home+'/')||target===config.home||target.startsWith(config.vault+'/')||target===config.vault)throw new Error('Backup destination must be outside home and vault');
 await assertPath(dirname(target),true);await mkdir(target,{mode:0o700});await assertPath(target,true);
 if(!await inspectService(config,'control'))throw new Error('Start control before backup so all writers can be explicitly quiesced');
 const retainedHost=await retainedNativeHostState(config.home,config.privateDir);
 const store=new PrivateStore(config.privateDir),previousPause=await activeMaintenanceMarker(store),previousStatus=await operator(config);const resumeAfter=previousStatus.accepting&&previousPause===undefined;const lease=await transientMaintenanceMarker('backup');let stopped=false,shutdownStarted=false,pauseStarted=false;
 try{
  if(!await controlDatabasePresent(config))throw new Error('Control database is absent; nothing consistent can be backed up');
  const custody=new Database(config.databasePath);
  let {image,mem0Image,agentVolumes,unallocatedVolumes,desktop,main,runtime,voiceCaptureStopped}=await (async()=>{try{return await withNativeBackupCustody(custody,config.mainExecution,async()=>{
  await assertBackupComputerStorageAbsent(custody,config.home);
  pauseStarted=true;await pauseSupervision(config,previousPause??lease);await quiesceForShutdown(config,stopActive);await assertRetiredMediaStopped(config);const voiceCaptureStopped=true;
  const image=await imageId('agent-os-agent:0.1.0',dockerEnv),mem0Image=await imageId('agent-os-mem0:0.1.0',dockerEnv),agentVolumes:Manifest['volumes']=[],unallocatedVolumes:NonNullable<Manifest['unallocated_volumes']>=[];
  let desktop:{state:'unallocated'}|Omit<Extract<z.infer<typeof BackupDesktop>,{state:'stored'}>,'sha256'>={state:'unallocated'};
  let main:MainSandboxRecord|undefined;
  const paths=gatewayPaths(gatewayConfiguration(config)),runtime=await createSandboxRuntime({gateway:config.gatewayUrl,tlsDir:paths.tlsDir});
  const db=new Database(config.databasePath);
  try{
   const pending=await db.sql`SELECT id FROM host_operations WHERE state IN ('pending','running','cancelling','interrupted','uncertain') OR uncertain_effects=true LIMIT 1`;if(pending.length)throw new Error('Host operation is active or uncertain; reconcile it before backup');
   const voice=await db.sql`SELECT state,capture_obligation FROM voice_focus WHERE singleton`;if(voice.length!==1||voice[0]!.capture_obligation!==null||voice[0]!.state!=='idle')throw new Error('Microphone physical-stop evidence is unavailable; backup refused');
   const desktops=await db.sql`SELECT id,generation,runtime_ref,spec,observed FROM main_desktops`;if(desktops.length>1)throw new Error('Unexpected desktop inventory');
   for(const row of desktops){
    if(Number(row.generation)===0&&!row.runtime_ref)continue;
    const spec=DesktopSpec.parse(row.spec);if(spec.id!==row.id||spec.generation!==Number(row.generation)||row.observed!=='stopped')throw new Error('Desktop archive ownership/stop mismatch');
    let dataVolume:string;
    if(row.runtime_ref){const ref=DesktopRef.parse(row.runtime_ref);if(ref.id!==spec.id||ref.generation!==spec.generation)throw new Error('Desktop archive reference mismatch');await assertArchivedDesktopStopped(config,ref);dataVolume=ref.dataVolume;}
    else dataVolume=(await assertRestoredDesktopStopped(config,spec)).dataVolume;
    const info=await volumeInfo(dataVolume,dockerEnv),hash=createHash('sha256').update(config.home).digest('hex').slice(0,8);if(info.Labels?.['ai.agent-os.desktop-id']!==spec.id||info.Labels?.['ai.agent-os.home-hash']!==hash||info.Labels?.['ai.agent-os.role']!=='data'||info.Labels?.['ai.agent-os.generation']!=='persistent')throw new Error('Desktop data volume ownership mismatch');
    desktop={state:'stored',...spec,dataVolume,archive:'volumes/desktop-'+spec.id+'.tar'};
   }
   const artifacts=await db.sql`SELECT id FROM artifacts WHERE state='pending' LIMIT 1`;if(artifacts.length)throw new Error('Artifact transfer is incomplete; finish durable storage before backup');
   const rows=await retainedBackupSandboxes(db);
   const existingVolumes=new Set((await checked('docker',['volume','ls','--format','{{.Name}}'],{env:dockerEnv})).trim().split('\n').filter(Boolean));
   if(config.mainExecution==='sandbox'){main=await db.tx(sql=>mainSandboxRecord(sql));if(main){const [identity]=await db.sql`SELECT id FROM main_agents WHERE singleton`;if(identity?.id!==main.mainId)throw new Error('Retired allocation identity mismatch');}}
   for(const row of rows){
    if(!row.upstream_id&&!row.never_started)throw new Error('Sandbox allocation identity is unresolved; reconcile it before backup');
    if(row.upstream_id&&row.observed_state!=='deleted'){const ref={agentId:String(row.id),id:String(row.upstream_id),name:String(row.name),generation:Number(row.generation),workspace:'default' as const};await runtime.stop(ref);const actual=await runtime.inspect(ref);if(actual.state!=='stopped'&&actual.state!=='deleted')throw new Error('Sandbox backup physical stop is unconfirmed');await db.tx(async sql=>{await releaseComputeReservation(sql,{resourceKind:'sandbox',resourceId:String(row.sandbox_id),generation:Number(row.generation)},actual.state as 'stopped'|'deleted');await sql`UPDATE sandboxes SET observed_state=${actual.state} WHERE id=${row.sandbox_id}`;await sql`UPDATE terminals SET state='lost',closed_at=COALESCE(closed_at,now()) WHERE sandbox_id=${row.sandbox_id} AND state IN ('opening','open')`;});}
    for(const kind of ['work','library'] as const){const name=kind==='work'?workVolumeName(String(row.id)):libraryVolumeName(String(row.id));if(row.never_started&&!existingVolumes.has(name)){unallocatedVolumes.push({agent_id:String(row.id),kind,name});continue;}const info=await volumeInfo(name,dockerEnv);if(info.Labels?.['openshell.ai/sandbox-attachable']!=='true'||info.Labels?.['openshell.ai/sandbox-attachable-workspace']!=='default'||info.Labels?.['agent-os.agent-id']!==String(row.id)||info.Labels?.['agent-os.kind']!==kind)throw new Error('Unapproved agent volume');agentVolumes.push({agent_id:String(row.id),kind,name,file:'volumes/'+name+'.tar'});}
   }
  }finally{await db.close();}
  shutdownStarted=true;await stopService(config,'control');stopped=true;
  return {image,mem0Image,agentVolumes,unallocatedVolumes,desktop,main,runtime,voiceCaptureStopped};
  });}finally{await custody.close();}})();
  if(main){
   const cold=new Database(config.databasePath);try{const current=await cold.tx(sql=>mainSandboxRecord(sql));if(!current||current.mainId!==main.mainId||current.generation!==main.generation||current.imageDigest!==main.imageDigest||current.cpu!==main.cpu||current.memoryMiB!==main.memoryMiB||current.ref?.id!==main.ref?.id||current.desired!=='stopped')throw new Error('Main identity changed before joined backup stop');main=current;}finally{await cold.close();}
   const ref=main.ref??await runtime.lookup(main.mainId,main.generation);if(ref){if(ref.agentId!==main.mainId||ref.generation!==main.generation)throw new Error('Main runtime identity mismatch');const state=(await runtime.inspect(ref)).state;if(state!=='stopped'&&state!=='deleted')throw new Error('Main backup physical stop is unconfirmed');}
   await assertMainContainersStopped(main,dockerEnv);if(await imageId(main.imageDigest,dockerEnv)!==main.imageDigest)throw new Error('Main image mismatch');
   for(const kind of ['work','library'] as const){const name=kind==='work'?workVolumeName(main.mainId):libraryVolumeName(main.mainId),info=await volumeInfo(name,dockerEnv);if(info.Labels?.['openshell.ai/sandbox-attachable']!=='true'||info.Labels?.['openshell.ai/sandbox-attachable-workspace']!=='default'||info.Labels?.['agent-os.agent-id']!==main.mainId||info.Labels?.['agent-os.kind']!==kind)throw new Error('Main volume ownership mismatch');}
   if(main.ref){const receipt=await checked('docker',['run','--rm','--network','none','--read-only','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--user','0:0','--mount','type=volume,source='+workVolumeName(main.mainId)+',target=/work,readonly,volume-nocopy','--entrypoint','/usr/local/bin/node',image,'-e',"const fs=require('node:fs');const value=JSON.parse(fs.readFileSync('/work/state/main/exit.json','utf8'));if(value.requested!==true||(value.launched!==false&&!(value.launched===true&&value.code===0&&value.signal===null&&value.forced===false)))process.exit(2);process.stdout.write('clean');"],{env:dockerEnv});if(receipt!=='clean')throw new Error('Main native joined-stop receipt is unavailable');}
  }
  await stopService(config,'host-bridge');await compose(config,['--profile','memory','stop','mem0']);await stopGateway(gatewayConfiguration(config));
  // Joined Control/native/container shutdown precedes all cold native/volume copies.
  await mkdir(join(target,'databases'),{mode:0o700});const controlDatabase=await snapshotControlDatabase(config.databasePath,join(target,CONTROL_DATABASE_ARCHIVE));
  // Mem0 keeps its own PostgreSQL (memory profile only). Dump it whenever that service runs; a configured Mem0 without it would be an incomplete backup.
  let pgImage:string|undefined,mem0Database:'stored'|'not_configured'='not_configured';const pgContainer=(await compose(config,['--profile','memory','ps','-q','postgres'])).trim();
  if(pgContainer){
   const containers=JSON.parse(await checked('docker',['inspect',pgContainer],{env:dockerEnv})) as {Image:string;Config:{Labels:Record<string,string>}}[];
   if(containers.length!==1||containers[0]!.Config.Labels['com.docker.compose.project']!=='agent-os')throw new Error('Unexpected PostgreSQL ownership');pgImage=containers[0]!.Image;
   await pipeFile('docker',['compose','-p','agent-os','-f',join(repoRoot,'infra/compose.yaml'),'--profile','memory','exec','-T','postgres','pg_dump','-U','agent_os','-d','mem0','-Fc'],join(target,MEM0_DATABASE_ARCHIVE),'out',await composeEnvironment(config));mem0Database='stored';
  }else if(await store.get('mem0-api-key'))throw new Error('Mem0 is configured but its PostgreSQL service is not running; refusing a backup without the mem0 database');
  await mkdir(join(target,'volumes'),{mode:0o700});for(const volume of agentVolumes)await saveVolume(volume.name,join(target,volume.file),image,dockerEnv);
  if(desktop.state==='stored')await saveVolume(desktop.dataVolume,join(target,desktop.archive),image,dockerEnv,'desktop');
  if(main){
   for(const kind of ['work','library'] as const)await saveVolume(kind==='work'?workVolumeName(main.mainId):libraryVolumeName(main.mainId),join(target,'volumes','main-'+kind+'-'+main.mainId+'.tar'),image,dockerEnv,kind==='work'?'main':'sandbox');
   if(main.imageDigest!==image){await mkdir(join(target,'images'),{mode:0o700});await pipeFile('docker',['image','save',main.imageDigest],join(target,'images/main.tar'),'out',dockerEnv);}
  }
  const env=await composeEnvironment(config),history=env.AGENT_OS_MEM0_HISTORY_VOLUME??'agent-os_mem0_history';const existing=(await checked('docker',['volume','ls','--format','{{.Name}}'],{env:dockerEnv})).trim().split('\n');let mem0History:'stored'|'not_configured'='not_configured';
  if(existing.includes(history)){
   const info=await volumeInfo(history,dockerEnv);if(info.Labels?.['ai.agent-os.role']!=='mem0-history')throw new Error('Unexpected Mem0 history ownership');
   const args=['run','--rm','--network','none','--read-only','--cap-drop','ALL','--user','10001:10001','--mount','type=volume,source='+history+',target=/history,readonly,volume-nocopy','--tmpfs','/tmp:rw,nosuid,nodev','--entrypoint','python',mem0Image];
   const present=(await checked('docker',[...args,'-c',"import os,stat; p='/history/history.db'; assert not os.path.islink(p); print('present' if os.path.exists(p) and stat.S_ISREG(os.stat(p).st_mode) else 'absent')"],{env:dockerEnv})).trim();
   if(present==='present'){await pipeFile('docker',[...args,'-c',"import sqlite3,sys; s=sqlite3.connect('file:/history/history.db?mode=ro',uri=True); d=sqlite3.connect('/tmp/history.db'); s.backup(d); assert d.execute('pragma integrity_check').fetchone()[0]=='ok'; d.close(); s.close(); sys.stdout.buffer.write(open('/tmp/history.db','rb').read())"],join(target,'databases/history.db'),'out',dockerEnv);mem0History='stored';}
  }
  if(mem0History!=='stored'&&await store.get('mem0-api-key'))throw new Error('Initialized Mem0 history is missing; refusing an incomplete backup');
  // The live Control database (and its WAL/lease files) is archived only as the verified VACUUM INTO snapshot under databases/.
  const gateway=gatewayPaths(gatewayConfiguration(config));const omit=new Set([...['host-bridge.sock','operator-paused','supervisor.lock','supervisor-state.json','supervisor-handoff','main-openclaw','openclaw-native'].map(name=>join(config.privateDir,name)),...['','-wal','-shm','-journal'].map(suffix=>config.databasePath+suffix),backupCustodyLock(config.databasePath),gateway.pidFile,...['control','host-bridge','supervisor'].map(name=>join(config.privateDir,name+'-process.json'))]);
  for(const name of await readdir(config.privateDir))if(/^desktop-[a-f0-9-]{36}-[0-9]+\.json$/.test(name)||/^main-openclaw\.native-(?:restore|displaced)-/.test(name)||name==='restore-desktop.json'||name==='voice-runtime')omit.add(join(config.privateDir,name));
  await copyTree(config.privateDir,join(target,'private'),omit);
  const nativeRetiredStates=await captureRetiredNativeStates(config.home,config.privateDir,target);
  const selectedNativeRuntime=await resolveSelectedNativeRuntime(config.privateDir);let nativeRuntime:BackupNativeRuntime|undefined;
  let nativeDerivedSkills:z.infer<typeof NativeDerivedSkill>[]=[],historicalHost:'stored'|'absent'='absent';
  if(main){
   const historical=join(target,'historical-host');await mkdir(historical,{mode:0o700});
   for(const [source,name] of [[join(config.privateDir,'main-openclaw'),'main-openclaw'],[join(config.home,'main-workspace'),'main-workspace']] as const){try{await lstat(source);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}if(name==='main-openclaw'){const skills=await copyNativeMainState(source,join(historical,name),selectedNativeRuntime),record=await open(join(historical,'native-exclusions.json'),'wx',0o600);try{await record.writeFile(JSON.stringify({native_derived_skills:skills,native_transient_excluded:[...NATIVE_TRANSIENT_PATHS]}));await record.sync();}finally{await record.close();}}else await copyTree(source,join(historical,name));historicalHost='stored';}
   const historicalRuntime=await captureNativeRuntime(config.privateDir,historical);if(historicalRuntime){const record=await open(join(historical,'native-runtime.json'),'wx',0o600);try{await record.writeFile(JSON.stringify(historicalRuntime));await record.sync();}finally{await record.close();}}
  }else if(retainedHost){nativeRuntime=await captureNativeRuntime(config.privateDir,target);nativeDerivedSkills=await copyNativeMainState(join(config.privateDir,'main-openclaw'),join(target,'private','main-openclaw'),selectedNativeRuntime);await copyTree(join(config.home,'main-workspace'),join(target,'main-workspace'));}
  const vaultBefore=await hashTree(config.vault);await copyTree(config.vault,join(target,'vault'));const vaultAfter=await hashTree(config.vault),vaultCopy=await hashTree(join(target,'vault'));
  const inventory=(value:Record<string,string>)=>JSON.stringify(Object.entries(value).sort());if(inventory(vaultBefore)!==inventory(vaultAfter)||inventory(vaultBefore)!==inventory(vaultCopy))throw new Error('Vault changed during backup; destination is incomplete and must not be restored');
  for(const name of ['library','artifacts'])await copyTree(join(config.home,name),join(target,name));
  // Native agent conversations resume from these transcripts; the database rows alone would restore sessions that cannot continue. The agent workspace is scratch space and is deliberately not archived: it is agent-written, unbounded and may hold symlinks, which this archive refuses.
  await copyTreeIfPresent(join(config.home,'native-agent'),join(target,'native-agent'));
  const sqlite=await listGatewaySqlite(join(gateway.xdgState,'openshell','gateway')),gatewaySqlite:string[]=[];if(!sqlite.length)throw new Error('Dedicated gateway SQLite state was not found; refusing an incomplete backup');
  for(const path of sqlite){const rel=relative(config.privateDir,path),copy=join(target,'private',rel);await unlink(copy);for(const suffix of ['-wal','-shm'])await unlink(copy+suffix).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});await checked('/usr/bin/sqlite3',[path,'.backup '+JSON.stringify(copy)]);const file=await open(copy,constants.O_RDONLY|constants.O_NOFOLLOW);try{await file.chmod(0o600);}finally{await file.close();}gatewaySqlite.push(rel);}
  const files=await hashTree(target),archivedDesktop=desktop.state==='stored'?{...desktop,sha256:Sha256.parse(files[desktop.archive])}:desktop;
  const archivedMain=main?BackupMain.parse({execution:'sandbox',source:main,work:{name:workVolumeName(main.mainId),archive:'volumes/main-work-'+main.mainId+'.tar',sha256:files['volumes/main-work-'+main.mainId+'.tar']},library:{name:libraryVolumeName(main.mainId),archive:'volumes/main-library-'+main.mainId+'.tar',sha256:files['volumes/main-library-'+main.mainId+'.tar']},...main.imageDigest!==image?{image_archive:{archive:'images/main.tar',sha256:files['images/main.tar']}}:{},transient_excluded:[...MAIN_TRANSIENT_PATHS],historical_host:historicalHost}):undefined;
  const manifest=BackupManifest.parse({version:main?3:2,id:randomUUID(),created_at:new Date().toISOString(),source_home:config.home,source_vault:config.vault,image,...pgImage?{postgres_image:pgImage}:{},mem0_image:mem0Image,control_database:{engine:'sqlite',file:CONTROL_DATABASE_ARCHIVE,sha256:files[CONTROL_DATABASE_ARCHIVE],...controlDatabase},mem0_database:mem0Database,mem0_history:mem0History,...archivedMain?{main:archivedMain}:retainedHost?{main_workspace:'stored',native_state:'stored',...nativeRuntime?{native_runtime:nativeRuntime}:{},native_derived_skills:nativeDerivedSkills,native_transient_excluded:[...NATIVE_TRANSIENT_PATHS]}:{},native_retired_states:nativeRetiredStates,desktop_transient_excluded:[...DESKTOP_TRANSIENT_PATHS],unallocated_volumes:unallocatedVolumes,gateway_sqlite:gatewaySqlite,volumes:agentVolumes,desktop:archivedDesktop,voice_capture_stopped:voiceCaptureStopped,files});
  const output=await open(join(target,'manifest.json'),'wx',0o600);try{await output.writeFile(JSON.stringify(manifest,null,2));await output.sync();}finally{await output.close();}
  return {path:target,id:manifest.id,version:manifest.version,control_database:{engine:'sqlite',integrity:controlDatabase.integrity,migrations:controlDatabase.migrations.length},mem0_database:mem0Database,desktop:archivedDesktop,desktop_transient_excluded:[...DESKTOP_TRANSIENT_PATHS],voice_capture_stopped:voiceCaptureStopped,mem0_history:mem0History,native_retired_states:nativeRetiredStates,...archivedMain?{main:archivedMain}:{main_workspace:retainedHost?'stored':'not_present',native_state:retainedHost?'stored':'not_present',native_runtime:nativeRuntime?{source:nativeRuntime.source,version:nativeRuntime.selection.version}:null,native_derived_skills:nativeDerivedSkills.map(skill=>skill.path),native_transient_excluded:retainedHost?[...NATIVE_TRANSIENT_PATHS]:[]},unallocated_volumes:unallocatedVolumes,operator_after_backup:resumeAfter?'resumed':'stopped_in_prior_maintenance',...(resumeAfter?{}:{next:'Prior maintenance is retained. Run pnpm agent-os up explicitly to restart services and reopen admission.'}),terminals:'Sandbox/desktop stop ends application processes; stored files and history are retained; host agents are not stopped'};
 }finally{
  if(pauseStarted&&stopped&&resumeAfter)await up(config);
  else if(pauseStarted&&(!shutdownStarted||stopped)){
   if(previousPause!==undefined)await store.set('operator-paused',previousPause);
   else if(stopped)await store.set('operator-paused','backup-prior-maintenance');
   else await removeMaintenanceMarker(store,lease);
   if(!stopped&&resumeAfter&&await inspectService(config,'control'))await operator(config,'resume');
  }
 }
}

export async function restoreBackup(source:string,home:string,vault:string,dockerContext=process.env.DOCKER_CONTEXT){
 const context=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).parse(dockerContext),dockerEnv=hostEnvironment({DOCKER_CONTEXT:context});delete dockerEnv.DOCKER_HOST;
 const docker=(args:string[])=>checked('docker',args,{env:dockerEnv});
 const root=await assertPath(source,true),manifest=BackupManifest.parse(JSON.parse(await readFile(join(root,'manifest.json'),'utf8')));
 const actual=await hashTree(root);delete actual['manifest.json'];if(JSON.stringify(Object.entries(actual).sort())!==JSON.stringify(Object.entries(manifest.files).sort()))throw new Error('Backup file inventory/hash mismatch');
 const nativeConfig='private/main-openclaw/openclaw.json',hasNative=Object.keys(manifest.files).some(path=>path.startsWith('private/main-openclaw/')),hasWorkspace=Object.keys(manifest.files).some(path=>path.startsWith('main-workspace/'));
 if(manifest.native_state){if(!manifest.files[nativeConfig])throw new Error('Backup declares native Main state but its native configuration is missing');await assertPath(join(root,'private','main-openclaw'),true);await assertPath(join(root,'main-workspace'),true);}else if(hasNative||hasWorkspace)throw new Error('Native Main files are present without a complete state/workspace declaration; refusing an ambiguous restore');
 if(manifest.files['private/main-openclaw/native-runtime.json']&&!manifest.native_runtime)throw new Error('Native state generation is present without its selected runtime declaration');
 if(manifest.native_runtime&&!manifest.files['private/main-openclaw/native-runtime.json'])throw new Error('Selected native runtime lacks its matching state-generation guard');
 if(manifest.native_runtime)await validateNativeRuntimeArchive(root,manifest.native_runtime);
 const target=resolve(home),targetVault=resolve(vault);
 if(target===targetVault||target===manifest.source_home||targetVault===manifest.source_vault||target===root||targetVault===root||target.startsWith(root+'/')||targetVault.startsWith(root+'/')||targetVault.startsWith(target+'/')||target.startsWith(targetVault+'/'))throw new Error('Restore requires independent fresh QA home and vault');
 for(const destination of [target,targetVault])for(const sourcePath of [manifest.source_home,manifest.source_vault,root])if(destination===sourcePath||destination.startsWith(sourcePath+'/')||sourcePath.startsWith(destination+'/'))throw new Error('Restore destination overlaps a source or backup root');
 for(const path of [target,targetVault]){try{await lstat(path);throw new Error('Restore target already exists: '+path);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}await assertPath(dirname(path),true);}
 let nativeStage:string|undefined;
 try{
 let restoredNativeRuntime:NativeOpenClawRuntime|undefined;
 if(manifest.native_runtime){
  nativeStage=await mkdtemp(join(dirname(target),'.agent-os-native-restore-'));const stagedPrivate=join(nativeStage,'private');
  await restoreNativeRuntime(root,manifest.native_runtime,stagedPrivate);await mkdir(join(stagedPrivate,'main-openclaw'),{mode:0o700});
  await writePrivate(join(stagedPrivate,'main-openclaw','native-runtime.json'),JSON.parse(await readFile(join(root,'private','main-openclaw','native-runtime.json'),'utf8')));
  restoredNativeRuntime=await resolveSelectedNativeRuntime(stagedPrivate);
 }
 for(const skill of manifest.native_derived_skills??[]){const current=await nativeSkillIdentity(skill.path.slice('plugin-skills/'.length),restoredNativeRuntime);if(current.identity.package!==skill.package||current.identity.version!==skill.version||current.identity.target!==skill.target||JSON.stringify(Object.entries(current.identity.files).sort())!==JSON.stringify(Object.entries(skill.files).sort()))throw new Error('Generated native skill target/content changed; restore requires the selected package: '+skill.path);}
 const restoredMain=manifest.version===3?manifest.main:undefined;
 const restoredDesktop=manifest.version!==1&&manifest.desktop.state==='stored'?manifest.desktop:undefined,homeHash=createHash('sha256').update(target).digest('hex').slice(0,8);
 const desktopVolume=restoredDesktop?desktopVolumeNames(restoredDesktop.id,restoredDesktop.generation+1,homeHash).data:undefined;
 if(restoredDesktop){const sourceHash=createHash('sha256').update(manifest.source_home).digest('hex').slice(0,8);if(restoredDesktop.dataVolume!==desktopVolumeNames(restoredDesktop.id,restoredDesktop.generation,sourceHash).data||restoredDesktop.archive!=='volumes/desktop-'+restoredDesktop.id+'.tar'||manifest.files[restoredDesktop.archive]!==restoredDesktop.sha256)throw new Error('Invalid desktop archive identity/hash');}
 for(const volume of manifest.volumes){const expected=volume.kind==='work'?workVolumeName(volume.agent_id):libraryVolumeName(volume.agent_id);if(volume.name!==expected||volume.file!=='volumes/'+expected+'.tar')throw new Error('Invalid agent volume manifest');}
 for(const volume of manifest.unallocated_volumes??[]){const expected=volume.kind==='work'?workVolumeName(volume.agent_id):libraryVolumeName(volume.agent_id);if(volume.name!==expected)throw new Error('Invalid unallocated agent volume declaration');}
 const controlArchive=manifest.control_database;if(!controlArchive)throw new Error('Backup '+manifest.id+' stores the Control database as a PostgreSQL dump (pre-SQLite format). This release does not restore it directly: restore it with the pre-SQLite AgentOS release into a fresh isolated home, then convert that installation with scripts/migrate-postgres-to-sqlite.ts. Nothing was written.');
 const snapshot=verifyControlDatabase(join(root,controlArchive.file));if(JSON.stringify(snapshot.migrations)!==JSON.stringify(controlArchive.migrations))throw new Error('Control database snapshot migrations differ from its manifest');
 const mem0Stored=manifest.mem0_database==='stored';
 const suffix='qa-'+randomUUID(),postgresVolume='agent-os-'+suffix+'-postgres',historyVolume='agent-os-'+suffix+'-history',names=[postgresVolume,historyVolume,...manifest.volumes.map(v=>v.name),...(manifest.unallocated_volumes??[]).map(v=>v.name),...(desktopVolume?[desktopVolume]:[]),...restoredMain?[restoredMain.work.name,restoredMain.library.name]:[]];
 if(new Set(names).size!==names.length)throw new Error('Duplicate restore volume');
 const present=(await docker(['volume','ls','--format','{{.Name}}'])).trim().split('\n');if(names.some(name=>present.includes(name)))throw new Error('A restore volume already exists. Use a separate QA Docker context; no existing volume is overwritten');
 if(restoredMain)await assertMainContainersStopped(restoredMain.source,dockerEnv,true);
 if(restoredMain?.image_archive)await pipeFile('docker',['image','load'],join(root,restoredMain.image_archive.archive),'in',dockerEnv);
 if(restoredMain&&await imageId(restoredMain.source.imageDigest,dockerEnv)!==restoredMain.source.imageDigest)throw new Error('Restored Main image identity mismatch');
 for(const image of [manifest.image,manifest.mem0_image,...mem0Stored?[manifest.postgres_image!]:[]])await imageId(image,dockerEnv);
 const sourcePrivate=join(root,'private'),sourceGateway=gatewayPaths({home:root,privateDir:sourcePrivate,port:17671}),sourceDatabase=join(sourcePrivate,'agent-os.db'),omit=new Set([...(manifest.native_state?[join(sourcePrivate,'main-openclaw')]:[]),...['host-bridge.sock','operator-paused','main-restore-pending','supervisor.lock','supervisor-state.json','supervisor-handoff','openclaw-native'].map(name=>join(sourcePrivate,name)),...['','-wal','-shm','-journal'].map(suffix=>sourceDatabase+suffix),backupCustodyLock(sourceDatabase),sourceGateway.config,sourceGateway.pidFile,...['control','host-bridge','supervisor'].map(name=>join(sourcePrivate,name+'-process.json'))]);
 for(const name of await readdir(sourcePrivate))if(/^desktop-[a-f0-9-]{36}-[0-9]+\.json$/.test(name)||name==='restore-desktop.json'||name==='voice-runtime')omit.add(join(sourcePrivate,name));
 await mkdir(target,{mode:0o700});await copyTree(sourcePrivate,join(target,'private'),omit,async privateDir=>{const fence=new PrivateStore(privateDir);await fence.set('main-restore-pending',manifest.id);await fence.set('operator-paused','restored-offline');});
 if(nativeStage)await rename(join(nativeStage,'private','openclaw-native'),join(target,'private','openclaw-native'));
 await copyTree(join(root,'vault'),targetVault);for(const name of ['library','artifacts'])await copyTree(join(root,name),join(target,name));await mkdir(join(target,'runtime'),{mode:0o700});
 if(Object.keys(manifest.files).some(path=>path.startsWith('native-agent/')))await copyTree(join(root,'native-agent'),join(target,'native-agent'));
 if(manifest.native_retired_states?.length)await copyTree(join(root,'retired-native'),join(target,'retired-native'));
 if(manifest.main_workspace)await copyTree(join(root,'main-workspace'),join(target,'main-workspace'));
 if(restoredMain?.historical_host==='stored')await copyTree(join(root,'historical-host'),join(target,'historical-host'));
 const store=new PrivateStore(join(target,'private')),config=JSON.parse((await store.get('config.json'))!) as Record<string,unknown>;config.vault=targetVault;config.dockerContext=context;config.gatewayBindHost='127.0.0.1';delete config.publicUrl;delete config.gatewayCallbackEndpoint;delete config.gatewayHostGatewayIp;
 if(manifest.native_state)await copyTree(join(sourcePrivate,'main-openclaw'),join(target,'private','main-openclaw'),new Set([join(sourcePrivate,'main-openclaw','host-lifecycle.json')]));
 if(restoredMain){if(config.mainExecution!=='sandbox')throw new Error('Sandbox Main backup/config execution mismatch');config.mainSandboxCpu=restoredMain.source.cpu;config.mainSandboxMemoryMiB=restoredMain.source.memoryMiB;}
 delete config.desktopPort;
 delete config.postgresPort;
 for(const [key,defaultPort] of Object.entries({controlPort:4310,mem0Port:18888,gatewayPort:17671,mainGatewayPort:18791})){const port=Number(config[key]??defaultPort)+1000;if(!Number.isInteger(port)||port<1||port>65535)throw new Error('QA restore port offset exceeds valid range');config[key]=port;}
 await store.set('config.json',JSON.stringify(config));await store.set('restore-volumes.json',JSON.stringify({postgres:postgresVolume,history:historyVolume,backup_id:manifest.id}));await store.set('operator-paused','restored-offline');
 // Retired native state remains inert history. Do not execute its CLI, rewrite source paths,
 // re-register a managed runtime or enable channels when restoring AgentOS host connections.
 // The Mem0 PostgreSQL volume name is always reserved for this restored home; it is created only when a Mem0 dump exists.
 for(const volume of [historyVolume,...mem0Stored?[postgresVolume]:[]]){await docker(['volume','create','--label','ai.agent-os.restore='+manifest.id,'--label','ai.agent-os.role='+(volume===postgresVolume?'postgres':'mem0-history'),volume]);if((await volumeInfo(volume,dockerEnv)).Labels?.['ai.agent-os.restore']!==manifest.id)throw new Error('Restore volume ownership mismatch');}
 for(const volume of manifest.volumes){await docker(['volume','create','--label','openshell.ai/sandbox-attachable=true','--label','openshell.ai/sandbox-attachable-workspace=default','--label','agent-os.agent-id='+volume.agent_id,'--label','agent-os.kind='+volume.kind,'--label','ai.agent-os.restore='+manifest.id,volume.name]);if((await volumeInfo(volume.name,dockerEnv)).Labels?.['ai.agent-os.restore']!==manifest.id)throw new Error('Restore volume ownership mismatch');await loadVolume(volume.name,join(root,volume.file),manifest.image,dockerEnv);}
 if(restoredDesktop&&desktopVolume){await docker(['volume','create','--driver','local','--label','ai.agent-os.restore='+manifest.id,'--label','ai.agent-os.desktop-id='+restoredDesktop.id,'--label','ai.agent-os.home-hash='+homeHash,'--label','ai.agent-os.role=data','--label','ai.agent-os.generation=persistent',desktopVolume]);const info=await volumeInfo(desktopVolume,dockerEnv);if(info.Labels?.['ai.agent-os.restore']!==manifest.id||info.Labels?.['ai.agent-os.home-hash']!==homeHash||info.Labels?.['ai.agent-os.desktop-id']!==restoredDesktop.id||info.Labels?.['ai.agent-os.role']!=='data'||info.Labels?.['ai.agent-os.generation']!=='persistent')throw new Error('Restored desktop volume ownership mismatch');await loadVolume(desktopVolume,join(root,restoredDesktop.archive),manifest.image,dockerEnv,'desktop');}
 if(restoredMain){
  for(const kind of ['work','library'] as const){const volume=restoredMain[kind];await docker(['volume','create','--driver','local','--label','openshell.ai/sandbox-attachable=true','--label','openshell.ai/sandbox-attachable-workspace=default','--label','agent-os.agent-id='+restoredMain.source.mainId,'--label','agent-os.kind='+kind,'--label','ai.agent-os.restore='+manifest.id,volume.name]);const info=await volumeInfo(volume.name,dockerEnv);if(info.Labels?.['ai.agent-os.restore']!==manifest.id||info.Labels?.['agent-os.agent-id']!==restoredMain.source.mainId||info.Labels?.['agent-os.kind']!==kind||info.Labels?.['openshell.ai/sandbox-attachable']!=='true'||info.Labels?.['openshell.ai/sandbox-attachable-workspace']!=='default')throw new Error('Restored Main volume ownership mismatch');await loadVolume(volume.name,join(root,volume.archive),manifest.image,dockerEnv,kind==='work'?'main':'sandbox');}
 }
 // Control database: the verified VACUUM INTO snapshot becomes a fresh owner-only file, then restored execution is relocated in one SQLite transaction.
 const restoredDatabase=join(target,'private','agent-os.db');await copyFile(join(root,controlArchive.file),restoredDatabase,constants.COPYFILE_EXCL);await chmod(restoredDatabase,0o600);
 let restoredVoice='revoked_uncertain_owner_reconcile';
 const db=new Database(restoredDatabase);
 try{
  const oldArtifacts=join(manifest.source_home,'artifacts')+'/';
  await db.tx(async sql=>{
   await restoreOperational(sql,manifest);
   await sql`UPDATE terminals SET state='lost',closed_at=COALESCE(closed_at,now()) WHERE state IN ('opening','open')`;
   await sql`UPDATE terminal_commands SET state='interrupted',completed_at=COALESCE(completed_at,now()) WHERE state='running'`;
   // Preserve initial off identities: their absent volumes were explicitly declared, and no external sandbox was ever initiated.
   await sql`UPDATE sandboxes AS s SET observed_state='reconciling' WHERE s.observed_state<>'deleted' AND NOT(s.upstream_id IS NULL AND s.desired_state='stopped' AND s.observed_state IN ('pending','stopped') AND NOT EXISTS(SELECT 1 FROM agents a WHERE a.id=s.agent_id AND a.active_run_id IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM settings WHERE key='sandbox-spec:'||s.id) AND NOT EXISTS(SELECT 1 FROM runs WHERE agent_id=s.agent_id))`;
   await sql`UPDATE agents SET active_run_id=NULL WHERE active_run_id IS NOT NULL`;
   await sql`UPDATE runs SET state='interrupted',completed_at=now(),error=${sql.json({code:'restored_execution',message:'Restored files/session state; original processes do not exist'})} WHERE state IN ('provisioning','running','waiting_child','waiting_approval','cancelling')`;
   await sql`UPDATE queue_reservations AS q SET state='released',released_at=now() WHERE q.state='held' AND q.kind IN ('run','progress') AND EXISTS(SELECT 1 FROM runs r WHERE r.id=q.run_id AND r.state IN ('succeeded','failed','cancelled','interrupted'))`;
   await sql`DELETE FROM wait_edges`;
   await sql`UPDATE channel_settings SET enabled=false,state='disabled'`;
   await sql`UPDATE knowledge_vaults SET root_path=${targetVault},state='reconciling' WHERE root_path=${manifest.source_vault}`;
   await sql`UPDATE artifacts SET storage_path=${join(target,'artifacts')+'/'}||substr(storage_path,${oldArtifacts.length+1}) WHERE substr(storage_path,1,${oldArtifacts.length})=${oldArtifacts}`;
  });
  if(manifest.version!==1&&manifest.voice_capture_stopped){const [focus]=await db.sql`SELECT state FROM voice_focus WHERE singleton AND capture_obligation IS NULL`;if(focus?.state==='idle')restoredVoice='revoked_idle';}
 }finally{await db.close();}
 verifyControlDatabase(restoredDatabase);
 if(mem0Stored){
  const helperName='agent-os-restore-'+manifest.id,postgresImage=manifest.postgres_image!;
  const temporary=z.string().regex(/^[a-f0-9]{64}$/).parse((await docker(['run','-d','--name',helperName,'--network','none','--label','ai.agent-os.restore='+manifest.id,'--mount','type=volume,source='+postgresVolume+',target=/var/lib/postgresql/data','--mount','type=bind,source='+join(target,'private/postgres-password')+',target=/run/secrets/postgres_password,readonly','--mount','type=bind,source='+join(target,'private/mem0-postgres-password')+',target=/run/secrets/mem0_postgres_password,readonly','--mount','type=bind,source='+join(repoRoot,'infra/postgres-init.sh')+',target=/docker-entrypoint-initdb.d/agent-os.sh,readonly','-e','POSTGRES_USER=agent_os','-e','POSTGRES_DB=agent_os','-e','POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password',postgresImage])).trim());
  const helpers=JSON.parse(await docker(['container','inspect',temporary])) as {Id:string;Image:string;Config:{Labels:Record<string,string>};Mounts:{Type:string;Name?:string;Destination:string}[]}[];
  if(helpers.length!==1||helpers[0]!.Id!==temporary||helpers[0]!.Image!==postgresImage||helpers[0]!.Config.Labels['ai.agent-os.restore']!==manifest.id||!helpers[0]!.Mounts.some(mount=>mount.Type==='volume'&&mount.Name===postgresVolume&&mount.Destination==='/var/lib/postgresql/data'))throw new Error('Restore PostgreSQL helper ownership mismatch; no guessed process was stopped');
  try{
   const deadline=Date.now()+120000;let ready=false;while(Date.now()<deadline){try{await docker(['exec',temporary,'pg_isready','-h','127.0.0.1','-U','agent_os','-d','agent_os']);ready=true;break;}catch{await delay(1000);}}if(!ready)throw new Error('QA Mem0 PostgreSQL restore helper not ready');
   await pipeFile('docker',['exec','-i',temporary,'pg_restore','--exit-on-error','-U','agent_os','-d','mem0'],join(root,MEM0_DATABASE_ARCHIVE),'in',dockerEnv);
  }finally{await docker(['stop','--time','30',temporary]);await docker(['rm',temporary]);}
 }
 if(manifest.files['databases/history.db'])await pipeFile('docker',['run','--rm','-i','--network','none','--read-only','--cap-drop','ALL','--cap-add','CHOWN','--user','0:0','--mount','type=volume,source='+historyVolume+',target=/history,volume-nocopy','--entrypoint','python',manifest.mem0_image,'-c',"import sys,sqlite3,shutil,os; p='/history/history.db'; f=open(p,'xb'); shutil.copyfileobj(sys.stdin.buffer,f); f.close(); s=sqlite3.connect('file:'+p+'?mode=ro',uri=True); r=s.execute('pragma integrity_check').fetchone(); s.close(); assert r[0]=='ok'; os.chmod(p,384); os.chown(p,10001,10001); os.chmod('/history',448); os.chown('/history',10001,10001)"],join(root,'databases/history.db'),'in',dockerEnv);
 if(restoredDesktop&&desktopVolume)await store.set('restore-desktop.json',JSON.stringify(RestoredDesktopMarker.parse({backupId:manifest.id,id:restoredDesktop.id,generation:restoredDesktop.generation+1,dataVolume:desktopVolume,homeHash,imageDigests:restoredDesktop.imageDigests})));
 if(manifest.native_state)await store.set('retired-native-archive.json',JSON.stringify({backupId:manifest.id,nativeConfigSha256:manifest.files[nativeConfig]}));
 await unlink(join(target,'private','main-restore-pending'));
 return {home:target,vault:targetVault,docker_context:context,control_database:{engine:'sqlite',path:restoredDatabase,migrations:snapshot.migrations.length},mem0_database:mem0Stored?'stored':'not_configured',postgres_volume:mem0Stored?postgresVolume:null,history_volume:historyVolume,desktop:restoredDesktop?{id:restoredDesktop.id,generation:restoredDesktop.generation+1,dataVolume:desktopVolume,state:'stopped'}:{state:'unallocated'},voice:restoredVoice,mem0_history:manifest.files['databases/history.db']?'stored':'not_configured',...restoredMain?{retired_main:{mainId:restoredMain.source.mainId,generation:restoredMain.source.generation+1,state:'archived',workVolume:restoredMain.work.name,libraryVolume:restoredMain.library.name,historical_host:restoredMain.historical_host}}:{main_workspace:manifest.main_workspace??'not_present',native_state:manifest.native_state?'archived':'not_present',native_derived_skills:(manifest.native_derived_skills??[]).map(skill=>skill.path)},state:'restored_offline',next:'Keep restored control/OpenShell offline on a shared Docker engine. Starting is permitted only with an independent engine or a separately qualified continuation boundary. Retired native files remain inert historical data; no managed agent CLI was executed or rebound. Desktop stays stopped and admission/operator remain paused. Host-installed agents are neither started nor adopted. Pending Control migrations of an older snapshot are applied by the next up.'};
 }finally{if(nativeStage)await rm(nativeStage,{recursive:true,force:true});}
}

async function main(){
 const {values,positionals}=parseArgs({allowPositionals:true,options:{home:{type:'string'},vault:{type:'string'},to:{type:'string'},from:{type:'string'},'docker-context':{type:'string'},'stop-active':{type:'boolean'},help:{type:'boolean'}}});
 if(values.help){
  console.log('tsx scripts/backup.ts create --to ABSENT_DIRECTORY [--home HOME] [--stop-active]\ntsx scripts/backup.ts restore --from BACKUP --home FRESH_QA_HOME --vault FRESH_QA_VAULT --docker-context EXPLICIT_CONTEXT\nCreate settles AgentOS-owned Pi work and VZ guests, and refuses unknown retired Linux desktop or microphone obligations without clearing custody. Host-installed OpenClaw/Hermes daemons are never started or stopped. Fresh host-only installations need no managed-agent state. Existing retired native files are preserved only as complete cold state/workspace pairs; partial data is refused, not silently omitted.\nThe Control database is archived as a SQLite VACUUM INTO snapshot (integrity and foreign keys checked, hashed in the manifest). The Mem0 PostgreSQL database is dumped only while the memory profile runs it. Pre-SQLite backups (PostgreSQL dump of the Control database) are recognised and refused: restore them with the pre-SQLite release, then convert with scripts/migrate-postgres-to-sqlite.ts.\nRestore requires an explicit target Docker context and refuses existing homes/vaults/volumes. Retired native state and packages remain inert historical data: no old CLI execution, path rebinding, runtime registration or channel activation. Owner-private archive provenance is written only after successful restore. Recorded generated-skill content must match its pinned archive dependencies. Use an independent QA engine when source volumes exist. Backups contain credentials: protect the 0700 directory.');
  return;
 }
 if(positionals[0]==='create'&&values.to)console.log(JSON.stringify(await createBackup(await loadConfig(values.home??defaultHome()),values.to,values['stop-active']),null,2));
 else if(positionals[0]==='restore'&&values.from&&values.home&&values.vault){const context=values['docker-context']??process.env.DOCKER_CONTEXT;if(!context)throw new Error('Restore requires an explicit --docker-context or DOCKER_CONTEXT');console.log(JSON.stringify(await restoreBackup(values.from,values.home,values.vault,context),null,2));}
 else throw new Error('Explicit create --to or restore --from --home --vault required; use --help');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error instanceof Error?error.message:'Backup operation failed');process.exitCode=1;});
