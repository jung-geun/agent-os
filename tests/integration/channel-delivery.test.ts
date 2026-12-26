import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {ChannelDelivery,deliveryRetryMs} from '../../apps/control/src/channel-delivery.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {NativeRunRows} from '../../apps/control/src/native-rows.ts';
import {AgentOSStatus} from '../../apps/control/src/agentos-status.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {FakeSlack,SLACK_APP_TOKEN,SLACK_BOT_TOKEN,SLACK_BOT_USER,type SlackCall} from './fake-slack.ts';
import {FakeTelegram,TELEGRAM_BOT_ID,TELEGRAM_TOKEN} from './fake-telegram.ts';
import {SlackChannelService} from '../../apps/control/src/slack-channel.ts';
import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';

let f:IntegrationFixture;
beforeEach(async()=>{f=await integrationFixture();});
afterEach(async()=>{await f.close();});
const end=async(ref:string,age=0,old=false,answer?:{state:'succeeded'|'failed';text?:string;question?:string;error?:string;ask?:unknown})=>{
 const session=randomUUID(),run=randomUUID(),at=new Date(Date.now()-age).toISOString();
 await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${session},'test','discord',${ref}) ON CONFLICT DO NOTHING`;
 const [bound]=await f.db.sql`SELECT id FROM native_sessions WHERE external_ref=${ref}`;
 await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,channel_delivery_version) VALUES(${run},${bound!.id},'main','test',${'a'.repeat(64)},'running',${old?0:1})`;
 await new NativeRunRows(f.db).finish(answer?.state??'succeeded',answer?answer.text??null:'finished '+run,null,answer?.error??null,0,1,at,run,answer?.question,answer?.ask);
 return run;
};

it('recovers two Discord results oldest first after startup, with no live watcher, and leaves old runs alone',async()=>{
 const discord=new FakeDiscord();await discord.listen();
 const one=await end(CHANNEL,60_000),two=await end(CHANNEL,30_000);
 await end(CHANNEL,25*3600_000);await end(CHANNEL,30_000,true);
 const gateway=(delivery:ChannelDelivery):NativeChannelGateway=>({delivery,submitExternal:async()=>{throw new Error('unexpected submit');},completion:async run=>({state:'succeeded',finalText:'finished '+run,question:null,errorMessage:null})});
 const service=new DiscordChannelService(f.store,gateway(new ChannelDelivery(f.db)),{apiBase:discord.apiBase,editGapMs:0});
 const second=new DiscordChannelService(f.store,gateway(new ChannelDelivery(f.db)),{apiBase:discord.apiBase,editGapMs:0,startStopped:true});
 try{
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await second.start();
  await expect.poll(()=>discord.in(CHANNEL).filter(m=>m.content.startsWith('finished')).map(m=>m.content),{timeout:4000}).toEqual(['finished '+one,'finished '+two]);
  await expect.poll(async()=>Number((await f.db.sql`SELECT count(*) AS n FROM native_channel_deliveries WHERE posted_at IS NOT NULL`)[0]?.n),{timeout:3000}).toBe(2);
  expect(discord.in(CHANNEL).filter(m=>m.content.startsWith('finished')).every(m=>m.body.enforce_nonce===true)).toBe(true);
  const status=new AgentOSStatus({db:f.db,store:f.store,home:f.config.home,root:f.config.home,version:'0.1.0',startedAt:Date.now(),installMethod:()=> 'source'});
  expect(await status.summary()).toContain('미전송 0개');
 }finally{await second.close();await service.close();await discord.close();}
});

it.each(['discord','slack','telegram'] as const)('recovers an acknowledged-lost %s final edit even after 3 hours, without duplicating either chunk',async platform=>{
 const ref=platform==='slack'?'slack:C11111':platform==='telegram'?'telegram:333':CHANNEL;
 const runId=await end(ref),route={ref,runId,platform},signal=new AbortController().signal;
 let now=Date.now(),plans=0,reservations=0;
 const edits:string[]=[],messages=new Map<string,string>();
 const reserve=async()=>String(++reservations);
 const first=new ChannelDelivery(f.db,()=>{},()=>now);
 await first.attempt(route,signal,{
  plan:async()=>{plans++;return [{text:'first'},{text:'second'}];},reserve,
  publish:async(id,chunk)=>{edits.push(id);messages.set(id,chunk.text);if(chunk.text==='second')throw new Error('response lost after write');},
 });
 expect([...messages]).toEqual([['1','first'],['2','second']]);
 const [pending]=await f.db.sql`SELECT first_id,slot,draft_id,posted_at FROM native_channel_deliveries WHERE run_id=${runId}`;
 expect(pending).toMatchObject({first_id:'1',slot:1,draft_id:'2',posted_at:null});
 now+=3*3600_000;
 const restarted=new ChannelDelivery(f.db,()=>{},()=>now);
 await restarted.attempt(route,signal,{
  plan:async()=>{plans++;throw new Error('unexpected replan');},reserve,
  publish:async(id,chunk)=>{edits.push(id);messages.set(id,chunk.text);},
 });
 expect(plans).toBe(1);
 expect(reservations).toBe(2);
 expect(edits).toEqual(['1','2','2']);
 expect([...messages]).toEqual([['1','first'],['2','second']]);
 const [row]=await f.db.sql`SELECT first_id,slot,draft_id,posted_at FROM native_channel_deliveries WHERE run_id=${runId}`;
 expect(row).toMatchObject({first_id:'1',slot:2,draft_id:null,posted_at:now});
});

const withoutFollower=(delivery:ChannelDelivery):NativeChannelGateway=>({delivery,
 submitExternal:async()=>{throw new Error('unexpected submit');},completion:async()=>{throw new Error('unexpected completion subscriber');}});

it('tarsus-quiet: the Discord outbox deletes an old live view without drafting a reply',async()=>{
 const discord=new FakeDiscord();await discord.listen();
 const runId=await end(CHANNEL,90_000,false,{state:'succeeded',text:''}),liveId='4444444444';
 const delivery=new ChannelDelivery(f.db);
 await delivery.view(runId,CHANNEL,liveId,GUILD);
 discord.messages.set(liveId,{channel:CHANNEL,content:'old live view',history:[],body:{}});
 const service=new DiscordChannelService(f.store,withoutFollower(delivery),{apiBase:discord.apiBase,editGapMs:0});
 try{
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  const row=async()=>(await f.db.sql`SELECT posted_at,closed_at,first_id,draft_id FROM native_channel_deliveries WHERE run_id=${runId}`)[0];
  await expect.poll(async()=> (await row())?.closed_at,{timeout:4000}).not.toBeNull();
  expect(await row()).toMatchObject({posted_at:expect.any(Number),first_id:null,draft_id:null});
  expect(discord.deleted.map(item=>item.message)).toEqual([liveId]);
  expect(discord.in(CHANNEL)).toEqual([]);
 }finally{await service.close();await discord.close();}
});

it('Discord reconciles a lost final edit across a restart and closes its stale view with a link',async()=>{
 const discord=new FakeDiscord();await discord.listen();
 let time=Date.now();const runId=await end(CHANNEL,90_000),liveId='4444444444';
 const delivery=new ChannelDelivery(f.db,()=>{},()=>time);
 await delivery.view(runId,CHANNEL,liveId,GUILD);
 discord.messages.set(liveId,{channel:CHANNEL,content:'frozen live view',history:[],body:{}});
 discord.loseEditOnce=content=>content==='finished '+runId;
 const options={apiBase:discord.apiBase,editGapMs:0};
 const first=new DiscordChannelService(f.store,withoutFollower(delivery),options);
 let restarted:DiscordChannelService|undefined;
 try{
  await first.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  const row=async()=>(await f.db.sql`SELECT first_id,draft_id,next_at,posted_at,closed_at FROM native_channel_deliveries WHERE run_id=${runId}`)[0]!;
  await expect.poll(async()=>Number((await row()).next_at),{timeout:3000}).toBeGreaterThan(time);
  const pending=await row(),id=String(pending.draft_id);
  expect(pending.posted_at).toBeNull();
  expect(discord.messages.get(id)?.content).toBe('finished '+runId);
  await first.close();time+=3*3600_000;
  restarted=new DiscordChannelService(f.store,withoutFollower(new ChannelDelivery(f.db,()=>{},()=>time)),{...options,startStopped:true});
  await restarted.start();
  await expect.poll(async()=>(await row()).closed_at,{timeout:4000}).toBe(time);
  expect(await row()).toMatchObject({first_id:id,posted_at:time});
  expect(discord.in(CHANNEL).filter(message=>message.content==='finished '+runId)).toHaveLength(1);
  expect(discord.edits.filter(edit=>edit.body.content==='finished '+runId).map(edit=>edit.message)).toEqual([id,id]);
  expect(discord.messages.get(liveId)?.content).toContain(`https://discord.com/channels/${GUILD}/${CHANNEL}/${id}`);
 }finally{await restarted?.close();await first.close();await discord.close();}
});
it('replaces a deleted Discord draft but treats a deleted live view as closed',async()=>{
 const discord=new FakeDiscord();await discord.listen();
 let time=Date.now();const runId=await end(CHANNEL,90_000);
 const delivery=new ChannelDelivery(f.db,()=>{},()=>time);
 await delivery.view(runId,CHANNEL,'4444444444',GUILD);
 const initialNonce=runId.replaceAll('-','').slice(0,15)+'-0-0';
 await f.db.sql`UPDATE native_channel_deliveries SET draft_id='5555555555' WHERE run_id=${runId}`;
 const service=new DiscordChannelService(f.store,withoutFollower(delivery),{apiBase:discord.apiBase,editGapMs:0});
 try{
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  const row=async()=>(await f.db.sql`SELECT first_id,draft_id,draft_revision,next_at,posted_at,closed_at FROM native_channel_deliveries WHERE run_id=${runId}`)[0]!;
  await expect.poll(async()=>Number((await row()).next_at),{timeout:3000}).toBeGreaterThan(time);
  expect(await row()).toMatchObject({draft_id:null,draft_revision:1,posted_at:null});
  time+=6_000;
  delivery.notify();
  await expect.poll(async()=>(await row()).closed_at,{timeout:3000}).toBe(time);
  const posts=discord.in(CHANNEL);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.content).toBe('finished '+runId);
  expect(posts[0]?.body).toMatchObject({enforce_nonce:true,nonce:initialNonce.slice(0,-1)+'1'});
 }finally{await service.close();await discord.close();}
});

const question={question:'Which work should run?',kind:'single',audience:'everyone',options:[{label:'Review'},{label:'Continue'}]};

it('Slack delivers a terminal failure and question on startup without a live follower',async()=>{
 const slack=new FakeSlack();await slack.listen();
 const ref='slack:D12345678';
 await end(ref,120_000,false,{state:'failed',error:'meeting failed'});
 await end(ref,90_000,false,{state:'succeeded',question:question.question,ask:question});
 const service=new SlackChannelService(f.store,withoutFollower(new ChannelDelivery(f.db)),{apiBase:slack.apiBase,editGapMs:0});
 try{
  await service.update({enabled:true,botToken:SLACK_BOT_TOKEN,appToken:SLACK_APP_TOKEN,allowedUserIds:['U11111']});
  await expect.poll(()=>slack.of('chat.update').map(call=>String(call.params.text)),{timeout:5000}).toEqual([expect.stringContaining('meeting failed'),expect.stringContaining(question.question)]);
  expect(JSON.stringify(slack.of('chat.update')[1]?.params.blocks)).toContain('Review');
  expect(slack.of('chat.postMessage')).toHaveLength(2);
 }finally{await service.close();await slack.close();}
});

it('Telegram delivers a terminal failure and question on startup without a live follower',async()=>{
 const telegram=new FakeTelegram();await telegram.listen();
 const ref='telegram:123456789';
 await end(ref,120_000,false,{state:'failed',error:'meeting failed'});
 await end(ref,90_000,false,{state:'succeeded',question:question.question,ask:question});
 const service=new TelegramChannelService(f.store,withoutFollower(new ChannelDelivery(f.db)),{apiBase:telegram.apiBase,editGapMs:0,pollTimeoutSec:1});
 try{
  await service.update({enabled:true,token:TELEGRAM_TOKEN,allowedUserIds:['123456789']});
  await expect.poll(()=>telegram.of('editMessageText').map(call=>String(call.body.text)),{timeout:5000}).toEqual([expect.stringContaining('meeting failed'),expect.stringContaining(question.question)]);
  expect(JSON.stringify(telegram.of('editMessageText')[1]?.body.reply_markup)).toContain('Review');
  expect(telegram.sent(123456789)).toHaveLength(2);
 }finally{await service.close();await telegram.close();}
});

it('sweeps pending finals on finish notification, gateway reconnect, and periodically without a watcher',async()=>{
 const discord=new FakeDiscord();await discord.listen();
 const oldest=await end(CHANNEL,120_000);
 const delivery=new ChannelDelivery(f.db);
 const service=new DiscordChannelService(f.store,withoutFollower(delivery),{apiBase:discord.apiBase,editGapMs:0});
 const posted=async(runId:string)=>(await f.db.sql`SELECT posted_at FROM native_channel_deliveries WHERE run_id=${runId}`)[0]?.posted_at;
 const wait=async(id:string,timeout:number)=>expect.poll(()=>posted(id),{timeout}).toEqual(expect.any(Number));
 try{
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await wait(oldest,3000);
  const notified=await end(CHANNEL,90_000);
  delivery.notify();
  await wait(notified,2500);
  discord.closeSocket(4007);
  await expect.poll(()=>service.status().state,{interval:10}).not.toBe('ready');
  const disconnected=await end(CHANNEL,75_000);
  await wait(disconnected,2500);
  const timer=await end(CHANNEL,65_000);
  const status=new AgentOSStatus({db:f.db,store:f.store,home:f.config.home,root:f.config.home,version:'0.1.0',startedAt:Date.now(),installMethod:()=> 'source'});
  expect(await status.summary()).toContain('미전송 1개 · 지연 4개');
  await wait(timer,7000);
  expect(await status.summary()).toContain('미전송 0개 · 지연 4개');
  expect(discord.in(CHANNEL).map(m=>m.content)).toEqual([oldest,notified,disconnected,timer].map(id=>'finished '+id));
 }finally{await service.close();await discord.close();}
},20_000);

it('falls back to the full table as text when the renderer never settles',async()=>{
 const discord=new FakeDiscord();await discord.listen();
 const text='표 결과\n\n| 이름 | 값 |\n| --- | --- |\n| 하나 | 1 |\n| 둘 | 2 |';
 const runId=await end(CHANNEL,90_000,false,{state:'succeeded',text});
 let renders=0;
 const service=new DiscordChannelService(f.store,withoutFollower(new ChannelDelivery(f.db)),{apiBase:discord.apiBase,editGapMs:0,finishGraceMs:60,tables:{render(){renders++;return new Promise(()=>{});}}});
 try{
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await expect.poll(async()=>(await f.db.sql`SELECT posted_at FROM native_channel_deliveries WHERE run_id=${runId}`)[0]?.posted_at,{timeout:2500}).toEqual(expect.any(Number));
  expect(renders).toBe(1);
  expect(discord.in(CHANNEL).map(m=>m.content).join('\n')).toEqual('표 결과\n\n**하나**\n- 값: 1\n\n**둘**\n- 값: 2');
  expect(discord.uploads).toHaveLength(0);
 }finally{await service.close();await discord.close();}
});

it('waits longer after every failed attempt, up to ten minutes',()=>{
 expect([1,2,3,4,8,9,50].map(deliveryRetryMs)).toEqual([5_000,5_000,10_000,20_000,320_000,600_000,600_000]);
});
