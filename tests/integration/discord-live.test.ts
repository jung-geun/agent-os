import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {NativeEvent,NativeRole,NativeRunState} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {childLine,Lane,LiveMessage,renderLive,renderTodos,RunFold,tail,threadName} from '../../apps/control/src/discord-live.ts';
import {ChatLane} from '../../apps/control/src/channel-common.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const SESSION=randomUUID();

/** The agent side: events are pushed by the test, as the native agent would record them. */
class LiveAgent implements NativeChannelGateway {
 readonly runId=randomUUID();
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 listener?:(event:NativeEvent)=>void;
 watches=0;
 private seq=0;private finish!:(value:NativeCompletion)=>void;
 private readonly done=new Promise<NativeCompletion>(resolve=>{this.finish=resolve;});
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:this.runId,state:'queued' as const,position:0};}
 async watch(_runId:string,listener:(event:NativeEvent)=>void){this.watches++;this.listener=listener;return ()=>{if(this.listener===listener)this.listener=undefined;};}
 completion(_runId:string,signal?:AbortSignal){
  if(!signal)return this.done;
  return new Promise<NativeCompletion>((resolve,reject)=>{
   const abort=()=>reject(signal.reason);
   if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
   void this.done.then(value=>{signal.removeEventListener('abort',abort);resolve(value);});
  });
 }
 emit(type:NativeEvent['type'],payload:Record<string,unknown>,run:{runId?:string;parentRunId?:string|null;role?:NativeRole}={}){
  this.listener?.({seq:++this.seq,sessionId:SESSION,runId:run.runId??this.runId,parentRunId:run.parentRunId??null,role:run.role??'main',type,payload,at:new Date().toISOString()});
 }
 end(state:NativeRunState,finalText:string|null,errorMessage:string|null=null){
  this.emit('run.finished',{state,...errorMessage?{errorMessage}:{}});
  this.finish({state,finalText,errorMessage,question:null});
 }
}

describe('Discord live replies',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:LiveAgent,service:DiscordChannelService,problems:string[];
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-live-'));store=new PrivateStore(directory);await store.initialize();
  agent=new LiveAgent();problems=[];
  // No title model behind this fake agent: threads are created at once instead of waiting for a first title.
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,threadTitleWaitMs:0,liveTickMs:100,requestDeadlineMs:400,finishGraceMs:300,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<200;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const todos=[{content:'코드 읽기',status:'completed'},{content:'기능 구현',status:'in_progress'},{content:'테스트',status:'pending'}];

 it('reattaches a running follower after settings restart the gateway',async()=>{
  discord.message('연결 바꾸기');
  await until(()=>agent.watches===1&&discord.in(CHANNEL).length===1,'first follower');
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready'&&agent.watches===2,'reattached follower');
  agent.emit('message.delta',{text:'다시 연결한 뒤 진행 중'});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('다시 연결한 뒤 진행 중')),'recovered progress');
  agent.end('succeeded','다시 연결한 뒤 최종 답변');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='다시 연결한 뒤 최종 답변'),'recovered final answer');
  expect(discord.in(CHANNEL).filter(message=>message.content==='다시 연결한 뒤 최종 답변')).toHaveLength(1);
 });

 it('keeps following across a dropped socket without duplicating the live view or answer',async()=>{
  discord.message('소켓 재연결');
  await until(()=>agent.watches===1&&discord.in(CHANNEL).length===1,'first view');
  discord.closeSocket(4007);
  await until(()=>service.status().state!=='ready','socket disconnected');
  await until(()=>service.status().state==='ready','socket reconnected');
  agent.emit('message.delta',{text:'소켓 재연결 뒤 진행'});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('소켓 재연결 뒤 진행')),'continued progress');
  expect(agent.watches).toBe(1);
  expect(discord.in(CHANNEL)).toHaveLength(1);
  agent.end('succeeded','소켓 재연결 뒤 답변');
  await until(()=>discord.in(CHANNEL)[0]?.content.includes('답변 보기')===true,'closed after reconnect');
  expect(discord.in(CHANNEL).filter(message=>message.content==='소켓 재연결 뒤 답변')).toHaveLength(1);
 },10_000);

 it('keeps rendering and sends the answer after a listener and a tick each throw',async()=>{
  discord.message('진행 오류 후 복구');
  await until(()=>!!agent.listener&&discord.in(CHANNEL).length===1,'main view');
  const fold=vi.spyOn(RunFold.prototype,'apply').mockImplementationOnce(()=>{throw new Error('bad event');});
  try{expect(()=>agent.emit('message.delta',{text:'잘못된 이벤트'})).not.toThrow();}finally{fold.mockRestore();}
  const render=vi.spyOn(LiveMessage.prototype,'set').mockImplementationOnce(()=>{throw new Error('bad render');});
  try{
   await until(()=>problems.some(problem=>problem.includes('진행 상황을 갱신하지 못했습니다')),'caught ticker exception');
   await until(()=>render.mock.calls.length>=2,'next tick still running');
  }finally{render.mockRestore();}
  agent.emit('message.delta',{text:'오류 뒤 진행'});
  await until(()=>discord.in(CHANNEL)[0]?.content.includes('오류 뒤 진행')===true,'next event rendered');
  agent.end('succeeded','오류와 독립적인 최종 답변');
  await until(()=>discord.in(CHANNEL)[0]?.content.includes('답변 보기')===true,'closed main view');
  expect(discord.in(CHANNEL).filter(message=>message.content==='오류와 독립적인 최종 답변')).toHaveLength(1);
 });

 it.each(['throws','never resolves'] as const)('posts the final answer when watch %s',async mode=>{
  const watch=vi.spyOn(agent,'watch').mockImplementation(()=>{
   if(mode==='throws')throw new Error('synchronous watch failure');
   return new Promise(()=>{});
  });
  discord.message('진행 구독 없이 완료');
  await until(()=>watch.mock.calls.length===1,'attempted watch');
  agent.end('succeeded','진행 구독 없이 보낸 답변');
  await until(()=>discord.in(CHANNEL)[0]?.content.includes('답변 보기')===true,'closed main view');
  expect(discord.in(CHANNEL).filter(message=>message.content==='진행 구독 없이 보낸 답변')).toHaveLength(1);
 });

 it('posts a finished table answer even when child creation stalls after its response headers',async()=>{
  discord.message('<@'+BOT+'> 표를 만들어줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>!!agent.listener&&discord.in(CHANNEL).length===1,'main view');
  discord.hangBodyOnce=(method,path)=>method==='POST'&&path===`/channels/${CHANNEL}/threads`;
  const child={runId:randomUUID(),parentRunId:agent.runId,role:'coding' as const};
  agent.emit('tool.start',{toolCallId:'one',name:'spawn_agent',input:{role:'coding',task:'표 조사'}});
  agent.emit('run.started',{},child);
  await until(()=>!discord.hangBodyOnce,'stalled thread response');
  agent.emit('run.finished',{state:'succeeded'},child);
  agent.end('succeeded','표 결과\n\n| 이름 | 값 |\n| --- | --- |\n| 하나 | 1 |');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('표 결과')&&message.content.includes('하나')),'final answer as text');
  await until(()=>discord.in(CHANNEL)[0]?.content.includes('답변 보기')===true,'closed main view');
  await until(()=>discord.hungBodiesClosed===1,'body socket aborted');
 });

 it('delivers the main answer after a long rate limit on a live edit, with child and incoming traffic still working',async()=>{
  discord.message('<@'+BOT+'> 시작',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>!!agent.listener&&discord.in(CHANNEL).length===1,'main view');
  agent.emit('run.started',{model:'fake'});
  const child={runId:randomUUID(),parentRunId:agent.runId,role:'coding' as const};
  agent.emit('tool.start',{toolCallId:'one',name:'spawn_agent',input:{role:'coding',task:'먼저 조사'}});
  agent.emit('run.started',{},child);
  agent.emit('message.delta',{text:'하위 작업 중'},child);
  await until(()=>!!discord.threads[0]&&discord.in(discord.threads[0].id).some(message=>message.content.includes('하위 작업 중')),'child view');
  const firstResult='하위 첫 조사 결과\n\n- '+ '작업 내용을 자세히 확인했습니다. '.repeat(14);
  agent.emit('message.final',{text:firstResult},child);
  agent.emit('tool.start',{toolCallId:'inspect',name:'list_dir',input:{path:'.'}},child);
  await until(()=>discord.in(discord.threads[0]!.id).some(message=>message.content.startsWith('하위 첫 조사 결과\n')&&message.content.includes('작업 내용을 자세히 확인했습니다.')),'first child result delivered independently');
  discord.limitOnce=(method,path)=>method==='PATCH'&&path.startsWith(`/channels/${CHANNEL}/messages/`);
  agent.emit('message.delta',{text:'메인 작업 중'});
  await until(()=>!discord.limitOnce,'rate-limited live edit');
  const incoming=discord.message('<@'+BOT+'> 추가 입력',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.submits.length===2,'second incoming message');
  await until(()=>discord.reactions.some(reaction=>reaction.message===incoming&&reaction.emoji==='⚡'&&reaction.method==='PUT'),'incoming working reaction');
  agent.emit('message.final',{text:'하위 답변'},child);
  agent.emit('run.finished',{state:'succeeded'},child);
  agent.end('succeeded','메인 최종 답변');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='메인 최종 답변'),'main final answer');
  expect(discord.in(CHANNEL).filter(message=>message.content==='메인 최종 답변')).toHaveLength(1);
 });

 it('streams the reply by editing one message, and gives a child agent its own thread in a server channel',async()=>{
  const asked=discord.message('<@'+BOT+'> 기능 만들어줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  discord.deletedTargets.add(asked);
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'t0',name:'todo_write',input:{todos}});
  agent.emit('tool.result',{toolCallId:'t0',name:'todo_write',isError:false});
  agent.emit('message.delta',{text:'코드를 살펴보는'});
  const main=()=>discord.in(CHANNEL)[0];
  await until(()=>main()?.content.includes('살펴보는')===true,'streamed text');
  expect(main()!.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  expect(main()!.body).not.toHaveProperty('message_reference');
  expect(main()!.content).toContain('✅ ~~코드 읽기~~');
  expect(main()!.content).toContain('🔥 **기능 구현**');
  expect(main()!.content).toContain('⏳ 테스트');
  agent.emit('message.delta',{text:' 중입니다'});
  await until(()=>main()!.content.includes('살펴보는 중입니다'),'edited text');
  // The same message was edited, not a new one posted.
  expect(discord.in(CHANNEL)).toHaveLength(1);
  expect(discord.requests.some(request=>request.method==='PATCH')).toBe(true);

  const child=randomUUID(),as={runId:child,parentRunId:agent.runId,role:'coding' as const};
  agent.emit('tool.start',{toolCallId:'t1',name:'spawn_agent',input:{role:'coding',task:'테스트 작성\n자세히'}});
  agent.emit('run.started',{model:'m'},as);
  agent.emit('message.delta',{text:'자식 작업 중'},as);
  await until(()=>discord.threads.length===1,'thread');
  const thread=discord.threads[0]!;
  expect(thread).toMatchObject({parent:CHANNEL,created:'⚡ 하위 에이전트 · 테스트 작성'});
  await until(()=>discord.in(thread.id).length===2&&discord.in(thread.id)[1]!.content.includes('자식 작업 중'),'child live view');
  expect(discord.in(thread.id)[0]!.content).toContain('🤖 **하위 에이전트** #1 시작');
  await until(()=>main()!.content.includes('<#'+thread.id+'>'),'thread link in the main view');

  agent.emit('tool.start',{toolCallId:'t2',name:'todo_write',input:{todos:[{content:'테스트 작성',status:'completed'}]}},as);
  agent.emit('message.final',{text:'자식 결과'},as);
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.emit('tool.start',{toolCallId:'t3',name:'todo_write',input:{todos:todos.map(todo=>({...todo,status:'completed'}))}});
  agent.emit('message.final',{text:'최종 답변입니다.'});
  agent.end('succeeded','최종 답변입니다.');
  await until(()=>discord.in(CHANNEL).length===2&&discord.in(thread.id)[1]!.content.includes('✅ 완료'),'final views');
  expect(discord.in(thread.id)[1]!.content).toContain('자식 결과');
  // The live message is reduced to a one-line status (the finished child's thread link leaves it); the answer is a NEW reply to the instruction below it.
  await until(()=>main()!.content.includes('답변은 아래'),'short status');
  expect(main()!.content).toContain('✅ 완료 · 할 일 3/3 · 답변은 아래 ↓');
  expect(main()!.content).not.toContain('<#'+thread.id+'>');
  expect(main()!.content).not.toContain('최종 답변입니다.');
  const answer=discord.in(CHANNEL)[1]!;
  expect(answer.content).toBe('최종 답변입니다.');
  expect(answer.body).toMatchObject({message_reference:{message_id:asked,fail_if_not_exists:false},allowed_mentions:{parse:[],replied_user:true}});
  expect(main()!.content).toContain('/channels/'+GUILD+'/'+CHANNEL+'/');
  expect([...discord.messages.values()].filter(message=>message!==answer).every(message=>JSON.stringify(message.body.allowed_mentions)==='{"parse":[]}')).toBe(true);
  expect([...discord.messages.values()].every(message=>message.history.every(content=>content.length<=2000&&!content.includes(TOKEN)))).toBe(true);
  expect(problems).toEqual([]);

  // A message in the child's thread is not a new conversation.
  discord.send(0,'MESSAGE_CREATE',{id:'8888888888888',channel_id:thread.id,guild_id:GUILD,content:'<@'+BOT+'> 이것도',author:{id:OWNER},mentions:[{id:BOT}]});
  await until(()=>discord.in(thread.id).length===3,'thread note');
  expect(discord.in(thread.id)[2]!.content).toContain('원래 채널');
  expect(agent.submits).toHaveLength(1);
 });

 it('shows a child as its own message in a DM, marks open items red when the run fails, and splits a long answer',async()=>{
  discord.message('작업해줘');
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'t0',name:'todo_write',input:{todos}});
  const child=randomUUID(),as={runId:child,parentRunId:agent.runId,role:'task' as const};
  agent.emit('tool.start',{toolCallId:'t1',name:'spawn_agent',input:{role:'task',task:'조사'}});
  agent.emit('run.started',{model:'m'},as);
  agent.emit('tool.start',{toolCallId:'c1',name:'exec',input:{command:'ls -la'}},as);
  // The child's rolling activity log shows the command it runs, with the time it has been running.
  await until(()=>discord.in(CHANNEL).some(message=>/💻 `ls -la` · \d/.test(message.content)),'child tool line');
  expect(discord.threads).toHaveLength(0);
  expect(discord.requests.some(request=>request.path.endsWith('/threads'))).toBe(false);
  agent.emit('run.finished',{state:'cancelled'},as);
  agent.end('failed',null,'boom');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('에이전트 실행 실패: boom')),'failure');
  const main=discord.in(CHANNEL)[0]!.content;
  await until(()=>discord.in(CHANNEL)[0]!.content.includes('실패 · 할 일 1/3'),'short failure status');
  expect(problems).toEqual([]);
 });

 it('falls back to the channel when Discord refuses a thread, and posts a long answer in ordered parts',async()=>{
  discord.refuseThreads=true;
  discord.message('<@'+BOT+'> 길게',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'t1',name:'spawn_agent',input:{role:'coding',task:'고치기'}});
  agent.emit('run.started',{model:'m'},{runId:randomUUID(),parentRunId:agent.runId,role:'coding'});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('하위 에이전트** #1 시작')),'child in the channel');
  expect(problems.join(' ')).toContain('쓰레드');
  const long='@everyone <@'+OWNER+'>\n'+Array.from({length:60},(_,index)=>'줄 '+index+' '+'가'.repeat(70)).join('\n');
  agent.end('succeeded',long);
  await until(()=>discord.in(CHANNEL).length>=4&&discord.in(CHANNEL).at(-1)!.content.includes('줄 59'),'parts');
  // The first part replies to the instruction; the rest follow it in order after the live message and the child's start notice.
  const all=discord.in(CHANNEL),start=all.findIndex(message=>message.content.startsWith('@everyone '));
  expect(start).toBeGreaterThan(0);
  expect(all[start]!.body).toMatchObject({message_reference:{fail_if_not_exists:false},allowed_mentions:{parse:[],replied_user:true}});
  expect(all[start]!.body.allowed_mentions?.users).toBeUndefined();
  for(const chunk of all.slice(start+1)){expect(chunk.body.message_reference).toBeUndefined();expect(chunk.body.flags).toBe(4096);}
  const parts=all.slice(start).map(message=>message.content);
  expect(parts.join('\n').replace(/\n+/g,'\n')).toContain(long.split('\n').at(-1));
  expect([...discord.messages.values()].every(message=>message.history.every(content=>content.length<=2000))).toBe(true);
 });
});

describe('Discord thread names of child agents',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:LiveAgent,service:DiscordChannelService,problems:string[];
 const open=async(titleWaitMs?:number,more:{threadTitleWaitMs?:number;renameWindowMs?:number}={})=>{
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,threadTitleWaitMs:0,...more,...titleWaitMs!==undefined?{titleWaitMs}:{},onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-names-'));store=new PrivateStore(directory);await store.initialize();
  agent=new LiveAgent();problems=[];
 });
 afterEach(async()=>{await service?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<250;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 /** The owner asks in a server channel and the agent starts one child with `task`; resolves with the child's identity and its thread. */
 const spawn=async(task:string)=>{
  discord.message('<@'+BOT+'> 해줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'s1',name:'spawn_agent',input:{role:'coding',task}});
  const as={runId:randomUUID(),parentRunId:agent.runId,role:'coding' as const};
  agent.emit('run.started',{},as);
  await until(()=>discord.threads.length===1,'thread');
  return {as,thread:discord.threads[0]!};
 };

 it('opens the thread with the short title, renames it once for the model\'s title and once more to its end state',async()=>{
  await open();
  const {as,thread}=await spawn('Working directory: /Users/me/project\n\nYou work in a private working copy of the project. Never touch the running install.\n\nGOAL (owner): 로그인 버그 고치기\n\n자세한 내용...');
  // The boilerplate in front of the goal is not the title.
  expect(thread.created).toBe('⚡ 하위 에이전트 · 로그인 버그 고치기');
  agent.emit('session.titled',{title:'로그인 버그 수정'},as);
  await until(()=>thread.name==='⚡ 하위 에이전트 · 로그인 버그 수정','renamed for the model title');
  // The parent's live view links the thread (whose name carries the title) and does not repeat role or title next to it.
  await until(()=>discord.in(CHANNEL)[0]?.content.includes('<#'+thread.id+'> · ⚡')===true,'thread line in the main view');
  expect(discord.in(CHANNEL)[0]!.content).not.toContain('코딩 에이전트');
  expect(discord.in(CHANNEL)[0]!.content).not.toContain('로그인 버그 수정');
  agent.emit('message.final',{text:'고쳤습니다'},as);
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.emit('message.final',{text:'최종 답변'});
  agent.end('succeeded','최종 답변');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='최종 답변'),'answer');
  // The title written from the child's answer arrives after the run; the thread waits for it and is renamed with it.
  agent.emit('session.titled',{title:'로그인 토큰 만료 버그 수정',final:true},as);
  await until(()=>thread.name==='✅ 완료 · 로그인 토큰 만료 버그 수정','final rename');
  expect(discord.in(CHANNEL)[0]!.content).not.toContain('<#'+thread.id+'>');
  expect(discord.renames.map(item=>[item.name,item.status])).toEqual([['⚡ 하위 에이전트 · 로그인 버그 수정',200],['✅ 완료 · 로그인 토큰 만료 버그 수정',200]]);
  expect(discord.renames.every(item=>item.id===thread.id&&item.name.length<=100)).toBe(true);
  expect(problems).toEqual([]);
 });

 it('puts off a rate-limited title rename (the end overtakes it), retries the final one after Discord\'s wait and never holds up the answer',async()=>{
  await open();
  const {as,thread}=await spawn('데이터 정리');
  expect(thread.created).toBe('⚡ 하위 에이전트 · 데이터 정리');
  discord.limitRenames={remaining:1,retryAfter:0.05};
  agent.emit('session.titled',{title:'데이터 정리 스크립트'},as);
  await until(()=>discord.renames.length===1,'rate-limited rename');
  agent.emit('run.finished',{state:'failed',errorMessage:'boom'},as);
  agent.end('succeeded','부모 답변');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='부모 답변'),'answer despite the limit');
  discord.limitRenames={remaining:1,retryAfter:0.05};
  agent.emit('session.titled',{title:'데이터 정리 스크립트',final:true},as);
  await until(()=>thread.name==='❌ 실패 · 데이터 정리 스크립트','final rename after the retry');
  expect(discord.renames.map(item=>[item.name,item.status])).toEqual([['⚡ 하위 에이전트 · 데이터 정리 스크립트',429],['❌ 실패 · 데이터 정리 스크립트',429],['❌ 실패 · 데이터 정리 스크립트',200]]);
  expect(problems).toEqual([]);
 });

 it('renames to the end state after a while even when no new title comes',async()=>{
  await open(50);
  const {as,thread}=await spawn('조사');
  agent.emit('run.finished',{state:'cancelled'},as);
  agent.end('succeeded','끝');
  await until(()=>thread.name==='🚫 취소 · 조사','final rename without a title');
  expect(discord.renames).toHaveLength(1);
  expect(problems).toEqual([]);
 });

 it('waits briefly for the model\'s first title and opens the thread with it, spending no rename',async()=>{
  await open(undefined,{threadTitleWaitMs:3000});
  discord.message('<@'+BOT+'> 해줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  agent.emit('tool.start',{toolCallId:'s1',name:'spawn_agent',input:{role:'coding',task:'로그인 버그 고치기'}});
  const as={runId:randomUUID(),parentRunId:agent.runId,role:'coding' as const};
  agent.emit('run.started',{model:'m'},as);
  const started=Date.now();
  await new Promise(resolve=>setTimeout(resolve,150));
  // Not created with the heuristic title while the model's is on its way.
  expect(discord.threads).toHaveLength(0);
  agent.emit('session.titled',{title:'로그인 토큰 버그 수정'},as);
  await until(()=>discord.threads.length===1,'thread');
  expect(Date.now()-started).toBeLessThan(2500);
  expect(discord.threads[0]!.created).toBe('⚡ 하위 에이전트 · 로그인 토큰 버그 수정');
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.emit('session.titled',{title:'로그인 토큰 버그 수정',final:true},as);
  agent.end('succeeded','끝');
  await until(()=>discord.threads[0]!.name==='✅ 완료 · 로그인 토큰 버그 수정','final rename');
  expect(discord.renames.map(item=>item.name)).toEqual(['✅ 완료 · 로그인 토큰 버그 수정']);
  expect(problems).toEqual([]);
 });

 it('renames a running thread for each new title within the budget, defers one that has no slot, and still renames at the end',async()=>{
  // A short window stands in for Discord's ten minutes: two renames per window, one of them kept for the final state.
  await open(undefined,{renameWindowMs:700});
  const {as,thread}=await spawn('데이터 정리');
  agent.emit('session.titled',{title:'정리 계획'},as);
  await until(()=>thread.name==='⚡ 하위 에이전트 · 정리 계획','first title rename');
  // The live message's child line follows at once; the thread waits for a free slot instead of spending the final one.
  agent.emit('session.titled',{title:'중복 행 제거'},as);
  await new Promise(resolve=>setTimeout(resolve,250));
  expect(discord.renames).toHaveLength(1);
  await until(()=>thread.name==='⚡ 하위 에이전트 · 중복 행 제거','deferred rename once a slot is free');
  // A third title is deferred again; the end overtakes it and carries the newest title.
  agent.emit('session.titled',{title:'CSV 내보내기'},as);
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.emit('session.titled',{title:'CSV 정리 완료',final:true},as);
  agent.end('succeeded','끝');
  await until(()=>thread.name==='✅ 완료 · CSV 정리 완료','final rename');
  await new Promise(resolve=>setTimeout(resolve,900));
  expect(discord.renames.map(item=>[item.name,item.status])).toEqual([['⚡ 하위 에이전트 · 정리 계획',200],['⚡ 하위 에이전트 · 중복 행 제거',200],['✅ 완료 · CSV 정리 완료',200]]);
  expect(problems).toEqual([]);
 });

 it('keeps the last rename slot for the end state when titles come quickly (Discord\'s ten-minute window)',async()=>{
  await open();
  const {as,thread}=await spawn('데이터 정리');
  agent.emit('session.titled',{title:'정리 계획'},as);
  await until(()=>thread.name==='⚡ 하위 에이전트 · 정리 계획','first title rename');
  agent.emit('session.titled',{title:'중복 행 제거'},as);
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(discord.renames).toHaveLength(1);
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.emit('session.titled',{title:'중복 행 제거 완료',final:true},as);
  agent.end('succeeded','끝');
  await until(()=>thread.name==='✅ 완료 · 중복 행 제거 완료','final rename with the reserved slot');
  expect(discord.renames).toHaveLength(2);
  expect(problems).toEqual([]);
 });

 it('reads the task of a long spawn whose recorded input was cut short',async()=>{
  await open();
  discord.message('<@'+BOT+'> 해줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>agent.listener!==undefined,'watch');
  agent.emit('run.started',{model:'m'});
  const task='Working directory: /tmp/x\n\nGOAL (owner): 쓰레드 이름 고치기\n\n'+'자세한 설명 '.repeat(800);
  agent.emit('tool.start',{toolCallId:'s1',name:'spawn_agent',input:{role:'coding',truncated:JSON.stringify({role:'coding',task}).slice(0,4000)}});
  agent.emit('run.started',{model:'m'},{runId:randomUUID(),parentRunId:agent.runId,role:'coding'});
  await until(()=>discord.threads.length===1,'thread');
  expect(discord.threads[0]!.created).toBe('⚡ 하위 에이전트 · 쓰레드 이름 고치기');
  agent.end('succeeded','끝');
 });

 it('shows the child\'s effort, turns and tokens in the parent\'s child line and its own thread (the main run\'s 🧠 line)',async()=>{
  await open(20);
  const {as,thread}=await spawn('조사');
  agent.emit('run.started',{model:'claude-opus-5-5',modelName:'Claude Opus 5.5',effort:'high'},as);
  agent.emit('run.usage',{turns:7,totalTokens:3_800_000,contextTokens:10,contextWindow:100},as);
  // The parent's view is redrawn on its own cadence (its next event or the tick); no extra edit is made for the child's usage.
  agent.emit('tool.start',{toolCallId:'s2',name:'wait_agent',input:{}});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('Claude Opus 5.5 · ⚡ 진행 중\n-# effort high · 턴 7 · 토큰 3.8M · 컨텍스트 10/100 (10%)')),'child line with the figures');
  await until(()=>discord.in(thread.id).some(message=>message.content.includes('🧠 Claude Opus 5.5 · effort high · 턴 7 · 토큰 3.8M · 컨텍스트 10/100 (10%)')),'🧠 line in the thread');
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.end('succeeded','끝');
 });

 it('reports a refused rename once and still answers',async()=>{
  await open(20);
  const {as,thread}=await spawn('정리');
  // The thread is gone (deleted by someone): every rename gets 404.
  discord.threads.splice(0);
  agent.emit('session.titled',{title:'파일 정리'},as);
  await until(()=>discord.renames.length===1,'title rename tried');
  agent.emit('run.finished',{state:'succeeded'},as);
  agent.end('succeeded','완료 답변');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='완료 답변'),'answer');
  await until(()=>discord.renames.length===2,'both renames tried');
  expect(discord.renames.every(item=>item.id===thread.id&&item.status===404)).toBe(true);
  await until(()=>problems.length>0,'report');
  await new Promise(resolve=>setTimeout(resolve,100));
  expect(problems.filter(problem=>problem.includes('쓰레드 이름'))).toHaveLength(1);
 });
});

describe('Discord live rendering',()=>{
 it('names threads by state and title within Discord\'s limit, and child lines by title',()=>{
  expect(threadName('running','로그인 버그 수정')).toBe('⚡ 하위 에이전트 · 로그인 버그 수정');
  expect(threadName('succeeded','로그인 버그 수정')).toBe('✅ 완료 · 로그인 버그 수정');
  expect(threadName('failed','x')).toBe('❌ 실패 · x');
  expect(threadName('cancelled','x')).toBe('🚫 취소 · x');
  expect(threadName('interrupted','x')).toBe('⚠️ 중단 · x');
  expect(threadName('running','가'.repeat(300)).length).toBeLessThanOrEqual(100);
  const fold=new RunFold(randomUUID(),'task');fold.state='succeeded';
  expect(childLine({fold,index:1,threadId:'123456',title:'항공권 조사'})).toBe('🧵 <#123456> · ✅ 완료');
  expect(childLine({fold,index:2,threadId:null})).toBe('🧵 #2 하위 에이전트 · ✅ 완료');
  expect(childLine({fold,index:3,threadId:null,title:'항공권 조사'})).toBe('🧵 #3 항공권 조사 · ✅ 완료');
  expect(childLine({fold,index:4,threadId:null,title:'하위 에이전트'})).toBe('🧵 #4 하위 에이전트 · ✅ 완료');
  // No repeated role or status: the thread's name already says them.
  expect(childLine({fold,index:5,threadId:'9',title:'Web research'}).match(/하위 에이전트|Web research/g)).toBeNull();
  expect(threadName('running','')).toBe('⚡ 하위 에이전트');
  expect(threadName('running','하위 에이전트')).toBe('⚡ 하위 에이전트');
  expect(threadName('succeeded','')).toBe('✅ 완료');
 });

 it('draws todo items as round marks and keeps a live view under the limit',()=>{
  expect(renderTodos([{content:'a',status:'pending'},{content:'b',status:'in_progress'},{content:'c',status:'completed'}],'running')).toBe('**📋 할 일** 1/3 · ✅ 1 · 🔥 1 · ⏳ 1\n⏳ a\n🔥 **b**\n✅ ~~c~~');
  expect(renderTodos([{content:'a',status:'pending'},{content:'c',status:'completed'}],'failed')).toBe('**📋 할 일** 1/2 · ✅ 1 · ❌ 1\n❌ a\n✅ ~~c~~');
  expect(renderTodos([{content:'a',status:'pending'},{content:'c',status:'completed'}],'interrupted')).toBe('**📋 할 일** 1/2 · ✅ 1 · ❄️ 1\n❄️ a\n✅ ~~c~~');
  const fold=new RunFold(randomUUID(),'main');
  fold.state='running';fold.todos=Array.from({length:20},(_,index)=>({content:'항목 '.repeat(30)+index,status:'pending' as const}));
  fold.pending='😀'.repeat(5000);
  const view=renderLive(fold);
  expect(view.length).toBeLessThanOrEqual(2000);
  expect(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(view.split('\n\n')[1]!)).toBe(false);
  expect(tail('```js\ncode',100)).toBe('```js\ncode\n```');
 });

 it('shows tools that run at the same time together and drops each as its own result arrives',()=>{
  const runId=randomUUID(),fold=new RunFold(runId,'main');
  let seq=0;
  const event=(type:string,payload:Record<string,unknown>)=>({seq:++seq,sessionId:SESSION,runId,parentRunId:null,role:'main',type,payload,createdAt:new Date().toISOString()}) as unknown as NativeEvent;
  fold.apply(event('run.started',{}));
  fold.apply(event('tool.start',{toolCallId:'a',name:'exec',input:{command:'sleep 1'}}));
  fold.apply(event('tool.start',{toolCallId:'b',name:'read_file',input:{path:'README.md'}}));
  expect(fold.tool).toMatch(/^⚡ 동시에 2개 실행 · 💻 명령 실행, 📖 파일 읽기$/);
  fold.apply(event('tool.result',{toolCallId:'a',name:'exec',isError:false}));
  expect(fold.tool).toContain('README.md');
  fold.apply(event('tool.result',{toolCallId:'b',name:'read_file',isError:false}));
  expect(fold.tool).toBeNull();
 });
});

// No real REST in this test: even an adapter that never honors abort cannot hold the lane.
it.each(['Discord','Slack/Telegram'] as const)('%s runs final work ahead of queued progress after its current task times out',async platform=>{
 const signal=new AbortController().signal;
 const lane=platform==='Discord'?new Lane(0,signal,undefined,40):new ChatLane(0,signal,undefined,40);
 const order:string[]=[];
 const hung=lane.run(async()=>{order.push('started');return new Promise<string>(()=>{});});
 const rejected=expect(hung).rejects.toMatchObject({name:'TimeoutError'});
 const normal=lane.run(async()=>{order.push('progress');});
 const final=lane.run(async()=>{order.push('final');},'final');
 await Promise.all([rejected,normal,final]);
 await lane.idle();
 expect(lane.busy).toBe(false);
 expect(order).toEqual(['started','final','progress']);
});
