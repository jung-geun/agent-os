import {test} from 'vitest';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {base32Decode,base32Encode,generateBackupCodes,hotp,normalizeBackupCode,otpauthUri,totp,totpStep,verifyTotp} from '../../apps/control/src/login-totp.ts';
import {WebAuthnError,decodeCbor,verifyAssertion,verifyRegistration} from '../../apps/control/src/webauthn.ts';
import {LoginThrottle,limits,oauthResumeUrl} from '../../apps/control/src/login-security.ts';
import {FakeAuthenticator,cbor} from './webauthn-fake.ts';

test('TOTP matches RFC 6238 Appendix B test vectors (SHA-1, SHA-256, SHA-512, 8 digits) and RFC 4226 Appendix D',()=>{
 const sha1=Buffer.from('12345678901234567890'),sha256=Buffer.from('12345678901234567890123456789012'),sha512=Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
 const vectors:[number,string,string,string][]=[
  [59,'94287082','46119246','90693936'],[1111111109,'07081804','68084774','25091201'],[1111111111,'14050471','67062674','99943326'],
  [1234567890,'89005924','91819424','93441116'],[2000000000,'69279037','90698825','38618901'],[20000000000,'65353130','77737706','47863826'],
 ];
 for(const [seconds,one,two,five] of vectors){
  assert.equal(totp(sha1,seconds*1000,{digits:8}),one,'SHA1 '+seconds);
  assert.equal(totp(sha256,seconds*1000,{digits:8,algorithm:'sha256'}),two,'SHA256 '+seconds);
  assert.equal(totp(sha512,seconds*1000,{digits:8,algorithm:'sha512'}),five,'SHA512 '+seconds);
 }
 // RFC 4226 Appendix D: HOTP for counters 0..9 with the same SHA-1 secret.
 assert.deepEqual([0,1,2,3,4,5,6,7,8,9].map(counter=>hotp(sha1,counter)),['755224','287082','359152','969429','338314','254676','287922','162583','399871','520489']);
});

test('TOTP verification: ±1 step window, constant 6 digits, no reuse of a step or anything older',()=>{
 const secret=randomBytes(20),now=Date.UTC(2026,11,12,9,0,10),step=totpStep(now);
 assert.equal(verifyTotp(secret,totp(secret,now),now,0),step);
 assert.equal(verifyTotp(secret,totp(secret,now-30_000),now,0),step-1);
 assert.equal(verifyTotp(secret,totp(secret,now+30_000),now,0),step+1);
 assert.equal(verifyTotp(secret,totp(secret,now-60_000),now,0),null,'two steps back is outside the window');
 assert.equal(verifyTotp(secret,totp(secret,now),now,step),null,'replay of the accepted step');
 assert.equal(verifyTotp(secret,totp(secret,now-30_000),now,step),null,'an older step after a newer success');
 assert.equal(verifyTotp(secret,'12345',now,0),null);assert.equal(verifyTotp(secret,'abcdef',now,0),null);
 assert.equal(verifyTotp(secret,totp(secret,now).slice(0,3)+' '+totp(secret,now).slice(3),now,0),step,'spaces are ignored');
});

test('base32 (RFC 4648 vectors), otpauth URI and backup codes',()=>{
 for(const [plain,encoded] of [['',''],['f','MY'],['fo','MZXQ'],['foo','MZXW6'],['foob','MZXW6YQ'],['fooba','MZXW6YTB'],['foobar','MZXW6YTBOI']] as const){
  assert.equal(base32Encode(Buffer.from(plain)),encoded);assert.equal(base32Decode(encoded).toString(),plain);
 }
 const secret=randomBytes(20),uri=new URL(otpauthUri(secret,'owner'));
 assert.equal(uri.protocol,'otpauth:');assert.equal(uri.host,'totp');assert.equal(decodeURIComponent(uri.pathname),'/AgentOS:owner');
 assert.deepEqual(base32Decode(uri.searchParams.get('secret')!),secret);assert.equal(uri.searchParams.get('digits'),'6');assert.equal(uri.searchParams.get('period'),'30');
 const codes=generateBackupCodes();
 assert.equal(codes.length,10);assert.equal(new Set(codes).size,10);
 for(const code of codes){assert.match(code,/^[a-z2-9]{5}-[a-z2-9]{5}$/);assert.equal(normalizeBackupCode(code.toUpperCase().replace('-',' ')),code.replace('-',''));}
 assert.equal(normalizeBackupCode('short'),null);
});

const origin='https://agentos.example.test',rpId='agentos.example.test';
const expected=(challenge:string,requireUserVerification=false)=>({challenge,origin,rpId,requireUserVerification});
const handle='u'.repeat(43);

test('WebAuthn registration and assertion with real ES256 and RS256 signatures',()=>{
 for(const alg of [-7,-257] as const){
  const authenticator=new FakeAuthenticator({alg,rpId,origin});
  const challenge=randomBytes(32).toString('base64url');
  const registered=verifyRegistration(authenticator.register(challenge),expected(challenge,true));
  assert.equal(registered.alg,alg);assert.equal(registered.credentialId,authenticator.id);assert.equal(registered.userVerified,true);
  const stored={credentialId:registered.credentialId,publicKey:registered.publicKey,alg:registered.alg,signCount:registered.signCount,userHandle:handle};
  const login=randomBytes(32).toString('base64url');
  const result=verifyAssertion(authenticator.assert(login,handle),stored,expected(login,true));
  assert.equal(result.signCount,1);assert.equal(result.userVerified,true);
 }
});

test('WebAuthn refuses wrong origin, type, challenge, RP ID, missing UP/UV, cross-origin, non-none attestation, tampering and counter rollback',()=>{
 const authenticator=new FakeAuthenticator({alg:-7,rpId,origin});
 const challenge='c'.repeat(43);
 const refuse=(run:()=>unknown,pattern:RegExp)=>assert.throws(run,(error:unknown)=>error instanceof WebAuthnError&&pattern.test(error.message));
 refuse(()=>verifyRegistration(authenticator.register(challenge,{origin:'https://evil.example'}),expected(challenge)),/Origin/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{type:'webauthn.get'}),expected(challenge)),/type/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{challenge:'d'.repeat(43)}),expected(challenge)),/Challenge/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{rpId:'evil.example'}),expected(challenge)),/RP ID/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{flags:0x40}),expected(challenge)),/presence/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{flags:0x41}),expected(challenge,true)),/verification/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{crossOrigin:true}),expected(challenge)),/Cross-origin/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{fmt:'packed'}),expected(challenge)),/none/);
 refuse(()=>verifyRegistration(authenticator.register(challenge,{id:'A'.repeat(43)}),expected(challenge)),/Credential id/);
 const registered=verifyRegistration(authenticator.register(challenge),expected(challenge));
 const stored={credentialId:registered.credentialId,publicKey:registered.publicKey,alg:registered.alg,signCount:0,userHandle:handle};
 refuse(()=>verifyAssertion(authenticator.assert(challenge,handle,{origin:'http://agentos.example.test'}),stored,expected(challenge)),/Origin/);
 refuse(()=>verifyAssertion(authenticator.assert(challenge,handle,{type:'webauthn.create'}),stored,expected(challenge)),/type/);
 refuse(()=>verifyAssertion(authenticator.assert(challenge,handle,{rpId:'example.test'}),stored,expected(challenge)),/RP ID/);
 refuse(()=>verifyAssertion(authenticator.assert(challenge,handle,{flags:0x01}),stored,expected(challenge,true)),/verification/);
 refuse(()=>verifyAssertion(authenticator.assert(challenge,'someone-else'),stored,expected(challenge)),/User handle/);
 const tampered=authenticator.assert(challenge,handle);const bytes=Buffer.from(tampered.response.authenticatorData,'base64url');bytes[36]=bytes[36]!^1;
 refuse(()=>verifyAssertion({...tampered,response:{...tampered.response,authenticatorData:bytes.toString('base64url')}},stored,expected(challenge)),/Signature/);
 const first=verifyAssertion(authenticator.assert(challenge,handle),stored,expected(challenge));
 refuse(()=>verifyAssertion(authenticator.assert(challenge,handle,{signCount:first.signCount}),{...stored,signCount:first.signCount},expected(challenge)),/counter/);
 // Authenticators that never count (always 0, common for synced passkeys) stay accepted.
 const zero=new FakeAuthenticator({alg:-7,rpId,origin,counter:false}),zeroReg=verifyRegistration(zero.register(challenge),expected(challenge));
 assert.equal(verifyAssertion(zero.assert(challenge,handle),{credentialId:zeroReg.credentialId,publicKey:zeroReg.publicKey,alg:-7,signCount:0,userHandle:handle},expected(challenge)).signCount,0);
});

test('CBOR decoder: definite lengths only, no trailing or duplicate data',()=>{
 assert.deepEqual(decodeCbor(cbor(new Map<never,never>([[1 as never,-7 as never]]))).value,new Map([[1,-7]]));
 assert.throws(()=>decodeCbor(Buffer.from([0x5f,0x41,0x00,0xff])),/indefinite/);
 assert.throws(()=>decodeCbor(Buffer.from([0x58,0x10,0x00])),/truncated|out of range/);
 assert.throws(()=>decodeCbor(Buffer.from([0xa2,0x01,0x01,0x01,0x02])),/duplicate/);
 assert.throws(()=>decodeCbor(Buffer.from([0xc1,0x00])),/tags/);
 assert.equal(createHash('sha256').update('x').digest().length,32);
});

test('login throttle locks an IP after repeated failures and unlocks after the lock time',()=>{
 let now=0;const throttle=new LoginThrottle(()=>now),keys=[{key:'ip:a',limit:limits.ipFailures}];
 for(let i=0;i<limits.ipFailures-1;i++){throttle.check(['ip:a']);throttle.fail(keys);}
 throttle.check(['ip:a']);throttle.fail(keys);
 assert.throws(()=>throttle.check(['ip:a']),/잠시 잠겼습니다/);throttle.check(['ip:b']);
 now+=limits.lockMs+1;throttle.check(['ip:a']);
});

test('OAuth resume URL drops the signature parameters and a forced re-login prompt',()=>{
 assert.equal(oauthResumeUrl(null),null);assert.equal(oauthResumeUrl('foo=bar'),null);
 const url=new URL(oauthResumeUrl('response_type=code&client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%2Fcb&prompt=login+consent&exp=1&sig=x&ba_iat=2&ba_param=a&ba_pl=s')!,'https://x');
 assert.equal(url.pathname,'/api/auth/oauth2/authorize');
 assert.deepEqual([...url.searchParams.keys()].sort(),['client_id','prompt','redirect_uri','response_type']);assert.equal(url.searchParams.get('prompt'),'consent');
});
