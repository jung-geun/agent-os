import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import type {Socket} from 'node:net';

/**
 * Authenticated stream transport between an isolated runner and Control.
 * Every frame is length-prefixed JSON authenticated with an HMAC over protocol,
 * sender role, session nonce pair, strict sequence number, kind and body. The
 * bearer credential itself never crosses the wire.
 */
export const RELAY_PROTOCOL=1;
export const RELAY_MAX_FRAME=1024*1024;
export type RelayRole='control'|'plugin';
export interface RelayMessage{kind:string;body:unknown}
export class RelayProtocolError extends Error{}

const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
export function relayKey(token:string):Buffer{
 if(typeof token!=='string'||token.length<32)throw new RelayProtocolError('Relay credential is unavailable');
 return createHmac('sha256','agent-os-main-relay-v1').update(token).digest();
}
const authenticator=(key:Buffer,role:RelayRole,session:string,seq:number,kind:string,body:unknown)=>createHmac('sha256',key).update(JSON.stringify([RELAY_PROTOCOL,role,session,seq,kind,body])).digest();

export function encodeRelayFrame(key:Buffer,role:RelayRole,session:string,seq:number,kind:string,body:unknown):Buffer{
 // MAC the exact JSON-normalized body the receiver will reparse and restringify.
 const value:unknown=body===undefined?null:JSON.parse(JSON.stringify(body,(_key,item)=>typeof item==='bigint'?item.toString():item));
 const json=Buffer.from(JSON.stringify({k:kind,s:seq,b:value,m:authenticator(key,role,session,seq,kind,value).toString('base64url')}),'utf8');
 if(json.length>RELAY_MAX_FRAME)throw new RelayProtocolError('Relay frame exceeds its bound');
 const header=Buffer.alloc(4);header.writeUInt32BE(json.length);
 return Buffer.concat([header,json]);
}

/** Verifies authenticity, sender role, session binding and exact sequence; never trusts unauthenticated content. */
export function verifyRelayFrame(key:Buffer,role:RelayRole,session:string,seq:number,value:unknown):RelayMessage{
 if(!record(value)||typeof value.k!=='string'||!/^[a-z]{1,16}$/.test(value.k)||value.s!==seq||typeof value.m!=='string'||!('b'in value)||Object.keys(value).length!==4)throw new RelayProtocolError('Relay frame is malformed or out of sequence');
 const expected=authenticator(key,role,session,seq,value.k,value.b),actual=Buffer.from(value.m,'base64url');
 if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new RelayProtocolError('Relay frame authentication failed');
 return {kind:value.k,body:value.b};
}

export class RelayDecoder{
 private buffer:Buffer=Buffer.alloc(0);
 push(chunk:Buffer):unknown[]{
  this.buffer=this.buffer.length?Buffer.concat([this.buffer,chunk]):chunk;
  const frames:unknown[]=[];
  while(this.buffer.length>=4){
   const length=this.buffer.readUInt32BE(0);
   if(length<2||length>RELAY_MAX_FRAME)throw new RelayProtocolError('Relay frame length is invalid');
   if(this.buffer.length<4+length)break;
   const raw=this.buffer.subarray(4,4+length);this.buffer=this.buffer.subarray(4+length);
   try{frames.push(JSON.parse(raw.toString('utf8')));}catch{throw new RelayProtocolError('Relay frame is not JSON');}
  }
  return frames;
 }
}

export class RelayChannel{
 private sendSeq=1;private receiveSeq=1;private ended=false;private handler?:(message:RelayMessage)=>void;private backlog:RelayMessage[]=[];
 private readonly done=Promise.withResolvers<void>();
 readonly closed=this.done.promise;
 constructor(private readonly socket:Socket,private readonly key:Buffer,readonly role:RelayRole,readonly session:string){}
 get open():boolean{return !this.ended;}
 onMessage(handler:(message:RelayMessage)=>void):void{this.handler=handler;for(const message of this.backlog.splice(0))handler(message);}
 send(kind:string,body:unknown):void{
  if(this.ended)throw new RelayProtocolError('Relay channel is closed');
  this.socket.write(encodeRelayFrame(this.key,this.role,this.session,this.sendSeq++,kind,body));
 }
 /** Internal: called by the handshake owner for each decoded frame after establishment. */
 accept(value:unknown):void{
  const message=verifyRelayFrame(this.key,this.role==='plugin'?'control':'plugin',this.session,this.receiveSeq,value);this.receiveSeq++;
  if(this.handler)this.handler(message);else if(this.backlog.length<64)this.backlog.push(message);else throw new RelayProtocolError('Relay backlog exceeded');
 }
 end():void{if(this.ended)return;this.ended=true;this.done.resolve();}
 close():void{this.socket.destroy();this.end();}
}

/** Plugin speaks first; each side proves the shared key before any request is accepted. */
export function establishRelay(socket:Socket,token:string,role:RelayRole,timeoutMs=5000):Promise<RelayChannel>{
 const key=relayKey(token),peer:RelayRole=role==='plugin'?'control':'plugin',decoder=new RelayDecoder(),result=Promise.withResolvers<RelayChannel>();
 const nonce=randomBytes(32).toString('base64url');
 let channel:RelayChannel|undefined;let pluginNonce:string|undefined;let settled=false;
 const hello=(value:unknown)=>{if(!record(value)||value.protocol!==RELAY_PROTOCOL||typeof value.nonce!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value.nonce)||Object.keys(value).length!==2)throw new RelayProtocolError('Relay hello is invalid');return value.nonce;};
 const fail=(error:unknown)=>{socket.destroy();channel?.end();if(!settled){settled=true;result.reject(error instanceof Error?error:new RelayProtocolError('Relay failed'));}};
 const timer=setTimeout(()=>fail(new RelayProtocolError('Relay handshake timed out')),timeoutMs);
 socket.on('error',()=>{});
 socket.once('close',()=>{clearTimeout(timer);channel?.end();if(!settled){settled=true;result.reject(new RelayProtocolError('Relay connection closed during handshake'));}});
 socket.on('data',(chunk:Buffer)=>{
  try{
   for(const value of decoder.push(chunk)){
    if(channel){channel.accept(value);continue;}
    if(role==='control'){
     const message=verifyRelayFrame(key,peer,'',0,value);if(message.kind!=='hello')throw new RelayProtocolError('Relay hello required');
     pluginNonce=hello(message.body);
     socket.write(encodeRelayFrame(key,'control',pluginNonce,0,'hello',{protocol:RELAY_PROTOCOL,nonce}));
     channel=new RelayChannel(socket,key,role,pluginNonce+'.'+nonce);
    }else{
     const message=verifyRelayFrame(key,peer,pluginNonce!,0,value);if(message.kind!=='hello')throw new RelayProtocolError('Relay hello required');
     channel=new RelayChannel(socket,key,role,pluginNonce+'.'+hello(message.body));
    }
    clearTimeout(timer);settled=true;result.resolve(channel);
   }
  }catch(error){fail(error);}
 });
 if(role==='plugin'){pluginNonce=nonce;socket.write(encodeRelayFrame(key,'plugin','',0,'hello',{protocol:RELAY_PROTOCOL,nonce}));}
 return result.promise;
}

