import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ExternalAgentScope,ExternalAgentScopeChange,McpSettings,a2aCardPath,a2aEndpointPath,externalAgentScopeLabels,externalAgentScopeSetting,mcpEndpointPath,scopeOpens,type ExternalAgentConnection,type ExternalAgentKind,type ExternalAgentNetwork} from '@agent-os/contracts/mcp-agent';
import type {ApiClientNetwork,ApiExposure} from '@agent-os/contracts/api-tokens';

/*
 * Who may connect to AgentOS as an external agent: one switch and one network scope for MCP (/mcp/agent) and another pair for A2A
 * (/a2a and its agent card). Neither follows the API tokens' exposure switches, and changing one changes nothing else.
 *
 * `mcpOAuth` is the owner's switch for OAuth sign-in on the MCP endpoint (mcp-agent-oauth.ts, setting `mcp.taskOAuth`): off unless the
 * owner turned it on, read on every request so a change needs no restart; AGENTOS_MCP_AGENT_OAUTH=1 forces it on.
 *
 * Stored in private/external-agent-access.json. A missing file means this is the first start of a version that has the setting:
 * the MCP scope is decided once from what was reachable until now (MCP on: the API tokens' switches as they are; MCP off: closed),
 * written down, and never read from the API setting again. A2A is new, so it starts off and closed. A damaged file closes both.
 *
 * Older versions do not know this file: they read `enabled` in mcp-clients.json and the API tokens' switches. So that going back to one
 * never opens MCP further than the owner chose here, that old `enabled` is only true while the API switches open nothing the MCP
 * scope does not (sync); A2A tokens live in a file of their own that an older version never reads.
 */
const accessFile='external-agent-access.json';
const Entry=z.object({enabled:z.boolean(),scope:ExternalAgentScope});
const AccessFile=z.object({version:z.literal(1),mcpOAuth:z.boolean().optional(),mcp:Entry,a2a:Entry,migrated:z.object({at:z.string(),scope:ExternalAgentScope}).nullable()});
type AccessFile=z.infer<typeof AccessFile>;
const closed=():AccessFile=>({version:1,mcp:{enabled:false,scope:'local'},a2a:{enabled:false,scope:'local'},migrated:null});
const scopeOf=(api:ApiExposure):ExternalAgentScope=>api.allowTailnet?api.allowExternal?'public':'tailnet':api.allowExternal?'external':'local';

export interface ExternalOrigins {local:string;tailnet:string|null;public:string[]}
/** What an older version reads: the `enabled` of mcp-clients.json and the API tokens' switches. */
export interface LegacyMcpSwitch {enabled():Promise<boolean>;setEnabled(value:boolean):Promise<void>;exposure():Promise<ApiExposure>}
export interface ExternalAgentAccessDeps {
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 /** The addresses this install answers on (remote-access.ts); asked at most once a minute. */
 origins?:()=>Promise<ExternalOrigins>;
 now?:()=>number;
 /** AGENTOS_MCP_AGENT_OAUTH=1: OAuth is on whatever the saved setting says. */
 oauthForced?:boolean;
 onError?:(error:unknown)=>void;
}

export class ExternalAgentAccess {
 private data=closed();
 private legacy:LegacyMcpSwitch|undefined;
 private writing:Promise<unknown>=Promise.resolve();
 private known:{at:number;value:ExternalOrigins}|undefined;
 private asking:Promise<ExternalOrigins>|undefined;
 private oauthOff=0;
 constructor(private readonly deps:ExternalAgentAccessDeps){}
 private now(){return this.deps.now?.()??Date.now();}

 async start(legacy:LegacyMcpSwitch):Promise<this>{
  this.legacy=legacy;
  const text=await this.deps.store.get(accessFile);
  if(typeof text==='string'){
   const parsed=AccessFile.safeParse((()=>{try{return JSON.parse(text) as unknown;}catch{return null;}})());
   if(parsed.success)this.data=parsed.data;
   else this.deps.onError?.(new Error('외부 에이전트 접속 범위 파일을 읽지 못해 MCP와 A2A를 모두 닫았습니다 (private/'+accessFile+').'));
  }else{
   const enabled=await legacy.enabled(),scope=enabled?scopeOf(await legacy.exposure()):'local';
   const next:AccessFile={...closed(),mcp:{enabled,scope},migrated:enabled&&scope!=='local'?{at:new Date(this.now()).toISOString(),scope}:null};
   this.data=next;
   await this.deps.store.set(accessFile,JSON.stringify(next,null,1));
   if(next.migrated)await this.audit('mcp_agent.scope_migrated',{scope});
  }
  await this.sync();
  return this;
 }
 private async audit(type:string,payload:Record<string,unknown>){await this.deps.audit?.(type,payload).catch(error=>this.deps.onError?.(error));}
 /** Whether an older version may have MCP on: only when the API switches open nothing beyond the MCP scope. */
 private safeForOlder(data:AccessFile,api:ApiExposure){const opens=scopeOpens(data.mcp.scope);return data.mcp.enabled&&(!api.allowTailnet||opens.tailnet)&&(!api.allowExternal||opens.external);}
 private async sync(){
  if(!this.legacy)return;
  const want=this.safeForOlder(this.data,await this.legacy.exposure());
  if(await this.legacy.enabled()!==want)await this.legacy.setEnabled(want);
 }
 private async change<T>(work:()=>Promise<T>):Promise<T>{const next=this.writing.then(work);this.writing=next.catch(()=>undefined);return next;}
 private async save(next:AccessFile){
  // Closing for an older version comes first, opening last: a crash in between never leaves it more open.
  if(this.legacy&&await this.legacy.enabled()&&!this.safeForOlder(next,await this.legacy.exposure()))await this.legacy.setEnabled(false);
  await this.deps.store.set(accessFile,JSON.stringify(next,null,1));
  this.data=next;
  await this.sync();
 }
 /** Runs a change of the API tokens' switches (api-tokens.ts), keeping the promise above on both sides of it. */
 aroundApiExposure(next:ApiExposure,commit:()=>Promise<void>):Promise<void>{
  return this.change(async()=>{
   if(this.legacy&&await this.legacy.enabled()&&!this.safeForOlder(this.data,next))await this.legacy.setEnabled(false);
   await commit();
   await this.sync();
  });
 }

 enabled(kind:ExternalAgentKind){return this.data[kind].enabled;}
 scope(kind:ExternalAgentKind){return this.data[kind].scope;}
 allows(kind:ExternalAgentKind,network:ApiClientNetwork){const opens=scopeOpens(this.data[kind].scope);return network==='local'||(network==='tailnet'?opens.tailnet:opens.external);}
 /** 404 while the connection is off, 403 naming the setting when the request came from a network its scope leaves out. */
 assert(kind:ExternalAgentKind,network:ApiClientNetwork){
  const name=kind==='mcp'?'MCP':'A2A';
  if(!this.enabled(kind))throw new AppError('not_found','외부 에이전트('+name+') 연결이 꺼져 있습니다. 소유자가 설정 → 외부 에이전트 연결에서 켤 수 있습니다.',404);
  if(!this.allows(kind,network))throw new AppError('network_not_allowed','이 네트워크('+(network==='tailnet'?'tailnet':'이 Mac과 tailnet 밖')+')에서 온 '+name+' 요청은 닫혀 있습니다. 소유자가 "'+externalAgentScopeSetting[kind]+'"에서 열 수 있습니다 (지금: '+externalAgentScopeLabels[this.scope(kind)]+').',403);
 }
 oauthForced(){return this.deps.oauthForced===true;}
 oauthEnabled(){return this.oauthForced()||this.data.mcpOAuth===true;}
 /** Counts the times OAuth was switched off: approvals and codes waiting from before are dropped (mcp-agent-oauth.ts). */
 oauthEpoch(){return this.oauthOff;}
 setOAuth(enabled:boolean):Promise<void>{
  return this.change(async()=>{
   const before=this.data.mcpOAuth===true;
   if(before===enabled)return;
   await this.save({...this.data,mcpOAuth:enabled});
   if(!enabled)this.oauthOff++;
   await this.audit('mcp_agent.oauth',{from:before,to:enabled});
  });
 }
 async setEnabled(kind:ExternalAgentKind,input:unknown):Promise<{enabled:boolean}>{
  const {enabled}=McpSettings.parse(input??{});
  return this.change(async()=>{
   const before=this.data[kind].enabled;
   if(before!==enabled){await this.save({...this.data,[kind]:{...this.data[kind],enabled}});await this.audit(kind+'_agent.enabled',{from:before,to:enabled});}
   return {enabled};
  });
 }
 async setScope(kind:ExternalAgentKind,input:unknown):Promise<{scope:ExternalAgentScope}>{
  const {scope,confirm}=ExternalAgentScopeChange.parse(input??{});
  return this.change(async()=>{
   const before=this.data[kind].scope;
   if(scopeOpens(scope).external&&!scopeOpens(before).external&&confirm!==true)throw new AppError('confirmation_required','공개 주소까지 열면 인터넷 어디서든 토큰만 있으면 에이전트에게 작업을 맡길 수 있습니다. 확인 후 confirm:true로 다시 보내세요.',409);
   await this.save({...this.data,[kind]:{...this.data[kind],scope},migrated:kind==='mcp'?null:this.data.migrated});
   if(before!==scope)await this.audit(kind+'_agent.scope',{from:before,to:scope});
   return {scope};
  });
 }

 async origins():Promise<ExternalOrigins>{
  if(this.known&&this.now()-this.known.at<60_000)return this.known.value;
  this.asking??=(async()=>{
   try{const value=await this.deps.origins?.()??{local:'http://127.0.0.1',tailnet:null,public:[]};this.known={at:this.now(),value};return value;}
   finally{this.asking=undefined;}
  })();
  return this.asking;
 }
 /**
  * The origin to print for a client on `network`. `host` (the request's Host header) only picks among the addresses this install
  * really has; it never becomes part of an answer by itself.
  */
 async originFor(network:ApiClientNetwork,host?:string):Promise<string>{
  // A proxy may hand over this Mac's own address as Host: never the answer for someone who is elsewhere.
  const known=await this.origins(),all=[...network==='local'?[known.local]:[],...known.tailnet?[known.tailnet]:[],...known.public];
  const same=host?all.find(origin=>new URL(origin).host===host.toLowerCase()):undefined;
  return same??(network==='local'?known.local:network==='tailnet'?known.tailnet??known.public[0]??known.local:known.public[0]??known.tailnet??known.local);
 }
 async connection(kind:ExternalAgentKind):Promise<ExternalAgentConnection>{
  const known=await this.origins(),path=kind==='mcp'?mcpEndpointPath:a2aEndpointPath;
  const row=(network:ExternalAgentNetwork['network'],origin:string|null,note:string):ExternalAgentNetwork=>({network,allowed:this.enabled(kind)&&this.allows(kind,network==='public'?'external':network),
   url:origin&&origin+path,cardUrl:origin&&kind==='a2a'?origin+a2aCardPath:null,note:origin?null:note});
  return {kind,scope:this.scope(kind),migrated:kind==='mcp'?this.data.migrated:null,networks:[
   row('local',known.local,''),
   row('tailnet',known.tailnet,'tailnet 주소가 없습니다. 설정 → 원격 접속에서 Tailscale Serve를 연결하세요.'),
   ...known.public.length?known.public.map(origin=>row('public',origin,'')):[row('public',null,'공개 주소가 없습니다. 설정 → 원격 접속에서 공개 주소를 정하세요.')],
  ]};
 }
 async settled(){await this.writing;}
}
