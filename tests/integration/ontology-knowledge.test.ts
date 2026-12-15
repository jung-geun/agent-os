import {randomUUID} from 'node:crypto';
import {readFile,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {KnowledgeService} from '@agent-os/knowledge';
import {AppError,OntologyClaim,OntologyPublication,type Principal} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import {currentAgentPrincipal} from '@agent-os/db';
import {canonical,document,hash,parseSource} from '../../packages/knowledge/src/source.ts';
import {ontologyRestriction,ontologyScopeHash} from '../../packages/knowledge/src/ontology.ts';
import {grant,integrationFixture,profile,seedAgent,seedRun,type IntegrationFixture} from './fixtures.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerKnowledgeRoutes} from '../../apps/control/src/knowledge-routes.ts';

const receipt=z.object({operation_id:z.uuid(),record_id:z.uuid(),revision:z.string(),path:z.string(),publish_state:z.string()});
const results=z.object({results:z.array(z.object({id:z.string()}))});
const definition=(name:string)=>({name,label:name,description:'fixture',domain:[],range:[],inverse:null,cardinality:'many' as const,state:'active' as const});

describe('ontology knowledge publication and evidence access boundaries',()=>{
 let f:IntegrationFixture,service:KnowledgeService,app:FastifyInstance|undefined;
 beforeEach(async()=>{f=await integrationFixture();service=new KnowledgeService(f.db,{vault:f.config.vault});await service.start();await service.registerManagedFolders(f.owner);await service.stop();},60000);
 afterEach(async()=>{vi.restoreAllMocks();await app?.close();app=undefined;await service?.stop();await f?.close();},60000);
 async function fixture(options:{audience?:'owner'|'scoped';agentId?:string;sessionId?:string;relation?:{source:string;target:string};kind?:'pi'|'external';vocabularyLabel?:string;vocabularyDescription?:string}={}){
  const vocabulary={format:'agentos-ontology-vocabulary',version:1,types:[{...definition('note'),label:options.vocabularyLabel??'note',description:options.vocabularyDescription??'fixture'}],relations:[{...definition('references'),label:options.vocabularyLabel??'references',description:options.vocabularyDescription??'fixture'}],approved_by:f.owner.id,idempotency_key:randomUUID()};
  const ontology_vocabulary={version:1,types:vocabulary.types,relations:vocabulary.relations,schema_hash:payloadHash({types:vocabulary.types,relations:vocabulary.relations})};
  if(options.vocabularyLabel)for(const [kind,name]of [['type','note'],['relation','references']] as const)await service.publishDictionary(kind,{name,label:options.vocabularyLabel,description:options.vocabularyDescription??'fixture'},f.owner);
  const manifest=receipt.parse(await service.record({title:'AgentOS ontology vocabulary v1',type:'note',body:canonical(vocabulary),ontology_vocabulary,idempotency_key:randomUUID()},f.owner));await service.reindex(f.owner);
  await f.db.sql`INSERT INTO ontology_dictionary_versions(version,manifest_record_id,manifest_revision,manifest,schema_hash,approved_by,idempotency_key) VALUES(1,${manifest.record_id},${manifest.revision},${f.db.sql.json(vocabulary)},${ontology_vocabulary.schema_hash},${f.owner.id},${randomUUID()})`;
  const source=randomUUID(),grantId=randomUUID(),observation=randomUUID(),candidate=randomUUID(),session=options.sessionId??randomUUID(),content='Owner reviewed fixture evidence 한글';
  await f.db.sql`INSERT INTO ontology_sources(id,kind,native_id,label,incarnation,owner_id) VALUES(${source},${options.kind??'pi'},${randomUUID()},'fixture','fixture-incarnation',${f.owner.id})`;
  const evidenceKind=options.kind==='external'?'external_message':'pi_message',scope={agent_ids:options.agentId?[options.agentId]:[],session_ids:[session],evidence_kinds:[evidenceKind]};
  const [collection]=await f.db.sql`INSERT INTO ontology_collection_grants(id,source_id,revision,state,scope,destination_prefix,content_retention_days,external_model_allowed,audience) VALUES(${grantId},${source},1,'active',${f.db.sql.json(scope)},'AgentOS',30,false,${options.audience??'owner'}) RETURNING *`;
  await f.db.sql`INSERT INTO ontology_observations(id,source_id,grant_id,grant_revision,source_key,source_incarnation,kind,actor,normalized_sha256,content,metadata,state,observed_at,expires_at) VALUES(${observation},${source},${grantId},1,'fixture:1','fixture-incarnation',${evidenceKind},'user',${hash(content)},${content},${f.db.sql.json({agent_id:options.agentId??null,session_id:session,locator:'event:fixture:1'})},'available',now(),now()+interval '30 days')`;
  const evidence={kind:'evidence' as const,version:1 as const,observation_id:observation,normalized_sha256:hash(content),locator:'event:fixture:1',start_byte:0,end_byte:Buffer.byteLength(content),span_sha256:hash(content)};
  const claim=OntologyClaim.parse({subject_id:options.relation?.source??'fixture-resource',predicate:'references',object:options.relation?{entity_id:options.relation.target}:{value:'observed',datatype:'string',unit:null},title:'Private ontology fixture',type:'note',body:content,valid_from:null,valid_until:null,dictionary_version:1,evidence:[evidence],contrary_candidate_ids:[]});
  const policy=ontologyScopeHash([collection!]);
  await f.db.sql`INSERT INTO ontology_candidates(id,state,claim,request_hash,idempotency_key,scope_policy_hash,evidence_digest,extractor_version) VALUES(${candidate},'review_required',${f.db.sql.json(claim)},${payloadHash(claim)},${randomUUID()},${policy},${payloadHash(claim.evidence)},'fixture')`;
  await f.db.sql`INSERT INTO ontology_evidence_links(candidate_id,observation_id,start_byte,end_byte,span_sha256,normalized_sha256,locator) VALUES(${candidate},${observation},0,${evidence.end_byte},${evidence.span_sha256},${evidence.normalized_sha256},${evidence.locator})`;
  await f.db.sql`INSERT INTO ontology_review_events(candidate_id,candidate_revision,actor,decision,request_hash,idempotency_key) VALUES(${candidate},1,${f.owner.id},'accept',${payloadHash(claim)},${randomUUID()})`;
  const ontology=OntologyPublication.parse({candidate_id:candidate,dictionary_version:1,claim_state:'accepted',evidence:[evidence],scope_policy_hash:policy});
  const request={title:claim.title,type:claim.type,body:claim.body,source_refs:claim.evidence,ontology,idempotency_key:randomUUID()};
  async function publish(){const value=receipt.parse(options.relation?await service.link({source_id:options.relation.source,target_id:options.relation.target,relation:'references',evidence:claim.body,source_refs:claim.evidence,ontology,idempotency_key:request.idempotency_key},f.owner):await service.record(request,f.owner));if(value.publish_state==='recorded')await f.db.sql`UPDATE ontology_candidates SET state='accepted',revision=2,publication_operation_id=${value.operation_id},record_id=${value.record_id},record_revision=${value.revision} WHERE id=${candidate}`;await service.reindex(f.owner);return value;}
  return {source,grantId,observation,candidate,session,claim,evidence,ontology,request,publish,manifest};
 }
 // Scoped ontology audience is additionally bounded by Main-managed links: a linked reader gets the AgentOS folder.
 async function agentReader(linked=false){const agent=await seedAgent(f,{profile:{...profile,permissions:['knowledge:read','knowledge:write']}}),run=await seedRun(f,agent,{state:'running'});if(linked)await service.grant({agent_id:agent.id,path_prefix:'AgentOS/',permissions:['read'],expires_at:new Date(Date.now()+3_600_000).toISOString()},f.owner);const principal=await currentAgentPrincipal(f.db.sql,agent.id,run,1);return {agent,run,principal};}
 async function http(){
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));app=Fastify();principals.install(app);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  registerKnowledgeRoutes(app,{knowledge:service,auth});
  const password='Synthetic-ontology-owner-'+randomUUID();await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)})`;
  const host=new URL(f.config.origin).host,login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),session=await auth.handler(new Request(f.config.origin+'/api/owner/session',{headers:{host,cookie}}));expect(session.status).toBe(200);
  const {csrfToken}=await session.json() as {csrfToken:string},owner={host,origin:f.config.origin,cookie,'x-agent-os-csrf':csrfToken};expect((await auth.ownerPrincipal(new Headers(owner))).delegated).toBeUndefined();
  await app.ready();return {app,principals,owner};
 }

 it.each(['openclaw','hermes'] as const)('denies real Main/subagent tools/screen projections private %s ontology while retaining ordinary resources',async adapter=>{
  let sourceId='';service=new KnowledgeService(f.db,{vault:f.config.vault,ontologySourceCurrent:async source=>source.kind==='external'&&source.id===sourceId&&source.incarnation==='fixture-incarnation'});await service.start();await service.stop();
  const from=receipt.parse(await service.record({title:'ordinary public source',type:'note',body:'ordinary public source',idempotency_key:randomUUID()},f.owner)),to=receipt.parse(await service.record({title:'ordinary public target',type:'note',body:'ordinary public target',idempotency_key:randomUUID()},f.owner));
  // Synthetic reviewed external evidence only: no live source collection or provider call.
  const item=await fixture({kind:'external',relation:{source:from.record_id,target:to.record_id},vocabularyLabel:adapter+' private derived label',vocabularyDescription:'Synthetic private vocabulary from '+adapter});sourceId=item.source;await f.db.sql`UPDATE ontology_sources SET label=${'Synthetic '+adapter} WHERE id=${item.source}`;
  const value=await item.publish(),c=await http(),reader=await agentReader(),privateQuery='/api/knowledge/search?mode=keyword&query='+encodeURIComponent(item.claim.body),manifestQuery='/api/knowledge/search?mode=keyword&query='+encodeURIComponent('ontology vocabulary');
  const management=['/api/knowledge/types','/api/knowledge/relations','/api/knowledge/index-status','/api/knowledge/diagnostics'];
  expect(results.parse((await c.app.inject({url:privateQuery,headers:c.owner})).json()).results.map(row=>row.id)).toContain(value.record_id);
  expect(results.parse((await c.app.inject({url:`/api/knowledge/records/${from.record_id}/neighbors?relation=references`,headers:c.owner})).json()).results.map(row=>row.id)).toContain(to.record_id);
  for(const url of [`/api/knowledge/records/${value.record_id}`,`/api/knowledge/operations/${value.operation_id}`,`/api/knowledge/records/${item.manifest.record_id}`,...management])expect((await c.app.inject({url,headers:c.owner})).statusCode).toBe(200);
  for(const url of ['/api/knowledge/types','/api/knowledge/relations'])expect((await c.app.inject({url,headers:c.owner})).body).toContain(adapter+' private derived label');
  for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:reader.agent.id}])for(const purpose of ['tools','screen'] as const){
   const credential=await c.principals.mint({actor,purpose}),identity=await c.principals.resolve(new Headers({authorization:'Bearer '+credential.token}));expect(identity).toBeDefined();expect(await c.principals.principal(identity!)).toMatchObject({id:f.owner.id,kind:'owner',delegated:true,permissions:['*'],prefixes:['']});
   for(const headers of [{authorization:'Bearer '+credential.token},{...c.owner,authorization:'Bearer '+credential.token},{...c.owner,cookie:c.owner.cookie+'; agent-os-agent='+credential.token}]){
    for(const url of [privateQuery,manifestQuery]){const response=await c.app.inject({url,headers});expect(response.statusCode).toBe(200);expect(results.parse(response.json()).results.map(row=>row.id)).not.toContain(value.record_id);expect(response.body).not.toContain(item.claim.body);expect(results.parse(response.json()).results.map(row=>row.id)).not.toContain(item.manifest.record_id);}
    for(const url of [`/api/knowledge/records/${value.record_id}`,`/api/knowledge/operations/${value.operation_id}`,`/api/knowledge/records/${item.manifest.record_id}`,`/api/knowledge/operations/${item.manifest.operation_id}`]){const response=await c.app.inject({url,headers});expect(response.statusCode).toBe(404);expect(response.body).not.toContain(item.claim.body);}
    // An unlinked sub-agent credential sees nothing; Main keeps ordinary resources but never private ontology.
    const neighbors=await c.app.inject({url:`/api/knowledge/records/${from.record_id}/neighbors?relation=references`,headers});expect(neighbors.statusCode).toBe(actor.kind==='main'?200:404);if(actor.kind==='main')expect(results.parse(neighbors.json()).results.map(row=>row.id)).not.toContain(to.record_id);expect(neighbors.body).not.toContain(item.claim.body);
    for(const url of management)expect((await c.app.inject({url,headers})).statusCode).toBe(403);
    for(const url of ['/api/knowledge/reindex','/api/knowledge/register','/api/knowledge/types','/api/knowledge/relations'])expect((await c.app.inject({method:'POST',url,headers,payload:{name:'delegated_private',label:'not allowed',description:'not allowed'}})).statusCode).toBe(403);
    const plain=await c.app.inject({url:`/api/knowledge/records/${from.record_id}`,headers});expect(plain.statusCode).toBe(actor.kind==='main'?200:404);if(actor.kind==='main')expect(plain.json().body).toContain('ordinary public source');else expect(plain.body).not.toContain('ordinary public source');
    const search=await c.app.inject({url:'/api/knowledge/search?mode=keyword&query=ordinary%20public',headers});expect(search.statusCode).toBe(200);expect(results.parse(search.json()).results.map(row=>row.id)).toEqual(actor.kind==='main'?expect.arrayContaining([from.record_id]):[]);
    expect((await c.app.inject({method:'POST',url:'/api/knowledge/records',headers,payload:{...item.request,idempotency_key:randomUUID()}})).statusCode).toBe(403);
   }
   const headers={authorization:'Bearer '+credential.token},written=await c.app.inject({method:'POST',url:'/api/knowledge/records',headers,payload:{title:'normal delegated note',type:'note',body:'normal delegated note',idempotency_key:randomUUID()}});
   // Only Main's tools credential publishes: a sub-agent without a proposal link cannot even propose, and the AgentOS browser's screen credential never writes knowledge.
   if(purpose==='screen'||actor.kind==='subagent'){expect(written.statusCode).toBe(403);continue;}
   expect(written.statusCode).toBe(201);
   const note=receipt.parse(written.json()),[journal]=await f.db.sql`SELECT payload FROM knowledge_operations WHERE id=${note.operation_id}`;expect(journal!.payload.authority.delegated).toBe(true);expect(note.publish_state).toBe('recorded');expect((await c.app.inject({url:`/api/knowledge/records/${note.record_id}`,headers})).statusCode).toBe(200);
   expect((await c.app.inject({method:'POST',url:'/api/knowledge/links',headers,payload:{source_id:from.record_id,target_id:note.record_id,relation:'references',evidence:'ordinary delegated relation',idempotency_key:randomUUID()}})).statusCode).toBe(201);
   expect((await c.app.inject({method:'POST',url:`/api/knowledge/records/${note.record_id}/revise`,headers,payload:{expected_revision:note.revision,replacement:{kind:'knowledge',title:'normal delegated revision',type:'note',body:'normal delegated revision'},idempotency_key:randomUUID()}})).statusCode).toBe(201);
   await unlink(join(f.config.vault,note.path));expect((await c.app.inject({url:`/api/knowledge/operations/${note.operation_id}`,headers})).statusCode).toBe(200);
  }
  // Journal fallbacks must hide changed private sources rather than reveal a revision conflict.
  const fallback=await c.principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'screen'}),headers={...c.owner,authorization:'Bearer '+fallback.token};
  await f.db.sql`UPDATE knowledge_nodes SET present=false WHERE record_id=${value.record_id}`;
  await writeFile(join(f.config.vault,value.path),'# Changed private source\n\n'+item.claim.body);
  for(const url of [`/api/knowledge/records/${value.record_id}`,`/api/knowledge/operations/${value.operation_id}`])expect((await c.app.inject({url,headers})).statusCode).toBe(404);
 },60000);

 it('retains the actual-token delegated journal authority during delayed ontology recovery',async()=>{
  const item=await fixture(),c=await http(),credential=await c.principals.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'}),response=await c.app.inject({method:'POST',url:'/api/knowledge/records',headers:{authorization:'Bearer '+credential.token},payload:{title:'delegated snapshot',type:'note',body:'ordinary snapshot',idempotency_key:randomUUID()}});expect(response.statusCode).toBe(201);
  const note=receipt.parse(response.json()),[journal]=await f.db.sql`SELECT payload->'authority' AS authority FROM knowledge_operations WHERE id=${note.operation_id}`;expect(journal!.authority.delegated).toBe(true);
  // Seed a fresh reserved journal: recorded authority/payloads remain immutable.
  const [manifest]=await f.db.sql`SELECT vault_id,payload FROM knowledge_operations WHERE id=${item.manifest.operation_id}`,operationId=randomUUID(),recordId=randomUUID(),key=randomUUID(),path='AgentOS/records/'+recordId+'.md';
  const source=parseSource(item.manifest.path,Buffer.from(manifest!.payload.raw),'fixture'),raw=document({...source.properties,aos_id:recordId,aos_operation_id:operationId},source.body),request={...manifest!.payload.request,idempotency_key:key},payload={raw,request,replacement:manifest!.payload.replacement,authority:journal!.authority};
  await f.db.sql`INSERT INTO knowledge_operations(id,vault_id,principal_id,idempotency_key,payload_hash,kind,record_id,chain_root_id,payload,path,source_revision,created_by) VALUES(${operationId},${manifest!.vault_id},${f.owner.id},${key},${hash(canonical(request))},'knowledge',${recordId},${recordId},${f.db.sql.json(payload)},${path},${hash(raw)},${f.owner.id})`;
  await service.reindex(f.owner);
  const [recovered]=await f.db.sql`SELECT publish_state,error,payload->'authority' AS authority FROM knowledge_operations WHERE id=${operationId}`;expect(recovered).toMatchObject({publish_state:'failed',error:{code:'forbidden'},authority:{delegated:true}});
  await expect(readFile(join(f.config.vault,path))).rejects.toMatchObject({code:'ENOENT'});
 });

 it('distinguishes actual current scoped Pi execution from a screen/tools token for that same subagent',async()=>{
  const reader=await agentReader(true),item=await fixture({audience:'scoped',agentId:reader.agent.id,sessionId:reader.agent.sessionId}),value=await item.publish(),c=await http();
  expect(reader.principal.delegated).toBeUndefined();expect(z.object({id:z.string()}).parse(await service.fetch({id:value.record_id},reader.principal)).id).toBe(value.record_id);
  for(const purpose of ['tools','screen'] as const){
   const credential=await c.principals.mint({actor:{kind:'subagent',id:reader.agent.id},purpose}),headers={...c.owner,authorization:'Bearer '+credential.token};
   expect((await c.app.inject({url:`/api/knowledge/records/${value.record_id}`,headers})).statusCode).toBe(404);
   const response=await c.app.inject({url:'/api/knowledge/search?mode=keyword&query=Private%20ontology',headers});expect(response.statusCode).toBe(200);expect(results.parse(response.json()).results.map(row=>row.id)).not.toContain(value.record_id);
  }
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results.map(row=>row.id)).toContain(value.record_id);
  await f.db.sql`UPDATE agents SET active_run_id=NULL WHERE id=${reader.agent.id}`;
  await expect(service.fetch({id:value.record_id},reader.principal)).rejects.toMatchObject({code:'stale_execution_epoch'});
 });

 it('round-trips complete frontmatter, UTF-8 byte evidence, and immutable candidate binding',async()=>{
  const item=await fixture(),published=await item.publish();expect(published.publish_state).toBe('recorded');
  const raw=await readFile(join(f.config.vault,published.path)),parsed=parseSource(published.path,raw,'fixture');
  expect(parsed.sourceRefs).toEqual([item.evidence]);expect(JSON.parse(String(parsed.properties.aos_ontology))).toEqual(item.ontology);expect(parsed.properties.aos_ontology_version).toBe(1);expect(parsed.properties.aos_claim_state).toBe('accepted');expect(JSON.parse(String(parsed.properties.aos_evidence))).toEqual([item.evidence]);
  expect(parseSource(published.path,Buffer.from(document(parsed.properties,parsed.body)),'fixture').sourceRefs).toEqual([item.evidence]);
  await expect(service.revise({record_id:published.record_id,expected_revision:published.revision,replacement:{kind:'knowledge',title:'stripped',type:'note',body:'unrestricted'},idempotency_key:randomUUID()},f.owner)).rejects.toMatchObject({code:'forbidden'});
 });

 it('rejects mismatched structured evidence and unsigned or incomplete ontology metadata',async()=>{
  const item=await fixture();await expect(service.record({...item.request,source_refs:[]},f.owner)).rejects.toMatchObject({code:'ontology_authority'});
  await expect(service.record({...item.request,ontology:undefined},f.owner)).rejects.toMatchObject({code:'ontology_authority'});
  const published=await item.publish(),raw=await readFile(join(f.config.vault,published.path)),parsed=parseSource(published.path,raw,'fixture');
  delete parsed.properties.aos_ontology;expect(()=>parseSource(published.path,Buffer.from(document(parsed.properties,parsed.body)),'fixture')).toThrow();
 });

 it('does not permit OAuth or delegated agents to fabricate a reviewed claim',async()=>{
  const reader=await agentReader(),item=await fixture({agentId:reader.agent.id,sessionId:reader.agent.sessionId,audience:'scoped'}),oauth=await grant(f,['AgentOS/']);
  await expect(service.record(item.request,reader.principal)).rejects.toMatchObject({code:'forbidden'});
  await expect(service.record(item.request,oauth)).rejects.toMatchObject({code:'forbidden'});
  await expect(service.record(item.request,{...f.owner,id:'owner:'+randomUUID()})).rejects.toMatchObject({code:'forbidden'});
  await expect(service.record({...item.request,ontology:{...item.ontology,candidate_id:randomUUID()}},f.owner)).rejects.toMatchObject({code:'ontology_authority'});
 });

 it.each(['grant','digest','span','scope','review','dictionary','claim'] as const)('validates %s authority before reservation',async(change)=>{
  const item=await fixture();
  if(change==='grant')await f.db.sql`UPDATE ontology_collection_grants SET revision=2 WHERE id=${item.grantId}`;
  if(change==='digest')await f.db.sql`UPDATE ontology_observations SET content='changed' WHERE id=${item.observation}`;
  if(change==='span')await f.db.sql`UPDATE ontology_evidence_links SET span_sha256=${'a'.repeat(64)} WHERE candidate_id=${item.candidate}`;
  if(change==='scope')await f.db.sql`UPDATE ontology_collection_grants SET scope='{"agent_ids":[],"session_ids":[],"evidence_kinds":["pi_message"]}'::jsonb WHERE id=${item.grantId}`;
  if(change==='review')await f.db.sql`UPDATE ontology_candidates SET revision=2 WHERE id=${item.candidate}`;
  if(change==='dictionary')await writeFile(join(f.config.vault,item.manifest.path),'changed dictionary');
  const request=change==='claim'?{...item.request,body:'unreviewed text'}:item.request;
  await expect(service.record(request,f.owner)).rejects.toMatchObject({code:'ontology_authority'});
  const rows=await f.db.sql`SELECT id FROM knowledge_operations WHERE payload->'replacement'->'ontology'->>'candidate_id'=${item.candidate}`;expect(rows).toHaveLength(0);
 });

 it('revalidates source policy after reservation and fails closed before filesystem publication',async()=>{
  const item=await fixture(),internal=service as unknown as {publish(operation:unknown):Promise<void>},publish=internal.publish.bind(service);
  vi.spyOn(internal,'publish').mockImplementation(async operation=>{await f.db.sql`UPDATE ontology_collection_grants SET state='revoked',revision=2 WHERE id=${item.grantId}`;await publish(operation);});
  const value=receipt.parse(await service.record(item.request,f.owner));expect(value.publish_state).toBe('failed');await expect(readFile(join(f.config.vault,value.path))).rejects.toMatchObject({code:'ENOENT'});
 });

 it('defaults to owner-only visibility before search, snippets, fetch and operation output',async()=>{
  const item=await fixture(),value=await item.publish(),reader=await grant(f,['AgentOS/']);
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader)).results).toEqual([]);
  await expect(service.fetch({id:value.record_id},reader)).rejects.toMatchObject({code:'not_found'});
  await expect(service.operation({operation_id:value.operation_id},reader)).rejects.toMatchObject({code:'not_found'});
  expect(z.object({body:z.string()}).parse(await service.fetch({id:value.record_id},f.owner)).body).toContain(item.claim.body);
 });

 it('requires current execution, explicit collection scope and destination prefix for scoped audience',async()=>{
  const reader=await agentReader(true),item=await fixture({agentId:reader.agent.id,sessionId:reader.agent.sessionId,audience:'scoped'}),value=await item.publish();
  expect(reader.principal.prefixes).toEqual([]);
  // Collection scope alone no longer suffices: the same scoped execution sees nothing once Main's link is revoked.
  const [link]=(await service.grants({agent_id:reader.agent.id},f.owner)).items;expect(link).toMatchObject({path_prefix:'AgentOS/',state:'active'});
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results.map(row=>row.id)).toContain(value.record_id);
  await expect(service.fetch({id:value.record_id},{...reader.principal,prefixes:['Private/']})).rejects.toMatchObject({code:'not_found'});
  const oauth=await grant(f,['']);await expect(service.fetch({id:value.record_id},oauth)).rejects.toMatchObject({code:'not_found'});
  const other=await agentReader();await expect(service.fetch({id:value.record_id},other.principal)).rejects.toMatchObject({code:'not_found'});
  await service.revokeGrant(link!.id,f.owner);expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results).toEqual([]);await expect(service.fetch({id:value.record_id},reader.principal)).rejects.toMatchObject({code:'not_found'});
  // Collection pause independently removes the scoped audience even under a fresh link.
  await service.grant({agent_id:reader.agent.id,path_prefix:'AgentOS/',permissions:['read'],expires_at:new Date(Date.now()+3_600_000).toISOString()},f.owner);expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results.map(row=>row.id)).toContain(value.record_id);
  await f.db.sql`UPDATE ontology_collection_grants SET state='paused' WHERE id=${item.grantId}`;
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results).toEqual([]);await expect(service.fetch({id:value.record_id},reader.principal)).rejects.toMatchObject({code:'not_found'});
 });

 it('does not lose restrictions when an external editor removes all ontology and managed identity metadata',async()=>{
  const item=await fixture(),value=await item.publish(),reader=await grant(f,['AgentOS/']);await writeFile(join(f.config.vault,value.path),'# Private ontology fixture\n\n'+item.claim.body);await service.reindex(f.owner);
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader)).results).toEqual([]);
  const [node]=await f.db.sql`SELECT * FROM knowledge_nodes WHERE path=${value.path}`;const policyNode=z.object({vault_id:z.string(),record_id:z.string(),path:z.string(),source_revision:z.string(),properties:z.record(z.string(),z.unknown()),source_refs:z.array(z.never())}).parse(node);expect((await ontologyRestriction(f.db.sql,policyNode)).restricted).toBe(true);await expect(service.fetch({id:policyNode.record_id},reader)).rejects.toMatchObject({code:'not_found'});
 });

 it('propagates restrictions through weak-note dependencies even outside the embedding batch',async()=>{
  const item=await fixture(),bound=await item.publish(),marker='derived-proof-'+randomUUID();
  await writeFile(join(f.config.vault,'derived-first.md'),document({aos_sources:JSON.stringify([{kind:'knowledge',id:bound.record_id,revision:bound.revision}])},'# Derived first\n\n'+marker));await service.reindex(f.owner);
  const [first]=await f.db.sql`SELECT record_id,source_revision FROM knowledge_nodes WHERE path='derived-first.md'`;
  await writeFile(join(f.config.vault,'derived-second.md'),document({aos_sources:JSON.stringify([{kind:'knowledge',id:String(first!.record_id),revision:String(first!.source_revision)}])},'# Derived second\n\n'+marker));await service.reindex(f.owner);
  const [second]=await f.db.sql`SELECT record_id FROM knowledge_nodes WHERE path='derived-second.md'`,reader=await grant(f,['']);
  expect(results.parse(await service.search({query:marker,mode:'keyword'},f.owner)).results.map(row=>row.id)).toEqual(expect.arrayContaining([String(first!.record_id),String(second!.record_id)]));
  expect(results.parse(await service.search({query:marker,mode:'keyword'},reader)).results).toEqual([]);
  await expect(service.fetch({id:String(second!.record_id)},reader)).rejects.toMatchObject({code:'not_found'});
  // An already-indexed dependency is absent from the next pending embedding batch.
  await f.db.sql`UPDATE knowledge_chunks c SET embedding=${Buffer.alloc(1536*4)},embedding_model='text-embedding-3-small',embedding_dimension=1536,embedded_revision=c.source_revision FROM knowledge_nodes n WHERE c.node_id=n.id AND n.record_id=${String(first!.record_id)}`;
  const transport=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{throw new Error('Restricted derivations must not use global embedding credentials');});
  service=new KnowledgeService(f.db,{vault:f.config.vault,embeddingApiKey:'synthetic-unused-derived-key'});await service.start();
  const worker=service as unknown as {embeddingWork?:Promise<void>};await worker.embeddingWork;expect(transport).not.toHaveBeenCalled();await service.stop();
 });

 it('invalidates endpoint supersession rather than projecting the stale relation as verified',async()=>{
  const from=receipt.parse(await service.record({title:'source',type:'note',body:'source',idempotency_key:randomUUID()},f.owner)),to=receipt.parse(await service.record({title:'target',type:'note',body:'target',idempotency_key:randomUUID()},f.owner));
  const item=await fixture({relation:{source:from.record_id,target:to.record_id}}),value=await item.publish(),parsed=parseSource(value.path,await readFile(join(f.config.vault,value.path)),'fixture');expect(parsed.sourceRefs).toEqual([item.evidence]);
  expect(results.parse(await service.neighbors({id:from.record_id,relation:'references'},f.owner)).results.map(row=>row.id)).toContain(to.record_id);
  await service.revise({record_id:to.record_id,expected_revision:to.revision,replacement:{kind:'knowledge',title:'new target',type:'note',body:'new target'},idempotency_key:randomUUID()},f.owner);
  expect(results.parse(await service.neighbors({id:from.record_id,relation:'references'},f.owner)).results).toEqual([]);await service.reindex(f.owner);
  const rows=await f.db.sql`SELECT id FROM knowledge_edges WHERE assertion_record_id=${value.record_id} AND active=true`;expect(rows).toHaveLength(0);
  await unlink(join(f.config.vault,to.path));await service.reindex(f.owner);
  expect(z.object({properties:z.object({aos_claim_effective_state:z.literal('stale')})}).parse(await service.fetch({id:value.record_id},f.owner)).properties.aos_claim_effective_state).toBe('stale');
  await f.db.sql`INSERT INTO ontology_review_events(candidate_id,candidate_revision,actor,decision,request_hash,idempotency_key) VALUES(${item.candidate},2,${f.owner.id},'retract',${payloadHash({reason:'endpoint removed'})},${randomUUID()})`;
  const retired=receipt.parse(await service.revise({record_id:value.record_id,expected_revision:value.revision,replacement:{kind:'relation',source_id:from.record_id,target_id:to.record_id,relation:'references',evidence:'Retracted: endpoint removed',source_refs:[item.evidence],ontology:{...item.ontology,claim_state:'retracted'}},idempotency_key:randomUUID()},f.owner));expect(retired.publish_state).toBe('recorded');expect(retired.record_id).not.toBe(value.record_id);
 });

 it('creates a new retraction revision after supporting evidence expires without mutating original bytes',async()=>{
  const item=await fixture(),value=await item.publish(),original=await readFile(join(f.config.vault,value.path));
  await f.db.sql`UPDATE ontology_observations SET state='expired',content=NULL WHERE id=${item.observation}`;await f.db.sql`UPDATE ontology_candidates SET state='stale' WHERE id=${item.candidate}`;
  await f.db.sql`INSERT INTO ontology_review_events(candidate_id,candidate_revision,actor,decision,request_hash,idempotency_key) VALUES(${item.candidate},2,${f.owner.id},'retract',${payloadHash({reason:'expired'})},${randomUUID()})`;
  const retired=receipt.parse(await service.revise({record_id:value.record_id,expected_revision:value.revision,replacement:{kind:'knowledge',title:item.claim.title,type:'note',body:'Retracted: evidence expired',source_refs:[item.evidence],ontology:{...item.ontology,claim_state:'retracted'}},idempotency_key:randomUUID()},f.owner));
  expect(retired.publish_state).toBe('recorded');expect(retired.record_id).not.toBe(value.record_id);expect(await readFile(join(f.config.vault,value.path))).toEqual(original);
  await f.db.sql`UPDATE ontology_candidates SET state='retracted',revision=3,record_id=${retired.record_id},record_revision=${retired.revision},publication_operation_id=${retired.operation_id} WHERE id=${item.candidate}`;
  await service.reindex(f.owner);const fetched=z.object({id:z.string(),properties:z.object({aos_claim_effective_state:z.string()})}).parse(await service.fetch({id:value.record_id},f.owner));expect(fetched.id).toBe(retired.record_id);expect(fetched.properties.aos_claim_effective_state).toBe('retracted');
  expect(z.object({ontology_state:z.literal('retracted')}).parse(await service.fetch({id:value.record_id,follow_supersedes:false},f.owner)).ontology_state).toBe('retracted');
 });

 it('never sends evidence-derived chunks through global embedding credentials and terminates skipped pending work',async()=>{
  const item=await fixture();await item.publish();await f.db.sql`UPDATE knowledge_chunks c SET embedding=${Buffer.alloc(1536*4)},embedding_model='text-embedding-3-small',embedding_dimension=1536,embedded_revision=c.source_revision FROM knowledge_nodes n WHERE c.node_id=n.id AND n.properties->>'aos_ontology' IS NULL`;
  const transport=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{throw new Error('No source-scoped embedding transport approved');});
  service=new KnowledgeService(f.db,{vault:f.config.vault,embeddingApiKey:'synthetic-unused-test-key'});await service.start();
  // Private synchronization seam: wait for the actual scheduled embedding worker.
  const embeddingWorker=service as unknown as {embeddingWork?:Promise<void>};await embeddingWorker.embeddingWork;expect(transport).not.toHaveBeenCalled();await service.stop();
 });

 it('preserves ordinary notes and relation structured sources without requiring ontology',async()=>{
  const a=receipt.parse(await service.record({title:'plain source',type:'note',body:'ordinary',idempotency_key:randomUUID()},f.owner)),b=receipt.parse(await service.record({title:'plain target',type:'note',body:'ordinary',idempotency_key:randomUUID()},f.owner));
  const source={kind:'url' as const,url:'https://example.invalid/approved'},value=receipt.parse(await service.link({source_id:a.record_id,target_id:b.record_id,relation:'references',evidence:'ordinary relation',source_refs:[source],idempotency_key:randomUUID()},f.owner));await service.reindex(f.owner);
  expect(parseSource(value.path,await readFile(join(f.config.vault,value.path)),'fixture').sourceRefs).toEqual([source]);const reader=await grant(f,['AgentOS/']);expect(results.parse(await service.search({query:'ordinary',mode:'keyword'},reader)).results.length).toBeGreaterThan(0);
 });

 it('keeps vocabulary manifests owner-only before projection and after projection rebuild loss',async()=>{
  const vocabulary={format:'agentos-ontology-vocabulary',version:1,types:[definition('note')],relations:[definition('references')],approved_by:f.owner.id,idempotency_key:randomUUID()},ontology_vocabulary={version:1,types:vocabulary.types,relations:vocabulary.relations,schema_hash:''};
  ontology_vocabulary.schema_hash=payloadHash({types:ontology_vocabulary.types,relations:ontology_vocabulary.relations});
  const value=receipt.parse(await service.record({title:'AgentOS ontology vocabulary v1',type:'note',body:canonical(vocabulary),ontology_vocabulary,idempotency_key:randomUUID()},f.owner)),reader=await grant(f,['AgentOS/']);await service.reindex(f.owner);
  await expect(service.fetch({id:value.record_id},reader)).rejects.toMatchObject({code:'not_found'});expect(results.parse(await service.search({query:'ontology vocabulary',mode:'keyword'},reader)).results).toEqual([]);
  const parsed=parseSource(value.path,await readFile(join(f.config.vault,value.path)),'fixture');expect(JSON.parse(String(parsed.properties.aos_ontology_vocabulary))).toEqual(ontology_vocabulary);
  delete parsed.properties.aos_ontology_vocabulary;await writeFile(join(f.config.vault,value.path),document(parsed.properties,parsed.body));await service.reindex(f.owner);
  await expect(service.fetch({id:value.record_id},reader)).rejects.toMatchObject({code:'not_found'});
 });

 it('fails closed without an authoritative external endpoint identity reader',async()=>{
  const item=await fixture({kind:'external'});await expect(service.record(item.request,f.owner)).rejects.toMatchObject({code:'ontology_authority'});
 });

 it('rechecks evidence immediately before returning search snippets',async()=>{
  const reader=await agentReader(true),item=await fixture({agentId:reader.agent.id,sessionId:reader.agent.sessionId,audience:'scoped'});await item.publish();
  // Without the interposed expiry the linked scoped reader does find it, so the empty result below proves the output-time recheck.
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results.length).toBeGreaterThan(0);
  // Private seam interposes after result construction starts, not before its read gate.
  const internal=service as unknown as {sourceRefs(refs:unknown[],p:Principal):Promise<unknown>},sourceRefs=internal.sourceRefs.bind(service);
  vi.spyOn(internal,'sourceRefs').mockImplementation(async(refs,p)=>{const result=await sourceRefs(refs,p);await f.db.sql`UPDATE ontology_observations SET state='expired',content=NULL WHERE id=${item.observation}`;return result;});
  expect(results.parse(await service.search({query:'Private ontology',mode:'keyword'},reader.principal)).results).toEqual([]);
 });

 it('preserves weak-identity Obsidian note reads, wikilinks and normal embeddings',async()=>{
  await writeFile(join(f.config.vault,'ordinary.md'),'# ordinary external\n\nordinary unstructured note\n\n[[external-target]]');await writeFile(join(f.config.vault,'external-target.md'),'# public destination\n\n'+randomUUID());await service.reindex(f.owner);
  const reader=await grant(f,['']),[node]=await f.db.sql`SELECT record_id FROM knowledge_nodes WHERE path='ordinary.md'`,[target]=await f.db.sql`SELECT record_id FROM knowledge_nodes WHERE path='external-target.md'`,id=String(node!.record_id),targetId=String(target!.record_id);expect(id).toMatch(/^weak:/);
  expect(results.parse(await service.search({query:'ordinary unstructured',mode:'keyword'},f.owner)).results.map(row=>row.id)).toContain(id);
  expect(z.object({id:z.string(),body:z.string(),ontology_state:z.undefined().optional()}).parse(await service.fetch({id},f.owner)).body).toContain('ordinary unstructured note');
  expect(results.parse(await service.search({query:'ordinary unstructured',mode:'keyword'},reader)).results.map(row=>row.id)).toContain(id);
  expect(z.object({id:z.string()}).parse(await service.fetch({id},reader)).id).toBe(id);
  for(const principal of [f.owner,reader])expect(results.parse(await service.neighbors({id,relation:'references',direction:'out'},principal)).results.map(row=>row.id)).toContain(targetId);
  const transport=vi.spyOn(globalThis,'fetch').mockImplementation(async(_input,init)=>{const request=z.object({input:z.array(z.string())}).parse(JSON.parse(String(init?.body)));return Response.json({data:request.input.map((_text,index)=>({index,embedding:Array(1536).fill(0)}))});});
  service=new KnowledgeService(f.db,{vault:f.config.vault,embeddingApiKey:'synthetic-mocked-transport-key'});await service.start();
  // Synchronize the real worker; its HTTP transport alone is mocked.
  const embeddingWorker=service as unknown as {embeddingWork?:Promise<void>};await embeddingWorker.embeddingWork;
  expect(transport.mock.calls.some(([_input,init])=>String(init?.body).includes('ordinary unstructured note'))).toBe(true);
  const [embedded]=await f.db.sql`SELECT count(*)::integer AS count FROM knowledge_chunks c JOIN knowledge_nodes n ON n.id=c.node_id WHERE n.record_id=${id} AND c.embedding IS NOT NULL AND c.embedded_revision=n.source_revision`;expect(Number(embedded!.count)).toBeGreaterThan(0);await service.stop();
 });
});
