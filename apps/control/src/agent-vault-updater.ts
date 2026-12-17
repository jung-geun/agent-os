import {createHash,randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {access,cp,mkdir,mkdtemp,readdir,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';
import {AppError} from '@agent-os/contracts';
import {
 AgentVaultManaged,AgentVaultRelease,AgentVaultUpdateSettings,agentVaultTagPattern,
 type AgentVaultBackup,type AgentVaultUpdateJob,type AgentVaultUpdateStatus,
} from '@agent-os/contracts/agent-vault-update';
import {AgentVault} from './native-memory.ts';

/*
 * AgentOS manages the Agent Vault skill bundle in `<home>/tools/agent-vault` (docs/agent-vault.md).
 *
 * Why AgentOS does this itself instead of the skill's own `vault-cli update`: that command updates the OMP/Universal skill installs it
 * finds under the user's home (and their launchers and MCP config); it has no notion of AgentOS's folder and refuses with "No Agent
 * Vault bundle is installed for the global scope". Its checks are the model here: the package name and version, the server files, and a
 * start of the new MCP server in a scratch vault before anything is replaced.
 *
 * An update (or a first install when the folder is missing):
 *  1. the tag archive from GitHub (`codeload.github.com/<repo>/tar.gz/refs/tags/<tag>`, at most 20 MiB, 2 minutes), or a local archive
 *     or folder (CLI `--archive`/`--from`, tests). There is no published checksum, so the commit is checked instead: the tag is resolved
 *     to its commit through the GitHub API and must equal the commit `git archive` writes into the archive's pax header; the archive's
 *     sha256 and size are recorded with the install;
 *  2. the tar listing is checked before extraction (one top-level folder, plain files and folders only, no absolute or `..` paths,
 *     at most 4000 entries and 100 MiB unpacked), then extracted next to the bundle folder (same file system, so the swap is a rename);
 *  3. `package.json` must name `agent-vault-skill` with the expected version, and `bin/vault-mcp.mjs` and `bin/vault-cli.mjs` must exist;
 *     runtime dependencies, if a release ever has any, are installed with the AgentOS runtime's npm (`--omit=dev --ignore-scripts`);
 *  4. the new server is started from the extracted folder over a scratch vault and home (MCP initialize, version check, project_list);
 *  5. the live vault client is paused (new calls wait, calls in progress finish), the current folder becomes
 *     `tools/agent-vault.backup-<version>` and the new one takes its place, then the client resumes: the next call starts the new server;
 *  6. one call through the live client must succeed and report the new version, else the old folder is put back.
 * The two newest backups are kept. Rollback swaps the newest backup in the same way (the current folder becomes a backup).
 * The newest release is looked up at most once a day (failures are recorded, never thrown); `agentVault.autoUpdate` decides whether
 * a newer one is only reported to the owner (notify, default) or also installed (apply).
 */

const run=promisify(execFile);
export const agentVaultRepository='jung-geun/agent-vault';
export const agentVaultPackageName='agent-vault-skill';
export const agentVaultUpdateLimits={
 archiveBytes:20*1024*1024,unpackedBytes:100*1024*1024,entries:4000,
 downloadMs:120_000,apiMs:10_000,checkEveryMs:24*3600_000,keepBackups:2,drainMs:60_000,smokeMs:60_000,dependenciesMs:300_000,
};
export const agentVaultUpdateSettingsFile='agent-vault-update-settings.json';
const stateFile='agent-vault-update.json';
const managedFile='.agentos-managed.json';
const backupFile='.agentos-backup.json';
const backupPrefix='agent-vault.backup-';
const sha256=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const message=(error:unknown)=>(error instanceof Error?error.message:String(error)).replace(/\s+/g,' ').slice(0,600);

/** -1, 0 or 1 by semantic version (a pre-release sorts before its release). Unparseable versions compare as equal. */
export function compareVersions(a:string,b:string):number{
 const parse=(value:string)=>{const match=/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(value.trim());return match?{parts:[Number(match[1]),Number(match[2]),Number(match[3])],pre:match[4]??null}:null;};
 const left=parse(a),right=parse(b);
 if(!left||!right)return 0;
 for(let index=0;index<3;index++)if(left.parts[index]!==right.parts[index])return left.parts[index]!>right.parts[index]!?1:-1;
 if(left.pre===right.pre)return 0;
 if(left.pre===null)return 1;
 if(right.pre===null)return -1;
 return left.pre.localeCompare(right.pre,undefined,{numeric:true})>0?1:-1;
}
export const tagOf=(value:string)=>value.startsWith('v')?value:'v'+value;

/** The commit `git archive` recorded (pax global header `comment=<sha>`), the top-level folder and the entry count of a .tar.gz. */
export function inspectArchive(bytes:Uint8Array,limits:{entries:number;unpackedBytes:number}=agentVaultUpdateLimits):{commit:string|null;top:string;entries:number}{
 let tar:Buffer;
 try{tar=gunzipSync(bytes,{maxOutputLength:limits.unpackedBytes});}
 catch(error){
  if((error as NodeJS.ErrnoException).code==='ERR_BUFFER_TOO_LARGE')throw new AppError('invalid_input','아카이브를 풀면 '+Math.round(limits.unpackedBytes/1024/1024)+' MiB를 넘습니다.',422);
  throw new AppError('invalid_input','gzip 아카이브가 아니거나 손상되었습니다.',422);
 }
 const text=(start:number,length:number)=>{const slice=tar.subarray(start,start+length);const end=slice.indexOf(0);return slice.subarray(0,end<0?slice.length:end).toString('utf8');};
 let offset=0,commit:string|null=null,top:string|null=null,entries=0,longName:string|null=null;
 while(offset+512<=tar.length){
  const start=offset,header=tar.subarray(start,start+512);
  if(header.every(byte=>byte===0))break;
  const size=Number.parseInt(text(start+124,12).trim()||'0',8);
  const type=header[156]?String.fromCharCode(header[156]):'0';
  if(!Number.isFinite(size)||size<0)throw new AppError('invalid_input','tar 머리글이 손상되었습니다.',422);
  const body=tar.subarray(start+512,start+512+size);
  if(body.length<size)throw new AppError('invalid_input','아카이브가 중간에 잘렸습니다.',422);
  offset=start+512+Math.ceil(size/512)*512;
  if(type==='g'){commit??=/(?:^|\n)\d+ comment=([0-9a-f]{40})\n/.exec(body.toString('utf8'))?.[1]??null;continue;}
  if(type==='x'){longName=/(?:^|\n)\d+ path=([^\n]+)\n/.exec(body.toString('utf8'))?.[1]??null;continue;}
  if(type==='L'){longName=body.toString('utf8').replace(/\0+$/,'');continue;}
  const prefix=text(start+345,155);
  const name=longName??(prefix?prefix+'/':'')+text(start,100);
  longName=null;
  if(type!=='0'&&type!=='5')throw new AppError('invalid_input','아카이브에 일반 파일·폴더가 아닌 항목(링크 등)이 있습니다: '+name.slice(0,200),422);
  const parts=name.replace(/\/+$/,'').split('/');
  if(!name||name.startsWith('/')||parts.includes('..'))throw new AppError('invalid_input','아카이브에 허용되지 않는 경로가 있습니다: '+name.slice(0,200),422);
  top??=parts[0]!;
  if(parts[0]!==top)throw new AppError('invalid_input','아카이브의 최상위 폴더가 하나가 아닙니다.',422);
  if(++entries>limits.entries)throw new AppError('invalid_input','아카이브 항목이 '+limits.entries+'개를 넘습니다.',422);
 }
 if(!top||entries===0)throw new AppError('invalid_input','빈 아카이브입니다.',422);
 return {commit,top,entries};
}

interface PackageInfo {name:string;version:string;dependencies:Record<string,string>}
async function readPackage(dir:string):Promise<PackageInfo|null>{
 try{
  const value=JSON.parse(await readFile(join(dir,'package.json'),'utf8')) as Record<string,unknown>;
  const dependencies=typeof value.dependencies==='object'&&value.dependencies?Object.fromEntries(Object.entries(value.dependencies as Record<string,unknown>).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{};
  return {name:String(value.name??''),version:String(value.version??''),dependencies};
 }catch{return null;}
}
const exists=(path:string)=>access(path).then(()=>true,()=>false);
async function isBundle(dir:string){return await exists(join(dir,'bin','vault-mcp.mjs'))&&await exists(join(dir,'bin','vault-cli.mjs'));}
async function validBundle(dir:string,expected?:string|null):Promise<PackageInfo>{
 const pkg=await readPackage(dir);
 if(!pkg||pkg.name!==agentVaultPackageName)throw new AppError('invalid_input','Agent Vault 번들이 아닙니다(package.json 이름이 '+agentVaultPackageName+'이어야 합니다).',422);
 if(!agentVaultTagPattern.test(pkg.version))throw new AppError('invalid_input','번들 버전을 읽지 못했습니다: '+JSON.stringify(pkg.version).slice(0,60),422);
 if(expected&&compareVersions(pkg.version,expected)!==0)throw new AppError('invalid_input','번들 버전 '+pkg.version+'이 요청한 '+expected+'과 다릅니다.',422);
 if(!await isBundle(dir))throw new AppError('invalid_input','번들에 bin/vault-mcp.mjs 또는 bin/vault-cli.mjs가 없습니다.',422);
 return pkg;
}

/** What the updater needs from the live vault client (AgentVault): pause it around the swap, then one call to prove the new server. */
export interface PausableVault {readonly bundle:string;readonly version:string|null;pause(timeoutMs?:number):Promise<()=>void>;tool(name:string,args?:Record<string,unknown>):Promise<Record<string,unknown>>}
export interface AgentVaultUpdaterDeps {
 /** The AgentOS home: the bundle is `<home>/tools/agent-vault`. */
 home:string;
 /** Private store for the check cache, the job history and the settings (Control: hostPrivate). */
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 /** The live vault client, when Control has one. */
 vault?:(()=>PausableVault|undefined)|undefined;
 /** The bundle and version the running vault uses, for the status (default: `vault`). */
 active?:(()=>{bundle:string;version:string|null}|undefined)|undefined;
 /** Another long job over the bundle (re-embedding): its description while it runs, else null. */
 busy?:(()=>string|null)|undefined;
 notify?:((text:string)=>Promise<void>|void)|undefined;
 fetch?:typeof fetch|undefined;
 now?:(()=>Date)|undefined;
 repository?:string|undefined;
 limits?:Partial<typeof agentVaultUpdateLimits>|undefined;
 /** false for the terminal without Control (agentos vault while Control is down): nothing holds the bundle, Control finds it on start. */
 liveClients?:boolean|undefined;
 /** The node that runs the skill and npm (default: this process's). */
 node?:string|undefined;
}
interface State {checkedAt:string|null;latest:AgentVaultRelease|null;checkError:string|null;history:AgentVaultUpdateJob[];notifiedVersion:string|null;restartNeeded:boolean}
export interface UpdateInput {tag?:string|undefined;allowDowngrade?:boolean|undefined;reinstall?:boolean|undefined;
 /** A local .tar.gz (CLI `--archive`, tests). Its commit is recorded, not checked, unless `expectCommit` is given. */
 archive?:string|undefined;
 /** A local bundle folder (CLI `--from`, tests). */
 from?:string|undefined;
 expectCommit?:string|undefined}

export class AgentVaultUpdater {
 readonly limits:typeof agentVaultUpdateLimits;
 private state:State|undefined;
 private checking:Promise<void>|undefined;
 private current:{job:AgentVaultUpdateJob;done:Promise<AgentVaultUpdateJob>}|undefined;
 private timer:NodeJS.Timeout|undefined;
 constructor(private readonly deps:AgentVaultUpdaterDeps){this.limits={...agentVaultUpdateLimits,...deps.limits};}
 get bundleDir(){return join(this.deps.home,'tools','agent-vault');}
 private get tools(){return join(this.deps.home,'tools');}
 private get repo(){return this.deps.repository??agentVaultRepository;}
 private now(){return this.deps.now?.()??new Date();}
 private get fetch(){return this.deps.fetch??fetch;}
 /** True while an install, update or rollback runs. */
 get running(){return this.current!==undefined;}

 private async load():Promise<State>{
  if(this.state)return this.state;
  let value:State={checkedAt:null,latest:null,checkError:null,history:[],notifiedVersion:null,restartNeeded:false};
  try{
   const raw=JSON.parse(await this.deps.store.get(stateFile)??'null') as Partial<State>|null;
   if(raw&&typeof raw==='object'){
    const latest=AgentVaultRelease.safeParse(raw.latest);
    value={checkedAt:typeof raw.checkedAt==='string'?raw.checkedAt:null,latest:latest.success?latest.data:null,checkError:typeof raw.checkError==='string'?raw.checkError:null,
     history:Array.isArray(raw.history)?raw.history.slice(-10) as AgentVaultUpdateJob[]:[],notifiedVersion:typeof raw.notifiedVersion==='string'?raw.notifiedVersion:null,restartNeeded:raw.restartNeeded===true};
    // A job a restart cut off is recorded as failed, never left running.
    for(const job of value.history)if(job.state==='running'){job.state='failed';job.finishedAt??=job.startedAt;job.detail='Control이 재시작되어 중단되었습니다. 번들 폴더를 확인하세요(agentos vault status).';}
   }
  }catch{/* a broken state file starts over */}
  this.state??=value;
  return this.state;
 }
 private async save(){if(this.state)await this.deps.store.set(stateFile,JSON.stringify(this.state));}

 async settings():Promise<AgentVaultUpdateSettings>{
  try{return AgentVaultUpdateSettings.parse(JSON.parse(await this.deps.store.get(agentVaultUpdateSettingsFile)??'{}'));}catch{return AgentVaultUpdateSettings.parse({});}
 }
 async updateSettings(patch:unknown):Promise<AgentVaultUpdateSettings>{
  const next=AgentVaultUpdateSettings.parse({...await this.settings(),...AgentVaultUpdateSettings.partial().strict().parse(patch)});
  await this.deps.store.set(agentVaultUpdateSettingsFile,JSON.stringify(next));
  return next;
 }

 /** `<home>/tools/agent-vault`: whether it holds a bundle, its version, and what AgentOS recorded when it installed it. */
 async installed():Promise<AgentVaultUpdateStatus['installed']&{exists:boolean}>{
  const dir=this.bundleDir,exists=await stat(dir).then(info=>info.isDirectory(),()=>false);
  if(!exists)return {path:dir,found:false,version:null,managed:null,exists};
  const pkg=await readPackage(dir),found=await isBundle(dir);
  let managed:AgentVaultManaged|null=null;
  try{const parsed=AgentVaultManaged.safeParse(JSON.parse(await readFile(join(dir,managedFile),'utf8')));if(parsed.success&&parsed.data.version===pkg?.version)managed=parsed.data;}catch{/* hand-copied */}
  return {path:dir,found,version:pkg&&pkg.name===agentVaultPackageName?pkg.version:null,managed,exists};
 }
 /** The kept old folders, newest first. */
 async backups():Promise<(AgentVaultBackup&{path:string})[]>{
  const names=await readdir(this.tools).catch(()=>[] as string[]);
  const items=await Promise.all(names.filter(name=>name.startsWith(backupPrefix)).map(async name=>{
   const path=join(this.tools,name),info=await stat(path).catch(()=>null);
   if(!info?.isDirectory())return null;
   let createdAt:string|null=null;
   try{const meta=JSON.parse(await readFile(join(path,backupFile),'utf8')) as {createdAt?:unknown};if(typeof meta.createdAt==='string')createdAt=meta.createdAt;}catch{createdAt=info.mtime.toISOString();}
   return {name,path,version:(await readPackage(path))?.version??null,createdAt};
  }));
  return items.filter(item=>item!==null).sort((a,b)=>(b.createdAt??'').localeCompare(a.createdAt??'')||b.name.localeCompare(a.name));
 }

 /** The newest release on GitHub, looked up at most once a day (`force` looks now). A failure is recorded and never thrown. */
 async check(force=false):Promise<State>{
  const state=await this.load();
  if(!force&&state.checkedAt&&this.now().getTime()-Date.parse(state.checkedAt)<this.limits.checkEveryMs)return state;
  this.checking??=(async()=>{
   try{state.latest=await this.latestRelease();state.checkError=null;}
   catch(error){state.checkError=message(error);}
   state.checkedAt=this.now().toISOString();
   await this.save();
  })().finally(()=>{this.checking=undefined;});
  await this.checking;
  return state;
 }
 private async api(path:string):Promise<Record<string,unknown>>{
  const response=await this.fetch('https://api.github.com/repos/'+this.repo+path,{headers:{accept:'application/vnd.github+json','user-agent':'agentos-agent-vault-update'},signal:AbortSignal.timeout(this.limits.apiMs)});
  if(!response.ok)throw new Error('GitHub API가 HTTP '+response.status+'로 답했습니다('+path+').');
  const body=await response.json() as unknown;
  if(typeof body!=='object'||body===null)throw new Error('GitHub API 응답을 읽지 못했습니다.');
  return body as Record<string,unknown>;
 }
 private async latestRelease():Promise<AgentVaultRelease>{
  const body=await this.api('/releases/latest');
  const tag=String(body.tag_name??'');
  if(!agentVaultTagPattern.test(tag))throw new Error('최신 릴리스 태그를 읽지 못했습니다: '+tag.slice(0,40));
  return {tag,version:tag.replace(/^v/,''),publishedAt:typeof body.published_at==='string'?body.published_at:null,url:typeof body.html_url==='string'?body.html_url:null,notes:typeof body.body==='string'?body.body.slice(0,8000):''};
 }
 /** The commit a tag points at (an annotated tag is followed to its commit). */
 async tagCommit(tag:string):Promise<string>{
  let object=(await this.api('/git/ref/tags/'+encodeURIComponent(tag))).object as {type?:string;sha?:string}|undefined;
  for(let depth=0;object?.type==='tag'&&depth<3;depth++)object=(await this.api('/git/tags/'+object.sha)).object as typeof object;
  if(object?.type!=='commit'||!/^[0-9a-f]{40}$/.test(object.sha??''))throw new Error('태그 '+tag+'의 커밋을 확인하지 못했습니다.');
  return object.sha!;
 }
 private async download(tag:string):Promise<Buffer>{
  const url='https://codeload.github.com/'+this.repo+'/tar.gz/refs/tags/'+encodeURIComponent(tag);
  const response=await this.fetch(url,{headers:{'user-agent':'agentos-agent-vault-update'},redirect:'follow',signal:AbortSignal.timeout(this.limits.downloadMs)});
  if(!response.ok||!response.body)throw new AppError('unavailable','아카이브를 받지 못했습니다: HTTP '+response.status+' ('+url+')',502,true);
  const declared=Number(response.headers.get('content-length')??'0');
  if(declared>this.limits.archiveBytes)throw new AppError('invalid_input','아카이브가 '+Math.round(this.limits.archiveBytes/1024/1024)+' MiB보다 큽니다.',422);
  const chunks:Uint8Array[]=[];let size=0;
  const reader=response.body.getReader();
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.length;
   if(size>this.limits.archiveBytes){await reader.cancel().catch(()=>undefined);throw new AppError('invalid_input','아카이브가 '+Math.round(this.limits.archiveBytes/1024/1024)+' MiB보다 큽니다.',422);}
   chunks.push(value);
  }
  return Buffer.concat(chunks);
 }

 async status(options:{check?:boolean}={}):Promise<AgentVaultUpdateStatus>{
  const state=options.check?await this.check(true):await this.load();
  const [installed,backups,settings]=await Promise.all([this.installed(),this.backups(),this.settings()]);
  const live=this.deps.active?.()??this.deps.vault?.();
  const latest=state.latest;
  const updateAvailable=Boolean(latest&&(!installed.version||compareVersions(latest.version,installed.version)>0));
  const last=this.current?.job??state.history.at(-1)??null;
  const notes:string[]=[];
  // After an update across 1.4.0/1.5.0 (and while that version is still installed), what the owner should do once.
  const lastDone=[...state.history].reverse().find(job=>job.state==='succeeded'&&job.kind!=='rollback');
  const crossed=(version:string)=>Boolean(lastDone?.to&&installed.version&&compareVersions(installed.version,version)>=0&&compareVersions(lastDone.to,version)>=0&&(!lastDone.from||compareVersions(lastDone.from,version)<0));
  if(crossed('1.4.0'))
   notes.push('1.4.0부터 auto 임베딩 검색은 범위 안의 모든 활성 지식에 벡터가 있을 때만 임베딩 순위를 씁니다(아니면 최근 500개를 문자 유사도로). 상태 탭의 "임베딩 다시 만들기"를 한 번 실행하세요.');
  if(crossed('1.5.0'))
   notes.push('1.5.0은 auto 임베딩 감지 순서(Core AI → Ollama → LM Studio)와 모델 선호 순서를 바꿨습니다. 임베딩 모델이 바뀌었으면 이전 벡터는 쓰이지 않으니 임베딩을 다시 만드세요(이전 모델 벡터 정리: vault-cli memory vectors --prune --model <이전 모델>).');
  if(live&&resolve(live.bundle)!==resolve(this.bundleDir))notes.push('지금 Agent Vault는 AgentOS가 관리하지 않는 위치('+live.bundle+')의 번들을 씁니다(AGENTOS_VAULT_BUNDLE 또는 ~/.agents/skills). 여기서 업데이트한 번들은 그 위치가 없어야 쓰입니다.');
  return {
   installed:{path:installed.path,found:installed.found,version:installed.version,managed:installed.managed},
   active:{path:live?.bundle??null,version:live?.version??null,managedFolder:Boolean(live&&resolve(live.bundle)===resolve(this.bundleDir))},
   latest,checkedAt:state.checkedAt,checkError:state.checkError,updateAvailable,settings,
   job:last,history:[...state.history].reverse(),backups:backups.map(({name,version,createdAt})=>({name,version,createdAt})),
   restartNeeded:state.restartNeeded&&!live,notes,
  };
 }

 /** Starts an install/update (or a rollback) in the background; `done` settles with the finished job (never rejects). */
 start(kind:'update'|'rollback',input:UpdateInput,trigger:AgentVaultUpdateJob['trigger']):{job:AgentVaultUpdateJob;done:Promise<AgentVaultUpdateJob>}{
  if(this.current)throw new AppError('revision_conflict','Agent Vault 업데이트가 이미 진행 중입니다.',409);
  const other=this.deps.busy?.();
  if(other)throw new AppError('revision_conflict',other+' 중에는 번들을 바꾸지 않습니다. 끝난 뒤 다시 시도하세요.',409);
  if(input.tag&&!agentVaultTagPattern.test(input.tag))throw new AppError('invalid_input','태그는 v1.5.0 같은 형식이어야 합니다.',422);
  const job:AgentVaultUpdateJob={id:'avu-'+randomBytes(5).toString('hex'),kind:kind==='rollback'?'rollback':'update',state:'running',step:'시작',startedAt:this.now().toISOString(),finishedAt:null,
   from:null,to:null,detail:null,archive:null,trigger};
  const done=(async()=>{
   const state=await this.load();
   state.history.push(job);state.history=state.history.slice(-10);
   await this.save().catch(()=>undefined);
   try{
    if(kind==='rollback')await this.runRollback(job);else await this.runUpdate(job,input);
    if(job.state==='running')job.state='succeeded';
   }catch(error){job.state='failed';job.detail=message(error);}
   job.finishedAt=this.now().toISOString();
   await this.save().catch(()=>undefined);
   return job;
  })().finally(()=>{this.current=undefined;});
  this.current={job,done};
  return {job,done};
 }
 /** Runs one and waits for it (CLI without Control, tests). */
 async apply(input:UpdateInput={},trigger:AgentVaultUpdateJob['trigger']='cli'){return this.start('update',input,trigger).done;}
 async rollback(trigger:AgentVaultUpdateJob['trigger']='cli'){return this.start('rollback',{},trigger).done;}

 private async runUpdate(job:AgentVaultUpdateJob,input:UpdateInput){
  const step=(name:string)=>{job.step=name;};
  await mkdir(this.tools,{recursive:true});
  const work=await mkdtemp(join(this.tools,'.agent-vault-work-'));
  try{
   const before=await this.installed();
   job.from=before.version;
   if(!before.exists)job.kind='install';
   let tag=input.tag?tagOf(input.tag):null,source=join(work,'bundle'),archive:AgentVaultUpdateJob['archive']=null;
   if(input.from){
    step('폴더 복사');
    await cp(resolve(input.from),source,{recursive:true,filter:path=>!/(^|\/)(\.git|node_modules)(\/|$)/.test(path.slice(resolve(input.from!).length))});
   }else{
    let bytes:Buffer,origin:string,expected:string|null=input.expectCommit??null;
    if(input.archive){
     step('아카이브 읽기');
     const info=await stat(input.archive);
     if(info.size>this.limits.archiveBytes)throw new AppError('invalid_input','아카이브가 '+Math.round(this.limits.archiveBytes/1024/1024)+' MiB보다 큽니다.',422);
     bytes=await readFile(input.archive);origin='archive '+basename(input.archive);
    }else{
     if(!tag){
      step('최신 릴리스 확인');
      const state=await this.check(false);
      if(!state.latest)throw new AppError('unavailable','최신 릴리스를 확인하지 못했습니다'+(state.checkError?': '+state.checkError:'.'),503,true);
      tag=state.latest.tag;
     }
     step('태그 커밋 확인');
     expected=await this.tagCommit(tag);
     step('내려받기');
     bytes=await this.download(tag);origin='GitHub '+this.repo+'@'+tag;
    }
    step('아카이브 검사');
    const inspected=inspectArchive(bytes,this.limits);
    if(expected&&inspected.commit!==expected)throw new AppError('invalid_input','아카이브의 커밋('+(inspected.commit?.slice(0,12)??'없음')+')이 '+(tag??'요청')+'의 커밋('+expected.slice(0,12)+')과 다릅니다.',422);
    archive={sha256:sha256(bytes),bytes:bytes.length,commit:inspected.commit??expected,source:origin};
    job.archive=archive;
    const file=join(work,'source.tar.gz');
    await writeFile(file,bytes,{mode:0o600});
    step('압축 풀기');
    await mkdir(source);
    await run('tar',['-xzf',file,'-C',source,'--strip-components=1'],{timeout:60_000});
   }
   step('번들 검사');
   const pkg=await validBundle(source,tag);
   job.to=pkg.version;
   if(before.version){
    const order=compareVersions(pkg.version,before.version);
    if(order<0&&!input.allowDowngrade)throw new AppError('invalid_input',pkg.version+'은 설치된 '+before.version+'보다 오래된 버전입니다. 되돌리기를 쓰거나 allowDowngrade로 요청하세요.',422);
    if(order===0&&!input.reinstall)throw new AppError('revision_conflict','이미 '+pkg.version+'이 설치되어 있습니다(다시 설치하려면 reinstall).',409);
   }
   if(Object.keys(pkg.dependencies).length){step('의존성 설치');await this.installDependencies(source);}
   step('새 번들 시험(임시 vault)');
   await this.smoke(source,pkg.version,join(work,'smoke'));
   step('교체');
   const managed:AgentVaultManaged={version:pkg.version,tag,commit:archive?.commit??null,sha256:archive?.sha256??null,bytes:archive?.bytes??null,source:archive?.source??'directory '+basename(resolve(input.from??'.')),installedAt:this.now().toISOString()};
   const swapped=await this.swap(before,source,async dir=>{await writeFile(join(dir,managedFile),JSON.stringify(managed,null,1)+'\n');});
   step('다시 연결');
   await this.verifyLive(job,swapped,pkg.version,work);
   if(job.state==='running'){step('백업 정리');await this.prune();}
   step('완료');
  }finally{await rm(work,{recursive:true,force:true}).catch(()=>undefined);}
 }

 private async runRollback(job:AgentVaultUpdateJob){
  const backups=await this.backups();
  const target=backups[0];
  if(!target)throw new AppError('not_found','되돌릴 이전 번들(tools/'+backupPrefix+'…)이 없습니다.',404);
  const before=await this.installed();
  job.from=before.version;job.to=target.version;job.step='번들 검사';
  const pkg=await validBundle(target.path);
  await mkdir(this.tools,{recursive:true});
  const work=await mkdtemp(join(this.tools,'.agent-vault-work-'));
  try{
   job.step='교체';
   const swapped=await this.swap(before,target.path,async dir=>{await rm(join(dir,backupFile),{force:true});});
   job.step='다시 연결';
   await this.verifyLive(job,swapped,pkg.version,work);
   if(job.state==='running'){job.step='백업 정리';await this.prune();}
   job.step='완료';
  }finally{await rm(work,{recursive:true,force:true}).catch(()=>undefined);}
 }

 private async installDependencies(dir:string){
  const node=this.deps.node??process.execPath,npm=join(dirname(node),'npm');
  if(!await exists(npm))throw new AppError('unavailable','이 릴리스는 런타임 의존성이 필요하지만 AgentOS 런타임의 npm을 찾지 못했습니다('+npm+').',503);
  await run(node,[npm,'install','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{cwd:dir,timeout:this.limits.dependenciesMs,maxBuffer:4*1024*1024,
   env:{PATH:dirname(node)+':'+(process.env.PATH??''),HOME:process.env.HOME??dir,npm_config_update_notifier:'false'}});
 }

 /** The new server in a scratch vault and home: MCP initialize (its version must match), project_create on connect, project_list. */
 private async smoke(dir:string,version:string,scratch:string){
  const probe=new AgentVault({bundle:dir,vaultPath:join(scratch,'vault'),homePath:join(scratch,'home')});
  let timer:NodeJS.Timeout|undefined;
  try{
   const listed=await Promise.race([probe.tool('project_list',{}),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error(Math.round(this.limits.smokeMs/1000)+'초 안에 답하지 않았습니다.')),this.limits.smokeMs);})]);
   if(!Array.isArray(listed.projects))throw new Error('project_list가 프로젝트 목록을 돌려주지 않았습니다.');
   if(probe.version!==version)throw new Error('새 MCP 서버가 버전 '+String(probe.version)+'을 보고했습니다(기대 '+version+').');
  }catch(error){throw new AppError('invalid_input','새 번들 시험에 실패해 아무것도 바꾸지 않았습니다: '+message(error),422);}
  finally{clearTimeout(timer);await probe.close();}
 }

 /**
  * Puts `source` at the bundle folder: the live client is paused around it (when it runs from this folder), the current folder becomes
  * the newest backup. `prepare` runs on the folder in place (writes the install record). On any failure the old folder is put back.
  */
 private async swap(before:{exists:boolean;version:string|null},source:string,prepare:(dir:string)=>Promise<void>):Promise<{backup:string|null;live:PausableVault|undefined}>{
  const live=this.deps.vault?.(),here=Boolean(live&&resolve(live.bundle)===resolve(this.bundleDir));
  const resume=here?await live!.pause(this.limits.drainMs):undefined;
  let backup:string|null=null;
  try{
   if(before.exists){
    backup=await this.backupPath(before.version);
    await rename(this.bundleDir,backup);
    await writeFile(join(backup,backupFile),JSON.stringify({version:before.version,createdAt:this.now().toISOString()})+'\n').catch(()=>undefined);
   }
   try{await rename(source,this.bundleDir);await prepare(this.bundleDir);}
   catch(error){
    if(await exists(this.bundleDir))await rename(this.bundleDir,source).catch(()=>undefined);
    if(backup){await rename(backup,this.bundleDir);await rm(join(this.bundleDir,backupFile),{force:true});backup=null;}
    throw error;
   }
  }finally{resume?.();}
  return {backup,live:here?live:undefined};
 }
 private async backupPath(version:string|null){
  const base=join(this.tools,backupPrefix+(version&&/^[0-9A-Za-z.-]+$/.test(version)?version:'unknown'));
  if(!await exists(base))return base;
  const stamp=this.now().toISOString().replace(/[-:]/g,'').replace(/\..*$/,'');
  for(let index=0;;index++){const candidate=base+'-'+stamp+(index?'-'+index:'');if(!await exists(candidate))return candidate;}
 }

 /** One call through the live client must reach the new server; else the old folder goes back (job state `rolled-back`). */
 private async verifyLive(job:AgentVaultUpdateJob,swapped:{backup:string|null;live:PausableVault|undefined},version:string,work:string){
  const state=await this.load();
  const live=swapped.live;
  if(!live){
   // No client runs from this folder: a first install while Control had no bundle needs the plugin to start again.
   state.restartNeeded=this.deps.liveClients!==false&&!(this.deps.active?.()??this.deps.vault?.());
   if(state.restartNeeded)job.detail='설치했습니다. Agent Vault 플러그인을 껐다 켜거나(설정 › 플러그인) Control을 다시 시작하면 기본 저장소로 연결됩니다.';
   else if(this.deps.liveClients===false)job.detail='Control이 꺼져 있어 파일만 바꿨습니다. 다음 Control 시작(또는 Agent Vault 플러그인을 켤 때)부터 이 번들을 씁니다.';
   return;
  }
  state.restartNeeded=false;
  try{
   await live.tool('project_list',{});
   if(live.version!==version)throw new Error('연결된 서버가 버전 '+String(live.version)+'을 보고했습니다(기대 '+version+').');
  }catch(error){
   const reason=message(error);
   if(!swapped.backup){job.state='failed';job.detail='새 번들로 연결하지 못했습니다(되돌릴 이전 번들 없음): '+reason;return;}
   const resume=await live.pause(this.limits.drainMs);
   try{
    await rename(this.bundleDir,join(work,'failed-bundle'));
    await rename(swapped.backup,this.bundleDir);
    await rm(join(this.bundleDir,backupFile),{force:true});
   }finally{resume();}
   job.state='rolled-back';job.detail='새 번들로 다시 연결하지 못해 이전 번들로 되돌렸습니다: '+reason;
  }
 }

 /** Keeps the newest `keepBackups` old folders. */
 async prune(){
  const backups=await this.backups();
  for(const item of backups.slice(this.limits.keepBackups))await rm(item.path,{recursive:true,force:true});
 }

 /**
  * The daily look (leader generation only, see start): with notify the owner hears once per new version; with apply a newer release
  * of an existing install is installed (a missing bundle is never installed by itself). Returns what it did.
  */
 async tick():Promise<'off'|'current'|'notified'|'applied'|'failed'|'skipped'>{
  const settings=await this.settings();
  if(settings.autoUpdate==='off')return 'off';
  const state=await this.check(false),installed=await this.installed();
  if(!state.latest||!installed.found||!installed.version||compareVersions(state.latest.version,installed.version)<=0)return 'current';
  if(settings.autoUpdate==='apply'){
   if(this.current||this.deps.busy?.())return 'skipped';
   const job=await this.start('update',{tag:state.latest.tag},'auto').done;
   await this.deps.notify?.(job.state==='succeeded'?'🧠 Agent Vault를 '+job.from+' → '+job.to+'(으)로 자동 업데이트했습니다.'+(job.to&&compareVersions(job.to,'1.4.0')>=0?' 임베딩 검색을 쓰면 Agent Vault 앱 › 상태에서 "임베딩 다시 만들기"를 한 번 실행하세요.':'')
    :'⚠️ Agent Vault 자동 업데이트('+state.latest.version+') 실패: '+(job.detail??job.state)+' — 이전 번들을 그대로 씁니다.');
   return job.state==='succeeded'?'applied':'failed';
  }
  if(state.notifiedVersion===state.latest.version)return 'current';
  state.notifiedVersion=state.latest.version;
  await this.save();
  await this.deps.notify?.('🧠 Agent Vault 새 버전 '+state.latest.version+'이 나왔습니다(설치 '+installed.version+'). Agent Vault 앱 › 상태 › "업데이트" 또는 터미널에서 agentos vault update.');
  return 'notified';
 }
 /** Hourly look at the clock; the release is fetched at most daily. `leader` says whether this process may act (generation mode). */
 startTimer(leader:()=>boolean,onError:(error:unknown)=>void,{everyMs=3600_000,firstMs=5*60_000}:{everyMs?:number;firstMs?:number}={}){
  if(this.timer)return;
  const go=()=>{if(leader())void this.tick().catch(onError);};
  const first=setTimeout(go,firstMs);first.unref();
  this.timer=setInterval(go,everyMs);this.timer.unref();
  const timer=this.timer;
  this.stopTimer=()=>{clearTimeout(first);clearInterval(timer);this.timer=undefined;};
 }
 stopTimer=()=>{};
 /** Stops the timer and waits for a running job. */
 async close(){this.stopTimer();await this.current?.done.catch(()=>undefined);}
}

/** The `agentVault.autoUpdate` row of the agentos_settings catalogue (owner only); it writes the file the updater reads. */
export function agentVaultUpdateSettingRows(store:AgentVaultUpdaterDeps['store']){
 const updater=new AgentVaultUpdater({home:'/nonexistent',store});
 return [{key:'agentVault.autoUpdate',group:'Agent Vault',description:'Agent Vault 스킬(tools/agent-vault)의 새 릴리스를 하루 한 번 확인합니다. notify(기본)는 소유자에게 알리기만, apply는 확인·시험 뒤 자동으로 설치(실패하면 이전 번들 유지), off는 확인하지 않습니다.',
  values:'off | notify | apply',who:'owner' as const,
  read:async()=>(await updater.settings()).autoUpdate,
  parse:(input:unknown)=>{const text=typeof input==='string'?input.trim().toLowerCase():'';if(text==='off'||text==='notify'||text==='apply')return text;throw new AppError('invalid_input','off, notify, apply 중 하나여야 합니다.',422);},
  write:async(value:unknown)=>{await updater.updateSettings({autoUpdate:value});}}];
}
