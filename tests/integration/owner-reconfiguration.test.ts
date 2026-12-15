import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {hashPassword} from 'better-auth/crypto';
import {createAuth} from '../../apps/control/src/auth.ts';
import {integrationFixture,seedAgent,seedRun,grant} from './fixtures.ts';
import type {IntegrationFixture} from './fixtures.ts';

const password='Local-only-password-123!';
function request(f:IntegrationFixture,path:string,body?:unknown,headers:Record<string,string>={}){const origin=path==='/api/owner/recover'?'http://127.0.0.1:'+f.config.controlPort:f.config.origin;return new Request(origin+path,{method:body===undefined?'GET':'POST',headers:{host:new URL(origin).host,origin,...body===undefined?{}:{'content-type':'application/json'},...headers},...body===undefined?{}:{body:JSON.stringify(body)}});}
function cookie(response:Response){return response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');}
test('local account setup replaces email login without changing the owner or owned data',async()=>{
 const f=await integrationFixture();try{
  const hash=await hashPassword(password),accountId=randomUUID();
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${accountId},${f.ownerId},${f.ownerId},'credential',${hash})`;
  const agent=await seedAgent(f);await seedRun(f,agent);const access=await grant(f,['AgentOS/']);
  assert.ok(access.grantId);
  const before={owner:(await f.db.sql`SELECT * FROM owner_settings`),agents:(await f.db.sql`SELECT * FROM agents`),workspaces:(await f.db.sql`SELECT * FROM workspaces`),sessions:(await f.db.sql`SELECT * FROM sessions`),runs:(await f.db.sql`SELECT * FROM runs`)};
  const auth=await createAuth(f.config,f.db),secret=await f.store.get('recovery-secret'),next='Chosen-console-password-123!';
  const response=await auth.handler(request(f,'/api/owner/recover',{newUsername:'My.New_ID',password:next,secret}),{remoteAddress:'127.0.0.1'});assert.equal(response.status,200);
  assert.deepEqual({owner:(await f.db.sql`SELECT * FROM owner_settings`),agents:(await f.db.sql`SELECT * FROM agents`),workspaces:(await f.db.sql`SELECT * FROM workspaces`),sessions:(await f.db.sql`SELECT * FROM sessions`),runs:(await f.db.sql`SELECT * FROM runs`)},before);
  assert.deepEqual((await f.db.sql`SELECT id,username,display_username,email,name FROM auth_user`)[0],{id:f.ownerId,username:'my.new_id',display_username:'My.New_ID',email:null,name:'Regression owner'});
  assert.deepEqual((await f.db.sql`SELECT id,user_id,account_id FROM auth_account`)[0],{id:accountId,user_id:f.ownerId,account_id:f.ownerId});
  assert.equal((await f.db.sql`SELECT id FROM auth_session`).length,0);assert.equal((await f.db.sql`SELECT state FROM client_grants WHERE grant_id=${access.grantId}`)[0]!.state,'revoked');
  assert.equal((await auth.handler(request(f,'/api/auth/sign-in/email',{email:f.ownerId+'@example.invalid',password:next}))).status,401);
  assert.equal((await auth.handler(request(f,'/api/auth/sign-in/username',{username:'my.new_id',password}))).status,401);
  const login=await auth.handler(request(f,'/api/auth/sign-in/username',{username:'MY.NEW_ID',password:next}));assert.equal(login.status,200);
  assert.equal((await auth.ownerPrincipal(new Headers({cookie:cookie(login)}))).id,f.owner.id);
  assert.notEqual(await f.store.get('recovery-secret'),secret);
  assert.equal((await auth.handler(request(f,'/api/owner/recover',{newUsername:'another_owner',password:next,secret}),{remoteAddress:'127.0.0.1'})).status,403);
 }finally{await f.close();}
});

test('account reconfiguration cannot bypass local proof or alter identity on failed validation',async()=>{
 const f=await integrationFixture();try{
  const auth=await createAuth(f.config,f.db),secret=await f.store.get('recovery-secret'),before=await f.db.sql`SELECT * FROM auth_user`;
  const body={newUsername:'new_owner',password,secret};
  for(const [label,value,headers,remote] of [
   ['invalid proof',{...body,secret:'wrong'},{},'127.0.0.1'],['remote',body,{},'192.0.2.1'],['missing address',body,{},undefined],
   ['proxy',body,{'x-forwarded-for':'127.0.0.1'},'127.0.0.1'],['foreign origin',body,{origin:'https://example.invalid'},'127.0.0.1'],
   ['public host',body,{host:'example.invalid'},'127.0.0.1'],['cross site',body,{'sec-fetch-site':'cross-site'},'127.0.0.1'],
   ['malformed identity',{...body,newUsername:'not an id'},{},'127.0.0.1'],['identity ambiguity',{...body,username:'another'},{},'127.0.0.1'],
  ] as Array<[string,unknown,Record<string,string>,string|undefined]>){const response=await auth.handler(request(f,'/api/owner/recover',value,headers),{remoteAddress:remote});assert.ok([403,422].includes(response.status),label);}
  assert.equal((await auth.handler(request(f,'/api/owner/recover',body),{remoteAddress:'127.0.0.1'})).status,409);
  assert.deepEqual(await f.db.sql`SELECT * FROM auth_user`,before);assert.equal(await f.store.get('recovery-secret'),secret);
  assert.equal((await f.db.sql`SELECT id FROM auth_session WHERE id=${f.loginId}`).length,1);
 }finally{await f.close();}
});

