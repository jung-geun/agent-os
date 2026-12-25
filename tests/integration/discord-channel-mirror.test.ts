import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {ChannelMirror,channelMirrorSettingsFile,outsideLine,readChannelMirrorSettings,type NativeOutsideMessage} from '../../apps/control/src/native-channel-mirror.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

/**
 * A conversation bound to a Discord channel, thread or forum post also shows there what was sent to it from the web console: a line
 * for the message, then the run's live view and answer (and its question), as for its own messages; nothing twice.
 */
const FORUM='7070707070',POST='7171717171',THREAD='7272727272';
const pick={question:'어떤 방식으로 할까요?',kind:'single',allowOther:true,options:[{label:'빠르게'},{label:'꼼꼼하게'}]};

describe('Discord channel mirror of messages sent from the web',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService,service:DiscordChannelService,model:ReturnType<typeof scriptedModel>;
 let gate:Promise<void>=Promise.resolve();
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-mirror-'));
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const settle=async()=>{await agent.whenIdle();await agent.channelMirrorIdle();await new Promise(resolve=>setTimeout(resolve,400));};
 const contents=(channel:string)=>discord.in(channel).map(message=>message.content);
 const count=(channel:string,text:string)=>contents(channel).filter(content=>content.includes(text)).length;
 /** Connects a real agent to the fake Discord; `channels`: the server channels the bot listens in without a mention. */
 const start=async(channels:{guildId:string;channelId:string;requireMention:boolean}[]=[])=>{
  model=scriptedModel((request:ModelStreamRequest):Turn=>{
   const texts=userTexts(request),last=texts.at(-1)??'';
   if(texts.some(text=>text.startsWith('오래'))){
    // Held on its first step, so a message from the web goes into it; then it says whether it read that message.
    if(!toolResults(request).length)return {hold:gate,tools:[{name:'list_dir',args:{path:'.'}}]};
    return {text:'끝: '+(texts.some(text=>text.includes('웹에서 추가'))?'추가 반영':'추가 없음')};
   }
   // The question waits in the run; its answer (the call's result) is echoed.
   if((request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult'&&toolResults(request).at(-1)?.name==='ask_user')return {text:'받음: '+toolResults(request).at(-1)!.text.split('\n')[0]};
   if(last.startsWith('질문해'))return {tools:[{name:'ask_user',args:pick}]};
   return {text:'받음: '+last.split('\n')[0]};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,threadTitleWaitMs:0,titleWaitMs:0,onError:()=>{}});
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:channels});
  await until(()=>service.status().state==='ready','ready');
 };
 /** The conversation bound to `ref` (a Discord channel, thread or post id), started by a message there. */
 const session=async(ref:string)=>{
  await until(async()=>(await agent.listSessions()).items.some(item=>item.channel==='discord'&&item.externalRef===ref),'conversation of '+ref);
  await settle();
  return (await agent.listSessions()).items.find(item=>item.channel==='discord'&&item.externalRef===ref)!;
 };

 it('a web message shows a line in the channel, then the run\'s live view and answer there; a channel message is not shown twice',async()=>{
  await start();
  discord.message('안녕');
  await until(()=>count(CHANNEL,'받음: 안녕')===1,'first answer');
  const conversation=await session(CHANNEL);
  // Nothing from the channel itself is mirrored back.
  expect(contents(CHANNEL).some(content=>content.includes('🌐'))).toBe(false);
  const run=await agent.submit(conversation.id,{message:'웹에서 보낸 일\n둘째 줄',idempotencyKey:'web-1'});
  expect((await agent.completion(run.runId)).state).toBe('succeeded');
  await until(()=>count(CHANNEL,'받음: 웹에서 보낸 일')===1,'answer of the web run');
  await settle();
  const all=contents(CHANNEL),line=all.findIndex(content=>content.startsWith('🌐 웹에서 소유자: 웹에서 보낸 일 …'));
  expect(line).toBeGreaterThanOrEqual(0);
  // The line comes before the run's answer, the answer once, the line once.
  expect(line).toBeLessThan(all.findIndex(content=>content.includes('받음: 웹에서 보낸 일')));
  expect(count(CHANNEL,'🌐 웹에서')).toBe(1);
  expect(count(CHANNEL,'받음: 웹에서 보낸 일')).toBe(1);
  const webAnswer=discord.in(CHANNEL).find(message=>message.content.startsWith('받음: 웹에서 보낸 일'))!;
  expect(webAnswer.body.message_reference).toBeUndefined();
  expect(webAnswer.body.flags).toBeUndefined();
  // The second line of the message is not shown; the web keeps its own view (one conversation).
  expect(all.some(content=>content.includes('둘째 줄')&&content.startsWith('🌐'))).toBe(false);
  expect((await agent.listSessions()).items.filter(item=>item.channel==='discord')).toHaveLength(1);
  // A later channel message is still answered once, with no line.
  discord.message('또 안녕');
  await until(()=>count(CHANNEL,'받음: 또 안녕')===1,'second channel answer');
  await settle();
  expect(count(CHANNEL,'받음: 또 안녕')).toBe(1);
  expect(count(CHANNEL,'🌐 웹에서')).toBe(1);
 },60000);

 it('posts background wakes and automation answers silently without replying to the previous Discord request',async()=>{
  await start();
  const original=discord.message('원래 요청');
  await until(()=>count(CHANNEL,'받음: 원래 요청')===1,'original answer');
  const conversation=await session(CHANNEL);
  expect(await agent.notifyConversation(conversation.id,'백그라운드 작업 완료',{key:'wake:job-test',wake:true,requester:{kind:'discord',userId:OWNER,manager:true}})).toBe('queued');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.startsWith('받음: 백그라운드 작업 완료')),'wake answer');
  await settle();
  const run=await agent.submit(conversation.id,{message:'자동 보고',idempotencyKey:'automation:test-notification'},{kind:'automation',id:'test'});
  expect((await agent.completion(run.runId)).state).toBe('succeeded');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.startsWith('받음: 자동 보고')),'automation answer');
  await settle();
  const messages=discord.in(CHANNEL),replies=messages.filter(message=>message.body.message_reference);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.body.message_reference?.message_id).toBe(original);
  for(const text of ['받음: 백그라운드 작업 완료','받음: 자동 보고']){
   const answers=messages.filter(message=>message.content.startsWith(text));
   expect(answers).toHaveLength(1);
   expect(answers[0]!.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  }
 },60000);

 it('a web message steered into a run working for a channel message is shown, and the run answers once',async()=>{
  let release!:()=>void;gate=new Promise<void>(resolve=>{release=resolve;});
  await start();
  discord.message('안녕');
  await until(()=>count(CHANNEL,'받음: 안녕')===1,'first answer');
  const conversation=await session(CHANNEL);
  discord.message('오래 걸리는 일');
  await until(()=>model.requests.some(request=>userTexts(request).at(-1)?.startsWith('오래')),'run working');
  const steered=await agent.submit(conversation.id,{message:'웹에서 추가 지시',idempotencyKey:'web-steer'});
  expect(steered.steered).toBe(true);
  await until(()=>count(CHANNEL,'🌐 웹에서 소유자 (진행 중인 작업에 추가): 웹에서 추가 지시')===1,'steered line');
  release();
  await until(()=>count(CHANNEL,'끝: 추가 반영')===1,'answer');
  await settle();
  expect(count(CHANNEL,'끝: ')).toBe(1);
  expect(count(CHANNEL,'🌐')).toBe(1);
 },60000);

 it('a web run that asks a question shows the line and the question card once, and the answer goes into that run',async()=>{
  await start();
  discord.message('안녕');
  await until(()=>count(CHANNEL,'받음: 안녕')===1,'first answer');
  const conversation=await session(CHANNEL);
  const run=await agent.submit(conversation.id,{message:'질문해 줘',idempotencyKey:'web-ask'});
  const cards=()=>[...discord.messages.values()].filter(message=>message.channel===CHANNEL&&((message.body.embeds as {title?:string}[]|undefined)?.[0]?.title??'').includes(pick.question));
  await until(()=>cards().length===1,'question card');
  // Answered on the web: the run that asked takes it and goes on.
  expect(await agent.submit(conversation.id,{message:'질문: '+pick.question+'\n답변: '+pick.options[0]!.label,idempotencyKey:'web-answer'})).toMatchObject({runId:run.runId,steered:true});
  expect((await agent.completion(run.runId)).state).toBe('succeeded');
  await until(()=>count(CHANNEL,'받음: Question q-')===1,'answer of the run');
  // Asked once; answered, the card leaves the channel.
  await until(()=>cards().length===0,'answered card gone');
  await settle();
  expect(cards()).toHaveLength(0);
  expect(discord.deleted.filter(item=>item.channel===CHANNEL)).toHaveLength(1);
  expect(count(CHANNEL,'🌐 웹에서 소유자: 질문해 줘')).toBe(1);
 },60000);

 it('agent.channelMirror switches the line and the following off',async()=>{
  await start();
  discord.message('안녕');
  await until(()=>count(CHANNEL,'받음: 안녕')===1,'first answer');
  const conversation=await session(CHANNEL);
  // Messages off, runs on: the answer comes, without a line.
  await f.store.set(channelMirrorSettingsFile,JSON.stringify({runs:true,messages:false}));
  const quiet=await agent.submit(conversation.id,{message:'줄 없이',idempotencyKey:'web-quiet'});
  await agent.completion(quiet.runId);
  await until(()=>count(CHANNEL,'받음: 줄 없이')===1,'answer without a line');
  // Both off: nothing reaches the channel.
  await f.store.set(channelMirrorSettingsFile,JSON.stringify({runs:false,messages:false}));
  const off=await agent.submit(conversation.id,{message:'아무것도',idempotencyKey:'web-off'});
  await agent.completion(off.runId);
  await settle();
  expect(count(CHANNEL,'받음: 아무것도')).toBe(0);
  expect(count(CHANNEL,'🌐')).toBe(0);
 },60000);

 it('a conversation in a forum post and one in a text channel\'s thread get the line and the answer in their post or thread',async()=>{
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(FORUM,{guild:GUILD,name:'에이전트-보드',type:15,tags:[]});
  discord.channelInfo.set(POST,{guild:GUILD,name:'게시물 작업',type:11,parent:FORUM,applied:[]});
  discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'일반',type:0});
  discord.channelInfo.set(THREAD,{guild:GUILD,name:'스레드 대화',type:11,parent:CHANNEL});
  await start([{guildId:GUILD,channelId:FORUM,requireMention:false}]);
  discord.send(0,'MESSAGE_CREATE',{id:String(Date.now())+'1',channel_id:POST,guild_id:GUILD,content:'게시물 안녕',author:{id:OWNER},mentions:[]});
  await until(()=>count(POST,'받음: 게시물 안녕')===1,'post answer');
  // A text channel's thread is talked to without a channel list, on a mention (as before).
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[]});
  await until(()=>service.status().state==='ready','ready again');
  discord.send(0,'MESSAGE_CREATE',{id:String(Date.now())+'2',channel_id:THREAD,guild_id:GUILD,content:'<@'+BOT+'> 스레드 안녕',author:{id:OWNER},mentions:[{id:BOT}]});
  await until(()=>count(THREAD,'받음: 스레드 안녕')===1,'thread answer');
  for(const [ref,text] of [[POST,'게시물로 웹 메시지'],[THREAD,'스레드로 웹 메시지']] as const){
   const conversation=await session(ref);
   const run=await agent.submit(conversation.id,{message:text,idempotencyKey:'web-'+ref});
   await agent.completion(run.runId);
   await until(()=>count(ref,'받음: '+text)===1,'answer in '+ref);
   expect(count(ref,'🌐 웹에서 소유자: '+text)).toBe(1);
  }
  await settle();
  // Nowhere else, nothing twice.
  expect(count(CHANNEL,'웹 메시지')).toBe(0);
  expect(count(POST,'받음: 게시물로 웹 메시지')+count(THREAD,'받음: 스레드로 웹 메시지')).toBe(2);
 },60000);
});

describe('channel mirror rules',()=>{
 it('writes one short line for a message from outside the chat',()=>{
  const base={mode:'queued' as const,attachments:[] as string[],sender:null,requester:{kind:'owner' as const},key:'web-1'};
  expect(outsideLine({...base,text:'첫 줄\n\n둘째 줄'})).toBe('🌐 웹에서 소유자: 첫 줄 …');
  expect(outsideLine({...base,text:'사진 봐',attachments:['a.png','b.pdf']})).toBe('🌐 웹에서 소유자: 사진 봐 [첨부: a.png, b.pdf]');
  expect(outsideLine({...base,mode:'steered',text:'더'})).toBe('🌐 웹에서 소유자 (진행 중인 작업에 추가): 더');
  expect(outsideLine({...base,mode:'merged',text:'더'})).toBe('🌐 웹에서 소유자 (대기 중인 메시지에 합침): 더');
  expect(outsideLine({...base,text:'x'.repeat(1000)})!.length).toBeLessThan(330);
  // AgentOS notices: only one that starts a run is said; an automation's words are not repeated.
  expect(outsideLine({...base,sender:'AgentOS',text:'보고'})).toContain('AgentOS 알림');
  expect(outsideLine({...base,mode:'steered',sender:'AgentOS',text:'보고'})).toBeNull();
  expect(outsideLine({...base,requester:{kind:'automation',id:'아침 요약'},text:'비밀일 수 있는 피드 내용'})).toBe('⚙️ 자동화(아침 요약)로 시작된 작업입니다.');
  // A hand-over and the leftover of steered words show nothing (the project channel and the first line did).
  expect(outsideLine({...base,requester:{kind:'orchestrator',sessionId:randomUUID(),runId:randomUUID(),on:{kind:'owner'}},text:'하달'})).toBeNull();
  expect(outsideLine({...base,key:'steered-after:'+randomUUID(),text:'남은 말'})).toBeNull();
 });

 it('tells channels only about main runs of chat-bound conversations without a chat origin, and reads its setting',async()=>{
  let row:Record<string,unknown>|undefined;
  const settings=new Map<string,string>();
  const store={get:async(name:string)=>settings.get(name),set:async(name:string,value:string)=>{settings.set(name,value);}};
  const mirror=new ChannelMirror({sql:(async()=>row?[row]:[]) as never,attachmentsOf:async()=>[{name:'a.png'}],store});
  const told:NativeOutsideMessage[]=[];
  mirror.on(item=>told.push(item));
  const event=(type:string,payload:Record<string,unknown>={},role='main',parentRunId:string|null=null)=>({seq:1,sessionId:randomUUID(),runId:randomUUID(),parentRunId,role,type,payload,at:new Date().toISOString()}) as unknown as NativeEvent;
  const observe=async(value:NativeEvent)=>{told.length=0;mirror.observe(value);await mirror.idle();return [...told];};
  row={channel:'discord',external_ref:CHANNEL,parent_session_id:null,prompt:'웹에서 보낸 일',idempotency_key:'web-1'};
  expect(await observe(event('run.queued',{requester:{kind:'owner'}}))).toMatchObject([{channel:'discord',externalRef:CHANNEL,mode:'queued',line:'🌐 웹에서 소유자: 웹에서 보낸 일 [첨부: a.png]',follow:true}]);
  // From the chat itself (origin), another step, a sub-agent's run: nothing.
  expect(await observe(event('run.queued',{origin:{kind:'dm',channelId:CHANNEL}}))).toEqual([]);
  expect(await observe(event('message.final',{text:'x'}))).toEqual([]);
  expect(await observe(event('run.queued',{},'child',randomUUID()))).toEqual([]);
  expect(await observe(event('run.steered',{text:'더',key:'k'}))).toMatchObject([{mode:'steered',line:'🌐 웹에서 소유자 (진행 중인 작업에 추가): 더',follow:false}]);
  // A web conversation, a guest's or an archived one, a sub-session, a resumed run: nothing.
  for(const other of [{channel:'console',external_ref:null},{external_ref:CHANNEL+'#guest:55'},{external_ref:CHANNEL+'#archived:1'},{parent_session_id:randomUUID()},{idempotency_key:'resume:abc'},{idempotency_key:'upgrade-resume:abc'}]){
   row={channel:'discord',external_ref:CHANNEL,parent_session_id:null,prompt:'p',idempotency_key:'web-2',...other};
   expect(await observe(event('run.queued'))).toEqual([]);
  }
  // Switched off: still told (a project channel follows anyway), without a line and without following.
  row={channel:'discord',external_ref:'telegram:5123',parent_session_id:null,prompt:'p',idempotency_key:'web-3'};
  await store.set(channelMirrorSettingsFile,JSON.stringify({runs:false,messages:false}));
  expect(await observe(event('run.queued'))).toMatchObject([{externalRef:'telegram:5123',line:null,follow:false}]);
  await store.set(channelMirrorSettingsFile,'not json');
  expect(await readChannelMirrorSettings(store)).toEqual({runs:true,messages:true});
 });
});
