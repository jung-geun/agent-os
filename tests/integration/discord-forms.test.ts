import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeQuestion} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {pollMessage,surveyMessage,surveyModal} from '../../apps/control/src/discord-poll.ts';
import {formsFile} from '../../apps/control/src/discord-forms.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts,type Turn} from './native-model.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

/**
 * Who may answer a question in a channel several people share, and the forms that collect several answers: a poll with a live tally
 * and a survey answered through a form, both delivered to the agent as one message when they close.
 */
const MINA='222222222',JUN='333333333',STRANGER='444444444';
type Component={type:number;custom_id:string;label?:string;emoji?:{name:string};options?:{label:string}[]};
type Embed={title:string;description?:string;footer?:{text:string};timestamp?:string};

describe('Discord question audiences, polls and surveys',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,agent:NativeAgentService,service:DiscordChannelService,model:ReturnType<typeof scriptedModel>,store:PrivateStore;
 let clock=Date.now();
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-forms-'));
  clock=Date.now();
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 /**
  * A message containing "질문해" asks `question` without waiting (wait:false: several people answer, others talk meanwhile) and the
  * run ends; an answer then starts the next run with it. Anything else is echoed as "받음: …".
  */
 const start=async(question:Record<string,unknown>)=>{
  model=scriptedModel((request:ModelStreamRequest):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if((request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult')return {text:'물어봤습니다'};
   return last.includes('질문해')?{tools:[{name:'ask_user',args:{...question,wait:false}}]}:{text:'받음: '+last};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  store=new PrivateStore(directory);await store.initialize();
  await connect();
 };
 const connect=async()=>{
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,formTickMs:50,now:()=>clock,onError:()=>{}});
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MINA,JUN]});
  await until(()=>service.status().state==='ready','ready');
 };
 /** A message in the server channel, mentioning the bot, from `user` named `name`. */
 const say=(text:string,user=OWNER,name='owner')=>discord.message('<@'+BOT+'> '+text,{guild_id:GUILD,mentions:[{id:BOT}],author:{id:user,username:name}});
 /** A click (3) or a submitted form (5) by `user` named `name`, in the server channel. */
 const click=(type:3|5,message:string,data:Record<string,unknown>,user:string,name:string)=>{
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  discord.send(0,'INTERACTION_CREATE',{id,token:'itok-'+id,type,channel_id:CHANNEL,guild_id:GUILD,member:{nick:null,user:{id:user,username:name}},message:{id:message},data});
  return id;
 };
 const callbackOf=async(interaction:string)=>{await until(()=>discord.callbacks.some(item=>item.id===interaction),'callback '+interaction);return discord.callbacks.find(item=>item.id===interaction)!.body;};
 const card=async(icon:string)=>{
  const find=()=>[...discord.messages.entries()].find(([,message])=>((message.body.embeds as Embed[]|undefined)?.[0]?.title??'').startsWith(icon)&&Array.isArray(message.body.components));
  await until(()=>find()!==undefined,'card '+icon);
  const [id,message]=find()!;
  return {id,message,embed:(message.body.embeds as Embed[])[0]!,buttons:(message.body.components as {components:Component[]}[]).flatMap(row=>row.components)};
 };
 /** What the agent was told, without the note an answer to a question of an earlier run carries ("[AgentOS] 이 메시지는 질문 …"). */
 const told=(prefix:string)=>model.requests.map(request=>(userTexts(request).at(-1)??'').replace(/\n\n\[AgentOS\] 이 메시지는 질문 q-[\s\S]*$/,'')).filter(text=>text.includes(prefix));
 const lastEdit=(message:string)=>discord.edits.filter(edit=>edit.message===message).at(-1)?.body;

 it('only the requester answers by default; anyone else is told so, only to them',async()=>{
  await start({question:'어느 브랜치에 배포할까요?',kind:'single',options:[{label:'main'},{label:'staging'}]});
  say('질문해 줘');
  const {id,message,embed,buttons}=await card('❓');
  expect(message.body).toMatchObject({content:'<@'+OWNER+'>',allowed_mentions:{parse:[],users:[OWNER]}});
  expect(message.body.message_reference).toBeUndefined();
  expect(message.body.flags).toBeUndefined();
  expect(embed.footer!.text).toContain('owner님만 답할 수 있습니다');
  expect(buttons.map(button=>button.label)).toEqual(['main','staging']);
  const refused=await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},MINA,'mina'));
  expect(refused).toMatchObject({type:4,data:{flags:64,content:'이 질문은 owner님만 답할 수 있습니다.'}});
  // Someone not on the allow list is refused as before.
  expect(await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},STRANGER,'x'))).toMatchObject({type:4,data:{flags:64,content:'이 질문에는 허용된 사용자만 답할 수 있습니다.'}});
  // Another user's message does not answer it either: it is an ordinary message.
  say('저는 staging이요',MINA,'mina');
  await until(()=>told('저는 staging이요').length>0,'mina message');
  expect(told('[Discord에서')).toHaveLength(0);
  // Her message started a run of its own (the asking run had ended): the owner answers once it is done, so the answer starts the next run.
  const sessionId=(await agent.listSessions()).items.find(item=>item.channel==='discord')!.id;
  for(let attempt=0;attempt<400&&(await agent.detail(sessionId)).runs.some(run=>run.state==='running'||run.state==='queued');attempt++)await new Promise(resolve=>setTimeout(resolve,20));
  const answered=await callbackOf(click(3,id,{custom_id:buttons[1]!.custom_id,component_type:2},OWNER,'owner'));
  expect(answered).toMatchObject({type:7,data:{components:[]}});
  expect((answered.data!.embeds as Embed[])[0]!.description).toBe('✅ **owner**: staging');
  await until(()=>told('질문: 어느 브랜치에 배포할까요?').length===1,'answer delivered');
  expect(told('질문: 어느 브랜치에 배포할까요?')[0]).toBe('질문: 어느 브랜치에 배포할까요?\n답변: staging');
 },60000);

 it('a private question posts a card; its form opens only for the requester, ephemerally',async()=>{
  await start({question:'급여 계좌를 바꿀까요?',kind:'single',audience:'private',options:[{label:'바꾸기'},{label:'그대로'}]});
  // A question asked while the run goes on is posted by the channel's own lookup of where it is (a server channel here).
  discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'일반',type:0});
  say('질문해 줘');
  const {id,message,embed,buttons}=await card('🔒');
  // The card names the requester and shows neither the question nor its choices.
  expect(message.content).toBe('<@'+OWNER+'>');
  expect(message.body.allowed_mentions).toEqual({parse:[],users:[OWNER]});
  expect(JSON.stringify(message.body)).not.toContain('급여');
  expect(buttons.map(button=>button.label)).toEqual(['답하기']);
  expect((await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},MINA,'mina'))).data!.content).toBe('이 질문은 owner님만 볼 수 있습니다.');
  const opened=await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},OWNER,'owner'));
  expect(opened).toMatchObject({type:4,data:{flags:64}});
  expect((opened.data!.embeds as Embed[])[0]!.title).toBe('❓ 급여 계좌를 바꿀까요?');
  const choices=(opened.data!.components as {components:Component[]}[]).flatMap(row=>row.components);
  // The ephemeral form's buttons are clicked on the ephemeral message (another id); its update goes there.
  const answered=await callbackOf(click(3,'1'+id.slice(1),{custom_id:choices[1]!.custom_id,component_type:2},OWNER,'owner'));
  expect(answered).toMatchObject({type:7});
  expect((answered.data!.embeds as Embed[])[0]!.description).toBe('✅ **owner**: 그대로');
  // The public card says who answered, never what.
  await until(()=>lastEdit(id)!==undefined,'card edited');
  expect(JSON.stringify(lastEdit(id))).toContain('owner** 님이 답했습니다');
  expect(JSON.stringify(lastEdit(id))).not.toContain('그대로');
  await until(()=>told('질문: 급여 계좌를 바꿀까요?').length===1,'answer delivered');
 },60000);

 it('a question for everyone takes the first answer and tells the agent who gave it',async()=>{
  await start({question:'회의를 언제 할까요?',kind:'single',audience:'everyone',options:[{label:'오전'},{label:'오후'}]});
  say('질문해 줘');
  const {id,embed,buttons}=await card('❓');
  expect(embed.footer!.text).toContain('누구나 답할 수 있습니다');
  // This fixture asks with wait:false and checks delivery to the next run, not steering into the still-running asker.
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  const [askingRun]=(await agent.detail(session.id)).runs;
  expect((await agent.completion(askingRun!.id,AbortSignal.timeout(8000))).state).toBe('succeeded');
  const first=click(3,id,{custom_id:buttons[1]!.custom_id,component_type:2},MINA,'mina');
  expect((((await callbackOf(first)).data!.embeds) as Embed[])[0]!.description).toBe('✅ **mina**: 오후');
  const late=await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},OWNER,'owner'));
  expect(late).toMatchObject({type:4,data:{flags:64}});
  await until(()=>told('질문: 회의를 언제 할까요?').length===1,'answer delivered');
  expect(told('질문: 회의를 언제 할까요?')[0]).toBe('질문: 회의를 언제 할까요?\n답변: 오후\n답한 사람: mina');
 },60000);

 it('a poll: three people vote with a live tally, only the requester (or a manager) closes it, and the agent gets the result',async()=>{
  await start({question:'점심 메뉴는?',kind:'poll',options:[{label:'국밥'},{label:'파스타',description:'역 앞'},{label:'샐러드'}],durationMinutes:30});
  say('질문해 줘');
  const {id,embed,buttons}=await card('📊');
  expect(embed.footer!.text).toContain('참여 0명');
  expect(embed.timestamp).toBe(new Date(clock+30*60_000).toISOString());
  expect(buttons.map(button=>button.emoji?.name??button.label)).toEqual(['1️⃣','2️⃣','3️⃣','⏹️']);
  const vote=async(user:string,name:string,index:number)=>callbackOf(click(3,id,{custom_id:buttons[index]!.custom_id,component_type:2},user,name));
  await vote(OWNER,'owner',0);
  await vote(MINA,'mina',1);
  const third=await vote(JUN,'jun',0);
  const tally=(third.data!.embeds as Embed[])[0]!;
  expect(third.type).toBe(7);
  expect(tally.description).toContain('`███████░░░` **2**표 · 67% · owner, jun');
  expect(tally.description).toContain('`███░░░░░░░` **1**표 · 33% · mina');
  expect(tally.footer!.text).toContain('참여 3명');
  // Pressing the same choice again takes the vote back; another choice moves it.
  const moved=await vote(JUN,'jun',2);
  expect((moved.data!.embeds as Embed[])[0]!.description).toContain('**1**표 · 33% · jun');
  // Only the requester or a manager closes it.
  const refused=await callbackOf(click(3,id,{custom_id:buttons[3]!.custom_id,component_type:2},MINA,'mina'));
  expect(refused.data!.content).toBe('마감은 owner님이나 관리자만 할 수 있습니다.');
  const closed=await callbackOf(click(3,id,{custom_id:buttons[3]!.custom_id,component_type:2},OWNER,'owner'));
  expect(closed).toMatchObject({type:7,data:{components:[]}});
  expect((closed.data!.embeds as Embed[])[0]!.footer!.text).toContain('🏁 마감됨 · 참여 3명 · owner님이 마감');
  await until(()=>told('[투표 결과]').length===1,'result delivered');
  expect(told('[투표 결과]')[0]).toBe('[투표 결과] 질문: 점심 메뉴는?\n참여 3명 · owner님이 마감\n1. 국밥 — 1표 (owner)\n2. 파스타 — 1표 (mina)\n3. 샐러드 — 1표 (jun)');
  // A vote after closing is refused.
  expect((await vote(MINA,'mina',0)).data!.content).toContain('마감되었습니다');
 },60000);

 it('a survey: two people answer through a form (and can correct it); the agent gets every response when it closes',async()=>{
  await start({question:'회고를 모읍니다',kind:'survey',fields:[{label:'잘한 점'},{label:'아쉬운 점',long:true,hint:'자유롭게'}]});
  say('질문해 줘');
  const {id,embed,buttons}=await card('📝');
  expect(embed.description).toContain('**1.** 잘한 점');
  expect(embed.description).toContain('**2.** 아쉬운 점 — 자유롭게');
  expect(buttons.map(button=>button.label)).toEqual(['응답하기','마감']);
  const answer=async(user:string,name:string,values:string[])=>{
   const form=await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},user,name));
   expect(form.type).toBe(9);
   const inputs=(form.data!.components as {components:{custom_id:string;label:string;style:number;value?:string}[]}[]).map(row=>row.components[0]!);
   const saved=await callbackOf(click(5,id,{custom_id:form.data!.custom_id,components:inputs.map((input,index)=>({type:1,components:[{type:4,custom_id:input.custom_id,value:values[index]}]}))},user,name));
   return {inputs,saved};
  };
  const first=await answer(MINA,'mina',['배포 자동화','테스트 부족']);
  expect(first.inputs.map(input=>[input.label,input.style])).toEqual([['잘한 점',1],['아쉬운 점',2]]);
  expect(first.saved).toMatchObject({type:4,data:{flags:64}});
  await answer(JUN,'jun',['코드 리뷰','일정']);
  // Opening the form again shows what was answered before.
  const again=await answer(MINA,'mina',['배포 자동화','문서 부족']);
  expect(again.inputs.map(input=>input.value)).toEqual(['배포 자동화','테스트 부족']);
  await until(()=>JSON.stringify(lastEdit(id)??{}).includes('응답 2명'),'card shows the count');
  await callbackOf(click(3,id,{custom_id:buttons[1]!.custom_id,component_type:2},OWNER,'owner'));
  await until(()=>told('[설문 결과]').length===1,'result delivered');
  expect(told('[설문 결과]')[0]).toBe('[설문 결과] 질문: 회고를 모읍니다\n응답 2명 · owner님이 마감\n\n[mina]\n- 잘한 점: 배포 자동화\n- 아쉬운 점: 문서 부족\n\n[jun]\n- 잘한 점: 코드 리뷰\n- 아쉬운 점: 일정');
 },60000);

 it('an open poll survives a restart and closes when its time runs out, then the agent gets the result',async()=>{
  await start({question:'다음 스프린트 목표는?',kind:'poll',multiple:true,anonymous:true,options:[{label:'속도'},{label:'안정성'}],durationMinutes:5});
  say('질문해 줘');
  const {id,buttons}=await card('📊');
  // An anonymous poll tells the voter alone what they picked.
  const mine=await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},MINA,'mina'));
  expect(mine).toMatchObject({type:4,data:{flags:64,content:'🗳️ 내 투표: 속도'}});
  await callbackOf(click(3,id,{custom_id:buttons[1]!.custom_id,component_type:2},MINA,'mina'));
  await until(()=>JSON.stringify(lastEdit(id)??{}).includes('참여 1명'),'tally');
  expect(JSON.stringify(lastEdit(id))).not.toContain('mina');
  await service.close();
  const saved=JSON.parse(String(await store.get(formsFile))) as {votes:Record<string,{picks:number[]}>}[];
  expect(saved[0]!.votes[MINA]!.picks).toEqual([0,1]);
  // A new Control: the poll's buttons still work, and it closes once its time is up.
  await connect();
  await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},JUN,'jun'));
  clock+=6*60_000;
  await until(()=>told('[투표 결과]').length===1,'result delivered after restart');
  expect(told('[투표 결과]')[0]).toBe('[투표 결과] 질문: 다음 스프린트 목표는?\n참여 2명 · 시간 종료 · 여러 개 선택 가능\n1. 속도 — 2표\n2. 안정성 — 1표');
  expect(JSON.stringify(lastEdit(id))).toContain('🏁 마감됨');
 },60000);

 it('an old-style question of a run without a Discord requester (from the web) can be answered by any allowed user, as before',async()=>{
  await start({question:'계속할까요?',kind:'single',options:[{label:'예'},{label:'아니오'}]});
  say('안녕');
  await until(()=>told('안녕').length>0,'conversation');
  await agent.whenIdle();
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  // The reply is posted before its run is settled (whenIdle only covers journaling): a web message sent in that gap is steered into
  // the still running Discord run and would inherit its requester. Wait until the first run is finished (flaked ~2 of 3 runs).
  for(let attempt=0;attempt<400&&(await agent.listSessions()).items.find(item=>item.id===session.id)?.lastState==='running';attempt++)await new Promise(resolve=>setTimeout(resolve,20));
  await agent.submit(session.id,{message:'질문해 (웹에서)',idempotencyKey:'web-1'});
  const {id,embed,buttons}=await card('❓');
  expect(embed.footer!.text).toBe('버튼을 누르거나 메시지로 답해도 됩니다');
  const answered=await callbackOf(click(3,id,{custom_id:buttons[0]!.custom_id,component_type:2},MINA,'mina'));
  expect((answered.data!.embeds as Embed[])[0]!.description).toBe('✅ **mina**: 예');
  await until(()=>told('질문: 계속할까요?').length===1,'answer delivered');
  expect(told('질문: 계속할까요?')[0]).toBe('질문: 계속할까요?\n답변: 예');
 },60000);

 it('keeps polls and surveys inside Discord limits and validates the new forms',()=>{
  const long='가'.repeat(300);
  const options=Array.from({length:8},(_,index)=>({label:'나'.repeat(79)+index,description:'다'.repeat(160)}));
  const poll=NativeQuestion.parse({question:long,kind:'poll',options});
  const votes=Array.from({length:20},(_,index)=>({name:'사람'.repeat(30)+index,picks:[index%8]}));
  const built=pollMessage({question:poll,token:'fake0123456789abcdef',closesAt:Date.now(),who:{audience:'everyone',requesterName:null,explicit:false},votes,responses:[]});
  const embed=built.embeds[0]!;
  expect(embed.title.length).toBeLessThanOrEqual(256);
  expect(embed.description.length).toBeLessThanOrEqual(4096);
  expect(built.components.length).toBeLessThanOrEqual(5);
  for(const row of built.components as {components:{custom_id:string;label?:string}[]}[]){expect(row.components.length).toBeLessThanOrEqual(5);for(const button of row.components){expect(button.custom_id.length).toBeLessThanOrEqual(100);expect((button.label??'').length).toBeLessThanOrEqual(80);}}
  const survey=NativeQuestion.parse({question:long,kind:'survey',fields:Array.from({length:5},(_,index)=>({label:'라'.repeat(44)+index,hint:'마'.repeat(100),long:index%2===0}))});
  const modal=surveyModal(survey,'0123456789abcdef',['바'.repeat(4000)]);
  expect(modal.title.length).toBeLessThanOrEqual(45);
  expect(modal.components).toHaveLength(5);
  for(const row of modal.components)for(const input of row.components){expect(input.label.length).toBeLessThanOrEqual(45);expect((input.placeholder??'').length).toBeLessThanOrEqual(100);expect((input.value??'').length).toBeLessThanOrEqual(input.max_length);}
  expect(surveyMessage({question:survey,token:'fake0123456789abcdef',closesAt:null,who:{audience:'everyone',requesterName:null,explicit:false},votes:[],responses:[]}).embeds[0]!.description.length).toBeLessThanOrEqual(4096);
  // Old calls stay valid; the new fields belong to their forms.
  expect(NativeQuestion.safeParse({question:'q',kind:'single',options:[{label:'a'},{label:'b'}]}).success).toBe(true);
  expect(NativeQuestion.safeParse({question:'q',kind:'survey'}).success).toBe(false);
  expect(NativeQuestion.safeParse({question:'q',kind:'single',options:[{label:'a'},{label:'b'}],durationMinutes:5}).success).toBe(false);
  expect(NativeQuestion.safeParse({question:'q',kind:'poll',options:[{label:'a'},{label:'b'}],allowOther:true}).success).toBe(false);
  expect(NativeQuestion.safeParse({question:'q',kind:'survey',fields:[{label:'가'.repeat(46)}]}).success).toBe(false);
 });
});
