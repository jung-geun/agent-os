import {installRescue} from '../rescue-runtime.mjs';
import {createHash} from 'node:crypto';
import {chmod,lstat,mkdir,open,readFile,readlink,realpath,rename,rmdir,statfs,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {resolveEntry} from '../entry-command.ts';
import {parseArgs} from 'node:util';
import {updateSettingsFile} from '@agent-os/contracts/npm-package';
import {devMarkerFile} from '../../apps/control/src/dev-mode.ts';
import {detectInstallMethod,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {compareSemver} from '../../apps/control/src/package-registry.ts';
import {command} from '../doctor.ts';
import {launchAgentEnvironment,renderLaunchAgent,renderSystemdUnit} from '../services.ts';
import {ownsEntry,pidDead,runnerRunning,serviceNames,serviceState,type ServiceName} from './doctor.ts';
import {currentLink,readCurrent,updateDir,verifyManifest,withUpdateLock,writeUpdateSettings} from './package-release.ts';
import {activeAgentRuns,appliedMigrations,readDatabase,defaultRunner,defaultServices,migrationFiles,releaseCli,restoreDatabase,serviceDefinition,snapshotDatabase,type CommandOutput,type CommandRunner,type UpdateDeps} from './update.ts';

/*
 * `agentos switch-install`: moves an AgentOS home from the source install (a checkout such as ~/code/agent-os) that runs it today to
 * the release-bundle install (<home>/current, scripts/install.sh) this command belongs to. The data stays where it is; only which code
 * runs it changes. Run it with the bundle's agentos (after install.sh); `--dry-run` first.
 *
 * Why it exists: every service command refuses when the services of a home were started by another install (doctor-fix.ts
 * requireOwnInstall: "이 홈의 서비스는 다른 설치(...)에서 시작되었습니다"), and `install-service` refuses to replace a unit another
 * install wrote. Both checks stay as they are; this command is the one explicit way across, and it goes through each install's own
 * tools:
 *   checks   (nothing changed) the other install, its version and install method; bundle version ≥ source version; every source
 *            migration is in the bundle with the same content and every migration the database applied is known to the bundle;
 *            disk space; no isolated work or agent run in progress (Control's operator status, the upgrade runner's agent-run check;
 *            --stop-active lets the source's `down` stop isolated work); no upgrade runner running; the source can be started again.
 *   backup   the upgrade runner's backup step (scripts/backup.ts createBackup, run by the source install while it is up) into
 *            <home's parent>/AgentOS Backups/pre-switch-<time>/ (--backup db skips it), and after the stop the `agentos update`
 *            database snapshot (private/update-backups/) that an automatic rollback puts back.
 *   switch   source `agent-os down` → its LaunchAgent / systemd user unit unloaded and kept as <unit>.source.bak → the same unit
 *            written for <home>/current (its environment kept: PATH, AGENT_OS_SANDBOX_GATEWAY=…) and loaded → the bundle's
 *            `agentos up` (migrations run there) → /health/ready → ~/.local/bin/agentos checked to run the bundle.
 *   rollback any failure after the stop: bundle `down` → new unit unloaded, the source unit put back → the database snapshot put back
 *            when it changed (a migration ran) → the source unit loaded and its `agent-os up` → /health/ready; everything reported.
 * The source checkout is never deleted (the owner removes it later). <home>/update/switch-install.json records what was done;
 * `agentos switch-install --revert` uses it to go back to the source install later (the database is left as it is then).
 * Under a test runner (VITEST) the real launchctl/systemctl and service commands and the real AgentOS home are refused.
 */

export const switchUsage=`agentos switch-install — 이 홈을 소스 설치에서 이 릴리스 번들 설치로 옮기기 (데이터는 그대로)

  agentos switch-install --dry-run       점검과 계획만 출력 (아무것도 바꾸지 않음) — 먼저 이것부터
  agentos switch-install [--yes]         전환 (터미널이면 확인을 묻고, 아니면 --yes 필요)
  agentos switch-install --revert [--yes]  전환 기록(<홈>/update/switch-install.json)대로 소스 설치로 되돌리기 (DB는 그대로)

  다른 홈·다른 기계로 옮길 때 (같은 홈이면 필요 없음: 데이터는 제자리):
  agentos switch-install --export DIR [--partial] [--with-workspace] [--stop-active]
                                         데이터 내보내기. 기본은 업그레이드 실행기와 같은 전체 백업(scripts/backup.ts);
                                         백업이 거절하면(게이트웨이 상태 없음, VZ·Linux 컴퓨터, 진행 중 호스트 작업 …) 이유와 함께
                                         --partial(서비스 정지 → owner-only 복사 → 다시 시작)을 안내. 빠지는 것은 DIR/export.json 에
  agentos switch-install --import DIR [--dry-run] [--vault PATH] [--start] [--yes]
                                         새 기계의 번들 설치(빈 홈)로 가져오기: sha256 확인 → 마이그레이션 확인 → 복사 → 경로 갱신
                                         → --start 면 agentos up(마이그레이션) + 헬스 확인
  옵션: --stop-active        진행 중인 격리 작업을 멈추고 진행 (없으면 진행 중 작업이 있을 때 거절)
        --backup full|db     full(기본): 업그레이드 실행기와 같은 전체 백업(<홈 상위>/AgentOS Backups/pre-switch-…) + DB 스냅샷
                             db: DB 스냅샷(private/update-backups)만 (전체 백업이 이 환경에서 안 될 때)
        --health-timeout 초  /health/ready 대기 (기본 180)    --json  결과를 JSON으로`;

export interface Health {ok:boolean;detail:string}
export interface WorkState {quiescent:boolean;summary:string}
export interface UnitRef {kind:'launchd'|'systemd';path:string}
/** Every effect the switch has outside its own files. Tests pass fakes; the defaults refuse to run under a test runner. */
export interface SwitchHost {
 /** The source install's own tool: <node> --import <root>/node_modules/tsx/dist/loader.mjs <root>/scripts/<script> …args --home <home>. */
 source(root:string,script:'agent-os.ts'|'backup.ts',args:string[],timeoutMs:number):Promise<CommandOutput>;
 /** The active release's agentos (this bundle). */
 bundle(args:string[],timeoutMs:number):Promise<CommandOutput>;
 /** launchctl bootstrap|bootout (macOS) / systemctl --user enable --now|disable --now (Linux). */
 unit(action:'load'|'unload',unit:UnitRef):Promise<CommandOutput>;
 healthy(timeoutMs:number):Promise<Health>;
 /** Control's operator status (changes nothing); null when Control does not answer. */
 work():Promise<WorkState|null>;
 freeBytes(path:string):Promise<number>;
 sizeOf(paths:string[]):Promise<number>;
 processes():Promise<string[]>;
 sleep(ms:number):Promise<void>;
}
export type SwitchDeps=UpdateDeps&{switchHost?:Partial<SwitchHost>|undefined;userHome?:string|undefined};

const describe=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/\s+$/,'');
const tail=(text:string,lines=12)=>text.trim().split('\n').slice(-lines).join('\n');
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
const gb=(bytes:number)=>(bytes/1073741824).toFixed(1)+' GB';
const json=(value:unknown)=>JSON.stringify(value,null,2);
const stampOf=(time:number)=>new Date(time).toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z');
const underTest=(env:NodeJS.ProcessEnv)=>Boolean(env.VITEST||env.VITEST_WORKER_ID);
const realUserHome=()=>{try{return homedir();}catch{return '';}};
/** The AgentOS home of the real account (not the one a test put in HOME). */
const realAgentHome=()=>process.platform==='linux'?join(realUserHome(),'.local','share','agentos'):join(realUserHome(),'Library','Application Support','AgentOS');
const sha=(text:Buffer)=>createHash('sha256').update(text).digest('hex');

/** The real host: each install's own CLI, launchctl/systemctl, Control's operator status. */
export function defaultSwitchHost(deps:{home:string;bundleRoot:string;env:NodeJS.ProcessEnv;run?:CommandRunner}):SwitchHost{
 const {home,bundleRoot,env}=deps,run=deps.run??defaultRunner;
 const refuseUnderTest=(what:string)=>{if(underTest(env))throw new Error('테스트 실행 중에는 실제 '+what+'을(를) 쓰지 않습니다 (가짜 SwitchHost를 주세요)');};
 const uid=String(process.getuid?.()??'');
 return {
  source:async(root,script,args,timeoutMs)=>{refuseUnderTest('소스 설치 명령');return run(process.execPath,[...resolveEntry(root,'scripts/'+script).args,...args,'--home',home],{cwd:root,timeoutMs,env:{...env,AGENT_OS_HOME:home}});},
  bundle:async(args,timeoutMs)=>{refuseUnderTest('번들 agentos');return releaseCli(home,run,env)(bundleRoot,args,timeoutMs);},
  unit:async(action,unit)=>{
   refuseUnderTest(unit.kind==='launchd'?'launchctl':'systemctl');
   if(unit.kind==='launchd'){
    const loaded=(await run('/bin/launchctl',['print','gui/'+uid+'/ai.agent-os.control'],{timeoutMs:30_000,env})).code===0;
    if(action==='unload'&&!loaded)return {code:0,stdout:'not loaded',stderr:''};
    if(action==='load'&&loaded)return {code:0,stdout:'already loaded',stderr:''};
    return run('/bin/launchctl',[action==='load'?'bootstrap':'bootout','gui/'+uid,unit.path],{timeoutMs:240_000,env});
   }
   if(action==='load'){const reload=await run('systemctl',['--user','daemon-reload'],{timeoutMs:60_000,env});if(reload.code!==0)return reload;return run('systemctl',['--user','enable','--now','agentos.service'],{timeoutMs:240_000,env});}
   const result=await run('systemctl',['--user','disable','--now','agentos.service'],{timeoutMs:240_000,env});
   await run('systemctl',['--user','daemon-reload'],{timeoutMs:60_000,env});
   return result;
  },
  healthy:timeoutMs=>defaultServices(home,run,env).healthy(timeoutMs),
  work:async()=>{
   try{
    const {loadConfig}=await import('../../apps/control/src/config.ts');
    const services=await import('../services.ts');
    const state=await services.operator(await loadConfig(home));
    return {quiescent:services.ownedWorkQuiescent(state),summary:services.activeWorkSummary(state)};
   }catch{return null;}
  },
  freeBytes:async path=>{const info=await statfs(path);return Number(info.bavail)*Number(info.bsize);},
  sizeOf:async paths=>{
   let total=0;
   for(const path of paths){if(!await exists(path))continue;const result=await run('du',['-sk',path],{timeoutMs:600_000,env});const kb=Number(result.stdout.split(/\s/)[0]);if(Number.isFinite(kb))total+=kb*1024;}
   return total;
  },
  processes:async()=>{const result=await command('/bin/ps',['-axo','pid=,command='],{timeout:5000});return result.code===0?result.stdout.split('\n').map(line=>line.trim()).filter(Boolean):[];},
  sleep:ms=>new Promise(next=>setTimeout(next,ms)),
 };
}

// ---- what is there ----
export interface Check {id:string;title:string;ok:boolean;detail:string;blocking:boolean}
export interface SwitchPlan {
 home:string;
 bundle:{root:string;current:string;version:string;name:string};
 source:{root:string;version:string|null;installMethod:string;devMarker:boolean}|null;
 records:{name:ServiceName;pid:number;entry:string;alive:boolean;fromBundle:boolean;supervision:string|null}[];
 unit:(UnitRef&{program:string|null;forHome:boolean;usesCurrent:boolean;environment:Record<string,string>|string[]})|null;
 cli:{path:string;state:'bundle'|'source-link'|'missing'|'other';target:string|null};
 migrations:{source:number;bundle:number;applied:number|null;toApply:string[]};
 controlAlive:boolean;
 checks:Check[];
 data:DataReport;
 backup:{mode:'full'|'db';dir:string|null};
 autoRelease:boolean|null;
}

const installOf=(entry:string)=>entry.replace(/\/(apps\/control\/src\/main\.ts|scripts\/agent-os\.ts|\.build\/host-bridge\/host-bridge|apps\/host-bridge\/src\/main\.ts)$/,'');
const withSep=(path:string)=>path.endsWith(sep)?path:path+sep;
async function packageVersion(root:string){return readFile(join(root,'package.json'),'utf8').then(text=>(JSON.parse(text) as {version?:string}).version??null,()=>null);}
/** EnvironmentVariables of a LaunchAgent, or the Environment= lines of a systemd unit. */
async function unitEnvironment(unit:UnitRef):Promise<Record<string,string>|string[]>{
 const text=await readFile(unit.path,'utf8').catch(()=>'');
 return unit.kind==='launchd'?launchAgentEnvironment(text):text.split('\n').filter(line=>line.startsWith('Environment='));
}
/** The environment the services run with, for the CLIs this command starts (PATH from the unit first: Docker on macOS). */
function cliEnvironment(env:NodeJS.ProcessEnv,unit:{environment:Record<string,string>|string[]}|null):NodeJS.ProcessEnv{
 if(!unit||Array.isArray(unit.environment))return env;
 const {PATH:path,HOME:_home,...rest}=unit.environment;
 return {...env,...rest,PATH:[path,env.PATH].filter(Boolean).join(':')};
}

async function cliState(path:string,home:string):Promise<SwitchPlan['cli']>{
 const info=await lstat(path).catch(()=>null);
 if(!info)return {path,state:'missing',target:null};
 if(info.isSymbolicLink()){
  const target=resolve(dirname(path),await readlink(path));
  const real=await realpath(target).catch(()=>target),bundles=[await realpath(join(home,'releases')).catch(()=>join(home,'releases')),join(home,'current'),join(home,'releases')];
  if(bundles.some(dir=>withSep(real).startsWith(withSep(dir))||withSep(target).startsWith(withSep(dir))))return {path,state:'bundle',target};
  return {path,state:/(^|\/)scripts\/bin\/agentos$/.test(target)?'source-link':'other',target};
 }
 const text=info.isFile()?await readFile(path,'utf8').catch(()=>''):'';
 return {path,state:text.includes('agentos-install-launcher')?'bundle':'other',target:null};
}

// ---- the data of the home (it stays where it is; the bundle must read all of it) ----
export interface DataReport {ok:boolean;detail:string;warnings:string[];items:{what:string;path:string;bytes:number|null}[]}
const sizeOfFile=(path:string)=>stat(path).then(info=>info.size,()=>null);
/**
 * Where the home's data lives and whether the bundle reads it unchanged: the Control database (SQLite; a pre-SQLite home whose data is
 * still in PostgreSQL is refused, as `agentos up` would), private/ (settings, secrets, upgrade-releases.json, update state), the vault
 * (config.json), native-agent/ (conversations), native-workspace/, library/, artifacts/, vz/ and the Docker volumes of Mem0 (named by
 * the fixed Compose project "agent-os", so they do not depend on the install folder; the bundle must ship infra/compose.yaml).
 * Absolute paths into the source checkout in private/*.json are reported: they keep working while the checkout exists.
 */
export async function inspectData(home:string,bundleRoot:string,sourceRoot:string|null,config:{vault?:string;postgresPort?:number}):Promise<DataReport>{
 const privateDir=join(home,'private'),problems:string[]=[],warnings:string[]=[],items:DataReport['items']=[];
 const db=join(privateDir,'agent-os.db'),hasDb=await exists(db);
 if(!hasDb&&config.postgresPort!==undefined)problems.push('SQLite 이전 설치(Control 데이터가 아직 PostgreSQL에 있음): 먼저 소스 설치에서 scripts/migrate-postgres-to-sqlite.ts 로 옮기세요');
 items.push({what:'Control DB (SQLite)',path:db,bytes:hasDb?await sizeOfFile(db):null});
 const vault=config.vault??null;
 if(vault){
  const present=await stat(vault).then(info=>info.isDirectory(),()=>false);
  if(!present)problems.push('vault 폴더가 없습니다: '+vault);
  items.push({what:'vault',path:vault,bytes:null});
  if(sourceRoot&&withSep(resolve(vault)).startsWith(withSep(sourceRoot)))warnings.push('vault가 소스 폴더 안에 있음 ('+vault+')');
 }
 for(const [what,name] of [['비공개 설정·비밀값','private'],['대화 기록','native-agent'],['작업 폴더','native-workspace'],['라이브러리','library'],['산출물','artifacts'],['VZ 게스트','vz']] as const){
  const path=join(home,name);if(await exists(path))items.push({what,path,bytes:null});
 }
 const mem0=await exists(join(privateDir,'mem0-api-key'));
 if(mem0&&!await exists(join(bundleRoot,'infra','compose.yaml')))problems.push('Mem0(Docker)를 쓰는데 번들에 infra/compose.yaml 이 없습니다');
 if(mem0)items.push({what:'Mem0 Docker 볼륨 (Compose 프로젝트 agent-os, 이름 고정)',path:'docker:agent-os_*',bytes:null});
 if(sourceRoot){
  const names=await import('node:fs/promises').then(fs=>fs.readdir(privateDir)).catch(()=>[] as string[]);
  // Process records and supervisor state are rewritten by the services themselves: not data.
  for(const name of names.filter(item=>item.endsWith('.json')&&!item.endsWith('-process.json')&&item!=='supervisor-state.json').sort()){
   const text=await readFile(join(privateDir,name),'utf8').catch(()=>'');
   if(text.includes(withSep(sourceRoot))||text.includes(JSON.stringify(withSep(sourceRoot)).slice(1,-1)))warnings.push('private/'+name+' 에 소스 폴더 경로');
  }
 }
 const migrations=hasDb?await appliedMigrations(home):null;
 const detail=problems.length?problems.join(' · '):items.map(item=>item.what+(item.bytes!==null?' '+(item.bytes/1048576).toFixed(1)+' MB':'')).join(', ')+(migrations?' (DB 마이그레이션 '+migrations.length+'개 적용됨)':'')+' — 모두 홈·설정 경로에 있어 번들이 그대로 읽습니다 (옮기거나 복사하지 않음)';
 return {ok:!problems.length,detail,warnings,items};
}
/** Rows per table of the Control database (read-only), for the check after the switch; null without a readable database. */
export const tableCounts=(home:string)=>readDatabase(home,db=>{
 const tables=(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string}[]).map(row=>row.name);
 const counts:Record<string,number>={};
 for(const name of tables){try{counts[name]=Number((db.prepare('SELECT count(*) AS n FROM "'+name.replaceAll('"','""')+'"').get() as {n:number}).n);}catch{/* virtual table */}}
 return counts;
});
/** Tables with fewer rows after than before (a migration or Control's own cleanup may explain it; reported, never rolled back). */
export function compareCounts(before:Record<string,number>|null,after:Record<string,number>|null){
 if(!before||!after)return {tables:0,rows:0,fewer:[] as string[],missing:[] as string[]};
 const fewer:string[]=[],missing:string[]=[];let rows=0;
 for(const [name,count] of Object.entries(before)){rows+=count;if(!(name in after))missing.push(name);else if(after[name]!<count)fewer.push(name+' '+count+'→'+after[name]);}
 return {tables:Object.keys(before).length,rows,fewer,missing};
}

export async function inspectSwitch(deps:SwitchDeps,host:SwitchHost,options:{stopActive:boolean;backup:'full'|'db';now?:number}):Promise<SwitchPlan>{
 const {home}=deps,env=deps.env??process.env,privateDir=join(home,'private');
 const current=await readCurrent(home);
 if(!current)throw new Error(join(home,'current')+' 링크가 없습니다. 먼저 설치 명령(install.sh)으로 릴리스 번들을 설치하세요.');
 const logical=currentLink(home);
 const checks:Check[]=[];
 const add=(id:string,title:string,ok:boolean,detail:string,blocking=true)=>checks.push({id,title,ok,detail,blocking});
 // This command must be the active release (the one the services will run).
 const self=await realpath(deps.root).catch(()=>deps.root),active=await realpath(current.root).catch(()=>current.root);
 const verdict=await verifyManifest(current.root);
 add('bundle','이 설치(릴리스 번들)',self===active&&verdict.ok,self!==active?'이 agentos('+deps.root+')는 <홈>/current('+active+')가 아닙니다. ~/.local/bin/agentos 또는 '+join(logical,'bin','agentos.mjs')+' 로 실행하세요':verdict.ok?current.name+' '+current.version+' (manifest 일치, 파일 '+verdict.checked+'개)':'manifest 불일치 '+verdict.problems.length+'개: '+verdict.problems.slice(0,3).map(item=>item.path).join(', '));
 // Who runs the home: the process records and the service definition.
 const records:SwitchPlan['records']=[];
 for(const name of serviceNames){
  const state=await serviceState(privateDir,name,logical);
  if(state.record)records.push({name,pid:state.record.pid,entry:state.record.entry,alive:state.alive,fromBundle:Boolean(state.own)||ownsEntry(logical,state.record)||ownsEntry(active,state.record),supervision:state.record.supervision??null});
 }
 const definition=await serviceDefinition(home,env);
 const unit=definition?{kind:definition.kind,path:definition.path,program:definition.program,forHome:definition.forHome,usesCurrent:definition.usesCurrent,environment:await unitEnvironment(definition)}:null;
 const roots=new Set(records.filter(item=>!item.fromBundle).map(item=>installOf(item.entry)));
 if(unit?.forHome&&!unit.usesCurrent&&unit.program)roots.add(installOf(unit.program));
 let source:SwitchPlan['source']=null;
 if(roots.size>1)add('owner','이 홈을 돌리는 설치',false,'여러 설치의 기록이 섞여 있습니다: '+[...roots].join(', ')+'. agentos doctor 로 먼저 정리하세요');
 else if(roots.size===1){
  const root=[...roots][0]!;
  source={root,version:await packageVersion(root),installMethod:detectInstallMethod({...hostEditionProbe(env),installRoot:root}),devMarker:await exists(join(root,devMarkerFile))};
  const alive=records.filter(item=>!item.fromBundle&&item.alive);
  add('owner','이 홈을 돌리는 설치',true,root+' ('+(source.installMethod==='source'?'소스':source.installMethod)+' 설치, 버전 '+(source.version??'?')+(source.devMarker?', 개발자 표식 '+devMarkerFile:'')+') — '+(alive.length?'실행 중: '+alive.map(item=>item.name+' pid '+item.pid).join(', '):'서비스 기록은 있지만 실행 중이 아님')+(unit?.forHome&&!unit.usesCurrent?' · 서비스 정의 '+unit.path:''),false);
 }
 const controlAlive=records.some(item=>item.name==='control'&&item.alive&&!item.fromBundle);
 // Versions and migrations.
 const bundleFiles=await migrationFiles(current.root);
 const migrations:SwitchPlan['migrations']={source:0,bundle:bundleFiles.length,applied:null,toApply:[]};
 if(source){
  const ok=source.version!==null&&compareSemver(current.version,source.version)>=0;
  add('version','버전',ok,source.version===null?'소스 설치의 package.json 버전을 읽지 못했습니다':'번들 '+current.version+(ok?' ≥ ':' < ')+'소스 '+source.version+(ok?'':' — 더 새 번들을 설치하세요 (install.sh --version X)'));
  const sourceFiles=await migrationFiles(source.root);migrations.source=sourceFiles.length;
  const missing:string[]=[],changed:string[]=[];
  for(const name of sourceFiles){
   if(!bundleFiles.includes(name)){missing.push(name);continue;}
   const [a,b]=await Promise.all([readFile(join(source.root,'packages','db','migrations',name)),readFile(join(current.root,'packages','db','migrations',name))]);
   if(sha(a)!==sha(b))changed.push(name);
  }
  const applied=await appliedMigrations(home);migrations.applied=applied?.length??null;
  const unknown=(applied??[]).filter(name=>!bundleFiles.includes(name));
  migrations.toApply=bundleFiles.filter(name=>applied?!applied.includes(name):!sourceFiles.includes(name));
  const problems=[...missing.length?['소스에만 있는 마이그레이션: '+missing.join(', ')]:[],...changed.length?['내용이 다른 마이그레이션: '+changed.join(', ')]:[],...unknown.length?['DB에 적용됐지만 번들이 모르는 마이그레이션: '+unknown.join(', ')]:[]];
  add('migrations','DB 마이그레이션',!problems.length,problems.length?problems.join(' · ')+' — 이 번들로는 이 DB를 열 수 없습니다. 더 새 번들이 필요합니다':'소스 '+sourceFiles.length+'개 모두 번들에 같은 내용으로 있음'+(applied?', DB 적용 '+applied.length+'개 모두 번들이 앎':' (DB 적용 목록은 읽지 못함)')+(migrations.toApply.length?', 번들 시작 때 새로 적용: '+migrations.toApply.join(', '):', 새로 적용할 것 없음'));
 }
 // Disk: the database twice (snapshot, migration) + the full backup + 1 GB.
 const config=await readFile(join(privateDir,'config.json'),'utf8').then(text=>JSON.parse(text) as {vault?:string;postgresPort?:number},()=>({} as {vault?:string;postgresPort?:number}));
 const data=await inspectData(home,current.root,source?.root??null,config);
 add('data','데이터 (같은 홈에서 그대로 읽힘)',data.ok,data.detail,true);
 if(data.warnings.length)add('data-paths','소스 폴더를 가리키는 경로',true,data.warnings.join(' · ')+' — 전환 뒤에도 소스 폴더가 남아 있어 동작하지만, 소스 폴더를 지우기 전에 옮기세요',false);
 const dbBytes=(await Promise.all(['agent-os.db','agent-os.db-wal'].map(name=>stat(join(privateDir,name)).then(info=>info.size,()=>0)))).reduce((a,b)=>a+b,0);
 const fullBackup=options.backup==='full'&&controlAlive;
 const backupBytes=fullBackup?await host.sizeOf([privateDir,...config.vault?[config.vault]:[],...['library','artifacts','native-agent','main-workspace'].map(name=>join(home,name))]):0;
 const need=2*dbBytes+backupBytes+1073741824,free=await host.freeBytes(home);
 add('disk','디스크 여유',free>=need,'여유 '+gb(free)+(free>=need?' ≥ ':' < ')+'필요 '+gb(need)+' (DB '+gb(dbBytes)+'×2'+(fullBackup?' + 전체 백업 '+gb(backupBytes):'')+' + 1 GB)');
 // Work in progress (only meaningful while the source runs).
 if(source&&controlAlive){
  const work=await host.work(),runs=await activeAgentRuns(home)??0;
  if(!work)add('work','진행 중 작업',false,'Control이 운영자 상태에 답하지 않아 진행 중 작업을 확인하지 못했습니다 (agentos doctor)');
  else{
   const busy=[...work.quiescent?[]:[work.summary],...runs?['에이전트 실행 '+runs+'개']:[]];
   add('work','진행 중 작업',!busy.length||options.stopActive,busy.length?busy.join(', ')+(options.stopActive?' — --stop-active: 멈추고 진행':' — 끝난 뒤 다시 하거나 --stop-active'):'없음');
  }
 }else add('work','진행 중 작업',true,source?'서비스가 멈춰 있음':'확인할 서비스 없음',false);
 const runner=runnerRunning(await host.processes());
 add('runner','업그레이드 실행기',!runner,runner?'agent-os.ts upgrade 가 돌고 있습니다. 끝난 뒤 다시 하세요':'돌고 있지 않음');
 if(source){
  const tools=[join(source.root,'scripts','agent-os.ts'),join(source.root,'node_modules','tsx','dist','loader.mjs')];
  const lacking=[];for(const path of tools)if(!await exists(path))lacking.push(path);
  add('rollback','되돌리기 준비 (소스 설치가 다시 시작될 수 있음)',!lacking.length,lacking.length?'없음: '+lacking.join(', '):'소스의 scripts/agent-os.ts·tsx 로더 있음 (소스 폴더는 지우지 않습니다)');
 }
 if(unit&&!unit.forHome)add('unit','서비스 정의',true,unit.path+' 는 다른 홈을 가리켜 건드리지 않습니다',false);
 if(source?.devMarker)add('dev','개발 모드',true,source.root+'/'+devMarkerFile+' 가 있습니다: 전환 후 이 홈은 개발 모드가 아닙니다 (에이전트의 직접 업그레이드 제안 꺼짐, 릴리스로만 업데이트). 확인이 필요합니다',false);
 const releases=await readFile(join(privateDir,'upgrade-releases.json'),'utf8').then(text=>(JSON.parse(text) as {auto?:unknown}).auto,()=>undefined);
 const autoRelease=source?.installMethod==='source'?(typeof releases==='boolean'?releases:true):null;
 const cli=await cliState(join(deps.userHome??env.HOME??homedir(),'.local','bin','agentos'),home);
 const time=options.now??Date.now();
 return {home,bundle:{root:active,current:logical,version:current.version,name:current.name},source,records,unit,cli,migrations,controlAlive,checks,data,
  backup:{mode:options.backup,dir:fullBackup?join(dirname(home),'AgentOS Backups','pre-switch-'+stampOf(time)):null},autoRelease};
}

/** Human summary of the plan (dry-run and the start of a real run). */
export function renderPlan(plan:SwitchPlan,options:{stopActive:boolean}):string[]{
 const lines=['AgentOS 설치 전환: '+(plan.source?.root??'?')+' → 릴리스 번들 '+plan.bundle.version+' (홈 '+plan.home+')','','사전 점검:'];
 for(const check of plan.checks)lines.push('  '+(check.ok?(check.blocking?'✓':'·'):'✗')+' '+check.title+': '+check.detail);
 const unit=plan.unit&&plan.unit.forHome&&!plan.unit.usesCurrent?plan.unit:null;
 lines.push('','데이터: 같은 홈이라 옮기거나 복사하지 않습니다 — '+plan.data.items.map(item=>item.what+' '+item.path).join(', '));
 lines.push('','계획 (실패하면 자동으로 되돌림):');
 let n=1;const step=(text:string)=>lines.push('  '+(n++)+'. '+text);
 if(plan.backup.dir)step('전체 백업 (업그레이드 실행기와 같은 scripts/backup.ts, 소스 설치가 실행): '+plan.backup.dir);
 else step(plan.backup.mode==='full'?'전체 백업 생략 (Control이 꺼져 있음: 쓰는 프로세스가 없어 DB 스냅샷으로 충분)':'전체 백업 생략 (--backup db)');
 if(plan.controlAlive||plan.records.some(item=>!item.fromBundle&&item.alive))step('소스 설치로 서비스 정지: '+plan.source?.root+'/scripts/agent-os.ts down'+(options.stopActive?' --stop-active':''));
 if(unit)step('서비스 정의 내리기 ('+(unit.kind==='launchd'?'launchctl bootout':'systemctl --user disable --now')+') 후 '+unit.path+'.source.bak 로 보관');
 step('DB 스냅샷: '+join(plan.home,'private','update-backups')+'/<시각>-source-'+(plan.source?.version??'?'));
 if(unit)step(unit.path+' 를 '+join(plan.bundle.current,'scripts','agent-os.ts')+' 로 새로 쓰고 올리기 (환경 변수 유지: '+(Array.isArray(unit.environment)?unit.environment.length+'줄':Object.keys(unit.environment).join(', '))+')');
 step('번들로 시작: agentos up'+(plan.migrations.toApply.length?' (마이그레이션 '+plan.migrations.toApply.length+'개 적용)':''));
 step('헬스 확인: /health/ready');
 step('데이터 확인: 정지 직후와 번들 시작 뒤 DB 테이블별 행 수 비교 (사라진 테이블이 있으면 되돌림)');
 step('agentos 명령 확인: '+plan.cli.path+' — '+({bundle:'이미 번들을 실행함',missing:'없음 → 번들 실행기를 만듦','source-link':'소스('+plan.cli.target+')를 가리킴 → 번들 실행기로 바꿈 (원래 대상 기록)',other:'AgentOS 실행기가 아님 → 그대로 둠'} as const)[plan.cli.state]);
 if(plan.autoRelease!==null)step('자동 업데이트: 소스의 upgrade.autoRelease='+(plan.autoRelease?'켜짐 → update.auto=apply (GitHub 릴리스 자동 적용)':'꺼짐 → update.auto=check')+' (이미 정해 둔 값이 있으면 그대로)');
 lines.push('','되돌리기 (전환 중 실패 시 자동): 번들 정지 → 서비스 정의 복원(.source.bak) → (DB가 바뀌었으면) DB 스냅샷 복원 → 소스로 다시 시작 → 헬스 확인');
 lines.push('소스 폴더 '+(plan.source?.root??'')+' 는 지우지 않습니다. 전환 뒤 되돌리기: agentos switch-install --revert');
 return lines;
}

// ---- the journal ----
interface Journal {
 at:string;phase:'started'|'refused'|'switched'|'rolled_back'|'rollback_failed'|'reverted';home:string;
 source:{root:string;version:string|null};bundle:{version:string};
 unit:{kind:'launchd'|'systemd';path:string;backup:string}|null;
 snapshot:{dir:string;hash:string|null}|null;fullBackup:string|null;
 cli:{path:string;previous:string|null;changed:boolean}|null;
 steps:{step:string;ok:boolean;seconds:number;detail:string}[];
 error?:string|null;
}
const journalPath=(home:string)=>join(updateDir(home),'switch-install.json');
async function writeJournal(home:string,journal:Journal){
 await mkdir(updateDir(home),{recursive:true,mode:0o700});
 const temporary=journalPath(home)+'.'+process.pid+'.tmp';
 await writeFile(temporary,JSON.stringify(journal,null,1)+'\n',{mode:0o600});await rename(temporary,journalPath(home));
}

/** The bundle launcher scripts/install.sh writes as ~/.local/bin/agentos (same text, so install.sh keeps recognising it). */
export function bundleLauncher(home:string,defaultHome:string){
 if(home.includes("'"))throw new Error('AgentOS 홈 경로에 작은따옴표가 있어 실행기를 쓰지 않았습니다: '+home);
 return ['#!/bin/sh',
  '# agentos-install-launcher: written by AgentOS scripts/install.sh. Runs the active release (<home>/current) on the pinned Node',
  '# of the AgentOS home when there is one (also first on PATH, like the services), otherwise on the node in PATH.',
  home===defaultHome?'':"AGENT_OS_HOME=${AGENT_OS_HOME:-'"+home+"'}; export AGENT_OS_HOME",
  "home=${AGENT_OS_HOME:-'"+home+"'}",
  'node=""',
  'for candidate in "$home"/runtime/node/node-v24*/bin/node; do [ -x "$candidate" ] && node=$candidate; done',
  'if [ -n "$node" ]; then PATH="$(dirname "$node"):$PATH"; export PATH; else node=node; fi',
  'if [ ! -f "$home/current/bin/agentos.mjs" ]; then echo "agentos: $home/current 가 없습니다. 설치 명령(install.sh)을 다시 실행하세요" >&2; exit 127; fi',
  'exec "$node" "$home/current/bin/agentos.mjs" "$@"',''].join('\n');
}
async function writeLauncher(path:string,text:string){
 await mkdir(dirname(path),{recursive:true});
 const temporary=path+'.tmp.'+process.pid;
 await writeFile(temporary,text,{mode:0o755});await chmod(temporary,0o755);await rename(temporary,path);
}

// ---- the command ----
export async function switchInstallCommand(argv:readonly string[],deps:SwitchDeps):Promise<number>{
 const {values,positionals}=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:{'dry-run':{type:'boolean'},yes:{type:'boolean',short:'y'},'stop-active':{type:'boolean'},backup:{type:'string'},
  'health-timeout':{type:'string'},json:{type:'boolean'},revert:{type:'boolean'},home:{type:'string'},help:{type:'boolean',short:'h'},
  export:{type:'string'},import:{type:'string'},partial:{type:'boolean'},'with-workspace':{type:'boolean'},vault:{type:'string'},start:{type:'boolean'}}});
 const {io,home}=deps,env=deps.env??process.env;
 if(values.help){io.out(switchUsage);return 0;}
 if(positionals.length)throw new Error('알 수 없는 인수: '+positionals.join(' ')+'\n\n'+switchUsage);
 const backup=(values.backup??'full') as 'full'|'db';
 if(!['full','db'].includes(backup))throw new Error('--backup 은 full 또는 db 입니다');
 const healthMs=Number(values['health-timeout']??180)*1000;
 if(!Number.isFinite(healthMs)||healthMs<1000)throw new Error('--health-timeout 은 1 이상의 초입니다');
 if(underTest(env)&&(!deps.switchHost||resolve(home)===resolve(realAgentHome())))throw new Error('테스트 실행 중에는 실제 AgentOS 홈이나 실제 서비스에 switch-install 을 쓰지 않습니다');
 const method=detectInstallMethod({...hostEditionProbe(env),installRoot:deps.root});
 if(method!=='npm')throw new Error('switch-install 은 릴리스 번들(또는 npm 패키지) 설치의 agentos 로 실행합니다. 지금 agentos 는 '+(method==='source'?'소스 설치':method)+'('+deps.root+')입니다. 설치 명령(install.sh)을 먼저 실행하고 ~/.local/bin/agentos 로 다시 하세요');
 if(process.platform!=='darwin'&&process.platform!=='linux')throw new Error('macOS와 Linux만 지원합니다');
 const current=await readCurrent(home);
 if(!current)throw new Error(join(home,'current')+' 링크가 없습니다. 먼저 설치 명령(install.sh)으로 릴리스 번들을 설치하세요.');
 // The CLIs this command starts get the services' environment (the unit's PATH first: docker on macOS; AGENT_OS_SANDBOX_GATEWAY …).
 const definition=await serviceDefinition(home,env);
 const cliEnv=cliEnvironment(env,definition?.forHome?{...definition,environment:await unitEnvironment(definition)}:null);
 const host:SwitchHost={...defaultSwitchHost({home,bundleRoot:current.root,env:cliEnv,run:deps.run}),...deps.switchHost};
 if(values.export!==undefined||values.import!==undefined){
  if(values.export!==undefined&&values.import!==undefined)throw new Error('--export 와 --import 는 함께 쓸 수 없습니다');
  const transfer=await import('./home-transfer.ts');
  if(values.export!==undefined)return await withUpdateLock(home,()=>transfer.exportHome(deps,host,{to:values.export!,partial:Boolean(values.partial),stopActive:Boolean(values['stop-active']),withWorkspace:Boolean(values['with-workspace']),json:Boolean(values.json),healthMs}));
  return await withUpdateLock(home,()=>transfer.importHome(deps,host,{from:values.import!,vault:values.vault??null,start:Boolean(values.start),yes:Boolean(values.yes),json:Boolean(values.json),healthMs,dryRun:Boolean(values['dry-run'])}));
 }
 if(values.partial||values['with-workspace']||values.vault||values.start)throw new Error('--partial/--with-workspace 는 --export, --vault/--start 는 --import 와 함께 씁니다');
 if(values.revert)return await withUpdateLock(home,()=>revert(deps,host,{yes:Boolean(values.yes),stopActive:Boolean(values['stop-active']),healthMs,json:Boolean(values.json)}));
 return await withUpdateLock(home,()=>runSwitch(deps,host,{dryRun:Boolean(values['dry-run']),yes:Boolean(values.yes),stopActive:Boolean(values['stop-active']),backup,healthMs,json:Boolean(values.json)}));
}

interface RunOptions {dryRun:boolean;yes:boolean;stopActive:boolean;backup:'full'|'db';healthMs:number;json:boolean}
async function runSwitch(deps:SwitchDeps,host:SwitchHost,options:RunOptions):Promise<number>{
 const {home,io}=deps,env=deps.env??process.env,now=deps.now??Date.now,privateDir=join(home,'private');
 const plan=await inspectSwitch(deps,host,{stopActive:options.stopActive,backup:options.backup,now:now()});
 if(!plan.source){
  const message='이 홈('+home+')을 다른 설치가 돌리고 있지 않습니다: 바꿀 것이 없습니다.'+(plan.records.some(item=>item.fromBundle&&item.alive)?' 이미 이 번들이 돌리고 있습니다 (agentos status).':' 시작: agentos up');
  io.out(options.json?json({state:'nothing_to_switch',plan}):message);return 0;
 }
 const failed=plan.checks.filter(check=>check.blocking&&!check.ok);
 if(options.dryRun){
  io.out(options.json?json({state:'dry_run',ok:!failed.length,plan}):[...renderPlan(plan,options),'',failed.length?'✗ 점검 '+failed.length+'개를 통과하지 못해 지금은 전환할 수 없습니다 (아무것도 바꾸지 않았습니다).':'점검 통과. 실행: agentos switch-install'+(options.stopActive?' --stop-active':'')+(options.backup==='db'?' --backup db':'')].join('\n'));
  return failed.length?1:0;
 }
 if(failed.length){io.err(['전환하지 않았습니다 (아무것도 바꾸지 않음):',...failed.map(check=>'  ✗ '+check.title+': '+check.detail),'자세히: agentos switch-install --dry-run'].join('\n'));return 1;}
 const source=plan.source;
 if(!options.json)io.out(renderPlan(plan,options).join('\n'));
 if(!options.yes){
  if(!io.ask){io.err('전환은 확인이 필요합니다: agentos switch-install --yes'+(source.devMarker?' (개발 모드가 꺼지는 것도 확인하는 것입니다)':''));return 1;}
  const answer=await io.ask('\n'+(source.devMarker?'⚠️ 전환 후 이 홈은 개발 모드가 아닙니다 (에이전트 직접 업그레이드 꺼짐, 릴리스로만 업데이트).\n':'')+'서비스가 잠시 멈췄다가 번들 '+plan.bundle.version+'(으)로 다시 시작됩니다. 전환할까요? [y/N] ');
  if(!/^(y|yes|예|네)$/i.test(answer.trim())){io.out('전환하지 않았습니다.');return 1;}
 }
 const unit=plan.unit&&plan.unit.forHome&&!plan.unit.usesCurrent?{kind:plan.unit.kind,path:plan.unit.path,environment:plan.unit.environment}:null;
 const journal:Journal={at:new Date(now()).toISOString(),phase:'started',home,source:{root:source.root,version:source.version},bundle:{version:plan.bundle.version},unit:null,snapshot:null,fullBackup:null,cli:null,steps:[]};
 const say=(text:string)=>{if(!options.json)io.out(text);};
 const step=async<T>(name:string,work:()=>Promise<T>,detail:(value:T)=>string=()=>''):Promise<T>=>{
  const started=now();say('· '+name+' …');
  try{const value=await work();const seconds=Math.round((now()-started)/100)/10;const text=detail(value);journal.steps.push({step:name,ok:true,seconds,detail:text});say('  ✓ '+name+' ('+seconds+'초)'+(text?' — '+text:''));await writeJournal(home,journal);return value;}
  catch(error){const seconds=Math.round((now()-started)/100)/10;journal.steps.push({step:name,ok:false,seconds,detail:describe(error).slice(0,1000)});say('  ✗ '+name+' ('+seconds+'초): '+tail(describe(error),6));await writeJournal(home,journal);throw error;}
 };
 const checked=async(result:Promise<CommandOutput>,what:string)=>{const out=await result;if(out.code!==0)throw new Error(what+' 실패 (exit '+out.code+'):\n'+tail(out.stderr||out.stdout));return out;};
 // Before anything changes: the full backup by the source install (it quiesces and restarts its own services).
 try{
  // backup.ts wants the parent of its (new) destination to exist: <home's parent>/AgentOS Backups/ is made owner-only first.
  if(plan.backup.dir){const dir=plan.backup.dir;await mkdir(dirname(dir),{recursive:true,mode:0o700});await step('전체 백업 (소스 설치의 scripts/backup.ts)',()=>checked(host.source(source.root,'backup.ts',['create','--to',dir,...options.stopActive?['--stop-active']:[]],6*3_600_000),'전체 백업'),()=>dir);journal.fullBackup=dir;}
 }catch(error){
  // An empty destination the failed backup left (and the AgentOS Backups folder, when that is all it holds) is removed.
  if(plan.backup.dir){await rmdir(plan.backup.dir).catch(()=>{});await rmdir(dirname(plan.backup.dir)).catch(()=>{});}
  journal.phase='refused';journal.error=describe(error);await writeJournal(home,journal);
  io.err('전체 백업이 실패해 전환하지 않았습니다 (서비스·설정은 그대로입니다; 백업이 서비스를 잠깐 멈췄다면 백업 스크립트가 다시 시작했습니다).\n'+tail(describe(error))+'\n이 환경에서 전체 백업을 할 수 없으면: agentos switch-install --backup db (DB 스냅샷만)');
  return 1;
 }
 const anySourceAlive=plan.records.some(item=>!item.fromBundle&&item.alive);
 // 1. Stop the source with its own `down`. A refusal (work in progress) changes nothing: admission is resumed with its `up`.
 if(anySourceAlive){
  try{await step('소스 설치로 서비스 정지 (agent-os down)',()=>checked(host.source(source.root,'agent-os.ts',['down',...options.stopActive?['--stop-active']:[]],600_000),'agent-os down'));}
  catch(error){
   const resumed=await host.source(source.root,'agent-os.ts',['up'],600_000).then(out=>out.code===0,()=>false);
   journal.phase='refused';journal.error=describe(error);await writeJournal(home,journal);
   io.err('소스 설치가 정지를 거절해 전환하지 않았습니다 (아무것도 바꾸지 않았습니다'+(resumed?', 소스 서비스 계속 동작':'; 소스 서비스 재개 확인 필요: '+source.root+'/scripts/bin/agentos up')+').\n'+tail(describe(error)));
   return 1;
  }
 }
 // From here on every failure is rolled back.
 const state={unitUnloaded:false,unitMoved:false,newUnitWritten:false,newUnitLoaded:false,snapshot:null as {dir:string;hash:string|null}|null};
 const backupPath=unit?await freePath(unit.path+'.source.bak'):null;
 let countsBefore:Record<string,number>|null=null;
 let dataNote='';
 try{
  if(unit){
   await step('소스 서비스 정의 내리기 ('+(unit.kind==='launchd'?'launchctl bootout':'systemctl --user disable --now')+')',()=>checked(host.unit('unload',unit),'서비스 정의 내리기'));
   state.unitUnloaded=true;
  }
  await step('소스 프로세스 종료 확인',()=>settleRecords(privateDir,plan.bundle.current,host,'source'),left=>left?'끝난 기록 '+left+'개 정리':'남은 프로세스 없음');
  state.snapshot=await step('DB 스냅샷',()=>snapshotDatabase(home,'source-'+(source.version??'unknown'),now()),value=>value?value.dir:'DB 없음');
  countsBefore=await tableCounts(home);
  journal.snapshot=state.snapshot;
  if(unit&&backupPath){
   await step('서비스 정의 교체 ('+unit.path+')',async()=>{
    await rename(unit.path,backupPath);state.unitMoved=true;
    journal.unit={kind:unit.kind,path:unit.path,backup:backupPath};await writeJournal(home,journal);
    await writeUnitFile(unit.path,await renderBundleUnit(home,plan.bundle.current,unit,env,deps.userHome));state.newUnitWritten=true;
    const after=await serviceDefinition(home,env);
    if(!after?.usesCurrent)throw new Error('새 서비스 정의가 '+join(plan.bundle.current,'scripts','agent-os.ts')+' 를 가리키지 않습니다');
   },()=>'원래 파일: '+backupPath);
   await step('번들 서비스 정의 올리기',()=>checked(host.unit('load',unit),'서비스 정의 올리기'));
   state.newUnitLoaded=true;
   await step('번들 감독 프로세스 시작 확인',()=>waitSupervisor(privateDir,plan.bundle.current,host,60_000));
  }
  await step('번들로 시작 (agentos up'+(plan.migrations.toApply.length?', 마이그레이션 '+plan.migrations.toApply.length+'개':'')+')',()=>checked(host.bundle(['up'],600_000),'agentos up'));
  const health=await step('헬스 확인',async()=>{const result=await host.healthy(options.healthMs);if(!result.ok)throw new Error('헬스 확인 실패: '+result.detail);return result;},value=>value.detail);
  void health;
  // The data the source left is all there for the bundle (rows per table; a missing table is a failure, fewer rows only a note).
  await step('데이터 확인',async()=>{
   const result=compareCounts(countsBefore,await tableCounts(home));
   if(result.missing.length)throw new Error('번들 시작 뒤 사라진 테이블: '+result.missing.join(', '));
   dataNote=result.tables?'테이블 '+result.tables+'개 · 행 '+result.rows+'개 그대로'+(result.fewer.length?' (줄어든 테이블: '+result.fewer.join(', ')+' — Control의 정리 작업일 수 있음, 스냅샷: '+(state.snapshot?.dir??'-')+')':''):'DB 없음';
   return dataNote;
  },value=>value);
 }catch(error){
  const report=await rollback(deps,host,plan,state,{unit,backupPath,healthMs:options.healthMs,say});
  journal.phase=report.ok?'rolled_back':'rollback_failed';journal.error=describe(error).slice(0,2000);await writeJournal(home,journal);
  io.err(['전환 실패 — 소스 설치로 되돌렸습니다'+(report.ok?'':' (되돌리기도 완전히 되지 않았습니다: 아래를 확인하세요)')+'.','원인: '+tail(describe(error),8),'되돌린 것:',...report.done.map(line=>'  - '+line),...report.problems.map(line=>'  ! '+line),'기록: '+journalPath(home)].join('\n'));
  if(options.json)io.out(json({state:journal.phase,error:journal.error,rollback:report,journal:journalPath(home)}));
  return 1;
 }
 // Switched. The command line and the update setting follow (failures here are reported, not rolled back).
 const notes:string[]=[];
 try{
  const userHome=deps.userHome??env.HOME??homedir();
  const defaultHome=process.platform==='linux'?join(env.XDG_DATA_HOME?.startsWith('/')?env.XDG_DATA_HOME:join(userHome,'.local','share'),'agentos'):join(userHome,'Library','Application Support','AgentOS');
  if(plan.cli.state==='missing'||plan.cli.state==='source-link'){
   await writeLauncher(plan.cli.path,bundleLauncher(home,defaultHome));
   journal.cli={path:plan.cli.path,previous:plan.cli.target,changed:true};
   notes.push('agentos 명령: '+plan.cli.path+' → 번들 실행기'+(plan.cli.target?' (원래: '+plan.cli.target+' — 되돌리기: ln -sfn \''+plan.cli.target+'\' \''+plan.cli.path+'\')':''));
  }else if(plan.cli.state==='bundle'){
   // install.sh already replaced a source launcher link and kept its target in <home>/update/cli-previous: --revert puts it back.
   const previous=(await readFile(join(updateDir(home),'cli-previous'),'utf8').catch(()=>'')).trim()||null;
   journal.cli={path:plan.cli.path,previous,changed:false};notes.push('agentos 명령: '+plan.cli.path+' 이미 번들을 실행합니다'+(previous?' (install.sh 가 바꾸기 전: '+previous+')':''));
  }
  else notes.push('! '+plan.cli.path+' 는 AgentOS 실행기가 아니어서 그대로 두었습니다. 번들 명령: '+join(plan.bundle.current,'bin','agentos.mjs'));
  if(plan.cli.state!=='other')await installRescue({home,root:plan.bundle.current,env,launcher:plan.cli.path});
 }catch(error){notes.push('! agentos 명령을 확인하지 못했습니다: '+describe(error));}
 try{
  const settingsPath=join(privateDir,updateSettingsFile);
  const stored=await readFile(settingsPath,'utf8').then(text=>JSON.parse(text) as {auto?:unknown},()=>null);
  if(plan.autoRelease!==null&&stored?.auto===undefined){
   const auto=plan.autoRelease?'apply':'check';
   await writeUpdateSettings(home,{auto});
   notes.push('자동 업데이트: update.auto='+auto+' (소스의 upgrade.autoRelease='+(plan.autoRelease?'켜짐':'꺼짐')+'을 이어받음; 바꾸기: agentos settings set update.auto check|apply)');
  }else if(stored?.auto!==undefined)notes.push('자동 업데이트: update.auto='+String(stored.auto)+' (이미 정해 둔 값)');
 }catch(error){notes.push('! 자동 업데이트 설정을 쓰지 못했습니다: '+describe(error));}
 journal.phase='switched';await writeJournal(home,journal);
 const summary=['','전환 완료: 이 홈은 이제 릴리스 번들 '+plan.bundle.version+' ('+plan.bundle.current+')이 돌립니다.',
  ...dataNote?['· 데이터: '+dataNote]:[],
  ...notes.map(line=>'· '+line),
  ...journal.fullBackup?['· 전체 백업: '+journal.fullBackup]:[],...journal.snapshot?['· DB 스냅샷: '+journal.snapshot.dir]:[],
  ...journal.unit?['· 이전 서비스 정의: '+journal.unit.backup]:[],
  ...source.devMarker?['· 개발 모드 꺼짐: 이 홈은 이제 릴리스(update.auto)로만 업데이트됩니다. 개발은 다른 기계(neo)에서 하세요.']:[],
  '· 소스 폴더 '+source.root+' 는 그대로 있습니다. 잘 돌아가는 것을 확인한 뒤 직접 정리하세요.',
  '· 확인: agentos status · agentos doctor · agentos update status    되돌리기: agentos switch-install --revert'];
 io.out(options.json?json({state:'switched',from:source,to:plan.bundle,journal:journalPath(home),steps:journal.steps,notes}):summary.join('\n'));
 return 0;
}

/** A free name for a backup copy: path, else path.<n>. */
async function freePath(path:string){if(!await exists(path))return path;for(let index=1;;index++)if(!await exists(path+'.'+index))return path+'.'+index;}
async function writeUnitFile(path:string,text:string){
 const temporary=path+'.'+process.pid+'.tmp',file=await open(temporary,'wx',0o600);
 try{await file.writeFile(text);await file.sync();}finally{await file.close();}
 try{await rename(temporary,path);}catch(error){await unlink(temporary).catch(()=>{});throw error;}
}
/** The unit for <home>/current with the replaced unit's environment (PATH, HOME and anything else such as AGENT_OS_SANDBOX_GATEWAY). */
async function renderBundleUnit(home:string,root:string,unit:{kind:'launchd'|'systemd';environment:Record<string,string>|string[]},env:NodeJS.ProcessEnv,userHome?:string){
 const config={home,privateDir:join(home,'private')};
 if(unit.kind==='launchd'){
  const environment=Array.isArray(unit.environment)?{}:{...unit.environment};
  environment.PATH??=env.PATH??'/usr/bin:/bin:/usr/sbin:/sbin';environment.HOME??=userHome??env.HOME??homedir();
  return renderLaunchAgent(config,environment,{root});
 }
 return renderSystemdUnit(config as never,{env,...userHome?{userHome}:{}},{root,environment:Array.isArray(unit.environment)?unit.environment:[]});
}

/** Waits until no live process of `who` (the source, or the bundle) holds a service record, then removes records whose pid is gone. */
async function settleRecords(privateDir:string,bundleRoot:string,host:SwitchHost,who:'source'|'bundle',timeoutMs=90_000):Promise<number>{
 const until=Date.now()+timeoutMs;
 for(;;){
  const alive:string[]=[];
  for(const name of serviceNames){const state=await serviceState(privateDir,name,bundleRoot);if(state.record&&state.alive&&(who==='bundle')===Boolean(state.own))alive.push(name+' pid '+state.record.pid);}
  if(!alive.length)break;
  if(Date.now()>=until)throw new Error('아직 살아 있는 '+(who==='source'?'소스':'번들')+' 프로세스: '+alive.join(', ')+' (강제로 끄지 않았습니다)');
  await host.sleep(500);
 }
 let removed=0;
 for(const name of serviceNames){
  const state=await serviceState(privateDir,name,bundleRoot);
  if(state.record&&!state.alive&&pidDead(state.record.pid)){await unlink(join(privateDir,name+'-process.json')).catch(()=>{});removed++;}
 }
 return removed;
}
async function waitSupervisor(privateDir:string,root:string,host:SwitchHost,timeoutMs:number,own=true):Promise<void>{
 const until=Date.now()+timeoutMs;
 for(;;){
  const state=await serviceState(privateDir,'supervisor',root);
  if(state.record&&state.alive&&Boolean(state.own)===own)return;
  if(Date.now()>=until)throw new Error((timeoutMs/1000)+'초 안에 감독 프로세스(supervisor)가 시작되지 않았습니다 (private/launchd.log, private/supervisor.log)');
  await host.sleep(500);
 }
}

interface RollbackReport {ok:boolean;done:string[];problems:string[]}
async function rollback(deps:SwitchDeps,host:SwitchHost,plan:SwitchPlan,state:{unitUnloaded:boolean;unitMoved:boolean;newUnitWritten:boolean;newUnitLoaded:boolean;snapshot:{dir:string;hash:string|null}|null},
 context:{unit:{kind:'launchd'|'systemd';path:string}|null;backupPath:string|null;healthMs:number;say:(text:string)=>void}):Promise<RollbackReport>{
 const {home}=deps,privateDir=join(home,'private'),source=plan.source!,done:string[]=[],problems:string[]=[];
 const succeeded=async(result:Promise<CommandOutput>)=>{const out=await result;if(out.code!==0)throw new Error(tail(out.stderr||out.stdout));};
 const attempt=async(what:string,work:()=>Promise<string|void>)=>{context.say('· 되돌리기: '+what+' …');try{const detail=await work();done.push(what+(detail?' ('+detail+')':''));}catch(error){problems.push(what+': '+tail(describe(error),4));}};
 // 1. Stop whatever the bundle started.
 const bundleAlive=async()=>{for(const name of serviceNames){const item=await serviceState(privateDir,name,plan.bundle.current);if(item.record&&item.alive&&item.own)return true;}return false;};
 if(await bundleAlive())await attempt('번들 정지 (agentos down --stop-active)',()=>succeeded(host.bundle(['down','--stop-active'],600_000)));
 if(context.unit&&state.newUnitLoaded)await attempt('번들 서비스 정의 내리기',()=>succeeded(host.unit('unload',context.unit!)));
 await attempt('번들 프로세스 종료 확인',async()=>{const removed=await settleRecords(privateDir,plan.bundle.current,host,'bundle');return removed?'끝난 기록 '+removed+'개 정리':'';});
 // 2. The source unit back in place.
 if(context.unit&&state.unitMoved&&context.backupPath){
  await attempt('서비스 정의 복원 ('+context.unit.path+')',async()=>{if(state.newUnitWritten)await unlink(context.unit!.path).catch(()=>{});await rename(context.backupPath!,context.unit!.path);});
 }
 // 3. The database, when the bundle changed it (a migration ran).
 if(state.snapshot)await attempt('DB',async()=>(await restoreDatabase(home,state.snapshot!))?'바뀌어 있어 스냅샷으로 복원, 바뀐 파일은 '+join(state.snapshot!.dir,'after-failed-update'):'바뀌지 않아 그대로');
 // 4. The source started again, as it was run before.
 if(context.unit&&state.unitUnloaded){
  await attempt('소스 서비스 정의 올리기',()=>succeeded(host.unit('load',context.unit!)));
  await attempt('소스 감독 프로세스 시작 확인',()=>waitSupervisor(privateDir,plan.bundle.current,host,60_000,false));
 }
 await attempt('소스로 시작 (agent-os up)',()=>succeeded(host.source(source.root,'agent-os.ts',['up'],600_000)));
 const health=await host.healthy(context.healthMs).catch(error=>({ok:false,detail:describe(error)}));
 (health.ok?done:problems).push('소스 설치 헬스 확인: '+health.detail);
 return {ok:!problems.length,done,problems};
}

/** `--revert`: back to the source install recorded by a successful switch (the database is left as it is). */
async function revert(deps:SwitchDeps,host:SwitchHost,options:{yes:boolean;stopActive:boolean;healthMs:number;json:boolean}):Promise<number>{
 const {home,io}=deps,env=deps.env??process.env,privateDir=join(home,'private'),now=deps.now??Date.now;
 const journal=await readFile(journalPath(home),'utf8').then(text=>JSON.parse(text) as Journal,()=>null);
 if(!journal||journal.phase!=='switched')throw new Error(journalPath(home)+'에 되돌릴 전환 기록이 없습니다'+(journal?' (상태: '+journal.phase+')':''));
 const source=journal.source.root;
 for(const path of [join(source,'scripts','agent-os.ts'),join(source,'node_modules','tsx','dist','loader.mjs')])if(!await exists(path))throw new Error('소스 설치가 없거나 불완전합니다: '+path);
 if(journal.unit&&!await exists(journal.unit.backup))throw new Error('이전 서비스 정의가 없습니다: '+journal.unit.backup);
 const current=await readCurrent(home),bundleFiles=current?await migrationFiles(current.root):[],sourceFiles=new Set(await migrationFiles(source));
 const newer=bundleFiles.filter(name=>!sourceFiles.has(name));
 if(!options.yes){
  if(!io.ask){io.err('되돌리기는 확인이 필요합니다: agentos switch-install --revert --yes');return 1;}
  const answer=await io.ask('이 홈을 다시 소스 설치('+source+')로 돌립니다'+(newer.length?' — 번들이 적용한 마이그레이션 '+newer.join(', ')+' 는 DB에 남습니다':'')+'. 계속할까요? [y/N] ');
  if(!/^(y|yes|예|네)$/i.test(answer.trim())){io.out('되돌리지 않았습니다.');return 1;}
 }
 const say=(text:string)=>{if(!options.json)io.out(text);};
 const done:string[]=[];
 const must=async(what:string,result:Promise<CommandOutput>)=>{say('· '+what+' …');const out=await result;if(out.code!==0)throw new Error(what+' 실패 (exit '+out.code+'):\n'+tail(out.stderr||out.stdout));done.push(what);};
 const bundleRoot=currentLink(home);
 await must('번들 정지 (agentos down)',host.bundle(['down',...options.stopActive?['--stop-active']:[]],600_000));
 if(journal.unit){
  const unit={kind:journal.unit.kind,path:journal.unit.path};
  await must('번들 서비스 정의 내리기',host.unit('unload',unit));
  await settleRecords(privateDir,bundleRoot,host,'bundle');
  const aside=await freePath(unit.path+'.bundle.bak');
  await rename(unit.path,aside);await rename(journal.unit.backup,unit.path);done.push('서비스 정의 복원 (번들 것은 '+aside+')');
  await must('소스 서비스 정의 올리기',host.unit('load',unit));
  await waitSupervisor(privateDir,bundleRoot,host,60_000,false);
 }else await settleRecords(privateDir,bundleRoot,host,'bundle');
 await must('소스로 시작 (agent-os up)',host.source(source,'agent-os.ts',['up'],600_000));
 const health=await host.healthy(options.healthMs);
 if(journal.cli?.previous){
  const link=journal.cli.path;await unlink(link).catch(()=>{});await symlink(journal.cli.previous,link);done.push('agentos 명령 → '+journal.cli.previous);
 }
 await writeJournal(home,{...journal,phase:'reverted',at:new Date(now()).toISOString(),error:health.ok?null:'헬스 확인 실패: '+health.detail});
 io.out(options.json?json({state:'reverted',health,done}):['되돌림 완료: 이 홈은 다시 '+source+' 가 돌립니다 ('+(health.ok?health.detail:'헬스 확인 실패: '+health.detail)+').',...done.map(line=>'· '+line),...newer.length?['· 번들이 적용한 마이그레이션은 DB에 남아 있습니다: '+newer.join(', ')]:[]].join('\n'));
 void env;
 return health.ok?0:1;
}
