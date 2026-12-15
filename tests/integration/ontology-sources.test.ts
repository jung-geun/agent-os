import {randomUUID} from 'node:crypto';
import {mkdir,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {KnowledgeService} from '@agent-os/knowledge';
import {AppError,OntologyCollectionInput,type Principal} from '@agent-os/contracts';
import {OntologySources,ontologyPolicyHash,type OntologyExternalReader} from '../../apps/control/src/ontology-sources.ts';
import {extractOntologyObservation,normalizeOntologyText,ONTOLOGY_EXTRACTOR_VERSION} from '../../apps/control/src/ontology-extraction.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {digest,integrationFixture,seedAgent,seedRun,type IntegrationFixture,type AgentFixture} from './fixtures.ts';

const collection=(agentId:string,extra:Record<string,unknown>={})=>({expected_revision:0,state:'active',scope:{agent_ids:[agentId],session_ids:[],evidence_kinds:['pi_message','pi_tool','artifact']},destination_prefix:'AgentOS/records/',content_retention_days:7,external_model_allowed:false,provider_binding_id:null,model_id:null,audience:'owner',...extra});
const externalScope={agent_ids:[],session_ids:['session-one'],evidence_kinds:['external_message']};

describe('ontology source consent, durable cursors and sanitization',()=>{
 let f:IntegrationFixture,sources:OntologySources,agent:AgentFixture,knowledge:KnowledgeService|undefined;
 beforeEach(async()=>{f=await integrationFixture();agent=await seedAgent(f);sources=new OntologySources(f.db);},60000);
 afterEach(async()=>{await sources?.close();await knowledge?.stop();knowledge=undefined;await f?.close();},60000);
 const pi=async()=>sources.register({kind:'pi',native_id:agent.id,label:'Pi source'},f.owner);
 const event=async(type:string,payload:Record<string,unknown>,runId?:string)=>appendEvent(f.db.sql,{type,payload,agentId:agent.id,sessionId:agent.sessionId,...runId?{runId}:{}});
 const elapsePoll=async(sourceId:string)=>{await f.db.sql`UPDATE ontology_cursors c SET next_poll_at=clock_timestamp()-interval '1 second' FROM ontology_collection_grants g WHERE c.grant_id=g.id AND g.source_id=${sourceId}`;};

 it('defaults paused, rejects absent or foreign identities and requires actual owner consent',async()=>{
  await expect(sources.register({kind:'pi',native_id:randomUUID(),label:'absent'},f.owner)).rejects.toMatchObject({code:'not_found'});
  const foreign:Principal={id:'owner:'+randomUUID(),kind:'owner',permissions:['*'],prefixes:[]};
  await expect(sources.list(foreign)).rejects.toMatchObject({code:'forbidden'});
  await expect(sources.list({...f.owner,kind:'oauth'} as Principal)).rejects.toMatchObject({code:'forbidden'});
  await expect(sources.list({...f.owner,delegated:true})).rejects.toMatchObject({code:'forbidden'});
  const source=await pi();expect((await sources.list(f.owner)).items[0]!.grant).toBeNull();
  await sources.configure(source.id,collection(agent.id,{state:'paused'}),f.owner);
  await event('message.final',{text:'not yet consented'});
  await expect(sources.collect(source.id,f.owner)).rejects.toMatchObject({code:'collection_paused'});
  await sources.resume();await sources.collectActive();
  expect(await f.db.sql`SELECT * FROM ontology_observations`).toHaveLength(0);
  await expect(sources.configure(source.id,collection(agent.id),f.owner)).rejects.toMatchObject({code:'revision_conflict'});
  await expect(sources.configure(source.id,collection(agent.id,{expected_revision:1,scope:{agent_ids:[],session_ids:[],evidence_kinds:['pi_message']}}),f.owner)).rejects.toBeDefined();
 });

 it('collects explicitly consented retained Pi database history after the agent is archived',async()=>{
  await event('message.final',{text:'retained historical message'});
  await f.db.sql`UPDATE agents SET lifecycle='archived' WHERE id=${agent.id}`;
  const source=await pi();await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1,status:'complete'});
  expect((await f.db.sql`SELECT content FROM ontology_observations WHERE source_id=${source.id}`)[0]!.content).toBe('retained historical message');
 });

 it('serializes compare-and-swap changes so exactly one concurrent consent wins',async()=>{
  const source=await pi();const results=await Promise.allSettled([sources.configure(source.id,collection(agent.id),f.owner),sources.configure(source.id,collection(agent.id),f.owner)]);
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
  expect(results.filter(result=>result.status==='rejected')).toHaveLength(1);
  expect((await sources.coverage(source.id,f.owner)).state).toBe('active');
 });

 it('uses committed event-counter pages, ignores deltas and native terminal mirrors and retains one user prompt',async()=>{
  const source=await pi(),run=await seedRun(f,agent,{prompt:'durable user prompt'});await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();
  await f.db.tx(async sql=>{
   const seq=await appendEvent(sql,{type:'run.state',agentId:agent.id,sessionId:agent.sessionId,runId:run,payload:{state:'queued'}});
   await sql`INSERT INTO messages(run_id,agent_id,session_id,event_seq,role,content) VALUES(${run},${agent.id},${agent.sessionId},${seq},'user',${sql.json({text:'durable user prompt'})})`;
   for(let index=0;index<249;index++)await appendEvent(sql,{type:'message.delta',agentId:agent.id,sessionId:agent.sessionId,runId:run,payload:{text:'delta '+index}});
   await appendEvent(sql,{type:'message.final',agentId:agent.id,sessionId:agent.sessionId,runId:run,sandboxId:agent.sandboxId,generation:1,sourceSeq:300,payload:{text:'final answer'}});
   await appendEvent(sql,{type:'message.final',agentId:agent.id,sessionId:agent.sessionId,runId:run,sandboxId:agent.sandboxId,generation:1,sourceSeq:300,payload:{text:'final answer'}});
   await appendEvent(sql,{type:'runner.run.state',agentId:agent.id,sessionId:agent.sessionId,runId:run,payload:{state:'succeeded'}});
   await appendEvent(sql,{type:'run.state',agentId:agent.id,sessionId:agent.sessionId,runId:run,payload:{state:'succeeded'}});
  });
  const first=await sources.collect(source.id,f.owner);expect(first).toMatchObject({status:'partial',high_water:'253',last_seq:'250'});
  await event('message.final',{text:'after fixed high water'},run);
  expect(await sources.collect(source.id,f.owner)).toMatchObject({status:'complete',high_water:'253',last_seq:'253'});
  const rows=await f.db.sql`SELECT * FROM ontology_observations ORDER BY created_at,id`;
  expect(rows.filter(row=>row.kind==='pi_message').map(row=>row.content).sort()).toEqual(['durable user prompt','final answer']);
  expect(rows.some(row=>row.content?.includes('delta'))).toBe(false);
  expect(rows.filter(row=>row.metadata.authority==='control_terminal_state')).toHaveLength(1);
  expect(rows.every(row=>row.metadata.independent_support===false)).toBe(true);
  const final=rows.find(row=>row.content==='final answer')!;expect(final.metadata).toMatchObject({source_seq:'300',sandbox_id:agent.sandboxId,generation:1,dependency_key:'run:'+run});
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1,last_seq:'254'});
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:0,last_seq:'254'});
 });

 it('applies both explicit selectors as AND and does not turn denied sessions into wildcard scope',async()=>{
  const source=await pi();await sources.configure(source.id,collection(agent.id,{scope:{agent_ids:[agent.id],session_ids:[randomUUID()],evidence_kinds:['pi_message']}}),f.owner);await sources.resume();await event('message.final',{text:'outside selected session'});
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:0});
  expect(await f.db.sql`SELECT * FROM ontology_observations`).toHaveLength(0);
 });

 it('quarantines credentials before content, hashes or outbox extraction are persisted',async()=>{
  const source=await pi();await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();
  const secret='sk-'+randomUUID().replaceAll('-','');await event('message.final',{text:'api_key='+secret});
  await event('message.final',{text:'safe normal text',reasoning:'secret hidden thought '+secret});
  await sources.collect(source.id,f.owner);
  const rows=await f.db.sql`SELECT * FROM ontology_observations ORDER BY source_key`;
  expect(rows.find(row=>row.state==='quarantined')).toMatchObject({content:null,normalized_sha256:digest('quarantined'),metadata:expect.objectContaining({quarantine_reason:'secret_or_private_state'})});
  expect(JSON.stringify(rows)).not.toContain(secret);expect(JSON.stringify(rows)).not.toContain('hidden thought');
  const jobs=await f.db.sql`SELECT * FROM ontology_jobs`;expect(jobs).toHaveLength(1);expect(jobs[0]!.extractor_version).toBe(ONTOLOGY_EXTRACTOR_VERSION);
 });

 it('blocks late external fetch commits on revoke, drains ignored signals and never needs a fake owner',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<{session:string;items:{id:string;role:string;text:string;timestamp:null}[];truncated:boolean}>();
  const external:OntologyExternalReader={describe:async()=>({incarnation:'connection-one',enabled:true,kind:'openclaw'}),history:async()=>{entered.resolve();return release.promise;}};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  const pending=sources.collect(source.id,f.owner);const outcome=pending.catch(error=>error);await entered.promise;
  await sources.configure(source.id,collection(agent.id,{expected_revision:1,state:'revoked',scope:externalScope}),f.owner);
  expect(await outcome).toMatchObject({code:'collection_revoked'});
  release.resolve({session:'session-one',items:[{id:'0',role:'assistant',text:'late content',timestamp:null}],truncated:false});
  await Promise.resolve();expect(await f.db.sql`SELECT * FROM ontology_observations`).toHaveLength(0);
  expect((await sources.coverage(source.id,f.owner)).state).toBe('revoked');
 });

 it('can invalidate during an identity reader blocked behind its own registration writer',async()=>{
  const blocked=Promise.withResolvers<{incarnation:string;enabled:boolean;kind:string}>(),entered=Promise.withResolvers<void>();let block=false;
  const external:OntologyExternalReader={describe:async()=>{if(block){entered.resolve();return blocked.promise;}return {incarnation:'same',enabled:true,kind:'openclaw'};},history:async()=>({session:'session-one',items:[],truncated:false})};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const nativeId=randomUUID(),source=await sources.register({kind:'external',native_id:nativeId,label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  block=true;const pending=sources.collect(source.id,f.owner).catch(error=>error);await entered.promise;
  await sources.invalidateNative('external',nativeId);expect(await pending).toMatchObject({code:'collection_revoked'});
  blocked.resolve({incarnation:'same',enabled:true,kind:'openclaw'});
  expect((await sources.coverage(source.id,f.owner)).state).toBe('revoked');
 });
 it('checks live source authority without requiring an owner projection or mutating grants',async()=>{
  let enabled=true,missing=false,incarnation='one';
  const external:OntologyExternalReader={describe:async()=>{if(missing)throw new AppError('not_found','removed',404);return {incarnation,enabled,kind:'openclaw'};},history:async()=>({session:'session-one',items:[],truncated:false})};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  await expect(sources.assertEvidenceCurrent(source.id,'one')).resolves.toBeUndefined();
  await expect(sources.assertEvidenceCurrent(source.id,'wrong')).rejects.toMatchObject({code:'source_replaced'});
  enabled=false;await expect(sources.assertEvidenceCurrent(source.id,'one')).rejects.toMatchObject({code:'source_replaced'});
  enabled=true;incarnation='replacement';await expect(sources.assertEvidenceCurrent(source.id,'one')).rejects.toMatchObject({code:'source_replaced'});
  incarnation='one';missing=true;await expect(sources.assertEvidenceCurrent(source.id,'one')).rejects.toMatchObject({code:'source_replaced'});
  expect((await sources.coverage(source.id,f.owner)).state).toBe('active');
 });

 it('suppresses overlapping external occurrences before observation and outbox insertion while retaining bounded coverage',async()=>{
  let incarnation='one',text='same text',occurrences=2;
  const external:OntologyExternalReader={describe:async()=>({incarnation,enabled:true,kind:'hermes'}),history:async()=>({session:'session-one',items:[...Array.from({length:occurrences},(_,index)=>({id:String(index),role:'assistant',text,timestamp:null})),{id:'system',role:'system',text:'excluded system content',timestamp:null}],truncated:true})};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();const source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  expect(await sources.collect(source.id,f.owner)).toMatchObject({status:'partial',gap:false,inserted:2,observed:2,suppressed:0,unsupported:1,complete_history:false,stable_native_id:false});
  for(let index=0;index<3;index++){
   await elapsePoll(source.id);
   expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:0,observed:2,suppressed:2,unsupported:1});
   expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(2);
   expect(await f.db.sql`SELECT id FROM ontology_jobs`).toHaveLength(2);
  }
  let coverage=await sources.coverage(source.id,f.owner);expect(coverage.window['session-one']).toMatchObject({classification:'overlap',truncated:true});expect(Object.keys(coverage.window)).toEqual(['session-one']);expect(coverage.window['session-one'].fingerprints).toHaveLength(2);
  occurrences=3;await elapsePoll(source.id);expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1,observed:3,suppressed:2,gap:false});
  expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(3);expect(await f.db.sql`SELECT id FROM ontology_jobs`).toHaveLength(3);
  expect((await f.db.sql`SELECT metadata FROM ontology_observations`).every(row=>row.metadata.stable_native_id===false)).toBe(true);
  text='new text without overlap';occurrences=2;await elapsePoll(source.id);expect(await sources.collect(source.id,f.owner)).toMatchObject({gap:true,inserted:2,observed:2,suppressed:0});
  expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(5);expect(await f.db.sql`SELECT id FROM ontology_jobs`).toHaveLength(5);
  incarnation='replacement';await elapsePoll(source.id);await expect(sources.collect(source.id,f.owner)).rejects.toMatchObject({code:'source_replaced'});
  coverage=await sources.coverage(source.id,f.owner);expect(coverage.state).toBe('paused');
  expect((await f.db.sql`SELECT content,state FROM ontology_observations`).every(row=>row.content===null&&row.state==='withdrawn')).toBe(true);
 });

 it('durably throttles manual and scheduled external polling without changing cursor coverage or collection scope',async()=>{
  let calls=0;
  const external:OntologyExternalReader={describe:async()=>({incarnation:'one',enabled:true,kind:'openclaw'}),history:async()=>{calls++;return {session:'session-one',items:[{id:'0',role:'assistant',text:'once',timestamp:null}],truncated:false};}};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner),grant=await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1});
  const before=(await f.db.sql`SELECT * FROM ontology_cursors WHERE grant_id=${grant.id}`)[0]!;
  expect(new Date(before.next_poll_at).getTime()-new Date(before.poll_reserved_at).getTime()).toBeGreaterThanOrEqual(30_000);
  expect(await sources.collect(source.id,f.owner)).toMatchObject({status:'scheduled',scheduled:true,throttled:true,reason:'minimum_poll_interval',inserted:0});
  await sources.collectActive();expect(calls).toBe(1);
  expect((await f.db.sql`SELECT * FROM ontology_cursors WHERE grant_id=${grant.id}`)[0]).toEqual(before);
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  expect(await sources.collect(source.id,f.owner)).toMatchObject({throttled:true});expect(calls).toBe(1);
  expect((await f.db.sql`SELECT scope FROM ontology_collection_grants WHERE id=${grant.id}`)[0]!.scope).toEqual(externalScope);
  await elapsePoll(source.id);expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:0,suppressed:1});expect(calls).toBe(2);
  await sources.configure(source.id,collection(agent.id,{expected_revision:1,scope:externalScope}),f.owner);
  expect((await sources.coverage(source.id,f.owner)).polling).toMatchObject({revision:2,next_poll_at:null,reserved_at:null});
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1,grant_revision:2});expect(calls).toBe(3);
 });

 it('retains tool start/result phases and allowlisted exit codes without copying unrestricted args or output',async()=>{
  const source=await pi(),run=await seedRun(f,agent);await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();
  await event('tool.start',{name:'shell',input:{command:'PRIVATE INPUT'}},run);
  await event('tool.result',{name:'shell',result:{exitCode:7,stdout:'PRIVATE OUTPUT',api_key:'PRIVATE CREDENTIAL'}},run);
  await sources.collect(source.id,f.owner);
  const rows=await f.db.sql`SELECT * FROM ontology_observations ORDER BY source_key`;
  expect(rows.map(row=>row.metadata.outcome)).toEqual(['started','uncertain']);
  expect(rows[1]!.metadata.exit_code).toBe(7);expect(rows[0]!.metadata.dependency_key).toBe(rows[1]!.metadata.dependency_key);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
 });

 it('collects only explicit standalone activity metadata and cannot infer command text or success',async()=>{
  const id=randomUUID();await sources.close();sources=new OntologySources(f.db,{control:{describe:async value=>{if(value!==id)throw new Error('missing');return {incarnation:'registered-createdAt',enabled:true};}}});await sources.resume();
  const source=await sources.register({kind:'control',native_id:id,label:'Control'},f.owner);
  await sources.configure(source.id,collection(agent.id,{scope:{agent_ids:[],session_ids:[id],evidence_kinds:['control_activity']}}),f.owner);
  await appendEvent(f.db.sql,{type:'standalone.control_activity',payload:{connectionId:id,activityId:randomUUID(),tool:'agent_os_shell',action:'command',phase:'dispatched',command:'PRIVATE COMMAND',result:'PRIVATE RESULT'}});
  await appendEvent(f.db.sql,{type:'standalone.control_activity',payload:{connectionId:id,activityId:randomUUID(),tool:'agent_os_shell',phase:'constructor'}});
  await appendEvent(f.db.sql,{type:'standalone.control_activity',payload:{connectionId:randomUUID(),activityId:randomUUID(),tool:'agent_os_shell',phase:'completed'}});
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:2});
  const rows=await f.db.sql`SELECT * FROM ontology_observations`;expect(rows.map(row=>row.metadata.outcome).sort()).toEqual(['dispatched','uncertain']);expect(JSON.stringify(rows)).not.toContain('PRIVATE');expect(rows.every(row=>row.metadata.complete===false)).toBe(true);
 });

 it('keeps binary and unopted text artifacts metadata-only, and permits only verified bounded text with explicit content opt-in',async()=>{
  const run=await seedRun(f,agent),root=join(f.root,'artifacts');await mkdir(root);const text='allowed artifact text',file=join(root,'allowed.txt');await writeFile(file,text);
  await sources.close();sources=new OntologySources(f.db,{artifactRoot:root});await sources.resume();const source=await pi();await sources.configure(source.id,collection(agent.id),f.owner);
  const add=async(mediaType:string,bytes:string,path:string)=>{const seq=await event('artifact',{},run),id=randomUUID();await f.db.sql`INSERT INTO artifacts(id,run_id,agent_id,session_id,event_seq,opaque_runner_id,sha256,media_type,size_bytes,storage_path,state,stored_at) VALUES(${id},${run},${agent.id},${agent.sessionId},${seq},${randomUUID()},${digest(bytes)},${mediaType},${Buffer.byteLength(bytes)},${path},'stored',now())`;return id;};
  await add('text/plain',text,file);await add('image/png','not image bytes',file);
  await sources.collect(source.id,f.owner);let rows=await f.db.sql`SELECT * FROM ontology_observations`;expect(rows).toHaveLength(2);expect(rows.every(row=>row.metadata.content_mode==='metadata_only')).toBe(true);expect(rows.every(row=>row.content!==text)).toBe(true);
  await sources.close();sources=new OntologySources(f.db,{artifactRoot:root,artifactTextAllowed:true});await sources.resume();
  await add('text/plain',text,file);const wrong=join(root,'wrong.txt');await writeFile(wrong,'different bytes');await add('text/plain',text,wrong);
  const outside=join(f.root,'outside.txt');await writeFile(outside,text);const alias=join(root,'alias.txt');await symlink(outside,alias);await add('text/plain',text,alias);
  const pruned=await add('text/plain',text,join(root,'pruned.txt'));
  await sources.collect(source.id,f.owner);rows=await f.db.sql`SELECT * FROM ontology_observations`;expect(rows.filter(row=>row.content===text)).toHaveLength(1);expect(rows.filter(row=>row.metadata.content_mode==='verified_text')).toHaveLength(1);
  expect(rows.find(row=>row.metadata.artifact_id===pruned)).toMatchObject({metadata:expect.objectContaining({content_mode:'metadata_only'})});
 });

 it('reads only explicitly selected current knowledge records without frontmatter or arbitrary vault traversal',async()=>{
  knowledge=new KnowledgeService(f.db,{vault:f.config.vault});await knowledge.start();await knowledge.registerManagedFolders(f.owner);await knowledge.stop();
  const published=await knowledge.record({title:'Selected',type:'note',body:'selected knowledge body',idempotency_key:randomUUID()},f.owner) as {record_id:string};
  await knowledge.record({title:'Unselected',type:'note',body:'unselected private body',idempotency_key:randomUUID()},f.owner);await knowledge.reindex(f.owner);
  const [vault]=await f.db.sql`SELECT id FROM knowledge_vaults`;
  const source=await sources.register({kind:'knowledge',native_id:vault!.id,label:'Knowledge'},f.owner);
  await sources.configure(source.id,collection(agent.id,{scope:{agent_ids:[],session_ids:[published.record_id],evidence_kinds:['knowledge']}}),f.owner);await sources.resume();
  expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1,status:'complete'});
  const rows=await f.db.sql`SELECT * FROM ontology_observations`;expect(rows[0]!.content).toContain('selected knowledge body');expect(rows[0]!.content).not.toContain('aos_id');expect(JSON.stringify(rows)).not.toContain('unselected private body');
 });

 it('expires content, cancels extraction and makes dependent accepted or pending candidates stale',async()=>{
  const source=await pi(),grant=await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();await event('message.final',{text:'ephemeral source content'});await sources.collect(source.id,f.owner);
  const [observation]=await f.db.sql`SELECT * FROM ontology_observations`;
  const candidate=randomUUID(),claim=extractOntologyObservation(z.object({id:z.uuid(),kind:z.string(),actor:z.string(),content:z.string().nullable(),normalized_sha256:z.string(),metadata:z.record(z.string(),z.unknown())}).parse(observation),1)[0]!;
  await f.db.sql`INSERT INTO ontology_candidates(id,state,claim,request_hash,idempotency_key,scope_policy_hash,evidence_digest,extractor_version) VALUES(${candidate},'accepted',${f.db.sql.json(claim)},${digest('request')},${randomUUID()},${ontologyPolicyHash(grant)},${digest('evidence')},${ONTOLOGY_EXTRACTOR_VERSION})`;
  const ref=claim.evidence[0]!;await f.db.sql`INSERT INTO ontology_evidence_links(candidate_id,observation_id,start_byte,end_byte,span_sha256,normalized_sha256,locator) VALUES(${candidate},${observation!.id},${ref.start_byte},${ref.end_byte},${ref.span_sha256},${ref.normalized_sha256},${ref.locator})`;
  for(const state of ['rejected','retracted']){
   const id=randomUUID();await f.db.sql`INSERT INTO ontology_candidates(id,state,claim,request_hash,idempotency_key,scope_policy_hash,evidence_digest,extractor_version) SELECT ${id},${state},claim,request_hash,${randomUUID()},scope_policy_hash,evidence_digest,extractor_version FROM ontology_candidates WHERE id=${candidate}`;
   await f.db.sql`INSERT INTO ontology_evidence_links(candidate_id,observation_id,start_byte,end_byte,span_sha256,normalized_sha256,locator) SELECT ${id},observation_id,start_byte,end_byte,span_sha256,normalized_sha256,locator FROM ontology_evidence_links WHERE candidate_id=${candidate}`;
  }
  await f.db.sql`UPDATE ontology_observations SET observed_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=${observation!.id}`;
  await sources.invalidateExpired();expect((await f.db.sql`SELECT content,state FROM ontology_observations`)[0]).toMatchObject({content:null,state:'expired'});
  expect((await f.db.sql`SELECT state,revision FROM ontology_candidates WHERE id=${candidate}`)[0]).toMatchObject({state:'stale',revision:2});expect((await f.db.sql`SELECT state FROM ontology_jobs`)[0]!.state).toBe('cancelled');
  expect(JSON.stringify(await f.db.sql`SELECT claim FROM ontology_candidates`)).not.toContain('ephemeral source content');
  expect((await f.db.sql`SELECT state FROM ontology_candidates ORDER BY state`).map(row=>row.state)).toEqual(['rejected','retracted','stale']);
  expect((await sources.coverage(source.id,f.owner)).coverage).toMatchObject({redaction:{physical_forget:false,residual_owner_history:{backups_inspected:false,backups_erased:false,locations:['accepted_knowledge_markdown','knowledge_operations_journal','backups']}}});
 });

 it('re-collects only under fresh revision consent without resurrecting old candidate authority',async()=>{
  const source=await pi();await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();await event('message.final',{text:'same durable bytes'});await sources.collect(source.id,f.owner);
  const [original]=await f.db.sql`SELECT * FROM ontology_observations`;
  const oldClaim=extractOntologyObservation(z.object({id:z.uuid(),kind:z.string(),actor:z.string(),content:z.string().nullable(),normalized_sha256:z.string(),metadata:z.record(z.string(),z.unknown())}).parse(original),1)[0]!,candidate=randomUUID(),ref=oldClaim.evidence[0]!;
  await f.db.sql`INSERT INTO ontology_candidates(id,state,claim,request_hash,idempotency_key,scope_policy_hash,evidence_digest,extractor_version) VALUES(${candidate},'accepted',${f.db.sql.json(oldClaim)},${digest('old-request')},${randomUUID()},${digest('old-policy')},${digest('old-evidence')},${ONTOLOGY_EXTRACTOR_VERSION})`;
  await f.db.sql`INSERT INTO ontology_evidence_links(candidate_id,observation_id,start_byte,end_byte,span_sha256,normalized_sha256,locator) VALUES(${candidate},${original!.id},${ref.start_byte},${ref.end_byte},${ref.span_sha256},${ref.normalized_sha256},${ref.locator})`;
  await sources.configure(source.id,collection(agent.id,{expected_revision:1,state:'revoked'}),f.owner);
  expect((await f.db.sql`SELECT state,content FROM ontology_observations`)[0]).toMatchObject({state:'withdrawn',content:null});
  await sources.configure(source.id,collection(agent.id,{expected_revision:2}),f.owner);expect(await sources.collect(source.id,f.owner)).toMatchObject({inserted:1,grant_revision:3});
  const rows=await f.db.sql`SELECT grant_revision,content,state FROM ontology_observations ORDER BY grant_revision`;expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({grant_revision:1,content:null,state:'withdrawn'});expect(rows[1]).toMatchObject({grant_revision:3,content:'same durable bytes',state:'available'});
  expect((await f.db.sql`SELECT state FROM ontology_jobs ORDER BY created_at`).map(row=>row.state)).toEqual(['cancelled','queued']);
  expect((await f.db.sql`SELECT state FROM ontology_candidates WHERE id=${candidate}`)[0]!.state).toBe('stale');
  expect((await f.db.sql`SELECT o.grant_revision,o.state FROM ontology_evidence_links l JOIN ontology_observations o ON o.id=l.observation_id WHERE l.candidate_id=${candidate}`)[0]).toMatchObject({grant_revision:1,state:'withdrawn'});
  expect(JSON.stringify((await f.db.sql`SELECT claim FROM ontology_candidates WHERE id=${candidate}`)[0])).not.toContain('same durable bytes');
 });

 it('fences dispatch and waits for extraction drain before committing changed collection authority',async()=>{
  const source=await pi();await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  sources.bindExtractionDrain(async sourceId=>{expect(sourceId).toBe(source.id);entered.resolve();await release.promise;});
  const pending=sources.configure(source.id,collection(agent.id,{expected_revision:1,state:'revoked'}),f.owner);await entered.promise;
  expect(()=>sources.assertDispatchAllowed(source.id)).toThrow();
  expect((await sources.coverage(source.id,f.owner)).state).toBe('active');
  release.resolve();expect(await pending).toMatchObject({revision:2,state:'revoked'});
 });

 it('reserves external network dispatch across service instances even after the minimum interval elapses',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let calls=0;
  const external:OntologyExternalReader={describe:async()=>({incarnation:'same',enabled:true,kind:'openclaw'}),history:async()=>{calls++;entered.resolve();await release.promise;return {session:'session-one',items:[{id:'0',role:'assistant',text:'bounded content',timestamp:null}],truncated:false};}};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();const source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  const pending=sources.collect(source.id,f.owner);await entered.promise;
  const concurrent=new OntologySources(f.db,{external});await concurrent.resume();
  try{
   await elapsePoll(source.id);
   expect(await concurrent.collect(source.id,f.owner)).toMatchObject({status:'scheduled',throttled:true,reason:'collection_in_progress',inserted:0});expect(calls).toBe(1);
   expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(0);
   release.resolve();expect(await pending).toMatchObject({inserted:1});
   expect(await concurrent.collect(source.id,f.owner)).toMatchObject({inserted:0,suppressed:1});expect(calls).toBe(2);
   expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(1);expect(await f.db.sql`SELECT id FROM ontology_jobs`).toHaveLength(1);
  }finally{release.resolve();await concurrent.close();}
 });

 it('rejects a late failed fetch after another instance revokes its grant',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<never>();let calls=0;
  const external:OntologyExternalReader={describe:async()=>({incarnation:'same',enabled:true,kind:'openclaw'}),history:async()=>{calls++;entered.resolve();return release.promise;}};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const scope={...externalScope,session_ids:['session-one','session-two']},source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner),grant=await sources.configure(source.id,collection(agent.id,{scope}),f.owner);
  const pending=sources.collect(source.id,f.owner).catch(error=>error);await entered.promise;
  const concurrent=new OntologySources(f.db,{external});await concurrent.resume();
  try{
   await concurrent.configure(source.id,collection(agent.id,{expected_revision:1,state:'revoked',scope}),f.owner);
   const cursor=(await f.db.sql`SELECT * FROM ontology_cursors WHERE grant_id=${grant.id}`)[0]!;
   release.reject(new Error('late network failure'));
   expect(await pending).toMatchObject({code:'revision_conflict'});expect(calls).toBe(1);
   expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(0);expect(await f.db.sql`SELECT id FROM ontology_jobs`).toHaveLength(0);
   expect((await sources.coverage(source.id,f.owner)).coverage).toEqual(cursor.coverage);
   expect((await sources.coverage(source.id,f.owner)).state).toBe('revoked');
  }finally{release.reject(new Error('released'));await concurrent.close();}
 });

 it('does not dispatch later selected sessions when an earlier fetch succeeds after cross-instance revocation',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let calls=0;
  const external:OntologyExternalReader={describe:async()=>({incarnation:'same',enabled:true,kind:'openclaw'}),history:async(_id,input)=>{calls++;entered.resolve();await release.promise;return {session:input.session,items:[{id:'0',role:'assistant',text:'late successful content',timestamp:null}],truncated:false};}};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const scope={...externalScope,session_ids:['session-one','session-two']},source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope}),f.owner);
  const pending=sources.collect(source.id,f.owner).catch(error=>error);await entered.promise;
  const concurrent=new OntologySources(f.db,{external});await concurrent.resume();
  try{
   await concurrent.configure(source.id,collection(agent.id,{expected_revision:1,state:'revoked',scope}),f.owner);
   release.resolve();
   expect(await pending).toMatchObject({code:'revision_conflict'});expect(calls).toBe(1);
   expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(0);expect(await f.db.sql`SELECT id FROM ontology_jobs`).toHaveLength(0);
   expect((await sources.coverage(source.id,f.owner)).state).toBe('revoked');
  }finally{release.resolve();await concurrent.close();}
 });

 it('resets reconsent scheduling without stealing an outstanding network reservation',async()=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let calls=0;
  const external:OntologyExternalReader={describe:async()=>({incarnation:'same',enabled:true,kind:'openclaw'}),history:async()=>{calls++;entered.resolve();await release.promise;return {session:'session-one',items:[{id:'0',role:'assistant',text:'fresh policy only',timestamp:null}],truncated:false};}};
  await sources.close();sources=new OntologySources(f.db,{external});await sources.resume();
  const source=await sources.register({kind:'external',native_id:randomUUID(),label:'External'},f.owner);await sources.configure(source.id,collection(agent.id,{scope:externalScope}),f.owner);
  const pending=sources.collect(source.id,f.owner).catch(error=>error);await entered.promise;
  const concurrent=new OntologySources(f.db,{external});await concurrent.resume();
  try{
   await concurrent.configure(source.id,collection(agent.id,{expected_revision:1,scope:externalScope}),f.owner);
   expect((await sources.coverage(source.id,f.owner)).polling).toMatchObject({revision:2,next_poll_at:null});
   expect(await concurrent.collect(source.id,f.owner)).toMatchObject({throttled:true,reason:'collection_in_progress'});expect(calls).toBe(1);
   release.resolve();expect(await pending).toMatchObject({code:'revision_conflict'});
   expect(await f.db.sql`SELECT id FROM ontology_observations`).toHaveLength(0);
   expect(await concurrent.collect(source.id,f.owner)).toMatchObject({inserted:1,grant_revision:2});expect(calls).toBe(2);
   expect((await f.db.sql`SELECT grant_revision FROM ontology_observations`)[0]!.grant_revision).toBe(2);
  }finally{release.resolve();await concurrent.close();}
 });

 it('enforces SQL grant and evidence constraints independently of request validation',async()=>{
  const source=await pi(),grant=await sources.configure(source.id,collection(agent.id),f.owner);await sources.resume();await event('message.final',{text:'safe constrained observation'});await sources.collect(source.id,f.owner);
  await expect(f.db.sql`UPDATE ontology_collection_grants SET state='implicitly_approved' WHERE id=${grant.id}`).rejects.toBeDefined();
  await expect(f.db.sql`UPDATE ontology_collection_grants SET revision=0 WHERE id=${grant.id}`).rejects.toBeDefined();
  await expect(f.db.sql`UPDATE ontology_collection_grants SET scope='{}'::jsonb WHERE id=${grant.id}`).rejects.toBeDefined();
  await expect(f.db.sql`UPDATE ontology_collection_grants SET scope=${f.db.sql.json({agent_ids:[],session_ids:[],evidence_kinds:['reasoning']})} WHERE id=${grant.id}`).rejects.toBeDefined();
  await expect(f.db.sql`UPDATE ontology_observations SET state='quarantined' WHERE source_id=${source.id}`).rejects.toBeDefined();
  await expect(f.db.sql`UPDATE ontology_observations SET normalized_sha256='unverified' WHERE source_id=${source.id}`).rejects.toBeDefined();
 });

 it('rejects an unavailable actual model connection without persisting collection consent',async()=>{
  const source=await pi(),provider=randomUUID(),models=new ModelConnectionService(f.config.privateDir);
  await sources.close();sources=new OntologySources(f.db,{validateModelSelection:async(connectionId,modelId)=>{
   const available=await models.models(connectionId);
   if(!available.items.some(model=>model.id===modelId))throw new AppError('model_unavailable','Selected model is unavailable',422);
  }});
  try{
   await expect(sources.configure(source.id,collection(agent.id,{external_model_allowed:true,provider_binding_id:provider,model_id:'chosen-model'}),f.owner)).rejects.toMatchObject({code:'provider_not_configured'});
   expect(await f.db.sql`SELECT id FROM ontology_collection_grants WHERE source_id=${source.id}`).toHaveLength(0);
   expect((await sources.coverage(source.id,f.owner)).state).toBe('unconfigured');
  }finally{await models.close();}
 });
});

describe('pure ontology normalization and extraction',()=>{
 it.each(['password=hunter2','Authorization: Bearer abcdef','-----BEGIN OPENSSH PRIVATE KEY-----','process.env.API_KEY','export SERVICE_SECRET=private','api_key=private','cat .env','~/.env','./.env','HOME=/private/home\nPATH=/bin\nSHELL=/bin/sh','\u0000binary'])('quarantines private or non-text input %s',text=>{expect(normalizeOntologyText(text)).toMatchObject({state:'quarantined',content:null});});
 it('normalizes UTF-8 and emits only byte-verifiable scoped observation proposals',()=>{
  const normalized=normalizeOntologyText('e\u0301\r\n한글');expect(normalized).toEqual({state:'available',content:'é\n한글'});
  const id=randomUUID(),source=randomUUID(),content=normalized.content!,observation={id,kind:'pi_message',actor:'assistant',content,normalized_sha256:digest(content),metadata:{locator:'ontology:'+source+':event:1'}};
  const [claim]=extractOntologyObservation(observation,1);expect(claim).toMatchObject({subject_id:'observation:'+id,predicate:'observed',type:'observation',object:{value:content}});
  const ref=claim!.evidence[0]!,span=Buffer.from(content).subarray(ref.start_byte,ref.end_byte);expect(digest(span)).toBe(ref.span_sha256);
  expect(extractOntologyObservation({...observation,normalized_sha256:digest('changed')},1)).toEqual([]);
  expect(extractOntologyObservation({...observation,kind:'constructor'},1)).toEqual([]);
  expect(extractOntologyObservation({...observation,metadata:{locator:'/etc/passwd'}},1)).toEqual([]);
  expect(extractOntologyObservation(observation,0)).toEqual([]);
 });
 it('never emits a partial UTF-8 code point at its evidence bound',()=>{
  const content='한'.repeat(6000),[claim]=extractOntologyObservation({id:randomUUID(),kind:'external_message',actor:'assistant',content,normalized_sha256:digest(content),metadata:{locator:'ontology:'+randomUUID()+':window:1'}},1);
  const ref=claim!.evidence[0]!;expect(ref.end_byte%3).toBe(0);expect(claim!.object).toMatchObject({value:'한'.repeat(ref.end_byte/3)});
 });
 it('rejects empty scopes at the public consent contract',()=>{expect(OntologyCollectionInput.safeParse(collection(randomUUID(),{scope:{agent_ids:[],session_ids:[],evidence_kinds:['pi_message']}})).success).toBe(false);});
});
