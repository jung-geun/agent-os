import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {test} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ExternalAgentService} from '../../apps/control/src/external-agents.ts';
import {createStandaloneControlConnection,readStandaloneControlToken,revokeStandaloneControl,standaloneControlDescriptor,StandaloneControlService,registerStandaloneControlRoutes,standaloneControlPath} from '../../apps/control/src/standalone-control.ts';

const owner:Principal={id:'synthetic-revocation-owner',kind:'owner',permissions:['*'],prefixes:[]};
const input={name:'Synthetic registered source',type:'hermes' as const,endpoint:'http://127.0.0.1:54321',token:'synthetic-outbound-token-no-provider-call'};
async function fixture(){
 const directory=await realpath(await mkdtemp(join(tmpdir(),'agentos-ontology-revoke-'))),store=new PrivateStore(directory);
 return {store,async close(){await rm(directory,{recursive:true,force:true});}};
}
const cleanupPending={code:'source_cleanup_pending',status:503,retryable:false,details:{authorityCommitted:true,cleanupPending:true}};

test('standalone removal drains VM and rejects the old HTTP bearer before ontology cleanup can fail',async()=>{
 const f=await fixture(),app=Fastify();
 try{
  const connection=await createStandaloneControlConnection(f.store,{label:'Synthetic standalone source',vm:true}),token=await readStandaloneControlToken(f.store,connection.id),order:string[]=[];
  const control=new StandaloneControlService(f.store,undefined as never,undefined as never,{
   revokeVmActor:async actor=>{assert.deepEqual(actor,{kind:'main',id:'external:'+connection.id});order.push('vm-drained');},
   afterAuthorityRevoke:async id=>{assert.equal(id,connection.id);order.push('ontology-cleanup');await assert.rejects(control.authorize('Bearer '+token),{status:401});await assert.rejects(standaloneControlDescriptor(f.store,id),{code:'not_found'});throw new Error('Injected ontology database failure');}
  });
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  registerStandaloneControlRoutes(app,{control,controlPort:54321});
  await assert.rejects(control.remove(connection.id,{confirm:connection.label}),cleanupPending);
  assert.deepEqual(order,['vm-drained','ontology-cleanup']);
  const response=await app.inject({method:'POST',url:standaloneControlPath,headers:{host:'127.0.0.1:54321',authorization:'Bearer '+token},payload:{tool:'agent_os_connection',input:{action:'heartbeat'}}});
  assert.equal(response.statusCode,401);
  assert.deepEqual(JSON.parse((await f.store.get('standalone-control.json'))!),[]);
 }finally{await app.close();await f.close();}
});

test('inert standalone removal records fail the live ontology descriptor closed',async()=>{
 const f=await fixture();
 try{
  const connection=await createStandaloneControlConnection(f.store,{label:'Synthetic inert source'}),token=await readStandaloneControlToken(f.store,connection.id);
  assert.equal((await standaloneControlDescriptor(f.store,connection.id)).enabled,true);
  await unlink(connection.tokenFile);await mkdir(connection.tokenFile);
  await assert.rejects(revokeStandaloneControl(f.store,connection.id,async()=>{}));
  assert.deepEqual(await standaloneControlDescriptor(f.store,connection.id),{incarnation:connection.id+':'+connection.createdAt,enabled:false});
  const control=new StandaloneControlService(f.store,undefined as never,undefined as never);
  await assert.rejects(control.authorize('Bearer '+token),{status:401});
 }finally{await f.close();}
});

for(const action of ['save','disconnect','remove','move','unregister'] as const){
 test('external '+action+' commits authority before failed ontology cleanup without rollback',async()=>{
  const f=await fixture();let service=new ExternalAgentService(f.store,{},f.store.dir);
  try{
   const registered=action==='unregister'?await service.register(owner,input,'hermes'):await service.save(owner,input);
   await service.close();
   const seeded=JSON.parse((await f.store.get('external-agents.json'))!) as Array<{id:string;enabled:boolean}>;
   seeded[0]!.enabled=true;await f.store.set('external-agents.json',JSON.stringify(seeded));
   const connection=await createStandaloneControlConnection(f.store,{id:registered.id,label:input.name,vm:true}),token=await readStandaloneControlToken(f.store,connection.id),control=new StandaloneControlService(f.store,undefined as never,undefined as never);
   const order:string[]=[];let committed:Array<{id:string;enabled:boolean;endpoint:string}>|undefined,descriptor:unknown;
   service=new ExternalAgentService(f.store,{
    revokeControl:async id=>{await revokeStandaloneControl(f.store,id,async actor=>{assert.equal(actor.id,'external:'+id);order.push('vm-drained');});order.push('bearer-revoked');},
    invalidateEvidence:async id=>{
     committed=JSON.parse((await f.store.get('external-agents.json'))!);
     descriptor=await service.ontologyReader().describe(id).catch((error:unknown)=>({code:error instanceof AppError?error.code:'unknown'}));
     order.push('ontology-cleanup');throw new Error('Injected ontology cleanup failure');
    }
   },f.store.dir);
   assert.equal((await service.ontologyReader().describe(registered.id)).enabled,true);
   const mutation=action==='save'?service.save(owner,{...input,name:'Synthetic changed name'},registered.id):action==='move'?service.save(owner,{...input,endpoint:'https://example.invalid'},registered.id):action==='unregister'?service.unregister(owner,registered.id):service.disconnect(owner,registered.id,action==='remove',input.name);
   await assert.rejects(mutation,cleanupPending);
   const removed=action==='remove'||action==='unregister',physicallyRevoked=removed||action==='move';
   assert.equal(committed!.length,removed?0:1);
   assert.deepEqual(descriptor,removed?{code:'not_found'}:await service.ontologyReader().describe(registered.id));
   if(!removed){assert.equal(committed![0]!.enabled,false);assert.equal((await service.get(owner,registered.id)).enabled,false);}
   assert.deepEqual(order,physicallyRevoked?['vm-drained','bearer-revoked','ontology-cleanup']:['ontology-cleanup']);
   if(physicallyRevoked)await assert.rejects(control.authorize('Bearer '+token),{status:401});
   else assert.equal((await control.authorize('Bearer '+token)).id,registered.id);
   // A fresh reader sees the same durable disabled/removed authority, not only a patched cache.
   const restored=new ExternalAgentService(f.store,{},f.store.dir);
   try{if(removed)await assert.rejects(restored.ontologyReader().describe(registered.id),{code:'not_found'});else assert.equal((await restored.ontologyReader().describe(registered.id)).enabled,false);}finally{await restored.close();}
  }finally{await service.close();await f.close();}
 });
}

test('native VM drain failure still preserves external registration and bearer before cleanup',async()=>{
 const f=await fixture();let service=new ExternalAgentService(f.store,{},f.store.dir);
 try{
  const registered=await service.save(owner,input);await service.close();
  const connection=await createStandaloneControlConnection(f.store,{id:registered.id,label:input.name,vm:true}),token=await readStandaloneControlToken(f.store,connection.id);let cleanupCalled=false;
  service=new ExternalAgentService(f.store,{revokeControl:id=>revokeStandaloneControl(f.store,id,async()=>{throw new AppError('operation_uncertain','Injected native VM drain failure',503);}),invalidateEvidence:async()=>{cleanupCalled=true;}},f.store.dir);
  await assert.rejects(service.disconnect(owner,registered.id,true,input.name),{code:'operation_uncertain'});
  assert.equal((await service.get(owner,registered.id)).id,registered.id);assert.equal(cleanupCalled,false);
  assert.equal((await new StandaloneControlService(f.store,undefined as never,undefined as never).authorize('Bearer '+token)).id,registered.id);
 }finally{await service.close();await f.close();}
});

