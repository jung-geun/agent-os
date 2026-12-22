import {mkdtemp,readFile,readdir,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyReply,type FastifyRequest} from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {CliAccountRegistry,registerCliAccountRoutes} from '../../apps/control/src/cli-accounts.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import * as agentPrincipal from '../../apps/control/src/agent-principal.ts';

const url='/api/cli-accounts';
const claude={id:'review',label:'Review',cli:'claude-code'};
const codex={id:'coding',label:'Coding',cli:'codex',storage:'file'};
const headers={'x-test-owner':'yes','x-agent-os-csrf':'fixture'};

describe('CLI account metadata registry',()=>{
 let dir:string,app:ReturnType<typeof Fastify>,store:PrivateStore;
 beforeEach(async()=>{
  dir=await mkdtemp(join(tmpdir(),'cli-accounts-'));
  store=new PrivateStore(dir);
  app=Fastify();
  app.setErrorHandler((err:unknown,_req:FastifyRequest,reply:FastifyReply)=>{if(err instanceof AppError)return reply.code(err.status).send({code:err.code});throw err;});
  const ownerPrincipal=async(h:Headers):Promise<Principal>=>{
   if(!h.has('x-test-owner'))throw new AppError('unauthorized','No session',401);
   return {kind:'owner',id:'fixture',permissions:[],prefixes:[],...(h.has('x-test-delegated')?{delegated:true as const}:{})};
  };
  registerCliAccountRoutes(app,{registry:new CliAccountRegistry(store),auth:{ownerPrincipal,requireOwnerMutation:async h=>{
   if(h.get('x-agent-os-csrf')!=='fixture')throw new AppError('forbidden','No CSRF',403);
   return ownerPrincipal(h);
  }}});
 });
 afterEach(async()=>{vi.restoreAllMocks();await app.close();await rm(dir,{recursive:true,force:true});});
 const add=(payload:object)=>app.inject({method:'POST',url,headers,payload});
 it('persists separate entries, serializes concurrent updates, and deletes metadata only',async()=>{
  expect((await app.inject({url,headers})).json()).toEqual({accounts:[]});
  const results=await Promise.all([add(claude),add(codex)]);
  expect(results.map(x=>x.statusCode)).toEqual([201,201]);
  const list=await app.inject({url,headers});
  expect(list.headers['cache-control']).toBe('no-store');
  expect(list.json().accounts).toEqual(expect.arrayContaining([claude,codex]));
  expect((await stat(join(dir,'cli-accounts.json'))).mode&0o777).toBe(0o600);
  expect((await add(claude)).statusCode).toBe(409);
  const removed=await app.inject({method:'DELETE',url:url+'/review',headers});
  expect(removed.json()).toEqual({accounts:[codex]});
  expect(await new CliAccountRegistry(store).list()).toEqual([codex]);
  expect(await readdir(dir)).toEqual(['cli-accounts.json']);
 });
 it('rejects unauthenticated and delegated requests, missing CSRF, and in-scope agents',async()=>{
  expect((await app.inject({url})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url,headers:{'x-test-owner':'yes'},payload:claude})).statusCode).toBe(403);
  for(const method of ['GET','POST','DELETE'] as const){
   const target=method==='DELETE'?url+'/review':url;
   const payload=method==='POST'?claude:undefined;
   expect((await app.inject({method,url:target,headers:{...headers,'x-test-delegated':'yes'},payload})).statusCode).toBe(403);
   expect(agentRoutePolicy(method,method==='DELETE'?url+'/:id':url)).toBe('deny');
   const spy=vi.spyOn(agentPrincipal,'currentAgentAuthority').mockReturnValue({actor:{kind:'subagent',id:'fixture'},purpose:'tools',tokenHash:'fixture',expiresAt:'2099-01-01'});
   expect((await app.inject({method,url:target,headers,payload})).statusCode).toBe(403);
   spy.mockRestore();
  }
  expect(await readdir(dir)).toEqual([]);
 });
 it('rejects paths, executable/env fields, unsupported CLIs, and non-file or unspecified Codex storage',async()=>{
  for(const payload of [{...claude,id:'../review'},{...claude,id:'/tmp/review'}, {...claude,profilePath:'/tmp/review'},
   {...claude,command:'login'},{...claude,env:{CLAUDE_CONFIG_DIR:'/tmp/review'}},{...claude,cli:'agy'},
   {...codex,storage:'auto'},{...codex,storage:'keyring'},{...codex,storage:'unknown'}, {id:'coding',label:'Coding',cli:'codex'}]){
   expect((await add(payload)).statusCode).toBe(422);
  }
  expect((await app.inject({method:'DELETE',url:url+'/%2Ftmp',headers})).statusCode).toBe(422);
  expect(await readdir(dir)).toEqual([]);
 });
 it('fails closed on a symlink registry and does not follow or replace it on write',async()=>{
  const fake=join(dir,'fake-profile');
  await writeFile(fake,'fixture sentinel',{mode:0o600});
  await symlink(fake,join(dir,'cli-accounts.json'));
  expect((await app.inject({url,headers})).statusCode).toBe(500);
  expect((await add(claude)).statusCode).toBe(500);
  expect(await readFile(fake,'utf8')).toBe('fixture sentinel');
 });
 it('fails closed on unsupported stored metadata, without overwriting it',async()=>{
  const raw=JSON.stringify({version:1,accounts:[{...codex,storage:'keyring'}]});
  await store.setAtomic('cli-accounts.json',raw);
  expect((await app.inject({url,headers})).statusCode).toBe(500);
  expect((await add(claude)).statusCode).toBe(500);
  expect(await store.get('cli-accounts.json')).toBe(raw);
 });
});
