import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {KnowledgeService} from '@agent-os/knowledge';
import {appendEvent} from '@agent-os/db';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {AgentVaultService,editMode,registerAgentVaultRoutes,wikiLinks} from '../../apps/control/src/agent-vault-service.ts';
import {AgentVaultTools} from '../../apps/control/src/agent-vault-tools.ts';
import {legacySources} from '../../apps/control/src/agent-vault-import.ts';
import {MemoryService} from '../../apps/control/src/memory.ts';
import {AgentService} from '../../apps/control/src/agents.ts';
import {AgentVault,findVaultBundle} from '../../apps/control/src/native-memory.ts';
import {memoryTools} from '../../apps/control/src/native-agent-tools.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,type Turn} from './native-model.ts';

/*
 * Agent Vault (the owner's skill) as the default memory and knowledge base. These run against the real skill bundle over its MCP
 * server with a temporary vault created by the skill's own `init`; the owner's vault is never touched. Where the bundle is not
 * installed the bundle-backed suites are skipped (with the reason below) and only the fallback is checked.
 */
const bundle=await findVaultBundle([process.env.AGENTOS_VAULT_BUNDLE??'',join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault'),join(homedir(),'.agents','skills','agent-vault')].filter(Boolean));
const skipReason='Agent Vault bundle not installed (set AGENTOS_VAULT_BUNDLE or install ~/.agents/skills/agent-vault)';
if(!bundle)console.warn('agent-vault-service.test: '+skipReason+'; bundle-backed tests are skipped.');
// Assembled at run time so no key-shaped literal sits in the source.
const fakeKey=['sk','ant','api03','Qw'.repeat(24)].join('-');
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const delegated:Principal={...owner,delegated:true};
const subagent:Principal={id:'agent:'+randomUUID(),kind:'agent',agentId:randomUUID(),runId:randomUUID(),leaseEpoch:1,permissions:['memory:add','memory:search','memory:update','knowledge:read','knowledge:write'],prefixes:[]};

/** A fake owner session: an `x-test-agent` header stands for a delegated agent credential projected onto the owner. */
const fakeAuth=(()=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?delegated:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();

describe('Agent Vault routes are owner only',()=>{
 it('classifies every Agent Vault route as deny for agent credentials',()=>{
  const routes=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/agent-vault/'));
  expect(routes.length).toBe(39);// including POST /uploads/:id/batch, the archive upload (archive, :id/archive, :id/extract), the apply job (POST/GET :id/job, GET jobs), GET /hub, and the managed bundle and upkeep (update ×5, embed ×2, wiki-lint ×2)
  expect(agentRoutePolicies.filter(([,url])=>url.startsWith('/api/cli/agent-vault')).map(([,,policy])=>policy)).toEqual(['deny','deny','deny']);
  for(const [method,url] of routes)expect(agentRoutePolicy(method,url),method+' '+url).toBe('deny');
 });
 it('reads wikilinks and the skill write rules without a vault',()=>{
  expect(wikiLinks('See [[Deploy notes]], [[projects/a/wiki/x|x]] and [[Deploy notes#Steps]]; memory:12 and memory:12.')).toEqual(['Deploy notes','projects/a/wiki/x','memory:12']);
  expect([editMode('projects/p/wiki/a.md'),editMode('user/profile.md'),editMode('projects/p/weekly/2026-01.md'),editMode('projects/p/logs/x.md'),editMode('_meta/SCHEMA.md'),editMode('shared/knowledge/a.md')]).toEqual(['replace','append',null,null,null,'replace']);
 });
});

describe('without the Agent Vault bundle the old stores stay in use',()=>{
 it('reports the bundle as missing and answers browse routes with a clear 503',async()=>{
  const service=new AgentVaultService(undefined);
  expect(await service.status(owner)).toMatchObject({state:'missing',bundle:{found:false}});
  await expect(service.list(owner,{})).rejects.toMatchObject({code:'agent_vault_missing',status:503});
  await expect(service.importPreview(owner)).rejects.toMatchObject({code:'agent_vault_missing'});
  await expect(service.status(delegated)).rejects.toMatchObject({status:403});
 });
 it('leaves every memory_* and knowledge_* call with the old services',()=>{
  const tools=new AgentVaultTools(undefined);
  for(const name of ['memory_add','memory_search','memory_update','memory_delete','knowledge_search','knowledge_record','knowledge_fetch','knowledge_link','knowledge_revise','knowledge_neighbors','knowledge_operation'])expect(tools.handles(name,{}),name).toBe(false);
  expect(tools.available).toBe(false);
 });
 it('routes sandboxed agents\' tool calls: Agent Vault when it answers, the old stores otherwise',async()=>{
  const calls:string[]=[];
  const dispatcher=(vaultTools:AgentVaultTools|undefined)=>Object.assign(Object.create(AgentService.prototype) as AgentService,{livePrincipal:async(p:Principal)=>p,dependencies:{vaultTools,
   knowledge:{invoke:async(name:string)=>{calls.push('knowledge:'+name);return {store:'old'};}},memory:{invoke:async(name:string)=>{calls.push('memory:'+name);return {store:'old'};}}}});
  const vaultTools=Object.assign(new AgentVaultTools(undefined),{handles:(name:string,args:{memory_id?:string})=>name!=='memory_update'||args.memory_id?.startsWith('memory:')===true,invoke:async(name:string)=>{calls.push('vault:'+name);return {store:'agent-vault'};}});
  const withVault=dispatcher(vaultTools),without=dispatcher(undefined);
  await withVault.invokeTool('memory_add',{text:'x',idempotency_key:'k'},subagent);
  await withVault.invokeTool('memory_update',{memory_id:'m-old'},subagent);
  await withVault.invokeTool('knowledge_search',{query:'x'},subagent);
  await without.invokeTool('memory_search',{query:'x'},subagent);
  await without.invokeTool('knowledge_fetch',{id:'memory:1'},subagent);
  expect(calls).toEqual(['vault:memory_add','memory:memory_update','vault:knowledge_search','memory:memory_search','knowledge:knowledge_fetch']);
 });
 it('finds no bundle where none is installed',async()=>{expect(await findVaultBundle([join(tmpdir(),'no-such-vault-'+randomUUID())])).toBeNull();});
});

describe.skipIf(bundle===null)('Agent Vault service over the real skill bundle ('+(bundle??skipReason)+')',()=>{
 let dir:string,vault:AgentVault,service:AgentVaultService,app:FastifyInstance;
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-vault-service-'));
  vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});
  service=new AgentVaultService(vault);
  app=Fastify();
  // The error envelope of Control (main.ts): AppErrors keep their status, validation failures are 422.
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(error instanceof Error&&error.name==='ZodError'?422:500).send({error:{code:'invalid_input',message:error instanceof Error?error.message:''}}));
  registerAgentVaultRoutes(app,{service,auth:fakeAuth});await app.ready();
 },60_000);
 afterAll(async()=>{await app?.close();await vault?.close();if(dir)await rm(dir,{recursive:true,force:true});});
 const call=async(method:'GET'|'POST'|'PUT',url:string,body?:unknown,agent=false)=>{
  const reply=await app.inject({method,url,...body===undefined?{}:{payload:body as object},headers:agent?{'x-test-agent':'1'}:{}});
  return {status:reply.statusCode,body:reply.json() as Record<string,any>};
 };

 it('creates, lists, reads, searches and updates through the routes',async()=>{
  const knowledge=await call('POST','/api/agent-vault/notes',{kind:'knowledge',title:'소유자는 한국어 답변을 선호한다',content:'답변은 한국어로 간결하게. 배포 절차는 [[배포 절차]] 문서를 본다.',tags:['preference']});
  expect(knowledge.status).toBe(200);expect(knowledge.body.ref).toMatch(/^memory:\d+$/);
  const note=await call('POST','/api/agent-vault/notes',{kind:'note',title:'배포 절차',content:'1. 백업\n2. 해시 검증\n3. 반영\n\n관련: '+knowledge.body.ref,docType:'decision',tags:['deploy']});
  expect(note.status).toBe(200);expect(note.body.ref).toMatch(/^projects\/agentos-agent\/wiki\/.+\.md$/);
  const global=await call('POST','/api/agent-vault/notes',{kind:'knowledge',space:'global',title:'이 컴퓨터는 Mac mini',content:'Apple silicon Mac mini, macOS'});
  expect(global.status).toBe(200);
  const log=await call('POST','/api/agent-vault/notes',{kind:'log',title:'배포 점검',content:'명령: npm test — 결과: 통과'});
  expect(log.body.ref).toMatch(/^memory:\d+$/);

  const listed=await call('GET','/api/agent-vault/notes?kind=knowledge&limit=10');
  expect(listed.status).toBe(200);
  expect(listed.body.items.map((item:{ref:string})=>item.ref)).toContain(knowledge.body.ref);
  expect(listed.body.items.every((item:{kind:string;space:string})=>item.kind==='knowledge'&&item.space==='project')).toBe(true);
  const page=await call('GET','/api/agent-vault/notes?kind=knowledge&limit=1&offset=0');
  expect(page.body.items).toHaveLength(1);
  const globalList=await call('GET','/api/agent-vault/notes?space=global&kind=knowledge');
  expect(globalList.body.items.map((item:{title:string})=>item.title)).toContain('이 컴퓨터는 Mac mini');
  const documents=await call('GET','/api/agent-vault/notes?kind=note&query='+encodeURIComponent('배포'));
  expect(documents.body.items.map((item:{ref:string})=>item.ref)).toEqual([note.body.ref]);
  const userNote=await call('GET','/api/agent-vault/notes?space=user&kind=knowledge');
  expect(userNote.status).toBe(422);

  const read=await call('GET','/api/agent-vault/note?ref='+encodeURIComponent(note.body.ref));
  expect(read.status).toBe(200);
  expect(read.body).toMatchObject({kind:'note',title:'배포 절차',edit:'replace',space:'project',project:'agentos-agent'});
  expect(read.body.content).toContain('해시 검증');expect(read.body.content).not.toMatch(/^---/);
  expect(read.body.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(read.body.links).toEqual([{target:knowledge.body.ref,ref:knowledge.body.ref,title:null}]);
  const memory=await call('GET','/api/agent-vault/note?ref='+knowledge.body.ref);
  expect(memory.body).toMatchObject({kind:'knowledge',edit:null,status:'active',tags:['preference']});
  expect(memory.body.links[0]).toMatchObject({target:'배포 절차',ref:note.body.ref});

  const found=await call('GET','/api/agent-vault/search?q='+encodeURIComponent('한국어 답변'));
  expect(found.body.items.some((item:{ref:string})=>item.ref===knowledge.body.ref)).toBe(true);
  const documentsOnly=await call('GET','/api/agent-vault/search?kind=note&q='+encodeURIComponent('해시 검증'));
  expect(documentsOnly.body.items.map((item:{ref:string})=>item.ref)).toEqual([note.body.ref]);

  const updated=await call('PUT','/api/agent-vault/note',{ref:note.body.ref,content:'# 배포 절차\n\n1. 백업\n2. 해시 검증\n3. 반영\n4. 상태 확인\n\n관련: '+knowledge.body.ref,expectedHash:read.body.sha256});
  expect(updated.status).toBe(200);expect(updated.body.sha256).not.toBe(read.body.sha256);
  const stale=await call('PUT','/api/agent-vault/note',{ref:note.body.ref,content:'덮어쓰기',expectedHash:read.body.sha256});
  expect(stale.status).toBe(409);
  const immutable=await call('PUT','/api/agent-vault/note',{ref:knowledge.body.ref,content:'바꾸기',expectedHash:read.body.sha256});
  expect(immutable.status).toBe(422);expect(immutable.body.error.message).toMatch(/바꿀 수 없는 기록/);
  const reconsider=await call('POST','/api/agent-vault/reconsider',{ref:knowledge.body.ref,feedback:'소유자가 영어 답변도 괜찮다고 했다.'});
  expect(reconsider.status).toBe(200);expect(reconsider.body).toMatchObject({ref:knowledge.body.ref,queued:true});

  const journal=await call('GET','/api/agent-vault/journal?kind=log');
  expect(journal.body.items.map((item:{ref:string})=>item.ref)).toContain(log.body.ref);
  expect(journal.body.items.every((item:{kind:string})=>item.kind==='log')).toBe(true);

  const links=await call('GET','/api/agent-vault/links?ref='+knowledge.body.ref);
  expect(links.status).toBe(200);
  expect(links.body.outgoing).toEqual([{target:'배포 절차',ref:note.body.ref,title:'배포 절차'}]);
  expect(links.body.incoming.map((item:{ref:string})=>item.ref)).toContain(note.body.ref);
  // And the other way: the durable memory links the document with a [[wikilink]].
  const backlinks=await call('GET','/api/agent-vault/links?ref='+encodeURIComponent(note.body.ref));
  expect(backlinks.body.incoming.map((item:{ref:string})=>item.ref)).toContain(knowledge.body.ref);
  expect(backlinks.body.outgoing).toEqual([{target:knowledge.body.ref,ref:knowledge.body.ref,title:null}]);

  const status=await call('GET','/api/agent-vault/status');
  expect(status.body).toMatchObject({state:'ready',bundle:{found:true,path:bundle},defaultProject:'agentos-agent',capabilities:{delete:false,updateKnowledge:false}});
  const project=status.body.projects.find((item:{id:string})=>item.id==='agentos-agent');
  expect(project.counts).toMatchObject({knowledge:1,log:1});expect(project.counts.documents).toBeGreaterThan(0);
  expect(status.body.global.knowledge).toBe(1);
 },120_000);

 it('surfaces the vault refusing credentials as a clear error',async()=>{
  const refused=await call('POST','/api/agent-vault/notes',{kind:'knowledge',title:'키',content:'api key '+fakeKey});
  expect(refused.status).toBe(422);
  expect(JSON.stringify(refused.body)).toMatch(/자격 증명/);
 },60_000);

 it('refuses delegated agent credentials on every route',async()=>{
  for(const [method,url,body] of [['GET','/api/agent-vault/status'],['GET','/api/agent-vault/notes'],['GET','/api/agent-vault/search?q=x'],['POST','/api/agent-vault/notes',{kind:'knowledge',title:'x',content:'y'}],['POST','/api/agent-vault/import/preview',{}]] as const){
   const reply=await call(method,url,body,true);
   expect(reply.status,method+' '+url).toBe(403);
  }
 },60_000);

 it('answers the library memory_* and knowledge_* tools for sub-agents with Agent Vault, keeping old ids with the old stores',async()=>{
  const tools=new AgentVaultTools(vault);
  const key=randomUUID();
  expect(tools.handles('memory_add',{text:'x',idempotency_key:key})).toBe(true);
  expect(tools.handles('memory_update',{memory_id:'3f0e8c3a-0000-4000-8000-000000000001'})).toBe(false);
  expect(tools.handles('memory_update',{memory_id:'memory:4'})).toBe(true);
  expect(tools.handles('knowledge_fetch',{id:randomUUID()})).toBe(false);
  expect(tools.handles('knowledge_fetch',{id:'memory:1'})).toBe(true);
  const added=await tools.invoke('memory_add',{text:'빌드 서버는 build-01이다\n배포 전에 그 서버에서 테스트한다.',idempotency_key:key},subagent) as {state:string;result:{ref:string;results:{event:string}[]}};
  expect(added.state).toBe('recorded');expect(added.result.ref).toMatch(/^memory:\d+$/);expect(added.result.results[0]!.event).toBe('ADD');
  const replay=await tools.invoke('memory_add',{text:'빌드 서버는 build-01이다\n배포 전에 그 서버에서 테스트한다.',idempotency_key:key},subagent) as {result:{ref:string;results:{event:string}[]}};
  expect(replay.result.ref).toBe(added.result.ref);expect(replay.result.results[0]!.event).toBe('NONE');
  const searched=await tools.invoke('memory_search',{query:'build-01',limit:5},subagent) as {scope:string;results:{memory_id:string;text:string}[]};
  expect(searched.scope).toBe('agent-vault');expect(searched.results.some(item=>item.memory_id===added.result.ref)).toBe(true);
  await expect(tools.invoke('memory_update',{memory_id:added.result.ref,expected_revision:'a'.repeat(64),text:'x',idempotency_key:randomUUID()},subagent)).rejects.toMatchObject({status:422});
  await expect(tools.invoke('memory_add',{text:'x',idempotency_key:randomUUID()},{...subagent,permissions:[]})).rejects.toMatchObject({status:403});

  const recorded=await tools.invoke('knowledge_record',{title:'릴리스 체크리스트',type:'runbook',body:'- 변경 기록\n- 태그',idempotency_key:randomUUID()},subagent) as {record_id:string;revision:string;publish_state:string;operation_id:string};
  expect(recorded.publish_state).toBe('recorded');
  // A sub-agent's record lands as a report for review, not as accepted knowledge.
  expect(recorded.record_id).toMatch(/^projects\/agentos-agent\/wiki\/proposals\/.+\.md$/);
  expect(tools.handles('knowledge_operation',{operation_id:recorded.operation_id})).toBe(true);
  const fetched=await tools.invoke('knowledge_fetch',{id:recorded.record_id},subagent) as {title:string;body:string;revision:string};
  expect(fetched.title).toBe('릴리스 체크리스트');expect(fetched.body).toContain('변경 기록');expect(fetched.revision).toBe(recorded.revision);
  const revised=await tools.invoke('knowledge_revise',{record_id:recorded.record_id,expected_revision:recorded.revision,replacement:{kind:'knowledge',title:'릴리스 체크리스트',type:'runbook',body:'- 변경 기록\n- 태그\n- 공지'},idempotency_key:randomUUID()},subagent) as {revision:string};
  expect(revised.revision).not.toBe(recorded.revision);
  const linked=await tools.invoke('knowledge_link',{source_id:recorded.record_id,relation:'depends_on',target_id:added.result.ref,evidence:'빌드 서버에서 테스트',idempotency_key:randomUUID()},subagent) as {revision:string};
  expect(linked.revision).not.toBe(revised.revision);
  const neighbors=await tools.invoke('knowledge_neighbors',{id:recorded.record_id},subagent) as {results:{id:string}[]};
  expect(neighbors.results.map(item=>item.id)).toContain(added.result.ref);
  const knowledgeSearch=await tools.invoke('knowledge_search',{query:'릴리스 체크리스트'},subagent) as {results:{id:string}[]};
  expect(knowledgeSearch.results.map(item=>item.id)).toContain(recorded.record_id);
 },120_000);

 it('gives the native agent memory_search, memory_remember and vault_read with project and kind options',async()=>{
  const [search,remember,read]=memoryTools(vault);
  expect([search!.name,remember!.name,read!.name]).toEqual(['memory_search','memory_remember','vault_read']);
  const kept=await remember!.execute('c1',{title:'문서: 백업 위치',content:'백업은 /Volumes/Backup 에 있다.',kind:'note'} as never);
  const ref=(kept.details as {ref:string}).ref;
  expect(ref).toMatch(/^projects\/agentos-agent\/wiki\/.+\.md$/);
  const hits=await search!.execute('c2',{query:'Backup',kind:'note'} as never);
  expect((hits.details as {refs:string[]}).refs).toContain(ref);
  const opened=await read!.execute('c3',{ref} as never);
  expect((opened.content[0] as {text:string}).text).toContain('/Volumes/Backup');
  const global=await remember!.execute('c4',{title:'전역 사실',content:'시간대는 Asia/Seoul',scope:'global'} as never);
  expect((global.details as {ref:string}).ref).toMatch(/^memory:\d+$/);
  const globalHits=await search!.execute('c5',{query:'Asia/Seoul',scope:'global',kind:'knowledge'} as never);
  expect((globalHits.details as {refs:string[]}).refs).toContain((global.details as {ref:string}).ref);
 },60_000);
});

describe.skipIf(bundle===null)('importing the old stores into Agent Vault (temporary database and vault)',()=>{
 let f:IntegrationFixture,dir:string,vault:AgentVault,knowledge:KnowledgeService,service:AgentVaultService;
 beforeEach(async()=>{
  f=await integrationFixture();
  dir=await mkdtemp(join(tmpdir(),'aos-vault-import-'));
  vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});
  knowledge=new KnowledgeService(f.db,{vault:f.config.vault});await knowledge.start();await knowledge.registerManagedFolders(f.owner);
  // Old shared memory: without an OpenAI key the listing falls back to the entries AgentOS kept in its database.
  for(const text of ['소유자는 회의록을 표로 받기를 원한다','배포는 금요일에 하지 않는다','password: '+'Zx9'.repeat(8)]){
   const operation=randomUUID(),memoryId='m-'+randomUUID();
   await f.db.sql`INSERT INTO memory_operations(id,principal_id,idempotency_key,payload_hash,kind,text,created_by,state) VALUES(${operation},${f.owner.id},${randomUUID()},${'a'.repeat(64)},'add',${text},${f.owner.id},'recorded')`;
   await f.db.sql`INSERT INTO memory_refs(memory_id,operation_id,created_by,revision,text,upstream_metadata) VALUES(${memoryId},${operation},${f.owner.id},${'b'.repeat(64)},${text},${f.db.sql.json({})})`;
  }
  for(const title of ['Docker VM 크기','릴리스 절차'])await knowledge.record({title,type:'concept',body:'# '+title+'\n\n'+title+'에 대한 기록입니다.',idempotency_key:randomUUID()},f.owner);
  await knowledge.reindex(f.owner);
  service=new AgentVaultService(vault,{legacy:legacySources({memory:new MemoryService(f.db,f.config,f.store),knowledge})});
 },90_000);
 afterEach(async()=>{await vault?.close();await knowledge?.stop();await f?.close();if(dir)await rm(dir,{recursive:true,force:true});},60_000);

 it('previews first, skips credentials, applies exactly the previewed plan and never imports twice',async()=>{
  const plan=await service.importPreview(f.owner);
  expect(plan.counts).toEqual({create:4,duplicate:0,credential:1,skipped:0});
  expect(plan.items.find(item=>item.action==='credential')).toMatchObject({source:'memory',target:'knowledge'});
  expect(plan.items.filter(item=>item.source==='knowledge').map(item=>item.title).sort()).toEqual(['Docker VM 크기','릴리스 절차']);
  // The preview changed nothing.
  expect((await vault.tool('history',{scope:'project',project:'agentos-agent',kind:'knowledge',limit:50})).records).toEqual([]);
  await expect(service.importApply(f.owner,{planId:'0'.repeat(16)})).rejects.toMatchObject({code:'revision_conflict',status:409});
  await expect(service.importApply(delegated,{planId:plan.planId})).rejects.toMatchObject({status:403});
  const applied=await service.importApply(f.owner,{planId:plan.planId});
  expect(applied.counts).toEqual({created:4,duplicate:0,credential:1,skipped:0,failed:0});
  const memories=(await vault.tool('history',{scope:'project',project:'agentos-agent',kind:'knowledge',limit:50})).records as {title:string;tags:string[]}[];
  expect(memories.map(item=>item.title).sort()).toEqual(['배포는 금요일에 하지 않는다','소유자는 회의록을 표로 받기를 원한다']);
  expect(memories.every(item=>item.tags.includes('imported'))).toBe(true);
  const document=applied.items.find(item=>item.title==='릴리스 절차')!;
  expect(document.ref).toMatch(/^projects\/agentos-agent\/wiki\/imported\/.+\.md$/);
  expect((await vault.read(document.ref!)).content).toContain('릴리스 절차에 대한 기록입니다.');
  const again=await service.importPreview(f.owner);
  expect(again.counts).toEqual({create:0,duplicate:4,credential:1,skipped:0});
  expect(again.planId).not.toBe(plan.planId);
 },180_000);
});

describe.skipIf(bundle===null)('sub-agents share Agent Vault with the main agent',()=>{
 let f:IntegrationFixture,dir:string,vault:AgentVault,service:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();dir=await mkdtemp(join(tmpdir(),'aos-vault-child-'));vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});},60_000);
 afterEach(async()=>{await service?.close();await vault?.close();await f?.close();if(dir)await rm(dir,{recursive:true,force:true});},60_000);

 it('gives a child agent the same memory tools and the Agent Vault guide, and its memory_remember lands in the vault',async()=>{
  const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request);
   if(isChild(request))return results.length?{text:'child kept it'}:{tools:[{name:'memory_remember',args:{title:'하위 에이전트가 찾은 사실',content:'CI 캐시는 7일 뒤 지워진다.'}}]};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'CI 캐시 보존 기간을 기억해 둬'}}]};
   const id=results.filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[])[0];
   if(id&&!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};
   return {text:'done'};
  });
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},memory:vault});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'기억시켜 줘',idempotencyKey:'k-child'});
  expect((await service.completion(accepted.runId,AbortSignal.timeout(60_000))).state).toBe('succeeded');
  const child=model.requests.find(isChild)!;
  expect(child).toBeDefined();
  expect(toolNamesOf(child)).toEqual(expect.arrayContaining(['memory_search','memory_remember','vault_read']));
  expect(systemPromptOf(child)).toContain('Agent Vault is your long-term memory');
  expect(systemPromptOf(model.requests[0]!)).toContain('Agent Vault is your long-term memory');
  const found=await vault.search('CI 캐시',5,{kind:'knowledge'});
  expect(found.some(note=>note.title==='하위 에이전트가 찾은 사실')).toBe(true);
 },120_000);
});
