import {reviewWorkJournal} from './work-journal.ts';
import {readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import type {AgentVaultGraph,AgentVaultGraphArea,AgentVaultGraphAreaLink,AgentVaultGraphEdge,AgentVaultGraphNode,AgentVaultGraphOverview,AgentVaultGraphQuery,AgentVaultHub,AgentVaultHubItem,AgentVaultKind,AgentVaultSpace} from '@agent-os/contracts/agent-vault';
import type {z} from 'zod';
import {stripFrontmatter,stripKindLine,type AgentVault} from './native-memory.ts';

type Row=Record<string,unknown>;
type GraphQuery=z.output<typeof AgentVaultGraphQuery>;
/** What the graph reads through: the skill's MCP tools, and the vault folder (metadata only) to notice changes made elsewhere. */
export type GraphBackend=Pick<AgentVault,'tool'>&{readonly vaultPath?:string};

/** One entry of the vault as the graph sees it: its text is only used to find links and similarity, never returned. */
export interface CorpusEntry {
 ref:string;kind:AgentVaultKind;title:string;content:string;space:AgentVaultSpace;project:string|null;date:string|null;tags:string[];status:string|null;
 supersededBy:number|null;slug:string|null;truncated:boolean;
 /** A document's `type:` (decision, concept …), when it has one. */
 docType?:string|null;
}
export interface GraphIndex {
 entries:CorpusEntry[];byRef:Map<string,CorpusEntry>;edges:AgentVaultGraphEdge[];builtAt:string;warnings:string[];projects:string[];
 /** TF-IDF of every entry (unit length, top terms only) and the inverted index over it. */
 vectors:Map<string,number>[];postings:Map<string,{index:number;weight:number}[]>;idf:Map<string,number>;
 /** Notes about the journal that only matter when journal entries are shown. */
 journalWarnings?:string[];
}

export const graphMaxNodes=500;
const str=(value:unknown)=>typeof value==='string'?value:undefined;
const kinds=new Set(['knowledge','log','worktree','handoff']);
const journalKinds=new Set<string>(['log','worktree','handoff']);
const projectOfPath=(path:string)=>/^projects\/([^/]+)\//.exec(path)?.[1]??null;
const spaceOfPath=(path:string):AgentVaultSpace=>path.startsWith('projects/')?'project':path.startsWith('user/')?'user':'global';
/**
 * Limits of one build: enough for a long-lived vault, bounded so a huge one cannot stall Control. Durable memories and documents
 * are collected first for every project; the journal (by far the largest part) fills what is left, at most `journal` per project.
 */
const caps={knowledge:1500,journal:300,journalFloor:30,documents:1500,total:6000,docReadChars:20_000,projects:200};
/** A short list of names for a notice: the first few and how many more. */
const someOf=(names:readonly string[],max=3)=>names.slice(0,max).join(', ')+(names.length>max?' 외 '+(names.length-max)+'개':'');

/**
 * Documents that are knowledge: not generated weekly views, the agents' short-term working state, templates, or vault metadata.
 * (The same areas the skill keeps out of `doc_write` or regenerates itself.)
 */
export function graphDocument(path:string):boolean{
 if(!path.endsWith('.md')||path.split('/').some(part=>part.startsWith('.')))return false;
 if(/^(?:projects\/[^/]+|shared\/knowledge)\/weekly\//.test(path)||/^shared\/knowledge\/memory\//.test(path))return false;
 if(path.startsWith('projects/')){const [,,first]=path.split('/');return !['agents','long-term','logs','worktrees','memory.md'].includes(first??'');}
 return path.startsWith('shared/knowledge/')||path.startsWith('user/');
}
/** Tags from a frontmatter value as the skill writes it (`["a","b"]` or `[a, b]`). */
export function frontmatterTags(value:unknown):string[]{
 if(Array.isArray(value))return value.filter((tag):tag is string=>typeof tag==='string');
 const inner=/^\[(.*)\]$/s.exec(String(value??'').trim())?.[1];
 return inner?inner.split(',').map(tag=>tag.trim().replace(/^["']|["']$/g,'')).filter(Boolean):[];
}

// ---------------------------------------------------------------- links

/** Text without fenced and inline code, where `[[…]]` is an example rather than a link. */
const withoutCode=(text:string)=>text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm,'').replace(/`[^`\n]*`/g,'');
const replacesWords=/\b(?:replac\w*|supersed\w*|correct\w*)\b|대체|대신|정정|바로잡/i;
/**
 * Explicit links of one entry: `[[target]]` wikilinks and `memory:<id>` citations, line by line. A `relation:: [[target]]` line (how
 * knowledge_link writes a link) labels it, and a line that says the entry replaces/supersedes/대체 a memory makes that a correction.
 */
export function linkTargets(text:string):{target:string;label:string|null;replaces:boolean}[]{
 const found=new Map<string,{target:string;label:string|null;replaces:boolean}>();
 for(const line of withoutCode(stripFrontmatter(text)).split('\n')){
  const label=/^\s*(?:[-*]\s*)?([\p{L}\p{N}_ -]{1,40}?)::\s*/u.exec(line)?.[1]?.trim()??null;
  const replaces=replacesWords.test(line);
  const add=(target:string,isMemory:boolean)=>{const key=target.toLowerCase(),previous=found.get(key);found.set(key,{target,label:previous?.label??label,replaces:previous?.replaces===true||isMemory&&replaces});};
  for(const match of line.matchAll(/\[\[([^\]\n|#]+)(?:[#|][^\]\n]*)?\]\]/g)){const target=match[1]!.trim();if(target)add(target,/^memory:\d+$/.test(target));}
  for(const match of line.matchAll(/(?<![\w:])memory:(\d{1,12})\b/g))add('memory:'+match[1],true);
 }
 return [...found.values()];
}

// ---------------------------------------------------------------- text similarity

const stopwords=new Set('the a an and or of to in on for is are was were be been it this that with as by at from not no but if then so we you they he she i our your their its can will would should could has have had do does did done also into than more most such only other some any each all about over after before which what when where who how why use used using via per just like may might must new see note notes memory kind work log logs 그리고 그러나 하지만 또는 있다 없다 한다 했다 합니다 했습니다 있습니다 것이 것은 것을 위해 대한 통해 에서 으로 이다 입니다 경우 때문 관련 참고 요청 결과 대화 실행 토큰'.split(' '));
/**
 * Terms of a text for similarity: words of two or more letters without common stopwords, and for Korean every two-syllable pair
 * of a word, so `배포는`, `배포를` and `배포` share the term `배포` without a morphological analyser.
 */
export function terms(text:string):string[]{
 const out:string[]=[];
 const clean=text.normalize('NFC').toLowerCase().replace(/https?:\/\/\S+/g,' ').replace(/memory:\d+/g,' ').replace(/[a-f0-9]{16,}/g,' ');
 for(const match of clean.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu)){
  const word=match[0];
  if(/^[\d_-]+$/.test(word))continue;
  if(/\p{Script=Hangul}/u.test(word)){
   const letters=[...word];
   if(letters.length===2){if(!stopwords.has(word))out.push(word);continue;}
   for(let index=0;index+1<letters.length;index++){const pair=letters[index]!+letters[index+1]!;if(!stopwords.has(pair))out.push(pair);}
  }else if(word.length>=2&&!stopwords.has(word))out.push(word.length>40?word.slice(0,40):word);
 }
 return out;
}
const termsOf=(entry:Pick<CorpusEntry,'title'|'content'>)=>[...terms(entry.title),...terms(entry.title),...terms(withoutCode(stripFrontmatter(entry.content)).slice(0,8000))];
function weigh(counts:Map<string,number>,idf:Map<string,number>,fallbackIdf:number,keep=48):Map<string,number>{
 const weights=[...counts].flatMap(([term,count])=>{const factor=idf.get(term)??fallbackIdf;return factor>0?[[term,(1+Math.log(count))*factor] as const]:[];}).sort((a,b)=>b[1]-a[1]).slice(0,keep);
 const norm=Math.sqrt(weights.reduce((sum,[,weight])=>sum+weight*weight,0))||1;
 return new Map(weights.map(([term,weight])=>[term,weight/norm]));
}
const countTerms=(list:string[])=>{const counts=new Map<string,number>();for(const term of list)counts.set(term,(counts.get(term)??0)+1);return counts;};

/** TF-IDF vectors of the entries and their inverted index. Terms in more than 60% of the entries say nothing and are dropped. */
export function vectorize(entries:Pick<CorpusEntry,'title'|'content'>[]){
 const counted=entries.map(entry=>countTerms(termsOf(entry)));
 const df=new Map<string,number>();for(const counts of counted)for(const term of counts.keys())df.set(term,(df.get(term)??0)+1);
 const total=entries.length,idf=new Map<string,number>();
 for(const [term,count] of df)idf.set(term,total>=5&&count>total*0.6?0:Math.log((total+1)/(count+0.5)));
 const vectors=counted.map(counts=>weigh(counts,idf,Math.log(total+1)));
 const postings=new Map<string,{index:number;weight:number}[]>();
 vectors.forEach((vector,index)=>{for(const [term,weight] of vector){let list=postings.get(term);if(!list)postings.set(term,list=[]);list.push({index,weight});}});
 return {vectors,postings,idf};
}
function scoresFor(vector:Map<string,number>,postings:GraphIndex['postings'],skip:number):Map<number,number>{
 const scores=new Map<number,number>();
 for(const [term,weight] of vector)for(const hit of postings.get(term)??[])if(hit.index!==skip)scores.set(hit.index,(scores.get(hit.index)??0)+weight*hit.weight);
 return scores;
}

// ---------------------------------------------------------------- tags

/** Tags that mark where an entry came from (provenance, import receipts, the folder it is in), not what it is about. */
const provenanceTag=(tag:string)=>/^(?:agent-memory|agent-knowledge|by-[\w-]+|run-[0-9a-f]{4,}|imported|import-[0-9a-f]{6,}|legacy-[\w-]+|short-term|user|project|projects|wiki|concept|migrated)$/.test(tag);

// ---------------------------------------------------------------- edges

const edgeKey=(a:string,b:string)=>a<b?a+'\n'+b:b+'\n'+a;
/** Every edge of the vault: explicit links and corrections first, then derived tag and similarity edges where no explicit one exists. */
export function buildEdges(entries:CorpusEntry[],vectors:Map<string,number>[],postings:GraphIndex['postings'],options:{similarK?:number;similarThreshold?:number;tagNeighbours?:number}={}):AgentVaultGraphEdge[]{
 const edges:AgentVaultGraphEdge[]=[],explicit=new Set<string>(),byRef=new Map(entries.map(entry=>[entry.ref,entry]));
 const byPath=new Map<string,string>(),byBase=new Map<string,string[]>(),byTitle=new Map<string,string[]>();
 const push=(map:Map<string,string[]>,key:string,ref:string)=>{const list=map.get(key);if(list)list.push(ref);else map.set(key,[ref]);};
 for(const entry of entries){
  push(byTitle,entry.title.trim().toLowerCase(),entry.ref);
  if(entry.kind==='note'){const path=entry.ref.replace(/\.md$/i,'').toLowerCase();byPath.set(path,entry.ref);push(byBase,path.split('/').pop()!,entry.ref);}
 }
 const pick=(refs:string[]|undefined,from:CorpusEntry)=>!refs?.length?null:refs.length===1?refs[0]!:refs.find(ref=>byRef.get(ref)?.project===from.project)??refs[0]!;
 const resolve=(target:string,from:CorpusEntry):string|null=>{
  const memory=/^memory:(\d{1,12})$/.exec(target);if(memory)return byRef.has('memory:'+memory[1])?'memory:'+memory[1]:null;
  const key=target.trim().replace(/\.md$/i,'').replace(/^\.?\//,'').toLowerCase();
  return byPath.get(key)??pick(byBase.get(key.split('/').pop()!),from)??pick(byTitle.get(key),from);
 };
 const directed=new Set<string>();
 const addExplicit=(source:string,target:string,type:'link'|'replaces',label:string|null)=>{
  if(source===target)return;const key=source+'\n'+target;
  if(directed.has(key)){if(type==='replaces'){const existing=edges.find(edge=>edge.source===source&&edge.target===target);if(existing)existing.type='replaces';}return;}
  directed.add(key);explicit.add(edgeKey(source,target));edges.push({source,target,type,weight:1,label});
 };
 for(const entry of entries){
  for(const link of linkTargets(entry.content)){const ref=resolve(link.target,entry);if(ref)addExplicit(entry.ref,ref,link.replaces&&ref.startsWith('memory:')?'replaces':'link',link.label);}
  // The skill's own record of a correction: the newer memory replaces this one.
  if(entry.supersededBy!==null&&byRef.has('memory:'+entry.supersededBy))addExplicit('memory:'+entry.supersededBy,entry.ref,'replaces','superseded');
 }
 // Shared tags: a tag in at most 20% of the entries (and 2..40 of them) links each entry to its nearest neighbours in time.
 const derived=new Map<string,AgentVaultGraphEdge>();
 const total=entries.length,byTag=new Map<string,CorpusEntry[]>();
 for(const entry of entries)for(const raw of new Set(entry.tags.map(tag=>tag.toLowerCase())))if(!provenanceTag(raw)&&raw!==entry.project){const list=byTag.get(raw);if(list)list.push(entry);else byTag.set(raw,[entry]);}
 const neighbours=options.tagNeighbours??2;
 for(const [tag,members] of byTag){
  if(members.length<2||members.length>40||total>=10&&members.length>total*0.2)continue;
  const weight=Math.max(0.15,Math.min(1,Math.log(Math.max(total,3)/members.length)/Math.log(Math.max(total,3))));
  const sorted=[...members].sort((a,b)=>(a.date??'').localeCompare(b.date??'')||a.ref.localeCompare(b.ref));
  sorted.forEach((entry,index)=>{for(let step=1;step<=neighbours&&index+step<sorted.length;step++){
   const other=sorted[index+step]!,key=edgeKey(entry.ref,other.ref);if(explicit.has(key))continue;
   const existing=derived.get(key);
   if(existing&&existing.type==='tag'){existing.weight=Math.min(1,existing.weight+weight/2);existing.label=existing.label&&existing.label.split(', ').length<3?existing.label+', '+tag:existing.label;}
   else if(!existing){const [source,target]=entry.ref<other.ref?[entry.ref,other.ref]:[other.ref,entry.ref];derived.set(key,{source,target,type:'tag',weight:round(weight),label:tag});}
  }});
 }
 // Similar text: the top k most similar entries of each entry above the threshold, where there is no explicit link.
 const k=options.similarK??3,threshold=options.similarThreshold??0.2;
 entries.forEach((entry,index)=>{
  const ranked=[...scoresFor(vectors[index]!,postings,index)].filter(([,score])=>score>=threshold).sort((a,b)=>b[1]-a[1]).slice(0,k);
  for(const [other,score] of ranked){
   const target=entries[other]!,key=edgeKey(entry.ref,target.ref);if(explicit.has(key))continue;
   const existing=derived.get(key);
   if(existing&&existing.type==='similar')existing.weight=round(Math.max(existing.weight,score));
   else if(existing&&existing.type==='tag'&&score>existing.weight){existing.type='similar';existing.label=null;existing.weight=round(Math.min(1,score));}
   else if(!existing){const [source,end]=entry.ref<target.ref?[entry.ref,target.ref]:[target.ref,entry.ref];derived.set(key,{source,target:end,type:'similar',weight:round(Math.min(1,score)),label:null});}
  }
 });
 for(const edge of derived.values())edge.weight=round(edge.weight);
 return [...edges,...derived.values()];
}
const round=(value:number)=>Math.round(value*1000)/1000;

// ---------------------------------------------------------------- selection

const clusterOf=(entry:Pick<CorpusEntry,'project'|'space'|'kind'>)=>(entry.project??entry.space)+':'+entry.kind;
/** The area of the project map an entry belongs to: its project, or `@global` / `@user`. */
export const areaOf=(entry:Pick<CorpusEntry,'project'|'space'>)=>entry.project??(entry.space==='user'?'@user':'@global');
const areaLabel=(area:string)=>area==='@global'?'전역 (shared)':area==='@user'?'사용자 문서':area;

/** Derived facts of a built index, computed once per index: backlinks, degrees, corrections and titles. */
export interface GraphStats {
 /** Explicit links and corrections pointing at an entry. */
 incoming:Map<string,number>;
 /** Every edge of an entry (explicit and derived). */
 degree:Map<string,number>;
 /** Entries that replace an entry (newer corrections), and the entries an entry replaces. */
 replacedBy:Map<string,string[]>;replaces:Map<string,string[]>;
 /** Entries by their normalised title. */
 byTitle:Map<string,CorpusEntry[]>;
}
const statsCache=new WeakMap<GraphIndex,GraphStats>();
export const titleKey=(title:string)=>title.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export function graphStats(index:GraphIndex):GraphStats{
 const cached=statsCache.get(index);if(cached)return cached;
 const incoming=new Map<string,number>(),degree=new Map<string,number>(),replacedBy=new Map<string,string[]>(),replaces=new Map<string,string[]>(),byTitle=new Map<string,CorpusEntry[]>();
 const add=(map:Map<string,string[]>,key:string,value:string)=>{const list=map.get(key);if(!list)map.set(key,[value]);else if(!list.includes(value))list.push(value);};
 for(const edge of index.edges){
  degree.set(edge.source,(degree.get(edge.source)??0)+1);degree.set(edge.target,(degree.get(edge.target)??0)+1);
  if(edge.type==='link'||edge.type==='replaces')incoming.set(edge.target,(incoming.get(edge.target)??0)+1);
  if(edge.type==='replaces'){add(replacedBy,edge.target,edge.source);add(replaces,edge.source,edge.target);}
 }
 for(const entry of index.entries){const key=titleKey(entry.title);if(!key)continue;const list=byTitle.get(key);if(list)list.push(entry);else byTitle.set(key,[entry]);}
 const stats={incoming,degree,replacedBy,replaces,byTitle};statsCache.set(index,stats);return stats;
}
/**
 * The newest entry that replaces `ref`, following corrections of corrections (at most 6 steps), or null when nothing replaces it.
 * The skill's own `supersededBy` and `replaces memory:<id>` lines both count.
 */
export function latestReplacement(index:GraphIndex,ref:string):CorpusEntry|null{
 const {replacedBy}=graphStats(index);let current=ref,found:CorpusEntry|null=null;const seen=new Set([ref]);
 for(let step=0;step<6;step++){
  const next=(replacedBy.get(current)??[]).map(item=>index.byRef.get(item)).filter((item):item is CorpusEntry=>!!item&&!seen.has(item.ref))
   .sort((a,b)=>(b.date??'').localeCompare(a.date??'')||b.ref.localeCompare(a.ref,undefined,{numeric:true}))[0];
  if(!next)break;found=next;seen.add(next.ref);current=next.ref;
 }
 return found;
}
const importance=(stats:GraphStats,ref:string)=>(stats.incoming.get(ref)??0)*2+(stats.degree.get(ref)??0);

/** The project map: one area per project (and the shared/user areas) with sizes, and the links between areas. */
export function overviewOf(index:GraphIndex,candidates:readonly CorpusEntry[],edges:readonly AgentVaultGraphEdge[]):AgentVaultGraphOverview{
 const stats=graphStats(index),areas=new Map<string,AgentVaultGraphArea&{tagCounts:Map<string,number>;members:CorpusEntry[]}>();
 for(const entry of candidates){
  const id=areaOf(entry);let area=areas.get(id);
  if(!area)areas.set(id,area={id,label:areaLabel(id),space:entry.project?'project':entry.space,project:entry.project,counts:{knowledge:0,note:0,journal:0},total:0,lastDate:null,tags:[],hubs:[],tagCounts:new Map(),members:[]});
  area.counts[entry.kind==='knowledge'?'knowledge':entry.kind==='note'?'note':'journal']++;area.total++;
  if(entry.date&&(!area.lastDate||entry.date>area.lastDate))area.lastDate=entry.date;
  for(const tag of new Set(entry.tags.map(item=>item.toLowerCase())))if(!provenanceTag(tag)&&tag!==entry.project)area.tagCounts.set(tag,(area.tagCounts.get(tag)??0)+1);
  if(!journalKinds.has(entry.kind))area.members.push(entry);
 }
 const links=new Map<string,AgentVaultGraphAreaLink>();
 for(const edge of edges){
  const a=index.byRef.get(edge.source),b=index.byRef.get(edge.target);if(!a||!b)continue;
  const x=areaOf(a),y=areaOf(b);if(x===y||!areas.has(x)||!areas.has(y))continue;
  const [source,target]=x<y?[x,y]:[y,x],key=source+'\n'+target;
  let link=links.get(key);if(!link)links.set(key,link={source,target,explicit:0,derived:0,weight:0});
  if(edge.type==='link'||edge.type==='replaces')link.explicit++;else link.derived++;
 }
 const strength=(link:AgentVaultGraphAreaLink)=>link.explicit+link.derived*0.25;
 const max=Math.max(1,...[...links.values()].map(strength));
 for(const link of links.values())link.weight=round(Math.max(0.05,strength(link)/max));
 return {
  areas:[...areas.values()].sort((a,b)=>b.total-a.total||a.id.localeCompare(b.id)).map(({tagCounts,members,...area})=>({...area,
   tags:[...tagCounts].filter(([,count])=>count>1).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,4).map(([tag])=>tag),
   hubs:members.filter(entry=>importance(stats,entry.ref)>0).sort((a,b)=>importance(stats,b.ref)-importance(stats,a.ref)||(b.date??'').localeCompare(a.date??'')).slice(0,3).map(entry=>({ref:entry.ref,title:entry.title}))})),
  // The strongest links first, at most 400, so 70 projects stay readable.
  links:[...links.values()].sort((a,b)=>b.weight-a.weight||a.source.localeCompare(b.source)).slice(0,400),
 };
}

/** The part of the graph a query asks for: filtered, optionally around one entry, capped at `limit` nodes. */
export function selectGraph(index:GraphIndex,query:GraphQuery):AgentVaultGraph{
 const kindsWanted=query.kinds?.length?new Set<string>(query.kinds):null,types=query.edges?.length?new Set<string>(query.edges):null;
 const candidates=index.entries.filter(entry=>(!query.project||entry.project===query.project)&&(!kindsWanted||kindsWanted.has(entry.kind))&&(!query.since||!!entry.date&&entry.date>=query.since));
 const inSet=new Set(candidates.map(entry=>entry.ref));
 if(query.focus){const focus=normalizedRef(query.focus);if(index.byRef.has(focus))inSet.add(focus);}
 const edges=index.edges.filter(edge=>inSet.has(edge.source)&&inSet.has(edge.target)&&(!types||types.has(edge.type))&&edge.weight>=query.minWeight);
 // Notes about the journal only when journal entries are asked for.
 const warnings=[...index.warnings,...!kindsWanted||[...kindsWanted].some(kind=>journalKinds.has(kind))?index.journalWarnings??[]:[]];
 if(query.view==='projects'&&!query.focus){
  return {nodes:[],edges:[],totals:{nodes:index.entries.length,edges:index.edges.length,matched:candidates.length},truncated:false,warnings,builtAt:index.builtAt,projects:index.projects,focus:null,maxNodes:graphMaxNodes,
   overview:overviewOf(index,candidates,edges)};
 }
 const adjacency=new Map<string,string[]>();
 for(const edge of edges){for(const [a,b] of [[edge.source,edge.target],[edge.target,edge.source]] as const){const list=adjacency.get(a);if(list)list.push(b);else adjacency.set(a,[b]);}}
 let chosen:string[],distance=new Map<string,number>();
 const focus=query.focus?normalizedRef(query.focus):null;
 if(focus){
  if(!index.byRef.has(focus))throw new AppError('not_found','그래프에 '+focus+' 항목이 없습니다. 필터를 바꾸거나 새로고침하세요.',404);
  distance.set(focus,0);let frontier=[focus];
  for(let depth=1;depth<=query.depth&&frontier.length;depth++){const next:string[]=[];for(const ref of frontier)for(const other of adjacency.get(ref)??[])if(!distance.has(other)){distance.set(other,depth);next.push(other);}frontier=next;}
  chosen=[...distance.keys()];
 }else chosen=[...inSet];
 const matched=chosen.length;
 const degreeAll=(ref:string)=>adjacency.get(ref)?.length??0;
 const stats=graphStats(index);
 let truncated=false;
 if(chosen.length>query.limit){
  truncated=true;
  chosen.sort((a,b)=>(distance.get(a)??0)-(distance.get(b)??0)||degreeAll(b)-degreeAll(a)||(stats.incoming.get(b)??0)-(stats.incoming.get(a)??0)||(index.byRef.get(b)?.date??'').localeCompare(index.byRef.get(a)?.date??'')||a.localeCompare(b));
  chosen=chosen.slice(0,query.limit);
  warnings.push('조건에 맞는 항목이 '+matched+'개라 연결이 많은 '+query.limit+'개만 그립니다. 프로젝트·종류로 거르거나 한 항목에 초점을 맞추세요.');
 }
 const keep=new Set(chosen),shown=edges.filter(edge=>keep.has(edge.source)&&keep.has(edge.target));
 const degree=new Map<string,number>();for(const edge of shown){degree.set(edge.source,(degree.get(edge.source)??0)+1);degree.set(edge.target,(degree.get(edge.target)??0)+1);}
 const nodes:AgentVaultGraphNode[]=chosen.map(ref=>{const entry=index.byRef.get(ref)!;return {id:ref,title:entry.title,kind:entry.kind,space:entry.space,project:entry.project,date:entry.date,tags:entry.tags.slice(0,12),status:entry.status,degree:degree.get(ref)??0,cluster:clusterOf(entry),incoming:stats.incoming.get(ref)??0};});
 return {nodes,edges:shown,totals:{nodes:index.entries.length,edges:index.edges.length,matched},truncated,warnings,builtAt:index.builtAt,projects:index.projects,focus,maxNodes:graphMaxNodes};
}
const normalizedRef=(ref:string)=>/^\d+$/.test(ref.trim())?'memory:'+ref.trim():ref.trim();

// ---------------------------------------------------------------- the hub of a project

const decisionWords=/결정|방침|원칙|합의|정했|decision|decided|policy/i;
const lessonWords=/교훈|배운 점|실패|주의|하지 말|금지|원인|버그|lesson|learned|failure|failed|gotcha|pitfall|root cause|\bbug\b/i;
const decisionTag=/^(?:decisions?|결정|방침|policy)$/i,lessonTag=/^(?:lessons?|교훈|gotchas?|pitfalls?|postmortem|incident)$/i;
/** A short plain-text excerpt of an entry: no frontmatter, code, headings or `관련:` line. */
export const plainExcerpt=(text:string,max=160)=>{const value=withoutRelatedLine(withoutCode(stripFrontmatter(text))).replace(/^#{1,6}\s.*$/gm,' ').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g,'$2').replace(/\s+/g,' ').trim();return value.length>max?value.slice(0,max-1)+'…':value;};
const byNewest=(a:CorpusEntry,b:CorpusEntry)=>(b.date??'').localeCompare(a.date??'')||b.ref.localeCompare(a.ref,undefined,{numeric:true});

/**
 * The summary of one project (`@global` for the shared area, null for the whole vault) from the cached graph: sizes, the most
 * linked entries, recent memories and documents, decisions, lessons and corrections. Replaced entries are left out of the lists
 * (they appear under corrections), so a reader sees what holds now.
 */
export function hubOf(index:GraphIndex,project:string|null):AgentVaultHub{
 const stats=graphStats(index);
 const members=index.entries.filter(entry=>project===null||(project==='@global'?areaOf(entry)==='@global':entry.project===project));
 if(project&&project!=='@global'&&!members.length&&!index.projects.includes(project))throw new AppError('not_found','그래프에 '+project+' 프로젝트가 없습니다.',404);
 const counts={knowledge:0,note:0,journal:0},tagCounts=new Map<string,number>();let lastDate:string|null=null;
 for(const entry of members){
  counts[entry.kind==='knowledge'?'knowledge':entry.kind==='note'?'note':'journal']++;
  if(entry.date&&(!lastDate||entry.date>lastDate))lastDate=entry.date;
  for(const tag of new Set(entry.tags.map(item=>item.toLowerCase())))if(!provenanceTag(tag)&&tag!==entry.project)tagCounts.set(tag,(tagCounts.get(tag)??0)+1);
 }
 const item=(entry:CorpusEntry,excerpt?:string):AgentVaultHubItem=>({ref:entry.ref,title:entry.title,kind:entry.kind,date:entry.date,project:entry.project,space:entry.space,links:stats.incoming.get(entry.ref)??0,
  excerpt:excerpt??plainExcerpt(entry.content),replacedBy:latestReplacement(index,entry.ref)?.ref??null});
 const current=members.filter(entry=>!journalKinds.has(entry.kind)&&entry.status!=='superseded'&&entry.status!=='archived'&&!stats.replacedBy.has(entry.ref));
 const related=new Map<string,number>();
 if(project){
  const inside=new Set(members.map(entry=>entry.ref));
  for(const edge of index.edges){
   const a=inside.has(edge.source),b=inside.has(edge.target);if(a===b)continue;
   const other=index.byRef.get(a?edge.target:edge.source);if(!other)continue;
   const area=areaOf(other);if(area!==project)related.set(area,(related.get(area)??0)+1);
  }
 }
 return {project,label:project===null?'vault 전체':areaLabel(project),builtAt:index.builtAt,counts,lastDate,
  tags:[...tagCounts].filter(([,count])=>count>1).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,12).map(([tag,count])=>({tag,count})),
  hubs:current.filter(entry=>importance(stats,entry.ref)>0).sort((a,b)=>importance(stats,b.ref)-importance(stats,a.ref)||byNewest(a,b)).slice(0,8).map(entry=>item(entry)),
  recent:[...current].sort(byNewest).slice(0,8).map(entry=>item(entry)),
  decisions:current.filter(entry=>entry.docType==='decision'||entry.tags.some(tag=>decisionTag.test(tag))||decisionWords.test(entry.title)).sort(byNewest).slice(0,6).map(entry=>item(entry)),
  lessons:current.filter(entry=>entry.tags.some(tag=>lessonTag.test(tag))||lessonWords.test(entry.title)).sort(byNewest).slice(0,6).map(entry=>item(entry)),
  corrections:members.filter(entry=>stats.replaces.has(entry.ref)).sort(byNewest).slice(0,6).map(entry=>item(entry,'대체: '+(stats.replaces.get(entry.ref)??[]).map(ref=>ref+(index.byRef.get(ref)?' ('+index.byRef.get(ref)!.title.slice(0,60)+')':'')).join(', '))),
  related:[...related].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,6).map(([area,links])=>({project:area,links})),
 };
}

// ---------------------------------------------------------------- the cached graph

/**
 * The knowledge graph of the vault, built from the skill's own listings (project_list, history, doc_list, doc_read) and cached.
 * The cache is dropped when AgentOS writes to the vault (invalidate) and when the vault folder changes underneath it (a cheap
 * fingerprint of file sizes and modification times, checked at most every few seconds), so writes by agents and hooks show up too.
 * Unchanged documents are not read again.
 */
export class AgentVaultGraphIndex {
 private current:GraphIndex|undefined;
 private building:Promise<GraphIndex>|undefined;
 private dirty=true;
 private checkedAt=0;
 private print:string|null=null;
 private readonly documents=new Map<string,{key:string;entry:CorpusEntry}>();
 /** The journal of the last build per namespace and kind, newest first (journal entries are immutable). */
 private readonly journals=new Map<string,{rows:CorpusEntry[];capped:boolean}>();
 private readonly checkEveryMs:number;
 constructor(private readonly vault:GraphBackend,options:{checkEveryMs?:number}={}){this.checkEveryMs=options.checkEveryMs??3000;}

 /** Something was written: the next read builds the graph again. */
 invalidate(){this.dirty=true;}
 /** The cached graph without building, if there is one. */
 get cached(){return this.current;}

 /**
  * The graph, rebuilt when stale. With `maxWaitMs`, a rebuild that takes longer answers with the previous graph (or undefined when
  * there is none yet) while the rebuild continues in the background.
  */
 async index(options:{maxWaitMs?:number;force?:boolean}={}):Promise<GraphIndex|undefined>{
  if(options.force)this.dirty=true;
  if(!this.dirty&&this.current){
   if(Date.now()-this.checkedAt<this.checkEveryMs)return this.current;
   const print=await this.fingerprint();this.checkedAt=Date.now();
   if(print!==null&&print===this.print)return this.current;
   if(print===null&&Date.now()-Date.parse(this.current.builtAt)<30_000)return this.current;
  }
  this.building??=this.build().finally(()=>{this.building=undefined;});
  const building=this.building;
  if(options.maxWaitMs===undefined)return building;
  building.catch(()=>{/* reported to the caller that waits without a deadline */});
  let timer:NodeJS.Timeout|undefined;
  const late=new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),options.maxWaitMs);});
  try{return (await Promise.race([building,late]))??this.current;}catch{return this.current;}finally{clearTimeout(timer);}
 }
 async graph(query:GraphQuery):Promise<AgentVaultGraph>{
  const index=await this.index({force:query.refresh==='1'});
  return selectGraph(index!,query);
 }

 /**
  * Entries most related to a text that is about to be stored: TF-IDF cosine against the graph's vectors, same project first.
  * `duplicate` is the ref of an entry with exactly this title and body, if any (then nothing should be linked).
  */
 related(index:GraphIndex,input:{title:string;content:string;project?:string|null},options:{limit?:number;threshold?:number;kinds?:readonly AgentVaultKind[];exclude?:readonly string[]}={}):{matches:{ref:string;title:string;kind:AgentVaultKind;score:number}[];duplicate:string|null;near:{ref:string;title:string;score:number;same:boolean}|null}{
  const body=normalize(withoutRelatedLine(input.content)),title=input.title.trim();
  // An entry stored earlier with its own `관련:` line is still the same entry.
  const duplicate=index.entries.find(entry=>entry.title.trim()===title&&normalize(withoutRelatedLine(entry.content))===body)?.ref??null;
  if(duplicate)return {matches:[],duplicate,near:null};
  const vector=weigh(countTerms(termsOf(input)),index.idf,Math.log(index.entries.length+1));
  const allowed=new Set<string>(options.kinds??['knowledge','note']),exclude=new Set(options.exclude??[]);
  const scores=scoresFor(vector,index.postings,-1);
  const ranked=[...scores].map(([position,score])=>{const entry=index.entries[position]!;return {entry,score:score+(input.project&&entry.project===input.project?0.03:0)};})
   .filter(({entry,score})=>allowed.has(entry.kind)&&!exclude.has(entry.ref)&&entry.status!=='superseded'&&entry.status!=='archived'&&score>=(options.threshold??0.22))
   .sort((a,b)=>b.score-a.score).slice(0,options.limit??3);
  return {matches:ranked.map(({entry,score})=>({ref:entry.ref,title:entry.title,kind:entry.kind,score:round(score)})),duplicate:null,near:nearDuplicate(index,input,scores)};
 }
 /** The summary of a project (`@global`, or null for the whole vault) from the graph. */
 async hub(project:string|null,options:{refresh?:boolean}={}):Promise<AgentVaultHub>{
  const index=await this.index({force:options.refresh===true});
  return hubOf(index!,project);
 }

 private async build():Promise<GraphIndex>{
  this.dirty=false;
  try{
   const {entries,warnings,projects,journalWarnings}=await this.collect();
   // Taken after collecting: the skill's `history` records a read of every durable memory it returns (read_count in its
   // database), so a fingerprint taken before would always differ and every check would rebuild the graph again.
   const print=await this.fingerprint();
   const {vectors,postings,idf}=vectorize(entries);
   const edges=buildEdges(entries,vectors,postings);
   this.current={entries,byRef:new Map(entries.map(entry=>[entry.ref,entry])),edges,builtAt:new Date().toISOString(),warnings,projects,vectors,postings,idf,journalWarnings};
   this.print=print;this.checkedAt=Date.now();
   return this.current;
  }catch(error){this.dirty=true;throw error;}
 }

 private async collect():Promise<{entries:CorpusEntry[];warnings:string[];projects:string[];journalWarnings:string[]}>{
  const vault=this.vault,warnings:string[]=[],journalWarnings:string[]=[],entries:CorpusEntry[]=[];
  const listed=await vault.tool('project_list',{});
  const projects=(Array.isArray(listed.projects)?listed.projects as Row[]:[]).map(project=>String(project.id)).filter(id=>/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(id)).sort();
  const included=projects.slice(0,caps.projects);
  if(projects.length>caps.projects)warnings.push('프로젝트가 '+projects.length+'개라 앞의 '+caps.projects+'개만 그래프에 넣었습니다.');
  const namespaces:Row[]=[...included.map(project=>({scope:'project',project})),{scope:'global'}];
  const nsName=(ns:Row)=>ns.project?String(ns.project):'전역';
  // Ten per page: the skill bounds each record of a page to 20000/limit characters (at most 2000), and links must be in that part.
  const page=async(ns:Row,kind:string,offset:number)=>{const body=await vault.tool('history',{...ns,kind,limit:10,offset});const rows=Array.isArray(body.records)?body.records as Row[]:[];return {rows:rows.flatMap(row=>{const review=kind==='log'?reviewWorkJournal(row):null;if(review?.archived)return [];const entry=recordEntry(review?{...row,content:review.content}:row);return entry?[entry]:[];}),more:body.hasMore===true&&rows.length>0};};
  // 1. Durable memories of every namespace first: they are what agents recall, so the journal can never crowd them out.
  const knowledgeCut:string[]=[];
  for(const ns of namespaces){
   let taken=0;
   for(let offset=0;offset<caps.knowledge&&entries.length<caps.total;offset+=10){
    const {rows,more}=await page(ns,'knowledge',offset);
    for(const entry of rows){entries.push(entry);taken++;}
    if(!more)break;
    if(taken>=caps.knowledge){knowledgeCut.push(nsName(ns));break;}
   }
  }
  if(knowledgeCut.length)warnings.push('기억이 많아 '+someOf(knowledgeCut)+'의 기억은 최근 '+caps.knowledge+'개만 그래프에 넣었습니다.');
  // 2. Documents: the shared knowledge, the user's notes and every project, read again only when changed.
  const listings:Row[]=[{scope:'shared'},{scope:'user'},...included.map(project=>({scope:'project',project}))];
  const paths=new Map<string,{title:string;key:string}>();
  const documentsCut:string[]=[];
  for(const args of listings){
   const body=await vault.tool('doc_list',{...args,limit:500}).catch(()=>({notes:[]}) as Row);
   if(body.truncated===true)documentsCut.push(args.project?String(args.project):args.scope==='user'?'user/':'shared/');
   for(const note of Array.isArray(body.notes)?body.notes as Row[]:[]){
    const path=str(note.path);if(!path||!graphDocument(path)||paths.has(path))continue;
    paths.set(path,{title:str(note.title)??path,key:String(note.updated??'')+':'+String(note.bytes??'')});
   }
  }
  if(documentsCut.length)warnings.push(someOf(documentsCut)+'의 문서가 많아 목록의 앞 500개만 그래프에 넣었습니다.');
  const wanted=[...paths].slice(0,caps.documents);
  if(paths.size>caps.documents)warnings.push('문서가 '+paths.size+'개라 '+caps.documents+'개만 그래프에 넣었습니다.');
  for(const path of [...this.documents.keys()])if(!paths.has(path))this.documents.delete(path);
  const stale=wanted.filter(([path,info])=>this.documents.get(path)?.key!==info.key);
  for(let start=0;start<stale.length;start+=6){
   await Promise.all(stale.slice(start,start+6).map(async([path,info])=>{
    try{
     const body=await vault.tool('doc_read',{path,maxChars:caps.docReadChars});
     const frontmatter=typeof body.frontmatter==='object'&&body.frontmatter?body.frontmatter as Row:{};
     const content=String(body.content??'');
     this.documents.set(path,{key:info.key,entry:{ref:path,kind:'note',title:str(frontmatter.title)?.replace(/^"|"$/g,'')||info.title,content:stripFrontmatter(content),space:spaceOfPath(path),project:projectOfPath(path),
      date:str(frontmatter.updated)??null,tags:frontmatterTags(frontmatter.tags),status:str(frontmatter.status)??null,supersededBy:null,slug:null,truncated:body.truncated===true,docType:str(frontmatter.type)?.replace(/^"|"$/g,'')??null}});
    }catch{this.documents.delete(path);}
   }));
  }
  for(const [path] of wanted){const cached=this.documents.get(path);if(cached&&entries.length<caps.total)entries.push(cached.entry);}
  // 3. The journal with what is left, shared fairly between the namespaces (at least journalFloor, at most journal each).
  const share=Math.max(caps.journalFloor,Math.min(caps.journal,Math.floor((caps.total-entries.length)/Math.max(1,namespaces.length))));
  const journalCut:string[]=[],keys=new Set<string>();
  for(const ns of namespaces){
   let left=share;
   for(const kind of ['log','worktree','handoff'] as const){
    if(left<=0||entries.length>=caps.total)break;
    const key=nsName(ns)+'\n'+kind;keys.add(key);
    const {rows,capped}=await this.journal(key,left,offset=>page(ns,kind,offset));
    const room=rows.slice(0,Math.max(0,caps.total-entries.length));
    entries.push(...room);left-=room.length;
    if(capped||room.length<rows.length)journalCut.push(nsName(ns));
   }
  }
  for(const key of [...this.journals.keys()])if(!keys.has(key))this.journals.delete(key);
  if(journalCut.length)journalWarnings.push('작업 기록은 프로젝트마다 최근 '+share+'개까지만 넣었습니다 ('+someOf([...new Set(journalCut)])+'). 한 프로젝트를 고르면 그 프로젝트의 기록만 봅니다.');
  if(entries.length>=caps.total)warnings.push('항목이 많아 '+caps.total+'개까지만 그래프에 넣었습니다.');
  return {entries,warnings,projects,journalWarnings};
 }

 /**
  * The newest `cap` journal entries of one namespace and kind. Journal entries never change, so a rebuild reads only the pages
  * that are new since the last build: once a whole page is already known, the rest is taken from the previous build.
  */
 private async journal(key:string,cap:number,read:(offset:number)=>Promise<{rows:CorpusEntry[];more:boolean}>):Promise<{rows:CorpusEntry[];capped:boolean}>{
  const previous=this.journals.get(key),known=new Map((previous?.rows??[]).map((entry,position)=>[entry.ref,position]));
  const rows:CorpusEntry[]=[],seen=new Set<string>();let capped=false;
  for(let offset=0;offset<cap;offset+=10){
   const {rows:found,more}=await read(offset);
   for(const entry of found)if(!seen.has(entry.ref)){seen.add(entry.ref);rows.push(entry);}
   // A previous build cut at a smaller share has no tail long enough: read on.
   if(previous&&found.length&&found.every(entry=>known.has(entry.ref))&&(!previous.capped||previous.rows.length>=cap)){
    for(const entry of previous.rows.slice(known.get(found[found.length-1]!.ref)!+1))if(!seen.has(entry.ref)){seen.add(entry.ref);rows.push(entry);}
    capped=rows.length>cap||previous.capped;break;
   }
   if(!more)break;
   if(rows.length>=cap){capped=true;break;}
  }
  const result={rows:rows.slice(0,cap),capped:capped||rows.length>cap};
  this.journals.set(key,result);
  return result;
 }

 /** Sizes and modification times of the vault's Markdown and database files, or null when the folder is not readable. */
 private async fingerprint():Promise<string|null>{
  const root=this.vault.vaultPath;if(!root)return null;
  let count=0,bytes=0,latest=0;
  const walk=async(dir:string,depth:number):Promise<void>=>{
   if(depth>12||count>50_000)return;
   let items;try{items=await readdir(dir,{withFileTypes:true});}catch{return;}
   for(const item of items){
    if(item.name.startsWith('.')||item.name==='node_modules')continue;
    const full=join(dir,item.name);
    if(item.isDirectory())await walk(full,depth+1);
    else if(item.isFile()&&item.name.endsWith('.md')){try{const info=await stat(full);count++;bytes+=info.size;latest=Math.max(latest,info.mtimeMs);}catch{/* removed meanwhile */}}
   }
  };
  try{await stat(root);}catch{return null;}
  for(const area of ['projects','shared','user'])await walk(join(root,area),0);
  const database=await Promise.all(['memory.db','memory.db-wal'].map(name=>stat(join(root,'.agent-vault',name)).then(info=>info.size+':'+info.mtimeMs,()=>'-')));
  return [count,bytes,latest,...database].join('|');
 }
}

const normalize=(text:string)=>stripFrontmatter(text).normalize('NFC').replace(/\r\n?/g,'\n').trim();
/** A text compared loosely: case, spacing, punctuation and the `관련:` line do not count; letters and digits do. */
export const looseText=(text:string)=>normalize(withoutRelatedLine(text)).toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
/**
 * An existing memory or document of the same project that is very close to a new entry: `same` when the text is identical apart
 * from case, spacing and punctuation (storing it again adds nothing), otherwise the same title with nearly the same terms
 * (cosine ≥ 0.9), which may still differ in a number or a name and so is only linked, never dropped. Replaced entries never count.
 */
function nearDuplicate(index:GraphIndex,input:{title:string;content:string;project?:string|null},scores:Map<number,number>):{ref:string;title:string;score:number;same:boolean}|null{
 const loose=looseText(input.content),key=titleKey(input.title);let best:{ref:string;title:string;score:number;same:boolean}|null=null;
 const length=input.content.length;
 for(const [position,score] of scores){
  const entry=index.entries[position]!;
  if(journalKinds.has(entry.kind)||entry.status==='superseded'||entry.status==='archived'||(input.project??null)!==entry.project)continue;
  // The same text may come with another title: compare texts of about the same length whatever their score.
  const same=!entry.truncated&&loose.length>0&&Math.abs(entry.content.length-length)<=length*0.3+20&&looseText(entry.content)===loose;
  const close=same||score>=0.9&&titleKey(entry.title)===key;
  if(close&&(!best||Number(same)>Number(best.same)||same===best.same&&score>best.score))best={ref:entry.ref,title:entry.title,score:round(Math.min(1,score)),same};
 }
 return best;
}
/** A text without the `관련: …` line automatic linking appends as its last paragraph. */
export const withoutRelatedLine=(text:string)=>text.replace(/^관련: [^\n]*\n+/,'').replace(/\n+관련: [^\n]*\s*$/,'');
function recordEntry(row:Row):CorpusEntry|null{
 const id=row.id,title=str(row.title);
 if(typeof id!=='number'||title===undefined)return null;
 const kind=str(row.kind)??'knowledge';
 return {ref:'memory:'+id,kind:(kinds.has(kind)?kind:'knowledge') as AgentVaultKind,title,content:stripKindLine(String(row.content??'')),space:row.scope==='global'?'global':'project',project:str(row.project)??null,
  date:str(row.eventDate)??str(row.createdAt)?.slice(0,10)??null,tags:Array.isArray(row.tags)?row.tags.filter((tag):tag is string=>typeof tag==='string'):[],status:str(row.status)??null,
  supersededBy:typeof row.supersededBy==='number'?row.supersededBy:null,slug:str(row.slug)??null,truncated:row.truncated===true};
}
