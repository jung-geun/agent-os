import {randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,rename,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {stringify} from 'yaml';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {KnowledgeService} from '@agent-os/knowledge';
import {digest,grant,integrationFixture,type IntegrationFixture} from './fixtures.ts';

const publication=z.object({operation_id:z.uuid(),record_id:z.uuid(),revision:z.string(),path:z.string(),publish_state:z.string()});
const fetched=z.object({id:z.string(),revision:z.string(),body:z.string()});
const searchResult=z.object({results:z.array(z.object({id:z.string()}))});
const neighbors=z.object({results:z.array(z.object({id:z.string(),edges:z.array(z.object({assertions:z.array(z.object({assertion_id:z.string(),assertion_path:z.string()}))}))}))});

describe('knowledge publication, lineage and external permission boundaries',()=>{
 let f:IntegrationFixture, service:KnowledgeService;
 beforeEach(async()=>{f=await integrationFixture();service=new KnowledgeService(f.db,{vault:f.config.vault});await service.start();await service.registerManagedFolders(f.owner);await service.stop();},60000);
 afterEach(async()=>{await service?.stop();await f?.close();},60000);
 const record=async(title:string)=>publication.parse(await service.record({title,type:'concept',body:title,idempotency_key:randomUUID()},f.owner));

 it('reserves the current head before indexing and replays only an identical publication',async()=>{
  const original=await record('revision '+randomUUID()), originalBytes=await readFile(join(f.config.vault,original.path));
  const replacement={kind:'knowledge',title:'replacement',type:'concept',body:randomUUID()};
  const request={record_id:original.record_id,expected_revision:original.revision,replacement,idempotency_key:randomUUID()};
  const revised=publication.parse(await service.revise(request,f.owner));
  expect(revised.record_id).not.toBe(original.record_id);
  // No explicit index barrier between publication and either competing successor.
  await expect(service.revise({...request,idempotency_key:randomUUID()},f.owner)).rejects.toMatchObject({code:'revision_conflict',status:409});
  const replay=publication.parse(await service.revise(request,f.owner));
  expect(replay.operation_id).toBe(revised.operation_id);
  expect(replay.record_id).toBe(revised.record_id);
  await expect(service.revise({...request,replacement:{...replacement,body:'different'}},f.owner)).rejects.toMatchObject({code:'idempotency_conflict',status:409});
  expect(await readFile(join(f.config.vault,original.path))).toEqual(originalBytes);
  expect(fetched.parse(await service.fetch({id:original.record_id},f.owner)).id).toBe(revised.record_id);
  expect((await readdir(join(f.config.vault,'AgentOS/records'))).filter(name=>name.endsWith('.md'))).toHaveLength(2);
  await service.reindex(f.owner);
  expect(fetched.parse(await service.fetch({id:original.record_id,follow_supersedes:false},f.owner)).revision).toBe(original.revision);
 });

 it('rejects an unchanged-key different initial record without publishing another file',async()=>{
  const input={title:'idempotency',type:'note',body:randomUUID(),idempotency_key:randomUUID()};
  const first=publication.parse(await service.record(input,f.owner));
  expect(publication.parse(await service.record(input,f.owner)).operation_id).toBe(first.operation_id);
  await expect(service.record({...input,body:randomUUID()},f.owner)).rejects.toMatchObject({code:'idempotency_conflict',status:409});
  expect((await readdir(join(f.config.vault,'AgentOS/records'))).filter(name=>name.endsWith('.md'))).toHaveLength(1);
 });

 it.each(['cycle','fork','duplicate'] as const)('excludes %s lineage from current search and graph without selecting a winner',async(kind)=>{
  const marker='lineage'+randomUUID().replaceAll('-','');
  const a=randomUUID(),b=randomUUID(),c=randomUUID();
  const raw=(id:string,predecessor?:string,revision?:string)=>'---\n'+stringify({aos_id:id,aos_kind:'knowledge',aos_type:'concept',aos_title:marker,aos_created_at:new Date().toISOString(),aos_operation_id:randomUUID(),aos_created_by:f.owner.id,...(predecessor?{aos_supersedes:predecessor,aos_base_revision:revision}:{}),aos_sources:'[]'})+'---\n\n# '+marker+'\n';
  const root=raw(a), files=kind==='fork'?[['a.md',root],['b.md',raw(b,a,digest(root))],['c.md',raw(c,a,digest(root))]]:kind==='cycle'?[['a.md',raw(a,b,'a'.repeat(64))],['b.md',raw(b,a,'b'.repeat(64))]]:[['a.md',root],['copy.md',root]];
  const directory=join(f.config.vault,'Conflicts');await mkdir(directory);
  for(const [name,bytes]of files)await writeFile(join(directory,name!),bytes!);
  const good=await record('healthy '+randomUUID());
  const goodRaw=await readFile(join(f.config.vault,good.path),'utf8');
  await writeFile(join(f.config.vault,good.path),goodRaw+'\n[[Conflicts/a]]\n');
  await service.reindex(f.owner);
  expect(searchResult.parse(await service.search({query:marker,mode:'keyword'},f.owner)).results).toEqual([]);
  expect(searchResult.parse(await service.search({query:'healthy',mode:'keyword'},f.owner)).results.map(item=>item.id)).toContain(good.record_id);
  const conflict=z.object({lineage:z.object({state:z.literal('conflicted'),candidates:z.array(z.unknown()).min(1)})}).parse(await service.fetch({id:a},f.owner));
  expect(conflict.lineage.state).toBe('conflicted');
  expect(neighbors.parse(await service.neighbors({id:good.record_id,direction:'out'},f.owner)).results).toEqual([]);
  await expect(service.neighbors({id:a},f.owner)).rejects.toMatchObject({code:'revision_conflict'});
 });

 it('filters assertion paths before traversal and never leaks a hidden same-triple assertion',async()=>{
  const a=await record('source '+randomUUID()), b=await record('target '+randomUUID());
  const hidden=publication.parse(await service.link({source_id:a.record_id,relation:'depends_on',target_id:b.record_id,evidence:'private evidence',idempotency_key:randomUUID()},f.owner));
  const hiddenPath=join(f.config.vault,'Private',hidden.record_id+'.md');await mkdir(dirname(hiddenPath));await rename(join(f.config.vault,hidden.path),hiddenPath);
  await service.reindex(f.owner);
  const reader=await grant(f,['AgentOS/records/','Shared/']);
  expect(neighbors.parse(await service.neighbors({id:a.record_id,relation:'depends_on',depth:4,limit:1},reader)).results).toEqual([]);
  expect(neighbors.parse(await service.neighbors({id:a.record_id,relation:'depends_on'},f.owner)).results.map(item=>item.id)).toEqual([b.record_id]);
  await expect(service.fetch({id:hidden.record_id},reader)).rejects.toMatchObject({code:'not_found'});
  await expect(service.operation({operation_id:hidden.operation_id},reader)).rejects.toMatchObject({code:'not_found'});
  const visible=publication.parse(await service.link({source_id:a.record_id,relation:'depends_on',target_id:b.record_id,evidence:'shared evidence',idempotency_key:randomUUID()},f.owner));
  const visiblePath=join(f.config.vault,'Shared',visible.record_id+'.md');await mkdir(dirname(visiblePath));await rename(join(f.config.vault,visible.path),visiblePath);
  await service.reindex(f.owner);
  const result=neighbors.parse(await service.neighbors({id:a.record_id,relation:'depends_on',limit:1},reader));
  expect(result.results.map(item=>item.id)).toEqual([b.record_id]);
  expect(result.results.flatMap(item=>item.edges.flatMap(edge=>edge.assertions.map(assertion=>assertion.assertion_id)))).toEqual([visible.record_id]);
 });

 it('cuts graph projection and traversal at an inaccessible supersession hop before limiting results',async()=>{
  const a1=await record('original '+randomUUID());
  const b=publication.parse(await service.record({title:'assertion source',type:'note',body:'[['+a1.path.replace(/\.md$/,'')+']]',idempotency_key:randomUUID()},f.owner));
  const c=await record('accessible neighbor '+randomUUID()),d=await record('beyond hidden hop '+randomUUID());
  await service.link({source_id:b.record_id,relation:'depends_on',target_id:a1.record_id,evidence:'original claim',idempotency_key:randomUUID()},f.owner);
  await service.link({source_id:b.record_id,relation:'depends_on',target_id:c.record_id,evidence:'accessible claim',idempotency_key:randomUUID()},f.owner);
  const revise=async(previous:z.infer<typeof publication>,title:string)=>publication.parse(await service.revise({record_id:previous.record_id,expected_revision:previous.revision,replacement:{kind:'knowledge',title,type:'concept',body:title},idempotency_key:randomUUID()},f.owner));
  const a2=await revise(a1,'intermediate'),a3=await revise(a2,'current');
  await service.link({source_id:a3.record_id,relation:'depends_on',target_id:d.record_id,evidence:'second graph hop',idempotency_key:randomUUID()},f.owner);
  await service.reindex(f.owner);const reader=await grant(f,['AgentOS/records/','AgentOS/relations/']);
  const hiddenPath=join(f.config.vault,'Private',a2.record_id+'.md');await mkdir(dirname(hiddenPath));await rename(join(f.config.vault,a2.path),hiddenPath);
  expect(neighbors.parse(await service.neighbors({id:b.record_id,relation:'depends_on',depth:2},reader)).results.map(item=>item.id)).toEqual([c.record_id]);
  await service.reindex(f.owner);
  expect(fetched.parse(await service.fetch({id:a1.record_id,follow_supersedes:false},reader)).id).toBe(a1.record_id);
  expect(fetched.parse(await service.fetch({id:a3.record_id},reader)).id).toBe(a3.record_id);
  await expect(service.fetch({id:a1.record_id},reader)).rejects.toMatchObject({code:'not_found'});
  expect(neighbors.parse(await service.neighbors({id:b.record_id,relation:'depends_on',depth:2},f.owner)).results.map(item=>item.id).sort()).toEqual([a3.record_id,c.record_id,d.record_id].sort());
  expect(neighbors.parse(await service.neighbors({id:b.record_id,relation:'depends_on',depth:2},reader)).results.map(item=>item.id)).toEqual([c.record_id]);
  expect(neighbors.parse(await service.neighbors({id:b.record_id,relation:'depends_on',depth:2,limit:1},reader)).results.map(item=>item.id)).toEqual([c.record_id]);
  expect(neighbors.parse(await service.neighbors({id:b.record_id,relation:'references',depth:4},reader)).results).toEqual([]);
  expect(neighbors.parse(await service.neighbors({id:a3.record_id,relation:'depends_on',direction:'in',depth:2},reader)).results).toEqual([]);
  expect(neighbors.parse(await service.neighbors({id:a3.record_id,relation:'depends_on',direction:'out'},reader)).results.map(item=>item.id)).toEqual([d.record_id]);
  await rename(hiddenPath,join(f.config.vault,a2.path));await service.reindex(f.owner);
  expect(neighbors.parse(await service.neighbors({id:b.record_id,relation:'depends_on',depth:2},reader)).results.map(item=>item.id).sort()).toEqual([a3.record_id,c.record_id,d.record_id].sort());
 });

 it('exposes owner index status when the configured vault has never been available',async()=>{
  const missing=join(f.root,'not-mounted');service=new KnowledgeService(f.db,{vault:missing});
  await expect(service.start()).resolves.toBeUndefined();
  const status=z.object({vault:z.object({id:z.uuid(),state:z.literal('unavailable'),reconciliation_generation:z.coerce.number(),last_error:z.object({code:z.literal('vault_unavailable')})}),counts:z.array(z.unknown())}).parse(await service.indexStatus(f.owner));expect(status.vault.reconciliation_generation).toBe(0);expect(status.counts).toEqual([]);
  await expect(service.search({query:'absent',mode:'keyword'},f.owner)).rejects.toMatchObject({code:'vault_unavailable',status:503});
  await mkdir(missing);await service.reindex(f.owner);
  expect(z.object({vault:z.object({id:z.uuid(),state:z.literal('ready')})}).parse(await service.indexStatus(f.owner)).vault.id).toBe(status.vault.id);
 });

 it('starts with an offline vault without deleting indexed sources and automatically recovers after the volume returns',async()=>{
  const note=await record('restart persistence '+randomUUID());await service.reindex(f.owner);
  const before=z.object({vault:z.object({id:z.uuid(),reconciliation_generation:z.coerce.number()})}).parse(await service.indexStatus(f.owner));
  const offline=f.config.vault+'-offline';let moved=false;
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});
  try{
   await rename(f.config.vault,offline);moved=true;
   service=new KnowledgeService(f.db,{vault:f.config.vault});await expect(service.start()).resolves.toBeUndefined();
   const unavailable=z.object({vault:z.object({id:z.uuid(),state:z.literal('unavailable'),last_error:z.object({code:z.literal('vault_unavailable')})})}).parse(await service.indexStatus(f.owner));expect(unavailable.vault.id).toBe(before.vault.id);
   await expect(service.fetch({id:note.record_id},f.owner)).rejects.toMatchObject({code:'vault_unavailable',status:503});
   const [retained]=await f.db.sql`SELECT present,source_revision FROM knowledge_nodes WHERE vault_id=${before.vault.id} AND record_id=${note.record_id}`;expect(retained).toMatchObject({present:true,source_revision:note.revision});
   await vi.advanceTimersByTimeAsync(60100);
   await expect(service.search({query:'restart',mode:'keyword'},f.owner)).rejects.toMatchObject({code:'vault_unavailable',status:503});
   await rename(offline,f.config.vault);moved=false;await vi.advanceTimersByTimeAsync(60100);
   expect(fetched.parse(await service.fetch({id:note.record_id},f.owner)).revision).toBe(note.revision);
   const recovered=z.object({vault:z.object({id:z.uuid(),state:z.literal('ready'),reconciliation_generation:z.coerce.number()})}).parse(await service.indexStatus(f.owner));expect(recovered.vault.id).toBe(before.vault.id);expect(recovered.vault.reconciliation_generation).toBeGreaterThan(before.vault.reconciliation_generation);
  }finally{await service.stop();vi.useRealTimers();if(moved)await rename(offline,f.config.vault);}
 });

 it('rejects database reconciliation failures instead of reporting a successful unavailable-vault startup',async()=>{
  await f.db.sql`ALTER TABLE knowledge_nodes RENAME TO unavailable_knowledge_nodes`;
  service=new KnowledgeService(f.db,{vault:f.config.vault});
  try{await expect(service.start()).rejects.toMatchObject({code:'42P01'});}
  finally{await service.stop();await f.db.sql`ALTER TABLE unavailable_knowledge_nodes RENAME TO knowledge_nodes`;}
 });

 it('does not expose an owned publication operation after its source moves outside the current grant',async()=>{
  const reader=await grant(f,['AgentOS/records/']);
  const note=publication.parse(await service.record({title:'owned operation',type:'note',body:randomUUID(),idempotency_key:randomUUID()},reader));
  expect(publication.parse(await service.operation({operation_id:note.operation_id},reader)).record_id).toBe(note.record_id);
  const destination=join(f.config.vault,'Private',note.record_id+'.md');await mkdir(dirname(destination));await rename(join(f.config.vault,note.path),destination);
  await service.reindex(f.owner);
  await expect(service.fetch({id:note.record_id},reader)).rejects.toMatchObject({code:'not_found'});
  await expect(service.operation({operation_id:note.operation_id},reader)).rejects.toMatchObject({code:'not_found'});
 });

 it('rechecks revoked immutable grants on every call even after same-client reapproval',async()=>{
  const note=await record('revocation '+randomUUID()), client=randomUUID(), old=await grant(f,['AgentOS/records/'],client);
  expect(fetched.parse(await service.fetch({id:note.record_id},old)).id).toBe(note.record_id);
  await f.db.sql`UPDATE client_grants SET state='revoked',revoked_at=now() WHERE grant_id=${old.grantId!}`;
  const current=await grant(f,['AgentOS/records/'],client);
  expect(fetched.parse(await service.fetch({id:note.record_id},current)).id).toBe(note.record_id);
  for(const call of [()=>service.fetch({id:note.record_id},old),()=>service.search({query:'revocation',mode:'keyword'},old),()=>service.neighbors({id:note.record_id},old),()=>service.tools(old)])await expect(call()).rejects.toMatchObject({code:'forbidden',status:403});
  await expect(f.db.sql`UPDATE client_grants SET state='active',revoked_at=NULL WHERE grant_id=${old.grantId!}`).rejects.toMatchObject({code:'23514'});
 });
});
