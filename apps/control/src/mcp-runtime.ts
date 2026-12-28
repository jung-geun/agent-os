import {spawn,type ChildProcess} from 'node:child_process';
import {stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {adsenseApiUrl} from '@agent-os/contracts/mcp-connectors';
import {colabBearer,colabQuotaProject,colabClient,colabErrorText,createColabServer} from './mcp-builtin/colab.ts';
import {createAdsenseServer} from './mcp-builtin/adsense.ts';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {UnauthorizedError,type OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {ReadBuffer,serializeMessage} from '@modelcontextprotocol/sdk/shared/stdio.js';
import type {Transport} from '@modelcontextprotocol/sdk/shared/transport.js';
import {ElicitRequestSchema,ErrorCode,McpError,type CallToolResult,type ElicitRequest,type ElicitResult,type GetPromptResult,type JSONRPCMessage,type Prompt,type ReadResourceResult,type Resource,type ResourceTemplate,type Tool} from '@modelcontextprotocol/sdk/types.js';
import {colabMcpUrl,isColabMcpHost,mcpLimits,type McpServerState,type McpServerStatus,type McpServerStored} from '@agent-os/contracts/mcp-servers';
import {McpConnectionError,connectionFailure,httpStatusOf} from './mcp-failure.ts';
import {resolveSecretRecord} from './secret-ref.ts';

/*
 * Talking to the owner's MCP servers (configuration: mcp-servers.ts; agent tools: mcp-tools.ts). A server is started or connected
 * lazily on first use, its tool list is cached (and kept across restarts by the caller), a failed connection is retried with an
 * exponential backoff (a remote server's by itself, so it is back without anyone calling it), a session the remote server no longer
 * knows is replaced by a new one within the same call, an idle connection is closed after 10 minutes and every call has a time limit. A stdio server runs in its own
 * process group with a minimal environment (none of Control's credentials) so stopping it stops everything it started.
 */

const stderrKeep=4096;
const killGraceMs=2000;
const backoffBaseMs=2000,backoffMaxMs=5*60_000;
/** Control's environment carries credentials; a stdio server gets only these, plus what the owner configured for it. */
const passedEnv=['PATH','LANG','LC_ALL','LC_CTYPE','TMPDIR','USER','LOGNAME','SHELL','TZ'] as const;

export function stdioEnvironment(configured:Record<string,string>):Record<string,string>{
 const env:Record<string,string>={HOME:homedir(),PATH:'/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'};
 for(const name of passedEnv){const value=process.env[name];if(value)env[name]=value;}
 return {...env,...configured};
}
const expandHome=(path:string)=>path==='~'?homedir():path.startsWith('~/')?join(homedir(),path.slice(2)):path;
const short=(text:string,max=300)=>{const clean=text.replace(/\s+/g,' ').trim();return clean.length>max?clean.slice(0,max-1)+'…':clean;};
export const errorText=(error:unknown)=>{
 if(error instanceof McpConnectionError)return error.message;
 if(error instanceof McpError&&error.code===ErrorCode.RequestTimeout)return '시간 제한 안에 응답하지 않았습니다';
 if(error instanceof UnauthorizedError||error instanceof Error&&error.name==='UnauthorizedError')return 'OAuth 로그인이 필요합니다 (설정 → MCP 서버에서 로그인)';
 return short(error instanceof Error?error.message:String(error));
};

/**
 * stdio transport of the MCP SDK, but the server is the leader of its own process group: close() sends SIGTERM to the whole group,
 * then SIGKILL to whatever is left after a grace period, so helpers the server started (npx, uvx, a shell) never outlive it.
 */
export class ProcessGroupStdioTransport implements Transport{
 onclose?:()=>void;onerror?:(error:Error)=>void;onmessage?:(message:JSONRPCMessage)=>void;
 private child:ChildProcess|undefined;
 private readonly buffer=new ReadBuffer();
 private tail='';
 private finished=false;
 private exited:Promise<void>|undefined;
 constructor(private readonly params:{command:string;args:string[];cwd:string;env:Record<string,string>}){}
 get pid(){return this.child?.pid;}
 /** The end of what the server wrote to stderr, for error messages. */
 get stderr(){return this.tail;}
 start():Promise<void>{
  return new Promise((resolve,reject)=>{
   const child=spawn(this.params.command,this.params.args,{cwd:this.params.cwd,env:this.params.env,detached:true,stdio:['pipe','pipe','pipe'],windowsHide:true});
   this.child=child;
   this.exited=new Promise(done=>child.once('exit',()=>done()));
   child.once('error',error=>{reject(error);this.onerror?.(error);void this.finish();});
   child.once('spawn',()=>resolve());
   child.once('exit',()=>{void this.finish();});
   child.stdout!.on('data',(chunk:Buffer)=>{
    this.buffer.append(chunk);
    for(;;){
     let message:JSONRPCMessage|null;
     // A line that is not JSON-RPC (a server logging to stdout) is skipped; the line is consumed either way.
     try{message=this.buffer.readMessage();}catch{continue;}
     if(!message)break;
     this.onmessage?.(message);
    }
   });
   child.stderr!.on('data',(chunk:Buffer)=>{this.tail=(this.tail+chunk.toString('utf8')).slice(-stderrKeep);});
   child.stdin!.on('error',()=>undefined);
  });
 }
 send(message:JSONRPCMessage):Promise<void>{
  return new Promise((resolve,reject)=>{
   const stdin=this.child?.stdin;
   if(!stdin||this.finished||!stdin.writable)return reject(new Error('MCP 서버 프로세스가 실행 중이 아닙니다.'));
   if(stdin.write(serializeMessage(message)))resolve();else stdin.once('drain',()=>resolve());
  });
 }
 private signalGroup(signal:NodeJS.Signals){
  const pid=this.child?.pid;
  if(pid===undefined)return;
  try{process.kill(-pid,signal);}catch{/* the group is gone */}
 }
 private async finish(){
  if(this.finished)return;
  this.finished=true;
  // The server is gone (or going): whatever it left behind in its group goes with it.
  this.signalGroup('SIGTERM');
  setTimeout(()=>this.signalGroup('SIGKILL'),killGraceMs).unref();
  this.buffer.clear();
  this.onclose?.();
 }
 async close(){
  const child=this.child;
  if(!child)return;
  try{child.stdin?.end();}catch{/* already closed */}
  this.signalGroup('SIGTERM');
  const exited=await Promise.race([this.exited!.then(()=>true),new Promise<boolean>(done=>setTimeout(()=>done(false),killGraceMs).unref())]);
  // Children of the server can outlive a server that exited at SIGTERM; SIGKILL reaches every member left in the group.
  this.signalGroup('SIGKILL');
  if(!exited)await Promise.race([this.exited,new Promise(done=>setTimeout(done,1000).unref())]);
  await this.finish();
 }
}

/** How long close() lets a running attempt to connect end by itself. */
const closeGraceMs=1000;

export interface CachedTools {
 tools:Tool[];server:{name:string;version:string}|null;at:string;
 /** The server offers resources (mcp_resources reads them). */
 resources?:boolean;
 /** Its prompts (null: it offers none or did not answer), shown as /mcp__<server>__<prompt> commands. */
 prompts?:Pick<Prompt,'name'|'description'|'arguments'|'title'>[]|null;
}
/** Answers a server's elicitation (a question to the user in the middle of a call); the run that made the call asks its card. */
export type Elicitor=(params:ElicitRequest['params'],signal:AbortSignal)=>Promise<ElicitResult>;
export interface RuntimeHooks {
 /** OAuth of a remote server (mcp-oauth.ts): the provider with its stored tokens, or undefined when the server does not use OAuth. */
 authProvider?:(config:McpServerStored)=>OAuthClientProvider|undefined;
 /** Test seam for Colab; the in-process facade pins the Google URL and headers. */
 colabFetch?:typeof fetch;
 /** AdSense stays in Control; no OAuth token crosses a process or HTTP boundary except to Google. */
 adsenseToken?:(config:McpServerStored,rejected?:string)=>Promise<string|null>;
 /** Keeps a freshly listed tool list (persisted by mcp-servers.ts so the next start does not have to start the server). */
 saveTools(id:string,cache:CachedTools):void;
 loadTools(id:string):CachedTools|undefined;
 now?:()=>number;
 idleStopMs?:number;
 /** How often idle connections are closed and broken remote ones tried again (default 30 s; each server keeps its own pause). */
 sweepMs?:number;
}

function colabConfig(config:McpServerStored){
 if(config.transport!=='http'||config.url!==colabMcpUrl||config.oauth)throw new Error('Use only the official Colab MCP HTTPS endpoint with a user OAuth bearer and quota project.');
 const headers=Object.fromEntries(Object.entries(config.headers).map(([key,value])=>[key.toLowerCase(),value]));
 const bearer=headers.authorization?.match(/^Bearer (\S+)$/i)?.[1],project=headers['x-goog-user-project'];
 if(!bearer||!project||!colabBearer.safeParse(bearer).success||!colabQuotaProject.safeParse(project).success)
  throw new Error('Colab needs a user OAuth bearer and an explicit Google Cloud quota project.');
 return {bearer,project};
}
interface Live {client:Client;transport:Transport;closing:boolean}
/** One configured server: its connection (when open), backoff after failures and the last tool list. */
export class McpConnection{
 private live:Promise<Live>|undefined;
 private opened:Live|undefined;
 private failures=0;
 private retryAt=0;
 private lastError:string|null=null;
 private failure:{error:McpConnectionError;at:string}|null=null;
 private lastSuccessAt:string|null=null;
 private lastUsed=0;
 private inflight=0;
 private checkedAt:string|null=null;
 private listing:Promise<CachedTools>|undefined;
 /** Calls in flight that can answer an elicitation, latest last: the server's question goes to the run of the newest call. */
 private readonly elicitors:{elicit:Elicitor|undefined;signal:AbortSignal;run:string}[]=[];
 constructor(readonly config:McpServerStored,private readonly hooks:RuntimeHooks){}
 private now(){return this.hooks.now?.()??Date.now();}
 get connected(){return !!this.opened&&!this.opened.closing;}
 get busy(){return this.inflight>0;}
 get idleFor(){return this.now()-this.lastUsed;}
 get pid(){return this.opened?.transport instanceof ProcessGroupStdioTransport?this.opened.transport.pid:undefined;}

 status():McpServerStatus{
  const cache=this.hooks.loadTools(this.config.id);
  const state:McpServerState=!this.config.enabled?'off':this.connected?'connected':this.live?'connecting':this.lastError?'error':'idle';
  return {state,detail:state==='off'?null:this.lastError??(cache?.server?cache.server.name+' '+cache.server.version:null),toolCount:null,serverToolCount:cache?cache.tools.length:null,checkedAt:this.checkedAt??cache?.at??null,server:cache?.server??null,...cache?{resources:cache.resources===true,prompts:cache.prompts?cache.prompts.length:null}:{},
   failure:this.failure&&state==='error'?{code:this.failure.error.code,at:this.failure.at,retryAt:this.recoverable?new Date(Math.max(this.retryAt,this.now())).toISOString():null}:null,lastSuccessAt:this.lastSuccessAt??cache?.at??null};
 }

 /** Whether trying again without the owner can help: not while a login or a permission is missing. */
 private get recoverable(){return this.config.enabled&&this.config.transport!=='stdio'&&!!this.failure&&this.failure.error.code!=='sign_in';}
 /** The server answered: whatever was wrong is over. */
 succeeded(){this.failures=0;this.retryAt=0;this.lastError=null;this.failure=null;this.lastSuccessAt=new Date(this.now()).toISOString();}
 /** Something changed that may have fixed it (a login): the next use tries at once. */
 forgive(){this.failures=0;this.retryAt=0;this.lastError=null;this.failure=null;}
 /** The connection problem to show until the server answers again (no news while a working connection is open). */
 failed(error:unknown){
  if(this.connected)return;
  if(error instanceof McpConnectionError)this.failure={error,at:new Date(this.now()).toISOString()};
  this.lastError=errorText(error);
 }
 /** Connects again by itself once the pause after a failure is over (McpRuntime's sweep). */
 async recover(){
  if(!this.recoverable||this.connected||this.live||this.now()<this.retryAt)return;
  await this.tools({start:true,timeoutMs:10_000}).catch(()=>null);
 }

 /** Ends the attempt to connect that runs now (close): a server that does not answer must not hold up a shutdown or a changed setting. */
 private opening:AbortController|undefined;
 /** Opens the connection (starting a stdio server) unless it is open; fails fast while a backoff after a failure runs. */
 connect(options:{timeoutMs?:number;signal?:AbortSignal}={}):Promise<Live>{
  if(this.live)return this.live;
  const wait=this.retryAt-this.now();
  if(wait>0){
   const text=(this.lastError??'연결 실패')+' (다시 시도까지 '+Math.ceil(wait/1000)+'초)',known=this.failure?.error;
   return Promise.reject(known?new McpConnectionError(known.code,known.host,text,known.status):new Error(text));
  }
  const stop=new AbortController();
  const attempt=this.open({...options,signal:options.signal?AbortSignal.any([options.signal,stop.signal]):stop.signal});
  this.live=attempt;this.opening=stop;
  attempt.then(live=>{this.opened=live;this.succeeded();},error=>{
   // Closed while connecting: not the server's failure.
   if(stop.signal.aborted)return;
   if(this.live===attempt)this.live=undefined;
   this.failures++;this.retryAt=this.now()+Math.min(backoffBaseMs*2**(this.failures-1),backoffMaxMs);
   this.failed(error);
  });
  return attempt;
 }
 private async open(options:{timeoutMs?:number;signal?:AbortSignal}):Promise<Live>{
  const config=this.config;
  let transport:Transport;
  if(config.transport!=='stdio'&&isColabMcpHost(config.url)){
   const {bearer,project}=colabConfig(config),[local,server]=InMemoryTransport.createLinkedPair();
   await createColabServer(bearer,project,this.hooks.colabFetch).connect(server);
   transport=local;
  }else if(config.transport==='stdio'){
   const cwd=config.cwd?expandHome(config.cwd):homedir();
   if(!(await stat(cwd).catch(()=>undefined))?.isDirectory())throw new Error('작업 디렉터리가 없습니다: '+cwd);
   // Configured values may be SecretRefs (env:, file:, keychain:, op://): resolved for this start only, never stored or shown.
   transport=new ProcessGroupStdioTransport({command:expandHome(config.command),args:config.args,cwd,env:stdioEnvironment(await resolveSecretRecord(config.env,'환경 변수'))});
  }else if(config.transport==='http'&&config.url===adsenseApiUrl&&config.oauth){
   const [clientSide,serverSide]=InMemoryTransport.createLinkedPair();
   const builtin=createAdsenseServer(rejected=>this.hooks.adsenseToken?.(config,rejected)??Promise.resolve(null));
   await builtin.connect(serverSide);
   transport=clientSide;
  }else{
   const init={headers:await resolveSecretRecord(config.headers,'헤더')};
   const authProvider=config.oauth?this.hooks.authProvider?.(config):undefined;
   const options={requestInit:init,...authProvider?{authProvider}:{}};
   transport=config.transport==='http'?new StreamableHTTPClientTransport(new URL(config.url),options):new SSEClientTransport(new URL(config.url),options);
  }
  // elicitation (form mode): a server may ask the user for input during a call; the newest call's run asks with its question card.
  const client=new Client({name:'agentos-native-agent',version:'1'},{capabilities:{elicitation:{}}});
  client.setRequestHandler(ElicitRequestSchema,async(request,extra)=>{
   // The protocol does not say which call a question belongs to: with calls of several runs in flight it could reach the wrong
   // person, so it is declined then (the server sees "decline" and may go on without the answer).
   const current=this.elicitors.at(-1);
   if(!current?.elicit||request.params.mode==='url'||new Set(this.elicitors.map(item=>item.run)).size>1)return {action:'decline'};
   return current.elicit(request.params,AbortSignal.any([current.signal,extra.signal]));
  });
  const live:Live={client,transport,closing:false};
  try{
   await client.connect(transport,{timeout:options.timeoutMs??Math.min(config.timeoutMs,30_000),...options.signal?{signal:options.signal}:{}});
  }catch(error){
   const stderr=transport instanceof ProcessGroupStdioTransport?short(transport.stderr,300):'';
   live.closing=true;
   await transport.close().catch(()=>undefined);
   if(config.transport!=='stdio'){const failure=connectionFailure(error,config.url);if(failure)throw failure;}
   const reason=errorText(error);
   throw new Error(reason==='Connection closed'&&config.transport==='stdio'?'MCP 서버 프로세스가 초기화 중에 종료되었습니다'+(stderr?': '+stderr:''):reason+(stderr?' — stderr: '+stderr:''));
  }
  // Set after connect: the SDK sets its own handler while connecting and calls this one from it.
  const previous=transport.onclose;
  transport.onclose=()=>{
   previous?.();
   if(this.opened===live){this.opened=undefined;this.live=undefined;}
   if(!live.closing)this.lastError='연결이 끊어졌습니다. 다음에 쓸 때 다시 연결합니다.';
  };
  this.lastUsed=this.now();
  return live;
 }

 /** The remote server refused the request because it no longer knows this session (it restarted): nothing was run, so it is safe to send again. */
 private sessionGone(live:Live,error:unknown){
  const status=httpStatusOf(error);
  if(this.config.transport==='sse')return status===404||status===400&&/session/i.test(String((error as Error).message));
  if(!(live.transport instanceof StreamableHTTPClientTransport)||!live.transport.sessionId)return false;
  return status===404||status===400&&/session/i.test(String((error as Error).message));
 }
 /** Lets go of a connection that no longer works; the next use opens a new one. */
 private drop(live:Live){
  if(this.opened!==live)return false;
  live.closing=true;this.opened=void 0;this.live=void 0;
  void live.client.close().catch(()=>null).then(()=>live.transport.close()).catch(()=>null);
  return true;
 }
 /** Runs one request on the open connection (opening it first): a lost session is renewed once, a lost server is explained and let go. */
 private async using<T>(options:{timeoutMs?:number;signal?:AbortSignal},work:(client:Client)=>Promise<T>):Promise<T>{
  for(let attempt=0;;attempt++){
   const live=await this.connect(options);
   try{const result=await work(live.client);this.lastSuccessAt=new Date(this.now()).toISOString();return result;}
   catch(error){
    if(this.config.transport==='stdio'||options.signal?.aborted||error instanceof McpError&&error.code===ErrorCode.RequestTimeout)throw error;
    if(attempt===0&&this.sessionGone(live,error)){this.drop(live);continue;}
    const failure=connectionFailure(error,this.config.url);
    if(!failure)throw error;
    if(this.drop(live))this.failed(failure);
    throw failure;
   }
  }
 }

 /** The last tool list (this process or an earlier one), without asking the server. */
 cached():CachedTools|null{return this.hooks.loadTools(this.config.id)??null;}
 /** The server's tools: listed again when connected (or when `start`), else the cached list; null when never listed. */
 async tools(options:{start:boolean;timeoutMs:number}):Promise<CachedTools|null>{
  if(!this.connected&&!options.start)return this.hooks.loadTools(this.config.id)??null;
  this.listing??=(async()=>{
   try{
    return await this.using({timeoutMs:options.timeoutMs},async client=>{
    const tools:Tool[]=[];let cursor:string|undefined;
    for(let page=0;page<20&&tools.length<mcpLimits.maxToolsPerServer;page++){
     const result=await client.listTools(cursor?{cursor}:undefined,{timeout:Math.max(options.timeoutMs,5000)});
     tools.push(...result.tools);
     cursor=result.nextCursor;if(!cursor)break;
    }
    const version=client.getServerVersion(),capabilities=client.getServerCapabilities();
    // Prompts become slash commands: listed with the tools so the "/" list needs no running server.
    let prompts:CachedTools['prompts']=null;
    if(capabilities?.prompts){
     try{
      const found:Prompt[]=[];let next:string|undefined;
      for(let page=0;page<5&&found.length<mcpLimits.maxPromptsPerServer;page++){const result=await client.listPrompts(next?{cursor:next}:undefined,{timeout:Math.max(options.timeoutMs,5000)});found.push(...result.prompts);next=result.nextCursor;if(!next)break;}
      prompts=found.slice(0,mcpLimits.maxPromptsPerServer).map(prompt=>({name:prompt.name,...prompt.title?{title:String(prompt.title).slice(0,200)}:{},...prompt.description?{description:String(prompt.description).slice(0,500)}:{},...prompt.arguments?{arguments:prompt.arguments.slice(0,20).map(item=>({name:item.name,...item.description?{description:String(item.description).slice(0,200)}:{},...item.required?{required:true}:{}}))}:{}}));
     }catch{prompts=null;}
    }
    const cache:CachedTools={tools:tools.slice(0,mcpLimits.maxToolsPerServer),server:version?{name:String(version.name).slice(0,120),version:String(version.version).slice(0,60)}:null,at:new Date(this.now()).toISOString(),resources:!!capabilities?.resources,prompts};
    this.checkedAt=cache.at;this.lastUsed=this.now();
    this.hooks.saveTools(this.config.id,cache);
    return cache;
    });
   }finally{this.listing=undefined;}
  })();
  return this.listing;
 }

 async call(name:string,args:Record<string,unknown>,signal?:AbortSignal,options:{elicit?:Elicitor|undefined;run?:string}={}):Promise<CallToolResult>{
  this.inflight++;this.lastUsed=this.now();
  const limit=this.config.timeoutMs,started=this.now();
  // Every call is listed (also those that cannot ask), so a question is never handed to another run's card.
  const elicitor={elicit:options.elicit,signal:signal??new AbortController().signal,run:options.run??''};
  this.elicitors.push(elicitor);
  try{
   return await this.using({timeoutMs:Math.min(limit,30_000),...signal?{signal}:{}},async client=>{
   // First use after a restart: the cached tool list is refreshed in the background once the server is up.
   if(!this.checkedAt)void this.tools({start:false,timeoutMs:10_000}).catch(()=>undefined);
   const left=Math.max(1000,limit-(this.now()-started));
   const result=await client.callTool({name,arguments:args},undefined,{timeout:left,maxTotalTimeout:left,...signal?{signal}:{}});
   return result as CallToolResult;
   });
  }catch(error){
   if(error instanceof McpError&&error.code===ErrorCode.RequestTimeout)throw new Error('MCP 도구 '+name+'이(가) '+Math.round(limit/1000)+'초 안에 응답하지 않아 중단했습니다.');
   throw error;
  }finally{
   this.inflight--;this.lastUsed=this.now();
   const at=this.elicitors.indexOf(elicitor);if(at>=0)this.elicitors.splice(at,1);
  }
 }
 /** One request of the server beside tools (resources, prompts), connecting first, within the server's time limit. */
 private async request<T>(work:(client:Client,timeout:number)=>Promise<T>,signal?:AbortSignal):Promise<T>{
  this.inflight++;this.lastUsed=this.now();
  try{
   return await this.using({timeoutMs:Math.min(this.config.timeoutMs,30_000),...signal?{signal}:{}},client=>work(client,this.config.timeoutMs));
  }finally{this.inflight--;this.lastUsed=this.now();}
 }
 /** Resources and resource templates the server lists (a few pages at most). */
 resources(signal?:AbortSignal):Promise<{resources:Resource[];templates:ResourceTemplate[]}>{
  return this.request(async(client,timeout)=>{
   const resources:Resource[]=[],templates:ResourceTemplate[]=[];let next:string|undefined;
   for(let page=0;page<10&&resources.length<mcpLimits.maxResourcesListed;page++){const result=await client.listResources(next?{cursor:next}:undefined,{timeout,...signal?{signal}:{}});resources.push(...result.resources);next=result.nextCursor;if(!next)break;}
   try{const result=await client.listResourceTemplates(undefined,{timeout,...signal?{signal}:{}});templates.push(...result.resourceTemplates);}catch{/* templates are optional */}
   return {resources:resources.slice(0,mcpLimits.maxResourcesListed),templates:templates.slice(0,50)};
  },signal);
 }
 readResource(uri:string,signal?:AbortSignal):Promise<ReadResourceResult>{
  return this.request((client,timeout)=>client.readResource({uri},{timeout,...signal?{signal}:{}}),signal);
 }
 getPrompt(name:string,args:Record<string,string>,signal?:AbortSignal):Promise<GetPromptResult>{
  return this.request((client,timeout)=>client.getPrompt({name,arguments:args},{timeout,...signal?{signal}:{}}),signal);
 }

 async close(){
  const pending=this.live;
  this.live=undefined;
  const opening=this.opened?undefined:this.opening;
  this.opening=undefined;
  // An attempt about to end by itself keeps its own reason (a refused sign-in closes the connection from inside the attempt).
  const giveUp=opening&&setTimeout(()=>opening.abort(new Error('연결을 닫았습니다.')),closeGraceMs);
  const live=this.opened??await pending?.catch(()=>undefined);
  clearTimeout(giveUp);
  this.opened=undefined;
  if(!live)return;
  live.closing=true;
  await live.client.close().catch(()=>undefined);
  await live.transport.close().catch(()=>undefined);
 }
}

/** Every configured server's connection, kept in step with the configuration, with the idle sweep. */
export class McpRuntime{
 private readonly connections=new Map<string,McpConnection>();
 private readonly sweep:NodeJS.Timeout;
 constructor(private readonly hooks:RuntimeHooks){
  this.sweep=setInterval(()=>{void this.stopIdle();void this.recover();},hooks.sweepMs??30_000);
  this.sweep.unref();
 }
 /** Servers of approved project files (mcp-project.ts): kept beside the owner's, never touched by configure(). */
 private readonly extra=new Map<string,McpConnection>();
 /** The connection of a project server, made (or remade when its definition changed) on demand. */
 project(config:McpServerStored):McpConnection{
  const known=this.extra.get(config.id);
  if(known&&JSON.stringify(known.config)===JSON.stringify(config))return known;
  if(known)void known.close();
  const connection=new McpConnection(config,this.hooks);
  this.extra.set(config.id,connection);
  return connection;
 }
 /** Stops the project servers whose ids are not in `keep` (their file changed or was no longer approved). */
 async dropProjects(keep:(id:string)=>boolean){
  const gone=[...this.extra].filter(([id])=>!keep(id));
  for(const [id] of gone)this.extra.delete(id);
  await Promise.all(gone.map(([,connection])=>connection.close()));
 }
 /** Applies the configuration: a changed, removed or switched-off server is disconnected (its process stopped). */
 async configure(servers:readonly McpServerStored[]){
  const wanted=new Map(servers.map(server=>[server.id,server]));
  const stopping:Promise<void>[]=[];
  for(const [id,connection] of this.connections){
   const next=wanted.get(id);
   if(!next||JSON.stringify(next)!==JSON.stringify(connection.config)){this.connections.delete(id);stopping.push(connection.close());}
  }
  for(const server of servers)if(!this.connections.has(server.id))this.connections.set(server.id,new McpConnection(server,this.hooks));
  await Promise.all(stopping);
 }
 get(id:string){return this.connections.get(id)??this.extra.get(id);}
 all(){return [...this.connections.values(),...this.extra.values()];}
 /** Closes a connection now (an OAuth login changed its tokens); the next use connects again. */
 async reconnect(id:string){const connection=this.connections.get(id);await connection?.close();connection?.forgive();}
 /** Tries every broken remote server whose pause is over. */
 async recover(){await Promise.all(this.all().map(connection=>connection.recover()));}
 /** Closes connections nobody used for the idle period (stdio servers stop; the next use starts them again). */
 async stopIdle(){
  const idle=this.hooks.idleStopMs??mcpLimits.idleStopMs;
  await Promise.all(this.all().filter(connection=>connection.connected&&!connection.busy&&connection.idleFor>=idle).map(connection=>connection.close()));
 }
 /** A fresh connection to `config` that lists its tools and is closed again: the owner's connection test. */
 async test(config:McpServerStored):Promise<CachedTools>{
  const probe=new McpConnection(config,{...this.hooks,saveTools:()=>undefined,loadTools:()=>undefined});
  try{
   if(config.transport!=='stdio'&&isColabMcpHost(config.url)){
    const {bearer,project}=colabConfig(config),api=colabClient(bearer,project,this.hooks.colabFetch);
    try{await api.connect();await api.check();}
    catch(error){throw new Error(colabErrorText(error));}
    finally{await api.close();}
   }
   const result=await probe.tools({start:true,timeoutMs:Math.min(config.timeoutMs,30_000)});
   if(!result)throw new Error('도구 목록을 받지 못했습니다.');
   this.hooks.saveTools(config.id,result);
   // The server works again: calls need not wait for the end of the pause.
   this.connections.get(config.id)?.succeeded();
   return result;
  }catch(error){if(config.transport!=='stdio')this.connections.get(config.id)?.failed(error);throw error;}
  finally{await probe.close();}
 }
 async close(){clearInterval(this.sweep);const all=this.all();this.connections.clear();this.extra.clear();await Promise.all(all.map(connection=>connection.close()));}
}
