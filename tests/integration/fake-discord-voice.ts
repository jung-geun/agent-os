import {createSocket,type Socket} from 'node:dgram';
import {createServer,type Server} from 'node:http';
import {randomBytes} from 'node:crypto';
import {WebSocketServer,type WebSocket} from 'ws';
import {ipDiscoveryResponse,readIpDiscovery,readRtpHeader,rtpHeader,VoiceCrypto,type VoiceEncryptionMode} from '../../apps/control/src/discord-voice-rtp.ts';

/**
 * A Discord voice server as far as the voice gateway (v8) and its UDP side go: Hello, Ready, IP discovery, Select Protocol, Session
 * Description, heartbeats, Speaking and Media Sink Wants are recorded; RTP the client sends is decrypted with the session key.
 */
export class FakeVoiceServer {
 readonly frames:{op:number;d:any}[]=[];
 readonly received:{sequence:number;timestamp:number;ssrc:number;opus:Buffer;nonce:number}[]=[];
 readonly discoveries:{address:string;port:number}[]=[];
 /** Modes offered in Ready. */
 modes:string[]=['aead_aes256_gcm_rtpsize','aead_xchacha20_poly1305_rtpsize'];
 /** Close with 4017 after Identify, as Discord does for a client without DAVE in an end-to-end encrypted channel. */
 requireDave=false;
 /** Sequence numbers put on JSON messages (v8 buffered resume). */
 private seq=0;
 readonly key=randomBytes(32);
 readonly botSsrc=1;
 private crypto?:VoiceCrypto;
 private client?:{address:string;port:number};
 private socket?:WebSocket;
 readonly http:Server;readonly sockets:WebSocketServer;readonly udp:Socket;
 port=0;udpPort=0;
 constructor(){
  this.http=createServer((_request,response)=>response.writeHead(404).end());
  this.sockets=new WebSocketServer({server:this.http});
  this.udp=createSocket('udp4');
  this.udp.on('message',(packet,remote)=>{
   if(packet.length===74&&packet.readUInt16BE(0)===1){
    this.client={address:remote.address,port:remote.port};
    this.udp.send(ipDiscoveryResponse(packet.readUInt32BE(4),remote.address,remote.port),remote.port,remote.address);
    return;
   }
   if(!this.crypto)return;
   const opened=this.crypto.open(packet);
   const header=readRtpHeader(packet);
   if(opened&&header)this.received.push({sequence:header.sequence,timestamp:header.timestamp,ssrc:header.ssrc,opus:opened.payload,nonce:packet.readUInt32BE(packet.length-4)});
  });
  this.sockets.on('connection',socket=>{
   this.socket=socket;
   socket.send(JSON.stringify({op:8,d:{heartbeat_interval:50,v:8}}));
   socket.on('message',raw=>{
    const frame=JSON.parse(String(raw)) as {op:number;d:any};
    this.frames.push(frame);
    if(frame.op===0){
     if(this.requireDave){socket.close(4017,'E2EE/DAVE protocol required');return;}
     this.send(2,{ssrc:this.botSsrc,ip:'127.0.0.1',port:this.udpPort,modes:this.modes,heartbeat_interval:1});
    }else if(frame.op===1){
     this.discoveries.push({address:frame.d.data.address,port:frame.d.data.port});
     this.crypto=new VoiceCrypto(frame.d.data.mode as VoiceEncryptionMode,this.key);
     this.send(4,{mode:frame.d.data.mode,secret_key:[...this.key],dave_protocol_version:0});
    }else if(frame.op===3)socket.send(JSON.stringify({op:6,d:{t:frame.d.t}}));
    else if(frame.op===7)this.send(9,null);
   });
  });
 }
 async listen(){
  await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));this.port=(this.http.address() as {port:number}).port;
  await new Promise<void>(resolve=>this.udp.bind(0,'127.0.0.1',resolve));this.udpPort=this.udp.address().port;
 }
 get endpoint(){return '127.0.0.1:'+this.port;}
 async close(){for(const client of this.sockets.clients)client.terminate();await new Promise(resolve=>this.sockets.close(resolve));await new Promise(resolve=>this.http.close(resolve));this.udp.close();}
 /** A JSON message with a sequence number, as v8 sends them. */
 send(op:number,d:unknown){this.socket?.send(JSON.stringify({op,d,seq:++this.seq}));}
 get lastSeq(){return this.seq;}
 closeSocket(code:number){this.socket?.close(code);}
 /** op 5 from the server: which user an SSRC belongs to. */
 speaking(userId:string,ssrc:number){this.send(5,{user_id:userId,ssrc,speaking:1});}
 /** Sends one encrypted voice packet to the client as another user's client would through the SFU. */
 audio(ssrc:number,sequence:number,timestamp:number,opus:Buffer,sender=this.senderFor(ssrc)){
  if(!this.client)throw new Error('no client address yet');
  this.udp.send(sender.seal(rtpHeader(sequence,timestamp,ssrc),opus),this.client.port,this.client.address);
 }
 private readonly senders=new Map<number,VoiceCrypto>();
 private senderFor(ssrc:number){let sender=this.senders.get(ssrc);if(!sender){sender=new VoiceCrypto((this.crypto?.mode??'aead_aes256_gcm_rtpsize'),this.key);this.senders.set(ssrc,sender);}return sender;}
 get ready(){return !!this.crypto&&!!this.client;}
 static readIp=readIpDiscovery;
}

/** An Opus packet of 20 ms (TOC config 31, CELT FB 20 ms, one frame) carrying `marker` so packets can be told apart. */
export const opusFrame=(marker:number)=>Buffer.from([0xfc,marker&0xff,(marker>>8)&0xff,0x55,0xaa]);
