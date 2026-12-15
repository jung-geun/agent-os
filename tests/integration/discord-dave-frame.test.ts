import {createCipheriv} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {deriveTreeSecret} from '../../apps/control/src/discord-dave-crypto.ts';
import {expandNonce,FrameDecryptor,FrameEncryptor,KeyRatchet,OPUS_SILENCE,parseFrame,readUleb128,wrappedGeneration,writeUleb128} from '../../apps/control/src/discord-dave-frame.ts';

/*
 * DAVE frame transform (protocol.md "Payload Format", libdave encryptor/decryptor/cryptor_manager). libdave has no known-answer
 * frame vectors (its cryptor tests use a static test key and only round-trip), so the layout is checked here against AES-128-GCM
 * computed directly with node:crypto; the key ratchet is the MLS hash ratchet already checked with the secret-tree vectors, and its
 * first steps are recomputed here with DeriveTreeSecret. libdave's fuzz corpus (cpp/afl-driver/input, 12 smallest seeds) is
 * replayed through the decryptor as libdave's corpus_regression_tests does.
 */
const base=Buffer.from('000102030405060708090a0b0c0d0e0f','hex');
const opus=Buffer.from('fc0d5c12a1b2c3d4e5f60718293a4b5c6d7e8f','hex');
const gcm=(key:Buffer,nonce:Buffer,aad:Buffer,plain:Buffer)=>{const c=createCipheriv('aes-128-gcm',key,nonce);c.setAAD(aad);const ct=Buffer.concat([c.update(plain),c.final()]);return {ct,tag:c.getAuthTag()};};
const clock=()=>{let t=1_000_000;return {now:()=>t,advance:(ms:number)=>{t+=ms;}};};

describe('DAVE frame format',()=>{
 it('ULEB128 as in the protocol (and WebRTC leb128)',()=>{
  for(const [value,bytes] of [[0,'00'],[127,'7f'],[128,'8001'],[300,'ac02'],[16383,'ff7f'],[16384,'808001'],[0xffffffff,'ffffffff0f']] as const){
   expect(writeUleb128(value).toString('hex')).toBe(bytes);
   expect(readUleb128(Buffer.from(bytes,'hex'),0,bytes.length/2)).toEqual({value,next:bytes.length/2});
  }
  expect(readUleb128(Buffer.from('80','hex'),0,1)).toBeNull();
 });
 it('the key ratchet is the MLS hash ratchet: key(g) = DeriveTreeSecret(secret_g, "key", g, 16)',()=>{
  const ratchet=new KeyRatchet(base);
  expect(ratchet.key(0).equals(deriveTreeSecret(base,'key',0,16))).toBe(true);
  const secret1=deriveTreeSecret(base,'secret',0,32);
  expect(ratchet.key(1).equals(deriveTreeSecret(secret1,'key',1,16))).toBe(true);
  expect(ratchet.key(2).equals(deriveTreeSecret(deriveTreeSecret(secret1,'secret',1,32),'key',2,16))).toBe(true);
  ratchet.erase(0);
  expect(()=>ratchet.key(0)).toThrow(/erased/);
 });
 it('an Opus frame is encrypted whole: ciphertext | 8-byte tag | ULEB128 nonce | size | FA FA, nonce 1 first, 12-byte nonce little-endian',()=>{
  const encryptor=new FrameEncryptor();
  encryptor.setKeyRatchet(new KeyRatchet(base));
  const frame=encryptor.encrypt(opus)!;
  const key=deriveTreeSecret(base,'key',0,16);
  expect(expandNonce(1).toString('hex')).toBe('000000000000000001000000');
  const {ct,tag}=gcm(key,expandNonce(1),Buffer.alloc(0),opus);
  expect(frame.toString('hex')).toBe(ct.toString('hex')+tag.subarray(0,8).toString('hex')+'01'+'0c'+'fafa');
  const second=encryptor.encrypt(opus)!;
  expect(parseFrame(second)!.nonce).toBe(2);
  // Large nonces take several ULEB128 bytes and the supplemental size grows with them.
  const parsed=parseFrame(frame)!;
  expect(parsed).toMatchObject({nonce:1,ranges:[],mediaSize:opus.length});
 });
 it('round-trips many frames; refuses replays, tampering and other keys; accepts reordering inside the window',()=>{
  const encryptor=new FrameEncryptor(),decryptor=new FrameDecryptor();
  encryptor.setKeyRatchet(new KeyRatchet(base));decryptor.transitionToKeyRatchet(new KeyRatchet(base));
  const frames=Array.from({length:50},(_,i)=>encryptor.encrypt(Buffer.concat([opus,Buffer.from([i])]))!);
  const order=[0,1,2,5,3,4,...Array.from({length:44},(_,i)=>i+6)];
  for(const i of order)expect(decryptor.decrypt(frames[i]!)?.at(-1)).toBe(i);
  expect(decryptor.decrypt(frames[3]!)).toBeNull();// replay
  const tampered=Buffer.from(frames[49]!);tampered[2]!^=1;
  expect(decryptor.decrypt(tampered)).toBeNull();
  const other=new FrameDecryptor();other.transitionToKeyRatchet(new KeyRatchet(Buffer.alloc(16,7)));
  const fresh=encryptor.encrypt(opus)!;
  expect(other.decrypt(fresh)).toBeNull();
  expect(decryptor.decrypt(fresh)!.equals(opus)).toBe(true);
 });
 it('passes the SFU silence frame always, and plain frames only in passthrough',()=>{
  const decryptor=new FrameDecryptor();
  decryptor.transitionToKeyRatchet(new KeyRatchet(base));
  expect(decryptor.decrypt(OPUS_SILENCE)!.equals(OPUS_SILENCE)).toBe(true);
  expect(decryptor.decrypt(opus)).toBeNull();
  decryptor.transitionToPassthrough(true);
  expect(decryptor.decrypt(opus)!.equals(opus)).toBe(true);
  const encryptor=new FrameEncryptor();encryptor.passthrough=true;
  expect(encryptor.encrypt(opus)!.equals(opus)).toBe(true);
  encryptor.passthrough=false;
  expect(encryptor.encrypt(opus)).toBeNull();// no key: dropped, never sent in the clear
 });
 it('keeps the previous epoch\'s ratchet for 10 s after a transition, and passthrough for 10 s after leaving it',()=>{
  const time=clock();
  const decryptor=new FrameDecryptor(time.now);
  const oldSender=new FrameEncryptor(),newSender=new FrameEncryptor();
  oldSender.setKeyRatchet(new KeyRatchet(base));newSender.setKeyRatchet(new KeyRatchet(Buffer.alloc(16,9)));
  decryptor.transitionToKeyRatchet(new KeyRatchet(base));
  expect(decryptor.decrypt(oldSender.encrypt(opus)!)).not.toBeNull();
  decryptor.transitionToKeyRatchet(new KeyRatchet(Buffer.alloc(16,9)));
  // Reinstalling a live ratchet changes nothing (no fresh replay window).
  decryptor.transitionToKeyRatchet(new KeyRatchet(Buffer.alloc(16,9)));
  expect(decryptor.decrypt(newSender.encrypt(opus)!)).not.toBeNull();
  time.advance(9_000);
  expect(decryptor.decrypt(oldSender.encrypt(opus)!)).not.toBeNull();
  time.advance(2_000);
  expect(decryptor.decrypt(oldSender.encrypt(opus)!)).toBeNull();
  expect(decryptor.decrypt(newSender.encrypt(opus)!)).not.toBeNull();
  decryptor.transitionToPassthrough(true);decryptor.transitionToPassthrough(false,10_000);
  expect(decryptor.decrypt(opus)).not.toBeNull();
  time.advance(10_001);
  expect(decryptor.decrypt(opus)).toBeNull();
 });
 it('ratchets the key when the nonce\'s top byte (generation) changes, within the ratchet age limit',()=>{
  const time=clock();
  const decryptor=new FrameDecryptor(time.now);
  decryptor.transitionToKeyRatchet(new KeyRatchet(base));
  const ratchet=new KeyRatchet(base);
  const frameAt=(nonce:number)=>{const {ct,tag}=gcm(ratchet.key(nonce>>>24),expandNonce(nonce),Buffer.alloc(0),opus);const n=writeUleb128(nonce);return Buffer.concat([ct,tag.subarray(0,8),n,Buffer.from([8+n.length+3]),Buffer.from([0xfa,0xfa])]);};
  expect(decryptor.decrypt(frameAt(5))!.equals(opus)).toBe(true);
  // Generation 1 right away is impossible at 170 frames/s: refused until the ratchet is old enough.
  expect(decryptor.decrypt(frameAt(0x01000003))).toBeNull();
  time.advance(Math.ceil(2**24/170)*1000+1000);
  expect(decryptor.decrypt(frameAt(0x01000004))!.equals(opus)).toBe(true);
  expect(wrappedGeneration(255,0)).toBe(256);
  expect(wrappedGeneration(256,3)).toBe(259);
 });
 it('decrypts frames with unencrypted ranges (authenticated, left in place)',()=>{
  const key=new KeyRatchet(base).key(0);
  const media=Buffer.from('9d012a0102030405060708090a0b0c','hex');// 1 unencrypted header byte, like VP8
  const header=media.subarray(0,1),body=media.subarray(1);
  const {ct,tag}=gcm(key,expandNonce(7),header,body);
  const supplemental=Buffer.concat([tag.subarray(0,8),writeUleb128(7),writeUleb128(0),writeUleb128(1)]);
  const frame=Buffer.concat([header,ct,supplemental,Buffer.from([supplemental.length+3,0xfa,0xfa])]);
  const decryptor=new FrameDecryptor();decryptor.transitionToKeyRatchet(new KeyRatchet(base));
  expect(decryptor.decrypt(frame)!.equals(media)).toBe(true);
  // Overlapping or out-of-frame ranges fail the protocol frame check.
  const bad=Buffer.concat([header,ct,tag.subarray(0,8),writeUleb128(7),writeUleb128(0),writeUleb128(99),Buffer.from([8+1+2+3,0xfa,0xfa])]);
  expect(parseFrame(bad)).toBeNull();
 });
 it('replays libdave\'s fuzz corpus seeds without throwing',()=>{
  const corpus=JSON.parse(readFileSync(new URL('../fixtures/dave/libdave-fuzz-corpus.json',import.meta.url),'utf8'));
  for(const input of corpus.inputs){
   const data=Buffer.from(input.base64,'base64');
   const frame=data.subarray(0,Math.max(0,data.length-1));// FuzzedDataProvider takes the media type from the last byte
   for(const passthrough of [false,true]){
    const decryptor=new FrameDecryptor();decryptor.transitionToKeyRatchet(new KeyRatchet(base));decryptor.transitionToPassthrough(passthrough);
    expect(()=>decryptor.decrypt(frame)).not.toThrow();
    expect(()=>parseFrame(frame)).not.toThrow();
   }
  }
 });
});
