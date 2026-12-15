import {randomUUID} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {McpServerInput,McpServerStored,mcpLimits,mcpToolPolicy,type McpToolPolicy,type McpServerList,type McpServerView,type McpTestResult} from '@agent-os/contracts/mcp-servers';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {McpApprovals,McpApprovalDecisionBody,type McpApprovalOptions,type McpApprovalWho} from './mcp-approvals.ts';
import {McpRuntime,errorText,type CachedTools} from './mcp-runtime.ts';
import {agentToolNames,mcpRunTools,type McpRunInfo} from './mcp-tools.ts';
import type {NativeRunContext} from './native-requester.ts';
import {requestHeaders} from './settings.ts';

/*
 * MCP servers the owner connects (contracts: packages/contracts/src/mcp-servers.ts). The configuration lives in Control's private
 * store (`mcp-servers.json`, 0600, out of reach of the agent's file tools and exec), secret values included; routes return only the
 * names of environment variables and headers. The last tool list of each server is kept too (`mcp-tool-cache.json`), so an idle
 * server is not started just to tell a new run which tools it has. Routes are owner-only (agent-route-policy: 'deny').
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const configKey='mcp-servers.json',cacheKey='mcp-tool-cache.json';
const Stored=z.object({servers:z.array(McpServerStored)});
const CacheFile=z.record(z.string(),z.object({tools:z.array(z.any()),server:z.object({name:z.string(),version:z.string()}).nullable(),at:z.string()}));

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
 private cache:Record<string,CachedTools>={};
 private writes:Promise<unknown>=Promise.resolve();
 readonly runtime:McpRuntime;
 /** Where calls of a server marked "승인 필요" wait for the owner; without it such calls are refused. */
 readonly approvals:McpApprovals|undefined;
 constructor(private readonly store:Store,private readonly options:{audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void;idleStopMs?:number;approvals?:McpApprovals}={}){
  this.approvals=options.approvals;
  this.runtime=new McpRuntime({saveTools:(id,cache)=>{this.cache[id]=cache;this.persist(cacheKey,()=>this.cache);},loadTools:id=>this.cache[id],...options.idleStopMs?{idleStopMs:options.idleStopMs}:{}});
 }
 async start(){
  const read=async<T>(key:string,schema:z.ZodType<T>,fallback:T)=>{
   const text=await this.store.get(key);if(!text)return fallback;
   try{return schema.parse(JSON.parse(text));}catch(error){this.options.onError?.(error);return fallback;}
  };
  this.servers=(await read(configKey,Stored,{servers:[]})).servers;
  this.cache=await read(cacheKey,CacheFile,{}) as Record<string,CachedTools>;
  await this.approvals?.start();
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

 view(server:McpServerStored):McpServerView{
  const status=this.runtime.get(server.id)?.status()??{state:server.enabled?'idle' as const:'off' as const,detail:null,toolCount:null,serverToolCount:null,checkedAt:null,server:null};
  const cache=this.cache[server.id];
  const common={id:server.id,name:server.name,label:server.label??null,enabled:server.enabled,tools:server.tools,requireApproval:server.requireApproval,toolPolicies:server.toolPolicies,mainOnly:server.mainOnly,timeoutMs:server.timeoutMs,createdAt:server.createdAt,updatedAt:server.updatedAt,
   status:{...status,toolCount:cache?agentToolNames(server,cache.tools).size:null}};
  return server.transport==='stdio'
   ?{...common,transport:'stdio',command:server.command,args:server.args,cwd:server.cwd??null,env:Object.keys(server.env).map(name=>({name,configured:true as const}))}
   :{...common,transport:server.transport,url:server.url,headers:Object.keys(server.headers).map(name=>({name,configured:true as const}))};
 }
 list():McpServerList{return {items:this.servers.map(server=>this.view(server))};}

 private build(input:unknown,previous?:McpServerStored):McpServerStored{
  const parsed=McpServerInput.parse(input),now=new Date().toISOString();
  if(this.servers.some(item=>item.name===parsed.name&&item.id!==previous?.id))throw new AppError('conflict','같은 이름의 MCP 서버가 이미 있습니다: '+parsed.name,409);
  const base={id:previous?.id??randomUUID(),name:parsed.name,...parsed.label?{label:parsed.label}:{},enabled:parsed.enabled,tools:parsed.tools,requireApproval:parsed.requireApproval,toolPolicies:parsed.toolPolicies,mainOnly:parsed.mainOnly,timeoutMs:parsed.timeoutMs,createdAt:previous?.createdAt??now,updatedAt:now};
  if(parsed.transport==='stdio')return McpServerStored.parse({...base,transport:'stdio',command:parsed.command,args:parsed.args,...parsed.cwd?{cwd:parsed.cwd}:{},env:mergeSecrets(parsed.env,previous?.transport==='stdio'?previous.env:{},'env')});
  return McpServerStored.parse({...base,transport:parsed.transport,url:parsed.url,headers:mergeSecrets(parsed.headers,previous&&previous.transport!=='stdio'?previous.headers:{},'header')});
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
 async remove(id:string){
  const server=this.find(id);
  delete this.cache[id];
  await this.save(this.servers.filter(item=>item.id!==id));
  void this.persist(cacheKey,()=>this.cache);
  await this.options.audit?.('mcp_server.removed',{id,name:server.name});
  return {deleted:true};
 }
 /** Connects afresh (even when switched off), lists the tools and disconnects; the list becomes the server's cached one. */
 async test(id:string):Promise<McpTestResult>{
  const server=this.find(id),started=Date.now();
  try{
   const result=await this.runtime.test(server);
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
  return mcpRunTools({runtime:this.runtime,servers:()=>this.servers,audit:async(type,payload)=>{await this.options.audit?.(type,payload);},approvals:this.approvals},run,options);
 }
 async close(){await this.approvals?.close();await this.runtime.close();await this.writes.catch(()=>undefined);}
}

const Id=z.object({id:z.uuid()});
const Enabled=z.object({enabled:z.boolean()}).strict();
/** Owner-only routes (agent-route-policy: 'deny'); an agent credential, a delegated owner credential and an agent-run request are refused. */
export function registerMcpServerRoutes(app:FastifyInstance,{service,auth}:{service:McpServerService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false)=>{
  const denied=()=>new AppError('forbidden','소유자만 MCP 서버를 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/mcp-servers')||request.url.startsWith('/api/mcp/approvals'))reply.header('cache-control','no-store');return payload;});
 app.get('/api/mcp-servers',async request=>{await owner(request);return service.list();});
 app.post('/api/mcp-servers',async(request,reply)=>{await owner(request,true);return reply.code(201).send(await service.create(request.body));});
 app.put('/api/mcp-servers/:id',async request=>{await owner(request,true);return service.update(Id.parse(request.params).id,request.body);});
 app.patch('/api/mcp-servers/:id',async request=>{await owner(request,true);return service.setEnabled(Id.parse(request.params).id,Enabled.parse(request.body).enabled);});
 app.delete('/api/mcp-servers/:id',async request=>{await owner(request,true);return service.remove(Id.parse(request.params).id);});
 app.post('/api/mcp-servers/:id/test',async request=>{await owner(request,true);return service.test(Id.parse(request.params).id);});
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
export async function installMcpServers(agent:{mcpTools:(run:NativeRunContext)=>Promise<{tools:AgentTool[];note:string}>},{app,auth,store,audit,onError,approval:approvalOptions}:{app:FastifyInstance;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:Store;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void;approval?:Pick<McpApprovalOptions,'expiryMs'|'now'|'isManager'>}):Promise<McpServerService>{
 const approvals=new McpApprovals(store,{...audit?{audit}:{},...onError?{onError}:{},...approvalOptions});
 const service=new McpServerService(store,{...audit?{audit}:{},...onError?{onError}:{},approvals});
 await service.start();
 // Who the run works for, read when a call asks for approval (shown on the card and used to pick the Discord/Telegram conversation).
 const requester=(run:NativeRunContext)=>():McpApprovalWho=>{
  const raw=run.authority().requester,who=raw?.kind==='orchestrator'?raw.on:raw;
  return !who?{kind:'unknown'}:who.kind==='owner'?{kind:'owner'}:who.kind==='automation'?{kind:'automation'}:{kind:who.kind,userId:who.userId};
 };
 agent.mcpTools=run=>service.runTools({runId:run.runId,sessionId:run.sessionId,role:run.role,requester:requester(run)});
 registerMcpServerRoutes(app,{service,auth});
 app.addHook('preClose',async()=>{await service.close();});
 return service;
}
