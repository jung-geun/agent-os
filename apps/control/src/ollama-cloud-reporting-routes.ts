import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import {OllamaReportError,ollamaUsageRanges,readOllamaCloudUsage,readOllamaCloudBalance} from './ollama-cloud-reporting.ts';
import {requestHeaders} from './request-headers.ts';
import {describeSecret,parseSecretRef,resolveSecret} from './secret-ref.ts';

const prefix='/api/provider-billing/ollama';
const file='ollama-cloud-reporting.json';
const Configuration=z.object({apiKeyRef:z.string().trim().min(1).max(4096).nullable()}).strict();
const UsageQuery=z.object({range:z.enum(ollamaUsageRanges).default('7d')}).strict();
const BalanceQuery=z.object({}).strict();
const badRef=()=>new AppError('invalid_input','Provide an Ollama Cloud API key SecretRef, or null to disconnect.',422);
const errors={
 rejected:[502,'Ollama rejected the request. Check the Cloud API key and its access.',false],
 busy:[503,'Ollama is rate-limiting reporting requests. Try again later.',true],
 failed:[502,'Could not read Ollama Cloud reporting data.',true],
 timeout:[504,'Ollama Cloud reporting request timed out.',true],
 invalid_response:[502,'Ollama returned an unexpected reporting response.',false],
 limit_exceeded:[502,'Ollama reporting response exceeds the read limits.',false],
} as const;

export interface OllamaCloudReportingRouteDeps {
 auth:{ownerPrincipal(headers:Headers):Promise<Parameters<typeof requireOwner>[0]>;requireOwnerMutation(headers:Headers):Promise<Parameters<typeof requireOwner>[0]>};
 store:{get(name:string):Promise<string|undefined>;setAtomic(name:string,value:string):Promise<void>};
 fetch?:typeof fetch;
 resolve?:typeof resolveSecret;
}

export function registerOllamaCloudReportingRoutes(app:FastifyInstance,{auth,store,fetch,resolve=resolveSecret}:OllamaCloudReportingRouteDeps){
 const owner=async(request:FastifyRequest,reply:FastifyReply,change=false)=>{
  reply.header('cache-control','no-store');
  const denied=()=>new AppError('forbidden','Ollama Cloud reporting requires a direct owner session.',403);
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
   const {apiKeyRef}=Configuration.parse(JSON.parse(text));
   if(apiKeyRef!==null)parseSecretRef(apiKeyRef);
   return apiKeyRef;
  }catch{throw new AppError('billing_config_unavailable','Ollama Cloud reporting configuration could not be read.',500);}
 }
 const view=(ref:string|null)=>({provider:'ollama',configured:ref!==null,secretRefKind:describeSecret(ref).ref});
 const readOptions={logLevel:'silent',exposeHeadRoute:false} as const;
 app.get(prefix+'/settings',readOptions,async(request,reply)=>{
  await owner(request,reply);
  return view(await storedRef());
 });
 app.put(prefix+'/settings',{logLevel:'silent',bodyLimit:16*1024},async(request,reply)=>{
  await owner(request,reply,true);
  const body=Configuration.safeParse(request.body);
  if(!body.success)throw badRef();
  const {apiKeyRef}=body.data;
  if(apiKeyRef!==null){try{parseSecretRef(apiKeyRef);}catch{throw badRef();}}
  try{await store.setAtomic(file,JSON.stringify({apiKeyRef}));}
  catch{throw new AppError('billing_config_unavailable','Ollama Cloud reporting configuration could not be saved.',500);}
  return view(apiKeyRef);
 });
 async function read<T>(action:(key:string)=>Promise<T>){
  const ref=await storedRef();
  if(ref===null)throw new AppError('billing_not_configured','Ollama Cloud reporting is not configured.',409);
  let apiKey:string;
  try{
   apiKey=await resolve(ref);
   // Accept bearer-token syntax without assuming an undocumented Ollama key prefix.
   if(apiKey.length>512||!/^[A-Za-z0-9._~+/-]+=*$(?![\s\S])/.test(apiKey))throw new Error();
  }catch{throw new AppError('billing_secret_unavailable','Could not resolve an Ollama Cloud API key.',422);}
  try{return await action(apiKey);}
  catch(error){
   if(!(error instanceof OllamaReportError))throw new AppError('billing_upstream_failed','Could not read Ollama Cloud reporting data.',502);
   const [status,message,retryable]=errors[error.code];
   const code=error.code==='rejected'||error.code==='busy'||error.code==='failed'?'upstream_'+error.code:error.code;
   throw new AppError('billing_'+code,message,status,retryable);
  }
 }
 app.get(prefix+'/usage',readOptions,async(request,reply)=>{
  await owner(request,reply);
  const query=UsageQuery.safeParse(request.query);
  if(!query.success)throw new AppError('invalid_input','Supply only an optional range of 24h, 7d, or 30d.',422);
  return read(key=>readOllamaCloudUsage(query.data.range,key,fetch));
 });
 app.get(prefix+'/balance',readOptions,async(request,reply)=>{
  await owner(request,reply);
  if(!BalanceQuery.safeParse(request.query).success)throw new AppError('invalid_input','Balance does not accept query parameters.',422);
  return read(key=>readOllamaCloudBalance(key,fetch));
 });
}
