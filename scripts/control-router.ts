import {createConnection,createServer,type Server,type Socket} from 'node:net';

/*
 * The Control router (docs/zero-downtime-update.md §1): owns 127.0.0.1:<controlPort> and joins every new TCP connection to the active
 * Control generation's internal port. A connection stays with the generation it was joined to for its whole life (HTTP keep-alive,
 * SSE, WebSocket), so switching the target never cuts a request or a stream: only new connections go to the new generation. A draining
 * generation closes its connections after each response (Connection: close), so clients move over on their next request.
 *
 * Layer 4 on purpose: headers, upgrades and streaming pass through untouched, and the peer Control sees is loopback as before.
 */

export interface RouterTarget {id:string;port:number}
export interface RouterStats {target:RouterTarget|null;open:Record<string,number>;accepted:number;refused:number}

export class ControlRouter {
 #server:Server|undefined;#target:RouterTarget|null=null;#open=new Map<string,Set<Socket>>();#accepted=0;#refused=0;
 constructor(private readonly options:{host?:string;port:number;onError?:(error:unknown)=>void}){}
 get target(){return this.#target;}
 /** Switches where new connections go; open ones stay where they are. */
 setTarget(target:RouterTarget|null){this.#target=target?{...target}:null;}
 /** Open client connections per generation (a draining generation's count reaching 0 is one of its exit conditions). */
 openConnections(id:string){return this.#open.get(id)?.size??0;}
 stats():RouterStats{return {target:this.#target,open:Object.fromEntries([...this.#open].map(([id,set])=>[id,set.size])),accepted:this.#accepted,refused:this.#refused};}
 async listen(){
  const server=createServer({pauseOnConnect:true},client=>this.#join(client));
  server.on('error',error=>this.options.onError?.(error));
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen({host:this.options.host??'127.0.0.1',port:this.options.port},()=>{server.off('error',reject);resolve();});});
  this.#server=server;
  const address=server.address();
  return typeof address==='object'&&address?address.port:this.options.port;
 }
 #join(client:Socket){
  const target=this.#target;
  if(!target){this.#refused++;client.destroy();return;}
  this.#accepted++;
  const set=this.#open.get(target.id)??new Set();set.add(client);this.#open.set(target.id,set);
  const upstream=createConnection({host:'127.0.0.1',port:target.port});
  const done=()=>{set.delete(client);if(!set.size&&this.#target?.id!==target.id)this.#open.delete(target.id);client.destroy();upstream.destroy();};
  upstream.once('connect',()=>{client.pipe(upstream);upstream.pipe(client);client.resume();});
  upstream.once('error',done);client.once('error',done);
  upstream.once('close',done);client.once('close',done);
  client.setNoDelay(true);upstream.setNoDelay(true);
 }
 /** Stops accepting; open connections are cut only with `force`. */
 async close(force=false){
  const server=this.#server;this.#server=undefined;
  if(force)for(const set of this.#open.values())for(const socket of set)socket.destroy();
  if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
}
