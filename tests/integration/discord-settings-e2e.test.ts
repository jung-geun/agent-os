import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';
import {settingsScript} from './agentos-settings-script.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';

const MEMBER='555555555';

/** The real agent behind the real Discord service and a fake Discord: who may have the agent change AgentOS settings from Discord. */
describe('AgentOS settings from Discord',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService|undefined,service:DiscordChannelService|undefined,problems:string[];
 beforeEach(async()=>{
  f=await integrationFixture();await writeEagerTools(f.store,['agentos_settings']);await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-settings-'));problems=[];
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const start=async()=>{
  const model=scriptedModel(settingsScript);
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  installAgentOSSettings(agent,{agent,discord:service,store:f.store,audit:async()=>{}});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER]});
  await until(()=>service!.status().state==='ready','ready');
  return model;
 };
 const reply=(text:string)=>until(()=>discord.in(CHANNEL).some(message=>message.content.includes(text)),'reply containing '+text);

 it('a manager\'s request is processed, an allowed non-manager is refused, and /settings shows the catalogue without the model',async()=>{
  const model=await start();
  discord.message('SET agent.effort "high"');
  await reply('변경했습니다: agent.effort "auto" → "high"');
  expect((await agent!.status()).config.effort).toBe('high');
  await agent!.whenIdle();
  discord.message('SET agent.effort "low"',{author:{id:MEMBER}});
  await reply('이 설정 변경은 관리자만 요청할 수 있습니다');
  expect((await agent!.status()).config.effort).toBe('high');
  await agent!.whenIdle();
  // A typed /settings is a side answer: nothing recorded, no model request.
  const before=model.requests.length;
  discord.message('/settings',{author:{id:MEMBER}});
  await reply('AgentOS 설정');
  const answer=discord.in(CHANNEL).find(message=>message.content.includes('AgentOS 설정'))!;
  expect(answer.content).toContain('곁가지 답변');
  // So is the slash command, answered only to the asker.
  discord.command('settings');
  await until(()=>discord.webhooks.some(hook=>String(hook.body.content).includes('AgentOS 설정')),'slash /settings answer');
  expect(discord.callbacks.at(-1)!.body).toMatchObject({type:5,data:{flags:64}});
  expect(discord.commandSets.at(-1)!.body as {name:string}[]).toEqual(expect.arrayContaining([expect.objectContaining({name:'settings'})]));
  expect(model.requests.length).toBe(before);
  // The token never reaches Discord in any answer.
  expect([...discord.messages.values()].some(message=>message.content.includes(TOKEN))).toBe(false);
  expect(discord.webhooks.some(hook=>JSON.stringify(hook.body).includes(TOKEN))).toBe(false);
  // A non-manager cannot change a setting for every conversation with a command either.
  discord.message('/effort low',{author:{id:MEMBER}});
  await reply('관리자만 바꿀 수 있습니다');
  expect((await agent!.status()).config.effort).toBe('high');
  expect(problems).toEqual([]);
 },60000);

 it('a Discord manager\'s change to the Discord settings waits until the reply is posted, then applies',async()=>{
  await start();
  discord.message('SET discord.allowedUserIds ["'+OWNER+'","'+MEMBER+'","666666666"]');
  const a=agent!;
  let sessionId:string|undefined;
  await vi.waitFor(async()=>{
   sessionId=(await a.listSessions()).items.find(item=>item.channel==='discord')?.id;
   expect(sessionId&&a.questions.open(sessionId).some(ask=>ask.question.call?.tool==='agentos_settings')).toBe(true);
  },{timeout:10000});
  const card=a.questions.open(sessionId!).find(ask=>ask.question.call?.tool==='agentos_settings')!;
  await a.submit(sessionId!,{message:'질문: '+card.question.question+'\n답변: 승인',idempotencyKey:'owner-approval'});
  await reply('예약했습니다: discord.allowedUserIds');
  await agent!.whenIdle();
  await until(()=>service!.status().allowedUserIds.includes('666666666'),'allowed list applied');
  expect(service!.status().managerUserIds).toEqual([OWNER]);
  await until(()=>service!.status().state==='ready','reconnected');
  expect(problems).toEqual([]);
 },60000);
});
