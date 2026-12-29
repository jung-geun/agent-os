import {activeMaintenanceMarker} from '../../apps/control/src/operator.ts';
import {saveHandover} from '../supervisor-handover.ts';
import {supervisorUpdateStatus} from './supervisor-status.ts';
import {hasRescueJournal,installRescue} from '../rescue-runtime.mjs';
import {spawn} from 'node:child_process';
import {loadablePath} from '../entry-command.ts';
import {chmod,copyFile,lstat,mkdir,readdir,readFile,realpath,rename,rm,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {PACKAGE_NAME,PackageVersion,SupervisorSetting,UpdateChannel,channelDistTag,hostPackagePlatform,periodicCheckOf,updateDefaults} from '@agent-os/contracts/npm-package';
import {compareSemver,downloadTarball,fetchPackument,pickRegistry,resolveTarget,verifyIntegrity,type FetchLike,type PackageVersionEntry} from '../../apps/control/src/package-registry.ts';
import {containerUpdateMessage,detectInstallMethod,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {downloadBundle,fetchBundleRelease,isBundleRelease,releaseRepo,type BundleRelease} from '../../apps/control/src/release-bundles.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {requestSwitch,type SwitchReply,type SwitchRequest} from '../control-generations.ts';
import {planZeroDowntime,readGenerations,zeroDowntimeAvailable,type GenerationLine} from './zero-downtime.ts';
import {downloadPercent,downloadText,updateStageLabel,updateStageText,type UpdateProgressFile} from '@agent-os/contracts/update-progress';
import {UpdateProgressRecorder,progressIdVariable,updateProgressView} from '../../apps/control/src/update-progress.ts';
import {availableReleases,downgradeGuidance,keepReleasesOf,keptReleases,migrationFiles,readDatabase,switchCompat,type AvailableReleases} from '../../apps/control/src/update-service.ts';
import type {ReleaseUse} from './process-paths.ts';
import {forgetSuccessfulRun,generationReleaseVersions,installedReleaseInUse,recordSuccessfulRun,withCurrentRelease,linkWorkspace,listReleases,materializeNatives,pruneReleases,readCurrent,readPackageInfo,readState,readUpdateSettings,releasePrefix,releaseRoot,releasesDir,safeVersion,switchCurrent,updateDir,updateState,verifyManifest,withUpdateLock,writeUpdateSettings} from './package-release.ts';
export {appliedMigrations,migrationFiles,readDatabase} from '../../apps/control/src/update-service.ts';

/*
 * Package commands of the agentos CLI (scripts/agentos.ts hands these over before its own parser):
 *   agentos update [--check] [--yes] [--channel stable|beta] [--version X] [--registry URL] [--tarball FILE] [--health-timeout S]
 *   agentos update check | list [--json] [--limit N] | apply [--version X] | rollback [--version X] [--force] | status [--json]
 *   (the older spellings stay: --check, --rollback, agentos update --version X)
 *   agentos setup|install [--vault PATH] [--port N] [--gateway-port N] [--mem0-port N] [--install-service] [--registry URL]
 *   agentos migrate-to-package --dry-run    agentos package verify [--json]    agentos service install|uninstall
 *
 * `agentos update` (docs/install.md): registry dist-tag → tarball checked against the registry's integrity → npm installs it into
 * <home>/releases/<version> (no install scripts, no dev dependencies) → manifest check and a self-check run by the new release →
 * services stopped by the running release → database snapshot → <home>/current switched → services started by the new release →
 * /health/ready → on failure everything is switched back and the old release started again. By default only current and the last successfully run predecessor are kept.
 * Each stage is written to <home>/update/progress.json (apps/control/src/update-progress.ts) for whoever watches; nothing here reads it.
 */

export interface UpdateIo {out(text:string):void;err(text:string):void;tty:boolean;/** A person at a terminal reads a few lines; what each step did goes here (kept for a failure) instead of `out`. */detail?:((text:string)=>void)|undefined;ask?:((question:string)=>Promise<string>)|undefined}
export interface CommandOutput {code:number;stdout:string;stderr:string}
export type CommandRunner=(program:string,args:string[],options:{cwd?:string;env?:NodeJS.ProcessEnv;timeoutMs?:number})=>Promise<CommandOutput>;
/** Stopping and starting AgentOS around the link switch. The default drives each release's own `agentos down|up`. */
export interface ServiceControl {
 running():Promise<boolean>;
 stop(root:string):Promise<void>;
 /** After a failed stop: lifts the pause `down` left and starts what it already stopped; running work goes on. */
 resume?(root:string):Promise<void>;
 start(root:string):Promise<void>;
 healthy(timeoutMs:number):Promise<{ok:boolean;detail:string}>;
}
/** The supervisor's generation switch (control-generations.ts); the default asks it through private/generation-request.json. */
export interface GenerationSwitch {switch(request:SwitchRequest,timeoutMs:number):Promise<SwitchReply>}
export interface UpdateDeps {readReleaseUse?:()=>Promise<ReleaseUse>; home:string;root:string;io:UpdateIo;env?:NodeJS.ProcessEnv;fetch?:FetchLike;run?:CommandRunner;services?:ServiceControl;now?:()=>number;generations?:GenerationSwitch;
 /** The Control generations of the database, looked at while the supervisor switches (progress only). */
 generationLines?:(home:string)=>Promise<GenerationLine[]>}

const json=(value:unknown)=>JSON.stringify(value,null,2);
const describe=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/\s+$/,'');
const tail=(text:string,lines=15)=>text.trim().split('\n').slice(-lines).join('\n');

export const defaultRunner:CommandRunner=(program,args,options)=>new Promise((resolvePromise,reject)=>{
 const child=spawn(program,args,{cwd:options.cwd,env:options.env??process.env,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';
 child.stdout.on('data',chunk=>{stdout+=chunk;if(stdout.length>8_000_000)stdout=stdout.slice(-4_000_000);});
 child.stderr.on('data',chunk=>{stderr+=chunk;if(stderr.length>8_000_000)stderr=stderr.slice(-4_000_000);});
 const timer=options.timeoutMs?setTimeout(()=>child.kill('SIGTERM'),options.timeoutMs):undefined;
 child.once('error',error=>{if(timer)clearTimeout(timer);reject(error);});
 child.once('close',code=>{if(timer)clearTimeout(timer);resolvePromise({code:code??1,stdout,stderr});});
});

/** Runs `agentos …` of one specific release (never handed over to <home>/current by the launcher). */
export function releaseCli(home:string,run:CommandRunner,env:NodeJS.ProcessEnv=process.env){
 return (root:string,args:string[],timeoutMs=600_000)=>run(process.execPath,[join(root,'bin','agentos.mjs'),...args,'--home',home],{cwd:root,timeoutMs,env:{...env,AGENTOS_LAUNCHER_HOP:'1',AGENT_OS_HOME:home}});
}

/** The default: services are "running" when a supervisor or Control record exists; down/up through that release's CLI. */
export function defaultServices(home:string,run:CommandRunner=defaultRunner,env:NodeJS.ProcessEnv=process.env):ServiceControl{
 const cli=releaseCli(home,run,env);
 const check=async(root:string,args:string[],what:string)=>{const result=await cli(root,args);if(result.code!==0)throw new Error(what+' 실패 (exit '+result.code+'):\n'+tail(result.stderr||result.stdout));};
 return {
  // Only this home's releases count: services another install (a source checkout) runs are not stopped or started by an update,
  // which then only switches <home>/current (agentos switch-install moves the services over).
  running:async()=>{
   const mine=[join(home,'current')+'/',join(home,'releases')+'/',await realpath(join(home,'releases')).then(path=>path+'/',()=>null)].filter((item):item is string=>Boolean(item));
   for(const name of ['supervisor','control']){
    const entry=await readFile(join(home,'private',name+'-process.json'),'utf8').then(text=>String((JSON.parse(text) as {entry?:unknown}).entry??''),()=>null);
    if(entry!==null&&(!entry.startsWith('/')||mine.some(prefix=>entry.startsWith(prefix))))return true;
   }
   return false;
  },
  stop:root=>check(root,['down'],'서비스 정지 (agentos down)'),
  // Not start(): that also restarts the launchd/systemd service and would cut running work off.
  resume:root=>check(root,['up'],'서비스 재개 (agentos up)'),
  start:async root=>{await restartServiceManager(home,root,run,env);await check(root,['up'],'서비스 시작 (agentos up)');},
  healthy:async timeoutMs=>{
   const port=await readFile(join(home,'private','config.json'),'utf8').then(text=>Number((JSON.parse(text) as {controlPort?:number}).controlPort??4310),()=>4310);
   const until=Date.now()+timeoutMs;let detail='응답 없음';
   while(Date.now()<until){
    try{const response=await fetch('http://127.0.0.1:'+port+'/health/ready',{signal:AbortSignal.timeout(5000),redirect:'error'});if(response.ok)return {ok:true,detail:'/health/ready 200 (포트 '+port+')'};detail='/health/ready '+response.status;}
    catch(error){detail=describe(error);}
    await new Promise(next=>setTimeout(next,1000));
   }
   return {ok:false,detail};
  },
 };
}
/**
 * A LaunchAgent / systemd unit that runs <home>/current keeps its supervisor process from before the switch (paused by `down`).
 * Restart it so the next process is the new release; `up` then resumes admission. Nothing happens without such a service.
 */
export async function restartServiceManager(home:string,root:string,run:CommandRunner,env:NodeJS.ProcessEnv=process.env):Promise<'launchd'|'systemd'|null>{
 const definition=await serviceDefinition(home,env);
 if(!definition?.forHome)return null;
 if(definition.kind==='launchd'){const uid=process.getuid?.();await run('/bin/launchctl',['kickstart','-k','gui/'+uid+'/ai.agent-os.control'],{timeoutMs:60_000,env});return 'launchd';}
 await run('systemctl',['--user','restart','agentos.service'],{timeoutMs:240_000,env});
 return 'systemd';
}
export async function serviceDefinition(home:string,env:NodeJS.ProcessEnv=process.env):Promise<{kind:'launchd'|'systemd';path:string;forHome:boolean;usesCurrent:boolean;program:string|null}|null>{
 const userHome=env.HOME??homedir();
 const candidates:[('launchd'|'systemd'),string][]=process.platform==='darwin'?[['launchd',join(userHome,'Library','LaunchAgents','ai.agent-os.control.plist')]]:[['systemd',join(env.XDG_CONFIG_HOME&&env.XDG_CONFIG_HOME.startsWith('/')?env.XDG_CONFIG_HOME:join(userHome,'.config'),'systemd','user','agentos.service')]];
 for(const [kind,path] of candidates){
  const text=await readFile(path,'utf8').catch(()=>null);
  if(text===null)continue;
  const forHome=text.includes(home.replaceAll('&','&amp;'))||text.includes(home);
  const program=/(\/[^"<>\n]*scripts\/agent-os\.ts)/.exec(text)?.[1]??null;
  return {kind,path,forHome,usesCurrent:Boolean(program?.startsWith(join(home,'current')+'/')),program};
 }
 return null;
}

// ---- read-only looks at the Control database (apps/control/src/update-service.ts readDatabase; node:sqlite, never written) ----
/** Agent (native) runs queued or running — the upgrade runner's own check before it stops AgentOS (scripts/upgrade.ts). */
export const activeAgentRuns=(home:string)=>readDatabase(home,db=>{try{return Number((db.prepare("SELECT count(*) AS n FROM native_runs WHERE state IN ('queued','running')").get() as {n?:number}|undefined)?.n??0);}catch{return 0;}});

// ---- database snapshot around the switch ----
const dbFiles=['agent-os.db','agent-os.db-wal','agent-os.db-shm'];
const fileHash=async(path:string)=>readFile(path).then(bytes=>createHash('sha256').update(bytes).digest('hex'),()=>null);
/** Copies the Control database (stopped services: no writer) to private/update-backups/<time>-<from>/. Keeps the newest three. */
export async function snapshotDatabase(home:string,from:string,now=Date.now()):Promise<{dir:string;hash:string|null}|null>{
 const privateDir=join(home,'private');
 if(!await stat(join(privateDir,'agent-os.db')).then(info=>info.isFile(),()=>false))return null;
 const root=join(privateDir,'update-backups'),dir=join(root,new Date(now).toISOString().replace(/[:.]/g,'-')+'-'+from);
 await mkdir(dir,{recursive:true,mode:0o700});
 for(const name of dbFiles){const source=join(privateDir,name);if(await stat(source).then(()=>true,()=>false)){await copyFile(source,join(dir,name));await chmod(join(dir,name),0o600);}}
 const all=(await readdir(root)).sort();
 for(const old of all.slice(0,Math.max(0,all.length-3)))await rm(join(root,old),{recursive:true,force:true});
 return {dir,hash:await fileHash(join(dir,'agent-os.db'))};
}
/** Puts the snapshot back when the failed release changed the database (a migration); the changed files are kept beside it. */
export async function restoreDatabase(home:string,snapshot:{dir:string;hash:string|null}):Promise<boolean>{
 const privateDir=join(home,'private');
 if(await fileHash(join(privateDir,'agent-os.db'))===snapshot.hash)return false;
 const aside=join(snapshot.dir,'after-failed-update');await mkdir(aside,{recursive:true,mode:0o700});
 for(const name of dbFiles){const path=join(privateDir,name);if(await stat(path).then(()=>true,()=>false))await rename(path,join(aside,name));}
 for(const name of dbFiles){const saved=join(snapshot.dir,name);if(await stat(saved).then(()=>true,()=>false)){await copyFile(saved,join(privateDir,name));await chmod(join(privateDir,name),0o600);}}
 return true;
}

// ---- the command ----
export async function packageCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const [command,...rest]=argv;
 try{
  switch(command){
   case 'update':return await updateCommand(rest,deps);
   case 'setup':case 'install':{const {setupCommand}=await import('./package-setup.ts');return await setupCommand(rest,deps);}
   case 'migrate-to-package':{const {migrateCommand}=await import('./package-migrate.ts');return await migrateCommand(rest,deps);}
   case 'package':return await verifyCommand(rest,deps);
   case 'service':{const {serviceCommand}=await import('./package-setup.ts');return await serviceCommand(rest,deps);}
   case 'switch-install':{const {switchInstallCommand}=await import('./switch-install.ts');return await switchInstallCommand(rest,deps);}
   default:deps.io.err('알 수 없는 명령: '+command);return 2;
  }
 }catch(error){deps.io.err('agentos '+command+': '+describe(error));return 1;}
}

const updateOptions={check:{type:'boolean'},yes:{type:'boolean',short:'y'},rollback:{type:'boolean'},channel:{type:'string'},version:{type:'string'},registry:{type:'string'},tarball:{type:'string'},bundle:{type:'string'},auto:{type:'boolean'},'when-idle':{type:'boolean'},
 json:{type:'boolean'},verbose:{type:'boolean',short:'v'},home:{type:'string'},'health-timeout':{type:'string'},keep:{type:'string'},force:{type:'boolean'},limit:{type:'string'},offline:{type:'boolean'},'zero-downtime':{type:'string'},'max-drain':{type:'string'},supervisor:{type:'string'},help:{type:'boolean',short:'h'}} as const;
export const updateUsage=`agentos update — AgentOS 업데이트·되돌리기 (설정 › 업데이트 화면과 같은 동작, docs/install.md)

  agentos update check              새 버전이 있는지만 확인 (= --check)
  agentos update list [--json]      보관된 릴리스(되돌릴 수 있는 버전, DB 호환 여부)와 설치할 수 있는 최근 릴리스(릴리스 노트 요약) — --limit N(기본 8), --offline
  agentos update apply              채널의 새 버전을 받아 적용 (= agentos update; 터미널이면 확인을 묻고, 아니면 --yes 필요)
  agentos update apply --version X  목록에서 고른 버전으로 (내리기도 가능). <홈>/releases/X 가 보관되어 있으면 내려받지 않고 전환
  agentos update rollback           바로 전 릴리스로 되돌리기 (= --rollback). --version X 로 보관된 다른 버전 선택
                                    DB 마이그레이션은 되돌리지 않습니다: 옛 버전이 지금 DB를 읽지 못하면(호환 불가 마이그레이션) 거부하고 이유를 보여 줍니다(--force 로 강행)
  agentos update status [--json]    현재·이전 버전, 채널, 자동 업데이트 설정, 마지막 확인과 결과
  새로 설치하면 자동 업데이트는 꺼져 있습니다(update.auto=off + 주기 확인): 새 버전을 알리기만 하고, 적용은 위 명령이나 설정 › 업데이트에서 직접 합니다.
  이미 쓰던 설치의 설정은 바뀌지 않습니다. 바꾸기: agentos settings set update.auto off|check|download|apply

                                    GitHub 릴리스 번들로 설치했으면(install.sh) 새 버전은 GitHub 릴리스(AGENTOS_RELEASE_REPO, 기본 jung-geun/agent-os)의
                                    이 플랫폼 번들과 SHA256SUMS 에서, 아니면 npm 레지스트리의 채널 태그에서 찾습니다
  agentos update --channel beta     채널을 바꾸고(저장) 그 채널 기준으로 확인/적용. stable=latest 태그, beta=beta 태그
  agentos update --bundle FILE      GitHub 릴리스 번들(agentos-<버전>-<플랫폼>.tar.gz, scripts/install.sh가 받는 것)로 — 레지스트리 없이
  옵션: --yes  --verbose(단계별 과정까지 출력)  --registry URL  --tarball FILE(이미 받은 tgz, 레지스트리 무결성 대신 manifest로 검증)  --health-timeout 초(기본 180)  --keep N(보관 릴리스, 기본은 설정 update.keepReleases=2)
        --auto  update.auto=apply 가 시작한 적용: 무중단 경로를 쓸 수 없고 에이전트 작업 중이면 아무것도 바꾸지 않고 끝냄, 두 번 되돌려진 버전은 건너뜀
        --when-idle  (apply·rollback) 무중단 경로를 쓸 수 없고 에이전트 작업 중이면 정지하지 않고 미룸 — 설정 › 업데이트 화면이 붙임
  무중단 경로(docs/zero-downtime-update.md): supervisor가 세대 모드이고 새 DB 마이그레이션이 모두 확장형이면 새 버전을 옆에 띄워 새 요청부터 넘기고,
  진행 중 작업은 이전 버전에서 끝까지 마무리합니다. 조건이 안 되면 이유를 보여 주고 기존 방식(정지 → 전환 → 시작)으로 합니다.
  agentos update --zero-downtime auto|off   무중단 경로 켜기(기본, 번들 설치)·끄기 — supervisor가 서비스를 다시 띄울 때(agentos down 뒤 up) 적용
  agentos update --max-drain 분             이전 버전이 진행 중 작업을 마무리할 최대 시간 (기본 30분; 넘으면 안전 지점에서 멈추고 새 버전이 이어감)
  agentos update --supervisor auto|rust|node  감독 프로세스 선택 (auto: 지금은 TypeScript) — supervisor가 다시 시작될 때 적용
  비상 끄기: 서비스 환경에 AGENTOS_ZERO_DOWNTIME=off (LaunchAgent/systemd) 후 agentos down && agentos up`;

async function updateCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const {values,positionals}=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:updateOptions});
 const {io,home}=deps;
 if(values.help){io.out(updateUsage);return 0;}
 const sub=positionals[0];
 if(sub==='status'){if(positionals.length>1)throw new Error('사용법: agentos update status [--json]');return await statusCommand(deps,Boolean(values.json));}
 if(sub!==undefined&&!['check','list','apply','rollback'].includes(sub)||positionals.length>1)throw new Error('알 수 없는 인수: '+positionals.join(' ')+'\n\n'+updateUsage);
 if(values.channel!==undefined&&!UpdateChannel.safeParse(values.channel).success)throw new Error('--channel은 stable 또는 beta입니다.');
 if(values.version!==undefined&&!PackageVersion.safeParse(values.version).success)throw new Error('--version은 npm 버전(1.2.3, 1.2.3-beta.1)이어야 합니다.');
 const env=deps.env??process.env;
 if(env.AGENTOS_DISABLE_UPDATES==='1')throw new Error('AGENTOS_DISABLE_UPDATES=1: 이 기계에서는 업데이트가 꺼져 있습니다.');
 const method=detectInstallMethod({...hostEditionProbe(env),installRoot:deps.root});
 if(method==='container')throw new Error(containerUpdateMessage);
 if(method!=='npm')throw new Error('이 AgentOS는 소스 설치('+deps.root+')입니다. 소스 설치는 agentos_upgrade·릴리스 태그로 업데이트합니다. npm 패키지로 옮기려면: agentos migrate-to-package --dry-run');
 if(values['zero-downtime']!==undefined||values['max-drain']!==undefined){
  const mode=values['zero-downtime']?.trim().toLowerCase();
  if(mode!==undefined&&!['auto','on','off'].includes(mode))throw new Error('--zero-downtime 은 auto(=on) 또는 off 입니다.');
  const minutes=values['max-drain']===undefined?undefined:Number(values['max-drain']);
  if(minutes!==undefined&&(!Number.isInteger(minutes)||minutes<1||minutes>1440))throw new Error('--max-drain 은 1~1440 사이의 분입니다.');
  const saved=await writeUpdateSettings(home,{...mode?{zeroDowntime:mode==='off'?'off' as const:'auto' as const}:{},...minutes?{maxDrainMinutes:minutes}:{}});
  io.out(values.json?json({zeroDowntime:saved.zeroDowntime??'auto',maxDrainMinutes:saved.maxDrainMinutes??30}):'무중단 업데이트: '+((saved.zeroDowntime??'auto')==='off'?'꺼짐':'켜짐(번들 설치)')+' · 최대 drain '+(saved.maxDrainMinutes??30)+'분 — 켜고 끄기는 다음 agentos down && agentos up 부터 적용됩니다.');
  return 0;
 }
 if(values.supervisor){
  const supervisor=SupervisorSetting.safeParse(values.supervisor.trim().toLowerCase());
  if(!supervisor.success)throw new Error('--supervisor 는 auto, rust, node 중 하나입니다.');
  const saved=await writeUpdateSettings(home,{supervisor:supervisor.data});
  io.out(values.json?json({supervisor:saved.supervisor??'auto'}):'감독 프로세스: '+(saved.supervisor??'auto')+' — 감독 프로세스가 다시 시작될 때 적용됩니다 (agentos restart, 또는 로그인 서비스 재시작).');
  return 0;
 }
 if(sub==='list'){
  const limit=values.limit===undefined?8:Number(values.limit);
  if(!Number.isInteger(limit)||limit<1||limit>30)throw new Error('--limit 은 1~30 입니다.');
  return await listCommand(deps,{json:Boolean(values.json),limit,offline:Boolean(values.offline)});
 }
 const keep=values.keep===undefined?keepReleasesOf(await readUpdateSettings(home)):Number(values.keep);
 if(!Number.isInteger(keep)||keep<2||keep>10)throw new Error('--keep 은 2~10 입니다.');
 const healthMs=Number(values['health-timeout']??180)*1000;
 if(values.rollback||sub==='rollback')return await withUpdateLock(home,()=>rollback(deps,{yes:Boolean(values.yes),healthMs,version:values.version,force:Boolean(values.force),json:Boolean(values.json),keep,whenIdle:Boolean(values['when-idle']),verbose:Boolean(values.verbose)}));
 return await withUpdateLock(home,()=>update(deps,{check:Boolean(values.check)||sub==='check',yes:Boolean(values.yes),channel:values.channel as UpdateChannel|undefined,version:values.version,registry:values.registry,tarball:values.tarball,
  bundle:values.bundle,json:Boolean(values.json),healthMs,keep,auto:Boolean(values.auto),force:Boolean(values.force),whenIdle:Boolean(values['when-idle']),verbose:Boolean(values.verbose)}));
}

interface UpdateRequest {check:boolean;yes:boolean;channel:UpdateChannel|undefined;version:string|undefined;registry:string|undefined;tarball:string|undefined;bundle?:string|undefined;json:boolean;healthMs:number;keep:number;auto?:boolean;
 /** Go to a release that cannot read the database as it is (switchCompat) anyway. */
 force?:boolean;
 /** The owner takes the running release back (`agentos update rollback`, the screen's 되돌리기): it is not offered automatically again. */
 rollback?:boolean;
 /**
  * Started from a screen (설정 › 업데이트, TUI /update): the owner chose the version, but nobody watches a prompt. Like --auto, the
  * stop-and-restart path is never taken over an agent's run in progress — it is deferred with the reason (the zero-downtime path
  * still goes ahead: runs finish on the release they started on). Unlike --auto it stays an explicit choice (rolled-back versions too).
  */
 whenIdle?:boolean;
 /** Startup discovery uses a short deadline, not a deadline on the actual installation. */
 tuiDiscoveryMs?:number;
 /** Every step as it happens, also at a terminal. */
 verbose?:boolean|undefined}
/** Stage names and quarters of a download as lines, for `--verbose` and <home>/update/apply.log. */
function progressLines(out:(text:string)=>void){
 let told=0;
 return (file:UpdateProgressFile,change:'stage'|'download')=>{
  if(change==='stage'){const stage=file.stages.findLast(item=>item.state==='active');if(stage){told=0;out('▸ '+updateStageLabel(stage.name));}return;}
  const percent=downloadPercent(file.download),quarter=percent===null?0:Math.floor(percent/25)*25;
  if(quarter>told&&quarter<100){told=quarter;out('  '+downloadText(file.download!));}
 };
}
const downloadHooks=(progress:UpdateProgressRecorder|null)=>progress?{onProgress:(received:number,total:number|null)=>{progress.stage('download');progress.download(received,total);},onVerify:()=>progress.stage('verify')}:{};
/** Follows the supervisor's switch in the database: the new generation registered → its health is waited for → it is active. */
async function followSwitch<T>(progress:UpdateProgressRecorder,version:string,lines:()=>Promise<GenerationLine[]>,work:()=>Promise<T>):Promise<T>{
 const known=new Set((await lines().catch(()=>[])).map(line=>line.id));
 let stopped=false,timer:NodeJS.Timeout|undefined;
 const look=async()=>{
  const fresh=(await lines().catch(()=>[])).find(line=>line.version===version&&!known.has(line.id));
  if(stopped)return;
  if(fresh)progress.advance(fresh.state==='active'?'switch':'health');
  timer=setTimeout(()=>void look(),500);timer.unref();
 };
 progress.stage('start');await progress.flush();
 timer=setTimeout(()=>void look(),500);timer.unref();
 try{return await work();}finally{stopped=true;clearTimeout(timer);}
}
/**
 * What a person at a terminal sees of an update: the versions, that it downloads and installs, the result. Everything else is held
 * back and shown when the update fails. Logs, screens and --verbose get every line as it happens.
 */
function quietIo(io:UpdateIo):{io:UpdateIo;progress:(file:UpdateProgressFile,change:'stage'|'download')=>void;reveal:()=>void}{
 const held:string[]=[],detail=(text:string)=>{held.push(text);},lines=progressLines(detail);
 let downloading=false;
 return {io:{...io,detail},reveal:()=>{if(held.length)io.err('진행 과정:\n'+held.splice(0).map(line=>'  '+line).join('\n'));},
  progress:(file,change)=>{
   lines(file,change);
   if(change==='download'&&!downloading&&file.download?.total){downloading=true;io.out('내려받는 중… ('+Math.round(file.download.total/1048576)+' MB)');}
  }};
}
/** `agentos update` with its progress on record: whatever ends it — a result, a refusal, an error — ends the record too. */
async function update(deps:UpdateDeps,request:UpdateRequest):Promise<number>{
 const quiet=deps.io.tty&&!request.verbose&&!request.json?quietIo(deps.io):null;
 if(quiet)deps={...deps,io:quiet.io};
 if(request.check)return await runUpdate(deps,request,null);
 const env=deps.env??process.env,current=await readCurrent(deps.home).catch(()=>null);
 const progress=await UpdateProgressRecorder.begin(deps.home,{kind:request.rollback?'rollback':'apply',trigger:request.auto?'automatic':request.whenIdle?'screen':'terminal',from:current?.version??null,to:request.version??null,adopt:request.auto?env[progressIdVariable]??null:null},
  {...deps.now?{now:deps.now}:{},...request.json?{}:{onChange:quiet?.progress??progressLines(text=>deps.io.out(text))}});
 try{
  if(request.tuiDiscoveryMs===undefined&&progress.file.stages.every(stage=>stage.state==='pending'))progress.stage('check');
  const code=await runUpdate(deps,request,progress);
  if(code===1&&progress.finished)quiet?.reveal();
  if(!progress.finished)await progress.discard();// up to date, or not confirmed: there was nothing to follow
  return code;
 }catch(error){quiet?.reveal();if(error instanceof TuiDiscoveryError)await progress.discard();else await progress.finish('failed',describe(error));throw error;}
}
class TuiDiscoveryError extends Error {}

async function ownsTuiServices(deps:UpdateDeps,root:string):Promise<boolean>{
 if(deps.services)return true;
 const {home}=deps,env=deps.env??process.env,definition=await serviceDefinition(home,env);
 if(definition?.forHome&&definition.program&&!definition.usesCurrent&&!definition.program.startsWith(releasesDir(home)+'/'))return false;
 const {requireOwnInstall}=await import('./doctor-fix.ts');
 return await requireOwnInstall(home,root).then(()=>true,()=>false);
}

/** From the owner's parsed TUI command only. The lock covers both selection and apply. */
export async function updateAtTuiStart(deps:UpdateDeps,discoveryMs=2_000):Promise<boolean>{
 const {home,root,io}=deps,env=deps.env??process.env;
 if(env.AGENTOS_DISABLE_UPDATES==='1'||env.AGENTOS_TUI_REEXEC==='1'||detectInstallMethod({...hostEditionProbe(env),installRoot:root})!=='npm')return false;
 if((await readUpdateSettings(home)).onTui===false)return false;
 const before=await readCurrent(home);
 if(!before||before.root!==await realpath(root).catch(()=>null)||!await ownsTuiServices(deps,before.root))return false;
 try{
  return await withUpdateLock(home,async()=>{
   const active=await readCurrent(home);
   if(!active||active.root!==before.root)return false;
   const code=await update(deps,{check:false,yes:true,channel:undefined,version:undefined,registry:undefined,tarball:undefined,json:false,
    healthMs:180_000,keep:keepReleasesOf(await readUpdateSettings(home)),auto:true,verbose:true,tuiDiscoveryMs:discoveryMs});
   const after=await readCurrent(home);
   return code===0&&!!after&&compareSemver(after.version,active.version)>0;
  });
 }catch(error){
  io.err(error instanceof TuiDiscoveryError?'업데이트 출처에 제때 연결하지 못했습니다. 지금 버전으로 TUI를 엽니다.':
   describe(error).startsWith('다른 agentos update')?'다른 업데이트가 진행 중입니다. 지금 버전으로 TUI를 엽니다.':'자동 업데이트를 마치지 못했습니다. 지금 버전으로 TUI를 엽니다 (agentos update status).');
  return false;
 }
}

async function requireNoRescueJournal(home:string){
 if(await hasRescueJournal(home))throw new Error('중단된 복구 기록이 있습니다. 업데이트하기 전에 agentos rescue 를 실행하세요 (홈: '+home+').');
}

async function runUpdate(deps:UpdateDeps,request:UpdateRequest,progress:UpdateProgressRecorder|null):Promise<number>{
 const {home,io}=deps,now=deps.now??Date.now,stamp=()=>new Date(now()).toISOString(),run=deps.run??defaultRunner,env=deps.env??process.env;
 await requireNoRescueJournal(home);
 const current=await readCurrent(home);
 if(!current)throw new Error(join(home,'current')+' 링크가 없습니다. 먼저 agentos setup 을 실행하세요.');
 const state=await readState(home);
 let settings=await readUpdateSettings(home);
 if(request.channel&&request.channel!==settings.channel){settings=await writeUpdateSettings(home,{channel:request.channel});io.out('채널을 '+request.channel+'(으)로 바꿨습니다 (dist-tag '+channelDistTag[request.channel]+').');}
 const channel=settings.channel,tui=request.tuiDiscoveryMs!==undefined;
 const deadline=tui?AbortSignal.timeout(request.tuiDiscoveryMs!):null;
 const metadataFetch:FetchLike|undefined=deadline?(url,init)=>(deps.fetch??fetch)(url,{...init,signal:init?.signal?AbortSignal.any([init.signal,deadline]):deadline}):deps.fetch;
 const discovery=async<T>(read:()=>Promise<T>):Promise<T>=>{try{return await read();}catch(error){if(tui)throw new TuiDiscoveryError();throw error;}};
 const step=(text:string)=>{if(!request.json)(io.detail??io.out)('· '+text);};
 let announced=false;
 const announce=(version:string)=>{if((io.detail||tui)&&!announced)io.out('현재 버전 '+current.version+' · '+(compareSemver(version,current.version)>0?'새 버전 ':'바꿀 버전 ')+version);announced=true;};
 // Which version, from where: an npm tarball, a release bundle, a release install.sh already unpacked, or the registry.
 let target:{version:string;entry:PackageVersionEntry|null;tarball:string|null;bundle?:string;remoteBundle?:BundleRelease;preinstalled?:boolean};let registry:string|null=null;
 if(request.tarball&&request.bundle)throw new Error('--tarball 과 --bundle 은 함께 쓸 수 없습니다.');
 const ready=request.version&&!request.tarball&&!request.bundle&&!request.registry&&safeVersion(request.version)?await verifyManifest(releaseRoot(home,request.version,current.name)):null;
 if(request.bundle){
  const bundle=resolve(request.bundle),info=await bundleInfo(bundle,run);
  if(info.name!==current.name)throw new Error('번들은 '+info.name+' 패키지입니다 (설치된 것: '+current.name+').');
  if(info.platform!==hostPackagePlatform())throw new Error('번들은 '+info.platform+'용입니다 (이 기계: '+(hostPackagePlatform()??process.platform+'-'+process.arch)+').');
  target={version:info.version,entry:null,tarball:null,bundle};
 }else if(ready?.ok&&ready.version===request.version&&request.version!==current.version){
  target={version:request.version,entry:null,tarball:null,preinstalled:true};
 }else if(request.tarball){
  const tarball=resolve(request.tarball),info=await packageJsonInTarball(tarball,run);
  if(info.name!==current.name)throw new Error('tarball은 '+info.name+' 패키지입니다 (설치된 것: '+current.name+').');
  target={version:info.version,entry:null,tarball};
 }else if(!request.registry&&isBundleRelease(home,current.version)){
  // A release-bundle install (scripts/install.sh): new versions are GitHub releases, not an npm registry (release-bundles.ts).
  const release=await discovery(()=>fetchBundleRelease({env,fetch:metadataFetch,version:request.version??null})).catch(error=>{
   if(error instanceof TuiDiscoveryError)throw error;
   throw new Error(describe(error)+'\nGitHub 릴리스 번들로 설치한 AgentOS입니다 ('+releaseRepo(env)+'). GitHub에 닿지 않으면: 설치 명령(install.sh)을 다시 실행해 새 버전을 <홈>/releases에 받아 두고 agentos update --version <버전>, 또는 받은 파일로 agentos update --bundle agentos-<버전>-<플랫폼>.tar.gz');
  });
  await updateState(home,value=>({...value,lastCheckAt:stamp(),latest:request.version?value.latest:{channel,version:release.version}}));
  const already=await lstat(join(releasePrefix(home,release.version),'bundle.json')).then(()=>true,()=>false)&&release.version!==current.version&&(await verifyManifest(releaseRoot(home,release.version,current.name))).ok;
  if(release.version===current.version||compareSemver(release.version,current.version)<=0&&!request.version||request.check||already){
   target={version:release.version,entry:null,tarball:null,...already?{preinstalled:true}:{}};
  }else{
   target={version:release.version,entry:null,tarball:null,remoteBundle:release};
  }
  registry='github:'+releaseRepo(env);
 }else{
  registry=await pickRegistry({explicit:request.registry,remembered:state.registry,env,...tui?{askNpm:false}:{}});
  const fromBundle=await lstat(join(releasePrefix(home,current.version),'bundle.json')).then(()=>true,()=>false);
  const packument=await discovery(()=>fetchPackument(registry!,current.name,metadataFetch)).catch(error=>{
   // A release-bundle install (scripts/install.sh) has no registry to ask unless the package is published.
   if(error instanceof TuiDiscoveryError)throw error;
   throw fromBundle?new Error(describe(error)+'\nGitHub 릴리스 번들로 설치한 AgentOS입니다: 설치 명령(install.sh)을 다시 실행하면 새 버전을 <홈>/releases에 받아 두고, agentos update --version <버전> 으로 전환합니다 (또는 install.sh --update).'):error;
  });
  const resolved=resolveTarget(packument,{channel,version:request.version});
  target={version:resolved.version,entry:resolved.entry,tarball:null};
  await updateState(home,value=>({...value,registry,lastCheckAt:stamp(),latest:request.version?value.latest:{channel,version:resolved.version}}));
 }
 if(!safeVersion(target.version))throw new Error('쓸 수 없는 버전 이름: '+target.version);
 if(target.version!==current.version)progress?.target(target.version,current.version);
 // Files handed in by the update.auto=apply check (--auto) are not an owner's explicit choice: rolled-back versions stay skipped.
 const explicit=Boolean(request.version||(request.tarball||request.bundle)&&!request.auto);
 const newer=compareSemver(target.version,current.version)>0;
 if(tui&&!newer)return 0;
 if(target.version===current.version){
  const message=io.detail?'✓ 최신 버전입니다 ('+current.version+')':'최신입니다: '+current.name+'@'+current.version+(explicit?'':' ('+channel+' 채널)');
  if(!request.check)await updateState(home,value=>value.last?.outcome==='checked'?value:({...value,last:{at:stamp(),from:current.version,to:current.version,outcome:'up_to_date',error:null}}));
  io.out(request.json?json({state:'up_to_date',current:current.version,channel}):message);return 0;
 }
 if(!explicit&&!newer){io.out(request.json?json({state:'up_to_date',current:current.version,latest:target.version,channel}):'최신입니다: 설치된 '+current.version+' ≥ '+(registry?.startsWith('github:')?registry.slice(7)+' 최신 릴리스':channel+' 채널')+'의 '+target.version);return 0;}
 if(!explicit&&(state.rolledBack[target.version]??0)>=2){io.out(target.version+'은(는) 두 번 되돌려져서 자동으로는 다시 시도하지 않습니다. 직접 하려면: agentos update --version '+target.version);return 0;}
 if(request.check){
  io.out(request.json?json({state:'available',current:current.version,latest:target.version,channel,registry}):'새 버전: '+current.name+' '+current.version+' → '+target.version+' ('+channel+' 채널). 적용: agentos update');
  return 0;
 }
 announce(target.version);
 if(tui)progress?.stage('check');
 if(!request.yes){
  if(!io.ask){io.err(current.version+' → '+target.version+' 업데이트는 확인이 필요합니다. agentos update --yes 로 다시 실행하세요.');return 1;}
  progress?.waiting(true);
  const answer=await io.ask((io.detail?'':current.version+' → '+target.version+': ')+(newer?'업데이트할까요? ':'이전 버전으로 내릴까요? ')+((await zeroDowntimeAvailable({home,currentRoot:current.root,env})).ok?'진행 중인 작업은 끊기지 않습니다.':'서비스가 잠시 멈췄다가 다시 시작됩니다.')+' [y/N] ');
  if(!/^(y|yes|예|네)$/i.test(answer.trim())){io.out('적용하지 않았습니다.');return 1;}
  progress?.waiting(false);
 }
 const services=deps.services??defaultServices(home,run,env);
 const pausedFile=join(home,'private','operator-paused');
 const intentionallyStopped=async()=>Boolean(await activeMaintenanceMarker(new PrivateStore(join(home,'private'))));
 if(tui&&(await intentionallyStopped()||!deps.services&&!await lstat(join(home,'private','config.json')).then(()=>true,()=>false))){
  const message='Control이 멈춰 있거나 설정되지 않아 '+target.version+' 자동 적용을 미뤘습니다. 지금 버전으로 TUI를 엽니다.';
  await progress?.finish('deferred',message);io.out(message);return 3;
 }
 if(io.detail)io.out('설치하는 중…');
 // update.auto=apply: like the upgrade runner, never cut an agent's work off. On the zero-downtime path the work goes on in the old
 // release while the new one takes new requests, so busy is no reason to wait; without that path the next check tries again.
 const early=await zeroDowntimeAvailable({home,currentRoot:current.root,env});
 const holdForRuns=Boolean(request.auto||request.whenIdle);
 progress?.plan(await services.running().catch(()=>true)?early.ok?'zero_downtime':'restart':null);
 const defer=async(busy:number,reasons:readonly string[],prepared:boolean)=>{
  const message='에이전트 작업 '+busy+'개가 진행 중이라 '+target.version+(request.auto?' 자동 적용을 미뤘습니다 (다음 확인 때 다시 시도). ':(request.rollback?' 되돌리기를':' 적용을')+' 미뤘습니다 — 서비스를 멈추면 그 작업이 끊깁니다. 작업이 끝난 뒤 다시 하세요. ')+(prepared?'새 릴리스는 준비해 두었고 서비스는 그대로입니다.':'아무것도 바꾸지 않았습니다.')+' 무중단 경로를 쓸 수 없는 이유: '+reasons.join('; ');
  await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
  await progress?.finish('deferred',message);
  io.out(request.json?json({state:'deferred',reason:'agent_busy',runs:busy,zeroDowntime:{ok:false,reasons}}):message);return 3;
 };
 if(holdForRuns&&!early.ok){
  const busy=await activeAgentRuns(home);
  if(busy)return await defer(busy,early.reasons,false);
 }
 // Do not even re-verify in place while a generation is using that installation (native/link preparation mutates it).
 if((await generationReleaseVersions(home)).has(target.version)){
  const message=target.version+' 릴리스는 실행 중인 세대가 사용하고 있습니다. 세대가 끝난 뒤 다시 시도하세요.';
  await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
  io.out(request.json?json({state:'deferred',reason:'generation_draining',version:target.version}):message);return 3;
 }
 const releaseInUse=()=>installedReleaseInUse(home,target.version,deps.readReleaseUse);
 const inUseMessage=()=>target.version+' 릴리스의 실행 경로를 보호하기 위해 덮어쓰지 않습니다. supervisor, host bridge 및 Control을 확인하세요.';
 if(!target.preinstalled&&await releaseInUse()){
  const message=inUseMessage();
  await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
  await progress?.finish('deferred',message);
  io.out(request.json?json({state:'deferred',reason:'release_in_use',version:target.version}):message);return 3;
 }
 // 1. Download and verify.
 await mkdir(join(updateDir(home),'cache'),{recursive:true,mode:0o700});
 if(target.remoteBundle){
  const release=target.remoteBundle;
  const got=await downloadBundle(release,join(updateDir(home),'cache'),{env,fetch:deps.fetch,...downloadHooks(progress)});
  if(got.reused){progress?.skip('download');progress?.stage('verify');}
  step(release.asset.name+(got.reused?' (받아 둔 파일, SHA256SUMS 확인)':' 내려받음 ('+Math.round(got.bytes/1048576)+' MB, SHA256SUMS 확인)')+' — GitHub '+release.repo+' '+release.tag);
  target.bundle=got.path;
 }
 let tarball=target.tarball;
 if(!tarball&&!target.bundle&&!target.preinstalled){
  const file=join(updateDir(home),'cache',current.name.replace('/','-').replace(/^@/,'')+'-'+target.version+'.tgz');
  const cached=state.downloaded?.version===target.version&&await readFile(state.downloaded.tarball).then(bytes=>verifyIntegrity(bytes,target.entry!.dist).ok,()=>false);
  if(cached){tarball=state.downloaded!.tarball;progress?.skip('download');progress?.stage('verify');step('내려받아 둔 '+target.version+' tarball 사용 (무결성 확인됨)');}
  else{const downloaded=await downloadTarball(target.entry!,file,deps.fetch,downloadHooks(progress));tarball=downloaded.path;step(target.version+' 내려받음 ('+Math.round(downloaded.bytes/1024)+' KB, '+downloaded.checked.join('+')+' 확인)');}
 }
 // 2. Install beside the running release.
 // A release install.sh already unpacked is checked where it is (and left there when the check fails).
 const staging=target.preinstalled?releasePrefix(home,target.version):releasePrefix(home,target.version)+'.staging-'+process.pid;
 if(!target.preinstalled){await rm(staging,{recursive:true,force:true});await mkdir(staging,{recursive:true,mode:0o700});}
 const stagingRoot=join(staging,'lib','node_modules',...current.name.split('/'));
 try{
  // A release that is already in place is checked where it is; a new one is unpacked first (its archive was checked before).
  progress?.stage(target.preinstalled?'verify':'install');
  if(target.preinstalled)step(releasePrefix(home,target.version)+' 에 이미 받아 둔 '+target.version+' 사용');
  else if(target.bundle){
   step('릴리스 번들 풀기 (의존성 포함, npm 없음) …');
   const unpacked=await run('tar',['-xzf',target.bundle,'-C',staging,'--strip-components=1'],{timeoutMs:1_800_000});
   if(unpacked.code!==0)throw new Error('번들 풀기 실패 (exit '+unpacked.code+'):\n'+tail(unpacked.stderr||unpacked.stdout));
  }else{
   step('npm으로 설치 (설치 스크립트 없음, 개발 의존성 제외) …');
   const npmArgs=['install','--global','--prefix',staging,tarball!,'--ignore-scripts','--omit=dev','--no-audit','--no-fund','--loglevel=error',...registry?['--registry',registry]:[]];
   const installed=await run(env.AGENTOS_NPM??'npm',npmArgs,{env:{...env,npm_config_update_notifier:'false'},timeoutMs:1_800_000});
   if(installed.code!==0)throw new Error('npm install 실패 (exit '+installed.code+'):\n'+tail(installed.stderr||installed.stdout));
  }
  const verdict=await verifyManifest(stagingRoot);
  if(!verdict.ok||verdict.version!==target.version)throw new Error('설치된 '+target.version+'의 manifest 검사 실패: '+(verdict.problems.slice(0,5).map(item=>item.path+' ('+item.problem+')').join(', ')||'버전 '+verdict.version));
  progress?.stage('install');
  // A kept release can be selected for rollback, but only prepare its files if no live process depends on them.
  if(target.preinstalled&&await releaseInUse())step('사용 중인 릴리스의 파일은 변경하지 않습니다.');
  else{
   await linkWorkspace(stagingRoot);
   const natives=await materializeNatives(stagingRoot,current.name,{env});
   const lost=natives.missing.filter(item=>item.required).map(item=>item.file);
   if(lost.length&&await lstat(join(current.root,'.build','host-bridge','host-bridge')).then(()=>true,()=>false))throw new Error('새 릴리스에 필수 네이티브 도우미가 없습니다: '+lost.join(', ')+' (플랫폼 패키지 '+hostPackagePlatform()+' 확인)');
   step('manifest 확인 (파일 '+verdict.checked+'개), 네이티브 도우미 '+(natives.installed.length+natives.unchanged.length)+'개'+(natives.missing.length?' (없음: '+natives.missing.map(item=>item.file).join(', ')+')':''));
  }
  // 3. The candidate checks itself: its own code loads its dependencies and verifies its manifest, without touching services.
  progress?.stage('self_check');
  const self=await releaseCli(home,run,env)(stagingRoot,['package','verify','--json'],300_000);
  if(self.code!==0)throw new Error('새 릴리스 자체 검사 실패:\n'+tail(self.stdout+'\n'+self.stderr));
  step('새 릴리스 자체 검사 통과 (package verify)');
  if(!target.preinstalled){
   if(await releaseInUse())throw new Error(inUseMessage());
   await rm(releasePrefix(home,target.version),{recursive:true,force:true});
   await rename(staging,releasePrefix(home,target.version));
  }
 }catch(error){if(!target.preinstalled)await rm(staging,{recursive:true,force:true});await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:describe(error).slice(0,1000)}}));throw error;}
 const newRoot=releaseRoot(home,target.version,current.name);
 const wasRunning=await services.running(),startAndCheck=wasRunning||tui;
 if(tui&&(await intentionallyStopped()||!await ownsTuiServices(deps,current.root))){
  const message='서비스 상태가 바뀌어 '+target.version+' 자동 적용을 미뤘습니다.';
  await progress?.finish('deferred',message);io.out(message);return 3;
 }
 // A legacy state file may have recorded an offline switch as successful. Attest the outgoing release instead.
 if(wasRunning&&!state.successfulRuns.includes(current.version)&&await services.healthy(Math.min(request.healthMs,5_000)).then(result=>result.ok,()=>false)){
  await updateState(home,value=>withCurrentRelease(recordSuccessfulRun(value,current.version),current.version));
 }
 // New database migrations are applied by the new release when it starts: the snapshot below is what a rollback puts back.
 const known=new Set(await migrationFiles(current.root)),added=(await migrationFiles(newRoot)).filter(name=>!known.has(name));
 if(added.length)step('새 DB 마이그레이션 '+added.length+'개 ('+added.slice(0,4).join(', ')+(added.length>4?' …':'')+'): 적용 전 DB 스냅샷을 남기고, 실패하면 되돌립니다');
 // Going to a release that lacks migrations the database already has (a downgrade): only when they are all additive, since the
 // database is never migrated back (update-service.ts switchCompat). The screen shows the same verdict and disables the button.
 const compat=await switchCompat({home,current:{version:current.version,root:current.root},target:{version:target.version,root:newRoot},
  otherRoots:(await listReleases(home,current.name)).map(version=>releaseRoot(home,version,current.name))});
 if(!compat.ok){
  if(!request.force){
   const message=target.version+'(으)로 바꿀 수 없습니다: '+compat.reason?.slice(0,450)+'\n'+downgradeGuidance(target.version);
   await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
   await clean(target.version);
   throw new Error(message);
  }
  if(!request.json)io.out('경고(--force): '+compat.reason);
 }
 async function clean(consumed:string,protect:readonly string[]=[]){
  const active=(await readCurrent(home))?.version??current!.version;
  await updateState(home,value=>{
   const pending=value.downloaded;
   return {...value,retentionKeep:request.keep,downloaded:pending&&PackageVersion.safeParse(pending.version).success&&
    pending.version!==consumed&&compareSemver(pending.version,active)>0&&(value.rolledBack[pending.version]??0)<2?pending:null};
  });
  return await pruneReleases(home,{keep:request.keep,protect,...deps.readReleaseUse?{readUse:deps.readReleaseUse}:{}}).catch(error=>{io.err('릴리스 정리 연기: '+describe(error));return [];});
 }
 const installed=(value:Awaited<ReturnType<typeof readState>>)=>({...value,releases:[{version:target.version,installedAt:stamp()},...value.releases.filter(item=>item.version!==target.version)].slice(0,20)});
 const finish=async(ran:boolean)=>{
  await updateState(home,value=>{
   if(request.rollback||!newer){
    value=forgetSuccessfulRun(value,current.version);
    value.rolledBack={...value.rolledBack,[current.version]:Math.max(2,(value.rolledBack[current.version]??0)+1)};
   }
   return {...withCurrentRelease(installed(ran?recordSuccessfulRun(value,target.version):value),target.version),
    last:{at:stamp(),from:current.version,to:target.version,outcome:ran?'succeeded':'checked',error:null}};
  });
  return await clean(target.version);
 };
 const failedHealth=async(reason:string,restoredHealthy=false,stopped=true)=>{
  await updateState(home,value=>({...withCurrentRelease(forgetSuccessfulRun(restoredHealthy?recordSuccessfulRun(value,current.version):value,target.version),current.version),
   rolledBack:{...value.rolledBack,[target.version]:(value.rolledBack[target.version]??0)+1},
   last:{at:stamp(),from:current.version,to:target.version,outcome:'rolled_back',error:reason.slice(0,1000)}}));
  return await clean(target.version,stopped?[]:[target.version]);
 };
 if(!wasRunning)progress?.plan(null);
 // 4a. Zero-downtime: the supervisor starts the new release beside the running one and moves new requests over (control-generations.ts).
 if(wasRunning){
  const plan=await planZeroDowntime({home,currentRoot:current.root,newRoot,env,added});
  let refused:string[]=compat.ok?plan.reasons:[...plan.reasons,'이전 코드와 함께 쓸 수 없는 DB 마이그레이션(--force)'];
  if(plan.ok&&compat.ok){
   progress?.plan('zero_downtime');
   step('무중단 전환: '+target.version+'을(를) 옆에 띄워 헬스 확인 뒤 새 요청부터 넘깁니다 (진행 중 작업은 '+current.version+'에서 끝까지)');
   const switcher=deps.generations??{switch:(item:SwitchRequest,timeoutMs:number)=>requestSwitch(new PrivateStore(join(home,'private')),item,timeoutMs)};
   const maxDrainMinutes=(await readUpdateSettings(home)).maxDrainMinutes;
   const ask=()=>switcher.switch({id:randomUUID(),version:target.version,root:newRoot,at:stamp(),...maxDrainMinutes?{maxDrainMs:maxDrainMinutes*60_000}:{}},request.healthMs+120_000);
   const reply=progress?await followSwitch(progress,target.version,()=>(deps.generationLines??readGenerations)(home),ask):await ask();
   if(reply.outcome==='promoted'){
    await switchCurrent(home,target.version,current.name);
    const removed=await finish(true);
    // The process that handled promotion may predate handover support. Record its verified mode without signalling it.
    const supervisor=await supervisorUpdateStatus(home,{version:target.version,root:newRoot},{env}).catch(()=>null);
    if(supervisor?.running&&supervisor.handover?.state==='deferred')await saveHandover({privateDir:join(home,'private')},{state:'deferred',from:current.root,to:newRoot,reason:supervisor.handover.reason}).catch(()=>{});
    await installRescue({home,root:newRoot,env}).catch(()=>false);
    progress?.advance('switch');await progress?.finish('succeeded',null,{draining:Boolean(reply.draining)});
    io.out(request.json?json({state:'succeeded',mode:'zero_downtime',...request.rollback?{rollback:true}:{},from:current.version,to:target.version,active:reply.active,draining:reply.draining,drainingRuns:reply.ownedByDraining,removed}):
     io.detail?doneLine(request.rollback,current.version,target.version):(request.rollback?'무중단 되돌림 완료: ':'무중단 업데이트 완료: ')+current.version+' → '+target.version+' · 새 요청은 '+target.version+'에서 처리'+(reply.ownedByDraining?' · 진행 중이던 작업 '+reply.ownedByDraining+'개는 '+current.version+'에서 끝까지 마무리한 뒤 그 세대가 종료됩니다':' · 이전 세대는 곧 종료됩니다')+(removed.length?' · 지운 옛 릴리스: '+removed.join(', '):'')+(request.rollback?' · 다시 올리기: agentos update apply --version '+current.version:' · 되돌리기: agentos update rollback'));
    return 0;
   }
   if(reply.outcome==='rolled_back'){
    const reason=reply.reason??'알 수 없음';
    await failedHealth(reason);
    await progress?.finish('rolled_back',reason+' — 이전 버전 '+current.version+'이(가) 끊김 없이 계속 동작합니다.');
    io.err('새 버전 '+target.version+'이(가) 준비되지 않아 전환하지 않았습니다 — 이전 버전 '+current.version+'이(가) 끊김 없이 계속 동작합니다.\n'+reason);
    io.out(request.json?json({state:'rolled_back',mode:'zero_downtime',from:current.version,to:target.version,error:reason}):'되돌림: '+current.version+' 그대로');
    return 1;
   }
   // A generation of the previous update still finishes its runs: the stop-and-restart path would cut them off. Nothing changes;
   // the next try (or the next update.auto check) goes through once that generation has ended.
   if(reply.draining){
    const message=target.version+' 적용을 미뤘습니다: '+(reply.reason??'이전 버전 세대가 작업을 마무리하는 중')+'. 그 작업이 끝나면 다시 하세요 (새 릴리스는 '+newRoot+'에 준비됨). 상태: agentos update status';
    await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
    await progress?.finish('deferred',message);
    io.out(request.json?json({state:'deferred',reason:'generation_draining',draining:reply.draining}):message);return 3;
   }
   refused=['supervisor가 무중단 전환을 거절: '+(reply.reason??'이유 없음')];
  }
  progress?.plan('restart');
  if(io.detail)io.out('무중단으로 바꿀 수 없어 서비스를 잠시 다시 시작합니다: '+refused.join('; '));
  else step('무중단 경로를 쓸 수 없어 기존 방식(정지 → 전환 → 시작)으로 진행합니다: '+refused.join('; '));
  if(holdForRuns){const busy=await activeAgentRuns(home);if(busy)return await defer(busy,refused,true);}
 }
 // 4b. Switch: stop (old code), snapshot, link, start (new code), health.
 if(wasRunning){progress?.stage('restart');await progress?.flush();step('서비스 정지 ('+current.version+') …');const pausedBefore=await intentionallyStopped();try{await services.stop(current.root);}catch(error){
  // `down` pauses admission first: without this a failed stop leaves AgentOS running but refusing all new work (2026-12-25).
  let resumed='';
  if(!pausedBefore&&services.resume)try{await services.resume(current.root);resumed=' 서비스는 다시 작업을 받습니다.';}catch(problem){resumed=' 새 작업 접수를 다시 열지 못했습니다. 터미널에서 agentos up 을 실행하세요 ('+describe(problem).split('\n')[0]+').';}
  await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:describe(error).slice(0,1000)}}));throw new Error(describe(error)+'\n아무것도 바꾸지 않았습니다 (새 릴리스는 '+newRoot+'에 준비됨).'+resumed+' 진행 중인 작업이 끝난 뒤 다시 하세요.');}}
 let snapshot:Awaited<ReturnType<typeof snapshotDatabase>>;
 try{
  snapshot=await snapshotDatabase(home,current.version,now());
  if(snapshot)step('데이터베이스 스냅샷: '+snapshot.dir);
  await switchCurrent(home,target.version,current.name);
 }catch(error){
  // The link swap is atomic. If it did not happen, no migration has run; restart the known old release.
  if(wasRunning&&await readCurrent(home).then(active=>active?.version===current.version,()=>false)){
   try{await services.start(current.root);}catch(problem){throw new Error(describe(error)+'\n이전 버전을 다시 시작하지 못했습니다. 디스크를 확인하고 agentos up 을 실행하세요: '+describe(problem),{cause:error});}
  }
  throw error;
 }
 step('current → '+target.version);
 let failure:string|null=null;
 if(startAndCheck){
  try{progress?.stage('start');await progress?.flush();step('서비스 시작 ('+target.version+') …');await services.start(newRoot);progress?.stage('health');await progress?.flush();const health=await services.healthy(request.healthMs);if(!health.ok)failure='헬스 확인 실패: '+health.detail;else step('헬스 확인: '+health.detail);}
  catch(error){failure=describe(error);}
 }
 if(failure){
  progress?.fail();progress?.stage('rollback');await progress?.flush();
  io.err('새 버전 '+target.version+' 시작 실패 — 이전 버전 '+current.version+'(으)로 되돌립니다.\n'+tail(failure,20));
  let stopped=true;
  try{await services.stop(newRoot);}catch(error){stopped=false;io.err('새 버전 정지 중 오류(계속 진행): '+describe(error).split('\n')[0]);}
  const restored=snapshot?await restoreDatabase(home,snapshot):false;
  await switchCurrent(home,current.version,current.name);
  let back='',restoredHealthy=false;
  try{if(!wasRunning){await rm(pausedFile,{force:true});back='이전 서비스는 시작하지 않았습니다.';}else{await services.start(current.root);const health=await services.healthy(request.healthMs);restoredHealthy=health.ok;back=health.ok?'이전 버전 정상 동작 ('+health.detail+')':'이전 버전 헬스 확인도 실패: '+health.detail;}}
  catch(error){back='이전 버전 시작 실패: '+describe(error).split('\n')[0];}
  await failedHealth(failure,restoredHealthy,stopped);
  await progress?.finish('rolled_back',failure.trim()+' — '+back,{recovered:restoredHealthy});
  io.out(request.json?json({state:'rolled_back',from:current.version,to:target.version,error:failure,databaseRestored:restored,after:back}):'되돌림 완료: current → '+current.version+(restored?' (데이터베이스 스냅샷 복원)':'')+'. '+back);
  return 1;
 }
 const removed=await finish(startAndCheck);
 if(startAndCheck)await installRescue({home,root:newRoot,env}).catch(()=>false);
 await progress?.finish('succeeded',null,{restarted:startAndCheck});
 io.out(request.json?json({state:startAndCheck?'succeeded':'pending_start',...request.rollback?{rollback:true}:{},from:current.version,to:target.version,restarted:startAndCheck,removed}):
  io.detail?doneLine(request.rollback,current.version,target.version,startAndCheck?'':' · 다음 agentos up부터 적용'):(request.rollback?'되돌림 완료: ':'업데이트 완료: ')+current.version+' → '+target.version+(startAndCheck?' (서비스 다시 시작됨)':' (서비스가 꺼져 있어 다음 agentos up 부터 적용)')+(removed.length?' · 지운 옛 릴리스: '+removed.join(', '):'')+(request.rollback?' · 다시 올리기: agentos update apply --version '+current.version:' · 되돌리기: agentos update rollback'));
 return 0;
}

/** The last line of an update at a terminal. */
const doneLine=(back:boolean|undefined,from:string,to:string,note='')=>'✓ '+(back?'되돌림':'업데이트')+' 완료: '+from+' → '+to+note+(back?'':' (되돌리기: agentos update rollback)');

interface RollbackRequest {verbose?:boolean|undefined;yes:boolean;healthMs:number;version:string|undefined;force:boolean;json:boolean;keep:number;whenIdle?:boolean}
/**
 * `agentos update rollback [--version X]` and the screen's 되돌리기: back to a release still kept under <home>/releases, through the
 * same path as `agentos update --version X` — the candidate checks itself, the zero-downtime switch when the supervisor runs
 * generations (runs in progress finish on the release they started on), else stop → snapshot → switch → start → health, and back to
 * the running release when the old one does not come up. The database is not migrated back: a release that cannot read it is refused.
 */
async function rollback(deps:UpdateDeps,request:RollbackRequest):Promise<number>{
 const {home,io}=deps;
 await requireNoRescueJournal(home);
 const current=await readCurrent(home);
 if(!current)throw new Error('current 링크가 없습니다. agentos setup 을 먼저 실행하세요.');
 const kept=await keptReleases(home);
 const target=request.version??kept.rollbackTarget;
 if(!target)throw new Error('되돌릴 이전 릴리스가 없습니다 ('+releasesDir(home)+').');
 if(target===current.version)throw new Error('지금 버전이 이미 '+target+' 입니다.');
 const entry=kept.items.find(item=>item.version===target);
 if(!entry)throw new Error(target+'은(는) 보관된 릴리스가 아닙니다 (보관: '+(kept.items.filter(item=>!item.current).map(item=>item.version).join(', ')||'없음')+'). 다시 받아 설치하려면: agentos update apply --version '+target);
 const verdict=await verifyManifest(releaseRoot(home,target,current.name));
 if(!verdict.ok)throw new Error('이전 릴리스 '+target+'의 manifest 검사 실패. 대신 agentos update --version '+target+' 로 다시 받으세요.');
 if(!request.yes){
  if(!io.ask){io.err(current.version+' → '+target+' 되돌리기는 확인이 필요합니다: agentos update rollback'+(request.version?' --version '+target:'')+' --yes');return 1;}
  const question=current.version+' → '+target+'(으)로 되돌릴까요? DB 마이그레이션은 되돌리지 않습니다 — '+current.version+'이(가) 만든 데이터는 '+target+'이(가) 못 읽을 수 있습니다 (스냅샷: private/update-backups). [y/N] ';
  if(!/^(y|yes|예|네)$/i.test((await io.ask(question)).trim())){io.out('되돌리지 않았습니다.');return 1;}
 }
 return await update(deps,{check:false,yes:true,channel:undefined,version:target,registry:undefined,tarball:undefined,json:request.json,healthMs:request.healthMs,keep:request.keep,force:request.force,rollback:true,whenIdle:request.whenIdle,verbose:request.verbose});
}

/** `agentos update list`: what is kept (and whether going back is safe) and what can be installed. */
async function listCommand(deps:UpdateDeps,options:{json:boolean;limit:number;offline:boolean}):Promise<number>{
 const {home,io}=deps,env=deps.env??process.env;
 const kept=await keptReleases(home);
 let available:AvailableReleases|null=null,availableError:string|null=null;
 if(!options.offline)try{available=await availableReleases({home,env,fetch:deps.fetch,limit:options.limit});}catch(error){availableError=describe(error).split('\n')[0]!;}
 if(options.json){io.out(json({current:kept.current,previous:kept.previous,rollbackTarget:kept.rollbackTarget,keep:kept.keep,kept:kept.items,available,availableError}));return 0;}
 const day=(value:string|null)=>value?value.slice(0,16).replace('T',' '):'';
 const lines=['보관된 릴리스 (최대 '+kept.keep+'개 보관 · 되돌리기: agentos update rollback [--version X]):'];
 if(!kept.items.length)lines.push('  없음');
 for(const item of kept.items)lines.push((item.current?'  ▶ ':'    ')+item.version+(item.current?'  지금 버전':item.previous?'  마지막 정상 버전':'')+'  · 로컬 보관'+(item.installedAt?'  · 설치 '+day(item.installedAt):'')+(item.rolledBack?'  · 되돌림 '+item.rolledBack+'회':'')
  +(item.compat?item.compat.ok?'  · 되돌리기 가능'+(item.compat.migrations.length?' (DB 마이그레이션 '+item.compat.migrations.length+'개는 그대로 둠, 모두 추가형)':''):'  · 되돌리기 불가 — '+item.compat.reason:''));
 lines.push('',available?'설치할 수 있는 릴리스 ('+(available.source==='github'?'GitHub '+available.from:'npm '+available.from)+', 최신 '+options.limit+'개 · 적용: agentos update apply --version X):':options.offline?'설치할 수 있는 릴리스: 확인하지 않음 (--offline)':'설치할 수 있는 릴리스: 확인 실패 — '+availableError);
 for(const item of available?.items??[])lines.push((item.current?'  ▶ ':'    ')+item.version+(item.current?'  지금 버전':item.newer?'  새 버전':'')+(item.kept?'  · 로컬 보관':item.installable?'  · 다운로드 필요':'')+(item.prerelease?'  · 사전 릴리스':'')+(item.rolledBack?'  · 되돌림 '+item.rolledBack+'회':'')
  +(item.installable?'':'  · 이 플랫폼용 번들 없음')+(item.publishedAt?'  · '+day(item.publishedAt):'')+(item.notes?'  — '+item.notes.split('\n').map(line=>line.replace(/^[#>*\-\s]+/,'').trim()).find(Boolean)!.slice(0,100):''));
 io.out(lines.join('\n'));
 return 0;
}

/**
 * bundle.json of a release bundle (scripts/build-release-bundle.ts): the archive's one folder is named like the file,
 * agentos-<version>-<platform>/, so the entry is read without listing the whole archive.
 */
async function bundleInfo(bundle:string,run:CommandRunner):Promise<{name:string;version:string;platform:string}>{
 const dir=/^(agentos-.+)\.tar\.gz$/.exec(bundle.split('/').at(-1)??'')?.[1];
 if(!dir)throw new Error('번들 파일 이름은 agentos-<버전>-<플랫폼>.tar.gz 입니다: '+bundle);
 const result=await run('tar',['-xzOf',bundle,dir+'/bundle.json'],{timeoutMs:300_000});
 if(result.code!==0)throw new Error('번들에서 bundle.json을 읽지 못했습니다: '+bundle);
 const value=JSON.parse(result.stdout) as {format?:unknown;name?:unknown;version?:unknown;platform?:unknown};
 if(value.format!=='agentos-bundle/1'||typeof value.name!=='string'||typeof value.version!=='string'||typeof value.platform!=='string')throw new Error('bundle.json 형식이 아닙니다: '+bundle);
 if(dir!=='agentos-'+value.version+'-'+value.platform)throw new Error('번들 이름('+dir+')과 bundle.json('+value.version+', '+value.platform+')이 다릅니다');
 return {name:value.name,version:value.version,platform:value.platform};
}

/** Name and version from package/package.json inside a tarball (tar -xzOf). */
async function packageJsonInTarball(tarball:string,run:CommandRunner):Promise<{name:string;version:string}>{
 const result=await run('tar',['-xzOf',tarball,'package/package.json'],{timeoutMs:60_000});
 if(result.code!==0)throw new Error('tarball에서 package.json을 읽지 못했습니다: '+tarball);
 const value=JSON.parse(result.stdout) as {name?:unknown;version?:unknown};
 if(typeof value.name!=='string'||typeof value.version!=='string')throw new Error('tarball의 package.json에 name/version이 없습니다');
 return {name:value.name,version:value.version};
}

/** update.auto in the owner's words. */
const autoLabel=(settings:Parameters<typeof periodicCheckOf>[0])=>settings.auto==='apply'?'자동 적용 (apply)':settings.auto==='download'?'내려받기만 (download)':(periodicCheckOf(settings)?'꺼짐 — 확인·알림만 (':'꺼짐 — 주기 확인도 안 함 (')+settings.auto+')';
export async function statusCommand(deps:UpdateDeps,asJson:boolean):Promise<number>{
 const {home,root,io}=deps,env=deps.env??process.env;
 const [current,state,settings,check]=await Promise.all([readCurrent(home),readState(home),readUpdateSettings(home),readFile(join(updateDir(home),'check.json'),'utf8').then(text=>JSON.parse(text) as Record<string,unknown>,()=>null)]);
 const name=current?.name??(await readPackageInfo(root).catch(()=>({name:PACKAGE_NAME}))).name;
 const releases=await listReleases(home,name);
 const definition=await serviceDefinition(home,env);
 const control=await readFile(join(home,'private','control-process.json'),'utf8').then(text=>(JSON.parse(text) as {entry?:string;pid?:number}),()=>null);
 const installMethod=detectInstallMethod({...hostEditionProbe(env),installRoot:root});
 const {generationText}=await import('./zero-downtime.ts');
 const generations=await readGenerations(home).catch(()=>[]),progress=await updateProgressView(home,{...deps.now?{now:deps.now}:{}}).catch(()=>null),zero=await zeroDowntimeAvailable({home,currentRoot:current?.root??root,env});
 const rescue=await readFile(join(home,'rescue','last.json'),'utf8').then(text=>{const line:unknown=JSON.parse(text).line;return typeof line==='string'?line.split('\n')[0]!.slice(0,500):null;}).catch(()=>null);
 const supervisor=await supervisorUpdateStatus(home,current,{env});
 const report={rescue,supervisor,installMethod,cli:root,current:current?{version:current.version,root:current.root}:null,previous:state.successfulRuns.find(item=>item!==current?.version)??null,channel:settings.channel,distTag:channelDistTag[settings.channel],auto:settings.auto,onTui:settings.onTui??true,keepReleases:keepReleasesOf(settings),watchMinutes:settings.watchMinutes??updateDefaults.watchMinutes,periodicCheck:periodicCheckOf(settings),
  registry:state.registry,lastCheckAt:(check?.at as string|undefined)??state.lastCheckAt,latest:(check?.latest as string|undefined)??state.latest?.version??null,last:state.last,releases,rolledBack:state.rolledBack,
  service:definition?{kind:definition.kind,path:definition.path,forThisHome:definition.forHome,usesCurrent:definition.usesCurrent,program:definition.program}:null,
  control:control?{pid:control.pid??null,entry:control.entry??null}:null,generations,zeroDowntime:{ok:zero.ok,reasons:zero.reasons},progress:progress?{update:progress.update,drain:progress.drain}:null};
 if(asJson){io.out(json(report));return 0;}
 const lines=['설치 방식: '+(installMethod==='npm'?'npm 패키지':installMethod==='container'?'Docker 이미지 (이미지 교체로 업데이트)':'소스')+' · 이 명령: '+root,
  '현재: '+(current?current.version+' ('+current.root+')':'없음 — agentos setup 필요'),
  '이전: '+(report.previous??'없음')+' · 보관 릴리스: '+(releases.join(', ')||'없음'),
  isBundleRelease(home,current?.version)?'업데이트 출처: GitHub 릴리스 '+releaseRepo(env)+' (릴리스 번들 설치) · 자동 업데이트: '+autoLabel(settings):'채널: '+settings.channel+' (dist-tag '+channelDistTag[settings.channel]+') · 자동 업데이트: '+autoLabel(settings)+' · 레지스트리: '+(state.registry??'기본(npm 설정)'),
  ...(rescue?['마지막 복구: '+rescue]:[]),
  'TUI 시작 시 업데이트: '+(report.onTui?'켜짐':'꺼짐'),
  '마지막 확인: '+(report.lastCheckAt??'없음')+(report.latest?' · 최신: '+report.latest:''),
  '마지막 결과: '+(state.last?state.last.at.slice(0,16).replace('T',' ')+' '+(state.last.from??'?')+' → '+(state.last.to??'?')+' '+state.last.outcome+(state.last.error?' ('+state.last.error.split('\n')[0]!.slice(0,160)+')':''):'없음'),
  ...progress?.update?.state==='running'?['진행 중: '+(progress.update.from??'?')+' → '+(progress.update.to??'?')+(progress.update.kind==='rollback'?' 되돌리기':' 업데이트')+' · '+updateStageText(progress.update)+(progress.update.startedAt?' · 시작 '+progress.update.startedAt.slice(0,16).replace('T',' '):'')]:[],
  '서비스 정의: '+(definition?definition.path+(definition.forHome?'':' (다른 홈)')+(definition.usesCurrent?' → current':' → '+(definition.program??'?')):'없음 (agentos service install 로 로그인 시 자동 시작)'),
  'Supervisor: '+(supervisor.running?'pid '+supervisor.running.pid+' · '+(supervisor.running.version??'실제 버전 미확인')+' · '+supervisor.running.implementation+' · '+supervisor.running.startup?.kind:'실행 미확인')+(supervisor.handover?' — '+supervisor.handover.reason:''),
  ...supervisor.hostBridge?['Host bridge: pid '+supervisor.hostBridge.pid+' · '+(supervisor.hostBridge.version??'실제 버전 미확인')+(supervisor.hostBridge.reason?' — '+supervisor.hostBridge.reason:'')]:[],
  'Control 프로세스: '+(control?'pid '+control.pid+' '+control.entry:'실행 기록 없음'),
  '무중단 업데이트: '+(zero.ok?'가능':'불가 — '+zero.reasons.join('; ')),...generationText(generations).map(line=>'  '+line)];
 io.out(lines.join('\n'));
 return 0;
}

/** `agentos package verify`: this release checks itself (manifest, workspace links, native helpers, its modules load). */
async function verifyCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const {values,positionals}=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:{json:{type:'boolean'},home:{type:'string'}}});
 if(positionals[0]!=='verify'||positionals.length!==1)throw new Error('사용법: agentos package verify [--json]');
 const root=await realpath(deps.root),verdict=await verifyManifest(root);
 const links=await linkWorkspace(root).then(()=>'ok',error=>describe(error));
 let modules='ok';
 try{for(const file of ['apps/control/src/config.ts','apps/control/src/edition.ts','scripts/services.ts','scripts/agentos-cli/doctor.ts'])await import(loadablePath(root,file));}
 catch(error){modules=describe(error).split('\n')[0]!;}
 const natives=await materializeNatives(root,verdict.name??PACKAGE_NAME,{env:deps.env??process.env}).catch(error=>({error:describe(error)}));
 const installMethod=detectInstallMethod({...hostEditionProbe(deps.env??process.env),installRoot:root});
 const ok=verdict.ok&&links==='ok'&&modules==='ok'&&installMethod==='npm';
 const report={ok,root,version:verdict.version,manifest:{ok:verdict.ok,checked:verdict.checked,problems:verdict.problems.slice(0,20)},workspaceLinks:links,modules,installMethod,natives};
 deps.io.out(values.json?json(report):(ok?'정상: ':'문제: ')+(verdict.name??'?')+'@'+(verdict.version??'?')+' · manifest '+(verdict.ok?'일치 ('+verdict.checked+'개)':'불일치 '+verdict.problems.length+'개')+' · 모듈 '+modules+' · 링크 '+links);
 return ok?0:1;
}

