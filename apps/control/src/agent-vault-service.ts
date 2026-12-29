import {reviewWorkJournal} from './work-journal.ts';
import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AppError,type Principal} from '@agent-os/contracts';
import {
 agentVaultUploadLimits,AgentVaultCreate,AgentVaultGraphQuery,AgentVaultImportApply,AgentVaultJournalQuery,AgentVaultLinksQuery,AgentVaultListQuery,AgentVaultReadQuery,AgentVaultReconsider,AgentVaultSearchQuery,AgentVaultUpdate,
 type AgentVaultCounts,type AgentVaultCreated,type AgentVaultGraph,type AgentVaultItem,type AgentVaultKind,type AgentVaultLink,type AgentVaultLinks,type AgentVaultNote,type AgentVaultPage,type AgentVaultSpace,type AgentVaultStatus,
} from '@agent-os/contracts/agent-vault';
import type {AuthService} from './auth.ts';
import {defaultHomeLabel} from './config.ts';
import {agentProject,memoryId,noteSlug,stripFrontmatter,stripKindLine,type AgentVault,type MemoryNote} from './native-memory.ts';
import {AgentVaultImporter,type LegacySources} from './agent-vault-import.ts';
import {AgentVaultHubQuery,type AgentVaultHub} from '@agent-os/contracts/agent-vault';
import {AgentVaultGraphIndex,latestReplacement} from './agent-vault-graph.ts';
import {AgentVaultLinker} from './agent-vault-linker.ts';
import {AgentVaultUploads} from './agent-vault-upload.ts';
import {requestHeaders} from './request-headers.ts';

type Row=Record<string,unknown>;
/** The parts of the Agent Vault MCP client this service uses (an `AgentVault`, or a stand-in in tests). */
export type VaultBackend=Pick<AgentVault,'tool'|'read'|'search'|'status'|'bundle'|'vaultPath'|'version'>;

const str=(value:unknown)=>typeof value==='string'?value:undefined;
const tagsOf=(value:unknown)=>Array.isArray(value)?value.filter((tag):tag is string=>typeof tag==='string'):[];
const excerpt=(text:string,max=280)=>{const plain=stripFrontmatter(text).replace(/\s+/g,' ').trim();return plain.length>max?plain.slice(0,max-1)+'…':plain;};
const kinds=new Set(['knowledge','log','worktree','handoff']);
const projectOfPath=(path:string)=>/^projects\/([^/]+)\//.exec(path)?.[1]??null;
const spaceOfPath=(path:string):AgentVaultSpace=>path.startsWith('projects/')?'project':path.startsWith('user/')?'user':'global';
const escapeRegex=(value:string)=>value.replace(/[.*+?^${}()|[\]\\/]/g,'\\$&');
/** `[[target]]`, `[[target|alias]]` and `[[target#heading]]` in a note: the targets, in order, once each. */
export function wikiLinks(text:string):string[]{
 const seen=new Set<string>();
 for(const match of text.matchAll(/\[\[([^\]\n|#]+)(?:[#|][^\]\n]*)?\]\]/g)){const target=match[1]!.trim();if(target)seen.add(target);}
 for(const match of text.matchAll(/(?<![\w:])memory:(\d{1,12})\b/g))seen.add('memory:'+match[1]);
 return [...seen];
}
/** How the owner may change a document through the skill's own rules (doc_write): generated views and journals never. */
export function editMode(path:string):'replace'|'append'|null{
 if(!path.endsWith('.md')||path.split('/').some(part=>part.startsWith('.')))return null;
 if(path.startsWith('user/'))return 'append';
 if(/^(?:projects\/[^/]+|shared\/knowledge)\/weekly\//.test(path))return null;
 if(path.startsWith('shared/knowledge/'))return 'replace';
 if(!path.startsWith('projects/'))return null;
 const [,,first,second,third]=path.split('/');
 if(['long-term','logs','worktrees'].includes(first??'')||first==='agents'&&(second==='handoffs'||third==='memory.md'))return null;
 return 'replace';
}
const emptyCounts=():AgentVaultCounts=>({knowledge:0,log:0,worktree:0,handoff:0,documents:0});
/** The `embedding` block of the skill's `stats` (provider, model, endpoint, how many active knowledge memories have a vector), or null. */
export function embeddingOf(value:unknown):NonNullable<AgentVaultStatus['embedding']>|null{
 if(typeof value!=='object'||value===null)return null;
 const row=value as Row,coverage=typeof row.coverage==='object'&&row.coverage?row.coverage as Row:{};
 if(typeof row.provider!=='string')return null;
 return {provider:row.provider,available:row.available===true,model:str(row.model)??null,endpoint:str(row.endpoint)??null,
  coverage:{embedded:Math.max(0,Math.trunc(Number(coverage.embedded??0))||0),total:Math.max(0,Math.trunc(Number(coverage.total??0))||0)},reason:str(row.reason)?.slice(0,300)??null};
}

/** A durable record (history/long_search row) as a list entry. */
function recordItem(row:Row):AgentVaultItem|null{
 const id=row.id,title=str(row.title);
 if(typeof id!=='number'||title===undefined)return null;
 const kind=str(row.kind)??'knowledge';
 return {ref:'memory:'+id,kind:(kinds.has(kind)?kind:'knowledge') as AgentVaultKind,title,excerpt:excerpt(stripKindLine(String(row.content??''))),
  date:str(row.eventDate)??str(row.createdAt)?.slice(0,10)??null,space:row.scope==='global'?'global':'project',project:str(row.project)??null,tags:tagsOf(row.tags),status:str(row.status)??null};
}
function noteItem(note:MemoryNote):AgentVaultItem{
 const ref=note.ref??'';
 return {ref,kind:note.kind==='note'?'note':note.kind,title:note.title,excerpt:excerpt(note.content),date:note.date,
  space:note.scope==='document'?spaceOfPath(ref):note.scope==='global'?'global':'project',project:note.project??null,tags:[],status:null};
}

/**
 * Agent Vault as the owner sees it: browse, read, search, write and link the entries of the vault the agents remember in. Every
 * call goes through the skill's MCP tools (via `AgentVault.tool`), so the skill's own rules hold: durable records are immutable,
 * documents are replaced only with the hash they were read with, `user/` is append-only, and credential-looking text is refused.
 * Owner only: delegated agent credentials are refused here as well as by the route policy.
 */
export class AgentVaultService {
 readonly importer:AgentVaultImporter|undefined;
 /** The cached knowledge graph of the vault (also the source of automatic links). */
 readonly graphIndex:AgentVaultGraphIndex|undefined;
 readonly linker:AgentVaultLinker|undefined;
 /** Imports of an external vault uploaded from the owner's browser (staged under the private temp directory). */
 readonly uploads:AgentVaultUploads|undefined;
 constructor(readonly vault:VaultBackend|undefined,options:{legacy?:LegacySources;graph?:AgentVaultGraphIndex;uploads?:{stagingDir:string;backupDir:string;forbidden?:readonly string[]}}={}){
  this.importer=vault?new AgentVaultImporter(vault,{sources:options.legacy??{},bundle:vault.bundle}):undefined;
  this.graphIndex=options.graph??(vault?new AgentVaultGraphIndex(vault):undefined);
  this.linker=this.graphIndex?new AgentVaultLinker(this.graphIndex):undefined;
  this.uploads=vault&&options.uploads?new AgentVaultUploads(vault,options.uploads):undefined;
 }
 /** Something was written through AgentOS: the graph is built again on its next use. */
 changed(){this.graphIndex?.invalidate();}

 owner(principal:Principal){if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Agent Vault 관리 화면은 소유자만 사용할 수 있습니다. 에이전트는 memory_search·memory_remember·vault_read 도구를 씁니다.',403);}
 private backend():VaultBackend{
  if(!this.vault)throw new AppError('agent_vault_missing','Agent Vault 스킬이 이 컴퓨터에 없습니다. '+defaultHomeLabel()+'/tools/agent-vault(또는 ~/.agents/skills/agent-vault)에 설치하면 기본 기억·지식 저장소로 쓰입니다. 그동안은 이전 저장소를 사용합니다.',503,false);
  return this.vault;
 }
 private ns(space:'project'|'global'|undefined,project:string|undefined):Row{return space==='global'?{scope:'global'}:{scope:'project',project:project??agentProject};}

 async status(principal:Principal):Promise<AgentVaultStatus>{
  this.owner(principal);
  const capabilities={delete:false as const,updateKnowledge:false as const,links:'wikilinks' as const};
  const base={defaultProject:agentProject,capabilities,projects:[],global:emptyCounts(),userDocuments:0,reviews:null,checks:[]};
  if(!this.vault)return {...base,state:'missing',detail:'Agent Vault 스킬을 찾지 못했습니다. 이전 저장소가 대신 쓰입니다.',bundle:{found:false,path:null,version:null},vaultPath:null};
  const vault=this.vault,bundle={found:true,path:vault.bundle,version:vault.version};
  try{
   // stats is read-only and not counted toward the vault's review thresholds; doc_list totals count the Markdown documents.
   const listed=await vault.tool('project_list',{});
   const projects=Array.isArray(listed.projects)?listed.projects as Row[]:[];
   const documents=async(args:Row)=>{try{const body=await vault.tool('doc_list',{...args,limit:1});return typeof body.total==='number'?body.total:0;}catch{return 0;}};
   const global=emptyCounts();let reviews:AgentVaultStatus['reviews']=null,globalCounted=false,embedding:AgentVaultStatus['embedding']=null;
   const rows=await Promise.all(projects.slice(0,50).map(async project=>{
    const id=String(project.id),counts=emptyCounts();
    const stats=await vault.tool('stats',{project:id});
    const memories=(stats.memories as Row|undefined)?.byScope;
    for(const row of Array.isArray(memories)?memories as Row[]:[]){
     const kind=str(row.kind),n=Number(row.n??0);if(!kind||!(kind in counts)||row.status!=='active'&&kind==='knowledge')continue;
     if(row.scope==='project')counts[kind as keyof AgentVaultCounts]+=n;
     else if(row.scope==='global'&&!globalCounted)global[kind as keyof AgentVaultCounts]+=n;
    }
    globalCounted=true;
    const review=stats.reviews as Row|undefined;if(review&&!reviews)reviews={pending:Number(review.pending??0),ready:Number(review.ready??0)};
    if(id===agentProject||!embedding)embedding=embeddingOf(stats.embedding)??embedding;
    counts.documents=await documents({scope:'project',project:id});
    return {id,title:str(project.title)??null,registered:project.registered===true,counts};
   }));
   global.documents=await documents({scope:'shared'});
   const userDocuments=await documents({scope:'user'});
   let checks:AgentVaultStatus['checks']=[];
   try{const diagnosis=await vault.tool('diagnose',{project:agentProject});checks=(Array.isArray(diagnosis.checks)?diagnosis.checks as Row[]:[]).slice(0,30).map(check=>({name:String(check.name??''),status:String(check.status??''),detail:String(check.detail??'').slice(0,400),...typeof check.fix==='string'?{fix:check.fix.slice(0,400)}:{}}));}catch{/* diagnosis is optional */}
   rows.sort((a,b)=>a.id===agentProject?-1:b.id===agentProject?1:a.id.localeCompare(b.id));
   if(!embedding&&!projects.some(project=>String(project.id)===agentProject))embedding=embeddingOf((await vault.tool('stats',{}).catch(()=>({}) as Row)).embedding);
   return {...base,state:'ready',detail:'Agent Vault '+(vault.version??'')+' 연결됨',bundle:{...bundle,version:vault.version},vaultPath:vault.vaultPath,projects:rows,global,userDocuments,reviews,checks,embedding};
  }catch(error){
   return {...base,state:'unavailable',detail:error instanceof AppError?error.message:'Agent Vault 상태를 읽지 못했습니다.',bundle,vaultPath:vault.vaultPath};
  }
 }

 /** One page of entries of one kind in one space. Durable records page through the skill's `history`; documents through `doc_list`. */
 async list(principal:Principal,raw:unknown):Promise<AgentVaultPage>{
  this.owner(principal);const input=AgentVaultListQuery.parse(raw),vault=this.backend();
  if(input.kind==='note'){
   const scope=input.space==='project'?'project':input.space==='global'?'shared':'user';
   const body=await vault.tool('doc_list',{scope,...scope==='project'?{project:input.project??agentProject}:{},limit:500});
   const needle=input.query?.toLowerCase();
   const notes=(Array.isArray(body.notes)?body.notes as Row[]:[]).flatMap(note=>{
    const path=str(note.path),title=str(note.title)??path;if(!path||!title)return [];
    const date=str(note.updated)??null;
    if(needle&&!title.toLowerCase().includes(needle)&&!path.toLowerCase().includes(needle))return [];
    if(input.from&&(!date||date<input.from)||input.to&&(!date||date>input.to))return [];
    return [{ref:path,kind:'note' as const,title,excerpt:path,date,space:spaceOfPath(path),project:projectOfPath(path),tags:[],status:null}];
   }).sort((a,b)=>(b.date??'').localeCompare(a.date??'')||a.ref.localeCompare(b.ref));
   return {items:notes.slice(input.offset,input.offset+input.limit),offset:input.offset,limit:input.limit,hasMore:notes.length>input.offset+input.limit,total:notes.length,truncated:body.truncated===true};
  }
  if(input.space==='user')throw new AppError('invalid_input','user/ 영역에는 Markdown 문서만 있습니다. 종류를 ‘문서’로 고르세요.',422);
  return this.history(vault,{space:input.space,project:input.project,kind:input.kind,query:input.query,from:input.from,to:input.to,offset:input.offset,limit:input.limit});
 }
 async journal(principal:Principal,raw:unknown):Promise<AgentVaultPage>{
  this.owner(principal);const input=AgentVaultJournalQuery.parse(raw);
  const vault=this.backend();
  if(input.kind!=='log'||input.space!=='project'||(input.project??agentProject)!==agentProject)return input.view==='archived'
   ?{items:[],offset:input.offset,limit:input.limit,hasMore:false,total:0,truncated:false}:this.history(vault,input);
  const items:AgentVaultItem[]=[];
  let offset=input.offset,hasMore=false;
  // This is an offset in the original immutable journal, not the filtered view. Skip noise without losing matching rows.
  for(let reads=0;reads<5&&items.length<input.limit;reads++){
   const body=await vault.tool('history',{...this.ns(input.space,input.project),kind:input.kind,limit:25,offset,
    ...input.query?{query:input.query}:{},...input.from?{from:input.from}:{},...input.to?{to:input.to}:{},...input.week?{week:input.week}:{}});
   const rows=Array.isArray(body.records)?body.records as Row[]:[];
   hasMore=rows.length>0&&body.hasMore===true;
   for(const [index,row] of rows.entries()){
    offset++;
    const review=reviewWorkJournal(row),archived=review?.archived===true||row.status==='archived';
    if(input.view==='active'&&archived||input.view==='archived'&&!archived)continue;
    const item=recordItem(row);
    if(item)items.push(review?{...item,workState:review.state,status:archived?'archived':item.status,excerpt:excerpt(review.content),
     ...review.archived?{title:'새 소식 없는 자동 실행'}:{}}:item);
    if(items.length>=input.limit){hasMore||=index+1<rows.length;break;}
   }
   if(!hasMore)break;
  }
  return {items,offset:input.offset,limit:input.limit,hasMore,total:null,truncated:false,...hasMore?{nextOffset:offset}:{}};
 }
 private async history(vault:VaultBackend,input:{space:'project'|'global';project?:string|undefined;kind:string;query?:string|undefined;from?:string|undefined;to?:string|undefined;week?:string|undefined;offset:number;limit:number}):Promise<AgentVaultPage>{
  const body=await vault.tool('history',{...this.ns(input.space,input.project),kind:input.kind,limit:input.limit,offset:input.offset,
   ...input.query?{query:input.query}:{},...input.from?{from:input.from}:{},...input.to?{to:input.to}:{},...input.week?{week:input.week}:{}});
  const items=(Array.isArray(body.records)?body.records as Row[]:[]).flatMap(row=>{const item=recordItem(row);return item?[item]:[];});
  return {items,offset:input.offset,limit:input.limit,hasMore:body.hasMore===true,total:null,truncated:false};
 }

 async read(principal:Principal,raw:unknown):Promise<AgentVaultNote>{
  this.owner(principal);const input=AgentVaultReadQuery.parse(raw),vault=this.backend();
  const note=await vault.read(input.ref,{...input.space?{scope:input.space}:{},...input.project?{project:input.project}:{},maxChars:40_000});
  const document=note.scope==='document',kind=(document?'note':kinds.has(note.kind)?note.kind:'knowledge') as AgentVaultKind;
  const links=await this.resolveLinks(vault,wikiLinks(note.content),input.project??note.project??agentProject);
  return {ref:note.ref,kind,title:note.title,excerpt:excerpt(note.content),date:note.date,space:document?spaceOfPath(note.ref):note.scope==='global'?'global':'project',project:note.project,
   tags:note.tags,status:note.status??null,content:note.content,truncated:note.truncated,totalChars:note.totalChars??null,sha256:note.sha256??null,frontmatter:note.frontmatter??{},
   edit:document?editMode(note.ref):null,links,...this.replacement(note.ref)};
 }

 /** The newest entry that replaces `ref`, from the cached graph (never waits for a build), as the note's `replacedBy`. */
 private replacement(ref:string):{replacedBy?:{ref:string;title:string;date:string|null;project:string|null}}{
  const index=this.graphIndex?.cached,newer=index?latestReplacement(index,ref):null;
  return newer?{replacedBy:{ref:newer.ref,title:newer.title,date:newer.date,project:newer.project}}:{};
 }
 async search(principal:Principal,raw:unknown):Promise<{items:AgentVaultItem[];mode:string}>{
  this.owner(principal);const input=AgentVaultSearchQuery.parse(raw);
  const notes=await this.backend().search(input.q,input.limit,{scope:input.space,...input.project?{project:input.project}:{},kind:input.kind,mode:input.mode});
  return {items:notes.map(noteItem),mode:input.mode};
 }

 /**
  * Stores a new entry. With autoLink (default), a `관련:` line citing the most related existing memories and documents is added
  * to the new entry before it is written: links in the skill are text, and existing entries (immutable records) are never rewritten.
  */
 async create(principal:Principal,raw:unknown):Promise<AgentVaultCreated>{
  this.owner(principal);const input=AgentVaultCreate.parse(raw),vault=this.backend();
  const project=input.project??agentProject,tags=input.tags?.length?{tags:input.tags}:{};
  if(input.kind!=='note'&&input.space==='user')throw new AppError('invalid_input','user/ 영역에는 Markdown 문서만 쓸 수 있습니다.',422);
  if(input.kind==='log'&&input.space!=='project')throw new AppError('invalid_input','작업 기록은 프로젝트에만 남길 수 있습니다.',422);
  const linked=input.autoLink!==false&&this.linker
   ?await this.linker.link({title:input.title,content:input.content,project:input.space==='project'?project:null},input.kind==='note'?'end':'auto')
   :{content:input.content,links:[]};
  const links=linked.links.map(link=>({ref:link.ref,title:link.title,score:link.score}));
  try{
   if(input.kind==='knowledge'){
    const body=await vault.tool('remember',{...this.ns(input.space==='global'?'global':'project',project),title:input.title,content:linked.content,...tags});
    return {ref:String(body.ref??''),created:body.created!==false,links};
   }
   if(input.kind==='log'){
    const body=await vault.tool('log_write',{project,kind:'work',slug:'owner-'+createHash('sha256').update(input.title+'\n'+input.content).digest('hex').slice(0,16),title:input.title,content:linked.content});
    return {ref:String(body.ref??''),created:body.created!==false,links};
   }
   const slug=noteSlug(input.title);
   const path=input.space==='project'?'projects/'+project+'/wiki/'+slug+'.md':input.space==='global'?'shared/knowledge/'+slug+'.md':'user/'+slug+'.md';
   const content=/^#\s/.test(linked.content)?linked.content:'# '+input.title+'\n\n'+linked.content;
   // user/ is append-only in the skill: appending to a missing note creates it.
   const body=await vault.tool('doc_write',{path,mode:input.space==='user'?'append':'create',content,title:input.title,type:input.docType??'concept',...tags});
   return {ref:String(body.path??path),created:body.created!==false,links};
  }finally{this.changed();}
 }

 /** The knowledge graph (owner only): explicit links and corrections plus derived tag/similarity edges, filtered and capped. */
 async graph(principal:Principal,raw:unknown):Promise<AgentVaultGraph>{
  this.owner(principal);const query=AgentVaultGraphQuery.parse(raw);this.backend();
  return this.graphIndex!.graph(query);
 }

 /** The summary of one project (`@global` for the shared area, empty for the whole vault): most linked, recent, decisions, lessons, corrections. */
 async hub(principal:Principal,raw:unknown):Promise<AgentVaultHub>{
  this.owner(principal);const query=AgentVaultHubQuery.parse(raw);this.backend();
  return this.graphIndex!.hub(query.project||null,{refresh:query.refresh==='1'});
 }

 async update(principal:Principal,raw:unknown):Promise<{ref:string;sha256:string|null}>{
  this.owner(principal);const input=AgentVaultUpdate.parse(raw),vault=this.backend();
  if(memoryId(input.ref)!==null)throw new AppError('invalid_input','Agent Vault의 기억·작업 기록은 바꿀 수 없는 기록입니다. ‘재검토 요청’으로 정정을 남기거나 새 기억으로 대체하세요.',422,false,{vault_error:'immutable'});
  const mode=editMode(input.ref);
  if(!mode)throw new AppError('invalid_input','이 문서는 Agent Vault 규칙상 고칠 수 없습니다(생성된 주간 기록, 작업 기록 영역 또는 메타 문서).',422,false,{vault_error:'path_not_writable'});
  if(input.mode==='replace'&&mode==='append')throw new AppError('invalid_input','user/ 문서는 덧붙이기만 할 수 있습니다.',422,false,{vault_error:'append_only'});
  if(input.mode==='replace'&&!input.expectedHash)throw new AppError('invalid_input','바꾸려면 읽을 때 받은 sha256(expectedHash)이 필요합니다.',422);
  try{
   const body=await vault.tool('doc_write',{path:input.ref,mode:input.mode,content:input.content,...input.expectedHash?{expectedHash:input.expectedHash}:{}});
   return {ref:String(body.path??input.ref),sha256:str(body.sha256)??null};
  }finally{this.changed();}
 }

 /** Queues a correction of a durable memory (the skill never edits the original; review happens at its idle boundary). */
 async reconsider(principal:Principal,raw:unknown):Promise<{ref:string;queued:true;detail:unknown}>{
  this.owner(principal);const input=AgentVaultReconsider.parse(raw),vault=this.backend();
  const id=memoryId(input.ref);
  if(id===null)throw new AppError('invalid_input','재검토 요청은 memory:<번호> 기록에만 할 수 있습니다. 문서는 직접 고치세요.',422);
  const body=await vault.tool('reconsider',{...this.ns(input.space,input.project),memoryId:id,feedback:input.feedback,trigger:input.trigger});
  this.changed();
  return {ref:'memory:'+id,queued:true,detail:body.feedback??body.review??null};
 }

 /**
  * Links of one entry. The skill has no graph API: links are Obsidian wikilinks (`[[…]]`) and `memory:<id>` citations in the text.
  * Outgoing ones are read from the entry itself; incoming ones are found with the skill's regex search over documents and durable records.
  */
 async links(principal:Principal,raw:unknown):Promise<AgentVaultLinks>{
  this.owner(principal);const input=AgentVaultLinksQuery.parse(raw),vault=this.backend();
  const note=await vault.read(input.ref,{...input.space?{scope:input.space}:{},...input.project?{project:input.project}:{},maxChars:40_000});
  const project=input.project??note.project??agentProject;
  const outgoing=await this.resolveLinks(vault,wikiLinks(note.content),project);
  const id=memoryId(note.ref);
  const names=id!==null?[]:[...new Set([note.ref.replace(/\.md$/i,''),note.ref.replace(/\.md$/i,'').split('/').pop()!,note.title].filter(Boolean))];
  const pattern=id!==null?'memory:'+id+'(?!\\d)':'\\[\\[\\s*(?:'+names.map(escapeRegex).join('|')+')(?:\\.md)?\\s*(?:[|#][^\\]]*)?\\]\\]';
  const incoming:AgentVaultItem[]=[];
  if(pattern.length<=300){
   const seen=new Set([note.ref]);
   const push=(item:AgentVaultItem|null)=>{if(item&&!seen.has(item.ref)){seen.add(item.ref);incoming.push(item);}};
   const documents=await vault.tool('doc_search',{query:pattern,mode:'regex',scope:'all',project,limit:10}).catch(()=>({results:[]}) as Row);
   for(const row of Array.isArray(documents.results)?documents.results as Row[]:[]){const path=str(row.path);if(path)push({ref:path,kind:'note',title:str(row.title)??path,excerpt:str((row.match as Row|undefined)?.excerpt)??path,date:null,space:spaceOfPath(path),project:projectOfPath(path),tags:[],status:null});}
   for(const ns of [this.ns('project',project),this.ns('global',undefined)]){
    const records=await vault.tool('long_search',{...ns,query:pattern,mode:'regex',limit:10}).catch(()=>({results:[]}) as Row);
    for(const row of Array.isArray(records.results)?records.results as Row[]:[])push(recordItem(row));
   }
  }
  return {ref:note.ref,title:note.title,outgoing,incoming,note:'연결은 본문의 [[위키링크]]와 memory:<번호> 인용입니다. Agent Vault는 그래프 추론을 하지 않으며, 들어오는 연결은 정규식 검색으로 찾은 상위 결과입니다.'};
 }
 /** Resolves link targets to entries: memory refs as they are, paths by reading them, names by a document search for a matching title or file name. */
 private async resolveLinks(vault:VaultBackend,targets:string[],project:string):Promise<AgentVaultLink[]>{
  return Promise.all(targets.slice(0,30).map(async(target):Promise<AgentVaultLink>=>{
   const id=memoryId(target);
   if(id!==null)return {target,ref:'memory:'+id,title:null};
   if(target.includes('/')){
    const path=/\.md$/i.test(target)?target:target+'.md';
    try{const note=await vault.read(path,{maxChars:200});return {target,ref:note.ref,title:note.title};}catch{return {target,ref:null,title:null};}
   }
   try{
    const found=await vault.tool('doc_search',{query:target,scope:'all',project,limit:10});
    const wanted=target.toLowerCase().replace(/\.md$/,'');
    const hit=(Array.isArray(found.results)?found.results as Row[]:[]).find(row=>{const path=str(row.path)??'';return path.split('/').pop()!.replace(/\.md$/i,'').toLowerCase()===wanted||str(row.title)?.toLowerCase()===wanted;});
    return hit?{target,ref:String(hit.path),title:str(hit.title)??null}:{target,ref:null,title:null};
   }catch{return {target,ref:null,title:null};}
  }));
 }

 async importPreview(principal:Principal){this.owner(principal);if(!this.importer)this.backend();return this.importer!.preview(principal);}
 async importApply(principal:Principal,raw:unknown){this.owner(principal);const {planId}=AgentVaultImportApply.parse(raw);if(!this.importer)this.backend();try{return await this.importer!.apply(principal,planId);}finally{this.changed();}}

 private upload(principal:Principal):AgentVaultUploads{
  this.owner(principal);this.backend();
  if(!this.uploads)throw new AppError('unavailable','이 설치에서는 외부 vault 가져오기를 쓸 수 없습니다(임시 폴더가 설정되지 않음).',503);
  return this.uploads;
 }
 async uploadStart(principal:Principal,raw:unknown){return this.upload(principal).start(raw);}
 async uploadChunk(principal:Principal,id:string,raw:unknown){return this.upload(principal).chunk(id,raw);}
 async uploadBatch(principal:Principal,id:string,raw:unknown){return this.upload(principal).batch(id,raw);}
 async uploadSkipped(principal:Principal,id:string,raw:unknown){return this.upload(principal).skipped(id,raw);}
 async uploadFromPath(principal:Principal,raw:unknown){return this.upload(principal).fromPath(raw);}
 async uploadPlan(principal:Principal,id:string,raw:unknown){return this.upload(principal).plan(id,raw);}
 async uploadApply(principal:Principal,id:string,raw:unknown){return this.upload(principal).apply(id,raw,()=>this.changed());}
 async uploadCancel(principal:Principal,id:string){return this.upload(principal).cancel(id);}
 async uploadArchiveStart(principal:Principal,raw:unknown){return this.upload(principal).archiveStart(raw);}
 async uploadArchivePiece(principal:Principal,id:string,raw:unknown){return this.upload(principal).archivePiece(id,raw);}
 async uploadArchiveExtract(principal:Principal,id:string,raw:unknown){return this.upload(principal).archiveExtract(id,raw);}
 async uploadJobStart(principal:Principal,id:string,raw:unknown){return this.upload(principal).applyStart(id,raw,()=>this.changed());}
 async uploadJob(principal:Principal,id:string){return this.upload(principal).job(id);}
 async uploadJobs(principal:Principal){return this.upload(principal).jobList();}
}


/** Owner-only routes (agent-route-policy: 'deny'). Reads need the owner session; every change also needs the owner CSRF token. */
export function registerAgentVaultRoutes(app:FastifyInstance,{service,auth}:{service:AgentVaultService;auth:AuthService}):void{
 const read=async(request:FastifyRequest)=>auth.ownerPrincipal(requestHeaders(request));
 const change=async(request:FastifyRequest)=>auth.requireOwnerMutation(requestHeaders(request));
 app.get('/api/agent-vault/status',async(request,reply)=>{reply.header('cache-control','no-store');return service.status(await read(request));});
 app.get('/api/agent-vault/notes',async(request,reply)=>{reply.header('cache-control','no-store');return service.list(await read(request),request.query);});
 app.get('/api/agent-vault/journal',async(request,reply)=>{reply.header('cache-control','no-store');return service.journal(await read(request),request.query);});
 app.get('/api/agent-vault/note',async(request,reply)=>{reply.header('cache-control','no-store');return service.read(await read(request),request.query);});
 app.get('/api/agent-vault/search',async(request,reply)=>{reply.header('cache-control','no-store');return service.search(await read(request),request.query);});
 app.get('/api/agent-vault/links',async(request,reply)=>{reply.header('cache-control','no-store');return service.links(await read(request),request.query);});
 app.get('/api/agent-vault/graph',async(request,reply)=>{reply.header('cache-control','no-store');return service.graph(await read(request),request.query);});
 app.get('/api/agent-vault/hub',async(request,reply)=>{reply.header('cache-control','no-store');return service.hub(await read(request),request.query);});
 app.post('/api/agent-vault/notes',async request=>service.create(await change(request),request.body));
 app.put('/api/agent-vault/note',async request=>service.update(await change(request),request.body));
 app.post('/api/agent-vault/reconsider',async request=>service.reconsider(await change(request),request.body));
 app.post('/api/agent-vault/import/preview',async request=>service.importPreview(await change(request)));
 app.post('/api/agent-vault/import/apply',async request=>service.importApply(await change(request),request.body));
 const uploadId=(request:FastifyRequest)=>String((request.params as {id?:unknown}).id??'');
 app.post('/api/agent-vault/uploads',{bodyLimit:4096},async request=>service.uploadStart(await change(request),request.body));
 // A chunk is at most 512 KiB of file bytes, base64-encoded in JSON.
 app.post('/api/agent-vault/uploads/:id/chunks',{bodyLimit:768*1024},async request=>service.uploadChunk(await change(request),uploadId(request),request.body));
 // Many small files (and chunks of big ones) in one request: at most 500 items and 2 MiB of file bytes, base64-encoded in JSON.
 app.post('/api/agent-vault/uploads/:id/batch',{bodyLimit:agentVaultUploadLimits.batchBodyBytes},async request=>service.uploadBatch(await change(request),uploadId(request),request.body));
 app.post('/api/agent-vault/uploads/from-path',{bodyLimit:4096},async request=>service.uploadFromPath(await change(request),request.body));
 app.post('/api/agent-vault/uploads/:id/skipped',{bodyLimit:256*1024},async request=>service.uploadSkipped(await change(request),uploadId(request),request.body));
 app.post('/api/agent-vault/uploads/:id/plan',{bodyLimit:4096},async request=>service.uploadPlan(await change(request),uploadId(request),request.body));
 // The owner's per-conflict choices ride along with apply: up to 900 KiB, still under the 1 MB proxy limit.
 app.post('/api/agent-vault/uploads/:id/apply',{bodyLimit:900*1024},async request=>service.uploadApply(await change(request),uploadId(request),request.body));
 app.delete('/api/agent-vault/uploads/:id',async request=>service.uploadCancel(await change(request),uploadId(request)));
 // One archive (tar.gz packed by the browser, or a picked .zip/.tar.gz/.tar) in pieces of at most 640 KiB, then unpacked by Control.
 app.post('/api/agent-vault/uploads/archive',{bodyLimit:4096},async request=>service.uploadArchiveStart(await change(request),request.body));
 app.post('/api/agent-vault/uploads/:id/archive',{bodyLimit:900*1024},async request=>service.uploadArchivePiece(await change(request),uploadId(request),request.body));
 app.post('/api/agent-vault/uploads/:id/extract',{bodyLimit:4096},async request=>service.uploadArchiveExtract(await change(request),uploadId(request),request.body));
 // Apply in the background: start, then poll the job (a reloaded page finds a running one in /uploads/jobs).
 app.post('/api/agent-vault/uploads/:id/job',{bodyLimit:900*1024},async request=>service.uploadJobStart(await change(request),uploadId(request),request.body));
 app.get('/api/agent-vault/uploads/:id/job',async(request,reply)=>{reply.header('cache-control','no-store');return service.uploadJob(await read(request),uploadId(request));});
 app.get('/api/agent-vault/uploads/jobs',async(request,reply)=>{reply.header('cache-control','no-store');return service.uploadJobs(await read(request));});
}
