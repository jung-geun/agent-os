import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {defaultActivitySettings} from '@agent-os/contracts/personal-activity';
import {BrowserEngineSettings} from '../../apps/control/src/browser-chrome.ts';
import type {Principal} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {startEfforts} from '../../apps/control/src/native-model-escalation.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import type {AgentOSSettings} from '../../apps/control/src/agentos-settings.ts';
import {registerAgentOSSettingsRoutes,type AgentOSSettingsView} from '../../apps/control/src/agentos-settings-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

const SECRET='sk-test-secret-value-1234567890';
describe('설정 → AgentOS 설정 routes',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,settings:AgentOSSettings,audits:string[];
 beforeEach(async()=>{
  f=await integrationFixture();audits=[];
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const browser=BrowserEngineSettings.parse({});let activity=structuredClone(defaultActivitySettings);
  settings=installAgentOSSettings(agent,{agent,store:f.store,audit:async(type,payload)=>{audits.push(type+':'+String(payload.key));},
   browser:{engineStatus:async()=>({settings:{...browser,port:browser.port??null}}),updateSettings:async patch=>{Object.assign(browser,patch as object);}},
   releases:{status:async()=>({auto:false}),setAuto:async()=>{}},
   everywhere:{activity:{settings:async()=>structuredClone(activity),updateSettings:async input=>{const patch=input as Partial<Omit<typeof activity,'collect'|'exclude'>>&{collect?:Partial<typeof activity.collect>;exclude?:Partial<typeof activity.exclude>};activity={...activity,...patch,collect:{...activity.collect,...patch.collect},exclude:{...activity.exclude,...patch.exclude}};}}},
  });
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}});
   if(error instanceof Error&&error.name==='ZodError')return reply.code(422).send({error:{code:'invalid_input'}});
   throw error;
  });
  const delegated=():Principal=>({...f.owner,delegated:true});
  const read=async(headers:Headers)=>headers.get('x-test-agent')?delegated():f.owner;
  const write=async(headers:Headers)=>{if(!headers.get('x-agent-os-csrf'))throw new AppError('forbidden','CSRF 확인이 필요합니다.',403);return read(headers);};
  registerAgentOSSettingsRoutes(app,{settings,auth:{ownerPrincipal:read,requireOwnerMutation:write} as never});
 },60000);
 afterEach(async()=>{await app.close();await agent.close();await f.close();},60000);
 const csrf={'x-agent-os-csrf':'t'};
 const put=(key:string,body:unknown,headers:Record<string,string>=csrf)=>app.inject({method:'PUT',url:'/api/agentos-settings/'+key,headers,payload:body as object});
 const view=async()=>(await app.inject({method:'GET',url:'/api/agentos-settings'})).json() as AgentOSSettingsView;

 it('lists settings by group, no-store, with the turn limit rows and secrets only as a state',async()=>{
  await f.store.set('probe.txt',SECRET);
  const response=await app.inject({method:'GET',url:'/api/agentos-settings'});
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  const data=response.json() as AgentOSSettingsView,items=data.groups.flatMap(group=>group.items);
  expect(items.find(item=>item.key==='turns.turns')).toMatchObject({group:'작업 구간(체크포인트)',value:100,values:'10 ~ 280',canChange:true,readable:true});
  expect(items.find(item=>item.key==='turns.unlimited')).toMatchObject({value:false,needsConfirm:false});
  expect(items.find(item=>item.key==='agent.enabled')).toMatchObject({needsConfirm:true});
  expect(data.secrets.length).toBeGreaterThan(0);
  for(const secret of data.secrets){expect(Object.keys(secret).sort()).toEqual(['key','state']);expect(items.some(item=>item.key===secret.key)).toBe(false);}
  expect(response.body).not.toContain(SECRET);
 });
 it('sends only public writable defaults that pass their own setting parser',async()=>{
  const response=await app.inject({method:'GET',url:'/api/agentos-settings'});
  expect(response.statusCode).toBe(200);
  const items=(response.json() as AgentOSSettingsView).groups.flatMap(group=>group.items);
  const defaults=items.filter(item=>Object.hasOwn(item,'default'));
  expect(defaults.length).toBeGreaterThan(35);
  for(const item of defaults){
   expect(item.canChange,item.key).toBe(true);
   try{await settings.parseSettingValue(item.key,item.default);}catch(error){throw new Error('Invalid default for '+item.key,{cause:error});}
  }
  expect(items.find(item=>item.key==='update.auto')).not.toHaveProperty('default');
  expect(items.find(item=>item.key==='upgrade.autoRelease')).not.toHaveProperty('default');
  expect(defaults.find(item=>item.key==='browser.port')).toMatchObject({default:null});
  expect(defaults.find(item=>item.key==='activity.retentionDays')).toMatchObject({default:defaultActivitySettings.retentionDays});
  expect(items.find(item=>item.key==='agent.defaultModel')).not.toHaveProperty('default');
  expect(items.find(item=>item.key==='web.search.status')).not.toHaveProperty('default');
  const effort=defaults.find(item=>item.key==='agent.effort')!;
  expect((await put(effort.key,{value:'high'})).statusCode).toBe(200);
  expect((await put(effort.key,{value:effort.default},{})).statusCode).toBe(403);
  expect((await put(effort.key,{value:effort.default})).json()).toMatchObject({new:effort.default});
 });
 it('a reset stores exactly the default the page names, from a value that differs, for every row that has one',async()=>{
  const rows=async()=>new Map((await view()).groups.flatMap(group=>group.items).map(item=>[item.key,item]));
  // Rows whose other values are not in their description.
  const structured:Record<string,unknown>={'agent.limits':{perAccount:5},'agent.modelTiers':{openai:{light:['luna']}},'agent.modelTierEfforts':{light:'medium'},'agent.toolsDeny':['exec'],'agent.goal':{maxIterations:3},
   'computer.overlay.color':'#112233','computer.overlay.textBackground':'#112233','web.search.order':['duckduckgo','brave','tavily','ollama','searxng','gemini'],'voice.name':'alloy','metrics.history.retention':{rawHours:24},'metrics.prometheus.ports':{prometheus:39091}};
  const start=[...(await rows()).values()].filter(item=>Object.hasOwn(item,'default')),reset:string[]=[],left:string[]=[],moving:string[]=[];
  for(const item of start){
   const base=item.default,others:unknown[]=item.key in structured?[structured[item.key]]:typeof base==='boolean'?[!base]:typeof base==='number'?[base+1,base-1,base+10,base*2]:[...item.values.matchAll(/[\w.-]+/g)].flatMap(([word]):unknown[]=>/^\d+$/.test(word)?[Number(word)]:[word,[word]]);
   let changed=false;
   for(const other of others){
    if(JSON.stringify(other)===JSON.stringify(base)||(await put(item.key,{value:other,confirm:true})).statusCode!==200)continue;
    if(JSON.stringify((await rows()).get(item.key)!.value)!==JSON.stringify(base)){changed=true;break;}
   }
   if(!changed){left.push(item.key);continue;}
   if(JSON.stringify((await rows()).get(item.key)!.default)!==JSON.stringify(base))moving.push(item.key); // the default must not follow the stored value
   const response=await put(item.key,{value:base,confirm:true});
   expect(response.statusCode,item.key+' '+response.body).toBe(200);
   expect((await rows()).get(item.key)!.value,item.key).toEqual(base);reset.push(item.key);
  }
  expect(moving).toEqual([]);
  if(process.env.SETTINGS_DEFAULTS_DUMP)console.log(start.map(item=>[item.key,JSON.stringify(item.default),item.values,item.needsConfirm?'확인':'',item.description].join(' ¦ ')).join('\n')+'\nLEFT '+left.join(', ')+'\nRESET '+reset.length+'/'+start.length);
  expect(left).toEqual([]);expect(reset.length).toBeGreaterThan(100);
 },60000);
 it('opening the page changes nothing the agent works with: safety policy and start efforts stay as stored',async()=>{
  expect((await put('safety.roles.member',{value:{tools:{deny:['web_fetch']}},confirm:true})).statusCode).toBe(200);
  expect((await put('discord.guestAccess',{value:'mention',confirm:true})).statusCode).toBe(200);
  expect((await put('agent.modelTierEfforts',{value:{light:'medium'},confirm:true})).statusCode).toBe(200);
  const now=()=>JSON.stringify([safety.state(),safety.policies().member,startEfforts()]),before=now(),seen=new Set<string>();
  expect(before).toContain('"light":"medium"');
  // Also while the page is being read, not only afterwards.
  const watch=setInterval(()=>seen.add(now()),0);
  try{for(let turn=0;turn<3;turn++){await view();seen.add(now());}}finally{clearInterval(watch);}
  expect([...seen]).toEqual([before]);
  for(const [key,value] of [['safety.roles.member',null],['discord.guestAccess','off'],['agent.modelTierEfforts','auto']] as const)expect((await put(key,{value,confirm:true})).statusCode).toBe(200);
 });
 it('never lets an agent use the page, and its own catalogue stays as it was (no defaults, secrets only as a state)',async()=>{
  expect((await app.inject({method:'PUT',url:'/api/agentos-settings/agent.effort',headers:{...csrf,'x-test-agent':'1'},payload:{value:'high'}})).statusCode).toBe(403);
  const {items,secrets}=await settings.entries();
  expect(items.some(item=>Object.hasOwn(item,'default'))).toBe(false);
  for(const secret of secrets){expect(items.some(item=>item.key===secret.key)).toBe(false);expect(Object.keys(secret).sort()).toEqual(['key','state']);}
 });
 it('asks for the same risk confirmation when a default widens the tools the agent gets',async()=>{
  const key='agent.toolsDeny',row=async()=>(await view()).groups.flatMap(group=>group.items).find(item=>item.key===key)!;
  expect((await put(key,{value:['exec'],confirm:true})).statusCode).toBe(200);
  expect(await row()).toMatchObject({needsConfirm:true,value:['exec'],default:[]});
  expect((await put(key,{value:[]})).statusCode).toBe(409);
  expect((await row()).value).toEqual(['exec']);
  expect((await put(key,{value:[],confirm:true})).statusCode).toBe(200);
 });
 it('gives no default to access lists, set-up switches or limits a reset would loosen',async()=>{
  const items=(await view()).groups.flatMap(group=>group.items);
  for(const key of ['agent.enabled','agent.restrictToWorkspace','agent.permissionMode','agent.execSandbox','agent.execSandboxNetwork','terminal.agents','safety.taintConfirm','safety.outputGuard','agent.messageTargets','agent.userInstructions','agent.modelRoles','agent.presets','metrics.otlp.endpoint','agent.resetPassAccounts','agent.advisor','safety.trustedSites','safety.roles.member','safety.roles.guest','agent.resetPassExpiryHours','update.periodicCheck']){
   expect(items.some(item=>item.key===key),key).toBe(true);
   expect(items.find(item=>item.key===key),key).not.toHaveProperty('default');
  }
 });

 it('lists and updates web search options and keeps the engine status and keys read-only',async()=>{
  const settings=(await view()).groups.find(group=>group.group==='웹 검색')!.items;
  expect(settings.map(item=>item.key)).toEqual(['web.search.provider','web.search.order','web.search.disabled','web.search.failover','web.search.status']);
  expect(settings.find(item=>item.key==='web.search.status')).toMatchObject({canChange:false,value:expect.arrayContaining([expect.objectContaining({id:'duckduckgo',state:'사용 가능',until:null})])});
  expect((await view()).secrets).toContainEqual({key:'web.search.ollamaKey',state:'없음'});
  expect((await put('web.search.status',{value:[]})).statusCode).toBe(403);
  expect((await put('web.search.order',{value:['brave']})).statusCode).toBe(422);
  expect((await put('web.search.failover',{value:false})).json()).toMatchObject({old:true,new:false});
  expect((await put('web.search.disabled',{value:['duckduckgo']})).json()).toMatchObject({old:[],new:['duckduckgo']});
 });
 it('changes turns.turns and turns.unlimited through the service, audited, with old → new',async()=>{
  const first=await put('turns.turns',{value:150});
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({key:'turns.turns',old:100,new:150,changed:true,item:{value:150}});
  expect(agent.turnLimit().turns).toBe(150);
  expect((await put('turns.unlimited',{value:true})).json()).toMatchObject({old:false,new:true});
  expect(agent.turnLimit()).toEqual({turns:150,unlimited:true});
  expect((await put('turns.turns',{value:150})).json()).toMatchObject({changed:false});
  expect(audits).toEqual(['agentos_settings.set:turns.turns','agentos_settings.set:turns.unlimited']);
  expect((await settings.history())[1]).toMatchObject({key:'turns.turns',reason:'웹 콘솔 소유자가 설정 화면에서 변경'});
  expect((await view()).groups.flatMap(group=>group.items).find(item=>item.key==='turns.turns')?.value).toBe(150);
 });
 it('sends the read-only detail of agent.modelTiers (the 모델 등급 table), and saves its start efforts',async()=>{
  const items=(await view()).groups.flatMap(group=>group.items);
  expect(items.filter(item=>item.detail!==undefined).map(item=>item.key)).toEqual(['agent.modelTiers','impl.diskScan']);
  const tiers=items.find(item=>item.key==='agent.modelTiers')!;
  expect(tiers).toMatchObject({value:'auto',canChange:true,detail:{version:1,tiers:['light','standard','heavy','frontier'],escalation:{mode:'progressive',attempts:6,learn:true},startEffort:{light:'low',heavy:'medium'},
   roles:{main:{connectionId,model:nativeSpec.id},background:{mode:'light'}}}});
  // The fixture's connection names no provider of the slots: no columns, and nothing of it leaks besides ids and labels.
  expect((tiers.detail as {providers:unknown[]}).providers).toEqual([]);
  expect(items.find(item=>item.key==='agent.modelTierEfforts')).toMatchObject({value:'auto',group:'에이전트'});
  const saved=await put('agent.modelTierEfforts',{value:{light:'medium'}});
  expect(saved.json()).toMatchObject({old:'auto',new:{light:'medium',standard:'medium',heavy:'medium',frontier:'medium'},changed:true});
  expect(((await view()).groups.flatMap(group=>group.items).find(item=>item.key==='agent.modelTiers')!.detail as {startEffort:unknown}).startEffort).toMatchObject({light:'medium'});
  expect((await put('agent.modelTierEfforts',{value:{light:'xhigh'}})).statusCode).toBe(422);
  expect((await put('agent.modelTierEfforts',{value:'auto'})).json()).toMatchObject({new:'auto'});
  // The local CLI's catalogue (entries without detail) is as before.
  expect((await settings.entries()).items.some(item=>'detail' in item)).toBe(false);
 });
 it('defaults to Rust, shows its status and keeps an explicitly saved TS',async()=>{
  const row=async()=>(await view()).groups.flatMap(g=>g.items).find(i=>i.key==='impl.diskScan');
  expect(await row()).toMatchObject({value:'rust',default:'rust',detail:expect.stringMatching(/^Rust/),canChange:true});
  expect((await put('impl.diskScan',{value:'/tmp/fake-scanner'})).statusCode).toBe(422);
  expect((await put('impl.diskScan',{value:'ts'})).json()).toMatchObject({old:'rust',new:'ts'});
  expect(await row()).toMatchObject({value:'ts',detail:'TS 사용 (저장한 설정)'});
  expect((await put('impl.diskScan',{value:'rust'})).json()).toMatchObject({old:'ts',new:'rust'});
 });
 it('refuses values out of range or of the wrong type, unknown keys and secrets',async()=>{
  for(const value of [9,281,'abc',1.5,null]){const refused=await put('turns.turns',{value});expect(refused.statusCode,String(value)).toBe(422);}
  expect(agent.turnLimit().turns).toBe(100);
  expect((await put('turns.unlimited',{value:'maybe'})).statusCode).toBe(422);
  expect((await put('turns.turns',{})).statusCode).toBe(422);
  expect((await put('nope.nothing',{value:1})).statusCode).toBe(404);
  const secret=await put('models.credentials',{value:'x'});
  expect(secret.statusCode).toBe(403);
  expect(secret.body).not.toContain('x"');
 });
 it('asks for confirmation (409 with the risk) before a value that could stop work',async()=>{
  const asked=await put('agent.enabled',{value:false});
  expect(asked.statusCode).toBe(409);
  expect(asked.json()).toMatchObject({error:{code:'confirmation_required',details:{risk:expect.stringContaining('에이전트를 끄면')}}});
  expect((await agent.status()).config.enabled).toBe(true);
  const sure=await put('agent.enabled',{value:false,confirm:true});
  expect(sure.statusCode).toBe(200);
  expect((await agent.status()).config.enabled).toBe(false);
 });
 it('refuses agent credentials and requests without the CSRF header',async()=>{
  const agentHeaders={'x-test-agent':'1'};
  expect((await app.inject({method:'GET',url:'/api/agentos-settings',headers:agentHeaders})).statusCode).toBe(403);
  expect((await put('turns.turns',{value:200},{...csrf,...agentHeaders})).statusCode).toBe(403);
  expect((await put('turns.turns',{value:200},{})).statusCode).toBe(403);
  expect(agent.turnLimit().turns).toBe(100);
 });
});
