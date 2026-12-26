import {afterEach,describe,expect,it} from 'vitest';
import {autoSlots,defaultAutoSlots,useAutoSlots} from '../../apps/control/src/model-allowlist.ts';
import {modelTierView,suggestedSlots,type ModelTierView} from '../../apps/control/src/model-tier-view.ts';
import {ModelEscalation,defaultModelEscalation,ladderEffort,readModelEscalation,rungEffort,startEffortSettingRows,startEfforts,startEffortsFile,useStartEfforts} from '../../apps/control/src/native-model-escalation.ts';
import {SubagentModels,defaultSubagentModels} from '../../apps/control/src/native-subagent-models.ts';
import {NativeEffort} from '@agent-os/contracts/native-agent';
import {tierConnections,tierIds,tierSettingsBackend} from './model-tier-fixtures.ts';

/*
 * What the 모델 등급 table of the settings app reads and writes on the server (2026-12-20): the read-only view of what the slots
 * resolve to (model-tier-view.ts), the start effort per tier (agent.modelTierEfforts) and the settings rows the screen saves through.
 * Fake connections, no model calls.
 */
const base={escalation:defaultModelEscalation,subagents:defaultSubagentModels,background:'light' as const,config:{connectionId:tierIds.claude,model:'claude-opus-5-5'}};
const view=(patch:Partial<Parameters<typeof modelTierView>[0]>={})=>modelTierView({connections:tierConnections(),...base,...patch});
const provider=(data:ModelTierView,id:string)=>data.providers.find(item=>item.id===id)!;
afterEach(()=>{useAutoSlots();useStartEfforts();});

describe('what the tier slots resolve to (model-tier-view)',()=>{
 it('names per tier and provider the model picked now, per billing kind, with the table\'s facts and accounts',()=>{
  const data=view(),claude=provider(data,'anthropic'),openai=provider(data,'openai'),gemini=provider(data,'google');
  expect(data.providers.map(item=>[item.id,item.name,item.managed,item.optional])).toEqual([['anthropic','Claude',true,false],['openai','OpenAI',true,false],['google','Gemini',false,true]]);
  expect(data.tiers).toEqual(['light','standard','heavy','frontier']);
  expect(Object.fromEntries(data.tiers.map(tier=>[tier,claude.cells[tier].resolved.subscription]))).toEqual({light:'claude-haiku-5-5',standard:'claude-sonnet-5-5',heavy:'claude-opus-5-5',frontier:'claude-fable-5-2'});
  expect(claude.cells.standard).toEqual({entries:['sonnet'],defaults:['sonnet'],resolved:{subscription:'claude-sonnet-5-5',api:null},auto:'claude-sonnet-5-5'});
  // The subscription has GPT-6.2 Astra, only the API key 6.3; OpenAI has no heavy slot.
  expect(openai.cells.frontier.resolved).toEqual({subscription:'gpt-6.2-astra',api:'gpt-6.3-astra'});
  expect(openai.cells.standard).toMatchObject({entries:['sol','terra'],resolved:{subscription:'gpt-6.2-sol',api:'gpt-6.2-sol'}});
  expect(openai.cells.heavy).toEqual({entries:[],defaults:[],resolved:{subscription:null,api:null},auto:null});
  // Gemini has no slots: nothing resolves, and the "자동" of its cells names what adding the column would pick.
  expect(data.tiers.map(tier=>[gemini.cells[tier].resolved.api,gemini.cells[tier].auto,gemini.cells[tier].defaults])).toEqual([[null,'gemini-3.5-flash-lite',['flash-lite']],[null,'gemini-4-hydrogen',['helium','hydrogen']],[null,'gemini-4-carbon',['carbon','neon']],[null,null,[]]]);
  const sonnet=claude.models.find(model=>model.id==='claude-sonnet-5-5')!,sol=openai.models.find(model=>model.id==='gpt-6.2-sol')!,pro=openai.models.find(model=>model.id==='gpt-5.5-pro')!;
  expect(sonnet).toMatchObject({tier:'standard',listedTier:'standard',price:{input:2,output:10},context:1_000_000,effort:'high',accounts:[{connectionId:tierIds.claude,label:'Claude Max (fake)',billing:'subscription'}]});
  expect(sol.accounts.map(account=>account.billing)).toEqual(['subscription','api']);
  expect(pro).toMatchObject({tier:null,listedTier:null});expect(pro.price).toBeUndefined();
  expect(data.slots).toBe(defaultAutoSlots);expect(data.suggested).toBe(suggestedSlots);
  expect(autoSlots()).toBe(defaultAutoSlots);
 });

 it('shows gpt-6.2-astra as a subscription model when the ChatGPT sign-in lists it, subscription first, with the API key as fallback',()=>{
  const connections=tierConnections().reverse().map(item=>item.id===tierIds.openaiKey?{...item,models:[{id:'gpt-6.2-astra'}]}:item);
  const openai=provider(view({connections}),'openai'),astra=openai.models.find(model=>model.id==='gpt-6.2-astra')!;
  expect(openai.cells.frontier.resolved).toEqual({subscription:'gpt-6.2-astra',api:'gpt-6.2-astra'});
  expect(astra.accounts.map(account=>[account.connectionId,account.billing])).toEqual([[tierIds.codex,'subscription'],[tierIds.openaiKey,'api']]);
  expect(astra.unavailable).toBeUndefined();
 });

 it('passes over a model the subscription account refused: the cell falls back to the next model and the row names the refusal; the API key still offers it',()=>{
  const until=new Date(Date.now()+3_600_000).toISOString();
  const connections=tierConnections().map(item=>item.id===tierIds.codex?{...item,models:[...item.models,{id:'gpt-6-astra'}],unavailableModels:[{id:'gpt-6.2-astra',until,code:'not_found',reason:'model not available on this account'}]}:item.id===tierIds.openaiKey?{...item,models:[{id:'gpt-6.2-astra'}]}:item);
  const openai=provider(view({connections}),'openai'),astra=openai.models.find(model=>model.id==='gpt-6.2-astra')!;
  expect(openai.cells.frontier.resolved).toEqual({subscription:'gpt-6-astra',api:'gpt-6.2-astra'});
  expect(astra.accounts.map(account=>account.billing)).toEqual(['api']);
  expect(astra.unavailable?.map(item=>[item.connectionId,item.billing])).toEqual([[tierIds.codex,'subscription']]);
 });

 it('exposes unknown and refused gated access without treating it as a served model',()=>{
  const id='gpt-6.3-astra',at=new Date().toISOString();
  const data=view(),cell=provider(data,'openai').cells.frontier;
  expect(cell.accessChecks).toEqual([{connectionId:tierIds.codex,label:'ChatGPT Pro (fake)',modelId:id,modelLabel:'GPT-6.3 Astra',state:'unknown'}]);
  const refused=tierConnections().map(connection=>connection.id===tierIds.codex?{...connection,modelAccess:{[id]:{state:'refused' as const,at}}}:connection);
  const refusedCell=provider(view({connections:refused}),'openai').cells.frontier;
  expect(refusedCell.accessChecks).toMatchObject([{connectionId:tierIds.codex,state:'refused'}]);
  expect(refusedCell.resolved).toEqual(cell.resolved);
  const confirmed=refused.map(connection=>connection.id===tierIds.codex?{...connection,models:[...connection.models,{id}],modelAccess:{[id]:{state:'confirmed' as const,at}}}:connection);
  const verified=view({connections:confirmed,subagents:SubagentModels.parse({top:'allow'})});
  expect(provider(verified,'openai').cells.frontier.accessChecks).toBeUndefined();
  expect(data.roles.frontierStartAllowed).toBe(false);
  expect(verified.roles.frontierStartAllowed).toBe(true);
 });

 it('names missing and duplicate pins without changing tier resolution',()=>{
  useAutoSlots({anthropic:{light:['claude-gone-5'],standard:['claude-opus-5-5'],heavy:['opus']},openai:{frontier:['gpt-6.3-astra']}});
  const result=view({connections:tierConnections().slice(0,1)});
  const claude=provider(result,'anthropic'),openai=provider(result,'openai');
  expect(claude.cells.light.pin).toMatchObject({id:'claude-gone-5',missing:true});
  expect(claude.cells.standard.pin).toEqual({id:'claude-opus-5-5',missing:false,otherTier:'heavy',usedTier:'standard'});
  expect(claude.cells.heavy.resolved).toEqual({subscription:'claude-opus-4-8',api:null});
  expect(openai.cells.frontier.pin).toMatchObject({id:'gpt-6.3-astra',missing:true});
  expect(result.unconnected).toContain('OpenAI');
 });

 it('lists the connected models nothing picks with the reason',()=>{
  const reasons=Object.fromEntries(view().excluded.map(item=>[item.id,item.reason]));
  expect(reasons['gpt-5.5-pro']).toBe('이전 세대·표 밖 (pro 계열)');
  expect(reasons['claude-mythos-5-2']).toBe('표 밖 (mythos 계열)');
  expect(reasons['claude-haiku-4-5']).toBe('이전 세대 — 같은 계열의 claude-haiku-5-5가 대신함');
  expect(reasons['gpt-6.1-terra']).toBe('standard 칸에서 gpt-6.2-sol 다음 순서(그 모델이 없을 때만)');
  expect(reasons['gemini-4-carbon']).toContain('기본 제외');
  for(const picked of ['claude-sonnet-5-5','gpt-6.2-astra','gpt-6.3-astra','gpt-6-luna'])expect(reasons[picked],picked).toBeUndefined();
 });

 it('shows the ladder the settings run as: effort first, then the next tier; fixed as before',()=>{
  const data=view();
  expect(provider(data,'anthropic').ladder).toEqual({attempts:6,steps:['light haiku·low','effort high','effort xhigh','standard sonnet·medium','effort high','effort xhigh','heavy opus·medium','effort high','effort xhigh','frontier fable·medium','effort high','effort xhigh']});
  expect(provider(data,'openai').ladder.steps.filter(step=>!step.startsWith('effort'))).toEqual(['light luna·low','standard sol·medium','frontier astra·medium']);
  expect(provider(data,'google').ladder.steps).toEqual([]);
  expect(data.escalation).toEqual({mode:'progressive',attempts:6,learn:true,startTier:'light'});
  const fixed=view({escalation:ModelEscalation.parse({mode:'fixed'})});
  expect(provider(fixed,'anthropic').ladder).toEqual({attempts:3,steps:['standard sonnet·medium','effort high','heavy opus·xhigh']});
  expect(fixed.escalation).toMatchObject({mode:'fixed',startTier:'standard'});
  expect(view({escalation:ModelEscalation.parse({maxAttempts:4,learn:false})}).escalation).toMatchObject({attempts:4,learn:false});
  // The difficulty × importance table is the classifier's own.
  expect(data.startTable.hard!.critical).toEqual({tier:'heavy',stage:0});
  // Start low, climb one step at a time (owner, 2026-12-21): an ordinary development task starts on standard, nothing starts on frontier.
  expect(data.startTable.moderate!.normal).toEqual({tier:'standard',stage:0});
  expect(Object.values(data.startTable).flatMap(row=>Object.values(row)).some(rung=>rung.tier==='frontier')).toBe(false);
  expect(data.difficulties).toEqual(['trivial','simple','moderate','hard','expert']);expect(data.importances).toEqual(['low','normal','high','critical']);
 });

 it('follows the owner\'s slots: a pinned model, an off-list model, a tier switched off, Gemini added',()=>{
  useAutoSlots({anthropic:{heavy:['opus'],standard:['claude-opus-5-5'],light:['haiku']},openai:{frontier:['astra'],heavy:['gpt-5.5-pro'],standard:['sol','terra'],light:['luna']},google:suggestedSlots.google!});
  const data=view(),claude=provider(data,'anthropic'),openai=provider(data,'openai'),gemini=provider(data,'google');
  // Opus 5.5 pinned to standard leaves heavy to the older Opus; frontier is off.
  expect(claude.cells.standard).toMatchObject({entries:['claude-opus-5-5'],defaults:['sonnet'],resolved:{subscription:'claude-opus-5-5'},auto:'claude-sonnet-5-5'});
  expect(claude.cells.heavy.resolved.subscription).toBe('claude-opus-4-8');
  expect(claude.cells.frontier).toMatchObject({entries:[],defaults:['fable'],resolved:{subscription:null,api:null}});
  expect(claude.models.find(model=>model.id==='claude-opus-5-5')).toMatchObject({tier:'standard',listedTier:'heavy'});
  expect(openai.cells.heavy.resolved.subscription).toBe('gpt-5.5-pro');
  expect(openai.models.find(model=>model.id==='gpt-5.5-pro')).toMatchObject({tier:'heavy',listedTier:null});
  expect(gemini).toMatchObject({managed:true,optional:true});
  expect(gemini.cells.heavy.resolved).toEqual({subscription:null,api:'gemini-4-carbon'});
  expect(gemini.ladder.steps[0]).toBe('light flash-lite·low');
  expect(data.excluded.map(item=>item.id)).not.toContain('gpt-5.5-pro');
  expect(data.excluded.find(item=>item.id==='claude-fable-5-2')?.reason).toBe('표 밖 (fable 계열)');
 });

 it('reads the roles: the default model, the small model of its provider, background automation, the sub-agent lists',()=>{
  const data=view({subagents:SubagentModels.parse({light:['claude:haiku']})});
  expect(data.roles).toEqual({main:{connectionId:tierIds.claude,model:'claude-opus-5-5',provider:'anthropic'},small:'claude-haiku-5-5',background:{mode:'light',model:'claude-haiku-5-5'},frontierStartAllowed:false,subagentLists:{light:['claude:haiku']}});
  expect(view({background:'default'}).roles.background).toEqual({mode:'default',model:'claude-opus-5-5'});
  expect(view({config:{connectionId:tierIds.codex,model:'gpt-6.2-sol'}}).roles).toMatchObject({main:{provider:'openai'},small:'gpt-6-luna'});
  expect(view({config:{}}).roles).toMatchObject({main:null,small:null,background:{model:null}});
  // A provider with slots and no connection is named, not shown as a column.
  const alone=view({connections:tierConnections().slice(0,1)});
  expect(alone.providers.map(item=>item.id)).toEqual(['anthropic']);expect(alone.unconnected).toEqual(['OpenAI']);
  // A provider the owner took out of the slots altogether is still a column (it can be added back), with nothing picked.
  useAutoSlots({anthropic:defaultAutoSlots.anthropic!});
  const removed=view(),openai=provider(removed,'openai');
  expect(openai).toMatchObject({managed:false,optional:false});
  expect(openai.cells.light).toEqual({entries:[],defaults:['luna'],resolved:{subscription:null,api:null},auto:'gpt-6-luna'});
  expect(removed.excluded.find(item=>item.id==='gpt-6-luna')?.reason).toBe('OpenAI를 자동 선택에서 뺌 — 추가하면 쓰입니다');
 });
});

describe('agent.modelTierEfforts: the start effort per tier',()=>{
 const all=NativeEffort.options;
 it('reads, checks and writes the row; the ladder\'s first stage uses it; an unknown file keeps the default',async()=>{
  const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const row=startEffortSettingRows(store)[0]!;
  expect(row.key).toBe('agent.modelTierEfforts');
  expect(await row.read()).toBe('auto');
  expect(rungEffort({tier:'light',stage:0},all)).toBe('low');
  await row.write(row.parse({light:'medium',heavy:'high'}));
  expect(await row.read()).toEqual({light:'medium',standard:'medium',heavy:'high',frontier:'medium'});
  expect(JSON.parse(files.get(startEffortsFile)!)).toEqual({light:'medium',heavy:'high'});
  expect([rungEffort({tier:'light',stage:0},all),rungEffort({tier:'heavy',stage:0},all),rungEffort({tier:'heavy',stage:1},all),rungEffort({tier:'standard',stage:0},all)]).toEqual(['medium','high','high','medium']);
  expect(view().startEffort).toEqual({light:'medium',standard:'medium',heavy:'high',frontier:'medium'});
  expect(view().providers[0]!.ladder.steps.slice(0,2)).toEqual(['light haiku·medium','effort high']);
  // A model without that level gets the nearest one.
  expect(rungEffort({tier:'heavy',stage:0},['low','medium'])).toBe('medium');
  for(const bad of [{light:'xhigh'},{mega:'low'},'{"light":',['low']])expect(()=>row.parse(bad),JSON.stringify(bad)).toThrow(/형식/);
  await row.write(row.parse('auto'));
  expect(files.get(startEffortsFile)).toBe('{}');expect(await row.read()).toBe('auto');expect(startEfforts()).toEqual(ladderEffort);
  // Every spawn reads the escalation setting first: that read puts the stored start efforts in force (no change in native-agent).
  files.set(startEffortsFile,JSON.stringify({frontier:'high'}));
  expect((await readModelEscalation(store)).mode).toBe('progressive');
  expect(startEfforts().frontier).toBe('high');
  files.set(startEffortsFile,'{"frontier":"max"}');
  await readModelEscalation(store);
  expect(startEfforts()).toEqual(ladderEffort);
 });
});

describe('the settings API of the 모델 등급 screen over the real rows',()=>{
 const itemsOf=async(backend:ReturnType<typeof tierSettingsBackend>)=>new Map((await backend.view()).groups.flatMap(group=>group.items).map(item=>[item.key,item as typeof item&{detail?:ModelTierView}]));
 it('saves a cell in the shape agent.modelTiers already takes and answers with what it resolves to; a bad shape is a 422',async()=>{
  const backend=tierSettingsBackend();
  expect((await itemsOf(backend)).get('agent.modelTiers')).toMatchObject({value:'auto',detail:{version:1}});
  expect([...(await itemsOf(backend)).values()].filter(item=>item.detail).map(item=>item.key)).toEqual(['agent.modelTiers']);
  const saved=await backend.put('agent.modelTiers',{anthropic:{frontier:['fable'],heavy:['opus'],standard:['claude-opus-5-5'],light:['haiku']},openai:{frontier:['astra'],standard:['sol','terra'],light:['luna']}});
  expect(saved.status).toBe(200);
  const now=(await itemsOf(backend)).get('agent.modelTiers')!;
  expect(now.value).toMatchObject({anthropic:{standard:['claude-opus-5-5']}});
  expect(provider(now.detail!,'anthropic').cells.standard.resolved.subscription).toBe('claude-opus-5-5');
  const refused=await backend.put('agent.modelTiers',{anthropic:{mega:['opus']}});
  expect(refused).toMatchObject({status:422,body:{error:{code:'invalid_input',message:expect.stringContaining('형식')}}});
  expect((await backend.put('agent.modelTiers','auto')).status).toBe(200);
  expect((await itemsOf(backend)).get('agent.modelTiers')!.value).toBe('auto');
  expect(backend.files.get('model-tier-slots.json')).toBe('{}');
  backend.reset();
 });
});
