import Fastify from 'fastify';
import {expect,it,vi} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {registerGeminiBillingRoutes} from '../../apps/control/src/gemini-billing-routes.ts';
import {readGeminiBilling} from '../../apps/control/src/gemini-billing.ts';

const base='/api/provider-billing/gemini';
const settings=base+'/settings',report=base+'/report';
const token=['ya29','synthetic.fixture.only'].join('.');
const target={view:'billing-project.export.gemini_view',location:'US'};
const config={...target,accessTokenRef:'env:MOCK_GOOGLE_OAUTH'};
const goodResult={jobComplete:true,totalRows:'1',rows:[{f:['USD','3.25','-0.25','3'].map(v=>({v}))}]};
const session={cookie:'test=owner'}, form={...session,origin:'https://example.invalid','x-agent-os-csrf':'fixture'};

function fixture(){
 const app=Fastify();
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  return reply.send(error);
 });
 let saved:string|undefined;
 const store={get:vi.fn(async()=>saved),setAtomic:vi.fn(async(_name:string,text:string)=>{saved=text;})};
 const ownerPrincipal=vi.fn(async(headers:Headers):Promise<Principal>=>{
  const cookie=headers.get('cookie');
  if(cookie!=='test=owner'&&cookie!=='test=delegated')throw new AppError('unauthorized','Sign in',401);
  return {id:'owner:fixture',kind:'owner',permissions:['*'],prefixes:[''],...(cookie==='test=delegated'?{delegated:true as const}:{})};
 });
 const requireOwnerMutation=vi.fn(async(headers:Headers)=>{
  if(headers.get('origin')!==form.origin||headers.get('x-agent-os-csrf')!==form['x-agent-os-csrf'])throw new AppError('forbidden','Origin and CSRF required',403);
  return ownerPrincipal(headers);
 });
 const resolve=vi.fn(async(_ref:string)=>token);
 const fetch=vi.fn<typeof globalThis.fetch>(async()=>Response.json(goodResult));
 registerGeminiBillingRoutes(app,{store,auth:{ownerPrincipal,requireOwnerMutation},resolve,fetch});
 return {app,store,resolve,fetch,save:(input:unknown,headers=form)=>app.inject({method:'PUT',url:settings,headers,payload:{config:input}}),
  run:(payload:Record<string,unknown>,headers:Record<string,string>=form)=>app.inject({method:'POST',url:report,headers,payload})};
}

it('only resolves a ref and contacts BigQuery on explicit CSRF-protected direct owner POST',async()=>{
 const f=fixture();
 try{
  expect((await f.app.inject({url:report,headers:session})).statusCode).toBe(404);
  expect((await f.app.inject({url:settings})).statusCode).toBe(401);
  for(const headers of [session,{...form,origin:'https://elsewhere.invalid'},{...form,cookie:'test=delegated'},
   {...form,cookie:'test=owner; agent-os-agent=fixture'},{...form,authorization:'Bearer fixture'},
   {...form,['x-api'+'-key']:'fixture'},{...form,'sec-fetch-site':'cross-site'}])expect((await f.run({days:7},headers)).statusCode).toBe(403);
  expect(f.store.get).not.toHaveBeenCalled();
  expect((await f.save(config,{...form,'x-agent-os-csrf':''})).statusCode).toBe(403);
  const expected={config:target,maximumBytesBilled:1073741824};
  expect((await f.save(config)).json()).toEqual(expected);
  const status=await f.app.inject({url:settings,headers:session});
  expect(status.json()).toEqual(expected);
  expect(status.headers['cache-control']).toBe('no-store');
  expect(f.resolve).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  const response=await f.run({days:7});
  expect(response.statusCode).toBe(200);
  expect(response.json().rows).toEqual([{currency:'USD',grossCost:3.25,appliedCredits:-0.25,netCost:3}]);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(f.resolve).toHaveBeenCalledExactlyOnceWith(config.accessTokenRef);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect((await f.save(null)).json().config).toBeNull();
  expect((await f.run({days:7})).statusCode).toBe(409);
  expect(f.fetch).toHaveBeenCalledTimes(1);
 }finally{await f.app.close();}
});

it('rejects injectable configuration, direct credentials and query overrides',async()=>{
 const f=fixture();
 try{
  for(const patch of [{view:'billing-project.export.other` --'},{view:'billing-project.export.*'},{view:target.view+'\n'},
   {location:'https://elsewhere.invalid'},{accessTokenRef:token},{accessTokenRef:'file:relative'},{maximumBytesBilled:99999999}]){
   expect((await f.save({...config,...patch})).statusCode).toBe(422);
  }
  expect(f.store.setAtomic).not.toHaveBeenCalled();
  await f.save(config);
  for(const payload of [{days:32},{days:'7'},{days:7,query:'select 1'},{days:7,view:target.view},{days:7,maximumBytesBilled:1}]){
   expect((await f.run(payload)).statusCode).toBe(422);
  }
  expect(f.resolve).not.toHaveBeenCalled();
  f.resolve.mockRejectedValueOnce(new Error(token)).mockResolvedValueOnce('mock-inference-key');
  for(let i=0;i<2;i++){
   const response=await f.run({days:7});
   expect(response.json().error.code).toBe('billing_secret_unavailable');
   expect(response.body).not.toContain(token);
  }
  expect(f.fetch).not.toHaveBeenCalled();
 }finally{await f.app.close();}
});

it('uses fixed HTTPS, bound UTC dates, signed credits and explicit BigQuery query limits',async()=>{
 const fetch=vi.fn<typeof globalThis.fetch>(async()=>Response.json(goodResult));
 const result=await readGeminiBilling(target,30,token,fetch,new Date('2026-03-01T12:34:56Z'));
 expect(result).toMatchObject({startDate:'2026-01-30',endDate:'2026-03-01',maximumBytesBilled:1073741824});
 const [[url,options]]=fetch.mock.calls;
 expect(url).toBe('https://bigquery.googleapis.com/bigquery/v2/projects/billing-project/queries');
 expect(options).toMatchObject({method:'POST',redirect:'error',headers:{authorization:`Bearer ${token}`},signal:expect.any(AbortSignal)});
 const body=JSON.parse(String(options?.body));
 expect(body).toMatchObject({maximumBytesBilled:'1073741824',maxResults:32,timeoutMs:8000,jobTimeoutMs:'10000',location:'US',useLegacySql:false,parameterMode:'NAMED'});
 expect(body.queryParameters).toEqual([['startDate',result.startDate],['endDate',result.endDate]].map(([name,value])=>({name,parameterType:{type:'DATE'},parameterValue:{value}})));
 expect(body.query).toContain('FROM `billing-project.export.gemini_view`');
 expect(body.query).toContain('FROM UNNEST(credits)');
 expect(body.query).toContain('gross_cost + applied_credits');
 expect(body.query).not.toContain(result.startDate);
});

it('fails closed on incomplete, paginated, truncated, oversized and rejected responses',async()=>{
 const f=fixture();
 try{
  await f.save(config);
  const cases:[Response,string][]=[
   [Response.json({jobComplete:false}),'billing_incomplete'],
   [Response.json({...goodResult,pageToken:'more'}),'billing_incomplete'],
   [Response.json({...goodResult,totalRows:'2'}),'billing_incomplete'],
   [Response.json({...goodResult,totalRows:'33'}),'billing_limit_exceeded'],
   [new Response('x'.repeat(65*1024)),'billing_limit_exceeded'],
   [new Response(token,{status:403}),'billing_upstream_rejected'],
   [Response.json({...goodResult,errors:[{message:token}]}),'billing_invalid_response'],
  ];
  for(const [upstream,code] of cases){
   f.fetch.mockResolvedValueOnce(upstream);
   const response=await f.run({days:1});
   expect(response.json().error.code).toBe(code);
   expect(response.json()).not.toHaveProperty('rows');
   expect(response.body).not.toContain(token);
  }
  expect(f.fetch).toHaveBeenCalledTimes(cases.length);
 }finally{await f.app.close();}
});

it('aborts at the bounded deadline without retrying or leaking fetch errors',async()=>{
 const controller=new AbortController();
 const timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValueOnce(controller.signal);
 const fetch=vi.fn<typeof globalThis.fetch>(async(_url,options)=>{
  expect(options?.signal).toBe(controller.signal);
  controller.abort();
  throw new Error(token);
 });
 try{
  await expect(readGeminiBilling(target,1,token,fetch)).rejects.toMatchObject({code:'billing_timeout',status:504});
  expect(timeout).toHaveBeenCalledExactlyOnceWith(10000);
  expect(fetch).toHaveBeenCalledTimes(1);
 }finally{timeout.mockRestore();}
});
