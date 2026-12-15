import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {cp,mkdtemp,mkdir,readFile,readlink,realpath,rm,writeFile,lstat,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {volumeArchiveProgram,restoreBackup,copyNativeMainState} from '../../scripts/backup.ts';
import {BackupNativeRuntime,captureRetiredNativeStates,restoreNativeRuntime,withNativeBackupCustody} from '../../scripts/backup-native.ts';
import {nativeSkillIdentity} from '../../apps/control/src/main-gateway/native-derived.ts';
import {integrationFixture} from './fixtures.ts';

// Exercises the shared safe tar program with an exact fresh directory, not Docker/backup runtime qualification.
interface Entry{name:string;kind?:'file'|'symlink'|'hardlink'|'fifo';data?:string;target?:string}
function archive(entries:Entry[]){
 const result=spawnSync('python3',['-c',String.raw`import io,json,sys,tarfile
out=io.BytesIO()
with tarfile.open(fileobj=out,mode='w') as tar:
 for item in json.load(sys.stdin):
  entry=tarfile.TarInfo(item['name']);entry.mode=384
  kind=item.get('kind','file')
  if kind=='file':
   content=item.get('data','').encode();entry.size=len(content);tar.addfile(entry,io.BytesIO(content))
  else:
   entry.type={'symlink':tarfile.SYMTYPE,'hardlink':tarfile.LNKTYPE,'fifo':tarfile.FIFOTYPE}[kind]
   entry.linkname=item.get('target','');tar.addfile(entry)
sys.stdout.buffer.write(out.getvalue())`],{input:JSON.stringify(entries),timeout:10000,maxBuffer:1024*1024});
 if(result.error||result.status!==0)throw result.error??new Error('Archive fixture construction failed');return result.stdout;
}

describe('safe backup volume archive boundary',()=>{
 let root:string,volume:string;
 beforeEach(async()=>{root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-archive-')));volume=join(root,'volume');await mkdir(volume,{mode:0o700});});
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});
 it('drops native process custody while retaining the durable schema guard and credential bytes',async()=>{
  const target=join(root,'restored-state'),auth=Buffer.from([0,255,128,42]),guard=JSON.stringify({runtimeId:null,version:'2026.10.9',transitionId:randomUUID()});await writeFile(join(volume,'host-lifecycle.json'),JSON.stringify({phase:'running',pid:12345,controlPid:12344}));await writeFile(join(volume,'native-runtime.json'),guard);await writeFile(join(volume,'native-auth.db'),auth);
  await copyNativeMainState(volume,target);await expect(lstat(join(target,'host-lifecycle.json'))).rejects.toMatchObject({code:'ENOENT'});expect(await readFile(join(target,'native-runtime.json'),'utf8')).toBe(guard);expect(await readFile(join(target,'native-auth.db'))).toEqual(auth);
 });
 it('preserves displaced candidate credentials and external link bytes as inert archives without following them',async()=>{
  const privateDir=join(root,'private'),target=join(root,'backup'),id=randomUUID().toUpperCase()+'-'+randomUUID(),name='main-openclaw.native-displaced-'+id,workspaceName='main-workspace.native-displaced-'+id,state=join(privateDir,name),workspace=join(root,workspaceName),outside=join(root,'outside');
  await mkdir(join(state,'plugin-skills'),{recursive:true});await mkdir(join(state,'tmp'));await mkdir(outside);await mkdir(target);await writeFile(join(outside,'do-not-copy'),'outside bytes');const auth=Buffer.from([0,255,128,42]);await writeFile(join(state,'native.db'),auth);await writeFile(join(state,'tmp','old-pid'),'transient');await symlink(outside,join(state,'plugin-skills','canvas'));
  await mkdir(join(workspace,'tmp'),{recursive:true});await writeFile(join(workspace,'tmp','authored.txt'),'candidate workspace edits');
  const records=await captureRetiredNativeStates(root,privateDir,target),saved=records.find(record=>record.name===name),workspaceSaved=records.find(record=>record.name===workspaceName),file=join(target,saved!.archive),inspected=spawnSync('python3',['-c',"import json,sys,tarfile; a=tarfile.open(sys.argv[1]); w=tarfile.open(sys.argv[2]); print(json.dumps({'auth':a.extractfile('./native.db').read().hex(),'workspace':w.extractfile('./tmp/authored.txt').read().decode(),'link':a.getmember('./plugin-skills/canvas').linkname,'names':a.getnames()}))",file,join(target,workspaceSaved!.archive)],{timeout:10000});expect(inspected.status,inspected.stderr.toString()).toBe(0);
  const value=JSON.parse(inspected.stdout.toString());expect(value.auth).toBe(auth.toString('hex'));expect(value.workspace).toBe('candidate workspace edits');expect(value.link).toBe(outside);expect(value.names.some((path:string)=>/do-not-copy|old-pid|\/tmp(?:\/|$)/.test(path))).toBe(false);expect(saved!.sha256).toBe(createHash('sha256').update(await readFile(file)).digest('hex'));await expect(lstat(join(target,'private'))).rejects.toMatchObject({code:'ENOENT'});
  const nextHome=join(root,'restored-home'),nextPrivate=join(nextHome,'private'),nextBackup=join(root,'next-backup');await mkdir(nextPrivate,{recursive:true});await mkdir(nextBackup);await cp(join(target,'retired-native'),join(nextHome,'retired-native'),{recursive:true});
  const next=await captureRetiredNativeStates(nextHome,nextPrivate,nextBackup),stateAgain=next.find(record=>record.name===name),workspaceAgain=next.find(record=>record.name===workspaceName),recovered=spawnSync('python3',['-c',"import json,sys,tarfile; a=tarfile.open(sys.argv[1]); w=tarfile.open(sys.argv[2]); print(json.dumps({'auth':a.extractfile('./native.db').read().hex(),'workspace':w.extractfile('./tmp/authored.txt').read().decode()}))",join(nextBackup,stateAgain!.archive),join(nextBackup,workspaceAgain!.archive)],{timeout:10000});expect(recovered.status,recovered.stderr.toString()).toBe(0);expect(JSON.parse(recovered.stdout.toString())).toEqual({auth:auth.toString('hex'),workspace:'candidate workspace edits'});
 });
 it('refuses bundled generated-skill drift before writing home or vault or reaching Docker',async()=>{
  const backup=join(root,'backup'),config='{}',nativeConfig='private/main-openclaw/openclaw.json';await mkdir(join(backup,'private','main-openclaw'),{recursive:true});await mkdir(join(backup,'main-workspace'));await writeFile(join(backup,nativeConfig),config);
  const skill=(await nativeSkillIdentity('canvas')).identity,manifest={version:1,id:randomUUID(),created_at:new Date().toISOString(),source_home:join(root,'source-home'),source_vault:join(root,'source-vault'),image:'sha256:'+'a'.repeat(64),postgres_image:'sha256:'+'b'.repeat(64),mem0_image:'sha256:'+'c'.repeat(64),main_workspace:'stored',native_state:'stored',native_derived_skills:[{...skill,version:'2026.1.1'}],gateway_sqlite:[],volumes:[],files:{[nativeConfig]:createHash('sha256').update(config).digest('hex')}};await writeFile(join(backup,'manifest.json'),JSON.stringify(manifest));
  const home=join(root,'restored-home'),vault=join(root,'restored-vault');await expect(restoreBackup(backup,home,vault,'native-preflight-must-not-reach-docker')).rejects.toThrow('Generated native skill target/content changed');for(const path of [home,vault])await expect(lstat(path)).rejects.toMatchObject({code:'ENOENT'});
 });
 it('blocks backup before destructive work for native recovery journals and competing lifecycle custody',async()=>{
  const f=await integrationFixture(),release=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();let holding:Promise<void>|undefined,advanced=false;
  try{
   for(const [key,phase] of [['native-openclaw-transition','migrating'],['native-openclaw-transition','uncertain'],['native-openclaw-transition','failed'],['native-openclaw-lifecycle','interrupted']]){await f.db.sql`DELETE FROM settings WHERE key IN ('native-openclaw-transition','native-openclaw-lifecycle')`;await f.db.sql`INSERT INTO settings(key,value) VALUES(${key!},${f.db.sql.json({phase})})`;await expect(withNativeBackupCustody(f.db,'host',async()=>{advanced=true;})).rejects.toMatchObject({code:'backup_native_maintenance'});}
   expect(advanced).toBe(false);await withNativeBackupCustody(f.db,'sandbox',async()=>{advanced=true;});expect(advanced).toBe(true);advanced=false;
   await f.db.sql`DELETE FROM settings WHERE key IN ('native-openclaw-transition','native-openclaw-lifecycle')`;holding=withNativeBackupCustody(f.db,'host',async()=>{entered.resolve();await release.promise;});await entered.promise;await expect(withNativeBackupCustody(f.db,'host',async()=>{advanced=true;})).rejects.toMatchObject({code:'backup_native_maintenance'});expect(advanced).toBe(false);
  }finally{release.resolve();await holding;await f.close();}
 });
 it.each([
  ['parent traversal',[{name:'../escape',data:'outside'}]],
  ['absolute link',[{name:'alias',kind:'symlink',target:'/tmp/outside'}]],
  ['escaping relative link',[{name:'alias',kind:'symlink',target:'../outside'}]],
  ['symlink parent',[{name:'alias',kind:'symlink',target:'safe'},{name:'alias/child',data:'outside'}]],
  ['external hardlink',[{name:'alias',kind:'hardlink',target:'../outside'}]],
  ['special file',[{name:'pipe',kind:'fifo'}]],
  ['duplicate receipt',[{name:'installation.json',data:'replacement'}]],
 ] as Array<[string,Entry[]]>)('rejects native package %s before creating a restore destination',async(_name,entries)=>{
  const bytes=archive([{name:'installation.json',data:'{}'},{name:'package-lock.json',data:'{}'},{name:'node_modules/openclaw/openclaw.mjs',data:'qualified-entry'},...entries]);
  await mkdir(join(root,'native-runtime'));await writeFile(join(root,'native-runtime','package.tar'),bytes,{mode:0o600});
  const runtime=BackupNativeRuntime.parse({source:'managed',selection:{runtimeId:randomUUID(),version:'2026.10.10',transitionId:randomUUID()},archive:'native-runtime/package.tar',sha256:createHash('sha256').update(bytes).digest('hex'),buildId:'fixture-build',integrity:'sha512-'+Buffer.alloc(64).toString('base64'),lockSha256:'a'.repeat(64)}),destination=join(root,'native-restore');
  await expect(restoreNativeRuntime(root,runtime,destination)).rejects.toMatchObject({code:'native_archive_invalid'});
  await expect(lstat(destination)).rejects.toMatchObject({code:'ENOENT'});
 });
 it('preserves regular desktop/profile bytes',async()=>{
  const result=spawnSync('python3',['-c',volumeArchiveProgram,'load',volume],{input:archive([{name:'Documents/note.txt',data:'AgentOS desktop 한글 42'},{name:'.config/chromium/Default/Preferences',data:'{"synthetic":true}'}]),timeout:10000});
  expect(result.status,result.stderr.toString()).toBe(0);expect(await readFile(join(volume,'Documents/note.txt'),'utf8')).toBe('AgentOS desktop 한글 42');
  expect(await readFile(join(volume,'.config/chromium/Default/Preferences'),'utf8')).toBe('{"synthetic":true}');
 });
 it('round-trips cold Main auth, session, workspace, library and authored symlink bytes while excluding only known process markers',async()=>{
  const make=spawnSync('python3',['-c',String.raw`import os,socket,sys
root=sys.argv[1]
for directory in ['state/openclaw/agents/main/sessions','state/openclaw/credentials','main-workspace/memory','library/profiles','state/main']:
 os.makedirs(root+'/'+directory)
for name,data in {'state/openclaw/credentials/native.db':b'SQLite format 3\0\xffsynthetic-auth-bytes','state/openclaw/agents/main/sessions/retained.jsonl':b'original-session-uuid\n','main-workspace/memory/note.md':b'authored-memory','library/profiles/immutable.json':b'library-history','state/main/launch.json':b'old-secret-launch','state/main/state.json':b'old-pid'}.items():
 open(root+'/'+name,'wb').write(data)
os.symlink('memory/note.md',root+'/main-workspace/authored-link')
os.chdir(root)
sock=socket.socket(socket.AF_UNIX);sock.bind('state/docker.sock');sock.close()
`,volume],{timeout:10000});expect(make.status,make.stderr.toString()).toBe(0);
  const saved=spawnSync('python3',['-c',volumeArchiveProgram,'save-main',volume],{timeout:10000,maxBuffer:1024*1024});expect(saved.status,saved.stderr.toString()).toBe(0);
  const restored=join(root,'restored');await mkdir(restored);
  const loaded=spawnSync('python3',['-c',volumeArchiveProgram,'load-main',restored],{input:saved.stdout,timeout:10000});expect(loaded.status,loaded.stderr.toString()).toBe(0);
  for(const path of ['state/openclaw/credentials/native.db','state/openclaw/agents/main/sessions/retained.jsonl','main-workspace/memory/note.md','library/profiles/immutable.json'])expect(await readFile(join(restored,path))).toEqual(await readFile(join(volume,path)));
  expect(await readlink(join(restored,'main-workspace/authored-link'))).toBe('memory/note.md');
  for(const path of ['state/docker.sock','state/main/launch.json','state/main/state.json'])await expect(readFile(join(restored,path))).rejects.toMatchObject({code:'ENOENT'});
 });
 it('refuses an unknown Main socket and refuses process-marker injection on restore',()=>{
  const made=spawnSync('python3',['-c',"import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]+'/authored.sock'); s.close()",volume],{timeout:10000});expect(made.status).toBe(0);
  expect(spawnSync('python3',['-c',volumeArchiveProgram,'save-main',volume],{timeout:10000}).status).not.toBe(0);
  expect(spawnSync('python3',['-c',volumeArchiveProgram,'load-main',volume],{input:archive([{name:'state/main/launch.json',data:'old authority'}]),timeout:10000}).status).not.toBe(0);
 });
 it('excludes only declared desktop process ephemera while preserving profile settings and files',async()=>{
  const make=spawnSync('python3',['-c',String.raw`import os,socket,sys
root=sys.argv[1]
os.chdir(root)
os.makedirs(root+'/.config/chromium/Default')
os.makedirs(root+'/.dbus/session-bus')
os.makedirs(root+'/Documents')
open(root+'/.config/chromium/Default/Preferences','w').write('{"preserve":true}')
open(root+'/Documents/keep.txt','w').write('durable')
open(root+'/.Xauthority','w').write('secret-xauth')
open(root+'/.ICEauthority','w').write('secret-ice')
open(root+'/.dbus/session-bus/source','w').write('pid-and-address')
os.symlink('host-1234',root+'/.config/chromium/SingletonLock')
os.symlink('secret-cookie',root+'/.config/chromium/SingletonCookie')
sock=socket.socket(socket.AF_UNIX);sock.bind('.config/chromium/SingletonSocket');sock.close()
` ,volume],{timeout:10000});expect(make.status).toBe(0);
  const saved=spawnSync('python3',['-c',volumeArchiveProgram,'save-desktop',volume],{timeout:10000,maxBuffer:1024*1024});expect(saved.status).toBe(0);
  const inventory=spawnSync('python3',['-c',"import io,json,sys,tarfile; a=tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read())); print(json.dumps(a.getnames()))"],{input:saved.stdout,timeout:10000});expect(inventory.status).toBe(0);
  const names=JSON.parse(inventory.stdout.toString()) as string[];
  expect(names).toContain('./.config/chromium/Default/Preferences');expect(names).toContain('./Documents/keep.txt');
  expect(names.some(name=>/Singleton|Xauthority|ICEauthority|session-bus/.test(name))).toBe(false);
  const restored=join(root,'restored');await mkdir(restored);
  const loaded=spawnSync('python3',['-c',volumeArchiveProgram,'load-desktop',restored],{input:saved.stdout,timeout:10000});expect(loaded.status,loaded.stderr.toString()).toBe(0);
  expect(await readFile(join(restored,'Documents/keep.txt'),'utf8')).toBe('durable');
  expect(await readFile(join(restored,'.config/chromium/Default/Preferences'),'utf8')).toBe('{"preserve":true}');
 });
 it('rejects undeclared desktop sockets rather than silently omitting user data',()=>{
  const make=spawnSync('python3',['-c',"import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]+'/unknown.sock'); s.close()",volume],{timeout:10000});expect(make.status).toBe(0);
  const saved=spawnSync('python3',['-c',volumeArchiveProgram,'save-desktop',volume],{timeout:10000});expect(saved.status).not.toBe(0);
 });
 it('rejects a desktop archive containing excluded credentials or process markers',()=>{
  const loaded=spawnSync('python3',['-c',volumeArchiveProgram,'load-desktop',volume],{input:archive([{name:'.Xauthority',data:'must-not-restore'}]),timeout:10000});expect(loaded.status).not.toBe(0);
 });
 it.each(['../outside','/outside','safe/../../outside'])('rejects unsafe path %s without writing outside the volume',async name=>{
  const outside=join(root,'outside');await writeFile(outside,'preserve');
  const result=spawnSync('python3',['-c',volumeArchiveProgram,'load',volume],{input:archive([{name,data:'overwrite'}]),timeout:10000});
  expect(result.status).not.toBe(0);expect(await readFile(outside,'utf8')).toBe('preserve');
 });
 it('rejects duplicate archive paths and special files',async()=>{
  let index=0;
  for(const entries of [[{name:'same',data:'first'},{name:'same',data:'second'}],[{name:'pipe',kind:'fifo' as const}]]){
   const target=join(root,'case-'+index++);await mkdir(target);
   const result=spawnSync('python3',['-c',volumeArchiveProgram,'load',target],{input:archive(entries),timeout:10000});expect(result.status).not.toBe(0);
  }
 });
 it('never extracts a regular member through an archive-created symlink',async()=>{
  const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'preserve'),'original');
  const result=spawnSync('python3',['-c',volumeArchiveProgram,'load',volume],{input:archive([{name:'redirect',kind:'symlink',target:outside},{name:'redirect/preserve',data:'changed'}]),timeout:10000});
  expect(result.status).not.toBe(0);expect(await readFile(join(outside,'preserve'),'utf8')).toBe('original');
 });
 it('rejects hardlink escapes and nonempty restore volumes',async()=>{
  const outside=join(root,'outside');await writeFile(outside,'preserve');
  const escaped=spawnSync('python3',['-c',volumeArchiveProgram,'load',volume],{input:archive([{name:'link',kind:'hardlink',target:'../outside'}]),timeout:10000});expect(escaped.status).not.toBe(0);
  await writeFile(join(volume,'existing'),'preserve');
  const collision=spawnSync('python3',['-c',volumeArchiveProgram,'load',volume],{input:archive([{name:'existing',data:'changed'}]),timeout:10000});
  expect(collision.status).not.toBe(0);expect(await readFile(join(volume,'existing'),'utf8')).toBe('preserve');
 });
});
