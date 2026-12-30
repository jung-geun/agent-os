import Fastify from 'fastify';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {ProjectDiscordView} from '@agent-os/contracts/projects';
import {ChannelDelivery} from '../../apps/control/src/channel-delivery.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {ProjectDiscordLinks} from '../../apps/control/src/project-discord.ts';
import {registerProjectRoutes} from '../../apps/control/src/projects-routes.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {installProjects} from '../../apps/control/src/project-tools.ts';
import {BOT,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts,type Turn} from './native-model.ts';

/*
 * One Discord channel is a project's main conversation (docs/orchestrators.md §14, project-discord.ts): the real services over a fake
 * Discord. What matters: the owner alone chooses, nobody new may act, nothing is posted anywhere else, nothing old is sent again,
 * nothing is lost over a restart, and no channel is ever created.
 */
const CATEGORY='4040404040',MAIN='4141414141',SIBLING='5656565656',CLOSED='5757575757',MEMBER='555555555',STRANGER='777777777';
const sonnet:z.infer<typeof ModelSpec>={...nativeSpec,id:'claude-sonnet-4-5',name:'Claude Sonnet 4.5'};
const opus:z.infer<typeof ModelSpec>={...nativeSpec,id:'claude-opus-4-5',name:'Claude Opus 4.5'};
const owner={requester:{kind:'owner'} as NativeRequester,role:'owner' as const};
const manager={requester:{kind:'discord',userId:OWNER,manager:true} as NativeRequester,role:'manager' as const};
const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<800;attempt++){if(await check()){return;}await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const settle=(ms=250)=>new Promise(resolve=>setTimeout(resolve,ms));
const isChild=(request:ModelStreamRequest)=>/(coding|task) agent started by AgentOS/.test(systemPromptOf(request));
const onUser=(request:ModelStreamRequest)=>(request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='user';
const inOrchestrator=(request:ModelStreamRequest)=>systemPromptOf(request).includes('task orchestrator of project');

describe('tarsus: a Discord channel as the main conversation of a project',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,agent:NativeAgentService,projects:ProjectService,links:ProjectDiscordLinks,channel:DiscordChannelService,workspace:string;
 let handler:((request:ModelStreamRequest)=>Turn|undefined)|undefined;
 const rules=[{guildId:GUILD,channelId:MAIN,requireMention:false},{guildId:GUILD,channelId:SIBLING,requireMention:false}];
 const connect=async()=>{
  channel=new DiscordChannelService(f.store,agent,{apiBase:discord.apiBase,editGapMs:5,threadTitleWaitMs:0,titleWaitMs:0});
  agent.discordManager=id=>channel.isManager(id);
  agent.chatRoster=platform=>platform==='discord'?{isAllowed:id=>channel.status().allowedUserIds.includes(id),isManager:id=>channel.isManager(id)}:undefined;
  links=new ProjectDiscordLinks({db:f.db,projects,store:f.store,audit:async()=>{},publicUrl:'https://agentos.example/'});
  await links.start();
  channel.connectProjects(links);
  agent.projectWorkerDone=item=>links.workerDone(item);
 };
 const ready=()=>until(()=>channel.status().state==='ready','ready');
 beforeEach(async()=>{
  f=await integrationFixture();
  workspace=join(f.config.home,'native-workspace');await mkdir(join(workspace,'app'),{recursive:true});
  handler=undefined;
  const model=scriptedModel(request=>handler?.(request)??{text:(inOrchestrator(request)?'본 대화: ':'일반: ')+(userTexts(request).at(-1)??'').slice(-24)},[sonnet,opus]);
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},projectWakeMs:100});
  // As main.ts wires it: the outbox that posts answers no live view did.
  agent.delivery=new ChannelDelivery(f.db);
  await agent.start();
  await agent.updateConfig({enabled:true,connectionId,model:sonnet.id,restrictToWorkspace:false});
  discord=new FakeDiscord();await discord.listen();
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(CATEGORY,{guild:GUILD,name:'프로젝트',type:4});
  for(const [id,name] of [[MAIN,'agent-os'],[SIBLING,'일반'],[CLOSED,'잠긴-채널']] as const)discord.channelInfo.set(id,{guild:GUILD,name,type:0,parent:CATEGORY});
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();
  await connect();
  installProjects(agent,projects,links);
  await channel.start();
  await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER],allowedChannels:rules});
  await ready();
 },60_000);
 afterEach(async()=>{await channel?.close();projects?.close();await agent?.close();await discord?.close();await f?.close();},60_000);

 const create=(name='agent os')=>projects.create({name,workDir:join(workspace,'app')},owner);
 const say=(where:string,text:string,user=OWNER,mention=false)=>discord.message(text,{channel_id:where,guild_id:GUILD,mentions:mention?[{id:BOT}]:[],author:{id:user}});
 const said=(where:string)=>discord.in(where).map(message=>message.content);
 const sessionOf=async(prompt:string)=>(await f.db.sql`SELECT session_id FROM native_runs WHERE instr(prompt,${prompt})>0`)[0]?.session_id;
 const place=async(id:string)=>(await f.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${id}`)[0];
 /** Nothing works any more: the next message starts a run of its own. */
 const idle=()=>until(async()=>!(await f.db.sql`SELECT id FROM native_runs WHERE state IN ('queued','running')`).length,'the runs to end');
 const ask=async(session:string,message:string)=>agent.completion((await agent.submit(session,{message,idempotencyKey:randomUUID()},{kind:'owner'})).runId);

 it('lets only the owner choose one usable text channel and creates nothing',async()=>{
  const project=await create(),other=await create('other');
  discord.channelInfo.set('6161616161',{guild:GUILD,name:'forum',type:15,parent:CATEGORY});
  await expect(links.link(project.id,MAIN,manager)).rejects.toMatchObject({code:'forbidden'});
  await expect(links.link(project.id,MAIN,{...owner,tool:{sessionId:randomUUID(),runId:randomUUID()}})).rejects.toMatchObject({code:'forbidden'});
  await expect(links.link(project.id,CATEGORY,owner)).rejects.toMatchObject({code:'invalid_input'});
  await expect(links.link(project.id,'6161616161',owner)).rejects.toMatchObject({code:'invalid_input'});
  await expect(links.link(project.id,CLOSED,owner)).rejects.toMatchObject({code:'invalid_input',message:expect.stringContaining('허용 채널')});
  expect(await links.view(project.id)).toMatchObject({discord:null,connected:false,state:expect.stringContaining('연결 안 됨')});
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof z.ZodError?reply.code(422).send({code:'invalid_input'}):error instanceof AppError?reply.code(error.status).send({code:error.code}):reply.code(500).send({}));
  const signed=async()=>f.owner;
  registerProjectRoutes(app,{projects,auth:{ownerPrincipal:signed,requireOwnerMutation:signed},discord:links});
  try{
   const post=(id:string,payload:object)=>app.inject({method:'POST',url:'/api/projects/'+id+'/discord',payload});
   expect((await post(project.id,{category:CATEGORY,confirm:true})).statusCode).toBe(422);
   expect((await post(project.id,{channel:MAIN})).json()).toMatchObject({project:{discord:{mainChannel:{id:MAIN,name:'agent-os'},categoryId:null,legacyChannelId:null}}});
   expect((await post(other.id,{channel:MAIN})).json()).toMatchObject({code:'conflict'});
   const view=ProjectDiscordView.parse((await app.inject({method:'GET',url:'/api/projects/'+other.id+'/discord'})).json());
   expect(view.channels.map(item=>[item.id,item.usable,item.projectName])).toEqual([[MAIN,true,'agent os'],[SIBLING,true,null],[CLOSED,false,null]]);
   // The same choice again says so and announces nothing twice.
   expect((await post(project.id,{channel:MAIN})).json()).toMatchObject({message:expect.stringContaining('이미')});
   expect(said(MAIN).filter(text=>text.startsWith('🔗'))).toHaveLength(1);
  }finally{await app.close();}
  expect(discord.createdChannels).toEqual([]);
  expect(said(SIBLING)).toEqual([]);
 },60_000);

 it('carries messages both ways under the same sender rules, and never sends earlier answers again',async()=>{
  const project=await create();
  expect((await ask(project.sessionId,'연결 전에 한 일')).state).toBe('succeeded');
  // As if it had ended a while ago: the delivery outbox looks a day back.
  await f.db.sql`UPDATE native_runs SET finished_at=${new Date(Date.now()-3600_000).toISOString()} WHERE session_id=${project.sessionId}`;
  await links.link(project.id,MAIN,owner);
  agent.delivery!.notify();
  say(MAIN,'나도 시킬래',MEMBER);say(MAIN,'모르는 사람',STRANGER);
  await until(()=>said(MAIN).some(text=>text.includes('🔒')),'the member refused');
  say(MAIN,'로그인 고쳐줘');
  await until(()=>said(MAIN).some(text=>text.startsWith('본 대화:')&&text.includes('로그인 고쳐줘')),'the answer');
  expect(await sessionOf('로그인 고쳐줘')).toBe(project.sessionId);
  expect(await sessionOf('나도 시킬래')).toBeUndefined();expect(await sessionOf('모르는 사람')).toBeUndefined();
  // From the web: the line and the answer.
  await idle();
  await ask(project.sessionId,'웹에서 물어봄');
  await until(()=>said(MAIN).some(text=>text.includes('🌐 웹에서 소유자: 웹에서 물어봄'))&&said(MAIN).some(text=>text.startsWith('본 대화:')&&text.includes('웹에서 물어봄')),'the web turn in the channel');
  await idle();
  // A hand-over from a main conversation, without any forum.
  const main=(await agent.createSession({title:'메인'})).id;
  await projects.assign(project.id,{message:'결제 API 정리'},{sessionId:main,runId:randomUUID(),on:{kind:'owner'}});
  await until(()=>said(MAIN).some(text=>text.includes('메인 대화의 하달로 시작된 작업')),'the hand-over');
  await settle(6_500);
  agent.delivery!.notify();await settle(500);
  expect(said(MAIN).some(text=>text.includes('연결 전에 한 일'))).toBe(false);
  expect(said(MAIN).filter(text=>text.startsWith('본 대화:')&&text.includes('로그인 고쳐줘'))).toHaveLength(1);
  expect(said(SIBLING)).toEqual([]);expect(discord.createdChannels).toEqual([]);
 },60_000);

 it('sets the channel\'s own conversation aside, keeps it apart from the project and gives it back',async()=>{
  say(MAIN,'예전 이야기');
  await until(()=>said(MAIN).some(text=>text.startsWith('일반:')),'the ordinary answer');
  const before=String(await sessionOf('예전 이야기'));
  const project=await create();
  await links.link(project.id,MAIN,owner);
  expect(await place(before)).toMatchObject({channel:'discord',external_ref:expect.stringMatching(new RegExp('^'+MAIN+'#archived:'))});
  // A message taken under the channel's old rules cannot slip into the project.
  await expect(agent.submitExternal({channel:'discord',externalRef:MAIN,title:'x',message:'늦게 온 말',idempotencyKey:'late',origin:{kind:'guild',guildId:GUILD,channelId:MAIN,userId:MEMBER}})).rejects.toMatchObject({code:'conflict'});
  // Nor can the project's conversation be taken to another channel, or another put in its place.
  expect((await agent.resumeChoices({channel:'discord',externalRef:SIBLING})).map(item=>item.id)).not.toContain(project.sessionId);
  await expect(agent.switchSession({channel:'discord',externalRef:SIBLING,sessionId:project.sessionId})).rejects.toMatchObject({code:'not_found'});
  await expect(agent.switchSession({channel:'discord',externalRef:MAIN,sessionId:before})).rejects.toMatchObject({code:'not_found'});
  say(MAIN,'/new');
  await until(()=>said(MAIN).some(text=>text.includes('대화에 고정되어 있어')),'/new refused');
  await links.link(project.id,SIBLING,owner);
  expect(await place(before)).toMatchObject({external_ref:MAIN});
  expect(await place(project.sessionId)).toMatchObject({external_ref:SIBLING});
  await idle();
  say(MAIN,'다시 여기서');
  await until(async()=>!!await sessionOf('다시 여기서'),'the old conversation');
  expect(await sessionOf('다시 여기서')).toBe(before);
  expect((await links.link(project.id,'none',manager)).project.discord).toBeNull();
  expect(await place(project.sessionId)).toEqual({channel:'console',external_ref:null});
  const posts=said(SIBLING).length;
  await ask(project.sessionId,'해제 뒤 웹 작업');
  await settle();
  expect(said(SIBLING)).toHaveLength(posts);
 },60_000);

 it('moves an existing category link to the chosen channel and leaves the other channels to their own conversations',async()=>{
  say(SIBLING,'채널 고유 이력');
  await until(()=>said(SIBLING).some(text=>text.startsWith('일반:')),'its own answer');
  const own=await sessionOf('채널 고유 이력');
  const project=await create();
  await f.db.sql`UPDATE projects SET discord_guild_id=${GUILD},discord_category_id=${CATEGORY} WHERE id=${project.id}`;
  await f.db.sql`UPDATE native_sessions SET channel='discord',external_ref=${'discord-category:'+CATEGORY} WHERE id=${project.sessionId}`;
  await links.start();
  expect(await links.view(project.id)).toMatchObject({connected:false,state:expect.stringContaining('본 대화 채널 없음')});
  // Until the owner chooses, it works as before: messages in, nothing of its own posted anywhere.
  say(SIBLING,'카테고리로 들어온 말');
  await until(()=>said(SIBLING).some(text=>text.startsWith('본 대화:')),'the category answer');
  await idle();await ask(project.sessionId,'조용한 웹 작업');await settle();
  expect([...said(MAIN),...said(SIBLING)].some(text=>text.includes('조용한 웹 작업'))).toBe(false);
  expect((await links.link(project.id,MAIN,owner)).text).toContain('카테고리 연결은 끝났습니다');
  say(SIBLING,'이제 각자 대화');
  await until(async()=>!!await sessionOf('이제 각자 대화'),'the sibling message');
  expect(await sessionOf('이제 각자 대화')).toBe(own);
  say(MAIN,'본 대화로');
  await until(async()=>await sessionOf('본 대화로')===project.sessionId,'the main message');
  expect(await sessionOf('카테고리로 들어온 말')).toBe(project.sessionId);
 },60_000);

 it('reports a detached worker once with a link, also when Discord was away and Control restarted',async()=>{
  const project=await create();
  await links.link(project.id,MAIN,owner);
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  handler=request=>{
   const last=userTexts(request).at(-1)??'';
   if(isChild(request)){return {hold:held,text:'영수증 12건 정리함'};}
   if(inOrchestrator(request)&&last.includes('나눠서')&&onUser(request)){return {tools:[{name:'spawn_agent',args:{role:'task',task:'영수증 정리'}}]};}
   return undefined;
  };
  await ask(project.sessionId,'나눠서 해줘');
  await channel.close();
  release();
  await until(async()=>(await links.pendingReports()).length===1,'the line recorded');
  await connect();await channel.start();await ready();
  const lines=()=>said(MAIN).filter(text=>text.startsWith('✅ **작업 완료**'));
  await until(()=>lines().length===1,'the line in the channel');
  expect(lines()[0]).toContain('영수증 12건 정리함');
  expect(lines()[0]).toMatch(/\[작업 대화 열기\]\(https:\/\/agentos\.example\/task-console\?session=[0-9a-f-]{36}\)/);
  await until(async()=>!(await links.pendingReports()).length,'recorded as sent');
  await channel.close();await connect();await channel.start();await ready();await settle(500);
  expect(lines()).toHaveLength(1);
  expect(said(SIBLING)).toEqual([]);
 },60_000);

 it('keeps the line of a channel that refuses it for the next try and still sends those of other projects',async()=>{
  const blocked=await create(),other=await create('other');
  await links.link(blocked.id,MAIN,owner);await links.link(other.id,SIBLING,owner);
  const done=(sessionId:string,title:string)=>links.workerDone({runId:randomUUID(),sessionId:randomUUID(),conversationId:sessionId,title,state:'succeeded',finalText:title+' 결과',errorMessage:null});
  discord.refuseMessagesIn.set(MAIN,403);
  await done(blocked.sessionId,'막힌 채널의 작업');await done(other.sessionId,'다른 프로젝트의 작업');
  await until(()=>said(SIBLING).some(text=>text.includes('다른 프로젝트의 작업')),'the other project\'s line');
  expect((await links.pendingReports()).map(item=>item.channelId)).toEqual([MAIN]);
  discord.refuseMessagesIn.delete(MAIN);
  await done(other.sessionId,'그다음 작업');
  await until(async()=>!(await links.pendingReports()).length,'the kept line sent');
  expect(said(MAIN).filter(text=>text.includes('막힌 채널의 작업'))).toHaveLength(1);
  expect(said(SIBLING).filter(text=>text.includes('다른 프로젝트의 작업'))).toHaveLength(1);
 },60_000);

 it('keeps a thread of the channel as a task conversation of the project and opens one of the web on request',async()=>{
  const project=await create();
  await links.link(project.id,MAIN,owner);
  const thread='7171717171',workerThread='7272727272';
  discord.channelInfo.set(thread,{guild:GUILD,name:'로그인 개편',type:11,parent:MAIN,owner:OWNER});
  discord.channelInfo.set(workerThread,{guild:GUILD,name:'작업자 진행',type:11,parent:MAIN,owner:BOT});
  say(thread,'나도 할래',MEMBER);
  await until(()=>said(thread).some(text=>text.includes('🔒')),'the member refused');
  say(thread,'여기서 로그인만');say(workerThread,'작업자 스레드의 말');
  await until(()=>said(thread).some(text=>text.startsWith('일반:')),'the answer in the thread');
  const task=String(await sessionOf('여기서 로그인만'));
  expect(task).not.toBe(project.sessionId);
  expect((await f.db.sql`SELECT project_id FROM project_sessions WHERE session_id=${task}`)[0]).toEqual({project_id:project.id});
  expect(await sessionOf('작업자 스레드의 말')).toBeUndefined();
  // A web task conversation: opened by the owner only, then in both places, and back on the web when the channel goes.
  const web=(await agent.createSession({title:'결제 정리'})).id;
  await expect(links.openThread(project.id,web,owner)).rejects.toMatchObject({code:'not_found'});
  await f.db.sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${web},${project.id})`;
  await expect(links.openThread(project.id,web,manager)).rejects.toMatchObject({code:'forbidden'});
  const opened=await links.openThread(project.id,web,owner);
  expect(await links.openThread(project.id,web,owner)).toEqual({threadId:opened.threadId,created:false});
  expect(discord.threads.filter(item=>item.id===opened.threadId)).toMatchObject([{parent:MAIN,name:'결제 정리'}]);
  say(opened.threadId,'스레드에서 이어서');
  await until(()=>said(opened.threadId).some(text=>text.includes('스레드에서 이어서')&&text.startsWith('일반:')),'the answer there');
  expect(await sessionOf('스레드에서 이어서')).toBe(web);
  // One that read the project's private records on the web stays there.
  const read=(await agent.createSession({title:'비공개로 읽음'})).id;
  await f.db.sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${read},${project.id})`;
  await f.db.sql`INSERT INTO project_private_contexts(session_id) VALUES(${read})`;
  await expect(links.openThread(project.id,read,owner)).rejects.toMatchObject({code:'conflict'});
  expect((await links.view(project.id)).conversations.map(item=>[item.id,item.threadId])).toEqual([[web,opened.threadId]]);
  await links.link(project.id,'none',owner);
  expect(await place(web)).toEqual({channel:'console',external_ref:null});
  expect(discord.createdChannels).toEqual([]);
 },60_000);

 it('brings the answer of a run that was under way when the channel was chosen, once',async()=>{
  const project=await create();
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  handler=request=>inOrchestrator(request)?{hold:held,text:'오래 걸린 답'}:undefined;
  const {runId}=await agent.submit(project.sessionId,{message:'오래 걸리는 일',idempotencyKey:randomUUID()},{kind:'owner'});
  await links.link(project.id,MAIN,owner);
  release();
  await agent.completion(runId);
  await until(()=>said(MAIN).includes('오래 걸린 답'),'the answer');
  await channel.close();await connect();await channel.start();await ready();await settle(6_500);
  expect(said(MAIN).filter(text=>text==='오래 걸린 답')).toHaveLength(1);
 },60_000);

 it('goes back to not connected when the channel is deleted in Discord',async()=>{
  const project=await create();
  await links.link(project.id,MAIN,owner);
  discord.channelInfo.delete(MAIN);
  discord.send(0,'CHANNEL_DELETE',{id:MAIN,type:0,guild_id:GUILD});
  await until(()=>!links.links().length,'unlinked');
  expect(await links.view(project.id)).toMatchObject({discord:null,connected:false});
  expect(await place(project.sessionId)).toEqual({channel:'console',external_ref:null});
 },60_000);
});
