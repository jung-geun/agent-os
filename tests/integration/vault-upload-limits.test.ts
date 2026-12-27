import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {registerRequestLimits,trustedProxy,type RequestLimitDependencies} from '../../apps/control/src/request-limits.ts';

/*
 * 외부 Vault 가져오기 of a 12,243-file vault aborted with "Request limit reached": every file was one POST in the generic write budget
 * (120/min). The upload routes (chunks, batch, skipped) now have their own "upload" bucket: 600/min for a validated owner session,
 * 120 for anyone else, and they never consume the generic write budget. Identities are faked here (no database): a cookie
 * `session=<id>` is an owner session, `agent=<id>` an agent credential.
 */
const dependencies=():RequestLimitDependencies=>({
 auth:{
  auth:{api:{getSession:async({headers}:{headers:Headers})=>{const id=/(?:^|; )session=([^;]+)/.exec(headers.get('cookie')??'')?.[1];return id?{user:{id:'owner'},session:{id}}:null;}}},
  grants:{assertOwner:async()=>undefined},
 } as unknown as RequestLimitDependencies['auth'],
 agentPrincipals:{resolve:async(headers:Headers)=>{const id=/(?:^|; )agent=([^;]+)/.exec(headers.get('cookie')??'')?.[1];return id?{actor:{kind:'main',id},purpose:'tools'}:null;}} as unknown as RequestLimitDependencies['agentPrincipals'],
});
const uploads=['/api/agent-vault/uploads/0123456789abcdef/batch','/api/agent-vault/uploads/0123456789abcdef/chunks','/api/agent-vault/uploads/0123456789abcdef/skipped'];

describe('request limits of the vault folder upload',()=>{
 let app:FastifyInstance|undefined;
 afterEach(async()=>{await app?.close();app=undefined;});
 async function fixture(){
  app=Fastify({trustProxy:trustedProxy});
  await registerRequestLimits(app,dependencies);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  for(const route of ['chunks','batch','skipped','plan','archive','extract','job'])app.post('/api/agent-vault/uploads/:id/'+route,async()=>({ok:true}));
  app.get('/api/agent-vault/uploads/:id/job',async()=>({ok:true}));app.get('/api/agent-vault/uploads/jobs',async()=>({ok:true}));
  app.post('/api/agent-vault/uploads',async()=>({ok:true}));app.post('/api/agent-vault/uploads/archive',async()=>({ok:true}));
  app.post('/api/agent-vault/notes',async()=>({ok:true}));
  app.post('/api/project-imports',async()=>({ok:true}));app.post('/api/project-imports/:id/files',async()=>({ok:true}));
  await app.ready();return app;
 }

 it('gives a validated owner session 600 upload requests a minute without touching the write budget',async()=>{
  const server=await fixture(),cookie='session=s1';
  for(let n=0;n<600;n++){
   const response=await server.inject({method:'POST',url:uploads[n%3]!,headers:{cookie}});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('600');
  }
  const limited=await server.inject({method:'POST',url:uploads[0]!,headers:{cookie}});
  expect(limited.statusCode).toBe(429);expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  // The generic write budget is untouched: start, plan and other writes still have all 120.
  for(let n=0;n<120;n++)expect((await server.inject({method:'POST',url:n%3===0?'/api/agent-vault/uploads':n%3===1?'/api/agent-vault/uploads/0123456789abcdef/plan':'/api/agent-vault/notes',headers:{cookie}})).statusCode).toBe(200);
  // Another owner session on the same IP has its own upload bucket.
  expect((await server.inject({method:'POST',url:uploads[0]!,headers:{cookie:'session=s2'}})).headers['x-ratelimit-limit']).toBe('600');
 });

 it('keeps anonymous and agent callers at 120 upload requests, separate from their writes',async()=>{
  const server=await fixture();
  for(let n=0;n<120;n++){
   const response=await server.inject({method:'POST',url:uploads[n%3]!});
   expect(response.statusCode).toBe(200);expect(response.headers['x-ratelimit-limit']).toBe('120');
  }
  expect((await server.inject({method:'POST',url:uploads[1]!})).statusCode).toBe(429);
  expect((await server.inject({method:'POST',url:'/api/agent-vault/notes'})).statusCode).toBe(200);
  expect((await server.inject({method:'POST',url:uploads[0]!,headers:{cookie:'agent=a1'}})).headers['x-ratelimit-limit']).toBe('120');
 });

 it('admits the batched upload of the owner-sized vault with a large margin',async()=>{
  // 12,243 files of ~3 KB pack into about 25 batch requests (agent-vault-upload-batch.test.ts); a minute of them is far below 600.
  const server=await fixture();
  for(let n=0;n<100;n++)expect((await server.inject({method:'POST',url:uploads[0]!,headers:{cookie:'session=s3'}})).statusCode).toBe(200);
 });
 it('counts the parts of a project folder upload (docs/project-import.md) in the upload bucket, not its other requests',async()=>{
  const server=await fixture();
  const limit=async(url:string)=>(await server.inject({method:'POST',url,headers:{cookie:'session=s4'}})).headers['x-ratelimit-limit'];
  expect(await limit('/api/project-imports/0123/files')).toBe('600');expect(await limit('/api/project-imports')).toBe('120');
 });
 it('puts archive pieces in the upload bucket and the apply progress polls in the polling budget',async()=>{
  // A 40 MB vault packs into a ~8 MB tar.gz: 13 pieces of 640 KiB (agent-vault-archive.test.ts), each one upload request.
  const server=await fixture(),cookie='session=s4';
  const piece=await server.inject({method:'POST',url:'/api/agent-vault/uploads/0123456789abcdef/archive',headers:{cookie}});
  expect(piece.statusCode).toBe(200);expect(piece.headers['x-ratelimit-limit']).toBe('600');
  // Starting the archive, unpacking it and starting the job are ordinary writes.
  for(const url of ['/api/agent-vault/uploads/archive','/api/agent-vault/uploads/0123456789abcdef/extract','/api/agent-vault/uploads/0123456789abcdef/job'])
   expect((await server.inject({method:'POST',url,headers:{cookie}})).headers['x-ratelimit-limit'],url).toBe('120');
  // A job polled every second for 20 minutes would be 1,200 reads: it never touches the 120/min ordinary read budget.
  for(const url of ['/api/agent-vault/uploads/0123456789abcdef/job','/api/agent-vault/uploads/jobs'])
   expect((await server.inject({method:'GET',url,headers:{cookie}})).headers['x-ratelimit-limit'],url).toBe('1200');
 });
});
