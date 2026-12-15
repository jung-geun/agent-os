import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {KnowledgeService} from '@agent-os/knowledge';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const publication=z.object({record_id:z.uuid()});
const results=z.object({results:z.array(z.object({id:z.string()}))});
// Deterministic synthetic embeddings: one axis per fruit word, so cosine distance orders by shared fruit.
const axes=['apple','banana','cherry'];
const embedding=(text:string)=>Array.from({length:1536},(_,index)=>index<axes.length&&text.toLowerCase().includes(axes[index]!)?1:index===1535?0.01:0);

describe('knowledge search ranking without database extensions',()=>{
 let f:IntegrationFixture, service:KnowledgeService;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{vi.restoreAllMocks();await service?.stop();await f?.close();},60000);
 const record=async(body:string)=>publication.parse(await service.record({title:body,type:'concept',body,idempotency_key:randomUUID()},f.owner)).record_id;
 const ids=async(input:{query:string;mode:'keyword'|'semantic'},among:string[])=>results.parse(await service.search(input,f.owner)).results.map(row=>row.id).filter(id=>among.includes(id));

 it('ranks a whole-query match before a single-term match and excludes unrelated pages',async()=>{
  service=new KnowledgeService(f.db,{vault:f.config.vault});await service.start();await service.registerManagedFolders(f.owner);
  const marker='q'+randomUUID().replaceAll('-','').slice(0,12),whole=await record(marker+' crossing'),term=await record(marker+' alone'),unrelated=await record('pumpkin soup');
  await service.reindex(f.owner);
  expect(await ids({query:marker+' crossing',mode:'keyword'},[whole,term,unrelated])).toEqual([whole,term]);
  expect(await ids({query:marker.toUpperCase(),mode:'keyword'},[whole,term,unrelated]).then(found=>found.sort())).toEqual([whole,term].sort());
 });

 it('stores float32 embeddings and orders semantic results by cosine distance',async()=>{
  vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{const input=z.object({input:z.array(z.string())}).parse(JSON.parse(String(init?.body))).input;return Response.json({data:input.map((text,index)=>({index,embedding:embedding(text)}))});});
  service=new KnowledgeService(f.db,{vault:f.config.vault,embeddingApiKey:'synthetic-test-key'});await service.start();await service.registerManagedFolders(f.owner);
  const apple=await record('apple orchard notes'),banana=await record('banana plantation notes'),cherry=await record('cherry blossom notes');
  // A background reconcile may own the embedding worker; retry until every page is embedded at its current revision.
  await vi.waitFor(async()=>{await service.reindex(f.owner);await (service as unknown as {embeddingWork?:Promise<void>}).embeddingWork;const [row]=await f.db.sql`SELECT count(*) AS embedded FROM knowledge_nodes WHERE record_id IN ${f.db.sql([apple,banana,cherry])} AND embedded_revision=source_revision`;expect(Number(row?.embedded)).toBe(3);},{timeout:20000,interval:200});
  const stored=await f.db.sql`SELECT length(c.embedding) AS bytes FROM knowledge_chunks c JOIN knowledge_nodes n ON n.id=c.node_id WHERE n.record_id IN ${f.db.sql([apple,banana,cherry])} AND c.active=true`;
  expect(stored.length).toBeGreaterThanOrEqual(3);expect(stored.every(row=>Number(row.bytes)===6144)).toBe(true);
  expect((await ids({query:'banana',mode:'semantic'},[apple,banana,cherry]))[0]).toBe(banana);
  expect((await ids({query:'cherry apple',mode:'semantic'},[apple,banana,cherry])).slice(0,2).sort()).toEqual([apple,cherry].sort());
  expect((await ids({query:'cherry apple',mode:'semantic'},[apple,banana,cherry]))[2]).toBe(banana);
 });
});
