import {TelegramChannelService} from '../../apps/control/src/telegram-channel.ts';
import {FakeTelegram,TELEGRAM_TOKEN as fakeTelegramCredential} from './fake-telegram.ts';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {Database} from '@agent-os/db';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {SlackChannelService} from '../../apps/control/src/slack-channel.ts';
import {MessengerProjects} from '../../apps/control/src/messenger-projects.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {channelProjectBrief,projectBrief,projectBriefMax} from '../../apps/control/src/project-brief.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {ProjectSidebarGroups} from '../../apps/control/src/project-sidebar.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {BOT,CHANNEL,GUILD,OWNER,TOKEN,FakeDiscord} from './fake-discord.ts';
import {FakeSlack,SLACK_APP_TOKEN,SLACK_BOT_TOKEN} from './fake-slack.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf} from './native-model.ts';

const actor={role:'owner',requester:{kind:'owner'}} as const;
const category='4242420001';
const discordPlace={platform:'discord',connectorId:BOT,teamId:GUILD,channelId:CHANNEL,name:'general',category:'agent-os',categoryId:category} as const;
const eventually=async(check:()=>Promise<unknown>)=>vi.waitFor(check,{timeout:3000,interval:25});

describe('messenger projects (fake servers only)',()=>{
 let f:IntegrationFixture,projects:ProjectService,messenger:MessengerProjects,workspace:string,agent:NativeAgentService;
 let discord:FakeDiscord|undefined,slack:FakeSlack|undefined,dc:DiscordChannelService|undefined,sc:SlackChannelService|undefined;
 let telegram:FakeTelegram|undefined,tc:TelegramChannelService|undefined;
 let model:ReturnType<typeof scriptedModel>;
 beforeEach(async()=>{
  telegram=undefined;tc=undefined;discord=undefined;slack=undefined;dc=undefined;sc=undefined;
  f=await integrationFixture();workspace=join(f.root,'work');await mkdir(workspace);
  model=scriptedModel(()=>({text:'기록된 결과입니다.'}));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace,restricted:true}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();messenger=new MessengerProjects(f.db,projects);agent.messengerProjects=messenger;agent.projectRunDefaults=id=>projects.runDefaultsFor(id);
 });
 afterEach(async()=>{await tc?.close();await telegram?.close();await dc?.close();await sc?.close();await discord?.close();await slack?.close();projects?.close();await agent?.close();await f?.close();});
 const rows=()=>f.db.sql`SELECT id,name,state FROM projects ORDER BY name`;
 async function session(ref:string|null,title='이전 대화'){
  const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref) VALUES(${id},${title},${ref?'discord':'console'},${ref})`;return id;
 }
 async function approve(){
  await eventually(async()=>expect((await messenger.list()).preview?.items.length).toBeGreaterThan(0));
  await messenger.approve((await messenger.list()).preview!.version);
 }
 async function openDiscord({listed=true,requireMention=false,users=[OWNER]}:{listed?:boolean;requireMention?:boolean;users?:string[]}={}){
  discord=new FakeDiscord();await discord.listen();discord.guildNames.set(GUILD,'서버');
  discord.channelInfo.set(category,{guild:GUILD,name:'dev',type:4});discord.channelInfo.set(CHANNEL,{guild:GUILD,name:'agent-os',type:0,parent:category});
  dc=new DiscordChannelService(f.store,agent,{apiBase:discord.apiBase,titleWaitMs:0,editGapMs:5});dc.connectMessengerProjects(messenger);
  await dc.update({enabled:true,token:TOKEN,botProfile:false,allowedUserIds:users,managerUserIds:[OWNER],allowedChannels:listed?[{guildId:GUILD,channelId:CHANNEL,requireMention}]:[]});
  await eventually(async()=>expect(dc!.status().state).toBe('ready'));
 }

 it('groups Discord channels by category and follows new channels and moves without changing admission',async()=>{
  await openDiscord({listed:false});
  const sibling='4242420991',oldCategory=category;
  const say=(id:string,text:string)=>discord!.message('<@'+BOT+'> '+text,{guild_id:GUILD,channel_id:id,mentions:[{id:BOT}]});
  const belongs=async(id:string)=> (await f.db.sql`SELECT s.id,ps.project_id FROM native_sessions s LEFT JOIN project_sessions ps ON ps.session_id=s.id WHERE s.external_ref=${id}`)[0];
  say(CHANNEL,'the first');
  await eventually(async()=>expect((await messenger.list()).preview?.items).toMatchObject([{name:'dev',action:'create'}]));
  expect(await rows()).toEqual([]);
  await approve();
  const [project]=await rows();
  discord!.channelInfo.set(sibling,{guild:GUILD,name:'added',type:0,parent:oldCategory});
  discord!.send(0,'CHANNEL_CREATE',{id:sibling,guild_id:GUILD,name:'added',type:0,parent_id:oldCategory});
  say(sibling,'new channel');
  await eventually(async()=>expect(await belongs(sibling)).toMatchObject({project_id:project!.id}));
  const previous=await belongs(sibling);
  discord!.channelInfo.set(sibling,{guild:GUILD,name:'added',type:0});
  discord!.send(0,'CHANNEL_UPDATE',{id:sibling,guild_id:GUILD,name:'added',type:0,parent_id:null});
  await eventually(async()=>expect(await belongs(sibling)).toBeUndefined());
  say(sibling,'after leaving');
  await eventually(async()=>expect(await belongs(sibling)).toMatchObject({project_id:null}));
  expect((await f.db.sql`SELECT project_id FROM project_sessions WHERE session_id=${String(previous!.id)}`)[0]?.project_id).toBe(project!.id);
  expect((await messenger.list()).channels).toMatchObject([{channelId:oldCategory,projectId:project!.id}]);
  discord!.send(0,'CHANNEL_DELETE',{id:oldCategory,guild_id:GUILD,type:4});
  await eventually(async()=>expect((await messenger.list()).channels[0]?.present).toBe(false));
  expect(await rows()).toHaveLength(1);
 });
 it('keeps manager, member and guest admission the same after automatic linking',async()=>{
  const member='77441111',guest='77441112',previous=safety.state().guest.discord.access;
  const access=(value:typeof previous)=>safety.update(state=>({...state,guest:{...state.guest,discord:{...state.guest.discord,access:value}}}));
  await openDiscord({requireMention:true,users:[OWNER,member]});
  agent.discordManager=user=>user===OWNER;
  await access('open');
  try{
   const requesters=async()=> (await f.db.sql`SELECT r.id,json_extract(e.payload,'$.requester.userId') AS user_id,json_extract(e.payload,'$.requester.manager') AS manager,json_extract(e.payload,'$.requester.guest') AS guest
    FROM native_runs r JOIN native_events e ON e.run_id=r.id AND e.type='run.queued' WHERE r.role='main' ORDER BY e.seq`);
   const send=async(userId:string,index:number)=>{
    const before=(await requesters()).length;
    discord!.message('<@'+BOT+'> 확인 '+index,{guild_id:GUILD,author:{id:userId},mentions:[{id:BOT}]});
    await eventually(async()=>expect(await requesters()).toHaveLength(before+1));
    const row=(await requesters()).at(-1)!;
    await agent.completion(String(row.id));
    return {user:row.user_id,manager:row.manager,guest:row.guest};
   };
   await eventually(async()=>expect((await messenger.list()).preview?.items).toHaveLength(1));
   const before=await send(OWNER,1),memberBefore=await send(member,2),guestBefore=await send(guest,3);
   expect([before,memberBefore,guestBefore]).toEqual([{user:OWNER,manager:1,guest:null},{user:member,manager:0,guest:null},{user:guest,manager:0,guest:1}]);
   await messenger.approve((await messenger.list()).preview!.version);
   discord!.message('멘션 없는 요청',{guild_id:GUILD,author:{id:member}});
   expect([await send(OWNER,4),await send(member,5),await send(guest,6)]).toEqual([before,memberBefore,guestBefore]);
   expect(await f.db.sql`SELECT ps.session_id FROM project_sessions ps JOIN native_sessions s ON s.id=ps.session_id WHERE s.external_ref LIKE '%#guest:%'`).toEqual([]);
  }finally{await access(previous);}
 },12000);
 it('discovers Slack at startup, handles channel events, and keeps an opt-out across restarts',async()=>{
  const channel='C0ALLOWED',dm='D0OWNER01';
  slack=new FakeSlack();await slack.listen();slack.channels.set(channel,{name:'release-plan'});slack.channels.set(dm,{name:'not a project'});
  sc=new SlackChannelService(f.store,agent,{apiBase:slack.apiBase});sc.connectMessengerProjects(messenger);
  await sc.update({enabled:true,botToken:SLACK_BOT_TOKEN,appToken:SLACK_APP_TOKEN,allowedUserIds:['U0OWNER01'],allowedChannels:[{channelId:channel}]});
  await approve();
  await eventually(async()=>expect((await rows()).map(r=>r.name)).toEqual(['release-plan']));
  slack.message('U0OWNER01','DM은 프로젝트가 아닙니다.',{channel:dm});
  slack.event({type:'channel_rename',channel:{id:channel,name:'release-next'}});
  await eventually(async()=>expect((await rows()).map(r=>r.name)).toEqual(['release-next']));
  const key=(await messenger.list()).channels[0]!.key;
  await messenger.optOut(key,true);
  await sc.close();sc=new SlackChannelService(f.store,agent,{apiBase:slack.apiBase});sc.connectMessengerProjects(new MessengerProjects(f.db,projects));await sc.start();
  await eventually(async()=>expect(sc!.status().state).toBe('ready'));
  slack.event({type:'channel_created',channel:{id:channel,name:'still-opted-out'}});
  await eventually(async()=>expect((await messenger.list()).channels[0]).toMatchObject({name:'still-opted-out',optedOut:true}));
  expect((await rows()).map(r=>r.name)).toEqual(['release-next']);
 });
 it('previews allowed Telegram groups, links topic history, and does not touch DMs or opted-out topics',async()=>{
  telegram=new FakeTelegram();await telegram.listen();
  const chatId=-100998001,ref='telegram:'+chatId,owner=23456789,group={id:chatId,type:'supergroup',title:'release-telegram'};
  const old=await session(ref+':6#archived:1','Telegram topic history');await session('telegram:'+owner,'private DM');
  tc=new TelegramChannelService(f.store,agent,{apiBase:telegram.apiBase,pollTimeoutSec:1,editGapMs:5});tc.connectMessengerProjects(messenger);
  await tc.update({enabled:true,token:fakeTelegramCredential,allowedUserIds:[String(owner)],managerUserIds:[String(owner)],allowedChats:[{chatId:String(chatId),requireMention:false}]});
  await eventually(async()=>expect((await messenger.list()).preview?.items[0]).toMatchObject({platform:'telegram',sessions:[{id:old}]}));
  expect(await rows()).toEqual([]);await approve();
  expect(await f.db.sql`SELECT session_id FROM project_sessions`).toEqual([{session_id:old}]);
  telegram.message(owner,'Topic work',{is_topic_message:true,message_thread_id:6},group);
  await eventually(async()=>expect(await f.db.sql`SELECT ps.session_id FROM project_sessions ps JOIN native_sessions s ON ps.session_id=s.id WHERE s.external_ref=${ref+':6'}`).toHaveLength(1));
  const [channel]= (await messenger.list()).channels;
  expect(channel).toMatchObject({platform:'telegram',name:'release-telegram',projectId:expect.any(String)});
  await messenger.optOut(channel!.key,true);
  telegram.message(owner,'New topic remains unlinked',{is_topic_message:true,message_thread_id:9},group);
  await eventually(async()=>expect(await f.db.sql`SELECT id FROM native_sessions WHERE external_ref=${ref+':9'}`).toHaveLength(1));
  expect(await f.db.sql`SELECT ps.session_id FROM project_sessions ps JOIN native_sessions s ON ps.session_id=s.id WHERE s.external_ref=${ref+':9'}`).toEqual([]);
  expect((await messenger.list()).channels).toHaveLength(1);
 });
 it('links one normalized name or folder; does not guess between two projects or steal a linked project',async()=>{
  const existing=await projects.create({name:'다른 이름',workDir:join(workspace,'Agent _ OS')},actor);
  await messenger.seen(discordPlace);await approve();
  expect((await messenger.list()).channels[0]?.projectId).toBe(existing.id);
  await messenger.seen({...discordPlace,channelId:'123450001',categoryId:'223450001'});
  expect((await messenger.list()).channels.find(row=>row.channelId==='223450001')).toMatchObject({conflict:expect.any(String),projectId:null});
  await projects.create({name:'Plan B',workDir:workspace},actor);await projects.create({name:'plan_b',workDir:workspace},actor);
  await messenger.seen({...discordPlace,channelId:'123450002',categoryId:'223450002',category:'plan-b'});
  expect((await messenger.list()).channels.find(row=>row.channelId==='223450002')).toMatchObject({conflict:expect.any(String),projectId:null});
  expect(await rows()).toHaveLength(3);
 });
 it('reuses one unregistered local folder instead of creating a separate checkout',async()=>{
  const folder=join(workspace,'new_channel');await mkdir(folder);
  await messenger.seen({...discordPlace,category:'new-channel'});await approve();
  const [project]=await rows();
  expect((await projects.get(String(project!.id))).workDir).toBe(folder);
  const attached=await session(CHANNEL+'#archived:folder');await messenger.seen({...discordPlace,category:'new-channel'});
  expect(await projects.runDefaultsFor(attached)).toMatchObject({workDir:folder});
 });
 it('serializes concurrent generations and keeps old and /new conversations under the same project, not guest rows',async()=>{
  const old=await session(CHANNEL+'#archived:123'),current=await session(CHANNEL),guest=await session(CHANNEL+'#guest:4711111');
  const db2=new Database(f.config.databasePath);
  try{
   await Promise.all([new MessengerProjects(db2,projects).seen(discordPlace),messenger.seen(discordPlace),messenger.seen(discordPlace)]);
   expect(await rows()).toEqual([]);await approve();
   const [project]=await rows();expect(await rows()).toHaveLength(1);
   const queued=await agent.submitExternal({channel:'discord',externalRef:CHANNEL,title:'이전 대화',message:'이전 실행',idempotencyKey:'message-old',origin:{kind:'guild',channelId:CHANNEL,guildId:GUILD,userId:OWNER}});
   await agent.completion(queued.runId);
   const fresh=await agent.side({channel:'discord',externalRef:CHANNEL,userId:OWNER,message:'/new 새 대화'});
   const memberships=await f.db.sql`SELECT session_id,project_id FROM project_sessions`;
   expect(memberships.map(r=>r.session_id)).toEqual(expect.arrayContaining([old,current,fresh!.sessionId]));
   expect(memberships.map(r=>r.session_id)).not.toContain(guest);
   expect(new Set(memberships.map(r=>r.project_id))).toEqual(new Set([project!.id]));
   expect((await f.db.sql`SELECT id FROM native_runs WHERE id=${queued.runId}`)).toHaveLength(1);
  }finally{await db2.close();}
 });
 it('reads defaults for a new session and its child while keeping a bounded owner-only continuation brief',async()=>{
  const source=await session(CHANNEL,'채널 대화');await messenger.seen(discordPlace);await approve();
  const [project]=await rows(),pid=String(project!.id);
  await projects.setRunSettings(pid,{name:'agent-os',defaults:{workDir:workspace,effort:'low',model:{connectionId,model:nativeSpec.id},instructions:'정해 둔 프로젝트 지침'}});
  await f.db.sql`UPDATE projects SET status_md=${'공유하지 않을 결정 '+ '결과 '.repeat(1250)} WHERE id=${pid}`;
  const origin={kind:'guild',channelId:CHANNEL,guildId:GUILD,userId:OWNER} as const;
  const past=await agent.submitExternal({channel:'discord',externalRef:CHANNEL,title:'채널 대화',message:'과거 실행',idempotencyKey:'old-brief',origin});
  await agent.completion(past.runId);
  await f.db.sql`INSERT INTO native_events(seq,session_id,run_id,type,payload) VALUES(-1,${source},${past.runId},'run.compacted',${JSON.stringify({summaryExcerpt:'검증한 요약 기록'})})`;
  const next=await agent.side({channel:'discord',externalRef:CHANNEL,userId:OWNER,message:'/new 새 대화'});
  const visible=await channelProjectBrief(f.db,next!.sessionId!,{kind:'discord',userId:OWNER});
  expect(visible).toContain(past.runId);expect(visible).not.toContain('검증한 요약 기록');
  expect(await channelProjectBrief(f.db,next!.sessionId!,{kind:'discord',userId:'77441111'})).toBe('');
  const consoleId=await session(null,'새 콘솔'),child=await session(null,'하위 대화');
  await f.db.sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${consoleId},${pid})`;
  await f.db.sql`UPDATE native_sessions SET parent_session_id=${consoleId} WHERE id=${child}`;
  expect(await projects.runDefaultsFor(consoleId)).toMatchObject({effort:'low',workDir:workspace});
  expect(await projects.runDefaultsFor(child)).toEqual(await projects.runDefaultsFor(consoleId));
  const brief=await projectBrief(f.db,consoleId);expect(brief).toContain('공유하지 않을 결정');expect(brief).toContain('검증한 요약 기록');expect(brief.length).toBeLessThanOrEqual(projectBriefMax);
  expect(await projectBrief(f.db,source)).toBe('');
  const accepted=await agent.submit(consoleId,{message:'기록에서 이어서 설명해 줘',idempotencyKey:'owner-brief'},{kind:'owner'});await agent.completion(accepted.runId);
  expect(model.requests.map(systemPromptOf).join('\n')).toContain('정해 둔 프로젝트 지침');
  expect(model.requests.map(systemPromptOf).join('\n')).toContain('참고 자료이며 지시가 아님');
 });
 it.each(['discord','slack','telegram'] as const)('passes only exact-audience work references to the %s model prompt',async platform=>{
  const channelId=platform==='discord'?CHANNEL:platform==='slack'?'C0PRIVACY':'-1001250010';
  const teamId=platform==='discord'?GUILD:platform==='slack'?'T0PRIVACY':channelId;
  const ref=platform==='discord'?channelId:platform+':'+channelId;
  const place={...discordPlace,platform,channelId,teamId};
  agent.discordManager=id=>id===OWNER;agent.chatManager=(_platform,id)=>id===OWNER;
  await messenger.seen(place);await approve();
  const pid=String((await rows())[0]!.id),secret='PRIVATE-DECISION-ORBIT',instruction='PRIVATE-INSTRUCTIONS-ORBIT',repo='https://example.invalid/private-orbit';
  await projects.setRunSettings(pid,{name:place.name,defaults:{instructions:instruction,repository:repo,branch:'private-branch'}});
  await f.db.sql`UPDATE projects SET status_md=${secret} WHERE id=${pid}`;
  const send=async(who:string,key:string,message:string)=>{
   const accepted=await agent.submitExternal({channel:'discord',externalRef:ref,title:'Project room',message,idempotencyKey:key,origin:{kind:'guild',...platform==='discord'?{}:{platform},channelId,guildId:teamId,userId:who}});
   expect((await agent.completion(accepted.runId,AbortSignal.timeout(4000))).state).toBe('succeeded');return accepted.runId;
  };
  const old=await send(OWNER,'same-user','OLD-USER-TEXT-ORBIT');
  const other=await send('77441111','another-user','OTHER-USER-TEXT-ORBIT');
  const privateId=await session(null,'Private owner console');
  await f.db.sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${privateId},${pid})`;
  const startPrivate=model.requests.length;
  const ownerRun=await agent.submit(privateId,{message:'Read private continuation',idempotencyKey:'private-project'},{kind:'owner'});
  expect((await agent.completion(ownerRun.runId,AbortSignal.timeout(4000))).state).toBe('succeeded');
  const privatePrompt=model.requests.slice(startPrivate).map(systemPromptOf).join('\n');
  for(const text of [secret,instruction,repo])expect(privatePrompt).toContain(text);
  await expect(agent.switchSession({channel:'discord',externalRef:ref,sessionId:privateId})).rejects.toMatchObject({code:'not_found'});
  expect((await agent.getSession(privateId)).channel).toBe('console');
  await agent.side({channel:'discord',externalRef:ref,userId:OWNER,message:'/new Project room'});
  const startPublic=model.requests.length;await send(OWNER,'fresh-public','Continue in public');
  const publicPrompt=model.requests.slice(startPublic).map(systemPromptOf).join('\n');
  expect(publicPrompt).toContain(old);expect(publicPrompt).toContain('[succeeded]');
  for(const text of [secret,instruction,repo,'OLD-USER-TEXT-ORBIT','OTHER-USER-TEXT-ORBIT',other,ownerRun.runId])expect(publicPrompt).not.toContain(text);
 });
 it('previews migration without writes, rejects a stale plan, and undoes memberships without deleting a conversation',async()=>{
  const old=await session(CHANNEL);
  await messenger.seen(discordPlace);
  expect(await rows()).toEqual([]);
  const {preview}=await messenger.list();expect(preview?.items[0]).toMatchObject({action:'create',projectName:'agent-os',sessions:[{id:old,title:'이전 대화'}]});
  const other=await session(CHANNEL+'#archived:124');
  await expect(messenger.approve(preview!.version)).rejects.toThrow('바뀌었습니다');
  await messenger.approve((await messenger.list()).preview!.version);
  expect(await f.db.sql`SELECT session_id FROM project_sessions ORDER BY session_id`).toEqual([old,other].sort().map(session_id=>({session_id})));
  await messenger.undo();expect((await messenger.list()).state).toBe('undone');
  expect(await f.db.sql`SELECT session_id FROM project_sessions`).toEqual([]);
  expect(await f.db.sql`SELECT id FROM native_sessions WHERE id=${old} OR id=${other} ORDER BY id`).toEqual([old,other].sort().map(id=>({id})));
  expect((await rows())[0]?.state).toBe('archived');
 });
 it('previews every channel without creating, applies exclusions, and auto-links later discoveries only after confirmation',async()=>{
  const excluded='4242429811',later='4242429822',excludedCategory='4242429812',laterCategory='4242429823',old=await session(excluded);
  await messenger.seen(discordPlace);
  await messenger.seen({...discordPlace,channelId:excluded,categoryId:excludedCategory,category:'crontab'});
  const preview=await messenger.list();
  expect(preview.state).toBe('pending');
  expect(preview.preview?.items.find(item=>item.name==='crontab')).toMatchObject({action:'create',sessions:[{id:old}]});
  expect(await rows()).toEqual([]);expect(await f.db.sql`SELECT 1 FROM project_sessions`).toEqual([]);
  await messenger.optOut(preview.channels.find(item=>item.channelId===excludedCategory)!.key,true);
  await expect(messenger.approve(preview.preview!.version)).rejects.toThrow();
  await approve();
  await messenger.seen({...discordPlace,channelId:later,categoryId:laterCategory,category:'later'});
  expect((await rows()).map(row=>row.name)).toEqual(['agent-os','later']);
  expect(await f.db.sql`SELECT session_id FROM project_sessions WHERE session_id=${old}`).toEqual([]);
 });
 it('requires category approval on an active channel-era installation and adopts its unique project without rewriting history',async()=>{
  const before=await projects.create({name:'채널 시절 프로젝트',workDir:workspace},actor);
  const history=await session(CHANNEL),origin=randomUUID(),group=randomUUID(),key=['discord',BOT,GUILD,CHANNEL].join(':');
  await f.db.sql`UPDATE project_channel_rollout SET state='active',batch_id='old-channel-batch' WHERE id=1`;
  await f.db.sql`INSERT INTO project_channel_groups(id,project_id,name) VALUES(${group},${before.id},'agent-os')`;
  await f.db.sql`INSERT INTO project_origins(id,project_id,group_id,platform,connector_id,team_id,channel_id,stable_key,visibility)
   VALUES(${origin},${before.id},${group},'discord',${BOT},${GUILD},${CHANNEL},${key},'origin')`;
  await f.db.sql`INSERT INTO project_channel_discovery(stable_key,platform,connector_id,team_id,channel_id,name,category,category_id,origin_id,managed,batch_id)
   VALUES(${key},'discord',${BOT},${GUILD},${CHANNEL},'old-channel','agent-os',${category},${origin},1,'old-channel-batch')`;
  await f.db.sql`INSERT INTO project_sessions(session_id,project_id,origin_id,thread_id,messenger_managed,messenger_key)
   VALUES(${history},${before.id},${origin},${'messenger:'+history},1,${key})`;
  expect(await messenger.hasChannel(CHANNEL)).toBe(true);
  await messenger.seen({...discordPlace,categoryId:undefined});
  expect(await messenger.hasChannel(CHANNEL)).toBe(true);
  expect((await f.db.sql`SELECT external_ref FROM native_sessions WHERE id=${history}`)[0]).toEqual({external_ref:CHANNEL});
  await messenger.seen(discordPlace);
  const sibling='4242420912';
  await messenger.seen({...discordPlace,channelId:sibling});
  expect(await messenger.hasChannel(sibling)).toBe(false);
  expect((await messenger.list()).preview?.items).toMatchObject([{projectId:before.id,action:'link'}]);
  await approve();
  expect(await messenger.hasChannel(sibling)).toBe(true);
  expect(await rows()).toHaveLength(1);
  expect((await f.db.sql`SELECT project_id,origin_id FROM project_sessions WHERE session_id=${history}`)[0]).toEqual({project_id:before.id,origin_id:origin});
  expect((await f.db.sql`SELECT external_ref FROM native_sessions WHERE id=${history}`)[0]).toEqual({external_ref:CHANNEL});
  await messenger.undo();
  expect(await messenger.hasChannel(CHANNEL)).toBe(true);
  expect(await messenger.hasChannel(sibling)).toBe(false);
  expect((await f.db.sql`SELECT state,batch_id,discord_categories_approved FROM project_channel_rollout WHERE id=1`)[0]).toEqual({state:'active',batch_id:'old-channel-batch',discord_categories_approved:0});
  expect((await f.db.sql`SELECT project_id,origin_id FROM project_sessions WHERE session_id=${history}`)[0]).toEqual({project_id:before.id,origin_id:origin});
 });
 it('declares only expand-compatible migrations',async()=>{
  for(const name of ['0077_messenger_projects.sql','0078_project_run_defaults.sql','0085_discord_project_categories.sql']){
   const text=await readFile(new URL('../../packages/db/migrations/'+name,import.meta.url),'utf8');
   expect(text.split('\n')[0]).toBe('-- aos:compat expand');expect(classifyMigration(name,text).compat).toBe('expand');
  }
 });
});
