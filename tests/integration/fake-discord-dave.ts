import {createSocket,type Socket} from 'node:dgram';
import {createServer,type Server} from 'node:http';
import {randomBytes} from 'node:crypto';
import {WebSocketServer,type WebSocket} from 'ws';
import {ipDiscoveryResponse,readRtpHeader,rtpHeader,VoiceCrypto,type VoiceEncryptionMode} from '../../apps/control/src/discord-voice-rtp.ts';
import {generateKeyPair,verifyWithLabel} from '../../apps/control/src/discord-dave-crypto.ts';
import {externalProposal,proposalRefOf} from '../../apps/control/src/discord-dave-group.ts';
import * as M from '../../apps/control/src/discord-dave-mls.ts';
import {encode,TlsReader} from '../../apps/control/src/discord-dave-tls.ts';

/**
 * A Discord voice server with DAVE as protocol.md describes the voice gateway (MLS delivery service and external sender) and the
 * SFU: Identify/Ready/Select Protocol/Session Description (dave_protocol_version 1), clients_connect/client_disconnect, the external
 * sender package (25), key packages (26) → external Add proposals (27) to the pending members (no group yet) or to the members,
 * the first commit per epoch wins (28 → 29 to members, 30 Welcome to the added), ready_for_transition (23) from every member →
 * execute_transition (22), a disconnect → Remove proposal; the sole remaining member is reset (24 epoch 1, 21 transition 0).
 * UDP: IP discovery, and RTP is forwarded to the other clients re-sealed with their transport key, so what passes here is the
 * DAVE frame (recorded in `forwarded`), never the Opus inside.
 */
interface Client {
 socket:WebSocket;userId:string;ssrc:number;seq:number;maxDave:number;
 key:Buffer;crypto?:VoiceCrypto;udp?:{address:string;port:number};
 keyPackage?:M.KeyPackage;member:boolean;
}
export class FakeDaveVoiceServer {
 readonly http:Server;readonly sockets:WebSocketServer;readonly udp:Socket;
 port=0;udpPort=0;
 readonly gateway=generateKeyPair();
 readonly externalSender:M.ExternalSender={signatureKey:this.gateway.pub,credential:{type:1,identity:Buffer.from('discord-voice')}};
 readonly clients=new Map<string,Client>();
 /** Every message the clients sent: JSON frames and binary opcodes. */
 readonly received:{userId:string;op:number;d?:any;binary?:Buffer}[]=[];
 readonly forwarded:{from:string;to:string;payload:Buffer}[]=[];
 readonly transitions:{id:number;members:string[];executed:boolean}[]=[];
 /** The gateway's view of the group (protocol.md "Delivery Service"): epoch (0 = not established) and members by leaf index. */
 epoch=0n;leaves:(string|null)[]=[];
 private inflight:{ref:Buffer;message:M.MlsMessage;add?:string;remove?:number}[]=[];
 private awaiting=new Map<number,Set<string>>();
 private nextTransition=1;private nextSsrc=100;
 private readonly groupId:Buffer;
 /** Protocol version offered in Session Description. */
 daveVersion=1;
 constructor(readonly channelId:string){
  this.groupId=Buffer.alloc(8);this.groupId.writeBigUInt64BE(BigInt(channelId));
  this.http=createServer((_request,response)=>response.writeHead(404).end());
  this.sockets=new WebSocketServer({server:this.http});
  this.udp=createSocket('udp4');
  this.udp.on('message',(packet,remote)=>this.onUdp(packet,remote));
  this.sockets.on('connection',socket=>this.onConnection(socket));
 }
 async listen(){
  await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));this.port=(this.http.address() as {port:number}).port;
  await new Promise<void>(resolve=>this.udp.bind(0,'127.0.0.1',resolve));this.udpPort=this.udp.address().port;
 }
 get endpoint(){return '127.0.0.1:'+this.port;}
 async close(){for(const client of this.sockets.clients)client.terminate();await new Promise(resolve=>this.sockets.close(resolve));await new Promise(resolve=>this.http.close(resolve));this.udp.close();}
 members(){return this.leaves.filter((id):id is string=>!!id);}

 private json(client:Client,op:number,d:unknown){client.socket.send(JSON.stringify({op,d,seq:++client.seq}));}
 private binary(client:Client,op:number,payload:Buffer){
  const head=Buffer.alloc(3);head.writeUInt16BE((++client.seq)&0xffff);head[2]=op;
  client.socket.send(Buffer.concat([head,payload]));
 }

 private onConnection(socket:WebSocket){
  let client:Client|undefined;
  socket.send(JSON.stringify({op:8,d:{heartbeat_interval:5000,v:8}}));
  socket.on('message',(raw,isBinary)=>{
   if(isBinary){
    const bytes=Buffer.from(raw as Buffer);
    if(!client)return;
    this.received.push({userId:client.userId,op:bytes[0]!,binary:bytes.subarray(1)});
    try{this.onBinary(client,bytes[0]!,bytes.subarray(1));}catch(error){this.received.push({userId:client.userId,op:-1,d:String(error)});}
    return;
   }
   const frame=JSON.parse(String(raw)) as {op:number;d:any};
   if(client)this.received.push({userId:client.userId,op:frame.op,d:frame.d});
   if(frame.op===0){
    client={socket,userId:frame.d.user_id,ssrc:this.nextSsrc++,seq:0,maxDave:frame.d.max_dave_protocol_version??0,key:randomBytes(32),member:false};
    this.received.push({userId:client.userId,op:0,d:frame.d});
    this.clients.set(client.userId,client);
    this.json(client,2,{ssrc:client.ssrc,ip:'127.0.0.1',port:this.udpPort,modes:['aead_aes256_gcm_rtpsize']});
   }else if(frame.op===1&&client){
    client.crypto=new VoiceCrypto(frame.d.data.mode as VoiceEncryptionMode,client.key);
    this.json(client,4,{mode:frame.d.data.mode,secret_key:[...client.key],dave_protocol_version:client.maxDave>=1?this.daveVersion:0});
    const others=[...this.clients.values()].filter(c=>c!==client);
    if(others.length)this.json(client,11,{user_ids:others.map(c=>c.userId)});
    for(const other of others)this.json(other,11,{user_ids:[client.userId]});
    if(this.daveVersion>0)this.binary(client,25,encode(w=>M.writeExternalSender(w,this.externalSender)));
   }else if(frame.op===3&&client)socket.send(JSON.stringify({op:6,d:{t:frame.d.t}}));
   else if(frame.op===5&&client){for(const other of this.clients.values())if(other!==client)this.json(other,5,{user_id:client.userId,ssrc:client.ssrc,speaking:frame.d.speaking});}
   else if(frame.op===23&&client)this.ready(client.userId,frame.d.transition_id);
   else if(frame.op===31&&client){
    // The flagging member goes back to pending: it is removed and re-added when its new key package arrives.
    const index=this.leaves.indexOf(client.userId);
    client.member=false;
    if(index>=0)this.propose({type:3,removed:index},{remove:index});
   }
  });
  socket.on('close',()=>{if(client&&this.clients.get(client.userId)===client)this.disconnect(client);});
 }

 private onBinary(client:Client,op:number,payload:Buffer){
  if(op===26){
   const reader=TlsReader.of(payload);const kp=M.readKeyPackage(reader);reader.done();
   // Validation of protocol.md "Key Packages": basic credential = the user's id, maximal lifetime, valid signature.
   if(M.userIdOf(kp.leafNode.credential)!==client.userId)throw new Error('credential does not match the user');
   if(kp.leafNode.lifetime?.notBefore!==0n||kp.leafNode.lifetime?.notAfter!==0xffffffffffffffffn)throw new Error('lifetime must be maximal');
   if(!verifyWithLabel(kp.leafNode.signatureKey,'KeyPackageTBS',M.keyPackageTbs(kp),kp.signature))throw new Error('bad key package signature');
   client.keyPackage=kp;
   this.inflight=this.inflight.filter(p=>p.add!==client.userId);
   this.propose({type:1,keyPackage:kp},{add:client.userId});
   if(this.epoch===0n){
    // A pending member also gets the in-flight Adds of the other pending members.
    const others=this.inflight.filter(p=>p.add&&p.add!==client.userId);
    if(others.length)this.binary(client,27,encode(w=>{w.u8(0);w.vector(others,(v,p)=>M.writeMlsMessage(v,p.message));}));
   }
  }else if(op===28){
   const reader=TlsReader.of(payload);
   const commit=M.readMlsMessage(reader);
   const welcome=reader.remaining?M.readWelcome(reader):null;
   reader.done();
   const content=commit.publicMessage!.content;
   if(content.epoch!==this.epoch||content.contentType!==M.ContentType.commit)return;// a later or stale commit loses
   const refs=content.commit!.proposals.map(p=>p.ref!);
   const committed=this.inflight.filter(p=>refs.some(r=>r.equals(p.ref)));
   if(committed.length!==refs.length||!committed.length)return;
   // An established group's commit covers every unrevoked proposal; before that each pending member commits the Adds it was sent.
   if(this.epoch>0n&&committed.length!==this.inflight.length)return;
   if(committed.some(p=>p.add===client.userId))return;
   const before=new Set(this.members());
   if(this.epoch===0n)this.leaves=[client.userId];
   for(const p of committed)if(p.remove!==undefined)this.leaves[p.remove]=null;
   const added:string[]=[];
   for(const p of committed)if(p.add){const slot=this.leaves.indexOf(null);if(slot>=0)this.leaves[slot]=p.add;else this.leaves.push(p.add);added.push(p.add);}
   while(this.leaves.length&&this.leaves.at(-1)===null)this.leaves.pop();
   if(added.length&&!welcome)throw new Error('adds without a welcome');
   this.inflight=[];
   this.epoch++;
   const id=this.nextTransition++;
   const members=this.members();
   this.awaiting.set(id,new Set(members));
   this.transitions.push({id,members,executed:false});
   const head=Buffer.alloc(2);head.writeUInt16BE(id);
   const commitBytes=M.encodeMlsMessage(commit);
   // Existing members (the committer included) get the commit; the added get the Welcome.
   for(const userId of members){
    const target=this.clients.get(userId);if(!target)continue;
    target.member=true;
    if(added.includes(userId)&&!before.has(userId)&&userId!==client.userId)this.binary(target,30,Buffer.concat([head,encode(w=>M.writeWelcome(w,welcome!))]));
    else this.binary(target,29,Buffer.concat([head,commitBytes]));
   }
  }
 }
 /** An external proposal of the gateway, to the members (or the pending members before the group exists). */
 private propose(proposal:M.Proposal,meta:{add?:string;remove?:number}){
  const message=externalProposal({groupId:this.groupId,epoch:this.epoch,proposal,senderIndex:0,signaturePriv:this.gateway.priv});
  this.inflight.push({ref:proposalRefOf(message),message,...meta});
  const targets=this.epoch===0n?[...this.clients.values()].filter(c=>c.keyPackage&&c.userId!==meta.add):this.members().map(id=>this.clients.get(id)).filter((c):c is Client=>!!c);
  const payload=encode(w=>{w.u8(0);w.vector([message],M.writeMlsMessage);});
  for(const target of targets)this.binary(target,27,payload);
 }
 /** Revokes in-flight proposals (opcode 27, revoke). */
 revokeAll(){
  const refs=this.inflight.map(p=>p.ref);this.inflight=[];
  for(const id of this.members()){const c=this.clients.get(id);if(c)this.binary(c,27,encode(w=>{w.u8(1);w.vector(refs,(v,r)=>v.opaque(r));}));}
 }
 private ready(userId:string,transitionId:number){
  const waiting=this.awaiting.get(transitionId);
  if(!waiting)return;
  waiting.delete(userId);
  if(waiting.size)return;
  this.awaiting.delete(transitionId);
  const t=this.transitions.find(x=>x.id===transitionId);if(t)t.executed=true;
  for(const id of this.members()){const c=this.clients.get(id);if(c)this.json(c,22,{transition_id:transitionId});}
 }
 private disconnect(client:Client){
  this.clients.delete(client.userId);
  for(const other of this.clients.values())this.json(other,13,{user_id:client.userId});
  this.inflight=this.inflight.filter(p=>p.add!==client.userId);
  const index=this.leaves.indexOf(client.userId);
  if(index<0)return;
  const remaining=this.members().filter(id=>id!==client.userId);
  if(remaining.length===1){
   // Sole member reset: a new unestablished group.
   this.leaves=[];this.epoch=0n;this.inflight=[];
   const sole=this.clients.get(remaining[0]!);
   if(sole){sole.member=false;sole.keyPackage=undefined;this.json(sole,24,{protocol_version:1,epoch:1});this.json(sole,21,{protocol_version:1,transition_id:0});}
   return;
  }
  this.propose({type:3,removed:index},{remove:index});
 }

 private onUdp(packet:Buffer,remote:{address:string;port:number}){
  if(packet.length===74&&packet.readUInt16BE(0)===1){
   const ssrc=packet.readUInt32BE(4);
   for(const client of this.clients.values())if(client.ssrc===ssrc)client.udp={address:remote.address,port:remote.port};
   this.udp.send(ipDiscoveryResponse(ssrc,remote.address,remote.port),remote.port,remote.address);
   return;
  }
  const header=readRtpHeader(packet);if(!header)return;
  const from=[...this.clients.values()].find(c=>c.ssrc===header.ssrc);
  const opened=from?.crypto?.open(packet);
  if(!from||!opened)return;
  for(const to of this.clients.values()){
   if(to===from||!to.crypto||!to.udp)continue;
   this.forwarded.push({from:from.userId,to:to.userId,payload:opened.payload});
   this.udp.send(to.crypto.seal(rtpHeader(header.sequence,header.timestamp,header.ssrc),opened.payload),to.udp.port,to.udp.address);
  }
 }
}
