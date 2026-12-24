import {createServer,type IncomingMessage,type Server} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {ProviderServiceError,catalogsFromManifests,diagnoseProviderError,safeError,sanitizeModels} from '@agent-os/providers';
import {classifyProviderError,describeProviderFailure,formatProviderFailure,parseProviderFailure} from '@agent-os/providers/provider-errors';
import {providerErrorCategory} from '../../packages/providers/src/error-category.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {loginFailure} from '../../apps/control/src/model-auth-flows.ts';
import {ProviderHealth,faultOf,quarantined} from '../../apps/control/src/provider-health.ts';
import {AccountBalancer,accountWeights} from '../../apps/control/src/native-account-balancer.ts';
import {connectionFault,unservable} from '../../apps/control/src/native-failover.ts';
import {usageOverview,usagesText} from '../../apps/control/src/native-model-overview.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {connectionProblems} from '../../apps/web/src/model-connections.tsx';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';
import {scriptedModel,systemPromptOf,toolResults} from './native-model.ts';

/*
 * One broken provider setting must not take the others down (the 2026-12-12 incident: one Gemini API key connection made every
 * Discord message fail with "Provider operation failed"). Isolation item by item, quarantine of broken connections, failover in
 * the run, and error messages that say what is wrong.
 */

// The body generativelanguage.googleapis.com answered on 2026-12-12 to `GET /v1beta/models` with the key "fixture-not-a-real-key"
// (curl, HTTP 400). Kept verbatim: the classification below is checked against the real shape.
const geminiBadKey={error:{code:400,message:'API key not valid. Please pass a valid API key.',status:'INVALID_ARGUMENT',details:[{'@type':'type.googleapis.com/google.rpc.ErrorInfo',reason:'API_KEY_INVALID',domain:'googleapis.com',metadata:{service:'generativelanguage.googleapis.com'}},{'@type':'type.googleapis.com/google.rpc.LocalizedMessage',locale:'en-US',message:'API key not valid. Please pass a valid API key.'}]}};
// OpenAI https://platform.openai.com/docs/guides/error-codes and Anthropic https://docs.anthropic.com/en/api/errors shapes.
const openAiBadKey={error:{message:'Incorrect API key provided: sk-proj-abc***xyz. You can find your API key at https://platform.openai.com/account/api-keys.',type:'invalid_request_error',param:null,code:'invalid_api_key'}};
const anthropicBadKey={type:'error',error:{type:'authentication_error',message:'invalid x-api-key'}};

describe('provider errors are classified, not hidden',()=>{
 it('names the cause of a failed model reply from the status and the provider code (Gemini, OpenAI, Anthropic)',()=>{
  const cases:[string,Record<string,unknown>][]=[
   ['400 '+JSON.stringify(geminiBadKey),{type:'authentication_error',status:400,code:'provider_auth',reason:'API key invalid (API_KEY_INVALID)'}],
   ['403 '+JSON.stringify({error:{code:403,message:'Method doesn\'t allow unregistered callers',status:'PERMISSION_DENIED'}}),{type:'permission_error',status:403,reason:'permission denied (PERMISSION_DENIED)'}],
   ['404 '+JSON.stringify({error:{code:404,message:'models/gemini-9 is not found for API version v1beta',status:'NOT_FOUND'}}),{type:'not_found_error',status:404,code:'provider_not_found',reason:'model or endpoint not found (NOT_FOUND)'}],
   ['429 '+JSON.stringify({error:{code:429,message:'Resource has been exhausted (e.g. check quota).',status:'RESOURCE_EXHAUSTED'}}),{type:'rate_limit_error',status:429,code:'provider_rate_limited'}],
   ['401 '+JSON.stringify(openAiBadKey),{type:'authentication_error',status:401,code:'provider_auth',reason:'API key invalid (invalid_api_key)'}],
   ['429 '+JSON.stringify({error:{message:'You exceeded your current quota',type:'insufficient_quota',code:'insufficient_quota'}}),{type:'billing_error',status:429,code:'provider_billing',reason:'insufficient quota (insufficient_quota)'}],
   ['404 '+JSON.stringify({error:{message:'The model `gpt-9` does not exist',type:'invalid_request_error',code:'model_not_found'}}),{type:'not_found_error',status:404,reason:'model not found (model_not_found)'}],
   ['401 '+JSON.stringify(anthropicBadKey),{type:'authentication_error',status:401,code:'provider_auth',reason:'authentication failed'}],
  ];
  for(const [message,expected] of cases){
   const failure=classifyProviderError({errorMessage:message});
   expect(failure,message.slice(0,60)).toMatchObject(expected);
   // The worker's form round-trips and never carries the provider's text (here a key fragment and a URL).
   const wire=formatProviderFailure(failure);
   expect(parseProviderFailure(wire)).toEqual(failure);
   expect(wire).not.toMatch(/sk-proj|https?:|not valid|Resource has been/);
  }
  expect(describeProviderFailure(classifyProviderError({errorMessage:'400 '+JSON.stringify(geminiBadKey)}),'Gemini')).toBe('모델 공급자 오류: Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID) — 모델 연결에서 키·권한을 확인하거나 새 키로 다시 연결하세요.');
  expect(describeProviderFailure(classifyProviderError({errorMessage:'401 '+JSON.stringify(openAiBadKey)}),'OpenAI')).toContain('OpenAI: API 키가 올바르지 않습니다 (401 invalid_api_key)');
  // The failover category the worker attaches: a refused key is an auth failure even when Gemini answers 400.
  expect(providerErrorCategory({errorMessage:'400 '+JSON.stringify(geminiBadKey)})).toBe('auth_failed');
  expect(providerErrorCategory({errorMessage:'401 '+JSON.stringify(openAiBadKey)})).toBe('auth_failed');
  expect(providerErrorCategory({errorMessage:'429 '+JSON.stringify({error:{status:'RESOURCE_EXHAUSTED'}})})).toBe('quota_exceeded');
 });

 it('classifies an exception of a provider operation with fixed words only (safeError, loginFailure)',()=>{
  const withStatus=(message:string,extra:Record<string,unknown>)=>Object.assign(new Error(message),extra);
  const table:[unknown,string|undefined,{code:string;message:string}][]=[
   [withStatus('got status: 400 Bad Request. '+JSON.stringify(geminiBadKey),{status:400}),'google',{code:'provider_auth',message:'Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)'}],
   [withStatus('401 Incorrect API key provided: sk-proj-fake123',{status:401,error:openAiBadKey.error}),'openai',{code:'provider_auth',message:'OpenAI: API 키가 올바르지 않습니다 (401 invalid_api_key)'}],
   [withStatus('Forbidden',{status:403}),'anthropic',{code:'provider_auth',message:'Claude: 권한이 없습니다 (403)'}],
   [withStatus('Not Found',{response:{status:404}}),'google',{code:'provider_not_found',message:'Gemini: 모델이나 엔드포인트를 찾을 수 없습니다 (404)'}],
   [Object.assign(new TypeError('fetch failed'),{cause:Object.assign(new Error('getaddrinfo ENOTFOUND generativelanguage.googleapis.com'),{code:'ENOTFOUND'})}),'google',{code:'provider_network',message:'Gemini: 공급자에 연결하지 못했습니다 (ENOTFOUND)'}],
   [new Error('No API provider registered for api: google-unknown-api'),'google',{code:'provider_api_unsupported',message:'Gemini: 이 모델의 API 방식을 런타임이 지원하지 않습니다 (google-unknown-api)'}],
   [z.object({models:z.array(z.object({input:z.array(z.enum(['text','image']))}))}).safeParse({models:[{input:['video']}]}).error,'google',{code:'provider_config_invalid',message:'Gemini: 저장된 설정 형식이 맞지 않습니다 (models.0.input.0)'}],
   [new SyntaxError('Unexpected token } in JSON at position 4'),'meta',{code:'provider_config_invalid',message:'Meta Muse: 저장된 설정 파일의 JSON 형식이 깨졌습니다'}],
   [new TypeError("Cannot read properties of undefined (reading 'x') at https://example.invalid/?key=AIzaSecret"),'google',{code:'provider_request_failed',message:'Gemini: 요청이 실패했습니다 (TypeError)'}],
  ];
  for(const [error,providerId,expected] of table){
   expect(safeError(error,{...providerId?{providerId}:{}})).toEqual(expected);
   expect(JSON.stringify(safeError(error,{providerId}))).not.toMatch(/sk-proj|AIza|example\.invalid|getaddrinfo|Incorrect/);
  }
  // AgentOS's own errors keep their code and message; an AbortError stays a cancellation.
  expect(safeError(new ProviderServiceError('provider_catalog_invalid','Provider returned an invalid model descriptor'))).toEqual({code:'provider_catalog_invalid',message:'Provider returned an invalid model descriptor'});
  expect(safeError(new DOMException('aborted','AbortError'))).toMatchObject({code:'provider_aborted'});
  // The host no longer replaces the worker's reason with the generic "Provider operation failed".
  expect(loginFailure(new ProviderServiceError('provider_auth','Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)'))).toEqual({code:'provider_auth',message:'Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)'});
  expect(loginFailure(new ProviderServiceError('provider_not_configured','x'))).toMatchObject({code:'provider_not_configured'});
  expect(loginFailure(withStatus('boom',{status:401}))).toMatchObject({code:'provider_auth'});
  expect(diagnoseProviderError(new Error('x'),'not a provider id!')).toMatchObject({message:'모델 공급자: 요청이 실패했습니다 (Error)'});
 });
});

describe('isolation item by item',()=>{
 it('keeps the model rows that fit and says why the others were left out',()=>{
  const base={name:'M',api:'google-generative-ai',baseUrl:'https://generativelanguage.googleapis.com/v1beta',reasoning:true,input:['text'],contextWindow:1000,maxTokens:100,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const {models,issues}=sanitizeModels([
   {...base,id:'video',input:['text','image','video']},{...base,id:'audio-pdf',input:['audio','pdf']},{...base,id:'nameless',name:''},
   {...base,id:'video'},{...base,id:'bad-cost',cost:{input:'free'}},{...base,id:'',name:'no id'},'not a row',{...base,id:'no-limits',contextWindow:0,maxTokens:-1},
   {...base,id:'unknown-api',api:'some-future-api'},
  ],'google');
  expect(models.map(model=>[model.id,model.name,model.input])).toEqual([['video','M',['text','image']],['audio-pdf','M',['text']],['nameless','nameless',['text']],['unknown-api','M',['text']]]);
  expect(models.every(model=>model.provider==='google')).toBe(true);
  expect(issues).toEqual([
   {code:'model_duplicate',message:'같은 id의 모델이 두 번 있어 뒤의 것을 뺐습니다',modelId:'video'},
   {code:'model_invalid',message:'모델 정보 형식이 맞지 않아 뺐습니다 (cost)',modelId:'bad-cost'},
   {code:'model_invalid',message:'모델 id가 비어 있어 뺐습니다'},
   {code:'model_invalid',message:'모델 항목이 객체가 아니어서 뺐습니다'},
   {code:'model_invalid',message:'모델 정보 형식이 맞지 않아 뺐습니다 (contextWindow, maxTokens)',modelId:'no-limits'},
  ]);
  expect(sanitizeModels({not:'a list'},'google')).toMatchObject({models:[],issues:[{code:'model_list_invalid'}]});
  expect(sanitizeModels(undefined,'google')).toEqual({models:[],issues:[]});
 });

 it('merges the manifests that parse when another one does not',()=>{
  const catalogs=catalogsFromManifests([{id:5,source:'nowhere'},{id:'google',source:'bundled',modelCatalog:{providers:{google:{api:'google-generative-ai',models:[{id:'gemini-x',name:'Gemini X'}]}}}}]);
  expect([...catalogs.keys()]).toEqual(['google']);
 });
});

describe('quarantine of broken connections',()=>{
 const until=(ms:number)=>new Date(Date.now()+ms).toISOString();
 it('sets a connection (or one model) aside after a fault, clears it on success and after its time',()=>{
  let now=1_000_000;
  const health=new ProviderHealth({ttlMs:60_000,now:()=>now});
  expect(faultOf('auth_failed')).toBe('connection');
  expect(faultOf('provider_request_failed')).toBe('connection');
  expect(faultOf('service_unavailable','모델 공급자 오류: Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID) — … [provider_auth · API key invalid (API_KEY_INVALID)]')).toBe('connection');
  expect(faultOf('invalid_request','authentication_error (400): API key invalid (API_KEY_INVALID)')).toBe('connection');
  expect(faultOf('model_unavailable')).toBe('model');
  expect(faultOf('provider_not_found')).toBe('model');
  for(const code of ['rate_limited','overloaded','timeout','network_error','invalid_request','content_policy','provider_rate_limited','budget_exceeded'])expect(faultOf(code,'x'),code).toBeNull();
  expect(health.fail('a',{code:'overloaded'})).toBeNull();
  expect(health.get('a')).toBeUndefined();
  expect(health.fail('a',{code:'provider_auth',message:'Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)'})).toBe('connection');
  expect(health.get('a')).toMatchObject({state:'quarantined',code:'provider_auth',reason:'Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)'});
  expect(quarantined({health:health.get('a')},'any',now)).toBe(true);
  health.ok('a');
  expect(health.get('a')).toBeUndefined();
  expect(health.fail('b',{code:'model_unavailable',modelId:'m1'})).toBe('model');
  expect(health.get('b')).toMatchObject({models:['m1']});
  expect(quarantined({health:health.get('b')},'m1',now)).toBe(true);
  expect(quarantined({health:health.get('b')},'m2',now)).toBe(false);
  now+=61_000;
  expect(health.get('b')).toBeUndefined();
 });

 it('weighs a quarantined account 0 while another can serve, and still uses it when it is the only one',async()=>{
  const models=[{id:'gemini-4-neon',name:'Gemini 4 Neon'}];
  const sick:RouterConnection={id:'a',label:'Gemini A',providerId:'google',status:'configured',models,health:{state:'quarantined',code:'provider_auth',reason:'Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)',since:new Date().toISOString(),until:until(600_000)}};
  const well:RouterConnection={id:'b',label:'Gemini B',providerId:'google',status:'configured',models};
  const rows=accountWeights([sick,well],{model:'gemini-4-neon'});
  expect(rows.map(row=>[row.connectionId,row.blocked,row.weight>0])).toEqual([['a','quarantined',false],['b',null,true]]);
  // A quarantine of another model on the account does not block this one.
  expect(accountWeights([{...sick,health:{...sick.health!,models:['gemini-4-carbon']}}],{model:'gemini-4-neon'})[0]!.blocked).toBeNull();
  const balancer=new AccountBalancer();
  for(let i=0;i<4;i++)expect((await balancer.pick([sick,well],{connectionId:'a',model:'gemini-4-neon'}))!.connection.id).toBe('b');
  expect(await balancer.pick([sick],{connectionId:'a',model:'gemini-4-neon'})).toMatchObject({connection:{id:'a'},reason:'only',allBlocked:{}});
  // Failover's view: a binding is unservable only when every account offering it is set aside; provider_not_configured counts only for a broken connection.
  expect(unservable([sick,well],{connectionId:'a',model:'gemini-4-neon'})).toBeNull();
  expect(unservable([sick],{connectionId:'a',model:'gemini-4-neon'})).toContain('API_KEY_INVALID');
  expect(unservable([well],{connectionId:'gone-0000',model:'x'})).toContain('gone-000');
  expect(connectionFault([well],{connectionId:'b',model:'gemini-4-neon'},{errorCode:'provider_not_configured',errorMessage:'에이전트가 꺼졌습니다.'})).toBeNull();
  expect(connectionFault([sick],{connectionId:'a',model:'gemini-4-neon'},{errorCode:'provider_not_configured',errorMessage:'x'})).toBe('connection');
  // /usages and the status bar say why.
  const usages=usageOverview([sick,well],{current:{connectionId:'b',model:'gemini-4-neon'}});
  expect(usages.providers[0]!.accounts[0]).toMatchObject({connectionId:'a',issue:expect.stringContaining('연결 문제로 잠시 제외')});
  expect(usagesText(usages)).toContain('⚠ 연결 문제로 잠시 제외');
  // The connection screen lists the quarantine and every isolated issue on the card.
  expect(connectionProblems({health:sick.health,issues:[{code:'model_invalid',message:'모델 정보 형식이 맞지 않아 뺐습니다 (cost)',modelId:'bad-cost'}]})).toEqual([
   expect.stringMatching(/^다른 계정·모델로 잠시 대신 처리 \((?:오전 |오후 )?\d\d:\d\d까지\): Gemini: API 키가 올바르지 않습니다 \(400 API_KEY_INVALID\)$/),'bad-cost: 모델 정보 형식이 맞지 않아 뺐습니다 (cost)',
  ]);
 });
});

// ---- the real connection service and worker against a Gemini stand-in ----
interface Seen {path:string;googleKey?:string;/** The request declares tools: an agent turn (a background title request has none). */tools:boolean}
const servers:Server[]=[],services:{close():Promise<void>}[]=[],roots:string[]=[];
let fixtureDb:IntegrationFixture|undefined;
afterEach(async()=>{
 for(const service of services.splice(0))await service.close();
 for(const server of servers.splice(0)){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
 for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
 await fixtureDb?.close();fixtureDb=undefined;
},60000);
/** Stands in for generativelanguage.googleapis.com: the key "fixture-not-a-real-key" gets the real API_KEY_INVALID answer. */
async function gemini({busyTitles=false}:{busyTitles?:boolean}={}){
 const seen:Seen[]=[];
 const server=createServer(async(request:IncomingMessage,response)=>{
  let body='';for await(const chunk of request)body+=String(chunk);
  const key=request.headers['x-goog-api-key'] as string|undefined;
  seen.push({path:request.url!,...key?{googleKey:key}:{},tools:body.includes('functionDeclarations')});
  // The background title request of a new conversation goes to the requested (refused) connection at the same time as the agent's
  // turn; it is told the service is busy (not the connection's fault), so the turn is what finds the refused key, deterministically.
  if(busyTitles&&key==='fixture-not-a-real-key'&&!body.includes('functionDeclarations')){response.statusCode=503;response.setHeader('content-type','application/json');response.end(JSON.stringify({error:{code:503,message:'The model is overloaded.',status:'UNAVAILABLE'}}));return;}
  if(request.url?.includes(':streamGenerateContent')){
   if(key==='fixture-not-a-real-key'){response.statusCode=400;response.setHeader('content-type','application/json');response.end(JSON.stringify(geminiBadKey));return;}
   response.setHeader('content-type','text/event-stream');
   response.end('data: '+JSON.stringify({candidates:[{content:{role:'model',parts:[{text:'Gemini fixture reply'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:3,candidatesTokenCount:4,totalTokenCount:7}})+'\n\n');return;
  }
  response.statusCode=404;response.end('{}');
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');servers.push(server);
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return {seen,origin:`http://127.0.0.1:${address.port}`};
}
const authority={assertCurrent:async()=>{}};
async function connectionService(options:{quarantineMs?:number}={}){
 const root=await mkdtemp(join(tmpdir(),'agent-os-isolation-'));roots.push(root);
 const models=new ModelConnectionService(join(root,'providers'),options);services.push(models);
 return {models,providers:join(root,'providers')};
}
async function connectWithKey(models:ModelConnectionService,baseUrl:string,key:string,name:string){
 const started=await models.start({providerId:'google',methodId:'api-key',name,config:{providerConfig:{baseUrl,models:[]},allowPrivateNetwork:true}},'owner:fixture','session:fixture',authority);
 let snapshot=await models.flow(started.id,'owner:fixture','session:fixture');
 await vi.waitFor(async()=>{snapshot=await models.flow(started.id,'owner:fixture','session:fixture');expect(snapshot.state).not.toBe('running');},{timeout:60000,interval:100});
 await models.reply(started.id,'owner:fixture','session:fixture',{promptId:snapshot.prompt!.id,value:key});
 await vi.waitFor(async()=>{snapshot=await models.flow(started.id,'owner:fixture','session:fixture');expect(['succeeded','failed','cancelled']).toContain(snapshot.state);},{timeout:60000,interval:100});
 expect(snapshot).toMatchObject({state:'succeeded'});
 return snapshot.connectionId!;
}
/** Two damaged connection files next to the healthy ones: one that is not JSON, one of another schema. */
async function damage(providers:string){
 const notJson=randomUUID(),foreign=randomUUID();
 for(const [id,text] of [[notJson,'{"id":'],[foreign,JSON.stringify({id:foreign,providerId:'google',label:'Old Gemini',status:'connected',models:'all'})]] as const){
  await mkdir(join(providers,id),{recursive:true,mode:0o700});await writeFile(join(providers,id,'connection.json'),text,{mode:0o600});
 }
 return {notJson,foreign};
}
const streamOnce=async(models:ModelConnectionService,connectionId:string)=>{
 const events=[];
 for await(const event of models.streamApproved(connectionId,'gemini-4-neon',{context:{systemPrompt:'Fixture system',messages:[{role:'user',content:'Fixture prompt',timestamp:Date.now()}]},options:{maxTokens:64}},{signal:new AbortController().signal,...authority}))events.push(event);
 return events;
};

describe('isolation and quarantine with the real connection service (Gemini stand-in)',()=>{
 it('lists damaged connection files as disconnected with a reason, streams on the healthy key, classifies the refused key and sets it aside until it works',async()=>{
  const {seen,origin}=await gemini(),{models,providers}=await connectionService();
  const healthy=await connectWithKey(models,origin+'/v1beta','fixture-gemini-key-healthy','Gemini healthy');
  const refused=await connectWithKey(models,origin+'/v1beta','fixture-not-a-real-key','Gemini refused');
  const {notJson,foreign}=await damage(providers);
  // A stored model list with rows the runtime cannot use (video input, an empty name, a repeated id, a limit that is not a number).
  const file=join(providers,healthy,'connection.json'),row=JSON.parse(await readFile(file,'utf8')) as {models:Record<string,unknown>[]};
  row.models.push({...row.models[0]!,id:'gemini-video',input:['text','video','audio']},{...row.models[0]!,id:'gemini-empty-name',name:''},{...row.models[0]!},{...row.models[0]!,id:'gemini-broken',maxTokens:'many'});
  await writeFile(file,JSON.stringify(row),{mode:0o600});
  const listed=(await models.connections()).items;
  expect(listed.find(item=>item.id===healthy)).toMatchObject({status:'configured',issues:expect.arrayContaining([expect.objectContaining({code:'model_duplicate'}),expect.objectContaining({code:'model_invalid',modelId:'gemini-broken'})])});
  expect(listed.find(item=>item.id===healthy)!.models.find(model=>model.id==='gemini-video')?.input).toEqual(['text']);
  expect(listed.find(item=>item.id===notJson)).toMatchObject({status:'disconnected',models:[],issues:[{code:'provider_connection_unreadable',message:expect.stringContaining('JSON')}]});
  expect(listed.find(item=>item.id===foreign)).toMatchObject({status:'disconnected',providerId:'google',label:'Old Gemini',issues:[{code:'provider_connection_unreadable',message:expect.stringContaining('status')}]});
  expect(JSON.stringify(listed)).not.toContain('fixture-not-a-real-key');
  // The refused key: a classified error event (never the provider's text), and the connection is set aside with the reason.
  const failed=await streamOnce(models,refused);
  const error=failed.find(event=>event.type==='error') as {error:{errorMessage?:string;errorCode?:string}}|undefined;
  // The runtime's code stays as it is (Gemini's status, as pi-ai reports Anthropic's HTTP status); the message says what it means.
  expect(error?.error).toMatchObject({errorMessage:'authentication_error (400): API key invalid (API_KEY_INVALID)',errorCode:'INVALID_ARGUMENT'});
  expect(seen.at(-1)).toMatchObject({googleKey:'fixture-not-a-real-key'});
  const sick=(await models.connections()).items.find(item=>item.id===refused)!;
  expect(sick).toMatchObject({status:'configured',health:{state:'quarantined',code:'provider_auth',reason:expect.stringContaining('Gemini: API 키가 올바르지 않습니다 (400 API_KEY_INVALID)')}});
  // The healthy key still works, also while the others are broken.
  const ok=await streamOnce(models,healthy);
  expect(ok.at(-1)).toMatchObject({type:'done'});
  expect((await models.connections()).items.find(item=>item.id===healthy)).not.toHaveProperty('health');
  // A damaged connection is a clean refusal, not a crash, and is set aside too; disconnecting it keeps the file aside.
  await expect(streamOnce(models,notJson)).rejects.toMatchObject({code:'provider_not_configured'});
  expect(models.health.get(notJson)).toMatchObject({code:'provider_not_configured'});
  await models.disconnect(foreign,authority);
  expect((await models.connections()).items.some(item=>item.id===foreign)).toBe(false);
 },180000);

 it('runs the agent on the healthy account when the default one refuses its key, and on the default when a conversation points at a damaged connection',async()=>{
  const {seen,origin}=await gemini({busyTitles:true}),{models,providers}=await connectionService();
  const healthy=await connectWithKey(models,origin+'/v1beta','fixture-gemini-key-healthy','Gemini healthy');
  const refused=await connectWithKey(models,origin+'/v1beta','fixture-not-a-real-key','Gemini refused');
  const {notJson}=await damage(providers);
  fixtureDb=await integrationFixture();
  const f=fixtureDb,workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:models as unknown as NativeModels,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
  services.unshift(agent);await agent.start();
  // The default model is on the refused key; the healthy key is another account of the same provider.
  await agent.updateConfig({enabled:true,connectionId:refused,model:'gemini-4-neon',restrictToWorkspace:false});
  // The old router's order (the default's own account first), so the first request meets the refused key deterministically.
  await agent.balancer.update({mode:'priority'});
  const ask=async(sessionId:string,message:string)=>agent.completion((await agent.submit(sessionId,{message,idempotencyKey:message})).runId,AbortSignal.timeout(60_000));
  const first=await agent.createSession({});
  expect(await ask(first.id,'안녕')).toMatchObject({state:'succeeded',finalText:'Gemini fixture reply'});
  // Agent turns only: the first title is written in the background on the requested connection (small model, then its own).
  const keys=()=>seen.filter(item=>item.tools).map(item=>item.googleKey);
  expect(keys()).toContain('fixture-not-a-real-key');
  expect(keys().at(-1)).toBe('fixture-gemini-key-healthy');
  const switched=(await agent.detail(first.id)).events.filter(event=>event.type==='run.failover').map(event=>event.payload);
  expect(switched).toMatchObject([{kind:'connection',change:'account',to:{connectionId:healthy},text:'⚠️ Gemini refused 연결에 문제가 있어 Gemini healthy 계정으로 대신 답합니다'}]);
  // The refused key is set aside now: the next conversations go straight to the healthy account.
  const before=keys().length;
  for(const message of ['둘','셋'])expect(await ask((await agent.createSession({})).id,message)).toMatchObject({state:'succeeded'});
  expect(keys().slice(before).every(key=>key==='fixture-gemini-key-healthy')).toBe(true);
  // A conversation whose own model points at the damaged connection file still answers, on the default model's healthy account.
  const pinned=await agent.createSession({});
  await f.db.sql`UPDATE native_sessions SET connection_id=${notJson},model=${'gemini-4-neon'} WHERE id=${pinned.id}`;
  expect(await agent.blocker(pinned.id)).toBeNull();
  expect(await ask(pinned.id,'넷')).toMatchObject({state:'succeeded',finalText:'Gemini fixture reply'});
  expect((await agent.detail(pinned.id)).events.filter(event=>event.type==='run.failover').map(event=>event.payload)).toMatchObject([{kind:'connection',to:{model:'gemini-4-neon'}}]);
 },240000);
});

describe('expired sign-in with the real connection service',()=>{
 it.each(['main','named','tier','pinned'] as const)('reproduces an expired sign-in during a %s run',async(mode)=>{
  const {origin}=await gemini(),{models,providers}=await connectionService();
  const expired=await connectWithKey(models,origin+'/v1beta','unit-expired','Expired sign-in');
  const healthy=await connectWithKey(models,origin+'/v1beta','unit-healthy','Healthy sign-in');
  for(const id of [expired,healthy]){
   const path=join(providers,id,'connection.json'),row=JSON.parse(await readFile(path,'utf8'));
   row.methodId='oauth';
   row.profiles[0].credential={type:'oauth',provider:'google',access:'unit-access',refresh:'unit-refresh',expires:id===expired?0:Date.now()+3600_000};
   await writeFile(path,JSON.stringify(row));
  }
  const model='gemini-4-neon',listed=await models.models(expired);
  fixtureDb=await integrationFixture();const f=fixtureDb,workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  await writeEagerTools(f.store,['spawn_agent','wait_agent']);
  if(mode==='pinned')await f.store.set('subagent-models.json',JSON.stringify({standard:[{connectionId:expired,model,provider:'google',billing:'subscription'}]}));
  let childId:string|undefined,spawnResult:string|undefined;
  const script=scriptedModel(request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'fixture child',isolation:'none',...mode==='named'?{model}:{tier:'standard'}}}]};
   spawnResult=results.find(item=>item.name==='spawn_agent')?.text;
   childId=/agent ([0-9a-f-]{36})/.exec(results.find(item=>item.name==='spawn_agent')?.text??'')?.[1];
   if(childId&&!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:childId,timeoutMs:20000}}]};
   return {text:'parent finished'};
  },listed.items);
  const attempts:string[]=[];
  const api:NativeModels={connections:()=>models.connections(),models:id=>models.models(id),async *streamApproved(id,modelId,request,auth,limit){
   const prompt=systemPromptOf(request);
   if(prompt.startsWith('You write the title'))return yield* script.api.streamApproved(id,modelId,{...request,options:{...request.options,maxTokens:1024}},auth,limit);
   if(mode!=='main'&&!prompt.includes('agent started by AgentOS Agent'))return yield* script.api.streamApproved(id,modelId,{...request,options:{...request.options,maxTokens:1024}},auth,limit);
   attempts.push(id);yield* models.streamApproved(id,modelId,request,auth,limit);
  }};
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async()=>{},failover:{backoffMs:[0]}});
  services.unshift(agent);await agent.start();
  await agent.updateConfig({enabled:true,connectionId:expired,model,restrictToWorkspace:false});
  await agent.balancer.update({mode:'priority'});
  const session=await agent.createSession({});
  const accepted=await agent.submit(session.id,{message:'run fixture',idempotencyKey:'fixture'});
  const main=await agent.completion(accepted.runId,AbortSignal.timeout(60_000));
  if(mode!=='main')expect(childId,spawnResult??main.errorMessage??'missing spawn result').toBeDefined();
  const result=mode==='main'?main:await agent.completion(childId!,AbortSignal.timeout(60_000));
  expect(attempts[0]).toBe(expired);
  if(mode==='pinned'){
   expect(result).toMatchObject({state:'failed',errorMessage:expect.stringMatching(/Expired sign-in.*설정 → 모델 연결/)});
   expect(await f.db.sql`SELECT error_code FROM native_runs WHERE id=${childId!}`).toEqual([{error_code:'provider_reauthentication_required'}]);
   expect(attempts).toEqual([expired]);
  }else{
   expect(result).toMatchObject({state:'succeeded',finalText:'Gemini fixture reply'});
   expect(attempts).toEqual([expired,healthy]);
  }
  expect((await models.connections()).items.find(item=>item.id===expired)?.health).toMatchObject({state:'reauthentication_required'});
 },180000);
});
