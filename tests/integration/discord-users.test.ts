import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService,registerDiscordChannelRoutes} from '../../apps/control/src/discord-channel.ts';
import {usersFile} from '../../apps/control/src/discord-users.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const STRANGER='777000777',LISTED='888000888',MEMBER='999000999',GONE='111222333';
const SECRET='geheimer Nachrichtentext 12345';

class Agent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:randomUUID(),state:'queued' as const,position:0};}
 async completion(){return {state:'succeeded' as const,finalText:'ok',errorMessage:null,question:null};}
}

describe('Discord user directory',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:Agent,service:DiscordChannelService;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  discord.guildNames.set(GUILD,'내 서버');
  discord.userInfo.set(OWNER,{username:'alex',global_name:'김제이케이',avatar:'abc123'});
  discord.userInfo.set(LISTED,{username:'listed_user',global_name:null});
  discord.userInfo.set(MEMBER,{username:'minsu',global_name:'박민수'});
  discord.members.set(GUILD,new Map([[OWNER,{nick:'제이'}],[MEMBER,{nick:'민수형'}],[LISTED,{}]]));
  directory=await mkdtemp(join(tmpdir(),'discord-users-'));store=new PrivateStore(directory);await store.initialize();agent=new Agent();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,LISTED,GONE],managerUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready',1000);
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string,limit=250)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const seen=async(id:string)=>{for(let attempt=0;attempt<100;attempt++){const found=(await service.users.known()).find(item=>item.id===id);if(found)return found;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('user not recorded '+id);};

 it('records the users it sees, also refused ones, and never the text of a message',async()=>{
  discord.message(SECRET,{author:{id:STRANGER,username:'stranger',global_name:'낯선 사람',avatar:'ff00'}});
  const refused=await seen(STRANGER);
  expect(refused).toMatchObject({username:'stranger',globalName:'낯선 사람',avatar:'ff00',messageCount:1,dm:true});
  expect(agent.submits).toHaveLength(0);
  discord.message('두 번째',{guild_id:GUILD,author:{id:STRANGER,username:'stranger'},member:{nick:'낯선 별명'}});
  for(let attempt=0;attempt<100&&(await seen(STRANGER)).messageCount<2;attempt++)await new Promise(resolve=>setTimeout(resolve,20));
  await service.users.flush();
  const listed=await service.userList();
  const entry=listed.users.find(user=>user.id===STRANGER)!;
  expect(entry).toMatchObject({displayName:'낯선 사람 (@stranger)',allowed:false,manager:false,source:'seen',messageCount:2});
  expect(entry.nicks).toEqual([{guildId:GUILD,guildName:null,nick:'낯선 별명'}]);
  // A guild message that did not address the bot is recorded but not "addressed" again.
  expect(entry.lastAddressed).not.toBeNull();
  const file=await readFile(join(directory,usersFile),'utf8');
  expect(file).toContain('stranger');
  expect(file).not.toContain(SECRET);expect(file).not.toContain('두 번째');
  // A command from a refused user is recorded too.
  discord.command('help',[],{},'4444444444');
  await seen('4444444444');
  // A new service reads the directory back.
  await service.close();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5});
  expect((await service.users.known()).map(user=>user.id)).toEqual(expect.arrayContaining([STRANGER,'4444444444']));
 });

 it('resolves the names of the allowed and manager ids from Discord and caches them',async()=>{
  const before=()=>discord.requests.filter(request=>request.path==='/users/'+OWNER).length;
  const list=await service.userList();
  const owner=list.users.find(user=>user.id===OWNER)!;
  expect(owner).toMatchObject({displayName:'김제이케이 (@alex)',resolved:true,allowed:true,manager:true,source:'lookup'});
  expect(owner.avatarUrl).toBe('https://cdn.discordapp.com/avatars/'+OWNER+'/abc123.png?size=64');
  expect(owner.nicks).toEqual([{guildId:GUILD,guildName:'내 서버',nick:'제이'}]);
  expect(list.users.find(user=>user.id===LISTED)).toMatchObject({displayName:'@listed_user',allowed:true,manager:false});
  // An id Discord does not know stays as the id and is not marked resolved.
  expect(list.users.find(user=>user.id===GONE)).toMatchObject({displayName:GONE,resolved:false,allowed:true});
  expect(list.emailNote).toContain('이메일');
  const count=before();
  await service.userList();
  expect(before()).toBe(count);
  expect(await service.userInfo(MEMBER)).toMatchObject({displayName:'박민수 (@minsu)',allowed:false,source:'lookup'});
  await expect(service.userInfo('abc')).rejects.toMatchObject({status:422});
 });

 it('searches the members of the bot\'s servers by name, and falls back to the known users when the members intent is off',async()=>{
  discord.message('hi',{author:{id:STRANGER,username:'minsu_fan'}});
  await seen(STRANGER);
  const found=await service.userList('민수');
  expect(found.guildSearch.state).toBe('ok');
  expect(found.users.map(user=>user.id)).toEqual([MEMBER]);
  expect(found.users[0]).toMatchObject({source:'guild',displayName:'박민수 (@minsu)',allowed:false});
  expect(found.users[0]!.nicks[0]).toMatchObject({nick:'민수형'});
  const byName=await service.userList('@minsu');
  expect(byName.users.map(user=>user.id).sort()).toEqual([MEMBER,STRANGER].sort());
  discord.refuseMembers=true;
  const refused=await service.userList('minsu');
  expect(refused.guildSearch.state).toBe('intent_missing');
  expect(refused.guildSearch.hint).toContain('Server Members Intent');
  expect(refused.users.map(user=>user.id)).toEqual([STRANGER]);
  expect(refused.users[0]).toMatchObject({source:'seen'});
 });

 it('serves the routes to the owner only',async()=>{
  const app=Fastify();
  app.setErrorHandler((error:Error,_request,reply)=>{void reply.code(error instanceof AppError?error.status:500).send({message:error.message});});
  const owner={kind:'owner'};
  const headersOf=(request:{headers:Record<string,unknown>})=>new Headers(request.headers as Record<string,string>);
  const auth={
   ownerPrincipal:async(headers:Headers)=>{if(headers.get('x-owner')!=='1')throw new AppError('forbidden','Owner access required',403);return owner as never;},
   requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-owner')!=='1')throw new AppError('forbidden','Owner access required',403);return owner as never;},
  };
  void headersOf;
  registerDiscordChannelRoutes(app,{discord:service,auth});
  const denied=await app.inject({method:'GET',url:'/api/native-agent/discord/users'});
  expect(denied.statusCode).toBe(403);
  expect((await app.inject({method:'GET',url:'/api/native-agent/discord/users/'+OWNER})).statusCode).toBe(403);
  const ok=await app.inject({method:'GET',url:'/api/native-agent/discord/users?query=alex',headers:{'x-owner':'1'}});
  expect(ok.statusCode).toBe(200);
  expect(ok.headers['cache-control']).toBe('no-store');
  expect(ok.json<{users:{id:string}[]}>().users.map(user=>user.id)).toContain(OWNER);
  const one=await app.inject({method:'GET',url:'/api/native-agent/discord/users/'+LISTED,headers:{'x-owner':'1'}});
  expect(one.json()).toMatchObject({id:LISTED,displayName:'@listed_user'});
  expect((await app.inject({method:'GET',url:'/api/native-agent/discord/users/zz',headers:{'x-owner':'1'}})).statusCode).toBe(422);
  await app.close();
  expect(BOT).toBeTruthy();expect(CHANNEL).toBeTruthy();
 });
});
