import {createHmac} from 'node:crypto';
import {Duplex} from 'node:stream';
import {createServer,createConnection,type Socket,type Server} from 'node:net';
import {chmod,lstat,unlink} from 'node:fs/promises';
import {establishRelay,type RelayChannel} from './relay-protocol.ts';

export const DOCKER_RELAY_PORT=18794;
export const DOCKER_SOCKET='/sandbox/work/state/docker.sock';
export interface DockerStreamHandle{close():Promise<void>}
export interface DockerStreamConnection extends DockerStreamHandle{ready:Promise<void>}
export interface DockerSandboxListener extends DockerStreamHandle{port:number}
/** Domain separation: possession of this credential grants only one bound Docker tenant. */
export const dockerRelayToken=(credential:string)=>createHmac('sha256',credential).update('agent-os-docker-stream-v1').digest('base64url');
const CHUNK=48*1024;
/** One authenticated connection carries one HTTP connection, including hijacked exec bytes.
 * Stop-and-wait credit keeps the producer bounded by the consumer's stream backpressure. */
export class DockerByteStream extends Duplex{
 private timeoutMs=0;private timeoutTimer?:NodeJS.Timeout;
 private pending?:{done:(error?:Error|null)=>void;timer:NodeJS.Timeout};private credit=false;private receiving=false;
 constructor(readonly channel:RelayChannel){super({allowHalfOpen:true,highWaterMark:CHUNK});this.on('error',()=>{});channel.onMessage(message=>{this.touch();try{
  if(message.kind==='data'){if(this.receiving||typeof message.body!=='string'||message.body.length>CHUNK*4/3)throw new Error('Invalid Docker data frame');const data=Buffer.from(message.body,'base64');if(!data.length||data.length>CHUNK||data.toString('base64')!==message.body)throw new Error('Invalid Docker bytes');this.receiving=true;this.credit=true;const ready=this.push(data);if(ready)this.ack();}
  else if(message.kind==='ack'){if(message.body!==null||!this.pending)throw new Error('Unexpected Docker credit');const pending=this.pending;this.pending=undefined;clearTimeout(pending.timer);pending.done();}
  else if(message.kind==='end'){if(message.body!==null||this.readableEnded)throw new Error('Invalid Docker end');this.push(null);}
  else if(message.kind==='close'){this.destroy();}
  else throw new Error('Unexpected Docker frame');
 }catch(error){this.destroy(error as Error);}});void channel.closed.then(()=>this.destroy());}
 private ack(){if(this.credit&&this.channel.open){this.credit=false;this.receiving=false;this.channel.send('ack',null);}}
 _read(){this.ack();}
 setTimeout(timeout:number,callback?:()=>void){this.timeoutMs=timeout;if(callback)this.once('timeout',callback);this.touch();return this;}
 setNoDelay(){return this;}
 setKeepAlive(){return this;}
 private touch(){clearTimeout(this.timeoutTimer);if(this.timeoutMs>0){this.timeoutTimer=setTimeout(()=>this.emit('timeout'),this.timeoutMs);this.timeoutTimer.unref();}}
 _write(chunk:Buffer,_encoding:BufferEncoding,done:(error?:Error|null)=>void){this.touch();let offset=0;const send=(error?:Error|null)=>{if(error){done(error);return;}if(offset>=chunk.length){done();return;}if(!this.channel.open){done(new Error('Docker transport closed'));return;}const part=chunk.subarray(offset,offset+CHUNK);offset+=part.length;const timer=setTimeout(()=>this.destroy(new Error('Docker transport credit timed out')),30000);this.pending={done:send,timer};try{this.channel.send('data',part.toString('base64'));}catch(error){this.destroy(error as Error);}};send();}
 _final(done:(error?:Error|null)=>void){try{this.channel.send('end',null);done();}catch(error){done(error as Error);}}
 _destroy(error:Error|null,done:(error?:Error|null)=>void){clearTimeout(this.timeoutTimer);const pending=this.pending;this.pending=undefined;if(pending){clearTimeout(pending.timer);pending.done(error??new Error('Docker transport closed'));}if(this.channel.open){try{this.channel.send('close',null);}catch{}this.channel.close();}done(error);}
}
/** Sandbox listener only. Control always connects outward over OpenShell's authenticated forward.
 * No host engine socket, endpoint, owner credential or tenant selector exists in the sandbox. */
export async function listenSandboxDocker(credential:()=>string,options:{socketPath?:string;port?:number}={}):Promise<DockerSandboxListener>{
 const socketPath=options.socketPath??DOCKER_SOCKET;
 const sockets=new Set<Socket>(),idle=new Set<RelayChannel>(),waiting=new Map<Socket,NodeJS.Timeout>();let closing=false;
 const pair=(socket:Socket,channel:RelayChannel)=>{clearTimeout(waiting.get(socket));waiting.delete(socket);idle.delete(channel);channel.send('open',null);const stream=new DockerByteStream(channel);socket.pipe(stream).pipe(socket);socket.once('close',()=>stream.destroy());stream.once('close',()=>socket.destroy());};
 const relay=createServer({allowHalfOpen:true},socket=>{if(sockets.size>=64){socket.destroy();return;}sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));void establishRelay(socket,dockerRelayToken(credential()),'plugin').then(channel=>{if(closing){channel.close();return;}const pending=[...waiting.keys()].find(item=>!item.destroyed);if(pending)pair(pending,channel);else idle.add(channel);void channel.closed.then(()=>idle.delete(channel));},()=>{});});
 const local=createServer({allowHalfOpen:true},socket=>{if(waiting.size>=16||sockets.size>=64){socket.destroy();return;}socket.pause();sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>{sockets.delete(socket);clearTimeout(waiting.get(socket));waiting.delete(socket);});const channel=[...idle].find(item=>item.open);if(channel){pair(socket,channel);return;}waiting.set(socket,setTimeout(()=>{waiting.delete(socket);socket.destroy();},10000));});
 const closeServer=(server:Server)=>{const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());return closed.promise;};
 try{try{const stat=await lstat(socketPath);if(!stat.isSocket()||stat.uid!==process.getuid?.())throw new Error('Docker socket path has foreign ownership');await unlink(socketPath);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const relayReady=Promise.withResolvers<void>();relay.once('error',relayReady.reject);relay.listen(options.port??DOCKER_RELAY_PORT,'127.0.0.1',relayReady.resolve);await relayReady.promise;
  const localReady=Promise.withResolvers<void>();local.once('error',localReady.reject);local.listen(socketPath,localReady.resolve);await localReady.promise;await chmod(socketPath,0o600);
 }catch(error){for(const socket of sockets)socket.destroy();await Promise.all([closeServer(relay),closeServer(local)]);throw error;}
 const address=relay.address();if(!address||typeof address==='string')throw new Error('Docker relay did not bind');
 return {port:address.port,async close(){closing=true;for(const channel of idle)channel.close();for(const socket of sockets)socket.destroy();await Promise.all([closeServer(relay),closeServer(local)]);await unlink(socketPath).catch(error=>{if(error.code!=='ENOENT')throw error;});}};
}
/** Maintain four authenticated idle connections independently of active HTTP/upgrade streams. Never replay bytes. */
export function connectDockerStreams(port:number,credential:string,accept:(stream:DockerByteStream)=>void):DockerStreamConnection{
 let stopped=false;const sockets=new Set<Socket>(),tasks:Promise<void>[]=[];const stop=new AbortController();
 const ready=Promise.withResolvers<void>();void ready.promise.catch(()=>{});const deadline=setTimeout(()=>ready.reject(new Error('Sandbox Docker relay handshake timed out')),90000);void ready.promise.finally(()=>clearTimeout(deadline)).catch(()=>{});
 for(let slot=0;slot<4;slot++)tasks.push((async()=>{while(!stopped){const socket=createConnection({host:'127.0.0.1',port,allowHalfOpen:true});sockets.add(socket);let consumed=false;try{const channel=await establishRelay(socket,dockerRelayToken(credential),'control'),opened=Promise.withResolvers<void>();ready.resolve();void channel.closed.then(()=>{sockets.delete(socket);socket.destroy();});channel.onMessage(message=>{if(message.kind!=='open'||message.body!==null){channel.close();return;}consumed=true;accept(new DockerByteStream(channel));opened.resolve();});await Promise.race([channel.closed,opened.promise]);if(consumed&&sockets.size>=32)await channel.closed;}catch{}finally{if(!consumed){sockets.delete(socket);socket.destroy();}}if(!stopped&&!consumed){const delayed=Promise.withResolvers<void>();const timer=setTimeout(finish,250);function finish(){clearTimeout(timer);stop.signal.removeEventListener('abort',finish);delayed.resolve();}stop.signal.addEventListener('abort',finish,{once:true});await delayed.promise;}}})());
 return {ready:ready.promise,async close(){stopped=true;ready.reject(new Error('Sandbox Docker relay closed'));stop.abort();for(const socket of sockets)socket.destroy();await Promise.all(tasks);}};
}
