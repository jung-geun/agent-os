import {createPrivateKey} from 'node:crypto';
import {JWT,OAuth2Client} from 'google-auth-library';
import {z} from 'zod';

/*
 * Both directions of Google Chat authentication, with Google's own library (google-auth-library):
 *
 * - Inbound: the bearer of an event is an OIDC ID token signed by Google whose audience is the configured endpoint URL and whose
 *   verified email is the account that calls this app — https://developers.google.com/workspace/chat/verify-requests-from-chat
 *   (checked 2026-12). Add-on apps are called by a service account of their own project, older Chat apps by the shared Chat account.
 *   The "Project Number" audience (a self-signed JWT, older apps only) is not supported: the endpoint URL is what Google recommends.
 * - Outbound: an access token of the app's service account for the chat.bot scope only —
 *   https://developers.google.com/workspace/chat/authenticate-authorize-chat-app
 */
export const googleChatScope='https://www.googleapis.com/auth/chat.bot';
export type GoogleChatAppType='addon'|'chat';
export interface GoogleChatKey {email:string;privateKey:string}

/** The account that signs this app's events, or null when the configuration does not name one. */
export function googleChatCaller(appType:GoogleChatAppType,projectNumber:string|null):string|null{
 if(appType==='chat')return 'chat@system.gserviceaccount.com';
 return projectNumber?'service-'+projectNumber+'@gcp-sa-gsuiteaddons.iam.gserviceaccount.com':null;
}

const KeyFile=z.object({type:z.literal('service_account'),client_email:z.string().max(320).regex(/^[a-z0-9.-]+@[a-z0-9.-]+\.gserviceaccount\.com$/),private_key:z.string().max(10_000)});
/** The two fields used of a service account key file; null when it is not one. Its URLs are ignored: tokens come from Google's address. */
export function parseGoogleChatKey(text:string):GoogleChatKey|null{
 try{
  const file=KeyFile.parse(JSON.parse(text));
  if(createPrivateKey(file.private_key).asymmetricKeyType!=='rsa')return null;
  return {email:file.client_email,privateKey:file.private_key};
 }catch{return null;}
}

export interface ChatAppAuth {
 /** True only for a valid Google ID token for `audience` whose verified email is `caller`. Never throws. */
 verify(idToken:string,expected:{audience:string;caller:string}):Promise<boolean>;
 /** An access token for the Chat API as the app. */
 accessToken(key:GoogleChatKey):Promise<string>;
}

export class GoogleLibraryChatAuth implements ChatAppAuth {
 #sender:{key:GoogleChatKey;client:JWT}|undefined;
 constructor(readonly verifier:Pick<OAuth2Client,'verifyIdToken'>=new OAuth2Client()){}
 async verify(idToken:string,{audience,caller}:{audience:string;caller:string}):Promise<boolean>{
  // An empty audience would switch the library's audience check off.
  if(!idToken||!audience||!caller)return false;
  try{
   const payload=(await this.verifier.verifyIdToken({idToken,audience})).getPayload();
   return payload?.email_verified===true&&payload.email===caller;
  }catch{return false;}
 }
 async accessToken(key:GoogleChatKey):Promise<string>{
  if(this.#sender?.key.privateKey!==key.privateKey||this.#sender.key.email!==key.email)this.#sender={key,client:new JWT({email:key.email,key:key.privateKey,scopes:[googleChatScope]})};
  const {token}=await this.#sender!.client.getAccessToken();
  if(!token)throw new Error('Google이 액세스 토큰을 주지 않았습니다.');
  return token;
 }
}
