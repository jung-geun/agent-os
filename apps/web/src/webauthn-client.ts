/*
 * Browser side of the passkey ceremonies (apps/control/src/webauthn.ts verifies them): turns the server's JSON options (base64url
 * strings) into the ArrayBuffers navigator.credentials expects, and the resulting credential back into JSON.
 * W3C WebAuthn Level 3: https://www.w3.org/TR/webauthn-3/ · overview: https://webauthn.guide/
 */
export interface CredentialDescriptorJson {type:'public-key';id:string;transports?:string[]}
export interface RequestOptionsJson {challenge:string;rpId:string;timeout:number;userVerification:UserVerificationRequirement;allowCredentials:CredentialDescriptorJson[]}
export interface CreationOptionsJson {challenge:string;rp:{id:string;name:string};user:{id:string;name:string;displayName:string};pubKeyCredParams:{type:'public-key';alg:number}[];timeout:number;attestation:AttestationConveyancePreference;authenticatorSelection:AuthenticatorSelectionCriteria;excludeCredentials:CredentialDescriptorJson[]}

function toBuffer(value:string):ArrayBuffer{
 const base64=value.replace(/-/g,'+').replace(/_/g,'/'),padded=base64+'='.repeat((4-base64.length%4)%4);
 const binary=atob(padded),bytes=new Uint8Array(binary.length);
 for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
 return bytes.buffer;
}
function toB64url(buffer:ArrayBuffer|null):string{
 if(!buffer)return '';
 let binary='';for(const byte of new Uint8Array(buffer))binary+=String.fromCharCode(byte);
 return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
const descriptors=(items:CredentialDescriptorJson[])=>items.map(item=>({type:item.type,id:toBuffer(item.id),...item.transports?{transports:item.transports as AuthenticatorTransport[]}:{}}));

export const passkeysInBrowser=()=>typeof window!=='undefined'&&window.isSecureContext&&typeof window.PublicKeyCredential==='function'&&Boolean(navigator.credentials);

/** A user cancelling the browser dialog (NotAllowedError) gets a plain message instead of the DOMException text. */
function friendly(error:unknown):Error{
 if(error instanceof DOMException&&(error.name==='NotAllowedError'||error.name==='AbortError'))return new Error('패스키 확인을 취소했거나 시간이 지났습니다.');
 if(error instanceof DOMException&&error.name==='InvalidStateError')return new Error('이 기기의 패스키는 이미 등록되어 있습니다.');
 if(error instanceof DOMException&&error.name==='SecurityError')return new Error('이 주소에서는 패스키를 쓸 수 없습니다 (https 도메인 또는 localhost 필요).');
 return error instanceof Error?error:new Error('패스키 확인에 실패했습니다.');
}

export async function createPasskey(options:CreationOptionsJson){
 if(!passkeysInBrowser())throw new Error('이 브라우저나 주소에서는 패스키를 쓸 수 없습니다.');
 let credential:Credential|null;
 try{
  credential=await navigator.credentials.create({publicKey:{challenge:toBuffer(options.challenge),rp:options.rp,user:{...options.user,id:toBuffer(options.user.id)},pubKeyCredParams:options.pubKeyCredParams,timeout:options.timeout,attestation:options.attestation,authenticatorSelection:options.authenticatorSelection,excludeCredentials:descriptors(options.excludeCredentials)}});
 }catch(error){throw friendly(error);}
 if(!(credential instanceof PublicKeyCredential))throw new Error('패스키를 만들지 못했습니다.');
 const response=credential.response as AuthenticatorAttestationResponse;
 return {id:credential.id,rawId:toB64url(credential.rawId),type:credential.type,response:{clientDataJSON:toB64url(response.clientDataJSON),attestationObject:toB64url(response.attestationObject),transports:typeof response.getTransports==='function'?response.getTransports():[]}};
}
export async function getPasskey(options:RequestOptionsJson){
 if(!passkeysInBrowser())throw new Error('이 브라우저나 주소에서는 패스키를 쓸 수 없습니다.');
 let credential:Credential|null;
 try{credential=await navigator.credentials.get({publicKey:{challenge:toBuffer(options.challenge),rpId:options.rpId,timeout:options.timeout,userVerification:options.userVerification,allowCredentials:descriptors(options.allowCredentials)}});}
 catch(error){throw friendly(error);}
 if(!(credential instanceof PublicKeyCredential))throw new Error('패스키를 확인하지 못했습니다.');
 const response=credential.response as AuthenticatorAssertionResponse;
 return {id:credential.id,rawId:toB64url(credential.rawId),type:credential.type,response:{clientDataJSON:toB64url(response.clientDataJSON),authenticatorData:toB64url(response.authenticatorData),signature:toB64url(response.signature),userHandle:response.userHandle?toB64url(response.userHandle):null}};
}
