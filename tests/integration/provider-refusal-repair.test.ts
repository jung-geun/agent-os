import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {appendEvent} from '@agent-os/db';
import {applyRunStatus,newRunStatus} from '@agent-os/contracts/native-run-status';
import {classifyProviderError,providerErrorMessage,sanitizeProviderMessage} from '@agent-os/providers/provider-errors';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {requestSummary} from '../../apps/control/src/native-compaction-log.ts';
import {modelUsage} from '../../apps/control/src/native-stats.ts';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {providerErrorDetail} from '../../apps/control/src/native-stats.ts';
import {errorResultNote,providerMessageOf,providerSafeView,refusedRequest,repairForProvider,repairedImageText,withProviderMessage,withoutProviderMessage} from '../../apps/control/src/native-request-repair.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/*
 * A request the provider refuses (400 invalid_request_error): the owner sees what the provider said (masked), the run sends the same
 * context once more repaired, and a failed request does not reset the context shown. Fixture data only: no real conversation.
 */

const fakeKey='sk-ant-api03-fixture'+'X'.repeat(40);
const anthropicRefusal=(message:string)=>JSON.stringify({type:'error',error:{type:'invalid_request_error',message},request_id:'req_fixture'});

describe('the provider\'s message of a refused request',()=>{
 it('is taken from Anthropic, OpenAI and Gemini bodies, cleaned, masked and cut short; refused keys say nothing',()=>{
  const failure=classifyProviderError({errorMessage:'400: '+anthropicRefusal('messages.7.content.1: image blocks are not allowed here')});
  expect(failure).toMatchObject({type:'invalid_request_error',status:400,reason:'invalid request'});
  expect(providerErrorMessage({errorMessage:'400: '+anthropicRefusal('messages.7.content.1: image blocks are not allowed here')},failure)).toBe('messages.7.content.1: image blocks are not allowed here');
  // OpenAI and Gemini shapes, and a body cut short by the runtime.
  expect(providerErrorMessage({errorMessage:'400 '+JSON.stringify({error:{message:'Invalid \'messages[3].content\': empty',type:'invalid_request_error',param:null,code:null}})},{type:'invalid_request_error'})).toBe('Invalid \'messages[3].content\': empty');
  expect(providerErrorMessage({errorBody:JSON.stringify([{error:{code:400,message:'Request contains an invalid argument.',status:'INVALID_ARGUMENT'}}])},{type:'invalid_request_error'})).toBe('Request contains an invalid argument.');
  expect(providerErrorMessage({errorMessage:'400: {"type":"error","error":{"type":"invalid_request_error","message":"messages.2: text content blocks must be non-empty"}... [truncated]'},{type:'invalid_request_error'})).toBe('messages.2: text content blocks must be non-empty');
  // Control and direction characters go, secret shapes and known secrets are masked, at most 300 characters.
  const dirty=sanitizeProviderMessage('bad\u0007 request\u202e with '+fakeKey+' and Bearer abcdefghijkl and https://x.example/?key=abc123&x=1 and private-value-123 '+'y'.repeat(400),['private-value-123']);
  expect(dirty).not.toMatch(/[\u0000-\u001f\u202e]|sk-ant|abcdefghijkl|abc123|private-value-123/);
  expect(dirty).toContain('https://x.example/?[가림]');expect(dirty).not.toContain('x=1');
  expect(Array.from(dirty).length).toBeLessThanOrEqual(300);
  // A refused key's body echoes key fragments: nothing is taken from it.
  const auth=classifyProviderError({errorMessage:'401 '+JSON.stringify({error:{message:'Incorrect API key provided: sk-proj-abc***xyz.',type:'invalid_request_error',code:'invalid_api_key'}})});
  expect(providerErrorMessage({errorMessage:'401 '+JSON.stringify({error:{message:'Incorrect API key provided: sk-proj-abc***xyz.'}})},auth)).toBeUndefined();
 });

 it('rides on its own line of the failure text, keeps the code readable and stays out of what a model reads',()=>{
  const failure='모델 공급자 오류: Anthropic가 요청을 거부했습니다(400, invalid_request_error) — invalid request. [provider_invalid_request · invalid request]';
  const text=withProviderMessage(failure+'\n연결 안내 줄','messages.7: fixture');
  expect(text.split('\n')).toEqual([failure,'공급자 메시지: messages.7: fixture','연결 안내 줄']);
  expect(providerMessageOf(text)).toBe('messages.7: fixture');
  expect(providerErrorDetail(text)).toEqual({errorDetail:'provider_invalid_request'});
  expect(withoutProviderMessage(text)).toBe(failure+'\n연결 안내 줄');
  expect(refusedRequest('invalid_request_error (400): invalid request')).toBe(true);
  expect(refusedRequest('invalid_request_error (400): prompt is too long (300000 tokens > 200000)')).toBe(false);
  expect(refusedRequest('overloaded_error (529): overloaded')).toBe(false);
  expect(refusedRequest('authentication_error (401): authentication failed')).toBe(false);
 });
});

// ---- the request sent ----
const usage={input:10,output:2,cacheRead:0,cacheWrite:0,totalTokens:12,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const wire={api:'anthropic-messages',provider:'anthropic',model:'claude-fixture'};
const png='iVBORw0KGgo'+'A'.repeat(64);
const user=(text:string):AgentMessage=>({role:'user',content:[{type:'text',text}],timestamp:1}) as AgentMessage;
const reply=(content:unknown[],stopReason='toolUse'):AgentMessage=>({role:'assistant',content,...wire,usage,stopReason,timestamp:1}) as unknown as AgentMessage;
const result=(id:string,content:unknown[],isError=false):AgentMessage=>({role:'toolResult',toolCallId:id,toolName:'browser',content,isError,timestamp:1}) as unknown as AgentMessage;
const call=(id:string)=>({type:'toolCall',id,name:'browser',arguments:{}});
const image={type:'image',data:png,mimeType:'image/png'};

describe('the request sent after a refusal',()=>{
 it('sends an error result with an image as a normal result that says it failed',()=>{
  const messages=[user('look'),reply([call('c1')]),result('c1',[{type:'text',text:'timeout'},image],true),user('go on')];
  const view=providerSafeView(messages);
  expect(view[2]).toMatchObject({isError:false,content:[{type:'text',text:errorResultNote},{type:'text',text:'timeout'},{type:'image'}]});
  // Unchanged (the same array) when there is nothing to change; the transcript itself is never touched.
  expect(providerSafeView(messages.slice(0,2))).toEqual(messages.slice(0,2));
  expect((messages[2] as {isError?:boolean}).isError).toBe(true);
 });

 it('repairs placeholders, empty blocks, unpaired calls and results, older images and the message the provider named',()=>{
  const messages=[
   user('start'),
   reply([{type:'text',text:''}],'aborted'),                                   // interrupted placeholder
   reply([{type:'text',text:'  '},call('a')]),result('a',[{type:'text',text:'ok'},image]),
   reply([call('b'),call('lost')]),user('steered in between'),result('b',[image]),  // a call without result, a result after a user message
   result('ghost',[{type:'text',text:'no call'}]),                              // a result without its call
   reply([],'error'),                                                          // failed reply
   reply([call('d')]),result('d',[{type:'text',text:'x'},image],true),          // error result with an image
   reply([call('e')]),result('e',[image]),
   reply([call('f')]),result('f',[image]),
   user('again'),
  ];
  const {messages:out,stats}=repairForProvider(messages,'messages.3.content.0: fixture refusal');
  const roles=out.map(message=>message.role+(message.role==='toolResult'?':'+(message as {toolCallId:string}).toolCallId:''));
  expect(roles).toEqual(['user','assistant','toolResult:a','assistant','toolResult:b','user','assistant','toolResult:d','assistant','toolResult:e','assistant','toolResult:f','user']);
  expect(stats).toMatchObject({placeholders:2,emptyBlocks:1,orphanCalls:1,orphanResults:1,moved:1,pointed:3,pointedFound:true});
  // The newest two images stay; the error result's and the older ones (and the named message's) become text.
  const images=(index:number)=>((out[index] as {content:{type:string;text?:string}[]}).content).map(block=>block.type==='image'?'image':block.text);
  expect(images(11)).toEqual(['image']);expect(images(9)).toEqual(['image']);
  expect(images(7)).toEqual(['x',repairedImageText]);expect(images(2)).toEqual(['ok',repairedImageText]);
  expect(images(4)).toEqual([repairedImageText]);
  expect(stats.images).toBe(3);
  expect((out[3] as {content:{type:string}[]}).content.map(block=>block.type)).toEqual(['toolCall']);
 });
});

// ---- the run, through the real worker, against an Anthropic stand-in ----
const cleanup:(()=>Promise<void>)[]=[];
let fixtureDb:IntegrationFixture|undefined;
afterEach(async()=>{for(const step of cleanup.splice(0).reverse())await step();await fixtureDb?.close();fixtureDb=undefined;},60_000);
interface Seen {tools:boolean;body:Record<string,unknown>}
type Mode='refuse-once'|'refuse-always'|'ok';
const privateExplanation='fixture private explanation must not cross the worker';
async function anthropic(){
 const state={mode:'ok' as Mode,refused:0,seen:[] as Seen[],inputTokens:1200,summary:'ok' as 'ok'|'refusal'|'sensitive'|'thinking'|'oversize'|'too-long'|'max_tokens'|'retention'|'bound'|'thinking-rejected'};
 const write=(response:ServerResponse,type:string,data:unknown)=>response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
 const server=createServer(async(request:IncomingMessage,response)=>{
  let text='';for await(const chunk of request)text+=chunk;
  const body=text?JSON.parse(text) as Record<string,unknown>:{},tools=Array.isArray(body.tools)&&body.tools.length>0;
  if(!request.url?.startsWith('/v1/messages')){response.statusCode=404;response.end('{}');return;}
  state.seen.push({tools,body});
  const summary=JSON.stringify(body.system??'').includes('You compress');
  const outcome=summary?state.summary:'ok';
  if(outcome==='retention'||outcome==='bound'){
   response.writeHead(400,{'content-type':'application/json'});
   response.end(anthropicRefusal((outcome==='retention'?'In order to access this model, your organization or workspace must have data retention enabled.':'messages.1.content.0: thinking block is bound to a different conversation')+'; '+privateExplanation));
   return;
  }
  if(outcome==='thinking-rejected'||outcome==='thinking'&&(body.thinking as {type?:string}|undefined)?.type==='disabled'||
     (outcome==='oversize'||outcome==='too-long')&&JSON.stringify(body.messages).length>4000){
   response.writeHead(outcome==='oversize'?413:400,{'content-type':'application/json'});
   response.end(outcome==='oversize'?JSON.stringify({type:'error',error:{type:'request_too_large',message:privateExplanation}}):
    anthropicRefusal((outcome.startsWith('thinking')?"thinking.type: 'disabled' is not supported":'prompt is too long: 240000 tokens > 200000')+'; '+privateExplanation));
   return;
  }
  if(tools&&(state.mode==='refuse-always'||state.mode==='refuse-once'&&state.refused===0)){
   state.refused++;
   response.writeHead(400,{'content-type':'application/json'});
   response.end(anthropicRefusal('messages.1.content.0: fixture refusal\u0007 key '+fakeKey));
   return;
  }
  response.setHeader('content-type','text/event-stream');
  write(response,'message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:state.inputTokens,output_tokens:0}}});
  write(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
  write(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:tools?'fixture answer':summary?'fixture summary':'Fixture title'}});
  write(response,'content_block_stop',{type:'content_block_stop',index:0});
  const stop=['refusal','sensitive','max_tokens'].includes(outcome)?outcome:'end_turn';
  const delta={type:'message_delta',delta:{stop_reason:stop,stop_sequence:null,...stop==='refusal'?{stop_details:{category:'cyber',explanation:privateExplanation}}:{}},usage:{output_tokens:5}};
  // Exercise a terminal frame split across writes, and CRLF line endings.
  response.write('event: message_delta\r\ndata: '+JSON.stringify(delta).slice(0,40));
  response.write(JSON.stringify(delta).slice(40)+'\r\n\r\n');
  write(response,'message_stop',{type:'message_stop'});response.end();
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 cleanup.push(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return {origin:`http://127.0.0.1:${address.port}`,state};
}
async function service(origin:string,modelId='claude-fixture'){
 const root=await mkdtemp(join(tmpdir(),'agent-os-refusal-'));
 cleanup.push(async()=>{await rm(root,{recursive:true,force:true});});
 const preload=join(root,'preload.mjs');
 await writeFile(preload,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};\n`);
 const providers=join(root,'providers'),id=randomUUID();
 const model={id:modelId,name:'Claude fixture',api:'anthropic-messages',reasoning:false,input:['text','image'],contextWindow:200000,maxTokens:8192,cost:{input:3,output:15,cacheRead:0.3,cacheWrite:3.75}};
 await mkdir(join(providers,id),{recursive:true,mode:0o700});
 await writeFile(join(providers,id,'connection.json'),JSON.stringify({id,status:'configured',verification:'unverified',createdAt:new Date().toISOString(),providerId:'anthropic',environment:{NODE_OPTIONS:`--import ${preload}`},
  config:{models:{providers:{anthropic:{baseUrl:origin,models:[model]}}}},privateOrigins:[origin],label:'Anthropic fixture',methodId:'import-'+'api_key',
  profiles:[{profileId:'anthropic:fixture',credential:{type:'api_key',provider:'anthropic',key:fakeKey}}],routeIdentity:{providerId:'anthropic',methodId:'import-'+'api_key',baseUrl:origin},models:[{...model,provider:'anthropic',baseUrl:origin}]}));
 const models=new ModelConnectionService(providers);
 cleanup.push(async()=>{await models.close();});
 fixtureDb=await integrationFixture();
 const f=fixtureDb,workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
 const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:models as unknown as NativeModels,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
 cleanup.push(async()=>{await agent.close();});
 await agent.start();
 await agent.updateConfig({enabled:true,connectionId:id,model:modelId,restrictToWorkspace:false});
 const ask=async(sessionId:string,message:string)=>agent.completion((await agent.submit(sessionId,{message,idempotencyKey:randomUUID()})).runId,AbortSignal.timeout(60_000));
 return {agent,ask,models,id,modelId};
}

describe('a refused request in a run',()=>{
 it('is sent once more repaired and the run goes on, recording the repair',async()=>{
  const {origin,state}=await anthropic(),{agent,ask}=await service(origin);
  state.mode='refuse-once';
  const session=await agent.createSession({});
  expect(await ask(session.id,'안녕')).toMatchObject({state:'succeeded',finalText:'fixture answer'});
  expect(state.seen.filter(item=>item.tools)).toHaveLength(2);
  const events=(await agent.detail(session.id)).events;
  const repaired=events.filter(event=>event.type==='run.repaired').map(event=>event.payload);
  expect(repaired).toMatchObject([{state:'succeeded',providerMessage:expect.stringContaining('messages.1.content.0: fixture refusal')}]);
  expect(JSON.stringify(repaired)).not.toContain(fakeKey);
  expect(JSON.stringify(repaired)).not.toContain('\u0007');
  // The failed attempt left nothing in the transcript the model reads next.
  const sent=state.seen.filter(item=>item.tools).at(-1)!.body.messages as {role:string}[];
  expect(sent.map(message=>message.role)).toEqual(['user']);
 },120_000);

 it('fails with the provider\'s message (masked) when the repaired request is refused too, without resetting the context shown',async()=>{
  const {origin,state}=await anthropic(),{agent,ask}=await service(origin);
  const session=await agent.createSession({});
  expect(await ask(session.id,'첫 질문')).toMatchObject({state:'succeeded'});
  const before=newRunStatus();
  for(const event of (await agent.detail(session.id)).events)applyRunStatus(before,{type:event.type,payload:event.payload as Record<string,unknown>});
  state.mode='refuse-always';
  const failed=await ask(session.id,'이어서 해');
  expect(failed.state).toBe('failed');
  expect(failed.errorMessage).toContain('[provider_invalid_request · invalid request]');
  expect(failed.errorMessage).toContain('공급자 메시지: messages.1.content.0: fixture refusal');
  expect(failed.errorMessage).not.toContain(fakeKey);
  expect(failed.errorMessage).not.toContain('\u0007');
  // Once more repaired, then no further attempt: two refused agent requests.
  expect(state.refused).toBe(2);
  const events=(await agent.detail(session.id)).events;
  const finished=events.filter(event=>event.type==='run.finished').at(-1)!.payload;
  expect(finished).toMatchObject({state:'failed',errorDetail:'provider_invalid_request',providerMessage:expect.stringContaining('fixture refusal')});
  expect(events.filter(event=>event.type==='run.repaired').map(event=>event.payload)).toMatchObject([{state:'failed'}]);
  // A failed request read nothing: the context shown is still the one of the last answer.
  const status=newRunStatus();
  for(const event of events)applyRunStatus(status,{type:event.type,payload:event.payload as Record<string,unknown>});
  expect(status.context?.tokens).toBeGreaterThan(0);
  expect(status.context).toEqual(before.context);
  expect(events.filter(event=>event.type==='run.usage').every(event=>(event.payload as {contextTokens:number}).contextTokens>0)).toBe(true);
 },120_000);
});


describe('tool-free compaction request through the installed OpenClaw Anthropic worker',()=>{
 const summaryRequests=(seen:Seen[])=>seen.filter(item=>JSON.stringify(item.body.system??'').includes('You compress'));
 it.each(['refusal','sensitive','oversize','too-long','max_tokens','thinking','thinking-rejected','retention','bound'] as const)('handles the %s wire fixture',async outcome=>{
  const {origin,state}=await anthropic(),{models,id,modelId}=await service(origin,'claude-sonnet-5-6');
  state.summary=outcome;
  const events:unknown[]=[];
  const stream=async function*(request:Parameters<typeof models.streamApproved>[2]){
   for await(const event of models.streamApproved(id,modelId,request,{signal:AbortSignal.timeout(45_000),assertCurrent:async()=>{}})){
    events.push(event);yield event;
   }
  };
  const text='Keep the fixture checklist. '+'a'.repeat(8000);
  const note=async(message:unknown)=>modelUsage({source:'compaction',connectionId:id,model:modelId,message});
  const result=requestSummary({stream,note},{text,maxTokens:8192});
  if(outcome==='max_tokens')expect((await result).summary).toContain('출력 한도에서 잘렸습니다');
  else if(outcome==='thinking'){
   // The Sonnet summary request omits reasoning; prove what the adapter actually emits, not an injected request option.
   await expect(result).resolves.toMatchObject({summary:'fixture summary'});
   expect(summaryRequests(state.seen)[0]?.body.thinking).not.toEqual({type:'disabled'});
  }else{
   const expected={refusal:['provider_refusal','안전 정책'],sensitive:['provider_sensitive','민감한 콘텐츠'],oversize:['provider_request_too_large','너무 큽니다'],
    'thinking-rejected':['provider_invalid_request','추론 비활성화'],'too-long':['provider_invalid_request','프롬프트가 너무 깁니다'],retention:['provider_retention_required','30일 데이터 보존'],bound:['provider_thinking_bound','이전 대화의 사고 블록']}[outcome];
   await expect(result).rejects.toMatchObject({code:expected[0],message:expect.stringContaining(expected[1]!)});
  }
  const requests=summaryRequests(state.seen);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body.max_tokens).toBe(8192);
  expect(requests[0]?.tools).toBe(false);
  if(outcome==='refusal')expect(JSON.stringify(events)).toContain('(cyber)');
  if(outcome!=='oversize'&&outcome!=='too-long'&&outcome!=='thinking-rejected')expect(JSON.stringify(events)).not.toContain(privateExplanation);
 },120_000);
});
