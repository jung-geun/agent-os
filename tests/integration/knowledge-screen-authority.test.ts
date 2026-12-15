import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import type {KnowledgeService} from '@agent-os/knowledge';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerKnowledgeRoutes} from '../../apps/control/src/knowledge-routes.ts';
import {integrationFixture} from './fixtures.ts';

/** The AgentOS browser's screen credential is a delegated owner projection; it must never act as Main for memory. */
describe('screen credentials and Main memory authority',()=>{
 it('refuses knowledge management and writes to a screen-purpose credential but serves the tools credential',async()=>{
  const f=await integrationFixture();
  const app=Fastify();
  try{
   const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));
   principals.install(app);
   app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
   const grant=vi.fn(async()=>({id:'grant-1'})),wikiIndex=vi.fn(async()=>({categories:[]})),promote=vi.fn(async()=>({ok:true})),submit=vi.fn(async()=>({record_id:'r1'}));
   registerKnowledgeRoutes(app,{knowledge:{grant,wikiIndex,promote,submit} as unknown as KnowledgeService,auth});
   await app.ready();
   const actor={kind:'main' as const,id:randomUUID()},screen=await principals.mint({actor,purpose:'screen'}),tools=await principals.mint({actor,purpose:'tools'});
   const call=(method:'GET'|'POST',url:string,token:string,payload?:unknown)=>app.inject({method,url,headers:{authorization:'Bearer '+token},...payload===undefined?{}:{payload:payload as object}});
   for(const [method,url,payload] of [['POST','/api/knowledge/grants',{}],['GET','/api/knowledge/wiki/index',undefined],['POST','/api/knowledge/proposals/p1/promote',{}],['POST','/api/knowledge/records',{}]] as const){
    const refused=await call(method,url,screen.token,payload);
    expect(refused.statusCode,method+' '+url).toBe(403);expect(refused.json().error.code).toBe('forbidden');
   }
   expect(grant).not.toHaveBeenCalled();expect(wikiIndex).not.toHaveBeenCalled();expect(promote).not.toHaveBeenCalled();expect(submit).not.toHaveBeenCalled();
   expect((await call('GET','/api/knowledge/wiki/index',tools.token)).statusCode).toBe(200);expect(wikiIndex).toHaveBeenCalledTimes(1);
  }finally{await app.close();await f.close();}
 });
});
