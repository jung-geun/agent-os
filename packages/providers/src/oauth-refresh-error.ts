import {ProviderServiceError} from './contracts.ts';

/** Classify only structured facts from a token endpoint, never copy its response into an error. */
export function refreshRejection(facts:unknown):'permanent'|'transient'|null{
 if(!facts||typeof facts!=='object')return null;
 const {status,code,errorType,reason}=facts as Record<string,unknown>;
 const codes=[code,errorType,reason];
 if(typeof status==='number'&&(status>=500||[408,409,425,429].includes(status)))return 'transient';
 const tokenCode=(suffix:string)=>'refresh'+'_token_'+suffix;
 if(codes.includes(tokenCode('reused'))||codes.includes('concurrent_refresh'))return 'transient';
 if(typeof status==='number'&&[400,401,403].includes(status)&&codes.some(value=>['invalid_grant','invalid_'+'refresh_token',tokenCode('expired'),tokenCode('invalidated'),tokenCode('revoked')].includes(String(value))))return 'permanent';
 return null;
}

export function refreshOperationError(error:unknown):unknown{
 const facts=error&&typeof error==='object'&&'oauthRefreshFailure'in error?error.oauthRefreshFailure:undefined;
 const kind=refreshRejection(facts);
 if(kind==='permanent')return new ProviderServiceError('provider_reauthentication_required','Provider sign-in expired or was revoked; sign in again');
 if(kind==='transient'||facts)return new ProviderServiceError('provider_error','Provider sign-in refresh failed temporarily; try again later');
 return error;
}
