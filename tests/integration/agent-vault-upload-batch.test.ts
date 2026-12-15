import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {agentVaultUploadLimits} from '@agent-os/contracts/agent-vault';
import {AgentVaultService,registerAgentVaultRoutes,type VaultBackend} from '../../apps/control/src/agent-vault-service.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {ApiError} from '../../apps/web/src/api.ts';
import {describeUploadError,packUploadJobs,retryRateLimited,uploadRequestCount,type UploadJob} from '../../apps/web/src/agent-vault-upload.tsx';

/*
 * 외부 Vault 가져오기 with a big vault: the owner's 12,243 notes (35.4 MB) were sent one request per file and hit the 120 writes/min
 * limit. Files now go in batches (POST /uploads/:id/batch) with the same per-item rules as /chunks; the browser packs them, retries a
 * 429 after Retry-After or a backoff, and shows a Korean message if it still fails. Staging only: no vault tool is called here.
 */
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const fakeAuth=(()=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();
const fakeVault={tool:async()=>({}),vaultPath:undefined,bundle:'/nonexistent'} as unknown as VaultBackend;
const b64=(text:string|Buffer)=>Buffer.from(text).toString('base64');

/** Sizes like the owner's vault: 12,243 notes averaging about 3 KB (35.4 MB), paths of a typical depth. */
function ownerSizedVault(){
 const files:{path:string;size:number}[]=[];
 let seed=7;const random=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;
 for(let index=0;index<12_243;index++)files.push({path:'projects/p'+index%40+'/wiki/topic-'+(index%300)+'/노트-'+index+'.md',size:Math.round(600+random()*5_200)});
 return files;
}
const covered=(jobs:UploadJob[],files:{size:number}[])=>{
 const seen=files.map(()=>0);
 for(const job of jobs)for(const batch of job.batches)for(const piece of batch){
  expect(piece.offset).toBe(seen[piece.file]);seen[piece.file]+=piece.length;
 }
 return seen.every((bytes,index)=>bytes===files[index]!.size);
};

describe('packing files into upload batches (browser)',()=>{
 it('sends the owner-sized vault (12,243 files, ~35 MB) in well under 100 requests within every batch limit',()=>{
  const files=ownerSizedVault(),total=files.reduce((sum,file)=>sum+file.size,0);
  expect(total).toBeGreaterThan(35*1000*1000);
  const jobs=packUploadJobs(files),requests=uploadRequestCount(jobs);
  console.warn('agent-vault-upload-batch: '+files.length+' files / '+(total/1024/1024).toFixed(1)+' MB -> '+requests+' batch requests');
  expect(requests).toBeLessThan(100);
  expect(covered(jobs,files)).toBe(true);
  for(const job of jobs)for(const batch of job.batches){
   expect(batch.length).toBeLessThanOrEqual(agentVaultUploadLimits.batchItems);
   expect(batch.reduce((sum,piece)=>sum+piece.length,0)).toBeLessThanOrEqual(agentVaultUploadLimits.batchBytes);
   // The real JSON body of this batch stays under the route's body limit.
   const body=JSON.stringify({items:batch.map(piece=>({path:files[piece.file]!.path,offset:piece.offset,total:files[piece.file]!.size,data:b64(Buffer.alloc(piece.length,97)),lastModified:Date.now()}))});
   expect(Buffer.byteLength(body)).toBeLessThan(agentVaultUploadLimits.batchBodyBytes);
  }
 });
 it('sends big files in chunkBytes pieces (read once, several pieces per request) and empty files as one item',()=>{
  const files=[{path:'a.md',size:10},{path:'.agent-vault/memory.db',size:20*1024*1024+5},{path:'big.md',size:5*1024*1024},{path:'empty.md',size:0},{path:'z.md',size:3}];
  const jobs=packUploadJobs(files);
  expect(covered(jobs,files)).toBe(true);
  const database=jobs.find(job=>job.files.includes(1))!,big=jobs.find(job=>job.files.includes(2))!;
  expect(database.files).toEqual([1]);expect(big.files).toEqual([2]);
  expect(database.batches.flat().every(piece=>piece.length<=agentVaultUploadLimits.chunkBytes)).toBe(true);
  expect(big.batches.length).toBe(10);// 10 chunks of 512 KiB, one per request (a request carries at most 640 KiB, under the 1 MB proxy limit)
  expect(database.batches.length).toBe(40);// 41 chunks; the last 5-byte one rides with the chunk before it
  const small=jobs.filter(job=>job!==database&&job!==big);
  expect(small).toHaveLength(1);expect(small[0]!.batches[0]!.map(piece=>files[piece.file]!.path)).toEqual(['a.md','empty.md','z.md']);
  expect(uploadRequestCount(jobs)).toBe(1+10+40);
 });
 it('starts a new batch at batchItems files',()=>{
  const jobs=packUploadJobs(Array.from({length:1201},(_,index)=>({path:'n'+index+'.md',size:1})));
  expect(jobs.map(job=>job.files.length)).toEqual([500,500,201]);
 });
});

describe('retrying requests that hit the request limit (browser)',()=>{
 const limited=(retryAfterMs?:number)=>new ApiError('rate_limited','Request limit reached; retry after the indicated delay',429,undefined,retryAfterMs);
 it('waits for Retry-After, else backs off 2 s, 4 s, 8 s …, and then succeeds',async()=>{
  const waits:number[]=[];let calls=0;
  const result=await retryRateLimited(async()=>{calls++;if(calls===1)throw limited(7000);if(calls<4)throw limited();return 'ok';},{wait:async ms=>{waits.push(ms);}});
  expect(result).toBe('ok');expect(calls).toBe(4);expect(waits).toEqual([7000,4000,8000]);
 });
 it('gives up after five retries, never retries other errors, and stops when cancelled',async()=>{
  const waits:number[]=[];let calls=0;
  await expect(retryRateLimited(async()=>{calls++;throw limited();},{wait:async ms=>{waits.push(ms);}})).rejects.toMatchObject({status:429});
  expect(calls).toBe(6);expect(waits).toEqual([2000,4000,8000,16000,30000]);
  calls=0;
  await expect(retryRateLimited(async()=>{calls++;throw new ApiError('invalid_input','bad',422);},{wait:async()=>undefined})).rejects.toMatchObject({status:422});
  expect(calls).toBe(1);
  let stop=false;calls=0;
  await expect(retryRateLimited(async()=>{calls++;throw limited();},{stopped:()=>stop,wait:async()=>{stop=true;}})).rejects.toMatchObject({status:429});
  expect(calls).toBe(1);
 });
 it('explains a request limit in Korean instead of the raw English text',()=>{
  expect(describeUploadError(limited())).toBe('요청 한도에 걸렸습니다. 잠시 후 다시 시도하세요.');
  expect(describeUploadError(new ApiError('rate_limited','Request limit reached; retry after the indicated delay',429))).not.toMatch(/Request limit/);
 });
});

describe('POST /api/agent-vault/uploads/:id/batch',()=>{
 let dir:string,app:FastifyInstance,staging:string;
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-vault-batch-'));staging=join(dir,'private','tmp','agent-vault-uploads');
  const service=new AgentVaultService(fakeVault,{uploads:{stagingDir:staging,backupDir:join(dir,'backups')}});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}}):reply.code(error instanceof Error&&error.name==='ZodError'?422:(error as {statusCode?:number}).statusCode??500).send({error:{code:'invalid_input',message:error instanceof Error?error.message:String(error)}}));
  registerAgentVaultRoutes(app,{service,auth:fakeAuth});await app.ready();
 });
 afterAll(async()=>{await app?.close();if(dir)await rm(dir,{recursive:true,force:true});});
 const call=async(method:'POST'|'DELETE',url:string,body?:unknown,agent=false)=>{
  const reply=await app.inject({method,url,...body===undefined?{}:{payload:body as object},headers:agent?{'x-test-agent':'1'}:{}});
  return {status:reply.statusCode,body:reply.json() as Record<string,any>};
 };
 const start=async(files:number,bytes:number)=>{const started=await call('POST','/api/agent-vault/uploads',{files,bytes});expect(started.status).toBe(200);return started.body.id as string;};
 const batch=(id:string,items:unknown[],agent=false)=>call('POST','/api/agent-vault/uploads/'+id+'/batch',{items},agent);

 it('takes many small files and the chunks of a big file in one request, with the session totals',async()=>{
  const notes=Array.from({length:300},(_,index)=>({path:'projects/p/wiki/n'+index+'.md',text:'# Note '+index+'\n\n본문 '+index+'\n'}));
  const big=Buffer.alloc(1_200_000,98);
  const total=notes.reduce((sum,note)=>sum+Buffer.byteLength(note.text),0)+big.length+0;
  const id=await start(302,total);
  const first=await batch(id,[...notes.map(note=>({path:note.path,offset:0,total:Buffer.byteLength(note.text),data:b64(note.text),lastModified:1_700_000_000_000})),{path:'empty.md',offset:0,total:0,data:''}]);
  expect(first.status,JSON.stringify(first.body).slice(0,300)).toBe(200);
  expect(first.body.received).toEqual({files:301,complete:301,bytes:total-big.length});
  const chunk=agentVaultUploadLimits.chunkBytes;
  // A 512 KiB chunk fills a request (at most 640 KiB of file bytes), so the big file goes one chunk per batch.
  let second:Awaited<ReturnType<typeof batch>>|undefined;
  for(const offset of [0,chunk,2*chunk]){second=await batch(id,[{path:'big.md',offset,total:big.length,data:b64(big.subarray(offset,offset+chunk))}]);expect(second.status,JSON.stringify(second.body)).toBe(200);}
  expect(second!.body.received).toEqual({files:302,complete:302,bytes:total});
  expect(await readFile(join(staging,id,'files','projects/p/wiki/n7.md'),'utf8')).toBe(notes[7]!.text);
  expect((await readFile(join(staging,id,'files','big.md'))).equals(big)).toBe(true);
  // More files or bytes than announced are refused, as for /chunks.
  expect((await batch(id,[{path:'extra.md',offset:0,total:1,data:b64('x')}])).status).toBe(422);
  await call('DELETE','/api/agent-vault/uploads/'+id);
 });

 it('keeps the chunk rules per item: path safety, file types, order; items before a refused one stay received',async()=>{
  const id=await start(10,1000);
  for(const path of ['../escape.md','/abs.md','a\u0000b.md','a\\b.md','C:/x.md','a/./b.md'])expect((await batch(id,[{path,offset:0,total:1,data:b64('x')}])).status,path).toBe(422);
  const hidden=await batch(id,[{path:'ok.md',offset:0,total:2,data:b64('ok')},{path:'.git/config.md',offset:0,total:1,data:b64('x')},{path:'later.md',offset:0,total:1,data:b64('x')}]);
  expect(hidden.status).toBe(422);expect(hidden.body.error.details).toMatchObject({item:1,accepted:1,path:'.git/config.md'});
  for(const path of ['image.png','node_modules/p/i.md','.agent-vault/memory.db-wal'])expect((await batch(id,[{path,offset:0,total:1,data:b64('x')}])).status,path).toBe(422);
  const order=await batch(id,[{path:'part.md',offset:0,total:4,data:b64('ab')},{path:'part.md',offset:3,total:4,data:b64('d')}]);
  expect(order.status).toBe(409);expect(order.body.error.details).toMatchObject({expectedOffset:2,item:1});
  expect((await batch(id,[{path:'Ok.md',offset:0,total:1,data:b64('x')}])).status).toBe(422);// differs from ok.md only in case
  const view=await batch(id,[{path:'part.md',offset:2,total:4,data:b64('cd')}]);
  expect(view.status).toBe(200);expect(view.body.received).toMatchObject({files:2,complete:2,bytes:6});
  expect((await batch(id,[{path:'agent.md',offset:0,total:1,data:b64('x')}],true)).status).toBe(403);// owner only
  await call('DELETE','/api/agent-vault/uploads/'+id);
 });

 it('refuses batches over the item, byte and body limits before writing anything',async()=>{
  const id=await start(1000,agentVaultUploadLimits.totalBytes);
  const many=Array.from({length:agentVaultUploadLimits.batchItems+1},(_,index)=>({path:'m'+index+'.md',offset:0,total:1,data:b64('x')}));
  expect((await batch(id,many)).status).toBe(422);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/batch',{items:[]})).status).toBe(422);
  const piece=Buffer.alloc(50*1024,99);
  const heavy=Array.from({length:13},(_,index)=>({path:'h'+index+'.md',offset:0,total:piece.length,data:b64(piece)}));// 650 KiB of file bytes in a body under the body limit
  expect((await batch(id,heavy)).status).toBe(422);
  const oversized=await app.inject({method:'POST',url:'/api/agent-vault/uploads/'+id+'/batch',headers:{'content-type':'application/json'},payload:JSON.stringify({items:[{path:'x.md',offset:0,total:1,data:'A'.repeat(agentVaultUploadLimits.batchBodyBytes)}]})});
  expect(oversized.statusCode).toBe(413);
  const after=await call('POST','/api/agent-vault/uploads/'+id+'/skipped',{files:[{path:'none.md',reason:'x'}]});
  expect(after.body.received).toEqual({files:0,complete:0,bytes:0});
  // The single-chunk route still works next to it.
  const chunk=await call('POST','/api/agent-vault/uploads/'+id+'/chunks',{path:'c.md',offset:0,total:3,data:b64('abc')});
  expect(chunk.status).toBe(200);expect(chunk.body.received).toMatchObject({files:1,complete:1,bytes:3});
  await call('DELETE','/api/agent-vault/uploads/'+id);
 });

 it('stages an owner-sized vault of 12,243 notes in fewer than 100 requests',async()=>{
  const files=ownerSizedVault(),total=files.reduce((sum,file)=>sum+file.size,0);
  const id=await start(files.length,total);
  const jobs=packUploadJobs(files);let requests=0;
  for(const job of jobs)for(const pieces of job.batches){
   const sent=await batch(id,pieces.map(piece=>({path:files[piece.file]!.path,offset:piece.offset,total:files[piece.file]!.size,data:b64(Buffer.alloc(piece.length,65+piece.file%26))})));
   expect(sent.status,JSON.stringify(sent.body).slice(0,300)).toBe(200);requests++;
  }
  const status=await call('POST','/api/agent-vault/uploads/'+id+'/skipped',{files:[{path:'not-there.md',reason:'x'}]});
  expect(status.body.received).toEqual({files:files.length,complete:files.length,bytes:total});
  expect(requests).toBeLessThan(100);
  await call('DELETE','/api/agent-vault/uploads/'+id);
 },120_000);
});
