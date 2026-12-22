import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent,NativeRole,NativeRunState} from '@agent-os/contracts/native-agent';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {appliedTags,baseTitle,forumSettingsFile,postName,RenameBudget} from '../../apps/control/src/discord-forum.ts';
import type {NativeChannelGateway,NativeChildMessage,NativeCompletion,NativeTitled} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const FORUM='5151515151',POST='6161616161',STRANGER='777777777',TEXT_THREAD='6262626262';
const tag={agent:'71000001',child:'71000002',running:'71000003',done:'71000004',failed:'71000005',bug:'71000009'};
const forumTags=[{id:tag.agent,name:'에이전트'},{id:tag.child,name:'하위'},{id:tag.running,name:'진행 중'},{id:tag.done,name:'완료'},{id:tag.failed,name:'실패'},{id:tag.bug,name:'버그'}];

/** One run as the agent side records it: its sub-session and how it ends. */
interface Run {id:string;sessionId:string;parentRunId:string|null;role:NativeRole;finish:(value:NativeCompletion)=>void;done:Promise<NativeCompletion>;state:NativeRunState}

/** The agent side: runs, children and their sub-sessions are driven by the test; messages for children are recorded and answered. */
class BoardAgent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 readonly childMessages:Parameters<NonNullable<NativeChannelGateway['childMessage']>>[0][]=[];
 readonly cancels:string[]=[];
 readonly runs=new Map<string,Run>();
 readonly listeners=new Map<string,(event:NativeEvent)=>void>();
 /** The run the next submit starts (or steers into). */
 main!:Run;
 private seq=0;
 constructor(){this.newMain();}
 newMain(){this.main=this.run(randomUUID(),null,'main');return this.main;}
 run(sessionId:string,parentRunId:string|null,role:NativeRole):Run{
  let finish!:(value:NativeCompletion)=>void;
  const done=new Promise<NativeCompletion>(resolve=>{finish=resolve;});
  const run:Run={id:randomUUID(),sessionId,parentRunId,role,finish,done,state:'running'};
  this.runs.set(run.id,run);
  return run;
 }
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:this.main.id,state:'queued' as const,position:0};}
 async watch(runId:string,listener:(event:NativeEvent)=>void){this.listeners.set(runId,listener);return ()=>{if(this.listeners.get(runId)===listener)this.listeners.delete(runId);};}
 completion(runId:string){return this.runs.get(runId)!.done;}
 /** An event of `run`: seen by whoever follows it and by whoever follows its parent (as the native agent's watch does). */
 emit(run:Run,type:NativeEvent['type'],payload:Record<string,unknown>){
  const event:NativeEvent={seq:++this.seq,sessionId:run.sessionId,runId:run.id,parentRunId:run.parentRunId,role:run.role,type,payload,at:new Date().toISOString()};
  this.listeners.get(run.id)?.(event);
  if(run.parentRunId)this.listeners.get(run.parentRunId)?.(event);
 }
 end(run:Run,state:NativeRunState,finalText:string|null){
  run.state=state;
  this.emit(run,'run.finished',{state});
  run.finish({state,finalText,errorMessage:null,question:null});
 }
 /** A child of `parent` in a sub-session of its own that starts working. */
 spawn(parent:Run,task:string,model='claude-sonnet'){
  const child=this.run(randomUUID(),parent.id,'coding');
  this.emit(parent,'tool.start',{toolCallId:'s-'+child.id,name:'spawn_agent',input:{role:'coding',task}});
  this.emit(child,'run.started',{model});
  return child;
 }
 async childMessage(input:Parameters<NonNullable<NativeChannelGateway['childMessage']>>[0]):Promise<NativeChildMessage>{
  this.childMessages.push(input);
  const working=[...this.runs.values()].find(run=>run.sessionId===input.sessionId&&run.state==='running');
  if(working)return {runId:working.id,mode:'steered',attached:true,parentRunId:working.parentRunId,text:'✅ 진행 중인 하위 에이전트에 전달했습니다.'};
  const before=[...this.runs.values()].find(run=>run.sessionId===input.sessionId)!;
  const resumed=this.run(input.sessionId,before.parentRunId,before.role);
  // Its parent still works: the continuation reports to it again (as native-resume.ts attaches it).
  const attached=this.runs.get(before.parentRunId??'')?.state==='running';
  return {runId:resumed.id,mode:'resumed',attached,parentRunId:before.parentRunId,text:'↩️ 하위 에이전트를 이어서 실행합니다.'};
 }
 readonly titled=new Set<(item:NativeTitled)=>void>();
 readonly renamed:{externalRef:string;title:string}[]=[];
 onTitled(listener:(item:NativeTitled)=>void){this.titled.add(listener);return ()=>{this.titled.delete(listener);};}
 /** The title of a conversation changed (a person's or the agent's: `manual`): every channel hears of it. */
 setTitle(externalRef:string,title:string,manual=true){for(const listener of this.titled)listener({sessionId:'s-'+externalRef,channel:'discord',externalRef,title,manual});}
 async renameSession(input:{channel:'discord';externalRef:string;title:string}){this.renamed.push({externalRef:input.externalRef,title:input.title});this.setTitle(input.externalRef,input.title);return {found:true,changed:true};}
 async cancel(runId:string){this.cancels.push(runId);const run=this.runs.get(runId);const was=run?.state;if(run&&was==='running')this.end(run,'cancelled',null);return {runId,state:was==='running'?'cancelled':was??'succeeded'};}
}

describe('a Discord forum as a board of agent terminals',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:BoardAgent,service:DiscordChannelService,problems:string[];
 const make=()=>new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,threadTitleWaitMs:0,titleWaitMs:0,onError:error=>problems.push(error instanceof Error?error.message:String(error))});
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-forum-'));store=new PrivateStore(directory);await store.initialize();
  agent=new BoardAgent();problems=[];
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(FORUM,{guild:GUILD,name:'에이전트-보드',type:15,tags:forumTags.map(item=>({...item}))});
  discord.channelInfo.set(POST,{guild:GUILD,name:'로그인 기능 만들기',type:11,parent:FORUM,applied:[tag.bug]});
  discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'일반',type:0});
  service=make();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:FORUM,requireMention:false},{guildId:GUILD,channelId:CHANNEL,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<300;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const settle=()=>new Promise(resolve=>setTimeout(resolve,150));
 const say=(channel:string,content:string,user=OWNER)=>{
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  discord.send(0,'MESSAGE_CREATE',{id,channel_id:channel,guild_id:GUILD,content,author:{id:user},mentions:[]});
  return id;
 };
 const posts=()=>discord.threads.filter(thread=>thread.parent===FORUM);
 const live=(channel:string)=>discord.in(channel).map(message=>message.content).join('\n---\n');

 it('runs a post as a terminal: children get sibling posts with their task and a link back, and titles and tags follow the state',async()=>{
  const asked=say(POST,'로그인 기능 만들어 줘');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  // A post of the listed forum is a conversation of its own: its id is the conversation's reference.
  expect(agent.submits[0]).toMatchObject({externalRef:POST,message:'로그인 기능 만들어 줘'});
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  // The post shows that it works: state in front of the owner's title, AgentOS's tags with the owner's own tag kept.
  await until(()=>discord.channelInfo.get(POST)!.name==='⚡ 진행 중 · 로그인 기능 만들기','running title');
  expect(discord.channelInfo.get(POST)!.applied).toEqual([tag.agent,tag.running,tag.bug]);
  const first=agent.spawn(main,'API 만들기\n세부 사항');
  const second=agent.spawn(main,'테스트 작성');
  await until(()=>posts().length===2,'two sibling posts');
  // Both are created at once: told apart by their names.
  const one=posts().find(post=>post.created.includes('API 만들기')),two=posts().find(post=>post.created.includes('테스트 작성'));
  // Each child's post is created in the same forum WITH its first message: the task, the parent post, role and model.
  const intro=discord.messages.get(one!.id)!;
  expect(intro.channel).toBe(one!.id);
  expect(intro.content).toMatch(/^🤖 \*\*하위 에이전트\*\* #1 시작 · 상위 대화 <#6161616161>/);
  expect(intro.content).toContain('역할 coding · 모델 claude-sonnet');
  expect(intro.content).toContain('> API 만들기');
  expect(discord.messages.get(two!.id)!.content).toMatch(/#2 시작 · 상위 대화 <#6161616161>[\s\S]*> 테스트 작성/);
  expect(one).toMatchObject({created:'⚡ 하위 에이전트 · API 만들기',tags:[tag.child,tag.running]});
  // Not a thread inside the post (Discord has none): nothing was asked of the post itself.
  expect(discord.requests.some(request=>request.path==='/channels/'+POST+'/threads')).toBe(false);
  // The parent's live view links both posts; each post has its own live view.
  const mainView=()=>discord.in(POST).find(message=>message.body.flags===4096&&message.content.includes('<#'+one!.id+'>')&&message.content.includes('<#'+two!.id+'>'));
  await until(()=>!!mainView()?.content.includes('<#'+one!.id+'>')&&mainView()!.content.includes('<#'+two!.id+'>'),'links in the parent view');
  agent.emit(first,'message.delta',{text:'엔드포인트 작성 중'});
  await until(()=>live(one!.id).includes('엔드포인트 작성 중'),'child live view in its post');

  agent.emit(first,'message.final',{text:'API 완료'});agent.end(first,'succeeded','API 완료');
  agent.emit(second,'message.final',{text:'실패 원인'});agent.end(second,'failed',null);
  agent.emit(main,'message.final',{text:'모두 끝났습니다.'});agent.end(main,'succeeded','모두 끝났습니다.');
  await until(()=>discord.channelInfo.get(POST)!.name==='✅ 완료 · 로그인 기능 만들기','done title');
  expect(discord.channelInfo.get(POST)!.applied).toEqual([tag.agent,tag.done,tag.bug]);
  await until(()=>one!.name==='✅ 완료 · API 만들기'&&two!.name==='❌ 실패 · 테스트 작성','child post titles');
  expect(one!.tags).toEqual([tag.child,tag.done]);
  expect(two!.tags).toEqual([tag.child,tag.failed]);
  await until(()=>live(one!.id).includes('API 완료'),'child result in its post');
  expect(discord.in(POST).some(message=>message.content==='모두 끝났습니다.')).toBe(true);
  // Two renames of the post (start, end): within Discord's limit of two per ten minutes.
  expect(discord.renames.filter(item=>item.id===POST)).toHaveLength(2);
  expect(problems).toEqual([]);
 });

 it('manages a child from its post: steered while it works, continued once it ended, stopped with /stop or 🛑; strangers are ignored; kept across a restart',async()=>{
  say(POST,'작업 시작');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  const child=agent.spawn(main,'리팩터링');
  await until(()=>posts().length===1,'child post');
  const post=posts()[0]!.id;

  // While it works: the message goes into the child, marked ✅.
  const steer=say(post,'변수 이름도 바꿔');
  await until(()=>agent.childMessages.length===1,'child message');
  expect(agent.childMessages[0]).toMatchObject({sessionId:child.sessionId,message:'변수 이름도 바꿔',idempotencyKey:'discord:'+steer,origin:{kind:'guild',userId:OWNER}});
  await until(()=>discord.reactionsOn.get(steer)?.has('✅')===true,'delivered reaction');
  // Someone not allowed writes there: nothing happens.
  say(post,'내 말도 들어',STRANGER);
  await settle();
  expect(agent.childMessages).toHaveLength(1);

  agent.end(child,'succeeded','리팩터링 끝');
  agent.emit(main,'message.final',{text:'끝'});agent.end(main,'succeeded','끝');
  await until(()=>discord.channelInfo.get(POST)!.name.startsWith('✅'),'main done');

  // Ended: the message continues the child in its post; the post follows the new run and shows its answer.
  const more=say(post,'테스트도 추가해');
  await until(()=>agent.childMessages.length===2,'resume');
  const resumed=[...agent.runs.values()].filter(run=>run.sessionId===child.sessionId).at(-1)!;
  expect(resumed.id).not.toBe(child.id);
  await until(()=>agent.listeners.has(resumed.id),'resumed run followed');
  agent.emit(resumed,'run.started',{model:'m'});
  agent.emit(resumed,'message.delta',{text:'테스트 작성 중'});
  await until(()=>live(post).includes('테스트 작성 중'),'resumed live view');
  agent.emit(resumed,'message.final',{text:'테스트 추가 완료'});agent.end(resumed,'succeeded','테스트 추가 완료');
  await until(()=>discord.in(post).some(message=>message.content==='테스트 추가 완료'&&(message.body.message_reference as {message_id?:string}|undefined)?.message_id===more),'answer in the child post');

  // /stop and 🛑 stop the child's newest run through the usual cancel path.
  const running=agent.run(child.sessionId,main.id,'coding');
  // The post knows the child's newest run once a message reached it; here it is the resumed one, then this one after a restart below.
  say(post,'/stop');
  await until(()=>agent.cancels.length===1,'stop');
  expect(agent.cancels[0]).toBe(resumed.id);
  await until(()=>discord.in(post).some(message=>message.content.includes('작업하고 있지 않습니다')),'stop answer');

  // After a restart the post still belongs to that child.
  await service.close();
  service=make();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:FORUM,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready again');
  say(post,'다시 확인해');
  await until(()=>agent.childMessages.length===3,'message after restart');
  expect(agent.childMessages[2]).toMatchObject({sessionId:child.sessionId,message:'다시 확인해'});
  // The child now has a working run (the one this message steered into): 🛑 stops it.
  expect(running.state).toBe('running');
  const target=discord.in(post).at(-1)!;
  const messageId=[...discord.messages.entries()].find(([,value])=>value===target)![0];
  discord.send(0,'MESSAGE_REACTION_ADD',{user_id:STRANGER,channel_id:post,message_id:messageId,guild_id:GUILD,emoji:{name:'🛑'}});
  await settle();
  expect(agent.cancels).toHaveLength(1);
  discord.send(0,'MESSAGE_REACTION_ADD',{user_id:OWNER,channel_id:post,message_id:messageId,guild_id:GUILD,emoji:{name:'🛑'}});
  await until(()=>agent.cancels.length===2,'reaction stop');
  expect(agent.cancels[1]).toBe(running.id);
  await until(()=>discord.in(post).some(message=>message.content==='🛑 하위 에이전트를 멈췄습니다.'),'stopped answer');
 });

 it('keeps the post of a child that continues under its working parent: no second post, its progress goes on there',async()=>{
  say(POST,'작업');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  const child=agent.spawn(main,'조사');
  await until(()=>posts().length===1,'post');
  const post=posts()[0]!.id;
  agent.end(child,'succeeded','조사 끝');
  await until(()=>posts()[0]!.name.startsWith('✅'),'child done');
  const again=say(post,'하나 더 조사해');
  await until(()=>agent.childMessages.length===1,'resume');
  const resumed=[...agent.runs.values()].filter(run=>run.sessionId===child.sessionId).at(-1)!;
  // The parent's view sees the continuation as its child again.
  agent.emit(resumed,'run.started',{model:'m'});
  agent.emit(resumed,'message.delta',{text:'추가 조사 중'});
  await until(()=>live(post).includes('추가 조사 중'),'progress in the same post');
  expect(posts()).toHaveLength(1);
  expect(live(post)).toContain('↩️ **하위 에이전트** 이어서 실행');
  await until(()=>posts()[0]!.name==='⚡ 하위 에이전트 · 조사','running again');
  agent.end(resumed,'succeeded','추가 끝');
  await until(()=>discord.reactionsOn.get(again)?.has('✅')===true,'final reaction on the message');
  agent.end(main,'succeeded','끝');

 },15000);

 it('falls back to showing children in the post when Discord refuses the sibling post',async()=>{
  discord.refuseForumPosts=true;
  say(POST,'작업');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  agent.spawn(main,'조사');
  await until(()=>live(POST).includes('🤖 **하위 에이전트** #1 시작'),'child shown in the post');
  expect(posts()).toHaveLength(0);
  expect(problems.some(problem=>problem.includes('포럼에 하위 에이전트 게시물을 만들지 못해'))).toBe(true);
  agent.end(main,'succeeded','끝');
 });

 it('creates the missing AgentOS tags only when the owner allows it, and works without tags otherwise',async()=>{
  discord.channelInfo.get(FORUM)!.tags=[{id:tag.bug,name:'버그'}];
  say(POST,'첫 작업');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  let main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  agent.spawn(main,'하나');
  await until(()=>posts().length===1,'post without tags');
  expect(posts()[0]!.tags).toEqual([]);
  expect(discord.channelPatches.some(item=>Array.isArray(item.body.available_tags))).toBe(false);
  agent.end(main,'succeeded','끝');
  await until(()=>discord.channelInfo.get(POST)!.name.startsWith('✅'),'done');
  // The owner switches discord.forumTags on: the forum gets AgentOS's tags (its own kept), and new posts carry them.
  await store.set(forumSettingsFile,JSON.stringify({forumTags:true}));
  await service.close();
  service=make();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:FORUM,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready again');
  agent.newMain();
  discord.channelInfo.set('6363636363',{guild:GUILD,name:'두 번째',type:11,parent:FORUM});
  say('6363636363','두 번째 작업');
  await until(()=>agent.listeners.has(agent.main.id),'second watch');
  main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  agent.spawn(main,'둘');
  await until(()=>posts().length===2,'second post');
  const names=discord.channelInfo.get(FORUM)!.tags!.map(item=>item.name);
  expect(names).toEqual(['버그','에이전트','하위','워크트리','진행 중','완료','실패']);
  const byName=new Map(discord.channelInfo.get(FORUM)!.tags!.map(item=>[item.name,item.id]));
  expect(posts()[1]!.tags).toEqual([byName.get('하위'),byName.get('진행 중')]);
  agent.end(main,'succeeded','끝');
 });

 it('shows a worktree child with its branch, and its changes and commits when it ends',async()=>{
  say(POST,'워크트리 작업');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  const child=agent.run(randomUUID(),main.id,'coding');
  agent.emit(main,'tool.start',{toolCallId:'w1',name:'spawn_agent',input:{role:'coding',task:'병렬 수정',isolation:'worktree'}});
  agent.emit(child,'run.worktree',{mode:'git',state:'active',branch:'agentos/fix-1234',dir:'/tmp/wt/1234',repo:'/repo',base:'abc',snapshot:false,files:0,insertions:0,deletions:0,commits:[]});
  agent.emit(child,'run.started',{model:'m'});
  await until(()=>posts().length===1,'post');
  const post=posts()[0]!.id;
  expect(discord.messages.get(post)!.content).toContain('🌿 워크트리: 브랜치 `agentos/fix-1234` · `/tmp/wt/1234`');
  agent.emit(child,'run.worktree',{mode:'git',state:'finished',branch:'agentos/fix-1234',dir:'/tmp/wt/1234',repo:'/repo',base:'abc',snapshot:false,files:3,insertions:10,deletions:2,commits:[{sha:'0123456789ab',subject:'고친 내용'}]});
  agent.end(child,'succeeded','고쳤습니다');
  await until(()=>live(post).includes('변경 파일 3개 (+10 −2), 커밋 1개'),'worktree summary');
  expect(live(post)).toContain('`01234567` 고친 내용');
  agent.end(main,'succeeded','끝');
 });

 it('leaves an ordinary channel as it was: a child thread under the channel, and a note in that thread',async()=>{
  say(CHANNEL,'일반 채널 작업');
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  agent.spawn(main,'하위 작업');
  await until(()=>discord.threads.length===1,'thread');
  const thread=discord.threads[0]!;
  expect(thread.parent).toBe(CHANNEL);
  const created=discord.requests.find(request=>request.path==='/channels/'+CHANNEL+'/threads')!;
  expect(created.body).toMatchObject({type:11});
  expect(created.body).not.toHaveProperty('message');
  await until(()=>discord.in(thread.id).some(message=>message.content.startsWith('🤖 **하위 에이전트** #1 시작')),'start message');
  agent.end(main,'succeeded','끝');
  await until(()=>discord.in(CHANNEL).some(message=>message.content==='끝'),'answer');
  // The channel itself is never renamed, and a message in the child's thread is answered with the usual note.
  expect(discord.renames.some(item=>item.id===CHANNEL)).toBe(false);
  discord.send(0,'MESSAGE_CREATE',{id:'8888888888888',channel_id:thread.id,guild_id:GUILD,content:'<@'+BOT+'> 이것도',author:{id:OWNER},mentions:[{id:BOT}]});
  await until(()=>discord.in(thread.id).some(message=>message.content.includes('원래 채널')),'thread note');
  expect(agent.childMessages).toHaveLength(0);
 });

 it('gives children of a conversation in a text channel\'s thread sibling threads in that channel, managed like posts',async()=>{
  // Without a channel list the bot answers mentions anywhere, also in a thread of a text channel.
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[]});
  await until(()=>service.status().state==='ready','ready');
  discord.channelInfo.set(TEXT_THREAD,{guild:GUILD,name:'스레드 대화',type:11,parent:CHANNEL});
  discord.send(0,'MESSAGE_CREATE',{id:'9191919191919',channel_id:TEXT_THREAD,guild_id:GUILD,content:'<@'+BOT+'> 스레드에서 작업',author:{id:OWNER},mentions:[{id:BOT}]});
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  const child=agent.spawn(main,'옆 스레드 작업');
  await until(()=>discord.threads.length===1,'sibling thread');
  const sibling=discord.threads[0]!;
  expect(sibling.parent).toBe(CHANNEL);
  await until(()=>discord.in(sibling.id).some(message=>message.content.includes('상위 대화 <#'+TEXT_THREAD+'>')),'intro with the parent link');
  // The conversation's own thread is not renamed (only forum posts are).
  expect(discord.renames.some(item=>item.id===TEXT_THREAD)).toBe(false);
  discord.send(0,'MESSAGE_CREATE',{id:'9292929292929',channel_id:sibling.id,guild_id:GUILD,content:'<@'+BOT+'> 이것도 해',author:{id:OWNER},mentions:[{id:BOT}]});
  await until(()=>agent.childMessages.length===1,'child message');
  expect(agent.childMessages[0]).toMatchObject({sessionId:child.sessionId,message:'이것도 해'});
  agent.end(main,'succeeded','끝');
 });
});

describe('conversation titles on forum posts and threads',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:BoardAgent,service:DiscordChannelService;
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-forum-titles-'));store=new PrivateStore(directory);await store.initialize();
  agent=new BoardAgent();
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(FORUM,{guild:GUILD,name:'에이전트-보드',type:15,tags:forumTags.map(item=>({...item}))});
  // A post the owner made himself, with a title of his own.
  discord.channelInfo.set(POST,{guild:GUILD,name:'1',type:11,parent:FORUM,applied:[]});
  discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'일반',type:0});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,threadTitleWaitMs:300,titleWaitMs:0,renameWindowMs:600});
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:FORUM,requireMention:false},{guildId:GUILD,channelId:CHANNEL,requireMention:false}]});
  await until(()=>service.status().state==='ready','ready');
 });
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<300;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const settle=(ms=200)=>new Promise(resolve=>setTimeout(resolve,ms));
 const say=(channel:string,content:string)=>{discord.send(0,'MESSAGE_CREATE',{id:String(Math.floor(Math.random()*1e15)+1e15),channel_id:channel,guild_id:GUILD,content,author:{id:OWNER},mentions:[]});};
 const named=(id:string)=>discord.renames.filter(item=>item.id===id&&item.status===200).map(item=>item.name);
 const nameOf=(id:string)=>discord.channelInfo.get(id)!.name;
 const start=async(text='아아')=>{say(POST,text);await until(()=>agent.listeners.has(agent.main.id),'watch');agent.emit(agent.main,'run.started',{model:'m'});return agent.main;};

 it('names the owner\'s own post with the conversation title and its state, and renames it as the state changes within Discord\'s limit',async()=>{
  const main=await start();
  // The title comes within the short wait: the post starts with it, no rename is spent on the owner's "1".
  agent.emit(main,'session.titled',{title:'인사만 있는 대화'});
  await until(()=>nameOf(POST)==='⚡ 진행 중 · 인사만 있는 대화','title with the running state');
  expect(named(POST)).toEqual(['⚡ 진행 중 · 인사만 있는 대화']);
  // The web changed the title meanwhile (a later event): the end state carries the newest one, as the second and last rename of the window.
  agent.emit(main,'session.titled',{title:'포럼 제목 테스트'});
  agent.emit(main,'message.final',{text:'안녕하세요'});agent.end(main,'succeeded','안녕하세요');
  await until(()=>nameOf(POST)==='✅ 완료 · 포럼 제목 테스트','final title');
  expect(named(POST)).toEqual(['⚡ 진행 중 · 인사만 있는 대화','✅ 완료 · 포럼 제목 테스트']);
  // A title written after the run (the web chat list changes with it) is shown too, when the window gives a rename back.
  agent.setTitle(POST,'나중에 바뀐 제목');
  await until(()=>nameOf(POST)==='✅ 완료 · 나중에 바뀐 제목','late title');
  expect(discord.renames.every(item=>item.name.length<=100)).toBe(true);
 },20000);

 it('takes the owner\'s own rename of the post as the conversation title, without the state icon, and does not answer its own renames',async()=>{
  const main=await start();
  agent.emit(main,'session.titled',{title:'자동 제목'});
  await until(()=>nameOf(POST)==='⚡ 진행 중 · 자동 제목','auto title');
  // Discord tells the bot about its own change too: that is not a person's rename.
  discord.send(0,'THREAD_UPDATE',{id:POST,type:11,guild_id:GUILD,parent_id:FORUM,name:'⚡ 진행 중 · 자동 제목'});
  await settle();
  expect(agent.renamed).toEqual([]);
  // The owner renames it; the status he left is dropped.
  discord.send(0,'THREAD_UPDATE',{id:POST,type:11,guild_id:GUILD,parent_id:FORUM,name:'⚡ 진행 중 · 내가 정한 제목'});
  await until(()=>agent.renamed.length===1,'rename taken');
  expect(agent.renamed[0]).toEqual({externalRef:POST,title:'내가 정한 제목'});
  // The post shows his title with its state again (the new title is the conversation's, which the web list shows).
  agent.end(main,'succeeded','끝');
  await until(()=>nameOf(POST)==='✅ 완료 · 내가 정한 제목','state after his title');
  // That change of AgentOS is not taken for another rename of his.
  discord.send(0,'THREAD_UPDATE',{id:POST,type:11,guild_id:GUILD,parent_id:FORUM,name:'✅ 완료 · 내가 정한 제목'});
  await settle();
  expect(agent.renamed).toHaveLength(1);
 });

 it('tells once in the post that the bot needs Manage Threads when Discord refuses the rename, and does not try again',async()=>{
  discord.refuseRenames=true;
  const main=await start();
  agent.emit(main,'session.titled',{title:'권한 없는 제목'});
  await until(()=>discord.in(POST).some(message=>message.content.includes('스레드 관리')),'notice');
  agent.emit(main,'session.titled',{title:'또 다른 제목'});
  agent.end(main,'succeeded','끝');
  await settle(400);
  expect(discord.renames.filter(item=>item.id===POST&&item.status===403)).toHaveLength(1);
  expect(discord.in(POST).filter(message=>message.content.includes('스레드 관리'))).toHaveLength(1);
  expect(nameOf(POST)).toBe('1');
 });

 it('renames the public thread of a text channel with the title (never before it has one) and leaves the channel itself alone',async()=>{
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[]});
  await until(()=>service.status().state==='ready','ready');
  discord.channelInfo.set(TEXT_THREAD,{guild:GUILD,name:'스레드 대화',type:11,parent:CHANNEL});
  discord.send(0,'MESSAGE_CREATE',{id:'9191919191919',channel_id:TEXT_THREAD,guild_id:GUILD,content:'<@'+BOT+'> 안녕',author:{id:OWNER},mentions:[{id:BOT}]});
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  agent.emit(agent.main,'run.started',{model:'m'});
  await settle(450);
  expect(named(TEXT_THREAD)).toEqual([]);
  agent.emit(agent.main,'session.titled',{title:'안부 인사'});
  await until(()=>nameOf(TEXT_THREAD)==='⚡ 진행 중 · 안부 인사','thread title');
  expect(discord.renames.some(item=>item.id===CHANNEL)).toBe(false);
  agent.end(agent.main,'succeeded','끝');
 });

 it('does not touch a text channel\'s own name when a conversation there is titled',async()=>{
  discord.send(0,'MESSAGE_CREATE',{id:'9393939393939',channel_id:CHANNEL,guild_id:GUILD,content:'안녕',author:{id:OWNER},mentions:[]});
  await until(()=>agent.listeners.has(agent.main.id),'watch');
  agent.emit(agent.main,'run.started',{model:'m'});
  agent.emit(agent.main,'session.titled',{title:'일반 대화'});
  agent.end(agent.main,'succeeded','끝');
  await settle(450);
  expect(discord.renames).toEqual([]);
  expect(nameOf(CHANNEL)).toBe('일반');
 });
});

describe('forum board helpers',()=>{
 it('names a post by its state and recovers the owner title',()=>{
  expect(postName('running','로그인')).toBe('⚡ 진행 중 · 로그인');
  expect(postName('asked','로그인')).toBe('❓ 답 대기 · 로그인');
  expect(baseTitle('✅ 완료 · 로그인 · 2단계')).toBe('로그인 · 2단계');
  expect(baseTitle('⚡ 하위 에이전트 · 조사')).toBe('조사');
  expect(baseTitle('그냥 제목')).toBe('그냥 제목');
 });
 it('applies AgentOS tags in front of the owner\'s, at most five, and nothing when the forum has none',()=>{
  expect(appliedTags(forumTags,[tag.bug,tag.running],['agent','done'])).toEqual([tag.agent,tag.done,tag.bug]);
  expect(appliedTags([{id:tag.bug,name:'버그'}],[tag.bug],['agent'])).toBeNull();
  expect(appliedTags([...forumTags,{id:'7100001',name:'a'},{id:'7100002',name:'b'},{id:'7100003',name:'c'}],['7100001','7100002','7100003',tag.bug],['child','running'])).toHaveLength(5);
 });
 it('keeps one rename for the end state within the window',()=>{
  let now=0;
  const budget=new RenameBudget(600_000,2,()=>now);
  expect(budget.wait('p',1)).toBe(0);
  budget.used('p');
  expect(budget.wait('p',1)).toBeGreaterThan(0);
  expect(budget.wait('p',0)).toBe(0);
  budget.used('p');
  expect(budget.wait('p',0)).toBe(600_000);
  now=600_000;
  expect(budget.wait('p',1)).toBe(0);
 });
});
