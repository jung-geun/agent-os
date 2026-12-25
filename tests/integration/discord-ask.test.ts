import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {askMessage} from '../../apps/control/src/discord-ask.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {chatAnswersFile} from '../../apps/control/src/native-chat-answer.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

// A question the agent asks (ask_user waits in its run) is answered in Discord with buttons, a menu or a form, and the agent gets the
// choices' own words as the result of its call.
const cleanup={question:'무엇을 지울까요?',kind:'multi',options:[{label:'업그레이드 옛 백업',description:'약 40G'},{label:'Docker 옛 이미지'},{label:'휴지통'}]};
const pick={question:'어떤 방식으로 할까요?',kind:'single',allowOther:true,options:[{label:'빠르게'},{label:'꼼꼼하게',description:'테스트까지'}]};

describe('Discord question choices',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService,service:DiscordChannelService,model:ReturnType<typeof scriptedModel>;
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-ask-'));
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 /** "정리…"/"진행…" asks `question` and waits; the answer (the call's result) or any later message is echoed as "받음: …". */
 const start=async(question:Record<string,unknown>)=>{
  model=scriptedModel((request:ModelStreamRequest):Turn=>{
   const last=userTexts(request).at(-1)??'',after=(request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult';
   if(after)return {text:'받음: '+toolResults(request).at(-1)!.text};
   return last.startsWith('정리')||last.startsWith('진행')?{tools:[{name:'ask_user',args:question}]}:{text:'받음: '+last};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const store=new PrivateStore(directory);await store.initialize();
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15});
  // As Control does: start() makes the channel show the questions of its conversations (onAsked).
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const until=async(check:()=>boolean,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const questionMessage=async()=>{
  await until(()=>[...discord.messages.values()].some(message=>Array.isArray(message.body.components)&&(message.body.components as unknown[]).length>0),'question message');
  const [id,message]=[...discord.messages.entries()].find(([,message])=>Array.isArray(message.body.components)&&(message.body.components as unknown[]).length>0)!;
  return {id,message,embed:(message.body.embeds as {title:string;description?:string;footer?:{text:string}}[])[0]!,components:message.body.components as {components:{type:number;custom_id:string;label?:string;emoji?:{name:string};options?:{label:string;value:string;description?:string}[];max_values?:number}[]}[]};
 };
 const answered=(text:string)=>until(()=>discord.in(CHANNEL).some(message=>message.content.includes(text)),'answer '+text);
 /** What the ask_user call returned in the newest request. */
 const result=()=>toolResults(model.requests.at(-1)!).at(-1)!;

 it('shows several choices as a menu, sends the chosen labels, and closes the question',async()=>{
  await start(cleanup);
  // The sender's Discord name is what AgentOS shows: nickname, then display name, then user name.
  discord.message('정리해줘',{author:{id:OWNER,username:'alex',global_name:'소유자'}});
  const {id,message,embed,components}=await questionMessage();
  // One clean card: the question is its title, no "answer below" line, the body only mentions the requester; the menu carries the choices once.
  expect(message.content).toBe('<@'+OWNER+'>');
  expect(message.body).toMatchObject({allowed_mentions:{parse:[],users:[OWNER]}});
  expect(message.body.message_reference).toBeUndefined();
  expect(embed.title).toBe('❓ 무엇을 지울까요?');
  expect(embed.description).toBeUndefined();
  expect(embed.footer!.text).toContain('메시지로 답해도 됩니다');
  expect(discord.in(CHANNEL).some(item=>item.content.includes('아래 질문에 답해'))).toBe(false);
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  expect((await agent.detail(session.id)).runs[0]!.sender).toBe('소유자');
  const menu=components[0]!.components[0]!;
  expect(menu).toMatchObject({type:3,max_values:3});
  expect(menu.options).toEqual([{label:'업그레이드 옛 백업',value:'0',description:'약 40G'},{label:'Docker 옛 이미지',value:'1'},{label:'휴지통',value:'2'}]);
  discord.interact(3,id,{custom_id:menu.custom_id,component_type:3,values:['2','0']});
  await until(()=>discord.callbacks.length===1,'callback');
  // Discord's message is updated at once: the answer is shown and the menu is gone.
  expect(discord.callbacks[0]!.body).toMatchObject({type:7,data:{content:'',components:[]}});
  expect((discord.callbacks[0]!.body.data!.embeds as {description:string}[])[0]!.description).toBe('✅ **alex**: 업그레이드 옛 백업, 휴지통');
  // The agent reads the labels in the question's order, exactly as the web panel would send them, as the result of its ask_user call.
  await answered('받음: Question q-');
  expect(result()).toMatchObject({name:'ask_user'});
  expect(result().text).toContain('질문: 무엇을 지울까요?\n답변: 업그레이드 옛 백업, 휴지통');
  // An answer given by a click carries the clicker's name too (the message it went in as); the run that asked goes on.
  const detail=await agent.detail(session.id);
  expect(detail.runs).toHaveLength(1);
  expect(detail.events.find(event=>event.type==='run.steered')?.payload).toMatchObject({sender:'alex'});
  expect((await agent.detail((await agent.createSession({})).id)).runs).toEqual([]);
  // A second click on the same (now closed) question does not answer again.
  discord.interact(3,id,{custom_id:menu.custom_id,component_type:3,values:['1']});
  await until(()=>discord.callbacks.length===2,'second callback');
  expect(discord.callbacks[1]!.body).toMatchObject({type:4,data:{flags:64}});
  expect(model.requests.filter(request=>toolResults(request).some(item=>item.name==='ask_user'))).toHaveLength(1);
 },30000);

 it('shows one choice as buttons, opens a form for "직접 입력", and refuses anyone else',async()=>{
  await start(pick);
  discord.message('진행해줘');
  const {id,embed,components}=await questionMessage();
  const buttons=components.flatMap(row=>row.components);
  // A choice with a description: the card lists each choice once, and the buttons carry only their numbers.
  expect(buttons.map(button=>button.label??button.emoji?.name)).toEqual(['1️⃣','2️⃣','직접 입력']);
  expect(embed.description).toBe('1️⃣ **빠르게**\n2️⃣ **꼼꼼하게** — 테스트까지');
  expect(JSON.stringify(components)).not.toContain('꼼꼼하게');
  discord.interact(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},'555555555');
  await until(()=>discord.callbacks.length===1,'refusal');
  expect(discord.callbacks[0]!.body).toMatchObject({type:4,data:{flags:64}});
  discord.interact(3,id,{custom_id:buttons[2]!.custom_id,component_type:2});
  await until(()=>discord.callbacks.length===2,'form');
  const form=discord.callbacks[1]!.body;
  expect(form.type).toBe(9);
  discord.interact(5,id,{custom_id:form.data!.custom_id,components:[{type:1,components:[{type:4,custom_id:'answer',value:'내일 오전에 천천히'}]}]});
  await answered('받음: Question q-');
  expect(result().text).toContain('질문: 어떤 방식으로 할까요?\n답변: 내일 오전에 천천히');
 },30000);

 it('a typed message while the question waits reaches the agent at once; the card stays open for its buttons (agent.chatAnswersQuestions off)',async()=>{
  await start(cleanup);
  // A plain message is no answer with agent.chatAnswersQuestions off (on, it answers the question: native-chat-answer.test.ts).
  await f.store.set(chatAnswersFile,JSON.stringify({enabled:false}));
  discord.message('정리해줘');
  const {id,components}=await questionMessage();
  discord.message('1, 3 지워');
  // The message ends the wait (human in the loop, native-async.ts Attention): the call says so and the message is read next.
  await answered('받음: 1, 3 지워');
  expect(toolResults(model.requests.at(-1)!).at(-1)!.text).toContain('No answer yet');
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  expect(agent.questions.open(session.id)).toHaveLength(1);
  expect((discord.messages.get(id)!.body.components as unknown[]).length).toBeGreaterThan(0);
  // A click later still answers it: the run has ended, so the answer starts the next one with its id.
  const [askingRun]=(await agent.detail(session.id)).runs;
  expect((await agent.completion(askingRun!.id,AbortSignal.timeout(6000))).state).toBe('succeeded');
  discord.interact(3,id,{custom_id:components[0]!.components[0]!.custom_id,component_type:3,values:['1']});
  await answered('받음: 질문: 무엇을 지울까요?');
  expect(userTexts(model.requests.at(-1)!).at(-1)).toContain('답변: Docker 옛 이미지');
  expect(agent.questions.open(session.id)).toHaveLength(0);
 },30000);

 it('keeps every part inside Discord limits',()=>{
  const long='가'.repeat(200);
  const built=askMessage({question:'나'.repeat(300),kind:'single',allowOther:true,options:Array.from({length:8},(_,index)=>({label:long.slice(0,79)+index,description:long.slice(0,160)}))},'0123456789abcdef');
  const embed=built.embeds[0] as {title:string;description:string;footer:{text:string}};
  expect(embed.title.length).toBeLessThanOrEqual(256);
  expect(embed.description.length).toBeLessThanOrEqual(4096);
  // The long question does not fit a title: it leads the description.
  expect(embed.description.startsWith('**'+'나'.repeat(300)+'**')).toBe(true);
  const rows=built.components as {components:{label?:string;custom_id:string}[]}[];
  expect(rows.length).toBeLessThanOrEqual(5);
  for(const row of rows){expect(row.components.length).toBeLessThanOrEqual(5);for(const button of row.components){expect((button.label??'').length).toBeLessThanOrEqual(80);expect(button.custom_id.length).toBeLessThanOrEqual(100);}}
  const menu=askMessage({question:'q',kind:'multi',options:Array.from({length:8},(_,index)=>({label:long.slice(0,79)+index,description:long.slice(0,160)}))},'0123456789abcdef');
  const select=(menu.components[0] as {components:{options:{label:string;description:string}[]}[]}).components[0]!;
  expect(select.options.length).toBeLessThanOrEqual(25);
  for(const option of select.options){expect(option.label.length).toBeLessThanOrEqual(100);expect(option.description.length).toBeLessThanOrEqual(100);}
 });
});
