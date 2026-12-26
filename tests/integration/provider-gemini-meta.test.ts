import {antigravityEffortVariant} from '@agent-os/contracts/antigravity-gemini';
import {createServer,type IncomingMessage,type Server} from 'node:http';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {AssistantMessage} from '@openclaw/ai';
import {catalogsFromManifests,firstPartyCatalogs,mergeManifestModels,type Model} from '@agent-os/providers';
import {chatInput,providerInventory,readProviderSources} from '../../packages/providers/src/catalog.ts';
import {sortModels} from '@agent-os/contracts/model-catalog';
import {supportedEfforts} from '@agent-os/contracts/native-agent';
import {pickTierModel,tierOf,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {apiKeyRouteAvailability,apiKeyRoutes,subscriptionPlans} from '../../apps/web/src/subscription-plans.ts';

const manifest=(id:string)=>JSON.parse(readFileSync(new URL(`../../packages/providers/src/provider-manifest-${id}.json`,import.meta.url),'utf8')) as unknown;
const google=manifest('google'),meta=manifest('meta');
const ids=(models:readonly {id:string}[])=>models.map(model=>model.id);
const plugin=(id:string,extra:Partial<Model>={}):Model=>({id,name:id,provider:'google',api:'google-generative-ai',baseUrl:'https://generativelanguage.googleapis.com/v1beta',reasoning:true,input:['text','image'],contextWindow:1048576,maxTokens:65536,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},...extra} as Model);

describe('Gemini and Meta Muse manifests',()=>{
 it('are first-party manifests that replace the bundled entries and keep their auth setup',async()=>{
  const {manifests}=await readProviderSources();
  const googleManifest=manifests.find(item=>item.id==='google')!,metaManifest=manifests.find(item=>item.id==='meta')!;
  expect(googleManifest.providerAuthChoices?.map(choice=>choice.method)).toEqual(['api-key']);
  expect(metaManifest).toMatchObject({source:'external',packageName:'@openclaw/meta-provider',packageVersion:'2026.10.9'});
  const catalogs=await firstPartyCatalogs();
  expect(catalogs.get('google')?.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');
  expect(catalogs.get('meta')?.baseUrl).toBe('https://api.meta.ai/v1');
 });
 it('list the current Gemini and Muse models with prices, limits, image input and reasoning levels in the inventory',async()=>{
  const inventory=await providerInventory();
  const gemini=inventory.find(item=>item.id==='google')!,muse=inventory.find(item=>item.id==='meta')!;
  expect(gemini).toMatchObject({chat:true,authMethods:[{id:'api-key',kind:'api_key'}]});
  expect(muse).toMatchObject({chat:true,authMethods:[{id:'api-key',kind:'api_key'}]});
  expect(ids(gemini.models)).toEqual(expect.arrayContaining(['gemini-helium','gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen','gemini-3.8-flash','gemini-3.5-flash-lite','gemini-3.1-pro-preview']));
  // Retired ids that Google silently reroutes to another model are not offered under their own name.
  expect(ids(gemini.models)).not.toEqual(expect.arrayContaining(['gemini-2.5-pro']));
  const carbon=gemini.models.find(model=>model.id==='gemini-4-carbon')!;
  expect(carbon).toMatchObject({contextWindow:1048576,maxTokens:65536,input:['text','image'],cost:{input:4,output:20,cacheRead:0.2}});
  // Gemini 4 thinking cannot be switched off and the pinned runtime sends xhigh as high: low/medium/high only.
  expect(supportedEfforts(carbon)).toEqual(['low','medium','high']);
  expect(supportedEfforts(gemini.models.find(model=>model.id==='gemini-3.5-flash-lite')!)).toEqual(['minimal','low','medium','high']);
  expect(ids(muse.models)).toEqual(['muse-wonder-1.0','muse-spark-1.3','muse-spark-1.3-contributor','muse-spark-1.2','muse-spark-1.2-contributor','muse-spark-1.1','muse-ember-1.1','muse-ember-1.0']);
  expect(muse.models.find(model=>model.id==='muse-ember-1.1')).toMatchObject({maxTokens:524288,cost:{input:0.07,output:0.35},input:['text','image']});
  expect(supportedEfforts(muse.models.find(model=>model.id==='muse-spark-1.3')!)).toEqual(['off','minimal','low','medium','high','xhigh']);
 });
 it('merge into a plugin list: new models added on the connection route, retired dropped, deprecated marked',()=>{
  const catalog=catalogsFromManifests([google]).get('google')!;
  const merged=mergeManifestModels({providerId:'google',catalog,models:[plugin('gemini-2.5-pro'),plugin('gemini-4-argon'),plugin('gemini-3.8-flash',{baseUrl:'https://gateway.example.test/v1beta'})],transport:{api:'google-generative-ai',baseUrl:'https://gateway.example.test/v1beta'}});
  expect(ids(merged)).not.toContain('gemini-2.5-pro');
  expect(merged.find(model=>model.id==='gemini-4-argon')).toMatchObject({status:'deprecated',replacedBy:'gemini-4-carbon'});
  expect(merged.find(model=>model.id==='gemini-4-neon')).toMatchObject({baseUrl:'https://gateway.example.test/v1beta',api:'google-generative-ai',cost:{input:3,output:15},defaultThinkingLevel:'high'});
  const muse=mergeManifestModels({providerId:'meta',catalog:catalogsFromManifests([meta]).get('meta'),models:[]});
  expect(muse.find(model=>model.id==='muse-wonder-1.0')).toMatchObject({api:'openai-responses',baseUrl:'https://api.meta.ai/v1',contextWindow:1048576});
 });
 it('keep the chat input kinds of a provider row that also lists video, audio or PDF',()=>{
  expect(chatInput(['text','image','video','audio','pdf'])).toEqual(['text','image']);
  expect(chatInput(['video'])).toEqual(['text']);
  expect(chatInput(undefined)).toEqual(['text']);
 });
});

describe('Gemini and Muse ordering and tiers',()=>{
 const gemini=[['gemini-3-flash-preview','Gemini 3 Flash Preview'],['gemini-4-hydrogen','Gemini 4 Hydrogen'],['gemini-3.5-flash-lite','Gemini 3.5 Flash-Lite'],['gemini-4-neon','Gemini 4 Neon'],['gemini-3.1-pro-preview','Gemini 3.1 Pro Preview'],['gemini-4-argon','Gemini 4 Argon'],['gemini-3.8-flash','Gemini 3.8 Flash'],['gemini-4-carbon','Gemini 4 Carbon']].map(([id,name])=>({id:id!,name:name!}));
 const muse=[['muse-ember-1.0','Muse Ember 1.0'],['muse-spark-1.3-contributor','Muse Spark 1.3 Contributor'],['muse-spark-1.2','Muse Spark 1.2'],['muse-wonder-1.0','Muse Wonder'],['muse-ember-1.1','Muse Ember 1.1'],['muse-spark-1.3','Muse Spark 1.3']].map(([id,name])=>({id:id!,name:name!}));
 it('lists Gemini 4 Carbon > Neon > Argon > Hydrogen, then Gemini 3.x newest first with Pro > Flash > Flash-Lite',()=>{
  expect(ids(sortModels(gemini))).toEqual(['gemini-4-carbon','gemini-4-neon','gemini-4-argon','gemini-4-hydrogen','gemini-3.8-flash','gemini-3.5-flash-lite','gemini-3.1-pro-preview','gemini-3-flash-preview']);
  expect(ids(sortModels([{id:'gemini-3.1-flash-lite'},{id:'gemini-3.1-pro-preview'},{id:'gemini-3.1-flash'}]))).toEqual(['gemini-3.1-pro-preview','gemini-3.1-flash','gemini-3.1-flash-lite']);
 });
 it('knows Gemini Helium by the name Google gives it (no generation): standard, before Hydrogen, on an API key and in the CLI',()=>{
  const connection=(id:string,providerId:string):RouterConnection=>({id,providerId,status:'configured',models:[{id:'gemini-4-hydrogen'},{id:'gemini-helium'},{id:'gemini-4-neon'}]});
  expect(tierOf({id:'gemini-helium'})).toBe('standard');
  for(const own of [connection('key','google'),connection('cli','antigravity-cli')])expect(pickTierModel([own],own,'standard')?.model).toBe('gemini-helium');
  expect(ids(sortModels([{id:'gemini-4-hydrogen'},{id:'gemini-helium'},{id:'gemini-4-neon'}])).indexOf('gemini-helium')).toBeGreaterThanOrEqual(0);
  expect(antigravityEffortVariant('gemini-helium-xhigh')).toEqual({id:'gemini-helium',effort:'xhigh'});
 });
 it('lists Muse by line (Wonder > Spark > Ember), newest version first, Standard before Contributor',()=>{
  expect(ids(sortModels(muse))).toEqual(['muse-wonder-1.0','muse-spark-1.3','muse-spark-1.3-contributor','muse-spark-1.2','muse-ember-1.1','muse-ember-1.0']);
 });
 it('maps light/standard/heavy to Flash-Lite/Hydrogen/Carbon when only Gemini is connected, and to Flash-Lite/Flash/Pro on Gemini 3',()=>{
  const only:RouterConnection={id:'gemini',providerId:'google',status:'configured',models:gemini};
  // The tier table (model-tiers.ts, 2026-12-18): Google compares Hydrogen with Sonnet 5.5 / GPT-6.1 Terra (standard) and Neon is a
  // frontier model (heavy, after Carbon); Flash-Lite is Gemini's light model.
  expect((['light','standard','heavy'] as const).map(tier=>pickTierModel([only],only,tier)?.model)).toEqual(['gemini-3.5-flash-lite','gemini-4-hydrogen','gemini-4-carbon']);
  expect(tierOf({id:'gemini-4-neon'})).toBe('heavy');
  const three:RouterConnection={...only,models:gemini.filter(model=>!model.id.startsWith('gemini-4'))};
  expect((['light','standard','heavy'] as const).map(tier=>pickTierModel([three],three,tier)?.model)).toEqual(['gemini-3.5-flash-lite','gemini-3.8-flash','gemini-3.1-pro-preview']);
  expect(tierOf({id:'gemini-4-argon',name:'Gemini 4 Argon'})).toBeNull();
 });
 it('maps light/standard/heavy to Ember/Spark/Wonder when only Meta is connected, never to a Contributor variant',()=>{
  const only:RouterConnection={id:'meta',providerId:'meta',status:'configured',models:muse};
  expect((['light','standard','heavy'] as const).map(tier=>pickTierModel([only],only,tier)?.model)).toEqual(['muse-ember-1.1','muse-spark-1.3','muse-wonder-1.0']);
  expect(tierOf({id:'muse-spark-1.3-contributor'})).toBeNull();
  const contributorOnly:RouterConnection={...only,models:[{id:'muse-spark-1.3-contributor'}]};
  expect(pickTierModel([contributorOnly],contributorOnly,'standard')).toBeNull();
 });
 it('keeps Claude, GPT and other providers\' Flash models where they were',()=>{
  expect(['claude-haiku-5-5','gpt-6-luna','claude-sonnet-5-5','gpt-5.6-terra','claude-opus-5-5','gpt-6.1-sol','gpt-5.4-mini','deepseek-v4-flash'].map(id=>tierOf({id}))).toEqual(['light','light','standard','standard','heavy','standard','light','light']);
 });
});

describe('Gemini and Meta Muse on the subscription tab',()=>{
 it('are API key routes with the provider\'s reason, not subscription logins',()=>{
  expect(subscriptionPlans.map(plan=>plan.providerId)).not.toEqual(expect.arrayContaining(['google','meta']));
  expect(apiKeyRoutes.map(route=>route.providerId)).toEqual(['google','meta']);
  const catalog=[{id:'google',authMethods:[{id:'api-key',label:'k',kind:'api_key'}]},{id:'meta',authMethods:[{id:'api-key',label:'k',kind:'api_key'}]}];
  for(const route of apiKeyRoutes){expect(apiKeyRouteAvailability(route,catalog),route.id).toBeNull();expect(route.keyUrl).toMatch(/^https:\/\//);}
  expect(apiKeyRoutes[0]!.why).toContain('Antigravity');expect(apiKeyRoutes[1]!.why).toContain('Muse Code');
  expect(apiKeyRouteAvailability(apiKeyRoutes[0]!,[])).toContain('카탈로그에 없습니다');
 });
});

// The fixture stands in for generativelanguage.googleapis.com and api.meta.ai: every provider request of these tests lands here.
interface Seen {method:string;path:string;authorization?:string;googleKey?:string;body:string}
const servers:Server[]=[],services:ModelConnectionService[]=[],roots:string[]=[];
afterEach(async()=>{for(const service of services.splice(0))await service.close();for(const server of servers.splice(0)){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){
 const seen:Seen[]=[];
 const server=createServer(async(request:IncomingMessage,response)=>{
  let body='';for await(const chunk of request)body+=chunk;
  seen.push({method:request.method!,path:request.url!,authorization:request.headers.authorization,googleKey:request.headers['x-goog-api-key'] as string|undefined,body});
  if(request.url?.includes(':streamGenerateContent')){
   response.setHeader('content-type','text/event-stream');
   response.end('data: '+JSON.stringify({candidates:[{content:{role:'model',parts:[{text:'Gemini fixture reply'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:3,candidatesTokenCount:4,totalTokenCount:7}})+'\n\n');return;
  }
  if(request.url==='/v1/responses'){
   const event=(value:Record<string,unknown>)=>`event: ${String(value.type)}\ndata: ${JSON.stringify(value)}\n\n`;
   const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'Muse fixture reply',annotations:[]}]};
   const done={id:'resp_fixture',object:'response',status:'completed',model:'muse-spark-1.3',output:[message],usage:{input_tokens:3,output_tokens:4,total_tokens:7}};
   response.setHeader('content-type','text/event-stream');
   response.end(event({type:'response.created',response:{...done,status:'in_progress',output:[]}})+event({type:'response.output_item.added',output_index:0,item:{...message,status:'in_progress',content:[]}})+event({type:'response.content_part.added',item_id:'msg_fixture',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}})+event({type:'response.output_text.delta',item_id:'msg_fixture',output_index:0,content_index:0,delta:'Muse fixture reply'})+event({type:'response.output_text.done',item_id:'msg_fixture',output_index:0,content_index:0,text:'Muse fixture reply'})+event({type:'response.output_item.done',output_index:0,item:message})+event({type:'response.completed',response:done}));return;
  }
  response.statusCode=404;response.end('{}');
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');servers.push(server);
 const address=server.address();if(!address||typeof address==='string')throw new Error('Fixture address missing');
 return {seen,origin:`http://127.0.0.1:${address.port}`};
}
const serviceRoots=new WeakMap<ModelConnectionService,string>();
async function service(){const root=await mkdtemp(join(tmpdir(),'agent-os-gemini-meta-'));roots.push(root);const models=new ModelConnectionService(join(root,'providers'));serviceRoots.set(models,root);services.push(models);return models;}
const authority={assertCurrent:async()=>{}};
/** Connects like the API key tab: start the flow, answer the provider's key prompt, wait for the connection. */
async function connectWithKey(models:ModelConnectionService,providerId:string,baseUrl:string,key:string){
 const started=await models.start({providerId,methodId:'api-key',name:providerId+' fixture',config:{providerConfig:{baseUrl,models:[]},allowPrivateNetwork:true}},'owner:fixture','session:fixture',authority);
 let snapshot=await models.flow(started.id,'owner:fixture','session:fixture');
 await vi.waitFor(async()=>{snapshot=await models.flow(started.id,'owner:fixture','session:fixture');expect(snapshot.state).not.toBe('running');},{timeout:60000,interval:100});
 expect(snapshot.prompt).toMatchObject({kind:'password'});
 expect(JSON.stringify(snapshot)).not.toContain(key);
 await models.reply(started.id,'owner:fixture','session:fixture',{promptId:snapshot.prompt!.id,value:key});
 await vi.waitFor(async()=>{snapshot=await models.flow(started.id,'owner:fixture','session:fixture');expect(['succeeded','failed','cancelled']).toContain(snapshot.state);},{timeout:60000,interval:100});
 expect(snapshot).toMatchObject({state:'succeeded'});
 expect(JSON.stringify(snapshot)).not.toContain(key);
 return snapshot.connectionId!;
}
async function streamText(models:ModelConnectionService,connectionId:string,modelId:string,extra:{serviceTier?:'priority'}={}){
 const events=[];
 for await(const event of models.streamApproved(connectionId,modelId,{context:{systemPrompt:'Fixture system',messages:[{role:'user',content:'Fixture prompt',timestamp:Date.now()}]},options:{maxTokens:64,reasoning:'high',...extra}},{signal:new AbortController().signal,...authority}))events.push(event);
 const done=events.find(event=>event.type==='done');
 const message=done&&done.type==='done'?done.message as AssistantMessage:undefined;
 return message?message.content.flatMap(block=>block.type==='text'?[block.text]:[]).join(''):'';
}

describe('connecting Gemini and Meta Muse with an API key',()=>{
 it('connects a Gemini API key through the provider login flow and streams with the key header and model id',async()=>{
  const {seen,origin}=await fixture(),models=await service(),key='fixture-gemini-key-not-real';
  const id=await connectWithKey(models,'google',origin+'/v1beta',key);
  const listed=(await models.connections()).items.find(item=>item.id===id)!;
  expect(listed).toMatchObject({providerId:'google',methodId:'api-key',status:'configured',label:'google fixture'});
  expect(listed.models.map(model=>model.id)).toEqual(expect.arrayContaining(['gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen']));
  expect(listed.models.find(model=>model.id==='gemini-4-neon')).toMatchObject({input:['text','image'],efforts:['low','medium','high'],defaultEffort:'high',cost:{input:3,output:15}});
  expect(JSON.stringify(await models.connections())).not.toContain(key);
  expect(seen).toHaveLength(0);
  expect(await streamText(models,id,'gemini-4-neon')).toBe('Gemini fixture reply');
  expect(seen).toHaveLength(1);
  const request=seen[0]!;
  expect(request).toMatchObject({method:'POST',path:'/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',googleKey:key});
  expect(request.authorization).toBeUndefined();
  const body=JSON.parse(request.body) as {contents:unknown[];systemInstruction?:unknown;generationConfig:{maxOutputTokens:number;thinkingConfig:{thinkingLevel:string}}};
  expect(body.generationConfig).toMatchObject({maxOutputTokens:64,thinkingConfig:{thinkingLevel:'HIGH'}});
  expect(body.contents).toEqual([{role:'user',parts:[{text:'Fixture prompt'}]}]);
  expect(JSON.stringify(body.systemInstruction)).toContain('Fixture system');
  expect((await models.connections()).items.find(item=>item.id===id)?.verification).toBe('inference_succeeded');
  await expect(models.usage(id,authority)).rejects.toMatchObject({code:'provider_quota_unavailable'});
 },120000);
 it('connects a Meta Model API key and streams Muse over the Responses API with a bearer key',async()=>{
  const {seen,origin}=await fixture(),models=await service(),key='LLM_0000_fixture-meta-key-not-real';
  const id=await connectWithKey(models,'meta',origin+'/v1',key);
  const listed=(await models.connections()).items.find(item=>item.id===id)!;
  expect(listed.models.map(model=>model.id)).toEqual(expect.arrayContaining(['muse-wonder-1.0','muse-spark-1.3','muse-ember-1.1']));
  // The plugin's default endpoint does not replace the endpoint the owner set for the connection.
  expect(JSON.stringify(await models.connections())).not.toContain(key);
  expect(seen).toHaveLength(0);
  // AgentOS's fast mode asks OpenAI-style APIs for priority processing; Meta's API is not sent that field.
  expect(await streamText(models,id,'muse-spark-1.3',{serviceTier:'priority'})).toBe('Muse fixture reply');
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({method:'POST',path:'/v1/responses',authorization:'Bearer '+key});
  const body=JSON.parse(seen[0]!.body) as Record<string,unknown>;
  expect(body).toMatchObject({model:'muse-spark-1.3',stream:true,store:false,max_output_tokens:64,reasoning:{effort:'high'}});
  expect(body).not.toHaveProperty('service_tier');
 },120000);
 it('lists a stored model with video input as chat input, leaves out only the model rows that do not fit, and lists a connection whose file is unreadable as disconnected without hiding the others',async()=>{
  const {origin}=await fixture(),models=await service();
  const healthy=await connectWithKey(models,'google',origin+'/v1beta','fixture-gemini-key-healthy');
  const broken=await connectWithKey(models,'google',origin+'/v1beta','fixture-gemini-key-broken');
  const edit=async(id:string,change:(rows:Record<string,unknown>[])=>void)=>{
   const file=join(serviceRoots.get(models)!,'providers',id,'connection.json'),row=JSON.parse(await readFile(file,'utf8')) as {models:Record<string,unknown>[]};
   change(row.models);await writeFile(file,JSON.stringify(row),{mode:0o600});
  };
  // A model id the manifest does not know keeps the stored input, which a discovery that kept video once persisted.
  await edit(healthy,rows=>{rows.push({...rows[0]!,id:'gemini-unlisted-latest',input:['text','image','video']});});
  // A nameless row takes its id as its name; a row with a limit that is not a number and a repeated id are left out with a reason.
  await edit(broken,rows=>{rows.push({...rows[0]!,id:'gemini-no-name',name:''},{...rows[0]!,id:'gemini-unreadable',contextWindow:'big'},{...rows[0]!});});
  let items=(await models.connections()).items;
  expect(items.find(item=>item.id===healthy)).toMatchObject({status:'configured'});
  expect(items.find(item=>item.id===healthy)!.models.find(model=>model.id==='gemini-unlisted-latest')?.input).toEqual(['text','image']);
  const partly=items.find(item=>item.id===broken)!;
  expect(partly).toMatchObject({status:'configured'});
  expect(partly.models.find(model=>model.id==='gemini-no-name')?.name).toBe('gemini-no-name');
  expect(partly.models.some(model=>model.id==='gemini-unreadable')).toBe(false);
  expect(partly.models.length).toBeGreaterThan(3);
  expect(partly.issues).toEqual(expect.arrayContaining([expect.objectContaining({code:'model_invalid',modelId:'gemini-unreadable',message:expect.stringContaining('contextWindow')}),expect.objectContaining({code:'model_duplicate'})]));
  // A connection file that cannot be read at all: that connection is disconnected with the reason, the other one stays as it was.
  await writeFile(join(serviceRoots.get(models)!,'providers',broken,'connection.json'),'{not json',{mode:0o600});
  items=(await models.connections()).items;
  expect(items.find(item=>item.id===broken)).toMatchObject({status:'disconnected',models:[],issues:[{code:'provider_connection_unreadable'}]});
  expect(items.find(item=>item.id===healthy)).toMatchObject({status:'configured'});
 },120000);
});
