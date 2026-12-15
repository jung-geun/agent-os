import {createCipheriv,createDecipheriv,createECDH,createHash,createHmac,createPrivateKey,createPublicKey,randomBytes,sign as signRaw,verify as verifyRaw,type KeyObject} from 'node:crypto';
import {encode,TlsWriter} from './discord-dave-tls.ts';

/*
 * MLS cipher suite 2, MLS_128_DHKEMP256_AES128GCM_SHA256_P256, the only suite DAVE protocol version 1 uses
 * (https://github.com/discord/dave-protocol/blob/main/protocol.md#mls-parameters), with node:crypto only:
 *  - RFC 9420 §5.1 / §8 (https://www.rfc-editor.org/rfc/rfc9420.html#section-5.1): ExpandWithLabel, DeriveSecret, DeriveTreeSecret,
 *    SignWithLabel (ECDSA P-256 / SHA-256, DER signatures, uncompressed SEC1 public keys), EncryptWithLabel, RefHash, MAC (HMAC-SHA256).
 *  - RFC 9180 (https://www.rfc-editor.org/rfc/rfc9180.html) HPKE base mode with DHKEM(P-256, HKDF-SHA256) 0x0010, HKDF-SHA256 0x0001,
 *    AES-128-GCM 0x0001, including DeriveKeyPair (§7.1.3) which MLS uses for tree node keys.
 */

export const Nh=32,Nk=16,Nn=12,Npk=65,Nsk=32;
export const cipherSuite=2;

const P256_ORDER=0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export const concat=(...parts:Uint8Array[])=>Buffer.concat(parts.map(part=>Buffer.from(part.buffer,part.byteOffset,part.byteLength)));
export const utf8=(text:string)=>Buffer.from(text,'utf8');
export const hash=(data:Uint8Array)=>createHash('sha256').update(data).digest();
export const mac=(key:Uint8Array,data:Uint8Array)=>createHmac('sha256',key).update(data).digest();
/** HKDF-Extract (RFC 5869); an empty salt is the same as Nh zero bytes for HMAC. */
export const extract=(salt:Uint8Array,ikm:Uint8Array)=>mac(salt.length?salt:Buffer.alloc(Nh),ikm);
/** HKDF-Expand (RFC 5869). */
export function expand(prk:Uint8Array,info:Uint8Array,length:number):Buffer{
 if(length>255*Nh)throw new Error('HKDF-Expand length too large');
 const blocks:Buffer[]=[];let previous=Buffer.alloc(0);
 for(let counter=1;blocks.length*Nh<length;counter++){previous=mac(prk,concat(previous,info,Buffer.from([counter])));blocks.push(previous);}
 return Buffer.concat(blocks).subarray(0,length);
}
export const constantEqual=(a:Uint8Array,b:Uint8Array)=>{if(a.length!==b.length)return false;let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]!^b[i]!;return diff===0;};

// ---- RFC 9420 §8 labels ----

const mlsLabel=(label:string|Uint8Array)=>typeof label==='string'?utf8('MLS 1.0 '+label):concat(utf8('MLS 1.0 '),label);
export function expandWithLabel(secret:Uint8Array,label:string|Uint8Array,context:Uint8Array,length:number){
 return expand(secret,encode(w=>w.u16(length).opaque(mlsLabel(label)).opaque(context)),length);
}
export const deriveSecret=(secret:Uint8Array,label:string|Uint8Array)=>expandWithLabel(secret,label,Buffer.alloc(0),Nh);
export const deriveTreeSecret=(secret:Uint8Array,label:string,generation:number,length:number)=>expandWithLabel(secret,label,encode(w=>w.u32(generation)),length);
/** RefHash(label, value) = Hash(RefHashInput) (§5.2). */
export const refHash=(label:string,value:Uint8Array)=>hash(encode(w=>w.opaque(utf8(label)).opaque(value)));
export const keyPackageRef=(keyPackage:Uint8Array)=>refHash('MLS 1.0 KeyPackage Reference',keyPackage);
export const proposalRef=(authenticatedContent:Uint8Array)=>refHash('MLS 1.0 Proposal Reference',authenticatedContent);

// ---- AES-128-GCM ----

export function aeadSeal(key:Uint8Array,nonce:Uint8Array,aad:Uint8Array,plaintext:Uint8Array,tagLength=16):Buffer{
 const cipher=createCipheriv('aes-128-gcm',key,nonce,{authTagLength:16});
 cipher.setAAD(aad);
 const out=concat(cipher.update(plaintext),cipher.final());
 return concat(out,cipher.getAuthTag().subarray(0,tagLength));
}
/** Opens ciphertext||tag; null when it does not authenticate. A truncated tag (DAVE: 8 bytes) is given as tagLength. */
export function aeadOpen(key:Uint8Array,nonce:Uint8Array,aad:Uint8Array,sealed:Uint8Array,tagLength=16):Buffer|null{
 if(sealed.length<tagLength)return null;
 try{
  const decipher=createDecipheriv('aes-128-gcm',key,nonce,{authTagLength:tagLength});
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length-tagLength));
  return concat(decipher.update(sealed.subarray(0,sealed.length-tagLength)),decipher.final());
 }catch{return null;}
}

// ---- P-256 keys ----

export interface KeyPair {priv:Buffer;pub:Buffer}
const pad32=(bytes:Buffer)=>bytes.length===32?bytes:concat(Buffer.alloc(32-bytes.length),bytes);
/** The uncompressed public key of a P-256 private scalar (throws when the scalar is out of range). */
export function publicKeyOf(priv:Uint8Array):Buffer{const ecdh=createECDH('prime256v1');ecdh.setPrivateKey(priv);return ecdh.getPublicKey();}
export function generateKeyPair():KeyPair{const ecdh=createECDH('prime256v1');ecdh.generateKeys();return {priv:pad32(ecdh.getPrivateKey()),pub:ecdh.getPublicKey()};}
function jwk(pub:Uint8Array,priv?:Uint8Array){
 if(pub.length!==65||pub[0]!==4)throw new Error('expected an uncompressed P-256 public key');
 const b64=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64url');
 return {kty:'EC',crv:'P-256',x:b64(pub.subarray(1,33)),y:b64(pub.subarray(33)),...priv?{d:b64(priv)}:{}};
}
const keyCache=new Map<string,KeyObject>();
function publicKeyObject(pub:Uint8Array){
 const id=Buffer.from(pub).toString('hex');let key=keyCache.get(id);
 if(!key){key=createPublicKey({key:jwk(pub),format:'jwk'});if(keyCache.size>256)keyCache.clear();keyCache.set(id,key);}
 return key;
}
export const signaturePublicKey=(priv:Uint8Array)=>publicKeyOf(priv);
export function signData(priv:Uint8Array,data:Uint8Array):Buffer{
 return signRaw('sha256',data,{key:createPrivateKey({key:jwk(publicKeyOf(priv),priv),format:'jwk'}),dsaEncoding:'der'});
}
export function verifyData(pub:Uint8Array,data:Uint8Array,signature:Uint8Array):boolean{
 try{return verifyRaw('sha256',data,{key:publicKeyObject(pub),dsaEncoding:'der'},signature);}catch{return false;}
}
const signContent=(label:string,content:Uint8Array)=>encode(w=>w.opaque(utf8('MLS 1.0 '+label)).opaque(content));
/** SignWithLabel (§5.1.2). */
export const signWithLabel=(priv:Uint8Array,label:string,content:Uint8Array)=>signData(priv,signContent(label,content));
export const verifyWithLabel=(pub:Uint8Array,label:string,content:Uint8Array,signature:Uint8Array)=>verifyData(pub,signContent(label,content),signature);

// ---- HPKE (RFC 9180), base mode ----

const KEM_ID=0x0010,KDF_ID=0x0001,AEAD_ID=0x0001;
const kemSuite=concat(utf8('KEM'),encode(w=>w.u16(KEM_ID)));
const hpkeSuite=concat(utf8('HPKE'),encode(w=>w.u16(KEM_ID).u16(KDF_ID).u16(AEAD_ID)));
const labeledExtract=(suite:Buffer,salt:Uint8Array,label:string,ikm:Uint8Array)=>extract(salt,concat(utf8('HPKE-v1'),suite,utf8(label),ikm));
const labeledExpand=(suite:Buffer,prk:Uint8Array,label:string,info:Uint8Array,length:number)=>expand(prk,concat(encode(w=>w.u16(length)),utf8('HPKE-v1'),suite,utf8(label),info),length);
const empty=Buffer.alloc(0);

/** DeriveKeyPair for DHKEM(P-256) (RFC 9180 §7.1.3, bitmask 0xff). */
export function deriveKeyPair(ikm:Uint8Array):KeyPair{
 const prk=labeledExtract(kemSuite,empty,'dkp_prk',ikm);
 for(let counter=0;counter<256;counter++){
  const candidate=labeledExpand(kemSuite,prk,'candidate',Buffer.from([counter]),Nsk);
  const scalar=BigInt('0x'+candidate.toString('hex'));
  if(scalar!==0n&&scalar<P256_ORDER)return {priv:candidate,pub:publicKeyOf(candidate)};
 }
 throw new Error('DeriveKeyPair failed');
}
function dh(priv:Uint8Array,pub:Uint8Array):Buffer{const ecdh=createECDH('prime256v1');ecdh.setPrivateKey(priv);return pad32(ecdh.computeSecret(pub));}
function sharedSecret(dhValue:Buffer,enc:Uint8Array,pkR:Uint8Array){
 const prk=labeledExtract(kemSuite,empty,'eae_prk',dhValue);
 return labeledExpand(kemSuite,prk,'shared_secret',concat(enc,pkR),Nh);
}
export interface HpkeContext {key:Buffer;baseNonce:Buffer;exporterSecret:Buffer;sharedSecret:Buffer;enc:Buffer}
function keySchedule(shared:Buffer,info:Uint8Array,enc:Buffer):HpkeContext{
 const pskIdHash=labeledExtract(hpkeSuite,empty,'psk_id_hash',empty);
 const infoHash=labeledExtract(hpkeSuite,empty,'info_hash',info);
 const context=concat(Buffer.from([0]),pskIdHash,infoHash);
 const secret=labeledExtract(hpkeSuite,shared,'secret',empty);
 return {key:labeledExpand(hpkeSuite,secret,'key',context,Nk),baseNonce:labeledExpand(hpkeSuite,secret,'base_nonce',context,Nn),exporterSecret:labeledExpand(hpkeSuite,secret,'exp',context,Nh),sharedSecret:shared,enc};
}
/** SetupBaseS; `ephemeral` fixes skE (tests). */
export function setupBaseS(pkR:Uint8Array,info:Uint8Array,ephemeral:KeyPair=generateKeyPair()):HpkeContext{
 return keySchedule(sharedSecret(dh(ephemeral.priv,pkR),ephemeral.pub,pkR),info,ephemeral.pub);
}
export function setupBaseR(enc:Uint8Array,skR:Uint8Array,info:Uint8Array):HpkeContext{
 return keySchedule(sharedSecret(dh(skR,enc),enc,publicKeyOf(skR)),info,Buffer.from(enc));
}
/** The nonce of message `sequence` (RFC 9180 §5.2). */
export function hpkeNonce(context:HpkeContext,sequence:number){const nonce=Buffer.from(context.baseNonce);const seq=Buffer.alloc(Nn);seq.writeUInt32BE(sequence>>>0,Nn-4);for(let i=0;i<Nn;i++)nonce[i]^=seq[i]!;return nonce;}
export const hpkeSeal=(context:HpkeContext,aad:Uint8Array,plaintext:Uint8Array,sequence=0)=>aeadSeal(context.key,hpkeNonce(context,sequence),aad,plaintext);
export const hpkeOpen=(context:HpkeContext,aad:Uint8Array,ciphertext:Uint8Array,sequence=0)=>aeadOpen(context.key,hpkeNonce(context,sequence),aad,ciphertext);
export const hpkeExport=(context:HpkeContext,exporterContext:Uint8Array,length:number)=>labeledExpand(hpkeSuite,context.exporterSecret,'sec',exporterContext,length);

export interface HpkeCiphertext {kemOutput:Buffer;ciphertext:Buffer}
const encryptContext=(label:string,context:Uint8Array)=>encode(w=>w.opaque(utf8('MLS 1.0 '+label)).opaque(context));
/** EncryptWithLabel (§5.1.3). */
export function encryptWithLabel(pub:Uint8Array,label:string,context:Uint8Array,plaintext:Uint8Array,ephemeral?:KeyPair):HpkeCiphertext{
 const hpke=setupBaseS(pub,encryptContext(label,context),ephemeral);
 return {kemOutput:hpke.enc,ciphertext:hpkeSeal(hpke,empty,plaintext)};
}
/** DecryptWithLabel; null when it does not decrypt. */
export function decryptWithLabel(priv:Uint8Array,label:string,context:Uint8Array,kemOutput:Uint8Array,ciphertext:Uint8Array):Buffer|null{
 try{return hpkeOpen(setupBaseR(kemOutput,priv,encryptContext(label,context)),empty,ciphertext);}catch{return null;}
}
export const writeHpkeCiphertext=(w:TlsWriter,value:HpkeCiphertext)=>w.opaque(value.kemOutput).opaque(value.ciphertext);

export const random=(length:number)=>randomBytes(length);
