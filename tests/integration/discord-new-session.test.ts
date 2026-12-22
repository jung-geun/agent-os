import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {composerRoute,sideTag} from '../../apps/web/src/agent-chat-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/** `/new` in a Discord channel: the channel moves to a fresh session, the old one stays (unbound) and keeps working. */
describe('/new in a Discord channel',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService;
 let requests:string[][];
 let gate:{hold:Promise<void>;open:()=>void}|null;
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-new-'));store=new PrivateStore(directory);await store.initialize();
  requests=[];gate=null;
 },60000);
 afterEach(async()=>{gate?.open();await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const start=async()=>{
  const decide=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0]):Turn=>{
   const users=userTexts(request);requests.push(users);
   const last=users.at(-1)??'';
   if(last.includes('느린 작업')&&gate)return {text:'느린 답변 끝',hold:gate.hold};
   return {text:'답: '+last};
  };
  const model=scriptedModel(decide);
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:()=>{}});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const says=(text:string)=>[...discord.messages.values()].filter(message=>message.content.includes(text)).length;
 const discordSessions=async()=>(await agent.listSessions()).items.filter(item=>item.channel==='discord');
 const chat=async(text:string,reply:string)=>{discord.message(text);await until(()=>says(reply)>=1,'reply '+reply);await agent.whenIdle();};

 it('registers /new, /sessions and /resume as Discord slash commands',async()=>{
  await start();
  await until(()=>discord.commandSets.length>=1,'registered');
  const names=(discord.commandSets.at(-1)!.body as {name:string}[]).map(item=>item.name);
  expect(names).toEqual(expect.arrayContaining(['new','sessions','resume']));
 });

 it('opens a fresh session: the next message has no earlier context, the old session stays and is listed',async()=>{
  await start();
  await chat('첫번째 질문','답: 첫번째 질문');
  const [old]=await discordSessions();
  expect(old!.externalRef).toBe(CHANNEL);
  discord.message('/new');
  await until(()=>says('🆕 새 세션을 시작했습니다')===1,'new notice');
  expect([...discord.messages.values()].find(m=>m.content.includes('🆕'))!.content).toContain('이전 세션: '+old!.title);
  expect(says('(웹에서 계속 볼 수 있음)')).toBe(1);
  // Nothing was recorded in the old session for the command, and the channel is unbound until the next message.
  const unbound=(await discordSessions()).find(item=>item.id===old!.id)!;
  expect(unbound.externalRef).toMatch(new RegExp('^'+CHANNEL+'#archived:\\d+$'));
  await chat('두번째 질문','답: 두번째 질문');
  const sessions=await discordSessions();
  expect(sessions).toHaveLength(2);
  const fresh=sessions.find(item=>item.id!==old!.id)!;
  expect(fresh.externalRef).toBe(CHANNEL);
  // The model saw only the new message for the new session.
  const second=requests.filter(users=>users.at(-1)==='두번째 질문');
  expect(second).toHaveLength(1);
  expect(second[0]).toEqual(['두번째 질문']);
  // The old session keeps its history.
  const detail=await agent.detail(old!.id);
  expect(detail.runs.map(run=>run.prompt)).toEqual(['첫번째 질문']);
  // A message right after /new again (nothing said yet in the new one) does not pile up sessions.
  discord.message('/new 리팩터링');
  await until(()=>says('🆕 새 세션을 시작했습니다')===2,'second new');
  expect(await discordSessions()).toHaveLength(3);
  expect((await discordSessions()).find(item=>item.externalRef===CHANNEL)!.title).toBe('리팩터링');
  discord.message('/new');
  await until(()=>says('이미 비어 있는 새 세션')===1,'already empty');
  expect(await discordSessions()).toHaveLength(3);
 });

 it('answers a slash /new only to the asker',async()=>{
  await start();
  await chat('안녕','답: 안녕');
  const id=discord.command('new');
  await until(()=>discord.callbacks.some(item=>item.id===id),'deferral');
  expect(discord.callbacks.find(item=>item.id===id)!.body).toEqual({type:5,data:{flags:64}});
  await until(()=>discord.webhooks.some(item=>item.token==='ctok-'+id),'edit');
  expect(discord.webhooks.find(item=>item.token==='ctok-'+id)).toMatchObject({method:'PATCH',body:{content:expect.stringContaining('🆕 새 세션을 시작했습니다 · 이전 세션:')}});
  expect(requests).toHaveLength(1);
 });

 it('a run still going in the old session finishes and reports to the channel',async()=>{
  let open!:()=>void;gate={hold:new Promise<void>(resolve=>{open=resolve;}),open};
  await start();
  discord.message('느린 작업 해줘');
  await until(()=>requests.some(users=>users.at(-1)==='느린 작업 해줘'),'run started');
  discord.message('/new');
  await until(()=>says('🆕 새 세션을 시작했습니다')===1,'new notice');
  await chat('새 질문','답: 새 질문');
  expect(says('느린 답변 끝')).toBe(0);
  open();
  await until(()=>says('느린 답변 끝')>=1,'old run answer');
  await agent.whenIdle();
  const sessions=await discordSessions();
  expect(sessions).toHaveLength(2);
  expect(requests.find(users=>users.at(-1)==='새 질문')).toEqual(['새 질문']);
 });

 it('lists the channel sessions and resumes an older one',async()=>{
  await start();
  await chat('옛날 대화','답: 옛날 대화');
  const [old]=await discordSessions();
  discord.message('/new');
  await until(()=>says('🆕')===1,'new');
  await chat('지금 대화','답: 지금 대화');
  discord.message('/sessions');
  await until(()=>says('이 채널의 최근 세션')===1,'sessions');
  const listing=[...discord.messages.values()].find(m=>m.content.includes('이 채널의 최근 세션'))!.content;
  expect(listing).toContain('`'+old!.id.slice(0,8)+'`');
  expect(listing).toContain('← 현재');
  discord.message('/resume '+old!.id.slice(0,8));
  await until(()=>says('↩️ 세션을 다시 이어갑니다')===1,'resume');
  expect((await discordSessions()).find(item=>item.id===old!.id)!.externalRef).toBe(CHANNEL);
  await chat('이어서','답: 이어서');
  expect(requests.at(-1)).toEqual(['옛날 대화','이어서']);
  discord.message('/resume ffffffff');
  await until(()=>says('찾지 못했습니다')===1,'unknown');
 });
});

describe('/new in the web composer',()=>{
 it('is its own route, not a message',()=>{
  expect(composerRoute('/new')).toBe('new');
  expect(composerRoute(' /new 리팩터링 작업 ')).toBe('new');
  expect(composerRoute('/newer')).toBe('chat');
  expect(composerRoute('/clear')).toBe('command');
  expect(sideTag('new')).toBeNull();
 });
});
