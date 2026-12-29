import {antigravityGemini} from '@agent-os/contracts/antigravity-gemini';
import {arenaEfforts,arenaKey,arenaKinds,type ArenaCandidate,type ArenaKind,type ArenaLocalStat,type ArenaModel,type ArenaSettingsView,type ArenaTable} from '@agent-os/contracts/model-arena';
import {tierOf} from './native-model-router.ts';
import type {ArenaConfig,ArenaRow,ArenaSnapshot} from './model-arena-data.ts';

export interface ArenaConnection{providerId?:string|undefined;status:string;models:readonly {id:string;name?:string|undefined;efforts?:readonly string[]|undefined}[]}
const tierRank={light:0,standard:1,heavy:2,frontier:3};
const canonical=(value:string)=>value.trim().toLowerCase().replace(/ +/g,' ');
// Allows catalogue IDs written as display names, e.g. Claude Opus 5.6 → claude-opus-5-6. No fuzzy matches or version substitution.
const idForm=(value:string)=>canonical(value).replace(/\./g,'-').replace(/ /g,'-');
const metric=(config:ArenaConfig,category:string,min:number)=>({config,category,min,name:`${config}/${category}`});
const rules={
 light:[metric('agent_capability','work',1040)],
 code:[metric('agent_task_outcome','code',1150)],
 design:[metric('agent_capability','code',1275)],
 web:[metric('webdev','overall',1650)],
 writing:[metric('text','overall',1430),metric('text_factuality','overall',1430)],
} satisfies Record<ArenaKind,ReturnType<typeof metric>[]>;
const context={
 light:[metric('agent','overall',0),metric('agent_steerability','overall',0)],
 code:[metric('agent_bash_reliability','overall',0)],
 design:[metric('agent_task_outcome','code',0)],web:[],writing:[],
} satisfies typeof rules;

type Match={model:ArenaModel;toolCapable:boolean;offered:boolean};
export function mapArenaNames(names:Iterable<string>,connections:readonly ArenaConnection[]){
 const matches=new Map<string,Match>(),unmapped:ArenaSettingsView['unmapped']=[];
 const catalogue=connections.flatMap(conn=>conn.models.map(model=>({...model,connected:conn.status==='configured',toolCapable:conn.providerId!==antigravityGemini.providerId})));
 for(const name of names){
  const parsed=/^([^()]+?)(?: \(([^()]+)\))?$/.exec(name);
  const title=canonical(parsed?.[1]??''),label=parsed?.[2]?.toLowerCase();
  const models=title?catalogue.filter(model=>canonical(model.name??'')===title||idForm(model.id)===idForm(title)):[];
  const ids=new Set(models.map(model=>model.id));
  if(ids.size!==1){unmapped.push({name,reason:ids.size?'ambiguous':'unknown'});continue;}
  // No suffix means no documented effort. Keep it unspecified for a non-reasoning catalogue entry; never infer its auto effort.
  const effort=arenaEfforts.find(value=>value===label)??null;
  if(label&&!effort){unmapped.push({name,reason:'effort'});continue;}
  const compatible=models.filter(model=>effort?model.efforts?.includes(effort):model.efforts?.length===1&&model.efforts[0]==='off');
  if(!compatible.length){unmapped.push({name,reason:'effort'});continue;}
  const connected=compatible.filter(model=>model.connected);
  matches.set(name,{model:{id:models[0]!.id,effort},toolCapable:connected.some(model=>model.toolCapable),offered:connected.length>0});
 }
 return {matches,unmapped};
}

export function buildArenaTable(snapshot:ArenaSnapshot,connections:readonly ArenaConnection[]){
 const names=new Set(Object.values(snapshot.rows).flatMap(rows=>rows.map(row=>row.name)));
 const {matches,unmapped}=mapArenaNames(names,connections);
 const byMetric=new Map<string,Map<string,ArenaRow|null>>();
 for(const [config,rows] of Object.entries(snapshot.rows))for(const row of rows){
  const match=matches.get(row.name);if(!match)continue;
  const metricKey=`${config}/${row.category}`,key=arenaKey(match.model),bucket=byMetric.get(metricKey)??new Map<string,ArenaRow|null>();
  // Two leaderboard names/rows for the same catalogue variant on a metric cannot be safely merged.
  bucket.set(key,bucket.has(key)?null:row);byMetric.set(metricKey,bucket);
 }
 const candidates=[...new Map([...matches.values()].map(match=>[arenaKey(match.model),match])).values()];
 const table:ArenaTable={revision:snapshot.revision,rules:Object.fromEntries(arenaKinds.map(kind=>{
  const needed=rules[kind],options=candidates.flatMap(({model,toolCapable,offered}):ArenaCandidate[]=>{
   if(!offered||(kind!=='writing'&&!toolCapable))return [];
   const key=arenaKey(model);
   if(needed.some(m=>(byMetric.get(m.name)?.get(key)?.score??-Infinity)<m.min))return [];
   const metrics=[...needed,...context[kind]].flatMap(m=>{const data=byMetric.get(m.name)?.get(key);return data?[{name:m.name,score:data.score,lower:data.lower,upper:data.upper,samples:data.samples}]:[];});
   const frontier=tierOf(model)==='frontier'||/(?:^|[- ._/])(?:fable|mythos|astra)(?=$|[- ._/])/i.test(model.id);
   return [{...model,frontier,cost:byMetric.get('agent/overall')?.get(key)?.cost??null,metrics}];
  });
  options.sort((a,b)=>(a.cost??Infinity)-(b.cost??Infinity)||(tierRank[tierOf(a)??'heavy'])-(tierRank[tierOf(b)??'heavy'])||arenaEfforts.indexOf(a.effort??'minimal')-arenaEfforts.indexOf(b.effort??'minimal')||b.metrics[0]!.score-a.metrics[0]!.score||arenaKey(a).localeCompare(arenaKey(b)));
  return [kind,{requirements:needed.map(({name,min})=>({name,min})),order:options.filter(c=>!c.frontier&&c.effort!=='max'),approvalOnly:options.filter(c=>c.frontier),maxOnly:options.filter(c=>!c.frontier&&c.effort==='max'),pin:null}];
 })) as ArenaTable['rules']};
 return {table,unmapped};
}

/** Deliberately conservative: no tool-free classification without an explicit tool-free request. No model calls. */
export function arenaTaskKind(role:string,prompt:string):ArenaKind{
 const text=prompt.slice(0,4096).normalize('NFKC');
 if(role!=='coding'&&/\b(?:without (?:using )?tools|no tools|tool[- ]free)\b|도구\s*(?:없이|사용\s*금지)/i.test(text)&&/\b(?:write|writing|draft|edit|summari[sz]e|fact|explain|translate)\b|글쓰기|작성|요약|번역|사실|설명/.test(text.toLowerCase()))return 'writing';
 if(/\b(?:web\s*ui|frontend|front-end|react|css|html|ui layout)\b|웹\s*(?:UI|화면)|프런트엔드/i.test(text))return 'web';
 if(/\b(?:architect(?:ure)?|system design|migration|concurrency|refactor|hard (?:code|coding))\b|아키텍처|설계|마이그레이션|동시성/i.test(text))return 'design';
 if(role==='coding'||/\b(?:code|coding|bug|tests?|implement|typescript|python)\b|코드|코딩|버그|테스트|구현/i.test(text))return 'code';
 return 'light';
}

/** Percentile is relative to eligible candidates, not an Arena success probability. */
export function fuseArenaTable(table:ArenaTable,stats:readonly ArenaLocalStat[]):ArenaTable{
 const local=new Map(stats.map(s=>[JSON.stringify([s.kind,s.id,s.effort]),s]));
 const rules=Object.fromEntries(arenaKinds.map(kind=>{
  const rule=table.rules[kind];
  const all=[...rule.order,...rule.approvalOnly,...rule.maxOnly];
  const decorate=(candidate:ArenaCandidate):ArenaCandidate=>{
   const score=candidate.metrics[0]!.score;
   const less=all.filter(c=>c.metrics[0]!.score<score).length;
   const equal=all.filter(c=>c.metrics[0]!.score===score).length;
   const arenaPercentile=all.length>1?(less+(equal-1)/2)/(all.length-1):0.5;
   const stat=local.get(JSON.stringify([kind,candidate.id,candidate.effort]));
   const n=stat?.runs??0,localWeight=n/(n+40),localSuccessRate=stat?.successRate??null;
   return {...candidate,fusion:{arenaPercentile,localRuns:n,localSuccessRate,localWeight,score:(1-localWeight)*arenaPercentile+localWeight*(localSuccessRate??0)}};
  };
  const sorted=(items:ArenaCandidate[])=>items.map(decorate).sort((a,b)=>b.fusion!.score-a.fusion!.score||arenaKey(a).localeCompare(arenaKey(b)));
  return [kind,{...rule,order:sorted(rule.order),approvalOnly:sorted(rule.approvalOnly),maxOnly:sorted(rule.maxOnly),pin:null}];
 }));
 return {...table,rules:rules as ArenaTable['rules']};
}
