import {randomUUID} from 'node:crypto';
import {mkdir,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {hashPassword} from 'better-auth/crypto';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {agentRoutePolicies,agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerProjectImportRoutes} from '../../apps/control/src/project-import-routes.ts';
import {ProjectImportService,importProjectFolder} from '../../apps/control/src/project-imports.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/* /api/project-imports with the real owner sign-in, CSRF token and agent principals (docs/project-import.md). */
const base='/api/project-imports',id=randomUUID();
const routes=[['POST',base],['GET',base+'/'+id],['DELETE',base+'/'+id],['GET',base+'/'+id+'/files'],['POST',base+'/'+id+'/files'],['POST',base+'/'+id+'/commit']] as const;

describe('project import routes',()=>{
 let f:IntegrationFixture,app:FastifyInstance,imports:ProjectImportService,agents:AgentPrincipalService,owner:Record<string,string>,csrf:Record<string,string>,audits:string[];
 beforeEach(async()=>{
  f=await integrationFixture();audits=[];
  const auth=await createAuth(f.config,f.db),password=randomUUID();
  await f.db.sql`INSERT INTO auth_account(id,user_id,account_id,provider_id,password) VALUES(${randomUUID()},${f.ownerId},${f.ownerId},${'cred'+'ential'},${await hashPassword(password)})`;
  const host=new URL(f.config.origin).host;
  const signIn=await auth.handler(new Request(f.config.origin+'/api/auth/sign-in/email',{method:'POST',headers:{host,origin:f.config.origin,'content-type':'application/json'},body:JSON.stringify({email:f.ownerId+'@example.invalid',password})}));
  expect(signIn.status).toBe(200);
  owner={cookie:signIn.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),origin:f.config.origin};
  const session=await(await auth.handler(new Request(f.config.origin+'/api/owner/session',{headers:{host,cookie:owner.cookie!}}))).json() as {csrfToken:string};
  csrf={...owner,'x-agent-os-csrf':session.csrfToken};
  imports=new ProjectImportService({targetRoot:join(f.root,'workspace','project-imports'),stagingRoot:join(f.config.privateDir,'project-imports','staging'),journalDir:join(f.config.privateDir,'project-imports','journal'),
   protectedRoots:[f.config.privateDir],project:importProjectFolder(f.db),freeBytes:async()=>1e12,audit:async type=>{audits.push(type);}});
  await imports.start();
  app=Fastify();
  agents=new AgentPrincipalService(f.db,f.config.origin);agents.install(app);
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(error instanceof ZodError?422:500).send({error:{code:error instanceof ZodError?'invalid_input':String(error)}}));
  registerProjectImportRoutes(app,{imports,auth:agents.wrapAuth(auth)});
  await app.ready();
 },60_000);
 afterEach(async()=>{await app?.close();await imports?.close();await f?.close();},60_000);
 const call=(method:string,url:string,headers:Record<string,string>,payload?:object)=>app.inject({method:method as 'GET',url,headers,...payload?{payload}:{}});
 const body={name:'demo',files:[{path:'a.txt',size:1}]};

 it('carries a folder of the owner from the first request to the last',async()=>{
  const made=await call('POST',base,csrf,body);
  expect(made.statusCode).toBe(201);expect(made.headers['cache-control']).toBe('no-store');
  const one=base+'/'+made.json().import.id;
  expect((await call('POST',one+'/files',csrf,{items:[{index:0,offset:0,data:'YQ=='}]})).json()).toMatchObject({files:{complete:1}});
  expect((await call('GET',one+'/files',owner)).json()).toEqual({files:[{path:'a.txt',size:1,received:1,dropped:null}]});
  const done=await call('POST',one+'/commit',csrf,{});
  expect(done.statusCode).toBe(200);expect(await readFile(join(done.json().result.path,'a.txt'),'utf8')).toBe('a');
  expect((await call('GET',one,owner)).json()).toEqual(done.json());
  expect((await call('DELETE',one,csrf)).statusCode).toBe(404);
  expect(audits).toEqual(['project.import.started','project.import.committed']);
 });
 it('refuses everyone who is not signed in, and the owner without the CSRF token or from another site',async()=>{
  for(const [method,url] of routes){
   expect((await call(method,url,{origin:f.config.origin},method==='POST'?body:undefined)).statusCode,method+' '+url).toBe(401);
   if(method==='GET')continue;
   expect((await call(method,url,owner,method==='POST'?body:undefined)).statusCode,method+' '+url).toBe(403);
   expect((await call(method,url,{...csrf,origin:'https://evil.invalid'},method==='POST'?body:undefined)).statusCode,method+' '+url).toBe(403);
  }
  expect(audits).toEqual([]);
 });
 it('refuses agents on every route, whoever they work for',async()=>{
  const listed=agentRoutePolicies.filter(([,path])=>path.startsWith(base));
  expect(listed).toHaveLength(routes.length);
  for(const [method,path] of listed)expect(agentRoutePolicy(method,path)).toBe('deny');
  const {token}=await agents.mint({actor:{kind:'main',id:randomUUID()},purpose:'tools'});
  for(const [method,url] of routes)expect((await call(method,url,{authorization:'Bearer '+token,origin:f.config.origin},method==='POST'?body:undefined)).statusCode,method+' '+url).toBe(403);
  expect(audits).toEqual([]);
 });
 it('finds the project\'s work folder and answers bad input with 4xx',async()=>{
  const work=join(f.root,'work');
  await mkdir(work);
  const projectId=randomUUID();
  expect((await call('POST',base,csrf,{...body,projectId})).statusCode).toBe(404);
  const sessionId=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},'tarsus-project','console')`;
  await f.db.sql`INSERT INTO projects(id,slug,name,vault_project,session_id,work_dir) VALUES(${projectId},'tarsus-import','tarsus-import','tarsus-import',${sessionId},${work})`;
  const made=await call('POST',base,csrf,{...body,projectId});
  expect(made.statusCode).toBe(201);
  expect((await call('DELETE',base+'/'+made.json().import.id,csrf)).json()).toEqual({cancelled:true});
  expect(await readdir(work)).toEqual([]);
  await f.db.sql`UPDATE projects SET state='archived' WHERE id=${projectId}`;
  expect((await call('POST',base,csrf,{...body,projectId})).statusCode).toBe(409);
  for(const bad of [{...body,files:[]},{...body,name:''},{...body,extra:1},{...body,projectId:'../x'},{...body,files:[{path:'../a',size:1}]}])expect((await call('POST',base,csrf,bad)).statusCode).toBe(422);
  expect((await call('GET',base+'/nope',owner)).statusCode).toBe(422);
 });
});
