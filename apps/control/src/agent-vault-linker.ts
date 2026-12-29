import {AppError} from '@agent-os/contracts';
import type {AgentVaultKind} from '@agent-os/contracts/agent-vault';
import {hubOf,latestReplacement,looseText,type AgentVaultGraphIndex,type GraphIndex} from './agent-vault-graph.ts';
import {hubNote,hubRef,hubText,namedProject,rankRecall,replacedLine} from './agent-vault-recall.ts';
import {agentProject,type MemoryReadResult,type NativeMemory} from './native-memory.ts';

/** An existing entry a new one should link to. */
export interface LinkSuggestion {ref:string;title:string;kind:AgentVaultKind;score:number}
/** An existing entry very close to a new one: `same` when only case, spacing or punctuation differ. */
export interface NearDuplicate {ref:string;title:string;score:number;same:boolean}
/** Where the `관련:` line goes: always last (documents, read in full), or first when the entry is long (durable records). */
export type RelatedPosition='end'|'auto';

const cleanTitle=(title:string)=>title.replace(/memory:\d+/g,'').replace(/[[\]|#\r\n]+/g,' ').replace(/\s+/g,' ').trim().slice(0,80);
/**
 * The line that links a new entry to related ones, in the forms the skill and Obsidian read as links: `[[path|title]]` for a
 * document and a `memory:<id>` citation for a durable memory.
 */
export function relatedLine(links:readonly LinkSuggestion[]):string{
 return '관련: '+links.map(link=>link.ref.startsWith('memory:')?link.ref+(cleanTitle(link.title)?' ('+cleanTitle(link.title)+')':''):'[['+link.ref.replace(/\.md$/i,'')+(cleanTitle(link.title)?'|'+cleanTitle(link.title):'')+']]').join(' · ');
}
/**
 * The content with its `관련:` line: the last paragraph, or for a long durable record the first one, because the skill's listings
 * show a record only up to 2000 characters and the line must be where the graph (and anyone skimming) can see it.
 */
export function withRelatedLine(content:string,links:readonly LinkSuggestion[],position:RelatedPosition='auto'):string{
 if(!links.length)return content;
 const line=relatedLine(links);
 return position==='auto'&&content.length>1800?line+'\n\n'+content.replace(/^\s+/,''):content.trimEnd()+'\n\n'+line;
}
const cites=(content:string,ref:string)=>ref.startsWith('memory:')?new RegExp('(?<![\\w:])'+ref+'(?!\\d)').test(content):content.toLowerCase().includes(ref.replace(/\.md$/i,'').toLowerCase());

/**
 * Automatic links for new entries. Agent Vault keeps links only as text (`[[wikilinks]]` and `memory:<id>` citations; it has no
 * relation API) and durable memories and journal entries are immutable, so links are written exactly once: a `관련:` line added to
 * the new entry before it is stored. Existing entries are never rewritten; their side of the connection is the backlink the graph
 * derives. Suggestions come from the cached vault graph (TF-IDF over titles and bodies) and point only at durable memories and
 * documents, not at journal entries. The skill's own `similar` search is not used here because it counts as a read of every hit.
 * When the graph is not ready within `maxWaitMs`, the entry is stored without links; exact duplicates get none either, so the
 * skill can still recognise them. A very close existing entry (`near`) is always the first link, so the two are connected.
 */
export class AgentVaultLinker {
 private refreshedAt=0;
 constructor(private readonly graph:AgentVaultGraphIndex,private readonly options:{maxWaitMs?:number;limit?:number;threshold?:number;refreshEveryMs?:number}={}){}

 async suggest(input:{title:string;content:string;project?:string|null},options:{wait?:boolean}={}):Promise<{links:LinkSuggestion[];duplicate:string|null;near:NearDuplicate|null}>{
  try{
   const index=(options.wait===false?this.current():undefined)??await this.graph.index({maxWaitMs:this.options.maxWaitMs??3000});
   if(!index)return {links:[],duplicate:null,near:null};
   const limit=this.options.limit??3;
   const {matches,duplicate,near}=this.graph.related(index,input,{limit:limit+5,...this.options.threshold!==undefined?{threshold:this.options.threshold}:{}});
   const links=matches.filter(match=>!cites(input.content,match.ref));
   // The close one first: the graph then shows the two side by side, and a reader sees the older one.
   if(near&&!near.same&&!cites(input.content,near.ref)&&!links.some(link=>link.ref===near.ref))links.unshift({ref:near.ref,title:near.title,kind:near.ref.startsWith('memory:')?'knowledge':'note',score:near.score});
   return {links:links.slice(0,limit),duplicate,near};
  }catch{return {links:[],duplicate:null,near:null};}
 }
 /** The content to store: the original, plus a `관련:` line when there are related entries. */
 async link(input:{title:string;content:string;project?:string|null},position:RelatedPosition='auto',options:{wait?:boolean}={}):Promise<{content:string;links:LinkSuggestion[];duplicate:string|null;near:NearDuplicate|null}>{
  const {links,duplicate,near}=await this.suggest(input,options);
  return {content:withRelatedLine(input.content,links,position),links,duplicate,near};
 }
 /** A write happened: the graph is rebuilt on its next use. */
 written(){this.graph.invalidate();}
 /**
  * The graph as it is now, without waiting: the last build even when a write made it stale. A (re)build starts in the background
  * when there is none yet, else at most every `refreshEveryMs` (10 min): a build lists every durable memory through the skill's
  * `history`, which the skill counts as a read, so agents' searches and notes must not rebuild it after every write.
  */
 current():GraphIndex|undefined{
  const current=this.graph.cached;
  if(!current||Date.now()-this.refreshedAt>(this.options.refreshEveryMs??600_000)){this.refreshedAt=Date.now();void this.graph.index({maxWaitMs:0}).catch(()=>undefined);}
  return current;
 }
 /** The graph, waiting for a build at most `maxWaitMs`. */
 async ready(maxWaitMs=5000):Promise<GraphIndex|undefined>{try{return await this.graph.index({maxWaitMs});}catch{return undefined;}}
}

/**
 * The native agent's memory with the graph's help, everything else passed through unchanged:
 * - memory_search: more candidates from the skill, ranked again (match, recency, backlinks), near-identical results folded together,
 *   the newest correction put in front of a replaced memory, and a project's hub (`hub:<project>`) when the search names a project
 *   and there is room.
 * - memory_remember (durable notes, documents, journal entries) and the journal of finished runs: a `관련:` line to the most related
 *   existing notes. A note that only repeats an existing one (same text apart from case, spacing and punctuation, same project) is
 *   not stored again: the existing ref comes back with `created: false`.
 * - vault_read: `hub:<project>` (or `hub:global`, `hub:all`) reads the summary of a project; a replaced memory starts with a line
 *   naming its newest replacement.
 */
export function withAutoLinks(memory:NativeMemory,linker:AgentVaultLinker):NativeMemory{
 const recent:{project:string|null;loose:string;ref:string}[]=[];
 const linked:NativeMemory={
  status:()=>memory.status(),
  search:async(query,limit=5,options)=>{
   const index=linker.current();
   if(!index)return memory.search(query,limit,options);
   // Twice as many candidates as asked for (at most 20): the ranking needs something to choose from.
   const notes=await memory.search(query,Math.min(20,Math.max(limit*2,limit+3)),options);
   const ranked=rankRecall(notes,index,{query,limit});
   const project=options?.mode==='regex'?null:namedProject(query,index);
   if(project&&ranked.length<limit&&!ranked.some(note=>note.ref==='hub:'+project))try{ranked.push(hubNote(index,project));}catch{/* no hub */}
   return ranked;
  },
  remember:async input=>{
   const position=input.kind==='note'?'end':'auto',project=input.scope==='global'?null:input.project??agentProject;
   // The same text again: nothing new to keep; the existing entry is the answer. Recent writes count too (the graph may be older).
   const loose=looseText(input.content),again=input.kind!=='log'&&loose?recent.find(item=>item.project===project&&item.loose===loose):undefined;
   if(again)return {ref:again.ref,created:false,duplicateOf:again.ref};
   const {content,near}=await linker.link({title:input.title,content:input.content,project},position,{wait:false});
   if(input.kind!=='log'&&near?.same)return {ref:near.ref,created:false,duplicateOf:near.ref};
   try{
    const result=await memory.remember({...input,content});
    const ref=typeof (result as {ref?:unknown}|undefined)?.ref==='string'?(result as {ref:string}).ref:'';
    if(ref&&input.kind!=='log'){recent.push({project,loose,ref});if(recent.length>50)recent.shift();}
    return near&&typeof result==='object'&&result!==null?{...result as object,similarTo:near.ref}:result;
   }finally{linker.written();}
  },
  record:async input=>{
   // Automatic run entries have exactly three fields; adding links would corrupt that format.
   if(/^run-[0-9a-f]{32}$/.test(input.slug)){try{await memory.record(input);}finally{linker.written();}return;}
   // Run journals are written after every run: link from the graph as it is, never wait for a build.
   const {content}=await linker.link({title:input.title,content:input.content,project:agentProject},'auto',{wait:false});
   try{await memory.record({...input,content});}finally{linker.written();}
  },
 };
 const read=memory.read?.bind(memory);
 if(read)linked.read=async(ref,options)=>{
  const hub=hubRef(ref);
  if(hub!==undefined){
   const index=linker.current()??await linker.ready();
   if(!index)throw new AppError('memory_unavailable','Agent Vault 그래프를 아직 만드는 중입니다. 잠시 뒤 다시 읽으세요.',503,true);
   const summary=hubOf(index,hub);
   return {ref:hub===null?'hub:all':'hub:'+hub.replace(/^@/,''),title:summary.label+' 요약',content:hubText(summary),kind:'note',date:summary.lastDate,scope:'document',project:hub&&hub!=='@global'?hub:null,tags:[],truncated:false} satisfies MemoryReadResult;
  }
  const note=await read(ref,options);
  const index=linker.current(),newer=index?latestReplacement(index,note.ref):null;
  return newer?{...note,content:replacedLine(newer)+'\n\n'+note.content}:note;
 };
 return linked;
}
