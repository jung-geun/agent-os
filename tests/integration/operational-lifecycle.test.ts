import {randomUUID,createHash} from 'node:crypto';
import {readFile,readdir,mkdir,rmdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {BackupManifest,DESKTOP_TRANSIENT_PATHS,retainedBackupSandboxes,restoreOperational,assertBackupComputerStorageAbsent,snapshotControlDatabase} from '../../scripts/backup.ts';
import {Database} from '@agent-os/db';
import {OperatorStatus,ownedWorkQuiescent} from '../../scripts/services.ts';
import {assertRestoredDesktopStopped,desktopVolumeNames,RestoredDesktopMarker} from '../../packages/runtime/src/retired-desktop.ts';
import {OperatorService} from '../../apps/control/src/operator.ts';
import {integrationFixture,seedAgent,seedRun,digest,type IntegrationFixture} from './fixtures.ts';
import {workVolumeName,libraryVolumeName,sandboxName} from '@agent-os/runtime';
import {MAIN_TRANSIENT_PATHS} from '../../scripts/backup-main.ts';

// Deterministic contract/transaction tests. Controlled participants are not native microphone, Docker or restore runtime proof.
const images={gui:'sha256:'+'a'.repeat(64),stream:'sha256:'+'b'.repeat(64),egress:'sha256:'+'c'.repeat(64)};
function manifest(version:1|2=2){
 const common={id:randomUUID(),created_at:new Date().toISOString(),source_home:'/synthetic/source-home',source_vault:'/synthetic/source-vault',image:images.gui,postgres_image:images.stream,mem0_image:images.egress,gateway_sqlite:[],volumes:[],files:{}};
 return BackupManifest.parse(version===1?{...common,version:1}:{...common,version:2,desktop:{state:'unallocated'},voice_capture_stopped:true,desktop_transient_excluded:[...DESKTOP_TRANSIENT_PATHS]});
}
function sandboxManifest(mainId=randomUUID()){
 const generation=4,source={mainId,generation,imageDigest:images.stream,cpu:1,memoryMiB:1536,desired:'stopped' as const,ref:{agentId:mainId,generation,name:sandboxName(mainId,generation),id:randomUUID(),workspace:'default' as const}};
 const work={name:workVolumeName(mainId),archive:'volumes/main-work-'+mainId+'.tar',sha256:'a'.repeat(64)},library={name:libraryVolumeName(mainId),archive:'volumes/main-library-'+mainId+'.tar',sha256:'b'.repeat(64)},image_archive={archive:'images/main.tar',sha256:'c'.repeat(64)};
 return BackupManifest.parse({...manifest(),version:3,main:{execution:'sandbox',source,work,library,image_archive,transient_excluded:[...MAIN_TRANSIENT_PATHS],historical_host:'absent'},files:{[work.archive]:work.sha256,[library.archive]:library.sha256,[image_archive.archive]:image_archive.sha256}});
}

describe('backup versioned manifest',()=>{
 it('retains a strict historical version1 reader without adding operational claims',()=>{
  const old=manifest(1),bytes=JSON.stringify(old);expect(BackupManifest.parse(JSON.parse(bytes))).toEqual(old);expect(JSON.stringify(old)).toBe(bytes);
  expect(BackupManifest.safeParse({...old,desktop:{state:'unallocated'}}).success).toBe(false);
 });
 it('requires the complete version2 desktop union and physical-capture evidence',()=>{
  const current=manifest();expect(current.version).toBe(2);
  const {version:_,...common}=manifest(1);
  expect(BackupManifest.safeParse({...common,version:2,desktop:{state:'unallocated'}}).success).toBe(false);
  expect(BackupManifest.safeParse({...common,version:2,voice_capture_stopped:true,desktop:{state:'unallocated',archive:'unexpected.tar'}}).success).toBe(false);
  expect(BackupManifest.safeParse({...manifest(),desktop_transient_excluded:[]}).success).toBe(false);
  expect(BackupManifest.safeParse({...manifest(),files:{['private/desktop-'+randomUUID()+'-1.json']:'a'.repeat(64)}}).success).toBe(false);
 });
 it('binds the SQLite Control snapshot and optional Mem0 dump to their hashes, and keeps legacy PostgreSQL backups recognisable',()=>{
  const {postgres_image:_,...base}=manifest(),database={engine:'sqlite',file:'databases/agent-os.db',sha256:'d'.repeat(64),integrity:'ok',migrations:['0001_foundation.sql']};
  const sqlite={...base,control_database:database,mem0_database:'not_configured',files:{'databases/agent-os.db':database.sha256}};
  expect(BackupManifest.safeParse(sqlite).success).toBe(true);
  expect(BackupManifest.safeParse({...sqlite,files:{'databases/agent-os.db':'e'.repeat(64)}}).success).toBe(false);
  expect(BackupManifest.safeParse({...sqlite,files:{...sqlite.files,'databases/agent_os.dump':'f'.repeat(64)}}).success).toBe(false);
  expect(BackupManifest.safeParse({...sqlite,mem0_database:undefined}).success).toBe(false);
  expect(BackupManifest.safeParse({...sqlite,mem0_database:'stored',postgres_image:images.stream}).success).toBe(false);
  expect(BackupManifest.safeParse({...sqlite,mem0_database:'stored',postgres_image:images.stream,files:{...sqlite.files,'databases/mem0.dump':'f'.repeat(64)}}).success).toBe(true);
  expect(BackupManifest.safeParse(base).success).toBe(false);
  expect(BackupManifest.parse(manifest()).control_database).toBeUndefined();
 });
 it('requires canonical sandbox Main volumes, exact cold identity and all archive hashes in version3',()=>{
  const current=sandboxManifest();if(current.version!==3)throw new Error('Fixture must be version3');
  expect(BackupManifest.parse(JSON.parse(JSON.stringify(current)))).toEqual(current);
  for(const field of ['source','work','library','image_archive','transient_excluded'] as const){const main=Object.fromEntries(Object.entries(current.main).filter(([key])=>key!==field));expect(BackupManifest.safeParse({...current,main}).success).toBe(false);}
  expect(BackupManifest.safeParse({...current,files:{}}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,main:{...current.main,work:{...current.main.work,name:current.main.library.name}}}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,main:{...current.main,source:{...current.main.source,ref:{...current.main.source.ref,generation:99}}}}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,native_state:'stored',main_workspace:'stored'}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,main:{...current.main,source:{...current.main.source,generation:2147483647,ref:undefined}}}).success).toBe(false);
 });
 it('rejects traversal, mutable helper images and non-incrementable generations',()=>{
  const current=manifest();
  expect(BackupManifest.safeParse({...current,files:{'../outside':'a'.repeat(64)}}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,gateway_sqlite:['/absolute']}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,image:'agent-os-agent:latest'}).success).toBe(false);
  expect(BackupManifest.safeParse({...current,desktop:{state:'stored',id:randomUUID(),generation:2147483647,imageDigests:images,dataVolume:'data',archive:'volumes/data.tar',sha256:'a'.repeat(64)}}).success).toBe(false);
 });
 it('never treats missing retired-media settlement as physical quiescence',()=>{
  const state=OperatorStatus.parse({accepting:false,active_runs:[],runner:{state:'no_agents',agents:0}});
  expect(ownedWorkQuiescent(state)).toBe(false);
  expect(ownedWorkQuiescent({...state,retiredMedia:{state:'unsettled',reason:'retired_media_unsettled'}})).toBe(false);
  expect(ownedWorkQuiescent({...state,legacyRuntime:{state:'unsettled',reason:'legacy_runtime_unsettled'},retiredMedia:{state:'settled',reason:null}})).toBe(true);
 });
});

describe('operational maintenance ordering (real DB, controlled participants)',()=>{
 let f:IntegrationFixture,operator:OperatorService;
 let release:(()=>void)|undefined;
 beforeEach(async()=>{
  f=await integrationFixture();operator=new OperatorService(f.db);
  operator.setRetirementFence(async()=>{});
  operator.setRetiredMediaFence(async()=>{});
 });
 afterEach(async()=>{release?.();release=undefined;await f.close();});
 it('fences every participant before joining physical settlement',async()=>{
  let toolsFenced=false,screenFenced=false;
  const entered=Promise.withResolvers<void>(),stopped=Promise.withResolvers<void>();release=()=>stopped.resolve();
  operator.add({pause:async()=>{screenFenced=true;entered.resolve();await stopped.promise;},resume:async()=>{}});
  operator.add({pause:async()=>{toolsFenced=true;},resume:async()=>{}});
  const pending=operator.quiesce();await entered.promise;
  expect(screenFenced&&toolsFenced).toBe(true);expect(operator.isAccepting()).toBe(false);
  stopped.resolve();await pending;expect(ownedWorkQuiescent(await operator.status())).toBe(true);
 });
 it('does not cancel accepted work when only quiescing participants',async()=>{
  const agent=await seedAgent(f),run=await seedRun(f,agent,{state:'running'}),cancel=vi.fn(async()=>{});operator.setCancellation(cancel);
  await operator.quiesce();expect(cancel).not.toHaveBeenCalled();expect((await operator.status()).active_runs.map(row=>row.id)).toContain(run);
 });
 it('cancels only exact active owned isolated run identities',async()=>{
  const a=await seedAgent(f),b=await seedAgent(f),active=await seedRun(f,a,{state:'running'}),queued=await seedRun(f,b),cancel=vi.fn(async(_id:string)=>{});operator.setCancellation(cancel);
  await operator.stopActive();expect(cancel.mock.calls.map(call=>call[0])).toEqual([active]);expect(cancel).not.toHaveBeenCalledWith(queued);
 });
 it('retains participant physical uncertainty rather than reporting settlement',async()=>{
  operator.add({pause:async()=>{throw new Error('Synthetic effector unsettled');},resume:async()=>{}});
  await expect(operator.stopActive()).rejects.toThrow('Synthetic effector unsettled');
  expect(operator.isAccepting()).toBe(false);
 });
 it('retains legacy runtime uncertainty without blocking owned cancellation or physical settlement',async()=>{
  const a=await seedAgent(f),active=await seedRun(f,a,{state:'running'}),cancel=vi.fn(async(_id:string)=>{});operator.setCancellation(cancel);
  operator.setRetirementFence(async()=>{throw new Error('Unknown old process remains live');});
  await expect(operator.resume()).rejects.toThrow('Unknown old process');
  expect((await operator.quiesce()).legacyRuntime?.state).toBe('unsettled');
  await operator.stopActive();expect(cancel).toHaveBeenCalledWith(active);expect(operator.isAccepting()).toBe(false);
 });
 it('fails closed on resume when the retirement fence is unsettled',async()=>{
  operator.setRetirementFence(async()=>{throw new Error('Retirement unconfirmed');});
  await expect(operator.resume()).rejects.toThrow('Retirement unconfirmed');
  expect(operator.isAccepting()).toBe(false);
 });
 it('retains independent media custody uncertainty without hiding it behind a stopped Main',async()=>{
  operator.setRetiredMediaFence(async()=>{throw new Error('Microphone custody unconfirmed');});
  await expect(operator.resume()).rejects.toThrow('Microphone custody unconfirmed');
  const status=await operator.quiesce();
  expect(status.legacyRuntime?.state).toBe('stopped');
  expect(status.retiredMedia.state).toBe('unsettled');
  expect(ownedWorkQuiescent(status)).toBe(false);
 });
});

describe('retained backup allocation classification (real DB)',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();});
 afterEach(async()=>{await f.close();});
 it.each([['stopped','pending'],['stopped','stopped'],['deleted','deleted']])('accepts positively never-allocated %s/%s identities',async(desired,observed)=>{
  const agent=await seedAgent(f);
  await f.db.sql`UPDATE sandboxes SET desired_state=${desired},observed_state=${observed} WHERE id=${agent.sandboxId}`;
  expect(await retainedBackupSandboxes(f.db)).toEqual([expect.objectContaining({id:agent.id,upstream_id:null,never_started:true})]);
 });
 it.each([['deleted','pending'],['deleted','stopped'],['deleted','deleting'],['stopped','deleted'],['running','pending'],['running','running'],['stopped','reconciling']])('rejects unmatched or live-intent %s/%s identities',async(desired,observed)=>{
  const agent=await seedAgent(f);
  await f.db.sql`UPDATE sandboxes SET desired_state=${desired},observed_state=${observed} WHERE id=${agent.sandboxId}`;
  expect((await retainedBackupSandboxes(f.db))[0]!.never_started).toBe(false);
 });
 it('rejects terminal deletion with a durable allocation spec even without upstream identity',async()=>{
  const agent=await seedAgent(f);
  await f.db.sql`UPDATE sandboxes SET desired_state='deleted',observed_state='deleted' WHERE id=${agent.sandboxId}`;
  await f.db.sql`INSERT INTO settings(key,value) VALUES(${'sandbox-spec:'+agent.sandboxId},'{}'::jsonb)`;
  expect((await retainedBackupSandboxes(f.db))[0]!.never_started).toBe(false);
 });
 it.each(['queued','running'] as const)('rejects terminal deletion with a %s run, including active execution',async state=>{
  const agent=await seedAgent(f);await seedRun(f,agent,{state});
  await f.db.sql`UPDATE sandboxes SET desired_state='deleted',observed_state='deleted' WHERE id=${agent.sandboxId}`;
  expect((await retainedBackupSandboxes(f.db))[0]!.never_started).toBe(false);
 });
 it('rejects terminal deletion with historical terminal runs and no active execution',async()=>{
  const agent=await seedAgent(f),run=await seedRun(f,agent);
  await f.db.sql`UPDATE runs SET state='cancelled',completed_at=now() WHERE id=${run}`;
  await f.db.sql`UPDATE sandboxes SET desired_state='deleted',observed_state='deleted' WHERE id=${agent.sandboxId}`;
  expect((await retainedBackupSandboxes(f.db))[0]!.never_started).toBe(false);
 });
 it('does not relabel an allocated deleted sandbox as never started',async()=>{
  const agent=await seedAgent(f);
  await f.db.sql`UPDATE sandboxes SET desired_state='deleted',observed_state='deleted',upstream_id=${randomUUID()} WHERE id=${agent.sandboxId}`;
  expect((await retainedBackupSandboxes(f.db))[0]!.never_started).toBe(false);
 });
});

describe('backup restore operational relocation (fresh DB only)',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();});
 afterEach(async()=>{await f.close();});
 it('restores Main stopped at a new generation without its old ref, releasing only its old reservation and retaining inert transition history',async()=>{
  const mainId=randomUUID(),current=sandboxManifest(mainId);if(current.version!==3)throw new Error('Fixture must be version3');const source=current.main.source;
  await f.db.sql`INSERT INTO main_agents(id,upstream_agent_id,name,owner_id) VALUES(${mainId},'main','Main',${f.ownerId})`;
  for(const [key,value]of [['main-sandbox',source],['main-image-digest',source.imageDigest],['main-host-handoff',{phase:'active_sandbox',source:{identity:'historical'}}],['main-image-transition',{phase:'ready',source}]] as const)await f.db.sql`INSERT INTO settings(key,value) VALUES(${key},${f.db.sql.json(value)})`;
  await f.db.sql`INSERT INTO compute_reservations(resource_kind,resource_id,generation,memory_bytes) VALUES('main',${mainId},${source.generation},${source.memoryMiB*1048576})`;
  await f.db.tx(sql=>restoreOperational(sql,current));
  expect((await f.db.sql`SELECT value FROM settings WHERE key='main-sandbox'`)[0]!.value).toEqual({mainId,generation:source.generation+1,imageDigest:source.imageDigest,cpu:source.cpu,memoryMiB:source.memoryMiB,desired:'stopped'});
  expect((await f.db.sql`SELECT state FROM compute_reservations WHERE resource_kind='main' AND resource_id=${mainId}`)[0]!.state).toBe('released');
  expect(await f.db.sql`SELECT key FROM settings WHERE key IN ('main-host-handoff','main-image-transition')`).toHaveLength(0);
  expect((await f.db.sql`SELECT value FROM settings WHERE key=${'restore-history:'+current.id+':main-host-handoff'}`)[0]!.value).toEqual({phase:'active_sandbox',source:{identity:'historical'}});
  expect((await f.db.sql`SELECT value FROM settings WHERE key='admission'`)[0]!.value).toEqual({accepting:false});
 });
 it('rejects sandbox Main database/image/ref disagreement without rewriting the retained record',async()=>{
  const current=sandboxManifest();if(current.version!==3)throw new Error('Fixture must be version3');const source=current.main.source;
  await f.db.sql`INSERT INTO main_agents(id,upstream_agent_id,name,owner_id) VALUES(${source.mainId},'main','Main',${f.ownerId})`;
  const mismatched={...source,ref:{...source.ref,id:randomUUID()}};
  await f.db.sql`INSERT INTO settings(key,value) VALUES('main-sandbox',${f.db.sql.json(mismatched)}),('main-image-digest',${f.db.sql.json(source.imageDigest)})`;
  await expect(f.db.tx(sql=>restoreOperational(sql,current))).rejects.toThrow('Main manifest/database identity mismatch');
  expect((await f.db.sql`SELECT value FROM settings WHERE key='main-sandbox'`)[0]!.value).toEqual(mismatched);
 });
 it('rejects a stopped-proof marker for a different generation before any runtime adoption',async()=>{
  const id=randomUUID(),homeHash=createHash('sha256').update(f.config.home).digest('hex').slice(0,8),spec={id,generation:4,imageDigests:images};
  await f.store.set('restore-desktop.json',JSON.stringify(RestoredDesktopMarker.parse({...spec,backupId:randomUUID(),homeHash,dataVolume:desktopVolumeNames(id,4,homeHash).data})));
  await expect(assertRestoredDesktopStopped(f.config,{...spec,generation:5})).rejects.toMatchObject({code:'runtime_identity_mismatch'});
 });
 it('cannot treat an absent stopped-proof marker as a known stopped allocation',async()=>{
  await expect(assertRestoredDesktopStopped(f.config,{id:randomUUID(),generation:1,imageDigests:images})).rejects.toMatchObject({code:'ENOENT'});
 });
 it('retains desktop and native work identities but stops/fences execution and revokes devices',async()=>{
  const id=randomUUID(),mainId=randomUUID(),generation=3,source='/synthetic/source-home',hash=createHash('sha256').update(source).digest('hex').slice(0,8),dataVolume=desktopVolumeNames(id,generation,hash).data;
  const spec={id,generation,imageDigests:images},device=randomUUID(),operation=randomUUID();
  await f.db.sql`INSERT INTO main_agents(id,upstream_agent_id,name,owner_id) VALUES(${mainId},'main','Main',${f.ownerId})`;
  await f.db.sql`INSERT INTO main_desktops(id,main_id,owner_id,desired,observed,generation,spec,runtime_ref,mode) VALUES(${id},${mainId},${f.ownerId},'running','stopped',${generation},${f.db.sql.json(spec)},${f.db.sql.json({dataVolume})},'paused')`;
  await f.db.sql`INSERT INTO desktop_operations(request_id,desktop_id,generation,epoch,action,payload_hash) VALUES(${operation},${id},${generation},1,'click',${digest('synthetic')})`;
  await f.db.sql`INSERT INTO compute_reservations(resource_kind,resource_id,generation,memory_bytes) VALUES('desktop',${id},${generation},2147483648)`;
  await f.db.sql`INSERT INTO voice_devices(id,owner_id,name,credential_hash,credential_expires_at) VALUES(${device},${f.ownerId},'Synthetic Mac',${digest(device)},now()+interval '1 day')`;
  await f.db.sql`UPDATE voice_settings SET selected_device_id=${device} WHERE singleton`;
  const a=await seedAgent(f),run=await seedRun(f,a),request=randomUUID();
  await f.db.sql`INSERT INTO main_work_links(request_id,native_session_key,native_session_id,native_execution_run_id,tool_call_id,run_id) VALUES(${request},'native-key','native-id','execution-not-input','tool-call',${run})`;
  const current=BackupManifest.parse({...manifest(),desktop:{state:'stored',...spec,dataVolume,archive:'volumes/desktop-'+id+'.tar',sha256:'a'.repeat(64)}});
  await f.db.tx(sql=>restoreOperational(sql,current));
  const [d]=await f.db.sql`SELECT * FROM main_desktops WHERE id=${id}`;expect(d).toMatchObject({id,generation:generation+1,desired:'stopped',observed:'stopped',mode:'paused',runtime_ref:null});expect(d!.spec).toEqual({...spec,generation:generation+1});
  expect((await f.db.sql`SELECT state FROM desktop_operations WHERE request_id=${operation}`)[0]!.state).toBe('uncertain');
  expect((await f.db.sql`SELECT state FROM compute_reservations WHERE resource_id=${id}`)[0]!.state).toBe('released');
  expect((await f.db.sql`SELECT revoked_at FROM voice_devices WHERE id=${device}`)[0]!.revoked_at).not.toBeNull();
  expect((await f.db.sql`SELECT selected_device_id FROM voice_settings WHERE singleton`)[0]!.selected_device_id).toBeNull();
  expect((await f.db.sql`SELECT state FROM voice_focus WHERE singleton`)[0]!.state).toBe('idle');
  expect((await f.db.sql`SELECT native_execution_run_id,run_id FROM main_work_links WHERE request_id=${request}`)[0]).toMatchObject({native_execution_run_id:'execution-not-input',run_id:run});
  // A subsequent backup of this positively stopped restored identity has no runtime_ref. Its next restore must still preserve the same desktop/data lineage.
  const nextSpec={...spec,generation:generation+1},nextHash=createHash('sha256').update('/synthetic/restored-home').digest('hex').slice(0,8),nextVolume=desktopVolumeNames(id,nextSpec.generation,nextHash).data;
  const next=BackupManifest.parse({...manifest(),source_home:'/synthetic/restored-home',desktop:{state:'stored',...nextSpec,dataVolume:nextVolume,archive:'volumes/desktop-'+id+'.tar',sha256:'b'.repeat(64)}});
  await f.db.tx(sql=>restoreOperational(sql,next));
  expect((await f.db.sql`SELECT id,generation,runtime_ref,desired,mode FROM main_desktops WHERE id=${id}`)[0]).toMatchObject({id,generation:generation+2,runtime_ref:null,desired:'stopped',mode:'paused'});
 });
 it('preserves unresolved source capture custody despite a positive manifest declaration',async()=>{
  const obligation={leaseId:randomUUID(),bootId:randomUUID(),epoch:7,stopAckTokenHash:'a'.repeat(64)};
  await f.db.sql`UPDATE voice_focus SET state='uncertain',capture_obligation=${f.db.sql.json(obligation)} WHERE singleton`;
  await f.db.tx(sql=>restoreOperational(sql,manifest()));
  const [focus]=await f.db.sql`SELECT state,capture_obligation FROM voice_focus WHERE singleton`;expect(focus).toMatchObject({state:'uncertain',capture_obligation:obligation});
 });
 it('makes historical/missing microphone evidence explicitly uncertain, never a new live lease',async()=>{
  await f.db.tx(sql=>restoreOperational(sql,manifest(1)));
  const [focus]=await f.db.sql`SELECT state,lease_id,capture_obligation FROM voice_focus WHERE singleton`;expect(focus).toMatchObject({state:'uncertain',lease_id:null,capture_obligation:null});
  expect((await f.db.sql`SELECT key FROM settings WHERE key='voice-restore-uncertain'`).length).toBe(1);
 });
 it.each([false,true])('replaces rather than duplicates the legacy capture-uncertainty marker (existing marker: %s)',async existing=>{
  const backup=manifest(1),seed:[string,unknown][]=[['admission',{accepting:true}],['compute-capacity',{}]];
  if(existing)seed.push(['voice-restore-uncertain',{backupId:'older-backup'}]);
  for(const [key,value] of seed)await f.db.sql`INSERT INTO settings(key,value) VALUES(${key},${f.db.sql.json(value)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await f.db.tx(sql=>restoreOperational(sql,backup));
  expect((await f.db.sql`SELECT value FROM settings WHERE key='voice-restore-uncertain'`).map(row=>row.value)).toEqual([{backupId:backup.id}]);
  expect((await f.db.sql`SELECT value FROM settings WHERE key='admission'`)[0]!.value).toEqual({accepting:false});
  expect(await f.db.sql`SELECT key FROM settings WHERE key='compute-capacity'`).toHaveLength(0);
 });
 it('rejects desktop manifest/database disagreement before changing durable execution state',async()=>{
  const current=BackupManifest.parse({...manifest(),desktop:{state:'stored',id:randomUUID(),generation:1,imageDigests:images,dataVolume:'synthetic-volume',archive:'volumes/desktop.tar',sha256:'a'.repeat(64)}});
  await expect(f.db.tx(sql=>restoreOperational(sql,current))).rejects.toThrow('Desktop manifest/database identity mismatch');
  expect((await f.db.sql`SELECT state FROM voice_focus WHERE singleton`)[0]!.state).toBe('idle');
 });
 it('snapshots the live Control database read-only with integrity, foreign keys and migration inventory, and never overwrites',async()=>{
  await f.db.sql`INSERT INTO settings(key,value) VALUES('snapshot-proof',${f.db.sql.json({nested:['한글',1]})})`;
  const file=join(f.root,'snapshot.db'),snapshot=await snapshotControlDatabase(f.config.databasePath,file);
  expect(snapshot).toEqual({integrity:'ok',migrations:(await readdir(new URL('../../packages/db/migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort()});
  expect((await stat(file)).mode&0o777).toBe(0o600);
  const copy=new Database(file);try{expect((await copy.sql`SELECT value FROM settings WHERE key='snapshot-proof'`)[0]!.value).toEqual({nested:['한글',1]});}finally{await copy.close();}
  await expect(snapshotControlDatabase(f.config.databasePath,file)).rejects.toThrow();
  expect((await f.db.sql`SELECT count(*) AS n FROM settings WHERE key='snapshot-proof'`)[0]!.n).toBe(1);
 });
});

describe('Linux desktop and voice retirement (real DB, no physical-state inference)',()=>{
 let f:IntegrationFixture,migration:string;
 beforeEach(async()=>{f=await integrationFixture();migration=await readFile(new URL('../../packages/db/migrations/0018_retire_linux_desktop_voice.sql',import.meta.url),'utf8');});
 afterEach(async()=>{await f.close();});
 it('accepts an empty settled installation without changing historical media rows',async()=>{
  const before=await f.db.sql`SELECT * FROM voice_focus`;
  await f.db.sql.unsafe(migration);
  expect(await f.db.sql`SELECT * FROM voice_focus`).toEqual(before);
  expect(await f.db.sql`SELECT * FROM main_desktops`).toHaveLength(0);
 });
 it('refuses unknown capture custody without clearing or revoking its physical obligation',async()=>{
  const obligation={leaseId:randomUUID(),bootId:randomUUID(),epoch:7,stopAckTokenHash:'a'.repeat(64)};
  await f.db.sql`UPDATE voice_focus SET state='uncertain',capture_obligation=${f.db.sql.json(obligation)} WHERE singleton`;
  await expect(f.db.sql.unsafe(migration)).rejects.toThrow('Voice retirement refused');
  expect((await f.db.sql`SELECT state,capture_obligation FROM voice_focus WHERE singleton`)[0]).toMatchObject({state:'uncertain',capture_obligation:obligation});
 });
 it('refuses active speech turns even when microphone focus is idle',async()=>{
  await f.db.sql`INSERT INTO voice_turns(utterance_id,lease_id,epoch,native_session_key,native_session_id) VALUES(${randomUUID()},${randomUUID()},1,'historical-session','historical-id')`;
  await expect(f.db.sql.unsafe(migration)).rejects.toThrow('Voice retirement refused');
  expect((await f.db.sql`SELECT state FROM voice_turns`)[0]!.state).toBe('transcribing');
 });
 it('never releases a held desktop allocation to make retirement pass',async()=>{
  const id=randomUUID();
  await f.db.sql`INSERT INTO compute_reservations(resource_kind,resource_id,generation,memory_bytes) VALUES('desktop',${id},1,2147483648)`;
  await expect(f.db.sql.unsafe(migration)).rejects.toThrow('Linux desktop retirement refused');
  expect((await f.db.sql`SELECT state FROM compute_reservations WHERE resource_id=${id}`)[0]!.state).toBe('held');
 });
 it('refuses a live lease and leaves the owner/agent identity untouched',async()=>{
  const agent=await seedAgent(f),id=randomUUID();
  await f.db.sql`INSERT INTO main_desktops(id,owner_id,lease_agent_id,lease_granted_at) VALUES(${id},${f.ownerId},${agent.id},now())`;
  await expect(f.db.sql.unsafe(migration)).rejects.toThrow('Linux desktop retirement refused');
  expect((await f.db.sql`SELECT lease_agent_id FROM main_desktops WHERE id=${id}`)[0]!.lease_agent_id).toBe(agent.id);
 });
 it('preserves terminal uncertain history after independent physical custody was settled',async()=>{
  const id=randomUUID(),operation=randomUUID();
  await f.db.sql`INSERT INTO main_desktops(id,owner_id) VALUES(${id},${f.ownerId})`;
  await f.db.sql`INSERT INTO voice_turns(utterance_id,lease_id,epoch,native_session_key,native_session_id,state) VALUES(${randomUUID()},${randomUUID()},1,'historical-session','historical-id','uncertain')`;
  await f.db.sql`INSERT INTO desktop_operations(request_id,desktop_id,generation,epoch,action,payload_hash,state,started_at,completed_at) VALUES(${operation},${id},0,1,'click',${digest('historical')},'uncertain',now(),now())`;
  await f.db.sql.unsafe(migration);
  expect((await f.db.sql`SELECT state FROM desktop_operations WHERE request_id=${operation}`)[0]!.state).toBe('uncertain');
  expect((await f.db.sql`SELECT state FROM voice_turns`)[0]!.state).toBe('uncertain');
 });
 it('requires existing positive file-effect settlement without rewriting uncertain history',async()=>{
  const id=randomUUID(),operation=randomUUID();
  await f.db.sql`INSERT INTO main_desktops(id,owner_id) VALUES(${id},${f.ownerId})`;
  await f.db.sql`INSERT INTO desktop_operations(request_id,desktop_id,generation,epoch,action,payload_hash,state,started_at,completed_at) VALUES(${operation},${id},0,1,'desktop.file.import',${digest('historical-file')},'uncertain',now(),now())`;
  await expect(f.db.sql.unsafe(migration)).rejects.toThrow('Linux desktop retirement refused');
  await f.db.sql`UPDATE desktop_operations SET result='{"physicalStopConfirmed":true}'::jsonb WHERE request_id=${operation}`;
  await f.db.sql.unsafe(migration);
  expect((await f.db.sql`SELECT state FROM desktop_operations WHERE request_id=${operation}`)[0]!.state).toBe('uncertain');
 });
});

describe('portable backup guest-computer completeness fence',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();});
 afterEach(async()=>{await f.close();});
 it('permits an installation with no native VM data',async()=>{await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).resolves.toBeUndefined();});
 it('refuses registered native images instead of emitting a backup without their disks',async()=>{
  const id=randomUUID();await f.db.sql`INSERT INTO vz_golden_images(id,metadata) VALUES(${id},'{}'::jsonb)`;
  await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).rejects.toThrow();
  await f.db.sql`DELETE FROM vz_golden_images WHERE id=${id}`;
  await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).resolves.toBeUndefined();
 });
 it('refuses orphaned native bundles even when no database record exists',async()=>{
  await mkdir(join(f.config.home,'vz','instances','orphaned-bundle'),{recursive:true});
  await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).rejects.toThrow();
  await rmdir(join(f.config.home,'vz','instances','orphaned-bundle'));
  await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).resolves.toBeUndefined();
 });
 it('refuses stopped Linux computers rather than silently omitting rootfs and home files',async()=>{
  const id=randomUUID();
  await f.db.sql`INSERT INTO linux_computers(id,spec,volume_name,image_id) VALUES(${id},${f.db.sql.json({id,name:'Backup fixture',goldenImage:randomUUID()})},${'backup-fixture-'+id},${'sha256:'+'a'.repeat(64)})`;
  await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).rejects.toThrow();
  await f.db.sql`DELETE FROM linux_computers WHERE id=${id}`;
  await expect(assertBackupComputerStorageAbsent(f.db,f.config.home)).resolves.toBeUndefined();
 });
});
