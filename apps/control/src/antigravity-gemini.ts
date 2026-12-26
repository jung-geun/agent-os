import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {z} from 'zod';
import {AppError,type ModelStreamEvent} from '@agent-os/contracts';
import {cliAgentDefinitions} from '@agent-os/contracts/cli-agents';
import {AntigravityConnection,antigravityGemini as spec,type AntigravityProbe,type AntigravityUsage} from '@agent-os/contracts/antigravity-gemini';
import {formatProviderFailure,providerErrorCodes,type ProviderErrorType} from '@agent-os/providers/provider-errors';
import {agyMcpServer,attachAgyMcp,type AgyReplyTools} from './antigravity-mcp.ts';
import {agyCount,agyLine,agySteps,agyUsage,record,str,type AgyProgress,type AgyUsage} from './antigravity-stream.ts';
import {cliEnvironment,findCliBinary,runBounded,type BoundedResult,type CliEnvironmentOptions} from './cli-agents.ts';

/*
 * The Antigravity CLI (`agy`) as the provider call of the "Gemini (Antigravity CLI)" model connection (CLI 위임 mode; why and what it
 * cannot do: packages/contracts/src/antigravity-gemini.ts, docs/antigravity.md). This file runs the CLI and translates what it says;
 * antigravity-model-connections.ts puts the connection into ModelConnectionService.
 *
 * Rules kept here:
 *  - AgentOS never signs in for the CLI and never opens its token or settings files. The login state is the exit code of
 *    `agy login --status`; while that is not 0, `agy models`, `agy usage` and `agy -p` are not run (they would start a browser sign-in).
 *  - Every run: the owner's own account, no shell, no stdin, a scratch working directory (removed afterwards),
 *    a time limit, an output limit, the minimal CLI environment without GEMINI_API_KEY (a key would switch the CLI from the
 *    subscription to pay-per-use), and never `--dangerously-skip-permissions`.
 *  - The binary is found on PATH or in the installer's directories; no request can name another path.
 *  - Only the connection's name, its model list and the last quota lines are stored (0600), never anything the CLI keeps.
 */

const definition=cliAgentDefinitions.antigravity;
const clip=(text:string,max:number)=>text.length>max?text.slice(0,Math.max(0,max-1))+'…':text;
/** One line fit to show: no links (a sign-in URL carries a state value), no control characters. */
const excerpt=(text:string,max=200)=>clip(text.replace(/https?:\/\/\S+/g,'[링크]').replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim(),max);
const jsonLines=(stdout:string)=>stdout.split('\n').map(agyLine).filter(event=>Object.keys(event).length>0);

export interface AntigravityOptions extends CliEnvironmentOptions {
 /** A fixed binary instead of the search (tests). Never taken from a request. */
 binaryPath?:string|undefined;
 runTimeoutMs?:number|undefined;probeTimeoutMs?:number|undefined;maxOutputBytes?:number|undefined;
 now?:(()=>number)|undefined;
}
export interface AgyModel {id:string;name:string}
/** The part of a model request the CLI can be given. */
export interface PromptContext {systemPrompt?:string|undefined;messages:readonly {role:string;content?:unknown;toolName?:unknown;isError?:unknown}[];tools?:readonly unknown[]|undefined}

/** "gemini-3.5-flash-lite" → "Gemini 3.5 Flash Lite". */
export const agyModelName=(id:string)=>id.split(/[-_]/).filter(Boolean).map(part=>/^\d/.test(part)?part:part.charAt(0).toUpperCase()+part.slice(1)).join(' ');

/**
 * The Gemini models in what `agy models` printed. Its format is not documented, so it is read tolerantly: a JSON list (strings or
 * objects with id / name / model) or any text in which model ids ("gemini-…") appear. Other vendors' models the CLI may list are
 * left out: this connection is the Gemini subscription, and the tier rules treat it as Gemini.
 */
export function parseAgyModels(stdout:string):AgyModel[]{
 const found=new Map<string,string>();
 const add=(raw:string,name?:string)=>{const id=raw.trim().replace(/^models\//,'');if(!/^gemini[a-z0-9._-]{1,80}$/i.test(id)||found.has(id))return;found.set(id,name?.trim()||agyModelName(id));};
 try{
  const parsed=JSON.parse(stdout) as unknown,list=Array.isArray(parsed)?parsed:Array.isArray(record(parsed).models)?record(parsed).models as unknown[]:[];
  for(const item of list){if(typeof item==='string')add(item);else{const row=record(item);add(str(row.id)||str(row.model)||str(row.name),str(row.display_name)||str(row.displayName)||str(row.label));}}
 }catch{/* not JSON: read it as text */}
 if(!found.size)for(const match of stdout.matchAll(/(?:^|[\s"'`([,|:*/])(gemini-[a-z0-9][a-z0-9._-]*)/gim))add(match[1]!.replace(/[._-]+$/,''));
 return [...found].slice(0,40).map(([id,name])=>({id,name}));
}

/**
 * The request as one prompt: a bounded system prompt and recent turns, with a note about tool availability. Images are counted, not sent.
 */
export function buildAgyPrompt(context:PromptContext,limits:{maxPromptChars:number;maxSystemChars:number}=spec,mcpTools:readonly string[]=[]):string{
 const read=(content:unknown):{text:string;images:number;calls:string[]}=>{
  if(typeof content==='string')return {text:content,images:0,calls:[]};
  let text='',images=0;const calls:string[]=[];
  for(const raw of Array.isArray(content)?content:[]){const block=record(raw);if(block.type==='text')text+=str(block.text);else if(block.type==='image')images++;else if(block.type==='toolCall')calls.push(str(block.name)||'tool');}
  return {text,images,calls};
 };
 const turns:string[]=[];
 for(const message of context.messages){
  const {text,images,calls}=read(message.content);
  if(message.role==='user')turns.push('[사용자]\n'+text.trim()+(images?'\n(이미지 '+images+'개는 이 연결로 넘기지 못했습니다)':''));
  else if(message.role==='assistant'){const body=[text.trim(),calls.length?'(이전에 호출한 도구: '+calls.join(', ')+')':''].filter(Boolean).join('\n');if(body)turns.push('[어시스턴트]\n'+body);}
  else if(message.role==='toolResult')turns.push('[도구 결과'+(str(message.toolName)?' '+str(message.toolName):'')+(message.isError===true?' · 오류':'')+']\n'+clip(text.trim(),4000));
 }
 const system=(context.systemPrompt??'').trim(),only=context.messages.length===1&&context.messages[0]!.role==='user'?read(context.messages[0]!.content).text.trim():'';
 // A prompt that starts with "-" would be read as a flag.
 if(!system&&only&&!mcpTools.length)return clip(only.startsWith('-')?'질문: '+only:only,limits.maxPromptChars);
 const head=system?'[시스템 지시]\n'+clip(system,limits.maxSystemChars)+'\n\n':'';
 const note='[실행 방식]\n이 요청은 AgentOS가 Antigravity CLI에 맡긴 한 번의 답변입니다.'+(mcpTools.length
  ?' 이 답변에서 AgentOS MCP 서버(agentos)를 통해 다음 도구를 사용할 수 있습니다: '+mcpTools.join(', ')+'. 다른 AgentOS 도구는 이 실행에서 호출할 수 없습니다. 도구는 MCP로 호출하고, 호출 형식을 답에 쓰지 마세요. 마지막 사용자 메시지에는 일반 텍스트로 답하세요.'
  :(context.tools?.length||system?' 위 지시에 나오는 AgentOS 도구는 이 실행에서 호출할 수 없습니다. 도구 호출 형식을 출력하지 말고,':'')+' 마지막 사용자 메시지에 대한 답만 일반 텍스트로 쓰세요.');
 let budget=limits.maxPromptChars-head.length-note.length-64;
 const kept:string[]=[];
 for(let index=turns.length-1;index>=0;index--){
  const turn=turns[index]!;
  // The newest turn is always sent, cut short when it alone is over the limit.
  if(turn.length+2>budget){if(!kept.length)kept.unshift(clip(turn,Math.max(200,budget)));break;}
  budget-=turn.length+2;kept.unshift(turn);
 }
 const dropped=turns.length-kept.length;
 return head+'[대화]\n'+(dropped>0?'(앞선 대화 '+dropped+'개는 길이 제한으로 뺐습니다)\n\n':'')+kept.join('\n\n')+'\n\n'+note;
}

export interface AgyFailure {type:ProviderErrorType;status?:number;/** Fixed English, for the worker-form errorMessage. */reason:string;/** What the owner reads. */message:string}
const loginHelp='Antigravity CLI에 로그인되어 있지 않습니다(만료됐거나 로그아웃됨). 터미널에서 '+spec.loginCommand+' 을 실행한 뒤 다시 시도하세요. AgentOS는 대신 로그인하지 않습니다.';
const kinds:readonly {test:RegExp;failure:AgyFailure}[]=[
 {test:/not (logged|signed)[ -]?in|log ?in required|sign ?in required|authentication (required|failed)|unauthenticated|unauthori[sz]ed|please (log|sign) ?in|run [`'"]?agy login|invalid_grant|(token|session) (has )?expired|\b401\b/i,
  failure:{type:'authentication_error',status:401,reason:'CLI not signed in',message:loginHelp}},
 {test:/resource[_ ]?exhausted|quota|rate[ _-]?limit|too many requests|usage limit|limit (reached|exceeded)|\b429\b/i,
  failure:{type:'rate_limit_error',status:429,reason:'subscription quota or rate limit reached',message:'Gemini 구독 한도 또는 속도 제한에 걸렸습니다. 한도가 초기화된 뒤 다시 시도하거나 다른 모델·계정을 쓰세요.'}},
 {test:/(unknown|invalid|unsupported|unrecognized) model|model[^.\n]{0,60}(not found|not available|unavailable|not supported|does not exist)|\b404\b/i,
  failure:{type:'not_found_error',status:404,reason:'model not available in the CLI',message:'Antigravity CLI가 이 모델을 받지 않았습니다. 연결에서 "모델 목록 갱신"을 누르거나 CLI 기본 모델을 고르세요.'}},
 {test:/permission denied|forbidden|\b403\b|not (enabled|eligible|entitled)|no access|subscription required/i,
  failure:{type:'permission_error',status:403,reason:'account not allowed to use this model',message:'이 Google 계정으로는 이 모델이나 기능을 쓸 수 없습니다. Antigravity 요금제를 확인하세요.'}},
 {test:/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|network (error|is unreachable)|could not connect|connection (refused|reset|failed)|offline/i,
  failure:{type:'network',reason:'connection failed',message:'Antigravity CLI가 Google 서버에 연결하지 못했습니다. 네트워크를 확인한 뒤 다시 시도하세요.'}},
 {test:/overloaded|service unavailable|\b503\b|\b529\b|try again later/i,
  failure:{type:'overloaded_error',status:503,reason:'overloaded',message:'Gemini 서버가 지금 요청을 받지 못합니다. 잠시 후 다시 시도하세요.'}},
];
/** What a failed run was, from the words the CLI printed. Anything unrecognized is a plain CLI error with a short excerpt. */
export function classifyAgyFailure(text:string,exitCode:number|null):AgyFailure{
 for(const kind of kinds)if(kind.test.test(text))return kind.failure;
 const said=excerpt(text,160);
 return {type:'unknown',reason:'CLI error'+(exitCode!==null&&exitCode!==0?' (exit '+exitCode+')':''),message:'Antigravity CLI 오류'+(exitCode!==null&&exitCode!==0?' (종료 코드 '+exitCode+')':'')+(said?': '+said:'.')};
}

const headlessMcpDenial=/required the.{0,16}\bmcp\b.{0,16}permission.{0,80}headless mode cannot prompt/i;
const rejectedSettings=(text:string)=>/--?settings\b/i.test(text)&&/unknown|unrecogni[sz]ed|unsupported|not defined|unexpected|no such/i.test(text);
const rejectedStreamJson=(text:string)=>text.split('\n').some(line=>/stream-json/i.test(line)&&/invalid|unknown|unrecogni[sz]ed|unsupported|not supported|must be one of/i.test(line)&&/format|value|choice|argument/i.test(line));
function deniedAgyTool(action:unknown,names:readonly string[]):boolean{
 const text=typeof action==='string'?action:JSON.stringify(action)??'';
 return headlessMcpDenial.test(text)||text.includes(agyMcpServer)&&(/\bmcp\b|mcp__/i.test(text)||names.some(name=>text.includes(name)));
}
// A local CLI refusal is neither a Google account fault nor a transcript that needs repair.
const toolPermissionFailure=(legacy:boolean):AgyFailure=>({type:'invalid_request_error',status:422,reason:legacy?'CLI does not support --settings for MCP permissions':'CLI denied AgentOS MCP tool permission',
 message:'Antigravity CLI가 이 응답의 AgentOS MCP 도구 권한을 거부했습니다. '+(legacy?'이 버전은 --settings를 지원하지 않습니다. agy를 업데이트한 뒤 다시 시도하세요.':'CLI 버전과 MCP 권한 설정을 확인한 뒤 다시 시도하세요.')});

/** The envelope (`--output-format json`) or the events (`stream-json`) the CLI printed: the answer, its status and whether anything was recognized. */
export function readAgyOutput(stdout:string){
 let seen=false,status='',response:string|undefined,error='',deltas='',usage:AgyUsage|undefined,numTurns:number|undefined;
 const deniedActions:unknown[]=[];
 for(const event of jsonLines(stdout)){
  const result=event.event==='result'?record(event.result):!('event' in event)&&typeof event.status==='string'?event:undefined;
  if(result){
   seen=true;status=str(result.status)||status;if(typeof result.response==='string')response=result.response;
   error=str(result.error)||str(record(result.error).message)||str(result.message)||error;
   const denied=result.denied_actions??event.denied_actions;
   if(Array.isArray(denied))for(const action of denied)deniedActions.push(action);
   if(Object.keys(record(result.usage)).length)usage=agyUsage(result.usage);
   numTurns=agyCount(result.num_turns)??numTurns;
  }else if(event.event==='step_update'){
   const step=record(event.step_update);
   if(step.step_type==='agent_response'&&typeof step.text_delta==='string'){seen=true;deltas+=step.text_delta;}
  }else if(event.event==='error'||typeof event.error==='string'){seen=true;error=str(event.error)||str(record(event.error).message)||str(event.message)||error;status=status||'ERROR';}
 }
 return {seen,status,response,error,deltas,usage,numTurns,totalTokens:usage?.totalTokens??0,deniedActions};
}
/** The one envelope of `--output-format json`, printed on one line or over several. */
function oneLine(stdout:string):string{try{return JSON.stringify(JSON.parse(stdout));}catch{return stdout;}}

/** The flags of a planning run this CLI knows, from its own `--help`: plan mode (it proposes, never edits) and its sandbox. A version without them runs as every reply does: an empty folder and no permission bypass. */
export function agyPlanFlags(help:string):string[]{
 const mode=/--mode\b[^\n]*(?:\n(?!\s*-)[^\n]*){0,6}/.exec(help)?.[0]??'';
 return [...(/\bplan\b/.test(mode)?['--mode','plan']:[]),...(/--sandbox\b/.test(help)?['--sandbox']:[])];
}

/** Short lines out of `agy usage --json`: every number or short word whose name speaks of quota, in the CLI's own words. */
export function readAgyUsage(stdout:string):string[]{
 let parsed:unknown;
 try{parsed=JSON.parse(stdout);}catch{parsed=jsonLines(stdout).at(-1);}
 const lines:string[]=[];
 // The CLI wraps quota in command.data; the envelope's usage is request token counts, not account quota.
 const root=record(parsed),body=record(root.result),command=record(root.command??body.command);
 if(root.command!==undefined||body.command!==undefined){
  const groups=record(command.data).groups;
  if(!Array.isArray(groups))return [];
  // Only read the documented bucket fields. Do not display account metadata or free-form errors/descriptions.
  const label=(value:unknown)=>{const text=str(value).trim();return /^[\p{L}\p{N} ._+()/-]{1,64}$/u.test(text)?text:'';};
  for(const group of groups){
   const entry=record(group);
   if(!Array.isArray(entry.buckets))continue;
   for(const item of entry.buckets){
    const bucket=record(item),fraction=bucket.remaining_fraction;
    if(typeof fraction!=='number'||!Number.isFinite(fraction)||fraction<0||fraction>1)continue;
    const window=label(bucket.window),name=label(bucket.name)||label(bucket.id)||'한도';
    const reset=str(bucket.reset_time);
    const at=/^\d{4}-\d{2}-\d{2}T/.test(reset)&&Number.isFinite(Date.parse(reset))?new Date(reset).toISOString():'';
    const title=[label(entry.name),name].filter(Boolean).join(' › ');
    lines.push(excerpt(title,80)+(window?' ('+excerpt(window,24)+')':'')+': '+Math.round(fraction*1000)/10+'% 남음'+(at?' · 초기화 '+at:''));
    if(lines.length===12)return lines;
   }
  }
  return lines;
 }
 const walk=(value:unknown,path:string,depth:number)=>{
  if(lines.length>=10||depth>5)return;
  if(Array.isArray(value)){value.slice(0,8).forEach((item,index)=>{const row=record(item),name=str(row.name)||str(row.model)||str(row.id)||str(row.label)||String(index+1);walk(item,path?path+' › '+name:name,depth+1);});return;}
  if(value!==null&&typeof value==='object'){for(const [key,item] of Object.entries(value)){if(/token|secret|key|auth|cookie|email|account_?id/i.test(key))continue;walk(item,path?path+' › '+key:key,depth+1);}return;}
  const leaf=path.split(' › ').at(-1)??'';
  if(!/percent|remaining|used|usage|limit|reset|quota|plan|tier|window|credits?/i.test(path)||/^(name|model|id|label|status)$/i.test(leaf))return;
  if(typeof value==='number'&&Number.isFinite(value)||typeof value==='boolean'||typeof value==='string'&&value.length>0&&value.length<=80)lines.push(excerpt(path+': '+String(value),140));
 };
 walk(parsed,'',0);
 return lines;
}

const Stored=z.object({version:z.literal(1),connection:AntigravityConnection.nullable()});
const zeroUsage=(totalTokens=0)=>({input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}});

export class AntigravityGemini {
 private readonly now:()=>number;
 /** A signed-in answer is trusted for a minute, so a chat turn does not start two processes; any failed run clears it. */
 private signedInUntil=0;
 private writing:Promise<unknown>=Promise.resolve();
 /** The planning flags of the installed binary, read again after ten minutes (it may have been updated). */
 private planFlags:{binary:string;at:number;flags:string[]}|undefined;
 constructor(private readonly file:string,private readonly options:AntigravityOptions={}){this.now=options.now??Date.now;}

 /** Whether the binary can be found now (a file search only; nothing is run). */
 async installed(){return (await this.binary())!==null;}
 private binary(){return findCliBinary(definition,{binaryPath:this.options.binaryPath??null},this.options);}
 private environment(binary:string){const env=cliEnvironment(definition,binary,this.options);delete env.GEMINI_API_KEY;delete env.GOOGLE_API_KEY;return env;}
 private exec(binary:string,args:readonly string[],cwd:string,timeoutMs:number,extra:{signal?:AbortSignal|undefined;onStop?:()=>void;onStdoutLine?:((line:string)=>void)|undefined;maxBytes?:number}={}):Promise<BoundedResult>{
  return runBounded({file:binary,args,cwd,env:this.environment(binary),timeoutMs,maxBytes:extra.maxBytes??64*1024,signal:extra.signal,onStop:extra.onStop,onStdoutLine:extra.onStdoutLine});
 }
 private async scratch<T>(work:(cwd:string)=>Promise<T>):Promise<T>{
  const cwd=await mkdtemp(join(tmpdir(),'agentos-agy-'));
  try{return await work(cwd);}finally{await rm(cwd,{recursive:true,force:true}).catch(()=>undefined);}
 }
 private get probeTimeout(){return this.options.probeTimeoutMs??spec.probeTimeoutMs;}

 /** Installed, version and login state, through `agy --version` and `agy login --status` only. */
 async probe():Promise<AntigravityProbe>{
  const binary=await this.binary(),checkedAt=new Date(this.now()).toISOString();
  if(!binary){this.signedInUntil=0;return {installed:false,binaryPath:null,version:null,login:'not-installed',detail:'이 컴퓨터에서 agy 실행 파일을 찾지 못했습니다. 설치: '+spec.installCommand,checkedAt};}
  return this.scratch(async cwd=>{
   const version=await this.exec(binary,definition.versionArgs,cwd,this.probeTimeout).catch(()=>null);
   const versionText=version&&version.exitCode===0?excerpt((version.stdout.trim()||version.stderr.trim()).split('\n')[0]??'',80)||null:null;
   const state=await this.loginState(binary,cwd);
   return {installed:true,binaryPath:binary,version:versionText,...state,checkedAt};
  });
 }
 private async loginState(binary:string,cwd:string):Promise<Pick<AntigravityProbe,'login'|'detail'>>{
  const status=await this.exec(binary,['login','--status'],cwd,this.probeTimeout).catch(()=>null);
  this.signedInUntil=0;
  if(!status)return {login:'unknown',detail:'agy login --status 를 실행하지 못했습니다.'};
  if(status.timedOut)return {login:'unknown',detail:'agy login --status 가 '+Math.round(this.probeTimeout/1000)+'초 안에 끝나지 않았습니다.'};
  if(status.exitCode===0){this.signedInUntil=this.now()+60_000;return {login:'ok',detail:null};}
  if(status.exitCode===1)return {login:'required',detail:spec.loginHint};
  return {login:'unknown',detail:'agy login --status 가 알 수 없는 종료 코드 '+(status.exitCode??status.signal)+' 로 끝났습니다.'};
 }
 /** Null when signed in; otherwise why a run cannot start. Never starts a sign-in. */
 private async blocked(binary:string,cwd:string):Promise<AgyFailure|null>{
  if(this.now()<this.signedInUntil)return null;
  const state=await this.loginState(binary,cwd);
  if(state.login==='ok')return null;
  if(state.login==='required')return kinds[0]!.failure;
  return {type:'unknown',reason:'CLI login state unknown',message:'Antigravity CLI의 로그인 상태를 확인하지 못했습니다: '+(state.detail??'알 수 없음')};
 }

 private async flagsForPlan(binary:string,cwd:string,signal:AbortSignal):Promise<string[]>{
  const known=this.planFlags;
  if(known&&known.binary===binary&&this.now()-known.at<600_000)return known.flags;
  const help=await this.exec(binary,['--help'],cwd,this.probeTimeout,{signal}).catch(()=>null);
  // A help text that could not be read is asked for again next time; this run goes without the flags.
  if(!help||help.timedOut||help.cancelled)return [];
  const flags=agyPlanFlags(help.stdout+'\n'+help.stderr);
  this.planFlags={binary,at:this.now(),flags};
  return flags;
 }

 private async load():Promise<AntigravityConnection|null>{
  try{const parsed=Stored.safeParse(JSON.parse(await readFile(this.file,'utf8')));return parsed.success?parsed.data.connection:null;}
  catch{return null;}
 }
 private save(connection:AntigravityConnection|null):Promise<void>{
  const next=this.writing.catch(()=>undefined).then(async()=>{
   await mkdir(dirname(this.file),{recursive:true,mode:0o700});
   const temp=this.file+'.'+randomUUID()+'.tmp';
   await writeFile(temp,JSON.stringify({version:1,connection}),{mode:0o600});
   await chmod(temp,0o600);await rename(temp,this.file);
  });
  this.writing=next;return next;
 }
 connection():Promise<AntigravityConnection|null>{return this.load();}

 /** Only list advertised models, plus the option to use the CLI's own default. */
 private async readModels(binary:string,cwd:string):Promise<Pick<AntigravityConnection,'models'|'modelSource'>>{
  const first:AgyModel={id:spec.defaultModelId,name:spec.defaultModelName};
  const listed=await this.exec(binary,['models'],cwd,this.probeTimeout,{maxBytes:256*1024}).catch(()=>null);
  const fromCli=listed&&listed.exitCode===0&&!listed.timedOut?parseAgyModels(listed.stdout).filter(model=>model.id!==spec.defaultModelId):[];
  return {models:[first,...fromCli],modelSource:fromCli.length?'cli':'default'};
 }
 /** Makes or refreshes a connection: needs the CLI installed and signed in. */
 async connect(input:{name?:string|undefined}):Promise<{created:boolean;connection:AntigravityConnection;probe:AntigravityProbe}>{
  const probe=await this.probe();
  if(!probe.installed||!probe.binaryPath)throw new AppError('provider_not_configured','Antigravity CLI(agy)가 이 컴퓨터에 설치되어 있지 않습니다. 설치: '+spec.installCommand,409);
  if(probe.login!=='ok')throw new AppError('provider_reauthentication_required',probe.login==='required'?loginHelp:'Antigravity CLI의 로그인 상태를 확인하지 못했습니다: '+(probe.detail??'알 수 없음'),409);
  const binary=probe.binaryPath,models=await this.scratch(cwd=>this.readModels(binary,cwd));
  const existing=await this.load();
  const connection:AntigravityConnection={id:existing?.id??randomUUID(),label:input.name?.trim()||existing?.label||spec.label,createdAt:existing?.createdAt??new Date(this.now()).toISOString(),...models,...existing?.usage?{usage:existing.usage}:{}};
  await this.save(connection);
  return {created:!existing,connection,probe};
 }
 async rename(label:string):Promise<AntigravityConnection>{
  const existing=await this.load();if(!existing)throw new AppError('provider_not_configured','The selected provider connection is not configured',409);
  const next={...existing,label};await this.save(next);return next;
 }
 /** Forgets the connection. The CLI's own sign-in is not touched (sign out with the CLI itself). */
 async remove():Promise<void>{this.signedInUntil=0;await this.save(null);}

 /** What `agy usage --json` says about the plan's quota, kept with the connection. "조회 불가" with the reason when it cannot be read. */
 async readUsage():Promise<AntigravityUsage>{
  const checkedAt=new Date(this.now()).toISOString(),none=(reason:string):AntigravityUsage=>({available:false,lines:[],reason,checkedAt});
  const binary=await this.binary();
  let usage:AntigravityUsage;
  if(!binary)usage=none('agy 가 설치되어 있지 않습니다');
  else usage=await this.scratch(async cwd=>{
   const blocked=await this.blocked(binary,cwd);
   if(blocked)return none(blocked.type==='authentication_error'?'로그인 필요 — 터미널에서 '+spec.loginCommand:'로그인 상태 확인 불가');
   const result=await this.exec(binary,['usage','--json'],cwd,this.probeTimeout,{maxBytes:256*1024}).catch(()=>null);
   if(!result||result.timedOut)return none('agy usage 가 제때 답하지 않았습니다');
   const output=readAgyOutput(result.stdout);
   if(result.exitCode!==0||output.status==='ERROR'||output.error){const failure=classifyAgyFailure([output.error,result.stderr].join(' '),result.exitCode);if(failure.type==='authentication_error')this.signedInUntil=0;return none(excerpt(failure.message,160));}
   const lines=readAgyUsage(result.stdout);
   return lines.length?{available:true,lines,checkedAt}:none('CLI가 알아볼 수 있는 한도 값을 주지 않았습니다');
  });
  const existing=await this.load();
  if(existing)await this.save({...existing,usage});
  return usage;
 }

 /**
  * One reply: `agy -p <prompt> --output-format stream-json [--model <id>]`, as model stream events (start, text, done / error).
  * It never throws for what the CLI did: a failure is an `error` event whose `errorMessage` is the worker's classified form, so the
  * health rules, the retry and the failover policies read it like any provider's failure, and `providerMessage` the Korean sentence
  * the owner reads. `plan` makes it a planning run (neon-plans.ts): the CLI's plan mode and sandbox where it has them, the `json`
  * envelope and a time limit of its own.
  */
 async *stream(input:{modelId:string;cliModelId?:string;context:PromptContext;signal?:AbortSignal|undefined;plan?:{timeoutMs:number}|undefined;replyTools?:AgyReplyTools|undefined}):AsyncGenerator<ModelStreamEvent>{
  const message=(content:{type:'text';text:string}[],extra:Record<string,unknown>={})=>({role:'assistant' as const,content,api:spec.api,provider:spec.providerId,model:input.modelId,usage:zeroUsage(),stopReason:'stop',timestamp:this.now(),...extra});
  const failed=(failure:AgyFailure):ModelStreamEvent=>{
   const aborted=failure.type==='aborted',code=providerErrorCodes[failure.type];
   if(failure.type==='authentication_error')this.signedInUntil=0;
   return {type:'error',reason:aborted?'aborted':'error',error:{...message([],{stopReason:aborted?'aborted':'error',errorCode:code,errorMessage:formatProviderFailure({type:failure.type,...failure.status?{status:failure.status}:{},code,reason:failure.reason})}),providerMessage:failure.message}};
  };
  const cancelled:AgyFailure={type:'aborted',reason:'request cancelled',message:'요청이 취소되었습니다.'};
  if(input.signal?.aborted){yield failed(cancelled);return;}
  const binary=await this.binary();
  if(!binary){
   // Not a provider's answer but a missing program: the connection's own fault, in words the owner can act on.
   yield {type:'error',reason:'error',error:{...message([],{stopReason:'error',errorCode:'provider_not_configured',errorMessage:'Antigravity CLI(agy)를 이 컴퓨터에서 찾지 못했습니다. 설치한 뒤 다시 시도하세요: '+spec.installCommand}),providerMessage:'Antigravity CLI(agy)를 이 컴퓨터에서 찾지 못했습니다.'}};
   return;
  }
  const cwd=await mkdtemp(join(tmpdir(),'agentos-agy-')),stop=new AbortController();
  const signal=input.signal?AbortSignal.any([input.signal,stop.signal]):stop.signal;
  let running:Promise<BoundedResult>|undefined,endpoint:Awaited<ReturnType<typeof attachAgyMcp>>|undefined;
  let cleaning:Promise<void>|undefined;
  const clean=()=>cleaning??=rm(cwd,{recursive:true,force:true}).catch(()=>undefined);
  try{
   const blocked=await this.blocked(binary,cwd);
   if(blocked){yield failed(blocked);return;}
   const timeoutMs=Math.min(this.options.runTimeoutMs??spec.runTimeoutMs,input.plan?.timeoutMs??Infinity);
   const planFlags=input.plan?await this.flagsForPlan(binary,cwd,signal):[];
   if(input.signal?.aborted){yield failed(cancelled);return;}
   const replyTools=input.plan?undefined:input.replyTools;
   let deadline=Infinity,mcpCalled=false;
   const margin=Math.min(120_000,Math.floor(timeoutMs/5));
   try{if(replyTools)endpoint=await attachAgyMcp(cwd,{...replyTools,call:(...args)=>{mcpCalled=true;return replyTools.call(...args);}},signal,timeoutMs,()=>deadline-performance.now()-margin);}
   catch{yield failed(signal.aborted?cancelled:{type:'unknown',reason:'local MCP setup failed',message:'Antigravity CLI에 AgentOS 도구를 연결하지 못했습니다.'});return;}
   const cliModelId=input.cliModelId??input.modelId,offered=replyTools?.tools.map(tool=>tool.name)??[];
   // The CLI's headless gate is scoped to these tools for this reply; AgentOS still checks every call.
   const mcpFlags=endpoint?['--settings',JSON.stringify({permissions:{allow:offered.map(name=>`mcp(${agyMcpServer}/${name})`)}})]:[];
   const args=(format:string)=>['-p',buildAgyPrompt(input.context,spec,offered),'--output-format',format,...planFlags,...mcpFlags,...cliModelId===spec.defaultModelId?[]:['--model',cliModelId]];
   let queue:(AgyProgress|string)[]=[],wake:(()=>void)|undefined,finished=false;
   const onStop=endpoint?()=>{void endpoint?.close();}:undefined;
   const steps=agySteps('agy-cli-'+randomUUID()+'-',offered,event=>{
    // Adjacent deltas can share one update; never move one past a tool or an interim boundary.
    const last=queue.at(-1);
    if(typeof event==='string'&&typeof last==='string'&&last.length+event.length<=4096)queue[queue.length-1]=last+event;
    else queue.push(event);
    wake?.();
   });
   deadline=performance.now()+timeoutMs;
   const exec=(format:string)=>this.exec(binary,args(format),cwd,Math.max(1,Math.ceil(deadline-performance.now())),{signal,onStop,maxBytes:this.options.maxOutputBytes??spec.maxOutputBytes,onStdoutLine:format==='stream-json'?steps.read:undefined});
   running=exec(input.plan?'json':'stream-json');
   void running.then(()=>{finished=true;wake?.();},()=>{finished=true;wake?.();});
   let text='',opened=false;
   const partial=()=>message(opened?[{type:'text',text}]:[]);
   yield {type:'start',partial:partial()};
   while(!signal.aborted){
    const batch=queue;queue=[];
    for(const event of batch){
     if(signal.aborted)break;
     if(typeof event!=='string'){
      if(event.type==='agy.interim')text='';
      yield event;continue;
     }
     if(!opened){opened=true;yield {type:'text_start',contentIndex:0,partial:partial()};}
     for(let offset=0;offset<event.length;offset+=4096){const delta=event.slice(offset,offset+4096);text+=delta;yield {type:'text_delta',contentIndex:0,delta,partial:partial()};}
    }
    if(queue.length)continue;
    if(finished||signal.aborted)break;
    await new Promise<void>(resolve=>{wake=resolve;});wake=undefined;
   }
   let result:BoundedResult,output:ReturnType<typeof readAgyOutput>;
   try{
    result=await running;
    output=readAgyOutput(oneLine(result.stdout));
    // Explicit option rejection is the only safe retry. Keep the reply-local MCP gate and the original deadline.
    const diagnostic=[output.error,result.stderr,result.stdout.slice(0,4096)].join('\n');
    if(!input.plan&&!steps.activity&&!mcpCalled&&!signal.aborted&&!result.timedOut&&!result.truncated&&result.exitCode!==0&&deadline>performance.now()&&rejectedStreamJson(diagnostic)){
     running=exec('json');result=await running;output=readAgyOutput(oneLine(result.stdout));
    }
   }catch{yield failed({type:'unknown',reason:'CLI could not be started',message:'Antigravity CLI를 실행하지 못했습니다.'});return;}
   await endpoint?.close();
   if(endpoint)await clean();
   if(!signal.aborted)yield* steps.unfinished();
   if(result.cancelled||input.signal?.aborted){yield failed(cancelled);return;}
   if(result.timedOut){const seconds=Math.round(timeoutMs/1000);yield failed({type:'timeout',reason:'request timed out after '+seconds+'s',message:'Antigravity CLI가 '+seconds+'초 안에 답하지 않아 멈췄습니다. 다시 시도하거나 더 짧게 물어보세요.'});return;}
   if(result.truncated){yield failed({type:'unknown',reason:'CLI output over the size limit',message:'Antigravity CLI의 출력이 크기 제한을 넘어 멈췄습니다.'});return;}
   if(endpoint){
    const diagnostics=output.error+'\n'+result.stderr,legacy=rejectedSettings(diagnostics);
    // Older CLIs reject the flag. Do not silently rerun without the MCP permissions.
    if(legacy||headlessMcpDenial.test(diagnostics)||output.deniedActions.some(action=>deniedAgyTool(action,offered))){yield failed(toolPermissionFailure(legacy));return;}
   }
   if(result.exitCode!==0||output.error||(output.status&&output.status!=='SUCCESS')){yield failed(classifyAgyFailure([output.error,output.status==='SUCCESS'?'':output.status,result.stderr].join(' '),result.exitCode));return;}
   if(!output.seen){yield failed({type:'unknown',reason:'CLI output not recognized',message:'Antigravity CLI의 출력을 알아볼 수 없습니다(버전이 바뀌었을 수 있습니다)'+(excerpt(result.stdout,120)?': '+excerpt(result.stdout,120):'.')});return;}
   // The CLI's response repeats what it said between its tools; that was shown as interim messages, so the answer is what came after the last one.
   const bare=(value:string)=>value.replace(/\s+/g,''),repeats=!!output.response&&!!steps.segment.trim()&&bare(output.response)===bare(steps.said);
   const answer=repeats?steps.segment.trim():output.response??(steps.segment||output.deltas);
   if(!answer.trim()){yield failed({type:'unknown',reason:'CLI returned an empty response',message:'Antigravity CLI가 빈 답을 돌려주었습니다.'});return;}
   if(!opened){opened=true;yield {type:'text_start',contentIndex:0,partial:partial()};}
   if(!text){for(let offset=0;offset<answer.length;offset+=4096){const delta=answer.slice(offset,offset+4096);text+=delta;yield {type:'text_delta',contentIndex:0,delta,partial:partial()};}}
   // The terminal response, not the drafts or interim narration, is the durable answer and next model's context.
   text=answer;
   yield {type:'text_end',contentIndex:0,content:text,partial:partial()};
   this.signedInUntil=this.now()+60_000;
   const usage=output.usage??steps.measured??zeroUsage();
   yield {type:'agy.usage',usage,turns:Math.max(1,output.numTurns??steps.turns),final:true} satisfies AgyProgress;
   yield {type:'done',reason:'stop',message:{...partial(),usage}};

  }finally{
   // A consumer that stopped early ends the process; the scratch directory goes once it has.
   stop.abort();
   await running?.catch(()=>undefined);
   await endpoint?.close();
   await clean();
  }
 }
}
