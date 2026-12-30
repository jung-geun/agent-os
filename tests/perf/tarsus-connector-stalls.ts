/** Local-only Discord benchmark: pnpm exec tsx tests/perf/tarsus-connector-stalls.ts [--assert]. */
import {once} from 'node:events';
import {Worker} from 'node:worker_threads';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Database} from '../../packages/db/src/index.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';

const worker=new Worker(new URL('./tarsus-connector-gateway.cjs',import.meta.url));
const next=async<T>()=>(await once(worker,'message',{signal:AbortSignal.timeout(10_000)}))[0] as T;
const request=<T>(message:unknown)=>{const answer=next<T>();worker.postMessage(message);return answer;};
const directory=await mkdtemp(join(tmpdir(),'tarsus-connector-'));
const assertOn=process.argv.includes('--assert');
try{
 const {port}=await next<{port:number}>();
 const store=new PrivateStore(directory);await store.initialize();
 const errors:string[]=[];
 const agent={submitExternal:async()=>({runId:'test',state:'queued',position:0}),completion:async()=>({state:'succeeded',finalText:null,errorMessage:null,question:null})} as NativeChannelGateway;
 const service=new DiscordChannelService(store,agent,{apiBase:`http://127.0.0.1:${port}`,now:()=>0,onError:error=>errors.push(String(error))});
 const dbPath=join(directory,'test.sqlite'),db=new Database(dbPath,{diagnostics:()=>{}});
 try{
  await db.sql`CREATE TABLE t (id integer PRIMARY KEY)`;
  await service.update({enabled:true,token:'fake-discord-bot-token-for-tests-only-not-a-real-token',allowedUserIds:['123456789']});
  const readyBy=Date.now()+10_000;
  while(service.status().state!=='ready'&&Date.now()<readyBy)await delay(20);
  if(service.status().state!=='ready')throw new Error(`gateway not ready: ${JSON.stringify(errors)}`);
  const report=async(label:string,minSamples:number)=>{
   await delay(400); // Observe the first heartbeat after the last work completes as well.
   const {gaps,connections}=await request<{gaps:number[];connections:number}>('report');
   const maxGap=Math.max(0,...gaps);
   console.log(JSON.stringify({label,samples:gaps.length,maxGapMs:Math.round(maxGap),gapsOver200Ms:gaps.filter(n=>n>200).length,connections,errors}));
   if(assertOn&&(gaps.length<minSamples||maxGap>200||connections!==1||errors.length||service.status().state!=='ready'))process.exitCode=1;
  };
  await request('reset');await delay(1600);await report('idle',15);

  // Actual atomic writer; provide just the session path and the optional single-file cache it uses.
  const path=join(directory,'session.json');
  const receiver={sessionFile:()=>path};
  const save=(NativeAgentService.prototype as unknown as {saveTranscript:(session:string,messages:unknown[])=>Promise<void>}).saveTranscript.bind(receiver);
  const messages=Array.from({length:32},(_,i)=>({role:'user',content:String(i).padEnd(1024*1024,'x')}));
  const transcriptLoad=async()=>{
   let iterations=0,maxSaveMs=0;const until=performance.now()+5000;
   while(performance.now()<until){
    const started=performance.now();await save('test',messages);
    maxSaveMs=Math.max(maxSaveMs,performance.now()-started);iterations++;await delay(10);
   }
   if((await stat(path)).size<32*1024*1024)throw new Error('missing transcript data');
   console.log(JSON.stringify({iterations,maxSaveMs:Math.round(maxSaveMs)}));
  };
  const lockedWrite=async(id:number)=>{
   await delay(300);await request({lock:dbPath,duration:1500});
   const started=performance.now();await db.sql`INSERT INTO t (id) VALUES (${id})`;
   console.log(JSON.stringify({statementMs:Math.round(performance.now()-started)}));
  };
  await request('reset');await transcriptLoad();await report('transcript',35);
  await request('reset');await lockedWrite(1);await report('sqlite-lock',18);
  await request('reset');await Promise.all([transcriptLoad(),lockedWrite(2)]);await report('combined',35);
  if((await db.sql`SELECT id FROM t ORDER BY id`).map(row=>row.id).join()!=='1,2')throw new Error('SQLite writes did not commit exactly once');
 }finally{await Promise.all([db.close(),service.close()]);}
}finally{await worker.terminate();await rm(directory,{recursive:true,force:true});}
