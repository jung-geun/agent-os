import Fastify from 'fastify';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEvent,NativeRequester,NativeRole,NativeRunState} from '@agent-os/contracts/native-agent';
import type {ProjectDiscordForumProblem} from '@agent-os/contracts/projects';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {handoverIntro,parseChannelSpec,taskForumName,type DiscordProjectHost,type ProjectChannelLink,type ProjectChannelResolver} from '../../apps/control/src/discord-projects.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {ProjectDiscordLinks} from '../../apps/control/src/project-discord.ts';
import {installProjects} from '../../apps/control/src/project-tools.ts';
import {registerProjectRoutes} from '../../apps/control/src/projects-routes.ts';
import {BOT,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts,type Turn} from './native-model.ts';

/*
 * Projects in Discord (docs/orchestrators.md §11 D4, step O5; discord-projects.ts, project-discord.ts): a project's text channel is its
 * conversation, its forum "<channel>-task" (found, else created with the channel's permission overwrites) holds a post per worker and
 * per hand-over, a post somebody writes there is a work thread of the project, and the problems (no Manage Channels, no forums, a
 * deleted forum) are told once. Fake Discord; the agent side is driven by the test, then the real services end to end.
 */
const CATEGORY='4040404040',PCHAN='4141414141',MEMBER='555555555',STRANGER='777777777',OTHER='4242000001';
const overwrites=[{id:GUILD,type:0,allow:'0',deny:'1024'},{id:OWNER,type:1,allow:String(1024|2048),deny:'0'},{id:BOT,type:1,allow:String(1024|2048|(1<<13)),deny:'0'}];

interface Run {id:string;sessionId:string;parentRunId:string|null;role:NativeRole;finish:(value:NativeCompletion)=>void;done:Promise<NativeCompletion>}
/** The agent side: runs driven by the test, with the session subscription a project channel follows. */
class Agent implements NativeChannelGateway {
 readonly submits:Parameters<NativeChannelGateway['submitExternal']>[0][]=[];
 readonly listeners=new Map<string,(event:NativeEvent)=>void>();
 readonly sessions=new Map<string,Set<(event:NativeEvent)=>void>>();
 readonly runs=new Map<string,Run>();
 main!:Run;
 private seq=0;
 constructor(readonly projectSession:string){this.newMain();}
 newMain(){this.main=this.run(this.projectSession,null,'main');return this.main;}
 run(sessionId:string,parentRunId:string|null,role:NativeRole):Run{
  let finish!:(value:NativeCompletion)=>void;
  const done=new Promise<NativeCompletion>(resolve=>{finish=resolve;});
  const run={id:randomUUID(),sessionId,parentRunId,role,finish,done};
  this.runs.set(run.id,run);
  return run;
 }
 async submitExternal(input:Parameters<NativeChannelGateway['submitExternal']>[0]){this.submits.push(input);return {runId:this.main.id,state:'queued' as const,position:0};}
 async watch(runId:string,listener:(event:NativeEvent)=>void){this.listeners.set(runId,listener);return ()=>{if(this.listeners.get(runId)===listener)this.listeners.delete(runId);};}
 subscribe(sessionId:string,listener:(event:NativeEvent)=>void){const set=this.sessions.get(sessionId)??new Set();set.add(listener);this.sessions.set(sessionId,set);return ()=>{set.delete(listener);};}
 completion(runId:string){return this.runs.get(runId)!.done;}
 emit(run:Run,type:NativeEvent['type'],payload:Record<string,unknown>){
  const event:NativeEvent={seq:++this.seq,sessionId:run.sessionId,runId:run.id,parentRunId:run.parentRunId,role:run.role,type,payload,at:new Date().toISOString()};
  this.listeners.get(run.id)?.(event);
  if(run.parentRunId)this.listeners.get(run.parentRunId)?.(event);
  for(const listener of this.sessions.get(run.sessionId)??[])listener(event);
 }
 end(run:Run,state:NativeRunState,finalText:string|null){this.emit(run,'run.finished',{state});run.finish({state,finalText,errorMessage:null,question:null});}
 spawn(parent:Run,task:string){
  const child=this.run(randomUUID(),parent.id,'coding');
  this.emit(parent,'tool.start',{toolCallId:'s-'+child.id,name:'spawn_agent',input:{role:'coding',task}});
  this.emit(child,'run.started',{model:'claude-sonnet'});
  return child;
 }
}
/** The project side kept in memory: one project linked to PCHAN, managers only. */
class Host implements DiscordProjectHost {
 list:ProjectChannelLink[];
 readonly listeners=new Set<()=>void>();
 readonly forums:{forumId:string|null;problem:ProjectDiscordForumProblem|null}[]=[];
 readonly gone:string[]=[];
 readonly texts=new Map<string,string>();
 resolver:ProjectChannelResolver|undefined;
 on=true;
 constructor(sessionId:string,forumId:string|null=null,forumProblem:ProjectDiscordForumProblem|null=null){
  this.list=[{projectId:randomUUID(),slug:'agent-os',name:'agent os',sessionId,state:'active',access:'managers',guildId:GUILD,channelId:PCHAN,forumId,forumProblem}];
 }
 links(){return this.list;}
 onChange(listener:()=>void){this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};}
 taskForums(){return this.on;}
 async setForum(projectId:string,forumId:string|null,problem:ProjectDiscordForumProblem|null){const link=this.list.find(item=>item.projectId===projectId);if(link){link.forumId=forumId;link.forumProblem=problem;}this.forums.push({forumId,problem});}
 async channelGone(projectId:string){this.gone.push(projectId);this.list=this.list.filter(item=>item.projectId!==projectId);this.changed();}
 refusal(link:ProjectChannelLink,user:{userId:string;manager:boolean}){return link.access==='managers'&&!user.manager?'프로젝트 "'+link.name+'"에는 관리자만 말할 수 있습니다.':null;}
 async runText(runId:string){return this.texts.get(runId)??null;}
 attach(resolver:ProjectChannelResolver){this.resolver=resolver;}
 changed(){for(const listener of this.listeners)listener();}
}

const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<300;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
const settle=()=>new Promise(resolve=>setTimeout(resolve,150));

describe('a project\'s Discord channel and its "<channel>-task" forum',()=>{
 let discord:FakeDiscord,directory:string,store:PrivateStore,agent:Agent,host:Host,service:DiscordChannelService,problems:string[];
 const sessionId=randomUUID();
 const make=()=>{const made=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:5,threadTitleWaitMs:0,titleWaitMs:0,onError:error=>problems.push(error instanceof Error?error.message:String(error))});made.connectProjects(host);return made;};
 const start=async()=>{
  service=make();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER],allowedChannels:[]});
  await until(()=>service.status().state==='ready','ready');
 };
 /** Control restarts: a new service on the same store (the project side keeps its links). */
 const restart=async()=>{await service.close();service=make();await service.start();await until(()=>service.status().state==='ready','ready again');};
 beforeEach(async()=>{
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-projects-'));store=new PrivateStore(directory);await store.initialize();
  agent=new Agent(sessionId);host=new Host(sessionId);problems=[];
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(CATEGORY,{guild:GUILD,name:'프로젝트',type:4});
  discord.channelInfo.set(PCHAN,{guild:GUILD,name:'agent-os',type:0,parent:CATEGORY,overwrites});
  discord.channelInfo.set(OTHER,{guild:GUILD,name:'일반',type:0});
 });
 afterEach(async()=>{await service?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
 const say=(channel:string,content:string,user=OWNER)=>{
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  discord.send(0,'MESSAGE_CREATE',{id,channel_id:channel,guild_id:GUILD,content,author:{id:user},mentions:[]});
  return id;
 };
 const forumOf=()=>host.list[0]?.forumId;
 const said=(channel:string)=>discord.in(channel).map(message=>message.content).join('\n---\n');

 it('creates "<channel>-task" in the same category with the channel\'s overwrites and AgentOS tags, says so once, and only checks it after a restart',async()=>{
  await start();
  await until(()=>!!forumOf(),'the task forum');
  expect(discord.createdChannels).toHaveLength(1);
  const made=discord.createdChannels[0]!;
  expect(made).toMatchObject({guild:GUILD,status:201,body:{name:'agent-os-task',type:15,parent_id:CATEGORY,permission_overwrites:overwrites}});
  expect((made.body.available_tags as {name:string}[]).map(tag=>tag.name)).toEqual(expect.arrayContaining(['에이전트','하위','진행 중','완료','실패']));
  await until(()=>said(PCHAN).includes('<#'+forumOf()+'>을(를) 만들었습니다'),'the notice');
  // A restart (a new READY) looks at the forum it has; nothing is created again, nothing said again.
  await restart();
  await until(()=>discord.requests.filter(request=>request.method==='GET'&&request.path==='/channels/'+forumOf()).length>=1,'the check');
  await settle();
  expect(discord.createdChannels).toHaveLength(1);
  expect(discord.in(PCHAN).filter(message=>message.content.startsWith('🗂️'))).toHaveLength(1);
  expect(taskForumName('Agent OS')).toBe('agent-os-task');
 });

 it('uses a forum named "<channel>-task" that is already in the category instead of creating one',async()=>{
  discord.channelInfo.set('4343434343',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY});
  // The same name in another category is someone else's.
  discord.channelInfo.set('4444444444',{guild:GUILD,name:'agent-os-task',type:15});
  await start();
  await until(()=>forumOf()==='4343434343','the forum found');
  expect(discord.createdChannels).toEqual([]);
  await until(()=>said(PCHAN).includes('<#4343434343>을(를) 씁니다'),'the notice');
 });

 it('talks in the project channel without a mention: the project\'s conversation, workers as posts of the task forum with their state in the title',async()=>{
  host.list[0]!.forumId='4343434343';
  discord.channelInfo.set('4343434343',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY});
  await start();
  const asked=say(PCHAN,'결제 버그 고쳐줘');
  await until(()=>agent.listeners.has(agent.main.id),'the run followed');
  expect(agent.submits[0]).toMatchObject({externalRef:PCHAN,message:'결제 버그 고쳐줘'});
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  const worker=agent.spawn(main,'결제 API 수정');
  const posts=()=>discord.threads.filter(thread=>thread.parent==='4343434343');
  await until(()=>posts().length===1,'a worker post');
  const post=posts()[0]!;
  expect(post.created).toBe('⚡ 하위 에이전트 · 결제 API 수정');
  expect(discord.messages.get(post.id)!.content).toMatch(/^🤖 \*\*하위 에이전트\*\* #1 시작 · 상위 대화 <#4141414141>/);
  // Not a thread of the channel.
  expect(discord.requests.some(request=>request.path==='/channels/'+PCHAN+'/threads')).toBe(false);
  agent.emit(worker,'message.final',{text:'고쳤습니다'});agent.end(worker,'succeeded','고쳤습니다');
  agent.emit(main,'message.final',{text:'끝났습니다.'});agent.end(main,'succeeded','끝났습니다.');
  await until(()=>discord.in(PCHAN).some(message=>message.content==='끝났습니다.'&&(message.body.message_reference as {message_id?:string}|undefined)?.message_id===asked),'the answer in the channel');
  await until(()=>post.name.startsWith('✅'),'the worker post renamed');
  // The channel itself is never renamed for the conversation.
  expect(discord.renames.some(rename=>rename.id===PCHAN)).toBe(false);
  // A message in the worker's post steers that worker (the usual board), under the project's access.
  say(post.id,'테스트도 추가해',MEMBER);
  await until(()=>said(post.id).includes('관리자만'),'a member refused in the worker post');
 });

 it('takes a post somebody writes in the task forum as work of the project: shown in that post, which keeps its own name',async()=>{
  host.list[0]!.forumId='4343434343';
  discord.channelInfo.set('4343434343',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY,tags:[{id:'71000001',name:'에이전트'},{id:'71000003',name:'진행 중'},{id:'71000004',name:'완료'}]});
  discord.channelInfo.set('4545454545',{guild:GUILD,name:'테스트합니다',type:11,parent:'4343434343'});
  await start();
  const asked=say('4545454545','로그인 화면 고쳐줘');
  await until(()=>agent.listeners.has(agent.main.id),'the run followed');
  expect(agent.submits[0]!.externalRef).toBe(PCHAN);
  expect(agent.submits[0]!.message).toMatch(/^\[AgentOS\] 작업 포럼 게시물 "테스트합니다"\(Discord <#4545454545>\)에 쓴 메시지입니다[\s\S]*\n로그인 화면 고쳐줘$/);
  const main=agent.main;
  agent.emit(main,'run.started',{model:'m'});
  // The project conversation's title never replaces the post's name.
  agent.emit(main,'session.titled',{title:'프로젝트 · agent os'});
  await until(()=>discord.channelInfo.get('4545454545')!.name==='⚡ 진행 중 · 테스트합니다','the post shows it works');
  agent.emit(main,'message.final',{text:'고쳤습니다.'});agent.end(main,'succeeded','고쳤습니다.');
  await until(()=>discord.in('4545454545').some(message=>message.content==='고쳤습니다.'&&(message.body.message_reference as {message_id?:string}|undefined)?.message_id===asked),'the answer in the post');
  await until(()=>discord.channelInfo.get('4545454545')!.name==='✅ 완료 · 테스트합니다','done in the title');
  expect(discord.channelInfo.get('4545454545')!.applied).toEqual(['71000001','71000004']);
  expect(discord.in(PCHAN).some(message=>message.content==='고쳤습니다.')).toBe(false);
 });

 it('gives a hand-over its own post in the task forum and follows other work that started outside Discord in the channel',async()=>{
  host.list[0]!.forumId='4343434343';
  discord.channelInfo.set('4343434343',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY});
  await start();
  const handed=agent.run(sessionId,null,'main');
  host.texts.set(handed.id,'[AgentOS] 메인 오케스트레이터(대화 "메인")의 하달 #abcd1234:\n결제 API 고쳐줘\n둘째 줄\n\n[AgentOS] 진행·질문·완료는 project_report(assignmentId "x")로 메인에 알리세요.');
  agent.emit(handed,'run.queued',{position:0,requester:{kind:'orchestrator',sessionId:randomUUID(),runId:randomUUID(),on:{kind:'owner'}}});
  await until(()=>agent.listeners.has(handed.id),'the hand-over followed');
  const post=discord.threads.find(thread=>thread.parent==='4343434343')!;
  expect(post.created).toBe('⚡ 진행 중 · 하달 #abcd1234 · 결제 API 고쳐줘');
  expect(discord.messages.get(post.id)!.content).toMatch(/^📥 \*\*메인 대화의 하달\*\* #abcd1234 · 프로젝트 채널 <#4141414141>\n> 결제 API 고쳐줘\n> 둘째 줄/);
  await until(()=>said(PCHAN).includes('📥 하달 작업 → <#'+post.id+'>'),'the link in the channel');
  agent.emit(handed,'message.final',{text:'하달 완료'});agent.end(handed,'succeeded','하달 완료');
  await until(()=>discord.in(post.id).some(message=>message.content==='하달 완료'),'the answer in the hand-over post');
  // Work the web started: followed in the channel. A Discord message's own run (it has an origin) is not followed twice.
  const web=agent.run(sessionId,null,'main');
  agent.emit(web,'run.queued',{position:0,requester:{kind:'owner'}});
  await until(()=>agent.listeners.has(web.id),'the web run followed');
  agent.emit(web,'message.final',{text:'웹 작업 끝'});agent.end(web,'succeeded','웹 작업 끝');
  await until(()=>discord.in(PCHAN).some(message=>message.content==='웹 작업 끝'),'its answer in the channel');
  const discordRun=agent.run(sessionId,null,'main');
  agent.emit(discordRun,'run.queued',{position:0,origin:{kind:'guild',channelId:PCHAN},requester:{kind:'discord',userId:OWNER,manager:true}});
  await settle();
  expect(agent.listeners.has(discordRun.id)).toBe(false);
 });

 it('refuses an allowed member outside the project\'s access, ignores strangers, and keeps the channel on the project (no /new)',async()=>{
  await start();
  await until(()=>!!forumOf(),'the forum');
  say(PCHAN,'나도 일 시킬래',MEMBER);
  await until(()=>said(PCHAN).includes('🔒 프로젝트 "agent os"에는 관리자만'),'the refusal');
  say(PCHAN,'hello',STRANGER);
  say(PCHAN,'/new');
  await until(()=>said(PCHAN).includes('대화에 고정되어 있어'),'/new refused');
  await settle();
  expect(agent.submits).toEqual([]);
  // An ordinary channel keeps its rules: no list and no mention, nothing.
  say(OTHER,'여기는?');
  await settle();
  expect(agent.submits).toEqual([]);
 });

 it('never lets a guest talk to a project: with discord.guestAccess open a stranger is still ignored in its channel and posts',async()=>{
  const open=(access:'off'|'open')=>safety.update(state=>({...state,guest:{...state.guest,discord:{...state.guest.discord,access}}}));
  await open('open');
  try{
   host.list[0]!.forumId='4343434343';
   discord.channelInfo.set('4343434343',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY});
   discord.channelInfo.set('4545454545',{guild:GUILD,name:'질문',type:11,parent:'4343434343'});
   await start();
   say(PCHAN,'<@'+BOT+'> 안녕',STRANGER);
   say('4545454545','<@'+BOT+'> 안녕',STRANGER);
   await settle();
   expect(agent.submits).toEqual([]);
   // Elsewhere the guest rule is as before: a guest session of their own.
   discord.send(0,'MESSAGE_CREATE',{id:'1999999999999999',channel_id:OTHER,guild_id:GUILD,content:'<@'+BOT+'> 안녕',author:{id:STRANGER},mentions:[{id:BOT}]});
   await until(()=>agent.submits.length===1,'the guest elsewhere');
   expect(agent.submits[0]!.externalRef).toBe(OTHER+'#guest:'+STRANGER);
   expect(agent.submits[0]!.origin).toMatchObject({guest:true});
  }finally{await open('off');}
 });

 it('tells the channel once when the bot may not create the forum, retries a refused overwrite copy limited to its own permissions, and says when the server has no forums',async()=>{
  // The channel allows a role Manage Messages, which the bot cannot grant: the copy is retried without it, the lock kept.
  discord.channelInfo.set(PCHAN,{guild:GUILD,name:'agent-os',type:0,parent:CATEGORY,overwrites:[...overwrites,{id:'888888888',type:0,allow:String(1<<13),deny:'0'}]});
  discord.overwriteBits=BigInt(1024|2048|(1<<6)|(1<<14)|(1<<15)|(1<<16))|(1n<<35n)|(1n<<38n);
  await start();
  await until(()=>!!forumOf(),'the forum after the retry');
  expect(discord.createdChannels.map(item=>item.status)).toEqual([403,201]);
  const second=discord.createdChannels[1]!.body.permission_overwrites as {id:string;allow:string;deny:string}[];
  expect(second.find(item=>item.id===GUILD)).toMatchObject({deny:'1024'});
  expect(second.find(item=>item.id==='888888888')).toMatchObject({allow:'0'});
  await service.close();
  const forget=()=>{for(const [id,item] of discord.channelInfo)if(item.name==='agent-os-task')discord.channelInfo.delete(id);};
  // No Manage Channels: said once, kept across a restart.
  forget();host=new Host(sessionId);discord.refuseChannelCreate=true;discord.createdChannels.length=0;
  await start();
  await until(()=>host.list[0]!.forumProblem==='denied','denied');
  await until(()=>said(PCHAN).includes('채널 관리" 권한이 없습니다'),'the notice');
  await restart();
  await until(()=>discord.createdChannels.length>=4,'tried again after the restart');
  await settle();
  expect(discord.in(PCHAN).filter(message=>message.content.includes('채널 관리" 권한이 없습니다'))).toHaveLength(1);
  // The project still talks in its channel; its workers fall back to threads of the channel.
  say(PCHAN,'계속 진행');
  await until(()=>agent.submits.length===1,'the message taken');
  await service.close();
  forget();host=new Host(sessionId);discord.refuseChannelCreate=false;discord.forumsUnsupported=true;
  await start();
  await until(()=>host.list[0]!.forumProblem==='unsupported','unsupported');
  await until(()=>said(PCHAN).includes('커뮤니티 서버가 아님'),'the notice');
 },30_000);

 it('says once in the channel when its forum is deleted, unlinks a deleted channel, and forgets an unlinked one',async()=>{
  host.list[0]!.forumId='4343434343';
  discord.channelInfo.set('4343434343',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY});
  await start();
  await until(()=>discord.requests.some(request=>request.path==='/channels/4343434343'),'the check');
  discord.channelInfo.delete('4343434343');
  discord.send(0,'CHANNEL_DELETE',{id:'4343434343',type:15,guild_id:GUILD});
  await until(()=>host.list[0]!.forumProblem==='deleted'&&host.list[0]!.forumId===null,'the forum forgotten');
  await until(()=>said(PCHAN).includes('작업 기록 포럼이 삭제되어'),'the notice');
  // A rename of the channel: its (re-made) forum follows while it has AgentOS's name.
  discord.channelInfo.set('4646464646',{guild:GUILD,name:'agent-os-task',type:15,parent:CATEGORY});
  host.list[0]!.forumId='4646464646';host.list[0]!.forumProblem=null;
  await restart();
  await until(()=>discord.requests.some(request=>request.method==='GET'&&request.path==='/channels/4646464646'),'checked');
  discord.channelInfo.get(PCHAN)!.name='agent-os-v2';
  discord.send(0,'CHANNEL_UPDATE',{id:PCHAN,type:0,guild_id:GUILD,name:'agent-os-v2'});
  await until(()=>discord.channelInfo.get('4646464646')!.name==='agent-os-v2-task','the forum renamed');
  discord.send(0,'CHANNEL_DELETE',{id:PCHAN,type:0,guild_id:GUILD});
  await until(()=>host.gone.length===1,'the project unlinked');
  say(PCHAN,'아직 있나요?');
  await settle();
  expect(agent.submits).toEqual([]);
 });

 it('reads the channel option and the hand-over text',()=>{
  expect(parseChannelSpec('none')).toEqual({kind:'none'});
  expect(parseChannelSpec('123456789')).toEqual({kind:'existing',channelId:'123456789'});
  expect(parseChannelSpec('new:31313131:40404040')).toEqual({kind:'new',guildId:'31313131',categoryId:'40404040'});
  expect(()=>parseChannelSpec('newer')).toThrow();
  expect(handoverIntro({text:'그냥 일',channelId:PCHAN}).title).toBe('하달 · 그냥 일');
 });
});

const sonnet:z.infer<typeof ModelSpec>={...nativeSpec,id:'claude-sonnet-4-5',name:'Claude Sonnet 4.5'};
const opus:z.infer<typeof ModelSpec>={...nativeSpec,id:'claude-opus-4-5',name:'Claude Opus 4.5'};

describe('projects linked to Discord channels (real services)',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,agent:NativeAgentService,projects:ProjectService,links:ProjectDiscordLinks,channel:DiscordChannelService,workspace:string;
 let handler:((request:ModelStreamRequest)=>Turn)|undefined;
 const owner={requester:{kind:'owner'} as NativeRequester,role:'owner' as const};
 beforeEach(async()=>{
  f=await integrationFixture();
  workspace=join(f.config.home,'native-workspace');await mkdir(join(workspace,'app'),{recursive:true});
  handler=undefined;
  const model=scriptedModel(request=>handler?.(request)??({text:systemPromptOf(request).includes('task orchestrator of project')?'프로젝트 오케스트레이터: '+(userTexts(request).at(-1)??'').slice(-20):'메인'}),[sonnet,opus]);
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();
  await agent.updateConfig({enabled:true,connectionId,model:sonnet.id,restrictToWorkspace:false});
  discord=new FakeDiscord();await discord.listen();
  discord.guildNames.set(GUILD,'팀 서버');
  discord.channelInfo.set(CATEGORY,{guild:GUILD,name:'프로젝트',type:4});
  discord.channelInfo.set(PCHAN,{guild:GUILD,name:'agent-os',type:0,parent:CATEGORY,overwrites});
  channel=new DiscordChannelService(f.store,agent,{apiBase:discord.apiBase,editGapMs:5,threadTitleWaitMs:0,titleWaitMs:0});
  agent.discordManager=id=>channel.isManager(id);
  agent.chatRoster=platform=>platform==='discord'?{isAllowed:id=>channel.status().allowedUserIds.includes(id),isManager:id=>channel.isManager(id)}:undefined;
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();
  links=new ProjectDiscordLinks({db:f.db,projects,store:f.store,audit:async()=>{}});
  await links.start();
  channel.connectProjects(links);
  installProjects(agent,projects,links);
  await channel.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER,MEMBER],managerUserIds:[OWNER],allowedChannels:[]});
  await until(()=>channel.status().state==='ready','ready');
 },60000);
 afterEach(async()=>{await channel?.close();projects?.close();await agent?.close();await discord?.close();await f?.close();},60000);

 it('binds the project conversation to its channel, creates the forum, answers there, and unlinks back to the web',async()=>{
  // The channel had a conversation of its own: it is detached (kept), the project's takes its place.
  const before=await agent.submitExternal({channel:'discord',externalRef:PCHAN,title:'예전',message:'예전 대화',idempotencyKey:'old-1'});
  await agent.completion(before.runId,AbortSignal.timeout(20_000));
  const project=await projects.create({name:'agent os',workDir:join(workspace,'app')},owner);
  await expect(links.link(project.id,PCHAN,{requester:{kind:'discord',userId:MEMBER,manager:false},role:'member'})).rejects.toMatchObject({code:'forbidden'});
  const linked=await links.link(project.id,PCHAN,owner);
  expect(linked.text).toContain('<#'+PCHAN+'>');
  expect(linked.project.discord).toMatchObject({guildId:GUILD,channelId:PCHAN});
  const [session]=await f.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${project.sessionId}`;
  expect(session).toEqual({channel:'discord',external_ref:PCHAN});
  const [old]=await f.db.sql`SELECT s.external_ref FROM native_sessions s JOIN native_runs r ON r.session_id=s.id WHERE r.id=${before.runId}`;
  expect(String(old!.external_ref)).toMatch(new RegExp('^'+PCHAN+'#archived:'));
  await until(()=>discord.createdChannels.length===1,'the forum');
  await until(()=>!!links.links()[0]?.forumId,'the forum kept');
  expect((await projects.get(project.id)).discord?.forumId).toBe(links.links()[0]!.forumId);
  expect((await f.db.sql`SELECT name FROM aos_migrations WHERE name='0041_project_channels.sql'`).length).toBe(1);
  const [row]=await f.db.sql`SELECT discord_forum_id FROM projects WHERE id=${project.id}`;
  expect(row!.discord_forum_id).toBe(links.links()[0]!.forumId);
  // A message there goes to the project's orchestrator, and its answer comes back to the channel.
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  discord.send(0,'MESSAGE_CREATE',{id,channel_id:PCHAN,guild_id:GUILD,content:'상태 알려줘',author:{id:OWNER},mentions:[]});
  await until(()=>discord.in(PCHAN).some(message=>message.content.startsWith('프로젝트 오케스트레이터:')),'the orchestrator\'s answer');
  const [run]=await f.db.sql`SELECT session_id FROM native_runs WHERE prompt LIKE '%상태 알려줘%'`;
  expect(run!.session_id).toBe(project.sessionId);
  // A member is refused (managers-only project).
  discord.send(0,'MESSAGE_CREATE',{id:String(Number(id)+1),channel_id:PCHAN,guild_id:GUILD,content:'나도',author:{id:MEMBER},mentions:[]});
  await until(()=>discord.in(PCHAN).some(message=>message.content.includes('관리자만')),'the refusal');
  // Another project may not take the same channel.
  const second=await projects.create({name:'other',workDir:join(workspace,'app')},owner);
  await expect(links.link(second.id,PCHAN,owner)).rejects.toMatchObject({code:'conflict'});
  // Unlinked: the conversation is the web's again.
  const unlinked=await links.link(project.slug,'none',owner);
  expect(unlinked.project.discord).toBeNull();
  const [after]=await f.db.sql`SELECT channel,external_ref FROM native_sessions WHERE id=${project.sessionId}`;
  expect(after).toEqual({channel:'console',external_ref:null});
  expect(links.links()).toEqual([]);
 },60000);

 it('creates a private channel for a project when asked (new), visible to the bot and the managers',async()=>{
  const project=await projects.create({name:'새 프로젝트',slug:'new-proj',workDir:join(workspace,'app')},owner);
  const linked=await links.link(project.id,'new:'+GUILD+':'+CATEGORY,owner);
  const made=discord.createdChannels.find(item=>item.body.type===0)!;
  expect(made.body).toMatchObject({name:'new-proj',type:0,parent_id:CATEGORY});
  const lock=made.body.permission_overwrites as {id:string;type:number;allow:string;deny:string}[];
  expect(lock.find(item=>item.id===GUILD)).toMatchObject({deny:'1024'});
  expect(lock.map(item=>item.id)).toEqual(expect.arrayContaining([BOT,OWNER]));
  expect(lock.map(item=>item.id)).not.toContain(MEMBER);
  expect(linked.project.discord?.channelId).toBe(discord.channelInfo.size&&[...discord.channelInfo].find(([,item])=>item.name==='new-proj')![0]);
  // Its forum follows, named after it, with its lock.
  await until(()=>discord.createdChannels.some(item=>item.body.name==='new-proj-task'),'its forum');
 },60000);
 it('links from the main agent\'s project tool (update) and from the web routes (create with a channel, unlink)',async()=>{
  const project=await projects.create({name:'tooling',workDir:join(workspace,'app')},owner);
  let step=0;
  handler=request=>{
   if(systemPromptOf(request).includes('task orchestrator of project'))return {text:'ok'};
   step++;
   if(step===1)return {tools:[{name:'enable_tools',args:{names:['project']}}]};
   if(step===2)return {tools:[{name:'project',args:{action:'update',project:'tooling',discordChannel:PCHAN}}]};
   return {text:'연결했습니다'};
  };
  const main=(await agent.createSession({title:'메인'})).id;
  const run=await agent.submit(main,{message:'tooling 프로젝트를 agent-os 채널에 연결해줘',idempotencyKey:'k-link'});
  expect((await agent.completion(run.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect((await projects.get(project.id)).discord?.channelId).toBe(PCHAN);
  // The web (owner only): unlink, then a new project created with the channel.
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const signed=async()=>f.owner;
  registerProjectRoutes(app,{projects,auth:{ownerPrincipal:signed,requireOwnerMutation:signed},discord:links});
  const base=await app.listen({host:'127.0.0.1',port:0});
  try{
   const call=async(path:string,body:unknown)=>{const response=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:response.status,json:await response.json() as Record<string,unknown>};};
   expect(await call('/api/projects/tooling/discord',{channel:'none'})).toMatchObject({status:200,json:{project:{discord:null}}});
   expect((await call('/api/projects/tooling/discord',{channel:'not-a-channel'})).status).toBe(422);
   const made=await call('/api/projects',{name:'web linked',workDir:join(workspace,'app'),discordChannel:PCHAN});
   expect(made).toMatchObject({status:201,json:{slug:'web-linked',discord:{channelId:PCHAN}}});
   // A channel the bot cannot see: the project is made, the reason given.
   const failed=await call('/api/projects',{name:'web missing',workDir:join(workspace,'app'),discordChannel:'4949494949'});
   expect(failed).toMatchObject({status:201,json:{slug:'web-missing',discord:null}});
   expect(String(failed.json.discordError)).toMatch(/볼 수 없습니다/);
  }finally{await app.close();}
 },60000);
});
