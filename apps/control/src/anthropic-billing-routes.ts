import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import {BillingReadError,anthropicBillingLimits,readAnthropicBilling,type AnthropicBillingKind} from './anthropic-billing.ts';
import {requestHeaders} from './request-headers.ts';
import {describeSecret,parseSecretRef,resolveSecret} from './secret-ref.ts';

const prefix='/api/provider-billing/anthropic';
const file='anthropic-billing.json';
const Configuration=z.object({adminKeyRef:z.string().trim().min(1).max(4096).nullable()}).strict();
const seconds=z.string().regex(/^\d{1,10}$/).transform(Number);
const Range=z.object({startTime:seconds,endTime:seconds}).strict();
const badRef=()=>new AppError('invalid_input','Provide an Anthropic organization Admin API key SecretRef, or null to disconnect.',422);
const errors={
 billing_upstream_rejected:[502,'Anthropic rejected the billing request. Check the organization Admin API key and its access.',false],
 billing_upstream_busy:[503,'Anthropic is rate-limiting billing requests. Try again later.',true],
 billing_upstream_failed:[502,'Could not read Anthropic billing data.',true],
 billing_timeout:[504,'Anthropic billing request timed out.',true],
 billing_invalid_response:[502,'Anthropic returned an unexpected billing response.',false],
 billing_limit_exceeded:[502,'Anthropic billing response exceeds the read limits. Try a shorter date range.',false],
} as const;

interface BillingRouteDeps {
 auth:{ownerPrincipal(headers:Headers):Promise<Parameters<typeof requireOwner>[0]>;requireOwnerMutation(headers:Headers):Promise<Parameters<typeof requireOwner>[0]>};
 store:{get(name:string):Promise<string|undefined>;setAtomic(name:string,value:string):Promise<void>};
 fetch?:typeof fetch;
 resolve?:typeof resolveSecret;
}

export function registerAnthropicBillingRoutes(app:FastifyInstance,{auth,store,fetch,resolve=resolveSecret}:BillingRouteDeps){
 const owner=async(request:FastifyRequest,reply:FastifyReply,change=false)=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','Anthropic billing requires a direct owner session.',403);
  const headers=requestHeaders(request);
  if(currentAgentAuthority()||headers.has('authorization')||headers.has('x-api-key')||/(?:^|;)\s*agent-os-agent\s*=/.test(headers.get('cookie')??'')||headers.get('sec-fetch-site')==='cross-site')throw denied();
  if(!headers.has('cookie'))throw new AppError('unauthorized','Owner sign-in required.',401);
  const principal=await(change?auth.requireOwnerMutation(headers):auth.ownerPrincipal(headers));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 async function storedRef(){
  try{
   const text=await store.get(file);
   if(typeof text==='undefined')return null;
   const {adminKeyRef}=Configuration.parse(JSON.parse(text));
   if(adminKeyRef!==null)parseSecretRef(adminKeyRef);
   return adminKeyRef;
  }catch{throw new AppError('billing_config_unavailable','Anthropic billing configuration could not be read.',500);}
 }
 const view=(ref:string|null)=>({provider:'anthropic',configured:ref!==null,secretRefKind:describeSecret(ref).ref});
 const readOptions={logLevel:'silent',exposeHeadRoute:false} as const;
 app.get(prefix+'/settings',readOptions,async(request,reply)=>{
  await owner(request,reply);
  return view(await storedRef());
 });
 app.put(prefix+'/settings',{logLevel:'silent',bodyLimit:16*1024},async(request,reply)=>{
  await owner(request,reply,true);
  const body=Configuration.safeParse(request.body);
  if(!body.success)throw badRef();
  const {adminKeyRef}=body.data;
  if(adminKeyRef!==null){try{parseSecretRef(adminKeyRef);}catch{throw badRef();}}
  try{await store.setAtomic(file,JSON.stringify({adminKeyRef}));}
  catch{throw new AppError('billing_config_unavailable','Anthropic billing configuration could not be saved.',500);}
  return view(adminKeyRef);
 });
 for(const kind of ['usage','costs'] as const satisfies readonly AnthropicBillingKind[]){
  app.get(prefix+'/'+kind,readOptions,async(request,reply)=>{
   await owner(request,reply);
   const range=Range.safeParse(request.query);
   if(!range.success||range.data.endTime<=range.data.startTime||range.data.endTime-range.data.startTime>anthropicBillingLimits.rangeSeconds){
    throw new AppError('invalid_input','Supply Unix seconds startTime and endTime (up to 31 days).',422);
   }
   const ref=await storedRef();
   if(ref===null)throw new AppError('billing_not_configured','Anthropic billing is not configured.',409);
   let adminKey:string;
   try{
    adminKey=await resolve(ref);
    if(!/^sk-ant-admin01-[A-Za-z0-9_-]{1,500}$/.test(adminKey))throw new Error();
   }catch{throw new AppError('billing_secret_unavailable','Could not resolve an Anthropic organization Admin API key.',422);}
   try{return await readAnthropicBilling(kind,range.data,adminKey,fetch);}
   catch(error){
    if(!(error instanceof BillingReadError))throw new AppError('billing_upstream_failed','Could not read Anthropic billing data.',502);
    const [status,message,retryable]=errors[error.code];
    throw new AppError(error.code,message,status,retryable);
   }
  });
 }
}
