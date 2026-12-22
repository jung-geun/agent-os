import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it} from 'vitest';
import {automatedSender,loopNotice,ReplyBudget} from '../../apps/control/src/channel-common.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {SlackChannelService} from '../../apps/control/src/slack-channel.ts';
import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';
import {FakeSlack,SLACK_APP_TOKEN,SLACK_BOT_TOKEN,SLACK_BOT_USER} from './fake-slack.ts';
import {FakeTelegram,TELEGRAM_TOKEN} from './fake-telegram.ts';

const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<250;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const pause=(ms=250)=>new Promise(resolve=>setTimeout(resolve,ms));
class Agent implements NativeChannelGateway {
 readonly submits:string[]=[];
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input.message);return {runId:randomUUID(),state:'queued' as const,position:0};}
 async completion(){return {state:'succeeded' as const,finalText:'답변',errorMessage:null,question:null};}
}

describe('bot loop guards',()=>{
 it('automatedSender knows bots, webhooks, bot subtypes and the bot itself',()=>{
  expect(automatedSender({bot:true})).toBe(true);
  expect(automatedSender({webhook:'123'})).toBe(true);
  expect(automatedSender({botId:'B1'})).toBe(true);
  expect(automatedSender({subtype:'bot_message'})).toBe(true);
  expect(automatedSender({userId:'U1',selfId:'U1'})).toBe(true);
  expect(automatedSender({bot:false,userId:'U1',selfId:'U2'})).toBe(false);
 });

 it('ReplyBudget lets 8 through per minute, says so once, stays silent, then recovers',()=>{
  let now=1_000;
  const budget=new ReplyBudget(8,60_000,()=>now);
  for(let index=0;index<8;index++)expect(budget.take('c')).toBe('ok');
  expect(budget.take('c')).toBe('notice');
  expect(budget.take('c')).toBe('drop');
  expect(budget.take('other')).toBe('ok');
  now+=60_001;
  expect(budget.take('c')).toBe('ok');
  for(let index=0;index<7;index++)budget.take('c');
  expect(budget.take('c')).toBe('notice');
 });

 describe('Discord',()=>{
  let discord:FakeDiscord,directory:string,service:DiscordChannelService;
  afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
  const start=async(agent:Agent)=>{
   discord=new FakeDiscord();await discord.listen();
   directory=await mkdtemp(join(tmpdir(),'discord-loop-'));const store=new PrivateStore(directory);await store.initialize();
   service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
   await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
   await until(()=>service.status().state==='ready','ready');
  };
  it('ignores bots, webhooks and its own messages',async()=>{
   const agent=new Agent();await start(agent);
   discord.message('봇',{author:{id:OWNER,bot:true}});
   discord.message('웹훅',{webhook_id:'555000555'});
   discord.message('에코',{author:{id:'999000111'}});
   await pause();
   expect(agent.submits).toEqual([]);
   discord.message('사람');
   await until(()=>agent.submits.length===1,'human message');
   expect(agent.submits).toEqual(['사람']);
  });
  it('pauses after 8 answers within a minute, says so once, then stays silent',async()=>{
   const agent=new Agent();await start(agent);
   for(let index=0;index<12;index++)discord.message('m'+index);
   await until(()=>discord.in(CHANNEL).some(message=>message.content===loopNotice),'notice');
   await pause();
   expect(agent.submits).toHaveLength(8);
   expect(discord.in(CHANNEL).filter(message=>message.content===loopNotice)).toHaveLength(1);
  });
 });

 describe('Telegram',()=>{
  it('ignores bots and pauses after 8 answers within a minute',async()=>{
   const telegram=new FakeTelegram();await telegram.listen();
   const directory=await mkdtemp(join(tmpdir(),'telegram-loop-')),store=new PrivateStore(directory);await store.initialize();
   const agent=new Agent(),service=new TelegramChannelService(store,agent,{apiBase:telegram.apiBase,editGapMs:5,pollTimeoutSec:1,reactionGapMs:5});
   try{
    await service.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:['5123456789']});
    await until(()=>service.status().state==='ready','ready');
    telegram.message(5123456789,'봇이 보냄',{from:{id:5123456789,is_bot:true,first_name:'Bot'}});
    await pause();
    expect(agent.submits).toEqual([]);
    for(let index=0;index<12;index++)telegram.message(5123456789,'m'+index);
    await until(()=>telegram.sent(5123456789).some(call=>call.body.text===loopNotice),'notice');
    await pause();
    expect(agent.submits).toHaveLength(8);
    const notices=telegram.sent(5123456789).filter(call=>call.body.text===loopNotice);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body.disable_notification).toBe(true);
    expect(notices[0]!.body.reply_parameters).toBeUndefined();
   }finally{await service.close();await telegram.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
  });
 });

 describe('Slack',()=>{
  it('ignores bot_id, bot subtypes and its own user',async()=>{
   const slack=new FakeSlack();await slack.listen();
   const directory=await mkdtemp(join(tmpdir(),'slack-loop-')),store=new PrivateStore(directory);await store.initialize();
   const agent=new Agent(),service=new SlackChannelService(store,agent,{apiBase:slack.apiBase,fileOrigins:[slack.fileOrigin],editGapMs:20,liveTickMs:60_000,reactionGapMs:5,pingMs:60_000,backoffMs:30});
   try{
    await service.update({enabled:true,botToken:SLACK_BOT_TOKEN,appToken:SLACK_APP_TOKEN,allowedUserIds:['U0OWNER01']});
    await until(()=>service.status().state==='ready','ready');
    slack.message('U0OWNER01','봇 id',{bot_id:'B0OTHER'});
    slack.message('U0OWNER01','봇 메시지',{subtype:'bot_message'});
    slack.message(SLACK_BOT_USER,'에코');
    await pause();
    expect(agent.submits).toEqual([]);
    slack.message('U0OWNER01','사람');
    await until(()=>agent.submits.length===1,'human message');
    expect(agent.submits).toEqual(['사람']);
   }finally{await service.close();await slack.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
  });
 });
});
