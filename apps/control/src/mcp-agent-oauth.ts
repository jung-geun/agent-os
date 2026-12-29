import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {realpath,stat} from 'node:fs/promises';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {OAuthClientMetadataSchema,OAuthMetadataSchema,OAuthProtectedResourceMetadataSchema} from '@modelcontextprotocol/sdk/shared/auth.js';
import {AppError,type Principal} from '@agent-os/contracts';
import {mcpEndpointPath,mcpLimits} from '@agent-os/contracts/mcp-agent';
import {currentAgentAuthority} from './agent-principal.ts';
import type {McpClientService} from './mcp-agent.ts';
import {requestHeaders} from './settings.ts';

export const taskOAuthTokenLifetime=3600;
export const taskOAuthRegistrationLimits={pendingPerCaller:8,pendingMs:10*60_000,establishedMs:86_400_000,capacity:1024} as const;
export function matchesTaskOAuthOrigin(request:FastifyRequest,url:URL){
 return request.headers.host?.toLowerCase()===url.host&&request.protocol+':'===url.protocol;
}
const issuerPath=mcpEndpointPath+'/oauth';
const metadataPath='/.well-known/oauth-authorization-server'+issuerPath;
const authorizePath=issuerPath+'/authorize';
const scopes=['agent:read','agent'];
const random=()=>randomBytes(32).toString('base64url');
const sha=(s:string)=>createHash('sha256').update(s).digest();
const proof=/^[A-Za-z0-9_-]{43}$/;
const verifier=/^[A-Za-z0-9._~-]{43,128}$/;
const loopback=['127.0.0.1','[::1]','localhost'];
const esc=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]!);
const values=(s:string)=>s.split(' ').filter(Boolean);
const validScopes=(s:string)=>values(s).length>0&&values(s).every(v=>scopes.includes(v));
const mime=(r:FastifyRequest)=>r.headers['content-type']?.split(';',1)[0]?.trim().toLowerCase();
const deny=(reply:FastifyReply,error:string,status=400)=>reply.code(status).send({error});
interface Registration {redirects:string[];name:string;scopes:string[]}
interface Flow {clientId:string;redirect:string;state:string|null;challenge:string;requested:string[];ownerId:string}
interface Code {flow:Flow;scope:'agent'|'agent:read';roots:string[]}
export interface TaskOAuthOwner {ownerPrincipal(headers:Headers):Promise<Principal>}
interface Deps {resource:string;enabled():boolean;epoch():number;clients:McpClientService;owner:TaskOAuthOwner;checkAccess(request:FastifyRequest,navigation:boolean):Promise<unknown>}

/** Bounded, expiring protocol state; access grants use the existing private task-client store. */
class Expiring<T> {
 private items=new Map<string,{value:T;until:number}>();
 constructor(private limit:number,private ttl:number){}
 get(key:string){const item=this.items.get(key);if(item&&item.until>Date.now())return item.value;this.items.delete(key);}
 put(key:string,value:T){
  const now=Date.now();
  for(const [id,item] of this.items)if(item.until<=now)this.items.delete(id);
  if(this.items.size>=this.limit)return false;
  this.items.set(key,{value,until:now+this.ttl});return true;
 }
 take(key:string){const value=this.get(key);this.items.delete(key);return value;}
}
/** Unauthenticated registrations are provisional. An issued grant does not depend on this cache. */
class Registrations {
 private pending=new Map<string,{value:Registration;caller:string;until:number}>();
 private established=new Map<string,{value:Registration;until:number}>();
 private sweep<T extends {until:number}>(entries:Map<string,T>,now:number){
  for(const [id,item] of entries)if(item.until<=now)entries.delete(id);
 }
 get(id:string){
  const entry=this.pending.get(id)??this.established.get(id);
  if(entry&&entry.until>Date.now())return entry.value;
  this.pending.delete(id);this.established.delete(id);
 }
 put(id:string,value:Registration,caller:string){
  const now=Date.now(),limits=taskOAuthRegistrationLimits;
  this.sweep(this.pending,now);
  let outstanding=0;
  for(const item of this.pending.values())if(item.caller===caller)outstanding++;
  if(outstanding>=limits.pendingPerCaller)return false;
  // Keep bounded and let new callers in even when abandoned registrations fill the cache.
  if(this.pending.size>=limits.capacity)this.pending.delete(this.pending.keys().next().value!);
  this.pending.set(id,{value,caller,until:now+limits.pendingMs});
  return true;
 }
 establish(id:string,value:Registration){
  if(this.established.has(id))return;
  const now=Date.now(),limits=taskOAuthRegistrationLimits;
  this.pending.delete(id);
  this.sweep(this.established,now);
  if(this.established.size>=limits.capacity)this.established.delete(this.established.keys().next().value!);
  this.established.set(id,{value,until:now+limits.establishedMs});
 }
}
function redirectURI(text:string){
 // Canonical native loopback callbacks with an explicit port, no userinfo, query or fragment.
 if(text.length>1024||!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]+\//.test(text))return;
 try{const u=new URL(text);if(u.href===text&&u.port&&u.port!=='0'&&loopback.includes(u.hostname)&&!u.href.includes('#')&&!u.href.includes('?')&&!u.pathname.startsWith('//'))return u;}catch{/* invalid */}
}
function registeredRedirect(uri:string,registered:string[]){
 const candidate=redirectURI(uri);if(!candidate)return false;
 if(registered.includes(uri))return true;
 // RFC 8252: allow an ephemeral port on numeric loopback, never vary the host or path.
 if(candidate.hostname==='localhost')return false;
 candidate.port='';
 return registered.some(text=>{const u=new URL(text);u.port='';return u.href===candidate.href;});
}
function params(text:string){
 if(text.length>16384)return;
 const p=new URLSearchParams(text),seen=new Set<string>();
 for(const [key] of p){if(seen.has(key))return;seen.add(key);}
 return p;
}
const form=(r:FastifyRequest)=>mime(r)==='application/x-www-form-urlencoded'&&typeof r.body==='string'?params(r.body):undefined;
function callback(reply:FastifyReply,issuer:string,flow:Pick<Flow,'redirect'|'state'>,key:'code'|'error',value:string){
 const url=new URL(flow.redirect);url.searchParams.set(key,value);url.searchParams.set('iss',issuer);
 if(flow.state!==null)url.searchParams.set('state',flow.state);
 return reply.code(303).header('location',url.href).send();
}
const html=(reply:FastifyReply,body:string)=>reply.type('text/html; charset=utf-8').send('<!doctype html><html lang="en"><meta charset="utf-8"><title>AgentOS task access</title><h1>AgentOS task access</h1>'+body+'</html>');

export function registerTaskOAuth(app:FastifyInstance,{resource,enabled,epoch,clients,owner,checkAccess}:Deps){
 const resourceUrl=new URL(resource),{origin,protocol,hostname}=resourceUrl;
 if(protocol!=='https:'&&!(protocol==='http:'&&loopback.includes(hostname)))throw new Error('Task OAuth requires HTTPS or loopback HTTP');
 const issuer=origin+issuerPath;
 const resourceMetadata=OAuthProtectedResourceMetadataSchema.parse({resource,authorization_servers:[issuer],resource_name:'AgentOS tasks',bearer_methods_supported:['header'],scopes_supported:scopes});
 const metadata=OAuthMetadataSchema.parse({issuer,authorization_endpoint:origin+authorizePath,token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',revocation_endpoint:issuer+'/revoke',
  response_types_supported:['code'],response_modes_supported:['query'],grant_types_supported:['authorization_code'],code_challenge_methods_supported:['S256'],scopes_supported:scopes,
  token_endpoint_auth_methods_supported:['none'],revocation_endpoint_auth_methods_supported:['none'],client_id_metadata_document_supported:false,authorization_response_iss_parameter_supported:true});
 const registrations=new Registrations();
 let flows=new Expiring<Flow>(256,10*60_000),codes=new Expiring<Code>(256,90_000),seen=epoch();
 const windows=new Expiring<{count:number}>(2048,60_000),rates=new Expiring<{count:number}>(8,60_000);
 const allow=(request:FastifyRequest)=>{
  const path=request.url.split('?')[0]!,key=path+'\0'+request.ip;
  const global=rates.get(path)??{count:0},client=windows.get(key)??{count:0};
  if(global.count>=240||client.count>=30)return false;
  if((!global.count&&!rates.put(path,global))||(!client.count&&!windows.put(key,client)))return false;
  global.count++;client.count++;return true;
 };
 const browserHeaders={'content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",'x-content-type-options':'nosniff','x-frame-options':'DENY'};
 const add=(method:'GET'|'POST',url:string,run:(request:FastifyRequest,reply:FastifyReply)=>Promise<unknown>|unknown,navigation=false)=>{
  app.route({method,url,exposeHeadRoute:false,bodyLimit:16384,
  // The routes exist from the start and the switch is read here: while off they answer like any unknown path, before the body is read.
  onRequest:(_request,reply,done)=>{
   if(!enabled()){reply.callNotFound();return;}
   // Switched off and on again: what was waiting for approval or for its token is gone, as after a restart.
   if(seen!==epoch()){seen=epoch();flows=new Expiring<Flow>(256,10*60_000);codes=new Expiring<Code>(256,90_000);}
   done();
  },handler:async(request,reply)=>{
   reply.headers({'cache-control':'no-store','pragma':'no-cache','referrer-policy':'no-referrer',...url===authorizePath?browserHeaders:{}});
   if(currentAgentAuthority())return deny(reply,'access_denied',403);
   if(!matchesTaskOAuthOrigin(request,resourceUrl))return deny(reply,'invalid_request',404);
   try{await checkAccess(request,navigation);}catch(error){if(error instanceof AppError)return deny(reply,'access_denied',error.status);throw error;}
   if(url!==metadataPath&&!allow(request))return deny(reply.header('retry-after','60'),'temporarily_unavailable',429);
   return run(request,reply);
  },errorHandler:(error,request,reply)=>{
   // No query, submitted fields, redirect Location, or raw error objects in OAuth logs.
   reply.headers({'cache-control':'no-store','pragma':'no-cache','referrer-policy':'no-referrer'});
   const status=error instanceof AppError?error.status:error.statusCode??500;
   if(status>=500)request.log.error('Task OAuth request failed');
   return deny(reply,status>=500?'server_error':'invalid_request',status);
  }});
 };
 add('GET',metadataPath,()=>metadata);
 // Claude Code's `mcp logout` rediscovers from the issuer URL before revoking. Without this it falls back to the knowledge MCP's
 // authorization server at the root, and the task token stays valid until it expires.
 add('GET','/.well-known/oauth-protected-resource'+issuerPath,()=>({...resourceMetadata,resource:issuer}));
 add('POST',issuerPath+'/register',(request,reply)=>{
  const data=OAuthClientMetadataSchema.safeParse(request.body);
  if(mime(request)!=='application/json'||!data.success)return deny(reply,'invalid_client_metadata');
  const v=data.data;
  if(!v.redirect_uris.length||v.redirect_uris.length>5||!v.redirect_uris.every(redirectURI))return deny(reply,'invalid_redirect_uri');
  // Some native clients ask for refresh at registration; the response advertises the granted subset.
  if(v.token_endpoint_auth_method!=='none'||v.grant_types?.some(t=>t!=='authorization_code'&&t!=='refresh_token')||
     v.grant_types&&!v.grant_types.includes('authorization_code')||v.response_types&&(v.response_types.length!==1||v.response_types[0]!=='code')||v.scope!==undefined&&!validScopes(v.scope))return deny(reply,'invalid_client_metadata');
  const clientId='task-'+random(),name=(v.client_name??'Native MCP client').slice(0,80),permitted=v.scope?values(v.scope):scopes;
  if(!registrations.put(clientId,{redirects:v.redirect_uris,name,scopes:permitted},request.ip))return deny(reply,'temporarily_unavailable',429);
  return reply.code(201).send({client_id:clientId,client_name:name,redirect_uris:v.redirect_uris,token_endpoint_auth_method:'none',grant_types:['authorization_code'],response_types:['code'],scope:permitted.join(' ')});
 });
 add('GET',authorizePath,async(request,reply)=>{
  const p=params(request.url.slice(request.url.indexOf('?')+1));
  const clientId=p?.get('client_id'),redirect=p?.get('redirect_uri'),registered=clientId?registrations.get(clientId):undefined;
  if(!p||!clientId||!registered||!redirect||!registeredRedirect(redirect,registered.redirects))return deny(reply,'invalid_request');
  const state=p.get('state');
  if(state&&state.length>1024)return deny(reply,'invalid_request');
  const reject=(error:string)=>callback(reply,issuer,{redirect,state},'error',error);
  if(p.get('response_type')!=='code')return reject('unsupported_response_type');
  if(p.has('response_mode')&&p.get('response_mode')!=='query')return reject('invalid_request');
  const challenge=p.get('code_challenge');
  if(p.get('code_challenge_method')!=='S256'||!challenge||!proof.test(challenge)||Buffer.from(challenge,'base64url').toString('base64url')!==challenge)return reject('invalid_request');
  if(p.get('resource')!==resource)return reject(p.has('resource')?'invalid_target':'invalid_request');
  const requested=values(p.get('scope')??'agent:read');
  if(!requested.length||!requested.every(scope=>registered.scopes.includes(scope)))return reject('invalid_scope');
  const principal=await owner.ownerPrincipal(requestHeaders(request)).catch(error=>{if(error instanceof AppError&&error.status===401)return null;throw error;});
  if(!principal){reply.code(401);return html(reply,'<p><a href="/sign-in" target="_blank" rel="noopener noreferrer">Sign in as the owner</a>, then reload this page to review the request.</p>');}
  if(principal.kind!=='owner'||principal.delegated)return deny(reply,'access_denied',403);
  const id=random();
  if(!flows.put(id,{clientId,redirect,state,challenge,requested,ownerId:principal.id}))return reject('temporarily_unavailable');
  // A strict origin-only referrer keeps the same-origin form POST's Origin header from becoming null.
  reply.header('referrer-policy','strict-origin');
  // Some browsers also apply form-action to the 303 after submission. Allow only the validated callback origin.
  reply.header('content-security-policy',browserHeaders['content-security-policy'].replace("form-action 'self'","form-action 'self' "+new URL(redirect).origin));
  return html(reply,`<p>Client (self-reported): <b>${esc(registered.name)}</b></p><p>Client ID: ${esc(clientId)}<br>Callback: ${esc(redirect)}</p>
<p>Only approve a request you started. Access expires in one hour. This client never receives owner or trusted access.</p>
<form method="post" action="${authorizePath}"><input type="hidden" name="flow" value="${id}">
<button name="decision" value="deny">Deny</button>
${requested.includes('agent:read')?'<button name="decision" value="read">Approve read only (own tasks)</button>':''}
${requested.includes('agent')?'<p><label>Allowed working directories (absolute paths, one per line)<br><textarea name="roots" rows="4" cols="60"></textarea></label></p><button name="decision" value="work">Approve task work within these directories</button>':''}</form>`);
 },true);
 add('POST',authorizePath,async(request,reply)=>{
  const p=form(request),id=p?.get('flow')??'',decision=p?.get('decision');
  if(request.headers.origin!==origin||!p||!proof.test(id)||!['deny','read','work'].includes(decision??''))return deny(reply,'invalid_request');
  const principal=await owner.ownerPrincipal(requestHeaders(request));
  const pending=flows.get(id);
  if(principal.kind!=='owner'||principal.delegated||!pending||principal.id!==pending.ownerId||!registrations.get(pending.clientId))return deny(reply,'access_denied',403);
  const scope=decision==='work'?'agent':'agent:read';
  if(decision!=='deny'&&!pending.requested.includes(scope))return deny(reply,'invalid_scope');
  const roots:string[]=[];
  if(decision==='work'){
   const requested=(p.get('roots')??'').split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
   if(!requested.length||requested.length>mcpLimits.maxRoots||requested.some(path=>!path.startsWith('/')||path.length>4096))return deny(reply,'invalid_request');
   for(const path of requested){
    const dir=await realpath(path).catch(()=>null);
    if(!dir||!(await stat(dir).catch(()=>null))?.isDirectory())return deny(reply,'invalid_request');
    roots.push(dir);
   }
  }
  const flow=flows.take(id);
  if(!flow)return deny(reply,'invalid_request');
  if(decision==='deny')return callback(reply,issuer,flow,'error','access_denied');
  const code=random();
  if(!codes.put(sha(code).toString('hex'),{flow,scope,roots}))return callback(reply,issuer,flow,'error','temporarily_unavailable');
  return callback(reply,issuer,flow,'code',code);
 });
 add('POST',issuerPath+'/token',async(request,reply)=>{
  const p=form(request);if(!p)return deny(reply,'invalid_request');
  const clientId=p.get('client_id');
  const registration=clientId?registrations.get(clientId):undefined;
  if(!clientId||!registration||request.headers.authorization||p.has('client_secret'))return deny(reply,'invalid_client');
  if(p.get('grant_type')!=='authorization_code')return deny(reply,p.has('grant_type')?'unsupported_grant_type':'invalid_request');
  if(p.get('resource')!==resource)return deny(reply,p.has('resource')?'invalid_target':'invalid_request');
  const code=p.get('code')??'',key=sha(code).toString('hex'),v=p.get('code_verifier')??'',grant=codes.get(key);
  if(!proof.test(code)||!grant||grant.flow.clientId!==clientId||grant.flow.redirect!==p.get('redirect_uri')||!verifier.test(v)||
     !timingSafeEqual(sha(v),Buffer.from(grant.flow.challenge,'base64url'))||!codes.take(key))return deny(reply,'invalid_grant');
  const {token}=await clients.issueOAuth(clientId,grant.scope,grant.roots);
  registrations.establish(clientId,registration);
  return {access_token:token,token_type:'Bearer',expires_in:taskOAuthTokenLifetime,scope:grant.scope};
 });
 add('POST',issuerPath+'/revoke',async(request,reply)=>{
  const p=form(request),id=p?.get('client_id');
  if(!p||!p.get('token'))return deny(reply,'invalid_request');
  // The caller must possess the actual access token and its issuing public client ID.
  if(!id||request.headers.authorization||p.has('client_secret'))return deny(reply,'invalid_client');
  await clients.revokeOAuth(id,p.get('token')!);
  return reply.code(200).send();
 });
 return {matches:(request:FastifyRequest)=>enabled()&&matchesTaskOAuthOrigin(request,resourceUrl),resourceMetadata};
}
