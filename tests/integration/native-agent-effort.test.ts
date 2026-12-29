import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {NativeConfig,NativeSideAnswer,clampEffort,defaultEffort,effectiveEffort,effortSelect,effortText,supportedEfforts} from '@agent-os/contracts/native-agent';
import {groupProviders} from '@agent-os/contracts/model-catalog';
import {NativeAgentService,effortView,readStoredConfig,storedConfig} from '../../apps/control/src/native-agent.ts';
import {modelProviders,type OverviewConnection} from '../../apps/control/src/native-model-overview.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

/*
 * The reasoning effort is `auto` unless the owner picks a level: each model then thinks at its own default (medium for a
 * reasoning model, off for one without), and any level is clamped to what the model supports, so switching models never
 * sends a level the model lacks. Configs written before `auto` existed (effort "off", the old untouched default) read as auto.
 */

// The provider metadata of real models (thinkingLevelMap: null = unsupported, xhigh only when named).
const claudeMap={minimal:'low',xhigh:'xhigh',max:'max'},astraMap={off:null,minimal:'low',xhigh:'xhigh',max:'max'},geminiMap={minimal:null};

describe('reasoning effort levels',()=>{
 it('reads the levels a model supports from its provider metadata',()=>{
  expect(supportedEfforts({reasoning:true,thinkingLevelMap:claudeMap})).toEqual(['off','minimal','low','medium','high','xhigh']);
  expect(supportedEfforts({reasoning:true,thinkingLevelMap:astraMap})).toEqual(['minimal','low','medium','high','xhigh']);
  expect(supportedEfforts({reasoning:true,thinkingLevelMap:geminiMap})).toEqual(['off','low','medium','high']);
  expect(supportedEfforts({reasoning:true})).toEqual(['off','minimal','low','medium','high']);
  expect(supportedEfforts({reasoning:false,thinkingLevelMap:claudeMap})).toEqual(['off']);
 });

 it('resolves auto to the model default: medium when it reasons, off when it does not, its own default when named',()=>{
  const claude={reasoning:true,efforts:supportedEfforts({reasoning:true,thinkingLevelMap:claudeMap})};
  const plain={reasoning:false,efforts:['off']};
  expect(effectiveEffort('auto',claude)).toBe('medium');
  expect(effectiveEffort('auto',plain)).toBe('off');
  expect(effectiveEffort('auto',{...claude,defaultEffort:'high'})).toBe('high');
  // A default the model cannot do becomes the nearest level it can.
  expect(defaultEffort({reasoning:true,efforts:['low','high']})).toBe('high');
  // Unknown metadata: a level is trusted as set, auto is medium.
  expect(effectiveEffort('xhigh',undefined)).toBe('xhigh');
  expect(effectiveEffort('auto',undefined)).toBe('medium');
  expect([effortText('auto','medium'),effortText('high','high'),effortText('xhigh','high')]).toEqual(['자동·medium','high','xhigh→high']);
 });

 it('clamps an explicit level to the model, looking up first, so switching models never leaves an invalid level',()=>{
  const gemini={reasoning:true,efforts:supportedEfforts({reasoning:true,thinkingLevelMap:geminiMap})};
  const astra={reasoning:true,efforts:supportedEfforts({reasoning:true,thinkingLevelMap:astraMap})};
  expect(effectiveEffort('xhigh',gemini)).toBe('high');
  expect(effectiveEffort('minimal',gemini)).toBe('low');
  // A model that always reasons cannot be switched off: the least it does is minimal.
  expect(effectiveEffort('off',astra)).toBe('minimal');
  expect(effectiveEffort('high',{reasoning:false})).toBe('off');
  expect(clampEffort('medium',[])).toBe('off');
 });

 it('offers a select the supported levels, and keeps the saved level visible for a model the list does not know',()=>{
  expect(effortSelect('xhigh',{reasoning:true,efforts:['low','high']})).toEqual({value:'high',levels:['low','high']});
  expect(effortSelect('auto',{reasoning:true,efforts:['low','high']})).toEqual({value:'auto',levels:['low','high']});
  expect(effortSelect('high',{reasoning:false})).toEqual({value:'off',levels:['off']});
  // The Antigravity CLI model without levels has only its own default.
  expect(effortSelect('high',{reasoning:false},true)).toEqual({value:'auto',levels:[]});
  // Runs trust the saved level here (effectiveEffort above), so 자동 would be wrong.
  expect(effortSelect('high',undefined)).toEqual({value:'high',levels:['high']});
  expect(effortSelect('auto',undefined)).toEqual({value:'auto',levels:[]});
 });
});

describe('stored effort settings',()=>{
 const base={enabled:true,connectionId,model:'m',restrictToWorkspace:false,fast:false};
 it('reads a config written before auto existed as auto, keeping a level that was chosen on purpose',()=>{
  expect(readStoredConfig(JSON.stringify({...base,effort:'off'}),undefined).effort).toBe('auto');
  expect(readStoredConfig(JSON.stringify(base),undefined).effort).toBe('auto');
  expect(readStoredConfig(JSON.stringify({...base,effort:'high'}),undefined).effort).toBe('high');
  // Written by this version: the setting file decides, also for an explicit off.
  expect(readStoredConfig(JSON.stringify({...base,effort:'off'}),JSON.stringify({effort:'off'})).effort).toBe('off');
  expect(readStoredConfig(JSON.stringify({...base,effort:'off'}),JSON.stringify({effort:'auto'})).effort).toBe('auto');
  // A damaged setting file falls back to the legacy reading.
  expect(readStoredConfig(JSON.stringify({...base,effort:'low'}),'{').effort).toBe('low');
  expect(NativeConfig.parse({...base}).effort).toBe('auto');
 });
 it('keeps native-agent.json in the shape older versions read and the setting in its own file',()=>{
  const files=storedConfig(NativeConfig.parse({...base,effort:'auto'}));
  expect(JSON.parse(files.config)).toEqual({...base,effort:'off'});
  expect(JSON.parse(files.effort)).toEqual({effort:'auto'});
  expect(readStoredConfig(files.config,files.effort)).toEqual({...base,effort:'auto'});
  const explicit=storedConfig(NativeConfig.parse({...base,effort:'off'}));
  expect(readStoredConfig(explicit.config,explicit.effort).effort).toBe('off');
 });
});

describe('two-step model form',()=>{
 const connection=(id:string,providerId:string,label:string,models:string[]):OverviewConnection=>({id,providerId,label,status:'configured',models:models.map(model=>({id:model}))});
 it('lists each provider once with its own models in catalog order, the one in use kept within 25',()=>{
  const many=Array.from({length:30},(_,index)=>'gpt-4.'+index);
  const list=[connection(randomUUID(),'anthropic','A',['claude-haiku-5-5','claude-opus-5-5']),connection(randomUUID(),'anthropic','B',['claude-sonnet-5-5']),connection(randomUUID(),'openai-codex','Codex',[...many,'gpt-6.1-sol'])];
  const groups=groupProviders(list);
  const providers=modelProviders(groups,{current:{provider:'openai-codex',model:'gpt-4.0'},own:true});
  expect(providers.map(item=>[item.value,item.label,item.current])).toEqual([['anthropic','Claude · 계정 2개',false],['openai-codex','Codex',true]]);
  expect(providers[0]!.models.map(item=>item.value)).toEqual(['anthropic/claude-opus-5-5','anthropic/claude-sonnet-5-5','anthropic/claude-haiku-5-5']);
  expect(providers[0]!.description).toContain('계정 2개');
  const codex=providers[1]!;
  expect(codex.models).toHaveLength(25);
  expect(codex.models[0]!.value).toBe('openai-codex/gpt-6.1-sol');
  expect(codex.models.find(item=>item.current)?.value).toBe('openai-codex/gpt-4.0');
  expect(NativeSideAnswer.safeParse({command:'model',text:'x',providers}).success).toBe(true);
  for(const provider of providers)for(const text of [provider.label,provider.description,...provider.models.flatMap(item=>[item.label,item.description,item.value])])expect(text.length).toBeLessThanOrEqual(100);
 });
});

describe('effort in the native agent',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 const thinker:z.infer<typeof ModelSpec>={...nativeSpec,id:'fixture-thinker',name:'Fixture thinker',reasoning:true,efforts:['off','minimal','low','medium','high','xhigh']};
 const small:z.infer<typeof ModelSpec>={...nativeSpec,id:'fixture-small',name:'Fixture small thinker',reasoning:true,efforts:['off','low','medium','high']};
 async function make(model:ReturnType<typeof scriptedModel>,configure=true){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  if(configure)await service.updateConfig({enabled:true,connectionId,model:thinker.id,restrictToWorkspace:false});
  return service;
 }
 const say=async(service:NativeAgentService,sessionId:string,message:string)=>(await service.completion((await service.submit(sessionId,{message,idempotencyKey:randomUUID()})).runId,AbortSignal.timeout(20_000))).finalText??'';

 it('runs each model at its default while auto, clamps an explicit level on a model switch, and shows the effective level',async()=>{
  const model=scriptedModel(()=>({text:'ok'}),[thinker,nativeSpec,small]),service=await make(model),session=await service.createSession({});
  expect((await service.status()).config.effort).toBe('auto');
  await say(service,session.id,'안녕');
  expect(model.requests[0]!.options).toMatchObject({reasoning:'medium'});
  const started=(await service.detail(session.id)).events.find(event=>event.type==='run.started')!;
  expect(started.payload).toMatchObject({model:thinker.id,effort:'medium'});
  // A model without reasoning gets none while auto.
  await say(service,session.id,'/model fixture-native');
  await say(service,session.id,'안녕');
  expect(model.requests[1]!.options).not.toHaveProperty('reasoning');
  // The command never offers or saves an unsupported level; a previously stored setting still clamps.
  await say(service,session.id,'/model '+small.id);
  expect(await say(service,session.id,'/effort')).not.toContain('xhigh');
  expect(await say(service,session.id,'/effort xhigh')).toContain('이 모델의 추론 강도는');
  expect((await service.status()).config.effort).toBe('auto');
  await service.updateConfig({...((await service.status()).config),effort:'xhigh'});
  await say(service,session.id,'안녕');
  expect(model.requests[2]!.options).toMatchObject({reasoning:'high'});
  expect(await say(service,session.id,'/usage')).toContain('추론 강도: xhigh→high');
  const side=NativeSideAnswer.parse(await service.sideCommand({message:'/model',sessionId:session.id}));
  expect(side.effort).toEqual({setting:'xhigh',effective:'high',supported:['off','low','medium','high'],reasoning:true});
  expect(side.text).toContain('추론 강도: xhigh→high');
  // A connection without a provider id is a provider of its own, named by its id.
  expect(side.providers?.[0]?.models.find(item=>item.current)?.value).toBe(connectionId+'/fixture-small');
  // Back to auto: the model's default again.
  expect(await say(service,session.id,'/effort auto')).toMatch(/자동 \(모델 기본값\)[\s\S]*\*\*medium\*\*/);
  await say(service,session.id,'안녕');
  expect(model.requests[3]!.options).toMatchObject({reasoning:'medium'});
  expect(await say(service,session.id,'/effort')).toContain('자동·medium');
 });

 it('treats a config stored by an older version (effort "off") as auto, and keeps an explicit off once chosen',async()=>{
  await f.store.set('native-agent.json',JSON.stringify({enabled:true,connectionId,model:thinker.id,restrictToWorkspace:false,effort:'off',fast:false}));
  const model=scriptedModel(()=>({text:'ok'}),[thinker]);
  let service=await make(model,false);
  expect((await service.status()).config.effort).toBe('auto');
  const session=await service.createSession({});
  await say(service,session.id,'안녕');
  expect(model.requests[0]!.options).toMatchObject({reasoning:'medium'});
  // Choosing off now is explicit and survives a restart; native-agent.json stays readable for an older version.
  await say(service,session.id,'/effort off');
  expect(JSON.parse((await f.store.get('native-agent.json'))!)).toMatchObject({effort:'off'});
  expect(JSON.parse((await f.store.get('native-agent-effort.json'))!)).toEqual({effort:'off'});
  await service.close();services.splice(services.indexOf(service),1);
  service=await make(model,false);
  expect((await service.status()).config.effort).toBe('off');
  await say(service,session.id,'안녕');
  expect(model.requests[1]!.options).not.toHaveProperty('reasoning');
  expect(effortView('off',thinker)).toMatchObject({effective:'off'});
 });
});
