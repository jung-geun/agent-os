import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {studioShareLimits,viewerApi,viewerCsrfHeader,viewerHeader,viewerRoot,viewerTokenPrefix} from '@agent-os/contracts/studio-share';
import {serializeCookie} from './remote-access-identity.ts';
import {studioFrameHeaders,studioFrameHtml} from './studio-frame.ts';
import {viewerAddress,viewerGone,viewerSignedOut,type StudioShares,type ViewerIdentity} from './studio-shares.ts';

/*
 * What a viewer reaches (docs/artifacts.md "Sharing"): the pages under /shared and their API under /shared/api. Nothing else.
 *
 *  - The cookie is `agentos_viewer` (over HTTPS `__Secure-agentos_viewer`), HttpOnly, SameSite=Strict, Path=/shared: a browser sends it to
 *    no other route. The owner's cookie is never read here; a viewer session is not a Principal and no code turns it into one.
 *  - installViewerGate refuses every request to any other route that carries a viewer's cookie or token, before that route runs
 *    (tests/integration/studio-viewer-gate.test.ts walks all registered routes).
 *  - Every error is one of a few fixed bodies (`answer`), so no message of the console can leak.
 */
export const viewerRoutes={
 page:viewerRoot,pages:viewerRoot+'/*',session:viewerApi+'/session',signIn:viewerApi+'/sign-in',signOut:viewerApi+'/sign-out',invite:viewerApi+'/invite',
 item:viewerApi+'/items/:id',frame:viewerApi+'/items/:id/frame',watch:viewerApi+'/items/:id/watch',
} as const;
const viewerRouteSet:ReadonlySet<string>=new Set(Object.values(viewerRoutes));
export const isViewerUrl=(url:string)=>url===viewerRoot||url.startsWith(viewerRoot+'/')||url.startsWith(viewerRoot+'?');

const cookieBase='agentos_viewer',cookieNames=[cookieBase,'__Secure-'+cookieBase];
const secureOrigin=(origin:string)=>origin.startsWith('https:');
export const viewerCookieName=(origin:string)=>secureOrigin(origin)?'__Secure-'+cookieBase:cookieBase;
function cookiesOf(header:string|undefined):Map<string,string>{const map=new Map<string,string>();for(const part of (header??'').split(';')){const at=part.indexOf('=');if(at<0)continue;const name=part.slice(0,at).trim();if(name&&!map.has(name))map.set(name,part.slice(at+1).trim());}return map;}
const carriesViewer=(request:FastifyRequest)=>{const cookies=cookiesOf(request.headers.cookie);return cookieNames.some(name=>cookies.has(name))||(request.headers.authorization??'').includes(viewerTokenPrefix);};

/** Install before any route and any other hook that signs somebody in. */
export function installViewerGate(app:FastifyInstance):void{
 // Answered here instead of thrown: some routes have error handlers of their own (/hooks).
 app.addHook('onRequest',async(request,reply)=>{
  if(carriesViewer(request)&&!viewerRouteSet.has(request.routeOptions.url??''))return reply.code(403).header('cache-control','no-store').send({error:{code:'forbidden',message:'열람자 계정으로는 공유된 아티팩트만 볼 수 있습니다.',retryable:false}});
 });
}

/** On every answer under /shared: kept nowhere, indexed nowhere, and the address goes to nobody. */
export const viewerHeaders:Readonly<Record<string,string>>={
 'cache-control':'no-store','referrer-policy':'no-referrer','x-robots-tag':'noindex, nofollow, noarchive','x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin','x-dns-prefetch-control':'off',
};
/**
 * The page's policy. Its own files only, no inline script but the ones whose hashes the build wrote into viewer.html: the diagram frame
 * (studio-diagram.ts) is a `srcdoc` document and lives under this policy too. Styles may be inline (React and that frame set them).
 */
export const viewerPageCsp=(hashes:readonly string[])=>["default-src 'none'","script-src 'self'"+hashes.map(hash=>" '"+hash+"'").join(''),"style-src 'self' 'unsafe-inline'","img-src 'self' data: blob:","font-src 'self' data:","connect-src 'self'","frame-src 'self'","frame-ancestors 'none'","form-action 'none'","base-uri 'none'"].join('; ');
export const viewerScriptHashes=(html:string):string[]=>(/<meta name="agentos-script-hashes" content="([^"]*)">/.exec(html)?.[1]??'').split(' ').filter(item=>/^sha256-[A-Za-z0-9+/]{43}=$/.test(item)).slice(0,10);

const Id=z.object({id:z.string().max(200)});

export function registerStudioViewerRoutes(app:FastifyInstance,{shares,origin,webRoot}:{shares:StudioShares;origin:string;/** The web build: it holds viewer.html. */webRoot:string}):void{
 const name=viewerCookieName(origin),secure=secureOrigin(origin);
 const cookie=(value:string,maxAge:number)=>serializeCookie(name,value,{path:viewerRoot,httpOnly:true,secure,sameSite:'strict',maxAge});
 const address=(request:FastifyRequest)=>viewerAddress(request.ip);
 const token=(request:FastifyRequest)=>cookiesOf(request.headers.cookie).get(name);
 /** Never the message of an unexpected error, and never which part of a request was wrong. */
 const errorHandler=(error:unknown,request:FastifyRequest,reply:FastifyReply)=>{
  void reply.headers(viewerHeaders);
  const known=error instanceof AppError&&['not_found','unauthorized','sign_in_failed','invite_failed','rate_limited','forbidden'].includes(error.code)?error:null;
  const retry=(known?.details as {retryAfterSeconds?:unknown}|undefined)?.retryAfterSeconds;
  if(typeof retry==='number')void reply.header('retry-after',String(retry));
  if(known)return reply.code(known.status).send({error:{code:known.code,message:known.message,retryable:known.retryable}});
  const status=error instanceof z.ZodError?422:(error as {statusCode?:unknown}|null)?.statusCode,wrong=typeof status==='number'&&status>=400&&status<500;
  if(!wrong)request.log.error({errorName:error instanceof Error?error.name:'UnknownError'},'Viewer request failed');
  return reply.code(wrong?status:500).send({error:{code:wrong?'invalid_input':'internal_error',message:wrong?'요청이 올바르지 않습니다.':'처리하지 못했습니다.',retryable:false}});
 };
 /** The API is for our own page: another site's page can neither read it (no CORS) nor make the browser ask for it. */
 const sameSite=(request:FastifyRequest)=>{const site=request.headers['sec-fetch-site'];if(site!==undefined&&site!=='same-origin'&&site!=='none')throw new AppError('forbidden','요청을 처리할 수 없습니다.',403);};
 const change=(request:FastifyRequest)=>{sameSite(request);if(request.headers.origin!==origin||request.headers[viewerHeader]!=='1'||!/^application\/json(?:;|$)/i.test(request.headers['content-type']??''))throw new AppError('forbidden','요청을 처리할 수 없습니다.',403);};
 const identify=async(request:FastifyRequest,touch=true):Promise<ViewerIdentity>=>{sameSite(request);const identity=await shares.session(token(request),{touch});if(!identity)throw viewerSignedOut();return identity;};
 const options={errorHandler,bodyLimit:4096,onRequest:async(_request:FastifyRequest,reply:FastifyReply)=>{void reply.headers(viewerHeaders);}};

 // The same page for every address, whether the link exists or not: only the API, after sign-in, can tell.
 const page=async(_request:FastifyRequest,reply:FastifyReply)=>{
  const html=await readFile(join(webRoot,'viewer.html'),'utf8').catch(()=>null);
  if(html===null)throw viewerGone();
  return reply.headers({'content-type':'text/html; charset=utf-8','content-security-policy':viewerPageCsp(viewerScriptHashes(html)),'x-frame-options':'DENY','cross-origin-opener-policy':'same-origin','permissions-policy':'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=()'}).send(html);
 };
 app.get(viewerRoutes.page,options,page);
 app.get(viewerRoutes.pages,options,async(request,reply)=>{if(request.url.startsWith(viewerApi+'/')||request.url.split('?')[0]===viewerApi)throw viewerGone();return page(request,reply);});

 app.get(viewerRoutes.session,options,async request=>{const identity=await identify(request);return {login:identity.login,csrfToken:shares.csrf(identity)};});
 app.post(viewerRoutes.signIn,options,async(request,reply)=>{
  change(request);
  const {token:made,identity}=await shares.signIn(request.body,address(request));
  // The session this browser had before is over.
  const before=await shares.session(token(request),{touch:false});
  if(before)await shares.signOut(before,address(request));
  return reply.header('set-cookie',cookie(made,studioShareLimits.sessionHours*3600)).send({login:identity.login,csrfToken:shares.csrf(identity)});
 });
 app.post(viewerRoutes.invite,options,async request=>{change(request);return shares.acceptInvite(request.body,address(request));});
 app.post(viewerRoutes.signOut,options,async(request,reply)=>{
  change(request);
  const identity=await identify(request,false),given=request.headers[viewerCsrfHeader];
  if(!shares.csrfMatches(identity,typeof given==='string'?given:undefined))throw new AppError('forbidden','요청을 처리할 수 없습니다.',403);
  await shares.signOut(identity,address(request));
  return reply.header('set-cookie',cookie('',0)).send({signedOut:true});
 });
 app.get(viewerRoutes.item,options,async request=>shares.item(await identify(request),Id.parse(request.params).id,address(request)));
 app.get(viewerRoutes.frame,options,async(request,reply)=>{const {files,entry}=await shares.frame(await identify(request),Id.parse(request.params).id,address(request));return reply.headers(studioFrameHeaders).send(studioFrameHtml(files,entry));});
 app.get(viewerRoutes.watch,options,async(request,reply)=>{
  const identity=await identify(request,false),stream=reply.raw,early:('changed'|'ended')[]=[];
  let ready=false,closed=false;
  const write=(event:'changed'|'ended')=>{if(closed)return;stream.write('event: '+event+'\ndata: {}\n\n');if(event==='ended'){closed=true;stream.end();}};
  // Refused links are answered here, before the stream begins.
  const stop=await shares.watch(token(request)!,identity,Id.parse(request.params).id,event=>{if(ready)write(event);else early.push(event);});
  reply.hijack();
  if(stream.destroyed){stop();return;}
  stream.writeHead(200,{...viewerHeaders,'content-type':'text/event-stream; charset=utf-8','connection':'keep-alive','x-accel-buffering':'no'});
  const beat=setInterval(()=>{if(!closed)stream.write('event: alive\ndata: {}\n\n');},10_000);beat.unref();
  stream.once('close',()=>{closed=true;clearInterval(beat);stop();});
  stream.write('event: alive\ndata: {}\n\n');
  ready=true;for(const event of early)write(event);
 });
}
