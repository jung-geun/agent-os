import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {ChannelPairing,parsePairingCommand} from '../../apps/control/src/channel-pairing.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';
import {CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {FakeTelegram,TELEGRAM_TOKEN} from './fake-telegram.ts';

const STRANGER='777000777',FRIEND='888000888';
const until=async(check:()=>boolean,what:string,limit=250)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
class Agent implements NativeChannelGateway {
 readonly submits:string[]=[];
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input.message);return {runId:randomUUID(),state:'queued' as const,position:0};}
 async completion(){return {state:'succeeded' as const,finalText:'답변',errorMessage:null,question:null};}
}

describe('/pairing command text',()=>{
 it('reads list, approve, deny and a bare code; anything else is usage',()=>{
  expect(parsePairingCommand('/pairing')).toEqual({action:'list'});
  expect(parsePairingCommand('/pairing list')).toEqual({action:'list'});
  expect(parsePairingCommand('/pairing approve 123456')).toEqual({action:'approve',code:'123456'});
  expect(parsePairingCommand('/pairing@bot DENY 123456')).toEqual({action:'deny',code:'123456'});
  expect(parsePairingCommand('/pairing 123456')).toEqual({action:'approve',code:'123456'});
  expect(parsePairingCommand('/pairing approve abc')).toEqual({action:'usage'});
  expect(parsePairingCommand('/pairingx')).toBeNull();
  expect(parsePairingCommand('hello')).toBeNull();
 });
});

describe('Discord /pairing',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:Agent,service:DiscordChannelService,pairing:ChannelPairing;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-pairing-'));store=new PrivateStore(directory);await store.initialize();
  agent=new Agent();pairing=new ChannelPairing(store);
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,pairing});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,FRIEND],managerUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const stranger=(content='안녕',extra:Record<string,unknown>={})=>discord.message(content,{author:{id:STRANGER,username:'낯선이',global_name:'낯선 사람'},...extra});
 const code=()=>{const text=discord.in(CHANNEL).map(message=>message.content).join('\n');return /페어링 코드: (\d{6})/.exec(text)?.[1];};
 const sub=(name:string,value?:string)=>[{name,type:1,options:value?[{name:'code',type:3,value}]:[]}] as unknown as {name:string;value:string}[];
 const reply=(id:string)=>discord.callbacks.find(item=>item.id===id)!.body;

 it('gives a stranger in a DM a code once, and none in a server channel',async()=>{
  stranger();
  await until(()=>!!code(),'code');
  stranger('또');
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(discord.in(CHANNEL).filter(message=>message.content.includes('페어링 코드'))).toHaveLength(1);
  expect((await pairing.list()).items).toMatchObject([{platform:'discord',userId:STRANGER,name:'낯선 사람'}]);
  // In a server channel (even with a mention) nothing is issued.
  const before=discord.in(CHANNEL).length;
  stranger('<@999000111> 서버',{guild_id:GUILD,mentions:[{id:'999000111'}]});
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(discord.in(CHANNEL)).toHaveLength(before);
  expect((await pairing.list()).items).toHaveLength(1);
  expect(agent.submits).toEqual([]);
 });

 it('issues no code when discord pairing is off',async()=>{
  await service.update({enabled:true,allowedUserIds:[OWNER,FRIEND],pairing:false});
  await until(()=>service.status().state==='ready','ready again');
  stranger();
  await new Promise(resolve=>setTimeout(resolve,250));
  expect(discord.in(CHANNEL)).toHaveLength(0);
  expect((await pairing.list()).items).toEqual([]);
 });

 it('a manager lists (only to themselves, with buttons), approves by command and by button; the stranger can then talk',async()=>{
  stranger();
  await until(()=>!!code(),'code');
  const c=code()!;
  const list=discord.command('pairing',sub('list'));
  await until(()=>discord.callbacks.some(item=>item.id===list),'list reply');
  const body=reply(list);
  expect(body.type).toBe(4);
  expect(body.data).toMatchObject({flags:64});
  expect(String(body.data!.content)).toContain(c);
  expect(String(body.data!.content)).toContain('Discord · 낯선 사람');
  const row=(body.data!.components as {components:{custom_id:string}[]}[])[0]!;
  expect(row.components.map(item=>item.custom_id)).toEqual(['pair:a:'+c,'pair:d:'+c]);
  // Approve with the button.
  const click=discord.interact(3,'1234567',{custom_id:'pair:a:'+c,component_type:2},OWNER);
  await until(()=>discord.callbacks.some(item=>item.id===click),'click reply');
  expect(String(reply(click).data!.content)).toContain('✅ 승인했습니다');
  expect(service.status().allowedUserIds).toContain(STRANGER);
  expect((await pairing.list()).items).toEqual([]);
  await until(()=>discord.in('77'+OWNER).some(message=>message.content.includes('승인했습니다')),'approved DM');
  stranger('이제 됩니다');
  await until(()=>agent.submits.length===1,'submitted');
  const audit=await pairing.audit();
  expect(audit[0]).toMatchObject({action:'approve',platform:'discord',userId:STRANGER,by:'discord:'+OWNER+' (alex)'});
  expect(JSON.stringify(audit)).not.toContain(c);
 });

 it('denies by command; a wrong code is refused with the usual message; non-managers are refused and recorded',async()=>{
  stranger();
  await until(()=>!!code(),'code');
  const c=code()!;
  const wrong=discord.command('pairing',sub('approve','000000'.replace('0',c==='000000'?'1':'0')));
  await until(()=>discord.callbacks.some(item=>item.id===wrong),'wrong reply');
  expect(String(reply(wrong).data!.content)).toContain('없거나 만료');
  // A friend is allowed but no manager.
  const refused=discord.command('pairing',sub('approve',c),{},FRIEND);
  await until(()=>discord.callbacks.some(item=>item.id===refused),'refused reply');
  expect(String(reply(refused).data!.content)).toContain('관리자만');
  const button=discord.interact(3,'1234567',{custom_id:'pair:a:'+c,component_type:2},FRIEND);
  await until(()=>discord.callbacks.some(item=>item.id===button),'button refused');
  expect(String(reply(button).data!.content)).toContain('관리자만');
  expect(service.status().allowedUserIds).not.toContain(STRANGER);
  const deny=discord.command('pairing',sub('deny',c));
  await until(()=>discord.callbacks.some(item=>item.id===deny),'deny reply');
  expect(String(reply(deny).data!.content)).toContain('🚫 거절했습니다');
  expect((await pairing.list()).items).toEqual([]);
  const audit=await pairing.audit();
  expect(audit.map(item=>item.action)).toEqual(['deny','refused','refused']);
 });
});

describe('Telegram /pairing',()=>{
 it('a manager lists and approves in a DM; others and group chats are refused',async()=>{
  const telegram=new FakeTelegram();await telegram.listen();
  const directory=await mkdtemp(join(tmpdir(),'telegram-pairing-cmd-')),store=new PrivateStore(directory);await store.initialize();
  const agent=new Agent(),pairing=new ChannelPairing(store);
  const service=new TelegramChannelService(store,agent,{apiBase:telegram.apiBase,editGapMs:5,pollTimeoutSec:1,reactionGapMs:5,pairing});
  const text=(chat:number)=>telegram.sent(chat).map(call=>String(call.body.text)).join('\n');
  try{
   await service.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:['5123456789','5123456790'],managerUserIds:['5123456789']});
   await until(()=>service.status().state==='ready','ready');
   telegram.message(612345678,'안녕');
   await until(()=>telegram.sent(612345678).length===1,'code');
   const code=/(\d{6})/.exec(text(612345678))![1]!;
   telegram.message(5123456790,'/pairing');
   await until(()=>telegram.sent(5123456790).length===1,'refusal');
   expect(text(5123456790)).toContain('관리자만');
   telegram.message(5123456789,'/pairing');
   await until(()=>telegram.sent(5123456789).length===1,'list');
   expect(text(5123456789)).toContain(code);
   telegram.message(5123456789,'/pairing approve '+code);
   await until(()=>text(5123456789).includes('✅ 승인했습니다'),'approved');
   expect(service.status().allowedUserIds).toContain('612345678');
   expect((await pairing.audit()).map(item=>item.action)).toEqual(['approve','refused']);
   // Not in a group: the list would show names to everyone there.
   telegram.message(5123456789,'/pairing',{},{id:-100123,type:'supergroup',title:'g'});
   expect(agent.submits).toEqual([]);
  }finally{await service.close();await telegram.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
 });
});
