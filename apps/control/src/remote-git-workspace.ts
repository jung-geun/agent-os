import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFile,lstat,mkdir,mkdtemp,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import type {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {gitBranchProtected,gitHostKeyTrouble,gitPathAllowed,gitSourceKindInfo,parseGitRemote,type GitSourceView} from '@agent-os/contracts/git-sources';
import type {WorkspaceResolution} from '@agent-os/contracts/workspace-projects';
import {RemoteGitBranch,RemoteGitBranchQuery,RemoteGitCloneStart,RemoteGitRepoPath,RemoteGitRepositoryQuery,RemoteGitRequestCreate,RemoteGitRequestDraftQuery,
 type RemoteGitBranchList,type RemoteGitClone,type RemoteGitErrorCode,type RemoteGitProject,type RemoteGitProjectRef,type RemoteGitProvider,type RemoteGitRepositoryList,type RemoteGitRequestDraft,type RemoteGitRequestResult,type RemoteGitSources} from '@agent-os/contracts/remote-git-workspace';
import type {Database} from '@agent-os/db';
import {filterOffFlags,gitGuardFlags,parseStatus,runGit} from './git-repos.ts';
import {hostKeyReason,relayEnvironment,type RelayEvent,type RelaySource} from './git-relay.ts';
import {maskRelay,type GitSourceService} from './git-sources.ts';
import {pathInside} from './path-inside.ts';
import {noRepository,remoteGitClient,remoteGitError as fail,type ProviderPage,type RemoteGitClient} from './remote-git-provider.ts';

/*
 * 저장소를 프로젝트로 열기 (docs/git-sources.md): a GitHub or GitLab repository of a registered Git 소스 becomes a project, and a branch of
 * the project becomes a PR/MR. The owner's routes alone reach it (remote-git-routes.ts).
 *
 *  - There is no second way to authenticate. git talks to the host through the relay (git-relay.ts) with a capability of one command, for
 *    the chosen source only; the REST calls read the token from the same source for one operation. The clone's origin is the real address
 *    without a token, and everything git says is masked before it is kept.
 *  - An SSH key source has no API: the owner types the repository, its branches come from `git ls-remote`, and it is cloned over ssh. A
 *    list, and a PR/MR, need a token source.
 *  - A clone is made in `<workspace>/repos/.partial-<pid>-<id>` and renamed to `<workspace>/repos/<host>/<path>` once it is complete, so
 *    a folder under its own name is always whole. A cancelled or failed clone is removed; one a stopped Control left is removed at the
 *    next start. A folder that was already there is never deleted, switched or overwritten.
 *  - A PR/MR: one plain push of one commit to the branch of the same name (no force, no `+`, no delete), refused for a protected branch by
 *    the source's rules, by what the host says and once more by the relay; then the request. Nothing here merges.
 *  - Agents write in these repositories, so their configuration is not trusted: reads carry git-repos.ts's guards, and the push runs from
 *    an empty repository in AgentOS's private folder that only borrows the objects — no hook, helper, proxy or address rewrite of the
 *    checkout takes part.
 */

type Sources=Pick<GitSourceService,'usable'|'list'|'relaySources'|'session'|'http'>;
export interface RemoteGitProjectRow {id:string;name:string;workDir:string;state:string;sessionId:string;sourceId?:string|null;updatedAt?:string}
export interface RemoteGitProjects {
 list():Promise<RemoteGitProjectRow[]>;
 /** Throws while projects are switched off. */
 enabled():void;
 /** Only updates the project and binds a new checkout; never rewrites session or origin rows. */
 connect?(row:RemoteGitProjectRow,input:{cwd:string;source:string;repo:string}):Promise<void>;
 /** The project of a folder, made when there is none (WorkspaceProjectService.resolveWeb). */
 open(name:string,cwd:string):Promise<WorkspaceResolution>;
}
export interface RemoteGitWorkspaceOptions {
 sources:Sources;
 /** The agent's workspace folder: clones go to its `repos` folder. */
 workspaceRoot:string;
 /** A private folder (agents cannot write there) for the passing repositories a push runs from. */
 scratchRoot:string;
 projects:RemoteGitProjects;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 cloneTimeoutMs?:number;
 requestCreated?:(host:string,repository:string,provider:RemoteGitProvider,number:number,sessionId:string,head:string)=>Promise<void>;
}
/** The projects as this service needs them, from the database and the two project services. */
export function remoteGitProjects(db:Database,projects:{settings():{enabled:boolean}},workspaces:{resolveWeb(input:unknown):Promise<WorkspaceResolution>;connectGit?(id:string,previousDir:string,previousSource:string|null,input:{cwd:string;source:string;repo:string}):Promise<void>}):RemoteGitProjects{
 return {
  list:async()=>(await db.sql`SELECT id,name,work_dir,state,session_id,git_source_id,updated_at FROM projects ORDER BY created_at,rowid`).map(row=>({id:String(row.id),name:String(row.name),workDir:String(row.work_dir),state:String(row.state),sessionId:String(row.session_id),sourceId:typeof row.git_source_id==='string'?row.git_source_id:null,updatedAt:String(row.updated_at)})),
  enabled:()=>{if(!projects.settings().enabled)throw new AppError('projects_disabled','프로젝트 기능이 꺼져 있습니다.',409);},
  open:(name,cwd)=>workspaces.resolveWeb({name,cwd}),
  connect:workspaces.connectGit?(row,input)=>workspaces.connectGit!(row.id,row.workDir,row.sourceId??null,input):undefined,
 };
}
/** A source git reaches; `Source` adds the host's API, which needs a token. */
interface Reach {view:GitSourceView;relay:RelaySource;provider:RemoteGitProvider}
interface Source extends Reach {client:RemoteGitClient}
interface Job {view:RemoteGitClone;abort:AbortController;done:Promise<void>;finished:number}
interface GitOut {code:number;stdout:string;stderr:string;events:readonly RelayEvent[]}
type Origin={top:string;hostname:string;port:number|null;transport:'http'|'ssh';path:string}|{top:string;path:null};

const limits={cloneMs:30*60_000,pushMs:5*60_000,readMs:5000,refsMs:60_000,refsPage:200,refsBytes:8*1024*1024,statusBytes:8*1024*1024,running:3,keptJobs:20,keptJobMs:60*60_000,scanPages:10,listTarget:20,openedMs:10_000} as const;
const words={github:'PR',gitlab:'MR'} as const;
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};
const plainPath=(path:string)=>path.replace(/^\/+|\/+$/g,'').replace(/\.git$/i,'');
const keyOf=(host:string,repository:string)=>host.toLowerCase()+'/'+plainPath(repository).toLowerCase();
const lines=(text:string)=>text.split('\n').filter(Boolean);
/** `git clone --progress` as a phase and a percentage; null for any other line. */
export function cloneProgress(line:string):{phase:'receive'|'files';percent:number}|null{
 const match=/^(Receiving objects|Resolving deltas|Updating files):\s+(\d{1,3})%/.exec(line.trim());
 return match?{phase:match[1]==='Receiving objects'?'receive':'files',percent:Math.min(100,Number(match[2]))}:null;
}
/** The one push there is: a commit to a branch, as a plain update the host may refuse. */
export function plainPushArgs(url:string,sha:string,branch:string):string[]{
 if(!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)||!/^https?:\/\/\S+$/.test(url))throw new Error('push needs a commit id and a plain address');
 return ['push','--no-verify','--porcelain',url,sha+':refs/heads/'+RemoteGitBranch.parse(branch)];
}

export class RemoteGitWorkspaces{
 private readonly jobs=new Map<string,Job>();
 private readonly sending=new Set<string>();
 private openedCache:{at:number;value:Promise<Map<string,RemoteGitProjectRow>>}|null=null;
 private closed=false;
 constructor(private readonly options:RemoteGitWorkspaceOptions){}
 private get reposRoot(){return join(this.options.workspaceRoot,'repos');}
 private async audit(type:string,payload:Record<string,unknown>){await this.options.audit?.(type,payload).catch(()=>undefined);}

 /** Once, before the first request: removes what a Control that is gone left half done (its pid may be this one's in a container). */
 async start():Promise<this>{
  for(const [root,pattern] of [[this.reposRoot,/^\.partial-(\d+)-/],[this.options.scratchRoot,/^remote-git-(\d+)-/]] as const)for(const name of await readdir(root).catch(()=>[])){
   const pid=Number(pattern.exec(name)?.[1]);
   if(pid&&(pid===process.pid||!alive(pid)))await rm(join(root,name),{recursive:true,force:true}).catch(()=>undefined);
  }
  return this;
 }
 async close(){
  this.closed=true;
  const running=[...this.jobs.values()].filter(job=>job.view.state==='running');
  for(const job of running)job.abort.abort();
  await Promise.all(running.map(job=>job.done));
 }

 // ---- sources and the host's API ----
 private provider(view:GitSourceView):RemoteGitProvider|null{const api=gitSourceKindInfo[view.kind].api;return api==='github'||api==='gitlab'?api:null;}
 private problem(view:GitSourceView):string|null{return view.usable?null:view.problem??'지금 쓸 수 없습니다';}
 /** Whether the host's API answers for it: lists and PR/MRs. */
 private listable(view:GitSourceView){return view.method==='token'&&!!view.apiUrl;}
 async sources(targetProjectId?:string):Promise<RemoteGitSources>{
  const {items}=await this.options.sources.list();
  const recent:NonNullable<RemoteGitSources['recent']>=[],seen=new Set<string>();
  if(!targetProjectId){
   const rows=(await this.options.projects.list()).filter(row=>row.state!=='archived').sort((a,b)=>(b.updatedAt??'').localeCompare(a.updatedAt??'')).slice(0,20);
   const origins=await Promise.all(rows.map(row=>this.originOf(row.workDir).catch(()=>null)));
   for(const [index,row] of rows.entries()){
    const origin=origins[index];if(!origin?.path||!RemoteGitRepoPath.safeParse(origin.path).success)continue;
    const path=origin.path,usable=items.filter(view=>this.provider(view)&&!this.problem(view)&&this.matches(view.host,origin)&&gitPathAllowed(view.scopes,path));
    const source=row.sourceId?usable.find(view=>view.id===row.sourceId):usable[0];
    if(!source)continue;
    const key=keyOf(source.host,path);if(seen.has(key))continue;
    seen.add(key);recent.push({source:source.id,repository:path,project:this.ref(row)});if(recent.length===5)break;
   }
  }
  return {sources:items.flatMap(view=>{const provider=this.provider(view);if(!provider)return [];
    const problem=this.problem(view);
    return [{id:view.id,name:view.name,host:view.host,provider,access:this.listable(view)?'list' as const:'address' as const,scopes:view.scopes,problem,
     fix:problem===null?null:view.method==='token'?'login' as const:gitHostKeyTrouble(view)?'host-key' as const:'settings' as const}];}),
   recent,running:[...this.jobs.values()].find(job=>job.view.state==='running'&&job.view.targetProjectId===targetProjectId)?.view??null};
 }
 private async reach(id:string):Promise<Reach>{
  const view=(await this.options.sources.usable()).find(item=>item.id===id),relay=this.options.sources.relaySources().find(item=>item.id===id);
  if(!view||!relay)throw fail('source_not_found','등록되어 쓸 수 있는 Git 소스가 없습니다: '+id,404);
  const provider=this.provider(view);
  if(!provider)throw fail('source_unsupported','GitHub·GitLab 소스만 쓸 수 있습니다.',422);
  return {view,relay,provider};
 }
 private async source(id:string):Promise<Source>{
  const {view,relay,provider}=await this.reach(id);
  if(!this.listable(view))throw fail('source_unsupported','SSH 키로는 저장소 목록을 볼 수 없습니다. 저장소 주소를 직접 넣거나 GitHub·GitLab에 로그인하세요.',422);
  let token:string;
  // The reason may quote a secret reference: it is not repeated.
  try{const held=await relay.credential();if(held.kind!=='token')throw new Error('kind');token=held.token;}
  catch{throw fail('auth_failed','Git 소스의 토큰을 읽지 못했습니다. 설정 › 실행 › Git 소스에서 확인하세요.',502);}
  return {view,relay,provider,client:remoteGitClient({provider,apiBase:view.apiUrl!.replace(/\/+$/,''),token,caBundle:view.caBundle,http:this.options.sources.http})};
 }
 private allowed(source:Reach,repository:string){
  if(!gitPathAllowed(source.view.scopes,repository))throw fail('repository_not_allowed','이 Git 소스에 허용하지 않은 저장소입니다: '+repository,403);
 }
 /** Reads the host's pages until there is a screenful: what is outside the scopes or does not match leaves gaps. */
 private async scan<T>(first:number,read:(page:number)=>Promise<ProviderPage<T>>):Promise<ProviderPage<T>>{
  const items:T[]=[];let next:number|null=first;
  for(let count=0;next!==null&&count<limits.scanPages&&items.length<limits.listTarget;count++){const got:ProviderPage<T>=await read(next);items.push(...got.items);next=got.nextPage;}
  return {items,nextPage:next};
 }
 async repositories(value:unknown):Promise<RemoteGitRepositoryList>{
  const {source:id,query,page=1}=RemoteGitRepositoryQuery.parse(value),source=await this.source(id);
  const inside=(path:string)=>RemoteGitRepoPath.safeParse(path).success&&gitPathAllowed(source.view.scopes,path);
  const [found,opened]=await Promise.all([this.scan(page,async at=>{const got=await source.client.repositories(query||undefined,at);return {...got,items:got.items.filter(item=>inside(item.path))};}),this.opened()]);
  // A full path names one repository, also a public one the account is no member of.
  if(page===1&&query&&inside(query)&&!found.items.some(item=>item.path.toLowerCase()===query.toLowerCase())){
   const named=await source.client.repository(query);
   if(named&&inside(named.path))found.items.unshift(named);
  }
  return {nextPage:found.nextPage,items:found.items.map(item=>{
   const project=opened.get(keyOf(source.view.host,item.path));
   return {path:item.path,defaultBranch:item.defaultBranch,private:item.private,archived:item.archived,project:project?this.ref(project):null};})};
 }
 async branches(value:unknown):Promise<RemoteGitBranchList>{
  const {source:id,repository,query,page=1}=RemoteGitBranchQuery.parse(value),reach=await this.reach(id);
  this.allowed(reach,repository);
  if(reach.view.method==='ssh')return this.refs(reach,repository,query,page);
  const source=await this.source(id),repo=await source.client.repository(repository);
  if(!repo)throw noRepository(repository);
  const found=await this.scan(page,at=>source.client.branches(repository,query||undefined,at)),main=repo.defaultBranch;
  // The default branch leads the first page, wherever the host lists it.
  if(page===1&&!query&&main){
   const listed=found.items.find(item=>item.name===main)??await source.client.branch(repository,main);
   if(listed)found.items=[listed,...found.items.filter(item=>item!==listed)];
  }
  return {defaultBranch:main,nextPage:found.nextPage,
   items:found.items.filter(item=>RemoteGitBranch.safeParse(item.name).success).map(item=>({name:item.name,protected:item.protected||gitBranchProtected(source.view.protectedBranches,item.name)}))};
 }
 /** The branches of a repository an SSH key reaches, as git itself lists them. */
 private async refs(source:Reach,repository:string,query:string|undefined,page:number):Promise<RemoteGitBranchList>{
  const out=await this.scratch(dir=>this.relayed(source,dir,dir,['ls-remote','--symref','--',this.address(source,repository),'HEAD','refs/heads/*'],{timeoutMs:limits.refsMs,maxBytes:limits.refsBytes}));
  if(out.code!==0)throw this.failure(out,'브랜치를 읽지 못했습니다',source);
  const said=lines(out.stdout),main=said.map(line=>/^ref: refs\/heads\/(.+)\tHEAD$/.exec(line)?.[1]).find(Boolean)??null,want=query?.toLowerCase();
  const names=said.flatMap(line=>/^[0-9a-f]{40,64}\trefs\/heads\/(.+)$/.exec(line)?.[1]??[]).filter(name=>RemoteGitBranch.safeParse(name).success&&(!want||name.toLowerCase().includes(want)));
  const ordered=[...names.filter(name=>name===main),...names.filter(name=>name!==main)],from=(page-1)*limits.refsPage;
  return {defaultBranch:main,nextPage:ordered.length>from+limits.refsPage?page+1:null,
   items:ordered.slice(from,from+limits.refsPage).map(name=>({name,protected:gitBranchProtected(source.view.protectedBranches,name)}))};
 }

 // ---- git ----
 /** What git is given for a repository, and what the clone keeps as its origin. */
 private address({view,relay}:Reach,repository:string){
  const ssh=view.method==='ssh'?relay.ssh:null;
  return (ssh?'ssh://'+ssh.user+'@'+ssh.hostname+(ssh.port===22?'':':'+ssh.port):view.host)+'/'+repository+'.git';
 }
 /** A read of a checkout, with nothing its configuration names being run. */
 private async read(cwd:string,args:readonly string[],flags:readonly string[]=[]){return runGit([...gitGuardFlags,...flags,...args],{cwd,timeoutMs:limits.readMs,maxBytes:limits.statusBytes});}
 private async line(cwd:string,args:readonly string[]):Promise<string|null>{const out=await this.read(cwd,args);return out.code===0?out.stdout.trim()||null:null;}
 private head(cwd:string){return this.line(cwd,['symbolic-ref','--short','-q','HEAD']);}
 /** Where the checkout at `dir` was cloned from; null when `dir` is not the top of a repository. */
 private async originOf(dir:string):Promise<Origin|null>{
  const top=await realpath(resolve(dir)).catch(()=>null);
  if(!top||!await exists(join(top,'.git')))return null;
  const said=await this.line(top,['rev-parse','--show-toplevel']);
  if(!said||await realpath(said).catch(()=>null)!==top)return null;
  const url=await this.line(top,['config','--local','--get','remote.origin.url']),remote=url?parseGitRemote(url):null;
  return remote?{top,hostname:remote.hostname,port:remote.port,transport:remote.transport,path:plainPath(remote.path)}:{top,path:null};
 }
 private matches(host:string,origin:Extract<Origin,{path:string}>){
  const url=new URL(host);
  // An ssh address names the same repository; its port is the ssh server's and says nothing.
  return url.hostname.toLowerCase()===origin.hostname&&(origin.transport==='ssh'||(url.port?Number(url.port):null)===origin.port);
 }
 /** git through the relay, for one source, in a process group of its own so that a cancel ends its helpers too. */
 private async relayed(source:Reach,cwd:string,home:string,args:readonly string[],options:{timeoutMs:number;maxBytes?:number;signal?:AbortSignal;onLine?:(line:string)=>void}):Promise<GitOut>{
  const session=await this.options.sources.session({label:'project repository',remote:false,role:'owner',source:source.view.id});
  const sources=session?.sources.filter(item=>item.id===source.view.id)??[];
  if(!session||!sources.length){session?.revoke();throw fail('source_not_found','Git 소스를 지금 쓸 수 없습니다: '+source.view.name,404);}
  const httpBase='http://127.0.0.1:'+session.httpPort;
  try{
   const env={PATH:process.env.PATH??'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',HOME:home,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LANG:'C',LC_ALL:'C',
    ...relayEnvironment({httpBase,sshPort:session.sshPort,cap:session.cap,sources})};
   options.signal?.throwIfAborted();
   const out=await new Promise<{code:number;stdout:string;stderr:string}>(done=>{
    const child=spawn('git',['-c','core.hooksPath=/dev/null','-c','advice.detachedHead=false',...args],{cwd,env,stdio:['ignore','pipe','pipe'],detached:true});
    let stdout='',stderr='',rest='',late:NodeJS.Timeout|undefined,left:NodeJS.Timeout|undefined;
    const kill=(signal:NodeJS.Signals)=>{try{if(child.pid)process.kill(-child.pid,signal);}catch{/* already gone */}};
    const stop=()=>{kill('SIGTERM');late??=setTimeout(()=>kill('SIGKILL'),3000);};
    const timer=setTimeout(()=>{stderr+='\ntimed out\n';stop();},options.timeoutMs);
    options.signal?.addEventListener('abort',stop,{once:true});
    child.stdout.on('data',(chunk:Buffer)=>{if(stdout.length<(options.maxBytes??200_000))stdout+=chunk.toString();});
    child.stderr.on('data',(chunk:Buffer)=>{
     const text=chunk.toString();stderr=(stderr+text).slice(-20_000);
     const parts=(rest+text).split(/[\r\n]/);rest=parts.pop()!.slice(-500);
     for(const part of parts)options.onLine?.(part);
    });
    // git that gave up early leaves its ssh wrapper waiting for the host: what is still in the group a second later is ended.
    child.once('exit',()=>{left=setTimeout(()=>kill('SIGKILL'),1000);});
    const settle=(code:number)=>{clearTimeout(left);clearTimeout(timer);clearTimeout(late);options.signal?.removeEventListener('abort',stop);done({code,stdout,stderr});};
    child.once('error',error=>{stderr+='\n'+error.message;settle(1);});child.once('close',code=>settle(code??1));
   });
   return {code:out.code,stdout:maskRelay(out.stdout,session,httpBase),stderr:maskRelay(out.stderr,session,httpBase),events:[...session.events]};
  }finally{session.revoke();}
 }
 /** Why git failed at the host, in words. The relay's own reason first: it saw the answer. */
 private failure(out:GitOut,what:string,source:Reach):AppError{
  const said=out.stderr+'\n'+out.stdout,last=(out.stderr.split(/[\r\n]/).map(line=>line.trim()).filter(line=>line&&!/^(To |hint:|Cloning into|remote:\s*$)/.test(line)).at(-1)??'').slice(0,300);
  const make=(code:RemoteGitErrorCode,why:string,status:number,retry=false)=>fail(code,what+': '+why,status,retry);
  const denied=out.events.find(event=>event.outcome==='denied')?.reason,failed=out.events.find(event=>event.outcome==='failed')?.reason??'';
  if(denied)return /보호 브랜치/.test(denied)?make('target_protected',denied,409):/허용 범위/.test(denied)?make('repository_not_allowed',denied,403):make('permission_denied',denied,403);
  const ssh=source.view.method==='ssh'&&!!failed;
  if(ssh&&!/Remote branch .* not found/i.test(said)){
   if(failed===hostKeyReason)return make('auth_failed',failed+'. 설정 › 실행 › Git 소스에서 호스트 키를 다시 확인하세요.',502);
   if(/permission denied|too many authentication failures/i.test(failed))return make('auth_failed','호스트가 이 SSH 키를 받지 않았습니다. 계정에 공개 키를 등록했는지 설정 › 실행 › Git 소스에서 확인하세요.',502);
   if(/not found|not be found|does not exist|not appear to be a git repository|access denied/i.test(failed))return make('repository_not_found','저장소가 없거나 이 SSH 키로는 볼 수 없습니다.',404);
   if(/could not resolve|timed out|refused|reset|unreachable|no route|connection closed/i.test(failed))return make('network_error',failed,503,true);
  }
  if(/인증/.test(failed))return make('auth_failed',failed+'. 설정 › 실행 › Git 소스에서 만료와 권한을 확인하세요.',502);
  if(/연결 실패|CA 파일/.test(failed))return make('network_error',failed,503,true);
  if(/protected branch|GH006|GH013|pre-receive hook declined|not allowed to push/i.test(said))return make('target_protected','호스트가 보호 규칙으로 거부했습니다. '+last,409);
  if(/non-fast-forward|fetch first|stale info/.test(said))return make('branch_diverged','호스트의 브랜치에 이 컴퓨터에 없는 커밋이 있습니다. 먼저 받아서 합치세요. 강제로 덮어쓰지 않습니다.',409);
  if(/\[remote rejected\]/.test(said))return make('permission_denied','호스트가 받지 않았습니다. '+last,403);
  if(/Remote branch .* not found|couldn't find remote ref/i.test(said))return make('branch_not_found','호스트에 그 브랜치가 없습니다.',404);
  if(/returned error: 404|repository .* not found/i.test(said))return make('repository_not_found','저장소가 없거나 볼 수 없습니다.',404);
  if(/timed out|early EOF|hung up|unable to access|returned error: 5|RPC failed/i.test(said))return make('network_error','연결이 끊겼습니다. '+last,503,true);
  return make('git_failed',(ssh?failed:last)||'알 수 없는 오류',502);
 }
 /** An empty private folder for one git command: its HOME, and where a push runs from. */
 private async scratch<T>(work:(dir:string)=>Promise<T>):Promise<T>{
  await mkdir(this.options.scratchRoot,{recursive:true,mode:0o700});
  const dir=await mkdtemp(join(this.options.scratchRoot,'remote-git-'+process.pid+'-'));
  try{return await work(dir);}finally{await rm(dir,{recursive:true,force:true,maxRetries:3});}
 }

 // ---- projects that already have a repository ----
 private ref(row:Pick<RemoteGitProjectRow,'id'|'name'|'sessionId'>):RemoteGitProjectRef{return {id:row.id,name:row.name,orchestratorSessionId:row.sessionId};}
 /** Projects (not archived) by the repository their folder was cloned from, however it got there. */
 private opened():Promise<Map<string,RemoteGitProjectRow>>{
  const now=Date.now();
  if(this.openedCache&&now-this.openedCache.at<limits.openedMs)return this.openedCache.value;
  const value=(async()=>{
   const found=new Map<string,RemoteGitProjectRow>(),rows=(await this.options.projects.list()).filter(row=>row.state!=='archived');
   const hosts=[...new Set((await this.options.sources.list()).items.map(item=>item.host))];
   for(let at=0;at<rows.length;at+=8){
    // Read together, kept in order: the oldest project of a repository is the one that is opened.
    const origins=await Promise.all(rows.slice(at,at+8).map(async row=>({row,origin:await this.originOf(row.workDir).catch(()=>null)})));
    for(const {row,origin} of origins)if(origin&&origin.path!==null)for(const host of hosts)if(this.matches(host,origin)){const key=keyOf(host,origin.path);if(!found.has(key))found.set(key,row);}
   }
   return found;
  })();
  const entry={at:now,value};this.openedCache=entry;
  value.catch(()=>{if(this.openedCache===entry)this.openedCache=null;});
  return value;
 }

 // ---- cloning ----
 private job(id:string):Job{const job=this.jobs.get(id);if(!job)throw fail('clone_not_found','받기 작업이 없습니다. 다시 시작하세요.',404);return job;}
 clone(id:string):RemoteGitClone{return this.job(id).view;}
 async startClone(value:unknown):Promise<RemoteGitClone>{
  const input=RemoteGitCloneStart.parse(value);
  if(this.closed)throw fail('clone_busy','AgentOS가 다시 시작하는 중입니다.',503,true);
  this.options.projects.enabled();
  const target=input.targetProjectId?await this.projectRow(input.targetProjectId):null;
  if(target)await this.checkAttachment(target,input.confirmKeepFolder);
  const reach=await this.reach(input.source),source=reach.view.method==='ssh'?reach:await this.source(input.source);
  this.allowed(source,input.repository);
  for(const [id,job] of this.jobs)if(job.finished&&(Date.now()-job.finished>limits.keptJobMs||this.jobs.size>=limits.keptJobs))this.jobs.delete(id);
  const running=[...this.jobs.values()].filter(job=>job.view.state==='running');
  // The same repository twice (two windows, a second click) is one clone.
  const same=running.find(job=>job.view.targetProjectId===input.targetProjectId&&job.view.source===input.source&&job.view.repository.toLowerCase()===input.repository.toLowerCase()&&(!target||job.view.branch===input.branch));
  if(same)return same.view;
  if(target&&running.some(job=>job.view.targetProjectId===target.id))throw fail('clone_busy','이 프로젝트의 저장소를 이미 변경 중입니다.',409,true);
  if(running.length>=limits.running)throw fail('clone_busy','저장소는 '+limits.running+'개까지 함께 받습니다. 하나가 끝난 뒤 다시 시도하세요.',409,true);
  const job:Job={abort:new AbortController(),finished:0,done:Promise.resolve(),
   view:{id:randomUUID(),source:input.source,repository:input.repository,branch:input.branch,full:input.full===true,state:'running',phase:'check',percent:null,error:null,project:null,opened:null,currentBranch:null,startedAt:new Date().toISOString(),targetProjectId:input.targetProjectId}};
  this.jobs.set(job.view.id,job);
  job.done=this.finish(job,target?this.attach(job,source,target,input.confirmKeepFolder):this.runClone(job,source,input.name));
  return job.view;
 }
 private async finish(job:Job,work:Promise<void>){
  let state:RemoteGitClone['state']='done';
  try{await work;}
  catch(error){
   state=job.abort.signal.aborted?'cancelled':'failed';
   if(state==='failed')job.view.error=error instanceof AppError?{code:error.code,message:error.message}:{code:'git_failed',message:'저장소를 받지 못했습니다.'};
  }
  this.openedCache=null;job.finished=Date.now();job.view.state=state;
  const {id,source,repository,branch,full,opened,project,error,targetProjectId}=job.view;
  await this.audit('remote_git.clone',{id,source,repository,branch,full,state,opened,projectId:project?.id??targetProjectId??null,error:error?.code??null});
 }
 /** Ends a clone and waits until what it had received is gone. One whose project is being made is finished instead. */
 async cancelClone(id:string):Promise<RemoteGitClone>{
  const job=this.job(id);
  if(job.view.state==='running'&&job.view.phase!=='link')job.abort.abort();
  await job.done;return job.view;
 }
 private async keepBranch(view:RemoteGitClone,dir:string){const now=await this.head(dir);if(now!==view.branch)view.currentBranch=now;}
 private async checkAttachment(row:RemoteGitProjectRow,confirmed?:true){
  if(!this.options.projects.connect||row.state==='archived')throw fail('project_unusable','이 프로젝트의 저장소를 변경할 수 없습니다.',409);
  const origin=await this.originOf(row.workDir);
  if(!origin&&!confirmed){
   const entries=await readdir(row.workDir).catch(()=>null);
   if(!entries||entries.length)throw new AppError('project_git_confirm_folder','기존 작업 폴더를 그대로 둔 채 별도 저장소를 받을지 확인해 주세요.',409);
  }
  return origin;
 }
 private async cloneRoot(){
  await mkdir(this.reposRoot,{recursive:true});
  const root=await realpath(this.reposRoot);
  if(!pathInside(await realpath(this.options.workspaceRoot),root))throw fail('folder_taken','작업 폴더의 repos 폴더가 다른 곳을 가리킵니다: '+root,409);
  return root;
 }
 private async receive(job:Job,source:Reach,root:string,holding:string){
  const {view}=job,{signal}=job.abort;
  signal.throwIfAborted();view.phase='receive';
  const out=await this.scratch(home=>this.relayed(source,root,home,['clone','--progress','--no-recurse-submodules','--single-branch','--branch',view.branch,...view.full?[]:['--depth','1'],'--',this.address(source,view.repository),holding],
   {timeoutMs:this.options.cloneTimeoutMs??limits.cloneMs,signal,onLine:line=>{const step=cloneProgress(line);if(step){view.phase=step.phase;view.percent=step.percent;}}}));
  signal.throwIfAborted();
  if(out.code!==0)throw this.failure(out,'저장소를 받지 못했습니다',source);
 }
 private async attach(job:Job,source:Reach,row:RemoteGitProjectRow,confirmed?:true){
  const {view}=job,{signal}=job.abort,host=source.view.host;
  const origin=await this.checkAttachment(row,confirmed);
  // Picking another account for the same transport/repository doesn't change origin, HEAD or any files.
  const reuse=origin?.path&&this.matches(host,origin)&&origin.path===view.repository&&origin.transport===(source.view.method==='ssh'?'ssh':'http')
   &&source.view.method!=='ssh';
  let allocation:string|undefined;
  try{
   let cwd:string;
   if(reuse){cwd=origin.top;await this.keepBranch(view,cwd);}
   else{
    const root=await this.cloneRoot();
    // Allocate a unique parent; no existing checkout (even another project's copy of this repo) is a clone destination.
    allocation=await mkdtemp(join(root,'project-'));
    cwd=join(allocation,view.repository.split('/').at(-1)!);
    await this.receive(job,source,root,cwd);
   }
   await this.checkAttachment(row,confirmed);
   signal.throwIfAborted();view.phase='link';view.percent=null;
   await this.options.projects.connect!(row,{cwd,source:source.view.id,repo:host+'/'+view.repository});
   view.project=this.ref(row);view.opened='existing';allocation=undefined;
  }finally{
   if(allocation)await rm(allocation,{recursive:true,force:true,maxRetries:3});
  }
 }
 private async runClone(job:Job,source:Reach,name:string|undefined):Promise<void>{
  const {view}=job,{signal}=job.abort,host=source.view.host;
  this.openedCache=null;
  const known=(await this.opened()).get(keyOf(host,view.repository));
  signal.throwIfAborted();
  if(known){view.phase='link';view.opened='existing';view.project=this.ref(known);await this.keepBranch(view,known.workDir);return;}
  const root=await this.cloneRoot();
  const target=join(root,new URL(host).host.replace(/[^A-Za-z0-9.-]/g,'_'),...view.repository.split('/'));
  let fresh=false;
  if(await exists(target)){
   const origin=await this.originOf(target);
   if(!origin||origin.path===null||!this.matches(host,origin)||keyOf(host,origin.path)!==keyOf(host,view.repository))throw fail('folder_taken','이 자리에 다른 폴더가 있습니다. 옮긴 뒤 다시 시도하세요: '+target,409);
   signal.throwIfAborted();view.phase='link';
   await this.keepBranch(view,target);
  }else{
   const holding=join(root,'.partial-'+process.pid+'-'+view.id);
   try{
    await this.receive(job,source,root,holding);
    await mkdir(dirname(target),{recursive:true});
    if(!pathInside(root,await realpath(dirname(target)))||await exists(target))throw fail('folder_taken','이 자리에 다른 폴더가 생겼습니다: '+target,409);
    signal.throwIfAborted();view.phase='link';view.percent=null;
    await rename(holding,target);fresh=true;
   }finally{await rm(holding,{recursive:true,force:true,maxRetries:3});}
  }
  try{
   const result=await this.options.projects.open(name??view.repository.split('/').at(-1)!.slice(0,80),target);
   if(result.state==='ambiguous')throw fail('project_unusable','이 폴더를 쓰는 프로젝트가 여러 개 있습니다: '+target,409);
   if(result.state!=='bound')throw fail('project_unusable','이 폴더로 프로젝트를 만들 수 없습니다: '+target,409);
   const {project}=result;
   if(project.state==='archived')throw fail('project_unusable','보관한 프로젝트 "'+project.name+'"의 저장소입니다. 프로젝트 앱에서 다시 시작하세요.',409);
   view.project={id:project.id,name:project.name,orchestratorSessionId:project.orchestratorSessionId};view.opened=result.created?'new':'existing';
  }catch(error){
   // Only the folder this very call just received; one that was there stays.
   if(fresh)await rm(target,{recursive:true,force:true,maxRetries:3});
   throw error;
  }
 }

 // ---- a project's branch ----
 private async projectRow(id:string):Promise<RemoteGitProjectRow>{
  const row=(await this.options.projects.list()).find(item=>item.id===id);
  if(!row)throw new AppError('not_found','프로젝트를 찾을 수 없습니다.',404);
  return row;
 }
 /** The registered source a checkout belongs to: one whose scopes name the repository before one open to everything. */
 private async remoteOf(origin:Origin|null,sourceId?:string|null):Promise<{view:GitSourceView;repository:string}|null>{
  if(!origin||origin.path===null||!RemoteGitRepoPath.safeParse(origin.path).success)return null;
  const views=(await this.options.sources.usable()).filter(view=>this.provider(view)&&this.matches(view.host,origin)&&gitPathAllowed(view.scopes,origin.path));
  const candidates=views.filter(item=>this.listable(item));
  const view=sourceId?views.find(item=>item.id===sourceId):candidates.find(item=>item.scopes.length)??candidates[0];
  return view?{view,repository:origin.path}:null;
 }
 private async changed(top:string):Promise<{branch:string|null;changed:number|null}>{
  const filters=filterOffFlags((await this.read(top,['config','--name-only','--get-regexp','^filter\\.'])).stdout);
  const out=await this.read(top,['status','--porcelain=v2','--branch','--untracked-files=all','--ignore-submodules=all'],filters);
  if(out.code!==0)return {branch:await this.head(top),changed:null};
  const status=parseStatus(out.stdout);return {branch:status.head,changed:status.dirty+status.untracked};
 }
 /** What the project's folder looks like now. Reads this computer only. */
 async project(id:string):Promise<RemoteGitProject>{
  const row=await this.projectRow(id),origin=await this.originOf(row.workDir);
  const details={workDir:row.workDir,connection:null as RemoteGitProject['connection']};
  if(!origin)return {...details,git:null};
  const [{branch,changed},heads,remote]=await Promise.all([this.changed(origin.top),this.read(origin.top,['for-each-ref','--sort=-committerdate','--count=200','--format=%(refname:lstrip=2)','refs/heads']),this.remoteOf(origin,row.sourceId)]);
  if(origin.path!==null)details.connection={source:row.sourceId??remote?.view.id??null,sourceName:remote?.view.name,host:remote?.view.host??origin.hostname,repository:origin.path};
  const sendable=remote&&this.listable(remote.view)?remote:null;
  const rules=remote?.view.protectedBranches??[],names=lines(heads.stdout).filter(name=>RemoteGitBranch.safeParse(name).success&&!gitBranchProtected(rules,name));
  return {...details,git:{branch,changed,protected:branch!==null&&gitBranchProtected(rules,branch),
   branches:sendable?[...names.filter(name=>name===branch),...names.filter(name=>name!==branch)].slice(0,100):[],
   remote:sendable?{source:sendable.view.id,host:sendable.view.host,provider:this.provider(sendable.view)!,repository:sendable.repository}:null}};
 }
 private guarded(branch:string){return fail('target_protected','보호 브랜치는 올리지 않습니다: '+branch+'. 작업 브랜치를 만들어 커밋한 뒤 다시 시도하세요.',409);}
 /** The checkout, the source and the branch's commit, once nothing known here or at the host rules a request out. */
 private async sendable(id:string,branch:string){
  const row=await this.projectRow(id);
  if(row.state==='archived')throw fail('project_unusable','보관한 프로젝트입니다.',409);
  const origin=await this.originOf(row.workDir),remote=await this.remoteOf(origin,row.sourceId);
  if(!origin||!remote||!this.listable(remote.view))throw fail('not_a_remote_project','등록한 GitHub·GitLab 저장소를 받은 프로젝트가 아닙니다.',409);
  const {view,repository}=remote,{top}=origin;
  if(gitBranchProtected(view.protectedBranches,branch))throw this.guarded(branch);
  const head=await this.line(top,['rev-parse','--verify','--quiet','refs/heads/'+branch+'^{commit}']);
  if(!head)throw fail('branch_not_found','이 컴퓨터에 그 브랜치가 없습니다: '+branch,404);
  const source=await this.source(view.id),repo=await source.client.repository(repository);
  if(!repo)throw noRepository(repository);
  if(repo.archived)throw fail('repository_archived','호스트에서 보관된 저장소라 '+words[source.provider]+'을 만들 수 없습니다.',409);
  const there=await source.client.branch(repository,branch);
  if(repo.defaultBranch===branch||there?.protected)throw this.guarded(branch);
  return {top,source,repository,repo,head,there,sessionId:row.sessionId};
 }
 /** Subjects of the commits `base` does not have, newest first; null when this computer never saw `base`. */
 private async ahead(top:string,base:string,head:string):Promise<string[]|null>{
  const known=await this.line(top,['rev-parse','--verify','--quiet','refs/remotes/origin/'+base+'^{commit}']);
  if(!known)return null;
  const out=await this.read(top,['log','--no-color','--max-count=200','--format=%s',known+'..'+head]);
  return out.code===0?lines(out.stdout):null;
 }
 async draft(id:string,value:unknown):Promise<RemoteGitRequestDraft>{
  const {branch}=RemoteGitRequestDraftQuery.parse(value),{top,source,repository,repo,head}=await this.sendable(id,branch);
  // Work that began on a branch other than the default goes back there: a one-branch clone knows only that one.
  const known=lines((await this.read(top,['for-each-ref','--format=%(refname:lstrip=3)','refs/remotes/origin'])).stdout).filter(name=>name!=='HEAD'&&name!==branch);
  const base=known.length===1?known[0]!:repo.defaultBranch??'';
  const [subjects,{changed},existing]=await Promise.all([this.ahead(top,base,head),this.changed(top),RemoteGitBranch.safeParse(base).success?source.client.findRequest({repository,base,branch}):null]);
  const title=subjects?.[0]??await this.line(top,['log','--no-color','--max-count=1','--format=%s',head])??branch;
  return {provider:source.provider,host:source.view.host,repository,branch,head,base,title:title.slice(0,250),
   body:subjects&&subjects.length>1?subjects.slice(0,30).reverse().map(subject=>'- '+subject).join('\n').slice(0,10_000):'',commits:subjects?.length??null,changed,existing};
 }
 async send(id:string,value:unknown):Promise<RemoteGitRequestResult>{
  const input=RemoteGitRequestCreate.parse(value),{repository,branch,base,head}=input;
  if(this.sending.has(id))throw fail('request_busy','이 프로젝트의 요청을 이미 만들고 있습니다.',409,true);
  this.sending.add(id);
  try{
   const result=await this.sendNow(id,input);
   await this.audit('remote_git.request',{projectId:id,repository,branch,base,head,number:result.number,url:result.url,created:result.created});
   return result;
  }catch(error){
   await this.audit('remote_git.request_failed',{projectId:id,repository,branch,base,head,error:error instanceof AppError?error.code:'failed'});
   throw error;
  }finally{this.sending.delete(id);}
 }
 private async sendNow(id:string,{repository,branch,head,base,title,body}:z.infer<typeof RemoteGitRequestCreate>):Promise<RemoteGitRequestResult>{
  const now=await this.sendable(id,branch),{source,top}=now;
  // What the owner read is what is sent: another commit or another origin since then is shown again first.
  if(now.repository.toLowerCase()!==repository.toLowerCase()||now.head!==head)throw fail('branch_moved','확인하는 사이 브랜치가 바뀌었습니다. 내용을 다시 확인하세요.',409);
  if(base===branch)throw fail('nothing_to_send','보낼 브랜치와 받을 브랜치가 같습니다.',422);
  const target=await source.client.branch(repository,base);
  if(!target)throw fail('branch_not_found','호스트에 받을 브랜치가 없습니다: '+base,404);
  const contained=target.sha!==null&&(target.sha===head||(await this.read(top,['merge-base','--is-ancestor',head,target.sha])).code===0);
  if(contained||(await this.ahead(top,base,head))?.length===0)throw fail('nothing_to_send',base+' 브랜치와 다른 커밋이 없습니다. 바뀐 내용을 먼저 커밋하세요.',409);
  if(now.there?.sha!==head)await this.push(source,top,repository,head,branch);
  const ref={repository,base,branch};
  try{
   const open=await source.client.findRequest(ref);
   if(open)return {...open,created:false};
   try{
    const made=await source.client.createRequest({...ref,title,body});
    // Only creation here proves the origin; an already-open or raced request does not.
    await this.options.requestCreated?.(source.view.host,repository,source.provider,made.number,now.sessionId,head).catch(()=>this.audit('git.remote.origin_save_failed',{projectId:id,number:made.number}));
    return {...made,created:true};
   }
   catch(error){
    // Another window made it between the look and the call.
    const raced=error instanceof AppError&&error.code==='provider_error'?await source.client.findRequest(ref).catch(()=>null):null;
    if(raced)return {...raced,created:false};
    throw error;
   }
  }catch(error){
   if(error instanceof AppError)throw new AppError(error.code,error.message+' 브랜치는 올라갔습니다. 다시 누르면 '+words[source.provider]+'만 만듭니다.',error.status,error.retryable);
   throw error;
  }
 }
 /** Sends one commit from an empty repository that borrows the checkout's objects, so nothing the checkout configures takes part. */
 private async push(source:Source,top:string,repository:string,head:string,branch:string){
  const said=await this.line(top,['rev-parse','--git-common-dir']);
  if(!said)throw fail('git_failed','저장소를 읽지 못했습니다.',409);
  const common=await realpath(isAbsolute(said)?said:join(top,said));
  await this.scratch(async dir=>{
   const bare=join(dir,'push.git');
   const made=await runGit(['init','--quiet','--bare','--template=',...head.length===64?['--object-format=sha256']:[],bare],{cwd:dir,env:{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},timeoutMs:limits.readMs,maxBytes:64*1024});
   if(made.code!==0)throw fail('git_failed','브랜치를 올릴 준비를 하지 못했습니다.',500);
   await mkdir(join(bare,'objects','info'),{recursive:true});
   await writeFile(join(bare,'objects','info','alternates'),join(common,'objects')+'\n');
   // A shallow clone's history ends somewhere: git must know where, or it looks for parents that were never received.
   if(await exists(join(common,'shallow')))await copyFile(join(common,'shallow'),join(bare,'shallow'));
   const out=await this.relayed(source,bare,dir,plainPushArgs(source.view.host+'/'+repository+'.git',head,branch),{timeoutMs:limits.pushMs});
   if(out.code!==0)throw this.failure(out,'브랜치를 올리지 못했습니다',source);
  });
 }
}
