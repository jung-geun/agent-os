import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {InterimReplies,interimBatch,isInterimReply} from '../../apps/control/src/discord-live.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

/** A long status report in Markdown: a heading, a table, a code block and a list, longer than one Discord message. */
const report=['## 진행 상황 보고','','| 항목 | 상태 |','|---|---|','| 빌드 | 통과 |','| 테스트 | 진행 중 |','','```ts',...Array.from({length:30},(_,index)=>`const step${index}=await run('단계 ${index}'); // 확인 완료`),'```','',...Array.from({length:40},(_,index)=>`- ${index+1}번째 항목을 확인했고 다음 단계로 넘어갑니다.`),'','남은 일은 하위 작업 결과를 모으는 것입니다.'].join('\n');
const narration='Checking the children.';
const fences=(text:string)=>(text.match(/^[ \t]{0,3}```/gm)??[]).length;

describe('intermediate replies (picking them out of the events)',()=>{
 const event=(type:string,payload:Record<string,unknown>={})=>({type,payload} as unknown as NativeEvent);
 it('a text followed by more work is a reply when it answers a steered message or is substantial; the last text is the final answer',()=>{
  const replies=new InterimReplies(key=>typeof key==='string'&&key.startsWith('discord:')?key.slice(8):null);
  expect(replies.feed(event('tool.start'))).toBeNull();
  // Steered while a tool runs: the next text answers it, however short.
  replies.feed(event('run.steered',{key:'discord:111'}));
  expect(replies.feed(event('message.final',{text:'네, 지금 3단계입니다.'}))).toBeNull();
  expect(replies.feed(event('tool.start'))).toEqual({text:'네, 지금 3단계입니다.',steers:['111']});
  // Short narration is no reply; a long text is.
  replies.feed(event('message.final',{text:narration}));
  expect(replies.feed(event('tool.start'))).toBeNull();
  replies.feed(event('message.final',{text:report}));
  expect(replies.feed(event('message.delta',{text:'다음'}))).toEqual({text:report,steers:[]});
  // Steered while a turn is being written: that turn did not read it, the one after does.
  replies.feed(event('run.steered',{key:'web-1'}));
  replies.feed(event('message.final',{text:'이번 턴'}));
  expect(replies.feed(event('tool.start'))).toBeNull();
  replies.feed(event('message.final',{text:'다음 턴'}));
  expect(replies.feed(event('tool.start'))).toEqual({text:'다음 턴',steers:[null]});
  // The text the run ends on is its final answer, never an intermediate reply.
  replies.feed(event('message.final',{text:report}));
  expect(replies.feed(event('run.finished',{state:'succeeded'}))).toBeNull();
  expect(isInterimReply(narration)).toBe(false);
  expect(isInterimReply('정리:\n- 빌드 통과\n- 테스트 진행 중')).toBe(true);
  expect(isInterimReply('가'.repeat(200))).toBe(true);
 });
});

/**
 * The real native agent (scripted model) behind the real Discord service and a fake Discord: what the agent says mid-run reaches
 * Discord as its own messages before the run ends, as the web shows it.
 */
describe('Discord intermediate replies from the real agent',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService,problems:string[];
 beforeEach(async()=>{
  interimBatch.ms=0;
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-interim-'));store=new PrivateStore(directory);await store.initialize();problems=[];
 },60000);
 afterEach(async()=>{interimBatch.ms=2000;await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const start=async(model:ReturnType<typeof scriptedModel>)=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,reactionGapMs:5,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const occurrences=(text:string)=>[...discord.messages.values()].filter(message=>message.content.includes(text)).length;
 const steered=async()=>{for(let attempt=0;attempt<300;attempt++){const session=(await agent.listSessions()).items.find(item=>item.channel==='discord');if(session&&(await agent.detail(session.id)).events.some(event=>event.type==='run.steered'))return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('not steered');};

 it('posts steered progress in silent chunks and saves the reply for the final answer',async()=>{
  let release!:()=>void,finish!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),last=new Promise<void>(resolve=>{finish=resolve;});
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {hold:gate,tools:[{name:'exec',args:{command:'echo working'}}]};
   // The turn after the steered message: the long status answer, and the work goes on.
   if(call===1)return {text:report,tools:[{name:'exec',args:{command:'echo more'}}]};
   if(call===2)return {text:narration,tools:[{name:'exec',args:{command:'echo children'}}]};
   // Held so the test sees Discord while the run still works.
   if(call===3)return {hold:last,tools:[{name:'exec',args:{command:'echo last'}}]};
   return {text:'최종 보고: '+userTexts(request).join(' | ')};
  });
  await start(model);
  const first=discord.message('긴 작업 해줘');
  await until(()=>model.requests.length>0,'first request');
  const steer=discord.message('어디까지 되었지?');
  await steered();
  release();
  // Before the run ends, the steered update is in Discord, whole and chunked, but not as a reply.
  await until(()=>model.requests.length>=4,'run goes on');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('남은 일은 하위 작업')),'intermediate reply');
  const during=discord.in(CHANNEL);
  const start1=during.findIndex(message=>message.content.startsWith('## 진행 상황 보고'));
  expect(start1).toBeGreaterThanOrEqual(0);
  expect(during[start1]!.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  expect(during[start1]!.body).not.toHaveProperty('message_reference');
  const end=during.findIndex(message=>message.content.includes('남은 일은 하위 작업'));
  const chunks=during.slice(start1,end+1);
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  for(const chunk of chunks){
   expect(chunk.content.length).toBeLessThanOrEqual(2000);expect(fences(chunk.content)%2).toBe(0);
   expect(chunk.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
   expect(chunk.body).not.toHaveProperty('message_reference');
  }
  const shown=chunks.map(chunk=>chunk.content).join('\n');
  // The table is a card (an interim reply has no images), the code block is never split, and every list item arrived.
  expect(shown).toMatch(/\*\*빌드\*\*\n- .+: 통과/);expect(shown).not.toContain('│');
  expect(shown).not.toContain('|---|');
  expect(chunks.filter(chunk=>chunk.content.includes('const step0=')).every(chunk=>chunk.content.includes('const step29='))).toBe(true);
  expect(shown).toContain('- 40번째 항목');
  // The steered message got ✅ for its answer while the run is still working (its first message shows ⚡).
  await until(()=>discord.reactionsOn.get(steer)?.has('✅')===true,'steer answered');
  expect([...discord.reactionsOn.get(first)??[]]).toEqual(['⚡']);
  // The short narration before the tools is a message of its own too (agent.interimMessages), and the live status moved below it.
  await until(()=>discord.in(CHANNEL).some(message=>message.content.trim()===narration),'narration message');
  await until(()=>discord.in(CHANNEL).at(-1)!.content.includes('도구')||discord.in(CHANNEL).at(-1)!.content.includes('🔧'),'live view below');
  const order=discord.in(CHANNEL);
  expect(order.findIndex(message=>message.content.includes('남은 일은 하위 작업'))).toBeLessThan(order.findIndex(message=>message.content.trim()===narration));
  expect(order.filter(message=>message.content.trim()===narration)).toHaveLength(1);
  finish();
  await until(()=>discord.in(CHANNEL).some(message=>message.content.startsWith('최종 보고:')),'final answer');
  await agent.whenIdle();
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('답변은 아래 ↓')),'final status');
  // The interim report and the final answer each appear once.
  expect(occurrences('## 진행 상황 보고')).toBe(1);
  expect(occurrences('최종 보고:')).toBe(1);
  const all=discord.in(CHANNEL);
  const answer=all.find(message=>message.content.startsWith('최종 보고:'))!;
  expect(answer.body).toMatchObject({message_reference:{message_id:steer}});
  expect(all.indexOf(answer)).toBeGreaterThan(all.findIndex(message=>message.content.includes('남은 일은 하위 작업')));
  await until(()=>discord.reactionsOn.get(first)?.has('✅')===true&&discord.reactionsOn.get(steer)?.has('✅')===true,'final reactions');
  expect(problems).toEqual([]);
 },60_000);

 it('delivers exactly one final reply even when the text already went out as a silent interim post',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((_request,call):Turn=>call===0?{hold:gate,tools:[{name:'exec',args:{command:'echo working'}}]}:call===1?{text:report,tools:[{name:'exec',args:{command:'echo more'}}]}:{});
  await start(model);
  discord.message('작업해줘');
  await until(()=>model.requests.length>0,'first request');
  const steer=discord.message('상태 알려줘');
  await steered();
  release();
  await agent.whenIdle();
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('답변은 아래 ↓')),'final status');
  const all=discord.in(CHANNEL),replies=all.filter(message=>message.body.message_reference);
  expect(replies).toHaveLength(1);
  const [interim,final]=all.filter(message=>message.content.startsWith('## 진행 상황 보고'));
  expect(occurrences('## 진행 상황 보고')).toBe(2);
  expect(interim!.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});
  expect(interim!.body).not.toHaveProperty('message_reference');
  expect(final).toEqual(replies[0]);
  expect(final!.body).toMatchObject({allowed_mentions:{parse:[]},message_reference:{message_id:steer,fail_if_not_exists:false}});
  expect(final!.body.flags).toBeUndefined();
  const endings=all.filter(message=>message.content.includes('남은 일은 하위 작업'));
  expect(endings).toHaveLength(2);
  for(const chunk of endings){expect(chunk.body.flags).toBe(4096);expect(chunk.body.message_reference).toBeUndefined();}
  expect(problems).toEqual([]);
 },60_000);

 /** The small model's titles. */
 const titles=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0]):Turn=>({text:systemPromptOf(request).includes('has finished')?'조사 결과 정리':systemPromptOf(request).includes('sub-agent')?'조사 계획':'자동 제목'});

 it('in a server channel: a child\'s intermediate reply goes in its thread, never in the channel',async()=>{
  // The child answers only once its live message is in the thread, so the reply really has one above it to delete.
  const liveInThread=()=>until(()=>discord.threads.length===1&&discord.in(discord.threads[0]!.id).length>=2,'live message of the child');
  const model=scriptedModel(request=>{
   const lastText=userTexts(request).at(-1)??'',results=toolResults(request);
   if(lastText.includes('조사 작업'))return results.length?{text:'자식 결과입니다'}:{hold:liveInThread(),text:'자식 중간 보고\n'+report,tools:[{name:'exec',args:{command:'echo child'}}]};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'조사 작업'}}]};
   const runId=/Started \w+ agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1];
   if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:runId??''}}]};
   return {text:'최종 보고입니다'};
  },[nativeSpec],titles);
  await start(model);
  discord.message('<@'+BOT+'> 조사해서 보고해줘',{guild_id:GUILD,mentions:[{id:BOT}]});
  // The live view also shows '💬 최종 보고입니다' while the run works: wait for the answer as its own message and the final status.
  await until(()=>discord.in(CHANNEL).some(message=>message.content.startsWith('최종 보고입니다')),'final reply');
  await agent.whenIdle();
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('답변은 아래 ↓')),'final status',1000);
  expect(discord.threads).toHaveLength(1);
  const thread=discord.threads[0]!;
  // The child's result is posted once the run has ended (in its live message, which continued below its intermediate reply).
  await until(()=>discord.in(thread.id).at(-1)?.content.startsWith('-# ✅ 완료')===true&&discord.in(thread.id).at(-1)!.content.includes('자식 결과입니다'),'child result below its intermediate reply',1000);
  expect(occurrences('최종 보고입니다')).toBe(1);
  expect(discord.in(thread.id).some(message=>message.content.startsWith('자식 중간 보고'))).toBe(true);
  expect(discord.in(CHANNEL).some(message=>message.content.includes('자식 중간 보고'))).toBe(false);
  expect([...discord.messages.values()].filter(message=>message.content.startsWith('자식 중간 보고'))).toHaveLength(1);
  // The thread reads: the task, the intermediate reply (chunked), then the child's live message with its result.
  const inThread=discord.in(thread.id);
  expect(inThread[0]!.content).toContain('조사 작업');
  expect(inThread[1]!.content.startsWith('자식 중간 보고')).toBe(true);
  // Its live message that sat above the reply was deleted; the result is in the one that continued below.
  expect(discord.deleted.some(item=>item.channel===thread.id)).toBe(true);
  for(const message of inThread){expect(message.content.length).toBeLessThanOrEqual(2000);expect(fences(message.content)%2).toBe(0);}
  expect(problems).toEqual([]);
 },60_000);
});
