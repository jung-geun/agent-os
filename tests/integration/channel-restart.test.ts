import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {ChannelPairing} from '../../apps/control/src/channel-pairing.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {SlackChannelService} from '../../apps/control/src/slack-channel.ts';
import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';
import {FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';
import {FakeSlack,SLACK_APP_TOKEN,SLACK_BOT_TOKEN} from './fake-slack.ts';
import {FakeTelegram,TELEGRAM_TOKEN} from './fake-telegram.ts';

/*
 * Chat channels can be started again after close (docs/zero-downtime-update.md §3, §8 Q9): in generation mode a channel runs on the
 * leader generation only; draining hands the lease back (close) and a rollback makes the old generation lead again (start). A start
 * after close connects once, reads settings another generation saved meanwhile, and subscribes every listener exactly once.
 */

const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<300;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const pause=(ms=250)=>new Promise(resolve=>setTimeout(resolve,ms));
class Agent implements NativeChannelGateway {
 readonly submits:string[]=[];
 readonly resumedListeners=new Set<unknown>();
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input.message);return {runId:randomUUID(),state:'queued' as const,position:0};}
 async completion(){return {state:'succeeded' as const,finalText:'답변',errorMessage:null,question:null};}
 onResumed(listener:Parameters<NonNullable<NativeChannelGateway['onResumed']>>[0]){this.resumedListeners.add(listener);return ()=>{this.resumedListeners.delete(listener);};}
}

describe('chat channels start again after close (generation mode)',()=>{
 let directory:string,store:PrivateStore,pairing:ChannelPairing,agent:Agent;
 beforeEach(async()=>{directory=await mkdtemp(join(tmpdir(),'channel-restart-'));store=new PrivateStore(directory);await store.initialize();pairing=new ChannelPairing(store);agent=new Agent();});
 afterEach(async()=>{await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});

 it('Discord: stays stopped until start, closes, starts again with one gateway, one listener and the settings saved meanwhile',async()=>{
  const discord=new FakeDiscord();await discord.listen();
  const service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,pairing,startStopped:true});
  try{
   // A settings save on a generation that does not lead only saves.
   await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
   await pause();
   expect(service.status()).toMatchObject({state:'off',enabled:true,tokenSet:true});
   expect(discord.identifies).toHaveLength(0);
   expect(pairing.has('discord')).toBe(false);
   await service.start();
   await until(()=>service.status().state==='ready','ready');
   expect(discord.identifies).toHaveLength(1);
   expect(agent.resumedListeners.size).toBe(1);
   expect(pairing.has('discord')).toBe(true);
   discord.message('첫 메시지');
   await until(()=>agent.submits.length===1,'first message');
   await service.close();
   expect(service.status().state).toBe('off');
   expect(agent.resumedListeners.size).toBe(0);
   expect(pairing.has('discord')).toBe(false);
   await until(()=>[...discord.sockets.clients].every(socket=>socket.readyState!==1),'gateway closed');
   // Another generation changed the allowed users while this one was stopped.
   await store.set('native-discord.json',JSON.stringify({enabled:true,allowedUserIds:[OWNER,'222333444'],allowedChannels:[]}));
   await service.start();await service.start();
   await until(()=>service.status().state==='ready','ready again');
   expect(service.status().allowedUserIds).toEqual([OWNER,'222333444']);
   expect(discord.identifies).toHaveLength(2);
   expect([...discord.sockets.clients].filter(socket=>socket.readyState===1)).toHaveLength(1);
   expect(agent.resumedListeners.size).toBe(1);
   expect(pairing.has('discord')).toBe(true);
   discord.message('두 번째 메시지');
   await until(()=>agent.submits.length===2,'second message');
   await pause();
   expect(agent.submits).toEqual(['첫 메시지','두 번째 메시지']);
  }finally{await service.close();await discord.close();}
 });

 it('Telegram: polls only while started; an update sent while stopped is taken once after the restart',async()=>{
  const telegram=new FakeTelegram();await telegram.listen();
  const service=new TelegramChannelService(store,agent,{apiBase:telegram.apiBase,editGapMs:5,pollTimeoutSec:1,reactionGapMs:5,pairing,startStopped:true});
  try{
   await service.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:['5123456789']});
   await pause();
   expect(service.status().state).toBe('off');
   expect(telegram.of('getMe')).toHaveLength(0);
   await service.start();
   await until(()=>service.status().state==='ready','ready');
   expect(pairing.has('telegram')).toBe(true);
   telegram.message(5123456789,'첫 메시지');
   await until(()=>agent.submits.length===1,'first message');
   await service.close();
   expect(pairing.has('telegram')).toBe(false);
   expect(agent.resumedListeners.size).toBe(0);
   telegram.message(5123456789,'멈춘 동안 온 메시지');
   await pause(400);
   expect(agent.submits).toHaveLength(1);
   await service.start();
   await until(()=>service.status().state==='ready','ready again');
   await until(()=>agent.submits.length===2,'message kept by Telegram');
   expect(agent.resumedListeners.size).toBe(1);
   expect(pairing.has('telegram')).toBe(true);
   telegram.message(5123456789,'세 번째');
   await until(()=>agent.submits.length===3,'third message');
   await pause(400);
   expect(agent.submits).toEqual(['첫 메시지','멈춘 동안 온 메시지','세 번째']);
  }finally{await service.close();await telegram.close();}
 });

 it('Slack: one Socket Mode connection after close and start again',async()=>{
  const slack=new FakeSlack();await slack.listen();
  const service=new SlackChannelService(store,agent,{apiBase:slack.apiBase,fileOrigins:[slack.fileOrigin],editGapMs:20,liveTickMs:60_000,reactionGapMs:5,pingMs:60_000,backoffMs:30,pairing,startStopped:true});
  try{
   await service.update({enabled:true,botToken:SLACK_BOT_TOKEN,appToken:SLACK_APP_TOKEN,allowedUserIds:['U0OWNER01']});
   await pause();
   expect(service.status().state).toBe('off');
   expect(slack.opened).toBe(0);
   await service.start();
   await until(()=>service.status().state==='ready','ready');
   slack.message('U0OWNER01','첫 메시지');
   await until(()=>agent.submits.length===1,'first message');
   await service.close();
   await until(()=>slack.live===0,'socket closed');
   expect(pairing.has('slack')).toBe(false);
   await service.start();
   await until(()=>service.status().state==='ready','ready again');
   expect(slack.live).toBe(1);
   expect(slack.opened).toBe(2);
   expect(agent.resumedListeners.size).toBe(1);
   expect(pairing.has('slack')).toBe(true);
   slack.message('U0OWNER01','두 번째');
   await until(()=>agent.submits.length===2,'second message');
   await pause();
   expect(agent.submits).toEqual(['첫 메시지','두 번째']);
  }finally{await service.close();await slack.close();}
 });

 it('a channel built normally still connects on a settings save without start (unchanged single-Control behaviour)',async()=>{
  const discord=new FakeDiscord();await discord.listen();
  const service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
  try{
   await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
   await until(()=>service.status().state==='ready','ready');
  }finally{await service.close();await discord.close();}
 });
});
