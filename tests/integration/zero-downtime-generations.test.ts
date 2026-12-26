import {mkdir} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {ChannelDelivery} from '../../apps/control/src/channel-delivery.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {NativeRunRows} from '../../apps/control/src/native-rows.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';
import {ControlGeneration,GenerationClient,generationToken,registerGenerationRoutes,waitFor} from '../../apps/control/src/control-generation.ts';
import {implementations,newRouter,newSwitcher} from './rust-supervisor.ts';
import {GenerationSwitcher,type GenerationDeps,type GenerationProcess,type GenerationsFile} from '../../scripts/control-generations.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts} from './native-model.ts';

/*
 * Zero-downtime updates with two fake Control generations in one process (docs/zero-downtime-update.md): each is a real
 * NativeAgentService in generation mode on the same SQLite database, with the internal /api/generation routes on its own port, behind
 * the real L4 router, switched by the real GenerationSwitcher. Only the model is scripted and "process start/stop" is in-process.
 */

const freePort=()=>new Promise<number>((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();server.close(()=>resolve(typeof address==='object'&&address?address.port:0));});});
const gate=()=>{let open!:()=>void;const hold=new Promise<void>(resolve=>{open=resolve;});return {hold,open};};

interface Harness {id:string;port:number;gen:ControlGeneration;agent:NativeAgentService;app:FastifyInstance;model:ReturnType<typeof scriptedModel>;alive:boolean;close():Promise<void>}

describe.each(implementations)('zero-downtime update: two Control generations (%s)',implementation=>{
 let f:IntegrationFixture,workspace:string,router:ReturnType<typeof newRouter>,routerPort:number;
 const harnesses:Harness[]=[];
 const holds=new Map<string,ReturnType<typeof gate>>();
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  router=newRouter(implementation,{port:0});routerPort=await router.listen();
 },60000);
 afterEach(async()=>{for(const item of holds.values())item.open();holds.clear();for(const item of harnesses.splice(0))await item.close().catch(()=>undefined);await router.close(true);await f?.close();},60000);

 /** A message containing "hold:<name>" keeps the model call open until that gate opens; every answer says which generation gave it. */
 const question={question:'운영에 배포할까요?',kind:'single',options:[{label:'예'},{label:'아니오'}],wait:false};
 const modelFor=(id:string)=>scriptedModel(request=>{
  const text=JSON.stringify((request.context as {messages:unknown[]}).messages);
  // "askme": asks without waiting (after gate q1), keeps working (until gate q2), then says whether the answer reached it.
  if(text.includes('askme')){
   const results=toolResults(request).length;
   if(results===0)return {hold:holds.get('q1')?.hold,tools:[{name:'ask_user',args:question}]};
   if(results===1)return {hold:holds.get('q2')?.hold,tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:userTexts(request).some(item=>item.includes('에 답이 왔습니다'))?'answered by '+id:'unanswered by '+id};
  }
  const name=/hold:([a-z0-9]+)/.exec(text)?.[1];
  const held=name?holds.get(name):undefined;
  return held&&!text.includes('[AgentOS] 사용자')?{hold:held.hold,text:'done by '+id}:{text:'done by '+id};
 });
 async function generation(id:string,role:'active'|'standby',port?:number):Promise<Harness>{
  port??=await freePort();
  const model=modelFor(id);
  const gen=new ControlGeneration(f.db,{id,version:id,root:'/fake/'+id,port,pid:process.pid},role,f.store);
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,
   audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},generation:gen});
  gen.agent=agent;
  gen.gate.onLead=()=>agent.followForeignChannelRuns().then(()=>undefined);
  const app=Fastify();
  await registerGenerationRoutes(app,{generation:gen,store:f.store});
  app.get('/health/ready',async()=>({ready:true}));
  app.get('/test/whoami',async()=>({id}));
  app.post('/test/submit',async request=>{const body=request.body as {sessionId:string;message:string;key:string};return agent.submit(body.sessionId,{message:body.message,idempotencyKey:body.key});});
  await gen.start();await agent.start();
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  await app.listen({host:'127.0.0.1',port});gen.server=app.server;
  const harness:Harness={id,port,gen,agent,app,model,alive:true,close:async()=>{if(!harness.alive)return;harness.alive=false;await app.close();await agent.close();await gen.close();}};
  harnesses.push(harness);return harness;
 }
 const client=new GenerationClient(()=>generationToken(f.store));
 function deps(byId:Map<string,Harness>,overrides:Partial<GenerationDeps>={}):GenerationDeps&{saved:GenerationsFile[]}{
  const saved:GenerationsFile[]=[];
  return {saved,
   spawn:async input=>{const harness=await generation(input.id,input.role,input.port);byId.set(input.id,harness);return {id:input.id,version:input.version,root:input.root,port:input.port,pid:process.pid};},
   call:(port,path,body,timeoutMs)=>client.call(port,path,body,timeoutMs),
   health:async port=>(await fetch('http://127.0.0.1:'+port+'/health/ready').catch(()=>null))?.ok??false,
   alive:async process=>byId.get(process.id)?.alive??false,
   stop:async process=>{await byId.get(process.id)?.close();},
   router,freePort,save:async state=>{saved.push(state);},
   ...overrides};
 }
 const processOf=(harness:Harness):GenerationProcess=>({id:harness.id,version:harness.id,root:'/fake/'+harness.id,port:harness.port,pid:process.pid});
 const fileFor=(active:Harness):GenerationsFile=>({format:1,active:processOf(active),draining:[],updatedAt:new Date().toISOString()});
 const runRow=async(id:string)=>(await f.db.sql`SELECT state,owner_generation,error_code,final_text FROM native_runs WHERE id=${id}`)[0]!;
 const running=(id:string)=>waitFor(async()=>(await runRow(id)).state==='running',10_000,50);
 /** A fresh connection through the router (no keep-alive pool), so it shows where new connections go. */
 const viaRouter=async(path:string,body?:unknown)=>{
  const response=await fetch('http://127.0.0.1:'+routerPort+path,{method:body?'POST':'GET',headers:{connection:'close',...body?{'content-type':'application/json'}:{}},body:body?JSON.stringify(body):undefined});
  return response.json() as Promise<Record<string,unknown>>;
 };
 async function startOld(){
  const old=await generation('gen-old-0001','active');
  await router.setTarget({id:old.id,port:old.port});
  await waitFor(()=>old.gen.gate.leader,5_000,50);
  return old;
 }
 const fast={healthMs:10_000,watchMs:400,pollMs:50};

 it('a lone active generation checks for foreign events on reconciliation, not four times a second',async()=>{
  const old=await startOld(),tail=vi.spyOn(old.agent as unknown as {tailForeign():Promise<void>},'tailForeign');
  try{await new Promise(resolve=>setTimeout(resolve,2600));expect(tail.mock.calls.length).toBeGreaterThanOrEqual(1);expect(tail.mock.calls.length).toBeLessThanOrEqual(2);}
  finally{tail.mockRestore();}
 },20_000);

 it('during a run: new requests go to the new generation, the running one ends in the old generation, which then retires',async()=>{
  const old=await startOld(),byId=new Map([[old.id,old]]);
  holds.set('a',gate());
  const s1=await old.agent.createSession({}),run1=(await old.agent.submit(s1.id,{message:'긴 작업 hold:a',idempotencyKey:randomUUID()})).runId;
  expect(await running(run1)).toBe(true);
  expect((await runRow(run1)).owner_generation).toBe(old.id);
  const switcher=newSwitcher(implementation,deps(byId),fileFor(old));
  const result=await switcher.switchTo({version:'2.0.0',root:'/fake/new'},fast);
  expect(result.outcome).toBe('promoted');
  if(result.outcome!=='promoted')return;
  const fresh=byId.get(result.active.id)!;
  // Starting the new generation did not touch the old one's run.
  expect((await runRow(run1)).state).toBe('running');
  expect(old.gen.state).toBe('draining');expect(fresh.gen.state).toBe('active');
  expect(router.target?.id).toBe(fresh.id);
  // New connections reach the new generation; a new task runs there.
  expect((await viaRouter('/test/whoami')).id).toBe(fresh.id);
  const s2=await fresh.agent.createSession({});
  const accepted=await viaRouter('/test/submit',{sessionId:s2.id,message:'새 작업',key:randomUUID()});
  const run2=String(accepted.runId);
  const done2=await fresh.agent.completion(run2,AbortSignal.timeout(15_000));
  expect(done2.finalText).toBe('done by '+fresh.id);
  expect((await runRow(run2)).owner_generation).toBe(fresh.id);
  // The new generation follows the old one's run through the database (the stream / completion a moved client would read).
  const seen:string[]=[];const unsubscribe=fresh.agent.subscribe(s1.id,event=>{seen.push(event.type);});
  const followed=fresh.agent.completion(run1,AbortSignal.timeout(20_000));
  holds.get('a')!.open();
  const done1=await followed;unsubscribe();
  expect(done1).toMatchObject({state:'succeeded',finalText:'done by '+old.id});
  expect(seen).toContain('run.finished');
  expect((await runRow(run1)).owner_generation).toBe(old.id);
  // No run of the old generation was ever handed to the new model, and vice versa.
  expect(fresh.model.requests.some(request=>JSON.stringify(request.context).includes('hold:a'))).toBe(false);
  // The old generation owns nothing now: it ends after the grace period.
  const drained=await switcher.watchDrain(result.draining,{graceMs:200,pollMs:50});
  expect(drained.outcome).toBe('retired');
  expect(old.alive).toBe(false);
  expect((await f.db.sql`SELECT state FROM control_generations WHERE id=${old.id}`)[0]!.state).toBe('retired');
  expect(switcher.state.draining).toEqual([]);
 },60000);

 it('a cancel and a message (steer / an answer) for the old generation\'s run are forwarded to it',async()=>{
  const old=await startOld(),byId=new Map([[old.id,old]]);
  holds.set('b',gate());holds.set('c',gate());
  const s1=await old.agent.createSession({}),run1=(await old.agent.submit(s1.id,{message:'작업 hold:b',idempotencyKey:randomUUID()})).runId;
  const s3=await old.agent.createSession({}),run3=(await old.agent.submit(s3.id,{message:'다른 작업 hold:c',idempotencyKey:randomUUID()})).runId;
  expect(await running(run1)).toBe(true);expect(await running(run3)).toBe(true);
  const result=await newSwitcher(implementation,deps(byId),fileFor(old)).switchTo({version:'2.0.0',root:'/fake/new'},fast);
  if(result.outcome!=='promoted')throw new Error(JSON.stringify(result));
  const fresh=byId.get(result.active.id)!;
  // A message in the same conversation goes into the running run in the old generation, not into a new run here.
  const key=randomUUID();
  const steered=await fresh.agent.submit(s1.id,{message:'추가 지시입니다',idempotencyKey:key});
  expect(steered).toMatchObject({runId:run1,steered:true});
  const [event]=await f.db.sql`SELECT run_id,json_extract(payload,'$.text') AS text FROM native_events WHERE type='run.steered' AND json_extract(payload,'$.key')=${key}`;
  expect(event).toMatchObject({run_id:run1,text:'추가 지시입니다'});
  expect((await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE session_id=${s1.id}`)[0]!.n).toBe(1);
  // The same message again (a retry) is still one steer.
  expect(await fresh.agent.submit(s1.id,{message:'추가 지시입니다',idempotencyKey:key})).toMatchObject({runId:run1});
  expect((await f.db.sql`SELECT count(*)::int AS n FROM native_events WHERE type='run.steered' AND json_extract(payload,'$.key')=${key}`)[0]!.n).toBe(1);
  // Cancelling from the new generation stops the run where it works.
  expect(await fresh.agent.cancel(run3)).toEqual({runId:run3,state:'cancelled'});
  expect((await runRow(run3)).owner_generation).toBe(old.id);
  holds.get('b')!.open();
  expect((await fresh.agent.completion(run1,AbortSignal.timeout(20_000))).state).toBe('succeeded');
 },60000);

 it('a question the old generation\'s run asks after the handover is shown by the new leader, and the answer sent to the new one reaches that run',async()=>{
  const old=await startOld(),byId=new Map([[old.id,old]]);
  holds.set('q1',gate());holds.set('q2',gate());
  const s1=await old.agent.createSession({}),run1=(await old.agent.submit(s1.id,{message:'askme',idempotencyKey:randomUUID()})).runId;
  expect(await running(run1)).toBe(true);
  const asked:{runId:string;askId?:string}[]=[];
  const result=await newSwitcher(implementation,deps(byId,{spawn:async input=>{
   const harness=await generation(input.id,input.role,input.port);byId.set(input.id,harness);harness.agent.onAsked(item=>{asked.push(item);});
   return {id:input.id,version:input.version,root:input.root,port:input.port,pid:process.pid};
  }}),fileFor(old)).switchTo({version:'2.0.0',root:'/fake/new'},fast);
  if(result.outcome!=='promoted')throw new Error(JSON.stringify(result));
  const fresh=byId.get(result.active.id)!;
  holds.get('q1')!.open();
  // The old generation's channels are closed; the new leader learns of the question from the journal and shows it.
  expect(await waitFor(()=>asked.some(item=>item.runId===run1&&Boolean(item.askId)),10_000,50)).toBe(true);
  const answer=await fresh.agent.submit(s1.id,{message:'질문: '+question.question+'\n답: 예',idempotencyKey:randomUUID()});
  expect(answer).toMatchObject({runId:run1,steered:true});
  holds.get('q2')!.open();
  expect(await fresh.agent.completion(run1,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'answered by '+old.id});
 },60000);

 it('channel leadership moves once: the old leader stops before the new one starts, a message both see is one run, and the new leader follows the old one\'s channel runs',async()=>{
  const log:string[]=[];
  const old=await startOld(),byId=new Map([[old.id,old]]);
  const channel=(harness:Harness)=>({name:'fake-channel',start:()=>{log.push('start '+harness.id);},stop:()=>{log.push('stop '+harness.id);}});
  old.gen.gate.add(channel(old));
  expect(log).toEqual(['start '+old.id]);
  holds.set('d',gate());
  const channelRun=(await old.agent.submitExternal({channel:'discord',externalRef:'123456789012',title:'채널',message:'채널 작업 hold:d',idempotencyKey:'discord:m0'})).runId;
  expect(await running(channelRun)).toBe(true);
  const followed:string[]=[];
  const result=await newSwitcher(implementation,deps(byId,{spawn:async input=>{
   const harness=await generation(input.id,input.role,input.port);byId.set(input.id,harness);
   harness.gen.gate.add(channel(harness));harness.agent.onResumed(item=>{followed.push(item.runId);});
   return {id:input.id,version:input.version,root:input.root,port:input.port,pid:process.pid};
  }}),fileFor(old)).switchTo({version:'2.0.0',root:'/fake/new'},fast);
  if(result.outcome!=='promoted')throw new Error(JSON.stringify(result));
  const fresh=byId.get(result.active.id)!;
  expect(await waitFor(()=>fresh.gen.gate.leader,5_000,50)).toBe(true);
  expect(old.gen.gate.leader).toBe(false);
  // Never two leaders: the old one stopped before the new one started.
  expect(log).toEqual(['start '+old.id,'stop '+old.id,'start '+fresh.id]);
  const lease=(await f.db.sql`SELECT holder,epoch FROM control_leases WHERE name='leader'`)[0]!;
  expect(lease.holder).toBe(fresh.id);expect(Number(lease.epoch)).toBeGreaterThan(1);
  // The channel run the old generation still works on is followed (its answer posted) by the new leader.
  expect(await waitFor(()=>followed.includes(channelRun),5_000,50)).toBe(true);
  // A platform message both generations received during the handover is one run (its idempotency key), run by the active one.
  const [a,b]=await Promise.all([old.agent.submitExternal({channel:'discord',externalRef:'222222222222',title:'t',message:'안녕',idempotencyKey:'discord:m1'}),fresh.agent.submitExternal({channel:'discord',externalRef:'222222222222',title:'t',message:'안녕',idempotencyKey:'discord:m1'})]);
  expect(a.runId).toBe(b.runId);
  expect((await f.db.sql`SELECT count(*)::int AS n FROM native_runs WHERE idempotency_key='discord:m1'`)[0]!.n).toBe(1);
  expect((await fresh.agent.completion(a.runId,AbortSignal.timeout(15_000))).finalText).toBe('done by '+fresh.id);
  expect((await runRow(a.runId)).owner_generation).toBe(fresh.id);
  holds.get('d')!.open();
 },60000);

 it('moves the Discord live view to the new leader and posts the old generation’s final exactly once even without its finish event',async()=>{
  const discord=new FakeDiscord();await discord.listen();
  const services:DiscordChannelService[]=[];
  const wire=(harness:Harness)=>{
   harness.agent.delivery=new ChannelDelivery(f.db);
   const service=new DiscordChannelService(f.store,harness.agent,{apiBase:discord.apiBase,startStopped:true,editGapMs:10});
   harness.gen.gate.add({name:'discord',start:()=>service.start(),stop:()=>service.close()});services.push(service);
   return service;
  };
  try{
   const old=await startOld(),byId=new Map([[old.id,old]]),oldDiscord=wire(old);
   await oldDiscord.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
   await expect.poll(()=>oldDiscord.status().state).toBe('ready');
   holds.set('handoff',gate());discord.message('hold:handoff');
   const find=async()=>String((await f.db.sql`SELECT id FROM native_runs WHERE state='running' AND owner_generation=${old.id}`)[0]?.id??'');
   await expect.poll(find).not.toBe('');
   const runId=await find();
   const viewIds=async()=>(await f.db.sql`SELECT message_id FROM native_channel_delivery_views WHERE run_id=${runId} ORDER BY rowid`).map(row=>String(row.message_id));
   await expect.poll(viewIds,{timeout:4500}).toHaveLength(1);
   const [oldView]=await viewIds();
   expect(discord.messages.get(oldView!)?.content).not.toContain('답변 보기');
   let freshDiscord!:DiscordChannelService;
   const result=await newSwitcher(implementation,deps(byId,{spawn:async input=>{
    const fresh=await generation(input.id,input.role,input.port);byId.set(input.id,fresh);freshDiscord=wire(fresh);
    return {id:input.id,version:input.version,root:input.root,port:input.port,pid:process.pid};
   }}),fileFor(old)).switchTo({version:'2.0.0',root:'/fake/new'},fast);
   if(result.outcome!=='promoted')throw new Error(JSON.stringify(result));
   const fresh=byId.get(result.active.id)!;
   await expect.poll(()=>freshDiscord.status().state,{timeout:5000}).toBe('ready');
   await expect.poll(viewIds,{timeout:5000}).toHaveLength(2);
   const [,newView]=await viewIds();
   expect(discord.messages.get(newView!)?.content).toContain('새 버전으로 넘어가는 중');
   // Neither the tail nor the completion callback of the owner can notify the new generation.
   const native=fresh.agent as unknown as {waiters:Map<string,Set<unknown>>;generationTimers:NodeJS.Timeout[]};
   await expect.poll(()=>native.waiters.has(runId)).toBe(true);
   clearInterval(native.generationTimers[1]);
   const question={question:'계속 진행할까요?',kind:'single',audience:'everyone',options:[{label:'계속'},{label:'정지'}]};
   await new NativeRunRows(f.db).finish('succeeded','전환 뒤 완료',null,null,0,1,new Date().toISOString(),runId,question.question,question);
   await expect.poll(()=>native.waiters.has(runId),{timeout:4500}).toBe(false);
   await expect.poll(()=>discord.in(CHANNEL).filter(m=>m.content==='전환 뒤 완료').length,{timeout:4500}).toBe(1);
   const saved=async()=>(await f.db.sql`SELECT first_id,posted_at,closed_at,live_id FROM native_channel_deliveries WHERE run_id=${runId}`)[0];
   await expect.poll(async()=>(await saved())?.closed_at,{timeout:4500}).toEqual(expect.any(Number));
   const row=await saved();
   await expect.poll(()=>discord.messages.get(String(row?.live_id))?.content,{timeout:4500}).toContain('/'+row?.first_id);
   expect(row?.live_id).not.toBe(oldView);
   await expect.poll(()=>discord.messages.get(oldView!)?.content,{timeout:4500}).toContain('/'+row?.first_id);
   expect(discord.edits.filter(edit=>JSON.stringify(edit.body).includes(question.question))).toHaveLength(1);
   expect((await f.db.sql`SELECT count(*) AS n FROM native_events WHERE run_id=${runId} AND type='run.finished'`)[0]?.n).toBe(0);
  }finally{for(const service of services)await service.close();await discord.close();}
 },60_000);

 it('keeps the new generation when it answers late now and then, and goes back when it stays silent',async()=>{
  const old=await startOld(),byId=new Map([[old.id,old]]);
  let promoted=false,checks=0,silent=false;
  const late=deps(byId,{health:async port=>{const harness=[...byId.values()].find(item=>item.port===port);if(!promoted||port===old.port)return harness?.alive??false;checks++;return silent?false:checks%3===0;},
   call:async(port,path,body,timeoutMs)=>{const value=await client.call(port,path,body,timeoutMs);if(path==='promote')promoted=true;return value as never;}});
  const switcher=newSwitcher(implementation,late,fileFor(old));
  const kept=await switcher.switchTo({version:'2.0.0',root:'/fake/new'},fast);
  expect(kept.outcome).toBe('promoted');expect(checks).toBeGreaterThan(3);
  if(kept.outcome!=='promoted')return;
  const second=byId.get(kept.active.id)!;expect(router.target?.id).toBe(second.id);
  // Alive but silent for the whole limit: undone.
  promoted=false;checks=0;silent=true;
  const gone=await newSwitcher(implementation,deps(byId,{health:async port=>{const harness=[...byId.values()].find(item=>item.port===port);if(!promoted||port===second.port)return harness?.alive??false;checks++;return false;},
   call:async(port,path,body,timeoutMs)=>{const value=await client.call(port,path,body,timeoutMs);if(path==='promote')promoted=true;return value as never;}}),switcher.state).switchTo({version:'2.0.1',root:'/fake/new2'},fast);
  expect(gone).toMatchObject({outcome:'rolled_back',stage:'watch'});expect(checks).toBe(5);expect(router.target?.id).toBe(second.id);
 },60000);

 it('rolls back when the new generation fails its health check, or dies right after promotion: the old one stays (or is again) active',async()=>{
  const old=await startOld(),byId=new Map([[old.id,old]]);
  // 1. Never healthy: nothing changes for the old generation.
  const unhealthy=deps(byId,{health:async port=>port===old.port});
  const switcher=newSwitcher(implementation,unhealthy,fileFor(old));
  const first=await switcher.switchTo({version:'2.0.0',root:'/fake/new'},{...fast,healthMs:500});
  expect(first).toMatchObject({outcome:'rolled_back',stage:'health'});
  expect(router.target?.id).toBe(old.id);expect(old.gen.state).toBe('active');expect(old.gen.gate.leader).toBe(true);
  expect(switcher.state.active?.id).toBe(old.id);
  expect([...byId.values()].filter(item=>item.id!==old.id).every(item=>!item.alive)).toBe(true);
  // 2. Healthy, promoted, then gone: back to the old generation, which takes the lead again.
  let promoted:string|null=null;
  const dying=deps(byId,{health:async port=>{const harness=[...byId.values()].find(item=>item.port===port);if(harness&&harness.id===promoted&&harness.gen.state==='active'){await harness.close();return false;}return harness?.alive??false;},
   call:async(port,path,body,timeoutMs)=>{const value=await client.call(port,path,body,timeoutMs);if(path==='promote')promoted=[...byId.values()].find(item=>item.port===port)!.id;return value as never;}});
  const second=await newSwitcher(implementation,dying,switcher.state).switchTo({version:'2.0.1',root:'/fake/new2'},fast);
  expect(second).toMatchObject({outcome:'rolled_back',stage:'watch'});
  expect(router.target?.id).toBe(old.id);
  expect(old.gen.state).toBe('active');
  expect(await waitFor(()=>old.gen.gate.leader,5_000,50)).toBe(true);
  expect((await f.db.sql`SELECT state FROM control_generations WHERE id=${old.id}`)[0]!.state).toBe('active');
 },60000);

 it('after the longest drain the old generation\'s runs are suspended and continued by the new one (the restart resume path)',async()=>{
  const old=await startOld(),byId=new Map([[old.id,old]]);
  holds.set('e',gate());
  const s1=await old.agent.createSession({}),run1=(await old.agent.submit(s1.id,{message:'아주 긴 작업 hold:e',idempotencyKey:randomUUID()})).runId;
  expect(await running(run1)).toBe(true);
  const switcher=newSwitcher(implementation,deps(byId),fileFor(old));
  const result=await switcher.switchTo({version:'2.0.0',root:'/fake/new'},fast);
  if(result.outcome!=='promoted')throw new Error(JSON.stringify(result));
  const fresh=byId.get(result.active.id)!;
  const drained=await switcher.watchDrain(result.draining,{maxDrainMs:300,graceMs:60_000,pollMs:50,suspendGraceMs:100});
  expect(drained).toMatchObject({outcome:'suspended',resumed:1});
  expect(await runRow(run1)).toMatchObject({state:'interrupted',error_code:'upgrade_suspended',owner_generation:old.id});
  expect(old.alive).toBe(false);
  const [continuation]=await f.db.sql`SELECT id,owner_generation FROM native_runs WHERE session_id=${s1.id} AND idempotency_key=${'upgrade-resume:'+run1}`;
  expect(continuation?.owner_generation).toBe(fresh.id);
  // Its transcript still carries the held message; the gate is opened so the new model answers at once.
  holds.get('e')!.open();
  const done=await fresh.agent.completion(String(continuation!.id),AbortSignal.timeout(20_000));
  expect(done.finalText).toBe('done by '+fresh.id);
 },60000);

 it('a generation starting beside a live one leaves its runs alone; the active one takes over the runs of a dead generation',async()=>{
  const old=await startOld();
  holds.set('f',gate());
  const s1=await old.agent.createSession({}),run1=(await old.agent.submit(s1.id,{message:'hold:f',idempotencyKey:randomUUID()})).runId;
  expect(await running(run1)).toBe(true);
  const other=await generation('gen-other-0002','standby');
  expect((await runRow(run1)).state).toBe('running');
  // The old generation disappears without a word (its heartbeat goes stale): the standby, once active, ends its run as a restart would.
  (old.agent as unknown as {generationTimers:NodeJS.Timeout[]}).generationTimers.splice(0).forEach(clearInterval);
  await old.gen.close('failed');
  await f.db.sql`UPDATE control_generations SET state='active',heartbeat_at=${new Date(Date.now()-60_000).toISOString()} WHERE id=${old.id}`;
  await other.gen.promote();
  expect(await waitFor(async()=>(await runRow(run1)).state==='interrupted',10_000,100)).toBe(true);
  holds.get('f')!.open();
 },60000);
});
