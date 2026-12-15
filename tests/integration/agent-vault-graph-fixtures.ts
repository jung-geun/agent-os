// A synthetic Agent Vault the size of the owner's (about 2,400 entries in 67 projects, thousands of links), built with the real
// graph code (TF-IDF, derived edges, selection, project map, hubs), for the real-Chrome graph test and its screenshots.
import {AgentVaultGraphQuery,AgentVaultHubQuery} from '@agent-os/contracts/agent-vault';
import {buildEdges,hubOf,latestReplacement,selectGraph,vectorize,type CorpusEntry,type GraphIndex} from '../../apps/control/src/agent-vault-graph.ts';

function seeded(seed:number){return ()=>{seed|=0;seed=seed+0x6d2b79f5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}
const topics=['배포','백업','Docker','VM','메모리','Discord','토큰','릴리스','테스트','빌드','캐시','브라우저','샌드박스','인증','업그레이드','로그','그래프','검색','프로바이더','모델',
 '채널','알림','스케줄','데이터베이스','마이그레이션','성능','보안','네트워크','프록시','Tailscale','Telegram','Slack','음성','웹훅','MCP','플러그인','자동화','워크트리','인계','설정'];
const kinds=['정리','결정','교훈','절차','점검','오류 원인','설정값','메모','재시도 로직','한도'];
const prefixes=['agentos','agent','home','discord','vault','build','release','infra','web','mobile','data','ml','ops','docs','test','browser','voice','media','sync','chat','search','auth','billing'];
const suffixes=['agent','next','server','bot','tools','ui','api','pipeline','lab','site','client','core'];

/** The synthetic vault: `items` entries over `projects` projects (sizes falling off like the owner's), plus shared and user notes. */
export function syntheticVault(options:{items?:number;projects?:number;seed?:number}={}):GraphIndex{
 const items=options.items??2400,count=options.projects??67,random=seeded(options.seed??7),pick=<T>(list:readonly T[])=>list[Math.floor(random()*list.length)]!;
 const projects:string[]=['agentos-agent','agentos-next'];
 while(projects.length<count){const name=pick(prefixes)+'-'+pick(suffixes);if(!projects.includes(name))projects.push(name);}
 const weights=projects.map((_,index)=>1/Math.pow(index+1,0.9)),total=weights.reduce((sum,value)=>sum+value,0);
 const sizes=weights.map(weight=>Math.max(4,Math.round(weight/total*(items-80))));
 const entries:CorpusEntry[]=[];let id=1000;
 const today=Date.parse('2026-12-11');
 const dateOf=()=>new Date(today-Math.floor(Math.pow(random(),2.2)*420)*86_400_000).toISOString().slice(0,10);
 const make=(project:string|null,space:'project'|'global'|'user')=>{
  const roll=random(),kind=space==='user'?'note':roll<0.45?'knowledge':roll<0.65?'note':'log';
  const a=pick(topics),b=pick(topics),what=pick(kinds);
  const title=kind==='log'?a+' '+what+' 작업 ('+(entries.length%97)+')':a+' '+b+' '+what;
  const ref=kind==='note'?(space==='project'?'projects/'+project+'/wiki/':space==='global'?'shared/knowledge/':'user/')+a.toLowerCase()+'-'+b.toLowerCase()+'-'+(id++)+'.md':'memory:'+(id++);
  return {ref,kind,title,content:a+' '+b+' '+what+'. '+a+'는 '+pick(topics)+'와 함께 확인한다. '+(random()<0.3?pick(topics)+' 설정을 바꾸었다. ':'')+'결과는 '+pick(topics)+' 기준으로 기록했다.',
   space,project,date:space==='user'&&random()<0.5?null:dateOf(),tags:[a.toLowerCase(),...random()<0.4?[b.toLowerCase()]:[],...what==='결정'?['decision']:what==='교훈'?['lesson']:[]],status:'active',supersededBy:null,slug:null,truncated:false} as CorpusEntry;
 };
 projects.forEach((project,index)=>{for(let n=0;n<sizes[index]!;n++)entries.push(make(project,'project'));});
 for(let n=0;n<50;n++)entries.push(make(null,'global'));
 for(let n=0;n<30;n++)entries.push(make(null,'user'));
 // Explicit links: citations within a project mostly, across projects sometimes; a few corrections.
 const durable=entries.filter(entry=>entry.kind!=='log');
 const byProject=new Map<string|null,CorpusEntry[]>();for(const entry of durable){const list=byProject.get(entry.project);if(list)list.push(entry);else byProject.set(entry.project,[entry]);}
 for(const entry of entries){
  const lines:string[]=[];
  for(let n=0;n<3;n++){
   if(random()>0.5)continue;
   const pool=random()<0.72?byProject.get(entry.project)??durable:durable,target=pick(pool);
   if(target.ref===entry.ref)continue;
   lines.push(target.ref.startsWith('memory:')?'참고 '+target.ref:'[['+target.ref.replace(/\.md$/,'')+'|'+target.title+']]');
  }
  if(entry.kind==='knowledge'&&random()<0.04){const older=pick(byProject.get(entry.project)??durable);if(older.ref.startsWith('memory:')&&older.ref!==entry.ref){lines.push(older.ref+' 를 대체한다.');older.status='superseded';}}
  if(lines.length)entry.content+='\n\n관련: '+lines.join(' · ');
 }
 const {vectors,postings,idf}=vectorize(entries);
 const edges=buildEdges(entries,vectors,postings);
 return {entries,byRef:new Map(entries.map(entry=>[entry.ref,entry])),edges,builtAt:'2026-12-11T09:00:00.000Z',warnings:[],projects:[...projects].sort(),vectors,postings,idf,
  journalWarnings:['작업 기록은 프로젝트마다 최근 300개까지만 넣었습니다 (agentos-agent, agentos-next).']};
}

/** Answers the graph, hub and note routes from the synthetic vault, like Control would. */
export function syntheticAnswer(index:GraphIndex,pathname:string,query:URLSearchParams):unknown{
 const params=Object.fromEntries(query);
 if(pathname==='/api/agent-vault/graph')return selectGraph(index,AgentVaultGraphQuery.parse(params));
 if(pathname==='/api/agent-vault/hub'){const {project}=AgentVaultHubQuery.parse(params);return hubOf(index,project||null);}
 if(pathname==='/api/agent-vault/note'){
  const entry=index.byRef.get(query.get('ref')??'');if(!entry)return undefined;
  return {ref:entry.ref,kind:entry.kind,title:entry.title,excerpt:'',date:entry.date,space:entry.space,project:entry.project,tags:entry.tags,status:entry.status,content:entry.content,truncated:false,totalChars:entry.content.length,
   sha256:'c'.repeat(64),frontmatter:{},edit:entry.ref.endsWith('.md')?'replace':null,links:[],
   ...(newer=>newer?{replacedBy:{ref:newer.ref,title:newer.title,date:newer.date,project:newer.project}}:{})(latestReplacement(index,entry.ref))};
 }
 return undefined;
}
