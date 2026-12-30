import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn,nativeLightSpec} from './native-model.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

/**
 * The real native agent (scripted model, real tools and database) behind the real Discord service, which talks to a fake Discord.
 * What the owner sees in Discord is compared with what the agent recorded, which is what the web shows: nothing missing, nothing twice,
 * and the same final result.
 */
describe('Discord live replies from the real agent',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService,problems:string[];
 beforeEach(async()=>{
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-e2e-'));store=new PrivateStore(directory);await store.initialize();problems=[];
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const start=async(model:ReturnType<typeof scriptedModel>)=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const occurrences=(text:string)=>[...discord.messages.values()].filter(message=>message.content.includes(text)).length;
 /** The live message has become its short status: the answer is already posted below it. */
 const answered=()=>until(()=>discord.in(CHANNEL).some(message=>message.content.includes('답변은 아래 ↓')||message.content.includes('실패 · 할 일')),'answer posted');
 const sessionOf=async()=>(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
 /** What the web would hold after replaying the recorded events, as its own reducer folds them. */
 const webView=async(sessionId:string)=>{
  const detail=await agent.detail(sessionId);
  let history:ConsoleHistory|null=consoleHistoryReducer(null,{type:'snapshot',detail:{...detail,events:[]}});
  for(const event of detail.events){
   // The web draws no safety journal entries and drops them (a member's exec is refused, and journaled, where no sandbox isolates it).
   if(event.type.startsWith('safety.'))continue;
   history=consoleHistoryReducer(history,{type:'event',event:ConsoleEvent.parse(event)});
  }
  return {detail,roots:buildRunTree(history!)};
 };
 const todos=(statuses:string[])=>({name:'todo_write',args:{todos:statuses.map((status,index)=>({content:'할 일 '+(index+1),status}))}});
 /** Main agent: write a todo list, start a child, wait for it, answer. The child answers its task at once. */
 const withChild=(role:'task'|'coding'):((request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>Turn)=>request=>{
  if(systemPromptOf(request).startsWith('You are a '+role+' agent'))return {text:'자식 결과입니다'};
  const results=toolResults(request);
  if(!results.length)return {tools:[todos(['in_progress','pending']),{name:'spawn_agent',args:{role,task:'조사 작업'}}]};
  const runId=/agent ([0-9a-f-]{36})/.exec(results.at(-1)!.text)?.[1]??/Started \w+ agent ([0-9a-f-]{36})/.exec(results.at(-1)!.text)?.[1];
  if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:runId??''}}]};
  if(results.length===2)return {tools:[todos(['completed']),{name:'todo_write',args:{todos:[{content:'할 일 2',status:'completed'}]}}]};
  return {text:'최종 보고입니다'};
 };

 it('tarsus-quiet: a monitor wake makes no Discord post; a failed wake is visible',async()=>{
  const quietGate=Promise.withResolvers<void>();
  const model=scriptedModel((_request,call)=>call===0?{text:'person answer'}:call===1?{text:' NO_REPLY ',afterText:quietGate.promise}:{fail:{code:'x',message:'provider down'}});
  await start(model);
  await service.start(); // subscribe to wakes from outside Discord, as Control does
  discord.message('person fixture');
  await until(()=>occurrences('person answer')>=1,'person answer');await agent.whenIdle();
  const session=await sessionOf();
  // The answer shows before the run is recorded as finished; a notice sent in between would go into that run.
  await until(async()=>(await agent.detail(session.id)).runs.every(run=>run.state==='succeeded'),'person run finished');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('✅ 완료')),'person status finished');
  const before=discord.in(CHANNEL).length;
  const wake=(text:string)=>agent.notifyConversation(session.id,'[AgentOS] '+text,{key:crypto.randomUUID(),wake:true,requester:{kind:'discord',manager:true,userId:OWNER},why:{kind:'monitor'}});
  expect(await wake('quiet fixture')).toBe('queued');
  try{
   await until(()=>model.requests.length>=2,'quiet request started');
   await new Promise(resolve=>setTimeout(resolve,450));
   expect(discord.in(CHANNEL)).toHaveLength(before);
  }finally{quietGate.resolve();}
  await until(async()=> (await agent.detail(session.id)).runs.some(run=>run.wake?.kind==='monitor'&&run.finalText===''),'quiet completion recorded');
  expect(await wake('failure fixture')).toBe('queued');
  const failed=(await agent.detail(session.id)).runs.find(run=>run.prompt.includes('failure fixture'))!;
  expect(await agent.completion(failed.id,AbortSignal.timeout(5_000))).toMatchObject({state:'failed'});
  await expect.poll(()=>discord.in(CHANNEL).slice(before).map(item=>item.content),{timeout:6_000}).toEqual(expect.arrayContaining([expect.stringContaining('에이전트 실행 실패')]));
  const posts=discord.in(CHANNEL).slice(before).map(item=>item.content);
  expect(posts.filter(text=>text.includes('이벤트가 도착해 다시 시작했습니다'))).toHaveLength(1);
  expect(posts.join(' ')).not.toMatch(/NO_REPLY|답변을 남기지 않았습니다/);
 },15_000);

 it('in a DM: one live message for the agent and one for each child, each finishing with its own result and the web record agrees',async()=>{
  await start(scriptedModel(withChild('task')));
  discord.message('조사해서 보고해줘');
  // The agent's message finishes first; the children's results follow it.
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='최종 보고입니다')&&occurrences('자식 결과입니다')===1,'final replies');
  await agent.whenIdle();await answered();
  // The child's message is finished after the answer: its text may already show while it still says 진행 중.
  await until(()=>[...discord.messages.values()].some(message=>message.content.includes('자식 결과입니다')&&message.content.includes('✅ 완료')),'finished child result');
  const messages=discord.in(CHANNEL);
  // The agent's live message (cut to a status), the child's start notice and live message, and the answer as a new reply: four in all, no threads in a DM.
  expect(discord.threads).toHaveLength(0);
  expect(messages).toHaveLength(4);
  const main=messages.find(message=>message.content.includes('최종 보고입니다'))!,child=messages.find(message=>message.content.includes('자식 결과입니다'))!;
  expect(main.content).toBe('최종 보고입니다');
  expect(main.body.message_reference).toMatchObject({fail_if_not_exists:false});
  for(const message of messages.filter(message=>message!==main)){
   expect(message.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
   expect(message.body).not.toHaveProperty('message_reference');
  }
  const live=messages[0]!;
  expect(live.content).toContain('✅ 완료 · 할 일 2/2 · 답변은 아래 ↓');
  expect(main.content).not.toContain('자식 결과입니다');
  expect(child.content).toContain('✅ 완료');
  expect(messages.some(message=>message.content.includes('시작'))).toBe(true);
  // Each result appears once.
  expect(occurrences('최종 보고입니다')).toBe(1);expect(occurrences('자식 결과입니다')).toBe(1);
  // The same final result is what the agent recorded and what the web folds from those records.
  const {detail,roots}=await webView((await sessionOf()).id);
  const run=detail.runs.find(item=>item.role==='main')!;
  expect(run.finalText).toBe('최종 보고입니다');
  expect(roots[0]!.run.finalText).toBe('최종 보고입니다');
  expect(roots[0]!.children).toHaveLength(1);
  expect(roots[0]!.children[0]!.run.finalText).toBe('자식 결과입니다');
  // Recorded steps are strictly ordered and none repeats.
  const seqs=detail.events.map(event=>event.seq);
  expect(seqs).toEqual([...new Set(seqs)].sort((a,b)=>a-b));
  expect(problems).toEqual([]);
 },60_000);

 /** The small model's titles: one for the task as a child starts, one from its answer when it finished, one for the conversation. */
 const titles=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0]):Turn=>({text:systemPromptOf(request).includes('has finished')?'조사 결과 정리':systemPromptOf(request).includes('sub-agent')?'조사 계획':'자동 제목'});

 it('in a server channel: a thread per child with its work, progress and result, linked from the agent\'s message',async()=>{
  await start(scriptedModel(withChild('coding'),[nativeSpec,nativeLightSpec],titles));
  discord.message('<@'+BOT+'> 조사해서 보고해줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>occurrences('최종 보고입니다')===1&&occurrences('자식 결과입니다')===1,'final replies');
  await agent.whenIdle();await answered();
  // The child's message is finished after the answer: its text may already show while it still says 진행 중.
  await until(()=>[...discord.messages.values()].some(message=>message.content.includes('자식 결과입니다')&&message.content.includes('✅ 완료')),'finished child result');
  expect(discord.threads).toHaveLength(1);
  const thread=discord.threads[0]!;
  expect(thread.parent).toBe(CHANNEL);
  // Opened with the heuristic title of the task (or the model's, when that came first), finished with the title written from its answer.
  expect(thread.created).toMatch(/^⚡ 하위 에이전트 · (조사 작업|조사 계획)$/);
  await until(()=>thread.name==='✅ 완료 · 조사 결과 정리','final thread name');
  expect(discord.renames.filter(item=>item.id===thread.id).length).toBeLessThanOrEqual(2);
  // The sub-session carries the same title, so the web list shows it too.
  const sub=(await agent.listSessions()).items.find(item=>item.parentSessionId!==null)!;
  expect(sub.title).toBe('조사 결과 정리');
  // The channel holds the agent's one message; the thread holds the child's task, then its result in the same live message.
  expect(discord.in(CHANNEL)).toHaveLength(2);
  const inThread=discord.in(thread.id);
  expect(inThread).toHaveLength(2);
  expect(inThread[0]!.content).toContain('조사 작업');
  expect(inThread[1]!.content).toContain('자식 결과입니다');
  expect(inThread[1]!.content).toContain('✅ 완료');
  // A finished child leaves the parent's message (its thread stays in the channel).
  await until(()=>discord.in(CHANNEL)[0]!.content.includes('답변은 아래'),'short status');
  expect(discord.in(CHANNEL)[0]!.content).not.toContain('<#'+thread.id+'>');
  expect(discord.in(CHANNEL)[0]!.content).not.toContain('조사 결과 정리');
  expect(discord.in(CHANNEL)[0]!.content).not.toContain('코딩 에이전트');
  expect(discord.in(CHANNEL)[1]!.content).toBe('최종 보고입니다');
  expect(occurrences('최종 보고입니다')).toBe(1);
  // What keeps a thread's state after its view is gone (discord-child-threads.ts), read from the real records.
  const status=await agent.childStatus({sessionId:sub.id});
  expect(status).toMatchObject({state:'succeeded',finalText:'자식 결과입니다',title:'조사 결과 정리'});
  expect(await agent.findChild({task:'조사 작업',at:Date.now()})).toEqual({sessionId:sub.id,working:false});
  expect(await agent.findChild({task:'조사 작업',at:Date.now()-86_400_000})).toEqual({sessionId:null,working:false});
  await expect.poll(async()=>JSON.parse(await store.get('native-discord-child-threads.json')??'{}').entries,{timeout:5_000}).toMatchObject([{channel:thread.id,thread:true,sessionId:sub.id,runId:status!.runId,shown:status!.runId}]);
  expect(problems).toEqual([]);
 },60_000);

 it('a message sent while the agent works joins that run: acknowledged once, no second live view, no repeated result',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request,call)=>call===0?{hold:gate,tools:[{name:'exec',args:{command:'echo working'}}]}:{text:'답: '+userTexts(request).join(' | ')});
  await start(model);
  const first=discord.message('첫 지시');
  await until(()=>model.requests.length>0,'first request');
  const steered=discord.message('중간 지시');
  let joined=false;
  for(let attempt=0;attempt<200&&!joined;attempt++){joined=(await webView((await sessionOf()).id)).detail.events.some(event=>event.type==='run.steered');if(!joined)await new Promise(resolve=>setTimeout(resolve,20));}
  expect(joined).toBe(true);
  release();
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('답: 첫 지시 | 중간 지시')),'final reply');
  await agent.whenIdle();await answered();
  await until(()=>discord.in(CHANNEL)[0]!.content.includes('아래에서 이어집니다'),'first live message points down');
  const contents=discord.in(CHANNEL).map(message=>message.content);
  // The steered message is acknowledged by its 👀 reaction (no text reply). The live status moved under it: the first live message
  // became a one-line pointer, a new silent live message is posted, and the answer is posted once, at the bottom.
  expect(contents).toHaveLength(3);
  expect(occurrences('답: 첫 지시 | 중간 지시')).toBe(1);
  const all=discord.in(CHANNEL);
  expect(all[0]!.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  expect(all[0]!.body).not.toHaveProperty('message_reference');
  // It says what the message does now: nothing was running as it arrived (the model request was held), so it goes into the next step.
  expect(all[0]!.content).toContain('↪ 새 메시지를 받았습니다 · 다음 단계에서 바로 반영합니다 · 진행 상황은 아래에서 이어집니다');
  expect(all[1]!.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  expect(all[1]!.body).not.toHaveProperty('message_reference');
  expect(all[1]!.content).toContain('답변은 아래 ↓');
  expect(all[2]!.content).toBe('답: 첫 지시 | 중간 지시');
  expect(all[2]!.body).toMatchObject({message_reference:{message_id:steered,fail_if_not_exists:false}});
  const {detail}=await webView((await sessionOf()).id);
  expect(detail.runs.filter(run=>run.role==='main')).toHaveLength(1);
  expect(detail.events.filter(event=>event.type==='run.steered').map(event=>event.payload.text)).toEqual(['중간 지시']);
  expect(problems).toEqual([]);
 },60_000);

 it('a message that joins a run started elsewhere (the web) makes Discord follow it, so its answer arrives here',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request,call)=>call===0?{hold:gate,tools:[{name:'exec',args:{command:'echo working'}}]}:{text:'답: '+userTexts(request).join(' | ')});
  await start(model);
  // The conversation of this channel already works on a run no Discord message started.
  await agent.submitExternal({channel:'discord',externalRef:CHANNEL,title:'웹에서 시작',message:'웹 지시',idempotencyKey:'web-start'});
  await until(()=>model.requests.length>0,'first request');
  discord.message('디스코드 지시');
  await until(()=>discord.in(CHANNEL).length>0,'live view');
  release();
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('답: 웹 지시 | 디스코드 지시')),'final reply');
  await agent.whenIdle();await answered();
  expect(occurrences('답: 웹 지시 | 디스코드 지시')).toBe(1);
  expect(discord.in(CHANNEL).some(message=>message.content.includes('✅ 입력이 전달되었습니다.'))).toBe(false);
  expect(problems).toEqual([]);
 },60_000);

 it('in a server channel: a child that fails gets a thread named as failed, and the answer still arrives',async()=>{
  const model=scriptedModel(request=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('깨지는 작업'))return {fail:{message:'child provider down',code:'x'}};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'Working directory: /tmp/somewhere\n\n깨지는 작업'}}]};
   const runId=/Started \w+ agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1];
   if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:runId??''}}]};
   return {text:'자식이 실패했습니다'};
  },[nativeSpec,nativeLightSpec],titles);
  await start(model);
  discord.message('<@'+BOT+'> 시켜봐',{guild_id:GUILD,mentions:[{id:BOT}]});
  await until(()=>occurrences('자식이 실패했습니다')===1,'final reply');
  await agent.whenIdle();await answered();
  const thread=discord.threads[0]!;
  expect(thread.created).toMatch(/^⚡ 하위 에이전트 · (깨지는 작업|조사 계획)$/);
  // No answer to title from, so the title it had is kept and the state goes in front of it.
  await until(()=>thread.name==='❌ 실패 · 조사 계획','failed thread name');
  expect(problems).toEqual([]);
 },60_000);

 it('a run that fails shows its failure in Discord and marks the open items as not finished, like the web',async()=>{
  const model=scriptedModel((request,call)=>call===0?{tools:[todos(['completed','in_progress','pending'])]}:{fail:{message:'provider down',code:'x'}});
  await start(model);
  discord.message('실패할 작업');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('에이전트 실행 실패')),'failure reply');
  await agent.whenIdle();await answered();
  await until(()=>discord.in(CHANNEL)[0]!.content.includes('실패 · 할 일 1/3'),'short failure status');
  expect(discord.in(CHANNEL)).toHaveLength(2);
  expect(discord.in(CHANNEL)[1]!.content).toContain('에이전트 실행 실패: provider down');
  const {roots}=await webView((await sessionOf()).id);
  expect(roots[0]!.run.state).toBe('failed');
  expect(problems).toEqual([]);
 },60_000);
 it('/model while the agent works: answered with "다음 턴부터", the live status names the waiting model, then the 🧠 line shows the new one',async()=>{
  let first!:()=>void,second!:()=>void;const gate1=new Promise<void>(resolve=>{first=resolve;}),gate2=new Promise<void>(resolve=>{second=resolve;});
  const other={...nativeSpec,id:'fixture-other',name:'Other Sol',contextWindow:100000};
  const served:string[]=[];
  const base=scriptedModel((request,call)=>call===0?{hold:gate1,tools:[{name:'exec',args:{command:'echo working'}}]}:toolResults(request).length<2?{hold:gate2,tools:[{name:'exec',args:{command:'echo more'}}]}:{text:'모두 끝'},[nativeSpec,other]);
  const model={...base,api:{...base.api,async *streamApproved(...args:Parameters<typeof base.api.streamApproved>){if(!systemPromptOf(args[2]).startsWith('You write the title'))served.push(args[1]);yield* base.api.streamApproved(...args);}}};
  await start(model);
  discord.message('오래 걸리는 작업');
  await until(()=>base.requests.length>0,'first request');
  discord.message('/model fixture-other');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('다음 턴부터 Other Sol(으)로 바뀝니다')),'pending reply');
  expect(occurrences('바꿀 수 없습니다')).toBe(0);
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('다음 턴: Other Sol')),'live status names the waiting model');
  first();
  await until(()=>served.length>=2,'second request');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('🧠 Other Sol')&&!message.content.includes('다음 턴:')),'🧠 line shows the new model');
  second();
  await until(()=>occurrences('모두 끝')>=1,'final reply');
  await agent.whenIdle();
  // Only the request that was streaming when /model came ran on the old model; every later one on the new.
  expect(served[0]).toBe('fixture-native');
  expect(served.length).toBeGreaterThanOrEqual(3);
  expect(served.slice(1).every(id=>id==='fixture-other')).toBe(true);
  expect(problems).toEqual([]);
 },60_000);
});
