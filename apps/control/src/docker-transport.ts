import {createServer} from 'node:http';
import type {SandboxRef,SandboxRuntime,ForwardHandle} from '@agent-os/contracts/runtime';
import {connectDockerStreams,DOCKER_RELAY_PORT,type DockerByteStream,type DockerStreamHandle} from '../../../packages/runtime/src/docker-stream.ts';
import type {DockerProxyService,DockerTenant} from './docker-proxy.ts';

/** A private HTTP parser, never a host listener. Tenant authority is captured from the
 * verified sandbox reference, not from HTTP headers, paths or stream payloads. */
export async function connectSandboxDocker(runtime:Pick<SandboxRuntime,'forwardPort'>,ref:SandboxRef,kind:DockerTenant['kind'],credential:string,docker:DockerProxyService):Promise<DockerStreamHandle>{
 const tenant:DockerTenant={kind,id:ref.agentId,generation:ref.generation};
 const forward:ForwardHandle=await runtime.forwardPort(ref,{serviceId:'agent-os-docker',port:DOCKER_RELAY_PORT});
 const server=createServer({maxHeaderSize:16384},(request,response)=>{void docker.requestHandler(()=>tenant)(request,response).catch(()=>response.destroy());});
 server.requestTimeout=120000;server.headersTimeout=10000;
 server.on('upgrade',(request,socket,head)=>{void docker.upgrade(tenant,request,socket,head).catch(()=>socket.destroy());});
 const streams=new Set<DockerByteStream>();
 const transport=connectDockerStreams(forward.localPort,credential,stream=>{streams.add(stream);stream.once('close',()=>streams.delete(stream));server.emit('connection',stream);});
 try{await transport.ready;}catch(error){await transport.close();await forward.close();throw error;}
 return {async close(){await transport.close();for(const stream of streams)stream.destroy();server.closeAllConnections();await forward.close();}};
}
