import {randomUUID} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {connectionBadge,connectionKindOf} from '@agent-os/contracts/model-connection-guide';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';

/*
 * The connection check (ModelConnectionService.check, POST /api/model-connections/:id/check) through the real provider worker to a
 * fake OpenAI-compatible server: the model listing, then one short real request. A key whose account has no credit lists its models
 * but fails the request with OpenAI's insufficient_quota (HTTP 429), which the check reports at the inference stage with the
 * AgentOS code provider_billing, and the connection list then carries it as its last failure (badge 한도 소진).
 * The key is made up and the server only listens on 127.0.0.1.
 */
const cleanup:(()=>Promise<void>)[]=[];
let mode:'ok'|'quota'='ok';
const seen:{path:string;body:Record<string,unknown>}[]=[];
async function fakeOpenAi(){
 const server=createServer(async(request:IncomingMessage,response:ServerResponse)=>{
  let text='';for await(const chunk of request)text+=chunk;
  const body=text?JSON.parse(text) as Record<string,unknown>:{};
  seen.push({path:request.url??'',body});
  if(request.url?.endsWith('/models')){response.setHeader('content-type','application/json');response.end(JSON.stringify({object:'list',data:[{id:'gpt-fixture-mini',object:'model'},{id:'gpt-fixture',object:'model'}]}));return;}
  // Discovery lists the bundled OpenAI catalog (Responses API models), so the request may come to either endpoint.
  const responses=request.url?.endsWith('/responses');
  if(!request.url?.endsWith('/chat/completions')&&!responses){response.statusCode=404;response.end('{"error":{"message":"not here"}}');return;}
  if(mode==='quota'){response.statusCode=429;response.setHeader('content-type','application/json');response.end(JSON.stringify({error:{message:'You exceeded your current quota, please check your plan and billing details.',type:'insufficient_quota',param:null,code:'insufficient_quota'}}));return;}
  response.setHeader('content-type','text/event-stream');
  if(responses){
   const event=(type:string,data:Record<string,unknown>)=>response.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
   const item={id:'msg_fixture',type:'message',role:'assistant',status:'in_progress',content:[] as unknown[]};
   event('response.created',{sequence_number:0,response:{id:'resp_fixture',object:'response',status:'in_progress',model:body.model,output:[]}});
   event('response.output_item.added',{sequence_number:1,output_index:0,item});
   event('response.content_part.added',{sequence_number:2,item_id:'msg_fixture',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
   event('response.output_text.delta',{sequence_number:3,item_id:'msg_fixture',output_index:0,content_index:0,delta:'OK'});
   event('response.output_text.done',{sequence_number:4,item_id:'msg_fixture',output_index:0,content_index:0,text:'OK'});
   const done={...item,status:'completed',content:[{type:'output_text',text:'OK',annotations:[]}]};
   event('response.output_item.done',{sequence_number:5,output_index:0,item:done});
   event('response.completed',{sequence_number:6,response:{id:'resp_fixture',object:'response',status:'completed',model:body.model,output:[done],usage:{input_tokens:7,output_tokens:1,total_tokens:8,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}});
   response.end();return;
  }
  const chunk=(choices:unknown[],usage?:unknown)=>response.write('data: '+JSON.stringify({id:'chatcmpl-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices,...usage?{usage}:{}})+'\n\n');
  chunk([{index:0,delta:{role:'assistant',content:'OK'},finish_reason:null}]);
  chunk([{index:0,delta:{},finish_reason:'stop'}]);
  chunk([],{prompt_tokens:7,completion_tokens:1,total_tokens:8});
  response.write('data: [DONE]\n\n');response.end();
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 cleanup.push(async()=>{server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;});
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return `http://127.0.0.1:${address.port}`;
}
const connection=randomUUID();
async function providerRoot(origin:string){
 const root=await mkdtemp(join(tmpdir(),'agent-os-connection-check-'));
 cleanup.push(async()=>{await rm(root,{recursive:true,force:true});});
 const preload=join(root,'preload.mjs');
 await writeFile(preload,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};\n`);
 const providers=join(root,'providers');
 const model=(id:string)=>({id,name:id,api:'openai-completions',reasoning:false,input:['text'],contextWindow:128000,maxTokens:4096,cost:{input:id.includes('mini')?1:5,output:2,cacheRead:0,cacheWrite:0}});
 await mkdir(join(providers,connection),{recursive:true,mode:0o700});
 await writeFile(join(providers,connection,'connection.json'),JSON.stringify({id:connection,status:'configured',verification:'unverified',createdAt:new Date().toISOString(),providerId:'openai',label:'테스트 OpenAI 키',methodId:'import-api_key',
  environment:{NODE_OPTIONS:`--import ${preload}`},config:{models:{providers:{openai:{baseUrl:origin,models:[model('gpt-fixture'),model('gpt-fixture-mini')]}}}},privateOrigins:[origin],
  profiles:[{profileId:'openai:key',credential:{type:'api_key',provider:'openai',key:'sk-proj-fixture-not-a-real-key'}}],routeIdentity:{providerId:'openai',methodId:'import-api_key',baseUrl:origin},
  models:[{...model('gpt-fixture'),provider:'openai',baseUrl:origin},{...model('gpt-fixture-mini'),provider:'openai',baseUrl:origin}]}),{mode:0o600});
 return providers;
}

describe('connection check through the real provider worker',()=>{
 let models:ModelConnectionService;
 const authority={assertCurrent:async()=>{}};
 beforeAll(async()=>{models=new ModelConnectionService(await providerRoot(await fakeOpenAi()));},60_000);
 afterAll(async()=>{await models.close();for(const step of cleanup.splice(0).reverse())await step();},60_000);

 it('lists the models, asks one short question, and records the success',async()=>{
  mode='ok';
  const result=await models.check(connection,authority);
  expect(result).toMatchObject({ok:true,stage:'done'});
  // The smallest model of the list (by name: nano before mini before the rest).
  expect(result.model).toMatch(/nano|mini/);
  expect(result.models).toBeGreaterThanOrEqual(1);
  expect(result.ms).toBeGreaterThanOrEqual(0);
  const asked=seen.find(entry=>/\/(chat\/completions|responses)$/.test(entry.path));
  expect(asked?.body.model).toBe(result.model);
  const listed=(await models.connections()).items.find(item=>item.id===connection)! as {activity?:{lastOkAt?:string}};
  expect(listed.activity?.lastOkAt).toBeTruthy();
 },60_000);


 it('a key without credit fails at the request with provider_billing, and the list shows 한도 소진',async()=>{
  mode='quota';
  const result=await models.check(connection,authority);
  expect(result).toMatchObject({ok:false,stage:'inference',code:'provider_billing'});
  expect(result.message).toContain('크레딧·쿼터가 부족합니다');
  expect(result.message).not.toContain('sk-proj-fixture');
  const listed=(await models.connections()).items.find(item=>item.id===connection)! as unknown as {status:string;methodId:string;activity?:{lastOkAt?:string;lastFailure?:{at:string;code:string}}};
  expect(listed.activity?.lastFailure?.code).toBe('provider_billing');
  // Billing is not the connection's setup: it is not set aside, but its badge says 한도 소진.
  expect((listed as {health?:unknown}).health).toBeUndefined();
  expect(connectionBadge(listed,connectionKindOf(listed))).toBe('quota');
 },60_000);

 it('the models-only check skips the request',async()=>{
  mode='quota';
  const before=seen.filter(entry=>/\/(chat\/completions|responses)$/.test(entry.path)).length;
  const result=await models.check(connection,authority,{inference:false});
  expect(result).toMatchObject({ok:true,stage:'models'});
  expect(seen.filter(entry=>/\/(chat\/completions|responses)$/.test(entry.path)).length).toBe(before);
 },60_000);
});
