import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService,checkpointAnswers,checkpointChoice,checkpointNote} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/**
 * A question a run of a Discord conversation asks (ask_user waits in the run) or ends on (a checkpoint) is shown in that channel with
 * its choices, wherever the run was started (the web, a resume, a slash command), once; a click answers in the same conversation, once.
 */
const pick={question:'어떤 방식으로 할까요?',kind:'single',allowOther:true,options:[{label:'빠르게'},{label:'꼼꼼하게',description:'테스트까지'}]};
const several={question:'무엇을 지울까요?',kind:'multi',allowOther:true,options:[{label:'옛 백업'},{label:'옛 이미지'},{label:'휴지통'}]};

describe('Discord question choices for runs started elsewhere',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService,service:DiscordChannelService,model:ReturnType<typeof scriptedModel>;
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-ask-follow-'));
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 /** "질문" asks `question`, "오래" works without end (a checkpoint), "[AgentOS] 이전 실행이" (a resume) asks too; anything else is echoed. */
 /** Held while a question asked without waiting (ask_user wait:false) is out, so its answer reaches the run still working. */
 let liveHold:Promise<void>=Promise.resolve();
 const start=async(question:Record<string,unknown>,turns?:number)=>{
  model=scriptedModel((request:ModelStreamRequest,call:number):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('에 답이 왔습니다'))return {text:'반영: '+last};
   if(last.startsWith('같이 진행')){
    const results=toolResults(request);
    if(!results.length)return {tools:[{name:'ask_user',args:{...question,wait:false}},{name:'list_dir',args:{path:'.'}}]};
    return results.length===2?{hold:liveHold,tools:[{name:'list_dir',args:{path:'./.'}}]}:{text:'답 없이 끝남'};
   }
   // Long work lists the workspace by ever different paths, so the repeated-call guard never steps in.
   if(userTexts(request).some(text=>text.startsWith('오래')))return {tools:[{name:'list_dir',args:{path:'.'+'/.'.repeat(call%4)}}]};
   // The question waits in the run: its answer comes back as the call's result, echoed as "받음: …".
   if((request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult'&&toolResults(request).at(-1)?.name==='ask_user')return {text:'받음: '+toolResults(request).at(-1)!.text};
   if(last.startsWith('질문해')||last.startsWith('[AgentOS] 이전 실행이'))return {tools:[{name:'ask_user',args:question}]};
   if(last.startsWith('실패'))return {fail:{message:'Provider returned an error',code:'provider_error'}};
   return {text:'받음: '+last};
  });
  if(turns)await f.store.set('native-agent-turns.json',JSON.stringify({turns,checkpoints:[]}));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:()=>{}});
  // As Control does: start() makes the channel follow resumed runs and the questions of its conversations.
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
  // The conversation belongs to the channel: it was started by a message there.
  discord.message('안녕');
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('받음: 안녕')),'first answer');
  // The answer is posted a moment before its run ends; a web message sent in between would join that run ("진행 중인 작업에 추가").
  // whenIdle waits only for background jobs, so wait for the run itself.
  let session:Awaited<ReturnType<typeof agent.listSessions>>['items'][number]|undefined;
  await until(async()=>{session=(await agent.listSessions()).items.find(item=>item.channel==='discord');return !!session&&session.lastState!=='running'&&session.lastState!=='queued';},'first run ended');
  await agent.whenIdle();
  return session!;
 };
 const title=(message:{body:Record<string,unknown>})=>(message.body.embeds as {title?:string}[]|undefined)?.[0]?.title??'';
 const forms=()=>[...discord.messages.entries()].filter(([,message])=>Array.isArray(message.body.components)&&(message.body.components as unknown[]).length>0&&title(message).startsWith('❓'));
 const formsFor=(text:string)=>forms().filter(([,message])=>title(message).includes(text));
 const componentsOf=(message:{body:Record<string,unknown>})=>(message.body.components as {components:{type:number;custom_id:string;label?:string;emoji?:{name:string};options?:{label:string;value:string}[]}[]}[]).flatMap(row=>row.components);
 const answers=(text:string)=>model.requests.filter(request=>userTexts(request).at(-1)===text).length;
 /** Requests in which the agent's ask_user call returned `text` (the answer taken in the run). */
 const taken=(text:string)=>model.requests.filter(request=>{const last=toolResults(request).at(-1);return (request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult'&&last?.name==='ask_user'&&last.text.includes(text);}).length;
 const settle=async()=>{await agent.whenIdle();await new Promise(resolve=>setTimeout(resolve,400));};

 it('a run started from the web in a Discord conversation posts its question form there once, and a click answers that run once',async()=>{
  const session=await start(pick);
  const run=await agent.submit(session.id,{message:'질문해줘 (웹에서)',idempotencyKey:'web-1'});
  await until(()=>formsFor(pick.question).length===1,'question form');
  const [id,message]=formsFor(pick.question)[0]!;
  // The channel shows the web message and follows its run (native-channel-mirror.ts), so the card comes below that run's answer
  // and needs no "ended on a question" notice.
  // The mirror line and the card are posted by different paths: the line may land a moment after the card appears. Its place in the
  // channel is what matters: above the card, so the card still reads below the web message that started the run.
  await until(()=>discord.in(CHANNEL).some(item=>item.content.startsWith('🌐 웹에서 소유자: 질문해줘 (웹에서)')),'mirror line');
  const ids=[...discord.messages.keys()],lineId=[...discord.messages.entries()].find(([,item])=>item.content.startsWith('🌐 웹에서 소유자: 질문해줘 (웹에서)'))![0];
  expect(ids.indexOf(lineId)).toBeLessThan(ids.indexOf(id));
  expect(discord.in(CHANNEL).some(item=>item.content.includes('이 대화의 작업(웹·자동화·이어서 진행 등)이 질문으로 끝났습니다'))).toBe(false);
  const buttons=componentsOf(message);
  expect(buttons.map(button=>button.label??button.emoji?.name)).toEqual(['1️⃣','2️⃣','직접 입력']);
  await settle();
  expect(formsFor(pick.question)).toHaveLength(1);
  discord.interact(3,id,{custom_id:buttons[1]!.custom_id,component_type:2});
  discord.interact(3,id,{custom_id:buttons[1]!.custom_id,component_type:2});
  const answer='질문: 어떤 방식으로 할까요?\n답변: 꼼꼼하게';
  await until(()=>discord.in(CHANNEL).some(item=>item.content.includes('받음: Question q-')),'answer reply');
  await settle();
  expect(taken(answer)).toBe(1);
  // The answer went into the web run that asked, which went on and finished: no run of its own.
  expect((await agent.completion(run.runId)).state).toBe('succeeded');
  const detail=await agent.detail(session.id);
  expect(detail.runs.some(item=>item.prompt===answer)).toBe(false);
  expect((await agent.listSessions()).items.filter(item=>item.channel==='discord')).toHaveLength(1);
 },60000);

 it('a question asked without waiting is posted at once while the run goes on, and a click puts the answer into that run',async()=>{
  let release!:()=>void;liveHold=new Promise<void>(resolve=>{release=resolve;});
  await start(pick);
  discord.message('같이 진행해 줘');
  // The card is there while the run still works (the model is held), with no "ended on a question" notice.
  await until(()=>formsFor(pick.question).length===1,'live question form');
  expect(discord.in(CHANNEL).some(item=>item.content.includes('이 대화의 작업(웹·자동화·이어서 진행 등)'))).toBe(false);
  expect(model.requests.some(request=>userTexts(request).at(-1)?.startsWith('반영:'))).toBe(false);
  const [id,message]=formsFor(pick.question)[0]!;
  discord.interact(3,id,{custom_id:componentsOf(message)[0]!.custom_id,component_type:2});
  await until(async()=>agent.questions.open((await agent.listSessions()).items.find(item=>item.channel==='discord')!.id).length===0,'answer taken');
  release();
  await until(()=>discord.in(CHANNEL).some(item=>item.content.includes('반영: [AgentOS] 질문 q-')),'answer used by the same run');
  const reply=discord.in(CHANNEL).find(item=>item.content.includes('반영: [AgentOS] 질문 q-'))!;
  expect(reply.content).toContain('답변: 빠르게');
  // One run: the answer went into the work in progress instead of starting another.
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  expect((await agent.detail(session.id)).runs.filter(run=>run.prompt.startsWith('같이 진행'))).toHaveLength(1);
  expect((await agent.detail(session.id)).runs.filter(run=>run.prompt.startsWith('질문: '))).toHaveLength(0);
 },60000);

 it('a run followed in the channel (a message there) shows its question once, below its answer',async()=>{
  await start(several);
  discord.message('질문해 줘');
  await until(()=>formsFor(several.question).length===1,'question form');
  await settle();
  expect(formsFor(several.question)).toHaveLength(1);
  expect(discord.in(CHANNEL).some(item=>item.content.includes('이 대화의 작업(웹·자동화·이어서 진행 등)'))).toBe(false);
  // Several choices are a menu, and "직접 입력" stays available.
  const [,message]=formsFor(several.question)[0]!;
  expect(componentsOf(message).map(item=>item.type)).toEqual([3,2]);
 },60000);

 it('a resumed run ("이어서 진행" from the web) of a Discord conversation posts its question once',async()=>{
  const session=await start(pick);
  const failed=await agent.submit(session.id,{message:'실패할 일',idempotencyKey:'web-fail'});
  expect((await agent.completion(failed.runId)).state).toBe('failed');
  await settle();
  const resumed=await agent.resumeSession(session.id,{idempotencyKey:'resume-1'});
  await until(()=>formsFor(pick.question).length===1,'question form');
  await settle();
  expect(formsFor(pick.question)).toHaveLength(1);
  const [id,message]=formsFor(pick.question)[0]!;
  discord.interact(3,id,{custom_id:componentsOf(message)[0]!.custom_id,component_type:2});
  await until(()=>taken('질문: 어떤 방식으로 할까요?\n답변: 빠르게')===1,'answer delivered');
  expect((await agent.completion(resumed.runId)).state).toBe('succeeded');
 },60000);

 it('a turn checkpoint of a web run is answered with its buttons in Discord',async()=>{
  const session=await start(pick,10);
  const run=await agent.submit(session.id,{message:'오래 걸리는 일',idempotencyKey:'web-long'});
  const done=await agent.completion(run.runId);
  expect(done.ask?.options?.map(option=>option.label)).toEqual([checkpointAnswers.go(10),checkpointAnswers.stop]);
  await until(()=>formsFor('계속 진행할까요?').length===1,'checkpoint form');
  const [id,message]=formsFor('계속 진행할까요?')[0]!;
  const buttons=componentsOf(message);
  // The checkpoint's choices carry descriptions: the card lists them once and the buttons are numbered.
  expect(buttons.map(button=>button.label??button.emoji?.name)).toEqual(['1️⃣','2️⃣','직접 입력']);
  expect((message.body.embeds as {description:string}[])[0]!.description).toContain('1️⃣ **'+checkpointAnswers.go(10)+'**');
  const before=model.requests.length;
  discord.interact(3,id,{custom_id:buttons[0]!.custom_id,component_type:2});
  // The answer continues the conversation: the agent reads that the owner chose to go on, and works another stretch.
  await until(()=>model.requests.length>before&&userTexts(model.requests[before]!).at(-1)!.includes('소유자가 계속하라고 답했습니다'),'continued');
  await agent.whenIdle();
  expect((await agent.detail(session.id)).runs.some(item=>item.prompt.includes(checkpointAnswers.go(10)))).toBe(true);
 },60000);

 it('reads a checkpoint choice from the form answer the web and Discord send ("질문: …\\n답변: <choice>")',()=>{
  const asked='질문: 이번 작업 구간이 10턴에 도달했습니다. 계속 진행할까요?\n답변: ';
  expect(checkpointChoice(asked+checkpointAnswers.unlimited)).toBe(checkpointAnswers.unlimited);
  expect(checkpointChoice(asked+checkpointAnswers.raise(40))).toBe(checkpointAnswers.raise(40));
  expect(checkpointNote(asked+checkpointAnswers.go(10))).toContain('소유자가 계속하라고 답했습니다');
  expect(checkpointNote(asked+checkpointAnswers.stop)).toContain('여기서 멈추라고 했습니다');
  // Any other answer is left as it is.
  expect(checkpointChoice('질문: 어떤 방식으로 할까요?\n답변: 빠르게')).toBe('질문: 어떤 방식으로 할까요?\n답변: 빠르게');
  expect(checkpointNote('질문: 무엇을?\n답변: 계속 진행 (10턴 더), 다른 것')).toBe('');
 });
});
