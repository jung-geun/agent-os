import {randomBytes} from 'node:crypto';
import {createServer,createConnection,type Socket} from 'node:net';
import {createServer as httpServer,request as httpRequest} from 'node:http';
import {establishRelay} from '../../packages/runtime/src/relay-protocol.ts';
import {afterEach,describe,it,expect,vi} from 'vitest';
import {DockerByteStream,dockerRelayToken,listenSandboxDocker,connectDockerStreams} from '../../packages/runtime/src/docker-stream.ts';

import {DockerProxyService} from '../../apps/control/src/docker-proxy.ts';
import {integrationFixture,seedAgent} from './fixtures.ts';
import {agentServices} from './services.ts';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const cleanup:(()=>void)[]=[];
afterEach(()=>{for(const close of cleanup.splice(0))close();});
async function streams(){
 const accepted=Promise.withResolvers<Socket>(),listener=createServer({allowHalfOpen:true},socket=>accepted.resolve(socket));cleanup.push(()=>listener.close());
 const bound=Promise.withResolvers<void>();listener.listen(0,'127.0.0.1',bound.resolve);await bound.promise;
 const address=listener.address();if(!address||typeof address==='string')throw new Error('Missing listener');
 const client=createConnection({host:'127.0.0.1',port:address.port,allowHalfOpen:true}),server=await accepted.promise;cleanup.push(()=>{client.destroy();server.destroy();});
 const key=dockerRelayToken(randomBytes(32).toString('base64url'));
 const channels=await Promise.all([establishRelay(server,key,'plugin'),establishRelay(client,key,'control')]);
 const pair=channels.map(channel=>new DockerByteStream(channel)) as [DockerByteStream,DockerByteStream];cleanup.push(()=>pair.forEach(stream=>stream.destroy()));return pair;
}
/** Reads one direction to its end and keeps the other open (a plain `for await` closes both on Node 24.24+). */
async function collect(stream:DockerByteStream){const chunks:Buffer[]=[];for await(const chunk of stream.iterator({destroyOnReturn:false}))chunks.push(Buffer.from(chunk));return Buffer.concat(chunks);}
describe('sandbox Docker authenticated byte transport',()=>{
 it('domain separates Docker credentials from general relay authority',()=>{const credential=randomBytes(32).toString('base64url');expect(dockerRelayToken(credential)).not.toBe(credential);expect(dockerRelayToken(credential)).not.toBe(dockerRelayToken(credential+'x'));});
 it('streams binary input with bounded credit, preserves half-close and delayed output',async()=>{
  const [sandbox,control]=await streams(),input=randomBytes(2*1024*1024+17),output=randomBytes(512*1024+3);
  const received=collect(control);sandbox.end(input);expect(await received).toEqual(input);
  const response=collect(sandbox);control.end(output);expect(await response).toEqual(output);
 },15000);
 it('retains tenant workloads on stop and deletes every generation only on agent archive',async()=>{
  const f=await integrationFixture();try{const agent=await seedAgent(f),agents=await agentServices(f),docker=new DockerProxyService({db:f.db});agents.dependencies.docker=docker;const remove=vi.spyOn(docker,'removeTenant').mockResolvedValue(undefined);
   for(const generation of ['1','2'])await f.db.sql`INSERT INTO docker_tenants(tenant,generation,kind,tenant_id) VALUES(${'agent:'+agent.id},${generation},'agent',${agent.id})`;
   await agents.action(f.owner,agent.id,{action:'stop'});expect(remove).not.toHaveBeenCalled();
   await agents.action(f.owner,agent.id,{action:'archive'});expect(remove.mock.calls.map(([tenant])=>tenant)).toEqual([{kind:'agent',id:agent.id,generation:'1'},{kind:'agent',id:agent.id,generation:'2'}]);
  }finally{await f.close();}
 });
 it('maintains idle reverse streams across rapid sequential and concurrent CLI connections',async()=>{
  const root=await mkdtemp(join(tmpdir(),'docker-relay-')),socketPath=join(root,'docker.sock'),token=randomBytes(32).toString('base64url');
  const sandbox=await listenSandboxDocker(()=>token,{socketPath,port:0}),server=httpServer((_request,response)=>response.end('ok'));
  const transport=connectDockerStreams(sandbox.port,token,stream=>server.emit('connection',stream));
  const call=()=>{const done=Promise.withResolvers<string>();const request=httpRequest({socketPath,path:'/_ping',agent:false},response=>{let body='';response.setEncoding('utf8');response.on('data',chunk=>body+=chunk);response.once('end',()=>done.resolve(body));response.once('error',done.reject);});request.once('error',done.reject);request.end();return done.promise;};
  try{await transport.ready;for(let index=0;index<50;index++)expect(await call()).toBe('ok');expect(await Promise.all(Array.from({length:12},call))).toEqual(Array(12).fill('ok'));}
  finally{await transport.close();await sandbox.close();server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});}
 },20000);
 it('parses HTTP upgrades and carries binary exec output after a split request body',async()=>{
  const [sandbox,control]=await streams();
  const server=httpServer();cleanup.push(()=>server.close());
  const upgraded=Promise.withResolvers<{head:Buffer;url:string|undefined}>();
  server.on('upgrade',(request,socket,head)=>{upgraded.resolve({head,url:request.url});socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');socket.end(Buffer.from([0,1,2,255]));});server.emit('connection',control);
  const bytes=collect(sandbox);sandbox.write('POST /exec/owned/start HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 2\r\n\r\n');sandbox.end('{}');
  expect((await upgraded.promise).url).toBe('/exec/owned/start');const output=await bytes;expect(output.subarray(-4)).toEqual(Buffer.from([0,1,2,255]));expect(output.toString()).toContain('101 UPGRADED');
 },10000);
 it('closes a consumer when the authenticated channel is lost',async()=>{const [sandbox,control]=await streams(),closed=Promise.withResolvers<void>();control.once('close',closed.resolve);sandbox.destroy();await closed.promise;expect(control.destroyed).toBe(true);});
});
