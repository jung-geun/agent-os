import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {botDescription} from '../../apps/control/src/discord-profile.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {clipTitle,taskTitle} from '../../apps/control/src/native-title.ts';
import {FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

const agent={} as NativeChannelGateway;
const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<250;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const settle=()=>new Promise(resolve=>setTimeout(resolve,300));

describe('Discord bot profile',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,service:DiscordChannelService,problems:string[];
 const start=async(update:Record<string,unknown>={})=>{
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],...update});
  await until(()=>service.status().state==='ready','ready');
 };
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();problems=[];
  directory=await mkdtemp(join(tmpdir(),'discord-profile-'));store=new PrivateStore(directory);await store.initialize();
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});

 it('sets avatar, banner, description and presence on READY, and never renames the bot',async()=>{
  await start();
  await until(()=>discord.applicationPatches.length===1&&discord.userPatches.length===2&&discord.presences.length===1,'profile');
  const avatar=discord.userPatches.find(body=>'avatar' in body)!,banner=discord.userPatches.find(body=>'banner' in body)!;
  expect(String(avatar.avatar)).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  expect(String(banner.banner)).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  expect(discord.userPatches.some(body=>'username' in body)).toBe(false);
  expect(discord.applicationPatches[0]).toEqual({description:botDescription});
  expect(botDescription.length).toBeLessThanOrEqual(400);
  expect(discord.presences[0]).toMatchObject({status:'online',activities:[{type:4,state:'🤖 AgentOS · /help'}]});
  await settle();
  expect(problems).toEqual([]);
 });

 it('does not patch again on the next READY or after a restart, but repeats the presence',async()=>{
  await start();
  await until(()=>discord.applicationPatches.length===1&&discord.userPatches.length===2,'profile');
  discord.closeSocket(4009);
  await until(()=>discord.identifies.length===2&&discord.presences.length===2,'second READY');
  await settle();
  expect(discord.userPatches).toHaveLength(2);expect(discord.applicationPatches).toHaveLength(1);
  await service.close();
  await start();
  await settle();
  expect(discord.userPatches).toHaveLength(2);expect(discord.applicationPatches).toHaveLength(1);
 });

 it('does nothing when the toggle is off, and applies once it is switched on',async()=>{
  await start({botProfile:false});
  await settle();
  expect(discord.userPatches).toHaveLength(0);expect(discord.applicationPatches).toHaveLength(0);expect(discord.presences).toHaveLength(0);
  expect(service.status().botProfile).toBe(false);
  await service.update({enabled:true,allowedUserIds:[OWNER],botProfile:true});
  await until(()=>discord.applicationPatches.length===1,'applied after toggle');
  expect(service.status().botProfile).toBe(true);
 });

 it('tolerates a refused banner (403), remembers it, and reports once without breaking the bot',async()=>{
  discord.profileStatus={banner:403};
  await start();
  await until(()=>discord.applicationPatches.length===1&&problems.length===1,'description and one report');
  expect(discord.userPatches.filter(body=>'avatar' in body)).toHaveLength(1);
  expect(problems[0]).toContain('프로필 배너');
  expect(service.status().state).toBe('ready');
  discord.closeSocket(4009);
  await until(()=>discord.identifies.length===2,'reconnect');await settle();
  expect(problems).toHaveLength(1);
  expect(discord.requests.filter(item=>item.path==='/users/@me'&&item.method==='PATCH')).toHaveLength(2);
 });

 it('on 429 stops, does not remember, and tries again on the next READY',async()=>{
  discord.profileStatus={avatar:429};
  await start();
  await until(()=>problems.length===1,'report');
  expect(discord.userPatches).toHaveLength(0);expect(service.status().state).toBe('ready');
  discord.profileStatus={};
  discord.closeSocket(4009);
  await until(()=>discord.userPatches.length===2&&discord.applicationPatches.length===1,'retry after reconnect');
  expect(problems).toHaveLength(1);
 });
});

describe('sub-agent titles',()=>{
 it('strips a "Web research (today is …)" label and date notes and prefers the first sentence',()=>{
  expect(taskTitle('Web research (today is 2026-12-09). Find the CURRENT, authoritative lists of models for Claude and GPT. Then compare.')).toBe(clipTitle('Find the current, authoritative lists of models for Claude and GPT'));
  expect(taskTitle('Web research (today is 2026-12-09). Find the CURRENT, authoritative lists of models for Claude and GPT.')).toMatch(/^Find the current, authoritative lists/);
  expect(taskTitle('Web research: Look up flight prices')).toBe('Look up flight prices');
 });
 it('knows "Owner\'s request (Korean, paraphrased):" as a goal marker',()=>{
  const task='You work in a private working copy of AgentOS.\nWorking directory: /x\n\nOwner\'s request (Korean, paraphrased):\n1) Automatically set a profile for the bot.\n2) Fix the line.';
  expect(taskTitle(task)).toBe('Automatically set a profile for the bot');
  expect(taskTitle('You work in a private copy.\n\nOwner\'s request (Korean): 로그인 버그 수정\nmore')).toBe('로그인 버그 수정');
 });
});
