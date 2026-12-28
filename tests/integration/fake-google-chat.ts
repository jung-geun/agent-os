import {createSign,generateKeyPairSync} from 'node:crypto';
import {OAuth2Client} from 'google-auth-library';
import {GoogleLibraryChatAuth,type GoogleChatKey} from '../../apps/control/src/google-chat-auth.ts';

/*
 * Google as the Google Chat channel sees it, without any network: ID tokens signed with a key made for the test and checked by the real
 * google-auth-library (only its download of Google's certificates is replaced), and the Chat API as a fetch function. All ids are made up.
 */
export const PROJECT='123456789012',AUDIENCE='https://agentos.example.test/api/channels/googlechat/events';
export const ADDON_CALLER='service-'+PROJECT+'@gcp-sa-gsuiteaddons.iam.gserviceaccount.com',CHAT_CALLER='chat@system.gserviceaccount.com';
export const OWNER='100000000000000000001',MEMBER='100000000000000000002',STRANGER='100000000000000000009',BOT='users/200000000000000000001';
export const DM='dmAAAA1111',SPACE='spBBBB2222',OTHER='spCCCC3333';

const pair=()=>generateKeyPairSync('rsa',{modulusLength:2048,publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}});
const google=pair(),forger=pair(),app=pair();
/** A service account key file made for the test: it belongs to no account. */
export const APP_KEY=JSON.stringify({type:'service_account',project_id:'example-test',client_email:'chat-app@example-test.iam.gserviceaccount.com',private_key:app.privateKey,token_uri:'https://attacker.example.test/token'});
export const APP_PRIVATE_KEY=app.privateKey;

const part=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
export function idToken(claims:Record<string,unknown>={},options:{forged?:boolean}={}){
 const now=Math.floor(Date.now()/1000);
 const text=part({alg:'RS256',typ:'JWT',kid:'test-key'})+'.'+part({iss:'https://accounts.google.com',aud:AUDIENCE,email:ADDON_CALLER,email_verified:true,sub:'1',iat:now-10,exp:now+600,...claims});
 return text+'.'+createSign('RSA-SHA256').update(text).sign(options.forged?forger.privateKey:google.privateKey,'base64url');
}

export class FakeGoogleAuth extends GoogleLibraryChatAuth {
 readonly keys:string[]=[];
 constructor(){
  const client=new OAuth2Client();
  client.getFederatedSignonCertsAsync=(async()=>({certs:{'test-key':google.publicKey},format:'PEM'})) as unknown as typeof client.getFederatedSignonCertsAsync;
  super(client);
 }
 override async accessToken(key:GoogleChatKey){this.keys.push(key.email);return 'fake-app-access';}
}

export interface ChatCall {method:string;path:string;query:URLSearchParams;body:{text?:string;markupSyntax?:string;thread?:{name:string}};authorization:string|null}
export class FakeChatApi {
 readonly calls:ChatCall[]=[];
 /** Statuses for the next calls, before they work again. */
 readonly failures:number[]=[];
 #next=0;
 readonly fetch=(async(input:string|URL|Request,init?:RequestInit)=>{
  const url=new URL(String(input));
  if(url.origin!=='https://chat.googleapis.com')throw new Error('unexpected request to '+url.origin);
  const call:ChatCall={method:init?.method??'GET',path:url.pathname.replace(/^\/v1\//,''),query:url.searchParams,body:init?.body?JSON.parse(String(init.body)) as ChatCall['body']:{},authorization:new Headers(init?.headers).get('authorization')};
  this.calls.push(call);
  const failure=this.failures.shift();
  if(failure)return new Response('{}',{status:failure,headers:{'retry-after':'0'}});
  return Response.json(call.method==='POST'?{name:call.path+'/sent'+(++this.#next)+'.x',sender:{name:BOT,type:'BOT'}}:{});
 }) as typeof fetch;
 posts(space?:string){return this.calls.filter(call=>call.method==='POST'&&(!space||call.path==='spaces/'+space+'/messages'));}
 texts(space?:string){return this.calls.filter(call=>call.method!=='DELETE'&&(!space||call.path.startsWith('spaces/'+space+'/'))).map(call=>call.body.text??'');}
}

export interface EventInput {space?:string;dm?:boolean;user?:string;name?:string;type?:string;text?:string;thread?:string|null;threadReply?:boolean;mention?:boolean;id?:string;message?:Record<string,unknown>;spaceExtra?:Record<string,unknown>;user2?:string}
let count=0;
/** A message event in the add-on shape, or in the older one with `classic`. */
export function messageEvent(input:EventInput={},classic=false){
 const dm=input.dm??!input.space,space=input.space??DM,user=input.user??OWNER,name='spaces/'+space;
 const sender={name:'users/'+user,displayName:input.name??'김소유',type:input.type??'HUMAN',email:'someone@example.test'};
 const text=input.text??'안녕',mention=input.mention??!dm,thread=input.thread===undefined?'thread'+(count+1):input.thread;
 const message={name:name+'/messages/'+(input.id??'msg'+(++count)+'.a'),sender,text:(mention?'@AgentOS ':'')+text,argumentText:(mention?' ':'')+text,createTime:new Date().toISOString(),threadReply:input.threadReply??false,
  ...thread?{thread:{name:name+'/threads/'+thread}}:{},...mention?{annotations:[{type:'USER_MENTION',startIndex:0,length:8,userMention:{user:{name:BOT,displayName:'AgentOS',type:'BOT'},type:'MENTION'}}]}:{},...input.message};
 const place={name,spaceType:dm?'DIRECT_MESSAGE':'SPACE',...dm?{}:{displayName:'릴리스'},...input.spaceExtra},actor=input.user2?{...sender,name:'users/'+input.user2}:sender;
 return classic?{type:'MESSAGE',user:actor,space:place,message}:{commonEventObject:{hostApp:'CHAT'},chat:{user:actor,eventTime:new Date().toISOString(),messagePayload:{space:place,message}}};
}
