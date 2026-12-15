import Fastify,{type FastifyInstance} from 'fastify';
import {createHash,randomUUID} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {apiTokenPattern} from '@agent-os/contracts/api-tokens';
import {ApiTokenService,registerApiTokenRoutes} from '../../apps/control/src/api-tokens.ts';
import {agentPrompt,classifyClient,registerOpenAiCompatRoutes} from '../../apps/control/src/openai-compat-routes.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {NativeUsageStats} from '../../apps/control/src/native-stats.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts} from './native-model.ts';

/*
 * The OpenAI-compatible API (apps/control/src/openai-compat-routes.ts) and its scoped tokens (api-tokens.ts) on a real Fastify server
 * and socket, real SQLite and the real native agent driven by the scripted model fixture (native-model.ts). Raw model calls go through
 * the real ModelConnectionService and provider worker (ProviderCatalogRuntime) to a fake Anthropic HTTP server, the same way
 * provider-errors.test.ts drives it: one API-key connection and one subscription (OAuth) connection whose models must never be served.
 */

// ---- the official OpenAI response shapes (openai-node ChatCompletion / ChatCompletionChunk / Model), strict where the SDK relies on it ----
const Usage=z.object({prompt_tokens:z.number().int().nonnegative(),completion_tokens:z.number().int().nonnegative(),total_tokens:z.number().int().nonnegative()}).loose();
const ChatCompletion=z.object({
 id:z.string().startsWith('chatcmpl-'),object:z.literal('chat.completion'),created:z.number().int().positive(),model:z.string(),system_fingerprint:z.string().nullable().optional(),
 choices:z.array(z.object({index:z.number().int(),message:z.object({role:z.literal('assistant'),content:z.string().nullable(),refusal:z.string().nullable().optional()}).loose(),logprobs:z.null(),finish_reason:z.enum(['stop','length','tool_calls','content_filter','function_call'])}).strict()).length(1),
 usage:Usage,
}).strict();
const Chunk=z.object({
 id:z.string().startsWith('chatcmpl-'),object:z.literal('chat.completion.chunk'),created:z.number().int().positive(),model:z.string(),system_fingerprint:z.string().nullable().optional(),
 choices:z.array(z.object({index:z.number().int(),delta:z.object({role:z.literal('assistant').optional(),content:z.string().nullable().optional()}).strict(),logprobs:z.null(),finish_reason:z.enum(['stop','length','tool_calls','content_filter','function_call']).nullable()}).strict()),
 usage:Usage.nullable().optional(),
}).strict();
const ModelList=z.object({object:z.literal('list'),data:z.array(z.object({id:z.string(),object:z.literal('model'),created:z.number().int(),owned_by:z.string()}).strict())}).strict();
const ErrorBody=z.object({error:z.object({message:z.string().min(1),type:z.string(),param:z.string().nullable(),code:z.string().nullable()}).strict()}).strict();

// ---- fake Anthropic API behind the real provider worker ----
const cleanup:(()=>Promise<void>)[]=[];
const apiKey='sk-ant-api03-fixture-not-a-real-key';
const anthropicRequests:{headers:IncomingMessage['headers'];body:Record<string,unknown>}[]=[];
const sseEvent=(response:ServerResponse,type:string,data:unknown)=>response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
async function fakeAnthropic(){
 const server=createServer(async(request,response)=>{
  let text='';for await(const chunk of request)text+=chunk;
  if(!request.url?.startsWith('/v1/messages')){response.statusCode=404;response.end('{}');return;}
  const body=JSON.parse(text) as {model:string;messages:{role:string;content:string|{type:string;text?:string}[]}[]};
  anthropicRequests.push({headers:request.headers,body});
  const last=body.messages.at(-1)!,said=typeof last.content==='string'?last.content:last.content.map(part=>part.text??'').join('');
  response.setHeader('content-type','text/event-stream');
  sseEvent(response,'message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:12,output_tokens:0}}});
  sseEvent(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
  for(const piece of ['raw ','answer: ',said])sseEvent(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:piece}});
  sseEvent(response,'content_block_stop',{type:'content_block_stop',index:0});
  sseEvent(response,'message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}});
  sseEvent(response,'message_stop',{type:'message_stop'});response.end();
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 cleanup.push(async()=>{server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;});
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return `http://127.0.0.1:${address.port}`;
}
const apiConnection=randomUUID(),subscriptionConnection=randomUUID();
async function providerRoot(origin:string){
 const root=await mkdtemp(join(tmpdir(),'agent-os-openai-compat-'));
 cleanup.push(async()=>{await rm(root,{recursive:true,force:true});});
 const preload=join(root,'preload.mjs');
 // The worker may reach only this machine (the fake provider): any other host name fails before a socket opens.
 await writeFile(preload,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};\n`);
 const providers=join(root,'providers');
 const model=(id:string)=>({id,name:id,provider:'anthropic',api:'anthropic-messages',baseUrl:origin,reasoning:false,input:['text','image'],contextWindow:200000,maxTokens:8192,cost:{input:3,output:15,cacheRead:0.3,cacheWrite:3.75}});
 const write=async(id:string,record:Record<string,unknown>)=>{await mkdir(join(providers,id),{recursive:true,mode:0o700});await writeFile(join(providers,id,'connection.json'),JSON.stringify({id,status:'configured',verification:'unverified',createdAt:new Date().toISOString(),providerId:'anthropic',environment:{NODE_OPTIONS:`--import ${preload}`},config:{models:{providers:{anthropic:{baseUrl:origin,models:[]}}}},privateOrigins:[origin],...record}),{mode:0o600});};
 await write(apiConnection,{label:'Anthropic API key',methodId:'import-api_key',profiles:[{profileId:'anthropic:key',credential:{type:'api_key',provider:'anthropic',key:apiKey}}],routeIdentity:{providerId:'anthropic',methodId:'import-api_key',baseUrl:origin},models:[model('claude-opus-5-5')]});
 // A Claude subscription sign-in (OAuth). Its account was already checked, so listing connections asks nothing of the internet.
 await write(subscriptionConnection,{label:'Claude Max',methodId:'import-oauth',account:{state:'ok',checkedAt:new Date().toISOString()},
  profiles:[{profileId:'anthropic:max',credential:{type:'oauth',provider:'anthropic',access:'sk-ant-oat01-fixture',refresh:'sk-ant-ort01-fixture',expires:Date.now()+3600_000}}],
  routeIdentity:{providerId:'anthropic',methodId:'import-oauth',baseUrl:origin},models:[model('claude-subscription-only')]});
 return providers;
}

describe('OpenAI-compatible API and scoped API tokens',()=>{
 let models:ModelConnectionService;
 beforeAll(async()=>{models=new ModelConnectionService(await providerRoot(await fakeAnthropic()));},60_000);
 afterAll(async()=>{await models.close();for(const step of cleanup.splice(0).reverse())await step();},60_000);

 let f:IntegrationFixture,app:FastifyInstance,service:NativeAgentService,tokens:ApiTokenService,base:string,signedIn:boolean,clock:number,gate:Promise<void>|undefined;
 const intermediate='중간 진행: 명령을 실행해 보겠습니다';
 async function start(limits?:{perTokenConcurrent?:number}){
  f=await integrationFixture();signedIn=true;clock=Date.now();gate=undefined;
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  // Every agent run: a turn with commentary and a tool call, then the final answer. Only the final answer may reach the API caller.
  const model=scriptedModel(request=>toolResults(request).length?{text:'최종 답변: '+userTexts(request).at(0)?.slice(0,40)}:{text:intermediate,tools:[{name:'exec',args:{command:'echo api-ok'}}],...gate?{hold:gate}:{}});
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  tokens=new ApiTokenService({store:f.store,now:()=>clock});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
  registerApiTokenRoutes(app,{tokens,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  registerOpenAiCompatRoutes(app,{tokens,agent:service,models,now:()=>clock,...limits?{limits}:{}});
  base=await app.listen({host:'127.0.0.1',port:0});
 }
 beforeEach(async()=>{await start();},60_000);
 afterEach(async()=>{await service.close();await app.close();await tokens.settled();await f.close();},60_000);

 const owner=async(method:string,path:string,body?:unknown)=>{
  const response=await fetch(base+path,{method,headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,json:await response.json() as Record<string,unknown>};
 };
 const issue=async(scope:'agent'|'models'|'both',extra:Record<string,unknown>={})=>{
  const created=await owner('POST','/api/api-tokens',{name:'CI '+scope,scope,expiresInDays:null,...extra});
  expect(created.status).toBe(201);
  return {token:String(created.json.token),id:String((created.json.item as {id:string}).id)};
 };
 const v1=async(token:string|null,method:string,path:string,body?:unknown,headers:Record<string,string>={})=>{
  const response=await fetch(base+path,{method,headers:{...token===null?{}:{authorization:'Bearer '+token},...body===undefined?{}:{'content-type':'application/json'},...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const text=await response.text();
  return {status:response.status,headers:response.headers,text,json:(()=>{try{return JSON.parse(text) as Record<string,unknown>;}catch{return {};}})()};
 };
 const chat=(token:string,body:Record<string,unknown>,headers?:Record<string,string>)=>v1(token,'POST','/v1/chat/completions',body,headers);
 /** SSE data frames of a streamed response, in order. */
 const frames=(text:string)=>text.split('\n\n').filter(frame=>frame.startsWith('data: ')).map(frame=>frame.slice(6));
 const errorOf=(json:Record<string,unknown>)=>ErrorBody.parse(json).error;

 it('refuses a missing, malformed, unknown, revoked or expired token with 401 in OpenAI error format',async()=>{
  const {token,id}=await issue('both');
  expect((await v1(token,'GET','/v1/models')).status).toBe(200);
  const unknown='aos_api_'+'A'.repeat(12)+'_'+'B'.repeat(43);
  for(const [value,code] of [[null,'missing_api_key'],['not-a-token','invalid_api_key'],[unknown,'invalid_api_key'],[token.slice(0,-1)+(token.endsWith('x')?'y':'x'),'invalid_api_key']] as const){
   const answer=await v1(value,'GET','/v1/models');
   expect(answer.status,String(value)).toBe(401);
   expect(errorOf(answer.json)).toMatchObject({type:'authentication_error',code});
   expect(answer.text).not.toContain(token);
  }
  // Basic auth or a cookie is never a substitute.
  expect((await v1(null,'GET','/v1/models',undefined,{authorization:'Basic '+Buffer.from('x:'+token).toString('base64')})).status).toBe(401);
  expect((await owner('DELETE','/api/api-tokens/'+id)).json).toMatchObject({revoked:true,item:{state:'revoked'}});
  const revoked=await chat(token,{model:'agentos',messages:[{role:'user',content:'hi'}]});
  expect(revoked.status).toBe(401);expect(errorOf(revoked.json)).toMatchObject({type:'authentication_error',code:'revoked_api_key'});
  const expiring=await issue('both',{expiresInDays:1});
  expect((await v1(expiring.token,'GET','/v1/models')).status).toBe(200);
  clock+=86_400_000+1;
  const expired=await v1(expiring.token,'GET','/v1/models');
  expect(expired.status).toBe(401);expect(errorOf(expired.json).code).toBe('expired_api_key');
  expect(((await owner('GET','/api/api-tokens')).json.items as {id:string;state:string}[]).find(item=>item.id===expiring.id)?.state).toBe('expired');
 },60_000);

 it('stores only a salted hash: the token is shown once, never listed, never written to the private store',async()=>{
  const {token,id}=await issue('agent');
  expect(token).toMatch(apiTokenPattern);
  const file=await f.store.get('api-tokens.json');
  expect(file).toBeDefined();
  expect(file).not.toContain(token);
  // The secret is the last 43 characters (base64url may itself contain '_', so do not split on it).
  expect(file).not.toContain(token.slice(-43,-23));
  const stored=(JSON.parse(file!) as {tokens:{id:string;salt:string;hash:string}[]}).tokens.find(item=>item.id===id)!;
  expect(stored.hash).toBe(createHash('sha256').update(stored.salt+'\0'+token).digest('hex'));
  const list=await owner('GET','/api/api-tokens');
  expect(JSON.stringify(list.json)).not.toContain(token);
  expect(JSON.stringify(list.json)).not.toMatch(/"(hash|salt)"/);
  expect((list.json.items as {prefix:string}[])[0]!.prefix).toBe('aos_api_'+id);
  signedIn=false;
  for(const [method,path,body] of [['GET','/api/api-tokens'],['POST','/api/api-tokens',{name:'x',scope:'agent',expiresInDays:null}],['DELETE','/api/api-tokens/'+id],['PUT','/api/api-tokens/exposure',{allowTailnet:true,allowExternal:false}]] as const)
   expect((await owner(method,path,body)).status,method+' '+path).toBe(401);
 },60_000);

 it('lists only what the token scope allows, and never a subscription model',async()=>{
  const both=await issue('both'),agent=await issue('agent'),raw=await issue('models');
  const all=ModelList.parse((await v1(both.token,'GET','/v1/models')).json).data.map(item=>item.id);
  expect(all).toEqual(expect.arrayContaining(['agentos','agentos-agent',apiConnection+'/claude-opus-5-5']));
  expect(all.some(id=>id.startsWith(subscriptionConnection))).toBe(false);
  expect(all.some(id=>id.includes('claude-subscription-only'))).toBe(false);
  expect(ModelList.parse((await v1(agent.token,'GET','/v1/models')).json).data.map(item=>item.id)).toEqual(['agentos','agentos-agent']);
  const models=ModelList.parse((await v1(raw.token,'GET','/v1/models')).json).data.map(item=>item.id);
  expect(models).toContain(apiConnection+'/claude-opus-5-5');expect(models).not.toContain('agentos');
 },60_000);

 it('refuses scope violations, subscription models, tools and remote images with clear 4xx errors',async()=>{
  const agent=await issue('agent'),raw=await issue('models'),both=await issue('both');
  const user=[{role:'user',content:'hi'}];
  const scope1=await chat(raw.token,{model:'agentos',messages:user});
  expect(scope1.status).toBe(403);expect(errorOf(scope1.json)).toMatchObject({type:'permission_error',code:'insufficient_scope'});
  const scope2=await chat(agent.token,{model:apiConnection+'/claude-opus-5-5',messages:user});
  expect(scope2.status).toBe(403);expect(errorOf(scope2.json).code).toBe('insufficient_scope');
  for(const model of [subscriptionConnection+'/claude-subscription-only','claude-subscription-only']){
   const refused=await chat(both.token,{model,messages:user});
   expect(refused.status,model).toBe(403);
   expect(errorOf(refused.json)).toMatchObject({type:'permission_error',code:'subscription_model_forbidden',param:'model'});
   expect(errorOf(refused.json).message).toContain('구독');
  }
  expect(anthropicRequests.some(request=>request.body.model==='claude-subscription-only')).toBe(false);
  const missing=await chat(both.token,{model:'gpt-nothing',messages:user});
  expect(missing.status).toBe(404);expect(errorOf(missing.json).code).toBe('model_not_found');
  const tools=await chat(both.token,{model:'agentos',messages:user,tools:[{type:'function',function:{name:'f',parameters:{}}}]});
  expect(tools.status).toBe(400);expect(errorOf(tools.json)).toMatchObject({type:'invalid_request_error',code:'tools_not_supported'});
  // Raw models take tools (llm-router.ts); a tool message must answer an earlier assistant tool call.
  const toolMessage=await chat(both.token,{model:apiConnection+'/claude-opus-5-5',messages:[...user,{role:'tool',tool_call_id:'x',content:'y'}]});
  expect(toolMessage.status).toBe(400);expect(errorOf(toolMessage.json).code).toBe('invalid_tool_message');
  const remote=await chat(both.token,{model:'agentos',messages:[{role:'user',content:[{type:'text',text:'see'},{type:'image_url',image_url:{url:'https://example.com/a.png'}}]}]});
  expect(remote.status).toBe(400);expect(errorOf(remote.json).code).toBe('invalid_image_url');
  const bad=await chat(both.token,{model:'agentos'});
  expect(bad.status).toBe(400);expect(errorOf(bad.json).type).toBe('invalid_request_error');
  // In process: over a socket the server answers 413 while the client is still writing, which fetch reports as a reset.
  const big=await app.inject({method:'POST',url:'/v1/chat/completions',headers:{authorization:'Bearer '+both.token,'content-type':'application/json'},payload:JSON.stringify({model:'agentos',messages:[{role:'user',content:'x'.repeat(13*1024*1024)}]})});
  expect(big.statusCode).toBe(413);expect(errorOf(big.json()).code).toBe('request_too_large');
  expect(await service.listSessions()).toMatchObject({items:[]});
 },60_000);

 it('calls an API-key connection model raw through the real provider worker, non-streamed and streamed',async()=>{
  const {token}=await issue('models');
  const model=apiConnection+'/claude-opus-5-5';
  const plain=await chat(token,{model,messages:[{role:'system',content:'짧게 답하세요'},{role:'user',content:'안녕'}],max_tokens:64,temperature:0.2});
  expect(plain.status,plain.text).toBe(200);
  const completion=ChatCompletion.parse(plain.json);
  expect(completion).toMatchObject({model,choices:[{message:{role:'assistant',content:'raw answer: 안녕'},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:5,total_tokens:17}});
  const sent=anthropicRequests.at(-1)!;
  expect(sent.headers['x-api-key']).toBe(apiKey);
  expect(sent.body).toMatchObject({model:'claude-opus-5-5',max_tokens:64});
  expect(JSON.stringify(sent.body.system)).toContain('짧게 답하세요');
  // The bare model id works when only one API-key connection offers it.
  expect(ChatCompletion.parse((await chat(token,{model:'claude-opus-5-5',messages:[{role:'user',content:'bare'}]})).json).choices[0]!.message.content).toBe('raw answer: bare');

  const streamed=await chat(token,{model,stream:true,stream_options:{include_usage:true},messages:[{role:'user',content:'스트림'}]});
  expect(streamed.status).toBe(200);
  expect(streamed.headers.get('content-type')).toContain('text/event-stream');
  const data=frames(streamed.text);
  expect(data.at(-1)).toBe('[DONE]');
  const chunks=data.slice(0,-1).map(item=>Chunk.parse(JSON.parse(item)));
  expect(chunks[0]!.choices[0]!.delta).toEqual({role:'assistant',content:''});
  expect(chunks.flatMap(item=>item.choices.map(choice=>choice.delta.content??'')).join('')).toBe('raw answer: 스트림');
  expect(chunks.filter(item=>item.choices[0]?.finish_reason).map(item=>item.choices[0]!.finish_reason)).toEqual(['stop']);
  expect(chunks.at(-1)).toMatchObject({choices:[],usage:{prompt_tokens:12,completion_tokens:5,total_tokens:17}});
  expect(new Set(chunks.map(item=>item.id)).size).toBe(1);
 },90_000);

 it('journals raw calls as model.usage with source api and origin api:<token id>, and summarises them per token',async()=>{
  const {token,id}=await issue('models'),other=await issue('models');
  const model=apiConnection+'/claude-opus-5-5';
  for(const text of ['하나','둘'])expect((await chat(token,{model,messages:[{role:'user',content:text}]})).status).toBe(200);
  expect((await chat(token,{model,stream:true,messages:[{role:'user',content:'셋'}]})).status).toBe(200);
  const rows=async()=>f.db.sql`SELECT payload FROM native_events WHERE type='model.usage'`;
  for(let n=0;n<50&&(await rows()).length<3;n++)await new Promise(done=>setTimeout(done,50));
  const payloads=(await rows()).map(row=>(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>);
  expect(payloads).toHaveLength(3);
  for(const payload of payloads)expect(payload).toMatchObject({source:'api',origin:'api:'+id,model:'claude-opus-5-5',input:12,output:5});
  expect(JSON.stringify(payloads)).not.toContain(token);
  const stats=await new NativeUsageStats(f.db,{connections:async()=>({items:[]}),retentionMs:30*86_400_000}).stats({range:'24h',tzOffset:0});
  expect(stats.sources.find(item=>item.label==='API')?.requests).toBe(3);
  const usage=await owner('GET','/api/api-tokens/usage');
  expect(usage.status).toBe(200);
  expect(usage.json).toMatchObject({days:7,items:expect.arrayContaining([{id,requests:3,tokens:51},{id:other.id,requests:0,tokens:0}])});
  signedIn=false;expect((await owner('GET','/api/api-tokens/usage')).status).toBe(401);
 },90_000);

 it('runs the native agent for model "agentos" and returns only its final answer, with usage',async()=>{
  const {token,id}=await issue('agent');
  const answer=await chat(token,{model:'agentos',messages:[{role:'user',content:'워크스페이스 확인해 줘'}]});
  expect(answer.status,answer.text).toBe(200);
  const completion=ChatCompletion.parse(answer.json);
  expect(completion.choices[0]!.message.content).toBe('최종 답변: 워크스페이스 확인해 줘');
  expect(answer.text).not.toContain(intermediate);
  expect(answer.text).not.toContain('api-ok');
  // Two model requests of the scripted model, 10 input + 5 output tokens each.
  expect(completion.usage).toMatchObject({prompt_tokens:20,completion_tokens:10,total_tokens:30});
  const session=answer.headers.get('x-agentos-session')!;
  expect(session).toMatch(/^[0-9a-f-]{36}$/);
  // A normal native conversation (it shows in the owner's chat list; its title is written by the title model as usual).
  expect((await service.getSession(session)).channel).toBe('console');
  // The run works for the token as an automation-like requester: it can never change AgentOS settings.
  const [queued]=await f.db.sql`SELECT payload FROM native_events WHERE session_id=${session} AND type='run.queued'`;
  const payload=typeof queued!.payload==='string'?JSON.parse(queued!.payload):queued!.payload;
  expect(payload.requester).toEqual({kind:'automation',id:'api-token:'+id});
  expect(JSON.stringify(payload)).not.toContain(token);
  // Continuing the conversation sends only the new turn.
  const next=await chat(token,{model:'agentos-agent',messages:[{role:'user',content:'워크스페이스 확인해 줘'},{role:'assistant',content:completion.choices[0]!.message.content},{role:'user',content:'이어서 하나 더'}]},{'x-agentos-session':session});
  expect(next.status,next.text).toBe(200);
  expect(next.headers.get('x-agentos-session')).toBe(session);
  const runs=await f.db.sql`SELECT prompt FROM native_runs WHERE session_id=${session} AND role='main' ORDER BY created_at`;
  expect(runs.map(row=>row.prompt)).toEqual(['워크스페이스 확인해 줘','이어서 하나 더']);
  // Another token, or a session the API did not create, cannot be continued.
  const other=await issue('agent');
  expect((await chat(other.token,{model:'agentos',messages:[{role:'user',content:'x'}]},{'x-agentos-session':session})).status).toBe(404);
  const own=String((await service.createSession({title:'소유자 대화'})).id);
  expect((await chat(token,{model:'agentos',messages:[{role:'user',content:'x'}]},{'x-agentos-session':own})).status).toBe(404);
 },60_000);

 it('streams the agent answer as OpenAI chunks: role, the final answer, finish, usage, [DONE]',async()=>{
  const {token}=await issue('both');
  const streamed=await chat(token,{model:'agentos',stream:true,stream_options:{include_usage:true},messages:[{role:'system',content:'한국어로'},{role:'user',content:'스트림 요청'}]});
  expect(streamed.status).toBe(200);
  expect(streamed.headers.get('content-type')).toContain('text/event-stream');
  expect(streamed.headers.get('x-agentos-session')).toMatch(/^[0-9a-f-]{36}$/);
  expect(streamed.text).not.toContain(intermediate);
  const data=frames(streamed.text);
  expect(data.at(-1)).toBe('[DONE]');
  const chunks=data.slice(0,-1).map(item=>Chunk.parse(JSON.parse(item)));
  expect(chunks[0]!.choices[0]).toMatchObject({delta:{role:'assistant',content:''},finish_reason:null});
  const text=chunks.flatMap(item=>item.choices.map(choice=>choice.delta.content??'')).join('');
  expect(text.startsWith('최종 답변: ')).toBe(true);
  expect(chunks.at(-2)!.choices[0]!.finish_reason).toBe('stop');
  expect(chunks.at(-1)).toMatchObject({choices:[],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});
  // Without include_usage there is no usage chunk (the OpenAI default).
  const plain=frames((await chat(token,{model:'agentos',stream:true,messages:[{role:'user',content:'두 번째'}]})).text);
  expect(plain.at(-1)).toBe('[DONE]');
  expect(plain.slice(0,-1).map(item=>Chunk.parse(JSON.parse(item))).every(item=>item.usage===undefined&&item.choices.length===1)).toBe(true);
 },60_000);

 it('limits requests per token per minute (429 with Retry-After) and refills after the window',async()=>{
  const {token}=await issue('agent',{rateLimitPerMinute:3});
  const other=await issue('agent');
  for(let index=0;index<3;index++)expect((await v1(token,'GET','/v1/models')).status).toBe(200);
  const limited=await v1(token,'GET','/v1/models');
  expect(limited.status).toBe(429);
  expect(errorOf(limited.json)).toMatchObject({type:'rate_limit_error',code:'rate_limit_exceeded'});
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  // The limit is per token.
  expect((await v1(other.token,'GET','/v1/models')).status).toBe(200);
  expect((await chat(token,{model:'agentos',messages:[{role:'user',content:'x'}]})).status).toBe(429);
  clock+=61_000;
  expect((await v1(token,'GET','/v1/models')).status).toBe(200);
 },60_000);

 it('limits concurrent completions per token',async()=>{
  await service.close();await app.close();await tokens.settled();await f.close();
  await start({perTokenConcurrent:1});
  const {token}=await issue('agent');
  let open!:()=>void;gate=new Promise<void>(resolve=>{open=resolve;});
  const first=chat(token,{model:'agentos',messages:[{role:'user',content:'오래 걸리는 일'}]});
  for(let waited=0;waited<100&&!(await f.db.sql`SELECT 1 FROM native_runs WHERE state='running'`).length;waited++)await new Promise(resolve=>setTimeout(resolve,50));
  const second=await chat(token,{model:'agentos',messages:[{role:'user',content:'동시에'}]});
  expect(second.status).toBe(429);expect(errorOf(second.json).code).toBe('concurrency_limit_exceeded');
  gate=undefined;open();
  expect((await first).status).toBe(200);
  expect((await chat(token,{model:'agentos',messages:[{role:'user',content:'끝난 뒤'}]})).status).toBe(200);
 },60_000);

 it('cancels the agent run and frees its slot when the client goes away',async()=>{
  await service.close();await app.close();await tokens.settled();await f.close();
  await start({perTokenConcurrent:1});
  const {token}=await issue('agent');
  let open!:()=>void;gate=new Promise<void>(resolve=>{open=resolve;});
  const controller=new AbortController();
  const response=await fetch(base+'/v1/chat/completions',{method:'POST',signal:controller.signal,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({model:'agentos',stream:true,messages:[{role:'user',content:'중간에 끊을 일'}]})});
  expect(response.status).toBe(200);
  const session=response.headers.get('x-agentos-session')!,run=response.headers.get('x-agentos-run')!;
  for(let waited=0;waited<100&&!(await f.db.sql`SELECT 1 FROM native_runs WHERE id=${run} AND state='running'`).length;waited++)await new Promise(resolve=>setTimeout(resolve,50));
  controller.abort();
  let state='';
  for(let waited=0;waited<100&&state!=='cancelled';waited++){await new Promise(resolve=>setTimeout(resolve,50));state=String((await f.db.sql`SELECT state FROM native_runs WHERE id=${run}`)[0]?.state);}
  expect(state).toBe('cancelled');
  gate=undefined;open();
  expect((await service.getSession(session)).id).toBe(session);
  expect((await chat(token,{model:'agentos',messages:[{role:'user',content:'다음 일'}]})).status).toBe(200);
 },60_000);

 it('allows this Mac and the tailnet by default; other proxied clients only when the owner turns them on',async()=>{
  const {token}=await issue('agent');
  const from=(headers:Record<string,string>,remoteAddress='127.0.0.1')=>app.inject({method:'GET',url:'/v1/models',remoteAddress,headers:{authorization:'Bearer '+token,...headers}});
  expect((await from({})).statusCode).toBe(200);
  expect((await from({'x-forwarded-for':'100.101.102.103','host':'mac.tail1234.ts.net'})).statusCode).toBe(200);
  const lan=await from({'x-forwarded-for':'192.168.0.20'});
  expect(lan.statusCode).toBe(403);expect(errorOf(lan.json()).code).toBe('network_not_allowed');
  // A client-supplied left part cannot pick the tailnet: only the address the proxy appended counts.
  expect((await from({'x-forwarded-for':'100.101.102.103, 203.0.113.9'})).statusCode).toBe(403);
  expect((await from({'x-real-ip':'100.101.102.103'})).statusCode).toBe(403);
  expect((await from({'x-forwarded-for':'garbage'})).statusCode).toBe(403);
  // Turning external clients on needs an explicit confirmation.
  expect((await owner('PUT','/api/api-tokens/exposure',{allowTailnet:true,allowExternal:true})).status).toBe(409);
  expect((await owner('PUT','/api/api-tokens/exposure',{allowTailnet:false,allowExternal:true,confirm:true})).json).toEqual({exposure:{allowTailnet:false,allowExternal:true}});
  expect((await from({'x-forwarded-for':'203.0.113.9'})).statusCode).toBe(200);
  expect((await from({'x-forwarded-for':'100.101.102.103'})).statusCode).toBe(403);
  expect((await from({})).statusCode).toBe(200);
  // A refused network never reaches token checks (no oracle for tokens from outside).
  await owner('PUT','/api/api-tokens/exposure',{allowTailnet:true,allowExternal:false});
  expect(errorOf((await app.inject({method:'GET',url:'/v1/models',headers:{authorization:'Bearer nope','x-forwarded-for':'203.0.113.9'}})).json()).code).toBe('network_not_allowed');
 },60_000);

 it('classifies clients and folds OpenAI messages into one agent instruction',()=>{
  const req=(remoteAddress:string,headers:Record<string,string>={})=>({headers,raw:{socket:{remoteAddress}}});
  expect(classifyClient(req('127.0.0.1')).network).toBe('local');
  expect(classifyClient(req('::1')).network).toBe('local');
  expect(classifyClient(req('::ffff:127.0.0.1',{'x-forwarded-for':'fd7a:115c:a1e0::12'})).network).toBe('tailnet');
  expect(classifyClient(req('127.0.0.1',{'x-forwarded-for':'::ffff:100.64.0.1'})).network).toBe('tailnet');
  expect(classifyClient(req('127.0.0.1',{'x-forwarded-for':'100.128.0.1'})).network).toBe('external');
  expect(classifyClient(req('127.0.0.1',{'forwarded':'for=100.64.0.1'})).network).toBe('external');
  expect(classifyClient(req('10.0.0.5')).network).toBe('external');
  const text=(role:'system'|'user'|'assistant',value:string)=>({role,parts:[{type:'text' as const,text:value}]});
  expect(agentPrompt([text('user','안녕')],false).text).toBe('안녕');
  expect(agentPrompt([text('system','규칙'),text('user','a'),text('assistant','b'),text('user','c')],false).text).toBe('[API 호출자의 지시]\n규칙\n\n[이전 대화]\nuser: a\nassistant: b\n\n[요청]\nc');
  expect(agentPrompt([text('user','a'),text('assistant','b'),text('user','c')],true).text).toBe('c');
  expect(()=>agentPrompt([text('user','a'),text('assistant','b')],false)).toThrow('마지막 메시지');
  expect(()=>agentPrompt([text('user','/new')],false)).toThrow('슬래시');
  expect(agentPrompt([text('user','/clear the npm cache')],false).text).toBe('/clear the npm cache');
 });
});
