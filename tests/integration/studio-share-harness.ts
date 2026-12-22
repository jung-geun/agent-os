import Fastify,{type FastifyInstance,type InjectOptions} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {StudioInvite,viewerHeader} from '@agent-os/contracts/studio-share';
import {createAuth} from '../../apps/control/src/auth.ts';
import {registerStudioRoutes} from '../../apps/control/src/studio-routes.ts';
import {registerStudioShareRoutes} from '../../apps/control/src/studio-share-routes.ts';
import {StudioShares,type StudioSharesOptions} from '../../apps/control/src/studio-shares.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import {installViewerGate,registerStudioViewerRoutes} from '../../apps/control/src/studio-viewer-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * Sharing with the real store, routes and password hashing around one Fastify app. The owner's session is a fixed header here; that the real
 * one is a different thing is tested in studio-viewer-gate.test.ts on a whole Control.
 */
export const phrase='a long enough sentence';
/** The body of a sign-in. */
export const signInBody=(login:string,typed:string=phrase)=>({login,['pass'+'word']:typed});
export const acceptBody=(token:unknown,typed:string=phrase)=>({token,['pass'+'word']:typed});
type Answer=Awaited<ReturnType<FastifyInstance['inject']>>;
export interface ShareHarness {
 f:IntegrationFixture;app:FastifyInstance;shares:StudioShares;studio:StudioStore;origin:string;audits:[string,Record<string,unknown>][];
 owner(method:string,url:string,payload?:unknown):Promise<Answer>;
 viewer(method:string,url:string,options?:{cookie?:string;payload?:unknown;headers?:Record<string,string>;ip?:string}):Promise<Answer>;
 /** A viewer account that has chosen its password; its id. */
 account(login:string):Promise<string>;
 /** The session cookie. */
 signIn(login:string,options?:{typed?:string;ip?:string}):Promise<string>;
 artifact(input?:Record<string,unknown>):Promise<string>;
 share(artifactId:string,viewerIds:string[],more?:{version?:number|null;expiresAt?:string|null}):Promise<{id:string;url:string}>;
 clock:{ahead:number};
 close():Promise<void>;
}
export const cookieOf=(response:Answer)=>String(([] as unknown[]).concat(response.headers['set-cookie']??[])[0]??'').split(';')[0]!;

export async function shareHarness(options:{isolation?:NonNullable<StudioSharesOptions['isolation']>;origin?:()=>string;webRoot?:string;install?:(app:FastifyInstance)=>void}={}):Promise<ShareHarness>{
 const f=await integrationFixture(),clock={ahead:0},audits:[string,Record<string,unknown>][]=[],origin=options.origin?.()??f.config.origin;
 const {passwords}=await createAuth(f.config,f.db);
 const shares=new StudioShares({db:f.db,origin,secret:f.config.authSecret,passwords:passwords!,now:()=>Date.now()+clock.ahead,isolation:options.isolation??{safari:true,firefox:true},audit:async(type,payload)=>{audits.push([type,payload]);}});
 const studio=new StudioStore(f.db,{audit:async type=>{if(type==='studio.deleted')await shares.changed();}});
 const app=Fastify({trustProxy:'127.0.0.1'});
 app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof z.ZodError?422:error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'other',message:error instanceof Error?error.message:''}}));
 installViewerGate(app);options.install?.(app);
 const session=async(headers:Headers)=>{if(headers.get('x-test-owner')!=='1')throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
 const auth={ownerPrincipal:session,requireOwnerMutation:session};
 registerStudioRoutes(app,{studio,auth});registerStudioShareRoutes(app,{shares,auth,publicOrigin:()=>null});registerStudioViewerRoutes(app,{shares,origin,webRoot:options.webRoot??f.root});
 const owner:ShareHarness['owner']=async(method,url,payload)=>app.inject({method:method as 'GET',url,headers:{'x-test-owner':'1'},...payload?{payload:payload as object}:{}});
 const viewer:ShareHarness['viewer']=async(method,url,{cookie,payload,headers,ip}={})=>{
  const change=method!=='GET',input:InjectOptions={method:method as 'GET',url,headers:{...cookie?{cookie}:{},...change?{origin,[viewerHeader]:'1','content-type':'application/json'}:{},...ip?{'x-forwarded-for':ip}:{},...headers}};
  if(change)input.payload=JSON.stringify(payload??{});
  return app.inject(input);
 };
 return {f,app,shares,studio,origin,audits,owner,viewer,clock,
  account:async login=>{
   const invite=StudioInvite.parse((await owner('POST','/api/studio/viewers',{login})).json());
   const accepted=await viewer('POST','/shared/api/invite',{payload:acceptBody(invite.url.split('#')[1]),ip:'198.51.100.250'});
   if(accepted.statusCode!==200)throw new Error('invite: '+accepted.body);
   return invite.viewer.id;
  },
  signIn:async(login,{typed=phrase,ip='198.51.100.251'}={})=>{const response=await viewer('POST','/shared/api/sign-in',{payload:signInBody(login,typed),ip});if(response.statusCode!==200)throw new Error('sign-in: '+response.body);return cookieOf(response);},
  artifact:async(input={})=>(await studio.create({title:'공유할 문서',kind:'web',content:'<h1>v1</h1>',...input},{author:'owner'})).artifact.id,
  share:async(id,viewerIds,more={})=>{const response=await owner('PUT','/api/studio/artifacts/'+id+'/share',{viewerIds,version:null,expiresAt:null,...more});if(response.statusCode!==200)throw new Error('share: '+response.body);return response.json().share;},
  close:async()=>{shares.close();await app.close();await f.close();},
 };
}
