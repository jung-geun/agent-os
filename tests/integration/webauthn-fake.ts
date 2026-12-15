import {createHash,generateKeyPairSync,randomBytes,sign,type KeyObject} from 'node:crypto';

/*
 * A software WebAuthn authenticator for tests: real ES256 (P-256) or RS256 key pairs from node:crypto, real CBOR attestation objects
 * (attestation "none") and real signatures over authenticatorData || SHA-256(clientDataJSON), so apps/control/src/webauthn.ts is
 * exercised exactly as with a browser and a security key. Overrides produce the violations the verifier must refuse.
 */
type Cbor=number|string|Buffer|boolean|Cbor[]|Map<Cbor,Cbor>;
function head(major:number,length:number):Buffer{
 if(length<24)return Buffer.from([(major<<5)|length]);
 if(length<256)return Buffer.from([(major<<5)|24,length]);
 if(length<65536){const b=Buffer.alloc(3);b[0]=(major<<5)|25;b.writeUInt16BE(length,1);return b;}
 const b=Buffer.alloc(5);b[0]=(major<<5)|26;b.writeUInt32BE(length,1);return b;
}
export function cbor(value:Cbor):Buffer{
 if(typeof value==='number')return value>=0?head(0,value):head(1,-1-value);
 if(typeof value==='boolean')return Buffer.from([value?0xf5:0xf4]);
 if(typeof value==='string'){const bytes=Buffer.from(value,'utf8');return Buffer.concat([head(3,bytes.length),bytes]);}
 if(Buffer.isBuffer(value))return Buffer.concat([head(2,value.length),value]);
 if(Array.isArray(value))return Buffer.concat([head(4,value.length),...value.map(cbor)]);
 return Buffer.concat([head(5,value.size),...[...value].flatMap(([key,item])=>[cbor(key),cbor(item)])]);
}
const sha256=(data:string|Buffer)=>createHash('sha256').update(data).digest();
const b64=(data:Buffer)=>data.toString('base64url');

export interface CeremonyOverrides {origin?:string;type?:string;challenge?:string;rpId?:string;flags?:number;signCount?:number;crossOrigin?:boolean;fmt?:string;userHandle?:string|null;id?:string}
export class FakeAuthenticator {
 readonly credentialId=randomBytes(32);
 signCount=0;
 private readonly privateKey:KeyObject;
 private readonly cose:Map<Cbor,Cbor>;
 constructor(readonly options:{alg:-7|-257;rpId:string;origin:string;userVerification?:boolean;counter?:boolean}){
  if(options.alg===-7){
   const pair=generateKeyPairSync('ec',{namedCurve:'P-256'});this.privateKey=pair.privateKey;
   const jwk=pair.publicKey.export({format:'jwk'});
   this.cose=new Map<Cbor,Cbor>([[1,2],[3,-7],[-1,1],[-2,Buffer.from(jwk.x!,'base64url')],[-3,Buffer.from(jwk.y!,'base64url')]]);
  }else{
   const pair=generateKeyPairSync('rsa',{modulusLength:2048});this.privateKey=pair.privateKey;
   const jwk=pair.publicKey.export({format:'jwk'});
   this.cose=new Map<Cbor,Cbor>([[1,3],[3,-257],[-1,Buffer.from(jwk.n!,'base64url')],[-2,Buffer.from(jwk.e!,'base64url')]]);
  }
 }
 get id(){return b64(this.credentialId);}
 private clientData(type:string,challenge:string,overrides:CeremonyOverrides){
  return Buffer.from(JSON.stringify({type:overrides.type??type,challenge:overrides.challenge??challenge,origin:overrides.origin??this.options.origin,...overrides.crossOrigin?{crossOrigin:true}:{}}));
 }
 private flags(base:number,overrides:CeremonyOverrides){return overrides.flags??(base|0x01|(this.options.userVerification===false?0:0x04));}
 register(challenge:string,overrides:CeremonyOverrides={}){
  const counter=Buffer.alloc(4);counter.writeUInt32BE(this.signCount);
  const length=Buffer.alloc(2);length.writeUInt16BE(this.credentialId.length);
  const authData=Buffer.concat([sha256(overrides.rpId??this.options.rpId),Buffer.from([this.flags(0x40,overrides)]),counter,Buffer.alloc(16),length,this.credentialId,cbor(this.cose)]);
  const attestationObject=cbor(new Map<Cbor,Cbor>([['fmt',overrides.fmt??'none'],['attStmt',new Map()],['authData',authData]]));
  return {id:overrides.id??this.id,rawId:overrides.id??this.id,type:'public-key',response:{clientDataJSON:b64(this.clientData('webauthn.create',challenge,overrides)),attestationObject:b64(attestationObject),transports:['internal']}};
 }
 assert(challenge:string,userHandle:string|null,overrides:CeremonyOverrides={}){
  if(overrides.signCount===undefined&&this.options.counter!==false)this.signCount++;
  const counter=Buffer.alloc(4);counter.writeUInt32BE(overrides.signCount??(this.options.counter===false?0:this.signCount));
  const authData=Buffer.concat([sha256(overrides.rpId??this.options.rpId),Buffer.from([this.flags(0,overrides)]),counter]);
  const clientDataJSON=this.clientData('webauthn.get',challenge,overrides);
  const signature=sign('sha256',Buffer.concat([authData,sha256(clientDataJSON)]),this.privateKey);
  return {id:overrides.id??this.id,rawId:overrides.id??this.id,type:'public-key',response:{clientDataJSON:b64(clientDataJSON),authenticatorData:b64(authData),signature:b64(signature),userHandle:overrides.userHandle===undefined?userHandle:overrides.userHandle}};
 }
}
