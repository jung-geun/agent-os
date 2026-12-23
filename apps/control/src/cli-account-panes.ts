import {access,constants,lstat,mkdir,realpath} from 'node:fs/promises';
import {homedir,userInfo} from 'node:os';
import {isAbsolute,join,sep} from 'node:path';
import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {HcRunner} from './agent-terminals.ts';
import type {CliAccountRegistry} from './cli-accounts.ts';
import type {PrivateStore} from './config.ts';
import {requestHeaders} from './settings.ts';

/*
 * Task panes of a registered CLI account (docs/post-0147-cli-accounts.md, steps 3 and 4). Login stays outside AgentOS:
 * nothing here starts, attaches to or reads a login terminal, and no credential file is opened (existence and ownership only).
 *
 * The owner (never an agent) does three separate things:
 *   prepare   creates the profile folder AgentOS chose (<profileRoot>/<cli>/<id>, 0700) and says which selector the vendor reads;
 *   activate  records the owner's statement that the login was done there, in a supported auth mode, bound to that folder's identity;
 *   start     opens a new herdr-core terminal running the fixed vendor binary on one instruction and nothing else (`claude -p`,
 *             `codex exec`), with a cleared environment and only that selector. Headless on purpose: the interactive screen of a CLI
 *             whose login ran out opens its own sign-in there, readable by whoever may read the terminal; a headless run only says it is
 *             not logged in and exits (checked with Claude Code 2.1.353 on an empty profile, 2026-12-22; Codex not checked).
 * The started terminal is an ordinary labelled hc terminal (agentos=1, agentos.by=owner), so the existing pane/terminal
 * policy (terminal.agents, confirmation cards, "end only your own") applies unchanged. Whatever is unknown, unsupported,
 * moved or replaced refuses to start; it never falls back to the default profile or to another account.
 *
 * A profile folder is the vendor's state selector, not an OS sandbox: it does not stop a CLI from reading other files.
 */

const activationFile='cli-account-activations.json';
const idRule=z.string().max(48).regex(/^[a-z0-9][a-z0-9-]*$/);
const nameRule=/^[a-z0-9_-]{1,32}$/;
type Cli='claude-code'|'codex';
/** What a profile is selected with, the fixed program, and the only auth mode a task pane may be activated for. */
export const cliAccountLaunchers={
 'claude-code':{selector:'CLAUDE_CONFIG_DIR',program:'claude',auth:'subscription',args:['-p','--']},
 // The owner declared file storage in the registry; the same value is forced on the command line so a keyring or "auto" setting cannot pick another login.
 codex:{selector:'CODEX_HOME',program:'codex',auth:'chatgpt',args:['-c','cli_auth_credentials_store="file"','exec','--']},
} as const satisfies Record<Cli,{selector:string;program:string;auth:string;args:readonly string[]}>;
const activation=z.strictObject({id:idRule,cli:z.enum(['claude-code','codex']),auth:z.enum(['subscription','chatgpt']),dev:z.number().int().nonnegative(),ino:z.number().int().nonnegative(),attestedAt:z.iso.datetime()});
const snapshot=z.strictObject({version:z.literal(1),activations:z.array(activation).max(100)})
 .refine(({activations})=>new Set(activations.map(item=>item.id)).size===activations.length);
type Activation=z.infer<typeof activation>;
const startInput=z.strictObject({prompt:z.string().trim().min(1).max(6000).refine(value=>!value.includes('\0')),cwd:z.string().min(1).max(4096).optional(),name:z.string().regex(nameRule).optional()});
const lastUseFile='cli-account-last-use.json';
const lastUse=z.strictObject({version:z.literal(1),used:z.record(idRule,z.iso.datetime())});
/** What `hc ls` and `hc get` say about a terminal, as far as it is used here. */
const paneList=z.object({terminals:z.array(z.object({address:z.string().regex(/^t[0-9]{1,12}$/),state:z.string().optional()}))});
const pane=z.object({address:z.string().regex(/^t[0-9]{1,12}$/),name:z.string().nullish(),state:z.string(),labels:z.record(z.string(),z.string()).nullish(),exit_code:z.number().int().nullish(),created_ms:z.number().nullish(),finished_ms:z.number().nullish()});
const activateInput=z.strictObject({auth:z.string().max(40)});

export interface CliAccountPaneOptions {
 registry:Pick<CliAccountRegistry,'list'>;
 store:Pick<PrivateStore,'get'|'setAtomic'>;
 /** Folder that holds every profile; AgentOS decides the names under it. */
 profileRoot:string;
 /** herdr-core (AgentTerminals.findHc); null when it is not installed. */
 hc:()=>Promise<HcRunner|null>;
 home?:string;
 /** Where the vendor binaries are looked for, in order. No PATH search and no caller-given path. */
 binDirs?:string[];
 now?:()=>Date;
}

const refuse=(code:string,message:string,status=409)=>new AppError(code,message,status);
/** One word of a command line the owner pastes into a shell. */
const shellWord=(value:string)=>/^[A-Za-z0-9_./-]+$/.test(value)?value:"'"+value.replaceAll("'","'\\''")+"'";
const privateDir=async(path:string)=>{
 const stat=await lstat(path).catch(()=>null);
 if(!stat)throw refuse('cli_account_profile_missing','이 계정의 프로필 폴더가 없습니다. 로그인 안내에서 폴더를 다시 준비하세요.');
 if(stat.isSymbolicLink()||!stat.isDirectory()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw refuse('cli_account_profile_unsafe','프로필 폴더가 링크이거나 소유자 전용(700)이 아닙니다. 안전을 위해 사용하지 않습니다.',403);
 return stat;
};

/** Text an account pane must not be given: the vendor's login and logout flows belong to the owner's own terminal. */
export function cliAccountPaneInputRefusal(text:string):string|null{
 return /(?:^|\n)\s*(?:\/(?:login|logout|setup-token)\b|(?:claude|codex)\s+(?:auth\b|login\b|logout\b|setup-token\b|\/login\b|\/logout\b))/i.test(text)?'로그인·로그아웃은 소유자가 자신의 터미널에서 직접 합니다.':null;
}

export class CliAccountTaskPanes {
 #tail:Promise<unknown>=Promise.resolve();
 constructor(private readonly options:CliAccountPaneOptions){}
 get #home(){return this.options.home??homedir();}
 async #account(input:unknown){
  const parsed=idRule.safeParse(input);
  if(!parsed.success)throw new AppError('invalid_input','CLI 계정 ID가 올바르지 않습니다.',422);
  const found=(await this.options.registry.list()).find(item=>item.id===parsed.data);
  if(!found)throw new AppError('not_found','등록되지 않은 CLI 계정입니다.',404);
  // The registry admits only these two shapes; anything it may learn later is refused here until it is supported on purpose.
  if(!(found.cli==='claude-code'||(found.cli==='codex'&&found.storage==='file')))throw refuse('cli_account_unsupported','이 종류의 CLI 계정은 작업 패널을 지원하지 않습니다.',422);
  return found;
 }
 async #root(create:boolean){
  if(!isAbsolute(this.options.profileRoot))throw refuse('cli_account_profile_unsafe','CLI 계정 프로필 위치가 절대 경로가 아닙니다.',500);
  if(create)await mkdir(this.options.profileRoot,{recursive:true,mode:0o700});
  await privateDir(this.options.profileRoot);
  return realpath(this.options.profileRoot);
 }
 /** The profile folder of an account, checked link by link; never a path from the caller. */
 async #profile(account:{id:string;cli:Cli},create=false){
  const root=await this.#root(create),family=join(root,account.cli),dir=join(family,account.id);
  if(create){await mkdir(family,{mode:0o700}).catch(error=>{if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;});await mkdir(dir,{mode:0o700}).catch(error=>{if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;});}
  await privateDir(family);
  const stat=await privateDir(dir);
  if(await realpath(dir)!==dir)throw refuse('cli_account_profile_unsafe','프로필 폴더가 다른 위치를 가리킵니다. 안전을 위해 사용하지 않습니다.',403);
  return {dir,dev:stat.dev,ino:stat.ino};
 }
 async #activations():Promise<Activation[]>{
  try{
   const raw=await this.options.store.get(activationFile);
   return typeof raw==='undefined'?[]:snapshot.parse(JSON.parse(raw)).activations;
  }catch{throw new AppError('cli_account_activations_unavailable','CLI 계정 사용 설정을 읽지 못했습니다. 안전을 위해 모든 계정의 작업을 막았습니다.',500);}
 }
 #mutate(update:(items:Activation[])=>Activation[]|Promise<Activation[]>){
  const pending=this.#tail.then(async()=>{
   const activations=await update(await this.#activations());
   await this.options.store.setAtomic(activationFile,JSON.stringify({version:1,activations}));
  });
  this.#tail=pending.catch(()=>undefined);
  return pending;
 }
 /** Accounts and whether a task pane may start. No folder is read and no CLI runs. */
 async status(){
  const [accounts,activations]=await Promise.all([this.options.registry.list(),this.#activations()]);
  return accounts.map(item=>{
   const active=activations.find(entry=>entry.id===item.id&&entry.cli===item.cli);
   return {id:item.id,label:item.label,cli:item.cli,active:!!active,attestedAt:active?.attestedAt??null};
  });
 }
 /** When a task pane of each account was last started. Only shown, never decided on: an unreadable file is "no record". */
 async #lastUse():Promise<Record<string,string>>{
  try{const raw=await this.options.store.get(lastUseFile);return typeof raw==='undefined'?{}:lastUse.parse(JSON.parse(raw)).used;}catch{return {};}
 }
 #noteUse(id:string){
  const pending=this.#tail.then(async()=>{
   const known=new Set((await this.options.registry.list()).map(item=>item.id));
   const used=Object.fromEntries(Object.entries({...await this.#lastUse(),[id]:(this.options.now?.()??new Date()).toISOString()}).filter(([key])=>known.has(key)));
   await this.options.store.setAtomic(lastUseFile,JSON.stringify({version:1,used}));
  }).catch(()=>undefined);
  this.#tail=pending;
  return pending;
 }
 /**
  * What would stop a task pane, for the settings screen. Read-only: it looks at file types, owners and modes and runs no vendor CLI.
  * A Claude login cannot be seen this way (macOS may keep it in the keychain), so it is 'unknown', never guessed. No profile path is returned.
  */
 async check(){
  const [accounts,activations,used,hc]=await Promise.all([this.options.registry.list(),this.#activations(),this.#lastUse(),this.options.hc()]);
  const clis=await Promise.all((Object.keys(cliAccountLaunchers) as Cli[]).map(async cli=>{
   const found=await this.#locate(cliAccountLaunchers[cli].program);
   return {cli,state:'file' in found?'ok' as const:found.problem,at:'file' in found?null:found.at};
  }));
  const rows=await Promise.all(accounts.map(async item=>{
   const active=activations.find(entry=>entry.id===item.id&&entry.cli===item.cli);
   const profile=await this.#profile(item).then(found=>active&&(found.dev!==active.dev||found.ino!==active.ino)?'changed' as const:'ready' as const,
    error=>error instanceof AppError&&error.code==='cli_account_profile_missing'?'missing' as const:'unsafe' as const);
   const login=item.cli!=='codex'?'unknown' as const:profile!=='ready'&&profile!=='changed'?'missing' as const:await this.#credentialPresent(item).then(()=>'present' as const,()=>'missing' as const);
   return {id:item.id,label:item.label,cli:item.cli,active:!!active,attestedAt:active?.attestedAt??null,lastUsedAt:used[item.id]??null,profile,login};
  }));
  return {hc:!!hc,clis,accounts:rows};
 }
 /** The task panes started here, newest first, by their labels. No command line (it holds the prompt), no screen and no folder is returned. */
 async tasks(){
  const hc=await this.options.hc();
  if(!hc)return {tasks:[],unread:0};
  const parse=(result:{stdout:string;code:number})=>{
   try{if(result.code===0)return JSON.parse(result.stdout) as unknown;}catch{/* below */}
   throw refuse('service_unavailable','작업 패널 목록을 읽지 못했습니다.',503);
  };
  const listed=paneList.safeParse(parse(await hc(['ls','--json','--all','--label','agentos=1','--label','agentos.by=owner'])));
  if(!listed.success)throw refuse('service_unavailable','작업 패널 목록을 읽지 못했습니다.',503);
  // Everything that still runs, and the last 100 that ended (hc lists the oldest first).
  const live=listed.data.terminals.filter(item=>item.state==='live'),ended=listed.data.terminals.filter(item=>item.state!=='live').slice(-100);
  let unread=0;
  const read=await Promise.all([...live,...ended].map(async({address})=>{
   try{return pane.parse(parse(await hc(['get',address,'--json'])));}catch{unread++;return null;}
  }));
  const iso=(ms:number|null|undefined)=>ms?new Date(ms).toISOString():null;
  const tasks=read.flatMap(item=>{
   const account=item?.labels?.['agentos.account'];
   if(!item||!account||!idRule.safeParse(account).success)return [];
   // Killed or ended by a signal is "stopped"; an exit code other than 0 is the CLI's own failure, which includes a login that ran out.
   const state=item.state==='live'?'running' as const:item.exit_code===0?'done' as const:typeof item.exit_code==='number'?'failed' as const:'stopped' as const;
   return [{address:item.address,name:item.name??null,account,state,exitCode:item.exit_code??null,startedAt:iso(item.created_ms),endedAt:iso(item.finished_ms)}];
  }).sort((a,b)=>String(b.startedAt??'').localeCompare(String(a.startedAt??'')));
  return {tasks,unread};
 }
 /** Creates the folder and tells the owner what to log in with. It runs nothing: `loginCommand` is text for the owner's own terminal. */
 async prepare(id:unknown){
  const account=await this.#account(id),launcher=cliAccountLaunchers[account.cli];
  const {dir}=await this.#profile(account,true).catch(error=>{
   if(!(error instanceof AppError)||error.code!=='cli_account_profile_unsafe')throw error;
   throw refuse(error.code,error.message+' 확인할 위치: '+join(this.options.profileRoot,account.cli,account.id),error.status);
  });
  // Codex: the same file storage the task pane forces, or the login would land in the keychain. Claude: the plan login, never Console billing.
  const login=account.cli==='codex'?[...launcher.args.slice(0,2),'login']:['auth','login','--claudeai'];
  return {id:account.id,cli:account.cli,selector:launcher.selector,profileDir:dir,program:launcher.program,auth:launcher.auth,loginCommand:launcher.selector+'='+shellWord(dir)+' '+[launcher.program,...login].map(shellWord).join(' ')};
 }
 /** The owner's statement that this account is logged in, in the one supported mode, in the folder as it is now. */
 async activate(id:unknown,input:unknown){
  const account=await this.#account(id),parsed=activateInput.safeParse(input);
  if(!parsed.success||parsed.data.auth!==cliAccountLaunchers[account.cli].auth)throw refuse('cli_account_auth_unsupported','이 계정에서 지원하지 않는 인증 방식입니다. 구독 로그인만 사용할 수 있습니다.',422);
  const auth=cliAccountLaunchers[account.cli].auth,{dev,ino}=await this.#profile(account);
  await this.#credentialPresent(account);
  const attestedAt=(this.options.now?.()??new Date()).toISOString();
  await this.#mutate(items=>[...items.filter(item=>item.id!==account.id),{id:account.id,cli:account.cli,auth,dev,ino,attestedAt}]);
  return {id:account.id,cli:account.cli,active:true as const,attestedAt};
 }
 /** Needs no registry entry: a removed account's activation can still be withdrawn. */
 async deactivate(id:unknown){
  const parsed=idRule.safeParse(id);
  if(!parsed.success)throw new AppError('invalid_input','CLI 계정 ID가 올바르지 않습니다.',422);
  await this.#mutate(items=>{
   if(!items.some(item=>item.id===parsed.data))throw new AppError('not_found','사용이 켜져 있지 않은 CLI 계정입니다.',404);
   return items.filter(item=>item.id!==parsed.data);
  });
  return {id:parsed.data,active:false as const};
 }
 /** Codex with file storage keeps its login in auth.json: when it is absent the CLI would start its login flow inside the pane. Presence only; never opened. */
 async #credentialPresent(account:{id:string;cli:Cli}){
  if(account.cli!=='codex')return;
  const {dir}=await this.#profile(account),stat=await lstat(join(dir,'auth.json')).catch(()=>null);
  if(!stat||stat.isSymbolicLink()||!stat.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw refuse('cli_account_reauth_required','이 계정의 로그인 파일이 없거나 소유자 전용이 아닙니다. 내 터미널에서 다시 로그인하세요.');
 }
 /** Where the vendor binary is, or why it cannot run: nothing there, or a file or link that is there and cannot be executed (a dangling link). It runs nothing. */
 async #locate(program:string):Promise<{file:string}|{problem:'missing'|'broken';at:string|null}>{
  let broken:string|null=null;
  for(const dir of this.options.binDirs??[join(this.#home,'.local','bin'),'/opt/homebrew/bin','/usr/local/bin']){
   const file=join(dir,program);
   if(!isAbsolute(file))continue;
   if(await access(file,constants.X_OK).then(()=>true,()=>false))return {file};
   if(!broken&&await lstat(file).then(()=>true,()=>false))broken=file;
  }
  return {problem:broken?'broken':'missing',at:broken&&(broken.startsWith(this.#home+sep)?'~'+broken.slice(this.#home.length):broken)};
 }
 async #binary(program:string){
  const found=await this.#locate(program);
  if('file' in found)return found.file;
  throw refuse('service_unavailable',found.problem==='broken'?program+' CLI를 실행할 수 없습니다: '+found.at+' 링크나 파일이 깨져 있습니다. CLI를 다시 설치하세요.':program+' CLI가 설치되어 있지 않습니다. 설치한 뒤 다시 시도하세요.',503);
 }
 /** The argv of a task pane: a cleared environment, the profile selector and the fixed binary. No shell and no rc file, so no key or token variable is inherited. */
 async plan(id:unknown,prompt:string){
  const account=await this.#account(id),launcher=cliAccountLaunchers[account.cli];
  const active=(await this.#activations()).find(item=>item.id===account.id);
  if(!active||active.cli!==account.cli||active.auth!==launcher.auth)throw refuse('cli_account_inactive','이 계정은 사용이 꺼져 있습니다. 로그인 안내를 마친 뒤 켜세요.');
  const profile=await this.#profile(account);
  if(profile.dev!==active.dev||profile.ino!==active.ino)throw refuse('cli_account_inactive','사용을 켠 뒤 프로필 폴더가 바뀌었습니다. 로그인 안내에서 확인하고 다시 켜세요.');
  await this.#credentialPresent(account);
  const home=this.#home,user=(()=>{try{return userInfo().username;}catch{return '';}})(),binary=await this.#binary(launcher.program);
  const env=['HOME='+home,'PATH='+[join(home,'.local','bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),'TERM=xterm-256color','LANG=en_US.UTF-8',...user?['USER='+user,'LOGNAME='+user]:[],launcher.selector+'='+profile.dir];
  return {account,profileDir:profile.dir,argv:['/usr/bin/env','-i',...env,binary,...launcher.args,prompt]};
 }
 async start(id:unknown,input:unknown={}){
  const spec=startInput.safeParse(input??{});
  if(!spec.success)throw new AppError('invalid_input','작업 지시(최대 6,000자)와 작업 폴더를 확인하세요.',422);
  const refusal=cliAccountPaneInputRefusal(spec.data.prompt);
  if(refusal)throw new AppError('invalid_input',refusal,422);
  const plan=await this.plan(id,spec.data.prompt);
  let cwd:string|undefined;
  if(spec.data.cwd!==undefined){
   if(!isAbsolute(spec.data.cwd))throw new AppError('invalid_input','작업 폴더는 /로 시작하는 절대 경로여야 합니다.',422);
   cwd=await realpath(spec.data.cwd).catch(()=>{throw new AppError('invalid_input','작업 폴더가 없습니다.',422);});
   if(!(await lstat(cwd)).isDirectory())throw new AppError('invalid_input','작업 폴더가 폴더가 아닙니다.',422);
   // Not inside any account's profile: a task works on a project, not on login state.
   const root=await this.#root(false);
   if(cwd===root||cwd.startsWith(root+sep))throw new AppError('forbidden','CLI 계정 프로필 폴더 안에서는 작업할 수 없습니다.',403);
  }
  const hc=await this.options.hc();
  if(!hc)throw new AppError('service_unavailable','herdr-core(hc)가 설치되어 있지 않습니다.',503);
  const result=await hc(['run','--bg','--json','--no-parent','--outlive-parent','--label','agentos=1','--label','agentos.kind=agent','--label','agentos.by=owner','--label','agentos.account='+plan.account.id,
   ...spec.data.name?['--name',spec.data.name]:[],...cwd?['--cwd',cwd]:[],'--',...plan.argv]);
  if(result.code!==0)throw new AppError('service_unavailable','작업 패널을 시작하지 못했습니다.',503);
  let address:unknown;
  try{address=(JSON.parse(result.stdout) as {address?:unknown}).address;}catch{/* below */}
  if(typeof address!=='string')throw new AppError('service_unavailable','hc가 JSON이 아닌 응답을 돌려주었습니다.',502);
  await this.#noteUse(plan.account.id);
  return {address,name:spec.data.name??null,account:plan.account.id,cli:plan.account.cli};
 }
}

type OwnerAuth={ownerPrincipal(headers:Headers):Promise<Principal>;requireOwnerMutation(headers:Headers):Promise<Principal>};
/** Owner-only routes; agent-route-policy.ts lists each of them as 'deny'. */
export const cliAccountPaneRoutes=[['GET','/api/cli-account-panes'],['GET','/api/cli-account-panes/check'],['GET','/api/cli-account-panes/tasks'],['POST','/api/cli-account-panes/:id/prepare'],['POST','/api/cli-account-panes/:id/activate'],['DELETE','/api/cli-account-panes/:id/activation'],['POST','/api/cli-account-panes/:id/start']] as const;
export function registerCliAccountPaneRoutes(app:FastifyInstance,{panes,auth}:{panes:CliAccountTaskPanes;auth:OwnerAuth}){
 const owner=async(request:FastifyRequest,reply:FastifyReply,mutation=false)=>{
  reply.header('cache-control','no-store');
  if(currentAgentAuthority())throw new AppError('forbidden','Owner access required',403);
  const headers=requestHeaders(request);
  const principal=await(mutation?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  requireOwner(principal);
  if(principal.delegated)throw new AppError('forbidden','Owner access required',403);
 };
 const idOf=(request:FastifyRequest)=>(request.params as {id:string}).id;
 app.get('/api/cli-account-panes',async(request,reply)=>{await owner(request,reply);return {accounts:await panes.status()};});
 app.get('/api/cli-account-panes/check',async(request,reply)=>{await owner(request,reply);return panes.check();});
 app.get('/api/cli-account-panes/tasks',async(request,reply)=>{await owner(request,reply);return panes.tasks();});
 app.post('/api/cli-account-panes/:id/prepare',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return panes.prepare(idOf(request));});
 app.post('/api/cli-account-panes/:id/activate',{bodyLimit:1024},async(request,reply)=>{await owner(request,reply,true);return panes.activate(idOf(request),request.body);});
 app.delete('/api/cli-account-panes/:id/activation',async(request,reply)=>{await owner(request,reply,true);return panes.deactivate(idOf(request));});
 app.post('/api/cli-account-panes/:id/start',{bodyLimit:8192},async(request,reply)=>{await owner(request,reply,true);return reply.code(201).send(await panes.start(idOf(request),request.body));});
}
