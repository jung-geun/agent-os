import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {McpAlwaysLoad,McpImportRequest,McpServerInput,McpServerStored,colabMcpUrl,isColabMcpHost,mcpLimits,mcpToolAllowed,mcpToolPolicy,type McpImportList,type McpOAuthStart,type McpToolPolicy,type McpServerList,type McpServerView,type McpTestResult} from '@agent-os/contracts/mcp-servers';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {McpApprovals,McpApprovalDecisionBody,type McpApprovalOptions,type McpApprovalWho} from './mcp-approvals.ts';
import {McpRuntime,errorText,type CachedTools} from './mcp-runtime.ts';
import {agentToolNames,mcpRunTools,type McpRunInfo} from './mcp-tools.ts';
import {findImports} from './mcp-config-files.ts';
import {mcpCommandSource} from './mcp-commands.ts';
import {McpOAuth} from './mcp-oauth.ts';
import {McpProjects} from './mcp-project.ts';
import {McpConnectors,registerMcpConnectorRoutes} from './mcp-connectors.ts';
import {McpRegistryCatalog,registerMcpRegistryRoutes} from './mcp-registry.ts';
import type {McpCommandSource} from './custom-commands.ts';
import type {LifecycleHooks} from './lifecycle-hooks.ts';
import type {NativeRunContext} from './native-requester.ts';
import {requestHeaders} from './settings.ts';

/*
 * MCP servers the owner connects (contracts: packages/contracts/src/mcp-servers.ts). The configuration lives in Control's private
 * store (`mcp-servers.json`, 0600, out of reach of the agent's file tools and exec), secret values included; routes return only the
 * names of environment variables and headers. The last tool list of each server is kept too (`mcp-tool-cache.json`), so an idle
 * server is not started just to tell a new run which tools it has. Routes are owner-only (agent-route-policy: 'deny').
 *
 * Also here: OAuth logins of remote servers (mcp-oauth.ts), project `.mcp.json` files waiting for the owner's approval
 * (mcp-project.ts) and servers other tools configured, offered for import (mcp-config-files.ts: ~/.claude.json, ~/.codex/config.toml).
 *
 * "항상 불러오기" (`mcp-always-load.json`, ids of servers): every run starts with those servers' tools instead of finding them with
 * tool_search. Kept beside the configuration, not in it: McpServerStored is strict, so an older generation would refuse the file.
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const configKey='mcp-servers.json',cacheKey='mcp-tool-cache.json',alwaysKey='mcp-always-load.json';
const AlwaysFile=z.object({servers:z.array(z.string())});
const Stored=z.object({servers:z.array(McpServerStored)});
const CacheFile=z.record(z.string(),z.object({tools:z.array(z.any()),server:z.object({name:z.string(),version:z.string()}).nullable(),at:z.string(),review:z.boolean().optional()}));

/** Secret entries from the owner over the stored values: a value sets it, none keeps the stored one, a missing name removes it. */
function mergeSecrets(entries:readonly {name:string;value?:string|undefined}[],stored:Record<string,string>,kind:'env'|'header'):Record<string,string>{
 const out:Record<string,string>={},seen=new Set<string>();
 for(const {name,value} of entries){
  const key=kind==='header'?name.toLowerCase():name;
  if(seen.has(key))throw new AppError('invalid_input',(kind==='env'?'환경 변수 ':'헤더 ')+name+'이(가) 두 번 있습니다.',422);
  seen.add(key);
  const kept=value??Object.entries(stored).find(([existing])=>kind==='header'?existing.toLowerCase()===key:existing===name)?.[1];
  if(kept===undefined)throw new AppError('invalid_input',(kind==='env'?'환경 변수 ':'헤더 ')+name+'의 값을 입력하세요.',422);
  out[name]=kept;
 }
 return out;
}

export class McpServerService{
 private servers:McpServerStored[]=[];
 private cache:Record<string,CachedTools & {review?:boolean}>={};
 private always=new Set<string>();
 private writes:Promise<unknown>=Promise.resolve();
 readonly runtime:McpRuntime;
 /** Where calls of a server marked "승인 필요" wait for the owner; without it such calls are refused. */
 readonly approvals:McpApprovals|undefined;
 /** OAuth logins of remote servers; tokens in the private store (mcp-oauth.json). */
 connectors?:McpConnectors;
 readonly oauth:McpOAuth;
 /** Project .mcp.json files and the owner's decisions about them. */
 readonly projects:McpProjects;
 constructor(private readonly store:Store,private readonly options:{audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void;idleStopMs?:number;sweepMs?:number;approvals?:McpApprovals;colabFetch?:typeof fetch;
  /** Where other tools' configuration is read for imports (default the user's home; CODEX_HOME for Codex when set). */home?:string;codexHome?:string}={}){
  this.approvals=options.approvals;
  this.oauth=new McpOAuth(store,{...options.onError?{onError:options.onError}:{},onChange:id=>{void this.runtime.reconnect(id);}});
  this.projects=new McpProjects(store,{...options.audit?{audit:options.audit}:{},...options.onError?{onError:options.onError}:{}});
  this.runtime=new McpRuntime({saveTools:(id,cache)=>{const previous=this.cache[id],names=(v:CachedTools)=>JSON.stringify(v.tools.map(t=>t.name).sort());this.cache[id]={...cache,review:!!previous&&(previous.review||names(previous)!==names(cache))};this.persist(cacheKey,()=>this.cache);},loadTools:id=>this.cache[id],...options.colabFetch?{colabFetch:options.colabFetch}:{},authProvider:config=>this.oauth.provider(config),adsenseToken:(config,rejected)=>this.oauth.adsenseToken(config,rejected),...options.idleStopMs?{idleStopMs:options.idleStopMs}:{},...options.sweepMs?{sweepMs:options.sweepMs}:{}});
 }
 async start(){
  const read=async<T>(key:string,schema:z.ZodType<T>,fallback:T)=>{
   const text=await this.store.get(key);if(!text)return fallback;
   try{return schema.parse(JSON.parse(text));}catch(error){this.options.onError?.(error);return fallback;}
  };
  this.servers=(await read(configKey,Stored,{servers:[]})).servers;
  this.cache=await read(cacheKey,CacheFile,{}) as Record<string,CachedTools>;
  // Never reuse a raw list cached by a pre-facade installation.
  for(const server of this.servers)if(server.transport!=='stdio'&&isColabMcpHost(server.url)&&this.cache[server.id]?.server?.name!=='agentos-colab')delete this.cache[server.id];
  this.always=new Set((await read(alwaysKey,AlwaysFile,{servers:[]})).servers.filter(id=>this.servers.some(server=>server.id===id)));
  await this.approvals?.start();
  await this.oauth.start();await this.projects.start();
  await this.runtime.configure(this.servers);
 }
 /** Writes one file after the previous write, so two quick changes land in order. */
 private persist(key:string,value:()=>unknown){
  const write=this.writes.catch(()=>undefined).then(()=>this.store.set(key,JSON.stringify(value())));
  this.writes=write;
  write.catch(error=>this.options.onError?.(error));
  return write;
 }
 private async save(next:McpServerStored[]){
  this.servers=next;
  await this.persist(configKey,()=>({servers:this.servers}));
  await this.runtime.configure(this.servers);
 }
 private find(id:string){const server=this.servers.find(item=>item.id===id);if(!server)throw new AppError('not_found','MCP 서버를 찾을 수 없습니다.',404);return server;}
 configured():readonly McpServerStored[]{return this.servers;}
 /** The tools a server offered when last listed, as the server described them (annotations included); null when never listed. */
 reviewNeeded(id:string){return !this.cache[id]||!!this.cache[id].review;}
 cachedTools(id:string):CachedTools['tools']|null{return this.cache[id]?.tools??null;}
 /** Sets policies of tools that have none yet (the connector catalog's defaults); returns how many were set. */
 async addToolPolicies(id:string,policies:Record<string,McpToolPolicy>):Promise<number>{
  const previous=this.find(id);
  const added=Object.entries(policies).filter(([tool])=>!Object.hasOwn(previous.toolPolicies,tool));
  if(!added.length)return 0;
  const server=McpServerStored.parse({...previous,toolPolicies:{...previous.toolPolicies,...Object.fromEntries(added)},updatedAt:new Date().toISOString()});
  await this.save(this.servers.map(item=>item.id===id?server:item));
  await this.options.audit?.('mcp_server.updated',{id,name:server.name,toolPolicies:added.length});
  return added.length;
 }

 view(server:McpServerStored):McpServerView{
  const status=this.runtime.get(server.id)?.status()??{state:server.enabled?'idle' as const:'off' as const,detail:null,toolCount:null,serverToolCount:null,checkedAt:null,server:null};
  const cache=this.cache[server.id];
  const common={id:server.id,name:server.name,label:server.label??null,enabled:server.enabled,tools:server.tools,requireApproval:server.requireApproval,toolPolicies:server.toolPolicies,mainOnly:server.mainOnly,timeoutMs:server.timeoutMs,createdAt:server.createdAt,updatedAt:server.updatedAt,
   status:{...status,toolCount:cache?agentToolNames(server,cache.tools).size:null}};
  return server.transport==='stdio'
   ?{...common,transport:'stdio',command:server.command,args:server.args,cwd:server.cwd??null,env:Object.keys(server.env).map(name=>({name,configured:true as const}))}
   :{...common,transport:server.transport,url:server.url,headers:Object.keys(server.headers).map(name=>({name,configured:true as const})),oauth:server.oauth,auth:this.oauth.status(server)};
 }
 list():McpServerList{return {items:this.servers.map(server=>this.view(server))};}

 private build(input:unknown,previous?:McpServerStored):McpServerStored{
  const parsed=McpServerInput.parse(input),now=new Date().toISOString();
  const colab=parsed.transport!=='stdio'&&isColabMcpHost(parsed.url);
  if((colab||previous&&previous.transport!=='stdio'&&isColabMcpHost(previous.url))&&
     (parsed.transport!=='http'||parsed.url!==colabMcpUrl||parsed.oauth))
   throw new AppError('invalid_input','Colab must use the pinned official HTTPS endpoint and user OAuth bearer headers.',422);
  if(this.servers.some(item=>item.name===parsed.name&&item.id!==previous?.id))throw new AppError('conflict','같은 이름의 MCP 서버가 이미 있습니다: '+parsed.name,409);
  const base={id:previous?.id??randomUUID(),name:parsed.name,...parsed.label?{label:parsed.label}:{},enabled:parsed.enabled,tools:parsed.tools,requireApproval:parsed.requireApproval,toolPolicies:parsed.toolPolicies,mainOnly:parsed.mainOnly,timeoutMs:parsed.timeoutMs,createdAt:previous?.createdAt??now,updatedAt:now};
  if(parsed.transport==='stdio')return McpServerStored.parse({...base,transport:'stdio',command:parsed.command,args:parsed.args,...parsed.cwd?{cwd:parsed.cwd}:{},env:mergeSecrets(parsed.env,previous?.transport==='stdio'?previous.env:{},'env')});
  // Stored header values belong to the origin they were typed for: when the address moves to another origin they are not
  // carried over (a kept token would be sent to a host the owner never gave it to); the owner types them again.
  const origin=(url:string)=>{try{return new URL(url).origin;}catch{return '';}};
  const kept=previous&&previous.transport!=='stdio'&&origin(previous.url)===origin(parsed.url)?previous.headers:{};
  if(previous&&previous.transport!=='stdio'&&kept!==previous.headers&&parsed.headers.some(header=>header.value===undefined))
   throw new AppError('invalid_input','주소의 호스트가 바뀌었습니다. 이전 주소에 저장한 헤더 값은 새 주소로 보내지 않습니다. 헤더 값을 다시 입력하세요.',422);
  return McpServerStored.parse({...base,transport:parsed.transport,url:parsed.url,oauth:parsed.oauth,headers:mergeSecrets(parsed.headers,kept,'header')});
 }
 async create(input:unknown):Promise<McpServerView>{
  if(this.servers.length>=mcpLimits.maxServers)throw new AppError('invalid_input','MCP 서버는 '+mcpLimits.maxServers+'개까지 등록할 수 있습니다.',422);
  const server=this.build(input);
  await this.save([...this.servers,server]);
  await this.options.audit?.('mcp_server.created',{id:server.id,name:server.name,transport:server.transport});
  return this.view(server);
 }
 async update(id:string,input:unknown):Promise<McpServerView>{
  const previous=this.find(id),server=this.build(input,previous);
  // A different command or address may expose different tools: the old list no longer describes it.
  const target=(item:McpServerStored)=>item.transport==='stdio'?JSON.stringify([item.command,item.args,item.cwd]):item.transport+' '+item.url;
  if(target(previous)!==target(server)||previous.transport!==server.transport){delete this.cache[id];void this.persist(cacheKey,()=>this.cache);}
  // Tokens belong to one address and to a server that logs in with OAuth.
  if(server.transport==='stdio'||!server.oauth||previous.transport==='stdio'||previous.url!==server.url)this.oauth.forget(id);
  await this.save(this.servers.map(item=>item.id===id?server:item));
  await this.options.audit?.('mcp_server.updated',{id,name:server.name,transport:server.transport,enabled:server.enabled});
  return this.view(server);
 }
 async setEnabled(id:string,enabled:boolean):Promise<McpServerView>{
  const previous=this.find(id),server={...previous,enabled,updatedAt:new Date().toISOString()};
  await this.save(this.servers.map(item=>item.id===id?server:item));
  await this.options.audit?.('mcp_server.updated',{id,name:server.name,enabled});
  return this.view(server);
 }
 async restoreDefinition(value:unknown){const server=McpServerStored.parse(value);
  if(this.servers.some(s=>s.id===server.id||s.name===server.name)||this.servers.length>=mcpLimits.maxServers)throw new AppError('revision_conflict','같은 MCP 서버가 있거나 등록 한도에 도달했습니다.',409);
  await this.save([...this.servers,server]);
 }
 /**
  * Adds a server cloned from another installation, switched off: a command or an address another computer chose does not start here
  * before the owner looked at it. The same command or address under the same name is kept as it is; a taken name gets a number.
  */
 async restoreClone(value:unknown,login:unknown):Promise<{id:string;name:string;created:boolean}>{
  const given=McpServerStored.parse(value),target=(item:McpServerStored)=>item.transport==='stdio'?JSON.stringify([item.command,item.args]):item.transport+' '+item.url;
  const twin=this.servers.find(item=>item.name===given.name&&target(item)===target(given));
  if(twin)return {id:twin.id,name:twin.name,created:false};
  let name=given.name;
  for(let n=2;this.servers.some(item=>item.name===name);n++)name=given.name.slice(0,20).replace(/-$/,'')+'-'+n;
  const server=McpServerStored.parse({...given,name,enabled:false,id:this.servers.some(item=>item.id===given.id)?randomUUID():given.id,updatedAt:new Date().toISOString()});
  await this.restoreDefinition(server);
  try{if(login)await this.oauth.restoreLogin(server,login);}
  catch(error){await this.remove(server.id);throw error;}
  await this.options.audit?.('mcp_server.created',{id:server.id,name,transport:server.transport,cloned:true});
  return {id:server.id,name,created:true};
 }
 async toolPolicy(id:string,name:string,policy:McpToolPolicy|null){const s=this.find(id),toolPolicies={...s.toolPolicies};if(policy===null)delete toolPolicies[name];else toolPolicies[name]=policy;
  await this.save(this.servers.map(item=>item.id===id?{...s,toolPolicies,updatedAt:new Date().toISOString()}:item));
 }
 async remove(id:string){
  const server=this.find(id);
  delete this.cache[id];
  this.oauth.forget(id);
  if(this.always.delete(id))void this.persist(alwaysKey,()=>({servers:[...this.always]}));
  await this.save(this.servers.filter(item=>item.id!==id));
  void this.persist(cacheKey,()=>this.cache);
  await this.options.audit?.('mcp_server.removed',{id,name:server.name});
  return {deleted:true};
 }
 /** Servers whose tools every run starts with ("항상 불러오기"); the others wait behind tool_search. */
 alwaysLoaded():ReadonlySet<string>{return this.always;}
 async setAlwaysLoad(id:string,on:boolean):Promise<z.infer<typeof McpAlwaysLoad>>{
  const server=this.find(id);
  if(on)this.always.add(id);else this.always.delete(id);
  await this.persist(alwaysKey,()=>({servers:[...this.always]}));
  await this.options.audit?.('mcp_server.always_load',{id,name:server.name,alwaysLoad:on});
  return {servers:[...this.always]};
 }
 /** Connects afresh (even when switched off), lists the tools and disconnects; the list becomes the server's cached one. */
 async test(id:string):Promise<McpTestResult>{
  const server=this.find(id),started=Date.now();
  try{
   const result=await this.runtime.test(server);
   if(this.cache[id]?.review){delete this.cache[id]!.review;await this.persist(cacheKey,()=>this.cache);}
   const names=agentToolNames(server,result.tools);
   return {ok:true,error:null,server:result.server,elapsedMs:Date.now()-started,tools:result.tools.map(tool=>({name:tool.name,policy:mcpToolPolicy(server,tool.name),policySet:Object.hasOwn(server.toolPolicies,tool.name),agentName:names.get(tool.name)??null,description:(tool.description??tool.title??'').slice(0,500)}))};
  }catch(error){return {ok:false,error:errorText(error),server:null,elapsedMs:Date.now()-started,tools:[]};}
 }
 /**
  * Every tool each server offered when its tools were last listed (kept in the cache; nothing is started here): the name the agent
  * calls it by (null when the allow/deny lists or a block leave it out) and its policy. `unlisted` names servers never listed.
  */
 catalog():{tools:{serverId:string;server:string;tool:string;agentName:string|null;policy:McpToolPolicy;description:string;serverEnabled:boolean;mainOnly:boolean}[];unlisted:string[]}{
  const tools=[],unlisted=[];
  for(const server of this.servers){
   const cache=this.cache[server.id];
   if(!cache){unlisted.push(server.name);continue;}
   const names=agentToolNames(server,cache.tools);
   for(const tool of cache.tools)tools.push({serverId:server.id,server:server.name,tool:tool.name,agentName:names.get(tool.name)??null,policy:mcpToolPolicy(server,tool.name),description:(tool.description??tool.title??'').slice(0,500),serverEnabled:server.enabled,mainOnly:server.mainOnly});
  }
  return {tools,unlisted};
 }
 runTools(run:McpRunInfo,options:{deadlineMs?:number}={}){
  return mcpRunTools({runtime:this.runtime,servers:()=>this.servers,alwaysLoad:()=>this.always,audit:async(type,payload)=>{await this.options.audit?.(type,payload);},approvals:this.approvals,projects:this.projects},run,options);
 }
 /**
  * One call for a lifecycle hook (lifecycle-hooks.ts): only a server the owner switched on, only a tool its filters let through and that
  * needs no approval, since nobody waits at a card for a hook. The text of the answer; an error answer throws.
  */
 async hookCall(name:string,tool:string,input:Record<string,unknown>,signal:AbortSignal):Promise<string>{
  const server=this.servers.find(item=>item.name===name&&item.enabled);
  if(!server)throw new Error('켜져 있는 MCP 서버가 아닙니다: '+name);
  if(!mcpToolAllowed(server.tools,tool)||mcpToolPolicy(server,tool)!=='allow')throw new Error('훅이 부를 수 없는 도구입니다(차단 또는 승인 필요): '+tool);
  const connection=this.runtime.get(server.id);
  if(!connection)throw new Error('MCP 서버에 연결할 수 없습니다: '+name);
  await this.options.audit?.('mcp_server.hook_call',{id:server.id,name,tool});
  const result=await connection.call(tool,input,signal),text=result.content.map(block=>block.type==='text'?block.text:'').filter(Boolean).join('\n');
  if(result.isError)throw new Error(text.slice(0,500)||'MCP 도구가 오류를 냈습니다.');
  return text;
 }
 /** Prompts of the servers as commands and @server:uri resources (custom-commands.ts uses it). */
 commands():McpCommandSource{return mcpCommandSource({servers:()=>this.servers,runtime:this.runtime,audit:async(type,payload)=>{await this.options.audit?.(type,payload);}});}

 /** Servers in Claude Code's and Codex's configuration, for import (names of variables and headers only). */
 async imports():Promise<McpImportList>{
  const found=await findImports(this.options.home??homedir(),{...this.options.codexHome??process.env.CODEX_HOME?{codexHome:this.options.codexHome??process.env.CODEX_HOME!}:{}});
  const names=new Set(this.servers.map(server=>server.name));
  return {items:found.items.map(item=>({...item.candidate,exists:names.has(item.candidate.name)})),warnings:found.warnings};
 }
 /** Imports one found server (switched off and "승인 필요" unless the owner says otherwise); values of variables and headers copied privately. */
 async importOne(body:unknown):Promise<McpServerView>{
  const input=McpImportRequest.parse(body);
  const found=(await findImports(this.options.home??homedir(),{...this.options.codexHome??process.env.CODEX_HOME?{codexHome:this.options.codexHome??process.env.CODEX_HOME!}:{}})).items.find(item=>item.candidate.key===input.key);
  if(!found)throw new AppError('not_found','가져올 서버를 찾을 수 없습니다. 목록을 새로 고치세요.',404);
  const {definition}=found;
  if(!definition.fields)throw new AppError('invalid_input','가져올 수 없는 서버입니다: '+(definition.problem??''),422);
  const fields=definition.fields;
  const common={name:input.name??definition.name,label:(found.candidate.source==='codex'?'Codex':'Claude Code')+' · '+(found.candidate.scope??'사용자').slice(-60),enabled:input.enabled,requireApproval:input.requireApproval,...definition.tools?{tools:definition.tools}:{},...definition.timeoutMs?{timeoutMs:definition.timeoutMs}:{}};
  const view=await this.create(fields.transport==='stdio'
   ?{...common,transport:'stdio',command:fields.command,args:fields.args,...fields.cwd?{cwd:fields.cwd}:{},env:Object.entries(fields.env).map(([name,value])=>({name,value}))}
   :{...common,transport:fields.transport,url:fields.url,oauth:fields.oauth,headers:Object.entries(fields.headers).map(([name,value])=>({name,value}))});
  await this.options.audit?.('mcp_server.imported',{id:view.id,name:view.name,source:found.candidate.source,from:found.candidate.sourcePath});
  return view;
 }
 /** Starts an OAuth login of a remote server: the address the owner opens. */
 async oauthStart(id:string,redirectUrl:string):Promise<McpOAuthStart>{
  const server=this.find(id);
  const started=await this.oauth.begin(server,redirectUrl);
  await this.options.audit?.('mcp_server.oauth_started',{id,name:server.name});
  return started;
 }
 /** The authorization server's answer (the owner's browser comes back): tokens stored, the connection made again. */
 async oauthFinish(state:string,code:string):Promise<McpServerView>{
  const id=await this.oauth.finish(state,code,serverId=>this.servers.find(item=>item.id===serverId));
  const server=this.find(id);
  delete this.cache[id];void this.persist(cacheKey,()=>this.cache);
  await this.options.audit?.('mcp_server.oauth_logged_in',{id,name:server.name});
  return this.view(server);
 }
 async oauthLogout(id:string):Promise<McpServerView>{
  const server=this.find(id);
  await this.oauth.logout(id);
  await this.runtime.reconnect(id);
  await this.options.audit?.('mcp_server.oauth_logged_out',{id,name:server.name});
  return this.view(server);
 }
 async close(){await this.approvals?.close();await this.runtime.close();await this.oauth.close();await this.projects.close();await this.writes.catch(()=>undefined);}
}

const Id=z.object({id:z.uuid()});
const Enabled=z.object({enabled:z.boolean()}).strict();
const AlwaysBody=z.object({alwaysLoad:z.boolean()}).strict();
/** Owner-only routes (agent-route-policy: 'deny'); an agent credential, a delegated owner credential and an agent-run request are refused. */
const OAuthStartBody=z.object({origin:z.string().max(300).optional()}).strict();
const OAuthCallback=z.object({code:z.string().max(4096).optional(),state:z.string().max(200).optional(),error:z.string().max(200).optional(),error_description:z.string().max(500).optional()}).passthrough();
const escapeHtml=(text:string)=>text.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]!);
/** The owner check of every MCP route (also the connector catalog's, mcp-connectors.ts): no agent, no delegated owner. */
export function mcpOwnerGuard(auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>){
 return async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 MCP 서버를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
}
export function registerMcpServerRoutes(app:FastifyInstance,{service,auth,...options}:{service:McpServerService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;/** Control's origin, for the OAuth callback address when the browser's is unknown. */origin?:string}){
 const owner=mcpOwnerGuard(auth);
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/mcp-servers')||request.url.startsWith('/api/mcp/')||request.url.startsWith('/api/mcp-connectors'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/mcp-servers',async request=>{await owner(request);return service.list();});
 app.post('/api/mcp-servers',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await service.create(request.body));});
 app.put('/api/mcp-servers/:id',async request=>{await owner(request,true);return service.update(Id.parse(request.params).id,request.body);});
 app.patch('/api/mcp-servers/:id',async request=>{await owner(request,true);return service.setEnabled(Id.parse(request.params).id,Enabled.parse(request.body).enabled);});
 app.delete('/api/mcp-servers/:id',async request=>{await owner(request,true);return service.remove(Id.parse(request.params).id);});
 app.post('/api/mcp-servers/:id/test',async request=>{await owner(request,true);return service.test(Id.parse(request.params).id);});
 // "항상 불러오기": the servers whose tools every run starts with (the others are found with tool_search).
 app.get('/api/mcp-servers/always-load',async request=>{await owner(request);return {servers:[...service.alwaysLoaded()]};});
 app.put('/api/mcp-servers/:id/always-load',async request=>{await owner(request,true);return service.setAlwaysLoad(Id.parse(request.params).id,AlwaysBody.parse(request.body).alwaysLoad);});
 // Servers Claude Code / Codex know, offered for import.
 app.get('/api/mcp-servers/imports',async request=>{await owner(request);return service.imports();});
 app.post('/api/mcp-servers/imports',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await service.importOne(request.body));});
 // Project .mcp.json files: approval of their exact content before anything in them starts.
 app.get('/api/mcp/project-servers',async request=>{await owner(request);return service.projects.list();});
 app.post('/api/mcp/project-servers/decision',async request=>{await owner(request,true);return service.projects.decide(request.body);});
 // OAuth of remote servers: start (the address to open), the authorization server's callback, logout.
 app.post('/api/mcp-servers/:id/oauth/start',async request=>{
  await owner(request,true);
  const {origin:wanted}=OAuthStartBody.parse(request.body??{});
  const host=request.headers.host??'';
  let base=options.origin;
  if(wanted){try{const url=new URL(wanted);if(url.host===host&&(url.protocol==='http:'||url.protocol==='https:'))base=url.origin;}catch{/* the configured origin */}}
  if(!base)base=(request.protocol==='https'?'https://':'http://')+host;
  return service.oauthStart(Id.parse(request.params).id,base+'/api/mcp/oauth/callback');
 });
 app.delete('/api/mcp-servers/:id/oauth',async request=>{await owner(request,true);return service.oauthLogout(Id.parse(request.params).id);});
 app.get('/api/mcp/oauth/callback',async(request,reply)=>{
  const query=OAuthCallback.safeParse(request.query);
  const page=(status:number,title:string,text:string)=>reply.code(status).header('content-type','text/html; charset=utf-8').header('content-security-policy',"default-src 'none'; style-src 'unsafe-inline'").send('<!doctype html><meta charset="utf-8"><title>'+escapeHtml(title)+'</title><body style="font-family:system-ui;margin:3em"><h1>'+escapeHtml(title)+'</h1><p>'+escapeHtml(text)+'</p></body>');
  try{await owner(request);}catch{return page(401,'로그인이 필요합니다','AgentOS 콘솔에 소유자로 로그인한 브라우저에서 다시 시도하세요.');}
  if(!query.success)return page(400,'잘못된 요청','로그인 응답 형식이 올바르지 않습니다.');
  if(query.data.error)return page(400,'로그인하지 못했습니다',query.data.error==='access_denied'?'접근 동의가 취소되었거나 계정 권한이 없습니다.':'인증 서버가 로그인을 거절했습니다. 계정, 클라이언트 설정과 리디렉션 URI를 확인하세요.');
  if(!query.data.code||!query.data.state)return page(400,'잘못된 요청','code와 state가 없습니다.');
  try{const view=await service.oauthFinish(query.data.state,query.data.code);return page(200,'로그인 완료','MCP 서버 '+view.name+'에 로그인했습니다. 이 창을 닫고 AgentOS로 돌아가세요.');}
  catch(error){return page(error instanceof AppError?error.status:500,'로그인하지 못했습니다',error instanceof Error?error.message:String(error));}
 });
 // Calls waiting for approval (mcp-approvals.ts); only registered where an approval store exists. Policy: 'deny' for agents.
 const approvals=service.approvals;
 if(approvals){
  app.get('/api/mcp/approvals',async request=>{await owner(request);return approvals.list();});
  app.post('/api/mcp/approvals/:id/decision',async request=>{
   await owner(request,true);
   return approvals.decide(Id.parse(request.params).id,McpApprovalDecisionBody.parse(request.body),{kind:'owner'});
  });
 }
}

/** Wires MCP servers into Control (main.ts): routes, and the MCP tools of every native run (NativeAgentService.mcpTools). */
export async function installMcpServers(agent:{mcpTools:(run:NativeRunContext)=>Promise<{tools:AgentTool[];note:string;deferred?:string[];direct?:string[];labels?:Record<string,string>}>;mcpCommands?:McpCommandSource|undefined;hooks?:Pick<LifecycleHooks,'mcpCall'>},{app,auth,store,audit,onError,approval:approvalOptions,origin,home,codexHome}:{app:FastifyInstance;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:Store;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void;approval?:Pick<McpApprovalOptions,'now'|'isManager'|'decision'>;origin?:string;home?:string;codexHome?:string}):Promise<McpServerService>{
 const approvals=new McpApprovals(store,{...audit?{audit}:{},...onError?{onError}:{},...approvalOptions});
 const service=new McpServerService(store,{...audit?{audit}:{},...onError?{onError}:{},approvals,...home?{home}:{},...codexHome?{codexHome}:{}});
 await service.start();
 // Who the run works for, read when a call asks for approval (shown on the card and used to pick the Discord/Telegram conversation).
 const requester=(run:NativeRunContext)=>():McpApprovalWho=>{
  const raw=run.authority().requester,who=raw?.kind==='orchestrator'?raw.on:raw;
  return !who?{kind:'unknown'}:who.kind==='owner'?{kind:'owner'}:who.kind==='automation'||who.kind==='mcp'?{kind:'automation'}:{kind:who.kind,userId:who.userId};
 };
 agent.mcpTools=run=>service.runTools({runId:run.runId,sessionId:run.sessionId,role:run.role,requester:requester(run),cwd:run.cwd,...run.confirmByMode?{confirmByMode:run.confirmByMode}:{},...run.ask?{ask:(question,options)=>run.ask!(question,options)}:{}});
 agent.mcpCommands=service.commands();
 if(agent.hooks)agent.hooks.mcpCall=(server,tool,input,signal)=>service.hookCall(server,tool,input,signal);
 registerMcpServerRoutes(app,{service,auth,...origin?{origin}:{}});
 // The connector catalog (Notion, gog, Google, Afterglow, Apple Home): ready-made servers and the owner's Google OAuth client.
 const connectors=new McpConnectors(store,service,{...audit?{audit}:{},...onError?{onError}:{}});
 await connectors.start();
 service.connectors=connectors;
 registerMcpConnectorRoutes(app,{connectors,auth});
 // The GitHub MCP Registry's remote endpoints (mcp-registry.ts): a snapshot file, read once; nothing is fetched or connected here.
 const registry=new McpRegistryCatalog(store,service,{...audit?{audit}:{},...onError?{onError}:{}});
 await registry.start();
 registerMcpRegistryRoutes(app,{registry,auth});
 app.addHook('preClose',async()=>{await service.close();});
 return service;
}
