/** Local-only Discord gateway heartbeat benchmark. Run with pnpm exec tsx tests/perf/tarsus-connector-stalls.ts. */
import {Worker} from 'node:worker_threads';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {Database} from '../../packages/db/src/index.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {transcriptEntries} from '../../apps/control/src/native-transcript-cache.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';

const worker=new Worker(new URL('./tarsus-connector-gateway.cjs',import.meta.url));
const next=()=>new Promise<any>((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject);});
const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const directory=await mkdtemp(join(tmpdir(),'tarsus-connector-'));
const {port}=await next();
const store=new PrivateStore(directory);await store.initialize();
const errors:string[]=[];
const agent={submitExternal:async()=>({runId:'test',state:'queued',position:0}),completion:async()=>({state:'succeeded',finalText:null,errorMessage:null,question:null})} as NativeChannelGateway;
const service=new DiscordChannelService(store,agent,{apiBase:`http://127.0.0.1:${port}`,now:()=>0,onError:error=>errors.push(String(error))});
try{
 await service.update({enabled:true,token:'fake-discord-bot-token-for-tests-only-not-a-real-token',allowedUserIds:['123456789']});
 const deadline=Date.now()+10000;
 while(service.status().state!=='ready'&&Date.now()<deadline)await delay(20);
 if(service.status().state!=='ready')throw new Error(`gateway not ready: ${JSON.stringify(errors)}`);
 const report=async(label:string)=>{const answer=next();worker.postMessage('report');const {gaps}=await answer;console.log(JSON.stringify({label,samples:gaps.length,maxGapMs:Math.round(Math.max(0,...gaps)),gapsOver200Ms:gaps.filter((n:number)=>n>200).length}));};
 await delay(2000);await report('idle');
 const reset=next();worker.postMessage('reset');await reset;
 // 32 MiB of distinct strings, above the cache budget: real production serializer on each save.
 const messages=Array.from({length:32},(_,i)=>({role:'user',content:String(i).padEnd(1024*1024,'x')}));
 let iterations=0,maxWorkMs=0;const start=performance.now();
 while(performance.now()-start<5000){const t=performance.now();transcriptEntries(messages,[],value=>value);maxWorkMs=Math.max(maxWorkMs,performance.now()-t);iterations++;await delay(10);}
 await delay(500);await report('transcript');console.log(JSON.stringify({iterations,maxWorkMs:Math.round(maxWorkMs),errors}));
 const dbPath=join(directory,'test.sqlite');const db=new Database(dbPath);
 try{
  await db.sql`CREATE TABLE t (id integer)`;
  const resetDb=next();worker.postMessage('reset');await resetDb;await delay(300);
  const locked=next();worker.postMessage({lock:dbPath,duration:1500});await locked;
  const started=performance.now();await db.sql`INSERT INTO t (id) VALUES (1)`;
  const statementMs=performance.now()-started;await delay(500);await report('sqlite-lock');
  console.log(JSON.stringify({statementMs:Math.round(statementMs)}));
  // The independent mock client demonstrates a worker timer, not a production connector or its delivery guarantees.
  await service.close();await delay(300);
  const mock=new Worker(new URL('./tarsus-connector-worker-client.cjs',import.meta.url),{workerData:{url:`ws://127.0.0.1:${port}`}});
  try{
   const first=await new Promise<{ready?:boolean;error?:boolean;closed?:boolean}>((resolve,reject)=>{mock.once('message',resolve);mock.once('error',reject);});
   if(!first.ready)throw new Error('worker mock did not connect');
   const resetWorker=next();worker.postMessage('reset');await resetWorker;await delay(300);
   const lockWorker=next();worker.postMessage({lock:dbPath,duration:1500});await lockWorker;
   const workerStarted=performance.now();await db.sql`INSERT INTO t (id) VALUES (2)`;
   const workerStatementMs=performance.now()-workerStarted;await delay(500);await report('sqlite-lock-mock-worker');
   console.log(JSON.stringify({workerStatementMs:Math.round(workerStatementMs)}));
  }finally{await mock.terminate();}
 }finally{await db.close();}
}finally{await service.close();worker.postMessage('close');await worker.terminate();await rm(directory,{recursive:true,force:true});}
