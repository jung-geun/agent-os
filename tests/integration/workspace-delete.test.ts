import Fastify from 'fastify';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {hashPassword} from 'better-auth/crypto';
import {AgentProfile,AppError,type Principal} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import {appendEvent} from '@agent-os/db';
import {NamedVolumeStore,workVolumeName,libraryVolumeName} from '@agent-os/runtime';
import * as volumeIO from '../../packages/runtime/src/volumes.ts';
import {registerAgentRoutes,type AgentService} from '../../apps/control/src/agents.ts';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {OperatorService,registerOperatorRoutes} from '../../apps/control/src/operator.ts';
import {integrationFixture,seedAgent,seedRun,digest,profile,type IntegrationFixture,type AgentFixture} from './fixtures.ts';
import {agentServices} from './services.ts';
import {VzSandboxService} from '../../apps/control/src/vz-sandbox-service.ts';
import {lockAgent,lockScheduler} from '../../apps/control/src/scheduler.ts';

// Real database, service, owner authentication and routes; controlled physical runtime/volume
// transports model durable removal and interruption without touching Docker or production bytes.
describe('isolated work-environment deletion',()=>{
 let f:IntegrationFixture;
 let closeApp:(()=>Promise<void>)|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{try{await closeApp?.();}finally{closeApp=undefined;vi.restoreAllMocks();await f?.close();}},60000);
 async function setup(){
  const agents=await agentServices(f),present=new Set<string>(),removed:string[]=[],effects:string[]=[];
  const volumes=new NamedVolumeStore(profile.imageDigest);agents.dependencies.volumes=volumes;
  const owned=vi.spyOn(volumes,'assertOwned').mockImplementation(async(id,kind,name)=>{
   effects.push('owned:'+name);
   if(name!==(kind==='work'?workVolumeName(id):libraryVolumeName(id))||!present.has(name))throw new AppError('runtime_identity_mismatch','Synthetic volume ownership is not proven',409);
  });
  const docker=vi.spyOn(volumeIO,'dockerCommand').mockImplementation(async args=>{
   effects.push(args.join(' '));
   if(args[0]!=='volume')throw new Error('Unexpected external Docker operation');
   if(args[1]==='ls'){const filter=args[args.indexOf('--filter')+1]!;const name=filter.slice('name=^'.length,-1);return present.has(name)?name+'\n':'';}
   if(args[1]==='rm'){const name=args[2]!;if(!present.delete(name))throw new Error('Synthetic volume already absent');removed.push(name);return name+'\n';}
   throw new Error('Unexpected volume operation');
  });
  const runtimeRemoved=new Set<string>();
  const remove=vi.spyOn(agents.dependencies.runtime,'remove').mockImplementation(async ref=>{effects.push('sandbox-remove:'+ref.id);runtimeRemoved.add(ref.id);});
  const inspect=vi.spyOn(agents.dependencies.runtime,'inspect').mockImplementation(async ref=>({ref,state:runtimeRemoved.has(ref.id)?'deleted':'stopped'}));
  const stop=vi.spyOn(agents.dependencies.runtime,'stop').mockRejectedValue(new Error('Deletion must not implicitly stop or cancel work'));
  return {agents,present,removed,effects,owned,docker,remove,inspect,stop,async seed(){
   const agent=await seedAgent(f);const work=workVolumeName(agent.id),library=libraryVolumeName(agent.id);
   await f.db.sql`UPDATE workspaces SET library_volume_name=${library} WHERE id=${agent.workspaceId}`;
   await f.db.sql`UPDATE sandboxes SET upstream_id=${randomUUID()},desired_state='stopped',observed_state='stopped' WHERE id=${agent.sandboxId}`;
   present.add(work);present.add(library);return agent;
  }};
 }
 async function archived(agent:AgentFixture){await f.db.tx(async sql=>{
  await sql`UPDATE agents SET lifecycle='archived' WHERE id=${agent.id}`;
  await sql`UPDATE sandboxes SET desired_state='deleted',observed_state='deleted' WHERE id=${agent.sandboxId}`;
  await sql`UPDATE sessions SET state='closed',closed_at=now() WHERE agent_id=${agent.id}`;
 });}
 async function routes(c:{agents:AgentService}){
  const app=Fastify();closeApp=()=>app.close();
  const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  await registerOperatorRoutes(app,{operator:new OperatorService(f.db),store:f.store});
  registerAgentRoutes(app,{agents:c.agents,auth});await app.ready();return {app,auth,principals};
 }
 async function ownerSession(auth:AuthService){
  const password='Synthetic-workspace-owner-'+randomUUID();
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)})`;
  const headers={host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'};
  const login=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers,body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));expect(login.status).toBe(200);
  const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
  const session=await auth.handler(new Request(f.config.origin+'/api/owner/session',{headers:{...headers,cookie}}));expect(session.status).toBe(200);
  const {csrfToken}=await session.json() as {csrfToken:string};return {...headers,cookie,'x-agent-os-csrf':csrfToken};
 }
 it('filters retained/deleted/all before UUID pagination and includes deleting workspaces by default',async()=>{
  const c=await setup(),seeded=await Promise.all(Array.from({length:5},()=>c.seed())),ordered=seeded.sort((a,b)=>a.id.localeCompare(b.id));
  for(const index of [0,2])await f.db.sql`UPDATE workspaces SET state='deleted',deleted_at=now() WHERE id=${ordered[index]!.workspaceId}`;
  await f.db.sql`UPDATE workspaces SET state='deleting' WHERE id=${ordered[3]!.workspaceId}`;
  const first=await c.agents.list(f.owner,{limit:1});expect(first.items.map(row=>row.id)).toEqual([ordered[1]!.id]);expect(first.nextCursor).toBe(ordered[1]!.id);
  const next=await c.agents.list(f.owner,{limit:1,cursor:first.nextCursor});expect(next.items.map(row=>row.id)).toEqual([ordered[3]!.id]);expect(next.items[0]).toMatchObject({workspace_state:'deleting',sandbox_state:'stopped'});
  const last=await c.agents.list(f.owner,{limit:1,cursor:next.nextCursor});expect(last.items.map(row=>row.id)).toEqual([ordered[4]!.id]);expect(last.nextCursor).toBeNull();
  const deleted=await c.agents.list(f.owner,{workspaceState:'deleted',limit:1});expect(deleted.items.map(row=>row.id)).toEqual([ordered[0]!.id]);
  expect((await c.agents.list(f.owner,{workspaceState:'deleted',limit:1,cursor:deleted.nextCursor})).items.map(row=>row.id)).toEqual([ordered[2]!.id]);
  expect((await c.agents.list(f.owner,{workspaceState:'all'})).items.map(row=>row.id)).toEqual(ordered.map(row=>row.id));expect(c.effects).toEqual([]);
 });
 it('drains the exact Pi VM actor even for an already archived workspace and preserves bytes when draining fails',async()=>{
  const c=await setup(),agent=await c.seed();await archived(agent);
  const vz=new VzSandboxService(join(f.root,'vz-removal-fixture'),undefined,f.db.sql);c.agents.dependencies.vz=vz;await vz.initialize();
  try{
   const revoke=vi.spyOn(vz,'revokeActor').mockRejectedValueOnce(new Error('Synthetic VM effects remain undrained'));
   await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toThrow('Synthetic VM effects remain undrained');
   expect(c.removed).toEqual([]);expect(c.present.size).toBe(2);
   await c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id});
   expect(revoke).toHaveBeenLastCalledWith({kind:'subagent',id:agent.id});expect(c.present.size).toBe(0);
   const calls=revoke.mock.calls.length;await c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id});
   expect(revoke).toHaveBeenCalledTimes(calls+1);
  }finally{await vz.close();}
 });
 it('retries explicit archive VM drains during recovery without holding scheduler or actor locks',async()=>{
  const c=await setup(),agent=await c.seed(),key='vm-actor-removal:'+agent.id;
  const vz=new VzSandboxService(join(f.root,'vz-archive-fixture'),undefined,f.db.sql);c.agents.dependencies.vz=vz;await vz.initialize();
  try{
   const revoke=vi.spyOn(vz,'revokeActor').mockImplementationOnce(async()=>{
    await f.db.tx(async sql=>{await lockScheduler(sql);await lockAgent(sql,agent.id);});
    throw new Error('Synthetic archive VM drain failure');
   });
   await expect(c.agents.action(f.owner,agent.id,{action:'archive'})).rejects.toThrow('Synthetic archive VM drain failure');
   expect(c.remove).not.toHaveBeenCalled();
   expect((await f.db.sql`SELECT key FROM settings WHERE key=${key}`)).toHaveLength(1);
   await c.agents.reconcile();
   expect(revoke).toHaveBeenLastCalledWith({kind:'subagent',id:agent.id});expect(revoke).toHaveBeenCalledTimes(2);
   expect((await f.db.sql`SELECT key FROM settings WHERE key=${key}`)).toEqual([]);
   expect((await f.db.sql`SELECT lifecycle FROM agents WHERE id=${agent.id}`)[0]?.lifecycle).toBe('archived');
  }finally{await vz.close();}
 });
 it('archives an idle environment, removes owned volumes and preserves direct history and stored artifact bytes',async()=>{
  const c=await setup(),agent=await c.seed(),runId=await seedRun(f,agent),artifactId=randomUUID(),bytes=Buffer.from('stored history survives deletion');
  await f.db.sql`UPDATE runs SET state='succeeded',completed_at=now(),result=${f.db.sql.json({answer:'retained answer'})} WHERE id=${runId}`;
  const event=await appendEvent(f.db.sql,{agentId:agent.id,sessionId:agent.sessionId,runId,type:'test.history',payload:{marker:'retained event'}});
  await f.db.sql`INSERT INTO messages(run_id,agent_id,session_id,event_seq,role,content) VALUES(${runId},${agent.id},${agent.sessionId},${event},'assistant',${f.db.sql.json({text:'retained answer'})})`;
  await mkdir(c.agents.artifacts.directory,{recursive:true});const artifactPath=join(c.agents.artifacts.directory,artifactId);await writeFile(artifactPath,bytes);
  await f.db.sql`INSERT INTO artifacts(id,run_id,agent_id,session_id,event_seq,opaque_runner_id,sha256,media_type,size_bytes,storage_path,state,stored_at) VALUES(${artifactId},${runId},${agent.id},${agent.sessionId},${event},${randomUUID()},${digest(bytes)},'text/plain',${bytes.length},${artifactPath},'stored',now())`;
  await f.db.sql`INSERT INTO settings(key,value) VALUES('central-credential-fixture',${f.db.sql.json({reference:'must-remain'})})`;
  expect(await c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).toEqual({state:'deleted'});
  expect(c.present.size).toBe(0);expect(c.remove).toHaveBeenCalledTimes(1);expect(c.stop).not.toHaveBeenCalled();expect(c.effects[0]).toMatch(/^sandbox-remove:/);
  expect(await c.agents.detail(f.owner,agent.id)).toMatchObject({id:agent.id,lifecycle:'archived',workspace_state:'deleted',sandbox_state:'deleted',sessions:[expect.objectContaining({id:agent.sessionId,state:'closed'})]});
  expect(await c.agents.getRun(f.owner,runId)).toMatchObject({id:runId,state:'succeeded'});expect(await c.agents.authorizeSession(f.db.sql,f.owner,agent.sessionId,'agent:status')).toMatchObject({id:agent.sessionId,state:'closed'});
  expect((await f.db.sql`SELECT content FROM messages WHERE run_id=${runId}`)[0]!.content).toEqual({text:'retained answer'});
  expect((await f.db.sql`SELECT payload FROM events WHERE seq=${event}`)[0]!.payload).toEqual({marker:'retained event'});
  const stored=await c.agents.artifacts.open(f.owner,artifactId);try{expect(await stored.file.readFile()).toEqual(bytes);}finally{await stored.file.close();}expect(await readFile(artifactPath)).toEqual(bytes);
  expect((await f.db.sql`SELECT value FROM settings WHERE key='central-credential-fixture'`)[0]!.value).toEqual({reference:'must-remain'});expect((await f.db.sql`SELECT user_id FROM owner_settings WHERE singleton`)[0]!.user_id).toBe(f.ownerId);
  expect((await c.agents.list(f.owner)).items).toHaveLength(0);expect((await c.agents.list(f.owner,{workspaceState:'deleted'})).items[0]!.id).toBe(agent.id);
  expect(await c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).toEqual({state:'deleted'});expect(c.remove).toHaveBeenCalledTimes(1);expect(c.removed).toHaveLength(2);
  expect(await f.db.sql`SELECT seq FROM events WHERE agent_id=${agent.id} AND type='agent.workspace_deleted'`).toHaveLength(1);
 });
 it.each(['claude','codex'] as const)('deletes an archived legacy %s workspace without reviving or re-removing its sandbox',async harness=>{
  const c=await setup(),agent=await c.seed(),historical=AgentProfile.parse({...profile,harness,provider:harness==='claude'?'anthropic':'openai',authMode:'subscription',model:null});
  await f.db.tx(async sql=>{
   await sql`INSERT INTO agent_versions(agent_id,version,profile,profile_hash,created_by) VALUES(${agent.id},2,${sql.json(historical)},${payloadHash(historical)},${f.owner.id})`;
   await sql`UPDATE agents SET harness=${harness},profile_version=2 WHERE id=${agent.id}`;
  });await archived(agent);
  expect(await c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).toEqual({state:'deleted'});expect(c.present.size).toBe(0);expect(c.remove).not.toHaveBeenCalled();expect(c.inspect).not.toHaveBeenCalled();expect(c.stop).not.toHaveBeenCalled();
  expect(await c.agents.detail(f.owner,agent.id)).toMatchObject({harness,workspace_state:'deleted',sandbox_state:'deleted',profile:historical});
 });
 it.each(['queued','running'] as const)('refuses %s work and bad confirmations before lifecycle or volume effects',async state=>{
  const c=await setup(),agent=await c.seed(),runId=await seedRun(f,agent,{state});
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:randomUUID()})).rejects.toMatchObject({code:'invalid_input'});
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'revision_conflict'});
  for(const kind of ['agent','oauth'] as const)await expect(c.agents.deleteWorkspace({id:kind+':'+randomUUID(),kind,permissions:['*'],prefixes:[]} as Principal,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'forbidden'});
  expect(c.effects).toEqual([]);expect(c.inspect).not.toHaveBeenCalled();expect(c.stop).not.toHaveBeenCalled();expect((await f.db.sql`SELECT state FROM workspaces WHERE id=${agent.workspaceId}`)[0]!.state).toBe('retained');expect((await f.db.sql`SELECT state FROM runs WHERE id=${runId}`)[0]!.state).toBe(state);
 });
 it('refuses native-auth custody and unresolved sandbox ownership without deleting volumes',async()=>{
  const c=await setup(),agent=await c.seed();await f.db.sql`INSERT INTO settings(key,value) VALUES(${'native-auth:'+agent.id},${f.db.sql.json({busy:true})})`;
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'native_auth_busy'});expect(c.effects).toEqual([]);
  await f.db.sql`DELETE FROM settings WHERE key=${'native-auth:'+agent.id}`;await f.db.sql`UPDATE sandboxes SET observed_state='reconciling' WHERE id=${agent.sandboxId}`;
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'operation_uncertain'});expect(c.effects).toEqual([]);expect(c.present.size).toBe(2);
 });
 it('retains workspace bytes and the ownership fence when physical sandbox deletion cannot be confirmed',async()=>{
  const c=await setup(),agent=await c.seed();c.inspect.mockImplementation(async ref=>({ref,state:'stopped'}));
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'operation_uncertain'});
  expect(c.present.size).toBe(2);expect(c.owned).not.toHaveBeenCalled();expect((await c.agents.detail(f.owner,agent.id)).sandbox_state).toBe('reconciling');
  expect(await f.db.sql`SELECT seq FROM events WHERE agent_id=${agent.id} AND type='agent.workspace_deleted'`).toHaveLength(0);
 });
 it('resumes the durable volume journal after an interrupted remove and emits the completion event once',async()=>{
  const c=await setup(),agent=await c.seed();await archived(agent);
  c.docker.mockImplementationOnce(async args=>{expect(args[1]).toBe('ls');return workVolumeName(agent.id)+'\n';}).mockImplementationOnce(async args=>{expect(args).toEqual(['volume','rm',workVolumeName(agent.id)]);c.present.delete(workVolumeName(agent.id));throw new AppError('runtime_unavailable','Synthetic lost remove response',503);});
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'runtime_unavailable'});
  expect((await c.agents.detail(f.owner,agent.id)).workspace_state).toBe('deleting');expect((await c.agents.list(f.owner)).items.map(row=>row.id)).toEqual([agent.id]);
  expect((await f.db.sql`SELECT value FROM settings WHERE key=${'workspace-delete:'+agent.workspaceId+':work'}`)[0]!.value).toMatchObject({name:workVolumeName(agent.id),state:'authorized'});
  expect(await c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).toEqual({state:'deleted'});expect(c.present.size).toBe(0);expect(c.remove).not.toHaveBeenCalled();
  await Promise.all([c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id}),c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})]);
  expect(await f.db.sql`SELECT seq FROM events WHERE agent_id=${agent.id} AND type='agent.workspace_deleted'`).toHaveLength(1);
 });
 it('does not accept a foreign volume identity or mismatched completed deletion journal',async()=>{
  const c=await setup(),agent=await c.seed();await archived(agent);const library=libraryVolumeName(agent.id);
  await f.db.sql`INSERT INTO settings(key,value) VALUES(${'workspace-delete:'+agent.workspaceId+':work'},${f.db.sql.json({name:library,state:'deleted',owner:f.owner.id})})`;
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'runtime_identity_mismatch'});expect(c.removed).toEqual([]);expect(c.present.size).toBe(2);
  await f.db.sql`DELETE FROM settings WHERE key=${'workspace-delete:'+agent.workspaceId+':work'}`;c.owned.mockRejectedValueOnce(new AppError('runtime_identity_mismatch','Synthetic foreign labels',409));
  await expect(c.agents.deleteWorkspace(f.owner,agent.id,{confirmAgentId:agent.id})).rejects.toMatchObject({code:'runtime_identity_mismatch'});expect(c.removed).toEqual([]);expect(await f.db.sql`SELECT seq FROM events WHERE agent_id=${agent.id} AND type='agent.workspace_deleted'`).toHaveLength(0);
 });
 it('admits only owner+CSRF cleanup during maintenance and leaves create/start/send paused',async()=>{
  const c=await setup(),agent=await c.seed();await archived(agent);const route=await routes(c),headers=await ownerSession(route.auth),url='/api/agents/'+agent.id+'/workspace/delete',payload={confirmAgentId:agent.id};
  expect((await route.app.inject({method:'POST',url,headers:{host:headers.host,origin:headers.origin},payload})).statusCode).toBe(401);
  const {['x-agent-os-csrf']:csrf,...withoutCsrf}=headers;expect(csrf).toBeTruthy();
  for(const invalid of [withoutCsrf,{...headers,'x-agent-os-csrf':'wrong'},{...headers,origin:'https://foreign.invalid'}])expect((await route.app.inject({method:'POST',url,headers:invalid,payload})).statusCode).toBe(403);
  const credential=await route.principals.mint({actor:{kind:'subagent',id:agent.id},purpose:'tools'});
  expect((await route.app.inject({method:'POST',url,headers:{...headers,authorization:'Bearer '+credential.token},payload})).statusCode).toBe(403);
  expect((await route.app.inject({method:'POST',url,headers,payload:{confirmAgentId:randomUUID()}})).statusCode).toBe(422);expect(c.effects).toEqual([]);
  for(const blocked of ['/api/agents/'+agent.id+'/actions','/api/agents/'+agent.id+'/sessions','/api/sessions/'+agent.sessionId+'/runs'])expect((await route.app.inject({method:'POST',url:blocked,headers,payload:{action:'start',prompt:'not admitted'}})).statusCode).toBe(503);
  const deleted=await route.app.inject({method:'POST',url:url+'?cleanup=1',headers,payload});expect(deleted.statusCode).toBe(200);expect(deleted.json()).toEqual({state:'deleted'});expect(c.present.size).toBe(0);expect(c.remove).not.toHaveBeenCalled();
  expect((await route.app.inject({url:'/api/agents/'+agent.id,headers})).json()).toMatchObject({workspace_state:'deleted',sandbox_state:'deleted'});
 });
});
