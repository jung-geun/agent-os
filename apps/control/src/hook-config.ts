import {createHash} from 'node:crypto';
import {readHookCondition} from './hook-conditions.ts';

/*
 * The configuration of lifecycle hooks (lifecycle-hooks.ts, docs/hooks.md): the events and handler types AgentOS knows, and reading the
 * `hooks` object of a Claude Code settings.json / hooks.json. What a file asks for and AgentOS cannot do is listed, never guessed.
 */

export const hookEvents=['PreToolUse','PostToolUse','PostToolUseFailure','PostToolBatch','PermissionRequest','PermissionDenied','UserPromptSubmit','UserPromptExpansion','Stop','SubagentStart','SubagentStop','StopFailure','Interrupt','SessionStart','SessionEnd','InstructionsLoaded','PreCompact','PostCompact','PreModelSwitch','PostModelSwitch','TaskCreated','TaskCompleted','WorktreeCreate','WorktreeRemove','ConfigChange','Notification'] as const;
export type HookEvent=typeof hookEvents[number];
/** What versions before 0.1.52 ran: a project file approved for these alone needs no new approval. */
const firstEvents:ReadonlySet<string>=new Set(['PreToolUse','PostToolUse','UserPromptSubmit','Stop','SubagentStop','SessionStart','SessionEnd','PreCompact','Notification']);
export const hookTypes=['command','http','mcp_tool','prompt','agent'] as const;
export type HookType=typeof hookTypes[number];
export type HookSourceKind='global'|'project';
export const hookLimits={
 /** Claude Code's defaults; `maxTimeoutSec` is AgentOS's own upper bound. */
 defaultTimeoutSec:600,maxTimeoutSec:600,promptTimeoutSec:30,agentTimeoutSec:60,sessionEndTimeoutSec:1.5,sessionEndMaxSec:60,
 outputBytes:64*1024,contextChars:10_000,previewChars:2_000,fileBytes:256*1024,recent:200,stopContinues:5,commandPreview:200,messagePreview:300,
 /** Background (`async`) hooks at once, and wakes of a resting conversation between two messages of a person. */
 asyncPerSession:4,asyncTotal:16,rewakes:3,
 /** Prompt and agent hooks at once; turns of an agent hook; how long output held open by a child is waited for. */
 modelHooks:12,agentTurns:12,drainMs:10_000,statusAfterMs:1_000,
 /** The settings screen's 시험 (LifecycleHooks.test) ends a hook after this long. */
 testSec:20,
} as const;
const toolEvents:ReadonlySet<string>=new Set(['PreToolUse','PostToolUse','PostToolUseFailure','PermissionRequest','PermissionDenied']);
/** Events with a tool call: `if` is read for these alone. */
export const isToolEvent=(event:string)=>toolEvents.has(event);
/** Events prompt and agent hooks may judge (PermissionRequest: prompt only). UserPromptExpansion is left out: it has no run its model use could be counted for. */
const judgedEvents:ReadonlySet<string>=new Set(['PermissionDenied','PermissionRequest','PostToolBatch','PostToolUse','PostToolUseFailure','PreToolUse','Stop','SubagentStop','TaskCompleted','TaskCreated','UserPromptSubmit']);
const shortEvents:ReadonlySet<string>=new Set(['UserPromptSubmit','Interrupt','PreModelSwitch','PostModelSwitch']);

export interface HookHandler {
 id:string;event:HookEvent;matcher:string;type:HookType;
 /** The shell command or executable; for the other types what is shown: the URL, server and tool, or prompt. */
 command:string;
 timeoutSec:number;source:HookSourceKind;file:string;disabled:boolean;
 /** The id versions before 0.1.52 gave it, when it differs. */
 priorId?:string;
 retryOnFailure?:true;args?:string[];condition?:string;background?:'async'|'rewake';statusMessage?:string;onFailure?:'block';
 url?:string;headers?:Record<string,string>;allowedEnvVars?:string[];
 server?:string;tool?:string;input?:Record<string,unknown>;
 prompt?:string;model?:string;continueOnBlock?:boolean;
}
/** Top-level keys next to `hooks`. All but disableAllHooks count in the owner's global file alone. */
export interface HookPolicy {disableAll:boolean;httpUrls:string[]|null;httpEnvVars:string[]|null;env:Record<string,string>}
export interface ParsedHookFile {handlers:HookHandler[];unsupported:string[];problem?:string;policy:HookPolicy;/** Uses something versions before 0.1.52 skipped or did not know. */extended:boolean}

const sha256=(text:string)=>createHash('sha256').update(text).digest('hex');
const isRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const strings=(value:unknown):value is string[]=>Array.isArray(value)&&value.every(item=>typeof item==='string');
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):isRecord(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const plainKeys=new Set(['type','command','timeout']);
const plainHandler=(raw:Record<string,unknown>)=>raw.type==='command'&&Object.keys(raw).every(key=>plainKeys.has(key));

/** A hook's id. A plain command keeps the id earlier versions gave it, so switching it off means the same to both during an update. */
export function hookId(source:HookSourceKind,file:string,event:string,matcher:string,raw:Record<string,unknown>,prior=plainHandler(raw)):string{
 const {timeout:_timeout,statusMessage:_status,...what}=raw;
 return 'hk-'+sha256(source+'\0'+file+'\0'+event+'\0'+matcher+'\0'+(prior?String(raw.command):JSON.stringify(canonical(what)))).slice(0,12);
}
/** What a hook runs, for people. */
export function hookLabel(handler:Pick<HookHandler,'command'|'args'>):string{
 return handler.args?.length?[handler.command,...handler.args.map(arg=>/^[\w@%+=:,./${}-]+$/.test(arg)?arg:JSON.stringify(arg))].join(' '):handler.command;
}
/** Two files naming the same handler run it once. */
export function hookIdentity(handler:HookHandler):string{
 const {id:_id,priorId:_prior,event:_event,matcher:_matcher,source:_source,file:_file,disabled:_disabled,timeoutSec:_timeout,statusMessage:_status,...what}=handler;
 return JSON.stringify(canonical(what));
}
export function hookTimeout(event:HookEvent,type:HookType,raw:unknown):number{
 const asked=Number(raw),max=event==='SessionEnd'?hookLimits.sessionEndMaxSec:hookLimits.maxTimeoutSec;
 if(raw!==void 0&&raw!==null&&Number.isFinite(asked)&&asked>0)return Math.min(asked,max);
 if(event==='SessionEnd')return hookLimits.sessionEndTimeoutSec;
 if(type==='prompt')return hookLimits.promptTimeoutSec;
 if(type==='agent')return hookLimits.agentTimeoutSec;
 return shortEvents.has(event)?30:hookLimits.defaultTimeoutSec;
}

type Fields=Omit<HookHandler,'id'|'priorId'|'event'|'matcher'|'timeoutSec'|'source'|'file'|'disabled'>;
/** The fields of one handler, or why it cannot run. */
export function readHookHandler(event:HookEvent,raw:unknown):Fields|{problem:string}{
 if(!isRecord(raw))return {problem:'?'};
 const type=String(raw.type??'?') as HookType;
 if(!(hookTypes as readonly string[]).includes(type))return {problem:type};
 if(event==='SessionStart'&&type!=='command'&&type!=='mcp_tool')return {problem:type+' (이 이벤트는 command·mcp_tool만)'};
 if((type==='prompt'||type==='agent')&&(!judgedEvents.has(event)||type==='agent'&&event==='PermissionRequest'))return {problem:type+' (이 이벤트에서는 쓸 수 없음)'};
 if(raw.if!==void 0&&(typeof raw.if!=='string'||!readHookCondition(raw.if)))return {problem:type+' (if를 읽을 수 없음)'};
 if(raw.onFailure!==void 0&&raw.onFailure!=='block'&&raw.onFailure!=='continue')return {problem:type+' (onFailure는 block 또는 continue)'};
 const common={
  type,...typeof raw.if==='string'?{condition:raw.if.trim()}:{},...typeof raw.statusMessage==='string'&&raw.statusMessage.trim()?{statusMessage:raw.statusMessage.trim().slice(0,200)}:{},
  ...raw.onFailure==='block'&&type!=='prompt'&&type!=='agent'?{onFailure:'block' as const}:{},
 };
 const text=(key:string)=>{const value=raw[key];return typeof value==='string'&&value.trim()?value:null;};
 if(type==='command'){
  const command=text('command');
  if(!command)return {problem:'command (명령 없음)'};
  if(raw.args!==void 0&&!strings(raw.args))return {problem:'command (args는 문자열 배열)'};
  if(raw.args===void 0&&raw.shell!==void 0&&raw.shell!=='bash')return {problem:'command (shell '+String(raw.shell)+')'};
  const background=event==='Interrupt'?null:raw.asyncRewake===true?'rewake' as const:raw.async===true?'async' as const:null;
  return {...common,command,...raw.retryOnFailure===true&&background==='async'?{retryOnFailure:true as const}:{},...strings(raw.args)?{args:raw.args}:{},...background?{background}:{}};
 }
 if(type==='http'){
  const address=text('url');
  let url:URL;
  try{url=new URL(address??'');}catch{return {problem:'http (url 없음)'};}
  if(url.protocol!=='https:'&&url.protocol!=='http:'||url.username||url.password)return {problem:'http (url은 계정 정보 없는 http·https)'};
  if(raw.headers!==void 0&&!(isRecord(raw.headers)&&Object.values(raw.headers).every(value=>typeof value==='string')))return {problem:'http (headers)'};
  if(raw.allowedEnvVars!==void 0&&!strings(raw.allowedEnvVars))return {problem:'http (allowedEnvVars)'};
  return {...common,command:url.href,url:url.href,...isRecord(raw.headers)?{headers:raw.headers as Record<string,string>}:{},...strings(raw.allowedEnvVars)?{allowedEnvVars:raw.allowedEnvVars}:{}};
 }
 if(type==='mcp_tool'){
  const server=text('server'),tool=text('tool');
  if(!server||!tool)return {problem:'mcp_tool (server·tool 없음)'};
  if(raw.input!==void 0&&!isRecord(raw.input))return {problem:'mcp_tool (input)'};
  return {...common,command:server+' · '+tool,server,tool,...isRecord(raw.input)?{input:raw.input}:{}};
 }
 const prompt=text('prompt'),model=text('model');
 if(!prompt)return {problem:type+' (prompt 없음)'};
 return {...common,command:prompt,prompt,...model?{model}:{},...type==='prompt'&&raw.continueOnBlock===true?{continueOnBlock:true}:{}};
}

const noPolicy=():HookPolicy=>({disableAll:false,httpUrls:null,httpEnvVars:null,env:{}});
/** Reads the `hooks` object of a settings.json / hooks.json text. */
export function parseHookFile(text:string,file:string,source:HookSourceKind,disabled:ReadonlySet<string>=new Set()):ParsedHookFile{
 const none=(problem?:string):ParsedHookFile=>({handlers:[],unsupported:[],policy:noPolicy(),extended:false,...problem?{problem}:{}});
 let data:unknown;
 try{data=JSON.parse(text);}catch(error){return none('JSON을 읽을 수 없습니다: '+(error instanceof Error?error.message:String(error)));}
 if(!isRecord(data))return none();
 const policy:HookPolicy={
  disableAll:data.disableAllHooks===true,
  httpUrls:strings(data.allowedHttpHookUrls)?data.allowedHttpHookUrls:null,httpEnvVars:strings(data.httpHookAllowedEnvVars)?data.httpHookAllowedEnvVars:null,
  env:isRecord(data.env)?Object.fromEntries(Object.entries(data.env).filter((entry):entry is [string,string]=>typeof entry[1]==='string')):{},
 };
 const {hooks}=data;
 if(hooks===void 0)return {...none(),policy,extended:policy.disableAll};
 if(!isRecord(hooks))return none('"hooks"는 객체여야 합니다.');
 const handlers:HookHandler[]=[],unsupported:string[]=[];
 let extended=policy.disableAll;
 for(const [name,groups] of Object.entries(hooks)){
  if(!(hookEvents as readonly string[]).includes(name)){unsupported.push(name);continue;}
  const event=name as HookEvent;
  if(!Array.isArray(groups))continue;
  for(const group of groups){
   if(!isRecord(group))continue;
   const matcher=typeof group.matcher==='string'?group.matcher:'';
   for(const item of Array.isArray(group.hooks)?group.hooks as unknown[]:[]){
    const fields=readHookHandler(event,item);
    if('problem' in fields){unsupported.push(event+':'+fields.problem);continue;}
    const raw=item as Record<string,unknown>,plain=plainHandler(raw),id=hookId(source,file,event,matcher,raw);
    const priorId=!plain&&fields.type==='command'&&firstEvents.has(event)?hookId(source,file,event,matcher,raw,true):null;
    if(!plain||!firstEvents.has(event))extended=true;
    handlers.push({id,...priorId?{priorId}:{},event,matcher,timeoutSec:hookTimeout(event,fields.type,raw.timeout),source,file,disabled:disabled.has(id)||priorId!==null&&disabled.has(priorId),...fields});
   }
  }
 }
 return {handlers,unsupported,policy,extended};
}
