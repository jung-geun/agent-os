import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {applicationCommands} from '../../apps/control/src/discord-commands.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

/** `/resume [메모]` in a Discord conversation continues that channel's stopped work; the channel follows the continuation. */
describe('/resume in a Discord channel',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService;
 let requests:string[][];
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-resume-'));store=new PrivateStore(directory);await store.initialize();
  requests=[];
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=400)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const start=async()=>{
  const model=scriptedModel((request):Turn=>{
   const users=userTexts(request);requests.push(users);
   const last=users.at(-1)??'';
   if(last.startsWith('[AgentOS] 이전 실행이'))return {text:'이어서 끝낸 답'};
   if(last.includes('실패할 질문'))return {fail:{message:'Provider returned an error',code:'provider_error'}};
   return {text:'답: '+last};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},
   // These runs are meant to end failed on a provider error: model failover's same-model retries are off (native-failover.ts).
   failover:{retries:0}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15,onError:()=>{}});
  // As Control does: start() also makes the channel follow continued runs of its conversations.
  await service.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 /** The live view shows an answer before its run is recorded as ended: waits for the end, then for its journaling. */
 const ended=async()=>{
  await until(async()=>(await f.db.sql`SELECT 1 FROM native_runs WHERE state IN ('queued','running') LIMIT 1`).length===0,'runs to end');
  await agent.whenIdle();
 };
 const says=(text:string)=>[...discord.messages.values()].filter(message=>message.content.includes(text)).length;
 const fail=async()=>{
  discord.message('실패할 질문');
  await until(()=>says('Provider returned an error')>=1,'failure reply');
  await agent.whenIdle();
 };

 it('registers /resume with an optional value (note or session id)',()=>{
  const resume=(applicationCommands() as {name:string;options?:{name:string;required?:boolean}[]}[]).find(item=>item.name==='resume')!;
  expect(resume.options).toEqual([expect.objectContaining({name:'value',required:false})]);
 });

 it('a typed /resume continues the failed run of the channel and the answer arrives in the channel',async()=>{
  await start();
  await fail();
  discord.message('/resume 짧게 답해');
  await until(()=>says('↩️ 이전 실행(실패(Provider returned an error))을 이어서 진행합니다.')===1,'resume notice');
  // The continuation is followed in the channel like any run.
  await until(()=>says('이어서 끝낸 답')>=1,'continued answer');
  const continued=requests.find(users=>users.at(-1)?.startsWith('[AgentOS] 이전 실행이'))!;
  expect(continued[0]).toBe('실패할 질문');
  expect(continued.at(-1)).toContain('소유자 메모: 짧게 답해');
  // Recorded for the Discord user who asked (not a manager here).
  const [queued]=await f.db.sql`SELECT e.payload FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.type='run.queued' AND r.idempotency_key LIKE 'resume:%'`;
  expect(JSON.stringify(queued!.payload)).toContain('"kind":"discord"');
  expect(JSON.stringify(queued!.payload)).toContain(OWNER);
  // The answer can show in the channel just before its run is recorded as ended; until then /resume rightly says it is still going.
  await until(async()=>{const [row]=await f.db.sql`SELECT state FROM native_runs WHERE idempotency_key LIKE 'resume:%'`;return row?.state==='succeeded';},'end of the continued run');
  await agent.whenIdle();
  // Nothing left to continue now.
  discord.message('/resume 다시');
  await until(()=>says('이어서 진행하지 못했습니다')===1,'refusal');
 },30000);

 it('the slash /resume answers only the asker and starts the continuation',async()=>{
  await start();
  await fail();
  const id=discord.command('resume',[{name:'value',value:'슬래시 메모'}]);
  await until(()=>discord.callbacks.some(item=>item.id===id),'deferral');
  expect(discord.callbacks.find(item=>item.id===id)!.body).toEqual({type:5,data:{flags:64}});
  await until(()=>discord.webhooks.some(item=>item.token==='ctok-'+id),'edit');
  expect(discord.webhooks.find(item=>item.token==='ctok-'+id)).toMatchObject({method:'PATCH',body:{content:expect.stringContaining('↩️ 이전 실행')}});
  await until(()=>requests.some(users=>users.at(-1)?.includes('소유자 메모: 슬래시 메모')),'continued request');
  await until(()=>says('이어서 끝낸 답')>=1,'continued answer');
 },30000);

 it('offers 이어서 진행 under a stopped answer; pressing it continues once and takes the buttons away',async()=>{
  await start();
  await fail();
  const offered=()=>[...discord.messages].filter(([,message])=>JSON.stringify(message.body).includes('continue:run'));
  await until(()=>offered().length>0,'button');
  const [answer]=offered()[0]!;
  expect(discord.messages.get(answer)!.content).toContain('Provider returned an error');
  const stranger=discord.interact(3,answer,{custom_id:'continue:run',component_type:2},'999999999999999999');
  await until(()=>discord.callbacks.some(item=>item.id===stranger),'refusal of a stranger');
  expect(JSON.stringify(discord.callbacks.find(item=>item.id===stranger)!.body)).toContain('허용된 사용자만');
  discord.interact(3,answer,{custom_id:'continue:run',component_type:2});
  await until(()=>says('이어서 끝낸 답')>=1,'continued answer');
  await until(()=>discord.webhooks.some(item=>item.method==='PATCH'&&JSON.stringify(item.body).includes('"components":[]')),'buttons removed');
  await ended();
  // The old button on finished work: only the presser is told.
  discord.interact(3,answer,{custom_id:'continue:run',component_type:2});
  await until(()=>discord.webhooks.some(item=>JSON.stringify(item.body).includes('이어서 진행하지 못했습니다')),'late press');
 },30000);

 it('the owner continuing a Discord user\'s run from the web keeps working for that user (no settings authority gained)',async()=>{
  await start();
  await fail();
  const [session]=(await agent.listSessions()).items.filter(item=>item.channel==='discord');
  const resumed=await agent.resumeSession(session!.id,{});
  const [queued]=await f.db.sql`SELECT payload FROM native_events WHERE run_id=${resumed.runId} AND type='run.queued'`;
  expect(JSON.stringify(queued!.payload)).toContain('"requester":{"kind":"discord","userId":"'+OWNER+'","manager":false}');
  // The channel follows the continuation started from the web too.
  await until(()=>says('이어서 끝낸 답')>=1,'continued answer in the channel');
 },30000);

 it('/resume <session id> still moves the channel back to an earlier session',async()=>{
  await start();
  discord.message('첫 대화');
  await until(()=>says('답: 첫 대화')>=1,'first');
  const [old]=(await agent.listSessions()).items.filter(item=>item.channel==='discord');
  discord.message('/new');
  await until(()=>says('🆕')===1,'new');
  discord.message('/resume '+old!.id.slice(0,8));
  await until(()=>says('↩️ 세션을 다시 이어갑니다')===1,'rebind');
 },30000);
 /** The select menu of an ephemeral `/resume` answer (the edit of the deferred response), once it arrived. */
 type Menu={options:{label:string;value:string;description:string}[];custom_id:string};
 const openList=async()=>{
  const id=discord.command('resume');
  await until(()=>discord.webhooks.some(item=>item.token==='ctok-'+id),'list answer');
  expect(discord.callbacks.find(item=>item.id===id)!.body).toEqual({type:5,data:{flags:64}});
  const body=discord.webhooks.find(item=>item.token==='ctok-'+id)!.body as {content:string;components?:{components:Record<string,unknown>[]}[]};
  const menu=body.components?.[0]?.components[0] as unknown as Menu|undefined;
  return {id,body,menu};
 };
 const click=async(customId:string,values?:string[],user?:string)=>{
  const id=discord.interact(3,'9999999',{custom_id:customId,component_type:values?3:2,...values?{values}:{}},user);
  await until(()=>discord.callbacks.some(item=>item.id===id),'callback');
  return {id,callback:discord.callbacks.find(item=>item.id===id)!.body,edit:async()=>{await until(()=>discord.webhooks.some(item=>item.token==='itok-'+id&&item.method==='PATCH'),'edit');return discord.webhooks.filter(item=>item.token==='itok-'+id&&item.method==='PATCH').at(-1)!.body as {content:string;components?:{components:{custom_id:string;label:string}[]}[]};}};
 };
 const boundTo=async()=>String((await f.db.sql`SELECT id FROM native_sessions WHERE channel='discord' AND external_ref=${CHANNEL}`)[0]?.id??'');

 it('/resume alone says so when there is no earlier session',async()=>{
  await start();
  const {body}=await openList();
  expect(body.content).toContain('이전 세션이 아직 없습니다');
  expect(body.components).toEqual([]);
 },30000);

 it('/resume lists the sessions (also the one /new detached), picking one rebinds the channel and the next message continues it',async()=>{
  await start();
  discord.message('첫 대화');
  await until(()=>says('답: 첫 대화')>=1,'first');
  await ended();
  const [old]=(await agent.listSessions()).items.filter(item=>item.channel==='discord');
  discord.message('/new');
  await until(()=>says('🆕')===1,'new');
  discord.message('둘째 대화');
  await until(()=>says('답: 둘째 대화')>=1,'second');
  await ended();
  const current=await boundTo();
  expect(current).not.toBe(old!.id);
  const {menu,body}=await openList();
  expect(body.content).toContain('이전 세션 선택');
  expect(menu!.custom_id).toBe('resume:pick');
  expect(menu!.options.map(option=>option.value)).toEqual([current,old!.id]);
  expect(menu!.options[0]).toMatchObject({label:expect.stringContaining('✅'),description:expect.stringMatching(/^Discord DM · 방금 전 · 완료 · 현재$/)});
  expect(menu!.options[1]).toMatchObject({label:old!.title,description:'Discord DM · 방금 전 · 완료'});
  const picked=await click('resume:pick',[old!.id]);
  expect(picked.callback).toEqual({type:6});
  const edit=await picked.edit();
  expect(edit.content).toContain('✅ 세션 전환: '+old!.title+' · 이제 이 채널 메시지는 이 세션으로 이어집니다');
  expect(edit.components).toEqual([]);
  expect(await boundTo()).toBe(old!.id);
  // The next message goes to the chosen session: it sees its history.
  discord.message('셋째 대화');
  await until(()=>says('답: 셋째 대화')>=1,'third');
  const request=requests.find(users=>users.at(-1)==='셋째 대화')!;
  expect(request).toEqual(['첫 대화','셋째 대화']);
  // The session left behind is detached, not lost; the list shows it now.
  const again=await openList();
  expect(again.menu!.options.map(option=>option.value)).toEqual([old!.id,current]);
 },30000);

 it('picking a session that ended failed offers to continue it, and "이어서 진행" does',async()=>{
  await start();
  await fail();
  const [bad]=(await agent.listSessions()).items.filter(item=>item.channel==='discord');
  discord.message('/new');
  await until(()=>says('🆕')===1,'new');
  discord.message('다른 대화');
  await until(()=>says('답: 다른 대화')>=1,'other');
  await agent.whenIdle();
  const {menu}=await openList();
  expect(menu!.options.find(option=>option.value===bad!.id)!.description).toBe('Discord DM · 방금 전 · 실패');
  const picked=await click('resume:pick',[bad!.id]);
  const edit=await picked.edit();
  expect(edit.content).toContain('✅ 세션 전환');
  expect(edit.content).toContain('실패');
  const buttons=edit.components![0]!.components;
  expect(buttons.map(button=>button.label)).toEqual(['이어서 진행','여기서 대화만 이어가기']);
  expect(await boundTo()).toBe(bad!.id);
  const go=await click(buttons[0]!.custom_id);
  const done=await go.edit();
  expect(done.content).toContain('↩️ 이전 실행(실패(Provider returned an error))을 이어서 진행합니다.');
  expect(done.components).toEqual([]);
  await until(()=>says('이어서 끝낸 답')>=1,'continued answer');
  const continued=requests.find(users=>users.at(-1)?.startsWith('[AgentOS] 이전 실행이'))!;
  expect(continued[0]).toBe('실패할 질문');
 },30000);

 it('"여기서 대화만 이어가기" keeps the switch and removes the buttons',async()=>{
  await start();
  await fail();
  const [bad]=(await agent.listSessions()).items.filter(item=>item.channel==='discord');
  discord.message('/new');
  await until(()=>says('🆕')===1,'new');
  discord.message('다른 대화');
  await until(()=>says('답: 다른 대화')>=1,'other');
  await agent.whenIdle();
  await openList();
  const edit=await(await click('resume:pick',[bad!.id])).edit();
  const stay=await(await click(edit.components![0]!.components[1]!.custom_id)).edit();
  expect(stay.content).toContain('✅ 세션 전환');
  expect(stay.components).toEqual([]);
  expect(await boundTo()).toBe(bad!.id);
  expect(requests.some(users=>users.at(-1)?.startsWith('[AgentOS] 이전 실행이'))).toBe(false);
 },30000);

 it('a web session can be picked too and then continues in the channel',async()=>{
  await start();
  const web=await agent.createSession({title:'웹에서 시작한 일'});
  const {runId}=await agent.submit(web.id,{message:'웹 질문',idempotencyKey:'web-1'});
  await agent.completion(runId);
  const {menu}=await openList();
  expect(menu!.options).toEqual([expect.objectContaining({value:web.id,description:expect.stringContaining('웹 · ')})]);
  await(await click('resume:pick',[web.id])).edit();
  expect(await boundTo()).toBe(web.id);
  discord.message('디스코드에서 이어서');
  await until(()=>says('답: 디스코드에서 이어서')>=1,'continued in discord');
  expect(requests.find(users=>users.at(-1)==='디스코드에서 이어서')).toEqual(['웹 질문','디스코드에서 이어서']);
 },30000);

 it('a user who is not allowed can neither list nor pick, and a typed /resume posts a menu only its asker may use',async()=>{
  await start();
  discord.message('첫 대화');
  await until(()=>says('답: 첫 대화')>=1,'first');
  await agent.whenIdle();
  const [old]=(await agent.listSessions()).items.filter(item=>item.channel==='discord');
  discord.message('/new');
  await until(()=>says('🆕')===1,'new');
  const slash=discord.command('resume',[],{},'555555555');
  await until(()=>discord.callbacks.some(item=>item.id===slash),'refusal');
  expect(discord.callbacks.find(item=>item.id===slash)!.body).toMatchObject({type:4,data:{content:'이 봇을 쓸 권한이 없습니다.',flags:64}});
  const before=await boundTo();
  const stranger=await click('resume:pick',[old!.id],'555555555');
  expect(stranger.callback).toMatchObject({type:4,data:{content:expect.stringContaining('허용된 사용자만'),flags:64}});
  expect(await boundTo()).toBe(before);
  // Typed: the menu is an ordinary reply that carries its asker.
  discord.message('/resume');
  await until(()=>[...discord.messages.values()].some(message=>message.content.includes('이전 세션 선택')),'typed menu');
  const posted=[...discord.messages.values()].find(message=>message.content.includes('이전 세션 선택'))!.body as {components?:{components:{custom_id:string}[]}[]};
  expect(posted.components![0]!.components[0]!.custom_id).toBe('resume:pick:'+OWNER);
 },30000);
});
