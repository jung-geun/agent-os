import Fastify from 'fastify';
import {expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {registerOllamaCloudReportingRoutes} from '../../apps/control/src/ollama-cloud-reporting-routes.ts';
import {SecretRefResolver} from '../../apps/control/src/secret-ref.ts';

const base='/api/provider-billing/ollama';
const usage=base+'/usage?range=24h';
const mockKey='mock.fixture-token';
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
 const resolver=new SecretRefResolver({env:{BILLING_FIXTURE:mockKey,WRONG_FIXTURE:'invalid key'}});
 const resolve=vi.fn((ref:string)=>resolver.resolve(ref));
 const fetch=vi.fn<typeof globalThis.fetch>(async()=>Response.json({range:'24h',scope:'self',from:'2026-10-01T00:00:00Z',until:'2026-10-02T00:00:00Z',totals:{request_count:0},extra:mockKey}));
 const ownerPrincipal=vi.fn(async(headers:Headers):Promise<Principal>=>{
  if(headers.get('cookie')==='test=delegated')return {...owner,delegated:true};
  if(headers.get('cookie')!==session.cookie)throw new AppError('unauthorized','Sign in',401);
  return owner;
 });
 const requireOwnerMutation=vi.fn(async(headers:Headers)=>{
  if(headers.get('origin')!==origin||headers.get('x-agent-os-csrf')!=='fixture')throw new AppError('forbidden','Origin and CSRF required',403);
  return ownerPrincipal(headers);
 });
 registerOllamaCloudReportingRoutes(app,{auth:{ownerPrincipal,requireOwnerMutation},store:{get,setAtomic},fetch,resolve});
 return {app,get,setAtomic,resolve,fetch,ownerPrincipal,requireOwnerMutation};
}

it('blocks agent cookies, bearers, delegated owners and no session before store access',async()=>{
 const f=fixture();
 try{
  const byBearer=await f.app.inject({url:usage,headers:{...session,authorization:'Bearer fixture'}});
  expect(byBearer.statusCode).toBe(403);
  expect((await f.app.inject({url:usage,headers:{...session,cookie:'test=owner; agent-os-agent=fixture'}})).statusCode).toBe(403);
  const keyHeaders={...session}; Object.assign(keyHeaders,{['x-api-key']: 'fixture'});
  expect((await f.app.inject({url:usage,headers:keyHeaders})).statusCode).toBe(403);
  expect((await f.app.inject({url:usage})).statusCode).toBe(401);
  expect(f.ownerPrincipal).not.toHaveBeenCalled();
  expect((await f.app.inject({url:usage,headers:{cookie:'test=delegated'}})).statusCode).toBe(403);
  expect((await f.app.inject({method:'PUT',url:base+'/settings',headers:{...mutation,cookie:'test=delegated'},payload:{apiKeyRef:null}})).statusCode).toBe(403);
  expect(f.get).not.toHaveBeenCalled();expect(f.setAtomic).not.toHaveBeenCalled();expect(f.resolve).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled();
 }finally{await f.app.close();}
});

it('requires same-origin CSRF to store a reference, never resolves on save/status, and clears without calling Ollama',async()=>{
 const f=fixture();
 try{
  const settings=()=>f.app.inject({url:base+'/settings',headers:session});
  const set=(apiKeyRef:string|null,headers=mutation)=>f.app.inject({method:'PUT',url:base+'/settings',headers,payload:{apiKeyRef}});
  expect((await settings()).json()).toEqual({provider:'ollama',configured:false,secretRefKind:null});
  expect((await set('env:BILLING_FIXTURE',{...mutation,'x-agent-os-csrf':''})).statusCode).toBe(403);
  expect((await set('env:BILLING_FIXTURE',{...mutation,origin:'https://elsewhere.invalid'})).statusCode).toBe(403);
  expect((await set(mockKey)).statusCode).toBe(422);
  expect((await set('file:relative')).statusCode).toBe(422);
  expect(f.setAtomic).not.toHaveBeenCalled();
  const saved=await set('env:BILLING_FIXTURE');
  expect(saved.headers['cache-control']).toBe('no-store');
  expect(saved.json()).toEqual({provider:'ollama',configured:true,secretRefKind:'env'});
  expect(f.setAtomic).toHaveBeenCalledWith('ollama-cloud-reporting.json',JSON.stringify({apiKeyRef:'env:BILLING_FIXTURE'}));
  expect((await settings()).body).not.toContain('BILLING_FIXTURE');
  expect(f.resolve).not.toHaveBeenCalled();expect(f.fetch).not.toHaveBeenCalled();
  const read=await f.app.inject({url:usage,headers:session});
  expect(read.statusCode).toBe(200);expect(read.headers['cache-control']).toBe('no-store');expect(read.body).not.toContain(mockKey);
  expect(read.json().totals).toEqual({request_count:0});
  expect(f.resolve).toHaveBeenCalledWith('env:BILLING_FIXTURE');expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch).toHaveBeenCalledWith('https://ollama.com/api/usage?range=24h&scope=self',expect.objectContaining({method:'GET',redirect:'error',headers:{accept:'application/json',authorization:'Bearer '+mockKey},signal:expect.any(AbortSignal)}));
  expect((await set(null)).json()).toEqual({provider:'ollama',configured:false,secretRefKind:null});
  expect((await f.app.inject({url:usage,headers:session})).json().error.code).toBe('billing_not_configured');
  expect(f.resolve).toHaveBeenCalledTimes(1);expect(f.fetch).toHaveBeenCalledTimes(1);
 }finally{await f.app.close();}
});

it('validates query bounds before resolving and sanitizes resolver and provider errors',async()=>{
 const f=fixture();
 try{
  const set=(apiKeyRef:string)=>f.app.inject({method:'PUT',url:base+'/settings',headers:mutation,payload:{apiKeyRef}});
  const read=(url:string)=>f.app.inject({url,headers:session});
  expect((await set('env:WRONG_FIXTURE')).statusCode).toBe(200);
  for(const url of [usage+'&range=7d',usage+'&url=https://elsewhere.invalid',usage+'&scope=team',base+'/usage?range=90d',base+'/balance?range=7d'])expect((await read(url)).statusCode).toBe(422);
  expect(f.resolve).not.toHaveBeenCalled();
  expect((await read(usage)).json().error.code).toBe('billing_secret_unavailable');
  f.resolve.mockRejectedValueOnce(new Error(mockKey));
  expect((await read(usage)).body).not.toContain(mockKey);
  expect(f.fetch).not.toHaveBeenCalled();
  await set('env:BILLING_FIXTURE');
  f.fetch.mockResolvedValueOnce(new Response(mockKey,{status:403}));
  const costs=await read(base+'/balance');
  expect(costs.statusCode).toBe(502);expect(costs.json().error.code).toBe('billing_upstream_rejected');expect(costs.body).not.toContain(mockKey);
  expect((await f.app.inject({method:'HEAD',url:usage,headers:session})).statusCode).toBe(404);
  expect(f.fetch).toHaveBeenCalledTimes(1);
 }finally{await f.app.close();}
});

it('keeps credit types distinct, handles legacy limits, and bounds streamed bodies',async()=>{
 const f=fixture();
 try{
  await f.app.inject({method:'PUT',url:base+'/settings',headers:mutation,payload:{apiKeyRef:'env:BILLING_FIXTURE'}});
  const read=()=>f.app.inject({url:base+'/balance',headers:session});
  const period={from:'2026-10-01T00:00:00Z',until:'2026-11-01T00:00:00Z'};
  const purchased={balance_usd:0},included={balance_usd:2,allowance_usd:10,period};
  f.fetch.mockResolvedValueOnce(Response.json({included,purchased,extra:mockKey}));
  expect((await read()).json()).toEqual({provider:'ollama',scope:'account_or_shared_team',included,purchased});
  expect(f.fetch).toHaveBeenLastCalledWith('https://ollama.com/api/balance',expect.objectContaining({method:'GET',redirect:'error',headers:{accept:'application/json',authorization:'Bearer '+mockKey}}));
  const legacy={session:{remaining_percent:0,resets_at:period.until},weekly:{remaining_percent:75,resets_at:period.until}};
  f.fetch.mockResolvedValueOnce(Response.json({included:legacy,purchased}));
  expect((await read()).json().included).toEqual(legacy);
  f.fetch.mockResolvedValueOnce(new Response(new Uint8Array(256*1024+1)));
  expect((await read()).json().error.code).toBe('billing_limit_exceeded');
  f.fetch.mockResolvedValueOnce(Response.redirect('https://example.invalid'));
  expect((await read()).json().error.code).toBe('billing_upstream_failed');
 }finally{await f.app.close();}
});
