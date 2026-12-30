import {createServer,type Socket} from 'node:net';
import {create} from '@bufbuild/protobuf';
import {TcpForwardFrameSchema,type TcpForwardFrame} from '@nvidia/openshell-sdk/raw';
import type {OpenShellClient} from '@nvidia/openshell-sdk';
import type {ForwardHandle,SandboxRef} from '@agent-os/contracts/runtime';
import {AppError} from '@agent-os/contracts';

export interface ForwardTarget {serviceId:string;port:number}
/** Validated sandbox-loopback forward target; the host listener is always an ephemeral 127.0.0.1 port. */
export function forwardTarget(input:ForwardTarget):ForwardTarget{
 if(!/^[a-z][a-z0-9-]{0,62}$/.test(input.serviceId)||!Number.isInteger(input.port)||input.port<1||input.port>65535)throw new AppError('invalid_input','Invalid sandbox forward target',422);
 return {serviceId:input.serviceId,port:input.port};
}
/** OpenShell0.1.6 curated forward incorrectly emits workspaceScope where TcpForwardInit requires workspace. */
export async function forwardSandboxPort(client:Pick<OpenShellClient,'sandbox'|'raw'>,ref:SandboxRef,requested:ForwardTarget):Promise<ForwardHandle>{
 const target=forwardTarget(requested);
 const sockets=new Set<Socket>(),controllers=new Set<AbortController>(),tasks=new Set<Promise<void>>();let closing=false;
 const server=createServer({allowHalfOpen:true},socket=>{
  sockets.add(socket);socket.on('error',()=>{});const controller=new AbortController();controllers.add(controller);socket.once('close',()=>{sockets.delete(socket);controller.abort();});
  const task=(async()=>{
   const session=await client.sandbox.createSshSession(ref.name,{workspace:ref.workspace});
   if(session.sandboxId!==ref.id)throw new AppError('runtime_identity_mismatch','Forward authorization identity changed',409);
   async function* input():AsyncIterable<TcpForwardFrame>{
    yield create(TcpForwardFrameSchema,{payload:{case:'init',value:{sandbox:ref.name,workspace:ref.workspace,serviceId:target.serviceId,target:{case:'tcp',value:{host:'127.0.0.1',port:target.port}},authorizationToken:session.token}}});
    // The end of what the client sends leaves the socket open for the answer (a plain `for await` closes it on Node 24.24+); stopping early closes it.
    let ended=false;
    try{
     for await(const bytes of socket.iterator({destroyOnReturn:false})){const data=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);for(let offset=0;offset<data.length;offset+=65536)yield create(TcpForwardFrameSchema,{payload:{case:'data',value:data.subarray(offset,offset+65536)}});}
     ended=true;
    }finally{if(!ended)socket.destroy();}
   }
   try{
    for await(const frame of client.raw.forwardTcp(input(),{signal:controller.signal})){
     if(frame.payload.case!=='data')continue;
     if(!socket.write(frame.payload.value)){const drained=Promise.withResolvers<void>();const finish=()=>{socket.off('drain',finish);socket.off('close',finish);drained.resolve();};socket.once('drain',finish);socket.once('close',finish);await drained.promise;}
    }
    socket.end();
   }finally{await client.sandbox.revokeSshSession(session.token,{allowMissing:true}).catch(()=>{});}
  })().catch(error=>{if(!closing&&!controller.signal.aborted)socket.destroy(error instanceof Error?error:new Error('Runner forward failed'));else socket.destroy();}).finally(()=>{controllers.delete(controller);tasks.delete(task);});tasks.add(task);
 });
 const listening=Promise.withResolvers<void>();server.once('error',listening.reject);server.listen(0,'127.0.0.1',listening.resolve);await listening.promise;const address=server.address();if(!address||typeof address==='string')throw new AppError('runtime_unavailable','Forward listener did not bind',503);
 let teardown:Promise<void>|undefined;
 return {localPort:address.port,close(){return teardown??=(async()=>{closing=true;for(const c of controllers)c.abort();for(const socket of sockets)socket.destroy();const done=Promise.withResolvers<void>();server.close(error=>error?done.reject(error):done.resolve());await done.promise;await Promise.allSettled(tasks);})();}};
}
