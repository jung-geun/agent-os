import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AppError,type Principal} from '@agent-os/contracts';
import type {AgentVaultImportAction,AgentVaultImportItem,AgentVaultImportPlan,AgentVaultImportResult} from '@agent-os/contracts/agent-vault';
import {agentProject,isCredentialRefusal,noteSlug,stripFrontmatter,type AgentVault} from './native-memory.ts';

type Row=Record<string,unknown>;
/** One entry of an old store: a shared memory (Mem0) entry or a knowledge (ontology) record. */
export interface LegacyItem {sourceId:string;title:string;content:string;type?:string}
/** What a source returns: its entries, plus anything the owner should know (an unreachable store, entries left out). */
export interface LegacyListing {items:LegacyItem[];warnings?:string[]}
export interface LegacySources {
 memory?:(owner:Principal)=>Promise<LegacyListing>;
 knowledge?:(owner:Principal)=>Promise<LegacyListing>;
}
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const normalized=(text:string)=>text.normalize('NFC').replace(/\r\n?/g,'\n').trim();
const docTypes=new Set(['concept','spec','decision','report','project','reference']);
/** The tag that marks an entry imported from an old store, by its content hash: the same content is never imported twice. */
export const importTag=(hash:string)=>'import-'+hash;
const firstLine=(text:string)=>{const line=text.split('\n').map(item=>item.replace(/^#+\s*/,'').trim()).find(Boolean)??'';return line.length>120?line.slice(0,119)+'…':line;};

/** Credential detection of the skill itself (lib/secret-detector.mjs), so the preview skips exactly what the vault would refuse. */
export async function skillSecretDetector(bundle:string|undefined):Promise<(text:string)=>string|null>{
 if(bundle){
  try{const module=await import(pathToFileURL(join(bundle,'lib','secret-detector.mjs')).href) as {findSecretLabel?:(text:string)=>string|null};if(typeof module.findSecretLabel==='function')return module.findSecretLabel;}catch{/* fall back below */}
 }
 const patterns:[RegExp,string][]=[[/-----BEGIN [A-Z ]*PRIVATE KEY-----/,'private key'],[/\bsk-[A-Za-z0-9_-]{20,}\b/,'API key'],[/\bgh[pousr]_[A-Za-z0-9]{36,}\b/,'GitHub token'],[/\bAKIA[0-9A-Z]{16}\b/,'AWS access key'],[/\b(?:api[_-]?key|secret|token|passwd|password)\b["']?\s*[:=]\s*["']?[A-Za-z0-9/+_.-]{20,}/i,'credential assignment']];
 return text=>patterns.find(([pattern])=>pattern.test(text))?.[1]??null;
}

interface Candidate extends AgentVaultImportItem {content:string;type:string|undefined}

/**
 * Copies the old stores (shared memory entries and knowledge records) into Agent Vault, through the skill's own tools.
 * `preview` changes nothing and returns a plan with an id; `apply` recomputes the plan and runs it only when the id still matches,
 * so the owner always applies exactly what was shown. Duplicates (same content hash, or same title and content) and anything that
 * looks like a credential are skipped; originals stay where they are.
 */
export class AgentVaultImporter {
 private detector:Promise<(text:string)=>string|null>|undefined;
 constructor(private readonly vault:Pick<AgentVault,'tool'>,private readonly options:{sources:LegacySources;bundle?:string;project?:string}){}
 private get project(){return this.options.project??agentProject;}

 private async existing(){
  const tags=new Set<string>(),records=new Map<string,string[]>();
  // Durable knowledge of the project, page by page (the history tool pages with hasMore).
  for(let offset=0;offset<20_000;offset+=50){
   const body=await this.vault.tool('history',{scope:'project',project:this.project,kind:'knowledge',limit:50,offset});
   const rows=Array.isArray(body.records)?body.records as Row[]:[];
   for(const row of rows){
    for(const tag of Array.isArray(row.tags)?row.tags:[])if(typeof tag==='string')tags.add(tag);
    if(typeof row.title==='string'&&typeof row.content==='string'&&row.truncated!==true){const list=records.get(row.title)??[];list.push(sha(normalized(row.content)).slice(0,12));records.set(row.title,list);}
   }
   if(body.hasMore!==true)break;
  }
  const listing=await this.vault.tool('doc_list',{scope:'project',project:this.project,limit:500});
  const documents=new Map<string,string>();
  for(const note of Array.isArray(listing.notes)?listing.notes as Row[]:[])if(typeof note.path==='string')documents.set(note.path,typeof note.title==='string'?note.title:'');
  return {tags,records,documents};
 }
 private notePath(title:string,hash:string){return 'projects/'+this.project+'/wiki/imported/'+noteSlug(title).replace(/-[0-9a-f]{6}$/,'')+'-'+hash.slice(0,8)+'.md';}

 private async candidates(owner:Principal):Promise<{items:Candidate[];warnings:string[]}>{
  this.detector??=skillSecretDetector(this.options.bundle);
  const secret=await this.detector,warnings:string[]=[],items:Candidate[]=[];
  const known=await this.existing(),planned=new Set<string>();
  for(const source of ['memory','knowledge'] as const){
   const list=this.options.sources[source];
   if(!list){warnings.push((source==='memory'?'이전 공유 기억':'이전 지식')+' 저장소가 이 설치에 없습니다.');continue;}
   let listing:LegacyListing;
   try{listing=await list(owner);}
   catch(error){warnings.push((source==='memory'?'이전 공유 기억':'이전 지식')+'을 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200));continue;}
   warnings.push(...listing.warnings??[]);
   for(const entry of listing.items){
    const content=normalized(entry.content),title=(entry.title.trim()||firstLine(content)||'(제목 없음)').slice(0,200);
    const hash=sha(source+'\n'+content).slice(0,12),target=source==='memory'?'knowledge' as const:'note' as const;
    const base={key:source+':'+entry.sourceId,source,sourceId:entry.sourceId,title,hash,target,content,type:entry.type,ref:null as string|null,reason:null as string|null};
    const label=secret(title+'\n'+content);
    let action:AgentVaultImportAction='create';
    if(!content){action='skipped';base.reason='내용이 비어 있습니다.';}
    else if(label){action='credential';base.reason='자격 증명으로 보이는 내용('+label+')이 있어 가져오지 않습니다.';}
    else if(planned.has(hash)){action='duplicate';base.reason='같은 내용이 이 계획에 이미 있습니다.';}
    else if(target==='knowledge'&&(known.tags.has(importTag(hash))||known.records.get(title)?.includes(sha(content).slice(0,12)))){action='duplicate';base.reason='Agent Vault에 같은 기억이 이미 있습니다.';}
    else if(target==='note'){
     const path=this.notePath(title,hash);
     if(known.documents.has(path)){action='duplicate';base.reason='이미 가져온 문서입니다.';base.ref=path;}
     else{
      // A document with the same title is a duplicate only when its body is the same.
      for(const [existing,existingTitle] of known.documents)if(existingTitle===title){
       try{const body=await this.vault.tool('doc_read',{path:existing,maxChars:100_000});if(sha(normalized(stripFrontmatter(String(body.content??''))))===sha(normalized(this.documentBody(title,content)))){action='duplicate';base.reason='같은 제목과 내용의 문서가 있습니다.';base.ref=existing;break;}}catch{/* unreadable: not a duplicate */}
      }
     }
    }
    if(action==='create')planned.add(hash);
    items.push({...base,action});
   }
  }
  return {items,warnings};
 }
 private documentBody(title:string,content:string){return /^#\s/.test(content)?content:'# '+title+'\n\n'+content;}
 private plan(items:Candidate[],warnings:string[]):AgentVaultImportPlan{
  const counts:Record<AgentVaultImportAction,number>={create:0,duplicate:0,credential:0,skipped:0};
  for(const item of items)counts[item.action]++;
  const planId=sha(JSON.stringify(items.map(item=>[item.key,item.hash,item.action]))).slice(0,16);
  return {planId,generatedAt:new Date().toISOString(),project:this.project,items:items.map(({content:_content,type:_type,...item})=>item),counts,warnings};
 }

 async preview(owner:Principal):Promise<AgentVaultImportPlan>{const {items,warnings}=await this.candidates(owner);return this.plan(items,warnings);}

 async apply(owner:Principal,planId:string):Promise<AgentVaultImportResult>{
  const {items,warnings}=await this.candidates(owner),plan=this.plan(items,warnings);
  if(plan.planId!==planId)throw new AppError('revision_conflict','가져올 내용이 미리보기 이후에 바뀌었습니다. 미리보기를 다시 실행해 확인한 뒤 가져오세요.',409,false,{planId:plan.planId});
  const results:AgentVaultImportResult['items']=[];
  for(const item of items){
   const {content,type,...view}=item;
   if(item.action!=='create'){results.push({...view,outcome:item.action,error:null});continue;}
   try{
    if(item.target==='knowledge'){
     const body=await this.vault.tool('remember',{scope:'project',project:this.project,title:item.title,content,tags:['imported','legacy-memory',importTag(item.hash)]});
     results.push({...view,ref:String(body.ref??''),outcome:body.created===false?'duplicate':'created',error:null});
    }else{
     const path=this.notePath(item.title,item.hash),docType=type&&docTypes.has(type)?type:'concept';
     const tags=['imported','legacy-knowledge',importTag(item.hash),...type&&/^[a-z][a-z0-9_-]{0,40}$/.test(type)&&!docTypes.has(type)?[type]:[]];
     const body=await this.vault.tool('doc_write',{path,mode:'create',content:this.documentBody(item.title,content),title:item.title,type:docType,tags});
     results.push({...view,ref:String(body.path??path),outcome:'created',error:null});
    }
   }catch(error){
    if(isCredentialRefusal(error))results.push({...view,action:'credential',outcome:'credential',error:'Agent Vault가 자격 증명으로 보이는 내용을 거부했습니다.'});
    else if(error instanceof AppError&&error.code==='revision_conflict')results.push({...view,outcome:'duplicate',error:null});
    else results.push({...view,outcome:'failed',error:(error instanceof Error?error.message:String(error)).slice(0,300)});
   }
  }
  const counts={created:0,duplicate:0,credential:0,skipped:0,failed:0};
  for(const result of results)counts[result.outcome]++;
  return {planId,items:results,counts};
 }
}

/**
 * The old stores as import sources: shared memory entries (the live Mem0 listing, or the entries AgentOS kept in its database when
 * Mem0 is unreachable) and AgentOS knowledge records (Obsidian notes that are not AgentOS records stay in the Obsidian vault).
 */
export function legacySources(stores:{
 memory?:{ownerOverview(owner:Principal):Promise<{results:{memory_id:string;text:string;expired?:boolean|undefined}[];source:string;state:string;capped:boolean}>};
 knowledge?:{wikiIndex(owner:Principal):Promise<{categories:{category:string;pages:{id:string;title:string}[]}[];capped:boolean}>;fetch(input:unknown,owner:Principal):Promise<unknown>};
}):LegacySources{
 const sources:LegacySources={};
 const memory=stores.memory,knowledge=stores.knowledge;
 if(memory)sources.memory=async owner=>{
  const overview=await memory.ownerOverview(owner),warnings:string[]=[];
  if(overview.source==='cached')warnings.push('공유 기억 서버(Mem0)에 연결하지 못해 AgentOS가 보관한 기억 목록으로 가져옵니다('+overview.state+').');
  if(overview.capped)warnings.push('공유 기억은 앞의 1000개만 읽을 수 있습니다.');
  return {items:overview.results.map(item=>({sourceId:item.memory_id,title:'',content:item.text})),warnings};
 };
 if(knowledge)sources.knowledge=async owner=>{
  const index=await knowledge.wikiIndex(owner),warnings:string[]=[],items:LegacyItem[]=[];
  let external=0;
  for(const category of index.categories){
   if(category.category==='external'){external+=category.pages.length;continue;}
   for(const page of category.pages){
    const record=await knowledge.fetch({id:page.id,follow_supersedes:false},owner) as {title?:unknown;body?:unknown;properties?:{aos_type?:unknown}};
    if(typeof record.body!=='string')continue;
    items.push({sourceId:page.id,title:typeof record.title==='string'?record.title:page.title,content:record.body,type:category.category});
   }
  }
  if(external)warnings.push('AgentOS 기록이 아닌 Obsidian 노트 '+external+'개는 원래 vault에 그대로 두고 가져오지 않습니다.');
  if(index.capped)warnings.push('지식 목록은 앞의 2000개만 읽을 수 있습니다.');
  return {items,warnings};
 };
 return sources;
}
