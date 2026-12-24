import {readFile} from 'node:fs/promises';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {McpRegistryConnectBody,McpRegistryQuery,McpRegistrySnapshot,RegistryInputError,githubMcpRegistry,registryResolve,
 type McpRegistryConnected,type McpRegistryConnection,type McpRegistryEntry,type McpRegistryList} from '@agent-os/contracts/mcp-registry';
import {mcpLimits} from '@agent-os/contracts/mcp-servers';
import type {AuthService} from './auth.ts';
import {mcpOwnerGuard,type McpServerService} from './mcp-servers.ts';

/*
 * The GitHub MCP Registry's remote endpoints as a catalog (contracts and the rules for untrusted registry text:
 * packages/contracts/src/mcp-registry.ts; docs/mcp-registry.md).
 *
 *  - Reads a snapshot file shipped with Control (mcp-registry-snapshot.json, written by scripts/refresh-github-mcp-registry.ts).
 *    Control itself never asks the registry or any endpoint in it: listing and searching the catalog make no outbound request.
 *  - connect() makes a NEW ordinary MCP server from one endpoint the owner picked, with what the owner typed for it. It never
 *    changes an existing server, so no stored header or OAuth token of another connection can follow to a new address
 *    (tokens are kept per server id and address in mcp-oauth.ts). The server starts switched off and "승인 필요"; nothing is
 *    contacted until the owner logs in or runs the connection test in the existing server dialog.
 *  - Which servers came from which entry is kept beside the configuration (`mcp-registry-links.json`), ids and addresses only.
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const linksKey='mcp-registry-links.json';
const Links=z.object({servers:z.record(z.string(),z.object({entry:z.string(),endpoint:z.string(),url:z.string(),snapshotAt:z.string(),createdAt:z.string()}))});
type Links=z.infer<typeof Links>;
export const registrySnapshotPath=new URL('./mcp-registry-snapshot.json',import.meta.url);

export interface McpRegistryOptions {
 /** The snapshot's JSON text (default: the file shipped with Control). */
 read?:()=>Promise<string>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 onError?:(error:unknown)=>void;
 /** Tests only: lets fixture endpoints on this machine (http://127.0.0.1) be connected. Control never sets it. */
 allowLocal?:boolean;
}

/** `io.github.owner/some-server` → a free server name (`some-server`, `some-server-2`, …). */
export function registryServerName(id:string,taken:ReadonlySet<string>):string{
 const base=(id.split('/').pop()??id).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,20).replace(/-+$/,'')||'mcp';
 for(let n=1;n<1000;n++){const name=n===1?base:base+'-'+n;if(!taken.has(name))return name;}
 throw new AppError('conflict','쓸 수 있는 서버 이름을 찾지 못했습니다. 이름을 직접 정하세요.',409);
}

export class McpRegistryCatalog{
 #snapshot:McpRegistrySnapshot|null=null;
 #problem:string|null='레지스트리 스냅샷을 아직 읽지 않았습니다.';
 #links:Links={servers:{}};
 #writes:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Store,private readonly mcp:McpServerService,private readonly options:McpRegistryOptions={}){}
 async start(){
  try{
   this.#snapshot=McpRegistrySnapshot.parse(JSON.parse(await(this.options.read?.()??readFile(registrySnapshotPath,'utf8'))));
   this.#problem=null;
  }catch(error){
   this.#snapshot=null;this.#problem='레지스트리 스냅샷을 읽지 못했습니다.';this.options.onError?.(error);
  }
  try{const text=await this.store.get(linksKey);if(text)this.#links=Links.parse(JSON.parse(text));}catch(error){this.options.onError?.(error);}
 }
 #persist(){
  const body=JSON.stringify(this.#links);
  const write=this.#writes.catch(()=>undefined).then(()=>this.store.set(linksKey,body));
  this.#writes=write;write.catch(error=>this.options.onError?.(error));
  return write;
 }
 /** Configured servers reaching an entry's endpoints: made here (and still at that address), or any server at the same address. */
 #connections(entry:McpRegistryEntry):McpRegistryConnection[]{
  const found:McpRegistryConnection[]=[];
  for(const server of this.mcp.configured()){
   if(server.transport==='stdio')continue;
   const link=this.#links.servers[server.id];
   const linked=link&&link.entry===entry.id&&link.url===server.url?entry.endpoints.find(endpoint=>endpoint.key===link.endpoint):undefined;
   const same=linked??entry.endpoints.find(endpoint=>endpoint.url===server.url);
   if(same)found.push({serverId:server.id,name:server.name,endpoint:same.key,linked:!!linked});
  }
  return found;
 }
 /** The catalog, searched and paged. No network: the snapshot and the configuration only. */
 list(query:unknown={}):McpRegistryList{
  const {q,transport,offset,limit}=McpRegistryQuery.parse(query??{});
  const snapshot=this.#snapshot;
  if(!snapshot)return {available:false,problem:this.#problem,source:null,validation:null,counts:null,total:0,offset:0,items:[]};
  const words=q.toLowerCase().split(/\s+/).filter(Boolean);
  const matched=snapshot.entries.filter(entry=>{
   if(transport&&!entry.endpoints.some(endpoint=>endpoint.transport===transport))return false;
   if(!words.length)return true;
   const text=(entry.id+' '+entry.title+' '+entry.description+' '+entry.endpoints.map(endpoint=>endpoint.url).join(' ')).toLowerCase();
   return words.every(word=>text.includes(word));
  });
  return {available:true,problem:null,source:snapshot.source,validation:snapshot.validation,counts:snapshot.counts,total:matched.length,offset,
   items:matched.slice(offset,offset+limit).map(entry=>({...entry,connections:this.#connections(entry)}))};
 }
 /** A new server (switched off, 승인 필요) from one endpoint and the owner's own answers. Contacts nothing. */
 async connect(body:unknown):Promise<McpRegistryConnected>{
  const input=McpRegistryConnectBody.parse(body);
  const snapshot=this.#snapshot;
  if(!snapshot)throw new AppError('not_found',this.#problem??'레지스트리 스냅샷이 없습니다.',404);
  const entry=snapshot.entries.find(item=>item.id===input.entry),endpoint=entry?.endpoints.find(item=>item.key===input.endpoint);
  if(!entry||!endpoint)throw new AppError('not_found','레지스트리 목록에 없는 연결입니다. 목록을 새로 고치세요.',404);
  let resolved;
  try{resolved=registryResolve(endpoint,input,{...this.options.allowLocal?{allowLocal:true}:{}});}
  catch(error){if(error instanceof RegistryInputError)throw new AppError('invalid_input',error.message,422);throw error;}
  if(this.mcp.configured().length>=mcpLimits.maxServers)throw new AppError('invalid_input','MCP 서버는 '+mcpLimits.maxServers+'개까지 등록할 수 있습니다.',422);
  const name=input.name??registryServerName(entry.id,new Set(this.mcp.configured().map(server=>server.name)));
  // Always create: an existing server (same name, same address or made from this entry before) is never updated from here.
  const server=await this.mcp.create({name,label:(entry.title+' · '+githubMcpRegistry.label).slice(0,80),enabled:false,requireApproval:true,
   transport:resolved.transport,url:resolved.url,oauth:resolved.oauth,headers:resolved.headers});
  const ids=new Set(this.mcp.configured().map(item=>item.id));
  for(const id of Object.keys(this.#links.servers))if(!ids.has(id))delete this.#links.servers[id];
  this.#links.servers[server.id]={entry:entry.id,endpoint:endpoint.key,url:resolved.url,snapshotAt:snapshot.source.fetchedAt,createdAt:new Date().toISOString()};
  await this.#persist();
  await this.options.audit?.('mcp_registry.connected',{entry:entry.id,serverId:server.id,name:server.name,transport:resolved.transport,auth:input.auth,host:new URL(resolved.url).host,headers:resolved.headers.map(header=>header.name)});
  return {server,next:resolved.oauth?'login':'test'};
 }
 async close(){await this.#writes.catch(()=>undefined);}
}

/** Owner-only routes (agent-route-policy: 'deny'), like the rest of the MCP routes. */
export function registerMcpRegistryRoutes(app:FastifyInstance,{registry,auth}:{registry:McpRegistryCatalog;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}){
 const owner=mcpOwnerGuard(auth);
 app.get('/api/mcp-registry',async(request,reply)=>{await owner(request);reply.header('cache-control','no-store');return registry.list(request.query);});
 app.post('/api/mcp-registry/connect',async(request,reply)=>{await owner(request,true);return reply.code(201).header('cache-control','no-store').send(await registry.connect(request.body??{}));});
 app.addHook('preClose',async()=>{await registry.close();});
}
