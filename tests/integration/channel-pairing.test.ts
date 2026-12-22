import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import {ChannelPairing,pairingMessage} from '../../apps/control/src/channel-pairing.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';
import {FakeTelegram,TELEGRAM_TOKEN} from './fake-telegram.ts';

/** A private store in memory (get/set like PrivateStore). */
function memoryStore(){
 const files=new Map<string,string>();
 return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
}

describe('channel pairing codes',()=>{
 const setup=(options:{maxPending?:number}={})=>{
  let now=Date.parse('2026-12-12T09:00:00Z');
  const store=memoryStore(),allowed={telegram:new Set<string>(),slack:new Set<string>()},told:string[]=[];
  const pairing=new ChannelPairing(store,{now:()=>now,...options});
  for(const platform of ['telegram','slack'] as const)pairing.register(platform,{allow:async id=>{allowed[platform].add(id);},isAllowed:id=>allowed[platform].has(id),notify:async request=>{told.push(request.platform+':'+request.userId);}});
  return {pairing,store,allowed,told,advance:(ms:number)=>{now+=ms;}};
 };

 it('issues one six-digit code per user, keeps it while valid and expires it after ten minutes',async()=>{
  const {pairing,advance}=setup();
  const first=await pairing.request({platform:'slack',userId:'U0STRANGER',name:'낯선 사람',place:'DM'});
  expect(first).toMatchObject({fresh:true});
  expect(first!.code).toMatch(/^\d{6}$/);
  // Asking again within the ten minutes gets the same code, not a new message.
  expect(await pairing.request({platform:'slack',userId:'U0STRANGER',name:'낯선 사람',place:'DM'})).toEqual({...first,fresh:false});
  expect((await pairing.list()).items.map(item=>item.userId)).toEqual(['U0STRANGER']);
  advance(10*60_000+1);
  expect((await pairing.list()).items).toEqual([]);
  await expect(pairing.approve('slack',first!.code)).rejects.toThrow(/없거나 만료/);
  const again=await pairing.request({platform:'slack',userId:'U0STRANGER',name:'낯선 사람',place:'DM'});
  expect(again?.fresh).toBe(true);
  expect(pairingMessage('slack',again!.code,pairing.minutes)).toContain(again!.code);
 });

 it('approving a code allows exactly its user on its platform and tells them; deny drops it',async()=>{
  const {pairing,allowed,told}=setup();
  const telegram=(await pairing.request({platform:'telegram',userId:'612345678',name:'User',username:'user1',place:'DM'}))!;
  const slack=(await pairing.request({platform:'slack',userId:'U0SLACKER',name:'Slacker',place:'DM'}))!;
  // A code of one platform does not approve on the other.
  await expect(pairing.approve('slack',telegram.code)).rejects.toThrow(/없거나 만료/);
  const approved=await pairing.approve(undefined,telegram.code);
  expect(approved).toMatchObject({platform:'telegram',userId:'612345678',name:'User',username:'user1'});
  expect([...allowed.telegram]).toEqual(['612345678']);
  expect([...allowed.slack]).toEqual([]);
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(told).toEqual(['telegram:612345678']);
  // Used once.
  await expect(pairing.approve('telegram',telegram.code)).rejects.toThrow(/없거나 만료/);
  expect(await pairing.deny('slack',slack.code)).toMatchObject({userId:'U0SLACKER'});
  expect((await pairing.list()).items).toEqual([]);
  expect([...allowed.slack]).toEqual([]);
 });

 it('locks approval after five wrong codes, even for the right one, and the lock survives a restart',async()=>{
  const {pairing,store,advance}=setup();
  const request=(await pairing.request({platform:'slack',userId:'U0STRANGER',name:'낯선 사람',place:'DM'}))!;
  const wrong=String((Number(request.code)+1)%1_000_000).padStart(6,'0');
  for(let attempt=0;attempt<5;attempt++)await expect(pairing.approve('slack',wrong)).rejects.toThrow(/없거나 만료/);
  await expect(pairing.approve('slack',request.code)).rejects.toMatchObject({status:429});
  expect((await pairing.list()).lockedUntil).not.toBeNull();
  // A new service over the same file is still locked.
  let now=Date.parse('2026-12-12T09:00:00Z');
  const reopened=new ChannelPairing(store,{now:()=>now});
  reopened.register('slack',{allow:async()=>undefined});
  await expect(reopened.approve('slack',request.code)).rejects.toMatchObject({status:429});
  now+=15*60_000+1;advance(15*60_000+1);
  // After the lock the code has expired too (10 minutes); a fresh one works.
  await expect(reopened.approve('slack',request.code)).rejects.toThrow(/없거나 만료/);
 });

 it('refuses more pending codes than the limit and drops users allowed meanwhile',async()=>{
  const {pairing,allowed}=setup({maxPending:2});
  expect(await pairing.request({platform:'slack',userId:'U01',name:'a',place:'DM'})).not.toBeNull();
  expect(await pairing.request({platform:'slack',userId:'U02',name:'b',place:'DM'})).not.toBeNull();
  expect(await pairing.request({platform:'slack',userId:'U03',name:'c',place:'DM'})).toBeNull();
  // Another platform has its own room.
  expect(await pairing.request({platform:'telegram',userId:'1234567',name:'d',place:'DM'})).not.toBeNull();
  allowed.slack.add('U01');
  expect((await pairing.list('slack')).items.map(item=>item.userId)).toEqual(['U02']);
  expect(await pairing.request({platform:'slack',userId:'U03',name:'c',place:'DM'})).not.toBeNull();
 });
});

describe('Telegram pairing',()=>{
 it('a stranger in a DM gets a code once; approving it allows them without reconnecting',async()=>{
  const telegram=new FakeTelegram();await telegram.listen();
  const directory=await mkdtemp(join(tmpdir(),'telegram-pairing-')),store=new PrivateStore(directory);await store.initialize();
  const submits:string[]=[];
  const agent:NativeChannelGateway={submitExternal:async input=>{submits.push(input.message);return {runId:randomUUID(),state:'queued',position:0};},completion:async()=>({state:'succeeded',finalText:'답변',errorMessage:null,question:null})};
  const pairing=new ChannelPairing(store);
  const service=new TelegramChannelService(store,agent,{apiBase:telegram.apiBase,editGapMs:5,pollTimeoutSec:1,reactionGapMs:5,pairing});
  const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<200;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
  try{
   await service.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:['5123456789'],managerUserIds:['5123456789']});
   await until(()=>service.status().state==='ready','ready');
   telegram.message(612345678,'안녕하세요');
   await until(()=>telegram.sent(612345678).length===1,'pairing code');
   const code=/페어링 코드: (\d{6})/.exec(String(telegram.sent(612345678)[0]!.body.text))?.[1];
   expect(code).toMatch(/^\d{6}$/);
   telegram.message(612345678,'또 보냅니다');
   await until(()=>service.status().sightings[0]?.count===2,'second sighting');
   expect(telegram.sent(612345678)).toHaveLength(1);
   const polls=telegram.of('getMe').length;
   expect(await pairing.approve('telegram',code!)).toMatchObject({platform:'telegram',userId:'612345678',name:'User612345678'});
   expect(service.status().allowedUserIds).toEqual(['5123456789','612345678']);
   await until(()=>telegram.sent(612345678).some(call=>String(call.body.text).includes('승인했습니다')),'approved note');
   expect(telegram.of('getMe').length).toBe(polls);
   telegram.message(612345678,'이제 됩니다');
   await until(()=>submits.length===1,'submitted');
   expect(submits).toEqual(['이제 됩니다']);
  }finally{await service.close();await telegram.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
 });
});
