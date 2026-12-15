import {createHash} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readdir,readFile,readlink,realpath,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PACKAGE_MANIFEST_FORMAT,PACKAGE_NAME,type PackageManifest} from '@agent-os/contracts/npm-package';
import {hashTree} from '../../scripts/build-npm-package.ts';
import {processIdentity,renderLaunchAgent,renderSystemdUnit} from '../../scripts/services.ts';
import {packageCommand,type CommandOutput} from '../../scripts/agentos-cli/update.ts';
import {defaultSwitchHost,inspectSwitch,type SwitchHost} from '../../scripts/agentos-cli/switch-install.ts';
import {readUpdateSettings} from '../../scripts/agentos-cli/package-release.ts';

/*
 * `agentos switch-install` (scripts/agentos-cli/switch-install.ts) against a fake world: a source checkout and a release bundle on
 * disk, a real SQLite Control database (aos_migrations, native_runs), service records that name this test's own process (so they
 * read as alive exactly like real ones), and a LaunchAgent (macOS) or systemd user unit (Linux) under a temporary HOME. The services
 * themselves are a fake SwitchHost: its `down`/`up`/unit load write and remove those records the way the real ones do.
 * Nothing touches launchctl, systemctl, 127.0.0.1:4310 or the real AgentOS home: the command refuses them under a test runner.
 */

const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const entries={control:'apps/control/src/main.ts','host-bridge':'.build/host-bridge/host-bridge',supervisor:'scripts/agent-os.ts'} as const;
type Name=keyof typeof entries;
const linux=process.platform==='linux';

describe('agentos switch-install',()=>{
 let base:string,home:string,user:string,source:string,bundle:string,current:string,unitPath:string,originalUnit:string;
 let out:string[],err:string[],calls:string[];
 let world:{bundleDropsTable?:boolean;bundleUpFails:boolean;bundleMigrates:boolean;bundleHealthy:boolean;downRefuses:boolean;backupFails:boolean;work:{quiescent:boolean;summary:string}|null;free:number;processes:string[];loaded:'source'|'bundle'|null};
 let identity:{started:string;command:string};

 const privateDir=()=>join(home,'private');
 async function writeRecord(name:Name,root:string,supervision?:'standalone'|'foreground'){
  const path=join(privateDir(),name+'-process.json');
  await writeFile(path,JSON.stringify({pid:process.pid,...identity,executable:'/node',entry:join(root,entries[name]),home,...supervision?{supervision}:{}}),{mode:0o600});
 }
 const removeRecord=(name:Name)=>unlink(join(privateDir(),name+'-process.json')).catch(()=>{});
 const recordRoot=async(name:Name)=>readFile(join(privateDir(),name+'-process.json'),'utf8').then(text=>(JSON.parse(text) as {entry:string}).entry.replace('/'+entries[name],''),()=>null);
 const migrate=(names:string[])=>{const db=new DatabaseSync(join(privateDir(),'agent-os.db'));try{for(const name of names)db.prepare('INSERT INTO aos_migrations(name) VALUES(?)').run(name);}finally{db.close();}};
 const applied=()=>{const db=new DatabaseSync(join(privateDir(),'agent-os.db'),{readOnly:true});try{return (db.prepare('SELECT name FROM aos_migrations ORDER BY name').all() as {name:string}[]).map(row=>row.name);}finally{db.close();}};

 const ok=(stdout=''):CommandOutput=>({code:0,stdout,stderr:''});
 const fail=(stderr:string):CommandOutput=>({code:1,stdout:'',stderr});
 const fakeHost=():Partial<SwitchHost>=>({
  source:async(root,script,args)=>{
   calls.push('source '+script+' '+args.join(' '));
   expect(root).toBe(source);
   if(script==='backup.ts'){const to=args[args.indexOf('--to')+1]!;if(!await stat(join(to,'..')).then(()=>true,()=>false))return fail('ENOENT: no such file or directory, lstat '+join(to,'..'));if(world.backupFails)return fail('Dedicated gateway SQLite state was not found');await mkdir(to);return ok();}
   if(args[0]==='down'){if(world.downRefuses)return fail('Active work: isolated run-1 (running)');await removeRecord('control');await removeRecord('host-bridge');return ok('{"state":"stopped"}');}
   if(args[0]==='up'){if(!await recordRoot('supervisor'))await writeRecord('supervisor',source,'standalone');await writeRecord('host-bridge',source);await writeRecord('control',source);return ok();}
   return fail('unexpected');
  },
  bundle:async args=>{
   calls.push('bundle '+args.join(' '));
   if(args[0]==='up'){
    if(world.bundleMigrates)migrate(['0002_new.sql']);
    if(world.bundleDropsTable){const db=new DatabaseSync(join(privateDir(),'agent-os.db'));db.exec('DROP TABLE native_runs');db.close();}
    if(world.bundleUpFails)return fail('Owned supervisor/control readiness timed out');
    await writeRecord('host-bridge',current);await writeRecord('control',current);return ok();
   }
   if(args[0]==='down'){await removeRecord('control');await removeRecord('host-bridge');return ok();}
   return fail('unexpected');
  },
  unit:async(action,unit)=>{
   calls.push('unit '+action);
   expect(unit.path).toBe(unitPath);
   if(action==='unload'){await removeRecord('supervisor');world.loaded=null;return ok();}
   const text=await readFile(unit.path,'utf8');
   world.loaded=text.includes(join(current,'scripts','agent-os.ts'))?'bundle':'source';
   await writeRecord('supervisor',world.loaded==='bundle'?current:source,'foreground');
   return ok();
  },
  healthy:async()=>{const who=await recordRoot('control');const healthy=who===source||who===current&&world.bundleHealthy;calls.push('health '+(healthy?'ok':'fail'));return {ok:healthy,detail:healthy?'/health/ready 200 (포트 4310)':'/health/ready 503'};},
  work:async()=>world.work,
  freeBytes:async()=>world.free,
  sizeOf:async()=>1_000_000,
  processes:async()=>world.processes,
  sleep:async()=>{await new Promise(next=>setTimeout(next,5));},
 });
 const env=()=>({...process.env,HOME:user,XDG_CONFIG_HOME:join(user,'.config'),AGENTOS_INSTALL_METHOD:''});
 const io=(answer?:string)=>({out:(text:string)=>out.push(text),err:(text:string)=>err.push(text),tty:Boolean(answer),...answer?{ask:async(question:string)=>{out.push(question);return answer;}}:{}});
 const run=async(args:string[],options:{answer?:string;root?:string;host?:Partial<SwitchHost>|null}={})=>packageCommand(['switch-install',...args],{home,root:options.root??await realpath(current),io:io(options.answer),env:env(),
  ...options.host===null?{}:{switchHost:options.host??fakeHost()},userHome:user} as never);

 /** Everything under the temporary world (paths → sha256 / link target), to prove a run changed nothing. */
 async function snapshot(dir=base):Promise<Record<string,string>>{
  const result:Record<string,string>={};
  const walk=async(path:string)=>{
   const info=await lstat(path);
   if(info.isSymbolicLink())result[relative(base,path)]='-> '+await readlink(path);
   else if(info.isDirectory()){for(const name of (await readdir(path)).sort())await walk(join(path,name));}
   else result[relative(base,path)]=sha(await readFile(path))+' '+(info.mode&0o777).toString(8);
  };
  await walk(dir);
  return result;
 }

 async function makeTree(root:string,files:Record<string,string>){for(const [path,text] of Object.entries(files)){await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),text);}}

 beforeEach(async()=>{
  base=await realpath(await mkdtemp(join(tmpdir(),'aos-switch-')));home=join(base,'home');user=join(base,'user');source=join(base,'code','agent-os');
  out=[];err=[];calls=[];
  world={bundleUpFails:false,bundleMigrates:false,bundleHealthy:true,downRefuses:false,backupFails:false,work:{quiescent:true,summary:''},free:500*1073741824,processes:[],loaded:'source'};
  identity=(await processIdentity(process.pid))!;
  // The source checkout (0.1.0, one migration) and its launcher linked as ~/.local/bin/agentos.
  await makeTree(source,{'package.json':JSON.stringify({name:'agent-os',version:'0.1.0'}),'scripts/agent-os.ts':'// source\n','scripts/bin/agentos':'#!/bin/sh\n','node_modules/tsx/dist/loader.mjs':'',
   'packages/db/migrations/0001_init.sql':'CREATE TABLE a(x);\n'});
  await mkdir(join(user,'.local','bin'),{recursive:true});await symlink(join(source,'scripts','bin','agentos'),join(user,'.local','bin','agentos'));
  // The release bundle 0.2.0 (the same migration plus a new one) as <home>/current, with a valid manifest.
  bundle=join(home,'releases','0.2.0','lib','node_modules',...PACKAGE_NAME.split('/'));current=join(home,'current');
  await makeTree(bundle,{'bin/agentos.mjs':'// bundle\n','scripts/agent-os.ts':'// bundle\n','packages/db/migrations/0001_init.sql':'CREATE TABLE a(x);\n','packages/db/migrations/0002_new.sql':'CREATE TABLE b(y);\n'});
  const packageText=JSON.stringify({name:PACKAGE_NAME,version:'0.2.0'});await writeFile(join(bundle,'package.json'),packageText);
  const manifest:PackageManifest={format:PACKAGE_MANIFEST_FORMAT,name:PACKAGE_NAME,version:'0.2.0',builtAt:new Date().toISOString(),sourceHash:'0'.repeat(64),node:'>=24',packageJson:sha(packageText),platforms:[],files:await hashTree(bundle)};
  await writeFile(join(bundle,'manifest.json'),JSON.stringify(manifest));
  await writeFile(join(home,'releases','0.2.0','bundle.json'),JSON.stringify({format:'agentos-bundle/1',name:PACKAGE_NAME,version:'0.2.0',platform:'darwin-arm64'}));
  await symlink(join('releases','0.2.0','lib','node_modules',...PACKAGE_NAME.split('/')),current);
  // The home: configuration, a real database that applied 0001, and the source's live services.
  await mkdir(privateDir(),{recursive:true,mode:0o700});await mkdir(join(base,'vault'));
  await writeFile(join(privateDir(),'config.json'),JSON.stringify({vault:join(base,'vault'),controlPort:4310}),{mode:0o600});
  const db=new DatabaseSync(join(privateDir(),'agent-os.db'));
  db.exec("CREATE TABLE aos_migrations(name text PRIMARY KEY, applied_at text DEFAULT 'now'); CREATE TABLE native_runs(id text, state text);");
  db.prepare('INSERT INTO aos_migrations(name) VALUES(?)').run('0001_init.sql');db.close();
  await writeRecord('supervisor',source,'foreground');await writeRecord('host-bridge',source);await writeRecord('control',source);
  // The service definition the source install wrote, with an extra variable the new one must keep.
  const config={home,privateDir:privateDir()};
  if(linux){unitPath=join(user,'.config','systemd','user','agentos.service');originalUnit=renderSystemdUnit(config as never,{env:{PATH:'/usr/local/bin:/usr/bin'},userHome:user},{root:source}).replace(/^Environment=.*$/m,'Environment="PATH=/usr/local/bin:/usr/bin" "HOME='+user+'" "AGENT_OS_SANDBOX_GATEWAY=off"');}
  else{unitPath=join(user,'Library','LaunchAgents','ai.agent-os.control.plist');originalUnit=renderLaunchAgent(config,{PATH:'/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/bin:/bin',HOME:user,AGENT_OS_SANDBOX_GATEWAY:'off'},{root:source});}
  await mkdir(join(unitPath,'..'),{recursive:true});await writeFile(unitPath,originalUnit,{mode:0o600});
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

 it('detects the source install that runs the home: path, version, install method, live services, its unit and the agentos link',async()=>{
  const plan=await inspectSwitch({home,root:await realpath(current),io:io(),env:env(),userHome:user},{...defaultSwitchHost({home,bundleRoot:bundle,env:env()}),...fakeHost()} as SwitchHost,{stopActive:false,backup:'full'});
  expect(plan.source).toEqual({root:source,version:'0.1.0',installMethod:'source',devMarker:false});
  expect(plan.records.map(item=>[item.name,item.alive,item.fromBundle])).toEqual([['supervisor',true,false],['control',true,false],['host-bridge',true,false]]);
  expect(plan.unit).toMatchObject({path:unitPath,forHome:true,usesCurrent:false,program:join(source,'scripts','agent-os.ts')});
  expect(plan.cli).toEqual({path:join(user,'.local','bin','agentos'),state:'source-link',target:join(source,'scripts','bin','agentos')});
  expect(plan.migrations).toEqual({source:1,bundle:2,applied:1,toApply:['0002_new.sql']});
  expect(plan.checks.filter(check=>check.blocking&&!check.ok)).toEqual([]);
  expect(plan.autoRelease).toBe(true);
  expect(plan.backup.dir).toMatch(/AgentOS Backups\/pre-switch-\d{8}T\d{6}Z$/);
 });

 it('--dry-run prints the checks and the plan and changes nothing (no service, unit or backup command runs)',async()=>{
  const before=await snapshot();
  expect(await run(['--dry-run'])).toBe(0);
  expect(await snapshot()).toEqual(before);
  expect(calls).toEqual([]);
  const text=out.join('\n');
  expect(text).toContain('이 홈을 돌리는 설치: '+source);
  expect(text).toContain('✓ 버전: 번들 0.2.0 ≥ 소스 0.1.0');
  expect(text).toContain('번들 시작 때 새로 적용: 0002_new.sql');
  expect(text).toContain('agent-os.ts down');
  expect(text).toContain('.source.bak');
  expect(text).toContain('점검 통과');
  // --json too.
  out=[];
  expect(await run(['--dry-run','--json'])).toBe(0);
  expect(JSON.parse(out.join('\n'))).toMatchObject({state:'dry_run',ok:true,plan:{source:{root:source}}});
 });

 const refusals:[string,string,()=>Promise<void>,string][]=[
  ['bundle older than the source','version',async()=>{await writeFile(join(source,'package.json'),JSON.stringify({version:'0.3.0'}));},'번들 0.2.0 < 소스 0.3.0'],
  ['a migration only the source has','migrations',async()=>{await writeFile(join(source,'packages','db','migrations','0003_dev.sql'),'x');},'소스에만 있는 마이그레이션: 0003_dev.sql'],
  ['a migration with other content','migrations',async()=>{await writeFile(join(source,'packages','db','migrations','0001_init.sql'),'CREATE TABLE a(z);');},'내용이 다른 마이그레이션: 0001_init.sql'],
  ['a migration the database applied that the bundle does not know','migrations',async()=>{migrate(['0009_future.sql']);},'DB에 적용됐지만 번들이 모르는 마이그레이션: 0009_future.sql'],
  ['too little disk','disk',async()=>{world.free=10_000;},'필요'],
  ['isolated work in progress','work',async()=>{world.work={quiescent:false,summary:'isolated run-1 (running)'};},'isolated run-1 (running)'],
  ['an agent run in progress','work',async()=>{const db=new DatabaseSync(join(privateDir(),'agent-os.db'));db.prepare("INSERT INTO native_runs VALUES('r','running')").run();db.close();},'에이전트 실행 1개'],
  ['Control not answering its operator status','work',async()=>{world.work=null;},'확인하지 못했습니다'],
  ['an upgrade runner running','runner',async()=>{world.processes=['123 node /x/scripts/agent-os.ts upgrade run 0d'];},'돌고 있습니다'],
  ['a source that could not be started again','rollback',async()=>{await rm(join(source,'node_modules'),{recursive:true});},'tsx/dist/loader.mjs'],
 ];
 it.each(refusals)('refuses with nothing changed: %s',async(_label,id,prepare,detail)=>{
  await prepare();
  const before=await snapshot();
  expect(await run(['--yes'])).toBe(1);
  expect(err.join('\n')).toContain('전환하지 않았습니다');
  expect(err.join('\n')).toContain(detail);
  expect(await snapshot()).toEqual(before);
  expect(calls).toEqual([]);
  // The dry run names the same failed check.
  out=[];
  expect(await run(['--dry-run','--json'])).toBe(1);
  expect((JSON.parse(out.join('\n')) as {plan:{checks:{id:string;ok:boolean}[]}}).plan.checks.find(check=>check.id===id)?.ok).toBe(false);
 });

 it('--stop-active lets the source stop isolated work itself (agent-os down --stop-active, backup --stop-active)',async()=>{
  world.work={quiescent:false,summary:'isolated run-1 (running)'};
  expect(await run(['--yes','--stop-active'])).toBe(0);
  expect(calls.filter(call=>call.startsWith('source'))[0]).toMatch(/^source backup\.ts create --to .+ --stop-active$/);
  expect(calls).toContain('source agent-os.ts down --stop-active');
 });

 it('refuses when not run from the active release bundle',async()=>{
  expect(await run(['--dry-run'],{root:source})).toBe(1);
  expect(err.join('\n')).toContain('소스 설치');
 });

 it('switches: backup → source down → unit unloaded and kept → DB snapshot → unit for <home>/current (environment kept) → bundle up → health',async()=>{
  world.bundleMigrates=true;
  expect(await run(['--yes']),err.join('\n')).toBe(0);
  expect(calls).toEqual([
   expect.stringMatching(/^source backup\.ts create --to .+\/AgentOS Backups\/pre-switch-/),
   'source agent-os.ts down','unit unload','unit load','bundle up','health ok']);
  // The unit: the old one kept beside it, the new one runs <home>/current with the same environment.
  expect(await readFile(unitPath+'.source.bak','utf8')).toBe(originalUnit);
  const unit=await readFile(unitPath,'utf8');
  expect(unit).toContain(join(current,'scripts','agent-os.ts'));
  expect(unit).toContain('--preserve-symlinks-main');
  expect(unit).not.toContain(join(source,'scripts'));
  expect(unit).toContain('AGENT_OS_SANDBOX_GATEWAY');
  expect(unit).toContain(linux?'/usr/local/bin:/usr/bin':'/Applications/Docker.app/Contents/Resources/bin');
  // The services are the bundle's now; the database was snapshotted before the bundle migrated it.
  expect(await recordRoot('control')).toBe(current);
  expect(await recordRoot('supervisor')).toBe(current);
  expect(applied()).toEqual(['0001_init.sql','0002_new.sql']);
  const snapshots=await readdir(join(privateDir(),'update-backups'));
  expect(snapshots).toHaveLength(1);expect(snapshots[0]).toMatch(/-source-0\.1\.0$/);
  // ~/.local/bin/agentos runs the bundle; update.auto carries the source's release-tag auto update over.
  const launcher=await readFile(join(user,'.local','bin','agentos'),'utf8');
  expect(launcher).toContain('agentos-install-launcher');expect(launcher).toContain(home);
  expect((await readUpdateSettings(home)).auto).toBe('apply');
  const journal=JSON.parse(await readFile(join(home,'update','switch-install.json'),'utf8'));
  expect(journal).toMatchObject({phase:'switched',source:{root:source,version:'0.1.0'},bundle:{version:'0.2.0'},unit:{path:unitPath,backup:unitPath+'.source.bak'},cli:{previous:join(source,'scripts','bin','agentos'),changed:true}});
  const text=out.join('\n');
  expect(text).toContain('전환 완료');
  expect(text).toContain("ln -sfn '"+join(source,'scripts','bin','agentos')+"'");
  expect(text).toContain('소스 폴더 '+source+' 는 그대로');
  // The source checkout is untouched.
  expect(await stat(join(source,'scripts','agent-os.ts')).then(()=>true)).toBe(true);
  // Running it again: nothing to switch.
  out=[];calls=[];
  expect(await run(['--yes'])).toBe(0);
  expect(out.join('\n')).toContain('이미 이 번들이 돌리고 있습니다');
  expect(calls).toEqual([]);
 });

 it('rolls back when the bundle does not start: bundle down, unit restored, migrated database restored, source started and healthy',async()=>{
  world.bundleMigrates=true;world.bundleUpFails=true;
  expect(await run(['--yes'])).toBe(1);
  expect(calls).toEqual([expect.stringMatching(/^source backup\.ts/),'source agent-os.ts down','unit unload','unit load','bundle up','bundle down --stop-active',
   'unit unload','unit load','source agent-os.ts up','health ok']);
  expect(await readFile(unitPath,'utf8')).toBe(originalUnit);
  expect(await lstat(unitPath+'.source.bak').then(()=>true,()=>false)).toBe(false);
  expect(applied()).toEqual(['0001_init.sql']);
  expect(await recordRoot('control')).toBe(source);
  expect(await recordRoot('supervisor')).toBe(source);
  expect(world.loaded).toBe('source');
  const message=err.join('\n');
  expect(message).toContain('전환 실패 — 소스 설치로 되돌렸습니다.');
  expect(message).toContain('readiness timed out');
  expect(message).toContain('서비스 정의 복원');
  expect(message).toContain('스냅샷으로 복원');
  expect(message).toContain('소스 설치 헬스 확인: /health/ready 200');
  // Nothing of the switch stays: the launcher and the update setting are the source's.
  expect(await readlink(join(user,'.local','bin','agentos'))).toBe(join(source,'scripts','bin','agentos'));
  expect(await lstat(join(privateDir(),'package-update-settings.json')).then(()=>true,()=>false)).toBe(false);
  expect(JSON.parse(await readFile(join(home,'update','switch-install.json'),'utf8')).phase).toBe('rolled_back');
 });

 it('rolls back when the bundle starts but its health check fails (bundle stopped with its own down)',async()=>{
  world.bundleHealthy=false;
  expect(await run(['--yes','--backup','db','--health-timeout','1'])).toBe(1);
  expect(calls).toEqual(['source agent-os.ts down','unit unload','unit load','bundle up','health fail','bundle down --stop-active','unit unload','unit load','source agent-os.ts up','health ok']);
  expect(await readFile(unitPath,'utf8')).toBe(originalUnit);
  expect(applied()).toEqual(['0001_init.sql']);
  expect(err.join('\n')).toContain('DB (바뀌지 않아 그대로)');
 });

 it('changes nothing when the source refuses to stop, and resumes it; or when the full backup fails',async()=>{
  world.downRefuses=true;
  const before=await snapshot(join(user));
  expect(await run(['--yes','--backup','db'])).toBe(1);
  expect(calls).toEqual(['source agent-os.ts down','source agent-os.ts up']);
  expect(err.join('\n')).toContain('정지를 거절');
  expect(await snapshot(join(user))).toEqual(before);
  world.downRefuses=false;world.backupFails=true;calls=[];err=[];
  expect(await run(['--yes'])).toBe(1);
  expect(calls).toEqual([expect.stringMatching(/^source backup\.ts create/)]);
  expect(err.join('\n')).toContain('--backup db');
  expect(await readFile(unitPath,'utf8')).toBe(originalUnit);
  expect(await lstat(join(base,'AgentOS Backups')).then(()=>true,()=>false)).toBe(false);// the empty folder is not left behind
 });

 it('asks before switching (and says development mode ends when the source has .agentos-dev); no terminal needs --yes',async()=>{
  await writeFile(join(source,'.agentos-dev'),'');
  expect(await run([])).toBe(1);
  expect(err.join('\n')).toContain('--yes');
  expect(await run([],{answer:'n'})).toBe(1);
  expect(out.join('\n')).toContain('개발 모드가 아닙니다');
  expect(out.join('\n')).toContain('전환하지 않았습니다');
  expect(calls).toEqual([]);
  expect(await run([],{answer:'y'})).toBe(0);
  expect(out.join('\n')).toContain('개발 모드 꺼짐');
 });

 it('--revert goes back to the source install recorded by the switch (unit, services, agentos link)',async()=>{
  expect(await run(['--yes','--backup','db'])).toBe(0);
  calls=[];out=[];
  expect(await run(['--revert','--yes'])).toBe(0);
  expect(calls).toEqual(['bundle down','unit unload','unit load','source agent-os.ts up','health ok']);
  expect(await readFile(unitPath,'utf8')).toBe(originalUnit);
  expect(await readFile(unitPath+'.bundle.bak','utf8')).toContain(join(current,'scripts','agent-os.ts'));
  expect(await recordRoot('control')).toBe(source);
  expect(await readlink(join(user,'.local','bin','agentos'))).toBe(join(source,'scripts','bin','agentos'));
  expect(out.join('\n')).toContain('0002_new.sql');// the bundle's migration stays in the database
  expect(JSON.parse(await readFile(join(home,'update','switch-install.json'),'utf8')).phase).toBe('reverted');
  expect(await run(['--revert','--yes'])).toBe(1);
 });

 it('same home: the data stays in place and is checked before (dry-run) and after the switch; a pre-SQLite home is refused',async()=>{
  await writeFile(join(base,'vault','note.md'),'# note\n');
  expect(await run(['--dry-run'])).toBe(0);
  let text=out.join('\n');
  expect(text).toContain('✓ 데이터 (같은 홈에서 그대로 읽힘): Control DB (SQLite)');
  expect(text).toContain('DB 마이그레이션 1개 적용됨');
  expect(text).toContain('데이터: 같은 홈이라 옮기거나 복사하지 않습니다');
  // A path into the source checkout in private/*.json is reported (not blocking).
  await writeFile(join(privateDir(),'automations.json'),JSON.stringify({cwd:join(source,'tmp')}),{mode:0o600});
  out=[];expect(await run(['--dry-run'])).toBe(0);
  expect(out.join('\n')).toContain('private/automations.json 에 소스 폴더 경로');
  // After the switch: rows per table compared.
  out=[];expect(await run(['--yes','--backup','db'])).toBe(0);
  text=out.join('\n');
  expect(text).toMatch(/데이터: 테이블 2개 · 행 \d+개 그대로/);
  // Pre-SQLite: no SQLite database and a postgresPort in config.json.
  await rm(join(privateDir(),'agent-os.db'));
  await writeFile(join(privateDir(),'config.json'),JSON.stringify({vault:join(base,'vault'),controlPort:4310,postgresPort:15432}),{mode:0o600});
  const plan=await inspectSwitch({home,root:await realpath(current),io:io(),env:env(),userHome:user},{...defaultSwitchHost({home,bundleRoot:bundle,env:env()}),...fakeHost()} as SwitchHost,{stopActive:false,backup:'db'});
  expect(plan.checks.find(check=>check.id==='data')).toMatchObject({ok:false,detail:expect.stringContaining('migrate-postgres-to-sqlite')});
 });

 it('rolls back when a table is gone after the bundle started (data check)',async()=>{
  world.bundleDropsTable=true;
  expect(await run(['--yes','--backup','db'])).toBe(1);
  expect(err.join('\n')).toContain('사라진 테이블: native_runs');
  expect(err.join('\n')).toContain('DB (바뀌어 있어 스냅샷으로 복원');
  expect(await recordRoot('control')).toBe(source);
  expect(await readFile(unitPath,'utf8')).toBe(originalUnit);
  const db=new DatabaseSync(join(privateDir(),'agent-os.db'),{readOnly:true});
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='native_runs'").all()).toHaveLength(1);db.close();
 });

 /** Data of the home for export/import: secrets, conversations, a vault, a workspace with a symlink, a VZ disk. */
 async function fillHome(){
  await writeFile(join(privateDir(),'auth-secret'),'secret-1',{mode:0o600});
  await mkdir(join(privateDir(),'model-providers'),{mode:0o700});await writeFile(join(privateDir(),'model-providers','anthropic.json'),JSON.stringify({key:'keychain:agentos/anthropic',home}),{mode:0o600});
  await writeFile(join(privateDir(),'control.log'),'log\n',{mode:0o600});
  await writeFile(join(base,'vault','note.md'),'# note\n');
  await mkdir(join(home,'native-agent','sessions'),{recursive:true});await writeFile(join(home,'native-agent','sessions','s1.jsonl'),'{"role":"user"}\n');
  await mkdir(join(home,'native-workspace','proj'),{recursive:true});await writeFile(join(home,'native-workspace','proj','a.txt'),'a');await symlink('a.txt',join(home,'native-workspace','proj','link'));
  await mkdir(join(home,'vz'),{recursive:true});await writeFile(join(home,'vz','disk.img'),'disk');
  const db=new DatabaseSync(join(privateDir(),'agent-os.db'));db.prepare("INSERT INTO native_runs VALUES(?, 'succeeded')").run(join(home,'native-workspace','proj'));db.close();
 }
 const exportDir=()=>join(base,'export');

 it('--export --partial: services stopped by their own install, owner-only copy, DB snapshot, export.json lists what is left out; services back up',async()=>{
  await fillHome();
  expect(await run(['--export',exportDir(),'--partial'])).toBe(0);
  expect(calls).toEqual(['source agent-os.ts down','source agent-os.ts up','health ok']);
  expect(await recordRoot('control')).toBe(source);
  const manifest=JSON.parse(await readFile(join(exportDir(),'export.json'),'utf8'));
  expect(manifest).toMatchObject({format:'agentos-home-export/1',kind:'partial',source_home:home,source_vault:join(base,'vault'),install:{root:source,version:'0.1.0'},migrations:['0001_init.sql'],secret_refs:{keychain:1}});
  expect(manifest.skipped.map((item:{what:string})=>item.what)).toEqual(expect.arrayContaining(['작업 폴더','VZ 게스트·Linux 컴퓨터 디스크']));
  expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining(['private/agent-os.db','private/auth-secret','private/model-providers/anthropic.json','vault/note.md','native-agent/sessions/s1.jsonl']));
  expect(Object.keys(manifest.files).some(path=>path.endsWith('.log')||path.endsWith('-process.json')||path.startsWith('vz/')||path.startsWith('native-workspace/'))).toBe(false);
  // Owner-only permissions on secrets and folders.
  expect((await stat(join(exportDir(),'private','auth-secret'))).mode&0o777).toBe(0o600);
  expect((await stat(join(exportDir(),'private','model-providers'))).mode&0o777).toBe(0o700);
  expect((await stat(exportDir())).mode&0o777).toBe(0o700);
  const text=out.join('\n');
  expect(text).toContain('넘어가지 않는 것');expect(text).toContain('keychain 1곳');expect(text).toContain('--import');
  // --with-workspace keeps the workspace, symlinks included.
  calls=[];out=[];
  expect(await run(['--export',join(base,'export2'),'--partial','--with-workspace'])).toBe(0);
  expect(await readlink(join(base,'export2','native-workspace','proj','link'))).toBe('a.txt');
  // A destination inside the home or not empty is refused.
  expect(await run(['--export',join(home,'x'),'--partial'])).toBe(1);
  expect(await run(['--export',exportDir(),'--partial'])).toBe(1);
  expect(err.join('\n')).toContain('비어 있지 않습니다');
 });

 it('--export (full) uses backup.ts; when backup.ts refuses, nothing is left and --partial is offered with what it leaves out',async()=>{
  world.backupFails=true;
  expect(await run(['--export',exportDir()])).toBe(1);
  const text=err.join('\n');
  expect(text).toContain('전체 백업이 거절되었습니다');expect(text).toContain('Dedicated gateway SQLite state');
  expect(text).toContain('--partial');expect(text).toContain('넘어가지 않는 것: VZ 게스트');
  expect(await lstat(exportDir()).then(()=>true,()=>false)).toBe(false);
  expect(calls).toEqual([expect.stringMatching(/^source backup\.ts create --to .+\/export\/backup$/)]);
  // backup.ts succeeding: export.json points at it.
  world.backupFails=false;calls=[];out=[];
  const host=fakeHost();
  const withManifest:Partial<SwitchHost>={...host,source:async(root,script,args,timeoutMs)=>{const result=await host.source!(root,script,args,timeoutMs);if(script==='backup.ts')await writeFile(join(args[args.indexOf('--to')+1]!,'manifest.json'),JSON.stringify({control_database:{file:'databases/agent-os.db',migrations:['0001_init.sql']},files:{}}));return result;}};
  expect(await run(['--export',exportDir()],{host:withManifest})).toBe(0);
  expect(JSON.parse(await readFile(join(exportDir(),'export.json'),'utf8'))).toMatchObject({kind:'full',root:'backup',migrations:['0001_init.sql']});
 });

 it('--export (full) on a home the bundle already runs: backup.ts of the bundle by its real path; exit 0 without a manifest is a failure',async()=>{
  // The bundle runs the home (after a switch): records name <home>/current.
  for(const name of ['supervisor','control','host-bridge'] as const)await writeRecord(name,current,name==='supervisor'?'foreground':undefined);
  await unlink(unitPath);
  const roots:string[]=[];let writeManifest=false;
  const host:Partial<SwitchHost>={...fakeHost(),source:async(root,script,args)=>{roots.push(root+' '+script);const to=args[args.indexOf('--to')+1]!;await mkdir(to);if(writeManifest)await writeFile(join(to,'manifest.json'),JSON.stringify({control_database:{file:'databases/agent-os.db',migrations:['0001_init.sql']},files:{}}));return ok();}};
  expect(await run(['--export',exportDir()],{host})).toBe(1);
  expect(err.join('\n')).toContain('manifest.json 이 없습니다');
  expect(roots).toEqual([await realpath(bundle)+' backup.ts']);
  expect(await lstat(exportDir()).then(()=>true,()=>false)).toBe(false);
  writeManifest=true;err=[];
  expect(await run(['--export',exportDir()],{host})).toBe(0);
  expect(out.join('\n')).toContain('번들이 실행');
 });

 it('--import into a fresh bundle home: checks (dry-run changes nothing), copies owner-only, rewrites the vault and the old home path, refuses a home with data or a changed file',async()=>{
  await fillHome();
  expect(await run(['--export',exportDir(),'--partial'])).toBe(0);
  // The new machine: a bundle install (install.sh) with no data yet.
  const home2=join(base,'home2');await mkdir(home2,{mode:0o700});
  await cp(join(home,'releases'),join(home2,'releases'),{recursive:true,verbatimSymlinks:true});
  await symlink(join('releases','0.2.0','lib','node_modules',...PACKAGE_NAME.split('/')),join(home2,'current'));
  const imp=async(args:string[])=>packageCommand(['switch-install',...args],{home:home2,root:await realpath(join(home2,'current')),io:io(),env:env(),switchHost:fakeHost(),userHome:user} as never);
  out=[];err=[];calls=[];
  // The vault was outside the home and is still there (same machine in this test): --vault is needed.
  expect(await imp(['--import',exportDir(),'--dry-run'])).toBe(1);
  expect(out.join('\n')).toContain('비어 있지 않습니다 — --vault');
  const vault2=join(base,'vault2');
  const before=await snapshot(home2);
  out=[];expect(await imp(['--import',exportDir(),'--dry-run','--vault',vault2])).toBe(0);
  expect(await snapshot(home2)).toEqual(before);
  expect(out.join('\n')).toContain('✓ 내보낸 파일 확인 (sha256)');
  expect(out.join('\n')).toContain('넘어오지 않은 것');
  out=[];expect(await imp(['--import',exportDir(),'--vault',vault2,'--yes','--start'])).toBe(0);
  expect(calls).toEqual(['bundle up','health ok']);
  expect(await readFile(join(home2,'private','auth-secret'),'utf8')).toBe('secret-1');
  expect((await stat(join(home2,'private','auth-secret'))).mode&0o777).toBe(0o600);
  expect((await stat(join(home2,'private'))).mode&0o777).toBe(0o700);
  expect(await readFile(join(vault2,'note.md'),'utf8')).toBe('# note\n');
  expect(await readFile(join(home2,'native-agent','sessions','s1.jsonl'),'utf8')).toContain('user');
  expect(JSON.parse(await readFile(join(home2,'private','config.json'),'utf8')).vault).toBe(vault2);
  expect(JSON.parse(await readFile(join(home2,'private','model-providers','anthropic.json'),'utf8')).home).toBe(home);// only top-level private/*.json are rewritten
  const db=new DatabaseSync(join(home2,'private','agent-os.db'),{readOnly:true});expect((db.prepare('SELECT name FROM aos_migrations').all() as unknown[]).length).toBe(1);db.close();
  expect(out.join('\n')).toContain('DB 안의 옛 홈 경로 1곳은 그대로');
  // A second import into a home with data is refused; so is a changed file.
  out=[];expect(await imp(['--import',exportDir(),'--vault',join(base,'vault3'),'--yes'])).toBe(1);
  expect(out.join('\n')).toContain('데이터가 있는 홈에는 가져오지 않습니다');
  await writeFile(join(exportDir(),'vault','note.md'),'changed');
  const home3=join(base,'home3');await mkdir(home3);await cp(join(home2,'releases'),join(home3,'releases'),{recursive:true,verbatimSymlinks:true});await symlink(join('releases','0.2.0','lib','node_modules',...PACKAGE_NAME.split('/')),join(home3,'current'));
  out=[];expect(await packageCommand(['switch-install','--import',exportDir(),'--vault',join(base,'vault3'),'--yes'],{home:home3,root:await realpath(join(home3,'current')),io:io(),env:env(),switchHost:fakeHost(),userHome:user} as never)).toBe(1);
  expect(out.join('\n')).toContain('vault/note.md (내용 다름)');
  expect(await lstat(join(home3,'private')).then(()=>true,()=>false)).toBe(false);
 });

 it('nothing to switch when no other install runs the home',async()=>{
  for(const name of ['supervisor','control','host-bridge'] as const)await removeRecord(name);
  await unlink(unitPath);
  expect(await run(['--yes'])).toBe(0);
  expect(out.join('\n')).toContain('다른 설치가 돌리고 있지 않습니다');
  expect(calls).toEqual([]);
 });

 it('under a test runner never reaches the real launchctl/systemctl, service commands or the real AgentOS home',async()=>{
  expect(await run(['--dry-run'],{host:null})).toBe(1);
  expect(err.join('\n')).toContain('테스트 실행 중에는');
  const host=defaultSwitchHost({home,bundleRoot:bundle,env:env()});
  await expect(host.unit('unload',{kind:linux?'systemd':'launchd',path:unitPath})).rejects.toThrow(/테스트 실행 중에는 실제 (launchctl|systemctl)/);
  await expect(host.source(source,'agent-os.ts',['down'],1000)).rejects.toThrow('테스트 실행 중에는');
  await expect(host.bundle(['up'],1000)).rejects.toThrow('테스트 실행 중에는');
  const realHome=linux?join(process.env.HOME??'',`.local/share/agentos`):join(process.env.HOME??'','Library','Application Support','AgentOS');
  err=[];
  expect(await packageCommand(['switch-install','--dry-run'],{home:realHome,root:await realpath(current),io:io(),env:env(),switchHost:fakeHost()} as never)).toBe(1);
  expect(err.join('\n')).toContain('테스트 실행 중에는');
 });
});
