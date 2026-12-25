import {randomBytes, randomUUID, createHash} from 'node:crypto';
import {mkdtemp, mkdir, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {Database} from '@agent-os/db';
import {z} from 'zod';
import {AppError,AgentProfile,type Principal} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import {initializeConfig,loadConfig,PrivateStore,type AppConfig} from '../../apps/control/src/config.ts';
import {computeCapacityBytes,MiB} from '../../apps/control/src/compute-budget.ts';

export const digest = (raw:string|Buffer) => createHash('sha256').update(raw).digest('hex');
export const profile = AgentProfile.parse({
 harness:'pi', provider:'regression-provider', model:'regression-model', systemPrompt:'Regression fixture',
 imageDigest:'sha256:'+'a'.repeat(64), permissions:['agent:send','agent:status','agent:wait','agent:cancel','agent:close'],
});

/** Never migrate/reset the configured database: every suite owns a fresh temporary SQLite file. */
export interface IntegrationFixture {
 db:Database; config:AppConfig; store:PrivateStore; owner:Principal;
 ownerId:string; loginId:string; root:string; close():Promise<void>;
}
export interface AgentFixture {id:string;workspaceId:string;sandboxId:string;sessionId:string}
export async function integrationFixture(options:{ownerConfigured?:boolean}={}):Promise<IntegrationFixture> {
 let db:Database|undefined;
 let directory:string|undefined;
 try {
  directory = await realpath(await mkdtemp(join(tmpdir(),'agent-os-regression-')));
  let base:AppConfig;
  if(process.env.AGENT_OS_TEST_HOME){
   try {base=await loadConfig(resolve(process.env.AGENT_OS_TEST_HOME));}
   catch(error){
    if(error instanceof AppError&&error.code==='setup_required')throw new Error('AGENT_OS_TEST_HOME must point to an initialized disposable AgentOS test home; omit it to use the fixture-isolated temporary home.',{cause:error});
    throw error;
   }
  }else{
   const baseHome=join(directory,'base-home'),baseVault=join(directory,'base-vault');
   await mkdir(baseVault,{recursive:true,mode:0o700});
   base=await initializeConfig(baseVault,baseHome);
  }
  const home = join(directory,'home'), vault = join(directory,'vault'), privateDir = join(home,'private');
  await mkdir(vault,{recursive:true});await mkdir(privateDir,{recursive:true,mode:0o700});
  const databasePath = join(privateDir,'agent-os.db');
  db = new Database(databasePath);
  await db.migrate();
  const config:AppConfig = {...base,home,privateDir,vault,databasePath,
   authSecret:randomBytes(32).toString('hex'),hostSocket:join(privateDir,'bridge.sock'),gatewayUrl:'https://127.0.0.1:1'};
  const store = new PrivateStore(config.privateDir); await store.initialize();
  const ownerId = randomUUID(), loginId = randomUUID();
  if(options.ownerConfigured!==false)await db.tx(async sql => {
   await sql`INSERT INTO auth_user(id,name,email) VALUES(${ownerId},'Regression owner',${ownerId+'@example.invalid'})`;
   await sql`INSERT INTO auth_session(id,expires_at,token,user_id) VALUES(${loginId},now()+interval '1 day',${randomUUID()},${ownerId})`;
   await sql`UPDATE owner_settings SET user_id=${ownerId} WHERE singleton`;
  });
  await seedComputeCapacity(db);
  const owner:Principal = {id:'owner:'+ownerId,kind:'owner',permissions:['*'],prefixes:[]};
  const database = db;
  const root = directory;
  return {db:database,config,store,owner,ownerId,loginId,root,
   async close() {
    // Only this fixture's own temporary directory (and the database file inside it) is removed.
    try { await database.close(); }
    finally { await rm(root,{recursive:true,force:true}); }
   },
  };
 } catch (error) {
  try {await db?.close();}
  finally {if(directory)await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});} // a background job outlives its service and may still write its record
  throw error;
 }
}
/** Explicit sampled fixture boundary; never starts a Docker sampler or relaxes production TTL checks. */
export async function seedComputeCapacity(db:Database,overrides:{sampledAt?:number;dockerMemTotal?:number;unmanagedRss?:number;hostPressure?:boolean;hostMemory?:{level:1|2|4;availableBytes:number|null}|null}={}){
 const metric={sampledAt:Date.now(),dockerMemTotal:16*1024*MiB,unmanagedRss:512*MiB,hostPressure:false,hostMemory:null,...overrides};
 await db.sql`INSERT INTO settings(key,value) VALUES('compute-capacity',${db.sql.json({...metric,capacityBytes:computeCapacityBytes(metric.dockerMemTotal,metric.unmanagedRss)})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=settings.revision+1`;
}
/** Complete relational fixture, including deferred profile/workspace/sandbox identities. */
export async function seedAgent(f:IntegrationFixture,options:{profile?:z.input<typeof AgentProfile>}={}):Promise<AgentFixture> {
 const id=randomUUID(), workspaceId=randomUUID(), sandboxId=randomUUID(), sessionId=randomUUID(),selected=AgentProfile.parse(options.profile??profile);
 await f.db.tx(async sql => {
  await sql`INSERT INTO agents(id,name,harness,profile_version,workspace_id,sandbox_id,created_by) VALUES(${id},${'regression-'+id},'pi',1,${workspaceId},${sandboxId},${f.owner.id})`;
  await sql`INSERT INTO workspaces(id,agent_id,volume_name,library_volume_name) VALUES(${workspaceId},${id},${'agent-os-'+id},${'agent-os-'+randomUUID()})`;
  await sql`INSERT INTO agent_versions(agent_id,version,profile,profile_hash,created_by) VALUES(${id},1,${sql.json(z.json().parse(selected))},${payloadHash(selected)},${f.owner.id})`;
  await sql`INSERT INTO sandboxes(id,agent_id,workspace_id,name,image_digest,policy_version) VALUES(${sandboxId},${id},${workspaceId},${'regression-'+sandboxId},${selected.imageDigest},1)`;
  await sql`INSERT INTO sessions(id,agent_id,profile_version,harness,created_by) VALUES(${sessionId},${id},1,'pi',${f.owner.id})`;
  await sql`INSERT INTO agent_access(agent_id,principal_id,permissions,created_by) VALUES(${id},${'agent:'+id},${selected.permissions},${f.owner.id})`;
 });
 return {id,workspaceId,sandboxId,sessionId};
}
export async function seedRun(f:IntegrationFixture,agent:AgentFixture,options:{state?:'queued'|'running';parentId?:string;rootId?:string;sessionId?:string;limits?:AgentProfile['limits'];prompt?:string}={}) {
 const id=randomUUID(), key=randomUUID(), state=options.state??'queued',prompt=options.prompt??key;
 await f.db.tx(async sql => {
  await sql`INSERT INTO runs(id,session_id,agent_id,parent_run_id,root_run_id,principal_id,idempotency_key,payload_hash,input,state,limits,started_at) VALUES(${id},${options.sessionId??agent.sessionId},${agent.id},${options.parentId??null},${options.rootId??options.parentId??id},${f.owner.id},${key},${payloadHash({id,prompt})},${sql.json({prompt})},${state},${sql.json(z.json().parse(options.limits??profile.limits))},${state==='running'?new Date().toISOString():null})`;
  if(state==='running')await sql`UPDATE agents SET active_run_id=${id},lease_epoch=1 WHERE id=${agent.id}`;
 });
 return id;
}
export async function grant(f:IntegrationFixture,prefixes:string[],clientId=randomUUID()) {
 const id=randomUUID(), permissions=['knowledge:read','knowledge:write'];
 await f.db.tx(async sql => {
  await sql`INSERT INTO client_grants(grant_id,owner_sub,oauth_client_id,flow_hash,auth_session_id,prefixes,permissions,requested_scopes,expires_at) VALUES(${id},${f.ownerId},${clientId},${digest(randomUUID())},${f.loginId},${prefixes},${permissions},${permissions},now()+interval '1 hour')`;
  await sql`UPDATE client_grants SET state='active',approved_at=now() WHERE grant_id=${id}`;
 });
 const principal:Principal={id:'oauth:'+id,kind:'oauth',grantId:id,clientId,permissions,prefixes};
 return principal;
}
