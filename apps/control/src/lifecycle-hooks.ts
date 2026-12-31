import {classifyFailure,failureRecoveryLimits,recoveryCommand,waitForFailureRetry,type FailureRecovery} from './failure-recovery.ts';
import type {AutomationFailureKind} from '@agent-os/contracts/automation';
import {maskDestinationText} from './content-destinations.ts';
import {createHash} from 'node:crypto';
import {realpathSync,type Stats} from 'node:fs';
import {lstat,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {hookConditionMatches,hookMatches} from './hook-conditions.ts';
import {hookEvents,hookId,hookIdentity,hookLabel,hookLimits,hookTypes,isToolEvent,parseHookFile,readHookHandler,type HookEvent,type HookHandler,type HookPolicy,type HookSourceKind,type HookType} from './hook-config.ts';
import {foldHookResults,longHookText,readAsyncOutput,type HookExecution,type HookOutcome} from './hook-output.ts';
import {mcpHookInput,postHook} from './hook-remote.ts';
import {runHookCommand} from './hook-runners.ts';

export {hookMatches} from './hook-conditions.ts';
export {hookEvents,hookLimits,hookTypes,parseHookFile,type HookEvent,type HookHandler,type HookSourceKind,type HookType} from './hook-config.ts';
export {foldHookResults,type HookOutcome} from './hook-output.ts';
export {hookEnvironment,runHookCommand} from './hook-runners.ts';

/*
 * Lifecycle hooks (docs/hooks.md): what the owner plugs into the agent loop, in the `hooks` format of Claude Code's settings.json (Codex
 * reads the same shape from hooks.json). Not the inbound webhooks of hooks-gateway.ts. This file holds the sources, who may run what,
 * the runs and the moments of one agent run (HookRun); hook-config.ts reads the files, hook-conditions.ts matches, hook-runners.ts runs
 * commands, hook-remote.ts posts to URLs, hook-judge.ts asks a model, and hook-output.ts reads what they said.
 *
 * Sources: <home>/hooks.json (global, the owner's: a regular file of this user, mode 0600, not a symlink; the agent's file tools and
 * sandboxed commands cannot touch it, protectedPaths; the owner may also add and remove hooks there from the settings screen) and, per
 * project folder, .claude/settings.json, .agents/settings.json and .agents/hooks.json (project: they run only once the owner approved the
 * exact file content; the sha256 is kept in the private store, so a changed file waits again, like Claude Code's and Codex's trust).
 * A run a guest's or member's words went into (its role below manager) never gets project hooks.
 *
 * A hook narrows, never widens: deny and ask are applied, a PreToolUse allow only means "no objection" (the run policy, the permission
 * mode, the taint rule and the owner's rules still judge the call, native-agent.ts guardCall).
 */

/** Claude Code tool names a matcher may use for AgentOS tools (the input still names the AgentOS tool, like Codex's aliases). */
export const hookToolAliases:Record<string,readonly string[]>={exec:['Bash'],write_file:['Write'],edit_file:['Edit','MultiEdit'],read_file:['Read'],list_dir:['LS','Glob'],web_fetch:['WebFetch'],web_search:['WebSearch'],todo_write:['TodoWrite'],spawn_agent:['Task','Agent'],ask_user:['AskUserQuestion']};
const toolNames=(tool:string)=>[tool,...hookToolAliases[tool]??[]];
const pathTools=new Set(['write_file','edit_file','read_file','list_dir']);

export type HookFileStatus='active'|'pending'|'changed'|'refused'|'invalid'|'missing';
/** `extended`: it uses event, type or field names versions before 0.1.52 skipped; `disablesAll`: its disableAllHooks is on. */
export interface HookFileView {path:string;kind:HookSourceKind;status:HookFileStatus;hash:string|null;problem?:string;handlers:HookHandler[];unsupported:string[];extended?:boolean;disablesAll?:boolean}
export interface HookRunRecord {failure?:AutomationFailureKind;attempt?:number;diagnosis?:string;at:string;event:HookEvent;type:HookType;background?:boolean;source:HookSourceKind;file:string;hookId:string;command:string;matcher:string;tool?:string;sessionId?:string;exitCode:number|null;timedOut:boolean;durationMs:number;outcome:string;message:string}
export interface HookListing {off:boolean;globalPath:string;files:HookFileView[];recent:HookRunRecord[];events:readonly HookEvent[];types:readonly HookType[];/** Background hooks running now. */background:number;/** The owner's list of HTTP hook URLs (null: none given) and the names of the header variables. */http:{urls:string[]|null;env:string[]}}
interface Store {trusted:Record<string,string>;/** Approvals given by a version that shows new types and fields; older versions drop it when they write, so those files wait again. */reviewed:Record<string,string>;disabled:string[];off:boolean}
/** Who and where an event happens; the functions are read only when a hook is about to run (no cost for a run without hooks). */
export interface HookContext {
 sandbox?:boolean;sessionId:string;transcriptPath:string;cwd:string;
 /** Where the conversation works: its project files and CLAUDE_PROJECT_DIR. A child in a worktree has its `cwd` there. */
 projectDir?:string;
 projectHooks:boolean;permissionMode?:string;mode?:()=>Promise<string>;
 /** More common input fields (prompt_id, model, effort, agent_id …). */
 facts?:()=>Record<string,unknown>;
 /** A line in the conversation: a systemMessage, or a statusMessage of a hook that takes a while. */
 say?:(text:string)=>void;
 /** Keeps a long text in a file the agent can read. */
 save?:(text:string)=>Promise<string|null>;
 /** Asks a model of the conversation's own connection for a prompt or agent hook; its verdict as JSON output (hook-judge.ts). */
 judge?:(handler:HookHandler,input:string,signal:AbortSignal)=>Promise<string>;
 /** Told when the model will read something an http or mcp_tool hook answered. */
 external?:()=>void;
 /** Wakes the conversation with a background hook's words (`asyncRewake`). */
 wake?:(text:string,hook:string)=>Promise<unknown>;
 /** Work of the conversation that goes on by itself, and its schedules: Stop and SubagentStop input. */
 waiting?:()=>Promise<HookWaiting>;
}
/** `background_tasks` and `session_crons` of Claude Code's Stop input: "finished" or "waiting for background work". */
export interface HookBackgroundTask {id:string;type:string;status:string;description:string;command?:string;agent_type?:string}
export interface HookSessionCron {id:string;schedule:string;recurring:boolean;prompt:string}
export interface HookWaiting {background_tasks:HookBackgroundTask[];session_crons:HookSessionCron[]}
/** The documented cut of a long field: 1000 characters and how many are left out. */
export const hookField=(text:string,max=1000)=>text.length>max?text.slice(0,max)+'… [+'+(text.length-max)+' chars]':text;
export interface HookRunOptions {match?:readonly string[]|null;tool?:string;call?:unknown;signal?:AbortSignal}

const sha256=(text:string)=>createHash('sha256').update(text).digest('hex');
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const oneLine=(text:string)=>text.replace(/\s+/g,' ').trim();
const isRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const textMap=(value:unknown):Record<string,string>=>isRecord(value)?Object.fromEntries(Object.entries(value).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{};
const realOr=(path:string)=>{try{return realpathSync(path);}catch{return resolve(path);}};
/** AgentOS permission modes in Claude Code's words (the input also carries the AgentOS name). */
export const ccPermissionMode=(mode:string)=>({manual:'default',auto:'auto',edits:'acceptEdits',plan:'plan',full:'auto'} as Record<string,string>)[mode]??mode;
/** How a run started by a background hook's words begins: such a run does not reset the count of wakes. */
export const hookWakePrefix='[AgentOS] 소유자의 백그라운드 훅이 알립니다';

/** The tool input a hook reads: the call's arguments, plus Claude Code's `file_path` for the file tools (resolved against the folder). */
export function hookToolInput(name:string,args:unknown,cwd:string):unknown{
 if(!isRecord(args))return args??{};
 if(pathTools.has(name)&&typeof args.path==='string'&&!('file_path' in args))return {...args,file_path:resolve(cwd,args.path)};
 return {...args};
}
/** Applies a hook's updatedInput to the call's arguments in place (shallow merge; `file_path` goes back to `path`). */
export function applyUpdatedInput(name:string,args:unknown,updated:Record<string,unknown>):boolean{
 if(!isRecord(args))return false;
 const next={...updated};
 if('file_path' in next&&!('file_path' in args)){
  if(pathTools.has(name)&&typeof next.file_path==='string'&&!('path' in next&&next.path!==args.path))next.path=next.file_path;
  delete next.file_path;
 }
 Object.assign(args,next);
 return true;
}
const textOfResult=(result:unknown):string=>{
 const content=isRecord(result)&&Array.isArray(result.content)?result.content:[];
 return content.map(block=>isRecord(block)&&block.type==='text'&&typeof block.text==='string'?block.text:isRecord(block)&&block.type==='image'?'[image]':'').filter(Boolean).join('\n');
};
const textOfMessage=(message:unknown):string=>{
 const content=isRecord(message)?message.content:undefined;
 if(typeof content==='string')return content;
 return (Array.isArray(content)?content:[]).map(block=>isRecord(block)&&block.type==='text'&&typeof block.text==='string'?block.text:'').filter(Boolean).join('\n');
};

/** Runs at most `size` jobs at once; the others start as those end. */
class Slots {
 private used=0;private readonly waiting:(()=>void)[]=[];
 constructor(private readonly size:number){}
 async run<T>(job:()=>Promise<T>):Promise<T>{
  if(this.used>=this.size)await new Promise<void>(resolve=>this.waiting.push(resolve));
  else this.used++;
  try{return await job();}finally{const next=this.waiting.shift();if(next)next();else this.used--;}
 }
}

/** The hooks of this AgentOS: where they are read from, which may run, and what they did lately. */
export class LifecycleHooks {
 /** Optional metadata-only observer; hook execution never waits for housekeeping disk I/O. */
 usageObserver?: (id:string,at:string,failed:boolean)=>void;
 /** Hides known secrets in what is kept and shown of a run. */
 mask:(text:string)=>string=text=>text;
 /** Calls a tool of an MCP server the owner switched on (mcp-servers.ts); throws when it cannot or the tool reports an error. */
 mcpCall?:(server:string,tool:string,input:Record<string,unknown>,signal:AbortSignal)=>Promise<string>;
 readonly globalPath:string;
 private readonly storePath:string;
 private readonly recentRuns:HookRunRecord[]=[];
 private readonly folders=new Set<string>();
 private readonly modelSlots=new Slots(hookLimits.modelHooks);
 /** Background hooks by conversation; they end with it. */
 private readonly background=new Map<string,Set<AbortController>>();
 private readonly recoveryWaiting=new Map<string,{sessionId:string;controller:AbortController}>();
 recovery?:FailureRecovery;
 /** What background hooks (and a model change) have to say to a conversation's next request, by what said it. */
 private readonly pending=new Map<string,Map<string,string>>();
 private readonly wakes=new Map<string,number>();
 /** The content of every hook file last seen, for ConfigChange. */
 private readonly seenFiles=new Map<string,string>();
 private writing=Promise.resolve();
 constructor(private readonly options:{home:string;privateDir:string;workspaceRoot?:string;onError?:(error:unknown)=>void;uid?:number}){
  this.globalPath=join(realOr(options.home),'hooks.json');
  this.storePath=join(options.privateDir,'agent-hooks.json');
  if(options.workspaceRoot)this.folders.add(realOr(options.workspaceRoot));
  // A global file inside the agent's workspace could be written by the agent itself: it is refused instead (readFileView).
  const workspace=options.workspaceRoot?realOr(options.workspaceRoot):'';
  this.exposed=!!workspace&&(this.globalPath===workspace||this.globalPath.startsWith(workspace.endsWith('/')?workspace:workspace+'/'));
 }
 private readonly exposed:boolean;
 /** Paths the agent's file tools and sandboxed commands may not read or write (NativeToolContext.protectedRoots). */
 protectedPaths(){return this.exposed?[]:[this.globalPath];}
 private async store():Promise<Store>{
  try{
   const data=JSON.parse(await readFile(this.storePath,'utf8')) as unknown;
   if(!isRecord(data))throw new Error('bad store');
   return {trusted:textMap(data.trusted),reviewed:textMap(data.reviewed),disabled:Array.isArray(data.disabled)?data.disabled.filter((item):item is string=>typeof item==='string'):[],off:data.off===true};
  }catch{return {trusted:{},reviewed:{},disabled:[],off:false};}
 }
 private async update(change:(store:Store)=>void):Promise<Store>{
  let next:Store|undefined;
  const step=this.writing.then(async()=>{
   const store=await this.store();change(store);
   await mkdir(dirname(this.storePath),{recursive:true,mode:0o700});
   const temp=this.storePath+'.'+process.pid+'.tmp';
   await writeFile(temp,JSON.stringify(store,null,1),{mode:0o600});await rename(temp,this.storePath);
   next=store;
  });
  this.writing=step.catch(()=>undefined);
  await step;
  return next!;
 }
 /** A project file the owner approved stays approved for this exact content only. */
 async trust(path:string,hash:string,trusted=true){
  const file=join(realOr(dirname(path)),basename(path));
  const {view}=await this.readSource(file,'project',await this.store());
  if(trusted&&view.hash!==hash)throw Object.assign(new Error('파일이 그사이 바뀌었습니다. 다시 확인한 뒤 승인하세요.'),{code:'hook_changed'});
  await this.update(store=>{
   if(trusted){store.trusted[file]=hash;store.reviewed[file]=hash;}
   else{delete store.trusted[file];delete store.reviewed[file];}
  });
  return (await this.readSource(file,'project',await this.store())).view;
 }
 /**
  * The settings screen adds a hook to the global file (created 0600 when missing; other keys and hooks are kept as they are). `handler`
  * is the entry as it goes into the file; without it a command with its timeout.
  */
 async addGlobal(hook:{event:HookEvent;matcher:string;command?:string;timeoutSec?:number;handler?:Record<string,unknown>}):Promise<HookHandler|undefined>{
  const entry={...hook.handler??{type:'command',command:hook.command??''},...hook.timeoutSec?{timeout:Math.min(Math.max(1,Math.round(hook.timeoutSec)),hookLimits.maxTimeoutSec)}:{}};
  const checked=readHookHandler(hook.event,entry);
  if('problem' in checked)throw Object.assign(new Error('이 훅은 쓸 수 없습니다: '+checked.problem),{code:'hook_invalid'});
  const text=await this.editGlobal(data=>{
   const hooks=isRecord(data.hooks)?data.hooks:(data.hooks={});
   const groups=Array.isArray(hooks[hook.event])?hooks[hook.event] as unknown[]:(hooks[hook.event]=[]) as unknown[];
   const group=groups.find(item=>isRecord(item)&&(item.matcher??'')===hook.matcher&&Array.isArray(item.hooks));
   if(isRecord(group))(group.hooks as unknown[]).push(entry);
   else groups.push({...hook.matcher?{matcher:hook.matcher}:{},hooks:[entry]});
  });
  const id=hookId('global',this.globalPath,hook.event,hook.matcher,entry);
  return parseHookFile(text,this.globalPath,'global').handlers.find(item=>item.id===id);
 }
 /** Removes one hook of the global file by its id (project files are the project's: switch those off instead). */
 async removeGlobal(id:string):Promise<void>{
  let found=false;
  await this.editGlobal(data=>{
   const hooks=isRecord(data.hooks)?data.hooks:{};
   for(const [event,groups] of Object.entries(hooks)){
    if(!Array.isArray(groups))continue;
    for(const group of groups){
     if(!isRecord(group)||!Array.isArray(group.hooks))continue;
     const matcher=typeof group.matcher==='string'?group.matcher:'';
     group.hooks=group.hooks.filter(handler=>{
      const same=isRecord(handler)&&hookId('global',this.globalPath,event,matcher,handler)===id;
      if(same)found=true;
      return !same;
     });
    }
    hooks[event]=groups.filter(group=>!isRecord(group)||!Array.isArray(group.hooks)||group.hooks.length>0);
    if(!(hooks[event] as unknown[]).length)delete hooks[event];
   }
  });
  if(!found)throw Object.assign(new Error('전역 훅 파일에 그 훅이 없습니다.'),{code:'hook_missing'});
 }
 private async editGlobal(change:(data:Record<string,unknown>)=>void):Promise<string>{
  const result=this.writing.then(async()=>{
   const {view}=await this.readSource(this.globalPath,'global',await this.store());
   if(view.status==='refused'||view.status==='invalid')throw Object.assign(new Error('전역 훅 파일을 고칠 수 없습니다: '+(view.problem??view.status)),{code:'hook_refused'});
   let data:Record<string,unknown>={};
   if(view.status!=='missing'){const parsed=JSON.parse(await readFile(this.globalPath,'utf8')) as unknown;data=isRecord(parsed)?parsed:{};}
   change(data);
   const text=JSON.stringify(data,null,2)+'\n';
   if(Buffer.byteLength(text)>hookLimits.fileBytes)throw Object.assign(new Error('전역 훅 파일이 너무 커집니다.'),{code:'hook_refused'});
   const temp=this.globalPath+'.'+process.pid+'.tmp';
   await writeFile(temp,text,{mode:0o600});await rename(temp,this.globalPath);
   this.seenFiles.set(this.globalPath,sha256(text));
   return text;
  });
  this.writing=result.then(()=>undefined,()=>undefined);
  return result;
 }
 async setDisabled(id:string,disabled:boolean){
  // Switched off by an earlier version under the id it knew: switching on clears that one too.
  const prior=disabled?null:(await this.listing()).files.flatMap(file=>file.handlers).find(handler=>handler.id===id)?.priorId;
  await this.update(store=>{store.disabled=store.disabled.filter(item=>item!==id&&item!==prior);if(disabled)store.disabled.push(id);});
 }
 async setOff(off:boolean){await this.update(store=>{store.off=off;});}
 recent(limit=50){return this.recentRuns.slice(-limit).reverse();}
 /** The project files of a working folder, in the order they are read. */
 projectFiles(cwd:string){const base=realOr(cwd);return [join(base,'.claude','settings.json'),join(base,'.agents','settings.json'),join(base,'.agents','hooks.json')];}
 private async readSource(path:string,kind:HookSourceKind,store:Store):Promise<{view:HookFileView;policy:HookPolicy|null}>{
  const only=(status:HookFileStatus,problem?:string,hash:string|null=null)=>({view:{path,kind,status,hash,...problem?{problem}:{},handlers:[],unsupported:[]} as HookFileView,policy:null});
  let info:Stats;
  try{info=await lstat(path);}catch{return only('missing');}
  if(kind==='global'){
   const uid=this.options.uid??process.getuid?.();
   if(this.exposed)return only('refused','에이전트 작업 폴더 안에 있어 에이전트가 고칠 수 있으므로 쓰지 않습니다.');
   if(info.isSymbolicLink()||!info.isFile())return only('refused','일반 파일이 아닙니다(심볼릭 링크 불가).');
   if(typeof uid==='number'&&info.uid!==uid)return only('refused','AgentOS를 실행하는 사용자 소유가 아닙니다.');
   if((info.mode&0o077)!==0)return only('refused','권한이 '+(info.mode&0o777).toString(8)+'입니다. chmod 600 으로 소유자만 읽고 쓰게 하세요.');
  }
  if(info.size>hookLimits.fileBytes)return only('invalid','파일이 너무 큽니다.');
  let text:string;
  try{text=await readFile(path,'utf8');}catch(error){return only('invalid',error instanceof Error?error.message:String(error));}
  const hash=sha256(text),parsed=parseHookFile(text,path,kind,new Set(store.disabled));
  if(parsed.problem)return only('invalid',parsed.problem,hash);
  const approved=store.trusted[path]===hash,seen=!parsed.extended||store.reviewed[path]===hash;
  const status:HookFileStatus=kind==='global'||approved&&seen?'active':approved||!store.trusted[path]?'pending':'changed';
  return {view:{path,kind,status,hash,...kind==='project'&&approved&&!seen?{problem:'전에는 건너뛰던 이벤트·유형·필드가 이제 실행됩니다. 내용을 확인하고 다시 승인하세요.'}:{},handlers:parsed.handlers,unsupported:parsed.unsupported,extended:parsed.extended,...parsed.policy.disableAll?{disablesAll:true}:{}},policy:parsed.policy};
 }
 /** Every source for a folder (global first), with its state; `projectHooks` false leaves project files out. */
 async files(cwd:string|undefined,projectHooks=true):Promise<{store:Store;files:HookFileView[];policy:HookPolicy|null}>{
  const store=await this.store(),own=await this.readSource(this.globalPath,'global',store),files=[own.view];
  if(cwd&&projectHooks)for(const path of this.projectFiles(cwd)){const {view}=await this.readSource(path,'project',store);if(view.status!=='missing')files.push(view);}
  return {store,files,policy:own.policy};
 }
 /** For the settings screen and /hooks: every known folder (the workspace, folders runs used, `cwd`). */
 async listing(cwd?:string):Promise<HookListing>{
  if(cwd)this.folders.add(realOr(cwd));
  const store=await this.store(),seen=new Set<string>(),own=await this.readSource(this.globalPath,'global',store),files:HookFileView[]=[own.view];
  for(const folder of this.folders)for(const path of this.projectFiles(folder)){if(seen.has(path))continue;seen.add(path);const {view}=await this.readSource(path,'project',store);if(view.status!=='missing')files.push(view);}
  return {off:store.off,globalPath:this.globalPath,files,recent:this.recent(50),events:hookEvents,types:hookTypes,background:this.backgroundCount(),http:{urls:own.policy?.httpUrls??null,env:Object.keys(own.policy?.env??{})}};
 }
 /**
  * The hooks that run for an event now: active sources, not switched off, matching; the same handler once. disableAllHooks of the global
  * file stops everything; an approved project file's stops the project hooks of its folder, never the owner's.
  */
 async select(event:HookEvent,context:Pick<HookContext,'cwd'|'projectHooks'|'projectDir'>,matchValues:readonly string[]|null,call?:{names:readonly string[];input:unknown}):Promise<HookHandler[]>{
  const root=context.projectDir??context.cwd;
  this.folders.add(realOr(root));
  const {store,files}=await this.files(root,context.projectHooks);
  this.noticed=files;
  if(store.off||files[0]?.status==='active'&&files[0].disablesAll)return [];
  const projectOff=files.some(file=>file.kind==='project'&&file.status==='active'&&file.disablesAll);
  const chosen:HookHandler[]=[],known=new Set<string>();
  for(const file of files){
   if(file.status!=='active'||projectOff&&file.kind==='project')continue;
   for(const handler of file.handlers){
    if(handler.event!==event||handler.disabled)continue;
    if(matchValues&&!hookMatches(handler.matcher,matchValues,event))continue;
    if(handler.condition&&!(isToolEvent(event)&&call&&hookConditionMatches(handler.condition,{...call,cwd:context.cwd,root})))continue;
    const identity=hookIdentity(handler);
    if(known.has(identity))continue;
    known.add(identity);chosen.push(handler);
   }
  }
  return chosen;
 }
 /** Runs the hooks of an event and folds what they said; nothing runs (and nothing is spent) without a matching hook. */
 async run(event:HookEvent,context:HookContext,extra:Record<string,unknown>,options:HookRunOptions={}):Promise<HookOutcome>{
  const call=options.tool&&isToolEvent(event)?{names:toolNames(options.tool),input:options.call}:undefined;
  const handlers=await this.select(event,context,options.match??null,call).catch(error=>{this.options.onError?.(error);return [] as HookHandler[];});
  if(event!=='ConfigChange')void this.noticeChanges(context).catch(error=>this.options.onError?.(error));
  if(!handlers.length)return foldHookResults(event,[]);
  // A local hook may interpret a remote path as local. Do not invoke it, and do not silently skip a required PreToolUse check.
  if(context.sandbox){const reason='로컬 수명주기 훅은 원격 샌드박스 도구에 적용할 수 없습니다.';return {...foldHookResults(event,[]),ran:handlers.length,block:reason,decision:'deny',stop:reason,line:reason};}
  const mode=context.permissionMode??(context.mode?await context.mode().catch(()=>''):'');
  const input=JSON.stringify({session_id:context.sessionId,transcript_path:context.transcriptPath,cwd:context.cwd,...mode?{permission_mode:ccPermissionMode(mode),agentos_permission_mode:mode}:{},...context.facts?.()??{},hook_event_name:event,...extra});
  const waited:HookHandler[]=[];
  for(const handler of handlers)if(handler.background)this.startBackground(handler,input,context,options.tool);else waited.push(handler);
  const results=await Promise.all(waited.map(handler=>this.execute(handler,input,context,options.signal)));
  const outcome=foldHookResults(event,results);
  if(event!=='PreCompact'&&context.save&&outcome.contexts.some(text=>text.length>hookLimits.contextChars)){
   const kept:string[]=[];
   for(const text of outcome.contexts)kept.push(text.length>hookLimits.contextChars?longHookText(text,await context.save(text).catch(()=>null)):text);
   outcome.context=kept.join('\n\n');
  }
  if(outcome.external)context.external?.();
  outcome.line=this.mask(outcome.line);
  for(const result of results)this.record(event,result,context,options.tool);
  for(const notice of outcome.notices)context.say?.('🪝 '+this.mask(notice));
  return outcome;
 }
 /**
  * The settings screen's 시험: one approved command hook, run once with a made-up event. No conversation hears of it: nothing is blocked,
  * nobody is woken and no model is called; the command itself does whatever it does.
  */
 async test(id:string,cwd:string):Promise<{outcome:string;exitCode:number|null;timedOut:boolean;durationMs:number;output:string;effect:string}>{
  const handler=(await this.listing(cwd)).files.filter(file=>file.status==='active').flatMap(file=>file.handlers).find(item=>item.id===id);
  if(!handler)throw Object.assign(new Error('적용 중인 훅 가운데 그런 훅이 없습니다.'),{code:'hook_missing'});
  if(handler.type!=='command')throw Object.assign(new Error('명령 훅만 시험할 수 있습니다. 다른 유형은 외부 요청이나 모델 사용량이 생깁니다.'),{code:'hook_refused'});
  const context:HookContext={sessionId:'hook-test',transcriptPath:'',cwd,projectHooks:true},input=JSON.stringify({session_id:'hook-test',transcript_path:'',cwd,permission_mode:'default',hook_event_name:handler.event,hook_test:true,...isToolEvent(handler.event)?{tool_name:'Bash',tool_input:{command:'echo hook-test'},tool_use_id:'hook-test'}:{},...handler.event==='Stop'||handler.event==='SubagentStop'?{stop_hook_active:false,last_assistant_message:'훅 시험입니다.',background_tasks:[],session_crons:[]}:{},...handler.event==='UserPromptSubmit'?{prompt:'훅 시험입니다.'}:{}});
  const result=await runHookCommand({...handler,timeoutSec:Math.min(handler.timeoutSec,hookLimits.testSec)},input,cwd,undefined,cwd);
  this.record(handler.event,result,context);
  const last=this.recentRuns.at(-1)!,two=result.exitCode===2;
  const effect=result.timedOut?hookLimits.testSec+'초 안에 끝나지 않아 시험을 멈췄습니다. 실제로는 '+handler.timeoutSec+'초까지 기다립니다.':result.exitCode===null?'실행하지 못했습니다.':handler.background==='rewake'?two?'실제였다면 대화를 깨우고 아래 내용을 전합니다.':'실제였다면 대화를 깨우지 않습니다(종료 코드 2일 때만 깨웁니다).':handler.background?'백그라운드 훅이라 결과가 작업을 막지 않습니다.':two?'실제였다면 막거나 계속하게 하고, 아래 내용을 이유로 전합니다.':result.exitCode===0?'실제였다면 그대로 진행합니다(출력한 JSON이 있으면 그 지시를 따릅니다).':'실제였다면 경고만 남기고 진행합니다.';
  return {outcome:last.outcome,exitCode:result.exitCode,timedOut:result.timedOut,durationMs:result.durationMs,output:clip(this.mask([result.stderr.trim(),result.stdout.trim(),result.error??''].filter(Boolean).join('\n')),2000),effect};
 }
 private noticed:readonly HookFileView[]=[];
 /**
  * ConfigChange: a hook file that differs from when it was last read (not by the settings screen). Noticed at the next event, told once,
  * and only told: a changed project file waits for the owner's approval anyway.
  */
 private async noticeChanges(context:HookContext){
  for(const file of this.noticed){
   if(!file.hash)continue;
   const before=this.seenFiles.get(file.path);
   this.seenFiles.set(file.path,file.hash);
   if(!before||before===file.hash)continue;
   const source=file.kind==='global'?'user_settings':'project_settings';
   await this.run('ConfigChange',context,{source,file_path:file.path},{match:[source]});
  }
 }
 private async execute(handler:HookHandler,input:string,context:HookContext,signal?:AbortSignal):Promise<HookExecution>{
  const status=handler.statusMessage&&context.say?setTimeout(()=>context.say?.('🪝 '+this.mask(handler.statusMessage!)),hookLimits.statusAfterMs):undefined;
  try{return handler.type==='command'?await runHookCommand(handler,input,context.cwd,signal,context.projectDir??context.cwd):await this.ask(handler,input,context,signal);}
  catch(error){return {handler,exitCode:null,timedOut:false,durationMs:0,stdout:'',stderr:'',error:error instanceof Error?error.message:String(error)};}
  finally{clearTimeout(status);}
 }
 /** An http, mcp_tool, prompt or agent hook, in the shape of a command: its answer as stdout, or an error. */
 private async ask(handler:HookHandler,input:string,context:HookContext,signal?:AbortSignal):Promise<HookExecution>{
  const go=async():Promise<HookExecution>=>{
   const started=Date.now(),limit=AbortSignal.timeout(handler.timeoutSec*1000),both=signal?AbortSignal.any([signal,limit]):limit;
   const done=(rest:Partial<HookExecution>):HookExecution=>({handler,exitCode:null,timedOut:false,durationMs:Date.now()-started,stdout:'',stderr:'',...rest});
   let stopped:(()=>void)|undefined;
   try{
    // Whatever the other side does with the signal, the hook is over when its time is.
    const over=new Promise<never>((_resolve,reject)=>{stopped=()=>reject(new Error('aborted'));both.addEventListener('abort',stopped,{once:true});if(both.aborted)stopped();});
    const stdout=await Promise.race([this.answer(handler,input,context,both),over]);
    return done({exitCode:0,stdout});
   }catch(error){
    if(signal?.aborted)return done({aborted:true});
    return limit.aborted?done({timedOut:true}):done({error:this.mask(error instanceof Error?error.message:String(error))});
   }finally{if(stopped)both.removeEventListener('abort',stopped);}
  };
  return handler.type==='prompt'||handler.type==='agent'?this.modelSlots.run(go):go();
 }
 private async answer(handler:HookHandler,input:string,context:HookContext,signal:AbortSignal):Promise<string>{
  if(handler.type==='http')return postHook(handler,input,(await this.files(void 0)).policy,signal);
  if(handler.type==='mcp_tool'){
   if(!this.mcpCall)throw new Error('MCP 서버를 쓸 수 없습니다.');
   const text=(await this.mcpCall(handler.server!,handler.tool!,mcpHookInput(handler.input,JSON.parse(input)),signal)).slice(0,hookLimits.outputBytes).trim();
   // With onFailure block, words that are no verdict do not pass for one.
   if(text&&handler.onFailure==='block'&&!text.startsWith('{'))throw new Error('MCP 도구가 판정(JSON)을 주지 않았습니다.');
   return text;
  }
  if(!context.judge)throw new Error('이 순간에는 모델을 쓰는 훅을 실행할 수 없습니다.');
  return context.judge(handler,input,signal);
 }
 private backgroundCount(){return [...this.background.values()].reduce((sum,set)=>sum+set.size,0);}
 /** Starts an `async` hook: it steers nothing, is bounded in number and time, and ends with its conversation. */
 private hookReplay(handler:HookHandler){
  return handler.source==='global'&&handler.background==='async'&&handler.retryOnFailure===true?recoveryCommand(handler.command,handler.args):null;
 }
 private startBackground(handler:HookHandler,input:string,context:HookContext,tool?:string,attempt=0){
  const running=this.background.get(context.sessionId)??new Set<AbortController>(),safe=this.hookReplay(handler);
  if(attempt&&!safe)return;
  if(running.size>=hookLimits.asyncPerSession||this.backgroundCount()>=hookLimits.asyncTotal){
   const row=this.record(handler.event,{handler,exitCode:null,timedOut:false,durationMs:0,stdout:'',stderr:'',error:'백그라운드 훅 대기열 포화'},context,tool,attempt,'queue_full');
   if(row.failure==='queue_full')this.scheduleHookRecovery(handler,context,tool,attempt);
   return;
  }
  const controller=new AbortController();
  running.add(controller);this.background.set(context.sessionId,running);
  void runHookCommand(safe?{...handler,command:safe.file,args:safe.args}:handler,attempt?'':input,context.cwd,controller.signal,context.projectDir??context.cwd).then(async result=>{
   const row=this.record(handler.event,{...result,handler},context,tool,attempt);
   if(controller.signal.aborted)return;
   if(result.timedOut&&row.failure==='connection')this.scheduleHookRecovery(handler,context,tool,attempt);
   if(attempt)return; // A recheck never contributes output, context, permissions, or a conversation wake.
   if(handler.background==='rewake'&&result.exitCode===2){
    const text=hookWakePrefix+' ('+clip(oneLine(hookLabel(handler)),80)+', 종료 코드 2):\n'+longHookText(result.stderr.trim()||result.stdout.trim()||'(내용 없음)',null);
    const count=this.wakes.get(context.sessionId)??0;
    if(context.wake&&count<hookLimits.rewakes){this.wakes.set(context.sessionId,count+1);await context.wake(text,this.mask(hookLabel(handler)));}
    else this.later(context.sessionId,handler.id,text);
    return;
   }
   const said=readAsyncOutput(result.stdout),text=[said.message,said.context].filter(Boolean).join('\n');
   if(text)this.later(context.sessionId,handler.id+(handler.event==='SessionStart'?'':':'+Date.now()),text);
  }).catch(error=>this.options.onError?.(error)).finally(()=>{
   running.delete(controller);
   if(!running.size&&this.background.get(context.sessionId)===running)this.background.delete(context.sessionId);
  });
 }
 private scheduleHookRecovery(handler:HookHandler,context:HookContext,tool:string|undefined,attempt:number){
  if(!this.hookReplay(handler)||attempt>=failureRecoveryLimits.delaysMs.length||this.recoveryWaiting.has(handler.id)||this.recoveryWaiting.size>=hookLimits.asyncTotal)return;
  const controller=new AbortController();this.recoveryWaiting.set(handler.id,{sessionId:context.sessionId,controller});
  void (async()=>{
   await waitForFailureRetry(attempt,controller.signal);
   const list=await this.listing();
   const current=list.files.filter(file=>file.kind==='global'&&file.status==='active').flatMap(file=>file.handlers).find(item=>item.id===handler.id&&!item.disabled);
   this.recoveryWaiting.delete(handler.id);
   if(!list.off&&!list.files.some(file=>file.kind==='global'&&file.disablesAll)&&current&&!controller.signal.aborted&&this.hookReplay(current))this.startBackground(current,'',context,tool,attempt+1);
  })().catch(error=>{if(!controller.signal.aborted)this.options.onError?.(error);}).finally(()=>{
   if(this.recoveryWaiting.get(handler.id)?.controller===controller)this.recoveryWaiting.delete(handler.id);
  });
 }
 /** Keeps something for the next request of a conversation; a newer word of the same `key` replaces it. */
 later(sessionId:string,key:string,text:string){
  const items=this.pending.get(sessionId)??new Map<string,string>();
  items.delete(key);items.set(key,longHookText(text,null));
  while(items.size>20)items.delete(items.keys().next().value!);
  this.pending.delete(sessionId);this.pending.set(sessionId,items);
  if(this.pending.size>500)this.pending.delete(this.pending.keys().next().value!);
 }
 takeLater(sessionId:string):string[]{const items=this.pending.get(sessionId);this.pending.delete(sessionId);return items?[...items.values()]:[];}
 /** A message of a person: background hooks may wake the conversation again. */
 resetWakes(sessionId:string){this.wakes.delete(sessionId);}
 /** The conversation is over (cleared or deleted): its background hooks end and what they had to say is dropped. */
 endSession(sessionId:string){
  for(const controller of this.background.get(sessionId)??[])controller.abort();
  for(const waiting of this.recoveryWaiting.values())if(waiting.sessionId===sessionId)waiting.controller.abort();
  this.pending.delete(sessionId);this.wakes.delete(sessionId);
 }
 /** AgentOS stops: no background hook outlives it. */
 close(){for(const waiting of this.recoveryWaiting.values())waiting.controller.abort();for(const sessionId of [...this.background.keys()])this.endSession(sessionId);}
 private record(event:HookEvent,result:HookExecution,context:HookContext,tool?:string,attempt=0,detail?:string){
  const one=foldHookResults(event,[result]),{handler}=result;
  const failed=!result.aborted&&(result.timedOut||result.exitCode!==0);
  const outcome=result.aborted?'cancelled':result.timedOut?'timeout':result.exitCode===null?'error':result.exitCode===2?'block':one.permission?.behavior??one.decision??(one.block?'block':one.stop?'stop':one.messages.length&&!one.notices.length?'warning':'ok');
  const message=clip(oneLine(this.mask(result.aborted?'취소됨':result.timedOut?'시간 초과':result.error??(one.block||one.permission?.message||one.reason||one.context||one.stop||one.messages[0]||(result.exitCode===0?'':result.stderr)))),hookLimits.messagePreview);
  const at=new Date().toISOString();
  const appropriate=outcome==='deny'||outcome==='block'&&result.exitCode===2&&handler.background!=='rewake';
  const failure=(!result.aborted&&(failed||appropriate)&&!(handler.background==='rewake'&&result.exitCode===2))?classifyFailure({detail:detail??(appropriate?'approval_refused':result.timedOut?'timeout':undefined),exitCode:result.exitCode,
   httpStatus:handler.type==='http'?Number(/^HTTP (\d{3})\b/.exec(result.error??'')?.[1])||undefined:undefined,text:result.error??result.stderr}):undefined;
  const row:HookRunRecord={at,event,type:handler.type,...handler.background?{background:true}:{},source:handler.source,file:handler.file,hookId:handler.id,command:clip(this.mask(hookLabel(handler)),hookLimits.commandPreview),matcher:handler.matcher,...tool?{tool}:{},sessionId:context.sessionId,exitCode:result.exitCode,timedOut:result.timedOut,durationMs:result.durationMs,outcome,message,...attempt?{attempt}:{},...failure?{failure:failure.kind}:{}};
  this.recentRuns.push(row);
  if(context.sessionId!=='hook-test'){
   const key='hook:'+handler.id;
   if(failure?.kind==='approval_refused'||failure?.kind==='auth_expired')this.recoveryWaiting.get(handler.id)?.controller.abort();
   if(failure)this.recovery?.observe(key,{source:'hook',kind:failure.kind,attempt,exitCode:result.exitCode??undefined,text:maskDestinationText(message)},text=>{row.diagnosis=maskDestinationText(text).slice(0,2000);});
   else if(!result.aborted&&result.exitCode===0){
    this.recoveryWaiting.get(handler.id)?.controller.abort();
    this.recovery?.recovered(key);
   }
  }
  this.usageObserver?.(handler.id,at,failed||outcome==='warning');
  if(this.recentRuns.length>hookLimits.recent)this.recentRuns.splice(0,this.recentRuns.length-hookLimits.recent);
  return row;
 }
 /** Fire-and-forget events (Notification, SessionEnd): nothing they say steers the agent. */
 async notify(context:HookContext&{message:string;type:string}){
  const {message,type,...rest}=context;
  await this.run('Notification',rest,{message,title:'AgentOS',notification_type:type},{match:[type]});
 }
 async sessionEnd(context:HookContext&{reason:string}){
  const {reason,...rest}=context;
  await this.run('SessionEnd',rest,{reason},{match:[reason]});
 }
 /** The model of a conversation is about to change because a person asked: a refusal's reason, or null. Asking again is a refusal here. */
 async preModelSwitch(context:HookContext,change:HookModelChange):Promise<string|null>{
  const outcome=await this.run('PreModelSwitch',context,{...change},{match:hookModelNames(change.to_model)});
  return outcome.block??(outcome.decision==='ask'?'훅이 확인을 요청했지만 여기서는 물을 수 없어 바꾸지 않았습니다'+(outcome.reason?': '+outcome.reason:'.'):null);
 }
 /** After it changed: what these say joins the next request; of several changes the last one's counts. */
 async postModelSwitch(context:HookContext,change:HookModelChange){
  const outcome=await this.run('PostModelSwitch',context,{...change},{match:hookModelNames(change.to_model)});
  if(outcome.context)this.later(context.sessionId,'model',outcome.context);
 }
 /** A typed command became the message the agent reads: a refusal's reason, or null; context joins the message. */
 async promptExpansion(context:HookContext,input:{name:string;args:string;prompt:string}):Promise<string|null>{
  const mcp=input.name.startsWith('mcp__'),source=input.name.startsWith('skill:')?'skill':mcp?'mcp':'command';
  const outcome=await this.run('UserPromptExpansion',context,{expansion_type:mcp?'mcp_prompt':'slash_command',command_name:input.name,command_args:input.args,command_source:source,prompt:input.prompt},{match:[input.name,...source==='skill'?[input.name.slice(6)]:[]]});
  if(outcome.context)this.later(context.sessionId,'expansion',outcome.context);
  return outcome.block??outcome.stop;
 }
 /** Before AgentOS makes or removes a sub-agent's worktree: why not, or null. */
 async worktree(event:'WorktreeCreate'|'WorktreeRemove',context:HookContext,fields:Record<string,unknown>):Promise<string|null>{return (await this.run(event,context,fields)).block;}
 /** A main run ended without an answer: StopFailure, or Interrupt when it was cancelled. */
 async runEnded(context:HookContext,end:{state:string;errorCode:string|null;errorMessage:string|null;interrupt?:{source:'user'|'session'|'system';reason:'stop'|'permission_denied'}}){
  if(end.state==='cancelled'){
   const {source,reason}=end.interrupt??{source:'user',reason:'stop'};
   await this.run('Interrupt',context,{source,reason,...source==='system'?{}:{via:'client'}},{match:[source]});
  }else if(end.state==='failed'){
   const error=stopFailureType(end.errorCode,end.errorMessage);
   await this.run('StopFailure',context,{error,...end.errorCode?{error_details:end.errorCode}:{},last_assistant_message:end.errorMessage??''},{match:[error]});
  }
 }
 /** The hooks of one run (native-agent.ts runAgent). */
 forRun(init:HookRunInit){return new HookRun(this,init);}
 /** `/hooks`: read only, the same as the settings screen. */
 async commandText(cwd:string):Promise<string>{
  const view=await this.listing(cwd),lines:string[]=['**수명주기 훅**'+(view.off?' — 지금 모두 꺼져 있습니다':'')+(view.background?' — 백그라운드 '+view.background+'개 실행 중':'')];
  const label:Record<HookFileStatus,string>={active:'적용 중',pending:'승인 대기',changed:'바뀜 · 다시 승인 필요',refused:'거부됨',invalid:'읽을 수 없음',missing:'없음'};
  for(const file of view.files){
   lines.push('- '+(file.kind==='global'?'전역':'프로젝트')+' `'+file.path+'` — '+label[file.status]+(file.disablesAll?' · disableAllHooks로 꺼짐':'')+(file.problem?' ('+file.problem+')':''));
   for(const handler of file.handlers)lines.push('  - '+handler.event+(handler.matcher?' ['+handler.matcher+']':'')+(handler.condition?' if '+handler.condition:'')+' · '+handler.type+(handler.background?'(백그라운드)':'')+': `'+clip(oneLine(this.mask(hookLabel(handler))),80)+'`'+(handler.onFailure?' · 실패하면 차단':'')+(handler.disabled?' (꺼짐)':''));
   if(file.unsupported.length)lines.push('  - 지원하지 않아 건너뜀: '+file.unsupported.join(', '));
  }
  const failed=view.recent.filter(item=>item.outcome==='error'||item.outcome==='timeout'||item.outcome==='warning').length,recent=view.recent.slice(0,5);
  if(recent.length){lines.push('','최근 실행'+(failed?' (최근 '+view.recent.length+'건 가운데 실패 '+failed+'건)':'')+':');for(const item of recent)lines.push('- '+item.event+(item.tool?' '+item.tool:'')+' · '+item.type+' → '+item.outcome+(item.exitCode!==null?' (종료 '+item.exitCode+')':'')+' · '+(item.source==='global'?'전역':basename(item.file))+(item.message?' — '+clip(item.message,80):''));}
  lines.push('','승인·끄기는 웹 설정 → 훅에서 합니다. 형식은 docs/hooks.md를 보세요.');
  return lines.join('\n');
 }
}

export interface HookModelChange {from_model:string|null;to_model:string|null;requested_model:string|null;source:'command'|'picker'}
/** The names a matcher of a model event is compared with: the id, and without provider prefix, date and window suffix. */
export function hookModelNames(id:string|null):string[]{
 if(!id)return [''];
 const plain=id.replace(/\[1m\]$/,'').replace(/^.*[/]/,'').replace(/^(?:[a-z]{2,}\.)?anthropic\./,'').replace(/-v\d+(?::\d+)?$/,'').replace(/[-@]20\d{6}$/,'');
 return [...new Set([id,plain])];
}
/** An AgentOS failure in the words of StopFailure's `error`. */
export function stopFailureType(code:string|null,message:string|null):string{
 const text=(code??'')+' '+(message??'');
 if(/quota|rate.?limit|\b429\b|usage limit|한도에 도달|한도를 모두/i.test(text)&&!/budget_exceeded/.test(text))return 'rate_limit';
 if(/billing|payment|\b402\b|credit balance/i.test(text))return 'billing_error';
 if(/authenti|unauthorized|\b401\b|login|not_configured|로그인/i.test(text))return 'authentication_failed';
 if(/model_(?:un|not)|model not found|모델이 이 연결에 없/i.test(text))return 'model_not_found';
 if(/invalid_request|\b400\b/i.test(text))return 'invalid_request';
 if(/overload|\b5\d\d\b|server|unavailable|timeout|timed out/i.test(text))return 'server_error';
 return 'unknown';
}

export interface HookTask {content:string;status:string}
export interface HookRunInit {/** A child's: its definition's name, else its role. */agentType?:string;transcripts?:{main:string;own:string};sandbox?:boolean;sessionId:string;transcriptPath:string;cwd:string;projectDir?:string;projectHooks:()=>boolean;subagent:boolean;permissionMode:()=>Promise<string>;signal?:AbortSignal;facts?:HookContext['facts'];say?:HookContext['say'];save?:HookContext['save'];wake?:HookContext['wake'];waiting?:HookContext['waiting'];judge?:HookContext['judge'];external?:HookContext['external']}
/** The hooks of one agent run: what they add to calls, and how often Stop hooks sent it back. */
export class HookRun {
 /** One line per tool call a hook spoke about (tool.result `hook`). */
 readonly lines=new Map<string,string>();
 private readonly times=new Map<string,number>();
 private readonly before=new Map<string,string>();
 private started=false;private stopActive=false;private continues=0;
 constructor(private readonly hooks:LifecycleHooks,private readonly init:HookRunInit){}
 private async context():Promise<HookContext>{
  const {sandbox,sessionId,transcriptPath,cwd,projectDir,facts,say,save,wake,judge,external}=this.init;
  return {...sandbox?{sandbox}:{},sessionId,transcriptPath,cwd,...projectDir?{projectDir}:{},projectHooks:this.init.projectHooks(),mode:this.init.permissionMode,...facts?{facts}:{},...say?{say}:{},...save?{save}:{},...wake?{wake}:{},...judge?{judge}:{},...external?{external}:{}};
 }
 private options(match?:readonly string[]|null):HookRunOptions{return {...match?{match}:{},...this.init.signal?{signal:this.init.signal}:{}};}
 private toolOptions(tool:string,input:unknown):HookRunOptions{return {...this.options(toolNames(tool)),tool,call:input};}
 private note(id:string,line:string){if(!line)return;const before=this.lines.get(id);this.lines.set(id,before?before+' · '+line:line);}
 /** Before a call: deny/exit 2 blocks, updatedInput changes `args` in place, ask asks for a card; allow changes nothing. `stop` ends the run after this batch. */
 async preToolUse(toolCall:{id:string;name:string},args:unknown):Promise<{block?:string;ask?:string;changed?:boolean;stop?:string}>{
  const context=await this.context(),input=hookToolInput(toolCall.name,args,context.cwd);
  const outcome=await this.hooks.run('PreToolUse',context,{tool_name:toolCall.name,tool_input:input,tool_use_id:toolCall.id},this.toolOptions(toolCall.name,input));
  if(!outcome.ran)return {};
  this.note(toolCall.id,outcome.line);
  const stop=outcome.stop?{stop:outcome.stop}:{};
  if(outcome.decision==='deny'||outcome.block||outcome.stop)return {block:'A PreToolUse hook of the owner refused this call: '+(outcome.block??outcome.stop??'')+'\nDo not run it another way; change the approach or tell the requester.',...stop};
  const changed=!!outcome.updatedInput&&applyUpdatedInput(toolCall.name,args,outcome.updatedInput);
  if(outcome.context)this.before.set(toolCall.id,outcome.context);
  if(outcome.decision==='ask')return {ask:'훅이 이 호출을 실행하기 전에 확인을 요청했습니다'+(outcome.reason?': '+clip(oneLine(outcome.reason),300):'.'),...changed?{changed}:{}};
  return changed?{changed}:{};
 }
 askRefused(state:string,reason?:string){return (state==='refused'?'The requester did not approve this call a PreToolUse hook asked about; do not run it another way.':'Nobody approved this call a PreToolUse hook asked about in time, so it was not run.')+(reason?' Their reason: "'+reason+'"':'');}
 /** The call passed every check and runs now: `duration_ms` counts from here. */
 callStarted(id:string){this.times.set(id,Date.now());}
 /**
  * After a call that ran: what the hooks add for the model (a block reason, additionalContext) or put in the result's place (`output`);
  * `stop` ends the run after this batch. A tool error, or a command that ended with another code than 0, is PostToolUseFailure.
  */
 async postToolUse(toolCall:{id:string;name:string},args:unknown,result:unknown,isError:boolean):Promise<{text:string;stop:string|null;output:string|null}>{
  const earlier=this.before.get(toolCall.id)??'';this.before.delete(toolCall.id);
  const context=await this.context(),input=hookToolInput(toolCall.name,args,context.cwd);
  const started=this.times.get(toolCall.id),duration=started?{duration_ms:Date.now()-started}:{};this.times.delete(toolCall.id);
  const exitCode=isRecord(result)&&isRecord(result.details)&&typeof result.details.exitCode==='number'?result.details.exitCode:null,failed=isError||toolCall.name==='exec'&&exitCode!==null&&exitCode!==0;
  const event=failed?'PostToolUseFailure':'PostToolUse',said=textOfResult(result),base={tool_name:toolCall.name,tool_input:input,tool_use_id:toolCall.id,...duration};
  const outcome=await this.hooks.run(event,context,failed
   ?{...base,error:exitCode!==null?'Exit code '+exitCode+'\n'+said:said,is_interrupt:this.init.signal?.aborted===true}
   :{...base,tool_response:{content:said,is_error:false,...exitCode===null?{}:{exit_code:exitCode}}},this.toolOptions(toolCall.name,input));
  this.note(toolCall.id,outcome.line);
  const parts=[earlier&&'PreToolUse hook context: '+earlier,outcome.block&&event+' hook feedback (the call already ran): '+outcome.block,outcome.context&&event+' hook context: '+outcome.context,outcome.stop&&'A hook stopped the run: '+outcome.stop].filter(Boolean);
  return {text:parts.join('\n'),stop:outcome.stop,output:outcome.output};
 }
 /** What background hooks had to say since the last request. */
 later():string{return this.hooks.takeLater(this.init.sessionId).join('\n\n');}
 /** PostToolBatch: every call of one reply is done, the next request is not sent yet. `stop` ends the run here. */
 async batch(calls:readonly {id:string;name:string;arguments:unknown}[],results:readonly unknown[]):Promise<{stop:string|null;text:string}>{
  const context=await this.context(),byId=new Map(results.filter(isRecord).map(result=>[String(result.toolCallId),result]));
  const outcome=await this.hooks.run('PostToolBatch',context,{tool_calls:calls.map(call=>({tool_name:call.name,tool_input:hookToolInput(call.name,call.arguments,context.cwd),tool_use_id:call.id,tool_response:clip(textOfResult(byId.get(call.id)),20_000)}))},this.options());
  const stop=outcome.block??outcome.stop,said=stop?'':[outcome.context,this.later()].filter(Boolean).join('\n\n');
  return {stop,text:said?'[AgentOS] 소유자의 훅이 덧붙인 맥락:\n'+said:''};
 }
 /** A confirmation card is about to be shown: a hook may refuse for the owner, or answer a card of the permission mode alone (guardCall decides). */
 async permissionRequest(toolCall:{id:string;name:string},args:unknown,suggestions:readonly unknown[]):Promise<HookOutcome['permission']>{
  const context=await this.context(),input=hookToolInput(toolCall.name,args,context.cwd);
  const outcome=await this.hooks.run('PermissionRequest',context,{tool_name:toolCall.name,tool_input:input,...suggestions.length?{permission_suggestions:suggestions}:{}},this.toolOptions(toolCall.name,input));
  if(outcome.ran)this.note(toolCall.id,outcome.line);
  return outcome.permission;
 }
 /** The auto mode refused a call without asking. True: the model may be told it can try again (never with `verdict` false); the refusal stands. */
 async permissionDenied(toolCall:{id:string;name:string},args:unknown,reason:string,verdict=true):Promise<boolean>{
  const context=await this.context(),input=hookToolInput(toolCall.name,args,context.cwd);
  const outcome=await this.hooks.run('PermissionDenied',context,{tool_name:toolCall.name,tool_input:input,tool_use_id:toolCall.id,reason},this.toolOptions(toolCall.name,input));
  if(outcome.ran)this.note(toolCall.id,outcome.line);
  return outcome.retry&&verdict;
 }
 private agentNames(){const type=this.init.agentType??'';return [type,...type==='task'||type==='coding'?['general-purpose']:[]];}
 private agentFields(){return {agent_id:this.init.sessionId,agent_type:this.init.agentType??'',...this.init.transcripts?{transcript_path:this.init.transcripts.main,agent_transcript_path:this.init.transcripts.own}:{}};}
 /** SubagentStart: context for the child before its first request. */
 async subagentStart():Promise<{text:string}>{
  const {agent_transcript_path:_own,...fields}=this.agentFields() as Record<string,unknown>;
  const outcome=await this.hooks.run('SubagentStart',await this.context(),fields,this.options(this.agentNames()));
  return {text:outcome.context?'\n\n[AgentOS] 소유자의 훅이 덧붙인 맥락:\n'+outcome.context:''};
 }
 /** TaskCreated and TaskCompleted from a new todo list: why it may not be saved, or null. */
 async tasks(before:readonly HookTask[],after:readonly HookTask[]):Promise<string|null>{
  const context=await this.context(),old=new Map(before.map(task=>[task.content,task.status])),refused:string[]=[];
  for(const task of after){
   const fields={task_id:sha256(task.content).slice(0,8),task_subject:task.content},was=old.get(task.content);
   if(was===void 0){const {block}=await this.hooks.run('TaskCreated',context,fields,this.options());if(block)refused.push('"'+task.content+'": '+block);}
   if(task.status==='completed'&&was!=='completed'){const {block}=await this.hooks.run('TaskCompleted',context,fields,this.options());if(block)refused.push('"'+task.content+'" is not completed: '+block);}
  }
  return refused.length?'A hook of the owner refused this todo list, so it was not saved.\n'+refused.join('\n'):null;
 }
 /** InstructionsLoaded, one file after the other: nothing waits for them. */
 async instructions(files:readonly {path:string;scope:string;importedFrom?:string}[]){
  const context=await this.context(),types:Record<string,string>={user:'User',home:'User',local:'Local'};
  for(const file of files){
   const reason=file.importedFrom?'include':'session_start';
   await this.hooks.run('InstructionsLoaded',context,{file_path:file.path,memory_type:types[file.scope]??'Project',load_reason:reason,...file.importedFrom?{parent_file_path:file.importedFrom}:{}},this.options([reason]));
  }
 }
 /** SessionStart after the conversation was compacted while it works: what it adds. */
 async compacted(trigger:'manual'|'auto',summary:string):Promise<string>{
  const context=await this.context();
  await this.hooks.run('PostCompact',context,{trigger,compact_summary:summary},this.options([trigger]));
  if(this.init.subagent)return '';
  const {context:text}=await this.hooks.run('SessionStart',context,{source:'compact'},this.options(['compact']));
  return text?'[AgentOS] 소유자의 훅이 덧붙인 맥락:\n'+text:'';
 }
 /** SessionStart (a new conversation, or the first run of one since AgentOS started) and UserPromptSubmit, before the model reads the message. */
 async beforePrompt(prompt:string,{fresh,seen,source:cause}:{fresh:boolean;seen:boolean;/** The conversation was cleared or compacted since its last run. */source?:'clear'|'compact'}):Promise<{block?:string;text:string}>{
  if(!prompt.startsWith(hookWakePrefix))this.hooks.resetWakes(this.init.sessionId);
  const context=await this.context(),extra:string[]=[];
  if(!this.started&&(fresh||!seen||cause)){
   this.started=true;
   const source=cause??(fresh?'startup':'resume');
   const start=await this.hooks.run('SessionStart',context,{source},this.options([source]));
   if(start.stop)return {block:'⛔ SessionStart 훅이 실행을 멈췄습니다: '+start.stop,text:''};
   if(start.context)extra.push(start.context);
  }
  const submit=await this.hooks.run('UserPromptSubmit',context,{prompt},this.options());
  if(submit.block||submit.stop)return {block:'⛔ UserPromptSubmit 훅이 이 메시지를 막았습니다: '+(submit.block??submit.stop),text:''};
  if(submit.context)extra.push(submit.context);
  const waited=this.later();
  if(waited)extra.push(waited);
  return {text:extra.length?'\n\n[AgentOS] 소유자의 훅이 덧붙인 맥락:\n'+extra.join('\n\n'):''};
 }
 /** Stop / SubagentStop: the text to send the agent back with, or null to let it stop. */
 async stop(message:unknown):Promise<string|null>{
  if(this.continues>=hookLimits.stopContinues)return null;
  const context=await this.context(),event:HookEvent=this.init.subagent?'SubagentStop':'Stop',waiting=await this.init.waiting?.();
  const outcome=await this.hooks.run(event,context,{stop_hook_active:this.stopActive,last_assistant_message:textOfMessage(message),...waiting??{},...this.init.subagent?this.agentFields():{}},this.options(this.init.subagent?this.agentNames():null));
  if(!outcome.ran||outcome.stop||!outcome.block&&!outcome.context){this.stopActive=false;return null;}
  this.stopActive=true;this.continues++;
  const count='('+this.continues+'/'+hookLimits.stopContinues+')';
  if(!outcome.block)return '[AgentOS] '+event+' 훅의 말'+count+':\n'+outcome.context+'\n이를 반영한 뒤 완전한 최종 답을 다시 쓰세요.';
  return '[AgentOS] '+event+' 훅이 아직 끝내지 말라고 했습니다'+count+'. 이유:\n'+outcome.block+(outcome.context?'\n'+outcome.context:'')+'\n이를 해결한 뒤 완전한 최종 답을 다시 쓰세요.';
 }
 /** PreCompact: told before a summary; `block` holds it back, `instructions` (their stdout) go to the summary. */
 async preCompact(trigger:'manual'|'auto',focus?:string):Promise<{block:string|null;instructions:string}>{
  const outcome=await this.hooks.run('PreCompact',await this.context(),{trigger,custom_instructions:focus??null},this.options([trigger]));
  return {block:outcome.block,instructions:outcome.block?'':outcome.context};
 }
}
