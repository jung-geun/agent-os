import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {NativeEvent,NativeRole,NativeRunState} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {LiveMessage,liveState,RunFold} from '../../apps/control/src/discord-live.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const SESSION=randomUUID();

class ProgressAgent implements NativeChannelGateway {
 readonly runId=randomUUID();
 listener?:(event:NativeEvent)=>void;
 resume?:(run:{runId:string;sessionId:string;channel:string|null;externalRef:string|null;notice?:string})=>void;
 private seq=0;private finish!:(value:NativeCompletion)=>void;
 private readonly done=new Promise<NativeCompletion>(resolve=>{this.finish=resolve;});
 async submitExternal(){return {runId:this.runId,state:'queued' as const,position:0};}
 onResumed(listener:NonNullable<ProgressAgent['resume']>){this.resume=listener;return ()=>{this.resume=undefined;};}
 async watch(_runId:string,listener:(event:NativeEvent)=>void){this.listener=listener;return ()=>{this.listener=undefined;};}
 completion(){return this.done;}
 emit(type:NativeEvent['type'],payload:Record<string,unknown>,run:{runId?:string;parentRunId?:string|null;role?:NativeRole}={}){
  this.listener?.({seq:++this.seq,sessionId:SESSION,runId:run.runId??this.runId,parentRunId:run.parentRunId??null,role:run.role??'main',type,payload,at:new Date().toISOString()});
 }
 end(state:NativeRunState,finalText:string|null){
  this.emit('run.finished',{state});
  this.finish({state,finalText,errorMessage:null,question:null});
 }
}

describe('progress is visible in Discord: typing, a live status at the bottom, a status line',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:ProgressAgent,service:DiscordChannelService,problems:string[],rejectContent:string|null;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-progress-'));store=new PrivateStore(directory);await store.initialize();
  agent=new ProgressAgent();problems=[];rejectContent=null;
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:10,threadTitleWaitMs:0,typingEveryMs:40,moveGapMs:300,liveTickMs:150,fetch:async(input,init)=>{
   if(rejectContent!==null&&init?.method==='POST'&&typeof init.body==='string'&&JSON.parse(init.body).content===rejectContent){
    rejectContent=null;
    return new Response('{}',{status:403});
   }
   return fetch(input,init);
  },onError:error=>problems.push(String(error))});
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<250;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
 const live=()=>[...discord.messages.entries()].filter(([,m])=>m.channel===CHANNEL&&m.content.includes('진행 중')).map(([id,m])=>({id,...m}));
 const typingIn=(channel:string)=>discord.typings.filter(item=>item.channel===channel).length;
 const systemMessage=()=>discord.send(0,'MESSAGE_CREATE',{id:String(Math.floor(Math.random()*1e15)+2e15),channel_id:CHANNEL,content:'',type:18,author:{id:BOT}});

 it('delivers the parent final after child Discord setup rejects',async()=>{
  const set=LiveMessage.prototype.set;
  const childSetup=vi.spyOn(LiveMessage.prototype,'set').mockImplementation(function(this:LiveMessage,content:string){
   if(this.channelId!==CHANNEL){childSetup.mockRestore();throw new Error('injected child live setup failure');}
   set.call(this,content);
  });
  try{
   const parent=discord.message('<@'+BOT+'> 시작',{guild_id:GUILD,mentions:[{id:BOT}]});
   await until(()=>!!agent.listener,'watch');
   agent.emit('run.started',{model:'m'});
   agent.emit('tool.start',{toolCallId:'s1',name:'spawn_agent',input:{role:'coding',task:'조사'}});
   const child={runId:randomUUID(),parentRunId:agent.runId,role:'coding' as const};
   agent.emit('run.started',{model:'m'},child);
   await until(()=>problems.some(problem=>problem.includes('하위 에이전트 진행을 준비하지 못했습니다')),'child setup failure');
   agent.emit('run.finished',{state:'failed'},child);
   agent.end('succeeded','parent result after child failure');
   await until(()=>discord.in(CHANNEL).some(m=>m.content.includes('답변 보기')),'terminal status points to answer');
   const answers=[...discord.messages.values()].filter(m=>m.content==='parent result after child failure');
   expect(answers).toHaveLength(1);
   expect(answers[0]).toMatchObject({channel:CHANNEL,body:{message_reference:{message_id:parent,fail_if_not_exists:false}}});
  }finally{childSetup.mockRestore();}
 });

 it('posts the final even when identical interim text failed to send',async()=>{
  const parent=discord.message('start with an interim');
  await until(()=>!!agent.listener,'watch');
  const text='Interim and final answer. '.repeat(12).trim();
  rejectContent=text;
  agent.emit('run.started',{model:'m'});
  agent.emit('message.final',{text});
  agent.emit('tool.start',{toolCallId:'t1',name:'exec',input:{command:'echo still working'}});
  agent.end('succeeded',text);
  await until(()=>discord.in(CHANNEL).some(m=>m.content.includes('답변 보기')),'terminal status points to answer');
  expect(problems.some(problem=>problem.includes('중간 답변을 올리지 못했습니다'))).toBe(true);
  const answers=[...discord.messages.values()].filter(m=>m.content===text);
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({channel:CHANNEL,body:{message_reference:{message_id:parent,fail_if_not_exists:false}}});
 });

 it('still delivers the final when the progress watcher rejects',async()=>{
  vi.spyOn(agent,'watch').mockRejectedValueOnce(new Error('injected watch failure'));
  const parent=discord.message('start without watcher');
  await until(()=>problems.some(problem=>problem.includes('에이전트 진행을 구독하지 못했습니다')),'watch failure');
  agent.end('succeeded','result without watcher');
  await until(()=>discord.in(CHANNEL).some(m=>m.content.includes('답변 보기')),'terminal status points to answer');
  const answers=[...discord.messages.values()].filter(m=>m.content==='result without watcher');
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({channel:CHANNEL,body:{message_reference:{message_id:parent,fail_if_not_exists:false}}});
 });

 it('a run resumed after an upgrade/429 shows typing repeatedly, and stops when it ends',async()=>{
  await until(()=>agent.resume!==undefined,'resume hook');
  discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'general',type:0});
  agent.resume!({runId:agent.runId,sessionId:SESSION,channel:'discord',externalRef:CHANNEL,notice:'↩️ 멈췄던 작업을 이어서 진행합니다.'});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  await until(()=>typingIn(CHANNEL)>=3,'repeated typing');
  agent.end('succeeded','끝');
  await until(()=>[...discord.messages.values()].some(m=>m.content.includes('끝')),'answer');
  const answer=discord.in(CHANNEL).find(message=>message.content==='끝')!;
  expect(answer.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  expect(answer.body.message_reference).toBeUndefined();
  await sleep(100);
  const count=typingIn(CHANNEL);
  await sleep(250);
  expect(typingIn(CHANNEL)).toBe(count);
 });

 it('moves the live status below a child thread\'s "started a thread" notice, once (debounced), and not after the run ended',async()=>{
  discord.message('<@'+BOT+'> 시작',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'s1',name:'spawn_agent',input:{role:'coding',task:'조사'}});
  await until(()=>live().length===1,'live message');
  const first=live()[0]!.id;
  const child={runId:randomUUID(),parentRunId:agent.runId,role:'coding' as const};
  agent.emit('run.started',{model:'m'},child);
  await until(()=>discord.threads.length===1,'thread');
  systemMessage();systemMessage();
  agent.emit('tool.start',{toolCallId:'x1',name:'exec',input:{command:'sleep 1'}},child);
  // Within the debounce gap nothing moved yet; then exactly one move happens: the old view is deleted, a new one is the newest message.
  await until(()=>discord.deleted.some(item=>item.message===first),'old live deleted');
  const now=live();
  expect(now).toHaveLength(1);
  expect(Number(now[0]!.id)).toBeGreaterThan(Number(first));
  expect(discord.deleted.filter(item=>item.content.includes('진행 중'))).toHaveLength(1);
  const posted=[...discord.messages.keys()].length;
  await sleep(500);
  expect([...discord.messages.keys()].length).toBe(posted);
  // A child thread typing loop runs while the child works.
  expect(typingIn(discord.threads[0]!.id)).toBeGreaterThan(0);
  agent.emit('run.finished',{state:'succeeded'},child);
  agent.end('succeeded','완료했습니다');
  await until(()=>[...discord.messages.values()].some(m=>m.content.includes('완료했습니다')),'answer');
  const after=[...discord.messages.keys()].length;
  systemMessage();
  await sleep(500);
  expect([...discord.messages.keys()].length).toBe(after);
 });

 it('moves it below another person\'s message, and the status line shows the step and a refreshed last activity',async()=>{
  discord.message('<@'+BOT+'> 시작',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'e1',name:'exec',input:{command:'npm test'}});
  await until(()=>live().length===1,'live message');
  expect(live()[0]!.content).toMatch(/⚡ 진행 중 · 🔧 도구 실행 중\(명령 실행\) · 경과 .* · 마지막 활동 .* · 도구 1회/);
  // A long step with no events: the view is still edited, so the "last activity" moves on.
  const before=live()[0]!.content.match(/마지막 활동 (\S+ ?\S*)/)![1];
  const edits=discord.edits.length;
  await sleep(3500);
  expect(discord.edits.length).toBeGreaterThan(edits);
  expect(live()[0]!.content.match(/마지막 활동 (\S+ ?\S*)/)![1]).not.toBe(before);
  const first=live()[0]!.id;
  discord.message('다른 사람 메시지',{author:{id:'555000555'}});
  await until(()=>discord.deleted.some(item=>item.message===first),'moved below the other message');
  expect(live()).toHaveLength(1);
  agent.emit('message.delta',{text:'쓰는 중'});
  await until(()=>live()[0]?.content.includes('✍️ 응답 작성 중')===true,'writing status');
  agent.end('succeeded','끝');
  await until(()=>[...discord.messages.values()].some(m=>m.content.includes('끝')),'answer');
 },15_000);

 it('names what it waits for in the status line',()=>{
  const fold=new RunFold('r','main');
  fold.apply({seq:1,sessionId:SESSION,runId:'r',parentRunId:null,role:'main',type:'run.started',payload:{},at:new Date().toISOString()});
  fold.apply({seq:2,sessionId:SESSION,runId:'r',parentRunId:null,role:'main',type:'tool.start',payload:{toolCallId:'w',name:'wait_agent',input:{}},at:new Date().toISOString()});
  expect(liveState(fold,Date.now(),2)).toContain('하위 에이전트 2개 대기 중');
  expect(liveState(new RunFold('q','main'),Date.now())).not.toContain('진행 중 ·');
 });
});
