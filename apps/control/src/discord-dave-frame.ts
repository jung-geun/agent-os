import {aeadOpen,aeadSeal} from './discord-dave-crypto.ts';
import {HashRatchet} from './discord-dave-keyschedule.ts';

/*
 * DAVE media frame encryption (https://github.com/discord/dave-protocol/blob/main/protocol.md#encoded-frame-transforms), following
 * libdave (https://github.com/discord/libdave, cpp/src/encryptor.cpp, decryptor.cpp, cryptor_manager.cpp, frame_processors.cpp):
 *
 *   [interleaved frame][8-byte truncated AES-128-GCM tag][ULEB128 nonce][ULEB128 unencrypted ranges][supplemental size][0xFA 0xFA]
 *
 * The 12-byte GCM nonce is 8 zero bytes followed by the 32-bit truncated nonce little-endian; the key is the sender's ratchet key
 * for generation = nonce >> 24 (wrap-around aware). Opus frames are encrypted whole (no unencrypted ranges, empty AAD). The sender
 * starts its nonce at 1 for each new key ratchet. Receivers keep a ratchet per epoch (older ones expire 10 s after a transition),
 * accept each nonce once (with a window of 1000 missing nonces for reordering), keep old generations for 10 s, refuse generations
 * more than 250 ahead or beyond what the ratchet's age allows, and pass through the SFU's Opus silence frame F8 FF FE.
 * Passthrough (no E2EE) lets non-protocol frames through, only while it is allowed.
 */

export const MAGIC_MARKER=Buffer.from([0xfa,0xfa]);
export const OPUS_SILENCE=Buffer.from([0xf8,0xff,0xfe]);
export const DAVE_MEDIA_LABEL='Discord Secure Frames v0';
const TAG_BYTES=8,MIN_SUPPLEMENTAL=TAG_BYTES+1+2;
const GENERATION_SHIFT=24,GENERATION_WRAP=256;
const MAX_GENERATION_GAP=250,MAX_MISSING_NONCES=1000,MAX_FRAMES_PER_SECOND=50+2*60;
export const CRYPTOR_EXPIRY_MS=10_000;

export function writeUleb128(value:number):Buffer{
 const out:number[]=[];
 let v=value;
 while(v>=0x80){out.push(0x80|(v&0x7f));v=Math.floor(v/128);}
 out.push(v);
 return Buffer.from(out);
}
/** Reads a ULEB128 value (at most 2^53-1 here); null when it runs past `end`. */
export function readUleb128(bytes:Uint8Array,offset:number,end:number):{value:number;next:number}|null{
 let value=0,scale=1;
 for(let i=offset;i<end&&i<offset+8;i++){
  const byte=bytes[i]!;
  value+=(byte&0x7f)*scale;
  if((byte&0x80)===0)return {value,next:i+1};
  scale*=128;
 }
 return null;
}

/** The 12-byte AES-GCM nonce of a truncated nonce. */
export function expandNonce(truncated:number){const nonce=Buffer.alloc(12);nonce.writeUInt32LE(truncated>>>0,8);return nonce;}
/** The full generation for a truncated one, given the oldest generation still in use (libdave ComputeWrappedGeneration). */
export function wrappedGeneration(oldest:number,generation:number){
 const remainder=oldest%GENERATION_WRAP;
 const factor=Math.floor(oldest/GENERATION_WRAP)+(generation<remainder?1:0);
 return factor*GENERATION_WRAP+generation;
}

export interface Range {offset:number;size:number}
export interface ParsedFrame {tag:Buffer;nonce:number;ranges:Range[];authenticated:Buffer;ciphertext:Buffer;mediaSize:number}

/** The protocol frame check (protocol.md "Protocol Frame Check"); null when the frame is not a DAVE frame. */
export function parseFrame(frame:Buffer):ParsedFrame|null{
 if(frame.length<MIN_SUPPLEMENTAL)return null;
 if(frame[frame.length-1]!==0xfa||frame[frame.length-2]!==0xfa)return null;
 const supplemental=frame[frame.length-3]!;
 if(supplemental<MIN_SUPPLEMENTAL||supplemental>frame.length)return null;
 const start=frame.length-supplemental,end=frame.length-3;
 const tag=frame.subarray(start,start+TAG_BYTES);
 const nonce=readUleb128(frame,start+TAG_BYTES,end);
 if(!nonce||nonce.value>0xffffffff)return null;
 const ranges:Range[]=[];
 let at=nonce.next;
 while(at<end){
  const offset=readUleb128(frame,at,end);if(!offset)return null;
  const size=readUleb128(frame,offset.next,end);if(!size)return null;
  ranges.push({offset:offset.value,size:size.value});at=size.next;
 }
 const mediaSize=start;
 for(let i=0;i<ranges.length;i++){
  const limit=i+1<ranges.length?ranges[i+1]!.offset:mediaSize;
  if(ranges[i]!.offset+ranges[i]!.size>limit)return null;
 }
 const authenticated:Buffer[]=[],ciphertext:Buffer[]=[];
 let index=0;
 for(const range of ranges){
  if(range.offset>index)ciphertext.push(frame.subarray(index,range.offset));
  authenticated.push(frame.subarray(range.offset,range.offset+range.size));
  index=range.offset+range.size;
 }
 if(index<mediaSize)ciphertext.push(frame.subarray(index,mediaSize));
 return {tag:Buffer.from(tag),nonce:nonce.value,ranges,authenticated:Buffer.concat(authenticated),ciphertext:Buffer.concat(ciphertext),mediaSize};
}

/** The media frame back from its parts: plaintext where it was encrypted, the unencrypted ranges as they were. */
function reconstruct(parsed:ParsedFrame,plaintext:Buffer){
 const out=Buffer.alloc(parsed.mediaSize);
 let frameIndex=0,plain=0,auth=0;
 for(const range of parsed.ranges){
  if(range.offset>frameIndex){plaintext.copy(out,frameIndex,plain,plain+range.offset-frameIndex);plain+=range.offset-frameIndex;}
  parsed.authenticated.copy(out,range.offset,auth,auth+range.size);auth+=range.size;
  frameIndex=range.offset+range.size;
 }
 if(plain<plaintext.length)plaintext.copy(out,frameIndex,plain);
 return out;
}

/** A sender's media key ratchet: the MLS hash ratchet from the exported base secret (16-byte keys). */
export class KeyRatchet {
 private readonly ratchet:HashRatchet;
 /** Identifies the (epoch, sender) the base secret belongs to. */
 readonly domain:string;
 constructor(baseSecret:Buffer){this.ratchet=new HashRatchet(baseSecret);this.domain=baseSecret.toString('hex');}
 key(generation:number){return this.ratchet.get(generation).key;}
 erase(generation:number){this.ratchet.erase(generation);}
}

export class FrameEncryptor {
 private ratchet:KeyRatchet|null=null;
 private domain:string|null=null;
 private nonce=0;private generation=0;private key:Buffer|null=null;
 passthrough=false;
 /** Installs the sender's ratchet; a new key domain restarts the nonce sequence, the same one keeps it (no nonce reuse). */
 setKeyRatchet(ratchet:KeyRatchet|null){
  if(ratchet&&ratchet.domain!==this.domain){this.domain=ratchet.domain;this.nonce=0;this.generation=0;}
  this.ratchet=ratchet;this.key=null;
 }
 get hasKey(){return !!this.ratchet;}
 /** An encrypted Opus frame; the frame unchanged in passthrough; null without a key. */
 encrypt(frame:Buffer):Buffer|null{
  if(this.passthrough)return frame;
  if(!this.ratchet)return null;
  this.nonce=(this.nonce+1)>>>0;
  const generation=wrappedGeneration(this.generation,this.nonce>>>GENERATION_SHIFT);
  if(generation!==this.generation||!this.key){this.generation=generation;this.key=this.ratchet.key(generation);}
  const sealed=aeadSeal(this.key,expandNonce(this.nonce),Buffer.alloc(0),frame,16);
  const ciphertext=sealed.subarray(0,frame.length),tag=sealed.subarray(frame.length,frame.length+TAG_BYTES);
  const nonce=writeUleb128(this.nonce);
  return Buffer.concat([ciphertext,tag,nonce,Buffer.from([TAG_BYTES+nonce.length+1+2]),MAGIC_MARKER]);
 }
}

/** Keys and replay state for one sender ratchet (libdave CryptorManager). */
class CryptorManager {
 private oldest=0;private newest=0;
 private newestNonce:number|null=null;
 private readonly missing:number[]=[];
 private readonly keys=new Map<number,{key:Buffer;expiry:number}>();
 private readonly created:number;
 expiry=Infinity;
 constructor(readonly ratchet:KeyRatchet,private readonly now:()=>number){this.created=now();}
 wrapped(generation:number){return wrappedGeneration(this.oldest,generation);}
 private bigNonce(generation:number,nonce:number){return generation*2**GENERATION_SHIFT+(nonce&0xffffff);}
 canProcess(generation:number,nonce:number){
  const expected=this.newestNonce===null?0:this.newestNonce+1;
  const big=this.bigNonce(generation,nonce);
  return big>=expected||this.missing.includes(big);
 }
 key(generation:number):Buffer|null{
  this.cleanup();
  if(generation<this.oldest||generation>this.newest+MAX_GENERATION_GAP)return null;
  const lifetimeSeconds=Math.floor((this.now()-this.created)/1000);
  if(generation>((MAX_FRAMES_PER_SECOND*lifetimeSeconds)>>>GENERATION_SHIFT))return null;
  let entry=this.keys.get(generation);
  if(!entry){entry={key:this.ratchet.key(generation),expiry:generation<this.newest?this.now()+CRYPTOR_EXPIRY_MS:Infinity};this.keys.set(generation,entry);}
  return entry.key;
 }
 success(generation:number,nonce:number){
  const expected=this.newestNonce===null?0:this.newestNonce+1;
  const big=this.bigNonce(generation,nonce);
  if(big>=expected){
   const gap=Math.min(big-expected,MAX_MISSING_NONCES);
   while(this.missing.length&&this.missing.length+gap>MAX_MISSING_NONCES)this.missing.shift();
   for(let i=big-gap;i<big;i++)this.missing.push(i);
   this.newestNonce=big;
  }else{const at=this.missing.lastIndexOf(big);if(at>=0)this.missing.splice(at,1);}
  if(generation<=this.newest||!this.keys.has(generation))return;
  this.newest=generation;
  const expiry=this.now()+CRYPTOR_EXPIRY_MS;
  for(const [g,entry] of this.keys)if(g<this.newest)entry.expiry=Math.min(entry.expiry,expiry);
 }
 private cleanup(){
  const now=this.now();
  for(const [g,entry] of this.keys)if(entry.expiry<now)this.keys.delete(g);
  while(this.oldest<this.newest&&!this.keys.has(this.oldest)){this.ratchet.erase(this.oldest);this.oldest++;}
 }
 get expired(){return this.expiry<this.now();}
}

export class FrameDecryptor {
 private managers:CryptorManager[]=[];
 private passthroughUntil=-Infinity;
 constructor(private readonly now:()=>number=Date.now){}
 /** Adds the ratchet of a new epoch; earlier ones stay for `expiryMs`. A ratchet already installed is ignored. */
 transitionToKeyRatchet(ratchet:KeyRatchet|null,expiryMs=CRYPTOR_EXPIRY_MS){
  this.cleanup();
  if(ratchet&&this.managers.some(m=>m.ratchet.domain===ratchet.domain))return;
  const until=this.now()+expiryMs;
  for(const manager of this.managers)manager.expiry=Math.min(manager.expiry,until);
  if(ratchet)this.managers.push(new CryptorManager(ratchet,this.now));
 }
 /** Allows unencrypted frames (on), or stops allowing them after `expiryMs` (off). */
 transitionToPassthrough(on:boolean,expiryMs=CRYPTOR_EXPIRY_MS){
  this.passthroughUntil=on?Infinity:Math.min(this.passthroughUntil,this.now()+expiryMs);
 }
 get canPassthrough(){return this.passthroughUntil>this.now();}
 private cleanup(){while(this.managers.length&&this.managers[0]!.expired)this.managers.shift();}
 /** The decrypted frame, the frame itself when it may pass through, or null. */
 decrypt(frame:Buffer):Buffer|null{
  if(frame.equals(OPUS_SILENCE))return frame;
  this.cleanup();
  const parsed=parseFrame(frame);
  if(!parsed)return this.canPassthrough?frame:null;
  const nonce=expandNonce(parsed.nonce);
  for(let i=this.managers.length-1;i>=0;i--){
   const manager=this.managers[i]!;
   const generation=manager.wrapped(parsed.nonce>>>GENERATION_SHIFT);
   if(!manager.canProcess(generation,parsed.nonce))continue;
   const key=manager.key(generation);
   if(!key)continue;
   const plaintext=aeadOpen(key,nonce,parsed.authenticated,Buffer.concat([parsed.ciphertext,parsed.tag]),TAG_BYTES);
   if(!plaintext)continue;
   manager.success(generation,parsed.nonce);
   return reconstruct(parsed,plaintext);
  }
  return null;
 }
}
