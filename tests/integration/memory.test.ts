import {randomUUID} from 'node:crypto';
import {createServer,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import type {Principal} from '@agent-os/contracts';
import {OwnerMemoryOverview} from '@agent-os/contracts/memory-view';
import {payloadHash} from '@agent-os/contracts/security';
import {MemoryService} from '../../apps/control/src/memory.ts';
import {mem0ProviderSecret} from '../../apps/control/src/mem0-setup.ts';
import {integrationFixture,profile,seedAgent,seedRun,type IntegrationFixture} from './fixtures.ts';

const scope='agent-os:shared';
const operation=z.object({operation_id:z.uuid(),state:z.string()});
const memory=z.object({memory_id:z.string(),text:z.string(),revision:z.string()});
type Item={id:string;memory:string;user_id:string;metadata:{aos_operation_id:string;aos_created_by:string;aos_revision_operation_id?:string};expiration_date?:string|null};
type MutationInput={memory_id:string;expected_revision:string;text:string;idempotency_key:string};
interface TransportPeer {
 item:Item|null;gets:number;mutations:number;posts:number;dropMutation:boolean;
 listing?:unknown[];listingStatus?:number;listGets:number;requests:{method:string;path:string}[];
 onGet?:((count:number,response:ServerResponse,snapshot:Item|null)=>Promise<boolean>)|undefined;
 url:string;close():Promise<void>;
}
const revision=(item:Item)=>payloadHash({id:item.id,text:item.memory,scope:item.user_id,aos_operation_id:item.metadata.aos_operation_id});
const send=(response:ServerResponse,value:unknown,status=200)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};

/** Controlled transport fault peer, not a Mem0 engine or a model/extraction qualification. */
async function transportPeer(initial:Item):Promise<TransportPeer>{
 const peer={item:initial as Item|null,gets:0,mutations:0,posts:0,listGets:0,requests:[] as {method:string;path:string}[],
  listing:undefined as unknown[]|undefined,listingStatus:undefined as number|undefined,
  onGet:undefined as undefined|((count:number,response:ServerResponse,snapshot:Item|null)=>Promise<boolean>),
  dropMutation:false};
 const server=createServer((request,response)=>{void (async()=>{
  const path=new URL(request.url!,'http://127.0.0.1').pathname;
  peer.requests.push({method:request.method!,path:request.url!});
  if(request.method==='GET'&&path==='/memories'){peer.listGets++;send(response,{results:peer.listing??(peer.item?[peer.item]:[])},peer.listingStatus??200);return;}
  if(request.method==='GET'&&path==='/memories/'+initial.id){
   const snapshot=peer.item?structuredClone(peer.item):null;
   if(await peer.onGet?.(++peer.gets,response,snapshot))return;
   send(response,snapshot);return;
  }
  if(request.method==='POST'&&path==='/memories'){
   const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
   const input=z.object({metadata:z.object({aos_operation_id:z.uuid(),aos_created_by:z.string()})}).parse(JSON.parse(Buffer.concat(chunks).toString()));
   peer.posts++;peer.item={...initial,metadata:input.metadata};
   send(response,{results:[{id:initial.id,event:'ADD'}]});return;
  }
  if((request.method==='PUT'||request.method==='DELETE')&&path==='/memories/'+initial.id){
   peer.mutations++;
   if(peer.dropMutation){request.socket.destroy();return;}
   if(request.method==='DELETE')peer.item=null;
   else{
    const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
    const input=z.object({text:z.string(),metadata:z.object({aos_operation_id:z.uuid(),aos_created_by:z.string(),aos_revision_operation_id:z.uuid()})}).parse(JSON.parse(Buffer.concat(chunks).toString()));
    peer.item={...initial,memory:input.text,metadata:input.metadata};
   }
   send(response,{acknowledged:true});return;
  }
  send(response,{error:'Unexpected regression transport request'},500);
 })().catch(()=>{if(!response.destroyed)send(response,{error:'Regression transport handler failed'},500);});});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const address=server.address();if(!address||typeof address==='string')throw new Error('Expected a TCP test listener');
 return Object.assign(peer,{url:'http://127.0.0.1:'+address.port,
  async close(){const closed=Promise.withResolvers<void>();server.closeAllConnections();server.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;}});
}
describe('shared memory mutation journals and per-ID consistency',()=>{
 let f:IntegrationFixture,service:MemoryService,peer:TransportPeer,addId:string,addKey:string,item:Item;
 beforeEach(async()=>{
  f=await integrationFixture();addId=randomUUID();addKey=randomUUID();
  item={id:randomUUID(),memory:'initial '+randomUUID(),user_id:scope,metadata:{aos_operation_id:addId,aos_created_by:f.owner.id}};
  peer=await transportPeer(item);
  // These local-only sentinels exercise credential presence guards; no provider receives them.
  await f.store.create(mem0ProviderSecret,'regression-transport-only');await f.store.create('mem0-api-key','regression-transport-only');
  service=new MemoryService(f.db,{...f.config,mem0Url:peer.url},f.store);
 },60000);
 afterEach(async()=>{await peer?.close();await f?.close();},60000);
 async function seed(author=f.owner,state='recorded',acknowledged=false){
  item.metadata.aos_created_by=author.id;peer.item=structuredClone(item);
  const result=acknowledged?{upstream_acknowledged:{results:[{id:item.id,event:'ADD'}]}}:null;
  await f.db.sql`INSERT INTO memory_operations(id,principal_id,idempotency_key,payload_hash,kind,text,created_by,state,result) VALUES(${addId},${author.id},${addKey},${payloadHash(item)},'add',${item.memory},${author.id},${state},${f.db.sql.json(result)})`;
  await f.db.sql`INSERT INTO memory_refs(memory_id,operation_id,created_by,revision,text,upstream_metadata) VALUES(${item.id},${addId},${author.id},${revision(item)},${item.memory},${f.db.sql.json(item.metadata)})`;
 }
 const input=():MutationInput=>({memory_id:item.id,expected_revision:revision(item),text:'updated '+randomUUID(),idempotency_key:randomUUID()});
 const mutate=(kind:'update'|'delete',principal:Principal,request:MutationInput)=>kind==='update'?service.update(principal,request):service.delete(principal,{memory_id:request.memory_id,expected_revision:request.expected_revision,idempotency_key:request.idempotency_key});
 async function journal(key:string){const [row]=await f.db.sql`SELECT state,error FROM memory_operations WHERE idempotency_key=${key}`;return row;}
 async function reference(){const [row]=await f.db.sql`SELECT state,revision,text FROM memory_refs WHERE memory_id=${item.id}`;return row;}

 it('lists all scoped shared memories without a semantic search or model mutation',async()=>{
  await seed();
  const result=OwnerMemoryOverview.parse(await service.ownerOverview(f.owner));
  expect(result).toMatchObject({source:'live',state:'ready',completeness:'complete',total:1,capped:false,results:[{memory_id:item.id,text:item.memory}]});
  expect(peer.requests).toEqual([{method:'GET',path:'/memories?user_id=agent-os%3Ashared&top_k=1000&show_expired=true'},{method:'GET',path:'/memories/'+item.id}]);
  expect(peer.posts).toBe(0);expect(peer.mutations).toBe(0);
 });

 it('retains expiry records in the owner list while identifying them as expired',async()=>{
  item.expiration_date='2000-01-01';await seed();
  expect(OwnerMemoryOverview.parse(await service.ownerOverview(f.owner))).toMatchObject({source:'live',total:1,results:[{memory_id:item.id,expiration_date:'2000-01-01',expired:true}]});
  expect(peer.posts).toBe(0);expect(peer.mutations).toBe(0);
 });

 it('preserves existing agent reads when an older expiry representation cannot be classified by the owner view',async()=>{
  item.expiration_date='2000-01-01T00:00:00Z';await seed();
  expect(memory.parse(await service.fetch(f.owner,item.id))).toMatchObject({memory_id:item.id,text:item.memory});
  const result=OwnerMemoryOverview.parse(await service.ownerOverview(f.owner));
  expect(result.results).toHaveLength(1);expect(result.results[0]?.expired).toBeUndefined();expect(result.results[0]?.expiration_date).toBeUndefined();
 });

 it('reports capped, unverified, foreign and failed reads as partial, never as a complete empty collection',async()=>{
  await seed();peer.listing=[item,{...item,id:'foreign',user_id:'foreign'},{id:'malformed'},...Array.from({length:997},()=>item)];
  const result=OwnerMemoryOverview.parse(await service.ownerOverview(f.owner));
  expect(result).toMatchObject({source:'live',completeness:'partial',total:null,capped:true,excluded_count:999,results:[{memory_id:item.id}]});
  expect(JSON.stringify(result)).not.toContain('foreign');
  peer.listing=[item];peer.onGet=async(_count,response)=>{send(response,{error:'controlled failure'},503);return true;};
  expect(OwnerMemoryOverview.parse(await service.ownerOverview(f.owner))).toMatchObject({completeness:'partial',total:null,unconfirmed_count:1,results:[]});
 });

 it('uses clearly partial local records when unconfigured or unavailable, excluding deleted and uncertain memories',async()=>{
  await seed();peer.listingStatus=503;
  expect(OwnerMemoryOverview.parse(await service.ownerOverview(f.owner))).toMatchObject({source:'cached',state:'unavailable',completeness:'partial',total:null,results:[{text:item.memory}]});
  await f.store.set(mem0ProviderSecret,'');
  const before=peer.requests.length;
  expect(OwnerMemoryOverview.parse(await service.ownerOverview(f.owner))).toMatchObject({source:'cached',state:'unconfigured',total:null,results:[{text:item.memory}]});
  expect(peer.requests.length).toBe(before);
  await f.db.sql`UPDATE memory_refs SET state='uncertain' WHERE memory_id=${item.id}`;
  expect(OwnerMemoryOverview.parse(await service.ownerOverview(f.owner))).toMatchObject({source:'cached',results:[]});
  await f.db.sql`UPDATE memory_refs SET state='deleted',deleted_at=now() WHERE memory_id=${item.id}`;
  expect(OwnerMemoryOverview.parse(await service.ownerOverview(f.owner))).toMatchObject({source:'cached',results:[]});
 });

 it('denies delegated readers before any upstream access',async()=>{
  await expect(service.ownerOverview({...f.owner,kind:'oauth'})).rejects.toMatchObject({code:'forbidden'});
  await expect(service.ownerOverview({...f.owner,delegated:true})).rejects.toMatchObject({code:'forbidden'});
  expect(peer.requests).toEqual([]);
 });

 it.each(['update','delete'] as const)('fails a %s reservation when the last read fails before dispatch and permits a later mutation',async kind=>{
  await seed();const request=input();
  peer.onGet=async(count,response)=>{if(count!==2)return false;send(response,{error:'controlled read failure'},503);return true;};
  await expect(mutate(kind,f.owner,request)).rejects.toMatchObject({code:'memory_unavailable'});
  expect(await journal(request.idempotency_key)).toMatchObject({state:'failed',error:{outcome:'not_dispatched'}});
  expect(operation.parse(await mutate(kind,f.owner,request)).state).toBe('failed');
  expect(await reference()).toMatchObject({state:'active',revision:revision(item)});expect(peer.mutations).toBe(0);
  expect(operation.parse(await mutate(kind,f.owner,{...request,idempotency_key:randomUUID()})).state).toBe('recorded');
  expect(peer.mutations).toBe(1);
 });

 it.each(['update','delete'] as const)('treats a revoked principal before %s dispatch as failed, not uncertain',async kind=>{
  const agent=await seedAgent(f),permissions=['memory:update','memory:delete'];
  const sessionId=randomUUID(),memoryProfile={...profile,permissions};
  await f.db.sql`INSERT INTO agent_versions(agent_id,version,profile,profile_hash,created_by) VALUES(${agent.id},2,${f.db.sql.json(memoryProfile)},${payloadHash(memoryProfile)},${f.owner.id})`;
  await f.db.sql`UPDATE agents SET profile_version=2 WHERE id=${agent.id}`;
  await f.db.sql`INSERT INTO sessions(id,agent_id,profile_version,harness,created_by) VALUES(${sessionId},${agent.id},2,'pi',${f.owner.id})`;
  agent.sessionId=sessionId;
  const runId=await seedRun(f,agent,{state:'running'});
  await f.db.sql`UPDATE agent_access SET permissions=${permissions} WHERE agent_id=${agent.id}`;
  const principal:Principal={id:'agent:'+agent.id,kind:'agent',agentId:agent.id,runId,sessionId:agent.sessionId,leaseEpoch:1,permissions,prefixes:[]};
  await seed(principal);const request=input();
  peer.onGet=async count=>{if(count===2)await f.db.sql`UPDATE agent_access SET revoked_at=now() WHERE agent_id=${agent.id}`;return false;};
  await expect(mutate(kind,principal,request)).rejects.toMatchObject({code:'forbidden'});
  expect(await journal(request.idempotency_key)).toMatchObject({state:'failed',error:{outcome:'not_dispatched'}});
  expect(await reference()).toMatchObject({state:'active'});expect(peer.mutations).toBe(0);
  await f.db.sql`UPDATE agent_access SET revoked_at=NULL WHERE agent_id=${agent.id}`;
  expect(operation.parse(await mutate(kind,principal,{...request,idempotency_key:randomUUID()})).state).toBe('recorded');
 });

 it.each(['update','delete'] as const)('keeps an ambiguous %s transport outcome uncertain and never redispatches it',async kind=>{
  await seed();peer.dropMutation=true;const request=input();
  await expect(mutate(kind,f.owner,request)).rejects.toMatchObject({code:'memory_unavailable'});
  expect(await journal(request.idempotency_key)).toMatchObject({state:'uncertain',error:{outcome:'unknown'}});
  expect(await reference()).toMatchObject({state:'uncertain'});
  expect(operation.parse(await mutate(kind,f.owner,request)).state).toBe('uncertain');
  await expect(mutate(kind,f.owner,{...request,idempotency_key:randomUUID()})).rejects.toMatchObject({code:'revision_conflict'});
  expect(peer.mutations).toBe(1);
 });

 it('orders operation locks before ID locks when an ADD recovery races a conflicting same-key mutation',async()=>{
  await seed(f.owner,'uncertain',true);
  const connection=await f.db.sql.reserve(),key='memory:id:'+item.id;
  await connection`SELECT pg_advisory_lock(hashtextextended(${key},431008))`;
  let updating:Promise<unknown>|undefined,recovering:Promise<unknown>|undefined;
  try{
   updating=service.update(f.owner,{...input(),idempotency_key:addKey}).catch(error=>error);
   await expect.poll(async()=>{
    const [waiting]=await f.db.sql`SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`;
    return waiting?.count;
   },{timeout:5000}).toBe(1);
   recovering=service.operation(f.owner,addId);
   await expect.poll(async()=>{
    const [waiting]=await f.db.sql`SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`;
    return waiting?.count;
   },{timeout:5000}).toBe(2);
  }finally{
   await connection`SELECT pg_advisory_unlock(hashtextextended(${key},431008))`;connection.release();
   await Promise.allSettled([...(updating?[updating]:[]),...(recovering?[recovering]:[])]);
  }
  expect(await updating!).toMatchObject({code:'idempotency_conflict'});
  expect(operation.parse(await recovering!).state).toBe('recorded');
  expect(await reference()).toMatchObject({state:'active',revision:revision(item)});
  expect(peer.mutations).toBe(0);
 },15000);

 it.each(['fresh','acknowledged','listed'] as const)('serializes %s ADD reconciliation with an update so a stale ADD read cannot hide the new reference',async mode=>{
  if(mode!=='fresh')await seed(f.owner,'uncertain',mode==='acknowledged');
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  peer.onGet=async(count,response,snapshot)=>{if(count!==1)return false;entered.resolve();await release.promise;send(response,snapshot);return true;};
  const recovering=mode==='fresh'?service.add(f.owner,{text:item.memory,idempotency_key:randomUUID()}):service.operation(f.owner,addId);
  let updating:Promise<unknown>|undefined,settled=false;
  try{
   await entered.promise;
   // A fresh ADD's server-derived operation ID is learned only from the actual request.
   item=structuredClone(peer.item!);
   updating=service.update(f.owner,input());void updating.then(()=>{settled=true;},()=>{settled=true;});
   // Observe either the old implementation finishing the competing writer or the corrected
   // implementation waiting on its per-ID advisory lock; do not rely on a scheduling sleep.
   await expect.poll(async()=>{
    const [waiting]=await f.db.sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory') AS present`;
    return settled||Boolean(waiting?.present);
   },{timeout:5000}).toBe(true);
  }finally{release.resolve();await Promise.allSettled([recovering,...(updating?[updating]:[])]);}
  expect(operation.parse(await recovering).state).toBe(mode==='listed'?'uncertain':'recorded');
  expect(operation.parse(await updating!).state).toBe('recorded');
  const fetched=memory.parse(await service.fetch(f.owner,item.id));
  expect(fetched.text).not.toBe(item.memory);expect(fetched.revision).not.toBe(revision(item));
  expect(await reference()).toMatchObject({state:'active',revision:fetched.revision,text:fetched.text});
  expect(peer.posts).toBe(mode==='fresh'?1:0);expect(peer.mutations).toBe(1);
 });
});
