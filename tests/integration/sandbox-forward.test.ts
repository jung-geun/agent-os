import {createConnection} from 'node:net';
import {create} from '@bufbuild/protobuf';
import {TcpForwardFrameSchema,type TcpForwardFrame} from '@nvidia/openshell-sdk/raw';
import {expect,it} from 'vitest';
import {forwardSandboxPort} from '../../packages/runtime/src/forward.ts';

const data=(text:string)=>create(TcpForwardFrameSchema,{payload:{case:'data',value:Buffer.from(text)}});
/** Sends `sent`, ends its side, and returns everything that comes back until the forward ends the connection. */
const exchange=(port:number,sent:string)=>new Promise<string>((done,fail)=>{
 let got='';const socket=createConnection({host:'127.0.0.1',port,allowHalfOpen:true},()=>socket.end(sent));
 socket.setEncoding('utf8').on('data',text=>{got+=text;}).once('end',()=>done(got)).once('error',fail);
});

// Node 24.24 destroys a socket once `for await` read it to its end; the answer to a client that had finished sending was lost.
it('answers a client that ended its side first',async()=>{
 let revoked=0;
 const client={
  sandbox:{createSshSession:async()=>({sandboxId:'box-id',token:'fake-token'}),revokeSshSession:async()=>{revoked++;}},
  raw:{async *forwardTcp(input:AsyncIterable<TcpForwardFrame>){
   let text='';for await(const frame of input)if(frame.payload.case==='data')text+=Buffer.from(frame.payload.value).toString();
   await new Promise(resolve=>setTimeout(resolve,50));yield data('answer to ');yield data(text);
  }},
 } as unknown as Parameters<typeof forwardSandboxPort>[0];
 const forward=await forwardSandboxPort(client,{id:'box-id',name:'box',workspace:'default'} as Parameters<typeof forwardSandboxPort>[1],{serviceId:'web',port:8080});
 try{expect(await exchange(forward.localPort,'question')).toBe('answer to question');}finally{await forward.close();}
 expect(revoked).toBe(1);
},15_000);
