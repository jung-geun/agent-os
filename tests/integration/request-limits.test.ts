import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {randomUUID} from 'node:crypto';
import {hashPassword} from 'better-auth/crypto';
import {createAuth,type AuthService} from '../../apps/control/src/auth.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {registerRequestLimits,trustedProxy,type RequestLimitDependencies} from '../../apps/control/src/request-limits.ts';

async function fixture(dependencies?:()=>RequestLimitDependencies|undefined){
 const app=Fastify({trustProxy:trustedProxy});
 await registerRequestLimits(app,dependencies);
 app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
 for(const url of ['/health/ready','/api/shell/session','/api/shell/approvals','/api/system/metrics','/api/external-agents','/api/standalone-control','/api/system/memory','/api/docker/host','/api/approvals','/api/shell/screen'])app.get(url,async()=>({ok:true}));
 app.get('/api/agents/:id/terminals',async()=>({ok:true}));
 app.get('/api/external-agents/:id/runs/:runId',async()=>({ok:true}));
 app.get('/api/agents',async()=>({ok:true}));
 app.get('/api/agents/:id',async()=>({ok:true}));
 app.get('/api/owner/profile',async()=>({ok:true}));
 app.get('/api/auth/*',async()=>({ok:true}));
 app.post('/api/auth/sign-in',async()=>({ok:true}));
 app.post('/api/external-agents',async()=>({ok:true}));
 app.post('/route-local',{config:{rateLimit:{max:3,timeWindow:'1 minute'}}},async()=>({ok:true}));
 app.setNotFoundHandler(async(_request,reply)=>reply.code(404).send({error:{code:'not_found'}}));
 await app.ready();return app;
}

describe('bounded per-IP read polling budgets',()=>{
 it('admits two complete desktop/runtime polling workloads without consuming auth reads or writes',async()=>{
  const app=await fixture();
  try{
   const minute:Array<[string,number]>=[['/api/shell/session',6],['/health/ready',12],['/api/system/metrics',12],['/api/shell/approvals',20],['/api/external-agents',24],['/api/standalone-control',20],['/api/system/memory',40],['/api/docker/host',20],['/api/approvals',20]];
   for(let tab=0;tab<2;tab++)for(const [url,count] of minute)for(let n=0;n<count;n++)expect((await app.inject({method:'GET',url})).statusCode).toBe(200);
   for(const [method,url] of [['GET','/api/auth/get-session'],['POST','/api/auth/sign-in']] as const)expect((await app.inject({method,url})).statusCode).toBe(200);
  }finally{await app.close();}
 });
 it('shares the exact 480-request polling boundary across routes, methods, IDs and query strings',async()=>{
  const app=await fixture();
  try{
   for(let n=0;n<480;n++)expect((await app.inject({method:n%2?'HEAD':'GET',url:n%3?'/api/external-agents?nonce='+n:'/api/agents/'+n+'/terminals'})).statusCode).toBe(200);
   const denied=await app.inject({method:'GET',url:'/api/standalone-control'});
   expect(denied.statusCode).toBe(429);expect(denied.json()).toEqual({error:{code:'rate_limited'}});expect(Number(denied.headers['retry-after'])).toBeGreaterThan(0);
   expect((await app.inject({method:'GET',url:'/api/external-agents',remoteAddress:'127.0.0.2'})).statusCode).toBe(200);
   expect((await app.inject({method:'GET',url:'/api/auth/get-session'})).statusCode).toBe(200);
  }finally{await app.close();}
 });
 it('bounds unknown paths and auth reads together without per-path or per-query escape buckets',async()=>{
  const app=await fixture();
  try{
   for(let n=0;n<120;n++){
    const known=n%2===0,response=await app.inject({method:n%3?'GET':'HEAD',url:known?'/api/auth/get-session?nonce='+n:'/api/external-agents/lookalike-'+n});
    expect(response.statusCode).toBe(known?200:404);
   }
   expect((await app.inject({method:'GET',url:'/unmatched-new-path?nonce=new'})).statusCode).toBe(429);
   expect((await app.inject({method:'GET',url:'/api/auth/other'})).statusCode).toBe(429);
   expect((await app.inject({method:'GET',url:'/api/external-agents'})).statusCode).toBe(200);
  }finally{await app.close();}
 });
 it('keeps writes at 120 and preserves stricter route-local overrides',async()=>{
  const app=await fixture();
  try{
   for(let n=0;n<120;n++)expect((await app.inject({method:'POST',url:n%2?'/api/auth/sign-in':'/api/external-agents'})).statusCode).toBe(200);
   expect((await app.inject({method:'POST',url:'/api/external-agents'})).statusCode).toBe(429);
   expect((await app.inject({method:'GET',url:'/api/external-agents'})).statusCode).toBe(200);
   for(let n=0;n<3;n++)expect((await app.inject({method:'POST',url:'/route-local'})).statusCode).toBe(200);
   expect((await app.inject({method:'POST',url:'/route-local'})).statusCode).toBe(429);
  }finally{await app.close();}
 });
 it('keys anonymous buckets by the proxy-resolved client only behind the exact trusted loopback hop',async()=>{
  const app=await fixture();
  try{
   const via=(client:string)=>({method:'POST' as const,url:'/api/external-agents',headers:{'x-forwarded-for':client}});
   for(let n=0;n<120;n++)expect((await app.inject(via('203.0.113.10'))).statusCode).toBe(200);
   expect((await app.inject(via('203.0.113.10'))).statusCode).toBe(429);
   // A left-prepended entry is not the proxy-appended client and cannot escape the bucket.
   expect((await app.inject(via('192.0.2.99, 203.0.113.10'))).statusCode).toBe(429);
   // Another internet client and direct loopback callers keep their own budgets.
   expect((await app.inject(via('203.0.113.20'))).statusCode).toBe(200);
   expect((await app.inject({method:'POST',url:'/api/external-agents'})).statusCode).toBe(200);
   // Any other peer keeps its socket bucket whatever it claims, including other loopback addresses.
   for(let n=0;n<120;n++)expect((await app.inject({...via('203.0.113.'+(30+n%100)),remoteAddress:'198.51.100.7'})).statusCode).toBe(200);
   for(const client of ['203.0.113.250','203.0.113.20','127.0.0.1'])expect((await app.inject({...via(client),remoteAddress:'198.51.100.7'})).statusCode).toBe(429);
   expect((await app.inject(via('203.0.113.20'))).statusCode).toBe(200);
   for(const remoteAddress of ['::1','127.0.0.2'])expect((await app.inject({...via('203.0.113.10'),remoteAddress})).statusCode).toBe(200);
  }finally{await app.close();}
 });
});

describe('freshly validated polling identities behind a shared proxy IP',()=>{
 let f:IntegrationFixture,app:FastifyInstance|undefined;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{try{await app?.close();}finally{app=undefined;await f?.close();}},60000);
 async function setup(){
  const auth=await createAuth(f.config,f.db),agentPrincipals=new AgentPrincipalService(f.db,f.config.origin);
  const password='Synthetic-request-limit-'+randomUUID();
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},'credential',${await hashPassword(password)})`;
  // Exercise the lazy callback used by Control, not a precomputed identity.
  app=await fixture(()=>({auth,agentPrincipals}));
  async function login(){
   const response=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host:new URL(f.config.origin).host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));
   expect(response.status).toBe(200);
   const cookie=response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
   const session=await auth.auth.api.getSession({headers:new Headers({cookie})});
   expect(session?.user.id).toBe(f.ownerId);expect(session?.session.id).toBeTruthy();
   return {cookie,id:session!.session.id};
  }
  return {auth,agentPrincipals,login};
 }
 it('admits two complex desktops per owner session and isolates independent sessions on one proxy IP',async()=>{
  const {login}=await setup(),first=await login(),second=await login();
  expect(first.id).not.toBe(second.id);
  for(let n=0;n<480;n++)expect((await app!.inject({url:'/api/external-agents'})).statusCode).toBe(200);
  expect((await app!.inject({url:'/api/external-agents'})).statusCode).toBe(429);
  const minute:Array<[string,number]>=[['/api/shell/session',6],['/health/ready',12],['/api/system/metrics',12],['/api/shell/approvals',20],['/api/external-agents',24],['/api/standalone-control',20],['/api/system/memory',40],['/api/docker/host',20],['/api/approvals',20],['/api/shell/screen',48],['/api/external-agents/connection/runs/run',60]];
  expect(minute.reduce((sum,[,count])=>sum+count,0)).toBe(282);
  let count=0;
  for(let tab=0;tab<2;tab++)for(const [url,requests] of minute)for(let n=0;n<requests;n++){
   const response=await app!.inject({url,headers:{cookie:first.cookie}});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('1200');count++;
  }
  for(;count<1200;count++)expect((await app!.inject({method:count%2?'GET':'HEAD',url:count%3?'/api/external-agents?nonce='+count:'/api/agents/'+count+'/terminals',headers:{cookie:first.cookie}})).statusCode).toBe(200);
  expect((await app!.inject({url:'/api/standalone-control',headers:{cookie:first.cookie}})).statusCode).toBe(429);
  // Neither a different IP nor headers nor route IDs reset a validated session.
  expect((await app!.inject({url:'/api/external-agents?new=1',remoteAddress:'127.0.0.2',headers:{cookie:first.cookie,'x-forwarded-for':'192.0.2.1',forwarded:'for=192.0.2.2'}})).statusCode).toBe(429);
  for(let n=0;n<700;n++)expect((await app!.inject({url:'/api/external-agents?second='+n,headers:{cookie:second.cookie}})).statusCode).toBe(200);
  expect((await app!.inject({url:'/api/external-agents'})).statusCode).toBe(429);
 },60000);
 it('charges forged, expired, revoked and non-owner sessions only to the finite anonymous bucket',async()=>{
  const {login}=await setup(),expired=await login(),revoked=await login(),nonOwner=await login();
  for(const session of [expired,revoked,nonOwner])expect((await app!.inject({url:'/api/external-agents',headers:{cookie:session.cookie}})).headers['x-ratelimit-limit']).toBe('1200');
  await f.db.sql`UPDATE auth_session SET expires_at=now()-interval '1 second' WHERE id=${expired.id}`;
  await f.db.sql`DELETE FROM auth_session WHERE id=${revoked.id}`;
  await f.db.sql`UPDATE owner_settings SET user_id=NULL WHERE singleton`;
  const forged=expired.cookie.split('=')[0]+'=forged-'+randomUUID();
  // Behind the trusted hop the proxy has already replaced any client X-Forwarded-For with the
  // client's address; Forwarded and session headers never select a bucket.
  const client={'x-forwarded-for':'203.0.113.5'};
  for(const cookie of [expired.cookie,revoked.cookie,nonOwner.cookie,forged]){
   const response=await app!.inject({url:'/api/external-agents',headers:{...client,cookie}});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('480');
  }
  for(let n=4;n<480;n++)expect((await app!.inject({url:'/api/external-agents',headers:{...client,cookie:forged+n,forwarded:'for=198.51.100.'+(n%250),'x-agent-os-session':randomUUID()}})).statusCode).toBe(200);
  for(const cookie of [expired.cookie,revoked.cookie,nonOwner.cookie,forged,forged+'new'])expect((await app!.inject({url:'/api/external-agents',headers:{...client,cookie}})).statusCode).toBe(429);
 },60000);
 it('groups validated agent credentials by stable actor and purpose, never by token or delegated owner projection',async()=>{
  const {auth,agentPrincipals,login}=await setup(),owner=await login(),actor={kind:'main' as const,id:'main'};
  const first=await agentPrincipals.mint({actor,purpose:'tools'}),rotated=await agentPrincipals.mint({actor,purpose:'tools'}),screen=await agentPrincipals.mint({actor,purpose:'screen'}),other=await agentPrincipals.mint({actor:{kind:'subagent',id:randomUUID()},purpose:'tools'});
  // A wrapped AuthService still exposes the raw session API; a valid agent is
  // not promoted to the owner's 1200 budget, even when an owner cookie is sent.
  const wrapped:AuthService=agentPrincipals.wrapAuth(auth);await app!.close();app=await fixture(()=>({auth:wrapped,agentPrincipals}));
  for(let n=0;n<480;n++){
   const token=n%2?first.token:rotated.token;
   const response=await app.inject({url:n%2?'/api/external-agents':'/api/external-agents/id-'+n+'/runs/run-'+n,headers:n%3?{authorization:'Bearer '+token,cookie:owner.cookie}:{cookie:owner.cookie+'; agent-os-agent='+token}});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('480');
  }
  const newlyMinted=await agentPrincipals.mint({actor,purpose:'tools'});
  for(const token of [first.token,rotated.token,newlyMinted.token])expect((await app.inject({url:'/api/external-agents',headers:{authorization:'Bearer '+token}})).statusCode).toBe(429);
  for(const token of [screen.token,other.token])expect((await app.inject({url:'/api/external-agents',headers:{authorization:'Bearer '+token}})).statusCode).toBe(200);
  expect((await app.inject({url:'/api/external-agents',headers:{cookie:owner.cookie}})).headers['x-ratelimit-limit']).toBe('1200');
  await agentPrincipals.revoke(first.token);
  const revoked=await app.inject({url:'/api/external-agents',headers:{authorization:'Bearer '+first.token}});
  expect(revoked.statusCode).toBe(200);expect(revoked.headers['x-ratelimit-remaining']).toBe('479');
  await f.db.sql`UPDATE agent_principals SET expires_at=now()-interval '1 second' WHERE token_hash=${(await agentPrincipals.resolve(new Headers({authorization:'Bearer '+screen.token})))!.tokenHash}`;
  const expired=await app.inject({url:'/api/external-agents',headers:{authorization:'Bearer '+screen.token}});
  expect(expired.statusCode).toBe(200);expect(expired.headers['x-ratelimit-remaining']).toBe('478');
  const mixed=await app.inject({url:'/api/external-agents',headers:{authorization:'Bearer '+other.token,cookie:'agent-os-agent='+rotated.token}});
  expect(mixed.statusCode).toBe(200);expect(mixed.headers['x-ratelimit-remaining']).toBe('477');
  const invalidWithOwner=await app.inject({url:'/api/external-agents',headers:{authorization:'Bearer '+first.token,cookie:owner.cookie}});
  expect(invalidWithOwner.statusCode).toBe(200);expect(invalidWithOwner.headers['x-ratelimit-remaining']).toBe('476');
 },60000);
 it('isolates ordinary registered reads from anonymous not-found exhaustion without unbounded route buckets',async()=>{
  const {login}=await setup(),first=await login(),second=await login();
  for(let n=0;n<120;n++)expect((await app!.inject({url:'/unknown-'+n})).statusCode).toBe(404);
  expect((await app!.inject({url:'/unknown-excess'})).statusCode).toBe(429);
  expect((await app!.inject({url:'/api/agents'})).statusCode).toBe(429);
  for(let n=0;n<120;n++){
   const response=await app!.inject({method:n%2?'GET':'HEAD',url:n%3?'/api/agents/'+n+'?nonce='+n:'/api/owner/profile',headers:{cookie:first.cookie}});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('120');
  }
  expect((await app!.inject({url:'/api/agents',headers:{cookie:first.cookie}})).statusCode).toBe(429);
  expect((await app!.inject({url:'/api/agents',headers:{cookie:second.cookie}})).statusCode).toBe(200);
  expect((await app!.inject({url:'/api/external-agents',headers:{cookie:first.cookie}})).statusCode).toBe(200);
  // Session refresh survives anonymous exhaustion; unmatched paths never borrow it.
  expect((await app!.inject({url:'/api/auth/get-session',headers:{cookie:second.cookie}})).statusCode).toBe(200);
  expect((await app!.inject({url:'/unknown-owner',headers:{cookie:second.cookie}})).statusCode).toBe(429);
  await f.db.sql`DELETE FROM auth_session WHERE id=${second.id}`;
  expect((await app!.inject({url:'/api/owner/profile',headers:{cookie:second.cookie}})).statusCode).toBe(429);
 },60000);
 it('isolates authenticated session refresh while keeping every auth write at 120/IP',async()=>{
  const {login}=await setup(),first=await login(),second=await login();
  for(let n=0;n<120;n++){
   expect((await app!.inject({url:'/api/auth/get-session?anonymous='+n})).statusCode).toBe(200);
   expect((await app!.inject({method:'POST',url:n%2?'/api/auth/sign-in':'/api/external-agents',headers:{cookie:n%2?first.cookie:second.cookie}})).statusCode).toBe(200);
  }
  expect((await app!.inject({url:'/api/auth/get-session'})).statusCode).toBe(429);
  for(let n=0;n<120;n++){
   const response=await app!.inject({url:'/api/auth/get-session?owner='+n,headers:{cookie:first.cookie}});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('120');
  }
  expect((await app!.inject({url:'/api/auth/get-session',headers:{cookie:first.cookie}})).statusCode).toBe(429);
  expect((await app!.inject({url:'/api/auth/get-session',headers:{cookie:second.cookie}})).statusCode).toBe(200);
  for(const cookie of [first.cookie,second.cookie]){
   expect((await app!.inject({method:'POST',url:'/api/auth/sign-in',headers:{cookie}})).statusCode).toBe(429);
   expect((await app!.inject({url:'/api/external-agents',headers:{cookie}})).statusCode).toBe(200);
  }
  await f.db.sql`DELETE FROM auth_session WHERE id=${second.id}`;
  expect((await app!.inject({url:'/api/auth/get-session',headers:{cookie:second.cookie}})).statusCode).toBe(429);
 },60000);
});
