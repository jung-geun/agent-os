import {createHash} from 'node:crypto';
import {AppError,KnowledgeLink,KnowledgeRecord,KnowledgeRevise,KnowledgeSearch,KnowledgeNeighbors,MemoryAdd,MemoryDelete,MemorySearch,MemoryUpdate,type Principal} from '@agent-os/contracts';
import {requirePermission} from '@agent-os/contracts/security';
import {z} from 'zod';
import {agentProject,memoryId,noteSlug,stripFrontmatter,type AgentVault} from './native-memory.ts';
import {wikiLinks} from './agent-vault-service.ts';
import {latestReplacement,type AgentVaultGraphIndex} from './agent-vault-graph.ts';
import {rankRecall} from './agent-vault-recall.ts';

type Row=Record<string,unknown>;
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
/** A record id of the old knowledge store (uuid or weak:<sha256>); those stay with the old store. */
const legacyId=(value:unknown)=>typeof value==='string'&&(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)||/^weak:/i.test(value));
const isVaultRef=(value:unknown)=>typeof value==='string'&&(memoryId(value)!==null||/^[^\0\\]+\.md$/i.test(value.trim()));
/** A uuid-shaped id derived from a value: the same request always gets the same operation id. */
const operationId=(value:string)=>{const hex=sha(value);return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);};
const firstLine=(text:string)=>{const line=text.split('\n').map(item=>item.replace(/^#+\s*/,'').trim()).find(Boolean)??'메모';return line.length>120?line.slice(0,119)+'…':line;};
const docTypes=new Set(['concept','spec','decision','report','project','reference']);
const permissions:Record<string,string>={memory_add:'memory:add',memory_search:'memory:search',memory_update:'memory:update',memory_delete:'memory:delete',
 knowledge_record:'knowledge:write',knowledge_revise:'knowledge:write',knowledge_link:'knowledge:write',knowledge_search:'knowledge:read',knowledge_fetch:'knowledge:read',knowledge_neighbors:'knowledge:read',knowledge_operation:'knowledge:read'};
const immutable=()=>new AppError('invalid_input','Agent Vault memories are immutable records: keep a new memory (memory_add) that supersedes it and say which memory:<id> it replaces. The owner can ask for a review of the old one in the Agent Vault app.',422,false,{vault_error:'immutable'});

/**
 * The AgentOS library tools (memory_add/memory_search/memory_update/memory_delete) and the knowledge_* tools of sandboxed agents,
 * answered by Agent Vault when its bundle is installed. Names and input schemas stay exactly as they were; results keep the old
 * shapes with Agent Vault references (`memory:<id>` or a vault `.md` path) as ids. Ids of the old stores (uuids, Mem0 ids) keep
 * going to the old services, so nothing that was stored there becomes unreachable. Without the bundle `handles` is always false.
 */
export class AgentVaultTools {
 private readonly operations=new Map<string,unknown>();
 private refreshedAt=0;
 /** `graph` (the owner's cached vault graph, optional) ranks search results again and finds repeated memories. */
 constructor(private readonly vault:Pick<AgentVault,'tool'|'read'|'search'>|undefined,private readonly graph?:AgentVaultGraphIndex){}
 /** The graph as it is, never waiting for a build (one starts in the background at most every 10 min: a build counts as a read of every memory). */
 private index(){
  if(!this.graph)return undefined;
  if(!this.graph.cached||Date.now()-this.refreshedAt>600_000){this.refreshedAt=Date.now();void this.graph.index({maxWaitMs:0}).catch(()=>undefined);}
  return this.graph.cached;
 }
 /** Search with the graph's ranking (more candidates, near-identical results folded, the newest correction first). */
 private async search(query:string,limit:number,options:Parameters<AgentVault['search']>[2]={}){
  const vault=this.vault!,index=this.index();
  if(!index)return vault.search(query,limit,options);
  return rankRecall(await vault.search(query,Math.min(20,Math.max(limit*2,limit+3)),options),index,{query,limit});
 }
 get available(){return this.vault!==undefined;}

 /** True when Agent Vault answers this call; false sends it to the old store. */
 handles(name:string,args:unknown):boolean{
  if(!this.vault||!(name in permissions))return false;
  const input=typeof args==='object'&&args!==null?args as Row:{};
  switch(name){
   case 'memory_add':case 'memory_search':case 'knowledge_search':case 'knowledge_record':return true;
   case 'memory_update':case 'memory_delete':return typeof input.memory_id==='string'&&memoryId(input.memory_id)!==null;
   case 'knowledge_fetch':case 'knowledge_neighbors':return !legacyId(input.id);
   case 'knowledge_revise':return !legacyId(input.record_id);
   case 'knowledge_link':return !legacyId(input.source_id);
   case 'knowledge_operation':return typeof input.operation_id==='string'&&this.operations.has(input.operation_id);
   default:return false;
  }
 }

 async invoke(name:string,args:unknown,principal:Principal):Promise<unknown>{
  const vault=this.vault;if(!vault)throw new AppError('memory_unavailable','Agent Vault is not installed',503);
  requirePermission(principal,permissions[name]??'forbidden');
  const actor=principal.kind==='agent'?'subagent':principal.delegated?'main':principal.kind;
  const provenance=[actor==='subagent'?'by-subagent':'by-'+actor,...principal.runId?['run-'+principal.runId.slice(0,8)]:[]];
  switch(name){
   case 'memory_add':{
    const input=MemoryAdd.parse(args);
    // The same text as an existing memory of the agent's project (apart from case, spacing and punctuation): nothing new to keep.
    const index=this.index(),near=index?this.graph!.related(index,{title:firstLine(input.text),content:input.text,project:agentProject},{limit:1}).near:null;
    if(near?.same){const result={results:[{id:near.ref,event:'NONE'}],store:'agent-vault',ref:near.ref,duplicate_of:near.ref};return this.remember(operationId(principal.id+'\n'+input.idempotency_key),{operation_id:operationId(principal.id+'\n'+input.idempotency_key),state:'recorded',result,error:null});}
    // The slug makes a retried call with the same key land on the same record (the skill keeps a slug once per day).
    const body=await vault.tool('remember',{scope:'project',project:agentProject,title:firstLine(input.text),content:input.text,tags:['agent-memory',...provenance],slug:'add-'+sha(principal.id+'\n'+input.idempotency_key).slice(0,24)});
    const ref=String(body.ref??''),result={results:[{id:ref,event:body.created===false?'NONE':'ADD'}],store:'agent-vault',ref};
    return this.remember(operationId(principal.id+'\n'+input.idempotency_key),{operation_id:operationId(principal.id+'\n'+input.idempotency_key),state:'recorded',result,error:null});
   }
   case 'memory_search':{
    const input=MemorySearch.parse(args);
    const notes=await this.search(input.query,input.limit);
    return {scope:'agent-vault',results:notes.map(note=>({memory_id:note.ref??'',text:note.title+'\n'+note.content,revision:sha(note.content),created_by:'agent-vault',kind:note.kind,date:note.date,source_refs:[]}))};
   }
   case 'memory_update':MemoryUpdate.parse(args);throw immutable();
   case 'memory_delete':MemoryDelete.parse(args);throw immutable();
   case 'knowledge_search':{
    const input=KnowledgeSearch.parse(args);
    const notes=await this.search(input.query,Math.min(input.limit,20),{mode:input.mode==='keyword'?'keyword':input.mode==='semantic'?'similar':undefined});
    return {store:'agent-vault',results:notes.map((note,index)=>({id:note.ref??'',path:note.ref??'',revision:sha(note.content),title:note.title,snippet:note.content.slice(0,500),score:1/(1+index),kind:note.kind,date:note.date,source_refs:[],redacted_source_count:0,index_state:{state:'ready'}}))};
   }
   case 'knowledge_fetch':{
    const input=z.object({id:z.string().min(1),follow_supersedes:z.boolean().optional()}).strict().parse(args);
    if(!isVaultRef(input.id))throw new AppError('invalid_input','Agent Vault ids are memory:<id> or a vault .md path (from knowledge_search).',422);
    const note=await vault.read(input.id,{maxChars:40_000});
    // A replaced memory names its newest replacement (lineage head), and follow_supersedes reads that one instead.
    const index=this.index(),newer=index?latestReplacement(index,note.ref):null;
    if(newer&&input.follow_supersedes===true&&newer.ref!==note.ref){
     const head=await vault.read(newer.ref,{maxChars:40_000});
     return {requested_id:input.id,id:head.ref,kind:'knowledge',title:head.title,body:head.content,path:head.ref,revision:head.sha256??sha(head.content),properties:{tags:head.tags,date:head.date,store:'agent-vault',...head.status?{status:head.status}:{}},lineage:{state:'ready',root_id:note.ref,head_id:head.ref},source_refs:[],redacted_source_count:0,index_state:{state:'ready'}};
    }
    return {requested_id:input.id,id:note.ref,kind:'knowledge',title:note.title,body:note.content,path:note.ref,revision:note.sha256??sha(note.content),properties:{tags:note.tags,date:note.date,store:'agent-vault',...note.status?{status:note.status}:{},...newer?{superseded_by:newer.ref}:{}},lineage:{state:'ready',root_id:note.ref,head_id:newer?.ref??note.ref},source_refs:[],redacted_source_count:0,index_state:{state:'ready'}};
   }
   case 'knowledge_record':{
    const input=KnowledgeRecord.parse(args);
    const key=sha(principal.id+'\n'+input.idempotency_key),sub=actor==='subagent';
    // A sub-agent's record is a report the owner and Main can review in the vault, never an accepted decision.
    const path='projects/'+agentProject+'/wiki/'+(sub?'proposals/':'')+noteSlug(input.title).replace(/-[0-9a-f]{6}$/,'')+'-'+key.slice(0,8)+'.md';
    const type=sub?'report':docTypes.has(input.type)?input.type:'concept';
    const content=/^#\s/.test(input.body)?input.body:'# '+input.title+'\n\n'+input.body;
    let revision:string;
    try{revision=String((await vault.tool('doc_write',{path,mode:'create',content,title:input.title,type,tags:['agent-knowledge',...provenance,...!docTypes.has(input.type)?[input.type.replaceAll('_','-')]:[]]})).sha256??'');}
    catch(error){
     // The same key again: the note from the first call is the result, if it says the same.
     if(!(error instanceof AppError&&error.code==='revision_conflict'))throw error;
     const existing=await vault.read(path,{maxChars:200_000});
     if(stripFrontmatter(existing.content).trim()!==content.trim())throw new AppError('idempotency_conflict','This idempotency key already recorded a different note',409);
     revision=existing.sha256??'';
    }
    return this.remember(operationId(key),{operation_id:operationId(key),record_id:path,revision,path,publish_state:'recorded',index_state:{state:'ready'},store:'agent-vault',...sub?{review:'subagent records are kept as reports under wiki/proposals/ for the owner and Main to review'}:{}});
   }
   case 'knowledge_revise':{
    const input=KnowledgeRevise.parse(args);
    if(memoryId(input.record_id)!==null)throw immutable();
    if(input.replacement.kind!=='knowledge')throw new AppError('invalid_input','Agent Vault keeps links as [[wikilinks]] inside notes; use knowledge_link to add one.',422);
    const content=/^#\s/.test(input.replacement.body)?input.replacement.body:'# '+input.replacement.title+'\n\n'+input.replacement.body;
    const key=sha(principal.id+'\n'+input.idempotency_key);
    let revision:string;
    try{revision=String((await vault.tool('doc_write',{path:input.record_id,mode:'replace',content,expectedHash:input.expected_revision})).sha256??'');}
    catch(error){
     if(!(error instanceof AppError&&error.code==='revision_conflict'))throw error;
     // A replayed revision finds the note already replaced with exactly this content.
     const current=await vault.read(input.record_id,{maxChars:200_000});
     if(stripFrontmatter(current.content).trim()!==content.trim())throw error;
     revision=current.sha256??'';
    }
    return this.remember(operationId(key),{operation_id:operationId(key),record_id:input.record_id,revision,path:input.record_id,publish_state:'recorded',index_state:{state:'ready'},store:'agent-vault'});
   }
   case 'knowledge_link':{
    const input=KnowledgeLink.parse(args);
    if(memoryId(input.source_id)!==null)throw immutable();
    if(!isVaultRef(input.source_id)||!isVaultRef(input.target_id))throw new AppError('invalid_input','Agent Vault links connect vault notes (.md paths) or memory:<id> references.',422);
    const target=memoryId(input.target_id)!==null?'memory:'+memoryId(input.target_id):'[['+input.target_id.trim().replace(/\.md$/i,'')+']]';
    const line='- '+input.relation+':: '+target+(input.evidence.trim()?' — '+input.evidence.trim().replace(/\s+/g,' ').slice(0,1000):'');
    const key=sha(principal.id+'\n'+input.idempotency_key);
    const current=await vault.read(input.source_id,{maxChars:200_000});
    let revision=current.sha256??'';
    // Appending twice would duplicate the line: a replay finds it already there.
    if(!current.content.includes(line))revision=String((await vault.tool('doc_write',{path:input.source_id,mode:'append',content:line})).sha256??'');
    return this.remember(operationId(key),{operation_id:operationId(key),record_id:input.source_id,revision,path:input.source_id,publish_state:'recorded',index_state:{state:'ready'},store:'agent-vault'});
   }
   case 'knowledge_neighbors':{
    const input=KnowledgeNeighbors.parse(args);
    if(!isVaultRef(input.id))throw new AppError('invalid_input','Agent Vault ids are memory:<id> or a vault .md path.',422);
    const note=await vault.read(input.id,{maxChars:40_000});
    const results=wikiLinks(note.content).slice(0,input.limit).map(target=>({id:memoryId(target)!==null?'memory:'+memoryId(target):target,path:target,title:target,revision:'',depth:1,edges:[{source_id:note.ref,target_id:target,relation:input.relation??'links_to',assertions:[]}]}));
    return {id:note.ref,results,store:'agent-vault',note:'Outgoing [[wikilinks]] and memory:<id> citations of the note; Agent Vault has no typed graph.'};
   }
   case 'knowledge_operation':{
    const input=z.object({operation_id:z.string()}).strict().parse(args);
    const found=this.operations.get(input.operation_id);
    if(!found)throw new AppError('not_found','Knowledge operation not found',404);
    return found;
   }
   default:throw new AppError('not_found','Unknown memory tool',404);
  }
 }
 private remember<T>(id:string,result:T):T{
  this.operations.set(id,result);
  if(this.operations.size>500)this.operations.delete(this.operations.keys().next().value!);
  return result;
 }
}
