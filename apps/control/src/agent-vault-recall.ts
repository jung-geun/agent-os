import type {AgentVaultHub} from '@agent-os/contracts/agent-vault';
import {graphStats,hubOf,latestReplacement,looseText,terms,titleKey,type CorpusEntry,type GraphIndex} from './agent-vault-graph.ts';
import type {MemoryNote} from './native-memory.ts';

/*
 * Better recall for agents on top of the skill's own search: the skill finds candidates (keyword, similar or regex), and the
 * cached vault graph ranks them again by how well they match, how recent and how linked they are, folds near-identical results
 * together and puts the newest correction in front of a memory that was replaced. Nothing here writes to the vault.
 */

const dayMs=86_400_000;
const sourceWeight:Record<MemoryNote['kind'],number>={knowledge:1,note:0.85,log:0.7};
const positions=new WeakMap<GraphIndex,Map<string,number>>();
const positionOf=(index:GraphIndex,ref:string)=>{let map=positions.get(index);if(!map){map=new Map(index.entries.map((entry,position)=>[entry.ref,position]));positions.set(index,map);}return map.get(ref);};
const cosine=(a:Map<string,number>,b:Map<string,number>)=>{const [small,large]=a.size<b.size?[a,b]:[b,a];let sum=0;for(const [term,weight] of small){const other=large.get(term);if(other)sum+=weight*other;}return sum;};
const kindOf=(entry:CorpusEntry):MemoryNote['kind']=>entry.kind==='knowledge'||entry.kind==='note'?entry.kind:'log';

interface Scored {note:MemoryNote;score:number;newer:CorpusEntry|null;similar:string[]}

/** True when two results say the same: the same ref, the same text apart from spacing and case, or nearly the same terms. */
function same(a:MemoryNote,b:MemoryNote,index:GraphIndex|undefined):boolean{
 if(a.ref&&a.ref===b.ref)return true;
 const looseA=looseText(a.content),looseB=looseText(b.content);
 if(looseA.length>=8&&(looseA===looseB||looseA.slice(0,400)===looseB.slice(0,400)))return true;
 if(!index||!a.ref||!b.ref)return false;
 const x=positionOf(index,a.ref),y=positionOf(index,b.ref);if(x===undefined||y===undefined)return false;
 const similarity=cosine(index.vectors[x]!,index.vectors[y]!);
 return similarity>=0.92||titleKey(a.title)===titleKey(b.title)&&a.kind===b.kind&&similarity>=0.8;
}

/** A memory of the graph as a search result. */
export function noteOfEntry(entry:CorpusEntry,lead?:string):MemoryNote{
 const content=entry.content.length>1500?entry.content.slice(0,1500)+'…':entry.content;
 return {title:entry.title,content:(lead?lead+'\n':'')+content,kind:kindOf(entry),date:entry.date,ref:entry.ref,scope:entry.kind==='note'?'document':entry.space==='global'?'global':'project',project:entry.project};
}
/** The line in front of a replaced memory: which newer one holds now. */
export const replacedLine=(newer:CorpusEntry)=>'⚠️ 이 기록은 '+newer.ref+(newer.date?' ('+newer.date+')':'')+' ‘'+newer.title.slice(0,80)+'’(으)로 대체되었습니다. 최신 기록을 따르세요.';

/**
 * Search results ranked again for an agent. Score: the skill's own order within each source (memories before documents before the
 * journal), the share of query terms in the title and body, recency (half weight after about two months), backlinks in the graph,
 * and a penalty for replaced or archived entries. Near-identical results are folded into the first (`비슷한 기록:` line). When a
 * memory was replaced, its newest replacement is put right in front of it, so the agent sees what holds now.
 */
export function rankRecall(notes:readonly MemoryNote[],index:GraphIndex|undefined,options:{query:string;limit:number;now?:number}):MemoryNote[]{
 const now=options.now??Date.now(),wanted=[...new Set(terms(options.query))],stats=index?graphStats(index):undefined;
 const counters={knowledge:0,note:0,log:0};
 const scored:Scored[]=notes.map(note=>{
  const rank=counters[note.kind]++,entry=note.ref?index?.byRef.get(note.ref):undefined;
  let score=sourceWeight[note.kind]/(1+rank*0.35);
  if(wanted.length){
   const title=new Set(terms(note.title)),body=new Set(terms(note.content.slice(0,6000)));let hits=0,titleHits=0;
   for(const term of wanted){if(title.has(term)||body.has(term))hits++;if(title.has(term))titleHits++;}
   score+=0.6*hits/wanted.length+0.3*titleHits/wanted.length;
  }
  const date=note.date??entry?.date??null,age=date?(now-Date.parse(date))/dayMs:Number.NaN;
  if(Number.isFinite(age))score+=0.2*Math.exp(-Math.max(0,age)/90);
  if(stats&&note.ref)score+=0.15*Math.min(1,Math.log1p(stats.incoming.get(note.ref)??0)/Math.log(8));
  const newer=index&&note.ref?latestReplacement(index,note.ref):null;
  if(newer||entry?.status==='superseded')score-=0.5;
  if(entry?.status==='archived')score-=0.3;
  return {note,score,newer,similar:[]};
 });
 scored.sort((a,b)=>b.score-a.score);
 const kept:Scored[]=[];
 for(const item of scored){const twin=kept.find(other=>same(other.note,item.note,index));if(twin){if(item.note.ref)twin.similar.push(item.note.ref);}else kept.push(item);}
 const out:MemoryNote[]=[],refs=new Set(kept.flatMap(item=>item.note.ref?[item.note.ref]:[]));
 for(const item of kept){
  if(item.newer&&!refs.has(item.newer.ref)){refs.add(item.newer.ref);out.push(noteOfEntry(item.newer,'↳ '+item.note.ref+'을(를) 대체한 최신 기록'));}
  const replaces=item.note.ref&&stats?stats.replaces.get(item.note.ref)??[]:[];
  const lead=[...item.newer?[replacedLine(item.newer)]:[],...replaces.length?['(정정: '+replaces.slice(0,3).join(', ')+'을(를) 대체함)']:[]];
  const tail=item.similar.length?'\n(비슷한 기록: '+item.similar.slice(0,3).join(', ')+')':'';
  out.push(lead.length||tail?{...item.note,content:(lead.length?lead.join('\n')+'\n':'')+item.note.content+tail}:item.note);
 }
 return out.slice(0,options.limit);
}

/** The project a search names, if the graph knows it: `agentos-next 배포` names agentos-next. */
export function namedProject(query:string,index:GraphIndex):string|null{
 const words=new Set(query.toLowerCase().split(/[^a-z0-9-]+/).filter(word=>word.length>=3));
 return index.projects.find(project=>words.has(project))??null;
}

/** A hub as Markdown for agents (`vault_read hub:<project>`). */
export function hubText(hub:AgentVaultHub):string{
 const ref=hub.project===null?'hub:all':'hub:'+hub.project;
 const section=(title:string,items:AgentVaultHub['hubs'])=>items.length?['','## '+title,...items.map(item=>'- '+item.ref+' · '+item.title+(item.date?' ('+item.date+')':'')+(item.links?' · 링크 '+item.links:'')+(item.excerpt?' — '+item.excerpt:'')+(item.replacedBy?' · 대체됨 → '+item.replacedBy:''))]:[];
 return ['# '+hub.label+' 요약 ('+ref+')','기억 '+hub.counts.knowledge+' · 문서 '+hub.counts.note+' · 작업 기록 '+hub.counts.journal+(hub.lastDate?' · 마지막 '+hub.lastDate:''),
  ...hub.tags.length?['주요 태그: '+hub.tags.map(tag=>tag.tag+'('+tag.count+')').join(', ')]:[],
  ...section('가장 많이 연결된 항목',hub.hubs),...section('최근 기억·문서',hub.recent),...section('결정',hub.decisions),...section('교훈·주의',hub.lessons),...section('정정',hub.corrections),
  ...hub.related.length?['','## 연결된 프로젝트',...hub.related.map(item=>'- '+item.project+' (연결 '+item.links+')')]:[],
  '','vault_read로 각 ref를 엽니다. 요약은 그래프(빌드 '+hub.builtAt+')에서 계산했고, 대체된 기록은 목록에서 뺐습니다.'].join('\n');
}
/** `hub:<project>`, `hub:global` or `hub:all` as the hub it names, or undefined for any other ref. */
export function hubRef(ref:string):string|null|undefined{
 const match=/^hub:([a-z0-9][a-z0-9-]*[a-z0-9]|@?global|all)$/i.exec(ref.trim());
 if(!match)return undefined;
 const name=match[1]!.toLowerCase();
 return name==='all'?null:name==='global'||name==='@global'?'@global':name;
}
/** The hub of a project as a short search result. */
export function hubNote(index:GraphIndex,project:string):MemoryNote{
 const hub=hubOf(index,project);
 const lines=[...hub.hubs.slice(0,3),...hub.decisions.slice(0,2),...hub.lessons.slice(0,2)].filter((item,position,all)=>all.findIndex(other=>other.ref===item.ref)===position).map(item=>'- '+item.ref+' '+item.title);
 return {title:hub.label+' 프로젝트 요약',content:'기억 '+hub.counts.knowledge+' · 문서 '+hub.counts.note+' · 작업 기록 '+hub.counts.journal+(hub.lastDate?' · 마지막 '+hub.lastDate:'')+'\n'+lines.join('\n')+'\n(전체 요약: vault_read hub:'+project+')',
  kind:'note',date:hub.lastDate,ref:'hub:'+project,scope:'document',project};
}
