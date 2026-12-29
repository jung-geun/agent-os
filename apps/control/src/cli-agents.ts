import {StringDecoder} from 'node:string_decoder';
import {ReportedReply} from '@agent-os/contracts/native-reply';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {constants,existsSync} from 'node:fs';
import {access,mkdtemp,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {delimiter,dirname,isAbsolute,join} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {CliAgentId,CliAgentSettings,CliAgentStatus,cliAgentDefinitions,cliAgentLimits,type CliAgentDefinition,type CliAgentJob,type CliJobState,type CliAgentList,type CliAgentTestResult,type CliLoginState,type CliOutputFormat,type CliRunResult} from '@agent-os/contracts/cli-agents';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {stdioEnvironment} from './mcp-runtime.ts';
import {resolveNativePath,type NativeToolContext} from './native-agent-tools.ts';
import {requestHeaders} from './settings.ts';
import {compareVersions,downloadInstaller,fetchLatestVersion,installEnvironment,JobLog,parseVersion,type CliOfficialOverride} from './cli-agents-install.ts';

/*
 * CLI-run agents (contracts and vendor sources: packages/contracts/src/cli-agents.ts). AgentOS starts the official, unmodified CLI
 * binary in its documented headless mode with a prompt and reads its stdout; that is all. Terms-of-service boundary:
 *  - never read, copy or reuse a CLI's OAuth tokens or credential files (the CLI reads its own; AgentOS only passes HOME so it can);
 *  - never proxy a CLI's model: the CLI runs whole tasks with its own tools, AgentOS gets the answer text;
 *  - signing in happens in the owner's own terminal (`agy` / `muse`), never through AgentOS.
 * A run gets a minimal environment (mcp-runtime's stdioEnvironment: none of Control's credentials), its own process group (stopping
 * it stops everything it started), a time limit, an output cap and a working directory the caller resolved.
 */

const killGraceMs=2000;
const stderrKeep=8192;
const settingsKey='cli-agents.json';
const statusTtlMs=30_000;
const short=(text:string,max=300)=>{const clean=text.replace(/\s+/g,' ').trim();return clean.length>max?clean.slice(0,max-1)+'…':clean;};
const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const str=(value:unknown)=>typeof value==='string'?value:'';
const expandHome=(path:string,home:string)=>path==='~'?home:path.startsWith('~/')?join(home,path.slice(2)):path;

export interface CliEnvironmentOptions {/** PATH to search (default: Control's PATH). */pathEnv?:string|undefined;/** Home directory (default: os.homedir()). */home?:string|undefined}

/** The binary to run: the owner's configured path, else the first executable on PATH or in the vendor's install directories. */
export async function findCliBinary(definition:CliAgentDefinition,settings:Pick<CliAgentSettings,'binaryPath'>,options:CliEnvironmentOptions={}):Promise<string|null>{
 const executable=async(path:string)=>{try{const info=await stat(path);if(!info.isFile())return false;await access(path,constants.X_OK);return true;}catch{return false;}};
 if(settings.binaryPath)return await executable(settings.binaryPath)?settings.binaryPath:null;
 const home=options.home??homedir();
 const dirs=[...(options.pathEnv??process.env.PATH??'').split(delimiter),...definition.searchDirs.map(dir=>expandHome(dir,home))].filter(dir=>dir&&isAbsolute(dir));
 for(const dir of new Set(dirs)){const path=join(dir,definition.binary);if(await executable(path))return path;}
 return null;
}

/** Control's environment carries credentials: the CLI gets the minimal MCP environment, its own directory on PATH, and only the vendor's documented API-key variable. */
export function cliEnvironment(definition:CliAgentDefinition,binaryPath:string,options:CliEnvironmentOptions={}):Record<string,string>{
 const env=stdioEnvironment({});
 if(options.home)env.HOME=options.home;
 env.PATH=[dirname(binaryPath),options.pathEnv??env.PATH].filter(Boolean).join(delimiter);
 env.TERM='dumb';env.NO_COLOR='1';
 const key=process.env[definition.apiKeyEnv];
 if(key)env[definition.apiKeyEnv]=key;
 return env;
}

export interface BoundedResult {stdout:string;stderr:string;exitCode:number|null;signal:string|null;timedOut:boolean;truncated:boolean;cancelled:boolean;durationMs:number}
/**
 * Runs one process as the leader of its own group, without stdin. Ends it (SIGTERM to the group, SIGKILL after a grace period) on
 * timeout, on abort, or when stdout passes `maxBytes`; whatever it left in its group is stopped when it exits.
 */
export function runBounded(params:{file:string;args:readonly string[];cwd:string;env:Record<string,string>;timeoutMs:number;maxBytes:number;signal?:AbortSignal|undefined;onStop?:(()=>void)|undefined;onStdoutLine?:((line:string)=>void)|undefined;/** Streams stderr lines too; its bytes then count toward `maxBytes`. */onStderrLine?:((line:string)=>void)|undefined}):Promise<BoundedResult>{
 return new Promise((resolve,reject)=>{
  const started=Date.now();
  const stdoutDecoder=new StringDecoder('utf8');
  let stdout='',bytes=0,stderr='',timedOut=false,truncated=false,cancelled=false,partial='',partialErr='',ended=false;
  const child=spawn(params.file,[...params.args],{cwd:params.cwd,env:params.env,detached:true,stdio:['ignore','pipe','pipe'],windowsHide:true});
  const group=(signal:NodeJS.Signals)=>{if(child.pid===undefined)return;try{process.kill(-child.pid,signal);}catch{/* the group is gone */}};
  let killTimer:NodeJS.Timeout|undefined;
  const stop=()=>{
   group('SIGTERM');
   if(killTimer)return;killTimer=setTimeout(()=>group('SIGKILL'),killGraceMs);killTimer.unref();
   params.onStop?.();
  };
  const timer=setTimeout(()=>{timedOut=true;stop();},params.timeoutMs);timer.unref();
  const abort=()=>{cancelled=true;stop();};
  if(params.signal?.aborted)abort();else params.signal?.addEventListener('abort',abort,{once:true});
  const line=(text:string)=>{if(!params.onStdoutLine)return;try{params.onStdoutLine(text);}catch{/* a listener never breaks the run */}};
  child.stdout!.on('data',(chunk:Buffer)=>{
   if(truncated)return;
   const room=params.maxBytes-bytes;
   const kept=chunk.length>room?chunk.subarray(0,Math.max(0,room)):chunk;
   bytes+=kept.length;
   const text=stdoutDecoder.write(kept);stdout+=text;
   if(params.onStdoutLine){partial+=text;const lines=partial.split('\n');partial=lines.pop()??'';for(const item of lines)line(item);}
   if(chunk.length>room){truncated=true;stop();}
  });
  child.stderr!.on('data',(chunk:Buffer)=>{
   const text=chunk.toString('utf8');
   stderr=(stderr+text).slice(-stderrKeep);
   if(!params.onStderrLine||truncated)return;
   bytes+=chunk.length;
   partialErr+=text;const lines=partialErr.split('\n');partialErr=lines.pop()??'';
   for(const item of lines){try{params.onStderrLine(item);}catch{/* a listener never breaks the run */}}
   if(bytes>params.maxBytes){truncated=true;stop();}
  });
  const finish=(exitCode:number|null,signal:NodeJS.Signals|null)=>{
   if(ended)return;ended=true;
   clearTimeout(timer);params.signal?.removeEventListener('abort',abort);
   // Helpers the CLI left in its group go with it.
   group('SIGTERM');setTimeout(()=>{group('SIGKILL');if(killTimer)clearTimeout(killTimer);},killGraceMs).unref();
   const tail=stdoutDecoder.end();stdout+=tail;
   if((partial||tail)&&!truncated)line(partial+tail);
   if(partialErr&&params.onStderrLine){try{params.onStderrLine(partialErr);}catch{/* ignored */}}
   resolve({stdout,stderr,exitCode,signal,timedOut,truncated,cancelled,durationMs:Date.now()-started});
  };
  child.once('error',error=>{if(ended)return;ended=true;clearTimeout(timer);params.signal?.removeEventListener('abort',abort);reject(error);});
  // 'close' waits for the pipes; a grandchild holding them open is ended by the group kill after exit.
  let exitInfo:[number|null,NodeJS.Signals|null]|undefined;
  child.once('exit',(code,signal)=>{exitInfo=[code,signal];group('SIGTERM');setTimeout(()=>finish(code,signal),killGraceMs+1000).unref();});
  child.once('close',(code,signal)=>finish(exitInfo?.[0]??code,exitInfo?.[1]??signal));
 });
}

export interface CliProgress {kind:'text'|'tool';text?:string;tool?:{name:string;input?:Record<string,unknown>;output?:string;isError?:boolean}}
interface Parsed {text:string;error:string|null;failed:boolean;totalTokens:number|null;conversationId:string|null;reportedReply?:ReportedReply}
const reportedModel=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(value)?value:undefined;
function cliReply(result:Record<string,unknown>):ReportedReply|undefined{
 const usage=record(result.usage),model=reportedModel(result.model),effort=reportedModel(result.reasoning_effort??result.effort);
 const counts={input:usage.input_tokens??usage.inputTokens,output:usage.output_tokens??usage.outputTokens,cacheRead:usage.cache_read_input_tokens,cacheWrite:usage.cache_creation_input_tokens,reasoning:usage.reasoning_tokens,total:usage.total_tokens??usage.totalTokens};
 const tokens=Object.fromEntries(Object.entries(counts).filter(([,n])=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0));
 return model||effort||Object.keys(tokens).length?{...model?{model}:{},...effort?{effort}:{},...Object.keys(tokens).length?{tokens}:{}}:undefined;
}
const jsonLines=(stdout:string)=>stdout.split('\n').flatMap(line=>{const trimmed=line.trim();if(!trimmed.startsWith('{'))return [];try{return [JSON.parse(trimmed) as unknown];}catch{return [];}});
const tokensOf=(usage:unknown)=>{const value=record(usage),total=value.total_tokens??value.totalTokens;return typeof total==='number'&&Number.isFinite(total)&&total>=0?Math.round(total):null;};
/** Text of a content field: a string, or text blocks. */
const contentText=(value:unknown):string=>typeof value==='string'?value:Array.isArray(value)?value.map(block=>typeof block==='string'?block:str(record(block).text)).join(''):'';

/** Antigravity's `--output-format json` envelope or `stream-json` events (https://antigravity.google/docs/cli/headless). */
function parseAgy(stdout:string,onProgress?:(progress:CliProgress)=>void):Parsed|null{
 const events=jsonLines(stdout);if(!events.length)return null;
 let deltas='',result:Record<string,unknown>|undefined;
 for(const raw of events){
  const event=record(raw);
  if(event.event==='result'){result=record(event.result);continue;}
  if(event.event===undefined&&'status' in event&&'response' in event){result=event;continue;}
  if(event.event==='step_update'){
   const step=record(event.step_update);
   if(step.step_type==='agent_response'&&typeof step.text_delta==='string'){deltas+=step.text_delta;onProgress?.({kind:'text',text:step.text_delta});}
   if(step.step_type==='tool'&&step.state==='DONE'){const info=record(step.tool_info);onProgress?.({kind:'tool',tool:{name:str(step.tool_name)||str(info.name)||'tool',input:record(info.parameters),output:str(info.output),isError:info.error!==undefined}});}
  }
 }
 if(!result)return deltas?{text:deltas,error:null,failed:false,totalTokens:null,conversationId:null}:null;
 const status=str(result.status),error=str(result.error),reportedReply=cliReply(result);
 return {text:str(result.response)||deltas,error:error||(status&&status!=='SUCCESS'?'상태: '+status:null),failed:!!status&&status!=='SUCCESS',totalTokens:tokensOf(result.usage),conversationId:str(result.conversation_id)||null,...reportedReply?{reportedReply}:{}};
}
/**
 * JSONL events whose schema the vendor does not document (`muse exec --json`): the final result's text when an event looks like
 * one, else the last assistant message, else the streamed deltas. Null when nothing recognisable was found.
 */
function parseJsonl(stdout:string,onProgress?:(progress:CliProgress)=>void):Parsed|null{
 const events=jsonLines(stdout);if(!events.length)return null;
 let final='',assistant='',deltas='',error:string|null=null,failed=false,totalTokens:number|null=null,conversationId:string|null=null;
 let finalReport:ReportedReply|undefined,assistantReport:ReportedReply|undefined;
 for(const raw of events){
  const event=record(raw),kind=(str(event.type)||str(event.event)||str(event.kind)).toLowerCase(),payload={...event,...record(event.data),...record(event.payload)};
  totalTokens=tokensOf(payload.usage)??totalTokens;
  conversationId=str(payload.session_id)||str(payload.sessionId)||str(payload.conversation_id)||conversationId;
  if(/error|fail/.test(kind)){error=short(str(payload.message)||str(payload.error)||contentText(payload.content)||kind,600);failed=true;continue;}
  if(/delta/.test(kind)){const text=str(payload.delta)||str(payload.text)||str(payload.text_delta);if(text){deltas+=text;onProgress?.({kind:'text',text});}continue;}
  if(/tool/.test(kind)&&/(end|result|done|complete)/.test(kind)){onProgress?.({kind:'tool',tool:{name:str(payload.name)||str(payload.tool)||str(payload.tool_name)||'tool',input:record(payload.input??payload.parameters??payload.arguments),output:short(str(payload.output)||contentText(payload.content),2000),isError:payload.is_error===true||payload.isError===true}});continue;}
  if(/result|final|complete|done|finish/.test(kind)){
   const text=str(payload.result)||str(payload.response)||str(payload.output)||str(payload.text)||str(payload.final_text)||contentText(payload.content)||contentText(record(payload.message).content);
   if(text){final=text;finalReport=cliReply(payload);}
   const status=str(payload.status).toLowerCase();
   if(status&&/error|fail|cancel/.test(status)){failed=true;error??=short(str(payload.error)||status,600);}
   continue;
  }
  const message=record(payload.message);
  if(payload.role==='assistant'||message.role==='assistant'){
   const said=message.role==='assistant'?message:payload,text=contentText(said.content);
   if(text){assistant=text;assistantReport=cliReply(said);}
  }
 }
 const text=final||assistant||deltas;
 if(!text&&!error)return null;
 // A preceding assistant message may be a different model's intermediate answer. Borrow only from the same final text.
 const matched=assistant&&assistant.trim()===text.trim()?assistantReport:undefined;
 const compatible=finalReport?.model&&matched?.model&&finalReport.model!==matched.model?undefined:matched;
 const report=final?(finalReport?{...compatible,...finalReport}:matched):assistantReport;
 return {text,error,failed,totalTokens,conversationId,...report?{reportedReply:report}:{}};
}
export function parseCliOutput(format:CliOutputFormat,stdout:string,onProgress?:(progress:CliProgress)=>void):Parsed{
 const plain={text:stdout.trim(),error:null,failed:false,totalTokens:null,conversationId:null};
 if(format==='text')return plain;
 return (format==='jsonl'?parseJsonl(stdout,onProgress):parseAgy(stdout,onProgress))??plain;
}

/** One headless run of a CLI agent. The prompt is passed as an argument or a 0600 temp file, never through a shell. */
export async function runCliAgent(definition:CliAgentDefinition,settings:CliAgentSettings,input:{prompt:string;cwd:string;model?:string|undefined;signal?:AbortSignal|undefined;onProgress?:((progress:CliProgress)=>void)|undefined;timeoutMs?:number|undefined},options:CliEnvironmentOptions={}):Promise<CliRunResult>{
 const binary=await findCliBinary(definition,settings,options);
 if(!binary)throw new AppError('provider_not_configured',definition.label+' 가 이 컴퓨터에 설치되어 있지 않습니다. 설치: '+definition.install.command,409);
 if(!(await stat(input.cwd).catch(()=>undefined))?.isDirectory())throw new AppError('invalid_input','작업 디렉터리가 없습니다: '+input.cwd,422);
 const scratch=await mkdtemp(join(tmpdir(),'agentos-cli-'));
 try{
  const promptFile=join(scratch,'prompt.md');
  await writeFile(promptFile,input.prompt,{mode:0o600});
  // A prompt that looks like a flag would be read as one.
  const prompt=input.prompt.startsWith('-')?'Task: '+input.prompt:input.prompt,model=input.model??settings.model??undefined;
  const fill=(arg:string)=>arg.replaceAll('{promptFile}',promptFile).replaceAll('{prompt}',prompt).replaceAll('{cwd}',input.cwd).replaceAll('{model}',model??'');
  const args=[...(settings.runArgs??definition.runArgs).map(fill),...model?(settings.modelArgs??definition.modelArgs).map(fill):[]];
  const result=await runBounded({file:binary,args,cwd:input.cwd,env:cliEnvironment(definition,binary,options),timeoutMs:input.timeoutMs??settings.timeoutMs,maxBytes:settings.maxOutputBytes,signal:input.signal,onStdoutLine:input.onProgress?line=>{if(definition.output!=='text')parseCliOutput(definition.output,line,input.onProgress);}:undefined});
  const parsed=parseCliOutput(definition.output,result.stdout);
  const text=parsed.text.length>cliAgentLimits.maxResultChars?parsed.text.slice(0,cliAgentLimits.maxResultChars)+'\n…(잘림)':parsed.text;
  const stderr=short(result.stderr,600);
  const error=result.cancelled?'취소되었습니다.':result.timedOut?Math.round((input.timeoutMs??settings.timeoutMs)/1000)+'초 시간 한도를 넘어 중단했습니다.':result.truncated?'출력이 '+settings.maxOutputBytes+'바이트 한도를 넘어 중단했습니다.'
   :parsed.error??(result.exitCode!==0?'종료 코드 '+(result.exitCode??result.signal)+(stderr?': '+stderr:''):!text?'응답이 비어 있습니다'+(stderr?': '+stderr:'.'):null);
  return {ok:!error&&result.exitCode===0&&!parsed.failed,exitCode:result.exitCode,signal:result.signal,timedOut:result.timedOut,truncated:result.truncated,cancelled:result.cancelled,text,error,totalTokens:parsed.totalTokens,conversationId:parsed.conversationId,durationMs:result.durationMs,...parsed.reportedReply?{reportedReply:parsed.reportedReply}:{}};
 }finally{await rm(scratch,{recursive:true,force:true}).catch(()=>undefined);}
}

const loggedOutPattern=/not (logged|signed) in|log ?in required|sign ?in required|authentication required|unauthenticated|unauthori[sz]ed|no (stored )?credentials?|please (log|sign) ?in|run [`'"]?(agy|muse)[`'"]? to (log|sign) ?in|401/i;
/** Version and login state, through the CLI's own commands in an empty scratch directory. */
export async function probeCliAgent(definition:CliAgentDefinition,settings:CliAgentSettings,options:CliEnvironmentOptions={}):Promise<Pick<CliAgentStatus,'installed'|'binaryPath'|'version'|'login'|'loginDetail'>>{
 const binary=await findCliBinary(definition,settings,options);
 if(!binary)return {installed:false,binaryPath:null,version:null,login:'not-installed',loginDetail:settings.binaryPath?'설정한 경로에 실행 파일이 없습니다: '+settings.binaryPath:null};
 const scratch=await mkdtemp(join(tmpdir(),'agentos-cli-probe-'));
 try{
  const env=cliEnvironment(definition,binary,options),common={file:binary,cwd:scratch,env,timeoutMs:cliAgentLimits.probeTimeoutMs,maxBytes:64*1024};
  const version=await runBounded({...common,args:definition.versionArgs}).catch(()=>null);
  const versionText=version&&version.exitCode===0?short((version.stdout.trim()||version.stderr.trim()).split('\n')[0]??'',120)||null:null;
  const status=await runBounded({...common,args:settings.statusArgs??definition.statusArgs}).catch((error:unknown)=>error instanceof Error?error:new Error(String(error)));
  let login:CliLoginState,loginDetail:string|null;
  if(status instanceof Error){login='unknown';loginDetail='상태 명령을 실행하지 못했습니다: '+short(status.message,200);}
  else{
   const output=short(status.stdout+' '+status.stderr,300);
   if(status.timedOut){login='unknown';loginDetail='상태 명령이 '+cliAgentLimits.probeTimeoutMs/1000+'초 안에 끝나지 않았습니다.';}
   else if(status.exitCode===0&&!/"status"\s*:\s*"(ERROR|UNAUTHENTICATED)"/.test(status.stdout)&&!loggedOutPattern.test(output)){login='logged-in';loginDetail=output||null;}
   else if(loggedOutPattern.test(output)){login='logged-out';loginDetail=output||null;}
   else{login='unknown';loginDetail=(status.exitCode===2?'이 버전은 상태 명령을 지원하지 않는 것 같습니다 (종료 코드 2).':'상태 명령 종료 코드 '+status.exitCode+'.')+(output?' '+output:'');}
  }
  return {installed:true,binaryPath:binary,version:versionText,login,loginDetail};
 }finally{await rm(scratch,{recursive:true,force:true}).catch(()=>undefined);}
}

interface JobRecord {id:string;engine:CliAgentId;kind:'install'|'update';trigger:'owner'|'auto';state:CliJobState;startedAt:string;finishedAt:string|null;stage:string;sha256:string|null;scriptBytes:number|null;exitCode:number|null;message:string|null;log:JobLog;controller:AbortController;status:CliAgentStatus|null;done:Promise<void>}
const stateKey='cli-agents-state.json';
const AutoState=z.object({lastCheckAt:z.string().nullable().default(null),lastResult:z.string().nullable().default(null),lastUpdateAt:z.string().nullable().default(null)});
type AutoState=z.infer<typeof AutoState>;
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const StoredSettings=z.record(z.string(),z.unknown());
/** All stored settings; a damaged file reads as none (every engine on its defaults). */
const readStored=(raw:string|undefined):Record<string,unknown>=>{if(!raw)return {};try{const parsed=StoredSettings.safeParse(JSON.parse(raw));return parsed.success?parsed.data:{};}catch{return {};}};
export interface CliAgentServiceOptions extends CliEnvironmentOptions {
 /** TEST-ONLY: a local origin in place of the vendors' hosts (cli-agents-install.ts). */
 override?:CliOfficialOverride|undefined;
 /** Whole-job time limit of install/update (default cliAgentLimits.installTimeoutMs). */
 installTimeoutMs?:number|undefined;
 now?:(()=>number)|undefined;
 /** Whether the native agent may reach the whole machine; a workspace-restricted agent gets no CLI agents. */
 scope?:()=>Promise<'host'|'workspace'>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
}
/** What NativeAgentService needs to run a spawn_agent child on a CLI (native-agent.ts `cliAgents`). */
export interface CliAgentRunner {
 runChild(engine:CliAgentId,input:{prompt:string;cwd:string;model?:string|undefined;scope:'host'|'workspace';signal:AbortSignal;onProgress?:(progress:CliProgress)=>void}):Promise<CliRunResult>;
 label(engine:CliAgentId):string;
}

/** Owner settings, cached detection and runs of the CLI agents. */
export class CliAgentService implements CliAgentRunner{
 private cache=new Map<CliAgentId,{at:number;value:Pick<CliAgentStatus,'installed'|'binaryPath'|'version'|'login'|'loginDetail'>}>();
 constructor(private readonly store:Store,private readonly options:CliAgentServiceOptions={}){}
 label(engine:CliAgentId){return cliAgentDefinitions[engine].label;}
 async settings(id:CliAgentId):Promise<CliAgentSettings>{
  const parsed=CliAgentSettings.safeParse(readStored(await this.store.get(settingsKey))[id]??{});
  return parsed.success?parsed.data:CliAgentSettings.parse({});
 }
 async updateSettings(id:unknown,input:unknown):Promise<CliAgentStatus>{
  const engine=CliAgentId.parse(id),next=CliAgentSettings.parse(input);
  await this.store.set(settingsKey,JSON.stringify({...readStored(await this.store.get(settingsKey)),[engine]:next}));
  this.cache.delete(engine);
  await this.options.audit?.('cli_agents.settings',{engine,binaryPath:next.binaryPath,model:next.model,customRunArgs:next.runArgs!==null,timeoutMs:next.timeoutMs,autoUpdate:next.autoUpdate});
  return this.status(engine,true);
 }
 private async scope(){return this.options.scope?await this.options.scope().catch(()=>'host' as const):'host' as const;}
 async status(id:CliAgentId,refresh=false):Promise<CliAgentStatus>{
  const definition=cliAgentDefinitions[id],settings=await this.settings(id),cached=this.cache.get(id),state=await this.autoState(id);
  const probe=!refresh&&cached&&Date.now()-cached.at<statusTtlMs?cached.value:await probeCliAgent(definition,settings,this.options);
  this.cache.set(id,{at:cached&&probe===cached.value?cached.at:Date.now(),value:probe});
  const scope=await this.scope();
  return CliAgentStatus.parse({id,label:definition.label,binary:definition.binary,...probe,statusConfirmed:definition.statusConfirmed,
   usable:scope==='host',usableDetail:scope==='host'?null:'에이전트가 작업 공간으로 제한되어 있어 CLI 에이전트를 쓸 수 없습니다 (CLI는 AgentOS 샌드박스 밖에서 실행됩니다).',
   checkedAt:new Date(this.cache.get(id)!.at).toISOString(),install:definition.install,
   versions:this.versions(id,probe.version),
   official:{installerUrl:definition.installer.url,updateMethod:definition.update.method,updateCommand:definition.update.method==='command'?definition.binary+' '+definition.update.args.join(' '):'공식 설치 스크립트 다시 실행'},
   autoUpdate:{enabled:settings.autoUpdate,lastCheckAt:state.lastCheckAt,lastResult:state.lastResult,lastUpdateAt:state.lastUpdateAt},loginGuide:definition.login,docsUrl:definition.docsUrl,headlessDocsUrl:definition.headlessDocsUrl,
   settings,defaults:{runArgs:[...definition.runArgs],modelArgs:[...definition.modelArgs],statusArgs:[...definition.statusArgs]}});
 }
 async list(refresh=false):Promise<CliAgentList>{return {items:await Promise.all(CliAgentId.options.map(id=>this.status(id,refresh)))};}
 private latest=new Map<CliAgentId,{at:number;version:string|null;detail:string|null}>();
 private jobs=new Map<CliAgentId,JobRecord>();
 private timer:NodeJS.Timeout|undefined;
 private ticking=false;
 private now(){return this.options.now?.()??Date.now();}
 private versions(id:CliAgentId,versionText:string|null):CliAgentStatus['versions']{
  const installed=parseVersion(versionText),latest=this.latest.get(id);
  return {installed,latest:latest?.version??null,updateAvailable:installed&&latest?.version?compareVersions(latest.version,installed)>0:null,
   latestCheckedAt:latest?new Date(latest.at).toISOString():null,latestDetail:latest?latest.detail:null};
 }
 private async autoState(id:CliAgentId):Promise<AutoState>{
  const parsed=AutoState.safeParse(readStored(await this.store.get(stateKey))[id]??{});
  return parsed.success?parsed.data:AutoState.parse({});
 }
 private async saveAutoState(id:CliAgentId,patch:Partial<AutoState>){
  const all=readStored(await this.store.get(stateKey));
  await this.store.set(stateKey,JSON.stringify({...all,[id]:{...await this.autoState(id),...patch}}));
 }

 /** Looks up the newest official version (cached for an hour unless `force`); a failed lookup reads "최신 버전 확인 불가", never a guess. */
 async checkLatest(id:unknown,force=false):Promise<CliAgentStatus>{
  const engine=CliAgentId.parse(id),definition=cliAgentDefinitions[engine],cached=this.latest.get(engine);
  if(force||!cached||this.now()-cached.at>=cliAgentLimits.latestTtlMs){
   try{
    const version=await fetchLatestVersion(definition,{override:this.options.override});
    this.latest.set(engine,{at:this.now(),version,detail:null});
   }catch(error){
    this.latest.set(engine,{at:this.now(),version:null,detail:'최신 버전 확인 불가: '+short(error instanceof Error?error.message:String(error),200)});
   }
  }
  return this.status(engine);
 }

 /** The newest job of a CLI (running or finished) with its log lines from sequence `from`. */
 job(id:unknown,from=0):CliAgentJob|null{
  const engine=CliAgentId.parse(id),job=this.jobs.get(engine);
  if(!job)return null;
  const {lines,from:start}=job.log.from(from);
  return {id:job.id,engine,kind:job.kind,trigger:job.trigger,state:job.state,startedAt:job.startedAt,finishedAt:job.finishedAt,stage:job.stage,sha256:job.sha256,scriptBytes:job.scriptBytes,exitCode:job.exitCode,message:job.message,lines,from:start,next:job.log.next,status:job.status};
 }
 /** Resolves when the newest job of this CLI has finished (tests and the auto-updater). */
 async jobDone(id:unknown):Promise<CliAgentJob|null>{const engine=CliAgentId.parse(id);await this.jobs.get(engine)?.done;return this.job(engine);}
 cancelJob(id:unknown):CliAgentJob|null{
  const engine=CliAgentId.parse(id),job=this.jobs.get(engine);
  if(job?.state==='running')job.controller.abort(new Error('cancelled'));
  return this.job(engine);
 }

 /**
  * Starts the install (official script) or update (documented update command, or the official script again) in the background and
  * returns at once; progress is read with job(). Owner action only (routes) or the auto-updater; never started by an agent.
  */
 async startJob(id:unknown,kind:'install'|'update',trigger:'owner'|'auto'='owner'):Promise<CliAgentJob>{
  const engine=CliAgentId.parse(id),definition=cliAgentDefinitions[engine];
  if(await this.scope()!=='host')throw new AppError('forbidden','에이전트가 작업 공간으로 제한되어 있어 CLI를 설치·업데이트할 수 없습니다.',403);
  if(this.jobs.get(engine)?.state==='running')throw new AppError('conflict',definition.label+' 설치/업데이트가 이미 진행 중입니다.',409);
  const before=await this.status(engine,true);
  if(kind==='install'&&before.installed)throw new AppError('conflict',definition.label+' 는 이미 설치되어 있습니다 ('+before.binaryPath+'). 업데이트를 쓰세요.',409);
  if(kind==='update'&&!before.installed)throw new AppError('conflict',definition.label+' 가 설치되어 있지 않습니다. 먼저 설치하세요.',409);
  const controller=new AbortController();
  const job:JobRecord={id:randomUUID(),engine,kind,trigger,state:'running',startedAt:new Date(this.now()).toISOString(),finishedAt:null,stage:'준비',sha256:null,scriptBytes:null,exitCode:null,message:null,log:new JobLog(),controller,status:null,done:Promise.resolve()};
  this.jobs.set(engine,job);
  await this.options.audit?.('cli_agents.'+kind+'.start',{engine,trigger});
  job.done=this.execute(job,definition,before).catch((error:unknown)=>{this.finish(job,'failed','내부 오류: '+short(error instanceof Error?error.message:String(error),300));});
  return this.job(engine)!;
 }
 private finish(job:JobRecord,state:CliJobState,message:string){
  if(job.state!=='running')return;
  job.state=state;job.message=message;job.stage='끝';job.finishedAt=new Date(this.now()).toISOString();
  job.log.push((state==='succeeded'?'✓ ':'✗ ')+message);
 }
 private async execute(job:JobRecord,definition:CliAgentDefinition,before:CliAgentStatus){
  const signal=job.controller.signal,override=this.options.override,log=(line:string)=>job.log.push(line);
  const scratch=await mkdtemp(join(tmpdir(),'agentos-cli-install-'));
  const timeoutMs=this.options.installTimeoutMs??cliAgentLimits.installTimeoutMs;
  try{
   let file:string,args:string[],env:Record<string,string>;
   if(job.kind==='install'||definition.update.method==='installer'){
    job.stage='다운로드';
    const url=override?.installerUrl?override.installerUrl(definition.id):definition.installer.url;
    const hosts=override?.installerUrl?[new URL(url).hostname]:definition.installer.hosts;
    log('공식 설치 스크립트를 내려받습니다: '+url);
    let script;
    try{script=await downloadInstaller({url,hosts,allowHttp:override?.allowInsecureHttp===true},signal);}
    catch(error){
     if(signal.aborted)return this.finish(job,'cancelled','취소되었습니다.');
     return this.finish(job,'failed','내려받기 실패: '+short(error instanceof Error?error.message:String(error),300));
    }
    const scriptPath=join(scratch,'install.sh');
    await writeFile(scriptPath,script.text,{mode:0o600});
    job.sha256=script.sha256;job.scriptBytes=script.bytes;
    log('SHA-256 '+script.sha256+' · '+script.bytes+' 바이트'+(script.url!==url?' · 최종 주소 '+script.url:''));
    file=['/bin/bash','/usr/bin/bash'].find(path=>existsSync(path))??'/bin/bash';
    args=[scriptPath,...definition.installer.args];
    env=installEnvironment(this.options.home);
    log('실행: bash install.sh'+(definition.installer.args.length?' '+definition.installer.args.join(' '):''));
   }else{
    const binary=await findCliBinary(definition,await this.settings(definition.id),this.options);
    if(!binary)return this.finish(job,'failed','실행 파일을 찾지 못했습니다.');
    file=binary;args=[...definition.update.args];env=installEnvironment(this.options.home,[dirname(binary)]);
    log('실행: '+definition.binary+' '+args.join(' '));
   }
   job.stage=job.kind==='install'?'설치 중':'업데이트 중';
   const result=await runBounded({file,args,cwd:scratch,env,timeoutMs,maxBytes:cliAgentLimits.installMaxOutputBytes,signal,onStdoutLine:log,onStderrLine:log}).catch((error:unknown)=>error instanceof Error?error:new Error(String(error)));
   if(result instanceof Error)return this.finish(job,'failed','실행하지 못했습니다: '+short(result.message,200));
   job.exitCode=result.exitCode;
   if(result.cancelled)return this.finish(job,'cancelled','취소되어 설치 프로세스를 모두 종료했습니다.');
   if(result.timedOut)return this.finish(job,'timeout',Math.round(timeoutMs/1000)+'초 시간 한도를 넘어 중단했습니다.');
   if(result.truncated)return this.finish(job,'failed','출력이 한도를 넘어 중단했습니다.');
   if(result.exitCode!==0)return this.finish(job,'failed','종료 코드 '+(result.exitCode??result.signal)+(short(result.stderr,200)?': '+short(result.stderr,200):''));
   job.stage='확인';log('설치 상태를 다시 확인합니다…');
   this.cache.delete(definition.id);
   const after=await this.status(definition.id,true);
   job.status=after;
   if(!after.installed)return this.finish(job,'failed','스크립트는 끝났지만 '+definition.binary+' 를 찾지 못했습니다'+(after.loginDetail?' ('+after.loginDetail+')':'')+'. 설정의 실행 파일 경로를 확인하세요.');
   const text=job.kind==='install'?(after.version??'버전 확인 불가')+' · '+after.binaryPath
    :before.versions.installed&&after.versions.installed&&before.versions.installed!==after.versions.installed?before.versions.installed+' → '+after.versions.installed:'최신 상태입니다 ('+(after.version??'버전 확인 불가')+')';
   this.finish(job,'succeeded',(job.kind==='install'?'설치됨: ':'업데이트 완료: ')+text);
  }finally{
   await rm(scratch,{recursive:true,force:true}).catch(()=>undefined);
   if(job.state==='running')this.finish(job,'failed','알 수 없는 오류로 끝났습니다.');
   this.cache.delete(definition.id);
   job.status??=await this.status(definition.id,true).catch(()=>null);
   await this.options.audit?.('cli_agents.'+job.kind,{engine:definition.id,trigger:job.trigger,state:job.state,exitCode:job.exitCode,sha256:job.sha256}).catch(()=>undefined);
  }
 }

 /**
  * One pass of the auto-updater (also what the timer runs): for each CLI whose "자동 업데이트" is on, the last check is 24 h old and
  * nothing runs on a CLI right now — look up the latest version and update when it is newer. Busy → nothing recorded, tried again next pass.
  */
 async autoUpdateTick():Promise<void>{
  if(this.ticking)return;
  this.ticking=true;
  try{
   for(const id of CliAgentId.options){
    const settings=await this.settings(id);
    if(!settings.autoUpdate)continue;
    const state=await this.autoState(id);
    if(state.lastCheckAt&&this.now()-Date.parse(state.lastCheckAt)<cliAgentLimits.autoUpdateIntervalMs)continue;
    if(!this.isIdle()||await this.scope()!=='host')continue;
    const checkedAt=new Date(this.now()).toISOString();
    const status=await this.status(id,true);
    if(!status.installed){await this.saveAutoState(id,{lastCheckAt:checkedAt,lastResult:'설치되어 있지 않아 건너뜀'});continue;}
    const checked=await this.checkLatest(id,true);
    const versions=checked.versions;
    if(versions.latest===null){await this.saveAutoState(id,{lastCheckAt:checkedAt,lastResult:versions.latestDetail??'최신 버전 확인 불가'});continue;}
    if(versions.updateAvailable!==true){await this.saveAutoState(id,{lastCheckAt:checkedAt,lastResult:'최신 버전입니다 ('+versions.latest+')'});continue;}
    if(!this.isIdle()){continue;}
    try{
     await this.startJob(id,'update','auto');
     const job=await this.jobDone(id);
     await this.saveAutoState(id,{lastCheckAt:checkedAt,lastResult:job?.state==='succeeded'?(job.message??'업데이트 완료'):'업데이트 실패: '+(job?.message??job?.state??'알 수 없음'),...job?.state==='succeeded'?{lastUpdateAt:new Date(this.now()).toISOString()}:{}});
    }catch(error){await this.saveAutoState(id,{lastCheckAt:checkedAt,lastResult:'업데이트 시작 실패: '+short(error instanceof Error?error.message:String(error),200)});}
   }
  }finally{this.ticking=false;}
 }
 /** Starts the periodic pass (every `tickMs`, default 10 min; it only does work for CLIs with auto-update on and a 24 h old last check). */
 startAutoUpdate(tickMs=10*60_000){
  this.stopAutoUpdate();
  this.timer=setInterval(()=>{void this.autoUpdateTick().catch(()=>undefined);},tickMs);
  this.timer.unref();
 }
 stopAutoUpdate(){if(this.timer)clearInterval(this.timer);this.timer=undefined;}

 /** The owner's connection test: detection, then one tiny headless prompt in an empty scratch directory. */
 async test(id:unknown):Promise<CliAgentTestResult>{
  const engine=CliAgentId.parse(id),status=await this.status(engine,true);
  if(!status.installed)return {ok:false,status,run:null,message:status.label+' 가 설치되어 있지 않습니다. 먼저 설치하세요 (설치 버튼).'};
  if(status.login==='logged-out')return {ok:false,status,run:null,message:'로그인이 필요합니다. 터미널에서 직접 '+status.loginGuide.command+' 를 실행해 로그인하세요.'};
  const scratch=await mkdtemp(join(tmpdir(),'agentos-cli-test-'));
  this.active++;
  try{
   const settings=await this.settings(engine);
   const run=await runCliAgent(cliAgentDefinitions[engine],settings,{prompt:'Reply with exactly the word OK and nothing else. Do not use any tools.',cwd:scratch,timeoutMs:Math.min(settings.timeoutMs,cliAgentLimits.testTimeoutMs)},this.options);
   await this.options.audit?.('cli_agents.test',{engine,ok:run.ok,exitCode:run.exitCode,durationMs:run.durationMs});
   return {ok:run.ok,status,run,message:run.ok?'연결 테스트 성공: '+short(run.text,200):'연결 테스트 실패: '+(run.error??'알 수 없는 오류')};
  }finally{this.active--;await rm(scratch,{recursive:true,force:true}).catch(()=>undefined);}
 }
 async runChild(engine:CliAgentId,input:{prompt:string;cwd:string;model?:string|undefined;scope:'host'|'workspace';signal:AbortSignal;onProgress?:(progress:CliProgress)=>void}):Promise<CliRunResult>{
  if(input.scope!=='host')throw new AppError('forbidden','작업 공간으로 제한된 에이전트는 CLI 에이전트를 쓸 수 없습니다: CLI는 AgentOS의 실행 샌드박스 밖에서 실행됩니다.',403);
  const settings=await this.settings(engine);
  await this.options.audit?.('cli_agents.run',{engine,cwd:input.cwd,...input.model?{model:input.model}:{},promptChars:input.prompt.length});
  this.active++;
  try{return await runCliAgent(cliAgentDefinitions[engine],settings,{prompt:input.prompt,cwd:input.cwd,...input.model?{model:input.model}:{},signal:input.signal,...input.onProgress?{onProgress:input.onProgress}:{}},this.options);}
  finally{this.active--;}
 }
 /** CLI child runs and connection tests in flight; auto-update waits for zero. */
 private active=0;
 /** Nothing is running on a CLI and no install/update job is in progress. */
 isIdle(){return this.active===0&&![...this.jobs.values()].some(job=>job.state==='running');}
}

/** spawn_agent with a CLI engine: the runner must be wired, the agent must have host scope, and cwd resolves like a file-tool path. */
export async function prepareCliChild(runner:CliAgentRunner|undefined,context:Pick<NativeToolContext,'scope'|'root'|'protectedRoots'>,engine:CliAgentId,cwd:string|undefined,model?:string|undefined){
 // The CLI's own model id, given to it as an argument (its `--model`); without one it uses the owner's setting or its default.
 if(model!==undefined&&!CliModelId.test(model))throw new AppError('invalid_input','CLI 모델 이름에는 영문·숫자·. _ : / - 만 쓸 수 있습니다: '+short(model,80),422);
 if(!runner)throw new AppError('provider_not_configured','CLI 에이전트를 이 설치에서 쓸 수 없습니다. engine 없이(native) 다시 시도하세요.',409);
 if(context.scope!=='host')throw new AppError('forbidden','작업 공간으로 제한된 에이전트는 CLI 에이전트를 쓸 수 없습니다: CLI는 AgentOS의 실행 샌드박스 밖에서 실행됩니다. engine 없이 다시 시도하세요.',403);
 const dir=await resolveNativePath(context,cwd??context.root);
 if(!(await stat(dir).catch(()=>undefined))?.isDirectory())throw new AppError('invalid_input','작업 디렉터리가 없습니다: '+dir,422);
 return {engine,cwd:dir,...model?{model}:{},label:runner.label(engine)+(model?' · '+model:'')};
}
const CliModelId=/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
type ChildEvent='run.started'|'message.delta'|'message.final'|'tool.start'|'tool.result';
/**
 * One spawn_agent child on a CLI agent, as the native agent records a run: run.started, the CLI's streamed text and tool steps
 * (when its output format reports them), message.final with its answer. A cancelled run rethrows the abort reason, so the caller
 * records it as cancelled or interrupted like any other run.
 */
export async function runCliChild(runner:CliAgentRunner|undefined,input:{engine:CliAgentId;cwd:string;model?:string|undefined;prompt:string;scope:'host'|'workspace';signal:AbortSignal;onTool?:(tool:NonNullable<CliProgress['tool']>)=>Promise<void>;emit:(type:ChildEvent,payload:Record<string,unknown>)=>Promise<unknown>}){
 if(!runner)throw new AppError('provider_not_configured','CLI 에이전트를 이 설치에서 쓸 수 없습니다.',409);
 const label=runner.label(input.engine)+(input.model?' · '+input.model:'');
 await input.emit('run.started',{model:label,engine:input.engine,cwd:input.cwd});
 let steps=0,pending=Promise.resolve();
 const queue=(type:ChildEvent,payload:Record<string,unknown>)=>{pending=pending.then(()=>input.emit(type,payload)).then(()=>undefined,()=>undefined);};
 const result=await runner.runChild(input.engine,{prompt:input.prompt,cwd:input.cwd,...input.model?{model:input.model}:{},scope:input.scope,signal:input.signal,onProgress:progress=>{
  if(progress.kind==='text'&&progress.text)queue('message.delta',{text:progress.text});
  if(progress.kind==='tool'&&progress.tool){
   const toolCallId='cli-'+(++steps),name=input.engine+'.'+progress.tool.name.slice(0,60);
   queue('tool.start',{toolCallId,name,input:progress.tool.input??{}});
   const tool=progress.tool;
   pending=pending.then(async()=>{
    let isError=tool.isError===true,summary=short(tool.output??'',2000);
    if(!isError)try{await input.onTool?.(tool);}catch(error){isError=true;summary=error instanceof Error?error.message:'TODO patch refused';}
    await input.emit('tool.result',{toolCallId,name,isError,durationMs:null,summary});
   }).catch(()=>undefined);
  }
 }});
 await pending;
 if(result.cancelled)throw input.signal.reason??new DOMException('Aborted','AbortError');
 if(result.text)await input.emit('message.final',{text:result.text,reportedReply:{...result.reportedReply,...result.totalTokens!=null&&!result.reportedReply?.tokens?{tokens:{total:result.totalTokens}}:{},durationMs:result.durationMs}});
 return {state:result.ok?'succeeded' as const:'failed' as const,finalText:result.text||null,question:null,
  errorCode:result.ok?null:result.timedOut?'timeout':'cli_agent_failed',errorMessage:result.ok?null:label+': '+(result.error??'실패'),
  tokens:result.totalTokens??0,turns:1,progressed:true};
}

const Id=z.object({id:CliAgentId});
const JobQuery=z.looseObject({from:z.string().regex(/^\d{1,9}$/).optional()});
const Refresh=z.looseObject({refresh:z.enum(['0','1','true','false']).optional()});
/** Owner-only routes (agent-route-policy: 'deny'). */
export function registerCliAgentRoutes(app:FastifyInstance,{service,auth}:{service:CliAgentService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 CLI 에이전트를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/native-agent/cli-agents'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/native-agent/cli-agents',async request=>{await owner(request);const query=Refresh.parse(request.query??{});return service.list(query.refresh==='1'||query.refresh==='true');});
 app.put('/api/native-agent/cli-agents/:id',async request=>{await owner(request,true);return service.updateSettings(Id.parse(request.params).id,request.body);});
 app.post('/api/native-agent/cli-agents/:id/install',async request=>{await owner(request,true);return {job:await service.startJob(Id.parse(request.params).id,'install')};});
 app.post('/api/native-agent/cli-agents/:id/update',async request=>{await owner(request,true);return {job:await service.startJob(Id.parse(request.params).id,'update')};});
 app.get('/api/native-agent/cli-agents/:id/job',async request=>{await owner(request);return {job:service.job(Id.parse(request.params).id,Number(JobQuery.parse(request.query??{}).from??0))};});
 app.post('/api/native-agent/cli-agents/:id/job/cancel',async request=>{await owner(request,true);return {job:service.cancelJob(Id.parse(request.params).id)};});
 app.post('/api/native-agent/cli-agents/:id/latest',async request=>{await owner(request,true);const query=Refresh.parse(request.query??{});return service.checkLatest(Id.parse(request.params).id,query.refresh==='1'||query.refresh==='true');});
 app.post('/api/native-agent/cli-agents/:id/test',async request=>{await owner(request,true);return service.test(Id.parse(request.params).id);});
}

/** Wires CLI agents into Control (main.ts): routes, and spawn_agent's `engine` (NativeAgentService.cliAgents). */
export function installCliAgents(agent:{cliAgents?:CliAgentRunner|undefined;status?:()=>Promise<{environment:{scope:'host'|'workspace'}}>},{app,auth,store,audit}:{app:FastifyInstance;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:Store;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>}):CliAgentService{
 const service=new CliAgentService(store,{...audit?{audit}:{},...agent.status?{scope:async()=>(await agent.status!()).environment.scope}:{}});
 agent.cliAgents=service;
 service.startAutoUpdate();
 registerCliAgentRoutes(app,{service,auth});
 return service;
}
