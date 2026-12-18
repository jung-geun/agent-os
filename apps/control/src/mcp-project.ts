import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {McpProjectDecision,McpServerStored,mcpLimits,type McpProjectFile,type McpProjectList} from '@agent-os/contracts/mcp-servers';
import {claudeDefinition,claudeServers,expandVariables,readSmallFile,summaryOf,type Definition} from './mcp-config-files.ts';
import {stdioEnvironment} from './mcp-runtime.ts';

/*
 * Project MCP servers: the `.mcp.json` of the folder a run works in (Claude Code's project scope, same format). A project file is
 * somebody else's words until the owner says otherwise, so nothing in it is started before the owner approves that exact content:
 * approval is stored with the file's sha256 and a changed file waits for approval again (Claude Code asks once per project; here the
 * content decides, so an edit after approval cannot slip in a new command). Runs that meet an unapproved file are told the servers
 * wait for the owner; the MCP 서버 screen lists the files seen with their servers (command or address, names of variables).
 *
 * `${VAR}` / `${VAR:-default}` are expanded from the minimal environment a stdio server gets anyway (PATH, HOME, LANG, USER …),
 * never from Control's environment (which holds secrets): a project file cannot pull a key out of Control.
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const storeKey='mcp-projects.json';
const Seen=z.object({hash:z.string(),seenAt:z.string(),servers:z.array(z.any()),problem:z.string().nullable()});
const Decision=z.object({hash:z.string(),decision:z.enum(['approve','deny']),decidedAt:z.string(),requireApproval:z.boolean().default(false)});
const Saved=z.object({seen:z.record(z.string(),Seen).default({}),decisions:z.record(z.string(),Decision).default({})});
const maxSeen=100;

export interface ProjectInspection {
 /** The .mcp.json path (real path of its folder). */
 path:string;hash:string;state:McpProjectFile['state'];
 /** Servers ready to run (approved files only), with ids that stay the same while the file does. */
 servers:McpServerStored[];
 /** Server names of the file (for the note of a file that waits). */
 names:string[];
 problem:string|null;
}

/** A stable uuid-shaped id of a project server (path and name), so its cached tool list survives restarts. */
export function projectServerId(path:string,name:string):string{
 const hex=createHash('sha256').update(path+'\0'+name).digest('hex');
 return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-'+'89ab'[parseInt(hex[16]!,16)%4]+hex.slice(17,20)+'-'+hex.slice(20,32);
}

export class McpProjects{
 #seen=new Map<string,z.infer<typeof Seen>>();
 #decisions=new Map<string,z.infer<typeof Decision>>();
 #loaded:Promise<void>|undefined;
 #writes:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Store,private readonly options:{audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;onError?:(error:unknown)=>void;now?:()=>number}={}){}
 #now(){return (this.options.now??Date.now)();}
 start():Promise<void>{
  return this.#loaded??=(async()=>{
   try{
    const text=await this.store.get(storeKey);
    if(text){const saved=Saved.parse(JSON.parse(text));for(const [path,item] of Object.entries(saved.seen))this.#seen.set(path,item);for(const [path,item] of Object.entries(saved.decisions))this.#decisions.set(path,item);}
   }catch(error){this.options.onError?.(error);}
  })();
 }
 #persist(){
  const seen=[...this.#seen.entries()].sort((a,b)=>b[1].seenAt.localeCompare(a[1].seenAt)).slice(0,maxSeen);
  this.#seen=new Map(seen);
  const body=JSON.stringify({seen:Object.fromEntries(seen),decisions:Object.fromEntries(this.#decisions)});
  const write=this.#writes.catch(()=>undefined).then(()=>this.store.set(storeKey,body));
  this.#writes=write;write.catch(error=>this.options.onError?.(error));
  return write;
 }
 #audit(type:string,payload:Record<string,unknown>){void this.options.audit?.(type,payload).catch(error=>this.options.onError?.(error));}
 #state(path:string,hash:string,problem:string|null):McpProjectFile['state']{
  if(problem&&!hash)return 'invalid';
  const decision=this.#decisions.get(path);
  if(!decision)return 'pending';
  if(decision.hash!==hash)return 'changed';
  return decision.decision==='approve'?'approved':'denied';
 }

 /** Reads `<folder>/.mcp.json` (null when there is none) and records it as seen; approved files come with their servers. */
 async inspect(folder:string):Promise<ProjectInspection|null>{
  await this.start();
  let dir:string;try{dir=await realpath(folder);}catch{return null;}
  const path=join(dir,'.mcp.json');
  const text=await readSmallFile(path,mcpLimits.maxProjectFileBytes).catch(()=>undefined);
  if(text===undefined)return null;
  const hash=createHash('sha256').update(text).digest('hex');
  let definitions:Definition[]=[],problem:string|null=null;
  try{
   const env=stdioEnvironment({});
   const expand=(value:string)=>{const missing=new Set<string>();const out=expandVariables(value,name=>Object.hasOwn(env,name)?env[name]:undefined,missing);return {value:out,missing:[...missing]};};
   definitions=claudeServers(JSON.parse(text)).map(([name,raw])=>claudeDefinition(name,raw,expand));
   if(!definitions.length)problem='mcpServers에 서버가 없습니다.';
  }catch(error){problem='JSON을 읽을 수 없습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200);}
  const previous=this.#seen.get(path);
  const servers=definitions.map(summaryOf);
  if(!previous||previous.hash!==hash){
   this.#seen.set(path,{hash,seenAt:new Date(this.#now()).toISOString(),servers,problem});
   void this.#persist();
   if(this.#state(path,hash,problem)!=='approved')this.#audit('mcp_project.seen',{path,hash,servers:servers.map(item=>item.name)});
  }
  const state=this.#state(path,hash,problem);
  const decision=this.#decisions.get(path);
  const stamp=decision?.decidedAt??new Date(0).toISOString();
  const ready=state==='approved'?definitions.flatMap(definition=>{
   if(!definition.fields)return [];
   const fields=definition.fields.transport==='stdio'?{...definition.fields,cwd:definition.fields.cwd?(definition.fields.cwd.startsWith('~')?definition.fields.cwd:resolve(dir,definition.fields.cwd)):dir}:definition.fields;
   const parsed=McpServerStored.safeParse({id:projectServerId(path,definition.name),name:definition.name,label:'프로젝트 '+dir.split('/').pop(),enabled:true,tools:{allow:[],deny:[]},requireApproval:decision?.requireApproval??false,toolPolicies:{},mainOnly:false,timeoutMs:mcpLimits.defaultTimeoutMs,createdAt:stamp,updatedAt:stamp,...fields});
   return parsed.success?[parsed.data]:[];
  }):[];
  return {path,hash,state,servers:ready,names:definitions.map(item=>item.name),problem};
 }

 list():McpProjectList{
  const items:McpProjectFile[]=[...this.#seen.entries()].sort((a,b)=>b[1].seenAt.localeCompare(a[1].seenAt)).map(([path,seen])=>{
   const decision=this.#decisions.get(path);
   return {path,hash:seen.hash,state:this.#state(path,seen.hash,seen.problem),servers:seen.servers,seenAt:seen.seenAt,decidedAt:decision?.decidedAt??null,requireApproval:decision?.requireApproval??false,problem:seen.problem};
  });
  return {items};
 }
 /** The owner's decision about one file's content: `hash` must be what the file holds now (an edit since needs a new look). */
 async decide(body:unknown):Promise<McpProjectFile>{
  await this.start();
  const input=McpProjectDecision.parse(body);
  const seen=this.#seen.get(input.path);
  if(!seen)throw new AppError('not_found','이 .mcp.json을 본 적이 없습니다.',404);
  if(input.decision==='forget'){this.#decisions.delete(input.path);this.#seen.delete(input.path);await this.#persist();this.#audit('mcp_project.forgotten',{path:input.path});return {path:input.path,hash:seen.hash,state:'pending',servers:seen.servers,seenAt:seen.seenAt,decidedAt:null,requireApproval:false,problem:seen.problem};}
  const now=await readSmallFile(input.path,mcpLimits.maxProjectFileBytes).catch(()=>undefined);
  const current=now===undefined?null:createHash('sha256').update(now).digest('hex');
  if(current!==input.hash||seen.hash!==input.hash)throw new AppError('conflict','파일 내용이 바뀌었습니다. 목록을 새로 고친 뒤 바뀐 내용을 보고 다시 결정하세요.',409);
  if(input.decision==='approve'&&seen.problem&&!seen.servers.length)throw new AppError('invalid_input','읽을 수 없는 파일은 승인할 수 없습니다: '+seen.problem,422);
  const decidedAt=new Date(this.#now()).toISOString();
  this.#decisions.set(input.path,{hash:input.hash,decision:input.decision,decidedAt,requireApproval:input.requireApproval??false});
  await this.#persist();
  this.#audit('mcp_project.'+(input.decision==='approve'?'approved':'denied'),{path:input.path,hash:input.hash,servers:seen.servers.map((item:{name:string})=>item.name),requireApproval:input.requireApproval??false});
  return {path:input.path,hash:input.hash,state:this.#state(input.path,input.hash,seen.problem),servers:seen.servers,seenAt:seen.seenAt,decidedAt,requireApproval:input.requireApproval??false,problem:seen.problem};
 }
 /** Whether a project server id still belongs to an approved, unchanged file (others are stopped). */
 approvedIds():Set<string>{
  const ids=new Set<string>();
  for(const [path,seen] of this.#seen)if(this.#state(path,seen.hash,seen.problem)==='approved')for(const server of seen.servers as {name:string}[])ids.add(projectServerId(path,server.name));
  return ids;
 }
 folderOf(path:string){return dirname(path);}
 async close(){await this.#writes.catch(()=>undefined);}
}
