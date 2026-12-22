import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import {geminiBillingRange,geminiBillingTarget,geminiMaximumBytesBilled,isGoogleAccessToken,readGeminiBilling} from './gemini-billing.ts';
import {requestHeaders} from './request-headers.ts';
import {parseSecretRef,resolveSecret} from './secret-ref.ts';

const prefix='/api/provider-billing/gemini';
const file='gemini-billing.json';
const configuration=z.object({config:geminiBillingTarget.extend({
 accessTokenRef:z.string().min(1).max(4096).refine(ref=>{
  try{parseSecretRef(ref);return true;}catch{return false;}
 }),
}).nullable()}).strict();
type Config=z.infer<typeof configuration>['config'];

interface BillingRouteDeps {
 auth:{ownerPrincipal(headers:Headers):Promise<Parameters<typeof requireOwner>[0]>;requireOwnerMutation(headers:Headers):Promise<Parameters<typeof requireOwner>[0]>};
 store:{get(name:string):Promise<string|undefined>;setAtomic(name:string,value:string):Promise<void>};
 fetch?:typeof fetch;
 resolve?:typeof resolveSecret;
}

export function registerGeminiBillingRoutes(app:FastifyInstance,{auth,store,fetch,resolve=resolveSecret}:BillingRouteDeps){
 const owner=async(request:FastifyRequest,reply:FastifyReply,change=false)=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','Gemini billing requires a direct owner session.',403);
  const headers=requestHeaders(request);
  if(currentAgentAuthority()||headers.has('authorization')||headers.has('x-api-key')||/(?:^|;)\s*agent-os-agent\s*=/.test(headers.get('cookie')??'')||headers.get('sec-fetch-site')==='cross-site')throw denied();
  if(!headers.has('cookie'))throw new AppError('unauthorized','Owner sign-in required.',401);
  const principal=await(change?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 async function storedConfig(){
  try{
   const text=await store.get(file);
   return typeof text==='string'?configuration.parse(JSON.parse(text)).config:null;
  }catch{throw new AppError('billing_config_unavailable','Gemini billing configuration could not be read.',500);}
 }
 const status=(config:Config)=>({config:config&&{view:config.view,location:config.location},maximumBytesBilled:geminiMaximumBytesBilled});
 const mutationOptions={logLevel:'silent',bodyLimit:16*1024} as const;
 app.get(prefix+'/settings',{logLevel:'silent',exposeHeadRoute:false},async(request,reply)=>{
  await owner(request,reply);
  return status(await storedConfig());
 });
 app.put(prefix+'/settings',mutationOptions,async(request,reply)=>{
  await owner(request,reply,true);
  const body=configuration.safeParse(request.body);
  if(!body.success)throw new AppError('invalid_input','Provide an authorized Gemini BigQuery view (project.dataset.view), location and Google OAuth access token SecretRef, or null to disconnect.',422);
  try{await store.setAtomic(file,JSON.stringify(body.data));}
  catch{throw new AppError('billing_config_unavailable','Gemini billing configuration could not be saved.',500);}
  return status(body.data.config);
 });
 app.post(prefix+'/report',mutationOptions,async(request,reply)=>{
  await owner(request,reply,true);
  const range=geminiBillingRange.safeParse(request.body);
  if(!range.success)throw new AppError('invalid_input','Choose 1, 7 or 30 complete UTC days.',422);
  const config=await storedConfig();
  if(config===null)throw new AppError('billing_not_configured','Gemini billing is not configured.',409);
  const {view,location,accessTokenRef}=config;
  let accessToken:string;
  try{
   accessToken=await resolve(accessTokenRef);
   if(!isGoogleAccessToken(accessToken))throw new Error();
  }catch{throw new AppError('billing_secret_unavailable','Could not resolve a short-lived Google OAuth access token. Automatic refresh and inference API keys are not supported.',422);}
  return readGeminiBilling({view,location},range.data.days,accessToken,fetch);
 });
}
