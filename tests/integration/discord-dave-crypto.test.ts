import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {decryptWithLabel,deriveKeyPair,deriveSecret,deriveTreeSecret,encryptWithLabel,expandWithLabel,hpkeExport,hpkeOpen,hpkeSeal,publicKeyOf,refHash,setupBaseR,setupBaseS,signWithLabel,verifyWithLabel} from '../../apps/control/src/discord-dave-crypto.ts';
import {decode,encode,TlsError,TlsReader,varint} from '../../apps/control/src/discord-dave-tls.ts';

/*
 * Vectors: MLS crypto-basics (cipher suite 2) from https://github.com/mlswg/mls-implementations/blob/main/test-vectors/crypto-basics.json
 * and RFC 9180 Appendix A.3.1 (DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, base mode; the same values as
 * https://github.com/cfrg/draft-irtf-cfrg-hpke/blob/master/test-vectors.json, first 3 encryptions kept).
 */
const fixture=(name:string)=>JSON.parse(readFileSync(new URL('../fixtures/dave/'+name,import.meta.url),'utf8'));
const hex=(value:string)=>Buffer.from(value,'hex');

describe('MLS TLS presentation language (RFC 9420 §2.1)',()=>{
 it('encodes variable-size length headers minimally and refuses bad ones',()=>{
  expect(varint(0x3f).toString('hex')).toBe('3f');
  expect(varint(0x40).toString('hex')).toBe('4040');
  expect(varint(0x3fff).toString('hex')).toBe('7fff');
  expect(varint(0x4000).toString('hex')).toBe('80004000');
  // RFC 9420 §2.1.2 examples: 0x9d7f3e7d → 494,878,333; 0x7bbd → 15,293; 0x25 → 37.
  expect(TlsReader.of(hex('9d7f3e7d')).length()).toBe(494878333);
  expect(TlsReader.of(hex('7bbd')).length()).toBe(15293);
  expect(TlsReader.of(hex('25')).length()).toBe(37);
  expect(()=>TlsReader.of(hex('4025')).length()).toThrow(TlsError);// non-minimal
  expect(()=>TlsReader.of(hex('c0000000')).length()).toThrow(TlsError);// 0b11 prefix
  const bytes=encode(w=>w.u16(7).opaque(hex('abcd')).vector([1,2,3],(v,n)=>v.u32(n)).optional(null,()=>{}).optional(5,(v,n)=>v.u8(n)));
  expect(decode(bytes,r=>[r.u16(),r.opaque().toString('hex'),r.vector(v=>v.u32()),r.optional(v=>v.u8()),r.optional(v=>v.u8())])).toEqual([7,'abcd',[1,2,3],null,5]);
  expect(()=>decode(Buffer.concat([bytes,hex('00')]),r=>r.u16())).toThrow(TlsError);
 });
});

describe('MLS cipher suite 2 crypto-basics vectors',()=>{
 const [v]=fixture('mls-crypto-basics.json');
 it('RefHash, ExpandWithLabel, DeriveSecret, DeriveTreeSecret',()=>{
  expect(refHash(v.ref_hash.label,hex(v.ref_hash.value)).toString('hex')).toBe(v.ref_hash.out);
  const e=v.expand_with_label;
  expect(expandWithLabel(hex(e.secret),e.label,hex(e.context),e.length).toString('hex')).toBe(e.out);
  expect(deriveSecret(hex(v.derive_secret.secret),v.derive_secret.label).toString('hex')).toBe(v.derive_secret.out);
  const t=v.derive_tree_secret;
  expect(deriveTreeSecret(hex(t.secret),t.label,t.generation,t.length).toString('hex')).toBe(t.out);
 });
 it('SignWithLabel: verifies the vector signature, and a fresh signature verifies',()=>{
  const s=v.sign_with_label;
  expect(publicKeyOf(hex(s.priv)).toString('hex')).toBe(s.pub);
  expect(verifyWithLabel(hex(s.pub),s.label,hex(s.content),hex(s.signature))).toBe(true);
  const fresh=signWithLabel(hex(s.priv),s.label,hex(s.content));
  expect(verifyWithLabel(hex(s.pub),s.label,hex(s.content),fresh)).toBe(true);
  expect(verifyWithLabel(hex(s.pub),s.label+'x',hex(s.content),fresh)).toBe(false);
 });
 it('EncryptWithLabel: decrypts the vector, and round-trips',()=>{
  const c=v.encrypt_with_label;
  expect(publicKeyOf(hex(c.priv)).toString('hex')).toBe(c.pub);
  expect(decryptWithLabel(hex(c.priv),c.label,hex(c.context),hex(c.kem_output),hex(c.ciphertext))?.toString('hex')).toBe(c.plaintext);
  const sealed=encryptWithLabel(hex(c.pub),c.label,hex(c.context),hex(c.plaintext));
  expect(decryptWithLabel(hex(c.priv),c.label,hex(c.context),sealed.kemOutput,sealed.ciphertext)?.toString('hex')).toBe(c.plaintext);
  expect(decryptWithLabel(hex(c.priv),c.label,hex('00'),sealed.kemOutput,sealed.ciphertext)).toBeNull();
 });
});

describe('HPKE RFC 9180 A.3.1 (DHKEM P-256, HKDF-SHA256, AES-128-GCM, base)',()=>{
 const [v]=fixture('hpke-p256-base.json');
 it('DeriveKeyPair, encapsulation, key schedule, seal/open and export match the RFC',()=>{
  const recipient=deriveKeyPair(hex(v.ikmR)),ephemeral=deriveKeyPair(hex(v.ikmE));
  expect(recipient.priv.toString('hex')).toBe(v.skRm);
  expect(recipient.pub.toString('hex')).toBe(v.pkRm);
  expect(ephemeral.priv.toString('hex')).toBe(v.skEm);
  expect(ephemeral.pub.toString('hex')).toBe(v.pkEm);
  const sender=setupBaseS(recipient.pub,hex(v.info),ephemeral);
  expect(sender.enc.toString('hex')).toBe(v.enc);
  expect(sender.sharedSecret.toString('hex')).toBe(v.shared_secret);
  expect(sender.key.toString('hex')).toBe(v.key);
  expect(sender.baseNonce.toString('hex')).toBe(v.base_nonce);
  expect(sender.exporterSecret.toString('hex')).toBe(v.exporter_secret);
  const receiver=setupBaseR(hex(v.enc),recipient.priv,hex(v.info));
  expect(receiver.key.toString('hex')).toBe(v.key);
  v.encryptions.forEach((e:{aad:string;ct:string;pt:string},sequence:number)=>{
   expect(hpkeSeal(sender,hex(e.aad),hex(e.pt),sequence).toString('hex')).toBe(e.ct);
   expect(hpkeOpen(receiver,hex(e.aad),hex(e.ct),sequence)?.toString('hex')).toBe(e.pt);
  });
  for(const e of v.exports)expect(hpkeExport(receiver,hex(e.exporter_context),e.L).toString('hex')).toBe(e.exported_value);
 });
});
