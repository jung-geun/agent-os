import {describe,expect,it} from 'vitest';
import {capabilityOf,compareModels,groupProviders,providerOf,representativeConnection,sortModels,versionOf} from '@agent-os/contracts/model-catalog';
import {NativeSideAnswer,NativeUsages,isSideCommand,nativeCommands,parseNativeCommand,usageResetIn} from '@agent-os/contracts/native-agent';
import {findModel,pickTierModel,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {modelChoices,textBar,usageOverview,usagesText,type OverviewConnection} from '../../apps/control/src/native-model-overview.ts';

const models=(list:[string,string][])=>list.map(([id,name])=>({id,name}));
// The lists as the owner's picker showed them, in the order the providers reported them.
const claudeAsListed=models([['claude-haiku-5-5','Claude Haiku 5.5'],['claude-opus-5-5','Claude Opus 5.5'],['claude-fable-5-1','Claude Fable 5.1'],['claude-fable-5','Claude Fable 5'],['claude-opus-5','Claude Opus 5'],['claude-sonnet-5-5','Claude Sonnet 5.5'],['claude-sonnet-5','Claude Sonnet 5'],['claude-mythos-5','Claude Mythos 5']]);
const codexAsListed=models([['gpt-daybreak-blue-latest','Daybreak Blue'],['gpt-daybreak-red-latest','Daybreak Red'],['gpt-6-astra','GPT-6 Astra'],['gpt-6.1-sol','GPT-6.1 Sol'],['gpt-6-sol','GPT-6 Sol'],['gpt-5.6-luna','GPT-5.6 Luna'],['gpt-5.5','GPT-5.5'],['gpt-5.5-pro','gpt-5.5-pro'],['gpt-5.4','GPT-5.4'],['gpt-5.4-pro','GPT-5.4 Pro'],['gpt-5.4-mini','GPT-5.4 Mini'],['gpt-5.4-nano','GPT-5.4 Nano']]);
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',C='33333333-3333-4333-8333-333333333333';
const now=Date.parse('2026-12-09T00:00:00Z'),inHours=(hours:number)=>Math.round(now/1000+hours*3600);

describe('model ranking',()=>{
 it('ranks the 2026-12 Claude and GPT lineups newest version first',()=>{
  const claude=models([['claude-opus-5-5','Claude Opus 5.5'],['claude-fable-5-2','Claude Fable 5.2'],['claude-mythos-5-2','Claude Mythos 5.2'],['claude-haiku-5-5','Claude Haiku 5.5'],['claude-sonnet-5-5','Claude Sonnet 5.5']]);
  expect(sortModels(claude).map(model=>model.name)).toEqual(['Claude Opus 5.5','Claude Sonnet 5.5','Claude Haiku 5.5','Claude Mythos 5.2','Claude Fable 5.2']);
  const gpt=models([['gpt-6-luna','GPT-6 Luna'],['gpt-6.1-terra','GPT-6.1 Terra'],['gpt-6.2-sol','GPT-6.2 Sol'],['gpt-6.2-astra','GPT-6.2 Astra']]);
  expect(sortModels(gpt).map(model=>model.name)).toEqual(['GPT-6.2 Sol','GPT-6.2 Astra','GPT-6.1 Terra','GPT-6 Luna']);
 });
 it('lists newest versions first and, within a version, the more capable family first',()=>{
  expect(sortModels(claudeAsListed).map(model=>model.name)).toEqual(['Claude Opus 5.5','Claude Sonnet 5.5','Claude Haiku 5.5','Claude Fable 5.1','Claude Mythos 5','Claude Opus 5','Claude Fable 5','Claude Sonnet 5']);
  expect(sortModels(codexAsListed).map(model=>model.name)).toEqual(['GPT-6.1 Sol','GPT-6 Sol','GPT-6 Astra','GPT-5.6 Luna','gpt-5.5-pro','GPT-5.5','GPT-5.4 Pro','GPT-5.4','GPT-5.4 Mini','GPT-5.4 Nano','Daybreak Blue','Daybreak Red']);
  // The order never depends on the order the provider reported.
  expect(sortModels([...claudeAsListed].reverse())).toEqual(sortModels(claudeAsListed));
 });
 it('ranks families Mythos > Opus > Fable > Sonnet > Haiku and Sol > Astra > Terra > Luna, Pro > base > Mini > Nano, unknown last',()=>{
  const rank=(ids:string[])=>ids.map(id=>capabilityOf({id}));
  const descending=(values:number[])=>values.every((value,index)=>index===0||values[index-1]!>value);
  expect(descending(rank(['claude-mythos-5','claude-opus-5','claude-fable-5','claude-sonnet-5','claude-haiku-5']))).toBe(true);
  expect(descending(rank(['gpt-6-sol','gpt-6-astra','gpt-6-terra','gpt-6-luna']))).toBe(true);
  expect(descending(rank(['gpt-5.4-pro','gpt-5.4','gpt-5.4-mini','gpt-5.4-nano']))).toBe(true);
  // A family the list does not know comes after the known ones of its version, and an unversioned alias after every numbered model.
  expect(sortModels(models([['claude-zephyr-5','Claude Zephyr 5'],['claude-haiku-5','Claude Haiku 5'],['claude-sonnet-latest','Sonnet latest']])).map(model=>model.id)).toEqual(['claude-haiku-5','claude-zephyr-5','claude-sonnet-latest']);
 });
 it('reads versions from ids without dates or sizes, and from the name when the id has none',()=>{
  expect(versionOf('claude-opus-4-20250514')).toEqual([4]);
  expect(versionOf('gpt-4.1-2025-04-14')).toEqual([4,1]);
  expect(versionOf('llama-3.1-70b')).toEqual([3,1]);
  expect(compareModels({id:'opus-latest',name:'Claude Opus 5.5'},{id:'opus-old',name:'Claude Opus 5'})).toBeLessThan(0);
 });
 it('is the order the router picks by: newest of a tier, the newest match for a name',()=>{
  const own:RouterConnection={id:A,providerId:'anthropic',status:'configured',models:claudeAsListed};
  expect(pickTierModel([own],own,'heavy')?.model).toBe('claude-opus-5-5');
  expect(pickTierModel([own],own,'standard')?.model).toBe('claude-sonnet-5-5');
  expect(findModel([own],own,'fable')?.model).toBe('claude-fable-5-1');
  // Same version: the more capable family wins a loose match.
  expect(findModel([own],own,'claude 5')?.model).toBeUndefined();
  expect(findModel([own],own,'5')?.model).toBe('claude-opus-5-5');
 });
});

describe('provider groups',()=>{
 const team={id:A,providerId:'anthropic',label:'Claude Team 5x · team-owner@example.com',status:'configured',models:claudeAsListed.filter(model=>model.id!=='claude-mythos-5')};
 const max={id:B,providerId:'anthropic',label:'Claude Max 20x · max-owner@example.com',status:'configured',models:claudeAsListed};
 const codex={id:C,providerId:'openai-codex',label:'Codex Pro',status:'configured',models:codexAsListed};
 it('shows several accounts of one provider as one group with the union of their models, one entry per model id',()=>{
  const groups=groupProviders([codex,team,max]);
  expect(groups.map(group=>group.label)).toEqual(['Claude · 계정 2개','Codex']);
  const claude=groups[0]!;
  expect(claude.connections.map(item=>item.id)).toEqual([A,B]);
  expect(claude.models.map(model=>model.name)).toEqual(sortModels(claudeAsListed).map(model=>model.name));
  expect(new Set(claude.models.map(model=>model.id)).size).toBe(claude.models.length);
  expect(claude.models.find(model=>model.id==='claude-opus-5-5')?.connectionIds).toEqual([A,B]);
  expect(claude.models.find(model=>model.id==='claude-mythos-5')?.connectionIds).toEqual([B]);
 });
 it('puts the provider of the default model first, then the rest by name, and leaves out disconnected accounts',()=>{
  expect(groupProviders([team,max,codex],{first:'openai-codex'}).map(group=>group.name)).toEqual(['Codex','Claude']);
  expect(groupProviders([{...team,status:'disconnected'},max,codex]).map(group=>group.label)).toEqual(['Claude','Codex']);
  // A connection without a provider id is its own group, named by its label.
  expect(groupProviders([{id:'x',label:'내 서버',status:'configured',models:[{id:'m'}]}])[0]).toMatchObject({key:'connection:x',label:'내 서버',providerId:null});
  expect(providerOf([team,max],B)).toBe('anthropic');
  expect(providerOf([team],'nope')).toBeNull();
 });
 it('stores a choice with the account already stored when it offers the model, else the first that does',()=>{
  const [claude]=groupProviders([team,max]);
  expect(representativeConnection(claude!,'claude-opus-5-5',B)).toBe(B);
  expect(representativeConnection(claude!,'claude-opus-5-5',null)).toBe(A);
  expect(representativeConnection(claude!,'claude-mythos-5',A)).toBe(B);
  expect(representativeConnection(claude!,'no-such-model',A)).toBeNull();
 });
 it('offers at most 25 choices with "follow the default" first, each provider keeping a share and the model in use',()=>{
  const many={id:C,providerId:'openai-codex',label:'Codex Pro',status:'configured',models:Array.from({length:40},(_,index)=>({id:'gpt-6.'+index,name:'GPT-6.'+index}))};
  const groups=groupProviders([team,max,many]);
  const choices=modelChoices(groups,{current:{provider:'openai-codex',model:'gpt-6.0'},own:true,fallback:'Claude Opus 5.5'});
  expect(choices).toHaveLength(25);
  expect(choices[0]).toMatchObject({value:'default',label:'기본 모델 따르기',current:false});
  expect(choices.filter(choice=>choice.value.startsWith('anthropic/'))).toHaveLength(8);
  expect(choices.filter(choice=>choice.value.startsWith('openai-codex/'))).toHaveLength(16);
  expect(choices.find(choice=>choice.current)?.value).toBe('openai-codex/gpt-6.0');
  expect(choices[1]).toMatchObject({value:'anthropic/claude-opus-5-5',label:'Claude Opus 5.5',group:'Claude · 계정 2개'});
  for(const choice of choices){expect(choice.label.length).toBeLessThanOrEqual(100);expect(choice.description.length).toBeLessThanOrEqual(100);expect(choice.value.length).toBeLessThanOrEqual(100);}
  expect(NativeSideAnswer.safeParse({command:'model',text:'x',choices}).success).toBe(true);
 });
});

describe('/usages overview',()=>{
 const window=(used:number,hours:number,seconds:number)=>({usedPercent:used,resetsAt:inHours(hours),windowSeconds:seconds});
 const accounts:OverviewConnection[]=[
  {id:A,providerId:'anthropic',label:'Claude Team 5x · team-owner@example.com',status:'configured',models:claudeAsListed,plan:{name:'Claude Team',detail:'5x',known:true,email:'team-owner@example.com'},
   account:{state:'ok',usage:{checkedAt:new Date(now-60_000).toISOString(),fiveHour:window(30,2,18000),sevenDay:window(85,6*24,604800)}}},
  {id:B,providerId:'anthropic',label:'Claude Max 20x · max-owner@example.com',status:'configured',models:claudeAsListed,plan:{name:'Claude Max',detail:'20x',known:true},
   account:{state:'ok',usage:{checkedAt:new Date(now-120_000).toISOString(),fiveHour:window(10,3,18000),sevenDay:window(15,35,604800),...{sevenDayFable:window(99,35,604800)}} as never}},
  {id:C,providerId:'openai-codex',label:'Codex Pro',status:'configured',models:codexAsListed,account:{state:'ok',usage:{checkedAt:new Date(now-60_000).toISOString(),fiveHour:window(100,1,18000),plan:'pro'} as never}},
 ];
 it('shows every provider with its accounts, plans, windows, state and the account the router prefers',()=>{
  const usages=NativeUsages.parse(usageOverview(accounts,{now,current:{connectionId:A,model:'claude-opus-5-5'},first:'anthropic'}));
  expect(usages.providers.map(provider=>[provider.name,provider.state])).toEqual([['Claude · 계정 2개','warn'],['Codex','exhausted']]);
  const [team,max]=usages.providers[0]!.accounts;
  expect(team).toMatchObject({label:'team-owner@example.com',plan:'Team 5x',state:'warn',preferred:false});
  expect(team!.windows.map(item=>[item.label,item.usedPercent])).toEqual([['5h',30],['7d',85]]);
  // B's 7-day period ends first (35h against 6 days), so the router sends the next run there; its per-model window is shown too.
  expect(max).toMatchObject({label:'max-owner@example.com',plan:'Max 20x',state:'exhausted',preferred:true});
  expect(max!.windows.map(item=>item.label)).toEqual(['5h','7d','7d Fable']);
  expect(usages.providers[1]!.accounts[0]).toMatchObject({label:'Codex Pro',plan:'Pro',state:'exhausted',preferred:false});
 });
 it('prints a text bar per window with what is left and when it resets',()=>{
  const usages=usageOverview(accounts,{now,current:{connectionId:A,model:'claude-opus-5-5'},cooling:new Map([[C,now+60_000]])});
  const text=usagesText(usages,now);
  expect(text).toContain('Claude · 계정 2개 !');
  expect(text).toContain(' max-owner@example.com (Max 20x) ✗ ← 다음 실행');
  expect(text).toContain('  7d  ██░░░░░░░░  15% 남음 · 6d');
  expect(text).toContain('  7d       █████████░  85% 남음 · 1d 11h');
  expect(text).toContain('  7d Fable ░░░░░░░░░░   1% 남음 · 1d 11h');
  expect(text).toContain('Codex ✗');
  expect(text).toContain('한도 오류로 잠시 쉼');
  expect(text.startsWith('**연결된 프로바이더 사용량**\n```\n')).toBe(true);
  expect(textBar(85)).toBe('█████████░');
  expect([usageResetIn(inHours(0.5),now),usageResetIn(inHours(3.5),now),usageResetIn(inHours(35),now),usageResetIn(inHours(-1),now),usageResetIn(null,now)]).toEqual(['30m','3h 30m','1d 11h','지금','']);
 });
 it('says plainly when nothing is signed in or a reading is missing',()=>{
  expect(usagesText(usageOverview([],{now}),now)).toContain('로그인된 AI 프로바이더가 없습니다');
  const fresh=usageOverview([{id:A,providerId:'anthropic',label:'Claude',status:'configured',models:claudeAsListed}],{now});
  expect(fresh.providers[0]!.accounts[0]!.state).toBe('unknown');
  expect(usagesText(fresh,now)).toContain('한도 기록 없음');
 });
 it('is a side command of its own next to /usage',()=>{
  expect(nativeCommands.map(command=>command.name)).toContain('usages');
  expect(parseNativeCommand('/usages')).toEqual({name:'usages',args:''});
  expect(parseNativeCommand('/usage')).toEqual({name:'usage',args:''});
  expect(isSideCommand({name:'usages',args:''})).toBe(true);
 });
});
