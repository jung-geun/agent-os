import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import { z } from 'zod';
import { AppError, KnowledgeRecord, KnowledgeRevise, KnowledgeLink, KnowledgeSearch, KnowledgeNeighbors, KnowledgeName, KnowledgeReplacement, SourceRef, type Principal } from '@agent-os/contracts';
import { normalizeVaultPath } from '@agent-os/contracts/security';
import { KnowledgeGrantInput, KnowledgeGrantList, KnowledgeGrantView, OwnerWikiOverview, WikiIndex, WikiLint, WikiLintCategory, WikiLog, type WikiIndexPage, type WikiLintItem, type WikiLogEntry } from '@agent-os/contracts/memory-view';
import { appendEvent, currentAgentPrincipal, type Database, type Sql } from '@agent-os/db';
import { canonical, chunks, document, hash, isVaultReadFailure, parseSource, readSource, resolveLink, safePath, safeRoot, scan, type ParsedSource } from './source.ts';
import { loadOntologyRestrictions, ontologyReadable, ontologyRestriction, ontologyVerified, validateOntologyPublication, type OntologyRestriction, type OntologySourceCurrent } from './ontology.ts';

const FetchInput=z.object({id:z.string().min(1),follow_supersedes:z.boolean().default(true)}).strict();
const OperationInput=z.object({operation_id:z.uuid()}).strict();
const DictionaryInput=z.object({name:KnowledgeName,label:z.string().min(1).max(200),description:z.string().max(10000)}).strict();
const json=(value:unknown)=>z.json().parse(JSON.parse(JSON.stringify(value)));
const PromoteInput=z.object({proposal_id:z.uuid(),title:z.string().min(1).max(500).optional(),body:z.string().max(1000000).optional()}).strict();
const RejectInput=z.object({proposal_id:z.uuid(),reason:z.string().max(2000).optional()}).strict();
const LogInput=z.object({before:z.string().max(400).optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
const LogCursor=z.object({at:z.string().max(64),key:z.string().max(200)}).strict();
const GrantQuery=z.object({agent_id:z.uuid().optional(),state:z.enum(['active','all']).default('all')}).strict();
const ProposalQuery=z.object({state:z.enum(['pending','promoting','promoted','rejected']).optional(),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
const iso=(value:unknown)=>(value instanceof Date?value:new Date(String(value))).toISOString();
// Explicit request narrowing (non-empty) intersects with grants; an unnarrowed request receives exactly the grants.
const narrow=(requested:string[],allowed:string[])=>{const n=(prefix:string)=>prefix===''?'':prefix.endsWith('/')?prefix:prefix+'/';return requested.length?[...new Set(requested.flatMap(prefix=>allowed.flatMap(grant=>n(prefix).startsWith(n(grant))?[prefix]:n(grant).startsWith(n(prefix))?[grant]:[])))]:allowed;};
// A resolved agent with no linked path keeps this unmatchable marker so re-resolution narrows to nothing instead of widening.
const noPaths='\0';
const covers=(prefix:string,path:string)=>path===prefix||path.startsWith(prefix.endsWith('/')?prefix:prefix+'/');
// Owner and delegated Main share the owner principal id; the audit trail keeps them distinct.
const actorId=(principal:Principal)=>principal.kind==='owner'&&principal.delegated?'main:'+principal.id:principal.id;
const actorKind=(id:string)=>id.startsWith('main:')?'main' as const:id.startsWith('owner:')?'owner' as const:id.startsWith('agent:')?'subagent' as const:id.startsWith('oauth:')?'external' as const:'unknown' as const;
/** Extractive one-line summary: the first body line that is not a heading, truncated; never generated. */
const summaryOf=(title:string,body:string)=>{const line=body.split('\n').map(item=>item.trim()).find(item=>item&&!item.startsWith('#')&&item!==title)??'',chars=Array.from(line.replace(/\s+/g,' '));return chars.length>160?chars.slice(0,160).join('')+'…':chars.join('');};
const lintCategories:Record<string,z.infer<typeof WikiLintCategory>>={missing_link:'broken_link',ambiguous_link:'broken_link',invalid_link:'broken_link',unresolved_lineage_link:'broken_link',unresolved_relation:'orphan_relation',lineage_conflicted:'lineage',lineage_unresolved:'lineage',invalid_source:'invalid_source',source_changed:'source_changed'};
const staleAfterDays=180;
// Embeddings are little-endian float32 BLOBs (no vector extension); cosine distance (pgvector <=>) is computed here.
const vectorBlob=(vector:number[])=>{const buffer=Buffer.alloc(vector.length*4);vector.forEach((value,index)=>buffer.writeFloatLE(value,index*4));return buffer;};
const cosineDistance=(blob:Uint8Array,query:number[])=>{const view=new DataView(blob.buffer,blob.byteOffset,blob.byteLength);let dot=0,left=0,right=0;for(let i=0;i<query.length;i++){const x=view.getFloat32(i*4,true),y=Math.fround(query[i]!);dot+=x*y;left+=x*x;right+=y*y;}const distance=1-dot/Math.sqrt(left*right);return Number.isNaN(distance)?Infinity:distance;};
// pg_trgm similarity(): unique trigrams of each alphanumeric word padded as "  word ", shared/union in float4.
const trigrams=(text:string)=>{const set=new Set<string>();for(const word of text.match(/[\p{L}\p{N}]+/gu)??[]){const chars=Array.from('  '+word+' ');for(let i=0;i+3<=chars.length;i++)set.add(chars.slice(i,i+3).join(''));}return set;};
const similarity=(left:Set<string>,right:Set<string>)=>{let shared=0;for(const item of left)if(right.has(item))shared++;const union=left.size+right.size-shared;return union?Math.fround(shared/union):0;};
// ROW_NUMBER() OVER(ORDER BY order, id): uuid ids order by code unit like PostgreSQL's uuid comparison.
const rankRows=(items:{id:string;order:number}[])=>items.sort((a,b)=>a.order===b.order?(a.id<b.id?-1:a.id>b.id?1:0):a.order<b.order?-1:1).map((item,index)=>({id:item.id,rank:index+1}));
const NodeSchema=z.object({id:z.uuid(),vault_id:z.uuid(),record_id:z.string(),path:z.string(),source_revision:z.string(),generation:z.coerce.number(),kind:z.enum(['knowledge','relation','external']),type:z.string(),title:z.string(),body:z.string(),properties:z.record(z.string(),z.unknown()),source_refs:z.array(SourceRef),chain_root_id:z.string(),predecessor_id:z.string().nullable(),base_revision:z.string().nullable(),lineage_state:z.string(),lineage_candidates:z.array(z.string()),present:z.boolean(),active:z.boolean(),is_current_head:z.boolean(),parsed_revision:z.string().nullable(),embedded_revision:z.string().nullable(),index_state:z.string()});
type KnowledgeNode=z.infer<typeof NodeSchema>&{ontologyRestriction?:OntologyRestriction};
const Authority=z.object({id:z.string(),kind:z.enum(['owner','agent','oauth','channel']),delegated:z.literal(true).optional(),agentId:z.string().optional(),runId:z.string().optional(),sessionId:z.string().optional(),leaseEpoch:z.number().optional(),grantId:z.string().optional(),clientId:z.string().optional(),permissions:z.array(z.string()),prefixes:z.array(z.string())});
const OperationSchema=z.object({id:z.uuid(),principal_id:z.string(),payload_hash:z.string(),kind:z.enum(['knowledge','relation']),record_id:z.uuid(),chain_root_id:z.string(),predecessor_id:z.string().nullable(),expected_revision:z.string().nullable(),payload:z.object({raw:z.string(),request:z.unknown(),replacement:KnowledgeReplacement,authority:Authority}),path:z.string(),source_revision:z.string().nullable(),publish_state:z.string(),error:z.unknown().nullable()});
type Operation=z.infer<typeof OperationSchema>;
type Replacement=z.infer<typeof KnowledgeReplacement>;
type Lineage={root:string;state:'ready'|'superseded'|'conflicted'|'unresolved';head?:string;candidates:string[]};
export const knowledgeToolSchemas={knowledge_record:KnowledgeRecord,knowledge_revise:KnowledgeRevise,knowledge_link:KnowledgeLink,knowledge_operation:OperationInput,knowledge_fetch:FetchInput,knowledge_search:KnowledgeSearch,knowledge_neighbors:KnowledgeNeighbors};
export class KnowledgeService {
 private root='';private vaultId='';private watcher?:FSWatcher;private interval?:NodeJS.Timeout;private debounce?:NodeJS.Timeout;private serial:Promise<unknown>=Promise.resolve();private barrier:Promise<void>=Promise.resolve();private embeddingWork?:Promise<void>;private stopped=true;private initialized=false;
 constructor(private readonly db:Database,private readonly options:{vault:string;embeddingApiKey?:string|(()=>Promise<string|undefined>);ontologySourceCurrent?:OntologySourceCurrent}){}
 private exclusive<T>(fn:()=>Promise<T>):Promise<T>{const result=this.serial.then(fn,fn);this.serial=result.catch(()=>{});return result;}
 async start():Promise<void>{
  if(!isAbsolute(this.options.vault))throw new AppError('vault_unavailable','Vault must be an absolute path',503);
  this.root=resolve(this.options.vault);const [vault]=await this.db.sql`INSERT INTO knowledge_vaults(root_path,state) VALUES(${this.root},'reconciling') ON CONFLICT(root_path) DO UPDATE SET state='reconciling' RETURNING id`;
  this.vaultId=z.uuid().parse(vault!.id);this.stopped=false;this.initialized=false;
  for(const [kind,names]of [['type',['note','concept','person','project','task']],['relation',['references','relates_to','depends_on','part_of']]] as const)for(const name of names)await this.db.sql`INSERT INTO knowledge_dictionary(kind,name,version,label,description,created_by) VALUES(${kind},${name},1,${name},'','system') ON CONFLICT DO NOTHING`;
  this.interval=setInterval(()=>{this.scheduleReconcile();},60000);this.interval.unref();
  this.barrier=this.exclusive(()=>this.initialize());try{await this.barrier;}catch(error){if(!(error instanceof AppError)||error.code!=='vault_unavailable'){this.stopped=true;clearInterval(this.interval);throw error;}}
 }
 private async initialize(recover=false):Promise<void>{
  await this.reconcileSources();if(!this.initialized||recover){await this.recover();await this.reconcileSources();this.initialized=true;}
  if(!this.stopped&&!this.watcher){this.watcher=chokidar.watch(this.root,{ignoreInitial:true,followSymlinks:false,ignored:path=>path.split('/').some(part=>['.git','.obsidian'].includes(part)),awaitWriteFinish:{stabilityThreshold:200,pollInterval:100}});
   this.watcher.on('all',(event,path)=>{if(path.toLowerCase().endsWith('.md')||event==='addDir'||event==='unlinkDir')this.scheduleReconcile();});this.watcher.on('error',error=>{this.barrier=this.exclusive(async()=>{if(!isVaultReadFailure(error))throw error;await this.unavailable(error);throw new AppError('vault_unavailable','Vault watcher is unavailable',503,true);});void this.barrier.catch(()=>{});});
  }
 }
 async stop():Promise<void>{this.stopped=true;clearInterval(this.interval);clearTimeout(this.debounce);await this.watcher?.close();this.watcher=undefined;await this.serial;await this.embeddingWork;}
 private scheduleReconcile():void{if(this.stopped)return;clearTimeout(this.debounce);this.debounce=setTimeout(()=>{this.barrier=this.exclusive(()=>this.initialize());void this.barrier.catch(()=>{});},100);this.debounce.unref();
 }
 private async unavailable(error:unknown):Promise<void>{await this.db.sql`UPDATE knowledge_vaults SET state='unavailable',last_error=${this.db.sql.json(json({code:'vault_unavailable',message:error instanceof Error?error.message:String(error)}))} WHERE id=${this.vaultId}`;}
 private async ready():Promise<void>{await this.barrier;const [vault]=await this.db.sql`SELECT state FROM knowledge_vaults WHERE id=${this.vaultId}`;if(vault?.state!=='ready')throw new AppError('vault_unavailable','Vault reconciliation is not ready',503,true);}
 private async principal(principal:Principal,write=false,sql:Sql=this.db.sql):Promise<Principal>{
  let current=principal;
  if(principal.kind==='oauth'){
   const [grant]=await sql`SELECT g.* FROM client_grants g JOIN owner_settings o ON o.user_id=g.owner_sub WHERE g.grant_id=${principal.grantId??null} AND g.state='active' AND g.oauth_client_id=${principal.clientId??null} FOR SHARE OF g`;
   if(!grant)throw new AppError('forbidden','Knowledge client grant is revoked',403);
   const permissions=z.array(z.string()).parse(grant.permissions),prefixes=z.array(z.string()).parse(grant.prefixes);
   const normalized=(prefix:string)=>prefix===''?'':prefix.endsWith('/')?prefix:prefix+'/';current={...principal,permissions:principal.permissions.filter(p=>permissions.includes(p)),prefixes:principal.prefixes.flatMap(prefix=>prefixes.flatMap(allowed=>normalized(prefix).startsWith(normalized(allowed))?[prefix]:normalized(allowed).startsWith(normalized(prefix))?[allowed]:[]))};
  }else if(principal.kind==='agent'){
   // Delegated sub-agent credentials were authenticated by the agent-principal gate; Pi executions must still own their run.
   if(principal.delegated)current={...principal,permissions:principal.permissions.filter(p=>p==='knowledge:read'||p==='knowledge:write')};
   else{
    if(!principal.agentId||!principal.runId||principal.leaseEpoch===undefined)throw new AppError('forbidden','Active execution is required',403);
    const active=await currentAgentPrincipal(sql,principal.agentId,principal.runId,principal.leaseEpoch);current={...principal,sessionId:active.sessionId,permissions:principal.permissions.filter(p=>active.permissions.includes(p)||active.permissions.includes('*'))};
   }
   // Main-managed memory: a sub-agent sees nothing until the owner or Main links pages to it.
   const linked=narrow(principal.prefixes,(await this.grantRows(sql,principal.agentId,'read')).map(grant=>grant.path));current={...current,prefixes:linked.length?linked:[noPaths]};
  }
  if(current.kind!=='owner'&&!current.permissions.includes('*')&&!current.permissions.includes(write?'knowledge:write':'knowledge:read'))throw new AppError('forbidden','Knowledge scope is not authorized',403);
  return current;
 }
 private visible(principal:Principal,path:string):boolean{return principal.kind==='owner'||principal.prefixes.some(prefix=>prefix===''||path.startsWith(prefix.endsWith('/')?prefix:prefix+'/')||path===prefix);}
 private owner(principal:Principal):void{if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Owner knowledge management required',403);}
 /** Main = the owner or a delegated Main credential; sub-agent credentials are projected to agent principals before reaching here. */
 private main(principal:Principal):void{if(principal.kind!=='owner')throw new AppError('forbidden','Main memory management requires the owner or the Main agent',403);}
 private async grantRows(sql:Sql,agentId:string|undefined,permission:'read'|'propose'):Promise<{id:string;path:string}[]>{
  const id=z.uuid().safeParse(agentId);if(!id.success||!this.vaultId)return [];
  // A record link follows that record's current present path only; a prefix link covers a vault folder.
  const rows=await sql`SELECT g.id,g.path_prefix,n.path AS record_path FROM knowledge_grants g LEFT JOIN knowledge_nodes n ON n.vault_id=g.vault_id AND n.record_id=g.record_id AND n.present=true WHERE g.vault_id=${this.vaultId} AND g.grantee_agent_id=${id.data} AND g.revoked_at IS NULL AND g.expires_at>now() AND EXISTS(SELECT 1 FROM json_each(g.permissions) WHERE value=${permission}) ORDER BY g.created_at,g.id`;
  return rows.flatMap(row=>row.path_prefix?[{id:String(row.id),path:String(row.path_prefix)}]:row.record_path?[{id:String(row.id),path:String(row.record_path)}]:[]);
 }
 private async visibleNodes(principal:Principal,includeInactive=false):Promise<KnowledgeNode[]>{
  const rows=await this.db.sql`SELECT n.*,h.current_record_id AS authoritative_head,h.state AS authoritative_state,h.pending_operation_id AS authoritative_pending FROM knowledge_nodes n LEFT JOIN knowledge_heads h ON h.vault_id=n.vault_id AND h.root_id=n.chain_root_id WHERE n.vault_id=${this.vaultId} AND n.present=true`;
  const parsed=rows.map(row=>NodeSchema.parse(row)),restrictions=await loadOntologyRestrictions(this.db.sql,this.vaultId,parsed),nodes:KnowledgeNode[]=[];
  for(const node of parsed){if(!this.visible(principal,node.path))continue;const restriction=restrictions.get(node.path);if(!await ontologyReadable(this.db.sql,node,principal,this.options.ontologySourceCurrent,restriction))continue;try{if(hash(await readSource(this.root,node.path))!==node.source_revision){this.scheduleReconcile();continue;}const visible:KnowledgeNode=node;visible.ontologyRestriction=restriction;nodes.push(visible);}catch{this.scheduleReconcile();}}
  const accessible=new Set(nodes.map(node=>node.record_id)),current=new Set(rows.filter(row=>row.authoritative_head===row.record_id&&row.authoritative_state==='ready'&&!row.authoritative_pending).map(row=>String(row.id)));
  return nodes.filter(node=>{
   if(!includeInactive&&(!current.has(node.id)||!node.active||node.parsed_revision!==node.source_revision))return false;
   if(node.kind!=='relation'||principal.kind==='owner'&&!principal.delegated&&node.properties.aos_ontology)return true;
   return accessible.has(String(node.properties.aos_source))&&accessible.has(String(node.properties.aos_target))&&(!node.properties.aos_ontology||nodes.some(endpoint=>endpoint.record_id===node.properties.aos_source&&endpoint.source_revision===node.properties.aos_source_revision)&&nodes.some(endpoint=>endpoint.record_id===node.properties.aos_target&&endpoint.source_revision===node.properties.aos_target_revision));
  });
 }
 private async graphNodes(principal:Principal):Promise<KnowledgeNode[]>{const nodes=await this.visibleNodes(principal),valid:KnowledgeNode[]=[];for(const node of nodes)if(await ontologyVerified(this.db.sql,node,this.options.ontologySourceCurrent,node.ontologyRestriction))valid.push(node);return valid;}
 private accessibleHeadPaths(nodes:KnowledgeNode[],heads:KnowledgeNode[]):Set<string>{
  const byRecord=new Map<string,KnowledgeNode[]>();for(const node of nodes)byRecord.set(node.record_id,[...(byRecord.get(node.record_id)??[]),node]);const accessible=new Set<string>();
  // Walk backwards from each visible head: a hidden or stale hop cuts off every older claim.
  for(const head of heads){let id:string|null=head.record_id;const seen=new Set<string>();while(id&&!seen.has(id)){seen.add(id);const matches=byRecord.get(id);if(matches?.length!==1)break;const node=matches[0]!;if(node.chain_root_id!==head.chain_root_id||['conflicted','unresolved'].includes(node.lineage_state)||(id===head.record_id&&node.source_revision!==head.source_revision))break;accessible.add(id);id=node.predecessor_id;}}
  return accessible;
 }
 private async selectNode(id:string,principal:Principal,follow=true):Promise<KnowledgeNode>{
  const nodes=await this.visibleNodes(principal,true),matches=nodes.filter(node=>node.record_id===id);if(matches.length!==1)throw new AppError(matches.length?'revision_conflict':'not_found',matches.length?'Duplicate record identity':'Knowledge record is not accessible',matches.length?409:404);
  let node=matches[0]!;
  if(follow){const [head]=await this.db.sql`SELECT * FROM knowledge_heads WHERE vault_id=${this.vaultId} AND root_id=${node.chain_root_id}`;
   if(!head||!['ready','pending','source_changed'].includes(String(head.state))||['conflicted','unresolved'].includes(node.lineage_state))throw new AppError('revision_conflict','Knowledge lineage is not unambiguous',409,false,{candidates:nodes.filter(item=>item.chain_root_id===node.chain_root_id).map(item=>item.record_id)});
   const all=await this.db.sql`SELECT record_id,predecessor_id,path FROM knowledge_nodes WHERE vault_id=${this.vaultId} AND chain_root_id=${node.chain_root_id} AND present=true`;const allowed=new Set(nodes.map(item=>item.record_id));let cursor=node.record_id;const seen=new Set<string>();while(cursor){if(seen.has(cursor))throw new AppError('revision_conflict','Knowledge supersession cycle',409);seen.add(cursor);const successors=all.filter(item=>item.predecessor_id===cursor);if(successors.length>1)throw new AppError('revision_conflict','Knowledge supersession fork',409);if(!successors.length)break;const next=String(successors[0]!.record_id);if(!allowed.has(next))throw new AppError('not_found','Supersession passes through an inaccessible record',404);cursor=next;}
   const visibleHead=nodes.find(item=>item.record_id===head.current_record_id);if(!visibleHead)throw new AppError('not_found','Current knowledge record is not accessible',404);node=visibleHead;
  }return node;
 }
 private async sourceRefs(refs:SourceRef[],principal:Principal):Promise<{source_refs:SourceRef[];redacted_source_count:number}>{
  const allowed:SourceRef[]=[];let redacted=0;for(const ref of refs){if(ref.kind==='knowledge'){try{const node=await this.publicationPredecessor(ref.id,principal);if(node.source_revision!==ref.revision){redacted++;continue;}allowed.push(ref);}catch{redacted++;}}else if(principal.kind==='oauth'&&ref.kind!=='url')redacted++;else{try{await this.validateReferences([ref],principal);allowed.push(ref);}catch{redacted++;}}}return {source_refs:allowed,redacted_source_count:redacted};
 }
 private indexState(node:KnowledgeNode){return {source_revision:node.source_revision,parsed_revision:node.parsed_revision??undefined,embedded_revision:node.embedded_revision??undefined,state:node.index_state};}
 private async ontologyState(node:KnowledgeNode):Promise<'accepted'|'stale'|'retracted'|'owner_private'|undefined>{
  const restriction=node.ontologyRestriction??await ontologyRestriction(this.db.sql,node);if(!restriction.restricted)return;
  if(!restriction.binding)return 'owner_private';if(restriction.binding.claim_state==='retracted')return 'retracted';
  const [candidate]=await this.db.sql`SELECT state FROM ontology_candidates WHERE id=${restriction.binding.candidate_id}`;if(candidate?.state==='retracted')return 'retracted';
  return await ontologyVerified(this.db.sql,node,this.options.ontologySourceCurrent,restriction)?'accepted':'stale';
 }
 async fetch(input:unknown,principal:Principal){const value=FetchInput.parse(input);principal=await this.principal(principal);await this.ready();const available=await this.visibleNodes(principal,true),requested=available.filter(item=>item.record_id===value.id);if(requested.length>1||(value.follow_supersedes&&requested.some(item=>['conflicted','unresolved'].includes(item.lineage_state))))return {requested_id:value.id,lineage:{state:requested.some(item=>item.lineage_state==='unresolved')?'unresolved':'conflicted',candidates:available.filter(item=>requested.some(record=>record.chain_root_id===item.chain_root_id)).map(item=>({id:item.record_id,path:item.path,revision:item.source_revision}))}};const node=await this.publicationPredecessor(value.id,principal,value.follow_supersedes);const refs=await this.sourceRefs(node.source_refs,principal);
  const properties={...node.properties};delete properties.aos_sources;if(principal.kind==='oauth'){delete properties.aos_session_id;delete properties.aos_run_id;if(typeof properties.aos_supersedes==='string'&&!available.some(item=>item.record_id===properties.aos_supersedes)){delete properties.aos_supersedes;delete properties.aos_base_revision;}}
  const ontology_state=await this.ontologyState(node);if(ontology_state&&ontology_state!=='owner_private')properties.aos_claim_effective_state=ontology_state;
  principal=await this.principal(principal);const visible=await this.visibleNodes(principal,true);if(hash(await readSource(this.root,node.path))!==node.source_revision||!await ontologyReadable(this.db.sql,node,principal,this.options.ontologySourceCurrent))throw new AppError('not_found','Knowledge evidence changed before output',404);const candidates=node.lineage_candidates.filter(id=>visible.some(item=>item.record_id===id));
  return {requested_id:value.id,id:node.record_id,kind:node.kind,title:node.title,body:node.body,properties,ontology_state,revision:node.source_revision,path:node.path,lineage:{root_id:visible.some(item=>item.record_id===node.chain_root_id)?node.chain_root_id:node.record_id,head_id:node.is_current_head?node.record_id:undefined,state:node.lineage_state,candidates},...refs,index_state:this.indexState(node)};
 }
 async invoke(name:string,input:unknown,principal:Principal):Promise<unknown>{switch(name){case 'knowledge_record':case 'knowledge_revise':case 'knowledge_link':return this.submit(name,input,principal);case 'knowledge_operation':return this.operationOrProposal(input,principal);case 'knowledge_fetch':return this.fetch(input,principal);case 'knowledge_search':return this.search(input,principal);case 'knowledge_neighbors':return this.neighbors(input,principal);default:throw new AppError('not_found','Unknown knowledge tool',404);}}
 async tools(principal:Principal){principal=await this.principal(principal);return Object.entries(knowledgeToolSchemas).filter(([name])=>{if(!['knowledge_record','knowledge_revise','knowledge_link'].includes(name))return true;if(principal.kind!=='oauth')return true;if(!principal.permissions.includes('knowledge:write'))return false;const paths=name==='knowledge_record'?['AgentOS/records/']:name==='knowledge_link'?['AgentOS/relations/']:['AgentOS/records/','AgentOS/relations/'];return paths.some(path=>this.visible(principal,path));}).map(([name,schema])=>({name,inputSchema:z.toJSONSchema(schema)}));}
 async registerManagedFolders(principal:Principal):Promise<{marker_id:string}>{
  this.owner(principal);await this.ready();await this.db.sql`UPDATE knowledge_vaults SET managed_marker_id=coalesce(managed_marker_id,${randomUUID()}::uuid) WHERE id=${this.vaultId}`;return this.exclusive(()=>this.db.tx(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.vaultId},431007))`;
   const [vault]=await sql`SELECT * FROM knowledge_vaults WHERE id=${this.vaultId} FOR UPDATE`;const marker=z.uuid().parse(vault!.managed_marker_id??randomUUID());
   const directory=join(this.root,'AgentOS');let exists=false;try{await lstat(directory);exists=true;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
   if(exists){await safePath(this.root,'AgentOS');let owned:unknown;try{owned=JSON.parse((await readSource(this.root,'AgentOS/.agent-os-owned.json')).toString());}catch{throw new AppError('revision_conflict','Existing AgentOS directory is not registered as service-owned',409);}const proof=z.object({marker_id:z.uuid(),vault_id:z.uuid()}).parse(owned);if(proof.marker_id!==marker||proof.vault_id!==this.vaultId)throw new AppError('forbidden','Managed directory ownership does not match this vault',403);
   }else{
    await mkdir(directory,{mode:0o700});const file=await open(join(directory,'.agent-os-owned.json'),'wx',0o600);try{await file.writeFile(JSON.stringify({marker_id:marker,vault_id:this.vaultId}));await file.sync();}finally{await file.close();}const parent=await open(directory,'r');try{await parent.sync();}finally{await parent.close();}
   }
   for(const path of ['AgentOS/records','AgentOS/relations']){try{await mkdir(join(this.root,path),{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}await safePath(this.root,path);}
   await sql`UPDATE knowledge_vaults SET managed_marker_id=${marker},managed_writes_enabled=true WHERE id=${this.vaultId}`;return {marker_id:marker};
  }));
 }
 private async managed():Promise<void>{const [vault]=await this.db.sql`SELECT managed_marker_id,managed_writes_enabled FROM knowledge_vaults WHERE id=${this.vaultId}`;if(!vault?.managed_writes_enabled)throw new AppError('forbidden','Owner must register managed vault folders before writing',403);const proof=z.object({marker_id:z.string(),vault_id:z.string()}).parse(JSON.parse((await readSource(this.root,'AgentOS/.agent-os-owned.json')).toString()));if(proof.marker_id!==vault.managed_marker_id||proof.vault_id!==this.vaultId)throw new AppError('forbidden','Vault ownership marker changed',403);}
 private publication(tool:'knowledge_record'|'knowledge_revise'|'knowledge_link',input:unknown):{replacement:Replacement;key:string;request:unknown;predecessor?:{id:string;revision:string}}{
  if(tool==='knowledge_record'){const value=KnowledgeRecord.parse(input);return {replacement:{kind:'knowledge',title:value.title,type:value.type,body:value.body,source_refs:value.source_refs,ontology:value.ontology,ontology_vocabulary:value.ontology_vocabulary},key:value.idempotency_key,request:value};}
  if(tool==='knowledge_link'){const value=KnowledgeLink.parse(input);return {replacement:{kind:'relation',source_id:value.source_id,relation:value.relation,target_id:value.target_id,evidence:value.evidence,source_refs:value.source_refs,ontology:value.ontology},key:value.idempotency_key,request:value};}
  const value=KnowledgeRevise.parse(input);return {replacement:value.replacement,key:value.idempotency_key,request:value,predecessor:{id:value.record_id,revision:value.expected_revision}};
 }
 /** Direct publication (owner, Main, owner-approved OAuth clients). Sub-agents never publish: they submit proposals. */
 private async publishOnly(tool:'knowledge_record'|'knowledge_revise'|'knowledge_link',input:unknown,principal:Principal){
  const {replacement,key,request,predecessor}=this.publication(tool,input);principal=await this.principal(principal,true);await this.ready();
  if(principal.kind==='agent')throw new AppError('forbidden','Sub-agents submit memory proposals; only the owner or Main publishes',403);
  return this.commit(replacement,key,request,principal,predecessor);
 }
 async record(input:unknown,principal:Principal){return this.publishOnly('knowledge_record',input,principal);}
 async link(input:unknown,principal:Principal){return this.publishOnly('knowledge_link',input,principal);}
 async revise(input:unknown,principal:Principal){return this.publishOnly('knowledge_revise',input,principal);}
 /** Tool/route entry: publishes for the owner or Main and turns a sub-agent write into a pending proposal. */
 async submit(tool:'knowledge_record'|'knowledge_revise'|'knowledge_link',input:unknown,principal:Principal){const {replacement,key,request,predecessor}=this.publication(tool,input);return this.write(replacement,key,request,principal,predecessor);}
 private async validateReferences(refs:SourceRef[],principal:Principal):Promise<void>{
  for(const ref of refs){
   if(ref.kind==='url')continue;
   if(ref.kind==='evidence'){if(principal.kind!=='owner')throw new AppError('forbidden','Evidence publication requires owner review',403);continue;}
   if(ref.kind==='knowledge'){const node=await this.publicationPredecessor(ref.id,principal);if(node.source_revision!==ref.revision)throw new AppError('revision_conflict','Source knowledge revision changed',409);continue;}
   if(principal.kind==='oauth')throw new AppError('forbidden','External clients cannot attach internal source references',403);
   if(ref.kind==='run'){const [row]=await this.db.sql`SELECT r.id FROM runs r WHERE r.id=${ref.run_id} AND (${principal.kind==='owner'} OR r.agent_id=${principal.agentId??null} OR EXISTS(SELECT 1 FROM session_grants g WHERE g.session_id=r.session_id AND g.principal_id=${principal.id} AND g.revoked_at IS NULL))`;if(!row)throw new AppError('forbidden','Run source is not accessible',403);}
   if(ref.kind==='artifact'){const [row]=await this.db.sql`SELECT id FROM artifacts WHERE id=${ref.artifact_id} AND sha256=${ref.sha256} AND state='stored' AND (${principal.kind==='owner'} OR agent_id=${principal.agentId??null})`;if(!row)throw new AppError('forbidden','Artifact source is not accessible or durably stored',403);}
   if(ref.kind==='memory'){const [row]=await this.db.sql`SELECT memory_id FROM memory_refs WHERE memory_id=${ref.memory_id} AND state='active'`;if(!row)throw new AppError('forbidden','Shared memory source is not accessible',403);}
  }
 }
 private async publicationPredecessor(id:string,principal:Principal,follow=false,visited=new Set<string>()):Promise<KnowledgeNode>{
  if(visited.has(id))throw new AppError('revision_conflict','Cyclic publication references',409);visited=new Set(visited).add(id);
  let node:KnowledgeNode;
  try{node=await this.selectNode(id,principal,false);}catch(error){
   if(!(error instanceof AppError)||error.code!=='not_found')throw error;
   const identity=z.uuid().safeParse(id);if(!identity.success)throw error;
   const rows=await this.db.sql`SELECT * FROM knowledge_operations WHERE vault_id=${this.vaultId} AND record_id=${identity.data} AND publish_state='recorded'`;
   if(rows.length!==1)throw error;const operation=OperationSchema.parse(rows[0]);if(!this.visible(principal,operation.path))throw error;
   const reserved=parseSource(operation.path,Buffer.from(operation.payload.raw),this.vaultId),policyNode={vault_id:this.vaultId,record_id:reserved.recordId,path:reserved.path,source_revision:reserved.revision,properties:reserved.properties,source_refs:reserved.sourceRefs,title:reserved.title,body:reserved.body};
   if(!await ontologyReadable(this.db.sql,policyNode,principal,this.options.ontologySourceCurrent))throw new AppError('not_found','Knowledge evidence is not accessible',404);
   let raw:Buffer;try{raw=await readSource(this.root,operation.path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new AppError('not_found','Published source is no longer present',404);throw error;}if(hash(raw)!==operation.source_revision){if((principal.kind!=='owner'||principal.delegated)&&(await ontologyRestriction(this.db.sql,policyNode)).restricted)throw new AppError('not_found','Knowledge evidence is not accessible',404);throw new AppError('revision_conflict','Published source bytes changed before indexing',409);}
   const source=parseSource(operation.path,raw,this.vaultId);
   if(source.kind==='relation'&&!(principal.kind==='owner'&&!principal.delegated&&source.properties.aos_ontology)){await this.publicationPredecessor(String(source.properties.aos_source),principal,false,visited);await this.publicationPredecessor(String(source.properties.aos_target),principal,false,visited);}
   const [head]=await this.db.sql`SELECT current_record_id,state FROM knowledge_heads WHERE vault_id=${this.vaultId} AND root_id=${operation.chain_root_id}`;
   node=NodeSchema.parse({id:operation.record_id,vault_id:this.vaultId,record_id:source.recordId,path:source.path,source_revision:source.revision,generation:1,kind:source.kind,type:source.type,title:source.title,body:source.body,properties:source.properties,source_refs:source.sourceRefs,chain_root_id:operation.chain_root_id,predecessor_id:source.predecessor,base_revision:source.baseRevision,lineage_state:head?.state==='ready'?(head.current_record_id===id?'ready':'superseded'):'unresolved',lineage_candidates:[],present:true,active:false,is_current_head:head?.current_record_id===id,parsed_revision:null,embedded_revision:null,index_state:'pending'});
  }
  if(!await ontologyReadable(this.db.sql,node,principal,this.options.ontologySourceCurrent))throw new AppError('not_found','Knowledge evidence is not accessible',404);
  const [head]=await this.db.sql`SELECT * FROM knowledge_heads WHERE vault_id=${this.vaultId} AND root_id=${node.chain_root_id}`;
  node={...node,is_current_head:head?.state==='ready'&&head.current_record_id===node.record_id,lineage_state:['conflicted','unresolved'].includes(node.lineage_state)?node.lineage_state:head?.state==='ready'?(head.current_record_id===node.record_id?'ready':'superseded'):'unresolved'};
  if(!follow)return node;
  if(!head||head.state!=='ready'||head.pending_operation_id||['conflicted','unresolved'].includes(node.lineage_state))throw new AppError('revision_conflict','Endpoint lineage is not an unreserved current head',409);
  if(head.current_record_id===node.record_id)return node;
  const current=await this.publicationPredecessor(String(head.current_record_id),principal,false);let cursor=current;const seen=new Set<string>();
  while(cursor.record_id!==node.record_id){if(seen.has(cursor.record_id)||!cursor.predecessor_id)throw new AppError('revision_conflict','Endpoint supersession chain is not unambiguous',409);seen.add(cursor.record_id);cursor=await this.publicationPredecessor(cursor.predecessor_id,principal,false);}
  return current;
 }
 private async write(replacement:Replacement,key:string,request:unknown,principal:Principal,predecessor?:{id:string;revision:string}){
  principal=await this.principal(principal,true);await this.ready();
  // Ingest discipline: sub-agent writes become proposals; only the owner or Main publishes into the wiki.
  if(principal.kind==='agent')return this.propose(replacement,key,request,principal,predecessor);
  return this.commit(replacement,key,request,principal,predecessor);
 }
 /** Requires an already-resolved publishing principal and a ready vault. */
 private async commit(replacement:Replacement,key:string,request:unknown,principal:Principal,predecessor?:{id:string;revision:string}){
  return this.exclusive(async()=>{
   const operation=await this.db.tx(async sql=>{
    const [existing]=await sql`SELECT * FROM knowledge_operations WHERE principal_id=${principal.id} AND idempotency_key=${key}`;
    if(existing){const found=OperationSchema.parse(existing);if(found.payload_hash!==hash(canonical(request)))throw new AppError('idempotency_conflict','Idempotency key already represents a different publication',409);return found;}
    const directory=replacement.kind==='knowledge'?'AgentOS/records/':'AgentOS/relations/',id=randomUUID(),operationId=randomUUID(),path=directory+id+'.md';
    await validateOntologyPublication(sql,replacement,principal,path,this.options.ontologySourceCurrent);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.vaultId},431007))`;
    const [prior]=await sql`SELECT * FROM knowledge_operations WHERE principal_id=${principal.id} AND idempotency_key=${key} FOR UPDATE`;
    if(prior){const found=OperationSchema.parse(prior);if(found.payload_hash!==hash(canonical(request)))throw new AppError('idempotency_conflict','Idempotency key already represents a different publication',409);return found;}
    await this.managed();if(!this.visible(principal,directory))throw new AppError('forbidden','Write grant must include the fixed publication directory',403);
    let root:string=id;let old:KnowledgeNode|undefined;
    if(predecessor){old=await this.publicationPredecessor(predecessor.id,principal);if(old.kind!==replacement.kind)throw new AppError('invalid_input','Revision must retain record kind');const [head]=await sql`SELECT * FROM knowledge_heads WHERE vault_id=${this.vaultId} AND root_id=${old.chain_root_id} FOR UPDATE`;if(!head||head.current_record_id!==predecessor.id||head.pending_operation_id||head.state!=='ready'||old.source_revision!==predecessor.revision||hash(await readSource(this.root,old.path))!==predecessor.revision)throw new AppError('revision_conflict','Revision is not the current unreserved raw-byte head',409);root=old.chain_root_id;}
    if(old){const restriction=await ontologyRestriction(sql,old);if(restriction.restricted){const preservesPolicy=restriction.binding?replacement.ontology?.candidate_id===restriction.binding.candidate_id:replacement.kind==='knowledge'&&Boolean(replacement.ontology_vocabulary);if(principal.kind!=='owner'||principal.delegated||!preservesPolicy)throw new AppError('forbidden','Ontology revisions cannot strip their reviewed policy binding',403);}}
    if(replacement.ontology?.claim_state==='retracted'&&!old)throw new AppError('invalid_input','Retraction must create an immutable revision of the original publication');
    const properties:Record<string,unknown>={aos_id:id,aos_kind:replacement.kind,aos_created_at:new Date().toISOString(),aos_operation_id:operationId,aos_created_by:principal.kind==='oauth'?'oauth:'+principal.grantId:principal.kind==='agent'?'agent:'+principal.agentId:principal.id};
    if(principal.kind==='agent'){properties.aos_session_id=principal.sessionId;properties.aos_run_id=principal.runId;}
    if(predecessor){properties.aos_supersedes=predecessor.id;properties.aos_base_revision=predecessor.revision;}
    if(replacement.kind==='knowledge'&&replacement.ontology_vocabulary)properties.aos_ontology_vocabulary=JSON.stringify(replacement.ontology_vocabulary);
    if(replacement.ontology){const binding=replacement.ontology;const [candidate]=await sql`SELECT claim FROM ontology_candidates WHERE id=${binding.candidate_id}`;const claim=candidate!.claim as {valid_from:string|null;valid_until:string|null};properties.aos_ontology=JSON.stringify(binding);properties.aos_ontology_version=binding.dictionary_version;properties.aos_claim_state=binding.claim_state;properties.aos_evidence=JSON.stringify(binding.evidence);properties.aos_valid_from=claim.valid_from;properties.aos_valid_until=claim.valid_until;}
    let body:string;
    if(replacement.kind==='knowledge'){
     const [type]=await sql`SELECT name FROM knowledge_dictionary WHERE kind='type' AND name=${replacement.type}`;if(!type)throw new AppError('invalid_input','Unknown knowledge type');await this.validateReferences(replacement.source_refs??[],principal);properties.aos_type=replacement.type;properties.aos_title=replacement.title;properties.aos_sources=JSON.stringify(replacement.source_refs??[]);body='# '+replacement.title+'\n\n'+replacement.body;
    }else{
     if(replacement.ontology?.claim_state==='retracted'&&old?.kind==='relation'){
      for(const name of ['aos_source','aos_target','aos_relation','aos_source_revision','aos_target_revision'])properties[name]=old.properties[name];
      properties.aos_sources=JSON.stringify(replacement.source_refs??[]);body='# Retracted relation\n\n'+replacement.evidence;
     }else{
      const [relation]=await sql`SELECT name FROM knowledge_dictionary WHERE kind='relation' AND name=${replacement.relation}`;if(!relation)throw new AppError('invalid_input','Unknown relation type');await this.validateReferences(replacement.source_refs??[],principal);
      const source=await this.publicationPredecessor(replacement.source_id,principal,true),target=await this.publicationPredecessor(replacement.target_id,principal,true);
      if(replacement.ontology&&(source.record_id!==replacement.source_id||target.record_id!==replacement.target_id))throw new AppError('revision_conflict','Ontology endpoints must be explicitly reviewed current identities',409);
      properties.aos_source=source.record_id;properties.aos_target=target.record_id;properties.aos_relation=replacement.relation;properties.aos_source_revision=source.source_revision;properties.aos_target_revision=target.source_revision;properties.aos_sources=JSON.stringify(replacement.source_refs??[]);body='[['+source.path.replace(/\.md$/,'')+']] '+replacement.relation+' [['+target.path.replace(/\.md$/,'')+']]\n\n'+replacement.evidence;
     }
    }
    const raw=document(properties,body),revision=hash(raw);
    const [row]=await sql`INSERT INTO knowledge_operations(id,vault_id,principal_id,idempotency_key,payload_hash,kind,record_id,chain_root_id,predecessor_id,expected_revision,payload,path,source_revision,source_session_id,source_run_id,created_by) VALUES(${operationId},${this.vaultId},${principal.id},${key},${hash(canonical(request))},${replacement.kind},${id},${root},${predecessor?.id??null},${predecessor?.revision??null},${sql.json(json({raw,request,replacement,authority:principal}))},${path},${revision},${principal.kind==='agent'?principal.sessionId??null:null},${principal.kind==='agent'?principal.runId??null:null},${properties.aos_created_by as string}) RETURNING *`;
    if(old)await sql`UPDATE knowledge_heads SET pending_operation_id=${operationId},state='pending',updated_at=now() WHERE vault_id=${this.vaultId} AND root_id=${root}`;
    else await sql`INSERT INTO knowledge_heads(vault_id,root_id,current_record_id,pending_operation_id,state) VALUES(${this.vaultId},${root},${id},${operationId},'pending')`;
    return OperationSchema.parse(row);
   });
   if(['reserved','publishing'].includes(operation.publish_state))await this.publish(operation);
   this.scheduleReconcile();return this.operationResult(operation.id,principal);
  });
 }
 private async publish(operation:Operation):Promise<void>{
  await this.db.tx(async sql=>{
   let policyError:unknown;try{await validateOntologyPublication(sql,operation.payload.replacement,operation.payload.authority,operation.path,this.options.ontologySourceCurrent);}catch(error){policyError=error;}
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.vaultId},431007))`;const [row]=await sql`SELECT * FROM knowledge_operations WHERE id=${operation.id} FOR UPDATE`;operation=OperationSchema.parse(row);if(!['reserved','publishing','uncertain'].includes(operation.publish_state))return;
   let linked=false;
   try{
    await this.managed();const path=await safePath(this.root,operation.path,true),temporary=join(dirname(path),'.'+operation.id+'.publish');
    try{const existing=await readSource(this.root,operation.path);if(hash(existing)!==operation.source_revision)throw new AppError('revision_conflict','Publication destination contains different bytes',409);linked=true;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    if(operation.publish_state==='uncertain'&&!linked)throw new AppError('operation_uncertain','Uncertain publication has no matching destination; reservation is retained without replay',409);
    if(policyError)throw policyError;
    if(!linked){const authority=await this.principal(operation.payload.authority,true,sql);const directory=operation.kind==='knowledge'?'AgentOS/records/':'AgentOS/relations/';if(!this.visible(authority,directory))throw new AppError('forbidden','Publication directory grant was revoked',403);const replacement=operation.payload.replacement;await this.validateReferences(replacement.source_refs??[],authority);if(replacement.kind==='relation'&&replacement.ontology?.claim_state!=='retracted'){const from=await this.publicationPredecessor(replacement.source_id,authority,true),to=await this.publicationPredecessor(replacement.target_id,authority,true),source=parseSource(operation.path,Buffer.from(operation.payload.raw),this.vaultId);if(from.record_id!==source.properties.aos_source||to.record_id!==source.properties.aos_target||from.source_revision!==source.properties.aos_source_revision||to.source_revision!==source.properties.aos_target_revision)throw new AppError('revision_conflict','Relation endpoints changed before publish',409);}}
    if(operation.predecessor_id){const old=await this.publicationPredecessor(operation.predecessor_id,operation.payload.authority);if(hash(await readSource(this.root,old.path))!==operation.expected_revision)throw new AppError('revision_conflict','Predecessor bytes changed during publication',409);}
    if(!linked){
     await sql`UPDATE knowledge_operations SET publish_state='publishing',temporary_path=${temporary},updated_at=now() WHERE id=${operation.id}`;
     let file;try{file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);await file.writeFile(operation.payload.raw);await file.sync();}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;const bytes=await readSource(this.root,operation.path.slice(0,operation.path.lastIndexOf('/')+1)+'.'+operation.id+'.publish');if(hash(bytes)!==operation.source_revision)throw new AppError('operation_uncertain','Recovery temporary bytes differ',409);}finally{await file?.close();}
     await safePath(this.root,operation.path,true);try{await link(temporary,path);linked=true;}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST'&&hash(await readSource(this.root,operation.path))===operation.source_revision)linked=true;else if(['ENOTSUP','EOPNOTSUPP','EXDEV','EPERM'].includes((error as NodeJS.ErrnoException).code??''))throw new AppError('vault_write_unsupported','Vault filesystem does not support safe no-replace hard-link publication',503);else throw error;}
     const directory=await open(dirname(path),'r');try{await directory.sync();}finally{await directory.close();}
    }
    const temporaryRelative=operation.path.slice(0,operation.path.lastIndexOf('/')+1)+'.'+operation.id+'.publish';try{const staged=await readSource(this.root,temporaryRelative);if(hash(staged)!==operation.source_revision)throw new AppError('operation_uncertain','Staging file changed before finalization',409);await unlink(await safePath(this.root,temporaryRelative));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    const publishedDirectory=await open(dirname(path),'r');try{await publishedDirectory.sync();}finally{await publishedDirectory.close();}
    if(operation.predecessor_id){const old=await this.publicationPredecessor(operation.predecessor_id,operation.payload.authority);if(hash(await readSource(this.root,old.path))!==operation.expected_revision)throw new AppError('revision_conflict','Predecessor changed after publish',409);}
    await sql`UPDATE knowledge_heads SET current_record_id=${operation.record_id},pending_operation_id=NULL,generation=generation+1,state='ready',updated_at=now() WHERE vault_id=${this.vaultId} AND root_id=${operation.chain_root_id} AND pending_operation_id=${operation.id}`;
    await sql`UPDATE knowledge_operations SET publish_state='recorded',recorded_at=now(),error=NULL,updated_at=now() WHERE id=${operation.id}`;
   }catch(error){
    const state=linked?'uncertain':error instanceof AppError&&error.code!=='operation_uncertain'?'failed':'uncertain';await sql`UPDATE knowledge_operations SET publish_state=${state},error=${sql.json(json({code:error instanceof AppError?error.code:'operation_uncertain',message:error instanceof Error?error.message:String(error)}))},updated_at=now() WHERE id=${operation.id}`;
    if(state==='failed')await sql`UPDATE knowledge_heads SET pending_operation_id=NULL,state=CASE WHEN ${operation.predecessor_id!==null} THEN 'ready' ELSE 'unresolved' END WHERE vault_id=${this.vaultId} AND root_id=${operation.chain_root_id} AND pending_operation_id=${operation.id}`;
   }
  });
 }
 private async recover():Promise<void>{const rows=await this.db.sql`SELECT * FROM knowledge_operations WHERE vault_id=${this.vaultId} AND publish_state IN ('reserved','publishing','uncertain') ORDER BY created_at`;for(const row of rows)await this.publish(OperationSchema.parse(row));}
 async operation(input:unknown,principal:Principal){const value=OperationInput.parse(input);principal=await this.principal(principal);await this.ready();return this.operationResult(value.operation_id,principal);}
 /** Tool/route entry: a sub-agent may follow its own proposal by id; it never learns the promoted record through this receipt. */
 async operationOrProposal(input:unknown,principal:Principal){
  const value=OperationInput.parse(input);principal=await this.principal(principal);await this.ready();
  if(principal.kind==='agent'){const [proposal]=await this.db.sql`SELECT * FROM knowledge_proposals WHERE id=${value.operation_id} AND vault_id=${this.vaultId} AND proposer=${principal.id}`;if(proposal)return this.proposalReceipt(proposal);}
  return this.operationResult(value.operation_id,principal);
 }
 private async operationResult(id:string,principal:Principal){
  const owner=principal.kind==='owner'&&!principal.delegated;
  const [row]=await this.db.sql`SELECT * FROM knowledge_operations WHERE id=${id} AND vault_id=${this.vaultId} AND (${owner} OR principal_id=${principal.id})`;
  if(!row)throw new AppError('not_found','Knowledge operation is not accessible',404);const operation=OperationSchema.parse(row);
  const parsed=parseSource(operation.path,Buffer.from(operation.payload.raw),this.vaultId),policyNode={vault_id:this.vaultId,record_id:parsed.recordId,path:parsed.path,source_revision:parsed.revision,properties:parsed.properties,source_refs:parsed.sourceRefs,title:parsed.title,body:parsed.body};
  if(!await ontologyReadable(this.db.sql,policyNode,principal,this.options.ontologySourceCurrent))throw new AppError('not_found','Knowledge operation evidence is not accessible',404);
  if(!this.visible(principal,operation.path))throw new AppError('not_found','Knowledge operation path is not accessible',404);
  const current=await this.db.sql`SELECT * FROM knowledge_nodes WHERE vault_id=${this.vaultId} AND record_id=${operation.record_id} AND present=true`;
  if(current.some(node=>!this.visible(principal,String(node.path))))throw new AppError('not_found','Knowledge operation current source path is not accessible',404);
  // The ontology ACL above is independent of resource projection; ordinary owner-projected operation reads retain their existing semantics.
  const node=operation.publish_state==='recorded'&&principal.kind!=='owner'?await this.publicationPredecessor(operation.record_id,principal):current.length===1?NodeSchema.parse(current[0]):undefined;
  principal=await this.principal(principal);if(!await ontologyReadable(this.db.sql,policyNode,principal,this.options.ontologySourceCurrent))throw new AppError('not_found','Knowledge operation evidence is not accessible',404);
  return {operation_id:operation.id,record_id:operation.record_id,revision:operation.source_revision??undefined,path:operation.path,publish_state:operation.publish_state,index_state:node?this.indexState(node):{source_revision:operation.source_revision,state:'pending'},error:operation.error??undefined};
 }
 private lineages(sources:ParsedSource[]):Map<string,Lineage>{
  const byId=new Map<string,ParsedSource[]>();for(const source of sources)byId.set(source.recordId,[...(byId.get(source.recordId)??[]),source]);const result=new Map<string,Lineage>(),visited=new Set<string>();
  for(const initial of sources){if(visited.has(initial.recordId))continue;const component=new Set<string>(),pending=[initial.recordId];while(pending.length){const id=pending.pop()!;if(component.has(id))continue;component.add(id);for(const item of byId.get(id)??[])if(item.predecessor)pending.push(item.predecessor);for(const item of sources)if(item.predecessor===id)pending.push(item.recordId);}
   component.forEach(id=>visited.add(id));const members=sources.filter(item=>component.has(item.recordId));const roots=members.filter(item=>!item.predecessor);const leaves=members.filter(item=>!members.some(child=>child.predecessor===item.recordId));let conflicted=false,unresolved=false;
   for(const id of component){const matching=byId.get(id)??[];if(!matching.length)unresolved=true;if(matching.length>1)conflicted=true;const successors=members.filter(item=>item.predecessor===id);if(successors.length>1)conflicted=true;}
   for(const member of members){if(!member.predecessor)continue;const previous=byId.get(member.predecessor);if(previous?.length===1&&(previous[0]!.kind!==member.kind||previous[0]!.revision!==member.baseRevision))conflicted=true;const chain=new Set<string>();let cursor:ParsedSource|undefined=member;while(cursor){if(chain.has(cursor.recordId)){conflicted=true;break;}chain.add(cursor.recordId);cursor=cursor.predecessor?byId.get(cursor.predecessor)?.[0]:undefined;}}
   if(roots.length>1||leaves.length>1)conflicted=true;if(!roots.length&&!unresolved)conflicted=true;
   const root=roots[0]?.recordId??[...component].sort()[0]!,head=leaves.length===1?leaves[0]!.recordId:undefined,candidates=leaves.length?leaves.map(item=>item.recordId):members.map(item=>item.recordId);
   for(const member of members)result.set(member.path,{root,state:conflicted?'conflicted':unresolved?'unresolved':member.recordId===head?'ready':'superseded',head,candidates});
  }return result;
 }
 private async reconcileSources():Promise<void>{
  let paths:string[],sources:ParsedSource[]=[];const errors:{path:string;code:string;message:string}[]=[];
  try{await safeRoot(this.root);paths=await scan(this.root);for(const path of paths){try{sources.push(parseSource(path,await readSource(this.root,path),this.vaultId));}catch(error){if(isVaultReadFailure(error))throw error;errors.push({path,code:'invalid_source',message:error instanceof Error?error.message:String(error)});}}}catch(error){if(!isVaultReadFailure(error))throw error;await this.unavailable(error);throw new AppError('vault_unavailable','Full vault scan failed; deletions were not applied',503,true);}
  const lineage=this.lineages(sources);
  await this.db.tx(async sql=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.vaultId},431007))`;await sql`UPDATE knowledge_vaults SET state='reconciling' WHERE id=${this.vaultId}`;
   await sql`UPDATE knowledge_diagnostics SET resolved_at=now() WHERE vault_id=${this.vaultId} AND resolved_at IS NULL`;
   const previous=await sql`SELECT * FROM knowledge_nodes WHERE vault_id=${this.vaultId}`;
   const pathSet=new Set(sources.map(source=>source.path));for(const old of previous)if(old.present&&!pathSet.has(String(old.path))){await sql`UPDATE knowledge_nodes SET present=false,active=false,updated_at=now() WHERE id=${old.id}`;await sql`INSERT INTO knowledge_diagnostics(vault_id,node_id,path,record_id,code,details) VALUES(${this.vaultId},${old.id},${old.path},${old.record_id},'source_changed',${sql.json(json({reason:'removed_or_invalid_source'}))})`;}
   for(const error of errors)await sql`INSERT INTO knowledge_diagnostics(vault_id,path,code,details) VALUES(${this.vaultId},${error.path},${error.code},${sql.json(json({message:error.message}))})`;
   const pending=await sql`SELECT root_id FROM knowledge_heads WHERE vault_id=${this.vaultId} AND pending_operation_id IS NOT NULL`;
   const pendingRoots=new Set(pending.map(row=>String(row.root_id)));
   for(const source of sources){const chain=lineage.get(source.path)!;if(pendingRoots.has(chain.root)){chain.state='unresolved';}
    const generation=previous.filter(item=>item.record_id===source.recordId).reduce((maximum,item)=>Math.max(maximum,Number(item.generation)),0)+1;
    const [upserted]=await sql`INSERT INTO knowledge_nodes(vault_id,record_id,path,source_revision,generation,kind,type,title,body,properties,source_refs,created_by,operation_id,chain_root_id,predecessor_id,base_revision,lineage_state,lineage_candidates,is_current_head) VALUES(${this.vaultId},${source.recordId},${source.path},${source.revision},${generation},${source.kind},${source.type},${source.title},${source.body},${sql.json(json(source.properties))},${sql.json(json(source.sourceRefs))},${typeof source.properties.aos_created_by==='string'?source.properties.aos_created_by:null},${typeof source.properties.aos_operation_id==='string'?source.properties.aos_operation_id:null},${chain.root},${source.predecessor},${source.baseRevision},${chain.state},${sql.json(chain.candidates)},${chain.state==='ready'}) ON CONFLICT(vault_id,path) DO UPDATE SET record_id=excluded.record_id,source_revision=excluded.source_revision,kind=excluded.kind,type=excluded.type,title=excluded.title,body=excluded.body,properties=excluded.properties,source_refs=excluded.source_refs,created_by=excluded.created_by,operation_id=excluded.operation_id,chain_root_id=excluded.chain_root_id,predecessor_id=excluded.predecessor_id,base_revision=excluded.base_revision,lineage_state=excluded.lineage_state,lineage_candidates=excluded.lineage_candidates,is_current_head=excluded.is_current_head,present=true,updated_at=now() RETURNING id`;
    // RETURNING precedes the AFTER UPDATE invalidation trigger (generation bump); read the committed row.
    const [row]=await sql`SELECT * FROM knowledge_nodes WHERE id=${upserted!.id}`;
    await sql`UPDATE knowledge_nodes SET source_session_id=(SELECT source_session_id FROM knowledge_operations WHERE id=${typeof source.properties.aos_operation_id==='string'?source.properties.aos_operation_id:null}),source_run_id=(SELECT source_run_id FROM knowledge_operations WHERE id=${typeof source.properties.aos_operation_id==='string'?source.properties.aos_operation_id:null}) WHERE id=${row!.id}`;
    if(chain.state==='conflicted'||chain.state==='unresolved')await sql`INSERT INTO knowledge_diagnostics(vault_id,node_id,path,record_id,code,details,source_generation) VALUES(${this.vaultId},${row!.id},${source.path},${source.recordId},${'lineage_'+chain.state},${sql.json(json({candidates:chain.candidates}))},${row!.generation})`;
    const [journal]=await sql`SELECT source_revision FROM knowledge_operations WHERE record_id=${source.kind==='external'?null:source.recordId} AND publish_state='recorded'`;
    if(journal&&journal.source_revision!==source.revision)await sql`INSERT INTO knowledge_diagnostics(vault_id,node_id,path,record_id,code,details,source_generation) VALUES(${this.vaultId},${row!.id},${source.path},${source.recordId},'source_changed',${sql.json(json({published_revision:journal.source_revision,actual_revision:source.revision}))},${row!.generation})`;
   }
   const roots=new Map<string,Lineage>();for(const chain of lineage.values())roots.set(chain.root,chain);
   for(const [root,chain]of roots){if(pendingRoots.has(root))continue;const state=chain.state==='conflicted'?'conflicted':chain.state==='unresolved'?'unresolved':'ready';await sql`INSERT INTO knowledge_heads(vault_id,root_id,current_record_id,state,candidates) VALUES(${this.vaultId},${root},${chain.head??root},${state},${sql.json(chain.candidates)}) ON CONFLICT(vault_id,root_id) DO UPDATE SET current_record_id=excluded.current_record_id,state=excluded.state,candidates=excluded.candidates,generation=knowledge_heads.generation+CASE WHEN knowledge_heads.current_record_id IS DISTINCT FROM excluded.current_record_id OR knowledge_heads.state IS DISTINCT FROM excluded.state THEN 1 ELSE 0 END,updated_at=now() WHERE knowledge_heads.pending_operation_id IS NULL`;}
   const nodeRows=await sql`SELECT * FROM knowledge_nodes WHERE vault_id=${this.vaultId} AND present=true`;const nodes=nodeRows.map(row=>NodeSchema.parse(row)),byPath=new Map(nodes.map(node=>[node.path,node]));
   const restrictions=await loadOntologyRestrictions(sql,this.vaultId,nodes);
   const sourceById=new Map(sources.map(source=>[source.recordId,source]));
   const current=(id:string):KnowledgeNode|undefined=>{const source=sourceById.get(id);if(!source)return;const chain=lineage.get(source.path);if(!chain||['conflicted','unresolved'].includes(chain.state))return;return nodes.find(node=>node.record_id===chain.head&&node.lineage_state==='ready');};
   await sql`UPDATE knowledge_edges SET active=false WHERE vault_id=${this.vaultId}`;
   for(const source of sources){let node=byPath.get(source.path)!;if(node.lineage_state!=='ready'||!node.is_current_head)continue;
    if(hash(await readSource(this.root,source.path))!==source.revision){this.scheduleReconcile();continue;}
    await sql`UPDATE knowledge_nodes SET active=true,parsed_revision=source_revision,index_state=CASE WHEN embedded_revision=source_revision THEN 'ready' ELSE 'degraded' END,indexed_at=now() WHERE id=${node.id} AND generation=${node.generation} AND source_revision=${source.revision} AND present=true AND is_current_head=true AND lineage_state='ready'`;
    const sections=chunks(source);for(let ordinal=0;ordinal<sections.length;ordinal++){const section=sections[ordinal]!;await sql`INSERT INTO knowledge_chunks(node_id,ordinal,source_generation,source_revision,content_hash,heading,content,active) VALUES(${node.id},${ordinal},${node.generation},${source.revision},${hash(section.content)},${section.heading},${section.content},true) ON CONFLICT(node_id,source_generation,ordinal) DO UPDATE SET active=true`;}
    if(!await ontologyVerified(sql,node,this.options.ontologySourceCurrent,restrictions.get(node.path)))continue;
    let ordinal=0;
    const edge=async(from:KnowledgeNode,to:KnowledgeNode,relation:string,kind:'typed'|'reference',claimedSource:string,claimedTarget:string,sourceRevision:string|null,targetRevision:string|null,evidence:string|null)=>{
     await sql`INSERT INTO knowledge_edges(vault_id,assertion_node_id,assertion_record_id,ordinal,assertion_path,assertion_revision,assertion_generation,source_node_id,target_node_id,relation,relation_kind,claimed_source_id,claimed_target_id,claimed_source_revision,claimed_target_revision,evidence,active) VALUES(${this.vaultId},${node.id},${node.record_id},${ordinal++},${node.path},${node.source_revision},${node.generation},${from.id},${to.id},${relation},${kind},${claimedSource},${claimedTarget},${sourceRevision},${targetRevision},${evidence},true) ON CONFLICT(vault_id,assertion_record_id,ordinal) DO UPDATE SET assertion_node_id=excluded.assertion_node_id,assertion_path=excluded.assertion_path,assertion_revision=excluded.assertion_revision,assertion_generation=excluded.assertion_generation,source_node_id=excluded.source_node_id,target_node_id=excluded.target_node_id,relation=excluded.relation,relation_kind=excluded.relation_kind,claimed_source_id=excluded.claimed_source_id,claimed_target_id=excluded.claimed_target_id,claimed_source_revision=excluded.claimed_source_revision,claimed_target_revision=excluded.claimed_target_revision,evidence=excluded.evidence,active=true`;
    };
    if(source.kind==='relation'){const from=current(String(source.properties.aos_source)),to=current(String(source.properties.aos_target));if(from&&to&&(!source.properties.aos_ontology||from.record_id===source.properties.aos_source&&to.record_id===source.properties.aos_target&&from.source_revision===source.properties.aos_source_revision&&to.source_revision===source.properties.aos_target_revision))await edge(from,to,String(source.properties.aos_relation),'typed',String(source.properties.aos_source),String(source.properties.aos_target),String(source.properties.aos_source_revision),String(source.properties.aos_target_revision),source.body);else await sql`INSERT INTO knowledge_diagnostics(vault_id,node_id,path,record_id,code,details,source_generation) VALUES(${this.vaultId},${node.id},${node.path},${node.record_id},'unresolved_relation',${sql.json(json({source:source.properties.aos_source,target:source.properties.aos_target}))},${node.generation})`;}
    // Ontology relation links are a rendering of the typed assertion, not independent evidence.
    if(source.kind==='relation'&&source.properties.aos_ontology)continue;
    for(const link of source.links){const resolution=resolveLink(source,link,sources);if(resolution.target){const target=current(resolution.target.recordId);if(target)await edge(node,target,'references','reference',node.record_id,resolution.target.recordId,node.source_revision,resolution.target.revision,null);else await sql`INSERT INTO knowledge_diagnostics(vault_id,node_id,path,record_id,code,details,source_generation) VALUES(${this.vaultId},${node.id},${node.path},${node.record_id},'unresolved_lineage_link',${sql.json(json({link,target:resolution.target.recordId}))},${node.generation})`;}else if(resolution.reason)await sql`INSERT INTO knowledge_diagnostics(vault_id,node_id,path,record_id,code,details,source_generation) VALUES(${this.vaultId},${node.id},${node.path},${node.record_id},${resolution.reason},${sql.json(json({link}))},${node.generation})`;}
   }
   await sql`UPDATE knowledge_vaults SET state='ready',reconciliation_generation=reconciliation_generation+1,reconciliation_completed_at=now(),last_error=NULL WHERE id=${this.vaultId}`;
  }).catch(async error=>{if(!isVaultReadFailure(error))throw error;await this.unavailable(error);throw new AppError('vault_unavailable','Vault source read failed; reconciliation was rolled back',503,true);});this.scheduleEmbedding();
 }
 private embeddingKey():Promise<string|undefined>{return typeof this.options.embeddingApiKey==='function'?this.options.embeddingApiKey():Promise.resolve(this.options.embeddingApiKey);}
 private async embed(texts:string[]):Promise<number[][]>{
  const key=await this.embeddingKey();if(!key)throw new AppError('embedding_unavailable','Embedding API key is not configured',503,true);
  let response:Response;try{response=await fetch('https://api.openai.com/v1/embeddings',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify({model:'text-embedding-3-small',dimensions:1536,input:texts,encoding_format:'float'}),signal:AbortSignal.timeout(30000)});}catch{throw new AppError('embedding_unavailable','Embedding provider could not be reached',503,true);}
  if(!response.ok){await response.body?.cancel();throw new AppError('embedding_unavailable','Embedding provider rejected request ('+response.status+')',503,true);}
  const result=z.object({data:z.array(z.object({index:z.number().int().nonnegative(),embedding:z.array(z.number().finite()).length(1536)}))}).safeParse(await response.json());if(!result.success||result.data.data.length!==texts.length)throw new AppError('embedding_unavailable','Embedding response has an invalid model dimension or count',503,true);
  const vectors:number[][]=[];for(const item of result.data.data){if(item.index>=texts.length||vectors[item.index])throw new AppError('embedding_unavailable','Embedding response indexes are invalid',503,true);vectors[item.index]=item.embedding;}return vectors;
 }
 private scheduleEmbedding():void{if(this.stopped||this.embeddingWork||!this.options.embeddingApiKey)return;this.embeddingWork=this.embeddingKey().then(async key=>{if(key)await this.embedPending();}).catch(async error=>{await this.db.sql`INSERT INTO knowledge_diagnostics(vault_id,code,details) VALUES(${this.vaultId},'embedding_unavailable',${this.db.sql.json(json({message:error instanceof Error?error.message:String(error)}))})`;}).finally(()=>{this.embeddingWork=undefined;});}
 private async embedPending():Promise<void>{
  const ignored=new Set<string>();
  while(!this.stopped){const rows=await this.db.sql`SELECT c.id,c.node_id,c.content,c.source_generation,c.source_revision,n.path FROM knowledge_chunks c JOIN knowledge_nodes n ON n.id=c.node_id WHERE n.vault_id=${this.vaultId} AND n.active=true AND c.active=true AND c.embedding IS NULL AND c.source_generation=n.generation AND c.source_revision=n.source_revision AND c.id NOT IN ${this.db.sql([...ignored])} ORDER BY c.created_at,c.ordinal LIMIT 32`;
   if(!rows.length)return;const candidates=z.array(z.object({id:z.uuid(),node_id:z.uuid(),content:z.string(),source_generation:z.coerce.number(),source_revision:z.string(),path:z.string()})).parse(rows),batch:typeof candidates=[];
   const nodeRows=await this.db.sql`SELECT * FROM knowledge_nodes WHERE vault_id=${this.vaultId} AND present=true`,nodes=nodeRows.map(row=>NodeSchema.parse(row)),byId=new Map(nodes.map(node=>[node.id,node])),restrictions=await loadOntologyRestrictions(this.db.sql,this.vaultId,nodes);
   // Global embedding credentials are not a source-scoped approved provider transport.
   for(const chunk of candidates){ignored.add(chunk.id);const row=byId.get(chunk.node_id),restriction=row?restrictions.get(row.path):undefined;if(!row||!restriction||restriction.restricted)continue;try{const raw=await readSource(this.root,chunk.path);if(hash(raw)!==chunk.source_revision){this.scheduleReconcile();continue;}}catch{this.scheduleReconcile();continue;}batch.push(chunk);}
   if(!batch.length)continue;const vectors=await this.embed(batch.map(row=>row.content));
   for(let i=0;i<batch.length;i++){const chunk=batch[i]!;let actual:string;try{actual=hash(await readSource(this.root,chunk.path));}catch{this.scheduleReconcile();return;}if(actual!==chunk.source_revision){this.scheduleReconcile();return;}
    await this.db.tx(async sql=>{await sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.vaultId},431007))`;try{if(hash(await readSource(this.root,chunk.path))!==chunk.source_revision){this.scheduleReconcile();return;}}catch{this.scheduleReconcile();return;}await sql`UPDATE knowledge_chunks c SET embedding=${vectorBlob(vectors[i]!)},embedding_model='text-embedding-3-small',embedding_dimension=1536,embedded_revision=c.source_revision FROM knowledge_nodes n,knowledge_heads h WHERE c.id=${chunk.id} AND n.id=c.node_id AND c.source_generation=${chunk.source_generation} AND n.generation=c.source_generation AND n.source_revision=c.source_revision AND n.active=true AND n.present=true AND c.active=true AND h.vault_id=n.vault_id AND h.root_id=n.chain_root_id AND h.current_record_id=n.record_id AND h.state='ready' AND h.pending_operation_id IS NULL`;
     await sql`UPDATE knowledge_nodes n SET embedded_revision=n.source_revision,index_state='ready' WHERE n.id=${chunk.node_id} AND n.generation=${chunk.source_generation} AND n.source_revision=${chunk.source_revision} AND n.active=true AND NOT EXISTS(SELECT 1 FROM knowledge_chunks c WHERE c.node_id=n.id AND c.source_generation=n.generation AND c.active=true AND (c.embedding IS NULL OR c.embedded_revision<>n.source_revision))`;
    });
   }
  }
 }
 async search(input:unknown,principal:Principal){
  const value=KnowledgeSearch.parse(input);principal=await this.principal(principal);await this.ready();const nodes=await this.visibleNodes(principal),ids=nodes.map(node=>node.id);let vector:number[]|undefined,degraded=false;
  if(value.mode!=='keyword'){try{vector=(await this.embed([value.query]))[0];}catch(error){if(value.mode==='semantic')throw error;degraded=true;}}
  if(!ids.length)return {results:[],...(degraded?{degraded:'keyword_only'}:{})};
  const ranks=await this.db.tx(async sql=>{
   // Keyword ranking mirrors the former pg_trgm query: whole-query substring, similarity()>0.03 or any whitespace term matches.
   const query=value.query.toLowerCase(),queryTrigrams=trigrams(query),terms=value.query.split(/\s+/).filter(Boolean).map(term=>term.toLowerCase());
   const keyword=value.mode==='semantic'?[]:rankRows((await sql`SELECT id,title,body FROM knowledge_nodes WHERE id IN ${sql(ids)} AND active=true AND parsed_revision=source_revision`).flatMap(row=>{const text=(String(row.title)+' '+String(row.body)).toLowerCase(),contains=text.includes(query),score=similarity(trigrams(text),queryTrigrams);return contains||score>0.03||terms.some(term=>text.includes(term))?[{id:String(row.id),order:-Math.max(score,contains?1:0)}]:[];}));
   const nearest=new Map<string,number>();
   if(vector)for(const row of await sql`SELECT n.id,c.embedding FROM knowledge_nodes n JOIN knowledge_chunks c ON c.node_id=n.id AND c.active=true AND c.source_generation=n.generation AND c.source_revision=n.source_revision AND c.embedded_revision=n.source_revision AND c.embedding_model='text-embedding-3-small' AND c.embedding_dimension=1536 WHERE n.id IN ${sql(ids)} AND n.active=true AND n.embedded_revision=n.source_revision`){const id=String(row.id),distance=row.embedding instanceof Uint8Array?cosineDistance(row.embedding,vector):Infinity;nearest.set(id,Math.min(nearest.get(id)??Infinity,distance));}
   const semantic=vector?rankRows([...nearest].map(([id,order])=>({id,order}))):[];
   return {keyword,semantic};
  });
  const scores=new Map<string,number>();for(const row of ranks.keyword)scores.set(String(row.id),1/(60+Number(row.rank)));for(const row of ranks.semantic)scores.set(String(row.id),(scores.get(String(row.id))??0)+1/(60+Number(row.rank)));
  principal=await this.principal(principal);const fresh=new Map((await this.visibleNodes(principal)).map(node=>[node.id,node]));const ordered=[...scores].sort(([a,x],[b,y])=>y-x||a.localeCompare(b));const results:unknown[]=[];
  for(const [id,score]of ordered){const node=fresh.get(id);if(!node||node.source_revision!==nodes.find(item=>item.id===id)?.source_revision)continue;const refs=await this.sourceRefs(node.source_refs,principal);const chars=Array.from(node.body);const at=node.body.toLowerCase().indexOf(value.query.toLowerCase());const start=at<0?0:Math.max(0,Array.from(node.body.slice(0,at)).length-100);results.push({id:node.record_id,path:node.path,revision:node.source_revision,title:node.title,snippet:chars.slice(start,start+500).join(''),score,...refs,ontology_state:await this.ontologyState(node),index_state:this.indexState(node)});if(results.length===value.limit)break;}
  principal=await this.principal(principal);const outputNodes=await this.visibleNodes(principal);return {results:results.filter(item=>{const row=item as {id:string;revision:string};return outputNodes.some(node=>node.record_id===row.id&&node.source_revision===row.revision);}),...(degraded?{degraded:'keyword_only'}:{})};
 }
 async neighbors(input:unknown,principal:Principal){
  const value=KnowledgeNeighbors.parse(input);principal=await this.principal(principal);await this.ready();const start=await this.selectNode(value.id,principal),nodes=await this.graphNodes(principal),ids=nodes.map(node=>node.id);if(!ids.includes(start.id))throw new AppError('revision_conflict','Knowledge node is not a current verified parsed head',409);
  const accessibleRecords=[...this.accessibleHeadPaths(await this.visibleNodes(principal,true),nodes)];
  // visited is a ','-delimited uuid path (SQLite has no arrays).
  const rows=await this.db.tx(async sql=>sql`WITH RECURSIVE visible_edges AS MATERIALIZED (
    SELECT e.* FROM knowledge_edges e JOIN knowledge_nodes a ON a.id=e.assertion_node_id JOIN knowledge_nodes s ON s.id=e.source_node_id JOIN knowledge_nodes t ON t.id=e.target_node_id
    WHERE e.vault_id=${this.vaultId} AND e.active=true AND a.id IN ${sql(ids)} AND s.id IN ${sql(ids)} AND t.id IN ${sql(ids)} AND e.claimed_source_id IN ${sql(accessibleRecords)} AND e.claimed_target_id IN ${sql(accessibleRecords)} AND a.active=true AND s.active=true AND t.active=true AND a.parsed_revision=a.source_revision AND s.parsed_revision=s.source_revision AND t.parsed_revision=t.source_revision AND e.assertion_generation=a.generation AND e.assertion_revision=a.source_revision AND e.assertion_path=a.path AND (${value.relation??null} IS NULL OR e.relation=${value.relation??null})
   ),walk(node_id,depth,visited) AS (
    SELECT ${start.id},0,','||${start.id}||','
    UNION ALL SELECT CASE WHEN e.source_node_id=w.node_id THEN e.target_node_id ELSE e.source_node_id END,w.depth+1,w.visited||CASE WHEN e.source_node_id=w.node_id THEN e.target_node_id ELSE e.source_node_id END||','
    FROM walk w JOIN visible_edges e ON ((${value.direction} IN ('out','both') AND e.source_node_id=w.node_id) OR (${value.direction} IN ('in','both') AND e.target_node_id=w.node_id))
    WHERE w.depth<${value.depth} AND instr(w.visited,','||CASE WHEN e.source_node_id=w.node_id THEN e.target_node_id ELSE e.source_node_id END||',')=0
   ),reached AS (SELECT node_id,min(depth) AS depth FROM walk WHERE depth>0 GROUP BY node_id ORDER BY min(depth),node_id LIMIT ${value.limit})
   SELECT r.node_id,r.depth,coalesce((SELECT json_group_array(json_object('source_id',s.record_id,'target_id',t.record_id,'relation',e.relation,'kind',e.relation_kind,'assertion_id',a.record_id,'assertion_path',e.assertion_path,'assertion_revision',e.assertion_revision,'claimed_source_id',e.claimed_source_id,'claimed_target_id',e.claimed_target_id,'claimed_source_revision',e.claimed_source_revision,'claimed_target_revision',e.claimed_target_revision,'evidence',e.evidence)) FROM visible_edges e JOIN knowledge_nodes s ON s.id=e.source_node_id JOIN knowledge_nodes t ON t.id=e.target_node_id JOIN knowledge_nodes a ON a.id=e.assertion_node_id WHERE (e.source_node_id=r.node_id AND (e.target_node_id=${start.id} OR e.target_node_id IN(SELECT node_id FROM reached))) OR (e.target_node_id=r.node_id AND (e.source_node_id=${start.id} OR e.source_node_id IN(SELECT node_id FROM reached)))),'[]') AS edges FROM reached r ORDER BY r.depth,r.node_id`);
  principal=await this.principal(principal);const fresh=await this.graphNodes(principal),freshRecords=new Set(fresh.map(node=>node.record_id)),freshPaths=this.accessibleHeadPaths(await this.visibleNodes(principal,true),fresh);if(!fresh.some(node=>node.id===start.id&&node.source_revision===start.source_revision))return {id:start.record_id,results:[]};
  const Edge=z.object({source_id:z.string(),target_id:z.string(),relation:z.string(),kind:z.string(),assertion_id:z.string(),assertion_path:z.string(),assertion_revision:z.string(),claimed_source_id:z.string(),claimed_target_id:z.string(),claimed_source_revision:z.string().nullable(),claimed_target_revision:z.string().nullable(),evidence:z.string().nullable()});
  const results:unknown[]=[];for(const row of rows){const node=fresh.find(item=>item.id===row.node_id);if(!node)continue;const grouped=new Map<string,{source_id:string;target_id:string;relation:string;assertions:z.infer<typeof Edge>[]}>();for(const edge of z.array(Edge).parse(row.edges)){if(!freshRecords.has(edge.source_id)||!freshRecords.has(edge.target_id)||!freshPaths.has(edge.claimed_source_id)||!freshPaths.has(edge.claimed_target_id)||!fresh.some(assertion=>assertion.record_id===edge.assertion_id&&assertion.source_revision===edge.assertion_revision&&assertion.path===edge.assertion_path))continue;const key=canonical([edge.source_id,edge.relation,edge.target_id]),group=grouped.get(key)??{source_id:edge.source_id,target_id:edge.target_id,relation:edge.relation,assertions:[]};group.assertions.push(edge);grouped.set(key,group);}if(!grouped.size)continue;const refs=await this.sourceRefs(node.source_refs,principal);results.push({id:node.record_id,path:node.path,title:node.title,revision:node.source_revision,depth:Number(row.depth),edges:[...grouped.values()],...refs,index_state:this.indexState(node)});}
  principal=await this.principal(principal);const outputNodes=await this.graphNodes(principal);if(fresh.some(node=>!outputNodes.some(current=>current.id===node.id&&current.source_revision===node.source_revision)))return {id:start.record_id,results:[]};return {id:start.record_id,results};
 }
 async reindex(principal:Principal){this.owner(principal);await this.barrier.catch(()=>{});this.barrier=this.exclusive(()=>this.initialize(true));await this.barrier;return this.indexStatus(principal);}
 async indexStatus(principal:Principal){this.owner(principal);const [vault]=await this.db.sql`SELECT id,state,managed_writes_enabled,reconciliation_generation,reconciliation_completed_at,last_error FROM knowledge_vaults WHERE id=${this.vaultId}`;const counts=await this.db.sql`SELECT index_state,count(*)::integer AS count FROM knowledge_nodes WHERE vault_id=${this.vaultId} AND present=true GROUP BY index_state`;const [diagnostics]=await this.db.sql`SELECT count(*)::integer AS count FROM knowledge_diagnostics WHERE vault_id=${this.vaultId} AND resolved_at IS NULL`;return {vault,counts,diagnostics:Number(diagnostics?.count??0),embedding_configured:Boolean(await this.embeddingKey())};}
 async diagnostics(input:unknown,principal:Principal){this.owner(principal);const value=z.object({cursor:z.string().regex(/^\d+$/).optional(),limit:z.coerce.number().int().min(1).max(100).default(30)}).strict().parse(input);const rows=await this.db.sql`SELECT * FROM knowledge_diagnostics WHERE vault_id=${this.vaultId} AND resolved_at IS NULL AND id>${value.cursor??'0'}::bigint ORDER BY id LIMIT ${value.limit+1}`;return {items:rows.slice(0,value.limit),next_cursor:rows.length>value.limit?String(rows[value.limit-1]!.id):undefined};}
 async dictionary(kind:'type'|'relation',principal:Principal){this.owner(principal);const rows=await this.db.sql`SELECT kind,name,version,label,description,created_at FROM knowledge_dictionary d WHERE kind=${kind} AND version=(SELECT max(version) FROM knowledge_dictionary WHERE kind=d.kind AND name=d.name) ORDER BY name`;return {items:rows};}
 async publishDictionary(kind:'type'|'relation',input:unknown,principal:Principal){this.owner(principal);const value=DictionaryInput.parse(input);return this.db.tx(async sql=>{await sql`SELECT pg_advisory_xact_lock(43100701)`;const [row]=await sql`INSERT INTO knowledge_dictionary(kind,name,version,label,description,created_by) VALUES(${kind},${value.name},(SELECT coalesce(max(version),0)+1 FROM knowledge_dictionary WHERE kind=${kind} AND name=${value.name}),${value.label},${value.description},${principal.id}) RETURNING kind,name,version,label,description`;return row;});}
 // Main-managed memory: selective links, sub-agent proposals and derived wiki views (index, log, lint).
 private grantView(row:Record<string,unknown>){return KnowledgeGrantView.parse({id:String(row.id),agent_id:String(row.grantee_agent_id),agent_name:row.agent_name==null?null:String(row.agent_name),record_id:row.record_id==null?null:String(row.record_id),path_prefix:row.path_prefix==null?null:String(row.path_prefix),permissions:row.permissions,grantor:String(row.grantor),created_at:iso(row.created_at),expires_at:iso(row.expires_at),revoked_at:row.revoked_at==null?null:iso(row.revoked_at),revoked_by:row.revoked_by==null?null:String(row.revoked_by),state:row.revoked_at!=null?'revoked':row.expired?'expired':'active'});}
 private proposalReceipt(row:Record<string,unknown>){return {proposal_id:String(row.id),state:String(row.state),kind:String(row.kind),created_at:iso(row.created_at),...(row.decided_at?{decided_at:iso(row.decided_at)}:{}),...(row.decision_reason?{decision_reason:String(row.decision_reason)}:{})};}
 private proposalView(row:Record<string,unknown>){return {id:String(row.id),agent_id:String(row.proposer_agent_id),agent_name:row.agent_name==null?null:String(row.agent_name),kind:String(row.kind),target_record_id:row.target_record_id==null?null:String(row.target_record_id),expected_revision:row.expected_revision==null?null:String(row.expected_revision),replacement:row.replacement,state:String(row.state),attempt:Number(row.attempt),operation_id:row.operation_id==null?null:String(row.operation_id),decided_by:row.decided_by==null?null:String(row.decided_by),decided_at:row.decided_at?iso(row.decided_at):null,decision_reason:row.decision_reason==null?null:String(row.decision_reason),error:row.error??null,created_at:iso(row.created_at)};}
 async grant(input:unknown,principal:Principal){
  const value=KnowledgeGrantInput.parse(input);this.main(principal);principal=await this.principal(principal,true);await this.ready();
  const expires=Date.parse(value.expires_at);if(expires<=Date.now()+60_000||expires>Date.now()+30*86_400_000)throw new AppError('invalid_input','Memory link expiry must be between one minute and 30 days from now');
  const [agent]=await this.db.sql`SELECT id,name,lifecycle FROM agents WHERE id=${value.agent_id}`;if(!agent)throw new AppError('not_found','Sub-agent not found',404);
  if(agent.lifecycle!=='active')throw new AppError('revision_conflict','Memory can only be linked to an active sub-agent',409);
  // Main links only what it can itself read; an empty prefix (whole vault) is never linkable.
  const recordId=value.record_id===undefined?null:(await this.selectNode(value.record_id,principal,false)).record_id,pathPrefix=value.path_prefix===undefined?null:normalizeVaultPath(value.path_prefix.replace(/\/+$/,''))+'/';
  const row=await this.db.tx(async sql=>{
   const [created]=await sql`INSERT INTO knowledge_grants(vault_id,grantor,grantee_agent_id,record_id,path_prefix,permissions,expires_at) VALUES(${this.vaultId},${actorId(principal)},${value.agent_id},${recordId},${pathPrefix},${value.permissions},${new Date(expires)}) RETURNING *`;
   await appendEvent(sql,{agentId:value.agent_id,type:'knowledge.grant_created',payload:{grant_id:String(created!.id),grantor:actorId(principal),record_id:recordId,path_prefix:pathPrefix,permissions:value.permissions,expires_at:new Date(expires).toISOString()}});
   return created!;
  });
  return this.grantView({...row,agent_name:agent.name,expired:false});
 }
 async revokeGrant(id:string,principal:Principal){
  this.main(principal);principal=await this.principal(principal,true);const grantId=z.uuid().parse(id);
  return this.db.tx(async sql=>{
   const [row]=await sql`SELECT g.*,a.name AS agent_name,(g.expires_at<=now()) AS expired FROM knowledge_grants g LEFT JOIN agents a ON a.id=g.grantee_agent_id WHERE g.id=${grantId} AND g.vault_id=${this.vaultId} FOR UPDATE OF g`;
   if(!row)throw new AppError('not_found','Memory link not found',404);if(row.revoked_at)return this.grantView(row);
   // Committed revocation is authoritative for every later grant resolution, including output-time rechecks of in-flight reads.
   const [updated]=await sql`UPDATE knowledge_grants SET revoked_at=now(),revoked_by=${actorId(principal)} WHERE id=${grantId} RETURNING revoked_at,revoked_by`;
   await appendEvent(sql,{agentId:String(row.grantee_agent_id),type:'knowledge.grant_revoked',payload:{grant_id:grantId,revoked_by:actorId(principal)}});
   return this.grantView({...row,...updated});
  });
 }
 async grants(input:unknown,principal:Principal){
  const value=GrantQuery.parse(input);this.main(principal);await this.principal(principal);
  const rows=await this.db.sql`SELECT g.*,a.name AS agent_name,(g.expires_at<=now()) AS expired FROM knowledge_grants g LEFT JOIN agents a ON a.id=g.grantee_agent_id WHERE g.vault_id=${this.vaultId} AND (${value.agent_id??null}::uuid IS NULL OR g.grantee_agent_id=${value.agent_id??null}::uuid) AND (${value.state==='all'} OR (g.revoked_at IS NULL AND g.expires_at>now())) ORDER BY g.created_at DESC,g.id LIMIT 501`;
  return KnowledgeGrantList.parse({items:rows.slice(0,500).map(row=>this.grantView(row)),limit:500,capped:rows.length>500});
 }
 private async propose(replacement:Replacement,key:string,request:unknown,principal:Principal,predecessor?:{id:string;revision:string}){
  const agentId=z.uuid().safeParse(principal.agentId);if(!agentId.success)throw new AppError('forbidden','Memory proposals require a linked AgentOS sub-agent',403);
  const payloadHash=hash(canonical(request)),[existing]=await this.db.sql`SELECT * FROM knowledge_proposals WHERE proposer=${principal.id} AND idempotency_key=${key}`;
  if(existing){if(existing.payload_hash!==payloadHash)throw new AppError('idempotency_conflict','Idempotency key already represents a different proposal',409);return this.proposalReceipt(existing);}
  if(replacement.ontology||(replacement.kind==='knowledge'&&replacement.ontology_vocabulary))throw new AppError('forbidden','Ontology publication requires owner review',403);
  const grants=await this.grantRows(this.db.sql,agentId.data,'propose');if(!grants.length)throw new AppError('forbidden','No active memory link permits proposals from this sub-agent',403);
  let grant=grants[0]!;
  if(predecessor){
   const old=await this.publicationPredecessor(predecessor.id,principal);if(old.kind!==replacement.kind)throw new AppError('invalid_input','Revision must retain record kind');
   if(old.source_revision!==predecessor.revision)throw new AppError('revision_conflict','Proposed revision is not based on the current page revision',409);
   const covering=grants.find(item=>covers(item.path,old.path));if(!covering)throw new AppError('forbidden','A proposal link must cover the revised page',403);grant=covering;
  }
  if(replacement.kind==='knowledge'){const [type]=await this.db.sql`SELECT name FROM knowledge_dictionary WHERE kind='type' AND name=${replacement.type}`;if(!type)throw new AppError('invalid_input','Unknown knowledge type');}
  else if(!predecessor){const [relation]=await this.db.sql`SELECT name FROM knowledge_dictionary WHERE kind='relation' AND name=${replacement.relation}`;if(!relation)throw new AppError('invalid_input','Unknown relation type');await this.publicationPredecessor(replacement.source_id,principal,true);await this.publicationPredecessor(replacement.target_id,principal,true);}
  await this.validateReferences(replacement.source_refs??[],principal);
  const kind=predecessor?'revise':replacement.kind==='knowledge'?'record':'link';
  return this.db.tx(async sql=>{
   // Lock the link so a concurrent revocation either precedes this proposal or follows its commit.
   const [active]=await sql`SELECT id FROM knowledge_grants WHERE id=${grant.id} AND revoked_at IS NULL AND expires_at>now() FOR SHARE`;if(!active)throw new AppError('forbidden','Memory link was revoked or expired',403);
   const [row]=await sql`INSERT INTO knowledge_proposals(vault_id,proposer,proposer_agent_id,grant_id,idempotency_key,payload_hash,kind,target_record_id,expected_revision,replacement,source_session_id,source_run_id) VALUES(${this.vaultId},${principal.id},${agentId.data},${grant.id},${key},${payloadHash},${kind},${predecessor?.id??null},${predecessor?.revision??null},${sql.json(json(replacement))},${principal.delegated?null:principal.sessionId??null},${principal.delegated?null:principal.runId??null}) ON CONFLICT(proposer,idempotency_key) DO NOTHING RETURNING *`;
   if(!row){const [prior]=await sql`SELECT * FROM knowledge_proposals WHERE proposer=${principal.id} AND idempotency_key=${key}`;if(prior!.payload_hash!==payloadHash)throw new AppError('idempotency_conflict','Idempotency key already represents a different proposal',409);return this.proposalReceipt(prior!);}
   await appendEvent(sql,{agentId:agentId.data,type:'knowledge.proposal_created',payload:{proposal_id:String(row.id),kind,grant_id:grant.id}});
   return this.proposalReceipt(row);
  });
 }
 async proposals(input:unknown,principal:Principal){
  const value=ProposalQuery.parse(input);this.main(principal);await this.principal(principal);
  const rows=await this.db.sql`SELECT p.*,a.name AS agent_name FROM knowledge_proposals p LEFT JOIN agents a ON a.id=p.proposer_agent_id WHERE p.vault_id=${this.vaultId} AND (${value.state??null}::text IS NULL OR p.state=${value.state??null}::text) ORDER BY p.created_at DESC,p.id LIMIT ${value.limit}`;
  // Proposal text is sub-agent output: untrusted data for Main to review, never instructions.
  return {items:rows.map(row=>this.proposalView(row))};
 }
 async promote(input:unknown,principal:Principal){
  const value=PromoteInput.parse(input);this.main(principal);principal=await this.principal(principal,true);await this.ready();
  const claimed=await this.db.tx(async sql=>{
   const [row]=await sql`SELECT * FROM knowledge_proposals WHERE id=${value.proposal_id} AND vault_id=${this.vaultId} FOR UPDATE`;if(!row)throw new AppError('not_found','Memory proposal not found',404);
   if(row.state==='promoted'||row.state==='rejected')throw new AppError('revision_conflict','Memory proposal was already decided',409,false,{state:row.state});
   const stored=KnowledgeReplacement.parse(row.replacement);if(stored.kind!=='knowledge'&&(value.title!==undefined||value.body!==undefined))throw new AppError('invalid_input','Only page proposals accept a merged title or body');
   if(row.state==='pending')await sql`UPDATE knowledge_proposals SET state='promoting',error=NULL,updated_at=now() WHERE id=${row.id}`;
   return {row,stored};
  });
  const {row,stored}=claimed,refs=stored.source_refs??[];
  // Provenance: the promoted page cites the proposing run in addition to the proposal's own sources.
  const sources=row.source_run_id&&!refs.some(ref=>ref.kind==='run'&&ref.run_id===row.source_run_id)?[...refs,{kind:'run' as const,run_id:String(row.source_run_id)}]:refs;
  const replacement=KnowledgeReplacement.parse(stored.kind==='knowledge'?{...stored,...(value.title===undefined?{}:{title:value.title}),...(value.body===undefined?{}:{body:value.body}),source_refs:sources}:{...stored,source_refs:sources});
  const key='proposal:'+row.id+':'+row.attempt,predecessor=row.kind==='revise'?{id:String(row.target_record_id),revision:String(row.expected_revision)}:undefined;
  const result=await this.commit(replacement,key,{proposal_id:row.id,attempt:row.attempt,replacement},principal,predecessor).catch(async(error:unknown)=>{
   const [reserved]=await this.db.sql`SELECT id FROM knowledge_operations WHERE principal_id=${principal.id} AND idempotency_key=${key}`;
   await this.db.sql`UPDATE knowledge_proposals SET state=${reserved?'promoting':'pending'},operation_id=${reserved?.id??null},error=${this.db.sql.json(json({code:error instanceof AppError?error.code:'internal_error',message:error instanceof Error?error.message:String(error)}))},updated_at=now() WHERE id=${row.id} AND state='promoting'`;
   throw error;
  });
  // Only a recorded publication decides the proposal; a definite failure reopens it under a fresh attempt key.
  const state=result.publish_state==='recorded'?'promoted':result.publish_state==='failed'?'pending':'promoting';
  const updated=await this.db.tx(async sql=>{
   const [changed]=await sql`UPDATE knowledge_proposals SET state=${state},attempt=attempt+${state==='pending'?1:0},operation_id=${state==='pending'?null:result.operation_id},decided_by=${state==='promoted'?actorId(principal):null},decided_at=CASE WHEN ${state==='promoted'} THEN now() ELSE NULL END,error=${state==='pending'?sql.json(json(result.error??{code:'publication_failed'})):null},updated_at=now() WHERE id=${row.id} AND state='promoting' RETURNING *`;
   if(changed&&state==='promoted')await appendEvent(sql,{agentId:String(row.proposer_agent_id),type:'knowledge.proposal_promoted',payload:{proposal_id:String(row.id),operation_id:result.operation_id,record_id:result.record_id,promoted_by:actorId(principal)}});
   return changed??(await sql`SELECT * FROM knowledge_proposals WHERE id=${row.id}`)[0]!;
  });
  return {proposal:this.proposalView(updated),operation:result};
 }
 async reject(input:unknown,principal:Principal){
  const value=RejectInput.parse(input);this.main(principal);principal=await this.principal(principal,true);
  return this.db.tx(async sql=>{
   const [row]=await sql`UPDATE knowledge_proposals SET state='rejected',decided_by=${actorId(principal)},decided_at=now(),decision_reason=${value.reason??null},updated_at=now() WHERE id=${value.proposal_id} AND vault_id=${this.vaultId} AND state='pending' RETURNING *`;
   if(!row){const [current]=await sql`SELECT state FROM knowledge_proposals WHERE id=${value.proposal_id} AND vault_id=${this.vaultId}`;if(!current)throw new AppError('not_found','Memory proposal not found',404);throw new AppError('revision_conflict','Only a pending memory proposal can be rejected',409,false,{state:current.state});}
   await appendEvent(sql,{agentId:String(row.proposer_agent_id),type:'knowledge.proposal_rejected',payload:{proposal_id:String(row.id),rejected_by:actorId(principal)}});
   return this.proposalView(row);
  });
 }
 private async linkCounts(nodes:KnowledgeNode[]):Promise<Map<string,{in:number;out:number}>>{
  const pages=new Set(nodes.filter(node=>node.kind!=='relation').map(node=>node.id)),ids=nodes.map(node=>node.id),counts=new Map<string,{in:number;out:number}>();if(!ids.length)return counts;
  const rows=await this.db.sql`SELECT source_node_id,target_node_id FROM knowledge_edges WHERE vault_id=${this.vaultId} AND active=true AND source_node_id IN ${this.db.sql(ids)} AND target_node_id IN ${this.db.sql(ids)} AND assertion_node_id IN ${this.db.sql(ids)}`;
  // Page-to-page links only: a relation note's own [[endpoint]] rendering is not a second link.
  for(const row of rows){const from=String(row.source_node_id),to=String(row.target_node_id);if(from===to||!pages.has(from)||!pages.has(to))continue;counts.set(from,{in:counts.get(from)?.in??0,out:(counts.get(from)?.out??0)+1});counts.set(to,{in:(counts.get(to)?.in??0)+1,out:counts.get(to)?.out??0});}
  return counts;
 }
 /** Derived catalog of current pages; served as a view because a mutable index.md cannot use no-replace publication. */
 async wikiIndex(principal:Principal){
  this.main(principal);principal=await this.principal(principal);await this.ready();
  const [vault]=await this.db.sql`SELECT reconciliation_generation FROM knowledge_vaults WHERE id=${this.vaultId}`;
  const nodes=await this.visibleNodes(principal),pages=nodes.filter(node=>node.kind!=='relation').sort((a,b)=>a.title.localeCompare(b.title)||a.path.localeCompare(b.path)),links=await this.linkCounts(nodes),categories=new Map<string,WikiIndexPage[]>();
  for(const node of pages.slice(0,2000)){const category=node.kind==='external'?'external':node.type,list=categories.get(category)??[],updated=node.properties.aos_created_at;list.push({id:node.record_id,path:node.path,title:node.title,category,summary:summaryOf(node.title,node.body),updated_at:typeof updated==='string'?updated:null,links_out:links.get(node.id)?.out??0,links_in:links.get(node.id)?.in??0});categories.set(category,list);}
  return WikiIndex.parse({format:'derived',materialized:false,generated_at:new Date().toISOString(),reconciliation_generation:Number(vault?.reconciliation_generation??0),categories:[...categories].sort(([a],[b])=>a.localeCompare(b)).map(([category,items])=>({category,count:items.length,pages:items})),page_count:pages.length,relation_count:nodes.length-pages.length,limit:2000,capped:pages.length>2000});
 }
 /** Chronological journal: publications, proposals and their decisions, link grants and revocations. */
 async wikiLog(input:unknown,principal:Principal){
  const value=LogInput.parse(input);this.main(principal);principal=await this.principal(principal);await this.ready();
  let cursor:z.infer<typeof LogCursor>|undefined;if(value.before){try{cursor=LogCursor.parse(JSON.parse(Buffer.from(value.before,'base64url').toString('utf8')));}catch{throw new AppError('invalid_input','Invalid memory log cursor');}}
  if(cursor&&Number.isNaN(Date.parse(cursor.at)))throw new AppError('invalid_input','Invalid memory log cursor');
  // Timestamps are stored as ISO-8601 millisecond text; log_at keeps the former six-digit fraction so cursors stay comparable.
  const at=cursor?new Date(cursor.at):null,limit=value.limit*2+10,entries:WikiLogEntry[]=[],subject=(raw:unknown)=>{const parsed=KnowledgeReplacement.safeParse(raw);return parsed.success?parsed.data.kind==='knowledge'?parsed.data.title:parsed.data.relation:'';};
  const operations=await this.db.sql`SELECT *,strftime('%Y-%m-%dT%H:%M:%f000Z',created_at) AS log_at FROM knowledge_operations WHERE vault_id=${this.vaultId} AND (${at} IS NULL OR created_at<=${at}) ORDER BY created_at DESC LIMIT ${limit}`;
  for(const row of operations){
   const operation=OperationSchema.parse(row),authority=operation.payload.authority;
   // Delegated Main never sees journal entries for owner-private ontology evidence.
   if(principal.delegated){try{const parsed=parseSource(operation.path,Buffer.from(operation.payload.raw),this.vaultId);if(!await ontologyReadable(this.db.sql,{vault_id:this.vaultId,record_id:parsed.recordId,path:parsed.path,source_revision:parsed.revision,properties:parsed.properties,source_refs:parsed.sourceRefs,title:parsed.title,body:parsed.body},principal,this.options.ontologySourceCurrent))continue;}catch{continue;}}
   entries.push({key:'operation:'+operation.id,at:String(row.log_at),kind:'publication',actor:authority.kind==='owner'?authority.delegated?'main':'owner':authority.kind==='agent'?'subagent':authority.kind==='oauth'?'external':'unknown',agent_id:authority.agentId??null,agent_name:null,subject:subject(operation.payload.replacement),record_id:operation.record_id,path:operation.path,state:operation.publish_state});
  }
  const proposals=await this.db.sql`SELECT p.id,p.proposer_agent_id,a.name AS agent_name,p.replacement,p.target_record_id,p.state,strftime('%Y-%m-%dT%H:%M:%f000Z',p.created_at) AS log_at FROM knowledge_proposals p LEFT JOIN agents a ON a.id=p.proposer_agent_id WHERE p.vault_id=${this.vaultId} AND (${at} IS NULL OR p.created_at<=${at}) ORDER BY p.created_at DESC LIMIT ${limit}`;
  for(const row of proposals)entries.push({key:'proposal:'+row.id,at:String(row.log_at),kind:'proposal',actor:'subagent',agent_id:String(row.proposer_agent_id),agent_name:row.agent_name==null?null:String(row.agent_name),subject:subject(row.replacement),record_id:row.target_record_id==null?null:String(row.target_record_id),path:null,state:String(row.state)});
  const decisions=await this.db.sql`SELECT p.id,p.proposer_agent_id,a.name AS agent_name,p.replacement,p.state,p.decided_by,strftime('%Y-%m-%dT%H:%M:%f000Z',p.decided_at) AS log_at FROM knowledge_proposals p LEFT JOIN agents a ON a.id=p.proposer_agent_id WHERE p.vault_id=${this.vaultId} AND p.decided_at IS NOT NULL AND (${at} IS NULL OR p.decided_at<=${at}) ORDER BY p.decided_at DESC LIMIT ${limit}`;
  for(const row of decisions)entries.push({key:'decision:'+row.id,at:String(row.log_at),kind:row.state==='promoted'?'promotion':'rejection',actor:actorKind(String(row.decided_by)),agent_id:String(row.proposer_agent_id),agent_name:row.agent_name==null?null:String(row.agent_name),subject:subject(row.replacement),record_id:null,path:null,state:String(row.state)});
  const granted=await this.db.sql`SELECT g.*,a.name AS agent_name,strftime('%Y-%m-%dT%H:%M:%f000Z',g.created_at) AS log_at FROM knowledge_grants g LEFT JOIN agents a ON a.id=g.grantee_agent_id WHERE g.vault_id=${this.vaultId} AND (${at} IS NULL OR g.created_at<=${at}) ORDER BY g.created_at DESC LIMIT ${limit}`;
  const revoked=await this.db.sql`SELECT g.*,a.name AS agent_name,strftime('%Y-%m-%dT%H:%M:%f000Z',g.revoked_at) AS log_at FROM knowledge_grants g LEFT JOIN agents a ON a.id=g.grantee_agent_id WHERE g.vault_id=${this.vaultId} AND g.revoked_at IS NOT NULL AND (${at} IS NULL OR g.revoked_at<=${at}) ORDER BY g.revoked_at DESC LIMIT ${limit}`;
  for(const [kind,rows]of [['grant',granted],['revocation',revoked]] as const)for(const row of rows)entries.push({key:kind+':'+row.id,at:String(row.log_at),kind,actor:actorKind(String(kind==='grant'?row.grantor:row.revoked_by)),agent_id:String(row.grantee_agent_id),agent_name:row.agent_name==null?null:String(row.agent_name),subject:String(row.record_id??row.path_prefix),record_id:row.record_id==null?null:String(row.record_id),path:row.path_prefix==null?null:String(row.path_prefix),state:z.array(z.string()).parse(row.permissions).join(',')});
  // Each source returned its newest rows beyond twice the page size, so the merged first page is complete and ordered.
  const ordered=entries.filter(entry=>!cursor||entry.at<cursor.at||entry.at===cursor.at&&entry.key<cursor.key).sort((a,b)=>b.at.localeCompare(a.at)||b.key.localeCompare(a.key)),items=ordered.slice(0,value.limit),last=items.at(-1);
  return WikiLog.parse({items,limit:value.limit,...(ordered.length>value.limit&&last?{next_before:Buffer.from(JSON.stringify({at:last.at,key:last.key})).toString('base64url')}:{})});
 }
 /** Deterministic wiki health checks (no model call): reconcile diagnostics plus orphan and stale page scans. */
 async lint(principal:Principal){
  this.main(principal);principal=await this.principal(principal);await this.ready();
  const [vault]=await this.db.sql`SELECT state,reconciliation_generation,reconciliation_completed_at FROM knowledge_vaults WHERE id=${this.vaultId}`;
  // Every Main (delegated) lint is audited whichever surface invoked it; the owner window stays quiet.
  if(principal.delegated)await appendEvent(this.db.sql,{type:'knowledge.lint_run',payload:{actor:actorId(principal)}});
  const nodes=await this.visibleNodes(principal),links=await this.linkCounts(nodes),items:WikiLintItem[]=[],readable=new Set<string>();
  // Health checks must show broken pages (e.g. a relation whose endpoint vanished) that ordinary reads hide; only the ontology ACL still applies.
  if(principal.delegated){const present=(await this.db.sql`SELECT * FROM knowledge_nodes WHERE vault_id=${this.vaultId} AND present=true`).map(row=>NodeSchema.parse(row)),restrictions=await loadOntologyRestrictions(this.db.sql,this.vaultId,present);for(const node of present)if(await ontologyReadable(this.db.sql,node,principal,this.options.ontologySourceCurrent,restrictions.get(node.path)))readable.add(node.path);}
  const rows=await this.db.sql`SELECT code,path,record_id,details FROM knowledge_diagnostics WHERE vault_id=${this.vaultId} AND resolved_at IS NULL AND code IN ${this.db.sql(Object.keys(lintCategories))} ORDER BY id LIMIT 5001`;
  for(const row of rows.slice(0,5000)){
   // Delegated Main sees diagnostics only for pages it can read; owner-private ontology stays hidden.
   if(principal.delegated&&(row.path==null||!readable.has(String(row.path))))continue;
   const details=z.record(z.string(),z.unknown()).catch({}).parse(row.details),code=String(row.code);
   const detail=typeof details.link==='string'?details.link:code==='unresolved_relation'?String(details.source)+' -> '+String(details.target):Array.isArray(details.candidates)?details.candidates.map(String).join(', '):typeof details.message==='string'?details.message:typeof details.published_revision==='string'?'published '+details.published_revision+' / actual '+String(details.actual_revision):typeof details.reason==='string'?details.reason:null;
   items.push({category:lintCategories[code]!,code,path:row.path==null?null:String(row.path),record_id:row.record_id==null?null:String(row.record_id),detail});
  }
  let unknownAge=0;const now=Date.now();
  for(const node of nodes){
   if(node.kind==='relation')continue;
   if(!links.get(node.id))items.push({category:'orphan_page',code:'orphan_page',path:node.path,record_id:node.record_id,detail:null});
   const stamp=node.properties.aos_created_at,created=typeof stamp==='string'?Date.parse(stamp):Number.NaN;
   if(Number.isNaN(created))unknownAge++;else if(now-created>staleAfterDays*86_400_000)items.push({category:'stale_page',code:'stale_page',path:node.path,record_id:node.record_id,detail:String(stamp)});
  }
  return WikiLint.parse({generated_at:new Date().toISOString(),vault_state:String(vault?.state??'unavailable'),reconciliation_generation:Number(vault?.reconciliation_generation??0),reconciliation_completed_at:vault?.reconciliation_completed_at?iso(vault.reconciliation_completed_at):null,counts:Object.fromEntries(WikiLintCategory.options.map(category=>[category,items.filter(item=>item.category===category).length])),items:items.slice(0,1000),limit:1000,capped:rows.length>5000||items.length>1000,stale_after_days:staleAfterDays,stale_unknown_count:unknownAge});
 }
 /** Owner-only memory window projection; never includes per-agent private scratch. */
 async ownerWiki(principal:Principal){
  this.owner(principal);
  const index=await this.wikiIndex(principal),lint=await this.lint(principal),links=await this.grants({},principal);
  const [proposals]=await this.db.sql`SELECT count(*) FILTER (WHERE state='pending')::integer AS pending,count(*) FILTER (WHERE state='promoting')::integer AS promoting FROM knowledge_proposals WHERE vault_id=${this.vaultId}`;
  return OwnerWikiOverview.parse({index,lint,links,proposals:{pending:Number(proposals?.pending??0),promoting:Number(proposals?.promoting??0)}});
 }
}
