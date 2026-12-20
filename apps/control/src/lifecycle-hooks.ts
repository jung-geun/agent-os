import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {realpathSync,type Stats} from 'node:fs';
import {lstat,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {homedir,tmpdir,userInfo} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';

/*
 * Lifecycle hooks (docs/hooks.md): shell commands the owner plugs into the agent loop, in the `hooks` format of Claude Code's
 * settings.json (Codex reads the same shape from hooks.json). Not the inbound webhooks of hooks-gateway.ts.
 *
 * Sources: <home>/hooks.json (global, the owner's: a regular file of this user, mode 0600, not a symlink; the agent's file tools and
 * sandboxed commands cannot touch it, protectedPaths; the owner may also add and remove hooks there from the settings screen) and, per
 * working folder, .claude/settings.json, .agents/settings.json and .agents/hooks.json (project: they run only once the owner approved the
 * exact file content; the sha256 is kept in the private store, so a changed file waits again, like Claude Code's and Codex's trust).
 * A run a guest's or member's words went into (its role below manager) never gets project hooks.
 *
 * A hook runs `/bin/sh -c <command>` in the working folder with the event as JSON on stdin, a minimal environment (no secrets of the
 * service: PATH, HOME, USER, LANG, TMPDIR, CLAUDE_PROJECT_DIR), its own timeout (60 s default, 600 s at most) and capped output. Exit 0
 * goes on (stdout may be JSON), exit 2 blocks with stderr as the reason, any other code is a warning. Matching hooks run in parallel.
 *
 * A hook narrows, never widens: deny and ask are applied, an allow only means "no objection" (the run policy, the permission mode, the
 * taint rule and the owner's rules still judge the call, native-agent.ts guardCall).
 */

export const hookEvents=['PreToolUse','PostToolUse','UserPromptSubmit','Stop','SubagentStop','SessionStart','SessionEnd','PreCompact','Notification'] as const;
export type HookEvent=typeof hookEvents[number];
export type HookSourceKind='global'|'project';
export const hookLimits={defaultTimeoutSec:60,maxTimeoutSec:600,outputBytes:64*1024,contextChars:10_000,fileBytes:256*1024,recent:200,stopContinues:5,commandPreview:200,messagePreview:300};
/** Claude Code tool names a matcher may use for AgentOS tools (the input still names the AgentOS tool, like Codex's aliases). */
export const hookToolAliases:Record<string,readonly string[]>={exec:['Bash'],write_file:['Write'],edit_file:['Edit','MultiEdit'],read_file:['Read'],list_dir:['LS','Glob'],web_fetch:['WebFetch'],web_search:['WebSearch'],todo_write:['TodoWrite'],spawn_agent:['Task','Agent'],ask_user:['AskUserQuestion']};
const pathTools=new Set(['write_file','edit_file','read_file','list_dir']);

export interface HookHandler {id:string;event:HookEvent;matcher:string;command:string;timeoutSec:number;source:HookSourceKind;file:string;disabled:boolean}
export type HookFileStatus='active'|'pending'|'changed'|'refused'|'invalid'|'missing';
export interface HookFileView {path:string;kind:HookSourceKind;status:HookFileStatus;hash:string|null;problem?:string;handlers:HookHandler[];unsupported:string[]}
export interface HookRunRecord {at:string;event:HookEvent;source:HookSourceKind;file:string;hookId:string;command:string;matcher:string;tool?:string;sessionId?:string;exitCode:number|null;timedOut:boolean;durationMs:number;outcome:string;message:string}
export interface HookListing {off:boolean;globalPath:string;files:HookFileView[];recent:HookRunRecord[];events:readonly HookEvent[]}
interface HookExecution {handler:HookHandler;exitCode:number|null;timedOut:boolean;durationMs:number;stdout:string;stderr:string;error?:string}
/** What the hooks of one event said together. */
export interface HookOutcome {
 ran:number;
 /** Exit 2 or `decision: "block"` (PreToolUse: also permissionDecision deny), with the reason. */
 block:string|null;
 decision:'allow'|'deny'|'ask'|null;
 reason:string;
 updatedInput:Record<string,unknown>|null;
 /** additionalContext, and plain stdout where Claude Code adds it (UserPromptSubmit, SessionStart). */
 context:string;
 /** `continue: false`: the stopReason. */
 stop:string|null;
 /** systemMessage and warnings (other exit codes, timeouts), for the requester and the log. */
 messages:string[];
 /** One line for the tool event. */
 line:string;
}
interface Store {trusted:Record<string,string>;disabled:string[];off:boolean}
/** Who and where an event happens; `mode` is read only when a hook is about to run (no cost for a run without hooks). */
export interface HookContext {sandbox?:boolean;sessionId:string;transcriptPath:string;cwd:string;projectHooks:boolean;permissionMode?:string;mode?:()=>Promise<string>}

const sha256=(text:string)=>createHash('sha256').update(text).digest('hex');
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const oneLine=(text:string)=>text.replace(/\s+/g,' ').trim();
const isRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const realOr=(path:string)=>{try{return realpathSync(path);}catch{return resolve(path);}};
/** AgentOS permission modes in Claude Code's words (the input also carries the AgentOS name). */
export const ccPermissionMode=(mode:string)=>({manual:'default',auto:'auto',edits:'acceptEdits',plan:'plan',full:'bypassPermissions'} as Record<string,string>)[mode]??mode;

/** The environment a hook gets: nothing of the service's own (keys, tokens, database urls), only what a shell needs. */
export function hookEnvironment(cwd:string,event:HookEvent):Record<string,string>{
 let user='';try{user=userInfo().username;}catch{user=process.env.USER??'';}
 const lang=process.env.LANG&&/^[\w.@-]{1,40}$/.test(process.env.LANG)?process.env.LANG:'en_US.UTF-8';
 const path=(process.env.PATH??'').split(':').filter(part=>part.startsWith('/')).join(':')||'/usr/bin:/bin:/usr/sbin:/sbin';
 return {PATH:path,HOME:homedir(),USER:user,LOGNAME:user,SHELL:'/bin/sh',LANG:lang,TMPDIR:tmpdir(),CLAUDE_PROJECT_DIR:cwd,AGENTOS_PROJECT_DIR:cwd,AGENTOS_HOOK_EVENT:event};
}

/** A matcher in Claude Code's sense: empty or `*` matches everything, otherwise a regular expression over the whole value (a plain name matches exactly). */
export function hookMatches(matcher:string,values:readonly string[]):boolean{
 const pattern=matcher.trim();
 if(!pattern||pattern==='*')return true;
 let regex:RegExp|null=null;
 try{regex=new RegExp('^(?:'+pattern+')$');}catch{regex=null;}
 return values.some(value=>regex?regex.test(value):value===pattern);
}

/** Reads the `hooks` object of a settings.json / hooks.json text. */
export function parseHookFile(text:string,file:string,source:HookSourceKind,disabled:ReadonlySet<string>=new Set()):{handlers:HookHandler[];unsupported:string[];problem?:string}{
 let data:unknown;
 try{data=JSON.parse(text);}catch(error){return {handlers:[],unsupported:[],problem:'JSON을 읽을 수 없습니다: '+(error instanceof Error?error.message:String(error))};}
 const hooks=isRecord(data)?data.hooks:undefined;
 if(hooks===undefined)return {handlers:[],unsupported:[]};
 if(!isRecord(hooks))return {handlers:[],unsupported:[],problem:'"hooks"는 객체여야 합니다.'};
 const handlers:HookHandler[]=[],unsupported:string[]=[];
 for(const [event,groups] of Object.entries(hooks)){
  if(!(hookEvents as readonly string[]).includes(event)){unsupported.push(event);continue;}
  if(!Array.isArray(groups))continue;
  for(const group of groups){
   if(!isRecord(group))continue;
   const matcher=typeof group.matcher==='string'?group.matcher:'';
   for(const handler of Array.isArray(group.hooks)?group.hooks:[]){
    if(!isRecord(handler)||handler.type!=='command'||typeof handler.command!=='string'||!handler.command.trim()){unsupported.push(event+':'+String(isRecord(handler)?handler.type??'?':'?'));continue;}
    const raw=Number(handler.timeout),timeoutSec=Number.isFinite(raw)&&raw>0?Math.min(raw,hookLimits.maxTimeoutSec):hookLimits.defaultTimeoutSec;
    const command=handler.command,id='hk-'+sha256(source+'\0'+file+'\0'+event+'\0'+matcher+'\0'+command).slice(0,12);
    handlers.push({id,event:event as HookEvent,matcher,command,timeoutSec,source,file,disabled:disabled.has(id)});
   }
  }
 }
 return {handlers,unsupported};
}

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

/** Runs one command hook: JSON on stdin, minimal environment, timeout (the whole process group), output capped. */
export async function runHookCommand(handler:HookHandler,input:string,cwd:string,signal?:AbortSignal):Promise<HookExecution>{
 const started=Date.now();
 return new Promise(done=>{
  let stdout='',stderr='',outBytes=0,errBytes=0,timedOut=false,settled=false,error:string|undefined;
  const finish=(exitCode:number|null)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);done({handler,exitCode,timedOut,durationMs:Date.now()-started,stdout,stderr,...error?{error}:{}});};
  let spawned:ReturnType<typeof spawn>|undefined;
  try{spawned=spawn('/bin/sh',['-c',handler.command],{cwd,env:hookEnvironment(cwd,handler.event),stdio:['pipe','pipe','pipe'],detached:true});}
  catch(caught){error=caught instanceof Error?caught.message:String(caught);}
  if(!spawned){settled=true;done({handler,exitCode:null,timedOut:false,durationMs:Date.now()-started,stdout:'',stderr:'',error:error??'spawn failed'});return;}
  const child=spawned;
  const kill=(sig:NodeJS.Signals)=>{try{if(child.pid)process.kill(-child.pid,sig);}catch{try{child.kill(sig);}catch{/* gone */}}};
  const stop=()=>{kill('SIGTERM');setTimeout(()=>kill('SIGKILL'),1500).unref();};
  const timer=setTimeout(()=>{timedOut=true;stop();},handler.timeoutSec*1000);
  const abort=()=>stop();
  signal?.addEventListener('abort',abort,{once:true});
  child.stdout?.on('data',(chunk:Buffer)=>{if(outBytes<hookLimits.outputBytes)stdout+=chunk.subarray(0,hookLimits.outputBytes-outBytes).toString('utf8');outBytes+=chunk.length;});
  child.stderr?.on('data',(chunk:Buffer)=>{if(errBytes<hookLimits.outputBytes)stderr+=chunk.subarray(0,hookLimits.outputBytes-errBytes).toString('utf8');errBytes+=chunk.length;});
  child.on('error',caught=>{error=caught.message;finish(null);});
  child.on('close',code=>finish(timedOut?null:code));
  child.stdin?.on('error',()=>undefined);
  child.stdin?.end(input);
 });
}

/** Folds the results of one event's hooks into what the agent does next (Claude Code's rules; deny > ask > allow). */
export function foldHookResults(event:HookEvent,results:readonly HookExecution[]):HookOutcome{
 const outcome:HookOutcome={ran:results.length,block:null,decision:null,reason:'',updatedInput:null,context:'',stop:null,messages:[],line:''};
 const blocks:string[]=[],contexts:string[]=[],reasons:string[]=[],parts:string[]=[];
 const rank={allow:1,ask:2,deny:3} as const;
 const decide=(decision:'allow'|'deny'|'ask',reason:string)=>{if(!outcome.decision||rank[decision]>rank[outcome.decision])outcome.decision=decision;if(reason)reasons.push(reason);};
 for(const result of results){
  const name=clip(oneLine(result.handler.command),60);
  if(result.timedOut){outcome.messages.push('훅 시간 초과('+result.handler.timeoutSec+'초): '+name);parts.push('시간 초과');continue;}
  if(result.exitCode===null){outcome.messages.push('훅 실행 실패: '+name+(result.error?' ('+result.error+')':''));parts.push('실행 실패');continue;}
  if(result.exitCode===2){
   const reason=result.stderr.trim()||'훅이 막았습니다 (종료 코드 2).';
   if(event==='PreToolUse')decide('deny',reason);
   else if(event==='PostToolUse'||event==='UserPromptSubmit'||event==='Stop'||event==='SubagentStop')blocks.push(reason);
   else outcome.messages.push(reason);
   parts.push('차단(2)');
   continue;
  }
  if(result.exitCode!==0){outcome.messages.push('훅 경고(종료 코드 '+result.exitCode+'): '+(oneLine(result.stderr)||name));parts.push('경고('+result.exitCode+')');continue;}
  const text=result.stdout.trim();
  let json:Record<string,unknown>|null=null;
  if(text.startsWith('{')){try{const parsed=JSON.parse(text) as unknown;json=isRecord(parsed)?parsed:null;}catch{json=null;}}
  if(!json){
   if(text&&(event==='UserPromptSubmit'||event==='SessionStart'))contexts.push(text);
   parts.push('통과');
   continue;
  }
  const specific:Record<string,unknown>=isRecord(json.hookSpecificOutput)?json.hookSpecificOutput:{};
  if(json.continue===false)outcome.stop=typeof json.stopReason==='string'&&json.stopReason.trim()?json.stopReason.trim():'훅이 실행을 멈췄습니다.';
  if(typeof json.systemMessage==='string'&&json.systemMessage.trim())outcome.messages.push(json.systemMessage.trim());
  const reason=typeof json.reason==='string'?json.reason.trim():'';
  let said='통과';
  if(event==='PreToolUse'){
   const permission=specific.permissionDecision,why=typeof specific.permissionDecisionReason==='string'?specific.permissionDecisionReason.trim():reason;
   if(permission==='deny'||permission==='ask'||permission==='allow'){decide(permission,why);said=permission;}
   else if(json.decision==='block'){decide('deny',why);said='deny';}
   else if(json.decision==='approve'){decide('allow',why);said='allow';}
   const updated=isRecord(specific.updatedInput)?specific.updatedInput:isRecord(json.updatedInput)?json.updatedInput:null;
   if(updated){outcome.updatedInput={...outcome.updatedInput??{},...updated};said+=' · 입력 수정';}
  }else if(json.decision==='block'){blocks.push(reason||'훅이 막았습니다.');said='차단';}
  const extra=typeof specific.additionalContext==='string'?specific.additionalContext.trim():'';
  if(extra){contexts.push(extra);said+=' · 맥락';}
  if(outcome.stop)said+=' · 중지';
  parts.push(said);
 }
 if(blocks.length)outcome.block=blocks.join('\n');
 if(outcome.decision==='deny'&&!outcome.block)outcome.block=reasons.join('\n')||'PreToolUse 훅이 이 호출을 막았습니다.';
 outcome.reason=reasons.join('\n');
 outcome.context=clip(contexts.join('\n\n'),hookLimits.contextChars);
 outcome.line=results.length?event+' 훅 '+results.length+'개: '+parts.join(', ')+(outcome.block?' — '+clip(oneLine(outcome.block),120):outcome.messages.length?' — '+clip(oneLine(outcome.messages[0]!),120):''):'';
 return outcome;
}

/** The hooks of this AgentOS: where they are read from, which may run, and what they did lately. */
export class LifecycleHooks {
 /** Optional metadata-only observer; hook execution never waits for housekeeping disk I/O. */
 usageObserver?: (id:string,at:string,failed:boolean)=>void;
 readonly globalPath:string;
 private readonly storePath:string;
 private readonly recentRuns:HookRunRecord[]=[];
 private readonly folders=new Set<string>();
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
   const trusted=isRecord(data.trusted)?Object.fromEntries(Object.entries(data.trusted).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{};
   return {trusted,disabled:Array.isArray(data.disabled)?data.disabled.filter((item):item is string=>typeof item==='string'):[],off:data.off===true};
  }catch{return {trusted:{},disabled:[],off:false};}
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
  const view=await this.readFileView(file,'project',await this.store());
  if(trusted&&view.hash!==hash)throw Object.assign(new Error('파일이 그사이 바뀌었습니다. 다시 확인한 뒤 승인하세요.'),{code:'hook_changed'});
  await this.update(store=>{if(trusted)store.trusted[file]=hash;else delete store.trusted[file];});
  return this.readFileView(file,'project',await this.store());
 }
 /** The settings screen adds a hook to the global file (created 0600 when missing; other keys and hooks are kept as they are). */
 async addGlobal(hook:{event:HookEvent;matcher:string;command:string;timeoutSec?:number}):Promise<HookHandler|undefined>{
  return this.editGlobal(data=>{
   const hooks=isRecord(data.hooks)?data.hooks:(data.hooks={});
   const groups=Array.isArray(hooks[hook.event])?hooks[hook.event] as unknown[]:(hooks[hook.event]=[]) as unknown[];
   const entry={type:'command',command:hook.command,...hook.timeoutSec?{timeout:Math.min(Math.max(1,Math.round(hook.timeoutSec)),hookLimits.maxTimeoutSec)}:{}};
   const group=groups.find(item=>isRecord(item)&&(item.matcher??'')===hook.matcher&&Array.isArray(item.hooks));
   if(isRecord(group))(group.hooks as unknown[]).push(entry);
   else groups.push({...hook.matcher?{matcher:hook.matcher}:{},hooks:[entry]});
  },hook);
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
      const same=isRecord(handler)&&typeof handler.command==='string'&&'hk-'+sha256('global\0'+this.globalPath+'\0'+event+'\0'+matcher+'\0'+handler.command).slice(0,12)===id;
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
 private async editGlobal(change:(data:Record<string,unknown>)=>void,added?:{event:HookEvent;matcher:string;command:string}):Promise<HookHandler|undefined>{
  const result=this.writing.then(async()=>{
   const view=await this.readFileView(this.globalPath,'global',await this.store());
   if(view.status==='refused'||view.status==='invalid')throw Object.assign(new Error('전역 훅 파일을 고칠 수 없습니다: '+(view.problem??view.status)),{code:'hook_refused'});
   let data:Record<string,unknown>={};
   if(view.status!=='missing'){const parsed=JSON.parse(await readFile(this.globalPath,'utf8')) as unknown;data=isRecord(parsed)?parsed:{};}
   change(data);
   const text=JSON.stringify(data,null,2)+'\n';
   if(Buffer.byteLength(text)>hookLimits.fileBytes)throw Object.assign(new Error('전역 훅 파일이 너무 커집니다.'),{code:'hook_refused'});
   const temp=this.globalPath+'.'+process.pid+'.tmp';
   await writeFile(temp,text,{mode:0o600});await rename(temp,this.globalPath);
   const after=parseHookFile(text,this.globalPath,'global');
   return added?after.handlers.find(item=>item.event===added.event&&item.matcher===added.matcher&&item.command===added.command):undefined;
  });
  this.writing=result.then(()=>undefined,()=>undefined);
  return result;
 }
 async setDisabled(id:string,disabled:boolean){await this.update(store=>{store.disabled=store.disabled.filter(item=>item!==id);if(disabled)store.disabled.push(id);});}
 async setOff(off:boolean){await this.update(store=>{store.off=off;});}
 recent(limit=50){return this.recentRuns.slice(-limit).reverse();}
 /** The project files of a working folder, in the order they are read. */
 projectFiles(cwd:string){const base=realOr(cwd);return [join(base,'.claude','settings.json'),join(base,'.agents','settings.json'),join(base,'.agents','hooks.json')];}
 private async readFileView(path:string,kind:HookSourceKind,store:Store):Promise<HookFileView>{
  const disabled=new Set(store.disabled);
  let info:Stats;
  try{info=await lstat(path);}catch{return {path,kind,status:'missing',hash:null,handlers:[],unsupported:[]};}
  if(kind==='global'){
   const uid=this.options.uid??process.getuid?.();
   if(this.exposed)return {path,kind,status:'refused',hash:null,problem:'에이전트 작업 폴더 안에 있어 에이전트가 고칠 수 있으므로 쓰지 않습니다.',handlers:[],unsupported:[]};
   if(info.isSymbolicLink()||!info.isFile())return {path,kind,status:'refused',hash:null,problem:'일반 파일이 아닙니다(심볼릭 링크 불가).',handlers:[],unsupported:[]};
   if(uid!==undefined&&info.uid!==uid)return {path,kind,status:'refused',hash:null,problem:'AgentOS를 실행하는 사용자 소유가 아닙니다.',handlers:[],unsupported:[]};
   if((info.mode&0o077)!==0)return {path,kind,status:'refused',hash:null,problem:'권한이 '+(info.mode&0o777).toString(8)+'입니다. chmod 600 으로 소유자만 읽고 쓰게 하세요.',handlers:[],unsupported:[]};
  }
  if(info.size>hookLimits.fileBytes)return {path,kind,status:'invalid',hash:null,problem:'파일이 너무 큽니다.',handlers:[],unsupported:[]};
  let text:string;
  try{text=await readFile(path,'utf8');}catch(error){return {path,kind,status:'invalid',hash:null,problem:error instanceof Error?error.message:String(error),handlers:[],unsupported:[]};}
  const hash=sha256(text),parsed=parseHookFile(text,path,kind,disabled);
  if(parsed.problem)return {path,kind,status:'invalid',hash,problem:parsed.problem,handlers:[],unsupported:[]};
  const status:HookFileStatus=kind==='global'?'active':store.trusted[path]===hash?'active':store.trusted[path]?'changed':'pending';
  return {path,kind,status,hash,handlers:parsed.handlers,unsupported:parsed.unsupported};
 }
 /** Every source for a folder (global first), with its state; `projectHooks` false leaves project files out. */
 async files(cwd:string|undefined,projectHooks=true):Promise<{store:Store;files:HookFileView[]}>{
  const store=await this.store(),files=[await this.readFileView(this.globalPath,'global',store)];
  if(cwd&&projectHooks)for(const path of this.projectFiles(cwd)){const view=await this.readFileView(path,'project',store);if(view.status!=='missing')files.push(view);}
  return {store,files};
 }
 /** For the settings screen and /hooks: every known folder (the workspace, folders runs used, `cwd`). */
 async listing(cwd?:string):Promise<HookListing>{
  if(cwd)this.folders.add(realOr(cwd));
  const store=await this.store(),seen=new Set<string>(),files:HookFileView[]=[await this.readFileView(this.globalPath,'global',store)];
  for(const folder of this.folders)for(const path of this.projectFiles(folder)){if(seen.has(path))continue;seen.add(path);const view=await this.readFileView(path,'project',store);if(view.status!=='missing')files.push(view);}
  return {off:store.off,globalPath:this.globalPath,files,recent:this.recent(50),events:hookEvents};
 }
 /** The hooks that run for an event now: active sources, not switched off, matching; the same command once. */
 async select(event:HookEvent,context:Pick<HookContext,'cwd'|'projectHooks'>,matchValues:readonly string[]|null):Promise<HookHandler[]>{
  this.folders.add(realOr(context.cwd));
  const {store,files}=await this.files(context.cwd,context.projectHooks);
  if(store.off)return [];
  const chosen:HookHandler[]=[],commands=new Set<string>();
  for(const file of files){
   if(file.status!=='active')continue;
   for(const handler of file.handlers){
    if(handler.event!==event||handler.disabled)continue;
    if(matchValues&&!hookMatches(handler.matcher,matchValues))continue;
    if(commands.has(handler.command))continue;
    commands.add(handler.command);chosen.push(handler);
   }
  }
  return chosen;
 }
 /** Runs the hooks of an event and folds what they said; nothing runs (and nothing is spent) without a matching hook. */
 async run(event:HookEvent,context:HookContext,extra:Record<string,unknown>,options:{match?:readonly string[]|null;tool?:string;signal?:AbortSignal}={}):Promise<HookOutcome>{
  const handlers=await this.select(event,context,options.match??null).catch(error=>{this.options.onError?.(error);return [] as HookHandler[];});
  if(!handlers.length)return foldHookResults(event,[]);
  // A local hook may interpret a remote path as local. Do not invoke it, and do not silently skip a required PreToolUse check.
  if(context.sandbox){const reason='로컬 수명주기 훅은 원격 샌드박스 도구에 적용할 수 없습니다.';return {...foldHookResults(event,[]),ran:handlers.length,block:reason,decision:'deny',stop:reason,line:reason};}
  const mode=context.permissionMode??(context.mode?await context.mode().catch(()=>''):'');
  const input=JSON.stringify({session_id:context.sessionId,transcript_path:context.transcriptPath,cwd:context.cwd,...mode?{permission_mode:ccPermissionMode(mode),agentos_permission_mode:mode}:{},hook_event_name:event,...extra});
  const results=await Promise.all(handlers.map(handler=>runHookCommand(handler,input,context.cwd,options.signal)));
  const outcome=foldHookResults(event,results);
  for(const result of results)this.record(event,result,context,options.tool);
  return outcome;
 }
 private record(event:HookEvent,result:HookExecution,context:HookContext,tool?:string){
  const one=foldHookResults(event,[result]);
  const outcome=result.timedOut?'timeout':result.exitCode===null?'error':result.exitCode===2?'block':result.exitCode!==0?'warning':one.decision??(one.block?'block':one.stop?'stop':'ok');
  const message=clip(oneLine(result.timedOut?'시간 초과':result.error??(result.exitCode===0?one.block||one.reason||one.context||one.stop||one.messages[0]||'':result.stderr)),hookLimits.messagePreview);
  this.recentRuns.push({at:new Date().toISOString(),event,source:result.handler.source,file:result.handler.file,hookId:result.handler.id,command:clip(result.handler.command,hookLimits.commandPreview),matcher:result.handler.matcher,...tool?{tool}:{},sessionId:context.sessionId,exitCode:result.exitCode,timedOut:result.timedOut,durationMs:result.durationMs,outcome,message});
  this.usageObserver?.(result.handler.id,this.recentRuns.at(-1)!.at,result.timedOut||result.exitCode===null||(result.exitCode!==0&&result.exitCode!==2));
  if(this.recentRuns.length>hookLimits.recent)this.recentRuns.splice(0,this.recentRuns.length-hookLimits.recent);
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
 /** The hooks of one run (native-agent.ts runAgent). */
 forRun(init:{sandbox?:boolean;sessionId:string;transcriptPath:string;cwd:string;projectHooks:()=>boolean;subagent:boolean;permissionMode:()=>Promise<string>;signal?:AbortSignal}){return new HookRun(this,init);}
 /** `/hooks`: read only, the same as the settings screen. */
 async commandText(cwd:string):Promise<string>{
  const view=await this.listing(cwd),lines:string[]=['**수명주기 훅**'+(view.off?' — 지금 모두 꺼져 있습니다':'')];
  const label:Record<HookFileStatus,string>={active:'적용 중',pending:'승인 대기',changed:'바뀜 · 다시 승인 필요',refused:'거부됨',invalid:'읽을 수 없음',missing:'없음'};
  for(const file of view.files){
   lines.push('- '+(file.kind==='global'?'전역':'프로젝트')+' `'+file.path+'` — '+label[file.status]+(file.problem?' ('+file.problem+')':''));
   for(const handler of file.handlers)lines.push('  - '+handler.event+(handler.matcher?' ['+handler.matcher+']':'')+': `'+clip(oneLine(handler.command),80)+'`'+(handler.disabled?' (꺼짐)':''));
  }
  const recent=view.recent.slice(0,5);
  if(recent.length){lines.push('','최근 실행:');for(const item of recent)lines.push('- '+item.event+(item.tool?' '+item.tool:'')+' → '+item.outcome+(item.exitCode!==null?' (종료 '+item.exitCode+')':'')+(item.message?' — '+clip(item.message,80):''));}
  lines.push('','승인·끄기는 웹 설정 → 훅에서 합니다. 형식은 docs/hooks.md를 보세요.');
  return lines.join('\n');
 }
}

/** One run's hooks: the common input, the lines for the tool events, and the guard against a Stop hook that never lets go. */
export class HookRun {
 /** One line per tool call a hook spoke about (tool.result `hook`). */
 readonly lines=new Map<string,string>();
 private readonly before=new Map<string,string>();
 private stopActive=false;
 private continues=0;
 private started=false;
 constructor(private readonly hooks:LifecycleHooks,private readonly init:{sandbox?:boolean;sessionId:string;transcriptPath:string;cwd:string;projectHooks:()=>boolean;subagent:boolean;permissionMode:()=>Promise<string>;signal?:AbortSignal}){}
 private async context():Promise<HookContext>{
  return {sandbox:this.init.sandbox,sessionId:this.init.sessionId,transcriptPath:this.init.transcriptPath,cwd:this.init.cwd,projectHooks:this.init.projectHooks(),mode:this.init.permissionMode};
 }
 private options(tool?:string,match?:readonly string[]|null){return {...match!==undefined?{match}:{},...tool?{tool}:{},...this.init.signal?{signal:this.init.signal}:{}};}
 private note(id:string,line:string){if(!line)return;const before=this.lines.get(id);this.lines.set(id,before?before+' · '+line:line);}
 /** Before a call: deny/exit 2 blocks, updatedInput changes `args` in place, ask asks for a card; allow changes nothing. */
 async preToolUse(toolCall:{id:string;name:string},args:unknown):Promise<{block?:string;ask?:string;changed?:boolean}>{
  const context=await this.context();
  const outcome=await this.hooks.run('PreToolUse',context,{tool_name:toolCall.name,tool_input:hookToolInput(toolCall.name,args,context.cwd),tool_use_id:toolCall.id},this.options(toolCall.name,[toolCall.name,...hookToolAliases[toolCall.name]??[]]));
  if(!outcome.ran)return {};
  this.note(toolCall.id,outcome.line);
  if(outcome.decision==='deny'||outcome.block||outcome.stop)return {block:'A PreToolUse hook of the owner refused this call: '+(outcome.block??outcome.stop??'')+'\nDo not run it another way; change the approach or tell the requester.'};
  const changed=!!outcome.updatedInput&&applyUpdatedInput(toolCall.name,args,outcome.updatedInput);
  if(outcome.context)this.before.set(toolCall.id,outcome.context);
  if(outcome.decision==='ask')return {ask:'훅이 이 호출을 실행하기 전에 확인을 요청했습니다'+(outcome.reason?': '+clip(oneLine(outcome.reason),300):'.'),...changed?{changed}:{}};
  return changed?{changed}:{};
 }
 askRefused(state:string,reason?:string){return (state==='refused'?'The requester did not approve this call a PreToolUse hook asked about; do not run it another way.':'Nobody approved this call a PreToolUse hook asked about in time, so it was not run.')+(reason?' Their reason: "'+reason+'"':'');}
 /** After a call: what the hooks add for the model (a block reason, additionalContext); `stop` ends the run after this batch. */
 async postToolUse(toolCall:{id:string;name:string},args:unknown,result:unknown,isError:boolean):Promise<{text:string;stop:string|null}>{
  const earlier=this.before.get(toolCall.id)??'';this.before.delete(toolCall.id);
  const context=await this.context();
  const outcome=await this.hooks.run('PostToolUse',context,{tool_name:toolCall.name,tool_input:hookToolInput(toolCall.name,args,context.cwd),tool_response:{content:textOfResult(result),is_error:isError,...isRecord(result)&&isRecord(result.details)&&typeof result.details.exitCode==='number'?{exit_code:result.details.exitCode}:{}},tool_use_id:toolCall.id},this.options(toolCall.name,[toolCall.name,...hookToolAliases[toolCall.name]??[]]));
  this.note(toolCall.id,outcome.line);
  const parts=[earlier&&'PreToolUse hook context: '+earlier,outcome.block&&'PostToolUse hook feedback (the call already ran): '+outcome.block,outcome.context&&'PostToolUse hook context: '+outcome.context,outcome.stop&&'A hook stopped the run: '+outcome.stop].filter(Boolean);
  return {text:parts.join('\n'),stop:outcome.stop};
 }
 /** SessionStart (a new conversation, or the first run of one since AgentOS started) and UserPromptSubmit, before the model reads the message. */
 async beforePrompt(prompt:string,{fresh,seen}:{fresh:boolean;seen:boolean}):Promise<{block?:string;text:string}>{
  const context=await this.context(),extra:string[]=[];
  if(!this.started&&(fresh||!seen)){
   this.started=true;
   const source=fresh?'startup':'resume';
   const start=await this.hooks.run('SessionStart',context,{source},this.options(undefined,[source]));
   if(start.stop)return {block:'⛔ SessionStart 훅이 실행을 멈췄습니다: '+start.stop,text:''};
   if(start.context)extra.push(start.context);
  }
  const submit=await this.hooks.run('UserPromptSubmit',context,{prompt},this.options());
  if(submit.block||submit.stop)return {block:'⛔ UserPromptSubmit 훅이 이 메시지를 막았습니다: '+(submit.block??submit.stop),text:''};
  if(submit.context)extra.push(submit.context);
  return {text:extra.length?'\n\n[AgentOS] 소유자의 훅이 덧붙인 맥락:\n'+extra.join('\n\n'):''};
 }
 /** Stop / SubagentStop: the text to send the agent back with, or null to let it stop. */
 async stop(message:unknown):Promise<string|null>{
  if(this.continues>=hookLimits.stopContinues)return null;
  const context=await this.context(),event:HookEvent=this.init.subagent?'SubagentStop':'Stop';
  const outcome=await this.hooks.run(event,context,{stop_hook_active:this.stopActive,last_assistant_message:textOfMessage(message)},this.options());
  if(!outcome.ran||outcome.stop||!outcome.block){this.stopActive=false;return null;}
  this.stopActive=true;this.continues++;
  return '[AgentOS] '+event+' 훅이 아직 끝내지 말라고 했습니다('+this.continues+'/'+hookLimits.stopContinues+'). 이유:\n'+outcome.block+'\n이를 해결한 뒤 완전한 최종 답을 다시 쓰세요.';
 }
 /** PreCompact: told before a summary; what it says does not hold the summary back (docs/hooks.md §7). */
 async preCompact(trigger:'manual'|'auto',focus?:string){
  const context=await this.context();
  await this.hooks.run('PreCompact',context,{trigger,custom_instructions:focus??''},this.options(undefined,[trigger]));
 }
}
