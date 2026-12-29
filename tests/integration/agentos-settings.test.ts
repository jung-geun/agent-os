import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NativeDiscordStatus,isSideCommand,parseNativeCommand} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import type {AgentOSSettings} from '../../apps/control/src/agentos-settings.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,userTexts} from './native-model.ts';
import {TOKEN} from './fake-discord.ts';
import {lastResult,settingsCall,settingsScript} from './agentos-settings-script.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';

const MANAGER='111111111',MEMBER='222222222',OTHER='333333333';
describe('agentos_settings: the agent reads and, for a manager, changes AgentOS settings',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined,discord:DiscordChannelService|undefined,directory:string,audits:{type:string;payload:Record<string,unknown>}[],settings:AgentOSSettings;
 // agentos_settings is an optional tool (native-prompt.ts): here it is loaded from the start, as agent.eagerTools does.
 beforeEach(async()=>{f=await integrationFixture();await writeEagerTools(f.store,['agentos_settings']);await mkdir(join(f.config.home,'native-workspace'),{recursive:true});directory=await mkdtemp(join(tmpdir(),'settings-'));audits=[];},60000);
 afterEach(async()=>{await discord?.close();await agent?.close();agent=undefined;discord=undefined;await rm(directory,{recursive:true,force:true});await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>)=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  discord=new DiscordChannelService(store,agent);
  // Not connected (switched off), but with a saved token, allowed users and one manager.
  await discord.update({enabled:false,token:TOKEN,allowedUserIds:[MANAGER,MEMBER],managerUserIds:[MANAGER]});
  settings=installAgentOSSettings(agent,{agent,discord,store:f.store,audit:async(type,payload)=>{audits.push({type,payload});}});
  return agent;
 };
 const ask=async(service:NativeAgentService,sessionId:string,message:string,key=message)=>{
  const accepted=await service.submit(sessionId,{message,idempotencyKey:key});
  return service.completion(accepted.runId);
 };
 const fromDiscord=async(service:NativeAgentService,userId:string,message:string,ref='dm-'+userId)=>{
  const accepted=await service.submitExternal({channel:'discord',externalRef:ref,title:'DM',message,idempotencyKey:'discord:'+Math.random(),origin:{kind:'dm',channelId:ref,userId}});
  return service.completion(accepted.runId);
 };

 it('the web console owner can change a setting through the same service, and the change is audited',async()=>{
  const model=scriptedModel(settingsScript),service=await make(model);
  const session=await service.createSession({});
  const done=await ask(service,session.id,'SET turns.turns 150');
  expect(done.finalText).toContain('변경했습니다: turns.turns 100 → 150');
  expect(service.turnLimit().turns).toBe(150);
  // The tool is offered and carries its own rules (no separate prompt guide).
  expect(toolNamesOf(model.requests[0]!)).toContain('agentos_settings');
  expect(JSON.stringify((model.requests[0]!.context as {tools:unknown[]}).tools)).toContain('untainted owner or chat manager');
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({type:'agentos_settings.set',payload:{key:'turns.turns',actor:'웹 콘솔 소유자',old:100,new:150,status:'applied',requester:{kind:'owner'}}});
  expect((await settings.history())[0]).toMatchObject({key:'turns.turns',old:100,new:150});
  const history=await ask(service,session.id,'HISTORY','h');
  expect(history.finalText).toContain('turns.turns  100 → 150');
 },60000);

 it('the generic settings tool cannot enable automatic cleanup even for a web-owner run',async()=>{
  const service=await make(scriptedModel(settingsScript));
  const {Housekeeping}=await import('../../apps/control/src/housekeeping.ts');
  const cleanup=new Housekeeping({store:f.store,entries:async()=>[],restore:async()=>{}});settings.deps.housekeeping=cleanup;
  const session=await service.createSession({});
  expect((await ask(service,session.id,'SET housekeeping.autoDisable true')).finalText).toContain('직접 변경');
  expect((await cleanup.list()).settings.autoDisable).toBe(false);
  await settings.ownerSet({key:'housekeeping.interval',value:0,reason:'fake owner pauses schedule'});
  expect((await cleanup.list()).next).toBeNull();
 });
 it('a Discord manager can change a setting; an allowed user who is not a manager is refused',async()=>{
  const service=await make(scriptedModel(settingsScript));
  const managed=await fromDiscord(service,MANAGER,'SET agent.effort "high"');
  expect(managed.finalText).toContain('변경했습니다: agent.effort "auto" → "high"');
  expect((await service.status()).config.effort).toBe('high');
  const refused=await fromDiscord(service,MEMBER,'SET agent.effort "low"');
  expect(refused.finalText).toContain('이 설정 변경은 관리자만 요청할 수 있습니다');
  expect((await service.status()).config.effort).toBe('high');
  expect(audits.map(item=>item.payload.actor)).toEqual(['Discord 사용자 '+MANAGER+' (관리자)']);
  // A manager role taken away counts at once, for the next request.
  await discord!.update({enabled:false,allowedUserIds:[MANAGER,MEMBER],managerUserIds:[]});
  expect((await fromDiscord(service,MANAGER,'SET agent.effort "low"')).finalText).toContain('관리자만');
 },60000);

 it('a non-manager message sent while a manager\'s run works is queued as its own run, so it never changes what that run may do',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request,call)=>{
   if(call===0)return {hold:gate,tools:[{name:'list_dir',args:{path:'.'}}]};
   if(call===1)return {tools:[{name:'agentos_settings',args:{action:'set',key:'turns.turns',value:200,reason:'관리자 요청'}}]};
   return {text:'결과: '+lastResult(request)};
  });
  const service=await make(model);
  const first=await service.submitExternal({channel:'discord',externalRef:'room',title:'room',message:'설정 바꿔줘',idempotencyKey:'m1',origin:{kind:'guild',channelId:'room',guildId:'98765',userId:MANAGER}});
  for(let attempt=0;attempt<200&&model.requests.length===0;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
  // Run policy (docs/guest-safety.md §4.3): a lower role's message is no longer steered into a manager's run; it waits as a run of
  // its own, so the manager's run is not demoted (before: it was steered in and the run could no longer change settings).
  const queued=await service.submitExternal({channel:'discord',externalRef:'room',title:'room',message:'턴 한도 200으로 해',idempotencyKey:'m2',origin:{kind:'guild',channelId:'room',guildId:'98765',userId:MEMBER}});
  expect(queued.steered).toBeFalsy();
  expect(queued.runId).not.toBe(first.runId);
  release();
  const done=await service.completion(first.runId);
  expect(done.finalText).toContain('turns.turns');
  expect(service.turnLimit().turns).toBe(200);
  await service.completion(queued.runId);
  // The record keeps who sent each message.
  const detail=await service.detail((await service.listSessions()).items.find(item=>item.channel==='discord')!.id);
  expect(detail.events.find(event=>event.type==='run.queued')?.payload.requester).toEqual({kind:'discord',userId:MANAGER,manager:true});
  expect(detail.events.filter(event=>event.type==='run.queued').map(event=>event.payload.requester)).toEqual([{kind:'discord',userId:MANAGER,manager:true},{kind:'discord',userId:MEMBER,manager:false}]);
  expect(detail.events.filter(event=>event.type==='run.steered')).toHaveLength(0);
 },60000);

 it('a sub-agent can read settings but never change them; automations are not managers',async()=>{
  const model=scriptedModel(request=>{
   const texts=userTexts(request),result=lastResult(request);
   if(texts.some(text=>text.includes('CHILD'))){
    if(result===null)return {tools:[{name:'agentos_settings',args:{action:'set',key:'turns.turns',value:30,reason:'하위 에이전트 시도'}}]};
    return {text:'하위 결과: '+result};
   }
   if(result===null)return texts.at(-1)?.startsWith('SET')?settingsCall(texts.at(-1)!)!:{tools:[{name:'spawn_agent',args:{role:'task',task:'CHILD 설정 바꾸기'}}]};
   const id=/Started task agent ([0-9a-f-]{36})/.exec(result)?.[1];
   if(id)return {tools:[{name:'wait_agent',args:{runId:id}}]};
   return {text:'결과: '+result};
  });
  const service=await make(model);
  const session=await service.createSession({});
  const done=await ask(service,session.id,'하위 에이전트에게 맡겨');
  expect(done.finalText).toContain('하위 에이전트는 AgentOS 설정을 읽기만 할 수 있습니다');
  expect(service.turnLimit().turns).toBe(100);
  const child=model.requests.find(request=>userTexts(request).some(text=>text.includes('CHILD')))!;
  expect(toolNamesOf(child)).toContain('agentos_settings');
  // An automation's run (its request key and requester) is refused too.
  const automated=await service.submit(session.id,{message:'SET turns.turns 120',idempotencyKey:'automation:x'},{kind:'automation',id:'a1'});
  // Refused by the run policy before the tool runs (automations only read settings); the tool's own refusal stays behind it.
  const automatedText=(await service.completion(automated.runId)).finalText;
  expect(automatedText).toContain('이 설정 변경은 관리자만 요청할 수 있습니다');
  expect(automatedText).toContain('자동화 권한에서 읽기만');
  expect(audits).toEqual([]);
 },60000);

 it('never returns secrets, surfaces validation errors and lists what each setting allows',async()=>{
  const service=await make(scriptedModel(settingsScript));
  const session=await service.createSession({});
  const list=await ask(service,session.id,'LIST','l');
  expect(list.finalText).toContain('요청자: 웹 콘솔 소유자');
  expect(list.finalText).toContain('discord.token: 설정됨');
  expect(list.finalText).toContain('turns.turns = 100');
  expect(list.finalText).toContain('web.search.failover = true');
  expect(list.finalText).toContain('web.search.ollamaKey: 없음');
  expect(list.finalText).toContain('discord.managerUserIds = ["'+MANAGER+'"]');
  expect(list.finalText).toContain('변경: 웹 콘솔 소유자만');
  expect(list.finalText).not.toContain(TOKEN);
  const secret=await ask(service,session.id,'GET discord.token','g');
  expect(secret.finalText).toContain('비밀 값');
  expect(secret.finalText).not.toContain(TOKEN);
  expect((await ask(service,session.id,'SET turns.turns 5','v1')).finalText).toContain('10~280 사이의 정수여야 합니다');
  expect((await ask(service,session.id,'SET agent.effort "turbo"','v2')).finalText).toContain('추론 강도는');
  expect((await ask(service,session.id,'SET agent.defaultModel "no-such-model"','v3')).finalText).toContain('찾지 못했습니다');
  expect((await ask(service,session.id,'SET nothing.here 1','v4')).finalText).toContain('설정은 없습니다');
  expect(audits).toEqual([]);
  // Nothing in the audit or the tool results ever carried the token.
  expect(JSON.stringify(await settings.history())).not.toContain(TOKEN);
 },60000);

 it('managers must be allowed users, and only the console owner changes the manager list',async()=>{
  const service=await make(scriptedModel(settingsScript));
  await expect(discord!.update({enabled:false,allowedUserIds:[MANAGER],managerUserIds:[OTHER]})).rejects.toThrow('관리자는 허용된 사용자여야 합니다');
  // An older client that leaves managers out keeps those still allowed.
  await discord!.update({enabled:false,allowedUserIds:[MANAGER,MEMBER]});
  expect(NativeDiscordStatus.parse(discord!.status()).managerUserIds).toEqual([MANAGER]);
  const fromManager=await fromDiscord(service,MANAGER,'SET discord.managerUserIds ["'+MANAGER+'","'+MEMBER+'"]');
  expect(fromManager.finalText).toContain('직접 변경');
  // Even an owner-requested agent run cannot change roles; the owner must use a direct client.
  const session=await service.createSession({});
  expect((await ask(service,session.id,'SET discord.managerUserIds ["'+MANAGER+'","'+MEMBER+'"]','o2')).finalText).toContain('직접 변경');
  await expect(settings.ownerSet({key:'discord.managerUserIds',value:[OTHER],reason:'test'})).rejects.toThrow('관리자는 허용된 사용자여야 합니다');
  await settings.ownerSet({key:'discord.managerUserIds',value:[MANAGER,MEMBER],reason:'test'});
  // A Discord manager cannot demote another manager by taking them off the allowed list either.
  expect(discord!.status().managerUserIds).toEqual([MANAGER,MEMBER]);
  await expect(settings.ownerSet({key:'discord.allowedUserIds',value:[MANAGER],reason:'test'})).rejects.toThrow('관리자는 허용된 사용자여야 합니다');
  expect(discord!.status().allowedUserIds).toEqual([MANAGER,MEMBER]);
  expect(discord!.isManager(MEMBER)).toBe(true);
 },60000);

 const cardFor=async(service:NativeAgentService,sessionId:string)=>{
  const card=()=>service.questions.open(sessionId).find(ask=>ask.question.call?.tool==='agentos_settings');
  await vi.waitFor(()=>expect(card()).toBeDefined(),{timeout:10000});
  return card()!;
 };
 it('requires a real owner card, even when the model passes confirm:true',async()=>{
  const service=await make(scriptedModel(settingsScript));
  const accepted=await service.submitExternal({channel:'discord',externalRef:'dm-setting',title:'DM',message:'SET agent.restrictToWorkspace true confirm',idempotencyKey:'manager-request',origin:{kind:'dm',channelId:'dm-setting',userId:MANAGER}});
  const session=(await service.listSessions()).items.find(item=>item.channel==='discord')!;
  const card=await cardFor(service,session.id);
  expect(card.question.call?.input).toContain('"이전 값": false');
  expect(card.question.call?.input).toContain('"새 값": true');
  const message='질문: '+card.question.question+'\n답변: 승인';
  expect((await service.status()).config.restrictToWorkspace).toBe(false);
  await expect(service.submit(session.id,{message,idempotencyKey:'manager-tries'},{kind:'discord',manager:true,userId:MANAGER})).rejects.toMatchObject({status:403});
  await service.submit(session.id,{message,idempotencyKey:'owner-approves'});
  expect((await service.completion(accepted.runId)).finalText).toContain('예약했습니다');
  await service.whenIdle();
  expect((await service.status()).config.restrictToWorkspace).toBe(true);
  expect(audits.map(item=>item.payload.status)).toEqual(['pending','scheduled','applied']);
 },60000);

 it('a scheduled change that fails when applied tells the requester\'s channel and shows in the next get/list',async()=>{
  const service=await make(scriptedModel(settingsScript));
  const sent:{text:string;target?:{channelId?:string}|undefined}[]=[];
  installAgentOSSettings(service,{agent:service,discord:discord!,store:f.store,audit:async(type,payload)=>{audits.push({type,payload});},
   automations:{list:()=>({items:[]}),update:async()=>undefined,notifyOwner:async(text,target)=>{sent.push({text,target});}}});
  vi.spyOn(service,'updateConfig').mockRejectedValue(new Error('봇이 채널 123을 볼 수 없습니다'));
  const accepted=await service.submitExternal({channel:'discord',externalRef:'987654321',title:'DM',message:'SET agent.enabled false confirm',idempotencyKey:'fail',origin:{kind:'dm',channelId:'987654321',userId:MANAGER}});
  const session=(await service.listSessions()).items.find(item=>item.channel==='discord')!;
  const card=await cardFor(service,session.id);
  await service.submit(session.id,{message:'질문: '+card.question.question+'\n답변: 승인',idempotencyKey:'approve'});
  const answer=await service.completion(accepted.runId);
  expect(answer.finalText).toContain('예약했습니다');
  await service.whenIdle();
  expect(audits.map(item=>item.payload.status)).toEqual(['pending','scheduled','failed']);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain('설정 변경 실패: agent.enabled — 봇이 채널 123을 볼 수 없습니다');
  expect(sent[0]!.target).toEqual({channelId:'987654321'});
  vi.restoreAllMocks();
  const get=await ask(service,(await service.createSession({})).id,'GET agent.enabled');
  expect(get.finalText).toContain('마지막 예약 변경 실패: agent.enabled — 봇이 채널 123을 볼 수 없습니다');
 },60000);

 it('/settings answers beside the conversation without the model; /effort from a non-manager is refused',async()=>{
  // The same model twice: /effort offers only the levels the conversation's model supports, so `high` needs one that reasons.
  const spec={...nativeSpec},model=scriptedModel(settingsScript,[spec]),service=await make(model);
  expect(isSideCommand(parseNativeCommand('/settings')!)).toBe(true);
  const side=await service.sideCommand({message:'/settings'});
  expect(side.text).toContain('AgentOS 설정');
  expect(side.text).toContain('turns.turns = 100');
  expect(side.text).toContain('discord.token: 설정됨');
  expect(side.text).not.toContain(TOKEN);
  const fromChannel=await service.side({channel:'discord',externalRef:'dm-x',message:'/settings'});
  expect(fromChannel?.text).toContain('agent.effort');
  expect(model.requests).toHaveLength(0);
  expect((await fromDiscord(service,MEMBER,'/effort high')).finalText).toContain('관리자만 바꿀 수 있습니다');
  expect((await service.status()).config.effort).toBe('auto');
  expect((await fromDiscord(service,MANAGER,'/effort high')).finalText).toContain('추론 강도는 `auto`, `off` 중 하나입니다');
  expect((await service.status()).config.effort).toBe('auto');
  spec.reasoning=true;
  expect((await fromDiscord(service,MANAGER,'/effort high')).finalText).toContain('바꿨습니다');
  expect((await service.status()).config.effort).toBe('high');
 },60000);
});
