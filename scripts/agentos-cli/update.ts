import {spawn} from 'node:child_process';
import {chmod,copyFile,lstat,mkdir,readdir,readFile,realpath,rename,rm,stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {PACKAGE_NAME,PackageVersion,UpdateChannel,channelDistTag,hostPackagePlatform} from '@agent-os/contracts/npm-package';
import {compareSemver,downloadTarball,fetchPackument,pickRegistry,resolveTarget,verifyIntegrity,type FetchLike,type PackageVersionEntry} from '../../apps/control/src/package-registry.ts';
import {containerUpdateMessage,detectInstallMethod,hostEditionProbe} from '../../apps/control/src/edition.ts';
import {downloadBundle,fetchBundleRelease,isBundleRelease,releaseRepo} from '../../apps/control/src/release-bundles.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {requestSwitch,type SwitchReply,type SwitchRequest} from '../control-generations.ts';
import {planZeroDowntime,zeroDowntimeAvailable} from './zero-downtime.ts';
import {linkWorkspace,listReleases,materializeNatives,pruneReleases,readCurrent,readPackageInfo,readState,readUpdateSettings,releasePrefix,releaseRoot,releasesDir,safeVersion,switchCurrent,updateDir,updateState,verifyManifest,withUpdateLock,writeUpdateSettings} from './package-release.ts';

/*
 * Package commands of the agentos CLI (scripts/agentos.ts hands these over before its own parser):
 *   agentos update [--check] [--yes] [--channel stable|beta] [--version X] [--registry URL] [--tarball FILE] [--health-timeout S]
 *   agentos update status [--json]          agentos update --rollback [--yes]
 *   agentos setup|install [--vault PATH] [--port N] [--gateway-port N] [--mem0-port N] [--install-service] [--registry URL]
 *   agentos migrate-to-package --dry-run    agentos package verify [--json]    agentos service install|uninstall
 *
 * `agentos update` (docs/install.md): registry dist-tag → tarball checked against the registry's integrity → npm installs it into
 * <home>/releases/<version> (no install scripts, no dev dependencies) → manifest check and a self-check run by the new release →
 * services stopped by the running release → database snapshot → <home>/current switched → services started by the new release →
 * /health/ready → on failure everything is switched back and the old release started again. The newest three releases are kept.
 */

export interface UpdateIo {out(text:string):void;err(text:string):void;tty:boolean;ask?:((question:string)=>Promise<string>)|undefined}
export interface CommandOutput {code:number;stdout:string;stderr:string}
export type CommandRunner=(program:string,args:string[],options:{cwd?:string;env?:NodeJS.ProcessEnv;timeoutMs?:number})=>Promise<CommandOutput>;
/** Stopping and starting AgentOS around the link switch. The default drives each release's own `agentos down|up`. */
export interface ServiceControl {
 running():Promise<boolean>;
 stop(root:string):Promise<void>;
 start(root:string):Promise<void>;
 healthy(timeoutMs:number):Promise<{ok:boolean;detail:string}>;
}
/** The supervisor's generation switch (control-generations.ts); the default asks it through private/generation-request.json. */
export interface GenerationSwitch {switch(request:SwitchRequest,timeoutMs:number):Promise<SwitchReply>}
export interface UpdateDeps {home:string;root:string;io:UpdateIo;env?:NodeJS.ProcessEnv;fetch?:FetchLike;run?:CommandRunner;services?:ServiceControl;now?:()=>number;generations?:GenerationSwitch}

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

// ---- read-only looks at the Control database (node:sqlite, never written) ----
/** Rows of a read-only query on private/agent-os.db; null when there is no database or it cannot be read. */
export async function readDatabase<T>(home:string,query:(db:import('node:sqlite').DatabaseSync)=>T):Promise<T|null>{
 const path=join(home,'private','agent-os.db');
 if(!await stat(path).then(info=>info.isFile(),()=>false))return null;
 const {DatabaseSync}=await import('node:sqlite');
 let db:import('node:sqlite').DatabaseSync|undefined;
 try{db=new DatabaseSync(path,{readOnly:true});return query(db);}catch{return null;}finally{try{db?.close();}catch{/* closed */}}
}
/** Agent (native) runs queued or running — the upgrade runner's own check before it stops AgentOS (scripts/upgrade.ts). */
export const activeAgentRuns=(home:string)=>readDatabase(home,db=>{try{return Number((db.prepare("SELECT count(*) AS n FROM native_runs WHERE state IN ('queued','running')").get() as {n?:number}|undefined)?.n??0);}catch{return 0;}});
/** Migrations the database has applied (aos_migrations), or null. */
export const appliedMigrations=(home:string)=>readDatabase(home,db=>(db.prepare('SELECT name FROM aos_migrations ORDER BY name').all() as {name:string}[]).map(row=>row.name));
/** packages/db/migrations/*.sql of an install, sorted. */
export async function migrationFiles(root:string):Promise<string[]>{return (await readdir(join(root,'packages','db','migrations')).catch(()=>[] as string[])).filter(name=>name.endsWith('.sql')).sort();}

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

const updateOptions={check:{type:'boolean'},yes:{type:'boolean',short:'y'},rollback:{type:'boolean'},channel:{type:'string'},version:{type:'string'},registry:{type:'string'},tarball:{type:'string'},bundle:{type:'string'},auto:{type:'boolean'},
 json:{type:'boolean'},home:{type:'string'},'health-timeout':{type:'string'},keep:{type:'string'},'zero-downtime':{type:'string'},'max-drain':{type:'string'},help:{type:'boolean',short:'h'}} as const;
export const updateUsage=`agentos update — npm 패키지로 설치한 AgentOS 업데이트 (docs/install.md)

  agentos update                    채널의 새 버전을 받아 적용 (터미널이면 확인을 묻고, 아니면 --yes 필요)
  agentos update --check            새 버전이 있는지만 확인
                                    GitHub 릴리스 번들로 설치했으면(install.sh) 새 버전은 GitHub 릴리스(AGENTOS_RELEASE_REPO, 기본 jung-geun/agent-os)의
                                    이 플랫폼 번들과 SHA256SUMS 에서, 아니면 npm 레지스트리의 채널 태그에서 찾습니다
  agentos update --channel beta     채널을 바꾸고(저장) 그 채널 기준으로 확인/적용. stable=latest 태그, beta=beta 태그
  agentos update --version X        특정 버전으로 (내리기도 가능). <홈>/releases/X 가 이미 있으면(install.sh가 받아 둠) 그것으로 전환
  agentos update --bundle FILE      GitHub 릴리스 번들(agentos-<버전>-<플랫폼>.tar.gz, scripts/install.sh가 받는 것)로 — 레지스트리 없이
  agentos update --rollback         바로 전 릴리스로 되돌리기
  agentos update status [--json]    현재·이전 버전, 채널, 마지막 확인과 결과
  옵션: --yes  --registry URL  --tarball FILE(이미 받은 tgz, 레지스트리 무결성 대신 manifest로 검증)  --health-timeout 초(기본 180)  --keep N(보관 릴리스, 기본 3)
        --auto  update.auto=apply 가 시작한 적용: 무중단 경로를 쓸 수 없고 에이전트 작업 중이면 아무것도 바꾸지 않고 끝냄, 두 번 되돌려진 버전은 건너뜀
  무중단 경로(docs/zero-downtime-update.md): supervisor가 세대 모드이고 새 DB 마이그레이션이 모두 확장형이면 새 버전을 옆에 띄워 새 요청부터 넘기고,
  진행 중 작업은 이전 버전에서 끝까지 마무리합니다. 조건이 안 되면 이유를 보여 주고 기존 방식(정지 → 전환 → 시작)으로 합니다.
  agentos update --zero-downtime auto|off   무중단 경로 켜기(기본, 번들 설치)·끄기 — supervisor가 서비스를 다시 띄울 때(agentos down 뒤 up) 적용
  agentos update --max-drain 분             이전 버전이 진행 중 작업을 마무리할 최대 시간 (기본 30분; 넘으면 안전 지점에서 멈추고 새 버전이 이어감)
  비상 끄기: 서비스 환경에 AGENTOS_ZERO_DOWNTIME=off (LaunchAgent/systemd) 후 agentos down && agentos up`;

async function updateCommand(argv:readonly string[],deps:UpdateDeps):Promise<number>{
 const {values,positionals}=parseArgs({args:[...argv],allowPositionals:true,strict:true,options:updateOptions});
 const {io,home}=deps;
 if(values.help){io.out(updateUsage);return 0;}
 if(positionals[0]==='status'){if(positionals.length>1)throw new Error('사용법: agentos update status [--json]');return await statusCommand(deps,Boolean(values.json));}
 if(positionals.length)throw new Error('알 수 없는 인수: '+positionals.join(' ')+'\n\n'+updateUsage);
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
 if(values.rollback)return await withUpdateLock(home,()=>rollback(deps,Boolean(values.yes),Number(values['health-timeout']??180)*1000));
 return await withUpdateLock(home,()=>update(deps,{check:Boolean(values.check),yes:Boolean(values.yes),channel:values.channel as UpdateChannel|undefined,version:values.version,registry:values.registry,tarball:values.tarball,
  bundle:values.bundle,json:Boolean(values.json),healthMs:Number(values['health-timeout']??180)*1000,keep:Number(values.keep??3),auto:Boolean(values.auto)}));
}

interface UpdateRequest {check:boolean;yes:boolean;channel:UpdateChannel|undefined;version:string|undefined;registry:string|undefined;tarball:string|undefined;bundle?:string|undefined;json:boolean;healthMs:number;keep:number;auto?:boolean}
async function update(deps:UpdateDeps,request:UpdateRequest):Promise<number>{
 const {home,io}=deps,now=deps.now??Date.now,stamp=()=>new Date(now()).toISOString(),run=deps.run??defaultRunner,env=deps.env??process.env;
 const current=await readCurrent(home);
 if(!current)throw new Error(join(home,'current')+' 링크가 없습니다. 먼저 agentos setup 을 실행하세요.');
 const state=await readState(home);
 let settings=await readUpdateSettings(home);
 if(request.channel&&request.channel!==settings.channel){settings=await writeUpdateSettings(home,{channel:request.channel});io.out('채널을 '+request.channel+'(으)로 바꿨습니다 (dist-tag '+channelDistTag[request.channel]+').');}
 const channel=settings.channel;
 // Which version, from where: an npm tarball, a release bundle, a release install.sh already unpacked, or the registry.
 let target:{version:string;entry:PackageVersionEntry|null;tarball:string|null;bundle?:string;preinstalled?:boolean};let registry:string|null=null;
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
  const release=await fetchBundleRelease({env,fetch:deps.fetch,version:request.version??null}).catch(error=>{
   throw new Error(describe(error)+'\nGitHub 릴리스 번들로 설치한 AgentOS입니다 ('+releaseRepo(env)+'). GitHub에 닿지 않으면: 설치 명령(install.sh)을 다시 실행해 새 버전을 <홈>/releases에 받아 두고 agentos update --version <버전>, 또는 받은 파일로 agentos update --bundle agentos-<버전>-<플랫폼>.tar.gz');
  });
  await updateState(home,value=>({...value,lastCheckAt:stamp(),latest:request.version?value.latest:{channel,version:release.version}}));
  const already=await lstat(join(releasePrefix(home,release.version),'bundle.json')).then(()=>true,()=>false)&&release.version!==current.version&&(await verifyManifest(releaseRoot(home,release.version,current.name))).ok;
  if(release.version===current.version||compareSemver(release.version,current.version)<=0&&!request.version||request.check||already){
   target={version:release.version,entry:null,tarball:null,...already?{preinstalled:true}:{}};
  }else{
   const got=await downloadBundle(release,join(updateDir(home),'cache'),{env,fetch:deps.fetch});
   if(!request.json)io.out('· '+release.asset.name+(got.reused?' (받아 둔 파일, SHA256SUMS 확인)':' 내려받음 ('+Math.round(got.bytes/1048576)+' MB, SHA256SUMS 확인)')+' — GitHub '+release.repo+' '+release.tag);
   target={version:release.version,entry:null,tarball:null,bundle:got.path};
  }
  registry='github:'+releaseRepo(env);
 }else{
  registry=await pickRegistry({explicit:request.registry,remembered:state.registry,env});
  const fromBundle=await lstat(join(releasePrefix(home,current.version),'bundle.json')).then(()=>true,()=>false);
  const packument=await fetchPackument(registry,current.name,deps.fetch).catch(error=>{
   // A release-bundle install (scripts/install.sh) has no registry to ask unless the package is published.
   throw fromBundle?new Error(describe(error)+'\nGitHub 릴리스 번들로 설치한 AgentOS입니다: 설치 명령(install.sh)을 다시 실행하면 새 버전을 <홈>/releases에 받아 두고, agentos update --version <버전> 으로 전환합니다 (또는 install.sh --update).'):error;
  });
  const resolved=resolveTarget(packument,{channel,version:request.version});
  target={version:resolved.version,entry:resolved.entry,tarball:null};
  await updateState(home,value=>({...value,registry,lastCheckAt:stamp(),latest:request.version?value.latest:{channel,version:resolved.version}}));
 }
 if(!safeVersion(target.version))throw new Error('쓸 수 없는 버전 이름: '+target.version);
 // Files handed in by the update.auto=apply check (--auto) are not an owner's explicit choice: rolled-back versions stay skipped.
 const explicit=Boolean(request.version||(request.tarball||request.bundle)&&!request.auto);
 const newer=compareSemver(target.version,current.version)>0;
 if(target.version===current.version){
  const message='최신입니다: '+current.name+'@'+current.version+(explicit?'':' ('+channel+' 채널)');
  if(!request.check)await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:current.version,outcome:'up_to_date',error:null}}));
  io.out(request.json?json({state:'up_to_date',current:current.version,channel}):message);return 0;
 }
 if(!explicit&&!newer){io.out(request.json?json({state:'up_to_date',current:current.version,latest:target.version,channel}):'최신입니다: 설치된 '+current.version+' ≥ '+(registry?.startsWith('github:')?registry.slice(7)+' 최신 릴리스':channel+' 채널')+'의 '+target.version);return 0;}
 if(!explicit&&(state.rolledBack[target.version]??0)>=2){io.out(target.version+'은(는) 두 번 되돌려져서 자동으로는 다시 시도하지 않습니다. 직접 하려면: agentos update --version '+target.version);return 0;}
 if(request.check){
  io.out(request.json?json({state:'available',current:current.version,latest:target.version,channel,registry}):'새 버전: '+current.name+' '+current.version+' → '+target.version+' ('+channel+' 채널). 적용: agentos update');
  return 0;
 }
 if(!request.yes){
  if(!io.ask){io.err(current.version+' → '+target.version+' 업데이트는 확인이 필요합니다. agentos update --yes 로 다시 실행하세요.');return 1;}
  const answer=await io.ask(current.version+' → '+target.version+(newer?'':' (이전 버전으로 내리기)')+' 업데이트를 적용할까요? '+((await zeroDowntimeAvailable({home,currentRoot:current.root,env})).ok?'무중단으로 전환합니다(진행 중 작업은 이전 버전에서 마무리).':'서비스가 잠시 멈췄다가 다시 시작됩니다.')+' [y/N] ');
  if(!/^(y|yes|예|네)$/i.test(answer.trim())){io.out('적용하지 않았습니다.');return 1;}
 }
 const services=deps.services??defaultServices(home,run,env);
 const step=(text:string)=>{if(!request.json)io.out('· '+text);};
 // update.auto=apply: like the upgrade runner, never cut an agent's work off. On the zero-downtime path the work goes on in the old
 // release while the new one takes new requests, so busy is no reason to wait; without that path the next check tries again.
 const early=await zeroDowntimeAvailable({home,currentRoot:current.root,env});
 const defer=async(busy:number,reasons:readonly string[],prepared:boolean)=>{
  const message='에이전트 작업 '+busy+'개가 진행 중이라 '+target.version+' 자동 적용을 미뤘습니다 (다음 확인 때 다시 시도). '+(prepared?'새 릴리스는 준비해 두었고 서비스는 그대로입니다.':'아무것도 바꾸지 않았습니다.')+' 무중단 경로를 쓸 수 없는 이유: '+reasons.join('; ');
  await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
  io.out(request.json?json({state:'deferred',reason:'agent_busy',runs:busy,zeroDowntime:{ok:false,reasons}}):message);return 3;
 };
 if(request.auto&&!early.ok){
  const busy=await activeAgentRuns(home);
  if(busy)return await defer(busy,early.reasons,false);
 }
 // 1. Download and verify.
 await mkdir(join(updateDir(home),'cache'),{recursive:true,mode:0o700});
 let tarball=target.tarball;
 if(!tarball&&!target.bundle&&!target.preinstalled){
  const file=join(updateDir(home),'cache',current.name.replace('/','-').replace(/^@/,'')+'-'+target.version+'.tgz');
  const cached=state.downloaded?.version===target.version&&await readFile(state.downloaded.tarball).then(bytes=>verifyIntegrity(bytes,target.entry!.dist).ok,()=>false);
  if(cached){tarball=state.downloaded!.tarball;step('내려받아 둔 '+target.version+' tarball 사용 (무결성 확인됨)');}
  else{const downloaded=await downloadTarball(target.entry!,file,deps.fetch);tarball=downloaded.path;step(target.version+' 내려받음 ('+Math.round(downloaded.bytes/1024)+' KB, '+downloaded.checked.join('+')+' 확인)');}
 }
 // 2. Install beside the running release.
 // A release install.sh already unpacked is checked where it is (and left there when the check fails).
 const staging=target.preinstalled?releasePrefix(home,target.version):releasePrefix(home,target.version)+'.staging-'+process.pid;
 if(!target.preinstalled){await rm(staging,{recursive:true,force:true});await mkdir(staging,{recursive:true,mode:0o700});}
 const stagingRoot=join(staging,'lib','node_modules',...current.name.split('/'));
 try{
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
  await linkWorkspace(stagingRoot);
  const natives=await materializeNatives(stagingRoot,current.name,{env});
  const lost=natives.missing.filter(item=>item.required).map(item=>item.file);
  if(lost.length&&await lstat(join(current.root,'.build','host-bridge','host-bridge')).then(()=>true,()=>false))throw new Error('새 릴리스에 필수 네이티브 도우미가 없습니다: '+lost.join(', ')+' (플랫폼 패키지 '+hostPackagePlatform()+' 확인)');
  step('manifest 확인 (파일 '+verdict.checked+'개), 네이티브 도우미 '+(natives.installed.length+natives.unchanged.length)+'개'+(natives.missing.length?' (없음: '+natives.missing.map(item=>item.file).join(', ')+')':''));
  // 3. The candidate checks itself: its own code loads its dependencies and verifies its manifest, without touching services.
  const self=await releaseCli(home,run,env)(stagingRoot,['package','verify','--json'],300_000);
  if(self.code!==0)throw new Error('새 릴리스 자체 검사 실패:\n'+tail(self.stdout+'\n'+self.stderr));
  step('새 릴리스 자체 검사 통과 (package verify)');
  if(!target.preinstalled){
   await rm(releasePrefix(home,target.version),{recursive:true,force:true});
   await rename(staging,releasePrefix(home,target.version));
  }
 }catch(error){if(!target.preinstalled)await rm(staging,{recursive:true,force:true});await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:describe(error).slice(0,1000)}}));throw error;}
 const newRoot=releaseRoot(home,target.version,current.name);
 // New database migrations are applied by the new release when it starts: the snapshot below is what a rollback puts back.
 const known=new Set(await migrationFiles(current.root)),added=(await migrationFiles(newRoot)).filter(name=>!known.has(name));
 if(added.length)step('새 DB 마이그레이션 '+added.length+'개 ('+added.slice(0,4).join(', ')+(added.length>4?' …':'')+'): 적용 전 DB 스냅샷을 남기고, 실패하면 되돌립니다');
 const wasRunning=await services.running();
 // 4a. Zero-downtime: the supervisor starts the new release beside the running one and moves new requests over (control-generations.ts).
 if(wasRunning){
  const plan=await planZeroDowntime({home,currentRoot:current.root,newRoot,env,added});
  let refused:string[]=plan.reasons;
  if(plan.ok){
   step('무중단 전환: '+target.version+'을(를) 옆에 띄워 헬스 확인 뒤 새 요청부터 넘깁니다 (진행 중 작업은 '+current.version+'에서 끝까지)');
   const switcher=deps.generations??{switch:(item:SwitchRequest,timeoutMs:number)=>requestSwitch(new PrivateStore(join(home,'private')),item,timeoutMs)};
   const maxDrainMinutes=(await readUpdateSettings(home)).maxDrainMinutes;
   const reply=await switcher.switch({id:randomUUID(),version:target.version,root:newRoot,at:stamp(),...maxDrainMinutes?{maxDrainMs:maxDrainMinutes*60_000}:{}},request.healthMs+120_000);
   if(reply.outcome==='promoted'){
    await switchCurrent(home,target.version,current.name);
    await updateState(home,value=>({...value,current:target.version,previous:current.version,releases:[{version:target.version,installedAt:stamp()},...value.releases.filter(item=>item.version!==target.version)].slice(0,20)}));
    // The draining release keeps its files until its generation ends.
    const removed=await pruneReleases(home,current.name,{keep:Math.max(2,request.keep),protect:[target.version,current.version],order:[target.version,...state.releases.map(item=>item.version)]});
    await updateState(home,value=>({...value,downloaded:null,last:{at:stamp(),from:current.version,to:target.version,outcome:'succeeded',error:null}}));
    io.out(request.json?json({state:'succeeded',mode:'zero_downtime',from:current.version,to:target.version,active:reply.active,draining:reply.draining,drainingRuns:reply.ownedByDraining,removed}):
     '무중단 업데이트 완료: '+current.version+' → '+target.version+' · 새 요청은 '+target.version+'에서 처리'+(reply.ownedByDraining?' · 진행 중이던 작업 '+reply.ownedByDraining+'개는 '+current.version+'에서 끝까지 마무리한 뒤 그 세대가 종료됩니다':' · 이전 세대는 곧 종료됩니다')+(removed.length?' · 지운 옛 릴리스: '+removed.join(', '):'')+' · 되돌리기: agentos update --rollback');
    return 0;
   }
   if(reply.outcome==='rolled_back'){
    const reason=reply.reason??'알 수 없음';
    await updateState(home,value=>({...value,rolledBack:{...value.rolledBack,[target.version]:(value.rolledBack[target.version]??0)+1},last:{at:stamp(),from:current.version,to:target.version,outcome:'rolled_back',error:reason.slice(0,1000)}}));
    io.err('새 버전 '+target.version+'이(가) 준비되지 않아 전환하지 않았습니다 — 이전 버전 '+current.version+'이(가) 끊김 없이 계속 동작합니다.\n'+reason);
    io.out(request.json?json({state:'rolled_back',mode:'zero_downtime',from:current.version,to:target.version,error:reason}):'되돌림: '+current.version+' 그대로 (새 버전은 '+newRoot+'에 남아 있음)');
    return 1;
   }
   // A generation of the previous update still finishes its runs: the stop-and-restart path would cut them off. Nothing changes;
   // the next try (or the next update.auto check) goes through once that generation has ended.
   if(reply.draining){
    const message=target.version+' 적용을 미뤘습니다: '+(reply.reason??'이전 버전 세대가 작업을 마무리하는 중')+'. 그 작업이 끝나면 다시 하세요 (새 릴리스는 '+newRoot+'에 준비됨). 상태: agentos update status';
    await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:message}}));
    io.out(request.json?json({state:'deferred',reason:'generation_draining',draining:reply.draining}):message);return 3;
   }
   refused=['supervisor가 무중단 전환을 거절: '+(reply.reason??'이유 없음')];
  }
  step('무중단 경로를 쓸 수 없어 기존 방식(정지 → 전환 → 시작)으로 진행합니다: '+refused.join('; '));
  if(request.auto){const busy=await activeAgentRuns(home);if(busy)return await defer(busy,refused,true);}
 }
 // 4b. Switch: stop (old code), snapshot, link, start (new code), health.
 if(wasRunning){step('서비스 정지 ('+current.version+') …');try{await services.stop(current.root);}catch(error){await updateState(home,value=>({...value,last:{at:stamp(),from:current.version,to:target.version,outcome:'failed',error:describe(error).slice(0,1000)}}));throw new Error(describe(error)+'\n아무것도 바꾸지 않았습니다 (새 릴리스는 '+newRoot+'에 준비됨). 진행 중인 작업이 끝난 뒤 다시 하세요.');}}
 const snapshot=await snapshotDatabase(home,current.version,now());
 if(snapshot)step('데이터베이스 스냅샷: '+snapshot.dir);
 await switchCurrent(home,target.version,current.name);
 await updateState(home,value=>({...value,current:target.version,previous:current.version,releases:[{version:target.version,installedAt:stamp()},...value.releases.filter(item=>item.version!==target.version)].slice(0,20)}));
 step('current → '+target.version);
 let failure:string|null=null;
 if(wasRunning){
  try{step('서비스 시작 ('+target.version+') …');await services.start(newRoot);const health=await services.healthy(request.healthMs);if(!health.ok)failure='헬스 확인 실패: '+health.detail;else step('헬스 확인: '+health.detail);}
  catch(error){failure=describe(error);}
 }
 if(failure){
  io.err('새 버전 '+target.version+' 시작 실패 — 이전 버전 '+current.version+'(으)로 되돌립니다.\n'+tail(failure,20));
  try{await services.stop(newRoot);}catch(error){io.err('새 버전 정지 중 오류(계속 진행): '+describe(error).split('\n')[0]);}
  const restored=snapshot?await restoreDatabase(home,snapshot):false;
  await switchCurrent(home,current.version,current.name);
  let back='';
  try{await services.start(current.root);const health=await services.healthy(request.healthMs);back=health.ok?'이전 버전 정상 동작 ('+health.detail+')':'이전 버전 헬스 확인도 실패: '+health.detail;}
  catch(error){back='이전 버전 시작 실패: '+describe(error).split('\n')[0];}
  await updateState(home,value=>({...value,current:current.version,previous:state.previous,rolledBack:{...value.rolledBack,[target.version]:(value.rolledBack[target.version]??0)+1},
   last:{at:stamp(),from:current.version,to:target.version,outcome:'rolled_back',error:failure!.slice(0,1000)}}));
  await pruneReleases(home,current.name,{keep:Math.max(2,request.keep),protect:[current.version,state.previous],order:[current.version,...(await readState(home)).releases.map(item=>item.version)]}).catch(()=>[]);
  io.out(request.json?json({state:'rolled_back',from:current.version,to:target.version,error:failure,databaseRestored:restored,after:back}):'되돌림 완료: current → '+current.version+(restored?' (데이터베이스 스냅샷 복원)':'')+'. '+back);
  return 1;
 }
 const removed=await pruneReleases(home,current.name,{keep:Math.max(2,request.keep),protect:[target.version,current.version],order:[target.version,...state.releases.map(item=>item.version)]});
 await updateState(home,value=>({...value,downloaded:null,last:{at:stamp(),from:current.version,to:target.version,outcome:'succeeded',error:null}}));
 io.out(request.json?json({state:'succeeded',from:current.version,to:target.version,restarted:wasRunning,removed}):
  '업데이트 완료: '+current.version+' → '+target.version+(wasRunning?' (서비스 다시 시작됨)':' (서비스가 꺼져 있어 다음 agentos up 부터 적용)')+(removed.length?' · 지운 옛 릴리스: '+removed.join(', '):'')+' · 되돌리기: agentos update --rollback');
 return 0;
}

async function rollback(deps:UpdateDeps,yes:boolean,healthMs:number):Promise<number>{
 const {home,io}=deps,now=deps.now??Date.now,run=deps.run??defaultRunner,env=deps.env??process.env;
 const current=await readCurrent(home),state=await readState(home);
 if(!current)throw new Error('current 링크가 없습니다. agentos setup 을 먼저 실행하세요.');
 const previous=state.previous&&state.previous!==current.version?state.previous:(await listReleases(home,current.name)).find(version=>version!==current.version)??null;
 if(!previous)throw new Error('되돌릴 이전 릴리스가 없습니다 ('+releasesDir(home)+').');
 const previousRoot=releaseRoot(home,previous,current.name);
 const verdict=await verifyManifest(previousRoot);
 if(!verdict.ok)throw new Error('이전 릴리스 '+previous+'의 manifest 검사 실패. 대신 agentos update --version '+previous+' 로 다시 받으세요.');
 if(!yes){
  if(!io.ask){io.err(current.version+' → '+previous+' 되돌리기는 확인이 필요합니다: agentos update --rollback --yes');return 1;}
  if(!/^(y|yes|예|네)$/i.test((await io.ask(current.version+' → '+previous+'(으)로 되돌릴까요? 데이터베이스는 그대로 둡니다 (스냅샷: private/update-backups). [y/N] ')).trim())){io.out('되돌리지 않았습니다.');return 1;}
 }
 const services=deps.services??defaultServices(home,run,env);
 const wasRunning=await services.running();
 if(wasRunning)await services.stop(current.root);
 await switchCurrent(home,previous,current.name);
 let detail='서비스가 꺼져 있어 다음 agentos up 부터 적용';
 if(wasRunning){await services.start(previousRoot);const health=await services.healthy(healthMs);detail=health.ok?'서비스 다시 시작됨, '+health.detail:'헬스 확인 실패: '+health.detail;}
 await updateState(home,value=>({...value,current:previous,previous:current.version,last:{at:new Date(now()).toISOString(),from:current.version,to:previous,outcome:'succeeded',error:null}}));
 io.out('되돌림: '+current.version+' → '+previous+' ('+detail+')');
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

export async function statusCommand(deps:UpdateDeps,asJson:boolean):Promise<number>{
 const {home,root,io}=deps,env=deps.env??process.env;
 const [current,state,settings,check]=await Promise.all([readCurrent(home),readState(home),readUpdateSettings(home),readFile(join(updateDir(home),'check.json'),'utf8').then(text=>JSON.parse(text) as Record<string,unknown>,()=>null)]);
 const name=current?.name??(await readPackageInfo(root).catch(()=>({name:PACKAGE_NAME}))).name;
 const releases=await listReleases(home,name);
 const definition=await serviceDefinition(home,env);
 const control=await readFile(join(home,'private','control-process.json'),'utf8').then(text=>(JSON.parse(text) as {entry?:string;pid?:number}),()=>null);
 const installMethod=detectInstallMethod({...hostEditionProbe(env),installRoot:root});
 const {readGenerations,generationText,zeroDowntimeAvailable}=await import('./zero-downtime.ts');
 const generations=await readGenerations(home).catch(()=>[]),zero=await zeroDowntimeAvailable({home,currentRoot:current?.root??root,env});
 const report={installMethod,cli:root,current:current?{version:current.version,root:current.root}:null,previous:state.previous,channel:settings.channel,distTag:channelDistTag[settings.channel],auto:settings.auto,
  registry:state.registry,lastCheckAt:(check?.at as string|undefined)??state.lastCheckAt,latest:(check?.latest as string|undefined)??state.latest?.version??null,last:state.last,releases,rolledBack:state.rolledBack,
  service:definition?{kind:definition.kind,path:definition.path,forThisHome:definition.forHome,usesCurrent:definition.usesCurrent,program:definition.program}:null,
  control:control?{pid:control.pid??null,entry:control.entry??null}:null,generations,zeroDowntime:{ok:zero.ok,reasons:zero.reasons}};
 if(asJson){io.out(json(report));return 0;}
 const lines=['설치 방식: '+(installMethod==='npm'?'npm 패키지':installMethod==='container'?'Docker 이미지 (이미지 교체로 업데이트)':'소스')+' · 이 명령: '+root,
  '현재: '+(current?current.version+' ('+current.root+')':'없음 — agentos setup 필요'),
  '이전: '+(state.previous??'없음')+' · 보관 릴리스: '+(releases.join(', ')||'없음'),
  isBundleRelease(home,current?.version)?'업데이트 출처: GitHub 릴리스 '+releaseRepo(env)+' (릴리스 번들 설치) · 자동: '+settings.auto:'채널: '+settings.channel+' (dist-tag '+channelDistTag[settings.channel]+') · 자동: '+settings.auto+' · 레지스트리: '+(state.registry??'기본(npm 설정)'),
  '마지막 확인: '+(report.lastCheckAt??'없음')+(report.latest?' · 최신: '+report.latest:''),
  '마지막 결과: '+(state.last?state.last.at.slice(0,16).replace('T',' ')+' '+(state.last.from??'?')+' → '+(state.last.to??'?')+' '+state.last.outcome+(state.last.error?' ('+state.last.error.split('\n')[0]!.slice(0,160)+')':''):'없음'),
  '서비스 정의: '+(definition?definition.path+(definition.forHome?'':' (다른 홈)')+(definition.usesCurrent?' → current':' → '+(definition.program??'?')):'없음 (agentos service install 로 로그인 시 자동 시작)'),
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
 try{for(const file of ['apps/control/src/config.ts','apps/control/src/edition.ts','scripts/services.ts','scripts/agentos-cli/doctor.ts'])await import(join(root,file));}
 catch(error){modules=describe(error).split('\n')[0]!;}
 const natives=await materializeNatives(root,verdict.name??PACKAGE_NAME,{env:deps.env??process.env}).catch(error=>({error:describe(error)}));
 const installMethod=detectInstallMethod({...hostEditionProbe(deps.env??process.env),installRoot:root});
 const ok=verdict.ok&&links==='ok'&&modules==='ok'&&installMethod==='npm';
 const report={ok,root,version:verdict.version,manifest:{ok:verdict.ok,checked:verdict.checked,problems:verdict.problems.slice(0,20)},workspaceLinks:links,modules,installMethod,natives};
 deps.io.out(values.json?json(report):(ok?'정상: ':'문제: ')+(verdict.name??'?')+'@'+(verdict.version??'?')+' · manifest '+(verdict.ok?'일치 ('+verdict.checked+'개)':'불일치 '+verdict.problems.length+'개')+' · 모듈 '+modules+' · 링크 '+links);
 return ok?0:1;
}

