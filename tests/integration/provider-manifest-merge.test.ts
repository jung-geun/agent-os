import {modelAccessRefusalMs,modelAccessState,openAIAstra} from '@agent-os/contracts/openai-model-access';
import {pickTierModel} from '../../apps/control/src/native-model-router.ts';
import {recordCodexAstraAccess} from '@agent-os/providers/openai-model-access';
import type {StoredConnection} from '@agent-os/providers';
import {afterEach,describe,expect,it} from 'vitest';
import {createServer,type IncomingHttpHeaders} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {groupProviders,selectorModelOptions,sortModels} from '@agent-os/contracts/model-catalog';
import {supportedEfforts} from '@agent-os/contracts/native-agent';
import {ProviderCatalogRuntime,catalogsFromManifests,claudeModelsAboveRuntime,effectiveClaudeCodeVersion,manifestCatalogFor,mergeManifestModels,storedTransport,type ManifestProviderCatalog,type Model} from '@agent-os/providers';

type Row=Model&{status?:string;replacedBy?:string};
const cost=(input:number,output:number,cacheRead=0,cacheWrite=0)=>({input,output,cacheRead,cacheWrite});
const ANTHROPIC='https://api.anthropic.com',CODEX='https://chatgpt.com/backend-api/codex';
const claude=(id:string,name:string,price=cost(5,25,0.5,6.25),extra:Partial<Row>={}):Row=>({id,name,provider:'anthropic',api:'anthropic-messages',baseUrl:ANTHROPIC,reasoning:true,input:['text','image'],contextWindow:1000000,maxTokens:128000,cost:price,...extra});
/** The pinned OpenClaw 2026.10.9 Anthropic plugin catalog, i.e. what a Claude subscription connection lists today. */
const pluginClaude:Row[]=[
 claude('claude-haiku-5-5','Claude Haiku 5.5',cost(0.1,0.5,0.01,0.125)),claude('claude-opus-5-5','Claude Opus 5.5',cost(4,20,0.2,5)),
 claude('claude-fable-5-1','Claude Fable 5.1',cost(10,50,0.25,12.5)),claude('claude-fable-5','Claude Fable 5',cost(10,50,1,12.5)),
 claude('claude-opus-5','Claude Opus 5'),claude('claude-sonnet-5-5','Claude Sonnet 5.5',cost(2,10,0.1,2.5)),claude('claude-sonnet-5','Claude Sonnet 5',cost(2,10,0.2,2.5)),
 claude('claude-mythos-5','Claude Mythos 5',cost(10,50,1,12.5)),claude('claude-opus-4-8','Claude Opus 4.8',cost(5,25,0.5,6.25),{status:'deprecated'}),
 claude('claude-haiku-4-5','Claude Haiku 4.5',cost(1,5,0.1,1.25),{contextWindow:200000,maxTokens:64000}),
];
const codex=(id:string,name:string,extra:Partial<Row>={}):Row=>({id,name,provider:'openai',api:'openai-chatgpt-responses',baseUrl:CODEX,reasoning:true,input:['text','image'],contextWindow:1050000,maxTokens:128000,cost:cost(0,0),...extra});
/** The pinned OpenAI plugin's ChatGPT-account (Codex) static catalog. */
const pluginCodex:Row[]=[
 codex('gpt-5.6-sol','GPT-5.6 Sol',{contextWindow:372000,contextTokens:272000}),codex('gpt-5.5','GPT-5.5',{status:'deprecated'}),codex('gpt-5.5-pro','gpt-5.5-pro',{status:'deprecated'}),
 codex('gpt-5.4','GPT-5.4'),codex('gpt-5.4-pro','GPT-5.4 Pro'),codex('gpt-5.4-mini','GPT-5.4 Mini',{contextWindow:400000}),codex('gpt-5.4-nano','GPT-5.4 Nano',{contextWindow:400000}),
];

const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const step of cleanup.splice(0).reverse())await step();});
async function privateRoot(claudeCodeVersion?:string){
 const root=await mkdtemp(join(tmpdir(),'agent-os-manifest-merge-'));
 const runtime=new ProviderCatalogRuntime({privateRoot:join(root,'providers'),claudeCodeVersion:async()=>claudeCodeVersion});
 cleanup.push(async()=>{await runtime.close();await rm(root,{recursive:true,force:true});});
 // Test-only preload for the provider worker: host names other than the loopback fixture do not resolve, so the real plugin's
 // live discovery (api.anthropic.com) fails closed instead of reaching the network.
 const offline=join(root,'offline.mjs');
 await writeFile(offline,`import dns from 'node:dns';
const allowed=new Set(['127.0.0.1','localhost','::1']);
const fail=host=>Object.assign(new Error('getaddrinfo ENOTFOUND '+host),{code:'ENOTFOUND',hostname:host});
const lookup=dns.lookup;dns.lookup=function(host,options,callback){if(typeof options==='function'){callback=options;options={};}if(!allowed.has(host)){process.nextTick(()=>callback(fail(host)));return;}return lookup.call(this,host,options,callback);};
const plookup=dns.promises.lookup;dns.promises.lookup=async(host,options)=>{if(!allowed.has(host))throw fail(host);return plookup(host,options);};\n`);
 return {root:join(root,'providers'),runtime,offline};
}
async function store(root:string,row:Record<string,unknown>){
 const id=randomUUID();await mkdir(join(root,id),{recursive:true,mode:0o700});
 await writeFile(join(root,id,'connection.json'),JSON.stringify({id,label:'Fixture',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{},profiles:[],config:{},...row}),{mode:0o600});
 return id;
}
const ids=(models:readonly {id:string}[])=>models.map(m=>m.id);

describe('first-party manifest models merged into plugin catalogs',()=>{
 it('adds the manifest models a Claude subscription connection lacks, with the connection transport and manifest names',async()=>{
  const catalog=await manifestCatalogFor('anthropic');
  const merged=mergeManifestModels({providerId:'anthropic',models:pluginClaude,catalog,transport:{api:'anthropic-messages',baseUrl:ANTHROPIC}}) as Row[];
  for(const id of ['claude-fable-5-2','claude-mythos-5-2','claude-mythos-5-1','claude-opus-4-7','claude-opus-4-6','claude-sonnet-4-6','claude-opus-4-5'])expect(ids(merged)).toContain(id);
  expect(new Set(ids(merged)).size).toBe(merged.length);
  for(const [id,input,output] of [['claude-opus-5-6',4,20],['claude-sonnet-5-6',2,10]] as const)expect(merged.find(m=>m.id===id)).toMatchObject({api:'anthropic-messages',baseUrl:ANTHROPIC,contextWindow:1000000,maxTokens:128000,cost:{input,output}});
  const fable=merged.find(m=>m.id==='claude-fable-5-2')!;
  expect(fable).toMatchObject({name:'Claude Fable 5.2',provider:'anthropic',api:'anthropic-messages',baseUrl:ANTHROPIC,reasoning:true,contextWindow:1000000,cost:{input:8,output:40}});
  expect(supportedEfforts(fable)).toContain('xhigh');
  expect(merged.find(m=>m.id==='claude-opus-4-8')).toMatchObject({status:'deprecated',replacedBy:'claude-opus-5'});
  expect(merged.find(m=>m.id==='claude-opus-4-5')).toMatchObject({status:'deprecated',replacedBy:'claude-opus-5-5'});
  expect(sortModels(merged).slice(0,4).map(m=>m.name)).toEqual(['Claude Opus 5.6','Claude Sonnet 5.6','Claude Opus 5.5','Claude Sonnet 5.5']);
 });
 it('keeps a ChatGPT-account route: inherits Codex transport, keeps route capacity, drops models retired from that route',async()=>{
  const catalog=await manifestCatalogFor('openai');
  const merged=mergeManifestModels({providerId:'openai',models:pluginCodex,catalog,transport:{api:'openai-chatgpt-responses',baseUrl:CODEX}}) as Row[];
  // The manifest retires GPT-5.4 and GPT-5.4 Mini from chatgpt.com only.
  expect(ids(merged)).not.toContain('gpt-5.4');expect(ids(merged)).not.toContain('gpt-5.4-mini');
  for(const id of ['gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-astra','gpt-5.6-terra'])expect(merged.find(m=>m.id===id)).toMatchObject({api:'openai-chatgpt-responses',baseUrl:CODEX,provider:'openai'});
  expect(merged.find(m=>m.id==='gpt-5.6-sol')).toMatchObject({contextWindow:372000,api:'openai-chatgpt-responses'});
  expect(merged.find(m=>m.id==='gpt-5.4-nano')).toMatchObject({status:'deprecated',replacedBy:'gpt-6-luna'});
  // The same model ids stay on the Platform route, where only codex-spark is suppressed.
  const platform=mergeManifestModels({providerId:'openai',models:[],catalog});
  expect(ids(platform)).toContain('gpt-5.4');expect(platform.find(m=>m.id==='gpt-6.2-sol')?.baseUrl).toBe('https://api.openai.com/v1');
 });
 it('drops retired models, keeps deprecated ones marked, and overrides metadata without touching transport',()=>{
  const catalog:ManifestProviderCatalog=catalogsFromManifests([{id:'fixture',source:'bundled',modelCatalog:{providers:{fixture:{api:'anthropic-messages',baseUrl:'https://fixture.example',models:[
   {id:'old-model',name:'Old',status:'retired',reasoning:false,input:['text'],contextWindow:1000,maxTokens:100,cost:cost(1,1)},
   {id:'kept-model',name:'Kept Model 2',status:'deprecated',replacedBy:'new-model',reasoning:true,input:['text','image'],contextWindow:400000,contextTokens:200000,maxTokens:64000,cost:cost(3,15),thinkingLevelMap:{xhigh:'xhigh'},compat:{supportedReasoningEfforts:['low','high'],codeMode:'manifest'}},
   {id:'new-model',name:'New Model',reasoning:true,input:['text'],contextWindow:200000,maxTokens:32000},
  ]}}}}]).get('fixture')!;
  const plugin=(id:string):Row=>({id,name:id,provider:'fixture',api:'openai-completions',baseUrl:'https://fixture.example',headers:{'x-route':'plugin'},compat:{supportsStore:false,supportedReasoningEfforts:['medium']} as Model['compat'],reasoning:false,input:['text'],contextWindow:8000,maxTokens:1000,cost:cost(9,9)});
  const merged=mergeManifestModels({providerId:'fixture',models:[plugin('old-model'),plugin('kept-model')],catalog,transport:{api:'openai-completions',baseUrl:'https://proxy.fixture.example',headers:{'x-route':'provider'}}}) as Row[];
  expect(ids(merged)).toEqual(['kept-model','new-model']);
  const kept=merged[0]!;
  expect(kept).toMatchObject({name:'Kept Model 2',status:'deprecated',replacedBy:'new-model',reasoning:true,input:['text','image'],contextWindow:400000,contextTokens:200000,maxTokens:64000,cost:cost(3,15),thinkingLevelMap:{xhigh:'xhigh'},
   api:'openai-completions',baseUrl:'https://fixture.example',headers:{'x-route':'plugin'}});
  expect(kept.compat).toEqual({supportsStore:false,supportedReasoningEfforts:['low','high']});
  expect(merged[1]).toMatchObject({id:'new-model',api:'openai-completions',baseUrl:'https://proxy.fixture.example',headers:{'x-route':'provider'},cost:cost(0,0)});
  expect(merged[1]).not.toHaveProperty('status');
 });
 it('shows manifest models on an existing stored connection at read time, and resolves them, without reconnecting',async()=>{
  const {root,runtime}=await privateRoot();
  const stored=pluginClaude.slice(0,3);
  const id=await store(root,{providerId:'anthropic',methodId:'import-oauth',models:stored});
  const models=await runtime.models(id) as Row[];
  expect(ids(models).slice(0,3)).toEqual(ids(stored));
  expect(models.find(m=>m.id==='claude-opus-5-5')?.cost).toEqual(cost(4,20,0.2,5));
  expect(models.find(m=>m.id==='claude-sonnet-4-6')).toMatchObject({name:'Claude Sonnet 4.6',baseUrl:ANTHROPIC,api:'anthropic-messages'});
  expect(models.find(m=>m.id==='claude-opus-4-8')).toMatchObject({status:'deprecated',replacedBy:'claude-opus-5'});
  expect(await runtime.resolveModel(id,'claude-fable-5-2')).toMatchObject({id:'claude-fable-5-2',name:'Claude Fable 5.2'});
  // The stored file itself is not rewritten by reading.
  expect(JSON.parse(await readFile(join(root,id,'connection.json'),'utf8')).models).toHaveLength(3);
  // A connection whose discovery listed nothing (never discovered, or rejected) is not papered over.
  const empty=await store(root,{providerId:'anthropic',methodId:'import-oauth',models:[]});
  expect(await runtime.models(empty)).toEqual([]);
  // Providers outside the first-party manifests keep exactly their stored list.
  const other=await store(root,{providerId:'ollama',methodId:'no-auth',models:[{...pluginClaude[0]!,id:'fixture-local:latest',provider:'ollama'}]});
  expect(ids(await runtime.models(other))).toEqual(['fixture-local:latest']);
 });
 it('lists a manifest model missing from a stored ChatGPT-account list on the Codex route even when the config route names the API-key api',async()=>{
  const {root,runtime}=await privateRoot();
  const id=await store(root,{providerId:'openai',methodId:'oauth',models:pluginCodex,config:{models:{providers:{openai:{api:'openai-responses',baseUrl:'https://api.openai.com/v1',models:[]}}}}});
  const models=await runtime.models(id) as Row[];
  for(const added of ['gpt-6.2-astra','gpt-6.2-sol','gpt-6-luna'])expect(models.find(m=>m.id===added)).toMatchObject({api:'openai-chatgpt-responses',baseUrl:CODEX,provider:'openai'});
  expect(models.every(m=>m.api==='openai-chatgpt-responses')).toBe(true);
  expect(await runtime.resolveModel(id,'gpt-6.2-astra')).toMatchObject({api:'openai-chatgpt-responses'});
  // An API-key connection (stored list on the API route) keeps the API-key api.
  const key=await store(root,{providerId:'openai',methodId:'api-key',models:[{...pluginCodex[0]!,api:'openai-responses',baseUrl:'https://api.openai.com/v1'}],config:{models:{providers:{openai:{api:'openai-responses',baseUrl:'https://api.openai.com/v1',models:[]}}}}});
  expect((await runtime.models(key) as Row[]).find(m=>m.id==='gpt-6.2-astra')).toMatchObject({api:'openai-responses'});
 });
 it('puts every OpenAI model of a ChatGPT-account connection on the Codex route, with or without a config route',async()=>{
  const {root,runtime}=await privateRoot();
  const manifest=ids(mergeManifestModels({providerId:'openai',models:[],catalog:await manifestCatalogFor('openai')}));
  for(const id of ['gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6-luna','gpt-6-astra','gpt-6.1-sol','gpt-6-sol','gpt-5.6-luna'])expect(manifest).toContain(id);
  // A sign-in as connect stores it (no config route), and one whose config names the API-key route.
  for(const config of [{},{models:{providers:{openai:{api:'openai-responses',baseUrl:'https://api.openai.com/v1',models:[]}}}}]){
   const id=await store(root,{providerId:'openai',methodId:'oauth',models:pluginCodex,config});
   const models=await runtime.models(id) as Row[];
   for(const model of models)expect(model,model.id).toMatchObject({api:'openai-chatgpt-responses',baseUrl:CODEX,provider:'openai'});
   for(const wanted of ['gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6-luna'])expect(await runtime.resolveModel(id,wanted)).toMatchObject({api:'openai-chatgpt-responses',baseUrl:CODEX});
   // gpt-6.3-astra is not on this route: only an API key lists it.
   await expect(runtime.resolveModel(id,'gpt-6.3-astra')).rejects.toMatchObject({code:'model_unavailable'});
  }
 });
 it('filters a stale Astra row before grouping accounts or starting a worker, while keeping a separately listed API model',async()=>{
  const {root,runtime}=await privateRoot();
  const astra=codex('gpt-6.3-astra','GPT-6.3 Astra');
  const sub=await store(root,{providerId:'openai',methodId:'oauth',models:[{...astra,api:'openai-responses',baseUrl:'https://api.openai.com/v1'},...pluginCodex]});
  const key=await store(root,{providerId:'openai',methodId:'api-key',models:[{...astra,api:'openai-responses',baseUrl:'https://api.openai.com/v1'}]});
  const alsoSub=await store(root,{providerId:'openai',methodId:'oauth',models:[astra,...pluginCodex]});
  const catalog=await runtime.modelsChecked(sub);
  expect(ids(catalog.models)).not.toContain(astra.id);
  expect(catalog.issues).toContainEqual({code:'openai_model_unconfirmed',modelId:astra.id,message:expect.stringContaining('모델 목록에 없다고 해서 구독에 없는 것은 아닙니다')});
  const connections=await Promise.all((await runtime.connections()).map(async item=>({...item,models:await runtime.models(item.id)})));
  const group=groupProviders(connections)[0]!;
  expect(selectorModelOptions(group,sub).filter(option=>option.model.id===astra.id)).toMatchObject([{scope:'openai-api',connectionId:key,accounts:[{id:key}]}]);
  const stale=runtime.stream(alsoSub,astra.id,{messages:[]},{},{assertCurrent:async()=>{throw new Error('worker must not start');}});
  await expect(stale[Symbol.asyncIterator]().next()).rejects.toThrow(/GPT-6.3 Astra/);
  expect(ids(JSON.parse(await readFile(join(root,alsoSub,'connection.json'),'utf8')).models)).toContain(astra.id);
 });
 it('accepts only an explicit ready listing for the same Codex account',async()=>{
  const {root,runtime}=await privateRoot();
  const astra=codex('gpt-6.3-astra','GPT-6.3 Astra');
  const id=await store(root,{providerId:'openai',methodId:'oauth',models:[astra,...pluginCodex],profiles:[{profileId:'openai:fixture',credential:{type:'oauth',provider:'openai',access:'fixture',refresh:'fixture',expires:Date.now()+60000}}]});
  const file=join(root,id,'connection.json'),row=JSON.parse(await readFile(file,'utf8')) as StoredConnection;
  const live={api:astra.api,models:[astra]},ready={provider:'openai',status:'ready',listedModelIds:[astra.id]};
  recordCodexAstraAccess(row,live,[{...ready,profileId:'openai:different'}]);
  expect(row.codexAstraConfirmed).toBeUndefined();
  recordCodexAstraAccess(row,live,[{...ready,profileId:'openai:fixture',status:'unconfirmed'}]);
  expect(row.codexAstraConfirmed).toBeUndefined();
  recordCodexAstraAccess(row,live,[{...ready,profileId:'openai:fixture'}]);
  await writeFile(file,JSON.stringify(row));
  expect((await runtime.modelsChecked(id)).models).toContainEqual(expect.objectContaining({id:astra.id,api:astra.api}));
  recordCodexAstraAccess(row,undefined,undefined);
  expect(row.codexAstraConfirmed).toBeUndefined();
 });
 it('streams a manifest-only GPT model of a ChatGPT sign-in through the pinned plugin to the Codex responses endpoint, to the end',async()=>{
  const {zstdDecompressSync}=await import('node:zlib');
  const seen:{url:string;headers:IncomingHttpHeaders;body:Record<string,unknown>}[]=[];
  let status=200;
  const server=createServer(async(request,response)=>{
   const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
   const raw=Buffer.concat(chunks),text=(request.headers['content-encoding']==='zstd'?zstdDecompressSync(raw):raw).toString('utf8');
   const body=text?JSON.parse(text) as Record<string,unknown>:{};
   seen.push({url:request.url??'',headers:request.headers,body});
   if(request.url!=='/backend-api/codex/responses'){response.statusCode=404;response.end('{}');return;}
   if(status!==200){
    response.writeHead(status,{'content-type':'application/json'});
    response.end(JSON.stringify({error:{message:status===400?'This model is not supported when using Codex with a ChatGPT account.':'Rate limit exceeded'}}));return;
   }
   response.setHeader('content-type','text/event-stream');
   const event=(type:string,data:Record<string,unknown>)=>response.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
   const item={id:'msg_fixture',type:'message',role:'assistant',status:'in_progress',content:[] as unknown[]};
   event('response.created',{sequence_number:0,response:{id:'resp_fixture',object:'response',status:'in_progress',model:body.model,output:[]}});
   event('response.output_item.added',{sequence_number:1,output_index:0,item});
   event('response.content_part.added',{sequence_number:2,item_id:'msg_fixture',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
   event('response.output_text.delta',{sequence_number:3,item_id:'msg_fixture',output_index:0,content_index:0,delta:'Fixture answer'});
   event('response.output_text.done',{sequence_number:4,item_id:'msg_fixture',output_index:0,content_index:0,text:'Fixture answer'});
   const done={...item,status:'completed',content:[{type:'output_text',text:'Fixture answer',annotations:[]}]};
   event('response.output_item.done',{sequence_number:5,output_index:0,item:done});
   event('response.completed',{sequence_number:6,response:{id:'resp_fixture',object:'response',status:'completed',model:body.model,output:[done],usage:{input_tokens:7,output_tokens:2,total_tokens:9,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}});
   response.end();
  });
  // A WebSocket upgrade is refused, so the transport takes its SSE fallback (what it does when chatgpt.com refuses one).
  server.on('upgrade',(_request,socket)=>socket.destroy());
  server.listen(0,'127.0.0.1');await once(server,'listening');
  cleanup.push(async()=>{server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;});
  const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
  const origin=`http://127.0.0.1:${address.port}`,codexUrl=`${origin}/backend-api/codex`;
  const {root,runtime,offline}=await privateRoot();
  // A fake ChatGPT access token: the transport reads the account id from its claims; the signature is not checked by anyone here.
  const part=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
  const access=[part({alg:'none',typ:'JWT'}),part({'https://api.openai.com/auth':{chatgpt_account_id:'acct-fake-fixture'},exp:Math.floor(Date.now()/1000)+3600,note:'fake'}),'fake-signature'].join('.');
  const id=await store(root,{providerId:'openai',methodId:'oauth',environment:{NODE_OPTIONS:`--import ${offline}`},
   profiles:[{profileId:'openai:fixture',credential:{type:'oauth',provider:'openai',access,refresh:'fake-refresh-not-real',expires:Date.now()+3600_000,accountId:'acct-fake-fixture'}}],
   config:{models:{providers:{openai:{baseUrl:codexUrl,api:'openai-chatgpt-responses',models:[]}}}},privateOrigins:[origin],routeIdentity:{providerId:'openai',methodId:'oauth',baseUrl:codexUrl,api:'openai-chatgpt-responses'},
   models:pluginCodex.map(m=>({...m,baseUrl:codexUrl}))});
  // gpt-6.2-sol is in the manifest only: it rides the stored (Codex) route, not the API-key one.
  expect(await runtime.resolveModel(id,'gpt-6.2-sol')).toMatchObject({api:'openai-chatgpt-responses',baseUrl:codexUrl});
  const events:{type:string;message?:{api?:string;model?:string;provider?:string;content?:unknown[]};error?:{errorMessage?:string}}[]=[];
  for await(const event of runtime.stream(id,'gpt-6.2-sol',{messages:[{role:'user',content:'Fixture prompt',timestamp:Date.now()}]},{maxTokens:16},{signal:new AbortController().signal,assertCurrent:async()=>{}}))events.push(event as typeof events[number]);
  const last=events.at(-1)!;
  expect(last.type,JSON.stringify(last.error??{})).toBe('done');
  // The identity the agent's stream check compares (pi-model-stream): the selected model, provider and api, so no "Host stream differs".
  expect(last.message).toMatchObject({api:'openai-chatgpt-responses',provider:'openai',model:'gpt-6.2-sol'});
  expect(JSON.stringify(last.message?.content)).toContain('Fixture answer');
  const call=seen.find(item=>item.url==='/backend-api/codex/responses');
  expect(call).toBeDefined();
  expect(call!.body.model).toBe('gpt-6.2-sol');
  expect(call!.headers.authorization).toBe('Bearer '+access);
  expect(call!.headers['chatgpt-account-id']).toBe('acct-fake-fixture');
  expect(seen.some(item=>item.url.includes('/v1/'))).toBe(false);
  const gatedCalls=()=>seen.filter(item=>item.body.model===openAIAstra);
  const authority={assertCurrent:async()=>{}};
  const view=async()=>({...await runtime.getConnection(id),models:await runtime.models(id)});
  expect(modelAccessState(await view(),openAIAstra).state).toBe('unknown');
  expect(gatedCalls()).toHaveLength(0);
  const file=join(root,id,'connection.json'),original=await readFile(file,'utf8');
  status=429;
  expect(await runtime.checkModelAccess(id,openAIAstra,authority)).toMatchObject({state:'unchanged'});
  expect(await readFile(file,'utf8')).toBe(original);
  expect(gatedCalls()).toHaveLength(1);
  status=400;
  const refused=await runtime.checkModelAccess(id,openAIAstra,authority);
  expect(refused).toMatchObject({state:'refused',at:expect.any(String)});
  const time=Date.parse(refused.at!),refusedView=await view();
  expect(modelAccessState(refusedView,openAIAstra,time+modelAccessRefusalMs-1).state).toBe('refused');
  expect(modelAccessState(refusedView,openAIAstra,time+modelAccessRefusalMs).state).toBe('unknown');
  expect((await runtime.checkModelAccess(id,openAIAstra,authority)).state).toBe('refused');
  expect(gatedCalls()).toHaveLength(2);
  const expired=JSON.parse(await readFile(file,'utf8')) as StoredConnection;
  expired.modelAccess![openAIAstra]!.at=new Date(Date.now()-modelAccessRefusalMs-1000).toISOString();
  await writeFile(file,JSON.stringify(expired));
  status=200;
  expect((await runtime.checkModelAccess(id,openAIAstra,authority)).state).toBe('confirmed');
  const confirmed=await view();
  expect(modelAccessState(confirmed,openAIAstra).state).toBe('confirmed');
  expect(selectorModelOptions(groupProviders([confirmed])[0]!,id)).toContainEqual(expect.objectContaining({connectionId:id,model:expect.objectContaining({id:openAIAstra})}));
  const router={id,providerId:confirmed.providerId,methodId:confirmed.methodId,status:confirmed.status,models:confirmed.models};
  expect(pickTierModel([router],router,'frontier')).toMatchObject({connectionId:id,model:openAIAstra});
  expect((await runtime.checkModelAccess(id,openAIAstra,authority)).state).toBe('confirmed');
  expect(gatedCalls()).toHaveLength(3);
  expect(gatedCalls().every(item=>item.url==='/backend-api/codex/responses'&&item.headers.authorization==='Bearer '+access)).toBe(true);
  const stored=JSON.parse(await readFile(join(root,id,'connection.json'),'utf8'));expect(stored.verification).toBe('inference_succeeded');
 },60000);
 it('storedTransport follows the stored models only when the config route matches none of them',()=>{
  const row=(api:string,baseUrl:string)=>({...pluginCodex[0]!,api,baseUrl});
  expect(storedTransport([row('openai-chatgpt-responses',CODEX)],{api:'openai-responses',baseUrl:'x'})).toEqual({api:'openai-chatgpt-responses',baseUrl:CODEX});
  expect(storedTransport([row('openai-chatgpt-responses',CODEX)],{api:'openai-chatgpt-responses',baseUrl:'y'})).toEqual({api:'openai-chatgpt-responses',baseUrl:'y'});
  expect(storedTransport([],{api:'a',baseUrl:'b'})).toEqual({api:'a',baseUrl:'b'});
 });
 it('discovers through the pinned OpenAI plugin and merges the manifest into its catalog',async()=>{
  const {root,runtime,offline}=await privateRoot();
  const baseUrl='http://127.0.0.1:9/v1';
  const id=await store(root,{providerId:'openai',methodId:'api-key',environment:{NODE_OPTIONS:`--import ${offline}`},profiles:[{profileId:'openai:api-key',credential:{type:'api_key',provider:'openai',key:'fixture-not-a-real-key'}}],
   config:{models:{providers:{openai:{baseUrl,api:'openai-responses',models:[]}}}},privateOrigins:['http://127.0.0.1:9'],routeIdentity:{providerId:'openai',methodId:'api-key',baseUrl,api:'openai-responses'},models:[]});
  const discovered=await runtime.discover(id,{assertCurrent:async()=>{}}) as Row[];
  // The plugin's own (older) list is still there; the manifest's newer models joined it on the connection's endpoint.
  for(const known of ['gpt-6-astra','gpt-6.1-sol','gpt-5.6-sol'])expect(ids(discovered)).toContain(known);
  // A plugin row on another route than the manifest's (a custom endpoint here) keeps the plugin's price; the manifest says 2/12.
  expect(discovered.find(m=>m.id==='gpt-5.6-terra')?.cost).toMatchObject({input:2.5,output:15});
  for(const added of ['gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra'])expect(discovered.find(m=>m.id===added)).toMatchObject({baseUrl,provider:'openai'});
  expect(discovered.find(m=>m.id==='gpt-6.2-sol')?.name).toBe('GPT-6.2 Sol');
  expect(discovered.find(m=>m.id==='gpt-5.4-nano')).toMatchObject({status:'deprecated',replacedBy:'gpt-6-luna'});
  expect(ids(await runtime.models(id))).toEqual(ids(discovered));
 },60000);
 it('streams a manifest-only Claude model through the pinned plugin with the inherited transport and the installed Claude Code identity',async()=>{
  const seen:{url:string;headers:IncomingHttpHeaders;body:string}[]=[];
  const server=createServer(async(request,response)=>{
   let body='';for await(const chunk of request)body+=chunk;
   seen.push({url:request.url??'',headers:request.headers,body});
   if(request.url?.startsWith('/v1/messages')){
    response.setHeader('content-type','text/event-stream');
    const event=(type:string,data:unknown)=>response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    event('message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:JSON.parse(body).model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}});
    event('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});
    event('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Fixture answer'}});
    event('content_block_stop',{type:'content_block_stop',index:0});
    event('message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:2}});
    event('message_stop',{type:'message_stop'});response.end();return;
   }
   response.statusCode=404;response.end('{}');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  cleanup.push(async()=>{server.closeAllConnections();const closed=Promise.withResolvers<void>();server.close(()=>closed.resolve());await closed.promise;});
  const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
  const origin=`http://127.0.0.1:${address.port}`;
  const {root,runtime,offline}=await privateRoot('2.1.330');
  // A stored Claude subscription connection whose list predates the manifest update.
  const id=await store(root,{providerId:'anthropic',methodId:'import-token',environment:{NODE_OPTIONS:`--import ${offline}`},
   profiles:[{profileId:'anthropic:fixture',credential:{type:'token',provider:'anthropic',token:'sk-ant-oat01-fixture-not-a-real-token'}}],
   config:{models:{providers:{anthropic:{baseUrl:origin,models:[]}}}},privateOrigins:[origin],routeIdentity:{providerId:'anthropic',methodId:'import-token',baseUrl:origin},
   models:pluginClaude.map(m=>({...m,baseUrl:origin}))});
  expect(ids(await runtime.models(id))).toContain('claude-fable-5-2');
  const events:string[]=[];
  for await(const event of runtime.stream(id,'claude-fable-5-2',{messages:[{role:'user',content:'Fixture prompt',timestamp:Date.now()}]},{maxTokens:16},{signal:new AbortController().signal,assertCurrent:async()=>{}}))events.push(event.type);
  expect(events.at(-1)).toBe('done');
  const call=seen.find(item=>item.url.startsWith('/v1/messages'));
  expect(call).toBeDefined();
  expect(JSON.parse(call!.body).model).toBe('claude-fable-5-2');
  expect(call!.headers.authorization).toBe('Bearer sk-ant-oat01-fixture-not-a-real-token');
  expect(call!.headers['user-agent']).toBe('claude-cli/2.1.330');
  expect(String(call!.headers['anthropic-beta'])).toContain('oauth-2025-04-20');
  for(const model of ['claude-opus-5-6','claude-sonnet-5-6']){
   const events:string[]=[];
   for await(const event of runtime.stream(id,model,{messages:[{role:'user',content:'Fixture prompt',timestamp:Date.now()}]},{maxTokens:16,reasoning:'low'},{signal:new AbortController().signal,assertCurrent:async()=>{}}))events.push(event.type);
   expect(events.at(-1),model).toBe('done');
   const request=seen.find(item=>item.url.startsWith('/v1/messages')&&JSON.parse(item.body).model===model);
   expect(request,model).toBeDefined();
  }

  const stored=JSON.parse(await readFile(join(root,id,'connection.json'),'utf8'));expect(stored.verification).toBe('inference_succeeded');
 },60000);
 it('reports Claude models whose documented Claude Code minimum is above the version that would be sent',()=>{
  const listed=['claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5','claude-fable-5-2','claude-opus-5'];
  expect(effectiveClaudeCodeVersion(undefined)).toBe('2.1.280');
  expect(claudeModelsAboveRuntime(listed,undefined).map(item=>item.id)).toEqual(['claude-sonnet-5-5','claude-haiku-5-5','claude-fable-5-2']);
  expect(claudeModelsAboveRuntime(listed,'2.1.316').map(item=>item.id)).toEqual(['claude-fable-5-2']);
  expect(claudeModelsAboveRuntime(listed,'2.1.330')).toEqual([]);
 });
});
