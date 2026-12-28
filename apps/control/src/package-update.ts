import {pruneReleaseDownloads,updateState,withUpdateLock} from '../../../scripts/agentos-cli/package-release.ts';
import {isLeaderProcess} from './control-generation.ts';
import {spawn} from 'node:child_process';
import {closeSync,openSync} from 'node:fs';
import {mkdir,readFile,rename,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {z} from 'zod';
import {PackageManifest,PackageVersion,UpdateAuto,UpdateChannel,UpdateSettings,UpdateState,channelDistTag,updateAutoActs,updateChannels,updateDefaults,periodicCheckOf,updateSettingsFile,type UpdateSettings as Settings} from '@agent-os/contracts/npm-package';
import {publish as publishAutomationEvent} from './automation-events.ts';
import {currentInstallMethod,ownInstallRoot} from './edition.ts';
import {compareSemver,downloadTarball,fetchPackument,pickRegistry,resolveTarget,type DownloadHooks,type FetchLike} from './package-registry.ts';
import {downloadBundle,fetchBundleRelease,isBundleRelease,releaseRepo} from './release-bundles.ts';
import {keptReleases,readUpdateStateFile,runFailureStats} from './update-service.ts';
import {UpdateProgressRecorder,progressIdVariable,updateProgressView} from './update-progress.ts';

/*
 * Updates of an npm-layout AgentOS (npm package or GitHub release bundle), as Control sees them (docs/install.md). Control never
 * applies an update in its own process: applying stops and starts Control, so it is `agentos update` (scripts/agentos-cli/update.ts),
 * run by the owner or — only with update.auto=apply — started by this watcher as a detached process of the active release.
 *
 *  - Settings `update.channel` (stable → dist-tag latest, beta → beta) and `update.auto` (off | check | download | apply; a
 *    missing value means check, a new install stores off with periodicCheck, config.ts initializeConfig), kept in private/package-update-settings.json, which `agentos update` reads
 *    too. A stored value stays as it is (apply keeps applying). Optional keys: keepReleases, watchMinutes, periodicCheck.
 *  - Where new versions come from: a release-bundle install (<home>/releases/<version>/bundle.json, written by scripts/install.sh or
 *    `agentos update --bundle`) reads the latest GitHub release of AGENTOS_RELEASE_REPO (default jung-geun/agent-os; its bundle for
 *    this platform and SHA256SUMS, release-bundles.ts) — the package is not on an npm registry. Any other npm install reads the
 *    registry's dist-tag of the channel.
 *  - PackageUpdateWatcher: once shortly after start and then every intervalHours (default 24; 1 for release bundles, like release
 *    tags). While update.auto does not act, periodicCheck says whether these scheduled looks happen (absent: check looks, off does not). A newer version is told ONCE per version: the automation event release.available (hooks, channels) and one notice for the
 *    web notification center (<home>/update/notice.json remembers the version across restarts and what the owner dismissed). The
 *    result is in <home>/update/check.json for the update screen and `agentos update status`. auto=download also fetches and
 *    verifies it; auto=apply then starts `agentos update --bundle|--tarball <file> --yes --auto` detached (log: <home>/update/apply.log).
 *  - What the owner chooses on the screen (a version to install, a kept release to go back to) is started the same way: the detached
 *    `agentos update apply|rollback --version X --yes` of the active release (operate) — one code path with the terminal.
 *  - For watchMinutes (default 10) after an update the notice offers the way back ("문제가 있나요? 이전 버전으로 되돌리기"), with the
 *    count of failed agent runs when it rose. The automatic rollback of a failed health check is `agentos update`'s, unchanged.
 * On a source checkout the git-tag ReleaseWatcher (upgrade-releases.ts) does this job instead; this watcher stays idle there.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
const readSettings=async(store:Store):Promise<Settings>=>{try{return UpdateSettings.parse(JSON.parse(await store.get(updateSettingsFile)??'{}'));}catch{return UpdateSettings.parse({});}};

/** Stores a change of the update settings (the file `agentos update` reads); keys left out keep their value. */
export async function writeUpdateSettings(store:Store,change:Partial<Settings>):Promise<Settings>{
 const next=UpdateSettings.parse({...await readSettings(store),...change});
 await store.set(updateSettingsFile,JSON.stringify(next));
 return next;
}
/** Rows for agentos-settings.ts (like execSandboxSettingRows): the parent adds `...packageUpdateSettingRows(this.deps.store)`. */
export function packageUpdateSettingRows(store:Store){
 const invalid=(message:string)=>new AppError('invalid_input',message,422);
 const write=async(change:Partial<Settings>)=>{await writeUpdateSettings(store,change);};
 const npm=()=>currentInstallMethod()==='npm';
 const whole=(input:unknown,min:number,max:number)=>{const value=typeof input==='string'&&/^\d+$/.test(input.trim())?Number(input.trim()):input;if(typeof value!=='number'||!Number.isInteger(value)||value<min||value>max)throw invalid(min+'~'+max+' 사이의 정수여야 합니다.');return value;};
 return [
  {key:'update.channel',group:'업그레이드',who:'manager' as const,
   description:'npm 패키지 설치의 업데이트 채널. stable은 npm dist-tag latest, beta는 beta를 따릅니다. 소스 설치에서는 쓰지 않습니다(릴리스 태그). 적용은 설정 › 업데이트 또는 agentos update.',
   values:updateChannels.join(' | ')+' (기본 stable)',
   read:async()=>(await readSettings(store)).channel,
   parse:(input:unknown)=>{const parsed=UpdateChannel.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('stable 또는 beta여야 합니다.');return parsed.data;},
   risk:(value:unknown)=>value==='beta'&&npm()?'beta 채널은 검증이 덜 된 버전을 받습니다. 문제가 생기면 설정 › 업데이트의 되돌리기(agentos update rollback)로 되돌릴 수 있습니다.':null,
   write:async(value:unknown)=>write({channel:value as Settings['channel']})},
  {key:'update.auto',group:'업그레이드',who:'manager' as const,
   description:'npm 패키지·릴리스 번들 설치의 자동 업데이트(번들 설치는 GitHub 릴리스, 그 밖은 npm 레지스트리를 봅니다). off: 자동으로 내려받거나 적용하지 않음 — 확인도 update.periodicCheck가 켜져 있을 때만 하고, 적용은 소유자가 설정 › 업데이트나 agentos update로 고릅니다(새로 설치하면 off + 주기 확인). check: 주기적으로 확인해 버전마다 한 번 알리기만(값을 정한 적 없는 예전 설치). download: 내려받아 검증까지만. apply: 내려받아 agentos update로 적용(DB 스냅샷 → 전환 → 헬스 확인, 실패 시 되돌림; 에이전트 작업 중이면 다음 확인 때). 소스 설치에서는 쓰지 않습니다(upgrade.autoRelease).',
   values:UpdateAuto.options.join(' | ')+' (새 설치는 off, 값이 없으면 check)',
   read:async()=>(await readSettings(store)).auto,
   parse:(input:unknown)=>{const parsed=UpdateAuto.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('off, check, download, apply 중 하나여야 합니다.');return parsed.data;},
   risk:(value:unknown)=>value==='apply'&&npm()?'새 버전이 나오면 소유자에게 묻지 않고 적용합니다(무중단 경로가 안 되면 서비스가 잠시 멈췄다 다시 시작; 진행 중인 에이전트 작업이 있으면 미룹니다). 헬스 확인에 실패하면 자동으로 되돌립니다.':null,
   write:async(value:unknown)=>write({auto:value as Settings['auto']})},
  {key:'update.keepReleases',group:'업그레이드',who:'manager' as const,
   description:'되돌리기용으로 <홈>/releases 에 보관할 릴리스 수(지금 버전과 바로 전 버전은 항상 보관). 다음 업데이트 때부터 적용됩니다.',
   values:'2~10 (기본 '+updateDefaults.keepReleases+')',
   read:async()=>(await readSettings(store)).keepReleases??updateDefaults.keepReleases,
   parse:(input:unknown)=>whole(input,2,10),risk:()=>null,
   write:async(value:unknown)=>write({keepReleases:value as number})},
  {key:'update.watchMinutes',group:'업그레이드',who:'manager' as const,
   description:'업데이트 직후 이 시간(분) 동안 에이전트 실행 실패를 지켜보고 "문제가 있나요? 이전 버전으로 되돌리기" 안내를 알림에 띄웁니다. 0이면 안내하지 않습니다(헬스 확인 실패 시 자동 되돌림은 그대로).',
   values:'0~120 (기본 '+updateDefaults.watchMinutes+')',
   read:async()=>(await readSettings(store)).watchMinutes??updateDefaults.watchMinutes,
   parse:(input:unknown)=>whole(input,0,120),risk:()=>null,
   write:async(value:unknown)=>write({watchMinutes:value as number})},
  {key:'update.periodicCheck',group:'업그레이드',who:'manager' as const,
   description:'자동으로 내려받거나 적용하지 않는 동안(update.auto=off·check) 새 버전이 있는지 주기적으로 확인해 알릴지(번들 설치 1시간, npm 24시간마다). false면 스스로 확인하지 않습니다 — "지금 확인"과 agentos update는 그대로 됩니다.',
   values:'true | false (정하지 않으면 update.auto=check일 때만 확인)',
   read:async()=>periodicCheckOf(await readSettings(store)),
   parse:(input:unknown)=>{const value=typeof input==='string'?({true:true,false:false,on:true,off:false} as Record<string,boolean>)[input.trim().toLowerCase()]:input;if(typeof value!=='boolean')throw invalid('true 또는 false여야 합니다.');return value;},risk:()=>null,
   write:async(value:unknown)=>write({periodicCheck:value as boolean})},
  {key:'update.onTui',group:'업그레이드',who:'manager' as const,
   description:'TUI를 열 때 새 버전을 확인하고 자동으로 적용합니다. 진행 중인 작업을 끊어야 하면 미룹니다. update.auto의 주기 설정과 별개이며 소스·컨테이너 설치에서는 쓰지 않습니다.',
   values:'true | false (기본 true)',
   read:async()=>(await readSettings(store)).onTui??true,
   parse:(input:unknown)=>{const value=typeof input==='string'?({true:true,false:false,on:true,off:false} as Record<string,boolean>)[input.trim().toLowerCase()]:input;if(typeof value!=='boolean')throw invalid('true 또는 false여야 합니다.');return value;},risk:()=>null,
   write:async(value:unknown)=>write({onTui:value as boolean})},
 ];
}

export interface PackageCheck {at:string;channel:Settings['channel'];distTag:string;current:string|null;latest:string|null;available:boolean;downloaded:string|null;error:string|null;
 /** Where `latest` came from: the npm registry or a GitHub release (bundle installs). Absent in checks written by older versions. */
 source?:'npm'|'github';
 /** auto=apply: the version an `agentos update` was started for by this check. */
 applying?:string|null}
/** What auto=apply starts: `agentos update` of the active release on the downloaded file (detached; it stops this Control). */
export type UpdateApplier=(input:{home:string;version:string;file:string;kind:'bundle'|'tarball';
 /** The record of the download (<home>/update/progress.json), which the updater goes on with. */
 progressId?:string|undefined})=>Promise<void>|void;
export interface PackageUpdateWatcherOptions {
 home:string;
 /** Settings store (private/, the same PrivateStore agentos-settings uses). */
 store:Store;
 /** The running package root (default: this install). */
 root?:string;
 fetch?:FetchLike;
 env?:NodeJS.ProcessEnv;
 intervalHours?:number;
 firstCheckDelayMs?:number;
 now?:()=>number;
 /** Defaults to the detected install method; the watcher only runs for 'npm'. */
 installMethod?:'source'|'npm';
 /** Where new versions come from (default: github for a release-bundle install, otherwise npm). */
 source?:'npm'|'github';
 /** auto=apply (default: detachedApplier). */
 apply?:UpdateApplier;
 /** What the owner chose on the screen (default: detachedOperator). */
 operate?:UpdateOperator;
 onError?:(error:unknown)=>void;
}
/** An install or a way back the owner started from the screen; `agentos update` does the work in its own process. */
export interface UpdateOperation {kind:'apply'|'rollback';version:string;startedAt:string}
export type UpdateOperator=(input:{home:string;kind:'apply'|'rollback';version:string})=>Promise<void>|void;
export interface UpdateOperationView extends UpdateOperation {
 /** `agentos update` holds the update lock, or was started moments ago. */
 running:boolean;
 /** Its result is in <home>/update/state.json (`last`, written after it started). */
 finished:boolean;
 /** The end of <home>/update/apply.log when it neither runs nor finished (it could not start, or was refused). */
 log:string|null}
/** The notice the web notification center shows once per id: a new version, or — just after an update — the way back. */
export interface UpdateNoticeView {id:string;kind:'available'|'post_update';version:string;title:string;body:string;tone:'info'|'warning';at:string}
const NoticeFile=z.object({announced:z.object({version:z.string(),at:z.string()}).nullable().default(null),dismissed:z.array(z.string()).default([])}).strip();
type NoticeFile=z.infer<typeof NoticeFile>;

/**
 * Starts `agentos update --bundle|--tarball FILE --yes --auto` of the active release (<home>/current) as its own process group,
 * so it outlives this Control when it stops it. Output goes to <home>/update/apply.log.
 */
export const detachedApplier:UpdateApplier=async({home,file,kind,progressId})=>{
 await mkdir(join(home,'update'),{recursive:true,mode:0o700});
 const log=openSync(join(home,'update','apply.log'),'a',0o600);
 try{
  const child=spawn(process.execPath,[join(home,'current','bin','agentos.mjs'),'update','--'+kind,file,'--yes','--auto','--home',home],{cwd:home,detached:true,stdio:['ignore',log,log],env:{...process.env,AGENTOS_LAUNCHER_HOP:'1',AGENT_OS_HOME:home,...progressId?{[progressIdVariable]:progressId}:{}}});
  child.unref();
 }finally{closeSync(log);}
};
/**
 * Starts `agentos update apply|rollback --version X --yes` of the active release, detached like detachedApplier: the very command
 * the owner would type, so the screen and the terminal cannot differ. Output goes to <home>/update/apply.log. --when-idle: nobody
 * watches this process, so like update.auto=apply it never stops the service over an agent's run in progress (deferred, reason in
 * state.json `last`); the zero-downtime path still switches, the runs finishing on the release they started on.
 */
export const detachedOperator:UpdateOperator=async({home,kind,version})=>{
 await mkdir(join(home,'update'),{recursive:true,mode:0o700});
 const log=openSync(join(home,'update','apply.log'),'a',0o600);
 try{
  const child=spawn(process.execPath,[join(home,'current','bin','agentos.mjs'),'update',kind,'--version',version,'--yes','--when-idle','--home',home],{cwd:home,detached:true,stdio:['ignore',log,log],env:{...process.env,AGENTOS_LAUNCHER_HOP:'1',AGENT_OS_HOME:home}});
  child.unref();
 }finally{closeSync(log);}
};
const pidAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};

export class PackageUpdateWatcher {
 private timer:NodeJS.Timeout|undefined;
 private checking:Promise<PackageCheck>|undefined;
 private announced=new Set<string>();
 private applied=new Set<string>();
 private lastVersion:string|null=null;
 private stopped=false;
 private starting=false;
 constructor(readonly options:PackageUpdateWatcherOptions){}
 get applies(){return (this.options.installMethod??currentInstallMethod())==='npm';}
 private get checkFile(){return join(this.options.home,'update','check.json');}
 private now(){return (this.options.now??Date.now)();}

 private get noticeFile(){return join(this.options.home,'update','notice.json');}
 private get operationFile(){return join(this.options.home,'update','operation.json');}
 /** Hours between scheduled checks: release bundles hourly (like release tags), the npm registry daily. */
 intervalHours(version:string|null=this.lastVersion){return this.options.intervalHours??(this.sourceFor(version)==='github'?1:24);}
 /** The version of this install; read once at the start it is the version that runs, whatever is installed later. */
 async installedVersion():Promise<string|null>{return readFile(join(this.options.root??ownInstallRoot,'manifest.json'),'utf8').then(text=>PackageManifest.parse(JSON.parse(text)).version,()=>null);}

 async status():Promise<{applies:boolean;settings:Settings;last:PackageCheck|null;checking:boolean;intervalHours:number}>{
  const last=await readFile(this.checkFile,'utf8').then(text=>JSON.parse(text) as PackageCheck,()=>null);
  return {applies:this.applies,settings:await readSettings(this.options.store),last,checking:this.checking!==undefined,intervalHours:this.intervalHours(last?.current??this.lastVersion??await this.installedVersion())};
 }
 start(){
  if(!this.applies)return;
  const schedule=(delay:number)=>{
   if(this.stopped)return;
   this.timer=setTimeout(()=>{void (isLeaderProcess()?this.check():Promise.resolve()).catch(error=>this.options.onError?.(error)).finally(()=>schedule(this.intervalHours()*3_600_000));},delay);
   this.timer.unref?.();
  };
  schedule(this.options.firstCheckDelayMs??5*60_000);
 }
 close(){this.stopped=true;if(this.timer)clearTimeout(this.timer);}

 /** The owner's "check now" (always looks, whatever the settings say). `apply:false` (the agent's tool) never starts an update, whatever update.auto says. */
 checkNow(options:{apply?:boolean}={}){return this.check(true,options.apply??true);}

 check(force=false,allowApply=true):Promise<PackageCheck>{
  this.checking??=this.run(force,allowApply).finally(()=>{this.checking=undefined;});
  return this.checking;
 }
 /** github for a release-bundle install (bundle.json beside the release), unless the options say otherwise. */
 sourceFor(version:string|null|undefined):'npm'|'github'{return this.options.source??(isBundleRelease(this.options.home,version)?'github':'npm');}
 private async run(force:boolean,allowApply=true):Promise<PackageCheck>{
  const settings=await readSettings(this.options.store),at=new Date(this.now()).toISOString(),distTag=channelDistTag[settings.channel];
  const root=this.options.root??ownInstallRoot;
  const current=await readFile(join(root,'manifest.json'),'utf8').then(text=>PackageManifest.parse(JSON.parse(text)),()=>null);
  const source=this.sourceFor(current?.version);this.lastVersion=current?.version??null;
  const base:PackageCheck={at,channel:settings.channel,distTag:source==='github'?'github:'+releaseRepo(this.options.env):distTag,current:current?.version??null,latest:null,available:false,downloaded:null,error:null,source,applying:null};
  // Looking is not updating: with periodicCheck the scheduled check runs with update.auto=off too and only tells.
  if(!this.applies||(!force&&!periodicCheckOf(settings)&&!updateAutoActs(settings.auto)))return base;
  let result:PackageCheck;
  const progress:{record:UpdateProgressRecorder|null}={record:null};
  try{
   if(!current)throw new Error('manifest.json이 없어 설치된 버전을 알 수 없습니다');
   const state=await readFile(join(this.options.home,'update','state.json'),'utf8').then(text=>UpdateState.parse(JSON.parse(text)),()=>UpdateState.parse({}));
   const dir=join(this.options.home,'update','cache');
   let latest:string,fetchFile:(hooks:DownloadHooks)=>Promise<{file:string;integrity:string}>;
   if(source==='github'){
    // Release bundles: the latest GitHub release (stable only; the channel does not apply to releases).
    const release=await fetchBundleRelease({env:this.options.env,fetch:this.options.fetch});
    latest=release.version;
    fetchFile=async hooks=>{const got=await downloadBundle(release,dir,{env:this.options.env,fetch:this.options.fetch,...hooks});return {file:got.path,integrity:'sha256-'+got.sha256};};
   }else{
    const registry=await pickRegistry({remembered:state.registry,env:this.options.env,askNpm:false});
    const target=resolveTarget(await fetchPackument(registry,current.name,this.options.fetch),{channel:settings.channel});
    latest=target.version;
    fetchFile=async hooks=>{
     await mkdir(dir,{recursive:true,mode:0o700});
     const file=join(dir,current.name.replace(/^@/,'').replace('/','-')+'-'+target.version+'.tgz');
     await downloadTarball(target.entry,file,this.options.fetch,hooks);
     return {file,integrity:target.entry.dist.integrity??target.entry.dist.shasum??''};
    };
   }
   const available=compareSemver(latest,current.version)>0&&(state.rolledBack[latest]??0)<2;
   let downloaded:string|null=null,applying:string|null=null;
   if(available&&(settings.auto==='download'||settings.auto==='apply')){
    // auto=apply starts here, before `agentos update` runs: its download is part of the update the owner watches (unless one runs already).
    const starts=settings.auto==='apply'&&allowApply&&!this.applied.has(latest);
    const got=await withUpdateLock(this.options.home,async()=>{
     if(starts){
      progress.record=await UpdateProgressRecorder.begin(this.options.home,{kind:'apply',trigger:'automatic',from:current.version,to:latest},{now:()=>this.now()});
      progress.record.stage('check');
     }
     const record=progress.record;
     const file=await fetchFile(record?{onProgress:(received,total)=>{record.stage('download');record.download(received,total);},onVerify:()=>record.stage('verify')}:{});
     const state=await updateState(this.options.home,value=>({...value,downloaded:{version:latest,tarball:file.file,integrity:file.integrity}}));
     await pruneReleaseDownloads(this.options.home,current.name,state.downloaded);
     return file;
    });
    downloaded=latest;
    // auto=apply: once per version per run of Control (a refusal because agent work runs is retried by the next run's check).
    if(starts){
     this.applied.add(latest);
     await progress.record?.handOver();
     await (this.options.apply??detachedApplier)({home:this.options.home,version:latest,file:got.file,kind:source==='github'?'bundle':'tarball',...progress.record?{progressId:progress.record.id}:{}});
     applying=latest;
    }
   }
   result={...base,latest,available,downloaded,applying};
   // Told once per version, across restarts (notice.json): the event for hooks and channels, and the notice of the notification center.
   const told=available?await this.readNotice():null;
   if(told&&told.announced?.version!==latest&&!this.announced.has(latest)){
    this.announced.add(latest);
    await this.writeNotice({...told,announced:{version:latest,at}});
    publishAutomationEvent('release.available',{version:latest,state:applying?'applying':downloaded?'downloaded':'available',
     message:'AgentOS '+latest+' 사용 가능 (지금 '+current.version+', '+(source==='github'?'GitHub 릴리스 '+releaseRepo(this.options.env):settings.channel+' 채널')+'). '+(applying?'자동 적용을 시작합니다 (update.auto=apply, 기록: <홈>/update/apply.log)':(settings.auto==='apply'?'자동 적용이 켜져 있어 다음 주기 확인 때 적용합니다':'자동 업데이트는 '+(downloaded?'내려받기까지만 합니다(검증해 둠)':'꺼져 있습니다'))+' — 직접 적용: 설정 › 업데이트에서 고르거나 agentos update')});
   }
  }catch(error){
   result={...base,error:(error instanceof Error?error.message:String(error)).slice(0,500)};
   await progress.record?.finish('failed',result.error);
  }
  await mkdir(join(this.options.home,'update'),{recursive:true,mode:0o700});
  const temporary=this.checkFile+'.'+process.pid+'.tmp';
  await writeFile(temporary,JSON.stringify(result),{mode:0o600});await rename(temporary,this.checkFile);
  return result;
 }
 private async readNotice():Promise<NoticeFile>{
  try{return NoticeFile.parse(JSON.parse(await readFile(this.noticeFile,'utf8')));}catch{return NoticeFile.parse({});}
 }
 private async writeNotice(value:NoticeFile){
  await mkdir(join(this.options.home,'update'),{recursive:true,mode:0o700});
  const temporary=this.noticeFile+'.'+process.pid+'.tmp';
  await writeFile(temporary,JSON.stringify({...value,dismissed:value.dismissed.slice(-20)}),{mode:0o600});await rename(temporary,this.noticeFile);
 }
 /**
  * The one notice to show now, or null. Just after an update (watchMinutes) it is the way back, with the failed agent runs when they
  * rose; otherwise the newest version the check found, until the owner installs or dismisses it. Its id is stable, so a client shows it once.
  */
 async notice():Promise<UpdateNoticeView|null>{
  if(!this.applies)return null;
  const [settings,state,file,current]=await Promise.all([readSettings(this.options.store),readUpdateStateFile(this.options.home),this.readNotice(),this.installedVersion()]);
  const now=this.now(),watch=(settings.watchMinutes??updateDefaults.watchMinutes)*60_000,last=state.last;
  if(watch>0&&last&&last.outcome==='succeeded'&&last.from&&last.to&&last.to===current&&compareSemver(last.to,last.from)>0&&now-Date.parse(last.at)<watch){
   const id='post:'+last.to+':'+last.at;
   if(!file.dismissed.includes(id)){
    const [stats,kept]=await Promise.all([runFailureStats(this.options.home,last.at,now).catch(()=>null),keptReleases(this.options.home).catch(()=>null)]);
    const previous=kept?.rollbackTarget;
    return {id,kind:'post_update',version:last.to,at:last.at,tone:stats?.worse?'warning':'info',title:'AgentOS '+last.to+'(으)로 업데이트했습니다',
     body:(stats?.worse?'업데이트 뒤 '+stats.minutes+'분 동안 에이전트 실행 실패가 '+stats.after.failed+'건입니다(직전 같은 시간 '+stats.before.failed+'건). ':'')
      +(previous?'문제가 있나요? 설정 › 업데이트의 "이전 버전으로 되돌리기"에서 '+previous+'(으)로 되돌릴 수 있습니다 (터미널: agentos update rollback).':'이전 버전이 필요하면 설정 › 업데이트에서 내려받을 수 있는 릴리스를 확인하세요.')};
   }
  }
  const found=file.announced;
  if(found&&current&&compareSemver(found.version,current)>0&&(state.rolledBack[found.version]??0)<2&&!file.dismissed.includes('available:'+found.version)){
   const how=settings.auto==='apply'?'자동 적용이 켜져 있어 곧 적용합니다(에이전트 작업 중이면 미룹니다).':settings.auto==='download'?'내려받아 검증까지만 해 둡니다 — 설정 › 업데이트에서 내용을 보고 적용하세요.':'자동 업데이트는 꺼져 있습니다 — 설정 › 업데이트에서 내용을 보고 적용하세요.';
   return {id:'available:'+found.version,kind:'available',version:found.version,at:found.at,tone:'info',title:'AgentOS '+found.version+' 새 버전',body:'지금 버전은 '+current+'입니다. '+how+' (터미널: agentos update)'};
  }
  return null;
 }
 async dismissNotice(id:string){
  const file=await this.readNotice();
  if(!file.dismissed.includes(id))await this.writeNotice({...file,dismissed:[...file.dismissed,id]});
 }

 /** The install or way back started from the screen, if any: running, finished (see state.json `last`) or neither (with the log's end). */
 async operation():Promise<UpdateOperationView|null>{
  const raw=await readFile(this.operationFile,'utf8').then(text=>JSON.parse(text) as UpdateOperation,()=>null);
  if(!raw||typeof raw.startedAt!=='string'||typeof raw.version!=='string')return null;
  const started=Date.parse(raw.startedAt),state=await readUpdateStateFile(this.options.home);
  const finished=Boolean(state.last&&Date.parse(state.last.at)>=started);
  const running=!finished&&(await this.lockHeld()||this.now()-started<30_000);
  // An old record is history: the screen shows `last`, not a stale "could not start".
  if(!running&&this.now()-started>24*3_600_000)return null;
  const log=running||finished?null:await readFile(join(this.options.home,'update','apply.log'),'utf8').then(text=>text.trim().split('\n').slice(-12).join('\n').slice(-2000)||null,()=>null);
  return {kind:raw.kind,version:raw.version,startedAt:raw.startedAt,running,finished,log};
 }
 /**
  * Starts what the owner chose: `agentos update apply|rollback --version X --yes` in its own process (this Control may be the one
  * it stops). One at a time; the result is `agentos update`'s (state.json `last`), which the screen polls.
  */
 async operate(kind:UpdateOperation['kind'],version:string):Promise<UpdateOperation>{
  if(!this.applies)throw new AppError('update_not_applicable','이 설치 방식은 agentos update로 업데이트하지 않습니다.',409);
  if(!PackageVersion.safeParse(version).success)throw new AppError('invalid_input','버전 형식이 아닙니다.',422);
  if(!await stat(join(this.options.home,'current')).then(()=>true,()=>false))throw new AppError('update_not_applicable','<홈>/current 링크가 없습니다. agentos setup 을 먼저 실행하세요.',409);
  // One at a time: two clicks at once (starting), one started here before, or `agentos update` in a terminal, which holds the lock.
  const busy=async()=>new AppError('update_in_progress',(await updateProgressView(this.options.home,{now:()=>this.now()}).catch(()=>null))?.blocked??'다른 업데이트가 진행 중입니다. 끝난 뒤 다시 하세요.',409);
  if(this.starting)throw await busy();
  this.starting=true;
  try{
   if(await this.lockHeld()||(await this.operation())?.running)throw await busy();
   return await this.begin(kind,version);
  }finally{this.starting=false;}
 }
 /** Whether a living `agentos update` holds <home>/update/update.lock. */
 private async lockHeld(){const owner=Number(await readFile(join(this.options.home,'update','update.lock'),'utf8').catch(()=>''));return Boolean(owner&&pidAlive(owner));}
 private async begin(kind:UpdateOperation['kind'],version:string):Promise<UpdateOperation>{
  const operation:UpdateOperation={kind,version,startedAt:new Date(this.now()).toISOString()};
  await mkdir(join(this.options.home,'update'),{recursive:true,mode:0o700});
  const temporary=this.operationFile+'.'+process.pid+'.tmp';
  await writeFile(temporary,JSON.stringify(operation),{mode:0o600});await rename(temporary,this.operationFile);
  await (this.options.operate??detachedOperator)({home:this.options.home,kind,version});
  return operation;
 }

}
