import {isLeaderProcess} from './control-generation.ts';
import {spawn} from 'node:child_process';
import {closeSync,openSync} from 'node:fs';
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {PackageManifest,UpdateAuto,UpdateChannel,UpdateSettings,UpdateState,channelDistTag,updateChannels,updateSettingsFile,type UpdateSettings as Settings} from '@agent-os/contracts/npm-package';
import {publish as publishAutomationEvent} from './automation-events.ts';
import {currentInstallMethod,ownInstallRoot} from './edition.ts';
import {compareSemver,downloadTarball,fetchPackument,pickRegistry,resolveTarget,type FetchLike} from './package-registry.ts';
import {downloadBundle,fetchBundleRelease,isBundleRelease,releaseRepo} from './release-bundles.ts';

/*
 * Updates of an npm-layout AgentOS (npm package or GitHub release bundle), as Control sees them (docs/install.md). Control never
 * applies an update in its own process: applying stops and starts Control, so it is `agentos update` (scripts/agentos-cli/update.ts),
 * run by the owner or — only with update.auto=apply — started by this watcher as a detached process of the active release.
 *
 *  - Settings `update.channel` (stable → dist-tag latest, beta → beta) and `update.auto` (off | check | download | apply, default
 *    check), kept in private/package-update-settings.json, which `agentos update` reads too.
 *  - Where new versions come from: a release-bundle install (<home>/releases/<version>/bundle.json, written by scripts/install.sh or
 *    `agentos update --bundle`) reads the latest GitHub release of AGENTOS_RELEASE_REPO (default jung-geun/agent-os; its bundle for
 *    this platform and SHA256SUMS, release-bundles.ts) — the package is not on an npm registry. Any other npm install reads the
 *    registry's dist-tag of the channel.
 *  - PackageUpdateWatcher: once shortly after start and then every intervalHours (default 24; 6 for release bundles, like release
 *    tags) when auto ≠ off. A newer version is announced once (automation event release.available → hooks, channels) and recorded
 *    in <home>/update/check.json for the upgrade window and `agentos update status`. auto=download also fetches and verifies it;
 *    auto=apply then starts `agentos update --bundle|--tarball <file> --yes --auto` detached (log: <home>/update/apply.log): that
 *    refuses while agent work runs (tried again at the next check), takes the database snapshot before the new release migrates,
 *    and rolls back on a failed health check; a version rolled back twice is not tried again automatically.
 * On a source checkout the git-tag ReleaseWatcher (upgrade-releases.ts) does this job instead; this watcher stays idle there.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
const readSettings=async(store:Store):Promise<Settings>=>{try{return UpdateSettings.parse(JSON.parse(await store.get(updateSettingsFile)??'{}'));}catch{return UpdateSettings.parse({});}};

/** Rows for agentos-settings.ts (like execSandboxSettingRows): the parent adds `...packageUpdateSettingRows(this.deps.store)`. */
export function packageUpdateSettingRows(store:Store){
 const invalid=(message:string)=>new AppError('invalid_input',message,422);
 const write=async(change:Partial<Settings>)=>{await store.set(updateSettingsFile,JSON.stringify(UpdateSettings.parse({...await readSettings(store),...change})));};
 const npm=()=>currentInstallMethod()==='npm';
 return [
  {key:'update.channel',group:'업그레이드',who:'manager' as const,
   description:'npm 패키지 설치의 업데이트 채널. stable은 npm dist-tag latest, beta는 beta를 따릅니다. 소스 설치에서는 쓰지 않습니다(릴리스 태그). 적용은 agentos update.',
   values:updateChannels.join(' | ')+' (기본 stable)',
   read:async()=>(await readSettings(store)).channel,
   parse:(input:unknown)=>{const parsed=UpdateChannel.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('stable 또는 beta여야 합니다.');return parsed.data;},
   risk:(value:unknown)=>value==='beta'&&npm()?'beta 채널은 검증이 덜 된 버전을 받습니다. 문제가 생기면 agentos update --rollback 으로 되돌릴 수 있습니다.':null,
   write:async(value:unknown)=>write({channel:value as Settings['channel']})},
  {key:'update.auto',group:'업그레이드',who:'manager' as const,
   description:'npm 패키지·릴리스 번들 설치의 자동 업데이트(번들 설치는 GitHub 릴리스, 그 밖은 npm 레지스트리를 봅니다). off: 확인하지 않음, check: 주기적으로 확인하고 새 버전을 알림(기본), download: 내려받아 검증까지만, apply: 내려받아 agentos update로 적용(DB 스냅샷 → 전환 → 헬스 확인, 실패 시 되돌림; 에이전트 작업 중이면 다음 확인 때). 소스 설치에서는 쓰지 않습니다(upgrade.autoRelease).',
   values:UpdateAuto.options.join(' | ')+' (기본 check)',
   read:async()=>(await readSettings(store)).auto,
   parse:(input:unknown)=>{const parsed=UpdateAuto.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('off, check, download, apply 중 하나여야 합니다.');return parsed.data;},
   risk:(value:unknown)=>value==='apply'&&npm()?'새 버전이 나오면 서비스가 잠시 멈췄다가 새 버전으로 다시 시작됩니다(진행 중인 에이전트 작업이 있으면 미룹니다). 헬스 확인에 실패하면 자동으로 되돌립니다.':null,
   write:async(value:unknown)=>write({auto:value as Settings['auto']})},
 ];
}

export interface PackageCheck {at:string;channel:Settings['channel'];distTag:string;current:string|null;latest:string|null;available:boolean;downloaded:string|null;error:string|null;
 /** Where `latest` came from: the npm registry or a GitHub release (bundle installs). Absent in checks written by older versions. */
 source?:'npm'|'github';
 /** auto=apply: the version an `agentos update` was started for by this check. */
 applying?:string|null}
/** What auto=apply starts: `agentos update` of the active release on the downloaded file (detached; it stops this Control). */
export type UpdateApplier=(input:{home:string;version:string;file:string;kind:'bundle'|'tarball'})=>Promise<void>|void;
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
 onError?:(error:unknown)=>void;
}

/**
 * Starts `agentos update --bundle|--tarball FILE --yes --auto` of the active release (<home>/current) as its own process group,
 * so it outlives this Control when it stops it. Output goes to <home>/update/apply.log.
 */
export const detachedApplier:UpdateApplier=async({home,file,kind})=>{
 await mkdir(join(home,'update'),{recursive:true,mode:0o700});
 const log=openSync(join(home,'update','apply.log'),'a',0o600);
 try{
  const child=spawn(process.execPath,[join(home,'current','bin','agentos.mjs'),'update','--'+kind,file,'--yes','--auto','--home',home],{cwd:home,detached:true,stdio:['ignore',log,log],env:{...process.env,AGENTOS_LAUNCHER_HOP:'1',AGENT_OS_HOME:home}});
  child.unref();
 }finally{closeSync(log);}
};

export class PackageUpdateWatcher {
 private timer:NodeJS.Timeout|undefined;
 private checking:Promise<PackageCheck>|undefined;
 private announced=new Set<string>();
 private applied=new Set<string>();
 private lastVersion:string|null=null;
 private stopped=false;
 constructor(readonly options:PackageUpdateWatcherOptions){}
 get applies(){return (this.options.installMethod??currentInstallMethod())==='npm';}
 private get checkFile(){return join(this.options.home,'update','check.json');}
 private now(){return (this.options.now??Date.now)();}

 async status():Promise<{applies:boolean;settings:Settings;last:PackageCheck|null;checking:boolean}>{
  const last=await readFile(this.checkFile,'utf8').then(text=>JSON.parse(text) as PackageCheck,()=>null);
  return {applies:this.applies,settings:await readSettings(this.options.store),last,checking:this.checking!==undefined};
 }
 start(){
  if(!this.applies)return;
  const schedule=(delay:number)=>{
   if(this.stopped)return;
   this.timer=setTimeout(()=>{void (isLeaderProcess()?this.check():Promise.resolve()).catch(error=>this.options.onError?.(error)).finally(()=>schedule((this.options.intervalHours??(this.sourceFor(this.lastVersion)==='github'?6:24))*3_600_000));},delay);
   this.timer.unref?.();
  };
  schedule(this.options.firstCheckDelayMs??5*60_000);
 }
 close(){this.stopped=true;if(this.timer)clearTimeout(this.timer);}
 /** The owner's "check now" (also runs when auto=off). `apply:false` (the agent's tool) never starts an update, whatever update.auto says. */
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
  if(!this.applies||(!force&&settings.auto==='off'))return base;
  let result:PackageCheck;
  try{
   if(!current)throw new Error('manifest.json이 없어 설치된 버전을 알 수 없습니다');
   const state=await readFile(join(this.options.home,'update','state.json'),'utf8').then(text=>UpdateState.parse(JSON.parse(text)),()=>UpdateState.parse({}));
   const dir=join(this.options.home,'update','cache');
   let latest:string,fetchFile:()=>Promise<{file:string;integrity:string}>;
   if(source==='github'){
    // Release bundles: the latest GitHub release (stable only; the channel does not apply to releases).
    const release=await fetchBundleRelease({env:this.options.env,fetch:this.options.fetch});
    latest=release.version;
    fetchFile=async()=>{const got=await downloadBundle(release,dir,{env:this.options.env,fetch:this.options.fetch});return {file:got.path,integrity:'sha256-'+got.sha256};};
   }else{
    const registry=await pickRegistry({remembered:state.registry,env:this.options.env,askNpm:false});
    const target=resolveTarget(await fetchPackument(registry,current.name,this.options.fetch),{channel:settings.channel});
    latest=target.version;
    fetchFile=async()=>{
     await mkdir(dir,{recursive:true,mode:0o700});
     const file=join(dir,current.name.replace(/^@/,'').replace('/','-')+'-'+target.version+'.tgz');
     await downloadTarball(target.entry,file,this.options.fetch);
     return {file,integrity:target.entry.dist.integrity??target.entry.dist.shasum??''};
    };
   }
   const available=compareSemver(latest,current.version)>0&&(state.rolledBack[latest]??0)<2;
   let downloaded:string|null=null,applying:string|null=null;
   if(available&&(settings.auto==='download'||settings.auto==='apply')){
    const got=await fetchFile();
    downloaded=latest;
    await this.updateState(value=>({...value,downloaded:{version:latest,tarball:got.file,integrity:got.integrity}}));
    // auto=apply: once per version per run of Control (a refusal because agent work runs is retried by the next run's check).
    if(settings.auto==='apply'&&allowApply&&!this.applied.has(latest)){
     this.applied.add(latest);
     await (this.options.apply??detachedApplier)({home:this.options.home,version:latest,file:got.file,kind:source==='github'?'bundle':'tarball'});
     applying=latest;
    }
   }
   result={...base,latest,available,downloaded,applying};
   if(available&&!this.announced.has(latest)){
    this.announced.add(latest);
    publishAutomationEvent('release.available',{version:latest,state:applying?'applying':downloaded?'downloaded':'available',
     message:'AgentOS '+latest+' 사용 가능 (지금 '+current.version+', '+(source==='github'?'GitHub 릴리스 '+releaseRepo(this.options.env):settings.channel+' 채널')+'). '+(applying?'자동 적용을 시작합니다 (update.auto=apply, 기록: <홈>/update/apply.log)':'적용: agentos update'+(downloaded?' (내려받아 검증해 둠)':''))});
   }
  }catch(error){result={...base,error:(error instanceof Error?error.message:String(error)).slice(0,500)};}
  await mkdir(join(this.options.home,'update'),{recursive:true,mode:0o700});
  const temporary=this.checkFile+'.'+process.pid+'.tmp';
  await writeFile(temporary,JSON.stringify(result),{mode:0o600});await rename(temporary,this.checkFile);
  return result;
 }
 private async updateState(change:(state:UpdateState)=>UpdateState){
  const path=join(this.options.home,'update','state.json');
  const state=await readFile(path,'utf8').then(text=>UpdateState.parse(JSON.parse(text)),()=>UpdateState.parse({}));
  const temporary=path+'.'+process.pid+'.tmp';
  await writeFile(temporary,JSON.stringify(change(state),null,1)+'\n',{mode:0o600});await rename(temporary,path);
 }
}
