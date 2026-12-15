import {mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {PackageManifest,UpdateAuto,UpdateChannel,UpdateSettings,UpdateState,channelDistTag,updateChannels,updateSettingsFile,type UpdateSettings as Settings} from '@agent-os/contracts/npm-package';
import {publish as publishAutomationEvent} from './automation-events.ts';
import {currentInstallMethod,ownInstallRoot} from './edition.ts';
import {compareSemver,downloadTarball,fetchPackument,pickRegistry,resolveTarget,type FetchLike} from './package-registry.ts';

/*
 * Updates of an npm-installed AgentOS, as Control sees them (docs/install.md). Control never applies an update itself: applying
 * stops and starts Control, so it is `agentos update` (scripts/agentos-cli/update.ts) run by the owner — the same way
 * Claude Code / Codex leave the switch to the next start and OpenClaw keeps auto-apply off by default.
 *
 *  - Settings `update.channel` (stable → dist-tag latest, beta → beta) and `update.auto` (off | check | download, default check),
 *    kept in private/package-update-settings.json, which `agentos update` reads too.
 *  - PackageUpdateWatcher: once shortly after start and then daily (auto ≠ off) it reads the registry's dist-tag. A newer version
 *    is announced once (automation event release.available → hooks, channels) and recorded in <home>/update/check.json for the
 *    upgrade window and `agentos update status`. With auto=download it also fetches and verifies the tarball, never installs it.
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
   description:'npm 패키지 설치의 자동 업데이트. off: 확인하지 않음, check: 하루 한 번 확인하고 새 버전을 알림(기본), download: 내려받아 검증까지만. 적용은 언제나 소유자가 agentos update로 합니다.',
   values:UpdateAuto.options.join(' | ')+' (기본 check)',
   read:async()=>(await readSettings(store)).auto,
   parse:(input:unknown)=>{const parsed=UpdateAuto.safeParse(typeof input==='string'?input.trim().toLowerCase():input);if(!parsed.success)throw invalid('off, check, download 중 하나여야 합니다.');return parsed.data;},
   write:async(value:unknown)=>write({auto:value as Settings['auto']})},
 ];
}

export interface PackageCheck {at:string;channel:Settings['channel'];distTag:string;current:string|null;latest:string|null;available:boolean;downloaded:string|null;error:string|null}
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
 onError?:(error:unknown)=>void;
}

export class PackageUpdateWatcher {
 private timer:NodeJS.Timeout|undefined;
 private checking:Promise<PackageCheck>|undefined;
 private announced=new Set<string>();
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
   this.timer=setTimeout(()=>{void this.check().catch(error=>this.options.onError?.(error)).finally(()=>schedule((this.options.intervalHours??24)*3_600_000));},delay);
   this.timer.unref?.();
  };
  schedule(this.options.firstCheckDelayMs??5*60_000);
 }
 close(){this.stopped=true;if(this.timer)clearTimeout(this.timer);}
 /** The owner's "check now" (also runs when auto=off). */
 checkNow(){return this.check(true);}

 check(force=false):Promise<PackageCheck>{
  this.checking??=this.run(force).finally(()=>{this.checking=undefined;});
  return this.checking;
 }
 private async run(force:boolean):Promise<PackageCheck>{
  const settings=await readSettings(this.options.store),at=new Date(this.now()).toISOString(),distTag=channelDistTag[settings.channel];
  const root=this.options.root??ownInstallRoot;
  const current=await readFile(join(root,'manifest.json'),'utf8').then(text=>PackageManifest.parse(JSON.parse(text)),()=>null);
  const base:PackageCheck={at,channel:settings.channel,distTag,current:current?.version??null,latest:null,available:false,downloaded:null,error:null};
  if(!this.applies||(!force&&settings.auto==='off'))return base;
  let result:PackageCheck;
  try{
   if(!current)throw new Error('manifest.json이 없어 설치된 버전을 알 수 없습니다');
   const state=await readFile(join(this.options.home,'update','state.json'),'utf8').then(text=>UpdateState.parse(JSON.parse(text)),()=>UpdateState.parse({}));
   const registry=await pickRegistry({remembered:state.registry,env:this.options.env,askNpm:false});
   const target=resolveTarget(await fetchPackument(registry,current.name,this.options.fetch),{channel:settings.channel});
   const available=compareSemver(target.version,current.version)>0&&(state.rolledBack[target.version]??0)<2;
   let downloaded:string|null=null;
   if(available&&settings.auto==='download'){
    const dir=join(this.options.home,'update','cache');await mkdir(dir,{recursive:true,mode:0o700});
    const file=join(dir,current.name.replace(/^@/,'').replace('/','-')+'-'+target.version+'.tgz');
    await downloadTarball(target.entry,file,this.options.fetch);
    downloaded=target.version;
    await this.updateState(value=>({...value,downloaded:{version:target.version,tarball:file,integrity:target.entry.dist.integrity??target.entry.dist.shasum??''}}));
   }
   result={...base,latest:target.version,available,downloaded};
   if(available&&!this.announced.has(target.version)){
    this.announced.add(target.version);
    publishAutomationEvent('release.available',{version:target.version,state:downloaded?'downloaded':'available',
     message:'AgentOS '+target.version+' 사용 가능 (지금 '+current.version+', '+settings.channel+' 채널). 적용: agentos update'+(downloaded?' (내려받아 검증해 둠)':'')});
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
