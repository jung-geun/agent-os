import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {auth,type OAuthClientProvider} from '@modelcontextprotocol/sdk/client/auth.js';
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
  return {
   get redirectUrl(){return redirect();},
   get clientMetadata():OAuthClientMetadata{const scopes=preset()?.scopes;return {client_name:'AgentOS',redirect_uris:[redirect()],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none',...scopes?.length?{scope:scopes.join(' ')}:{}};},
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
  const scopes=this.#preset(server)?.scopes;
  try{result=await auth(this.#provider(server,flow),{serverUrl:server.url,...scopes?.length?{scope:scopes.join(' ')}:{}});}
  catch(error){this.#flows.delete(flow.state);throw new AppError('mcp_oauth_failed','OAuth 로그인을 시작하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,300),502);}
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
   const result=await auth(this.#provider(server,flow),{serverUrl:server.url,authorizationCode:code});
   if(result!=='AUTHORIZED')throw new Error(result);
  }catch(error){throw new AppError('mcp_oauth_failed','토큰을 받지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,300),502);}
  this.#update(server.id,item=>{item.loggedInAt=new Date(this.#now()).toISOString();item.needsLogin=null;});
  await this.#writes.catch(()=>undefined);
  this.options.onChange?.(server.id);
  return server.id;
 }
 /** Logs out (tokens and registration dropped). */
 async logout(serverId:string){await this.start();if(this.#entries.delete(serverId))await this.#persist();this.options.onChange?.(serverId);}
 /** The server was removed or no longer uses OAuth. */
 forget(serverId:string){if(this.#entries.delete(serverId))void this.#persist();}
 async close(){await this.#writes.catch(()=>undefined);}
}
