import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {BOT,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const LISTED='5151515151',OTHER='5252525252',SECOND_GUILD='32323232',VOICE='5353535353',STRANGER='777000777';
const intentContent=1<<15;

/** An agent that answers every message with a line of its own; what matters here is which messages reach it. */
class Agent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:randomUUID(),state:'queued' as const,position:0};}
 async completion(){return {state:'succeeded' as const,finalText:'답: '+this.submits.at(-1)!.message,errorMessage:null,question:null};}
}

describe('Discord server channel allow list',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:Agent,service:DiscordChannelService;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  discord.guildNames.set(GUILD,'내 서버');
  discord.channelInfo.set(LISTED,{guild:GUILD,name:'봇-대화',type:0});
  discord.channelInfo.set(OTHER,{guild:GUILD,name:'잡담',type:0});
  discord.channelInfo.set(VOICE,{guild:GUILD,name:'음성',type:2});
  discord.channelInfo.set('5454545454',{guild:SECOND_GUILD,name:'다른 서버 채널',type:0});
  directory=await mkdtemp(join(tmpdir(),'discord-allow-'));store=new PrivateStore(directory);await store.initialize();agent=new Agent();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await ready();
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 // A connection on a loaded CI runner can take several seconds; the wait ends as soon as the condition holds.
 const until=async(check:()=>boolean,what:string,limit=250)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const ready=()=>until(()=>service.status().state==='ready','ready',1000);
 const save=async(channels:{guildId?:string;channelId:string;requireMention?:boolean}[])=>{
  const status=await service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:channels.map(item=>({guildId:GUILD,...item}))});
  await ready();
  return status;
 };
 /** Gives the service time to (not) react to a message, then says what reached the agent. */
 const settle=()=>new Promise(resolve=>setTimeout(resolve,250));
 const say=(content:string,channel:string,extra:Record<string,unknown>={})=>discord.message(content,{guild_id:GUILD,channel_id:channel,...extra});
 const mention={mentions:[{id:BOT}]};

 it('checks a channel on Discord when it is added and keeps the names Discord gives, not the ones the request carries',async()=>{
  const status=await service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:LISTED,name:'가짜 이름',guildName:'가짜 서버',requireMention:false}]});
  expect(status.allowedChannels).toEqual([{guildId:GUILD,channelId:LISTED,name:'봇-대화',guildName:'내 서버',requireMention:false}]);
  await ready();
  // The saved list is read back by a service started later.
  await service.close();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
  await service.start();await ready();
  expect(service.status().allowedChannels.map(item=>item.channelId)).toEqual([LISTED]);
  // Saving the same list again does not ask Discord about the channel again.
  const lookups=()=>discord.requests.filter(request=>request.method==='GET'&&request.path==='/channels/'+LISTED).length;
  const before=lookups();
  await save([{channelId:LISTED}]);
  expect(lookups()).toBe(before);
 });

 it('refuses a channel the bot cannot see, one of another server, one that is not a text channel, and a duplicate',async()=>{
  const refused=(channels:{guildId?:string;channelId:string}[])=>service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:channels.map(item=>({guildId:GUILD,...item}))});
  await expect(refused([{channelId:'9999999999'}])).rejects.toMatchObject({code:'invalid_input',message:expect.stringContaining('볼 수 없습니다')});
  await expect(refused([{channelId:'5454545454'}])).rejects.toMatchObject({code:'invalid_input',message:expect.stringContaining('속해 있지 않습니다')});
  await expect(refused([{channelId:VOICE}])).rejects.toMatchObject({code:'invalid_input',message:expect.stringContaining('텍스트 채널')});
  await expect(refused([{channelId:LISTED},{channelId:LISTED}])).rejects.toMatchObject({code:'invalid_input',message:expect.stringContaining('두 번')});
  expect(service.status().allowedChannels).toEqual([]);
 });

 it('answers an allowed user in a listed channel without a mention, and nothing else in the server',async()=>{
  await save([{channelId:LISTED}]);
  say('안녕 멘션 없이',LISTED);
  await until(()=>agent.submits.length===1,'delivery');
  expect(agent.submits[0]).toMatchObject({channel:'discord',externalRef:LISTED,message:'안녕 멘션 없이'});
  await until(()=>discord.in(LISTED).some(message=>message.content.includes('답: 안녕 멘션 없이')),'reply in the channel');
  // Another channel of the server, a mention there, a person who is not allowed, a bot's own words: no reaction.
  say('다른 채널',OTHER);say('<@'+BOT+'> 다른 채널 멘션',OTHER,mention);
  say('허락 안 된 사람',LISTED,{author:{id:STRANGER}});
  await settle();
  expect(agent.submits).toHaveLength(1);
  // A mention in the listed channel is stripped from the text like anywhere else.
  say('<@'+BOT+'> 멘션도 됩니다',LISTED,mention);
  await until(()=>agent.submits.length===2,'mention');
  expect(agent.submits[1]!.message).toBe('멘션도 됩니다');
 });

 it('a channel set to require a mention answers only messages that mention the bot',async()=>{
  await save([{channelId:LISTED,requireMention:true}]);
  say('멘션 없음',LISTED);
  await settle();
  expect(agent.submits).toHaveLength(0);
  say('<@'+BOT+'> 멘션 있음',LISTED,mention);
  await until(()=>agent.submits.length===1,'mention');
  expect(agent.submits[0]!.externalRef).toBe(LISTED);
 });

 it('without a list a server message counts only when it mentions the bot, in any channel, as before',async()=>{
  say('멘션 없음',OTHER);await settle();
  expect(agent.submits).toHaveLength(0);
  say('<@'+BOT+'> 아무 채널',OTHER,mention);
  await until(()=>agent.submits.length===1,'mention');
  // Taking the last channel off the list brings that behaviour back.
  await save([{channelId:LISTED}]);
  say('<@'+BOT+'> 목록 밖',OTHER,mention);await settle();
  expect(agent.submits).toHaveLength(1);
  await save([]);
  say('<@'+BOT+'> 다시 아무 채널',OTHER,mention);
  await until(()=>agent.submits.length===2,'mention again');
 });

 it('asks Discord for the Message Content intent only when a channel is answered without a mention',async()=>{
  const last=()=>discord.identifies.at(-1)!;
  expect(last()&intentContent).toBe(0);
  await save([{channelId:LISTED,requireMention:true}]);
  expect(last()&intentContent).toBe(0);
  await save([{channelId:LISTED}]);
  expect(last()&intentContent).toBe(intentContent);
  await save([]);
  expect(last()&intentContent).toBe(0);
 });

 it('keeps running on mentions when Discord refuses the privileged intent, says so, and asks for it again once the owner saves again',async()=>{
  discord.rejectContentIntent=true;
  await service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:LISTED,requireMention:false}]});
  await ready();
  const status=service.status();
  expect(status).toMatchObject({state:'ready',error:null,warning:expect.stringContaining('Message Content')});
  // Refused once, then the bot came back without the intent.
  expect(discord.identifies.filter(intents=>intents&intentContent).length).toBe(1);
  expect(discord.identifies.at(-1)!&intentContent).toBe(0);
  // A mention still works; a message without one has no text for the bot to read.
  say('<@'+BOT+'> 멘션은 됩니다',LISTED,mention);
  await until(()=>agent.submits.length===1,'mention');
  // The owner turned the intent on and saves again.
  discord.rejectContentIntent=false;
  await service.update({enabled:true,allowedUserIds:[OWNER]});
  await ready();
  expect(service.status().warning).toBeNull();
  expect(discord.identifies.at(-1)!&intentContent).toBe(intentContent);
 });

 it('keeps a channel unverified, without names, while the bot is off',async()=>{
  await service.update({enabled:false,allowedUserIds:[OWNER]});
  const status=await service.update({enabled:false,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:'9999999999',requireMention:false}]});
  expect(status.allowedChannels).toEqual([{guildId:GUILD,channelId:'9999999999',name:null,guildName:null,requireMention:false}]);
 });
});
