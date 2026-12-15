import {randomUUID} from 'node:crypto';
import {mkdtemp,appendFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WebSocket,WebSocketServer} from 'ws';
import {afterEach,describe,expect,it} from 'vitest';
import {RunnerFrame} from '@agent-os/contracts';
import type {RunnerActiveRun,SandboxRuntime,SandboxRef,RunnerEventRecord} from '@agent-os/contracts/runtime';
import {RunnerClient,type RunnerClientOptions} from '../../apps/control/src/runner-client.ts';
import type {ToolRequest} from '../../packages/runner/src/storage.ts';

interface TransportFixture{
 client:RunnerClient;active:RunnerActiveRun;acknowledgements:number[];resultEpochs:number[];
 readonly connections:number;readonly outcome:Record<string,unknown>|undefined;
 events(count:number):void;tool():void;disconnect():void;dropNextResult():void;close():Promise<void>;
}
// A real loopback transport with an authoritative outbox, cumulative ACKs and
// epoch fencing, not an echo of the client's request or handler result.
async function transport(options:RunnerClientOptions):Promise<TransportFixture>{
 const ref:SandboxRef={agentId:randomUUID(),id:randomUUID(),name:'runner-reconnect-test',workspace:'default',generation:1};
 const active:RunnerActiveRun={runId:randomUUID(),sessionId:randomUUID(),leaseEpoch:1,state:'running',lastSourceSeq:0,ackSourceSeq:0,quiescent:false};
 const server=new WebSocketServer({port:0,host:'127.0.0.1'});
 const listening=Promise.withResolvers<void>();server.once('listening',listening.resolve);server.once('error',listening.reject);await listening.promise;
 const address=server.address();if(typeof address==='string'||!address)throw new Error('Expected loopback address');
 let connections=0,published=false,dropResult=false;
 const events:RunnerEventRecord[]=[],acknowledgements:number[]=[],resultEpochs:number[]=[];
 let tool:ToolRequest|undefined,outcome:Record<string,unknown>|undefined;
 const send=(socket:WebSocket,type:string,payload:Record<string,unknown>,sourceSeq=0)=>socket.send(JSON.stringify({protocol:1,sandboxId:ref.id,generation:ref.generation,runId:active.runId,leaseEpoch:active.leaseEpoch,sourceSeq,type,payload}));
 const publish=()=>{
  if(!published)return;
  for(const socket of server.clients){
   if(socket.readyState!==WebSocket.OPEN)continue;
   for(const record of events)if(record.sourceSeq>active.ackSourceSeq)send(socket,'event',{event:record.event},record.sourceSeq);
   if(tool&&!outcome)send(socket,'tool.request',{...tool,leaseEpoch:active.leaseEpoch});
  }
 };
 server.on('connection',socket=>{
  connections++;
  socket.on('message',bytes=>{
   const frame=RunnerFrame.parse(JSON.parse(bytes.toString()));
   const reply=(result:unknown)=>send(socket,frame.type,{replyTo:frame.payload.requestId,result});
   if(frame.type==='run.inspect'){reply({...active});return;}
   if(frame.leaseEpoch!==active.leaseEpoch){send(socket,frame.type,{replyTo:frame.payload.requestId,error:{code:'stale_execution_epoch',message:'Wrong epoch'}});return;}
   if(frame.type==='event.ack'){
    const seq=Number(frame.payload.sourceSeq);active.ackSourceSeq=Math.max(active.ackSourceSeq,seq);acknowledgements.push(seq);reply({ok:true});
   }else if(frame.type==='run.adopt'){
    active.leaseEpoch=Number(frame.payload.newEpoch);reply({...active});
   }else if(frame.type==='tool.request')reply({ok:true});
   else if(frame.type==='tool.result'){
    if(dropResult){dropResult=false;socket.terminate();return;}
    outcome={result:frame.payload.result,error:frame.payload.error};resultEpochs.push(frame.leaseEpoch);reply({ok:true});
   }else throw new Error('Unexpected command '+frame.type);
  });
 });
 // Exercise actual daemon-style resend against real sockets. Fake timers cannot
 // drive the platform I/O and reconnect ordering under test.
 const timer=setInterval(publish,10);
 const unsupported=async():Promise<never>=>{throw new Error('Not used by runner transport regression');};
 const runtime:SandboxRuntime={create:unsupported,inspect:unsupported,start:unsupported,stop:unsupported,remove:unsupported,openTerminal:unsupported,async *exec(){throw new Error('Not used');},forwardRunner:async()=>({localPort:address.port,close:async()=>{}}),forwardPort:unsupported,applyNetworkPolicy:unsupported};
 const client=new RunnerClient(runtime,ref,{agentId:ref.agentId,sandboxId:ref.id,generation:1,credential:randomUUID()},options);
 await client.inspect();
 return {
  client,active,acknowledgements,resultEpochs,
  get connections(){return connections;},get outcome(){return outcome;},
  events(count:number){for(let sourceSeq=1;sourceSeq<=count;sourceSeq++)events.push({sandboxId:ref.id,generation:1,runId:active.runId,sourceSeq,event:{type:'message.delta',payload:{text:String(sourceSeq)}}});active.lastSourceSeq=count;published=true;publish();},
  tool(){tool={requestId:randomUUID(),runId:active.runId,leaseEpoch:active.leaseEpoch,name:'sandbox_exec',args:{command:'append proof'},phase:'execute',state:'pending'};published=true;publish();},
  disconnect(){for(const socket of server.clients)socket.terminate();},
  dropNextResult(){dropResult=true;},
  async close(){clearInterval(timer);await client.close();for(const socket of server.clients)socket.terminate();const closed=Promise.withResolvers<void>();server.close(error=>error?closed.reject(error):closed.resolve());await closed.promise;},
 };
}

describe('runner outbox durability across real WebSocket reconnects',()=>{
 const cleanup:(()=>Promise<void>)[]=[];
 afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
 it('stops the failed socket batch before later events and replays in durable order',async()=>{
  const attempted:number[]=[],durable:number[]=[];let failed=false;
  let fixture:TransportFixture;
  fixture=await transport({onToolRequest:async()=>{throw new Error('No tool expected');},onEvent:async record=>{
   attempted.push(record.sourceSeq);
   if(record.sourceSeq===2&&!failed){failed=true;throw new Error('Durable store temporarily unavailable');}
   durable.push(record.sourceSeq);await fixture.client.ack(record.runId,record.sourceSeq);
  }});
  cleanup.push(()=>fixture.close());fixture.events(3);
  await expect.poll(()=>fixture.active.ackSourceSeq).toBe(3);
  expect(attempted).toEqual([1,2,2,3]);expect(durable).toEqual([1,2,3]);
  expect(fixture.acknowledgements).toEqual([1,2,3]);expect(fixture.connections).toBeGreaterThanOrEqual(2);
 });
 it('keeps a live tool invocation through disconnect and adoption, then delivers its original outcome at the adopted epoch',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'agent-os-tool-reconnect-'));cleanup.push(()=>rm(directory,{recursive:true,force:true}));
  const proof=join(directory,'proof'),release=Promise.withResolvers<void>();let calls=0;
  const fixture=await transport({onEvent:async()=>{throw new Error('No event expected');},onToolRequest:async()=>{
   calls++;await release.promise;await appendFile(proof,'original invocation\n');return {proof:await readFile(proof,'utf8')};
  }});
  cleanup.push(()=>fixture.close());fixture.tool();await expect.poll(()=>calls).toBe(1);
  fixture.disconnect();await expect.poll(()=>fixture.connections).toBeGreaterThanOrEqual(2);
  await fixture.client.adopt(fixture.active.runId,1,2,randomUUID());
  release.resolve();await expect.poll(()=>fixture.outcome).toEqual({result:{proof:'original invocation\n'},error:undefined});
  expect(calls).toBe(1);expect(fixture.resultEpochs).toEqual([2]);expect(await readFile(proof,'utf8')).toBe('original invocation\n');
 });
 it('retains a completed outcome if the result RPC disconnects before durable acceptance',async()=>{
  let calls=0;
  const fixture=await transport({onEvent:async()=>{throw new Error('No event expected');},onToolRequest:async()=>({invocation:++calls})});
  cleanup.push(()=>fixture.close());fixture.dropNextResult();fixture.tool();
  await expect.poll(()=>fixture.outcome).toEqual({result:{invocation:1},error:undefined});
  expect(calls).toBe(1);expect(fixture.connections).toBeGreaterThanOrEqual(2);
 });
});
