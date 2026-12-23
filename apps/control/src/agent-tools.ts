import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {AgentToolsDisabledInput,agentToolsProtected,type AgentToolCatalog,type AgentToolInfo} from '@agent-os/contracts/agent-tools';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {McpServerService} from './mcp-servers.ts';
import {requestHeaders} from './settings.ts';

/*
 * The native agent's tools (도구·스킬 app → 도구; contracts: packages/contracts/src/agent-tools.ts).
 *
 * GET /api/tools lists what a new native run gets, read from NativeAgentService.toolCatalog (the same assembly a run uses: built-in
 * tools of each role, the tools installed after construction such as agentos_settings, automation_*, skill_read) and from the MCP
 * servers' last tool lists with their policies. PUT /api/tools/disabled stores the built-in tools the owner switched off in Control's
 * private store (`agent-disabled-tools.json`); NativeAgentService.disabledTools reads the set when each run starts, so main runs and
 * sub-agents started afterwards no longer get those tools (a run already under way keeps the tools it started with). ask_user and
 * todo_write (agentToolsProtected) cannot be switched off; MCP tools are switched off with their server's per-tool policy (차단).
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const storeKey='agent-disabled-tools.json';
const Stored=z.object({disabled:z.array(z.string()).default([])});
export const defaultDisabledTools=()=>Stored.shape.disabled.parse(undefined);
const protectedTools=new Set<string>(agentToolsProtected);
const invalid=(message:string)=>new AppError('invalid_input',message,422);

/** The first sentence of a tool description (at most 240 characters), for a list. */
export function shortDescription(text:string):string{
 const line=text.replace(/\s+/g,' ').trim(),end=line.search(/(?<=[.!?。])\s/);
 const first=end>0?line.slice(0,end):line;
 return first.length>240?first.slice(0,239)+'…':first;
}

export class AgentToolSettings {
 private names=new Set(defaultDisabledTools());
 private writes:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Store,private readonly options:{audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void}={}){}
 async start(){
  const text=await this.store.get(storeKey).catch(()=>undefined);
  if(!text)return;
  try{this.names=new Set(Stored.parse(JSON.parse(text)).disabled.filter(name=>!protectedTools.has(name)));}catch(error){this.options.onError?.(error);}
 }
 /** The switched-off tool names (read when each run starts). */
 disabled():ReadonlySet<string>{return this.names;}
 /**
  * Replaces the switched-off list. Every name must be a tool new runs get now (`known`) or one already switched off (a tool that is
  * not installed right now, such as browser while Chrome is missing, stays off); protected and MCP tools are refused.
  */
 async update(input:unknown,known:ReadonlySet<string>):Promise<string[]>{
  const parsed=AgentToolsDisabledInput.safeParse(input);
  if(!parsed.success)throw invalid('끌 도구 목록을 확인하세요 (영문 소문자·숫자·밑줄 이름, 최대 100개).');
  const next=[...new Set(parsed.data.disabled)].sort();
  for(const name of next){
   if(protectedTools.has(name))throw invalid('"'+name+'"은(는) 실행이 의존하는 도구라 끌 수 없습니다.');
   if(name.startsWith('mcp__'))throw invalid('MCP 도구는 MCP 서버 탭의 도구별 정책(차단)으로 끄세요: '+name);
   if(!known.has(name)&&!this.names.has(name))throw invalid('알 수 없는 도구입니다: '+name);
  }
  const before=[...this.names].sort();
  this.names=new Set(next);
  const write=this.writes.catch(()=>undefined).then(()=>this.store.set(storeKey,JSON.stringify({disabled:next})));
  this.writes=write.catch(error=>this.options.onError?.(error));
  await write;
  await this.options.audit?.('agent_tools.disabled_changed',{before,after:next}).catch(error=>this.options.onError?.(error));
  return next;
 }
}

export interface ToolCatalogDeps {
 agent:{toolCatalog():{name:string;description:string;roles:NativeRole[]}[]};
 settings:AgentToolSettings;
 mcp?:Pick<McpServerService,'catalog'>|undefined;
}
/** Built-in and skill tools from the agent's real tool assembly, then the MCP tools, each with what the owner set for it. */
export function agentToolCatalog({agent,settings,mcp}:ToolCatalogDeps):AgentToolCatalog{
 const off=settings.disabled();
 const items:AgentToolInfo[]=agent.toolCatalog().map(tool=>({name:tool.name,description:shortDescription(tool.description),source:tool.name==='skill_read'?'skill':'builtin',roles:tool.roles,disabled:off.has(tool.name),protected:protectedTools.has(tool.name),mcp:null}));
 const listed=mcp?.catalog()??{tools:[],unlisted:[]};
 for(const tool of listed.tools){
  items.push({name:tool.agentName??'mcp__'+tool.server+'__'+tool.tool,description:shortDescription(tool.description),source:'mcp',roles:tool.mainOnly?['main']:['main','coding','task'],disabled:!tool.serverEnabled||tool.agentName===null,protected:false,
   mcp:{serverId:tool.serverId,server:tool.server,tool:tool.tool,policy:tool.policy,serverEnabled:tool.serverEnabled,mainOnly:tool.mainOnly}});
 }
 return {items,disabled:[...off].sort(),protected:[...protectedTools],unlistedMcpServers:listed.unlisted};
}

/** Owner-only routes (agent-route-policy: 'deny'); an agent credential, a delegated owner credential and an agent-run request are refused. */
export function registerAgentToolRoutes(app:FastifyInstance,{auth,...deps}:ToolCatalogDeps&{auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=async(request:FastifyRequest,mutation=false):Promise<Principal>=>{
  const denied=()=>new AppError('forbidden','에이전트 도구는 소유자만 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
 app.get('/api/tools',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');return agentToolCatalog(deps);});
 app.put('/api/tools/disabled',{bodyLimit:16*1024},async request=>{
  await owner(request,true);
  await deps.settings.update(request.body,new Set(deps.agent.toolCatalog().map(tool=>tool.name)));
  return agentToolCatalog(deps);
 });
}

/** Wires the switched-off tools into the native agent and serves the routes (main.ts). */
export async function installAgentTools(agent:ToolCatalogDeps['agent']&{disabledTools:()=>ReadonlySet<string>},{app,auth,store,mcp,audit,onError}:{app:FastifyInstance;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>;store:Store;mcp?:Pick<McpServerService,'catalog'>|undefined;audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void}):Promise<AgentToolSettings>{
 const settings=new AgentToolSettings(store,{...audit?{audit}:{},...onError?{onError}:{}});
 await settings.start();
 agent.disabledTools=()=>settings.disabled();
 registerAgentToolRoutes(app,{auth,agent,settings,mcp});
 return settings;
}
