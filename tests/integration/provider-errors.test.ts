import {afterEach,describe,expect,it,vi} from 'vitest';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compactedView,planCut} from '../../apps/control/src/native-compaction.ts';
import {ProviderCatalogRuntime,type Context,type StreamRequestOptions} from '@agent-os/providers';
import {describeProviderFailure,parseProviderFailure,providerFailureText} from '@agent-os/providers/provider-errors';

const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const step of cleanup.splice(0).reverse())await step();});

type Handler=(request:IncomingMessage,response:ServerResponse,body:string)=>void|Promise<void>;
async function fakeAnthropic(handler:Handler){
 const server=createServer(async(request,response)=>{
  let body='';for await(const chunk of request)body+=chunk;
  if(!request.url?.startsWith('/v1/messages')){response.statusCode=404;response.end('{}');return;}
  await handler(request,response,body);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 cleanup.push(async()=>{server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;});
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return `http://127.0.0.1:${address.port}`;
}
const sse=(response:ServerResponse,type:string,data:unknown)=>response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
const start=(response:ServerResponse,model:string)=>{response.setHeader('content-type','text/event-stream');sse(response,'message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:300000,output_tokens:0}}});};

/** A stored Claude subscription connection on the fixture, in a worker whose timers can be scaled down (see `scale`). */
async function connection(origin:string,scale=1,streamIdleMs?:number,failBeforeRequest=false){
 const root=await mkdtemp(join(tmpdir(),'agent-os-provider-errors-'));
 const runtime=new ProviderCatalogRuntime({privateRoot:join(root,'providers'),claudeCodeVersion:async()=>'2.1.330',...streamIdleMs?{streamIdleMs}:{}});
 cleanup.push(async()=>{await runtime.close();await rm(root,{recursive:true,force:true});});
 const preload=join(root,'preload.mjs');
 await writeFile(preload,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};
const scale=${scale};if(scale!==1){const real=globalThis.setTimeout;globalThis.setTimeout=(fn,ms,...rest)=>real(fn,typeof ms==='number'&&ms>=10000?Math.round(ms/scale):ms,...rest);}\n`);
 const providers=join(root,'providers'),id=randomUUID();await mkdir(join(providers,id),{recursive:true,mode:0o700});
 await writeFile(join(providers,id,'connection.json'),JSON.stringify({id,label:'Fixture',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),
  providerId:'anthropic',methodId:'import-token',environment:{NODE_OPTIONS:`--import ${preload}`,...failBeforeRequest?{FIXTURE_ONLY:'env:FIXTURE_MISSING'}:{} },
  profiles:[{profileId:'anthropic:fixture',credential:{type:'token',provider:'anthropic',token:'sk-ant-oat01-fixture-not-a-real-token'}}],
  config:{models:{providers:{anthropic:{baseUrl:origin,models:[]}}}},privateOrigins:[origin],routeIdentity:{providerId:'anthropic',methodId:'import-token',baseUrl:origin},
  models:[{id:'claude-opus-5-5',name:'Claude Opus 5.5',provider:'anthropic',api:'anthropic-messages',baseUrl:origin,reasoning:true,input:['text','image'],contextWindow:1000000,maxTokens:128000,cost:{input:4,output:20,cacheRead:0.2,cacheWrite:5}}]}),{mode:0o600});
 return {runtime,id};
}
const opus='claude-opus-5-5';
const fresh:Context['messages']=[{role:'user',content:'Fixture prompt',timestamp:1}];
async function collect(runtime:ProviderCatalogRuntime,id:string,context:Context={messages:fresh},options:StreamRequestOptions={maxTokens:64}){
 const events:{type:string;error?:Record<string,unknown>}[]=[];let thrown:unknown;
 try{for await(const event of runtime.stream(id,opus,context,options,{signal:new AbortController().signal,assertCurrent:async()=>{}}))events.push(event as never);}
 catch(error){thrown=error;}
 return {events,error:events.find(event=>event.type==='error')?.error,thrown};
}

/** A provider error body that echoes a secret-looking key and the prompt: neither may reach the host. */
const secret='sk-ant-api03-LEAKCHECK0123456789abcdef';
const leaky=(type:string,message:string)=>JSON.stringify({type:'error',error:{type,message:`${message} (key ${secret}; request: Fixture prompt; url https://api.example/v1?key=${secret})`},request_id:'req_LEAKCHECK'});
const failWith=(status:number,type:string,message:string)=>async(_request:IncomingMessage,response:ServerResponse)=>{response.statusCode=status;response.setHeader('content-type','application/json');response.setHeader('x-should-retry','false');response.end(leaky(type,message));};
/**
 * Nothing of the provider's body crosses except `providerMessage`: the provider's own message for a request the owner can fix
 * (invalid or too large, provider-errors.ts providerErrorMessage), masked (keys, URL queries, long tokens) and cut short. It may
 * quote the request (here "Fixture prompt"); it never carries a secret.
 */
function noLeak(result:Awaited<ReturnType<typeof collect>>,type?:string){
 const said=result.error?.providerMessage;
 if(type==='invalid_request_error'||type==='request_too_large'){
  expect(said).toEqual(expect.any(String));
  expect(said).not.toMatch(/LEAKCHECK|sk-ant|[\u0000-\u001f]/);expect(said).toContain('url https://api.example/v1?[가림]');
  expect(Array.from(String(said)).length).toBeLessThanOrEqual(300);
 }else expect(said).toBeUndefined();
 const events=result.events.map(event=>event.error?{...event,error:{...event.error,providerMessage:undefined}}:event);
 const all=JSON.stringify(events)+String(result.thrown)+JSON.stringify(result.thrown??null);
 expect(all).not.toContain('LEAKCHECK');expect(all).not.toContain('Fixture prompt');expect(all).not.toContain('api.example');
}

function captureDiagnostics(){
 const stderr=vi.spyOn(process.stderr,'write');
 cleanup.push(async()=>{stderr.mockRestore();});
 return ()=>stderr.mock.calls.map(([chunk])=>String(chunk)).filter(line=>line.startsWith('[providers] anthropic_stream_failure '));
}

describe('Anthropic request differences (synthetic, loopback only)',()=>{
 it('isolates history and workspace tool definitions on the same connection, model and effort',async()=>{
  type Block={type?:string;id?:string;tool_use_id?:string};
  const requests:{model:string;authMatches:boolean;bytes:number;messages:number;calls:(string|undefined)[];results:(string|undefined)[];tools:number;toolBytes:number;outputConfig:unknown}[]=[];
  const origin=await fakeAnthropic((request,response,body)=>{
   const payload=JSON.parse(body),blocks:Block[]=payload.messages.flatMap((message:{content:Block[]|string})=>Array.isArray(message.content)?message.content:[]);
   // Compare bindings without retaining headers or the account token. The fixture is a Claude token connection.
   const authMatches=String(request.headers.authorization??request.headers['x-api-key']).endsWith('not-a-real-token');
   requests.push({model:payload.model,authMatches,bytes:Buffer.byteLength(body),messages:payload.messages.length,
    calls:blocks.filter(block=>block.type==='tool_use').map(block=>block.id),results:blocks.filter(block=>block.type==='tool_result').map(block=>block.tool_use_id),
    tools:payload.tools.length,toolBytes:Buffer.byteLength(JSON.stringify(payload.tools)),outputConfig:payload.output_config});
   start(response,payload.model);
   sse(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:'ok'}});
   sse(response,'content_block_stop',{type:'content_block_stop',index:0});
   sse(response,'message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:1}});
   sse(response,'message_stop',{type:'message_stop'});response.end();
  });
  const {runtime,id}=await connection(origin);
  const logs=captureDiagnostics();
  const tool=(name:string,description:string)=>({name,description,parameters:{type:'object',properties:{},additionalProperties:false} as const});
  const basic=[tool('fixture_lookup','Fixture tool')],wide=[...basic,...Array.from({length:31},(_,i)=>tool(`fixture_extra_${i}`,'Synthetic schema descriptor. '.repeat(100)))];
  const long:Parameters<typeof planCut>[0]=[];
  for(let i=0;i<24;i++){
   const toolCallId=`toolu_fixture_${i}`;
   long.push({role:'user',content:'Fixture step',timestamp:1},
    {role:'assistant',provider:'anthropic',api:'anthropic-messages',model:opus,content:[{type:'toolCall',id:toolCallId,name:basic[0]!.name,arguments:{}}],
     usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'toolUse',timestamp:1},
    {role:'toolResult',toolCallId,toolName:basic[0]!.name,content:[{type:'text',text:'Synthetic result. '.repeat(200)}],isError:false,timestamp:1});
  }
  long.push({role:'user',content:'Fixture prompt',timestamp:1});
  const cut=planCut(long,null,1_000_000,4_000);
  expect(cut).not.toBeNull();
  const compacted=compactedView(long,{upTo:cut!,at:long.length,summary:'Synthetic summary.'}) as Context['messages'];
  for(const [messages,tools] of [[fresh,basic],[long as Context['messages'],basic],[fresh,wide],[long as Context['messages'],wide],[compacted,wide]] as const){
   const result=await collect(runtime,id,{messages,tools},{maxTokens:2048,reasoning:'high'});
   expect(result.thrown).toBeUndefined();expect(result.error).toBeUndefined();expect(result.events.at(-1)?.type).toBe('done');
  }
  const [freshBasic,longBasic,freshWide,longWide,compactedWide]=requests;
  expect(freshBasic?.outputConfig).toMatchObject({effort:'high'});
  expect(requests).toHaveLength(5);
  for(const request of requests){
   expect(request.model).toBe(opus);expect(request.authMatches).toBe(true);
   expect(request.outputConfig).toEqual(freshBasic!.outputConfig);
   expect(request.calls).toEqual(request.results);
  }
  expect(freshBasic!.calls).toHaveLength(0);expect(longBasic!.calls).toHaveLength(24);expect(longWide!.calls).toHaveLength(24);
  expect(compactedWide!.calls.length).toBeGreaterThan(0);expect(compactedWide!.calls.length).toBeLessThan(24);
  expect(freshWide!.messages).toBe(freshBasic!.messages);expect(longWide!.messages).toBe(longBasic!.messages);
  expect(longBasic!.toolBytes).toBe(freshBasic!.toolBytes);expect(freshWide!.tools-freshBasic!.tools).toBe(31);
  expect(longWide!.toolBytes).toBe(freshWide!.toolBytes);expect(compactedWide!.toolBytes).toBe(freshWide!.toolBytes);
  expect(longBasic!.bytes).toBeGreaterThan(freshBasic!.bytes);expect(freshWide!.bytes).toBeGreaterThan(freshBasic!.bytes);
  expect(compactedWide!.bytes).toBeLessThan(longWide!.bytes);expect(logs()).toHaveLength(0);
 },90_000);

 it('keeps an opaque SSE failure generic but records how far the request got',async()=>{
  const origin=await fakeAnthropic((_request,response,body)=>{
   start(response,JSON.parse(body).model);
   sse(response,'error',JSON.parse(leaky('fixture_error','Opaque fixture fault')));response.end();
  });
  const {runtime,id}=await connection(origin);
  const logs=captureDiagnostics();
  const result=await collect(runtime,id);
  expect(result.thrown).toBeUndefined();expect(result.error).toBeDefined();
  expect(parseProviderFailure(result.error?.errorMessage).code).toBe('provider_error');
  expect(logs()).toHaveLength(1);
  expect(JSON.parse(logs()[0]!.slice(logs()[0]!.indexOf('{')))).toMatchObject({phase:'streaming',status:200,type:'unknown'});
  expect(logs()[0]).not.toMatch(/Opaque fixture fault|LEAKCHECK|Fixture prompt/);
 },60_000);

 it('reports a setup failure before the inference request without body or error details',async()=>{
  let requests=0;
  const origin=await fakeAnthropic((_request,response)=>{requests++;response.end();});
  const {runtime,id}=await connection(origin,1,undefined,true);
  const logs=captureDiagnostics();
  const result=await collect(runtime,id);
  expect(result.thrown).toBeDefined();expect(requests).toBe(0);
  expect(logs()).toHaveLength(1);
  expect(JSON.parse(logs()[0]!.slice(logs()[0]!.indexOf('{')))).toMatchObject({phase:'before_request',type:'runtime_error',messageCount:1});
  expect(logs()[0]).not.toMatch(/FIXTURE_MISSING|Fixture prompt/);
 },60_000);
});

describe('provider error classification (worker → host)',()=>{
 it.each([
  [529,'overloaded_error','Overloaded','overloaded_error (529): overloaded'],
  [429,'rate_limit_error','Number of request tokens has exceeded your per-minute rate limit','rate_limit_error (429): rate limited'],
  [400,'invalid_request_error','prompt is too long: 1052311 tokens > 1000000 maximum','invalid_request_error (400): prompt is too long (1052311 tokens > 1000000)'],
  [400,'invalid_request_error','messages.3.content.1.image.source.base64: image dimensions exceed max allowed size for many-image requests: 2000 pixels','invalid_request_error (400): image dimensions exceed 2000px (many-image request)'],
  [413,'request_too_large','Request exceeds the maximum allowed number of bytes.','request_too_large (413): request too large'],
  [500,'api_error','Internal server error','api_error (500): provider internal error'],
  [401,'authentication_error','OAuth token has expired. Please obtain a new token or refresh your existing token.','authentication_error (401): OAuth token expired'],
 ] as const)('HTTP %i %s',async(status,type,message,expected)=>{
  let requests=0;
  const origin=await fakeAnthropic(async(request,response,body)=>{requests++;await failWith(status,type,message)(request,response);void body;});
  const {runtime,id}=await connection(origin);
  const logs=captureDiagnostics();
  const result=await collect(runtime,id);
  expect(result.thrown).toBeUndefined();
  expect(result.error?.errorMessage).toBe(expected);
  expect(logs()).toHaveLength(1);
  expect(logs()[0]).toContain(`"phase":"response_headers"`);
  expect(logs()[0]).toContain(`"status":${status}`);
  expect(logs()[0]).toMatch(/"requestBytes":[1-9]\d*/);
  expect(logs()[0]).not.toMatch(/LEAKCHECK|Fixture prompt|api\.example|not-a-real-token/);
  // pi-ai reports the HTTP status as the error code; the failover category (error-category.ts) fills it only when absent.
  expect(result.error?.errorCode).toBe(String(status));
  expect(result.error?.errorBody).toBeUndefined();expect(result.error?.diagnostics).toBeUndefined();
  expect(requests).toBeGreaterThanOrEqual(1);
  noLeak(result,type);
 },60_000);

 it.each([
  [429,'ramp_limit_exceeded',{'retry-after':'7','anthropic-ratelimit-tokens-remaining':'0','anthropic-organization-id':'org-LEAKCHECK'},{retryAfterMs:7000,errorCode:'ramp_limit_exceeded',errorType:'rate_limit_error',headers:{'retry-after':'7','x-should-retry':'false','anthropic-ratelimit-tokens-remaining':'0'}}],
  [429,'enforced_spend_limit_reached',{},{errorCode:'enforced_spend_limit_reached',headers:{'x-should-retry':'false'}}],
  [529,undefined,{'retry-after':'3'},{retryAfterMs:3000,errorType:'overloaded_error'}],
 ] as const)('HTTP %i %s: its facts reach the host as data, without the body, the key or other headers',async(status,code,headers,expected)=>{
  const origin=await fakeAnthropic(async(_request,response)=>{
   for(const [name,value] of Object.entries(headers))response.setHeader(name,value);
   response.statusCode=status;response.setHeader('content-type','application/json');response.setHeader('x-should-retry','false');
   const body=JSON.parse(leaky(status===529?'overloaded_error':'rate_limit_error','refused')) as {error:Record<string,unknown>};
   if(code)body.error.details={error_code:code};
   response.end(JSON.stringify(body));
  });
  const {runtime,id}=await connection(origin),result=await collect(runtime,id);
  expect(result.error?.rateLimit).toMatchObject({status,headersSeen:true,shouldRetry:false,...expected});
  expect(Math.abs(Number((result.error?.rateLimit as {at:number}).at)-Date.now())).toBeLessThan(30_000);
  // A reached spend cap is for the owner to fix, so the provider's sentence comes along, masked like that of a refused request.
  noLeak(result,code==='enforced_spend_limit_reached'?'invalid_request_error':undefined);
 },60_000);

 it('classifies Anthropic HTTP 400 with depleted API credits as billing, not an invalid request',async()=>{
  const origin=await fakeAnthropic(failWith(400,'invalid_request_error','Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'));
  const {runtime,id}=await connection(origin);
  const result=await collect(runtime,id);
  expect(result.thrown).toBeUndefined();
  expect(result.error?.errorMessage).toBe('billing_error (400): credit balance too low');
  expect(String(result.error?.providerMessage??'')).not.toContain('LEAKCHECK');
 },60_000);

 it('an SSE error event in the middle of a reply (overloaded during a long output)',async()=>{
  const origin=await fakeAnthropic(async(_request,response,body)=>{
   start(response,JSON.parse(body).model);
   sse(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
   sse(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'partial answer'}});
   sse(response,'error',JSON.parse(leaky('overloaded_error','Overloaded')));response.end();
  });
  const {runtime,id}=await connection(origin);
  const logs=captureDiagnostics();
  const result=await collect(runtime,id);
  expect(logs()).toHaveLength(1);expect(logs()[0]).toContain('"phase":"streaming"');
  expect(result.error?.errorMessage).toBe('overloaded_error: overloaded');
  expect(result.error?.errorCode).toBe('overloaded');
  expect(parseProviderFailure(result.error?.errorMessage).code).toBe('provider_overloaded');
  noLeak(result);
 },60_000);

 // Timers ≥ 10 s run 100 times faster in the worker (see `connection`): its 300 s silence limit is 3 s here.
 it('a reply that streams longer than the old fixed 120 s request timeout completes (the limit bounds silence, not length)',async()=>{
  const origin=await fakeAnthropic(async(_request,response,body)=>{
   start(response,JSON.parse(body).model);
   sse(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
   for(let index=0;index<50;index++){sse(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'x'}});await new Promise(resolve=>setTimeout(resolve,100));}
   sse(response,'content_block_stop',{type:'content_block_stop',index:0});
   sse(response,'message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:50}});
   sse(response,'message_stop',{type:'message_stop'});response.end();
  });
  const {runtime,id}=await connection(origin,100);
  const result=await collect(runtime,id);
  expect(result.thrown).toBeUndefined();expect(result.error).toBeUndefined();
  expect(result.events.at(-1)?.type).toBe('done');
 },60_000);

 it('a stream that goes silent is stopped as an idle timeout',async()=>{
  const origin=await fakeAnthropic(async(_request,response,body)=>{
   start(response,JSON.parse(body).model);
   sse(response,'content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
   sse(response,'content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'thinking…'}});
   await new Promise(resolve=>setTimeout(resolve,15_000));response.end();
  });
  const {runtime,id}=await connection(origin,100);
  const result=await collect(runtime,id);
  expect(result.error?.errorMessage).toBe('timeout: stream idle timeout after 300s');
  expect(result.error?.errorCode).toBe('timeout');
 },60_000);

 it('a provider that never sends response headers times out',async()=>{
  const origin=await fakeAnthropic(async(_request,response)=>{await new Promise(resolve=>setTimeout(resolve,15_000));response.end();});
  const {runtime,id}=await connection(origin,100);
  const logs=captureDiagnostics();
  const result=await collect(runtime,id);
  expect(logs()).toHaveLength(1);expect(logs()[0]).toContain('"phase":"awaiting_response"');
  expect(result.error?.errorMessage).toBe('timeout: no response headers within 300s');
  noLeak(result);
 },60_000);

 it('a connection the provider resets is a network failure',async()=>{
  const origin=await fakeAnthropic(async(request)=>{request.socket.destroy();});
  const {runtime,id}=await connection(origin);
  const result=await collect(runtime,id);
  expect(result.error?.errorMessage).toMatch(/^network: /);
  expect(parseProviderFailure(result.error?.errorMessage).code).toBe('provider_network');
 },60_000);

 it('the host stops a worker whose stream stays silent past its own limit',async()=>{
  const origin=await fakeAnthropic(async(_request,response,body)=>{start(response,JSON.parse(body).model);await new Promise(resolve=>setTimeout(resolve,10_000));response.end();});
  const {runtime,id}=await connection(origin,1,1500);
  const result=await collect(runtime,id);
  expect((result.thrown as {code?:string}|undefined)?.code).toBe('provider_timeout');
  expect(String((result.thrown as Error).message)).toBe('stream idle timeout after 2s');
 },60_000);
});

describe('Korean failure text',()=>{
 it.each([
  ['overloaded_error (529): overloaded','모델 공급자 오류: Anthropic 과부하(529, overloaded_error) — 잠시 후 다시 시도하면 됩니다. [provider_overloaded · overloaded]'],
  ['request_too_large (413): request too large','모델 공급자 오류: 요청이 너무 큽니다(413, request_too_large) — 첨부 이미지나 긴 도구 결과를 줄이거나 /compact로 대화를 요약하세요. [provider_request_too_large · request too large]'],
  ['timeout: stream idle timeout after 120s','모델 공급자 오류: 응답 대기 시간 초과(120초) — 응답 스트림이 멈췄습니다. 다시 시도하면 됩니다. [provider_timeout · stream idle timeout after 120s]'],
  ['rate_limit_error (429): rate limited','모델 공급자 오류: Anthropic 사용량·속도 제한(429, rate_limit_error) — 잠시 후 다시 시도하거나 다른 계정을 쓰세요. [provider_rate_limited · rate limited]'],
  ['invalid_request_error (400): prompt is too long (1052311 tokens > 1000000)','모델 공급자 오류: 프롬프트가 너무 깁니다(1052311토큰 > 1000000토큰) (400, invalid_request_error) — /compact로 대화를 요약하거나 새 대화에서 이어 가세요. [provider_invalid_request · prompt is too long (1052311 tokens > 1000000)]'],
  ['network: connection failed (ECONNRESET)','모델 공급자 오류: Anthropic 연결 문제(ECONNRESET) — 연결하지 못했습니다. 잠시 후 다시 시도하면 됩니다. [provider_network · connection failed (ECONNRESET)]'],
 ])('%s',(message,expected)=>{expect(providerFailureText(parseProviderFailure(message),'Anthropic')).toBe(expected);});
 it('an older opaque message is still classified (unknown) and keeps its retryable wording',()=>{
  const failure=parseProviderFailure('Provider returned an error');
  expect(failure.code).toBe('provider_error');
  expect(describeProviderFailure(failure,'Anthropic')).toContain('provider returned an error');
 });
});


describe('ChatGPT account model refusals',()=>{
 it.each([
  `400 {"detail":"The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account."}`,
  `403 {"error":{"type":"permission_error","message":"You do not have access to model gpt-6.2-astra"}}`,
  `400 {"error":{"code":"unsupported_model"}}`,
 ])('is a model fault: %s',message=>{
  const failure=parseProviderFailure(message);
  expect(failure).toMatchObject({type:'not_found_error',reason:expect.stringMatching(/^model not available on this account/)});
  expect(describeProviderFailure(failure,'OpenAI')).toContain('계정에서 이 모델을 쓸 수 없습니다');
 });
});
