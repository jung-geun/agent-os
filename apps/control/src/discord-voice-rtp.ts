import {createCipheriv,createDecipheriv} from 'node:crypto';

/*
 * RTP packets of a Discord voice connection and their transport encryption
 * (https://discord.com/developers/docs/topics/voice-connections#transport-encryption-modes).
 *
 * Both modes Discord still accepts are "rtpsize" AEAD modes: the RTP header, its CSRCs and (when the X bit is set) the 4-byte
 * extension preamble stay readable and are the additional data; everything after it (the extension body too) is encrypted. The nonce
 * is a 32-bit counter, big endian, appended to the packet after the 16-byte tag, and it is the first 4 bytes of the AEAD nonce
 * (12 bytes for AES-256-GCM, 24 for XChaCha20-Poly1305), the rest zero. No dependency: XChaCha20 is HChaCha20 + node's
 * chacha20-poly1305 (draft-irtf-cfrg-xchacha-03).
 */

export const voiceEncryptionModes=['aead_aes256_gcm_rtpsize','aead_xchacha20_poly1305_rtpsize'] as const;
export type VoiceEncryptionMode=typeof voiceEncryptionModes[number];
/** The mode used from what the voice server offers (Ready op 2): AES-GCM when offered (preferred), else XChaCha20 (always offered). */
export function chooseMode(offered:readonly string[]):VoiceEncryptionMode|null{
 return voiceEncryptionModes.find(mode=>offered.includes(mode))??null;
}

/** Discord's Opus payload type. */
export const opusPayloadType=0x78;
/** One Opus frame of silence; five are sent when speaking stops so the receivers do not interpolate. */
export const opusSilence=Buffer.from([0xf8,0xff,0xfe]);

export interface RtpHeader {sequence:number;timestamp:number;ssrc:number;payloadType:number;marker:boolean;/** Bytes of the readable header (fixed part, CSRCs, extension preamble). */length:number;/** 32-bit words of the header extension body (encrypted in rtpsize modes), 0 without one. */extensionWords:number}

/** The readable part of an RTP packet, or null when it is no RTP voice packet (RTCP, IP discovery, garbage). */
export function readRtpHeader(packet:Uint8Array):RtpHeader|null{
 if(packet.byteLength<12||(packet[0]!>>6)!==2)return null;
 const payloadType=packet[1]!&0x7f;
 // RTCP shares the port: its packet types 200-204 read as payload types 72-76 with the marker bit.
 if(payloadType>=72&&payloadType<=76)return null;
 const view=Buffer.from(packet.buffer,packet.byteOffset,packet.byteLength);
 const csrc=packet[0]!&0x0f,extension=(packet[0]!&0x10)!==0;
 let length=12+4*csrc,extensionWords=0;
 if(extension){
  if(packet.byteLength<length+4)return null;
  extensionWords=view.readUInt16BE(length+2);
  length+=4;
 }
 if(packet.byteLength<length)return null;
 return {sequence:view.readUInt16BE(2),timestamp:view.readUInt32BE(4),ssrc:view.readUInt32BE(8),payloadType,marker:(packet[1]!&0x80)!==0,length,extensionWords};
}

/** A plain 12-byte RTP header as Discord wants it (version 2, payload type 0x78). */
export function rtpHeader(sequence:number,timestamp:number,ssrc:number):Buffer{
 const header=Buffer.alloc(12);
 header[0]=0x80;header[1]=opusPayloadType;
 header.writeUInt16BE(sequence&0xffff,2);header.writeUInt32BE(timestamp>>>0,4);header.writeUInt32BE(ssrc>>>0,8);
 return header;
}

// ---- HChaCha20 (draft-irtf-cfrg-xchacha-03 §2.2) ----
const rotl=(value:number,shift:number)=>((value<<shift)|(value>>>(32-shift)))>>>0;
function quarter(state:Uint32Array,a:number,b:number,c:number,d:number){
 state[a]=(state[a]!+state[b]!)>>>0;state[d]=rotl(state[d]!^state[a]!,16);
 state[c]=(state[c]!+state[d]!)>>>0;state[b]=rotl(state[b]!^state[c]!,12);
 state[a]=(state[a]!+state[b]!)>>>0;state[d]=rotl(state[d]!^state[a]!,8);
 state[c]=(state[c]!+state[d]!)>>>0;state[b]=rotl(state[b]!^state[c]!,7);
}
/** The 32-byte subkey HChaCha20 derives from a key and a 16-byte nonce. */
export function hchacha20(key:Uint8Array,nonce16:Uint8Array):Buffer{
 if(key.byteLength!==32||nonce16.byteLength!==16)throw new Error('hchacha20: key 32 and nonce 16 bytes');
 const k=Buffer.from(key),n=Buffer.from(nonce16),state=new Uint32Array(16);
 state[0]=0x61707865;state[1]=0x3320646e;state[2]=0x79622d32;state[3]=0x6b206574;
 for(let index=0;index<8;index++)state[4+index]=k.readUInt32LE(index*4);
 for(let index=0;index<4;index++)state[12+index]=n.readUInt32LE(index*4);
 for(let round=0;round<10;round++){
  quarter(state,0,4,8,12);quarter(state,1,5,9,13);quarter(state,2,6,10,14);quarter(state,3,7,11,15);
  quarter(state,0,5,10,15);quarter(state,1,6,11,12);quarter(state,2,7,8,13);quarter(state,3,4,9,14);
 }
 const out=Buffer.alloc(32);
 for(let index=0;index<4;index++){out.writeUInt32LE(state[index]!,index*4);out.writeUInt32LE(state[12+index]!,16+index*4);}
 return out;
}

/** AEAD_XChaCha20_Poly1305 with a 24-byte nonce: ciphertext and the 16-byte tag. */
export function xchachaSeal(key:Uint8Array,nonce24:Uint8Array,plaintext:Uint8Array,aad:Uint8Array):{ciphertext:Buffer;tag:Buffer}{
 const cipher=createCipheriv('chacha20-poly1305',hchacha20(key,nonce24.subarray(0,16)),Buffer.concat([Buffer.alloc(4),Buffer.from(nonce24.subarray(16,24))]),{authTagLength:16});
 cipher.setAAD(aad,{plaintextLength:plaintext.byteLength});
 const ciphertext=Buffer.concat([cipher.update(plaintext),cipher.final()]);
 return {ciphertext,tag:cipher.getAuthTag()};
}
/** Opens an AEAD_XChaCha20_Poly1305 box; throws when the tag does not match. */
export function xchachaOpen(key:Uint8Array,nonce24:Uint8Array,ciphertext:Uint8Array,tag:Uint8Array,aad:Uint8Array):Buffer{
 const decipher=createDecipheriv('chacha20-poly1305',hchacha20(key,nonce24.subarray(0,16)),Buffer.concat([Buffer.alloc(4),Buffer.from(nonce24.subarray(16,24))]),{authTagLength:16});
 decipher.setAAD(aad,{plaintextLength:ciphertext.byteLength});
 decipher.setAuthTag(tag);
 return Buffer.concat([decipher.update(ciphertext),decipher.final()]);
}

/** The full AEAD nonce of a mode from the 32-bit counter carried in the packet. */
function fullNonce(mode:VoiceEncryptionMode,counter:Uint8Array){
 const nonce=Buffer.alloc(mode==='aead_aes256_gcm_rtpsize'?12:24);
 nonce.set(counter.subarray(0,4),0);
 return nonce;
}

/**
 * Transport encryption of one voice connection: the key of Session Description (op 4) and the send counter. `seal` builds a whole
 * packet (header | ciphertext | tag | 4-byte nonce); `open` reads one back to the Opus payload (the header extension body removed).
 */
export class VoiceCrypto {
 private counter=0;
 constructor(readonly mode:VoiceEncryptionMode,private readonly key:Uint8Array){
  if(key.byteLength!==32)throw new Error('Discord voice secret_key must be 32 bytes');
 }
 /** For tests: the next nonce value sent. */
 get nextNonce(){return this.counter;}
 set nextNonce(value:number){this.counter=value>>>0;}

 seal(header:Uint8Array,payload:Uint8Array):Buffer{
  const counter=Buffer.alloc(4);counter.writeUInt32BE(this.counter,0);
  this.counter=(this.counter+1)>>>0;
  const nonce=fullNonce(this.mode,counter);
  let ciphertext:Buffer,tag:Buffer;
  if(this.mode==='aead_aes256_gcm_rtpsize'){
   const cipher=createCipheriv('aes-256-gcm',this.key,nonce,{authTagLength:16});
   cipher.setAAD(header);
   ciphertext=Buffer.concat([cipher.update(payload),cipher.final()]);tag=cipher.getAuthTag();
  }else ({ciphertext,tag}=xchachaSeal(this.key,nonce,payload,header));
  return Buffer.concat([header,ciphertext,tag,counter]);
 }

 /** The Opus payload of a received packet, or null when it does not decrypt (wrong key, damaged, not voice). */
 open(packet:Uint8Array):{header:RtpHeader;payload:Buffer}|null{
  const header=readRtpHeader(packet);
  if(!header||packet.byteLength<header.length+16+4)return null;
  const bytes=Buffer.from(packet.buffer,packet.byteOffset,packet.byteLength);
  const aad=bytes.subarray(0,header.length),counter=bytes.subarray(bytes.length-4);
  const tag=bytes.subarray(bytes.length-20,bytes.length-4),ciphertext=bytes.subarray(header.length,bytes.length-20);
  const nonce=fullNonce(this.mode,counter);
  let plain:Buffer;
  try{
   if(this.mode==='aead_aes256_gcm_rtpsize'){
    const decipher=createDecipheriv('aes-256-gcm',this.key,nonce,{authTagLength:16});
    decipher.setAAD(aad);decipher.setAuthTag(tag);
    plain=Buffer.concat([decipher.update(ciphertext),decipher.final()]);
   }else plain=xchachaOpen(this.key,nonce,ciphertext,tag,aad);
  }catch{return null;}
  const skip=header.extensionWords*4;
  if(plain.byteLength<skip)return null;
  return {header,payload:plain.subarray(skip)};
 }
}

/** IP discovery (74 bytes): the request for an SSRC, and the address and port read from the answer. */
export function ipDiscoveryRequest(ssrc:number):Buffer{
 const packet=Buffer.alloc(74);
 packet.writeUInt16BE(1,0);packet.writeUInt16BE(70,2);packet.writeUInt32BE(ssrc>>>0,4);
 return packet;
}
export function readIpDiscovery(packet:Uint8Array):{address:string;port:number}|null{
 if(packet.byteLength<74)return null;
 const view=Buffer.from(packet.buffer,packet.byteOffset,packet.byteLength);
 if(view.readUInt16BE(0)!==2)return null;
 const end=view.indexOf(0,8);
 const address=view.subarray(8,end<0||end>72?72:end).toString('utf8');
 const port=view.readUInt16BE(72);
 return address&&port?{address,port}:null;
}
/** The IP discovery answer a voice server sends (for the fake server of the tests). */
export function ipDiscoveryResponse(ssrc:number,address:string,port:number):Buffer{
 const packet=Buffer.alloc(74);
 packet.writeUInt16BE(2,0);packet.writeUInt16BE(70,2);packet.writeUInt32BE(ssrc>>>0,4);
 packet.write(address.slice(0,63),8,'utf8');packet.writeUInt16BE(port,72);
 return packet;
}

/** Signed distance between two 16-bit RTP sequence numbers (b after a is positive), wrap-around aware. */
export function sequenceDelta(a:number,b:number){const delta=((b-a)&0xffff);return delta>=0x8000?delta-0x10000:delta;}
