import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {DiscordPlaceNames} from '../../apps/control/src/chat-place-names.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {originDetails,originLabel} from '../../apps/web/src/agent-chat-model.ts';
import {invalidationKeys} from '../../apps/web/src/notification-center.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';
import {FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

// Fake ids only (fake-discord.ts): a category, a text channel in it, a second category it moves to, and a forum post.
const CATEGORY='6060606060',MOVED_TO='6161616161',TALK='6262626262',FORUM='6363636363',POST='6464646464';

/**
 * A Discord channel renamed or moved to another category, a category or the server renamed: the conversations that came from it
 * (their origins are recorded once, in immutable events), the allowed channel list and new messages show the names Discord has
 * now, by id; after a restart too, before the bot has reconnected.
 */
describe('Discord channel, category and server renames',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService,places:DiscordPlaceNames,told:string[][];
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  discord.guildNames.set(GUILD,'옛 서버');
  discord.channelInfo.set(CATEGORY,{guild:GUILD,name:'옛 카테고리',type:4});
  discord.channelInfo.set(MOVED_TO,{guild:GUILD,name:'dev',type:4});
  discord.channelInfo.set(TALK,{guild:GUILD,name:'옛-채널',type:0,parent:CATEGORY});
  discord.channelInfo.set(FORUM,{guild:GUILD,name:'포럼',type:15,parent:CATEGORY});
  directory=await mkdtemp(join(tmpdir(),'discord-places-'));store=new PrivateStore(directory);await store.initialize();told=[];
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const connect=async()=>{
  places=new DiscordPlaceNames(store,{saveMs:20});await places.load();agent.placeNames=places;
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,places,onNamesChanged:ids=>told.push([...ids])});
 };
 const start=async()=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'답입니다'})).api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  await connect();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
  // Added while connected: Control looks the channel up and saves its names as labels.
  await service.update({enabled:true,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:TALK,name:null,guildName:null,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready');
 };
 /** What Discord sends on every connect: the server with its channels and active threads. */
 const guildCreate=(name:string,channelName:string,parent:string)=>discord.send(0,'GUILD_CREATE',{id:GUILD,name,channels:[
  {id:CATEGORY,type:4,name:'옛 카테고리'},{id:MOVED_TO,type:4,name:'dev'},{id:TALK,type:0,name:channelName,parent_id:parent},{id:FORUM,type:15,name:'포럼',parent_id:CATEGORY}],
  threads:[{id:POST,type:11,name:'게시물',parent_id:FORUM,guild_id:GUILD}]});
 const sessionOrigin=async()=>(await agent.listSessions()).items.find(item=>item.channel==='discord')?.origin;

 it('shows the names Discord has now in the session list, the allowed channels and new messages, and keeps them after a restart',async()=>{
  await start();
  expect(service.status().allowedChannels[0]).toMatchObject({name:'옛-채널',guildName:'옛 서버'});
  guildCreate('옛 서버','옛-채널',CATEGORY);
  discord.message('안녕',{guild_id:GUILD,channel_id:TALK});
  await until(async()=>(await sessionOrigin())?.channelName==='옛-채널','first conversation');
  expect(originLabel(await sessionOrigin())).toBe('Discord · 옛 서버 · 옛 카테고리 / #옛-채널');

  // Renamed in Discord: the channel (and moved to another category), the old category, the server, the forum post.
  discord.send(0,'CHANNEL_UPDATE',{id:TALK,type:0,guild_id:GUILD,name:'새-채널',parent_id:MOVED_TO});
  discord.send(0,'CHANNEL_UPDATE',{id:CATEGORY,type:4,guild_id:GUILD,name:'agent os'});
  discord.send(0,'GUILD_UPDATE',{id:GUILD,name:'새 서버'});
  discord.send(0,'THREAD_UPDATE',{id:POST,type:11,guild_id:GUILD,parent_id:FORUM,name:'새 게시물'});
  await until(()=>told.length>0&&service.status().allowedChannels[0]?.name==='새-채널'&&told.flat().includes(GUILD),'rename noticed');
  const origin=await sessionOrigin();
  expect(origin).toMatchObject({channelId:TALK,channelName:'새-채널',guildName:'새 서버',categoryName:'dev'});
  expect(originLabel(origin)).toBe('Discord · 새 서버 · dev / #새-채널');
  expect(originDetails(origin)).toContain('카테고리: dev');
  // A forum post sits in its forum's category.
  expect(places.resolve({kind:'guild',channelId:POST,guildId:GUILD,channelName:'게시물'})).toMatchObject({channelName:'새 게시물',categoryName:'agent os',guildName:'새 서버'});
  // The saved allowed channel label follows (what an older version, which reads the file, shows too).
  await until(async()=>JSON.parse((await store.get('native-discord.json'))!).allowedChannels[0].name==='새-채널','label saved');
  expect(JSON.parse((await store.get('native-discord.json'))!).allowedChannels[0]).toMatchObject({name:'새-채널',guildName:'새 서버'});
  // A new message records the new names, and never the category (events stay readable by older versions).
  discord.message('또 안녕',{guild_id:GUILD,channel_id:TALK});
  await until(async()=>Number((await f.db.sql`SELECT count(*) AS n FROM native_events WHERE type IN ('run.queued','run.steered')`)[0]!.n)>=2,'second message');
  const recorded=await f.db.sql`SELECT payload FROM native_events WHERE type IN ('run.queued','run.steered') ORDER BY seq DESC LIMIT 1`;
  const payload=recorded[0]!.payload,stored=(typeof payload==='string'?JSON.parse(payload):payload).origin as Record<string,unknown>;
  expect(stored).toMatchObject({channelName:'새-채널',guildName:'새 서버'});
  expect(stored).not.toHaveProperty('categoryName');

  // A restart: the names are back from the file before Discord is reached.
  await places.flush();await service.close();
  await connect();
  expect((await sessionOrigin())).toMatchObject({channelName:'새-채널',guildName:'새 서버',categoryName:'dev'});
  // Connected again (this time Discord sends no server listing): the saved labels are the new ones.
  await service.start();await until(()=>service.status().state==='ready','ready again');
  expect((await sessionOrigin())).toMatchObject({channelName:'새-채널',guildName:'새 서버',categoryName:'dev'});
  expect(service.status().allowedChannels[0]).toMatchObject({name:'새-채널',guildName:'새 서버'});
 },60000);

 it('brings labels saved before the names were known in step on connect, and the web reads again on the event',async()=>{
  await start();
  // Renamed while Control was down: the next connect's server listing carries the new names.
  guildCreate('딴 서버','바뀐-채널',MOVED_TO);
  await until(async()=>JSON.parse((await store.get('native-discord.json'))!).allowedChannels[0].name==='바뀐-채널','label saved on connect');
  expect(service.status().allowedChannels[0]).toMatchObject({name:'바뀐-채널',guildName:'딴 서버'});
  await until(()=>told.length>0,'the web is told'); // after the label is saved
  expect(invalidationKeys({type:'messenger.names_changed'})).toEqual(['native-agent']);
 },60000);
});
