import {isLeaderProcess} from './control-generation.ts';
import {execFile} from 'node:child_process';
import {publish as publishAutomationEvent} from './automation-events.ts';
/** A release found by the watcher is announced to hooks once per run of Control (release.available). */
const announcedReleases=new Set<string>();
function announceRelease(version:string,state:string){if(announcedReleases.has(version))return;announcedReleases.add(version);publishAutomationEvent('release.available',{version,state,message:version+' 릴리스를 찾았습니다.'});}
import {randomUUID} from 'node:crypto';
import {access,chmod,copyFile,lstat,mkdir,readdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {constants,existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import {canonical} from '@agent-os/contracts/security';
import {sourceEditablePrefixes,sourceEditableRootFiles} from '@agent-os/contracts/source-dev';
import {RELEASE_TAG,ReleaseTag,type ReleaseCheckState,type ReleaseWatchStatus,type UpgradeProposal} from '@agent-os/contracts/upgrade';
import {markCandidate,planUpgrade,scanTree,type UpgradePlan} from './upgrade-core.ts';
import type {ReleaseControls,UpgradeService} from './upgrade.ts';
import {capabilitiesOf} from '@agent-os/contracts/edition';
import {releaseWatchFile} from '@agent-os/contracts/npm-package';
import {currentEdition,currentInstallMethod,imageUpdateMessage,installUpdateMessage} from './edition.ts';

/**
 * Stable releases from the AgentOS git remote. `upgrade.autoRelease` says whether they are applied automatically. A new install
 * stores false (config.ts initializeConfig): a new tag is reported once and the owner applies it from 설정 › 업데이트 (applyNow). An install
 * from before that without a stored value keeps applying them, as it always did.
 *
 * Every few hours Control lists the remote's tags. A stable tag (vMAJOR.MINOR.PATCH, nothing after it) newer than the installed
 * version is fetched into a private cache clone, laid over a copy of the running source and planned exactly like an agent's
 * proposal. If the plan contains only what the upgrade runner can apply and undo (source files, version-only package.json bumps),
 * it is frozen and handed to the same runner as an approved proposal: backup, stop, apply, type check, build, restart, health check,
 * rollback on failure. Anything else (dependency, lockfile, workspace or image changes, new database migrations, files outside
 * the trees the runner manages) is never half-applied: the release is recorded as needing a manual install, with the reasons.
 */

const run=promisify(execFile);
const execRun=run as unknown as (file:string,args:readonly string[],options:object)=>Promise<{stdout:string|Buffer;stderr:string|Buffer}>;
const hour=60*60*1000;
/** Failed attempts (nothing changed, e.g. an agent was busy) are retried on later checks, but not forever. */
const maxFailedAttempts=3;
/** Release states after which the same tag is never tried again automatically. */
const finalStates:readonly UpgradeProposal['state'][]=['approved','running','succeeded','rolled_back','uncertain','reverted','manual'];
const configRootFiles=['package.json','tsconfig.json','pnpm-lock.yaml','pnpm-workspace.yaml','vitest.config.ts'];
const skippedNames=new Set(['node_modules','dist','target','coverage']);
/**
 * Top-level directories a release may change without making it a manual install: nothing AgentOS runs reads them, and the runner
 * does not apply them (the install keeps its old copy). Almost every release edits docs/, so counting it would stop tag updates.
 */
const documentationDirs=new Set(['docs']);
const describe=(error:unknown)=>(error instanceof Error?error.message:'알 수 없는 오류').replace(/\s+/g,' ').trim().slice(0,600);

// ---- Versions ----
export type Semver=readonly [number,number,number];
/** A stable tag or a plain package.json version ("1.2.3" or "v1.2.3"); null for anything else. */
export function parseVersion(value:string|null|undefined):Semver|null{
 const match=value?RELEASE_TAG.exec(value.startsWith('v')?value:'v'+value):null;
 return match?[Number(match[1]),Number(match[2]),Number(match[3])]:null;
}
export function compareVersions(a:Semver,b:Semver){for(let index=0;index<3;index++)if(a[index]!==b[index])return a[index]!-b[index]!;return 0;}
/** The stable tags in `git ls-remote --tags` output, newest first. Pre-releases, peeled entries and anything malformed are dropped. */
export function selectStableTags(lsRemote:string):string[]{
 const tags=new Set<string>();
 for(const line of lsRemote.split('\n')){
  const match=/^[0-9a-f]{40,64}\trefs\/tags\/(\S+)$/.exec(line.trim());
  if(match&&RELEASE_TAG.test(match[1]!))tags.add(match[1]!);
 }
 return [...tags].sort((a,b)=>compareVersions(parseVersion(b)!,parseVersion(a)!));
}
/** The newest tag strictly newer than what is installed, or null. */
export function newestRelease(tags:readonly string[],installed:Semver|null):string|null{
 const newest=tags.map(tag=>({tag,version:parseVersion(tag)})).filter((entry):entry is {tag:string;version:Semver}=>entry.version!==null).sort((a,b)=>compareVersions(b.version,a.version))[0];
 return newest&&(!installed||compareVersions(newest.version,installed)>0)?newest.tag:null;
}

// ---- Git, run without a shell ----
export type GitRunner=(args:readonly string[],options:{cwd?:string;timeoutMs:number})=>Promise<string>;
/** git and tar resolved by absolute path; Control's own environment may not have the owner's PATH. */
async function firstExisting(names:readonly string[],fallback:string){for(const name of names)if(await access(name,constants.X_OK).then(()=>true,()=>false))return name;return fallback;}
const toolPath='/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';
export function toolEnvironment(home:string):NodeJS.ProcessEnv{
 return {HOME:home,PATH:toolPath,LANG:'C',LC_ALL:'C',GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/usr/bin/false',SSH_ASKPASS:'/usr/bin/false',
  // A fixed string, never built from input: no password prompts and a bounded connect, so a check cannot hang.
  GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o ConnectTimeout=20',...process.env.SSH_AUTH_SOCK?{SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK}:{}};
}
/** The real git: execFile with an argument list, a timeout and a minimal environment that still lets ssh find ~/.ssh. */
export function systemGit(home:string):GitRunner{
 let binary:Promise<string>|undefined;
 return async(args,{cwd,timeoutMs})=>{
  binary??=firstExisting(['/usr/bin/git','/opt/homebrew/bin/git','/usr/local/bin/git'],'git');
  const {stdout}=await execRun(await binary,args,{cwd,timeout:timeoutMs,killSignal:'SIGKILL',maxBuffer:32*1024*1024,env:toolEnvironment(home),encoding:'utf8'});
  return String(stdout);
 };
}
export type Extractor=(archive:string,target:string)=>Promise<void>;
export const systemTar=(home:string):Extractor=>async(archive,target)=>{
 await execRun(await firstExisting(['/usr/bin/tar','/bin/tar'],'tar'),['-xf',archive,'-C',target],{timeout:5*60*1000,killSignal:'SIGKILL',maxBuffer:4*1024*1024,env:toolEnvironment(home)});
};
/** SSH/scp-style, URL or absolute path remotes only; nothing that git could read as an option. */
const remotePattern=/^(?:[\w.+-]+@[\w.-]+:[\w./~+-]+|(?:ssh|https|git|file):\/\/[\w.@:/~%+-]+|\/[\w./ ~@+-]+)$/;
export function validRemote(value:string){return value.length<=500&&!value.startsWith('-')&&remotePattern.test(value);}
const displayRemote=(value:string)=>value.replace(/^(https?:\/\/)[^@/]*@/,'$1');

// ---- Turning a tag into an upgrade ----
/** The CHANGELOG section for `tag` ("## [1.2.3]", "## v1.2.3 — …", "# 1.2.3"), without its heading. */
export function changelogSection(changelog:string,tag:string):string|null{
 const version=tag.slice(1).replace(/\./g,'\\.'),lines=changelog.split('\n');
 const start=lines.findIndex(line=>new RegExp('^(#{1,4})\\s*\\[?v?'+version+'\\]?(?:\\s|$|[-–—:(])').test(line));
 if(start<0)return null;
 const level=/^#+/.exec(lines[start]!)![0].length,body:string[]=[];
 for(const line of lines.slice(start+1)){const heading=/^(#+)\s/.exec(line);if(heading&&heading[1]!.length<=level)break;body.push(line);}
 const text=body.join('\n').trim();
 return text||null;
}
/** A package.json whose only difference is its "version" field installs nothing new and can be applied like source. */
export function versionOnlyChange(before:string,after:string){
 try{
  const a=JSON.parse(before) as unknown,b=JSON.parse(after) as unknown;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)||Array.isArray(b))return false;
  const strip=(value:object)=>{const copy={...value} as Record<string,unknown>;delete copy.version;return canonical(copy);};
  return strip(a)===strip(b);
 }catch{return false;}
}
const manifestReasons=['dependency manifests change installs','outside the editable allowlist'];
const isPackageJson=(path:string)=>path==='package.json'||path.endsWith('/package.json');

async function sameFile(a:string,b:string){
 const [x,y]=await Promise.all([readFile(a).catch(()=>null),readFile(b).catch(()=>null)]);
 return x!==null&&y!==null&&x.equals(y);
}
/** Release files the runner never looks at (other root files and directories). A difference there means a manual install. */
async function outsideScope(tree:string,live:string):Promise<{path:string;reason:string}[]>{
 const problems:{path:string;reason:string}[]=[],scanned=new Set<string>([...sourceEditableRootFiles,...configRootFiles]),prefixes=new Set(sourceEditablePrefixes.map(prefix=>prefix.slice(0,-1)));
 const compare=async(relative:string):Promise<boolean>=>{
  const info=await lstat(join(tree,relative));
  if(info.isSymbolicLink())return true;
  if(info.isDirectory()){for(const name of await readdir(join(tree,relative)))if(!name.startsWith('.')&&!skippedNames.has(name)&&!await compare(relative+'/'+name))return false;return true;}
  return sameFile(join(tree,relative),join(live,relative));
 };
 for(const name of (await readdir(tree)).sort()){
  // Hidden entries (.github, .gitignore, editor settings) do not change how AgentOS runs.
  if(name.startsWith('.')||skippedNames.has(name)||documentationDirs.has(name)||prefixes.has(name)||scanned.has(name))continue;
  if(!await compare(name))problems.push({path:name,reason:'outside the directories the upgrade runner applies (apps/, packages/, scripts/, tests/, infra/ and the documented root files)'});
 }
 return problems;
}

export interface PreparedRelease {tag:string;summary:string;candidate:string;plan:UpgradePlan;problems:{path:string;reason:string}[];cleanup:()=>Promise<void>}

// ---- The watcher ----
const Persisted=z.object({
 auto:z.boolean().default(true),lastCheckAt:z.string().nullable().default(null),latestTag:ReleaseTag.nullable().default(null),
 lastResult:z.object({state:z.enum(['up_to_date','applying','manual','deferred','available','failed','no_tags','skipped']),message:z.string().max(2000),tag:ReleaseTag.nullable(),at:z.string()}).nullable().default(null),
 /** The tag already announced (release.available): one notice per tag, across restarts. */
 announced:z.string().nullable().default(null),
}).strip();
type Persisted=z.infer<typeof Persisted>;

export interface ReleaseWatcherOptions {
 upgrade:UpgradeService;
 /** The tree AgentOS runs from: its package.json version and git origin. */
 liveRoot:string;
 /** AgentOS home: the cache clone and temporary release trees live under <home>/upgrade-releases. */
 home:string;
 /** Where the watcher's own settings and last result are kept. */
 privateDir:string;
 git:GitRunner;
 extract:Extractor;
 /** Overrides the running install's `origin`. */
 remote?:string|null;
 intervalHours?:number;
 firstCheckDelayMs?:number;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}

const noGitMessage='해당 없음: 소스가 git 체크아웃이 아니어서(.git 없음, tar로 받은 설치) 릴리스 감시를 하지 않습니다. 업데이트는 소스를 다시 보내 설치하세요.';
export class ReleaseWatcher implements ReleaseControls {
 private checking:Promise<ReleaseWatchStatus>|undefined;
 private timer:NodeJS.Timeout|undefined;
 private nextAt:number|null=null;
 private stopped=false;
 private remoteSeen:string|null=null;
 private installedSeen:string|null=null;
 constructor(readonly options:ReleaseWatcherOptions){}
 private now(){return (this.options.now??Date.now)();}
 private get intervalMs(){return (this.options.intervalHours??6)*hour;}
 private get stateFile(){return join(this.options.privateDir,releaseWatchFile);}
 private get cacheRoot(){return join(this.options.home,'upgrade-releases');}

 private async read():Promise<Persisted>{
  try{return Persisted.parse(JSON.parse(await readFile(this.stateFile,'utf8')));}catch{return Persisted.parse({});}
 }
 private async write(state:Persisted){
  const temporary=this.stateFile+'.'+randomUUID()+'.tmp';
  await writeFile(temporary,JSON.stringify(state),{mode:0o600});await rename(temporary,this.stateFile);
 }
 async status():Promise<ReleaseWatchStatus>{
  const state=await this.read();
  return {auto:state.auto,intervalHours:this.intervalMs/hour,remote:this.remoteSeen?displayRemote(this.remoteSeen):(this.options.remote?displayRemote(this.options.remote):null),
   installedVersion:this.installedSeen,latestTag:state.latestTag,lastCheckAt:state.lastCheckAt,nextCheckAt:this.nextAt===null?null:new Date(this.nextAt).toISOString(),
   checking:this.checking!==undefined,lastResult:state.lastResult,...this.notApplicable?{notApplicable:this.notApplicable}:{}};
 }
 async setAuto(auto:boolean){await this.write({...await this.read(),auto});return this.status();}
 /** The owner's "check now": starts a check (unless one runs) and answers at once; the window polls for the result. */
 async checkNow(){if(!this.checking)void this.check().catch(error=>this.options.onError?.(error));return this.status();}

 /** Once shortly after Control starts, then every interval. Timers are unref'd so they never keep the process alive. */
 /** False on an image edition (AgentOS OS): it is updated with the whole image (bootc), never by release tags of the source. */
 /** Also false on an npm-package install (new versions come from the npm registry, package-update.ts) and in the Docker image (a new image tag). */
 get applies(){const upgrade=this.options.upgrade as Partial<UpgradeService>;return capabilitiesOf(upgrade.edition??currentEdition()).releaseWatcher&&(upgrade.installMethod??currentInstallMethod())==='source'&&this.isGitCheckout;}
 /**
  * A source install delivered as a tar (the remote AgentOS install, scripts/install-linux.sh) has no .git: every git command would fail with
  * "not a git repository". Without an explicit remote override there is nothing to watch then (installMethod stays 'source').
  */
 get isGitCheckout(){return Boolean(this.options.remote)||existsSync(join(this.options.liveRoot,'.git'));}
 /** Why the watcher is idle although this is a source install, or null. */
 get notApplicable():string|null{
  const upgrade=this.options.upgrade as Partial<UpgradeService>;
  return capabilitiesOf(upgrade.edition??currentEdition()).releaseWatcher&&(upgrade.installMethod??currentInstallMethod())==='source'&&!this.isGitCheckout?noGitMessage:null;
 }
 start(){
  if(!this.applies)return;
  const schedule=(delay:number)=>{
   if(this.stopped)return;
   this.nextAt=this.now()+delay;
   this.timer=setTimeout(()=>{void (isLeaderProcess()?this.check():Promise.resolve()).catch(error=>this.options.onError?.(error)).finally(()=>schedule(this.intervalMs));},delay);
   this.timer.unref();
  };
  schedule(this.options.firstCheckDelayMs??2*60*1000);
 }
 close(){this.stopped=true;clearTimeout(this.timer);this.nextAt=null;}

 /** One check; concurrent callers share it. */
 check():Promise<ReleaseWatchStatus>{
  this.checking??=this.checkOnce().finally(()=>{this.checking=undefined;});
  return this.checking;
 }
 /**
  * The owner's "apply this release" (설정 › 업데이트): one check that applies the newest tag even while upgrade.autoRelease is off.
  * Everything else is the automatic path's — the same plan, the same refusals (manual installs, a busy runner), the same runner.
  */
 async applyNow():Promise<ReleaseWatchStatus>{
  if(this.checking)await this.checking.catch(()=>undefined);
  this.checking=this.checkOnce(true).finally(()=>{this.checking=undefined;});
  return this.checking;
 }

 private async remote():Promise<string>{
  const remote=this.options.remote||(await this.options.git(['-C',this.options.liveRoot,'remote','get-url','origin'],{timeoutMs:15_000})).trim();
  if(!validRemote(remote))throw new Error('git 원격 주소를 쓸 수 없습니다: '+displayRemote(remote).slice(0,120));
  this.remoteSeen=remote;
  return remote;
 }
 /** The newer of the running install's package.json version and the last release that was applied and kept. */
 async installed(items?:readonly UpgradeProposal[]):Promise<Semver|null>{
  const pkg=await readFile(join(this.options.liveRoot,'package.json'),'utf8').then(text=>z.object({version:z.string()}).safeParse(JSON.parse(text)).data?.version??null,()=>null);
  const applied=(items??await this.options.upgrade.list()).find(item=>item.proposer==='release'&&item.state==='succeeded')?.version;
  const versions=[parseVersion(pkg),parseVersion(applied)].filter((value):value is Semver=>value!==null).sort((a,b)=>compareVersions(b,a));
  this.installedSeen=versions[0]?'v'+versions[0].join('.'):null;
  return versions[0]??null;
 }

 private async checkOnce(applyOnce=false):Promise<ReleaseWatchStatus>{
  const state=await this.read(),at=new Date(this.now()).toISOString();
  const finish=async(result:{state:ReleaseCheckState;message:string;tag:string|null},latestTag=state.latestTag)=>{
   await this.write({...await this.read(),lastCheckAt:at,latestTag,lastResult:{...result,message:result.message.slice(0,2000),at}});
   return {...await this.status(),checking:false};
  };
  let latest:string|null=state.latestTag;
  if(!this.applies)return finish({state:'skipped',message:this.notApplicable??installUpdateMessage((this.options.upgrade as Partial<UpgradeService>).installMethod??currentInstallMethod())??imageUpdateMessage,tag:null},latest);
  try{
   const remote=await this.remote();
   const tags=selectStableTags(await this.options.git(['ls-remote','--tags','--refs',remote],{timeoutMs:60_000}));
   latest=tags[0]??null;
   const items=await this.options.upgrade.list(),installed=await this.installed(items);
   if(!latest)return finish({state:'no_tags',message:'원격 저장소에 안정 버전 태그(vX.Y.Z)가 없습니다.',tag:null},null);
   const target=newestRelease(tags,installed);
   if(!target)return finish({state:'up_to_date',message:'최신 버전입니다('+(this.installedSeen??'버전 알 수 없음')+').',tag:latest},latest);
   const records=items.filter(item=>item.proposer==='release'&&item.version===target);
   const final=records.find(item=>finalStates.includes(item.state));
   if(final){
    const outcome:Record<string,[ReleaseCheckState,string]>={approved:['applying','적용하는 중입니다.'],running:['applying','적용하는 중입니다.'],manual:['manual','직접 설치가 필요한 릴리스입니다.'],
     rolled_back:['skipped','확인에 실패해 이전 버전으로 복구된 릴리스라 다시 시도하지 않습니다.'],uncertain:['skipped','이전 시도의 결과를 확인해야 해서 다시 시도하지 않습니다.'],reverted:['skipped','소유자가 되돌린 릴리스라 다시 적용하지 않습니다. 더 새 태그가 나오면 그것을 적용합니다.'],succeeded:['up_to_date','적용되었습니다.']};
    const [resultState,message]=outcome[final.state]??['skipped','이미 처리한 릴리스입니다.'];
    return finish({state:resultState,message:target+': '+message,tag:target},latest);
   }
   if(records.filter(item=>item.state==='failed').length>=maxFailedAttempts)return finish({state:'skipped',message:target+': '+maxFailedAttempts+'번 시작하지 못해 자동으로는 더 시도하지 않습니다. 직접 설치하거나 더 새 태그를 기다리세요.',tag:target},latest);
   const stored=await this.read();
   if(stored.announced!==target){announceRelease(target,'available');await this.write({...stored,announced:target});}
   if(!stored.auto&&!applyOnce)return finish({state:'available',message:target+' 릴리스가 있습니다. 자동 업데이트가 꺼져 있어 적용하지 않았습니다 — 설정 › 업데이트에서 적용할 수 있습니다.',tag:target},latest);
   if(await this.options.upgrade.busy())return finish({state:'deferred',message:'다른 업그레이드가 진행 중이라 '+target+' 적용을 다음 확인으로 미룹니다.',tag:target},latest);
   const prepared=await this.prepare(remote,target,items);
   try{
    const problems=[...prepared.problems,...prepared.plan.conflicts.map(path=>({path,reason:'changed while the release was being prepared'}))];
    if(problems.length){
     await this.options.upgrade.recordRelease({version:target,summary:prepared.summary,candidate:prepared.candidate,plan:prepared.plan,problems},false);
     return finish({state:'manual',message:target+'은(는) 자동으로 적용할 수 없어 직접 설치가 필요합니다: '+problems.slice(0,3).map(item=>item.path+' — '+item.reason).join('; '),tag:target},latest);
    }
    if(!prepared.plan.files.length)return finish({state:'up_to_date',message:target+'의 소스가 이미 실행 중인 소스와 같습니다.',tag:target},latest);
    // An agent proposal waiting for the owner keeps waiting; the release goes first unless they touch the same files.
    const current=await this.options.upgrade.list(),changed=new Set(prepared.plan.files.map(file=>file.path));
    const pending=current.find(item=>item.state==='pending'&&item.files.some(file=>changed.has(file.path)));
    if(pending)return finish({state:'deferred',message:'승인을 기다리는 업그레이드 제안과 같은 파일을 바꾸는 릴리스라 '+target+' 적용을 미룹니다. 제안을 승인하거나 거절하면 다음 확인 때 적용합니다.',tag:target},latest);
    if(await this.options.upgrade.busy())return finish({state:'deferred',message:'다른 업그레이드가 진행 중이라 '+target+' 적용을 다음 확인으로 미룹니다.',tag:target},latest);
    await this.options.upgrade.recordRelease({version:target,summary:prepared.summary,candidate:prepared.candidate,plan:prepared.plan,problems:[]},true);
    return finish({state:'applying',message:target+'을(를) '+(applyOnce&&!stored.auto?'':'자동으로 ')+'적용합니다(파일 '+prepared.plan.files.length+'개). AgentOS가 잠시 다시 시작됩니다.',tag:target},latest);
   }finally{await prepared.cleanup();}
  }catch(error){
   return finish({state:'failed',message:'릴리스 확인에 실패했습니다: '+describe(error),tag:null},latest);
  }
 }

 /** Fetches `tag` into the cache clone and builds the candidate: the running source with the release laid over it. */
 async prepare(remote:string,tag:string,items:readonly UpgradeProposal[]):Promise<PreparedRelease>{
  if(!RELEASE_TAG.test(tag))throw new Error('잘못된 태그입니다.');
  const git=this.options.git,live=this.options.liveRoot,repo=join(this.cacheRoot,'repo'),work=join(this.cacheRoot,'work',tag+'-'+randomUUID().slice(0,8));
  const tree=join(work,'tree'),candidate=join(work,'candidate'),archive=join(work,'release.tar');
  await mkdir(this.cacheRoot,{recursive:true,mode:0o700});
  if(!await lstat(join(repo,'HEAD')).then(()=>true,()=>false)){await rm(repo,{recursive:true,force:true});await git(['init','--bare','-q',repo],{timeoutMs:30_000});}
  await mkdir(tree,{recursive:true,mode:0o700});await mkdir(candidate,{recursive:true,mode:0o700});
  const cleanup=()=>rm(work,{recursive:true,force:true});
  try{
   const ref='refs/tags/'+tag;
   await git(['--git-dir',repo,'fetch','--quiet','--depth','1','--no-tags',remote,'+'+ref+':'+ref],{timeoutMs:10*60*1000});
   await git(['--git-dir',repo,'archive','--format=tar','-o',archive,ref],{timeoutMs:5*60*1000});
   await this.options.extract(archive,tree);
   // Files git tracked in the running install (and in the last release applied) and that the release no longer has are deleted;
   // anything else the release does not mention, such as a local file, stays.
   const tracked=new Set<string>();let knowsTracked=false;
   const list=async(args:string[])=>{try{const out=await git(args,{timeoutMs:60_000});for(const path of out.split('\0'))if(path)tracked.add(path);knowsTracked=true;}catch{/* not a git checkout, or tag not cached */}};
   await list(['-C',live,'ls-files','-z']);
   const previous=items.find(item=>item.proposer==='release'&&item.state==='succeeded')?.version;
   if(previous&&RELEASE_TAG.test(previous))await list(['--git-dir',repo,'ls-tree','-r','-z','--name-only','refs/tags/'+previous]);
   const [releaseTree,liveTree]=await Promise.all([scanTree(tree),scanTree(live)]);
   const place=async(from:string,path:string,mode:number)=>{const to=join(candidate,path);await mkdir(dirname(to),{recursive:true});await copyFile(from,to);await chmod(to,mode);};
   for(const [path,entry] of releaseTree)await place(join(tree,path),path,entry.mode);
   for(const [path,entry] of liveTree)if(!releaseTree.has(path)&&!(knowsTracked&&tracked.has(path)))await place(join(live,path),path,entry.mode);
   await markCandidate(live,candidate);
   const plan=await planUpgrade(live,candidate,{review:false});
   const problems:{path:string;reason:string}[]=[];
   for(const problem of plan.problems){
    if(isPackageJson(problem.path)&&manifestReasons.some(reason=>problem.reason.startsWith(reason))){
     const [before,after]=await Promise.all([readFile(join(live,problem.path),'utf8').catch(()=>null),readFile(join(candidate,problem.path),'utf8').catch(()=>null)]);
     if(before!==null&&after!==null&&versionOnlyChange(before,after))continue;
     problems.push({path:problem.path,reason:'dependency or script changes need pnpm install; the upgrade runner does not install packages'});
     continue;
    }
    problems.push(problem);
   }
   // The plan keeps only the reasons that still stand (a version-only package.json bump is not one).
   const remaining=[...problems];
   for(const migration of plan.migrations)problems.push({path:'packages/db/migrations/'+migration,reason:'new database migration: rolling the code back would not undo it, so it is installed by hand after a backup'});
   problems.push(...await outsideScope(tree,live));
   return {tag,summary:await this.summary(repo,tree,tag),candidate,plan:{...plan,problems:remaining},problems,cleanup};
  }catch(error){await cleanup();throw error;}
 }

 /** The CHANGELOG section for the tag, else the tag's annotation, else the tagged commit's message. */
 private async summary(repo:string,tree:string,tag:string){
  const title='AgentOS '+tag+' 릴리스';
  const changelog=await readFile(join(tree,'CHANGELOG.md'),'utf8').then(text=>changelogSection(text,tag),()=>null);
  if(changelog)return title+'\n\n'+changelog;
  const ref='refs/tags/'+tag;
  const annotation=await this.options.git(['--git-dir',repo,'for-each-ref','--format=%(contents)',ref],{timeoutMs:15_000}).then(text=>text.trim(),()=>'');
  if(annotation)return title+'\n\n'+annotation;
  const message=await this.options.git(['--git-dir',repo,'log','-1','--format=%B',ref],{timeoutMs:15_000}).then(text=>text.trim(),()=>'');
  return message?title+'\n\n'+message:title;
 }
}
