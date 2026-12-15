import {mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {AgentVaultGraphQuery,AgentVaultUploadPath,agentVaultUploadLayout,agentVaultUploadLimits,agentVaultUploadSkip} from '@agent-os/contracts/agent-vault';
import {buildEdges,linkTargets,selectGraph,terms,vectorize,type CorpusEntry,type GraphIndex} from '../../apps/control/src/agent-vault-graph.ts';
import {relatedLine,withRelatedLine} from '../../apps/control/src/agent-vault-linker.ts';
import {AgentVaultService,registerAgentVaultRoutes} from '../../apps/control/src/agent-vault-service.ts';
import {AgentVault,findVaultBundle} from '../../apps/control/src/native-memory.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';

/*
 * The knowledge graph of Agent Vault and the import of an external vault uploaded from the browser. The pure parts (link parsing,
 * derived edges, selection) run without the skill; the rest runs over the real skill bundle with temporary vaults created by the
 * skill's own `init` (the owner's vault is never opened).
 */
const bundle=await findVaultBundle([process.env.AGENTOS_VAULT_BUNDLE??'',join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault'),join(homedir(),'.agents','skills','agent-vault')].filter(Boolean));
if(!bundle)console.warn('agent-vault-graph-import.test: Agent Vault bundle not installed; bundle-backed tests are skipped.');
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const delegated:Principal={...owner,delegated:true};
const fakeAuth=(()=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?delegated:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();
const fakeKey=['sk','ant','api03','Zx'.repeat(24)].join('-');

const entry=(ref:string,title:string,content:string,extra:Partial<CorpusEntry>={}):CorpusEntry=>({ref,kind:ref.startsWith('memory:')?'knowledge':'note',title,content,space:'project',project:'p',date:'2026-12-01',tags:[],status:'active',supersededBy:null,slug:null,truncated:false,...extra});
const indexOf=(entries:CorpusEntry[]):GraphIndex=>{const {vectors,postings,idf}=vectorize(entries);return {entries,byRef:new Map(entries.map(item=>[item.ref,item])),edges:buildEdges(entries,vectors,postings),builtAt:new Date().toISOString(),warnings:[],projects:['p'],vectors,postings,idf};};

describe('knowledge graph edges (pure)',()=>{
 const entries=[
  entry('memory:1','배포 절차는 blue-green','배포는 blue-green 방식으로 한다. 롤백은 이전 슬롯으로 전환한다.',{tags:['deploy']}),
  entry('memory:2','배포 절차 정정','memory:1 을 대체한다: 배포는 canary 방식으로 바꾸었다. 롤백은 canary 중단.',{tags:['deploy']}),
  entry('projects/p/wiki/runbook.md','Runbook','장애 대응은 [[projects/p/wiki/backup|백업]] 문서를 본다.\nrelated:: [[Deploy Notes]]'),
  entry('projects/p/wiki/backup.md','백업 위치','백업은 매일 밤 외장 디스크로 복사한다.'),
  entry('projects/p/wiki/deploy-notes.md','Deploy Notes','canary 배포 롤백 절차 canary 배포 롤백 절차 메모'),
  entry('memory:3','고양이 사료','고양이 사료는 매주 토요일에 산다.',{tags:['deploy']}),
  entry('memory:4','Unrelated','`[[not a link]]` in code only'),
 ];
 const index=indexOf(entries);
 const has=(a:string,b:string,type:string)=>index.edges.some(edge=>edge.type===type&&(edge.source===a&&edge.target===b||edge.source===b&&edge.target===a));
 it('parses wikilinks, labelled relations and replaces-citations, ignoring code',()=>{
  expect(linkTargets('see [[A|alias]] and [[B#h]]\nrelated:: [[C]]\nreplaces memory:7\n`[[D]]`')).toEqual([
   {target:'A',label:null,replaces:false},{target:'B',label:null,replaces:false},{target:'C',label:'related',replaces:false},{target:'memory:7',label:null,replaces:true}]);
  expect(terms('배포는 배포를')).toContain('배포');
 });
 it('builds explicit link and replaces edges and derived tag and similar edges',()=>{
  expect(has('projects/p/wiki/runbook.md','projects/p/wiki/backup.md','link')).toBe(true);
  expect(index.edges.find(edge=>edge.source==='projects/p/wiki/runbook.md'&&edge.target==='projects/p/wiki/deploy-notes.md')).toMatchObject({type:'link',label:'related',weight:1});
  expect(index.edges.find(edge=>edge.source==='memory:2'&&edge.target==='memory:1')).toMatchObject({type:'replaces'});
  // memory:1 and memory:3 share only the tag `deploy`.
  expect(has('memory:1','memory:3','tag')).toBe(true);
  expect(index.edges.some(edge=>edge.type==='similar')).toBe(true);
  for(const edge of index.edges){expect(edge.weight).toBeGreaterThan(0);expect(edge.weight).toBeLessThanOrEqual(1);}
  // `[[not a link]]` in code is no link, and no edge is drawn twice.
  expect(index.edges.filter(edge=>edge.source==='memory:4'&&edge.type==='link')).toEqual([]);
  const keys=index.edges.map(edge=>[edge.source,edge.target].sort().join('|'));expect(new Set(keys).size).toBe(keys.length);
 });
 it('selects by focus, depth, kinds, edge types, weight and limit',()=>{
  const query=(raw:Record<string,unknown>)=>selectGraph(index,AgentVaultGraphQuery.parse(raw));
  const all=query({});
  expect(all.nodes).toHaveLength(entries.length);expect(all.totals).toMatchObject({nodes:entries.length,matched:entries.length});
  const focus=query({focus:'projects/p/wiki/backup.md',depth:'1',edges:'link'});
  expect(focus.nodes.map(node=>node.id).sort()).toEqual(['projects/p/wiki/backup.md','projects/p/wiki/runbook.md']);
  const deeper=query({focus:'projects/p/wiki/backup.md',depth:'2',edges:'link'});
  expect(deeper.nodes.map(node=>node.id)).toContain('projects/p/wiki/deploy-notes.md');
  expect(query({kinds:'note'}).nodes.every(node=>node.kind==='note')).toBe(true);
  expect(query({edges:'replaces'}).edges.every(edge=>edge.type==='replaces')).toBe(true);
  expect(query({minWeight:'1'}).edges.every(edge=>edge.weight>=1)).toBe(true);
  const many=indexOf(Array.from({length:30},(_,n)=>entry('memory:'+(100+n),'메모 '+n,'내용 '+n)));
  const capped=selectGraph(many,AgentVaultGraphQuery.parse({limit:'10'}));
  expect(capped.nodes).toHaveLength(10);expect(capped.truncated).toBe(true);expect(capped.warnings.join(' ')).toContain('10개만');
  expect(()=>query({focus:'memory:999'})).toThrow(AppError);
 });
 it('writes the automatic 관련 line in link forms the skill reads',()=>{
  const links=[{ref:'memory:5',title:'배포',kind:'knowledge' as const,score:0.5},{ref:'projects/p/wiki/a.md',title:'A [x]',kind:'note' as const,score:0.4}];
  expect(relatedLine(links)).toBe('관련: memory:5 (배포) · [[projects/p/wiki/a|A x]]');
  expect(withRelatedLine('본문',links,'end')).toBe('본문\n\n'+relatedLine(links));
 });
});

describe('upload paths and layout (pure)',()=>{
 it('refuses traversal, absolute, NUL, backslash and drive paths',()=>{
  for(const bad of ['../x.md','a/../../x.md','/etc/passwd.md','a\0b.md','a\\b.md','C:/x.md','./x.md','a//b.md'])expect(AgentVaultUploadPath.safeParse(bad).success,bad).toBe(false);
  expect(AgentVaultUploadPath.safeParse('projects/p/wiki/a.md').success).toBe(true);
 });
 it('skips hidden files, node_modules, binaries and oversized files, but keeps the vault database',()=>{
  expect(agentVaultUploadSkip('.git/config.md',10)).toBe('숨김 파일·폴더');
  expect(agentVaultUploadSkip('a/node_modules/x.md',10)).toBe('node_modules');
  expect(agentVaultUploadSkip('img.png',10)).toBe('Markdown·JSON이 아닌 파일');
  expect(agentVaultUploadSkip('a.md',agentVaultUploadLimits.fileBytes+1)).toBe('5MB를 넘는 파일');
  expect(agentVaultUploadSkip('.agent-vault/memory.db',10*1024*1024)).toBeNull();
  expect(agentVaultUploadLayout(['projects/p/wiki/a.md','shared/knowledge/b.md','.agent-vault/memory.db'])).toMatchObject({layout:'agent-vault',projects:['p'],database:true});
  expect(agentVaultUploadLayout(['notes/a.md','b.md']).layout).toBe('markdown');
 });
});

describe.skipIf(bundle===null)('graph and folder import over the real skill bundle (temporary vaults)',()=>{
 let dir:string,vault:AgentVault,source:AgentVault,service:AgentVaultService,app:FastifyInstance,staging:string,backups:string;
 let sourceDb:Buffer,sourceWal:Buffer|null=null;
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-vault-graph-'));
  staging=join(dir,'private','tmp','agent-vault-uploads');backups=join(dir,'backups');
  vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});
  service=new AgentVaultService(vault,{uploads:{stagingDir:staging,backupDir:backups}});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}}):reply.code(error instanceof Error&&error.name==='ZodError'?422:(error as {statusCode?:number}).statusCode??500).send({error:{code:'invalid_input',message:error instanceof Error?error.message:''}}));
  registerAgentVaultRoutes(app,{service,auth:fakeAuth});await app.ready();
  // The external vault: another temporary vault written by the skill, whose database is then uploaded as a file.
  source=new AgentVault({bundle:bundle!,vaultPath:join(dir,'source'),homePath:join(dir,'source-home')});
  await source.tool('remember',{scope:'project',project:'agentos-agent',title:'외부 기억: 빌드 캐시',content:'빌드 캐시는 /tmp/build-cache 에 둔다.',tags:['build']});
  await source.tool('remember',{scope:'project',project:'agentos-agent',title:'공통 기억',content:'두 vault에 모두 있는 기억.'});
  await source.tool('remember',{scope:'global',title:'외부 전역 기억',content:'전역 범위의 기억.'});
  await source.tool('log_write',{project:'agentos-agent',kind:'qa',slug:'ext-check',title:'외부 점검 기록',content:'테스트를 돌렸다.'});
  await source.close();
  sourceDb=await readFile(join(dir,'source','.agent-vault','memory.db'));
  sourceWal=await readFile(join(dir,'source','.agent-vault','memory.db-wal')).then(data=>data.length?data:null,()=>null);
  await vault.tool('remember',{scope:'project',project:'agentos-agent',title:'공통 기억',content:'두 vault에 모두 있는 기억.'});
  await vault.tool('doc_write',{path:'projects/agentos-agent/wiki/exists.md',mode:'create',content:'---\ntitle: Exists\nupdated: 2026-01-01\n---\n# Exists\n\nold body\n'});
  await vault.tool('doc_write',{path:'shared/knowledge/same.md',mode:'create',content:'# Same\n\n같은 내용\n'});
 },120_000);
 afterAll(async()=>{await app?.close();await vault?.close();await source?.close();if(dir)await rm(dir,{recursive:true,force:true});});

 const call=async(method:'GET'|'POST'|'DELETE',url:string,body?:unknown,agent=false)=>{
  const reply=await app.inject({method,url,...body===undefined?{}:{payload:body as object},headers:agent?{'x-test-agent':'1'}:{}});
  return {status:reply.statusCode,body:reply.json() as Record<string,any>};
 };
 type Upload={path:string;data:Buffer;lastModified?:number};
 const upload=async(files:Upload[],name='external-vault')=>{
  const started=await call('POST','/api/agent-vault/uploads',{name,files:files.length,bytes:files.reduce((sum,file)=>sum+file.data.length,0)});
  expect(started.status).toBe(200);
  const id=started.body.id as string;
  for(const file of files){
   for(let offset=0;offset<Math.max(file.data.length,1);offset+=agentVaultUploadLimits.chunkBytes){
    const part=file.data.subarray(offset,offset+agentVaultUploadLimits.chunkBytes);
    const sent=await call('POST','/api/agent-vault/uploads/'+id+'/chunks',{path:file.path,offset,total:file.data.length,data:part.toString('base64'),...file.lastModified?{lastModified:file.lastModified}:{}});
    expect(sent.status,file.path+': '+JSON.stringify(sent.body)).toBe(200);
   }
  }
  return id;
 };
 const text=(value:string)=>Buffer.from(value,'utf8');

 it('serves the graph to the owner only, with explicit and derived edges, focus and limits',async()=>{
  const first=await call('POST','/api/agent-vault/notes',{kind:'knowledge',title:'배포는 blue-green 으로 한다',content:'배포는 blue-green 방식. 롤백은 슬롯 전환.',tags:['deploy-flow'],autoLink:false});
  const second=await call('POST','/api/agent-vault/notes',{kind:'knowledge',title:'배포 방식 정정',content:first.body.ref+' 을 대체한다: 배포는 canary 방식으로 바꾸었다.',tags:['deploy-flow'],autoLink:false});
  const doc=await call('POST','/api/agent-vault/notes',{kind:'note',title:'배포 런북',content:'배포 절차는 '+second.body.ref+' 를 따른다. 백업은 [[Exists]] 참고.',autoLink:false});
  expect([first.status,second.status,doc.status]).toEqual([200,200,200]);
  const linked=await call('POST','/api/agent-vault/notes',{kind:'knowledge',title:'canary 배포 롤백 절차',content:'canary 배포가 실패하면 롤백한다. 배포 방식은 canary.'});
  expect(linked.status).toBe(200);
  expect((linked.body.links as {ref:string}[]).length).toBeGreaterThan(0);
  const graph=await call('GET','/api/agent-vault/graph?project=agentos-agent');
  expect(graph.status).toBe(200);
  const edges=graph.body.edges as {source:string;target:string;type:string;weight:number}[];
  const between=(a:string,b:string,type:string)=>edges.some(edge=>edge.type===type&&(edge.source===a&&edge.target===b||edge.source===b&&edge.target===a));
  expect(between(second.body.ref,first.body.ref,'replaces')).toBe(true);
  expect(between(doc.body.ref,second.body.ref,'link')).toBe(true);
  expect(between(doc.body.ref,'projects/agentos-agent/wiki/exists.md','link')).toBe(true);
  expect(edges.some(edge=>edge.source===linked.body.ref||edge.target===linked.body.ref)).toBe(true);
  expect((graph.body.nodes as {id:string;kind:string}[]).find(node=>node.id===doc.body.ref)).toMatchObject({kind:'note'});
  const focus=await call('GET','/api/agent-vault/graph?focus='+encodeURIComponent(doc.body.ref)+'&depth=1&edges=link');
  const around=(focus.body.nodes as {id:string}[]).map(node=>node.id);
  expect(around).toEqual(expect.arrayContaining([doc.body.ref,second.body.ref,'projects/agentos-agent/wiki/exists.md']));
  expect(around).not.toContain(first.body.ref);
  // Depth 1 over link edges: every other node links to the focus or is linked from it (the auto-linked note may link to it too).
  for(const id of around.filter(id=>id!==doc.body.ref))expect((focus.body.edges as {source:string;target:string;type:string}[]).some(edge=>edge.type==='link'&&[edge.source,edge.target].includes(id)&&[edge.source,edge.target].includes(doc.body.ref)),id).toBe(true);
  expect((await call('GET','/api/agent-vault/graph?limit=10')).body.nodes.length).toBeLessThanOrEqual(10);
  expect((await call('GET','/api/agent-vault/graph?limit=5')).status).toBe(422);
  expect((await call('GET','/api/agent-vault/graph',undefined,true)).status).toBe(403);
 },120_000);

 it('refuses bad paths, hidden and binary files, out-of-order chunks and oversized uploads; owner only',async()=>{
  expect((await call('POST','/api/agent-vault/uploads',{files:1,bytes:10},true)).status).toBe(403);
  expect((await call('POST','/api/agent-vault/uploads',{files:agentVaultUploadLimits.files+1,bytes:10})).status).toBe(422);
  expect((await call('POST','/api/agent-vault/uploads',{files:1,bytes:agentVaultUploadLimits.totalBytes+1})).status).toBe(422);
  const started=await call('POST','/api/agent-vault/uploads',{files:2,bytes:20});
  const id=started.body.id as string,chunk=(body:Record<string,unknown>)=>call('POST','/api/agent-vault/uploads/'+id+'/chunks',{offset:0,total:4,data:text('abcd').toString('base64'),...body});
  for(const path of ['../escape.md','/abs.md','a/../../x.md','a\\b.md','C:/x.md'])expect((await chunk({path})).status,path).toBe(422);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/chunks',{path:'a\u0000b.md',offset:0,total:4,data:'YWJjZA=='})).status).toBe(422);
  expect((await chunk({path:'.git/config.md'})).status).toBe(422);
  expect((await chunk({path:'photo.png'})).status).toBe(422);
  expect((await chunk({path:'big.md',total:agentVaultUploadLimits.fileBytes+1})).status).toBe(422);
  expect((await chunk({path:'later.md',offset:2})).status).toBe(409);
  expect((await chunk({path:'more.md',total:100,data:text('x'.repeat(30)).toString('base64')})).status).toBe(422);
  expect((await chunk({path:'agent.md'},)).status).toBe(200);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/chunks',{path:'agent.md',offset:4,total:4,data:'YQ=='},true)).status).toBe(403);
  // Not complete yet: no plan.
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).status).toBe(409);
  expect((await call('DELETE','/api/agent-vault/uploads/'+id)).status).toBe(200);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).status).toBe(404);
  expect(await readdir(staging)).not.toContain(id);
 },60_000);

 it('previews, classifies and applies an uploaded Agent Vault with a backup, then finds the rest duplicate',async()=>{
  const files:Upload[]=[
   {path:'projects/demo/wiki/intro.md',data:text('# Demo intro\n\nDemo 프로젝트 소개. [[Exists]] 참고.\n')},
   {path:'projects/agentos-agent/wiki/exists.md',data:text('---\ntitle: Exists\nupdated: 2025-01-01\n---\n# Exists\n\nother body\n')},
   {path:'shared/knowledge/same.md',data:text('---\ntitle: Same\n---\n# Same\n\n같은 내용\n')},
   {path:'shared/knowledge/big.md',data:text('# Big\n\n'+'긴 문서 '.repeat(200_000))},
   {path:'user/secret.md',data:text('# Keys\n\nkey = '+fakeKey+'\n')},
   {path:'projects/demo/wiki/broken.md',data:Buffer.from([0xff,0xfe,0x41,0x00])},
   {path:'_meta/projects-index.md',data:text('# registry')},
   {path:'projects/demo/weekly/2026-01.md',data:text('# week')},
   {path:'projects/demo/long-term/2026-01-02.md',data:text('# 이전 형식 기억\n\n예전 장기 기억 파일.\n')},
   {path:'README.md',data:text('# vault')},
   {path:'_meta/settings.json',data:text('{}')},
   {path:'.agent-vault/memory.db',data:sourceDb},
   ...sourceWal?[{path:'.agent-vault/memory.db-wal',data:sourceWal}]:[],
  ];
  const id=await upload(files);
  const planned=await call('POST','/api/agent-vault/uploads/'+id+'/plan',{});
  expect(planned.status,JSON.stringify(planned.body)).toBe(200);
  const plan=planned.body;
  expect(plan.layout).toBe('agent-vault');
  expect(plan.detected).toMatchObject({projects:['agentos-agent','demo'],database:true});
  expect(plan.newProjects).toEqual(['demo']);
  const action=(path:string)=>(plan.items as {path:string;action:string}[]).find(item=>item.path===path)?.action;
  expect(action('projects/demo/wiki/intro.md')).toBe('create');
  expect(action('projects/agentos-agent/wiki/exists.md')).toBe('conflict');
  expect(action('shared/knowledge/same.md')).toBe('duplicate');
  expect(action('shared/knowledge/big.md')).toBe('invalid');
  expect(action('user/secret.md')).toBe('credential');
  expect(action('projects/demo/wiki/broken.md')).toBe('invalid');
  expect(action('_meta/projects-index.md')).toBe('skipped');
  expect(action('projects/demo/weekly/2026-01.md')).toBe('skipped');
  expect(action('projects/demo/long-term/2026-01-02.md')).toBe('create');
  expect(action('_meta/settings.json')).toBe('skipped');
  const fromDb=(plan.items as {path:string;title:string;action:string}[]).filter(item=>item.path.startsWith('.agent-vault/memory.db#'));
  expect(fromDb.find(item=>item.title==='외부 기억: 빌드 캐시')?.action).toBe('create');
  expect(fromDb.find(item=>item.title==='공통 기억')?.action).toBe('duplicate');
  expect(fromDb.find(item=>item.title==='외부 전역 기억')?.action).toBe('create');
  expect(fromDb.find(item=>item.title==='외부 점검 기록')?.action).toBe('create');
  expect(plan.counts.credential).toBe(1);expect(plan.counts.conflict).toBe(1);
  // Planning wrote nothing.
  await expect(vault.tool('doc_read',{path:'projects/demo/wiki/intro.md'})).rejects.toMatchObject({code:'not_found'});
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/apply',{planId:'0000000000000000'})).status).toBe(409);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/apply',{planId:plan.planId},true)).status).toBe(403);
  const applied=await call('POST','/api/agent-vault/uploads/'+id+'/apply',{planId:plan.planId});
  expect(applied.status,JSON.stringify(applied.body)).toBe(200);
  const result=applied.body;
  expect(result.counts.failed).toBe(0);
  expect(result.counts.created).toBe(5);
  expect(result.createdProjects).toEqual(['demo']);
  expect(result.linkCheck).toMatchObject({total:expect.any(Number),broken:expect.any(Number)});
  expect(typeof result.backup).toBe('string');
  const manifest=JSON.parse(await readFile(join(result.backup,'manifest.json'),'utf8')) as {planId:string;database:string|null};
  expect(manifest.planId).toBe(plan.planId);expect(manifest.database).toBe('memory.db');
  expect((await stat(join(result.backup,'memory.db'))).size).toBeGreaterThan(0);
  expect(String((await vault.tool('doc_read',{path:'projects/demo/wiki/intro.md'})).content)).toContain('Demo 프로젝트 소개');
  const found=await vault.tool('long_search',{scope:'project',project:'agentos-agent',query:'빌드 캐시'});
  expect(JSON.stringify(found.results)).toContain('/tmp/build-cache');
  const global=await vault.tool('long_search',{scope:'global',query:'전역 범위'});
  expect(JSON.stringify(global.results)).toContain('외부 전역 기억');
  expect(String((await vault.tool('doc_read',{path:'projects/agentos-agent/wiki/exists.md'})).content)).toContain('old body');
  // The staged files are gone, and the graph sees the import.
  expect(await readdir(staging)).not.toContain(id);
  const graph=await call('GET','/api/agent-vault/graph');
  expect((graph.body.nodes as {id:string}[]).some(node=>node.id==='projects/demo/wiki/intro.md')).toBe(true);
  // The same upload again: everything already there.
  const again=await upload(files.filter(file=>file.path.startsWith('.agent-vault/')||file.path==='projects/demo/wiki/intro.md'));
  const second=(await call('POST','/api/agent-vault/uploads/'+again+'/plan',{})).body;
  expect(second.counts.create).toBe(0);
  expect(second.counts.duplicate).toBeGreaterThanOrEqual(4);
  await call('DELETE','/api/agent-vault/uploads/'+again);
 },180_000);

 it('applies the conflict policies (keep both, prefer newer with backup) and maps everything into one project',async()=>{
  const newer:Upload={path:'projects/agentos-agent/wiki/exists.md',data:text('---\ntitle: Exists\nupdated: 2099-01-01\n---\n# Exists\n\nnewer body\n')};
  const id=await upload([newer]);
  const keep=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{conflict:'keep-both'})).body;
  expect(keep.items[0]).toMatchObject({action:'keep-both',target:expect.stringMatching(/^projects\/agentos-agent\/wiki\/exists-imported-[0-9a-f]{8}\.md$/)});
  const prefer=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{conflict:'prefer-newer'})).body;
  expect(prefer.items[0]).toMatchObject({action:'replace',target:'projects/agentos-agent/wiki/exists.md'});
  const applied=(await call('POST','/api/agent-vault/uploads/'+id+'/apply',{conflict:'prefer-newer',planId:prefer.planId})).body;
  expect(applied.counts.replaced).toBe(1);
  expect(await readFile(join(applied.backup,'files','projects','agentos-agent','wiki','exists.md'),'utf8')).toContain('old body');
  expect(String((await vault.tool('doc_read',{path:'projects/agentos-agent/wiki/exists.md'})).content)).toContain('newer body');
  // An older upload of the same note is kept out by prefer-newer.
  const older=await upload([{path:newer.path,data:text('---\ntitle: Exists\nupdated: 2001-01-01\n---\n# Exists\n\nancient\n')}]);
  expect((await call('POST','/api/agent-vault/uploads/'+older+'/plan',{conflict:'prefer-newer'})).body.items[0].action).toBe('conflict');
  await call('DELETE','/api/agent-vault/uploads/'+older);
  // projectMode single: projects, shared knowledge and user notes all go under one project.
  const single=await upload([{path:'projects/other/wiki/x.md',data:text('# X\n\nx body\n')},{path:'shared/knowledge/y.md',data:text('# Y\n\ny body\n')},{path:'user/z.md',data:text('# Z\n\nz body\n')}]);
  expect((await call('POST','/api/agent-vault/uploads/'+single+'/plan',{projectMode:'single'})).status).toBe(422);
  const mapped=(await call('POST','/api/agent-vault/uploads/'+single+'/plan',{projectMode:'single',project:'imported-vault'})).body;
  expect((mapped.items as {target:string}[]).map(item=>item.target).sort()).toEqual(['projects/imported-vault/wiki/shared/y.md','projects/imported-vault/wiki/user/z.md','projects/imported-vault/wiki/x.md']);
  expect(mapped.newProjects).toEqual(['imported-vault']);
  await call('DELETE','/api/agent-vault/uploads/'+single);
 },180_000);

 it('imports a plain Markdown folder under one project and cleans up cancelled uploads',async()=>{
  const id=await upload([{path:'daily/2026-12-01.md',data:text('# 회의록\n\n결정: 금요일 배포.\n')},{path:'ideas.md',data:text('아이디어 목록\n')}],'My Notes');
  const plan=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{project:'agentos-agent'})).body;
  expect(plan.layout).toBe('markdown');
  expect((plan.items as {target:string;action:string}[]).map(item=>[item.target,item.action]).sort()).toEqual([['projects/agentos-agent/wiki/my-notes/daily/2026-12-01.md','create'],['projects/agentos-agent/wiki/my-notes/ideas.md','create']]);
  const applied=(await call('POST','/api/agent-vault/uploads/'+id+'/apply',{project:'agentos-agent',planId:plan.planId})).body;
  expect(applied.counts.created).toBe(2);
  // Only new notes: the backup holds the manifest and no files.
  expect(await readdir(join(applied.backup,'files'))).toEqual([]);
 },120_000);
});
