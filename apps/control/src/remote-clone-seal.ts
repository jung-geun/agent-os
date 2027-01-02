import {createCipheriv,createDecipheriv,createHash,createPublicKey,diffieHellman,generateKeyPairSync,hkdfSync,randomBytes,type KeyObject} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {remoteLimits,remoteProtocol,type RemoteCloneRequest} from '@agent-os/contracts/remote-clone';

/*
 * The sealed stream of `agentos remote clone` (docs/remote.md). SSH already authenticates and encrypts the connection; this is a second
 * layer, so that the plain text exists only in the two Controls and in the receiving CLI's memory, never in a pipe, a log or a file between.
 *
 *   receiver                                        sender
 *   one-time X25519 key pair, 32-byte nonce   →     one-time X25519 key pair
 *   key = HKDF-SHA256(ECDH, salt = nonce, info = label ‖ transcript)
 *   transcript = SHA-256(label, protocol, both public keys, nonce, the selected ids)
 *
 * Stream: the sender's public key (32 bytes), then frames of `length (u32) ‖ final (u8) ‖ AES-256-GCM ciphertext and tag`. The IV is the
 * frame index (the key is used for one stream only) and the AAD is transcript ‖ index ‖ final, so a changed, reordered, dropped, repeated or
 * foreign frame fails, a stream without its final frame is cut off, and a recorded stream fails against the next request's key.
 * `open` returns nothing until all of it is verified.
 */
const label='agentos-remote-clone',frameBytes=1024*1024,tagBytes=16,headBytes=5;
export class SealError extends AppError{constructor(reason:string){super('remote_stream_invalid','복제 데이터를 확인하지 못해 아무것도 저장하지 않았습니다: '+reason,422);this.name='SealError';}}

const raw=(key:KeyObject)=>Buffer.from(key.export({format:'jwk'}).x!,'base64url');
function publicKey(bytes:Buffer):KeyObject{return createPublicKey({key:{kty:'OKP',crv:'X25519',x:bytes.toString('base64url')},format:'jwk'});}
function transcript(receiver:Buffer,sender:Buffer,request:Pick<RemoteCloneRequest,'protocol'|'nonce'|'credentials'|'sessions'>):Buffer{
 // JSON of fixed shape: every part is delimited, so no two requests give the same bytes.
 return createHash('sha256').update(JSON.stringify([label,request.protocol,receiver.toString('base64url'),sender.toString('base64url'),request.nonce,request.credentials,request.sessions])).digest();
}
function streamKey(own:KeyObject,other:Buffer,nonce:string,bound:Buffer):Buffer{
 // OpenSSL refuses an all-zero shared secret (a low-order public key).
 const shared=diffieHellman({privateKey:own,publicKey:publicKey(other)});
 try{return Buffer.from(hkdfSync('sha256',shared,Buffer.from(nonce,'base64url'),Buffer.concat([Buffer.from(label+'/key\0'),bound]),32));}
 finally{shared.fill(0);}
}
const iv=(index:number)=>{const value=Buffer.alloc(12);value.writeUInt32BE(index,8);return value;};
const aad=(bound:Buffer,index:number,final:boolean)=>{const tail=Buffer.alloc(5);tail.writeUInt32BE(index,0);tail[4]=final?1:0;return Buffer.concat([bound,tail]);};

export function seal(request:RemoteCloneRequest,plain:Buffer):Buffer{
 if(plain.length>remoteLimits.bytes)throw new AppError('invalid_input','고른 항목이 너무 큽니다(최대 '+remoteLimits.bytes/1024/1024+'MB). 대화를 나눠서 복제하세요.',413);
 const pair=generateKeyPairSync('x25519'),receiver=Buffer.from(request.publicKey,'base64url'),sender=raw(pair.publicKey),bound=transcript(receiver,sender,request);
 let key:Buffer;
 try{key=streamKey(pair.privateKey,receiver,request.nonce,bound);}catch{throw new AppError('invalid_input','받는 쪽의 일회용 키가 올바르지 않습니다.',422);}
 try{
  const out:Buffer[]=[sender];
  for(let index=0,at=0;;index++){
   const chunk=plain.subarray(at,at+frameBytes);at+=chunk.length;
   const final=at>=plain.length,cipher=createCipheriv('aes-256-gcm',key,iv(index));
   cipher.setAAD(aad(bound,index,final));
   const body=Buffer.concat([cipher.update(chunk),cipher.final(),cipher.getAuthTag()]),head=Buffer.alloc(headBytes);
   head.writeUInt32BE(body.length,0);head[4]=final?1:0;
   out.push(head,body);
   if(final)return Buffer.concat(out);
  }
 }finally{key.fill(0);}
}

/** The receiving side of one clone: the private key lives in this object only and works for one stream. */
export class CloneReceiver{
 #pair:{publicKey:KeyObject;privateKey:KeyObject}|null=generateKeyPairSync('x25519');
 readonly request:RemoteCloneRequest;
 constructor(selected:Pick<RemoteCloneRequest,'credentials'|'sessions'>){
  this.request={protocol:remoteProtocol,publicKey:raw(this.#pair!.publicKey).toString('base64url'),nonce:randomBytes(32).toString('base64url'),credentials:[...selected.credentials],sessions:[...selected.sessions]};
 }
 /** The plain text of a whole, verified stream; the caller wipes it. Throws SealError, and then nothing of it was handed out. */
 open(stream:Buffer):Buffer{
  const pair=this.#pair;
  if(!pair)throw new SealError('이미 쓴 일회용 키입니다.');
  this.#pair=null;
  if(stream.length<32+headBytes+tagBytes)throw new SealError('중간에 끊겼습니다.');
  const sender=stream.subarray(0,32),receiver=raw(pair.publicKey),bound=transcript(receiver,Buffer.from(sender),this.request);
  let key:Buffer;
  try{key=streamKey(pair.privateKey,Buffer.from(sender),this.request.nonce,bound);}catch{throw new SealError('상대의 일회용 키가 올바르지 않습니다.');}
  const parts:Buffer[]=[];
  const wipe=()=>{for(const part of parts)part.fill(0);};
  try{
   for(let index=0,at=32;;index++){
    if(stream.length-at<headBytes)throw new SealError('중간에 끊겼습니다.');
    const length=stream.readUInt32BE(at),final=stream[at+4]===1;
    if(stream[at+4]!>1||length<tagBytes||length>frameBytes+tagBytes)throw new SealError('형식이 맞지 않습니다.');
    at+=headBytes;
    if(stream.length-at<length)throw new SealError('중간에 끊겼습니다.');
    const body=stream.subarray(at,at+length-tagBytes),tag=stream.subarray(at+length-tagBytes,at+length);at+=length;
    const decipher=createDecipheriv('aes-256-gcm',key,iv(index),{authTagLength:tagBytes});
    decipher.setAAD(aad(bound,index,final));decipher.setAuthTag(tag);
    try{const part=decipher.update(body);parts.push(part);decipher.final();}catch{throw new SealError('내용이 바뀌었거나 이 요청의 답이 아닙니다.');}
    if(!final)continue;
    if(at!==stream.length)throw new SealError('끝난 뒤에 데이터가 더 있습니다.');
    const plain=Buffer.concat(parts);wipe();return plain;
   }
  }catch(error){wipe();throw error;}
  finally{key.fill(0);}
 }
}
