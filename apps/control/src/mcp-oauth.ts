import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {auth,refreshAuthorization,type OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
import {adsenseApiUrl} from '@agent-os/contracts/mcp-connectors';
import type {OAuthClientInformationMixed,OAuthClientMetadata,OAuthTokens} from '@modelcontextprotocol/sdk/shared/auth.js';
import {AppError} from '@agent-os/contracts';
import type {McpOAuthStart,McpOAuthStatus,McpServerStored} from '@agent-os/contracts/mcp-servers';

/*
 * OAuth 2.1 of remote MCP servers (http/sse with `oauth` on), as Claude Code and Codex do it: the MCP SDK's client finds the
 * authorization server (protected resource metadata, RFC 9728/8414), registers AgentOS as a client (dynamic registration) and logs
 * in with PKCE. The owner starts the login on the MCP 서버 screen (begin → the address to open), the authorization server sends the
 * browser back to Control (finish), and the tokens go to Control's private store (`mcp-oauth.json`, 0600 like the rest of the
 * server configuration; never returned by an API, never shown to the agent). The SDK refreshes an expired access token with the
 * refresh token on its own; when that fails the server is marked "다시 로그인" and calls fail with a message that says so.
 *
 * Pre-registered clients (connector catalog, mcp-connectors.ts): an authorization server without dynamic registration (Google)
 * gets the owner's own OAuth client instead. `setPreset` names, per server, that client and the scopes to ask for; the client's
 * values stay in the connector store (mcp-google-oauth.json) and are never written here. Tokens issued to one client are dropped
 * when the owner switches to another client.
 */
/** A client the owner registered by hand at the authorization server, and what to ask it for. */
export interface McpOAuthPreset {
 client:{client_id:string;client_secret?:string};
 scopes:readonly string[];
 /** Extra parameters of the authorization address (Google: access_type=offline, prompt=consent for a refresh token). */
 authorizationParams?:Readonly<Record<string,string>>;
}

interface DynamicRegistration {scopes?:readonly string[]|undefined;method?:'client_secret_basic'|undefined}
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
const storeKey='mcp-oauth.json';
const Entry=z.object({
 url:z.string(),redirectUrl:z.string().optional(),
 client:z.record(z.string(),z.unknown()).optional(),
 tokens:z.record(z.string(),z.unknown()).optional(),
 tokensAt:z.string().optional(),loggedInAt:z.string().optional(),
 /** The pre-registered client the tokens were issued to (its id only); another client starts over. */
 presetClient:z.string().optional(),
 /** Set when a run met a server that wants a (new) login; cleared by a login. */
 needsLogin:z.string().nullable().optional(),
});
type Entry=z.infer<typeof Entry>;
const Saved=z.object({servers:z.record(z.string(),Entry).default({})});
// AdSense is a REST resource, not an MCP OAuth discovery endpoint. Pin Google's published OIDC endpoints.
const googleIssuer='https://accounts.google.com';
const googleMetadata={issuer:googleIssuer,authorization_endpoint:googleIssuer+'/o/oauth2/v2/auth',token_endpoint:'https://oauth2.googleapis.com/token',response_types_supported:['code'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['client_secret_basic','client_secret_post']};
const googleFetch:typeof fetch=(url,init)=>{
 if(String(url)!==googleMetadata.token_endpoint)return Promise.resolve(new Response(null,{status:404}));
 return fetch(url,{...init,redirect:'error',signal:AbortSignal.timeout(15_000)});
};
const isAdsense=(server:McpServerStored)=>server.transport==='http'&&server.url===adsenseApiUrl;
const flowMs=10*60_000;
interface Flow {state:string;serverId:string;url:string;redirectUrl:string;verifier?:string;authorizationUrl?:string;expiresAt:number}

export class McpOAuth{
 #entries=new Map<string,Entry>();
 #flows=new Map<string,Flow>();
 #loaded:Promise<void>|undefined;
 #writes:Promise<unknown>=Promise.resolve();
 #preset:(server:McpServerStored)=>McpOAuthPreset|undefined=()=>undefined;
 /** Names the pre-registered client of a server (undefined: dynamic registration as before). */
 setPreset(preset:(server:McpServerStored)=>McpOAuthPreset|undefined,missing?:(server:McpServerStored)=>string|null){this.#preset=preset;this.#missing=missing??(()=>null);}
 #registration:(server:McpServerStored)=>DynamicRegistration|undefined=()=>undefined;
 setRegistration(registration:(server:McpServerStored)=>DynamicRegistration|undefined){this.#registration=registration;}
 #missing:(server:McpServerStored)=>string|null=()=>null;
 constructor(private readonly store:Store,private readonly options:{now?:()=>number;onError?:(error:unknown)=>void;onChange?:(serverId:string)=>void}={}){}
 #now(){return (this.options.now??Date.now)();}
 start():Promise<void>{
  return this.#loaded??=(async()=>{
   try{const text=await this.store.get(storeKey);if(text)for(const [id,entry] of Object.entries(Saved.parse(JSON.parse(text)).servers))this.#entries.set(id,entry);}
   catch(error){this.options.onError?.(error);}
  })();
 }
 #persist(){
  const body=JSON.stringify({servers:Object.fromEntries(this.#entries)});
  const write=this.#writes.catch(()=>undefined).then(()=>this.store.set(storeKey,body));
  this.#writes=write;write.catch(error=>this.options.onError?.(error));
  return write;
 }
 #entry(server:Extract<McpServerStored,{transport:'http'|'sse'}>):Entry{
  let entry=this.#entries.get(server.id);
  // Tokens belong to one address: another URL starts over.
  if(!entry||entry.url!==server.url){entry={url:server.url};this.#entries.set(server.id,entry);}
  // Tokens of a pre-registered client belong to that client: another one (or none) starts over.
  const preset=this.#preset(server)?.client.client_id;
  if((entry.presetClient??undefined)!==preset&&(entry.tokens||entry.presetClient)){delete entry.tokens;delete entry.tokensAt;delete entry.client;entry.needsLogin=null;}
  if(preset)entry.presetClient=preset;else delete entry.presetClient;
  return entry;
 }
 #update(serverId:string,change:(entry:Entry)=>void){const entry=this.#entries.get(serverId);if(!entry)return;change(entry);void this.#persist();}

 /** What the owner sees: logged in (until when), needs a login, or expired. */
 status(server:McpServerStored):McpOAuthStatus|null{
  if(server.transport==='stdio'||!server.oauth)return null;
  const entry=this.#entries.get(server.id);
  const valid=entry&&entry.url===server.url&&(entry.presetClient??undefined)===this.#preset(server)?.client.client_id?entry:undefined;
  const tokens=valid?.tokens as OAuthTokens|undefined;
  const expiresAt=tokens?.expires_in&&valid?.tokensAt?new Date(Date.parse(valid.tokensAt)+tokens.expires_in*1000).toISOString():null;
  if(!tokens)return {state:'needs-login',expiresAt:null,loggedInAt:null,detail:valid?.needsLogin??null};
  const lapsed=expiresAt!==null&&Date.parse(expiresAt)<=this.#now()&&!tokens.refresh_token;
  if(valid?.needsLogin||lapsed)return {state:'expired',expiresAt,loggedInAt:valid?.loggedInAt??null,detail:valid?.needsLogin??'토큰이 만료되었습니다.'};
  return {state:'logged-in',expiresAt,loggedInAt:valid?.loggedInAt??null,detail:null};
 }

 /** The provider a connection uses: stored tokens (refreshed by the SDK); a server asking for a new login marks the entry. */
 provider(server:McpServerStored):OAuthClientProvider|undefined{
  if(server.transport==='stdio'||!server.oauth)return undefined;
  return this.#provider(server,null);
 }
 #provider(server:Extract<McpServerStored,{transport:'http'|'sse'}>,flow:Flow|null):OAuthClientProvider{
  const entry=()=>this.#entry(server);
  const redirect=()=>flow?.redirectUrl??entry().redirectUrl??'http://localhost/api/mcp/oauth/callback';
  const preset=()=>this.#preset(server);
  const method=this.#registration(server)?.method??'none';
  const scopesForClient=()=>preset()?.scopes??this.#registration(server)?.scopes;
  return {
   ...isAdsense(server)?{discoveryState:()=>({authorizationServerUrl:googleIssuer,authorizationServerMetadata:googleMetadata})}:{},
   get redirectUrl(){return redirect();},
   get clientMetadata():OAuthClientMetadata{const scopes=scopesForClient();return {client_name:'AgentOS',redirect_uris:[redirect()],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:method,...scopes?.length?{scope:scopes.join(' ')}:{}};},
   state:()=>flow?.state??randomBytes(24).toString('base64url'),
   // A pre-registered client is given as is (never registered, never stored here).
   clientInformation:()=>{const own=preset();return own?{...own.client}:entry().client as OAuthClientInformationMixed|undefined;},
   saveClientInformation:info=>{if(preset())return;entry().client=info as Record<string,unknown>;void this.#persist();},
   tokens:()=>entry().tokens as OAuthTokens|undefined,
   saveTokens:tokens=>{const item=entry();item.tokens=tokens as Record<string,unknown>;item.tokensAt=new Date(this.#now()).toISOString();item.needsLogin=null;void this.#persist();},
   redirectToAuthorization:url=>{
    if(flow){
     const extra=preset()?.authorizationParams;
     if(extra){const address=new URL(url.toString());for(const [key,value] of Object.entries(extra))address.searchParams.set(key,value);flow.authorizationUrl=address.toString();}
     else flow.authorizationUrl=url.toString();
     return;
    }
    // A run cannot log in: the owner must. The call fails (UnauthorizedError) and the screen says 다시 로그인.
    const item=entry();item.needsLogin='서버가 다시 로그인을 요구했습니다.';void this.#persist();this.options.onChange?.(server.id);
   },
   saveCodeVerifier:verifier=>{if(flow)flow.verifier=verifier;},
   codeVerifier:()=>{if(!flow?.verifier)throw new Error('로그인 흐름이 없습니다.');return flow.verifier;},
   invalidateCredentials:scope=>{
    const item=entry();
    if((scope==='all'||scope==='client')&&!preset())delete item.client;
    if(scope==='all'||scope==='tokens'){delete item.tokens;delete item.tokensAt;}
    void this.#persist();
   },
  };
 }

 /** Starts a login: returns the address the owner opens. `redirectUrl` is Control's callback as the owner's browser reaches it. */
 async begin(server:McpServerStored,redirectUrl:string):Promise<McpOAuthStart>{
  await this.start();
  if(server.transport==='stdio'||!server.oauth)throw new AppError('invalid_input','OAuth 로그인을 쓰는 원격 MCP 서버가 아닙니다.',422);
  // A server that needs a pre-registered client the owner has not given yet (Google): say what to do instead of trying to register.
  if(isAdsense(server)&&!this.#preset(server))throw new AppError('invalid_input','Google AdSense 커넥터에서 서버를 추가하고 Google OAuth 클라이언트를 설정하세요.',422);
  const missing=this.#missing(server);
  if(missing)throw new AppError('invalid_input',missing,422);
  for(const [state,flow] of this.#flows)if(flow.expiresAt<=this.#now()||flow.serverId===server.id)this.#flows.delete(state);
  const entry=this.#entry(server);
  // A fresh login: old tokens are dropped (a client registered for another callback address too).
  delete entry.tokens;delete entry.tokensAt;
  if(entry.redirectUrl!==redirectUrl){delete entry.client;entry.redirectUrl=redirectUrl;}
  const flow:Flow={state:randomBytes(24).toString('base64url'),serverId:server.id,url:server.url,redirectUrl,expiresAt:this.#now()+flowMs};
  this.#flows.set(flow.state,flow);
  let result:string;
  // A pre-registered client asks for its connector's scopes only (the resource may list many more).
  const scopes=this.#preset(server)?.scopes??this.#registration(server)?.scopes;
  try{result=await auth(this.#provider(server,flow),{serverUrl:server.url,...isAdsense(server)?{fetchFn:googleFetch}:{},...scopes?.length?{scope:scopes.join(' ')}:{}});}
  catch(error){
   this.#flows.delete(flow.state);
   const unsupported=error instanceof Error&&error.message.includes('does not support dynamic client registration');
   throw new AppError('mcp_oauth_failed',unsupported?'인증 서버가 자동 등록을 지원하지 않습니다. 승인된 OAuth 클라이언트가 필요할 수 있습니다.':'OAuth 로그인을 시작하지 못했습니다. 서버 주소, 클라이언트 설정과 공급자 연결 권한을 확인하세요.',502);
  }
  await this.#persist();
  if(result!=='REDIRECT'||!flow.authorizationUrl){this.#flows.delete(flow.state);throw new AppError('mcp_oauth_failed','인증 서버가 로그인 주소를 주지 않았습니다.',502);}
  // The address comes from the remote server's metadata (untrusted): the owner's browser is only ever sent to a web page.
  let page:URL|undefined;
  try{page=new URL(flow.authorizationUrl);}catch{/* refused below */}
  if(!page||page.protocol!=='https:'&&page.protocol!=='http:'||page.username||page.password){this.#flows.delete(flow.state);throw new AppError('mcp_oauth_failed','인증 서버가 준 로그인 주소가 웹 주소(http/https)가 아니어서 열지 않습니다.',502);}
  return {authorizationUrl:flow.authorizationUrl,expiresAt:new Date(flow.expiresAt).toISOString()};
 }
 /** The authorization server sent the browser back: the code becomes tokens. Returns the server's id. */
 async finish(state:string,code:string,find:(serverId:string)=>McpServerStored|undefined):Promise<string>{
  await this.start();
  const flow=this.#flows.get(state);
  this.#flows.delete(state);
  if(!flow||flow.expiresAt<=this.#now())throw new AppError('not_found','로그인 요청이 없거나 만료되었습니다. MCP 서버 화면에서 다시 로그인하세요.',404);
  const server=find(flow.serverId);
  if(!server||server.transport==='stdio'||server.url!==flow.url)throw new AppError('conflict','로그인하는 동안 서버 설정이 바뀌었습니다. 다시 로그인하세요.',409);
  try{
   const result=await auth(this.#provider(server,flow),{serverUrl:server.url,authorizationCode:code,...isAdsense(server)?{fetchFn:googleFetch}:{}});
   if(result!=='AUTHORIZED')throw new Error(result);
  }catch{throw new AppError('mcp_oauth_failed','토큰을 받지 못했습니다. OAuth 클라이언트·리디렉션 URI를 확인하고 다시 로그인하세요.',502);}
  this.#update(server.id,item=>{item.loggedInAt=new Date(this.#now()).toISOString();item.needsLogin=null;});
  await this.#writes.catch(()=>undefined);
  this.options.onChange?.(server.id);
  return server.id;
 }
 #adsenseRefresh=new Map<string,Promise<string|null>>();
 /** Control-only. Refreshes an AdSense token once per server; no SDK error body is reported. */
 async adsenseToken(server:McpServerStored,rejected?:string):Promise<string|null>{
  if(server.transport==='stdio'||!isAdsense(server)||!server.oauth)return null;
  const preset=this.#preset(server);
  if(!preset||preset.scopes.join(' ')!=='https://www.googleapis.com/auth/adsense.readonly')return null;
  const item=this.#entries.get(server.id);
  if(!item||item.url!==server.url||item.presetClient!==preset.client.client_id||item.needsLogin)return null;
  const tokens=item.tokens as OAuthTokens|undefined;
  if(!tokens?.access_token)return null;
  if(tokens.access_token!==rejected&&(!tokens.expires_in||Date.parse(item.tokensAt??'')+tokens.expires_in*1000>this.#now()+30_000))return tokens.access_token;
  const pending=this.#adsenseRefresh.get(server.id);
  if(pending)return pending;
  const current=()=>this.#entries.get(server.id)===item&&item.tokens===tokens&&this.#preset(server)?.client.client_id===preset.client.client_id;
  const refresh=(async()=>{
   try{
    if(!tokens.refresh_token)throw new Error('missing refresh token');
    const renewed=await refreshAuthorization(googleIssuer,{metadata:googleMetadata,clientInformation:preset.client,refreshToken:tokens.refresh_token,fetchFn:googleFetch});
    if(!current())return null;
    item.tokens=renewed;item.tokensAt=new Date(this.#now()).toISOString();
    await this.#persist();
    return this.#entries.get(server.id)===item&&this.#preset(server)?.client.client_id===preset.client.client_id?renewed.access_token:null;
   }catch{
    if(current()){item.needsLogin='AdSense 로그인이 만료되었습니다. 다시 로그인하세요.';void this.#persist();}
    return null;
   }
  })();
  this.#adsenseRefresh.set(server.id,refresh);
  try{return await refresh;}finally{this.#adsenseRefresh.delete(server.id);}
 }
 /** The sign-in of a server for a sealed clone; null without one. `own`: it was issued to the owner's own OAuth client, which does not move. */
 login(server:McpServerStored):{entry:Record<string,unknown>;rotating:boolean;own:boolean}|null{
  const entry=server.transport==='stdio'?undefined:this.#entries.get(server.id);
  if(!entry?.tokens||server.transport==='stdio'||entry.url!==server.url)return null;
  return {entry:{...entry},rotating:typeof entry.tokens.refresh_token==='string',own:!!entry.presetClient||!!this.#preset(server)};
 }
 /** Stores a sign-in cloned from another installation, for a server that was just added here. */
 async restoreLogin(server:McpServerStored,value:unknown){
  await this.start();
  const entry=Entry.strict().parse(value);
  if(server.transport==='stdio'||!server.oauth||entry.url!==server.url||entry.presetClient||this.#entries.has(server.id))throw new AppError('invalid_input','이 서버의 로그인이 아닙니다.',422);
  this.#entries.set(server.id,entry);await this.#persist();
 }
 /** Logs out (tokens and registration dropped). */
 async logout(serverId:string){await this.start();if(this.#entries.delete(serverId))await this.#persist();this.options.onChange?.(serverId);}
 /** The server was removed or no longer uses OAuth. */
 forget(serverId:string){if(this.#entries.delete(serverId))void this.#persist();}
 async close(){await this.#writes.catch(()=>undefined);}
}
