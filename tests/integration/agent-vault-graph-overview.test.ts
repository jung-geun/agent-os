import {mkdtemp,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import {AgentVaultGraphQuery} from '@agent-os/contracts/agent-vault';
import {AgentVaultService} from '../../apps/control/src/agent-vault-service.ts';
import {AgentVault,findVaultBundle} from '../../apps/control/src/native-memory.ts';
import {AgentVaultGraphIndex,buildEdges,hubOf,latestReplacement,selectGraph,vectorize,type CorpusEntry,type GraphIndex} from '../../apps/control/src/agent-vault-graph.ts';
import {AgentVaultLinker,withAutoLinks} from '../../apps/control/src/agent-vault-linker.ts';
import {hubRef,hubText,rankRecall} from '../../apps/control/src/agent-vault-recall.ts';
import type {MemoryNote,NativeMemory} from '../../apps/control/src/native-memory.ts';

/*
 * The project map, recency filter, project hubs, correction chains, recall ranking and duplicate handling of the vault graph,
 * without the skill: pure functions over a hand-made corpus, and the cached index over a fake skill that counts its calls.
 */
const entry=(ref:string,title:string,content:string,extra:Partial<CorpusEntry>={}):CorpusEntry=>({ref,kind:ref.startsWith('memory:')?'knowledge':'note',title,content,space:'project',project:'alpha',date:'2026-12-01',tags:[],status:'active',supersededBy:null,slug:null,truncated:false,...extra});
const indexOf=(entries:CorpusEntry[],extra:Partial<GraphIndex>={}):GraphIndex=>{const {vectors,postings,idf}=vectorize(entries);return {entries,byRef:new Map(entries.map(item=>[item.ref,item])),edges:buildEdges(entries,vectors,postings),builtAt:'2026-12-11T00:00:00.000Z',warnings:[],projects:['alpha','beta','gamma'],vectors,postings,idf,...extra};};

const corpus=[
 entry('memory:1','배포는 blue-green','배포는 blue-green 방식으로 한다.',{date:'2026-10-01',tags:['deploy']}),
 entry('memory:2','배포 방식 결정: canary','memory:1 을 대체한다. 배포는 canary 방식으로 바꾸었다.',{date:'2026-12-05',tags:['deploy','decision']}),
 entry('memory:3','교훈: 백업 없이 반영하지 않는다','반영 전에 백업을 확인한다. [[projects/beta/wiki/backup]] 참고.',{date:'2026-12-08'}),
 entry('projects/alpha/wiki/runbook.md','Runbook','장애 대응 [[projects/beta/wiki/backup|백업]] · memory:2',{date:'2026-12-09'}),
 entry('projects/beta/wiki/backup.md','백업 위치','백업은 매일 밤 외장 디스크로 복사한다.',{project:'beta',date:'2026-11-20'}),
 entry('memory:10','beta 빌드 캐시','빌드 캐시는 /tmp/cache 에 둔다.',{project:'beta',date:'2025-01-01'}),
 entry('memory:20','전역 선호','소유자는 한국어 답변을 선호한다.',{project:null,space:'global',date:'2026-12-10'}),
 entry('user/profile.md','프로필','사용자 메모',{project:null,space:'user',date:null}),
 entry('memory:30','gamma 작업','감마 작업 기록',{kind:'log',project:'gamma',date:'2026-12-10'}),
];

describe('project map, recency and hubs (pure)',()=>{
 const index=indexOf(corpus,{journalWarnings:['작업 기록은 프로젝트마다 최근 30개까지만 넣었습니다 (gamma).']});
 it('draws one area per project with sizes and links between them, no item nodes',()=>{
  const graph=selectGraph(index,AgentVaultGraphQuery.parse({view:'projects'}));
  expect(graph.nodes).toEqual([]);expect(graph.edges).toEqual([]);
  const areas=graph.overview!.areas;
  expect(areas.map(area=>area.id)).toEqual(['alpha','beta','@global','@user','gamma']);
  expect(areas[0]).toMatchObject({label:'alpha',project:'alpha',counts:{knowledge:3,note:1,journal:0},total:4,lastDate:'2026-12-09'});
  expect(areas.find(area=>area.id==='@user')).toMatchObject({label:'사용자 문서',project:null,space:'user'});
  const link=graph.overview!.links.find(item=>item.source==='alpha'&&item.target==='beta')!;
  expect(link.explicit).toBeGreaterThanOrEqual(2);expect(link.weight).toBeGreaterThan(0);expect(link.weight).toBeLessThanOrEqual(1);
  expect(areas[0]!.hubs[0]!.ref).toBe('memory:2');
  // Journal notices only when the journal is shown.
  expect(selectGraph(index,AgentVaultGraphQuery.parse({kinds:'knowledge,note'})).warnings).toEqual([]);
  expect(selectGraph(index,AgentVaultGraphQuery.parse({})).warnings.join(' ')).toContain('작업 기록');
  // The old item graph is unchanged without `view`, and nodes carry their backlinks.
  const items=selectGraph(index,AgentVaultGraphQuery.parse({}));
  expect(items.overview).toBeUndefined();expect(items.nodes).toHaveLength(corpus.length);
  expect(items.nodes.find(node=>node.id==='memory:2')!.incoming).toBe(1);
 });
 it('filters by date with since: undated entries are left out',()=>{
  const recent=selectGraph(index,AgentVaultGraphQuery.parse({since:'2026-12-01'}));
  expect(recent.nodes.map(node=>node.id).sort()).toEqual(['memory:2','memory:20','memory:3','memory:30','projects/alpha/wiki/runbook.md']);
  expect(recent.totals.matched).toBe(5);
  expect(()=>AgentVaultGraphQuery.parse({since:'12/01'})).toThrow();
 });
 it('follows corrections to the newest replacement',()=>{
  const chain=indexOf([...corpus,entry('memory:4','배포 방식 재정정','memory:2 를 대체한다: canary 대신 rolling.',{date:'2026-12-11'})]);
  expect(latestReplacement(chain,'memory:1')?.ref).toBe('memory:4');
  expect(latestReplacement(chain,'memory:4')).toBeNull();
 });
 it('summarises a project: hubs, recent, decisions, lessons, corrections and related projects',()=>{
  const hub=hubOf(index,'alpha');
  expect(hub.counts).toEqual({knowledge:3,note:1,journal:0});
  expect(hub.recent.map(item=>item.ref)).not.toContain('memory:1');
  expect(hub.decisions.map(item=>item.ref)).toEqual(['memory:2']);
  expect(hub.lessons.map(item=>item.ref)).toEqual(['memory:3']);
  expect(hub.corrections[0]).toMatchObject({ref:'memory:2'});expect(hub.corrections[0]!.excerpt).toContain('memory:1');
  expect(hub.related[0]).toMatchObject({project:'beta'});
  expect(hubOf(index,null).counts.journal).toBe(1);
  expect(hubOf(index,'@global').counts.knowledge).toBe(1);
  expect(()=>hubOf(index,'nope')).toThrow();
  const text=hubText(hub);
  expect(text).toContain('# alpha 요약 (hub:alpha)');expect(text).toContain('## 결정');expect(text).toContain('memory:3');
  expect(hubRef('hub:alpha')).toBe('alpha');expect(hubRef('hub:all')).toBeNull();expect(hubRef('hub:global')).toBe('@global');expect(hubRef('memory:1')).toBeUndefined();
 });
});

describe('recall ranking for agents (pure)',()=>{
 const index=indexOf(corpus);
 const note=(ref:string,kind:MemoryNote['kind']='knowledge'):MemoryNote=>{const item=index.byRef.get(ref)!;return {title:item.title,content:item.content,kind,date:item.date,ref};};
 it('puts the newest correction in front of a replaced memory and marks it',()=>{
  const ranked=rankRecall([note('memory:1'),note('memory:10')],index,{query:'배포 방식',limit:5,now:Date.parse('2026-12-11')});
  expect(ranked[0]!.ref).toBe('memory:2');expect(ranked[0]!.content).toContain('memory:1을(를) 대체한 최신 기록');
  const old=ranked.find(item=>item.ref==='memory:1')!;
  expect(old.content).toMatch(/^⚠️ 이 기록은 memory:2/);
  expect(ranked.indexOf(old)).toBeGreaterThan(0);
 });
 it('ranks matching, recent, linked notes higher and folds near-identical results',()=>{
  const twin:MemoryNote={title:'배포 방식 결정: canary',content:'memory:1 을 대체한다.  배포는 canary 방식으로 바꾸었다.',kind:'knowledge',date:'2026-12-06',ref:'memory:99'};
  const ranked=rankRecall([note('memory:10'),note('memory:2'),twin,note('projects/alpha/wiki/runbook.md','note')],index,{query:'canary 배포',limit:5,now:Date.parse('2026-12-11')});
  expect(ranked[0]!.ref).toBe('memory:2');
  expect(ranked.some(item=>item.ref==='memory:99')).toBe(false);
  expect(ranked[0]!.content).toContain('비슷한 기록: memory:99');
  expect(ranked.at(-1)!.ref).toBe('memory:10');
  // Without a graph: still folded and capped, nothing invented.
  expect(rankRecall([note('memory:2'),twin],undefined,{query:'canary',limit:1})).toHaveLength(1);
 });
});

/** A fake skill: projects, durable memories and journal entries, counting its `history` calls. */
function fakeSkill(options:{projects:string[];knowledge:number;logs:number}){
 const calls:string[]=[];
 let logs=options.logs;
 const rows=(project:string,kind:string)=>{
  const count=kind==='knowledge'?options.knowledge:kind==='log'?logs:0;
  // Newest first, ids stable across calls; new logs get higher ids.
  return Array.from({length:count},(_,n)=>{const id=(kind==='log'?100_000:0)+options.projects.indexOf(project)*10_000+(count-1-n);return {id,title:kind+' '+project+' '+id,content:'본문 '+id+(kind==='knowledge'&&n===0?' 결정':''),kind,scope:'project',project,eventDate:'2026-12-'+String(1+(id%28)).padStart(2,'0'),tags:[],status:'active'};});
 };
 const backend={tool:async(name:string,args:Record<string,unknown>={})=>{
  if(name==='project_list')return {projects:options.projects.map(id=>({id}))};
  if(name==='history'){
   const project=String(args.project??''),kind=String(args.kind),offset=Number(args.offset),limit=Number(args.limit);
   calls.push(project+':'+kind+':'+offset);
   const all=args.scope==='global'?[]:rows(project,kind);
   return {records:all.slice(offset,offset+limit),hasMore:offset+limit<all.length};
  }
  if(name==='doc_list')return {notes:[]};
  throw new Error('unexpected '+name);
 }};
 return {backend,calls,addLogs:(count:number)=>{logs+=count;}};
}

describe('cached index over a fake skill',()=>{
 it('collects every project (beyond 50), memories before the journal, and reads only new journal pages on a rebuild',async()=>{
  const projects=Array.from({length:67},(_,n)=>'p'+String(n).padStart(2,'0'));
  const skill=fakeSkill({projects,knowledge:3,logs:45});
  const graph=new AgentVaultGraphIndex(skill.backend);
  const first=(await graph.index())!;
  expect(new Set(first.entries.filter(item=>item.kind==='knowledge').map(item=>item.project)).size).toBe(67);
  expect(first.warnings).toEqual([]);
  expect(first.entries.filter(item=>item.kind==='log')).toHaveLength(67*45);
  const firstLogPages=skill.calls.filter(call=>call.includes(':log:')&&!call.startsWith(':')).length;
  expect(firstLogPages).toBe(67*5);
  // Two new journal entries per project: the page with them and one known page, the rest comes from the previous build.
  skill.addLogs(2);skill.calls.length=0;graph.invalidate();
  const second=(await graph.index())!;
  const logs=second.entries.filter(item=>item.kind==='log');
  expect(logs).toHaveLength(67*47);expect(new Set(logs.map(item=>item.ref)).size).toBe(67*47);
  const logPages=skill.calls.filter(call=>call.includes(':log:')&&!call.startsWith(':'));
  expect(logPages.length).toBe(67*2);
  const map=selectGraph(second,AgentVaultGraphQuery.parse({view:'projects'}));
  expect(map.overview!.areas).toHaveLength(67);
 });
 it('shares the journal fairly when the vault is bigger than the build limit and says so once',async()=>{
  const skill=fakeSkill({projects:['a1','b2','c3'],knowledge:2,logs:2500});
  const index=(await new AgentVaultGraphIndex(skill.backend).index())!;
  const perProject=new Set(['a1','b2','c3'].map(project=>index.entries.filter(item=>item.kind==='log'&&item.project===project).length));
  expect(perProject).toEqual(new Set([300]));
  expect(index.journalWarnings).toHaveLength(1);expect(index.journalWarnings![0]).toContain('a1, b2, c3');
  expect(index.warnings).toEqual([]);
 });
});

describe('agent memory with the graph (withAutoLinks)',()=>{
 const make=()=>{
  const skill=fakeSkill({projects:['agentos-agent'],knowledge:4,logs:0});
  const graph=new AgentVaultGraphIndex(skill.backend);
  const stored:{title:string;content:string}[]=[];
  const memory:NativeMemory={status:()=>({state:'ready',detail:'fake'}),
   search:async(_query,limit=5)=>[{title:'knowledge agentos-agent 3',content:'본문 3 결정',kind:'knowledge' as const,date:'2026-12-04',ref:'memory:3'},{title:'knowledge agentos-agent 2',content:'본문 2',kind:'knowledge' as const,date:'2026-12-03',ref:'memory:2'}].slice(0,limit),
   remember:async input=>{stored.push({title:input.title,content:input.content});return {ref:'memory:500',created:true};},
   record:async()=>{},
   read:async ref=>({ref,title:'t',content:'c',kind:'knowledge',date:null,scope:'project',project:'agentos-agent',tags:[],truncated:false})};
  return {graph,memory:withAutoLinks(memory,new AgentVaultLinker(graph)),stored};
 };
 it('returns the existing ref for a note that only repeats one, and links a close one',async()=>{
  const {graph,memory,stored}=make();await graph.index();
  expect(await memory.remember({title:'다시',content:'  본문   2 '})).toMatchObject({ref:'memory:2',created:false});
  expect(stored).toHaveLength(0);
  const result=await memory.remember({title:'새 사실',content:'완전히 새로운 내용입니다.'});
  expect(result).toMatchObject({ref:'memory:500',created:true});expect(stored).toHaveLength(1);
  // Written a moment ago (the graph does not know it yet): the same text again is not stored twice.
  expect(await memory.remember({title:'새 사실 (다시)',content:'완전히 새로운 내용입니다'})).toMatchObject({ref:'memory:500',created:false});
  expect(stored).toHaveLength(1);
  // A close note (same title, other number) is stored, and linked to the older one first.
  await memory.remember({title:'knowledge agentos-agent 1',content:'본문 1 은 이제 2 로 바뀌었다'});
  expect(stored).toHaveLength(2);
 });
 it('reads hub:<project> as a summary and searches with the hub when there is room',async()=>{
  const {graph,memory}=make();await graph.index();
  const hub=await memory.read!('hub:agentos-agent');
  expect(hub.content).toContain('# agentos-agent 요약');expect(hub.ref).toBe('hub:agentos-agent');
  const notes=await memory.search('agentos-agent 결정',5);
  expect(notes.map(note=>note.ref)).toContain('hub:agentos-agent');
  expect(notes[0]!.ref).toBe('memory:3');
  expect((await memory.read!('memory:2')).content).toBe('c');
 });
});

const bundle=await findVaultBundle([process.env.AGENTOS_VAULT_BUNDLE??'',join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault'),join(homedir(),'.agents','skills','agent-vault')].filter(Boolean));
describe.skipIf(bundle===null)('project map, hub and agent memory over the real skill (temporary vault)',()=>{
 const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
 let dir:string,vault:AgentVault;
 afterAll(async()=>{await vault?.close();if(dir)await rm(dir,{recursive:true,force:true});});
 it('maps projects, summarises one, folds a repeated memory and reads hub:<project>',async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-vault-map-'));
  vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});
  const service=new AgentVaultService(vault);
  const first=await vault.remember({title:'배포 방식 결정: blue-green',content:'배포는 blue-green 방식으로 한다.',tags:['deploy']});
  await vault.tool('project_create',{project:'side-project',title:'Side',sourceDir:'side-project'}).catch(()=>undefined);
  await vault.remember({title:'옆 프로젝트 메모',content:'배포 절차는 '+first.ref+' 를 따른다.',project:'side-project'});
  const map=await service.graph(owner,{view:'projects'});
  expect(map.nodes).toEqual([]);
  const ids=map.overview!.areas.map(area=>area.id);
  expect(ids).toEqual(expect.arrayContaining(['agentos-agent','side-project']));
  expect(map.overview!.links.some(link=>link.explicit>0)).toBe(true);
  const hub=await service.hub(owner,{project:'agentos-agent'});
  expect(hub.decisions.map(item=>item.ref)).toContain(first.ref);
  await expect(service.hub({...owner,delegated:true},{project:'agentos-agent'})).rejects.toMatchObject({code:'forbidden'});
  const memory=withAutoLinks(vault,service.linker!);
  const again=await memory.remember({title:'같은 내용 다른 제목',content:'배포는  blue-green 방식으로 한다'}) as {ref:string;created:boolean};
  expect(again).toMatchObject({ref:first.ref,created:false});
  const read=await memory.read!('hub:agentos-agent');
  expect(read.content).toContain(first.ref);
  const found=await memory.search('blue-green 배포',3);
  expect(found[0]?.ref).toBe(first.ref);
  // A correction: the owner's note view and the agent's search both lead to the newer memory.
  const newer=await vault.remember({title:'배포 방식 정정',content:first.ref+' 를 대체한다: 배포는 canary 방식으로 바꾸었다.'});
  service.changed();await service.graph(owner,{});
  expect((await service.read(owner,{ref:first.ref})).replacedBy).toMatchObject({ref:newer.ref,project:'agentos-agent'});
  const corrected=await memory.search('blue-green 배포',3);
  expect(corrected[0]?.ref).toBe(newer.ref);
  expect(corrected.find(note=>note.ref===first.ref)?.content).toContain('⚠️ 이 기록은 '+newer.ref);
  expect((await memory.read!(first.ref)).content).toMatch(/^⚠️ 이 기록은/);
 },120_000);
});
