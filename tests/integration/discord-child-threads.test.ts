import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRole,NativeRunState} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {childThreadSettingRows,readChildThreadSettings} from '../../apps/control/src/discord-child-threads.ts';
import type {NativeChannelGateway,NativeChildStatus,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

interface Run {id:string;sessionId:string;parentRunId:string|null;role:NativeRole;state:NativeRunState;finalText:string|null;finishedAt:number|null;task:string;events:NativeEvent[];finish:(value:NativeCompletion)=>void;done:Promise<NativeCompletion>}

/** The agent side as records: runs keep their events, so a later follower or a status question sees them. */
class Agent implements NativeChannelGateway {
 readonly runs=new Map<string,Run>();
 readonly listeners=new Map<string,(event:NativeEvent)=>void>();
 readonly childListeners=new Set<(item:{sessionId:string;runId:string})=>void>();
 main!:Run;
 private seq=0;
 run(sessionId:string,parentRunId:string|null,role:NativeRole,task=''):Run{
  let finish!:(value:NativeCompletion)=>void;
  const done=new Promise<NativeCompletion>(resolve=>{finish=resolve;});
  const run:Run={id:randomUUID(),sessionId,parentRunId,role,state:'running',finalText:null,finishedAt:null,task,events:[],finish,done};
  this.runs.set(run.id,run);
  return run;
 }
 async submitExternal(){this.main=this.run(randomUUID(),null,'main');return {runId:this.main.id,state:'queued' as const,position:0};}
 async watch(runId:string,listener:(event:NativeEvent)=>void){
  for(const event of [...this.runs.values()].flatMap(run=>run.events).filter(event=>event.runId===runId||event.parentRunId===runId).sort((a,b)=>a.seq-b.seq))listener(event);
  this.listeners.set(runId,listener);
  return ()=>{if(this.listeners.get(runId)===listener)this.listeners.delete(runId);};
 }
 completion(runId:string){return this.runs.get(runId)!.done;}
 emit(run:Run,type:NativeEvent['type'],payload:Record<string,unknown>){
  const event:NativeEvent={seq:++this.seq,sessionId:run.sessionId,runId:run.id,parentRunId:run.parentRunId,role:run.role,type,payload,at:new Date().toISOString()};
  run.events.push(event);
  this.listeners.get(run.id)?.(event);
  if(run.parentRunId){
   this.listeners.get(run.parentRunId)?.(event);
   if(type==='run.started'||type==='run.finished')for(const listener of this.childListeners)listener({sessionId:run.sessionId,runId:run.id});
  }
 }
 end(run:Run,state:NativeRunState,finalText:string|null){
  run.state=state;run.finalText=finalText;run.finishedAt=Date.now();
  if(finalText)this.emit(run,'message.final',{text:finalText});
  this.emit(run,'run.finished',{state});
  run.finish({state,finalText,errorMessage:null,question:null});
 }
 spawn(parent:Run,task:string){
  const child=this.run(randomUUID(),parent.id,'coding',task);
  this.emit(parent,'tool.start',{toolCallId:'s-'+child.id,name:'spawn_agent',input:{role:'coding',task}});
  this.emit(child,'run.started',{model:'m'});
  return child;
 }
 onChildRun(listener:(item:{sessionId:string;runId:string})=>void){this.childListeners.add(listener);return ()=>{this.childListeners.delete(listener);};}
 async childStatus({sessionId}:{sessionId:string}):Promise<NativeChildStatus|null>{
  const run=[...this.runs.values()].filter(item=>item.sessionId===sessionId).at(-1);
  return run?{runId:run.id,state:run.state,finalText:run.finalText,errorMessage:null,title:null,finishedAt:run.finishedAt}:null;
 }
 async findChild({task}:{task:string;at:number}){
  const found=[...this.runs.values()].find(run=>run.parentRunId&&run.task===task);
  return {sessionId:found?.sessionId??null,working:false};
 }
}

describe('child agents\' Discord threads keep the state of their runs',{timeout:30_000},()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:Agent,service:DiscordChannelService,problems:string[];
 let archiveAfterMs:number|null;
 const make=()=>new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:2,threadTitleWaitMs:0,titleWaitMs:0,finishGraceMs:300,
  childThreads:{paceMs:1,settleMs:20,interruptedMs:20,sweepMs:80,backfillMs:200,archiveAfterMs},onError:error=>problems.push(error instanceof Error?error.message:String(error))});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<400;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what+' '+JSON.stringify({threads:discord.threads,messages:[...discord.messages.values()].map(item=>[item.channel,item.content]),problems}));};
 const pause=(ms=400)=>new Promise(resolve=>setTimeout(resolve,ms));
 const connect=async()=>{service=make();await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:CHANNEL,requireMention:false}]});await until(()=>service.status().state==='ready','ready');};
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-child-threads-'));store=new PrivateStore(directory);await store.initialize();
  agent=new Agent();problems=[];archiveAfterMs=null;
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'일반',type:0});
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});

 const ask=async(guild=true)=>{
  const before=agent.main;
  discord.send(0,'MESSAGE_CREATE',{id:String(Math.floor(Math.random()*1e15)+1e15),channel_id:CHANNEL,...guild?{guild_id:GUILD}:{},content:'작업해 줘',author:{id:OWNER},mentions:[]});
  await until(()=>agent.main!==before&&agent.listeners.has(agent.main.id),'watch');
  agent.emit(agent.main,'run.started',{model:'m'});
  return agent.main;
 };
 const texts=(channel:string)=>discord.in(channel).map(message=>message.content);
 const all=(channel:string)=>texts(channel).join('\n---\n');
 const count=(channel:string,part:string)=>all(channel).split(part).length-1;
 const thread=()=>discord.threads[0]!;

 it('finishes a detached child\'s thread after its parent ended: end state, the result once, then archived; continuing opens it again',async()=>{
  archiveAfterMs=300;
  await connect();
  const main=await ask();
  const child=agent.spawn(main,'오래 걸리는 조사');
  await until(()=>discord.threads.length===1&&all(thread().id).includes('생각 중'),'child view');
  agent.end(main,'succeeded','먼저 답합니다.');
  await until(()=>all(CHANNEL).includes('분리 실행'),'detached line in the parent status');
  expect(all(thread().id)).not.toContain('에이전트 실행');
  expect(thread().name).toBe('⚡ 하위 에이전트 · 오래 걸리는 조사');
  agent.end(child,'succeeded','조사 결과는 이것입니다.');
  await until(()=>thread().name==='✅ 완료 · 오래 걸리는 조사'&&all(thread().id).includes('-# ✅ 완료'),'end state');
  expect(count(thread().id,'조사 결과는 이것입니다.')).toBe(1);
  expect(all(thread().id)).not.toContain('생각 중');
  await until(()=>discord.archives.some(item=>item.id===thread().id&&item.archived),'archive');
  await pause();
  expect(count(thread().id,'조사 결과는 이것입니다.')).toBe(1);
  // Continued from elsewhere (the web): out of the archive and working again, then finished with the new result.
  const again=agent.run(child.sessionId,main.id,'coding','이어서');
  agent.emit(again,'run.started',{model:'m'});
  await until(()=>discord.archives.at(-1)?.archived===false&&thread().name==='⚡ 하위 에이전트 · 오래 걸리는 조사','reopened');
  agent.end(again,'failed',null);
  await until(()=>thread().name==='❌ 실패 · 오래 걸리는 조사'&&all(thread().id).includes('에이전트 실행 실패.'),'failed');
  await until(()=>discord.archives.at(-1)?.archived===true,'archived again');
 });

 it('reconciles after a restart, once, and leaves it alone afterwards',async()=>{
  await connect();
  const main=await ask();
  const child=agent.spawn(main,'재시작을 넘는 작업');
  await until(()=>discord.threads.length===1&&all(thread().id).includes('생각 중'),'child view');
  await service.close();
  agent.listeners.clear();
  agent.end(child,'cancelled',null);
  agent.end(main,'interrupted',null);
  await connect();
  await until(()=>thread().name==='🚫 취소 · 재시작을 넘는 작업'&&all(thread().id).includes('에이전트 실행 취소'),'cancelled');
  expect(all(thread().id)).not.toContain('생각 중');
  await pause();
  const messages=texts(thread().id),renames=discord.renames.length,posts=discord.requests.filter(item=>item.method==='POST'&&item.path==='/channels/'+thread().id+'/messages').length;
  await service.close();
  await connect();
  await pause(600);
  expect(texts(thread().id)).toEqual(messages);
  expect(discord.renames).toHaveLength(renames);
  expect(discord.requests.filter(item=>item.method==='POST'&&item.path==='/channels/'+thread().id+'/messages')).toHaveLength(posts);
 });

 it('waits out rate limits and posts every part of a long result exactly once',async()=>{
  await connect();
  const main=await ask();
  const child=agent.spawn(main,'긴 보고서 작성');
  await until(()=>discord.threads.length===1&&all(thread().id).includes('생각 중'),'child view');
  await service.close();
  agent.listeners.clear();
  const long=['첫째 '.repeat(300),'둘째 '.repeat(300),'셋째 '.repeat(300)].join('\n');
  agent.end(child,'succeeded',long);
  agent.end(main,'succeeded','끝');
  let posts=0,edits=0;
  discord.rateLimit=(method,path)=>{
   if(method==='PATCH'&&path.includes('/messages/'))return edits++<1?0.05:undefined;
   // The first part goes out, the next is refused twice.
   if(method==='POST'&&path==='/channels/'+thread().id+'/messages'){posts++;return posts===2||posts===3?0.05:undefined;}
   return undefined;
  };
  discord.limitRenames={remaining:2,retryAfter:0.05};
  await connect();
  await until(()=>thread().name==='✅ 완료 · 긴 보고서 작성'&&all(thread().id).includes('셋째'),'done');
  await pause();
  // 300 times each, over however many messages: none lost, none twice.
  for(const word of ['첫째','둘째','셋째'])expect(count(thread().id,word)).toBe(300);
 });

 it('takes in stale threads from before the record, and only its own child threads',async()=>{
  archiveAfterMs=0;
  const finished=agent.run(randomUUID(),randomUUID(),'coding','예전 작업');
  finished.state='succeeded';finished.finalText='예전 결과입니다.';finished.finishedAt=Date.now()-3_600_000;
  let id=4_000_000;
  const seed=(threadId:string,name:string,contents:string[],owner=BOT)=>{
   discord.threads.push({id:threadId,parent:CHANNEL,name,created:name});
   discord.activeThreads.set(GUILD,[...discord.activeThreads.get(GUILD)??[],{id:threadId,parent_id:CHANNEL,name,owner_id:owner}]);
   for(const content of contents)discord.messages.set(String(++id),{channel:threadId,content,history:[content],body:{}});
  };
  const intro=(task:string)=>'🤖 **하위 에이전트** #1 시작\n> '+task;
  seed('70000001','⚡ 하위 에이전트 · 예전',[intro('예전 작업'),'-# 💭 생각하는 중…\n\n에이전트 실행 실패.']);
  seed('70000002','⚡ 하위 에이전트 · 사라진 작업',[intro('기록이 없는 작업'),'-# ⚡ 진행 중 · 💭 생각 중']);
  seed('70000003','⚡ 하위 에이전트 · 이름만 남음',[intro('이름만 남은 작업'),'-# ✅ 완료\n\n다 했습니다.']);
  seed('70000004','⚡ 하위 에이전트 · 남의 것',[intro('예전 작업')],'555555555');
  seed('70000005','⚡ 하위 에이전트 · 소개 없음',['그냥 메시지']);
  seed('70000006','회의 메모',[intro('예전 작업')]);
  await connect();
  const name=(threadId:string)=>discord.threads.find(item=>item.id===threadId)!.name;
  const archived=(threadId:string)=>discord.archives.some(item=>item.id===threadId&&item.archived);
  await until(()=>['70000001','70000002','70000003'].every(archived),'archived');
  expect(name('70000001')).toBe('✅ 완료 · 예전');
  expect(all('70000001')).toContain('예전 결과입니다.');
  expect(all('70000001')).not.toContain('생각하는 중');
  expect(name('70000002')).toBe('⚠️ 중단 · 사라진 작업');
  expect(all('70000002')).toContain('실행 기록을 확인할 수 없어 닫았습니다.');
  expect(name('70000003')).toBe('✅ 완료 · 이름만 남음');
  expect(texts('70000003')).toHaveLength(2);
  await pause();
  for(const other of ['70000004','70000005','70000006']){
   expect(discord.renames.filter(item=>item.id===other)).toEqual([]);
   expect(archived(other)).toBe(false);
  }
  expect(texts('70000005')).toEqual(['그냥 메시지']);
  expect(count('70000001','예전 결과입니다.')).toBe(1);
  // Nothing was deleted.
  expect(discord.deleted).toEqual([]);
 });

 it('shows a detached child\'s end in a DM, where there is no thread',async()=>{
  discord.readable.add(CHANNEL);
  await connect();
  const main=await ask(false);
  const child=agent.spawn(main,'DM 작업');
  await until(()=>all(CHANNEL).includes('생각 중')&&all(CHANNEL).includes('#1 시작'),'child view');
  agent.end(main,'succeeded','먼저 답합니다.');
  await until(()=>all(CHANNEL).includes('분리 실행'),'detached');
  agent.end(child,'succeeded','DM 하위 결과');
  await until(()=>count(CHANNEL,'DM 하위 결과')===1&&!all(CHANNEL).includes('생각 중'),'result');
  await pause();
  expect(count(CHANNEL,'DM 하위 결과')).toBe(1);
 });

 it('keeps the archive delay as a setting',async()=>{
  service=make();
  const [row]=childThreadSettingRows(store);
  expect(await readChildThreadSettings(store)).toEqual({archiveMinutes:60});
  await row!.write(row!.parse('off'));
  expect(await readChildThreadSettings(store)).toEqual({archiveMinutes:null});
  await row!.write(row!.parse('30'));
  expect(await row!.read()).toBe(30);
  expect(()=>row!.parse('-1')).toThrow();
 });
});
