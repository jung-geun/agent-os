import {createHash,createPublicKey,timingSafeEqual,verify as verifySignature,type KeyObject} from 'node:crypto';

/*
 * Minimal WebAuthn relying-party verification with node:crypto only (no @simplewebauthn; package.json may not change).
 *
 * Follows W3C Web Authentication Level 3:
 *  - registration ceremony §7.1 https://www.w3.org/TR/webauthn-3/#sctn-registering-a-new-credential
 *  - authentication ceremony §7.2 https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion
 *  - authenticator data layout §6.1 https://www.w3.org/TR/webauthn-3/#sctn-authenticator-data
 *  - attested credential data §6.5.1 https://www.w3.org/TR/webauthn-3/#sctn-attested-credential-data
 *  - "none" attestation §8.7 https://www.w3.org/TR/webauthn-3/#sctn-none-attestation
 *  - signature counter §6.1.1 https://www.w3.org/TR/webauthn-3/#sctn-sign-counter
 * Plain-language walkthrough: https://webauthn.guide/#registration and https://webauthn.guide/#authentication
 * COSE keys: RFC 9052/9053 (EC2 P-256 for ES256 = -7, RSA for RS256 = -257, RFC 8812).
 *
 * Deliberate limits: attestation conveyance "none" only (no attestation statement is trusted or needed: the owner registers their own
 * authenticator while already signed in and re-authenticated), algorithms ES256 and RS256 only, no extensions are interpreted.
 */

export class WebAuthnError extends Error {constructor(message:string){super(message);this.name='WebAuthnError';}}
const fail=(message:string):never=>{throw new WebAuthnError(message);};

export const supportedAlgorithms=[-7,-257] as const;
export type CoseAlgorithm=typeof supportedAlgorithms[number];

// ---- base64url ----
export const b64url=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64url');
export function fromB64url(text:unknown,label:string,max=65536):Buffer{
 if(typeof text!=='string'||!/^[A-Za-z0-9_-]*$/.test(text)||text.length>max)fail(label+' must be base64url');
 return Buffer.from(text as string,'base64url');
}

// ---- CBOR (RFC 8949), definite lengths only: enough for attestationObject and COSE_Key ----
export type CborValue=number|bigint|string|Buffer|boolean|null|undefined|CborValue[]|Map<CborValue,CborValue>;
export function decodeCbor(bytes:Uint8Array,start=0,depth=0):{value:CborValue;end:number}{
 const data=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 if(depth>16)fail('CBOR nesting too deep');
 if(start>=data.length)fail('CBOR truncated');
 const initial=data[start]!,major=initial>>5,info=initial&31;let offset=start+1;
 const need=(count:number)=>{if(offset+count>data.length)fail('CBOR truncated');};
 let argument:number|bigint;
 if(info<24)argument=info;
 else if(info===24){need(1);argument=data[offset]!;offset+=1;}
 else if(info===25){need(2);argument=data.readUInt16BE(offset);offset+=2;}
 else if(info===26){need(4);argument=data.readUInt32BE(offset);offset+=4;}
 else if(info===27){need(8);const big=data.readBigUInt64BE(offset);offset+=8;argument=big<=BigInt(Number.MAX_SAFE_INTEGER)?Number(big):big;}
 else return fail('CBOR indefinite lengths and reserved values are not supported');
 const length=()=>{if(typeof argument!=='number'||argument>data.length)fail('CBOR length out of range');return argument as number;};
 switch(major){
  case 0:return {value:argument,end:offset};
  case 1:return {value:typeof argument==='number'?-1-argument:-1n-argument,end:offset};
  case 2:{const size=length();need(size);return {value:Buffer.from(data.subarray(offset,offset+size)),end:offset+size};}
  case 3:{const size=length();need(size);return {value:data.subarray(offset,offset+size).toString('utf8'),end:offset+size};}
  case 4:{const size=length(),items:CborValue[]=[];for(let index=0;index<size;index++){const item=decodeCbor(data,offset,depth+1);items.push(item.value);offset=item.end;}return {value:items,end:offset};}
  case 5:{const size=length(),map=new Map<CborValue,CborValue>();for(let index=0;index<size;index++){const key=decodeCbor(data,offset,depth+1);const value=decodeCbor(data,key.end,depth+1);if(typeof key.value!=='number'&&typeof key.value!=='string')fail('CBOR map keys must be integers or text');if(map.has(key.value))fail('CBOR duplicate map key');map.set(key.value,value.value);offset=value.end;}return {value:map,end:offset};}
  case 6:return fail('CBOR tags are not supported');
  default:
   if(info===20)return {value:false,end:offset};
   if(info===21)return {value:true,end:offset};
   if(info===22)return {value:null,end:offset};
   if(info===23)return {value:undefined,end:offset};
   return fail('CBOR floats and simple values are not supported');
 }
}
function decodeAll(bytes:Uint8Array,label:string):CborValue{const {value,end}=decodeCbor(bytes);if(end!==bytes.byteLength)fail(label+' has trailing bytes');return value;}

// ---- COSE_Key → node KeyObject ----
export function coseToPublicKey(cose:CborValue):{key:KeyObject;alg:CoseAlgorithm}{
 if(!(cose instanceof Map))return fail('Credential public key is not a COSE map');
 const kty=cose.get(1),alg=cose.get(3);
 if(alg===-7){
  const crv=cose.get(-1),x=cose.get(-2),y=cose.get(-3);
  if(kty!==2||crv!==1||!Buffer.isBuffer(x)||!Buffer.isBuffer(y)||x.length!==32||y.length!==32)fail('ES256 key must be an EC2 P-256 key');
  return {alg:-7,key:createPublicKey({key:{kty:'EC',crv:'P-256',x:b64url(x as Buffer),y:b64url(y as Buffer)},format:'jwk'})};
 }
 if(alg===-257){
  const n=cose.get(-1),e=cose.get(-2);
  if(kty!==3||!Buffer.isBuffer(n)||!Buffer.isBuffer(e)||n.length<256||n.length>1024||e.length<1||e.length>8)fail('RS256 key must be an RSA key of 2048 bits or more');
  return {alg:-257,key:createPublicKey({key:{kty:'RSA',n:b64url(n as Buffer),e:b64url(e as Buffer)},format:'jwk'})};
 }
 return fail('Only ES256 (-7) and RS256 (-257) credentials are accepted');
}

// ---- authenticator data (§6.1) ----
export const flagUP=0x01,flagUV=0x04,flagBE=0x08,flagBS=0x10,flagAT=0x40,flagED=0x80;
export interface AuthenticatorData {rpIdHash:Buffer;flags:number;signCount:number;credential?:{aaguid:Buffer;id:Buffer;publicKey:KeyObject;alg:CoseAlgorithm}}
export function parseAuthenticatorData(data:Buffer):AuthenticatorData{
 if(data.length<37)fail('Authenticator data is too short');
 const rpIdHash=data.subarray(0,32),flags=data[32]!,signCount=data.readUInt32BE(33);
 if(!(flags&flagBE)&&(flags&flagBS))fail('Authenticator data says backed up but not backup eligible');
 let offset=37,credential:AuthenticatorData['credential'];
 if(flags&flagAT){
  if(data.length<offset+18)fail('Attested credential data is truncated');
  const aaguid=data.subarray(offset,offset+16),length=data.readUInt16BE(offset+16);offset+=18;
  if(length<16||length>1023||data.length<offset+length)fail('Credential id length is invalid');
  const id=data.subarray(offset,offset+length);offset+=length;
  const cose=decodeCbor(data,offset);offset=cose.end;
  const key=coseToPublicKey(cose.value);credential={aaguid,id,publicKey:key.key,alg:key.alg};
 }
 if(flags&flagED){const extensions=decodeCbor(data,offset);offset=extensions.end;}
 if(offset!==data.length)fail('Authenticator data has trailing bytes');
 return {rpIdHash,flags,signCount,...credential?{credential}:{}};
}

// ---- client data (§5.8.1) ----
interface ExpectedCeremony {challenge:string;origin:string;rpId:string;requireUserVerification:boolean}
function checkClientData(raw:Buffer,type:'webauthn.create'|'webauthn.get',expected:ExpectedCeremony):void{
 let client:unknown;
 try{client=JSON.parse(raw.toString('utf8'));}catch{fail('clientDataJSON is not JSON');}
 if(!client||typeof client!=='object')fail('clientDataJSON is not an object');
 const value=client as {type?:unknown;challenge?:unknown;origin?:unknown;crossOrigin?:unknown;topOrigin?:unknown};
 if(value.type!==type)fail('clientDataJSON type must be '+type);
 if(typeof value.challenge!=='string'||!sameText(value.challenge,expected.challenge))fail('Challenge does not match');
 if(value.origin!==expected.origin)fail('Origin does not match');
 if(value.crossOrigin===true||value.topOrigin!==undefined)fail('Cross-origin ceremonies are not accepted');
}
function checkFlags(auth:AuthenticatorData,expected:ExpectedCeremony):void{
 const rpIdHash=createHash('sha256').update(expected.rpId).digest();
 if(!timingSafeEqual(auth.rpIdHash,rpIdHash))fail('RP ID hash does not match');
 if(!(auth.flags&flagUP))fail('User presence flag is not set');
 if(expected.requireUserVerification&&!(auth.flags&flagUV))fail('User verification is required');
}
const sameText=(a:string,b:string)=>a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));

export interface RegistrationResponse {id:string;rawId?:string;type:string;response:{clientDataJSON:string;attestationObject:string;transports?:string[]}}
export interface VerifiedRegistration {credentialId:string;publicKey:string;alg:CoseAlgorithm;signCount:number;userVerified:boolean;backupEligible:boolean;transports:string[]}
/** Registration ceremony §7.1 steps 5-26 for attestation "none". publicKey is SPKI DER in base64url. */
export function verifyRegistration(input:RegistrationResponse,expected:ExpectedCeremony):VerifiedRegistration{
 if(input.type!=='public-key')fail('Credential type must be public-key');
 const clientData=fromB64url(input.response.clientDataJSON,'clientDataJSON',8192);
 checkClientData(clientData,'webauthn.create',expected);
 const attestation=decodeAll(fromB64url(input.response.attestationObject,'attestationObject'),'attestationObject');
 if(!(attestation instanceof Map))return fail('attestationObject is not a map');
 const fmt=attestation.get('fmt'),attStmt=attestation.get('attStmt'),authData=attestation.get('authData');
 if(fmt!=='none')fail('Only attestation "none" is accepted');
 if(!(attStmt instanceof Map)||attStmt.size!==0)fail('Attestation "none" must have an empty statement');
 if(!Buffer.isBuffer(authData))return fail('authData is missing');
 const parsed=parseAuthenticatorData(authData);
 checkFlags(parsed,expected);
 if(!(parsed.flags&flagAT)||!parsed.credential)return fail('Attested credential data is missing');
 const credentialId=b64url(parsed.credential.id);
 if(input.id!==credentialId||(input.rawId!==undefined&&input.rawId!==credentialId))fail('Credential id does not match the authenticator data');
 const transports=Array.isArray(input.response.transports)?input.response.transports.filter((item):item is string=>typeof item==='string'&&/^[a-z-]{1,20}$/.test(item)).slice(0,8):[];
 return {credentialId,publicKey:b64url(parsed.credential.publicKey.export({type:'spki',format:'der'})),alg:parsed.credential.alg,signCount:parsed.signCount,
  userVerified:Boolean(parsed.flags&flagUV),backupEligible:Boolean(parsed.flags&flagBE),transports};
}

export interface AssertionResponse {id:string;rawId?:string;type:string;response:{clientDataJSON:string;authenticatorData:string;signature:string;userHandle?:string|null}}
export interface StoredCredential {credentialId:string;publicKey:string;alg:number;signCount:number;userHandle:string}
/** Authentication ceremony §7.2 steps 5-24. Returns the new signature counter and whether the user was verified. */
export function verifyAssertion(input:AssertionResponse,credential:StoredCredential,expected:ExpectedCeremony):{signCount:number;userVerified:boolean}{
 if(input.type!=='public-key')fail('Credential type must be public-key');
 if(input.id!==credential.credentialId||(input.rawId!==undefined&&input.rawId!==input.id))fail('Credential id does not match');
 if(input.response.userHandle!==undefined&&input.response.userHandle!==null&&input.response.userHandle!==''&&input.response.userHandle!==credential.userHandle)fail('User handle does not match');
 const clientData=fromB64url(input.response.clientDataJSON,'clientDataJSON',8192);
 checkClientData(clientData,'webauthn.get',expected);
 const authData=fromB64url(input.response.authenticatorData,'authenticatorData',8192),parsed=parseAuthenticatorData(authData);
 checkFlags(parsed,expected);
 const signed=Buffer.concat([authData,createHash('sha256').update(clientData).digest()]);
 const signature=fromB64url(input.response.signature,'signature',2048);
 if(credential.alg!==-7&&credential.alg!==-257)fail('Unsupported stored algorithm');
 const key=createPublicKey({key:Buffer.from(credential.publicKey,'base64url'),format:'der',type:'spki'});
 if(!verifySignature('sha256',signed,key,signature))fail('Signature is invalid');
 // §6.1.1: a counter that does not grow (when either side is non-zero) signals a cloned authenticator.
 if((parsed.signCount!==0||credential.signCount!==0)&&parsed.signCount<=credential.signCount)fail('Signature counter did not increase (possible cloned authenticator)');
 return {signCount:parsed.signCount,userVerified:Boolean(parsed.flags&flagUV)};
}
