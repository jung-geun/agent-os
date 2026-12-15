import {randomUUID} from 'node:crypto';
import {mkdir,readdir,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {KnowledgeService} from '@agent-os/knowledge';
import type {Principal} from '@agent-os/contracts';
import {KnowledgeGrantList,OwnerWikiOverview,WikiIndex,WikiLint,WikiLog} from '@agent-os/contracts/memory-view';
import {currentAgentPrincipal} from '@agent-os/db';
import {integrationFixture,profile,seedAgent,seedRun,type IntegrationFixture} from './fixtures.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {StandaloneControlService,readStandaloneControlToken,setStandaloneControlCapabilities} from '../../apps/control/src/standalone-control.ts';
import type {ShellService} from '../../apps/control/src/shell.ts';
import {mainMemoryAction} from '../../apps/control/src/knowledge-routes.ts';
import {AgentService,type AgentDependencies} from '../../apps/control/src/agents.ts';

const receipt=z.object({operation_id:z.uuid(),record_id:z.uuid(),revision:z.string(),path:z.string(),publish_state:z.string()});
const results=z.object({results:z.array(z.object({id:z.string()}))});
const proposal=z.object({proposal_id:z.uuid(),state:z.string()});
const hour=()=>new Date(Date.now()+3_600_000).toISOString();

describe('Main-managed memory wiki: links, proposals and derived views',()=>{
 let f:IntegrationFixture,service:KnowledgeService;
 beforeEach(async()=>{f=await integrationFixture();service=new KnowledgeService(f.db,{vault:f.config.vault});await service.start();await service.registerManagedFolders(f.owner);await service.stop();},60000);
 afterEach(async()=>{vi.restoreAllMocks();await service?.stop();await f?.close();},60000);
 const main=():Principal=>({...f.owner,delegated:true});
 const record=async(title:string,body=title)=>receipt.parse(await service.record({title,type:'concept',body,idempotency_key:randomUUID()},f.owner));
 async function subagent(){const agent=await seedAgent(f,{profile:{...profile,permissions:['knowledge:read','knowledge:write']}}),run=await seedRun(f,agent,{state:'running'});return {agent,principal:await currentAgentPrincipal(f.db.sql,agent.id,run,1)};}
 const link=(agentId:string,target:{record_id?:string;path_prefix?:string},permissions:('read'|'propose')[]=['read'])=>service.grant({agent_id:agentId,...target,permissions,expires_at:hour()},main());

 it('gives a sub-agent nothing without a link and exactly the linked page or folder with one',async()=>{
  const shared=await record('Shared plan alpha'),secret=await record('Owner secret alpha');
  await mkdir(join(f.config.vault,'Projects/shared'),{recursive:true});await mkdir(join(f.config.vault,'Private'),{recursive:true});
  await writeFile(join(f.config.vault,'Projects/shared/notes.md'),'# Folder note\n\nalpha folder content');await writeFile(join(f.config.vault,'Private/diary.md'),'# Diary\n\nalpha private content');await service.reindex(f.owner);
  const {agent,principal}=await subagent(),ids=async(who:Principal)=>results.parse(await service.search({query:'alpha',mode:'keyword'},who)).results.map(row=>row.id).sort();
  const projected:Principal={id:'agent:'+agent.id,kind:'agent',delegated:true,agentId:agent.id,permissions:['knowledge:read','knowledge:write'],prefixes:[]};
  expect(await ids(principal)).toEqual([]);expect(await ids(projected)).toEqual([]);
  await expect(service.fetch({id:shared.record_id},principal)).rejects.toMatchObject({code:'not_found'});
  await expect(service.neighbors({id:shared.record_id},principal)).rejects.toMatchObject({code:'not_found'});
  await link(agent.id,{record_id:shared.record_id});
  expect(await ids(principal)).toEqual([shared.record_id]);expect(await ids(projected)).toEqual([shared.record_id]);
  expect(z.object({id:z.string()}).parse(await service.fetch({id:shared.record_id},principal)).id).toBe(shared.record_id);
  await expect(service.fetch({id:secret.record_id},principal)).rejects.toMatchObject({code:'not_found'});
  await link(agent.id,{path_prefix:'Projects/shared'});
  const [folder]=await f.db.sql`SELECT record_id FROM knowledge_nodes WHERE path='Projects/shared/notes.md'`;
  expect(await ids(principal)).toEqual([shared.record_id,String(folder!.record_id)].sort());
  // Another sub-agent's links never widen this one; Main reads the whole main memory.
  expect(await ids((await subagent()).principal)).toEqual([]);
  expect(await ids(main())).toHaveLength(4);
 });

 it('makes revocation immediate, even for a read already in flight, and honours expiry',async()=>{
  const page=await record('Linked beta page');await service.reindex(f.owner);
  const {agent,principal}=await subagent(),grant=await link(agent.id,{record_id:page.record_id});
  // The linked read works, and an explicit narrowing outside the link stays empty across both resolutions.
  expect(results.parse(await service.search({query:'beta',mode:'keyword'},principal)).results.map(row=>row.id)).toEqual([page.record_id]);
  expect(results.parse(await service.search({query:'beta',mode:'keyword'},{...principal,prefixes:['Elsewhere/']})).results).toEqual([]);
  await expect(service.fetch({id:page.record_id},{...principal,prefixes:['Elsewhere/']})).rejects.toMatchObject({code:'not_found'});
  const internal=service as unknown as {sourceRefs(refs:unknown[],p:Principal):Promise<unknown>},sourceRefs=internal.sourceRefs.bind(service);
  const spy=vi.spyOn(internal,'sourceRefs').mockImplementation(async(refs,p)=>{const value=await sourceRefs(refs,p);await service.revokeGrant(grant.id,main());return value;});
  expect(results.parse(await service.search({query:'beta',mode:'keyword'},principal)).results).toEqual([]);expect(spy).toHaveBeenCalled();spy.mockRestore();
  await expect(service.fetch({id:page.record_id},principal)).rejects.toMatchObject({code:'not_found'});
  expect(await service.revokeGrant(grant.id,f.owner)).toMatchObject({state:'revoked',revoked_by:'main:'+f.owner.id});
  await expect(f.db.sql`UPDATE knowledge_grants SET revoked_at=NULL,revoked_by=NULL WHERE id=${grant.id}`).rejects.toThrow();
  await f.db.sql`INSERT INTO knowledge_grants(vault_id,grantor,grantee_agent_id,record_id,permissions,expires_at,created_at) SELECT vault_id,${f.owner.id},${agent.id},${page.record_id},${['read']},now()-interval '1 minute',now()-interval '2 minutes' FROM knowledge_grants WHERE id=${grant.id}`;
  await expect(service.fetch({id:page.record_id},principal)).rejects.toMatchObject({code:'not_found'});
  expect(KnowledgeGrantList.parse(await service.grants({agent_id:agent.id},f.owner)).items.map(item=>item.state).sort()).toEqual(['expired','revoked']);
  expect(KnowledgeGrantList.parse(await service.grants({agent_id:agent.id,state:'active'},f.owner)).items).toEqual([]);
  await expect(service.grant({agent_id:agent.id,record_id:page.record_id,permissions:['read'],expires_at:new Date(Date.now()+40*86_400_000).toISOString()},main())).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.grant({agent_id:agent.id,path_prefix:'/',permissions:['read'],expires_at:hour()},main())).rejects.toMatchObject({code:'invalid_input'});
 });

 it('holds sub-agent writes as proposals that only Main promotes or rejects',async()=>{
  const page=await record('Gamma page');await service.reindex(f.owner);
  const {agent,principal}=await subagent(),files=async()=>(await readdir(join(f.config.vault,'AgentOS/records'))).filter(name=>name.endsWith('.md')).length,before=await files();
  const request={title:'Gamma finding',type:'concept',body:'Proposed gamma insight',idempotency_key:randomUUID()};
  await expect(service.submit('knowledge_record',request,principal)).rejects.toMatchObject({code:'forbidden'});
  // The direct publication API never accepts a sub-agent, link or not.
  await expect(service.record(request,principal)).rejects.toMatchObject({code:'forbidden'});
  await link(agent.id,{record_id:page.record_id},['read']);
  await expect(service.submit('knowledge_record',request,principal)).rejects.toMatchObject({code:'forbidden'});
  await link(agent.id,{record_id:page.record_id},['read','propose']);
  const proposed=proposal.parse(await service.submit('knowledge_record',request,principal));expect(proposed.state).toBe('pending');
  expect(proposal.parse(await service.submit('knowledge_record',request,principal)).proposal_id).toBe(proposed.proposal_id);
  await expect(service.submit('knowledge_record',{...request,body:'different'},principal)).rejects.toMatchObject({code:'idempotency_conflict'});
  await expect(service.record(request,principal)).rejects.toMatchObject({code:'forbidden'});
  expect(await files()).toBe(before);
  for(const actor of [principal,{id:'agent:'+agent.id,kind:'agent' as const,delegated:true as const,agentId:agent.id,permissions:['knowledge:read','knowledge:write'],prefixes:[]}])await expect(service.promote({proposal_id:proposed.proposal_id},actor)).rejects.toMatchObject({code:'forbidden'});
  const promoted=await service.promote({proposal_id:proposed.proposal_id,body:'Merged gamma insight'},main());
  expect(promoted.proposal).toMatchObject({state:'promoted',decided_by:'main:'+f.owner.id});expect(promoted.operation.publish_state).toBe('recorded');
  expect(await files()).toBe(before+1);
  const published=z.object({body:z.string(),properties:z.record(z.string(),z.unknown()),source_refs:z.array(z.object({kind:z.string()}))}).parse(await service.fetch({id:promoted.operation.record_id},f.owner));
  expect(published.body).toContain('Merged gamma insight');expect(published.properties.aos_created_by).toBe(f.owner.id);expect(published.source_refs.map(ref=>ref.kind)).toContain('run');
  expect(await service.operationOrProposal({operation_id:proposed.proposal_id},principal)).toMatchObject({proposal_id:proposed.proposal_id,state:'promoted'});
  await expect(service.promote({proposal_id:proposed.proposal_id},main())).rejects.toMatchObject({code:'revision_conflict'});
  const revision=proposal.parse(await service.submit('knowledge_revise',{record_id:page.record_id,expected_revision:page.revision,replacement:{kind:'knowledge',title:'Gamma page v2',type:'concept',body:'Gamma revised'},idempotency_key:randomUUID()},principal));
  expect(await service.reject({proposal_id:revision.proposal_id,reason:'not needed'},f.owner)).toMatchObject({state:'rejected',decision_reason:'not needed'});
  await expect(service.promote({proposal_id:revision.proposal_id},main())).rejects.toMatchObject({code:'revision_conflict'});
  expect(await files()).toBe(before+1);
  const events=await f.db.sql`SELECT type FROM events WHERE type LIKE 'knowledge.%' ORDER BY seq`;
  expect(events.map(row=>row.type)).toEqual(expect.arrayContaining(['knowledge.grant_created','knowledge.proposal_created','knowledge.proposal_promoted','knowledge.proposal_rejected']));
 });

 it('derives the index, chronological log and lint findings from records and diagnostics',async()=>{
  const a=await record('Delta source','First delta line\nsecond line'),b=await record('Delta target'),lonely=await record('Delta lonely');
  await service.link({source_id:a.record_id,target_id:b.record_id,relation:'references',evidence:'delta relation',idempotency_key:randomUUID()},f.owner);
  await writeFile(join(f.config.vault,'broken.md'),'# Broken note\n\nSee [[missing-delta-page]]');await service.reindex(f.owner);
  const index=WikiIndex.parse(await service.wikiIndex(main())),pages=index.categories.flatMap(category=>category.pages);
  expect(index).toMatchObject({format:'derived',materialized:false,relation_count:1,page_count:4});
  expect(pages.find(page=>page.id===a.record_id)).toMatchObject({category:'concept',summary:'First delta line',links_out:1});
  expect(pages.find(page=>page.id===b.record_id)?.links_in).toBe(1);expect(pages.find(page=>page.path==='broken.md')?.category).toBe('external');
  let lint=WikiLint.parse(await service.lint(main()));
  expect(lint.items).toEqual(expect.arrayContaining([expect.objectContaining({category:'broken_link',code:'missing_link',path:'broken.md',detail:'missing-delta-page'}),expect.objectContaining({category:'orphan_page',record_id:lonely.record_id})]));
  expect(lint.items.some(item=>item.category==='orphan_page'&&item.record_id===a.record_id)).toBe(false);
  expect(lint.stale_unknown_count).toBe(1);expect(lint.counts.stale_page).toBe(0);
  await unlink(join(f.config.vault,b.path));await service.reindex(f.owner);
  lint=WikiLint.parse(await service.lint(main()));expect(lint.counts.orphan_relation).toBeGreaterThan(0);
  expect((await f.db.sql`SELECT payload FROM events WHERE type='knowledge.lint_run'`).map(row=>row.payload.actor)).toEqual(['main:'+f.owner.id,'main:'+f.owner.id]);
  await service.lint(f.owner);expect(await f.db.sql`SELECT 1 FROM events WHERE type='knowledge.lint_run'`).toHaveLength(2);
  const grant=await link((await subagent()).agent.id,{record_id:a.record_id});await service.revokeGrant(grant.id,main());
  const first=WikiLog.parse(await service.wikiLog({limit:2},main()));
  expect(first.items.map(item=>item.kind)).toEqual(['revocation','grant']);expect(first.items[0]).toMatchObject({actor:'main',record_id:a.record_id});expect(first.next_before).toBeDefined();
  const second=WikiLog.parse(await service.wikiLog({before:first.next_before,limit:100},main()));
  expect(second.items.some(item=>first.items.some(seen=>seen.key===item.key))).toBe(false);
  expect(second.items.filter(item=>item.kind==='publication').map(item=>item.subject)).toEqual(expect.arrayContaining(['Delta source','Delta target','Delta lonely','references']));
  expect(second.items.every((item,position)=>position===0||second.items[position-1]!.at>=item.at)).toBe(true);
  await expect(service.wikiLog({before:'not-a-cursor'},main())).rejects.toMatchObject({code:'invalid_input'});
 });

 it('keeps wiki management from sub-agents and the owner window from every delegated principal',async()=>{
  const {principal}=await subagent();
  for(const call of [()=>service.wikiIndex(principal),()=>service.lint(principal),()=>service.wikiLog({},principal),()=>service.grants({},principal),()=>service.proposals({},principal),()=>service.grant({agent_id:randomUUID(),path_prefix:'AgentOS/',permissions:['read'],expires_at:hour()},principal)])await expect(call()).rejects.toMatchObject({code:'forbidden'});
  for(const who of [main(),principal])await expect(service.ownerWiki(who)).rejects.toMatchObject({code:'forbidden'});
  expect(OwnerWikiOverview.parse(await service.ownerWiki(f.owner)).proposals).toEqual({pending:0,promoting:0});
 });

 it('gates the Main memory tool behind memory:manage and audits every action with the connection actor',async()=>{
  const page=await record('Epsilon page');await service.reindex(f.owner);const {agent,principal}=await subagent();
  const store=new PrivateStore(join(f.root,'standalone-memory'));await store.initialize();const id=randomUUID(),label='Synthetic memory source';
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['resources:read','agent:spawn']});
  const authorization='Bearer '+await readStandaloneControlToken(store,id),shell={db:f.db} as unknown as ShellService,metrics={status:async()=>{throw new Error('No metrics expected');}};
  const control=new StandaloneControlService(store,shell,metrics,{memory:(authority,input)=>mainMemoryAction(service,f.db,authority,input)});
  const linkInput={tool:'agent_os_memory',input:{action:'link',agent_id:agent.id,record_id:page.record_id,permissions:['read'],expires_at:hour()}};
  await expect(control.invoke(await control.authorize(authorization),linkInput)).rejects.toMatchObject({code:'forbidden'});
  expect(await f.db.sql`SELECT 1 FROM knowledge_grants`).toHaveLength(0);
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['memory:manage']});
  const linked=await control.invoke(await control.authorize(authorization),linkInput) as {id:string;grantor:string};
  expect(linked.grantor).toBe('main:'+f.owner.id);
  expect(results.parse(await service.search({query:'Epsilon',mode:'keyword'},principal)).results.map(row=>row.id)).toEqual([page.record_id]);
  WikiLint.parse(await control.invoke(await control.authorize(authorization),{tool:'agent_os_memory',input:{action:'lint'}}));
  await control.invoke(await control.authorize(authorization),{tool:'agent_os_memory',input:{action:'unlink',grant_id:linked.id}});
  await expect(control.invoke(await control.authorize(authorization),{tool:'agent_os_memory',input:{action:'promote',proposal_id:randomUUID()}})).rejects.toMatchObject({code:'not_found'});
  const audit=await f.db.sql`SELECT payload FROM events WHERE type='knowledge.main_action' ORDER BY seq`;
  expect(audit.map(row=>[row.payload.action,row.payload.outcome])).toEqual([['link','completed'],['lint','completed'],['unlink','completed'],['promote','failed']]);
  for(const row of audit)expect(row.payload.actor).toEqual({kind:'main',id:'external:'+id});
  expect(await f.db.sql`SELECT 1 FROM events WHERE type='standalone.control_activity' AND payload->>'tool'='agent_os_memory'`).not.toHaveLength(0);
  // A capability revoked after admission refuses the mutation before any grant is written.
  const revoking=new StandaloneControlService(store,shell,metrics,{memory:async(authority,input)=>{await setStandaloneControlCapabilities(store,{id,label,capabilities:['resources:read']});return mainMemoryAction(service,f.db,authority,input);}});
  await expect(revoking.invoke(await revoking.authorize(authorization),linkInput)).rejects.toMatchObject({code:'forbidden'});
  expect(await f.db.sql`SELECT 1 FROM knowledge_grants WHERE revoked_at IS NULL`).toHaveLength(0);
 });

 it('recovers a dispatched sub-agent write to its durable proposal receipt instead of an uncertain outcome',async()=>{
  const page=await record('Zeta page');await service.reindex(f.owner);const {agent,principal}=await subagent();await link(agent.id,{record_id:page.record_id},['read','propose']);
  // Only the knowledge dependency is exercised by tool recovery; no runtime, scheduler or provider is touched.
  const agents=new AgentService(f.db,f.config,{knowledge:service,store:f.store} as unknown as AgentDependencies);
  const recover=(agents as unknown as {recoverTool(request:{name:string;args:unknown},p:Principal):Promise<unknown>}).recoverTool.bind(agents);
  const args={title:'Zeta finding',type:'concept',body:'zeta insight',idempotency_key:randomUUID()};
  await expect(recover({name:'knowledge_record',args},principal)).rejects.toMatchObject({code:'operation_uncertain'});
  const proposed=proposal.parse(await service.invoke('knowledge_record',args,principal));
  expect(await recover({name:'knowledge_record',args},principal)).toMatchObject({proposal_id:proposed.proposal_id,state:'pending'});
  expect(await f.db.sql`SELECT 1 FROM knowledge_proposals`).toHaveLength(1);
 });
});
