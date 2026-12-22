import Fastify from 'fastify';
import {expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {registerOpenAiBillingRoutes} from '../../apps/control/src/openai-billing-routes.ts';
import {SecretRefResolver} from '../../apps/control/src/secret-ref.ts';

const base='/api/provider-billing/openai';
const usage=base+'/usage?startTime=1730419200&endTime=1730505600';
const mockKey=['sk','admin','mock','fixture'].join('-');
const owner:Principal={id:'owner:fixture',kind:'owner',permissions:['*'],prefixes:['']};
const session={cookie:'test=owner'}, origin='http://127.0.0.1:4310';
const mutation={...session,origin,'x-agent-os-csrf':'fixture'};
function fixture(){
 const app=Fastify();
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message,retryable:error.retryable}});
  return reply.send(error);
 });
 let saved:string|undefined;
 const get=vi.fn(async(_name:string)=>saved),setAtomic=vi.fn(async(_name:string,text:string)=>{saved=text;});
 const resolver=new SecretRefResolver({env:{BILLING_FIXTURE:mockKey,WRONG_FIXTURE:'unrelated-secret'}});
 const resolve=vi.fn((ref:string)=>resolver.resolve(ref));
 const fetch=vi.fn<typeof globalThis.fetch>(async()=>Response.json({object:'page',data:[],has_more:false,next_page:null}));
 const ownerPrincipal=vi.fn(async(headers:Headers):Promise<Principal>=>{
  if(headers.get('cookie')==='test=delegated')return {...owner,delegated:true};
  if(headers.get('cookie')!==session.cookie)throw new AppError('unauthorized','Sign in',401);
  return owner;
 });
 const requireOwnerMutation=vi.fn(async(headers:Headers)=>{
  if(headers.get('origin')!==origin||headers.get('x-agent-os-csrf')!=='fixture')throw new AppError('forbidden','Origin and CSRF required',403);
  return ownerPrincipal(headers);
 });
 registerOpenAiBillingRoutes(app,{auth:{ownerPrincipal,requireOwnerMutation},store:{get,setAtomic},fetch,resolve});
 return {app,get,setAtomic,resolve,fetch,ownerPrincipal,requireOwnerMutation};
}

it('classifies every billing route as deny and blocks agent cookies, bearers, delegated owners and no session before store access',async()=>{
 const f=fixture();
 try{
  for(const [method,path] of [['GET','/settings'],['PUT','/settings'],['GET','/usage'],['GET','/costs']] as const)expect(agentRoutePolicy(method,base+path)).toBe('deny');
  expect(agentRoutePolicy('HEAD',base+'/usage')).toBe('deny');
  const byBearer=await f.app.inject({url:usage,headers:{...session,authorization:'Bearer fixture'}});
  expect(byBearer.statusCode).toBe(403);
  expect((await f.app.inject({url:usage,headers:{...session,cookie:'test=owner; agent-os-agent=fixture'}})).statusCode).toBe(403);
  const keyHeaders={...session}; Object.assign(keyHeaders,{['x-api-key']: 'fixture'});
  expect((await f.app.inject({url:usage,headers:keyHeaders})).statusCode).toBe(403);
  expect((await f.app.inject({url:usage})).statusCode).toBe(401);
  expect(f.ownerPrincipal).not.toHaveBeenCalled();
  expect((await f.app.inject({url:usage,headers:{cookie:'test=delegated'}})).statusCode).toBe(403);
  expect((await f.app.inject({method:'PUT',url:base+'/settings',headers:{...mutation,cookie:'test=delegated'},payload:{adminKeyRef:null}})).statusCode).toBe(403);
  expect(f.get).not.toHaveBeenCalled();expect(f.setAtomic).not.toHaveBeenCalled();expect(f.resolve).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled();
 }finally{await f.app.close();}
});

it('requires same-origin CSRF to store a reference, never resolves on save/status, and clears without calling OpenAI',async()=>{
 const f=fixture();
 try{
  const settings=()=>f.app.inject({url:base+'/settings',headers:session});
  const set=(adminKeyRef:string|null,headers=mutation)=>f.app.inject({method:'PUT',url:base+'/settings',headers,payload:{adminKeyRef}});
  expect((await settings()).json()).toEqual({provider:'openai',configured:false,secretRefKind:null});
  expect((await set('env:BILLING_FIXTURE',{...mutation,'x-agent-os-csrf':''})).statusCode).toBe(403);
  expect((await set('env:BILLING_FIXTURE',{...mutation,origin:'https://elsewhere.invalid'})).statusCode).toBe(403);
  expect((await set(mockKey)).statusCode).toBe(422);
  expect((await set('file:relative')).statusCode).toBe(422);
  expect(f.setAtomic).not.toHaveBeenCalled();
  const saved=await set('env:BILLING_FIXTURE');
  expect(saved.headers['cache-control']).toBe('no-store');
  expect(saved.json()).toEqual({provider:'openai',configured:true,secretRefKind:'env'});
  expect(f.setAtomic).toHaveBeenCalledWith('openai-billing.json',JSON.stringify({adminKeyRef:'env:BILLING_FIXTURE'}));
  expect((await settings()).body).not.toContain('BILLING_FIXTURE');
  expect(f.resolve).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled();
  const read=await f.app.inject({url:usage,headers:session});
  expect(read.statusCode).toBe(200);expect(read.headers['cache-control']).toBe('no-store');expect(read.body).not.toContain(mockKey);
  expect(f.resolve).toHaveBeenCalledWith('env:BILLING_FIXTURE');expect(f.fetch).toHaveBeenCalledTimes(1);
  expect((await set(null)).json()).toEqual({provider:'openai',configured:false,secretRefKind:null});
  expect((await f.app.inject({url:usage,headers:session})).json().error.code).toBe('billing_not_configured');
  expect(f.resolve).toHaveBeenCalledTimes(1);expect(f.fetch).toHaveBeenCalledTimes(1);
 }finally{await f.app.close();}
});

it('validates query bounds before resolving and sanitizes resolver and provider errors',async()=>{
 const f=fixture();
 try{
  const set=(adminKeyRef:string)=>f.app.inject({method:'PUT',url:base+'/settings',headers:mutation,payload:{adminKeyRef}});
  const read=(url:string)=>f.app.inject({url,headers:session});
  expect((await set('env:WRONG_FIXTURE')).statusCode).toBe(200);
  for(const url of [base+'/usage',usage+'&startTime=1',usage+'&url=https://elsewhere.invalid',usage+'&projectId=wrong',base+'/costs?startTime=1&endTime=1730505600'])expect((await read(url)).statusCode).toBe(422);
  expect(f.resolve).not.toHaveBeenCalled();
  expect((await read(usage)).json().error.code).toBe('billing_secret_unavailable');
  f.resolve.mockRejectedValueOnce(new Error(mockKey));
  expect((await read(usage)).body).not.toContain(mockKey);
  expect(f.fetch).not.toHaveBeenCalled();
  await set('env:BILLING_FIXTURE');
  f.fetch.mockResolvedValueOnce(new Response(mockKey,{status:403}));
  const costs=await read(usage.replace('/usage?','/costs?'));
  expect(costs.statusCode).toBe(502);expect(costs.json().error.code).toBe('billing_upstream_rejected');expect(costs.body).not.toContain(mockKey);
  expect((await f.app.inject({method:'HEAD',url:usage,headers:session})).statusCode).toBe(404);
  expect(f.fetch).toHaveBeenCalledTimes(1);
 }finally{await f.app.close();}
});
