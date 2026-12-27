import Fastify,{type FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import type {ApiRouterStatus,ApiTokenView} from '@agent-os/contracts/api-tokens';
import {ApiTokenService,registerApiTokenRoutes} from '../../apps/control/src/api-tokens.ts';
import {registerOpenAiCompatRoutes} from '../../apps/control/src/openai-compat-routes.ts';
import {routeId,type RouterModelSource} from '../../apps/control/src/llm-router.ts';
import {StopScanner,fromAnthropic,toModelRequest} from '../../apps/control/src/llm-wire.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';

/*
 * The LLM router (llm-router.ts) and the Anthropic / OpenAI wire formats (llm-wire.ts, openai-compat-routes.ts).
 *  1. Through the real ModelConnectionService and provider worker to fake Anthropic and OpenAI HTTP servers (no real provider):
 *     Anthropic messages (plain, streamed, tools round trip), OpenAI tools, Claude format → OpenAI connection, 429 failover with
 *     cooling, subscription refusal, error shapes, x-api-key.
 *  2. In process, with a scripted model source: the weighted distribution, mid-stream failures, token limits and counters.
 */

const memoryStore=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};
const frames=(text:string)=>text.split('\n\n').filter(Boolean).map(frame=>{
 const event=/^event: (.+)$/m.exec(frame)?.[1],data=/^data: (.+)$/m.exec(frame)?.[1];
 return {event,data:(data===undefined||data==='[DONE]'?data:JSON.parse(data)) as Record<string,unknown>|undefined};
}).filter(frame=>frame.data!==undefined);
/** Event names with runs of content_block_delta folded into one "content_block_delta+". */
const shape=(events:{event?:string|undefined}[])=>events.map(item=>item.event==='content_block_delta'?'content_block_delta+':String(item.event)).filter((name,index,all)=>!(name==='content_block_delta+'&&all[index-1]===name));
const AnthropicError=z.object({type:z.literal('error'),error:z.object({type:z.string(),message:z.string().min(1)}).strict()}).strict();
const OpenAiError=z.object({error:z.object({message:z.string().min(1),type:z.string(),param:z.string().nullable(),code:z.string().nullable()}).strict()}).strict();
const AnthropicMessage=z.object({
 id:z.string().startsWith('msg_'),type:z.literal('message'),role:z.literal('assistant'),model:z.string(),
 content:z.array(z.union([z.object({type:z.literal('text'),text:z.string()}).strict(),z.object({type:z.literal('tool_use'),id:z.string(),name:z.string(),input:z.record(z.string(),z.unknown())}).strict()])),
 stop_reason:z.enum(['end_turn','max_tokens','stop_sequence','tool_use']),stop_sequence:z.string().nullable(),
 usage:z.object({input_tokens:z.number().int(),output_tokens:z.number().int()}).loose(),
}).strict();

// ---- 1. fake providers behind the real worker ----
const cleanup:(()=>Promise<void>)[]=[];
const keyA='sk-ant-api03-fixture-a',keyLimited='sk-ant-api03-fixture-limited',openAiKey='sk-proj-fixture-openai';
const anthropicSeen:{key:string;body:Record<string,unknown>}[]=[],openAiSeen:{path:string;body:Record<string,unknown>}[]=[];
const write=(response:ServerResponse,type:string,data:unknown)=>response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
async function listen(handler:(request:IncomingMessage,response:ServerResponse,body:Record<string,unknown>)=>void){
 const server=createServer(async(request,response)=>{let text='';for await(const chunk of request)text+=chunk;handler(request,response,text?JSON.parse(text) as Record<string,unknown>:{});});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 cleanup.push(async()=>{server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;});
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return `http://127.0.0.1:${address.port}`;
}
type Block={type:string;text?:string;content?:unknown;tool_use_id?:string};
const lastUserText=(messages:{role:string;content:string|Block[]}[])=>{
 const last=messages.at(-1)!;
 return typeof last.content==='string'?last.content:last.content.map(part=>part.type==='text'?part.text??'':part.type==='tool_result'?'[result '+(typeof part.content==='string'?part.content:JSON.stringify(part.content))+']':'').join('');
};
async function fakeAnthropic(){
 return listen((request,response,body)=>{
  if(!request.url?.startsWith('/v1/messages')){response.statusCode=404;response.end('{}');return;}
  const key=String(request.headers['x-api-key']??'');anthropicSeen.push({key,body});
  if(key===keyLimited){response.writeHead(429,{'content-type':'application/json','retry-after':'30'});response.end(JSON.stringify({type:'error',error:{type:'rate_limit_error',message:'Number of requests has exceeded your rate limit'}}));return;}
  const said=lastUserText(body.messages as {role:string;content:string|Block[]}[]);
  response.setHeader('content-type','text/event-stream');
  write(response,'message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:12,output_tokens:0}}});
  if(said.includes('use tool')&&Array.isArray(body.tools)){
   write(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_fixture1',name:'get_weather',input:{}}});
   for(const piece of ['{"city":','"Seoul"}'])write(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:piece}});
   write(response,'content_block_stop',{type:'content_block_stop',index:0});
   write(response,'message_delta',{type:'message_delta',delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:9}});
   write(response,'message_stop',{type:'message_stop'});response.end();return;
  }
  write(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
  for(const piece of ['raw ','answer: ',said])write(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:piece}});
  if(said.includes('break midway')){setTimeout(()=>response.socket?.end(),300);return;}
  write(response,'content_block_stop',{type:'content_block_stop',index:0});
  write(response,'message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});
  write(response,'message_stop',{type:'message_stop'});response.end();
 });
}
async function fakeOpenAi(){
 return listen((request,response,body)=>{
  openAiSeen.push({path:request.url??'',body});
  if(!request.url?.endsWith('/chat/completions')){response.statusCode=404;response.end('{"error":{"message":"not here"}}');return;}
  const messages=body.messages as {role:string;content:unknown}[],last=messages.at(-1)!;
  const said=typeof last.content==='string'?last.content:Array.isArray(last.content)?(last.content as {text?:string}[]).map(part=>part.text??'').join(''):'';
  response.setHeader('content-type','text/event-stream');
  const chunk=(choices:unknown[],usage?:unknown)=>response.write('data: '+JSON.stringify({id:'chatcmpl-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices,...usage?{usage}:{}})+'\n\n');
  if(said.includes('use tool')&&Array.isArray(body.tools)){
   chunk([{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'call_fixture1',type:'function',function:{name:'get_weather',arguments:''}}]},finish_reason:null}]);
   chunk([{index:0,delta:{tool_calls:[{index:0,function:{arguments:'{"city":"Busan"}'}}]},finish_reason:null}]);
   chunk([{index:0,delta:{},finish_reason:'tool_calls'}]);
  }else{
   chunk([{index:0,delta:{role:'assistant',content:'openai says: '},finish_reason:null}]);
   chunk([{index:0,delta:{content:last.role==='tool'?'tool said '+said:said},finish_reason:null}]);
   chunk([{index:0,delta:{},finish_reason:'stop'}]);
  }
  chunk([],{prompt_tokens:7,completion_tokens:3,total_tokens:10});
  response.write('data: [DONE]\n\n');response.end();
 });
}
const connA=randomUUID(),connLimited=randomUUID(),connSubscription=randomUUID(),connOpenAi=randomUUID();
async function providerRoot(anthropic:string,openai:string){
 const root=await mkdtemp(join(tmpdir(),'agent-os-llm-router-'));
 cleanup.push(async()=>{await rm(root,{recursive:true,force:true});});
 const preload=join(root,'preload.mjs');
 await writeFile(preload,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};\n`);
 const providers=join(root,'providers');
 const claude=(id:string)=>({id,name:id,provider:'anthropic',api:'anthropic-messages',baseUrl:anthropic,reasoning:false,input:['text','image'],contextWindow:200000,maxTokens:8192,cost:{input:3,output:15,cacheRead:0.3,cacheWrite:3.75}});
 const write=async(id:string,providerId:string,origin:string,record:Record<string,unknown>)=>{await mkdir(join(providers,id),{recursive:true,mode:0o700});await writeFile(join(providers,id,'connection.json'),JSON.stringify({id,status:'configured',verification:'unverified',createdAt:new Date().toISOString(),providerId,environment:{NODE_OPTIONS:`--import ${preload}`},config:{models:{providers:{[providerId]:{baseUrl:origin,models:((record.models as Record<string,unknown>[]|undefined)??[]).map(({provider:_provider,baseUrl:_baseUrl,...row})=>row)}}}},privateOrigins:[origin],...record}),{mode:0o600});};
 const apiKey=(id:string,label:string,key:string,models:unknown[])=>write(id,'anthropic',anthropic,{label,methodId:'import-api_key',profiles:[{profileId:'anthropic:'+id.slice(0,8),credential:{type:'api_key',provider:'anthropic',key}}],routeIdentity:{providerId:'anthropic',methodId:'import-api_key',baseUrl:anthropic},models});
 await apiKey(connA,'Anthropic A',keyA,[claude('claude-opus-5-5'),claude('claude-pool-1'),claude('claude-sonnet-5')]);
 await apiKey(connLimited,'Anthropic limited',keyLimited,[claude('claude-pool-1')]);
 await write(connSubscription,'anthropic',anthropic,{label:'Claude Max',methodId:'import-oauth',account:{state:'ok',checkedAt:new Date().toISOString()},
  profiles:[{profileId:'anthropic:max',credential:{type:'oauth',provider:'anthropic',access:'sk-ant-oat01-fixture',refresh:'sk-ant-ort01-fixture',expires:Date.now()+3600_000}}],
  routeIdentity:{providerId:'anthropic',methodId:'import-oauth',baseUrl:anthropic},models:[claude('claude-subscription-only'),claude('claude-pool-1')]});
 await write(connOpenAi,'openai',openai,{label:'OpenAI key',methodId:'import-api_key',profiles:[{profileId:'openai:key',credential:{type:'api_key',provider:'openai',key:openAiKey}}],routeIdentity:{providerId:'openai',methodId:'import-api_key',baseUrl:openai},
  models:[{id:'gpt-5.4-mini',name:'GPT fixture',provider:'openai',api:'openai-completions',baseUrl:openai,reasoning:false,input:['text'],contextWindow:128000,maxTokens:4096,cost:{input:1,output:2,cacheRead:0,cacheWrite:0}}]});
 return providers;
}

describe('LLM router through the real provider worker',()=>{
 let models:ModelConnectionService,app:FastifyInstance,tokens:ApiTokenService,base:string;
 beforeAll(async()=>{models=new ModelConnectionService(await providerRoot(await fakeAnthropic(),await fakeOpenAi()));},60_000);
 afterAll(async()=>{await models.close();for(const step of cleanup.splice(0).reverse())await step();},60_000);
 beforeEach(async()=>{
  tokens=new ApiTokenService({store:memoryStore()});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});throw error;});
  const owner=async()=>({id:'owner',kind:'owner'}) as never;
  registerApiTokenRoutes(app,{tokens,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  registerOpenAiCompatRoutes(app,{tokens,models});
  base=await app.listen({host:'127.0.0.1',port:0});
 });
 afterEach(async()=>{await app.close();await tokens.settled();});
 const issue=async(extra:Record<string,unknown>={})=>(await tokens.create({name:'router',scope:'models',expiresInDays:null,...extra})).token;
 const call=async(path:string,body:unknown,headers:Record<string,string>)=>{
  const response=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...body===undefined?{}:{'content-type':'application/json'},...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const text=await response.text();
  return {status:response.status,headers:response.headers,text,json:(()=>{try{return JSON.parse(text) as Record<string,unknown>;}catch{return {};}})()};
 };
 const claude=(token:string,body:unknown)=>call('/v1/messages',body,{'x-api-key':token,'anthropic-version':'2023-06-01'});
 const openai=(token:string,body:unknown)=>call('/v1/chat/completions',body,{authorization:'Bearer '+token});

 it('answers Anthropic messages, plain and streamed, with x-api-key; lists models in Anthropic shape without subscriptions',async()=>{
  const token=await issue();
  const plain=await claude(token,{model:'claude-opus-5-5',max_tokens:64,system:[{type:'text',text:'짧게'}],messages:[{role:'user',content:'안녕'}],metadata:{user_id:'u1'},top_p:0.9});
  expect(plain.status,plain.text).toBe(200);
  expect(AnthropicMessage.parse(plain.json)).toMatchObject({model:'claude-opus-5-5',content:[{type:'text',text:'raw answer: 안녕'}],stop_reason:'end_turn',usage:{input_tokens:12,output_tokens:5}});
  expect(plain.headers.get('x-agentos-route')).toBe(routeId(connA));
  expect(plain.text).not.toContain(keyA);
  const sent=anthropicSeen.at(-1)!;
  expect(sent.key).toBe(keyA);expect(JSON.stringify(sent.body.system)).toContain('짧게');expect(sent.body.max_tokens).toBe(64);

  const streamed=await claude(token,{model:'claude-opus-5-5',max_tokens:64,stream:true,messages:[{role:'user',content:[{type:'text',text:'스트림'}]}]});
  expect(streamed.status).toBe(200);
  expect(streamed.headers.get('content-type')).toContain('text/event-stream');
  const events=frames(streamed.text);
  expect(shape(events)).toEqual(['message_start','ping','content_block_start','content_block_delta+','content_block_stop','message_delta','message_stop']);
  for(const item of events)expect(item.data!.type).toBe(item.event);
  expect(events.filter(item=>item.event==='content_block_delta').map(item=>(item.data!.delta as {text:string}).text).join('')).toBe('raw answer: 스트림');
  expect(events.at(-2)!.data).toMatchObject({delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});

  // Bearer works too, and the list speaks Anthropic when asked like Anthropic; subscription models are never in it.
  expect((await call('/v1/messages',{model:'claude-opus-5-5',max_tokens:8,messages:[{role:'user',content:'bearer'}]},{authorization:'Bearer '+token})).status).toBe(200);
  const list=await call('/v1/models',undefined,{'x-api-key':token,'anthropic-version':'2023-06-01'});
  expect(list.status).toBe(200);
  const ids=(list.json.data as {type:string;id:string}[]).map(item=>item.id);
  expect((list.json.data as {type:string}[]).every(item=>item.type==='model')).toBe(true);
  expect(ids).toEqual(expect.arrayContaining(['claude-opus-5-5','claude-pool-1','gpt-5.4-mini',connA+'/claude-opus-5-5','claude-sonnet','auto']));
  expect(ids.some(id=>id.includes('subscription')||id.startsWith(connSubscription))).toBe(false);
  const openList=await call('/v1/models',undefined,{authorization:'Bearer '+token});
  expect(openList.json.object).toBe('list');
 },90_000);

 it('refuses in Anthropic error shape: bad key, unknown model, subscription model, unsupported tool choice',async()=>{
  const token=await issue();
  const bad=await claude('aos_api_'+'A'.repeat(12)+'_'+'B'.repeat(43),{model:'claude-opus-5-5',max_tokens:8,messages:[{role:'user',content:'x'}]});
  expect(bad.status).toBe(401);expect(AnthropicError.parse(bad.json).error.type).toBe('authentication_error');
  const missing=await claude(token,{model:'claude-nothing',max_tokens:8,messages:[{role:'user',content:'x'}]});
  expect(missing.status).toBe(404);expect(AnthropicError.parse(missing.json).error.type).toBe('not_found_error');
  const subscription=await claude(token,{model:'claude-subscription-only',max_tokens:8,messages:[{role:'user',content:'x'}]});
  expect(subscription.status).toBe(403);expect(AnthropicError.parse(subscription.json).error).toMatchObject({type:'permission_error'});
  expect(AnthropicError.parse(subscription.json).error.message).toContain('구독');
  const pinned=await claude(token,{model:connSubscription+'/claude-pool-1',max_tokens:8,messages:[{role:'user',content:'x'}]});
  expect(pinned.status).toBe(403);
  expect(anthropicSeen.some(item=>item.key.startsWith('sk-ant-oat'))).toBe(false);
  const forced=await claude(token,{model:'claude-opus-5-5',max_tokens:8,tools:[{name:'f',input_schema:{type:'object'}}],tool_choice:{type:'any'},messages:[{role:'user',content:'x'}]});
  expect(forced.status).toBe(400);expect(AnthropicError.parse(forced.json).error.type).toBe('invalid_request_error');
  const noMax=await claude(token,{model:'claude-opus-5-5',messages:[{role:'user',content:'x'}]});
  expect(noMax.status).toBe(400);
  // The OpenAI route keeps OpenAI's shape.
  expect(OpenAiError.parse((await openai(token,{model:'claude-nothing',messages:[{role:'user',content:'x'}]})).json).error.code).toBe('model_not_found');
 },60_000);

 it('round-trips tools in Anthropic format (tool_use, input_json_delta, tool_result)',async()=>{
  const token=await issue();
  const tools=[{name:'get_weather',description:'Weather of a city',input_schema:{type:'object',properties:{city:{type:'string'}},required:['city']}}];
  const first=await claude(token,{model:'claude-opus-5-5',max_tokens:64,tools,messages:[{role:'user',content:'use tool please'}]});
  expect(first.status,first.text).toBe(200);
  const message=AnthropicMessage.parse(first.json);
  expect(message).toMatchObject({stop_reason:'tool_use',content:[{type:'tool_use',id:'toolu_fixture1',name:'get_weather',input:{city:'Seoul'}}]});
  expect(anthropicSeen.at(-1)!.body.tools).toEqual([expect.objectContaining({name:'get_weather',input_schema:expect.objectContaining({required:['city']})})]);
  const streamed=frames((await claude(token,{model:'claude-opus-5-5',max_tokens:64,stream:true,tools,messages:[{role:'user',content:'use tool please'}]})).text);
  expect(shape(streamed)).toEqual(['message_start','ping','content_block_start','content_block_delta+','content_block_stop','message_delta','message_stop']);
  expect(streamed[2]!.data).toMatchObject({index:0,content_block:{type:'tool_use',id:'toolu_fixture1',name:'get_weather',input:{}}});
  const deltas=streamed.filter(item=>item.event==='content_block_delta').map(item=>item.data!.delta as {type:string;partial_json:string});
  expect(deltas.every(delta=>delta.type==='input_json_delta')).toBe(true);
  expect(JSON.parse(deltas.map(delta=>delta.partial_json).join(''))).toEqual({city:'Seoul'});
  expect(streamed.at(-2)!.data).toMatchObject({delta:{stop_reason:'tool_use'}});
  const second=await claude(token,{model:'claude-opus-5-5',max_tokens:64,tools,messages:[
   {role:'user',content:'use tool please'},
   {role:'assistant',content:message.content},
   {role:'user',content:[{type:'tool_result',tool_use_id:'toolu_fixture1',content:'맑음 21도'}]},
  ]});
  expect(second.status,second.text).toBe(200);
  expect(AnthropicMessage.parse(second.json).content).toEqual([{type:'text',text:'raw answer: [result 맑음 21도]'}]);
  const upstream=anthropicSeen.at(-1)!.body.messages as {role:string;content:Block[]}[];
  expect(upstream.at(-2)!.content).toEqual([expect.objectContaining({type:'tool_use',id:'toolu_fixture1',name:'get_weather',input:{city:'Seoul'}})]);
  expect(upstream.at(-1)!.content[0]).toMatchObject({type:'tool_result',tool_use_id:'toolu_fixture1'});
  // A tool_result that answers no tool_use is refused before any provider request.
  const orphan=await claude(token,{model:'claude-opus-5-5',max_tokens:8,messages:[{role:'user',content:[{type:'tool_result',tool_use_id:'nope',content:'x'}]}]});
  expect(orphan.status).toBe(400);
 },90_000);

 it('serves OpenAI tools (stream and not) and converts a Claude-format request to an OpenAI connection',async()=>{
  const token=await issue();

  const tools=[{type:'function',function:{name:'get_weather',description:'Weather',parameters:{type:'object',properties:{city:{type:'string'}}}}}];
  const plain=await openai(token,{model:'gpt-5.4-mini',tools,messages:[{role:'user',content:'use tool now'}]});
  expect(plain.status,plain.text).toBe(200);
  expect(plain.json).toMatchObject({object:'chat.completion',choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call_fixture1',type:'function',function:{name:'get_weather',arguments:'{"city":"Busan"}'}}]}}],usage:{prompt_tokens:7,completion_tokens:3}});
  expect(openAiSeen.at(-1)!.path).toMatch(/\/chat\/completions$/);
  const streamed=frames((await openai(token,{model:'gpt-5.4-mini',stream:true,stream_options:{include_usage:true},tools,messages:[{role:'user',content:'use tool now'}]})).text);
  expect(streamed.at(-1)!.data).toBe('[DONE]');
  const chunks=streamed.slice(0,-1).map(item=>item.data as {choices:{delta:{tool_calls?:{index:number;id?:string;function:{name?:string;arguments:string}}[]};finish_reason:string|null}[];usage?:unknown});
  const calls=chunks.flatMap(item=>item.choices.flatMap(choice=>choice.delta.tool_calls??[]));
  expect(calls[0]).toMatchObject({index:0,id:'call_fixture1',function:{name:'get_weather'}});
  expect(calls.map(item=>item.function.arguments).join('')).toBe('{"city":"Busan"}');
  expect(chunks.flatMap(item=>item.choices.map(choice=>choice.finish_reason)).filter(Boolean)).toEqual(['tool_calls']);
  expect(chunks.at(-1)).toMatchObject({choices:[],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}});
  // The tool's answer goes back as role "tool".
  const back=await openai(token,{model:'gpt-5.4-mini',tools,messages:[{role:'user',content:'use tool now'},{role:'assistant',content:null,tool_calls:[{id:'call_fixture1',type:'function',function:{name:'get_weather',arguments:'{"city":"Busan"}'}}]},{role:'tool',tool_call_id:'call_fixture1',content:'흐림'}]});
  expect(back.status,back.text).toBe(200);
  expect((back.json.choices as {message:{content:string}}[])[0]!.message.content).toBe('openai says: tool said 흐림');
  const sent=openAiSeen.at(-1)!.body.messages as {role:string;tool_call_id?:string}[];
  expect(sent.at(-1)).toMatchObject({role:'tool',tool_call_id:'call_fixture1'});

  // Claude format in, OpenAI connection out, Anthropic shape back.
  const converted=await claude(token,{model:'gpt-5.4-mini',max_tokens:100,system:'너는 번역가',messages:[{role:'user',content:'변환'}]});
  expect(converted.status,converted.text).toBe(200);
  expect(AnthropicMessage.parse(converted.json)).toMatchObject({content:[{type:'text',text:'openai says: 변환'}],stop_reason:'end_turn',usage:{output_tokens:3}});
  const upstream=openAiSeen.at(-1)!.body;
  expect(upstream.model).toBe('gpt-5.4-mini');
  expect(JSON.stringify(upstream.messages)).toContain('너는 번역가');
  expect(converted.headers.get('x-agentos-route')).toBe(routeId(connOpenAi));
  const convertedTools=frames((await claude(token,{model:'gpt-5.4-mini',max_tokens:100,stream:true,tools:[{name:'get_weather',input_schema:{type:'object'}}],messages:[{role:'user',content:'use tool now'}]})).text);
  expect(convertedTools.find(item=>item.event==='content_block_start')!.data).toMatchObject({content_block:{type:'tool_use',id:'call_fixture1',name:'get_weather'}});
  expect(convertedTools.find(item=>item.event==='message_delta')!.data).toMatchObject({delta:{stop_reason:'tool_use'}});
 },120_000);

 it('fails over a 429 before the first byte, cools the limited connection, and never switches mid-stream',async()=>{
  const token=await issue();
  // The limited connection weighs 10, the good one 1: the first pick is the limited one.
  expect((await tokens.saveRouterSettings({weights:{[connLimited]:10,[connA]:1}})).weights).toEqual({[connLimited]:10,[connA]:1});
  const before=anthropicSeen.filter(item=>item.key===keyLimited).length;
  const first=await claude(token,{model:'claude-pool-1',max_tokens:16,messages:[{role:'user',content:'pool'}]});
  expect(first.status,first.text).toBe(200);
  expect(first.headers.get('x-agentos-route')).toBe(routeId(connA));
  expect(first.headers.get('x-agentos-failovers')).toBe('1');
  expect(anthropicSeen.filter(item=>item.key===keyLimited).length).toBe(before+1);
  // Cooling: the next requests go straight to the good connection.
  for(let index=0;index<3;index++){const next=await openai(token,{model:'claude-pool-1',messages:[{role:'user',content:'again'}]});expect(next.status).toBe(200);expect(next.headers.get('x-agentos-failovers')).toBeNull();}
  expect(anthropicSeen.filter(item=>item.key===keyLimited).length).toBe(before+1);
  const status=await tokens.routerStatus() as ApiRouterStatus;
  expect(status.connections.find(item=>item.connectionId===connLimited)).toMatchObject({blocked:'cooling',route:routeId(connLimited),manual:10,manualFrom:'router'});
  expect(status.connections.some(item=>item.connectionId===connSubscription)).toBe(false);
  expect(status.excluded.subscription).toBe(1);
  expect(status.models.find(item=>item.model==='claude-pool-1')!.candidates.map(item=>item.route).sort()).toEqual([routeId(connA),routeId(connLimited)].sort());

  // A connection cut after the provider started answering: through the real worker no partial event reaches the host before
  // the error (the in-process suite below covers a failure after output started). Only connection A offers the model, so the
  // caller gets one 502-class error in Anthropic shape, from one upstream request, and no message_stop.
  // (The limited key's rest is for claude-pool-1 only, so it may be asked for Opus first: only the good key's requests count here.)
  const good=()=>anthropicSeen.filter(item=>item.key===keyA).length,count=good();
  const broken=await claude(token,{model:'claude-opus-5-5',max_tokens:16,stream:true,messages:[{role:'user',content:'break midway'}]});
  expect(broken.status).toBe(502);
  expect(AnthropicError.parse(broken.json).error.type).toBe('api_error');
  expect(broken.text).not.toContain('message_stop');
  expect(good()).toBe(count+1);
 },120_000);
});

// ---- 2. in process: a scripted model source ----
type Spec=z.infer<typeof ModelSpec>;
const spec=(id:string,provider='anthropic'):Spec=>({id,name:id,api:provider==='openai'?'openai-completions':'anthropic-messages',provider,contextWindow:200000,maxTokens:8192,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}});
interface Script {text?:string;fail?:'before'|'after';code?:string;message?:string}
function scripted(connections:{id:string;label:string;provider?:string;methodId?:string;plan?:unknown;models:Spec[]}[],decide:(connectionId:string,request:ModelStreamRequest)=>Script){
 const calls:{connectionId:string;request:ModelStreamRequest}[]=[];
 const source:RouterModelSource={
  connections:async()=>({items:connections.map(item=>({id:item.id,providerId:item.provider??'anthropic',label:item.label,methodId:item.methodId??'api-key',status:'configured',...item.plan?{plan:item.plan}:{},models:item.models}))}),
  catalog:async()=>({items:[{id:'anthropic',authMethods:[{id:'api-key',kind:'api_key'},{id:'oauth',kind:'oauth'}]},{id:'openai',authMethods:[{id:'api-key',kind:'api_key'}]}]}),
  async *streamApproved(connectionId,modelId,request){
   parseModelRequest(request,8192);
   calls.push({connectionId,request});
   const script=decide(connectionId,request),usage={input:10,output:4,cacheRead:0,cacheWrite:0,totalTokens:14,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
   const message=(stopReason:string,content:unknown[]=[])=>({role:'assistant',content,api:'anthropic-messages',provider:'anthropic',model:modelId,usage,stopReason,timestamp:Date.now()});
   yield {type:'start',partial:message('stop')} as ModelStreamEvent;
   const error={type:'error',reason:'error',error:{...message('error'),errorMessage:script.message??'rate_limit_error (429): rate limited (retry after 30s)',errorCode:script.code??'rate_limited'}} as ModelStreamEvent;
   if(script.fail==='before'){yield error;return;}
   const text=script.text??'ok from '+connectionId.slice(0,4);
   yield {type:'text_start',contentIndex:0,partial:message('stop',[{type:'text',text:''}])};
   for(const piece of text.match(/.{1,3}/gs)??[])yield {type:'text_delta',contentIndex:0,delta:piece,partial:message('stop',[{type:'text',text}])};
   if(script.fail==='after'){yield error;return;}
   yield {type:'done',reason:'stop',message:message('stop',[{type:'text',text}])};
  },
 };
 return {source,calls};
}

describe('LLM router in process',()=>{
 let app:FastifyInstance,tokens:ApiTokenService,clock:number;
 const ids=[randomUUID(),randomUUID(),randomUUID()],subscription=randomUUID();
 let behaviour:(connectionId:string,request:ModelStreamRequest)=>Script=()=>({});
 const fake=scripted([
  {id:ids[0]!,label:'A',models:[spec('claude-sonnet-5'),spec('claude-haiku-5')]},
  {id:ids[1]!,label:'B',models:[spec('claude-sonnet-5')]},
  {id:ids[2]!,label:'C',provider:'openai',models:[spec('claude-sonnet-5','openai'),spec('gpt-9','openai')]},
  {id:subscription,label:'Max',methodId:'oauth',plan:{name:'Claude Max'},models:[spec('claude-sonnet-5'),spec('claude-opus-9')]},
 ],(connectionId,request)=>behaviour(connectionId,request));
 beforeEach(async()=>{
  clock=Date.now();behaviour=()=>({});fake.calls.length=0;
  tokens=new ApiTokenService({store:memoryStore(),now:()=>clock,flushMs:10});
  app=Fastify();
  const owner=async()=>({id:'owner',kind:'owner'}) as never;
  registerApiTokenRoutes(app,{tokens,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  registerOpenAiCompatRoutes(app,{tokens,models:fake.source,now:()=>clock,limits:{perTokenConcurrent:50,globalConcurrent:50}});
  await app.ready();
 });
 afterEach(async()=>{await app.close();await tokens.settled();});
 const issue=async(extra:Record<string,unknown>={})=>tokens.create({name:'t',scope:'models',expiresInDays:null,rateLimitPerMinute:600,...extra});
 const send=(token:string,body:Record<string,unknown>,path='/v1/chat/completions')=>app.inject({method:'POST',url:path,headers:{authorization:'Bearer '+token,'content-type':'application/json'},payload:JSON.stringify(body)});

 it('spreads requests over every API-key connection by weight (±5%) and never uses the subscription',async()=>{
  const {token}=await issue();
  await tokens.saveRouterSettings({weights:{[ids[0]!]:2,[ids[1]!]:1,[ids[2]!]:1}});
  const counts=new Map<string,number>();
  for(let index=0;index<200;index++){
   const answer=await send(token,{model:'claude-sonnet-5',messages:[{role:'user',content:'n'+index}]});
   expect(answer.statusCode).toBe(200);
   const route=String(answer.headers['x-agentos-route']);counts.set(route,(counts.get(route)??0)+1);
  }
  const share=(id:string)=>(counts.get(routeId(id))??0)/200;
  expect(Math.abs(share(ids[0]!)-0.5)).toBeLessThanOrEqual(0.05);
  expect(Math.abs(share(ids[1]!)-0.25)).toBeLessThanOrEqual(0.05);
  expect(Math.abs(share(ids[2]!)-0.25)).toBeLessThanOrEqual(0.05);
  expect(fake.calls.some(item=>item.connectionId===subscription)).toBe(false);
  // provider/model narrows to that provider; the subscription-only model is refused.
  for(let index=0;index<4;index++)expect((await send(token,{model:'openai/claude-sonnet-5',messages:[{role:'user',content:'x'}]})).headers['x-agentos-route']).toBe(routeId(ids[2]!));
  const refused=await send(token,{model:'claude-opus-9',messages:[{role:'user',content:'x'}]});
  expect(refused.statusCode).toBe(403);expect(refused.json().error.code).toBe('subscription_model_forbidden');
  // Aliases: built-in (newest sonnet of anthropic) and the owner's own.
  expect((await send(token,{model:'claude-haiku',messages:[{role:'user',content:'x'}]})).headers['x-agentos-route']).toBe(routeId(ids[0]!));
  await tokens.saveRouterSettings({aliases:{fast:'openai/gpt-*',auto:'gpt-9'}});
  expect((await send(token,{model:'fast',messages:[{role:'user',content:'x'}]})).json().model).toBe('fast');
  expect(fake.calls.at(-1)!.connectionId).toBe(ids[2]);
  expect((await send(token,{model:'auto',messages:[{role:'user',content:'x'}]})).statusCode).toBe(200);
  expect(fake.calls.at(-1)!.connectionId).toBe(ids[2]);
 },60_000);

 it('fails over a 429 / 5xx before the first byte (at most 3 times) and cools on 429; a bad request is returned at once',async()=>{
  const {token}=await issue();
  behaviour=connectionId=>connectionId===ids[0]?{fail:'before'}:{};
  const first=await send(token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]});
  expect(first.statusCode).toBe(200);
  const status=await tokens.routerStatus();
  const coolingA=status.connections.find(item=>item.connectionId===ids[0]);
  if(fake.calls[0]!.connectionId===ids[0]){expect(first.headers['x-agentos-failovers']).toBe('1');expect(coolingA?.blocked).toBe('cooling');expect(coolingA!.recoverAt).toBeGreaterThan(clock+25_000);}
  // Every candidate failing with 5xx: 3 candidates, so 3 attempts, then a 502 (OpenAI shape) / api_error (Anthropic shape).
  behaviour=()=>({fail:'before',code:'provider_unavailable',message:'api_error (500): server error'});
  fake.calls.length=0;
  const down=await send(token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]});
  expect(down.statusCode).toBe(502);expect(down.json().error.code).toBe('upstream_error');
  expect(new Set(fake.calls.map(item=>item.connectionId)).size).toBe(fake.calls.length);
  expect(fake.calls.length).toBeLessThanOrEqual(4);
  const downAnthropic=await send(token,{model:'claude-sonnet-5',max_tokens:10,messages:[{role:'user',content:'x'}]},'/v1/messages');
  expect(downAnthropic.json()).toMatchObject({type:'error',error:{type:'api_error'}});
  behaviour=()=>({fail:'before',code:'invalid_request',message:'invalid_request_error (400): bad request'});
  fake.calls.length=0;
  const invalid=await send(token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]});
  expect(invalid.statusCode).toBe(400);expect(fake.calls).toHaveLength(1);
  // Mid-stream: one connection only, the stream ends with an error.
  behaviour=()=>({fail:'after',code:'rate_limited'});
  fake.calls.length=0;
  const mid=await send(token,{model:'claude-sonnet-5',stream:true,messages:[{role:'user',content:'x'}]});
  expect(mid.statusCode).toBe(200);expect(fake.calls).toHaveLength(1);
  expect(mid.body).toContain('"error"');expect(mid.body).not.toContain('[DONE]');
 },60_000);

 it('applies allowed models, daily token limits and stop sequences, and counts usage per token and provider',async()=>{
  const limited=await issue({allowedModels:['claude-*'],dailyTokenLimit:30});
  expect(limited.item).toMatchObject({allowedModels:['claude-*'],dailyTokenLimit:30});
  const refused=await send(limited.token,{model:'gpt-9',messages:[{role:'user',content:'x'}]});
  expect(refused.statusCode).toBe(403);expect(refused.json().error.code).toBe('model_not_allowed');
  const list=await app.inject({method:'GET',url:'/v1/models',headers:{authorization:'Bearer '+limited.token}});
  expect((list.json().data as {id:string}[]).map(item=>item.id)).not.toContain('gpt-9');
  for(let index=0;index<2;index++)expect((await send(limited.token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]})).statusCode).toBe(200);
  // 2 × 14 tokens = 28 < 30, one more fits, then the day is over.
  expect((await send(limited.token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]})).statusCode).toBe(200);
  const over=await send(limited.token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]});
  expect(over.statusCode).toBe(429);expect(over.json().error.code).toBe('daily_token_limit_exceeded');
  expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
  clock+=86_400_000;
  expect((await send(limited.token,{model:'claude-sonnet-5',messages:[{role:'user',content:'x'}]})).statusCode).toBe(200);
  await tokens.settled();
  const view=(await tokens.list()).items.find(item=>item.id===limited.item.id) as ApiTokenView;
  expect(view.counters).toMatchObject({requests:4,input:40,output:16,today:{requests:1,tokens:14}});
  expect(Object.keys(view.counters!.providers).length).toBeGreaterThan(0);
  // The owner changes the limits; the change is kept in the store file and an old file without router fields still reads.
  const changed=await app.inject({method:'PATCH',url:'/api/api-tokens/'+limited.item.id,payload:{allowedModels:null,dailyTokenLimit:null,rateLimitPerMinute:5}});
  expect(changed.statusCode,changed.body).toBe(200);
  expect(changed.json().item).toMatchObject({allowedModels:null,dailyTokenLimit:null,rateLimitPerMinute:5});
  expect((await send(limited.token,{model:'gpt-9',messages:[{role:'user',content:'x'}]})).statusCode).toBe(200);

  // Stop sequences are cut here (the host stream options have none) and reported as such.
  const {token}=await issue();
  behaviour=()=>({text:'alpha STOP beta'});
  const cut=await send(token,{model:'claude-sonnet-5',max_tokens:20,stop_sequences:['STOP'],messages:[{role:'user',content:'x'}]},'/v1/messages');
  expect(cut.json()).toMatchObject({content:[{type:'text',text:'alpha '}],stop_reason:'stop_sequence',stop_sequence:'STOP'});
  const openCut=await send(token,{model:'claude-sonnet-5',stop:['bet'],messages:[{role:'user',content:'x'}]});
  expect(openCut.json().choices[0].message.content).toBe('alpha STOP ');
  const count=await send(token,{model:'claude-sonnet-5',messages:[{role:'user',content:'hello world '.repeat(50)}],tools:[{name:'f',input_schema:{type:'object'}}]},'/v1/messages/count_tokens');
  expect(count.statusCode).toBe(200);expect(count.json().input_tokens).toBeGreaterThan(100);
 },60_000);

 it('reads an api-tokens file written before the router, and the wire helpers behave',async()=>{
  const store=memoryStore();
  store.files.set('api-tokens.json',JSON.stringify({version:1,exposure:{allowTailnet:true,allowExternal:false},tokens:[{id:'Ab3dEf6hIj9k',name:'old',scope:'models',salt:'0123456789abcdef',hash:'0'.repeat(64),createdAt:new Date().toISOString(),expiresAt:null,revokedAt:null,lastUsedAt:null,lastUsedVia:null,rateLimitPerMinute:60,sessions:[]}]}));
  const old=new ApiTokenService({store});
  expect((await old.list()).items[0]).toMatchObject({id:'Ab3dEf6hIj9k',allowedModels:null,dailyTokenLimit:null});
  expect((await old.routerSettings())).toEqual({aliases:{},weights:{}});
  const scanner=new StopScanner(['</end>']);
  expect([scanner.push('abc</'),scanner.push('en'),scanner.push('d> tail')]).toEqual([{emit:'abc',matched:null},{emit:'',matched:null},{emit:'',matched:'</end>'}]);
  const request=fromAnthropic({model:'m',max_tokens:10,system:'s',messages:[{role:'user',content:'q'},{role:'assistant',content:[{type:'text',text:'t'},{type:'tool_use',id:'toolu_1',name:'f',input:{a:1}}]},{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_1',content:'r'},{type:'text',text:'next'}]}]});
  const wire=toModelRequest(request,spec('gpt-9','openai'),10);
  expect(parseModelRequest(wire,10).context.messages.map(message=>message.role)).toEqual(['user','assistant','toolResult','user']);
 });
});
