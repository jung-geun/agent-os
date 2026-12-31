import {RunFold,stateLine,statusSubtext} from '../../apps/control/src/discord-live.ts';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {antigravityGemini,neonModelId} from '@agent-os/contracts/antigravity-gemini';
import {AntigravityModelConnectionService} from '../../apps/control/src/antigravity-model-connections.ts';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts,type Turn} from './native-model.ts';

const agyModel='gemini-3.5-flash-lite',childModel='claude-sonnet-4-5-20250929';
const fixtureSource=new URL('fake-agy-mcp.mjs',import.meta.url);
type Seen={cwd:string;kind?:string;attached?:boolean;prompt?:string;session?:string;elapsed?:number;allow?:string[]|null;offered?:string[];readOnly?:string[];descriptions?:Record<string,string>;step:string};
type Config={serverUrl:string;headers:Record<string,string>};
const initialize={protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}};
const post=(config:Config,method:string,params:unknown,id:number,session?:string)=>fetch(config.serverUrl,{method:'POST',
 headers:{...config.headers,accept:'application/json, text/event-stream','content-type':'application/json',...session?{'mcp-session-id':session,'mcp-protocol-version':'2025-11-25'}:{}},
 body:JSON.stringify({jsonrpc:'2.0',method,params,id}),signal:AbortSignal.timeout(3000)});
async function until<T>(check:()=>Promise<T|undefined>,label:string):Promise<T>{
 const end=Date.now()+15_000;
 do{const value=await check();if(value!==undefined)return value;await delay(30);}while(Date.now()<end);
 throw new Error('Timed out waiting for '+label);
}

describe('Antigravity main runs over reply-local MCP',()=>{
 let f:IntegrationFixture,models:AntigravityModelConnectionService,agent:NativeAgentService|undefined,agyId:string,dir:string;
 beforeEach(async()=>{
  f=await integrationFixture();dir=join(f.root,'fake-agy');await mkdir(dir);
  const binaryPath=join(dir,'agy');
  await writeFile(join(dir,'fake-agy-mcp.mjs'),await readFile(fixtureSource));
  await writeFile(binaryPath,`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "\${0%/*}/fake-agy-mcp.mjs" "$@"\n`,{mode:0o700});
  models=new AntigravityModelConnectionService(join(f.config.privateDir,'model-providers'),{antigravity:{binaryPath,home:dir}});
  agyId=(await models.antigravity.connect({})).connection.id;
 },60000);
 afterEach(async()=>{
  try{await agent?.close();agent=undefined;await models?.close();}finally{await f?.close();}
 },60000);
 const seen=async():Promise<Seen[]>=>{
  const raw=await readFile(join(dir,'agy.jsonl'),'utf8').catch(error=>{if(error.code!=='ENOENT')throw error;return '';});
  return raw.slice(0,raw.lastIndexOf('\n')+1).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as Seen);
 };
 const opened=(match:string)=>until(async()=>{
  const rows=await seen(),start=rows.find(row=>row.step==='started'&&row.attached&&row.prompt?.includes(match));
  return rows.find(row=>row.step==='ready'&&row.cwd===start?.cwd);
 },match+' MCP ready');
 const config=async(row:Seen):Promise<Config>=>JSON.parse(await readFile(join(row.cwd,'.agents','mcp_config.json'),'utf8')).mcpServers.agentos as Config;
 const shortLimit=async(runTimeoutMs=5000)=>{
  await models.close();
  models=new AntigravityModelConnectionService(join(f.config.privateDir,'model-providers'),{antigravity:{binaryPath:join(dir,'agy'),home:dir,runTimeoutMs}});
 };
 const start=async ({child=()=>({text:'child answer: 43'}),withClaude=true,retries=0,maxRecoveries=0,mainModel=agyModel,workspaceRoot=f.config.home}:{child?:()=>Turn;withClaude?:boolean;retries?:number;maxRecoveries?:number;mainModel?:string;workspaceRoot?:string}={})=>{
  const claude=scriptedModel(request=>userTexts(request).some(text=>text.includes('timeout then Claude'))?{text:'Claude took over'}:child(),[{...nativeSpec,id:childModel,efforts:['off']}]);
  const api:NativeModels={
   connections:async()=>({items:[...(await models.connections()).items,...withClaude?[{id:connectionId,status:'configured',providerId:'anthropic',methodId:'oauth',models:[{id:childModel}]}]:[]]}),
   models:id=>id===agyId?models.models(id):claude.api.models(id),
   streamApproved:(...args)=>args[0]===agyId?models.streamApproved(...args):claude.api.streamApproved(...args),
  };
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,
   projectWakeMs:80,failover:{retries,maxRecoveries,backoffMs:[0]},audit:async()=>{},memory:{status:()=>({state:'ready',detail:'test'}),search:async()=>[],remember:async()=>null,record:async()=>{}}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId:agyId,model:mainModel,restrictToWorkspace:false,...maxRecoveries&&withClaude?{fallbacks:[{connectionId,model:childModel}]}:{}});
  const session=await agent.createSession({});
  return {agent,session,claude};
 };
 const linkedOnly=()=>f.store.set('native-detached-children.json','off');
 const ask=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const replies=async(match:string)=>(await seen()).filter(row=>row.step==='started'&&row.attached&&row.prompt?.includes(match));
 const handoff=async(id:string)=>(await events(id,'tool.result')).find(row=>row.payload.name==='spawn_agent')?.payload;
 const finished=(service:NativeAgentService,id:string)=>service.completion(id,AbortSignal.timeout(20_000));
 const children=(id:string)=>f.db.sql`SELECT id,model,state FROM native_runs WHERE parent_run_id=${id}`;
 const events=(id:string,type:string)=>f.db.sql`SELECT payload FROM native_events WHERE run_id=${id} AND type=${type} ORDER BY seq`;
 const waiting=(id:string)=>until(async()=>{
  const starts=await events(id,'tool.start'),results=await events(id,'tool.result');
  const failed=results.find(row=>row.payload.name==='spawn_agent'&&row.payload.isError);
  if(failed)throw new Error(String(failed.payload.summary));
  return starts.find(row=>row.payload.name==='wait_agent');
 },'wait_agent call');
 const gone=async(row:Seen,settings:Config)=>{
  await expect(stat(row.cwd)).rejects.toMatchObject({code:'ENOENT'});
  await expect(post(settings,'initialize',initialize,1)).rejects.toThrow();
 };

 it('tarsus-ledger: a reply that stops with an open todo item is sent back to it (native-work-ledger.ts)',async()=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'tarsus-ledger');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'list finished'});
  expect((await replies('tarsus-ledger')).length).toBe(2);
 });

 it('tarsus-live: records CLI progress before exit, without replaying or duplicating tools',async()=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'tarsus-live');
  await until(async()=> (await seen()).find(row=>row.step==='tarsus-live-held'),'fake live CLI hold');
  try{
   const live=(await events(run.runId,'tool.start')).find(row=>row.payload.source==='antigravity-cli');
   expect(live?.payload).toMatchObject({name:'exec'});
   expect(await events(run.runId,'message.delta')).toMatchObject([{payload:{text:'파일을 보겠습니다.'}}]);
   expect(await events(run.runId,'message.interim')).toMatchObject([{payload:{text:'파일을 보겠습니다.'}}]);
   expect(await events(run.runId,'run.usage')).toMatchObject([{payload:{turns:1,totalTokens:112,contextTokens:100,reply:{tokens:{input:40,cacheRead:60,output:12,reasoning:8}}}}]);
   const discord=new RunFold(run.runId,'main');
   for(const event of (await agent.detail(session.id)).events)if(event.runId===run.runId)discord.apply(event);
   expect(discord.status.context?.tokens).toBe(100);
   expect(statusSubtext(discord)).toContain('입력 100 · 캐시 60 · 출력 12 · 추론 8');
   expect((await seen()).some(row=>row.step==='tarsus-live-ended')).toBe(false);
  }finally{await writeFile(join(dir,'tarsus-live-release'),'');}
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'확정 답변'});
  const rows=await f.db.sql`SELECT type,payload FROM native_events WHERE run_id=${run.runId} ORDER BY seq`;
  expect(rows.filter(row=>row.type==='tool.start'||row.type==='tool.result').map(row=>[row.type,row.payload.name])).toEqual([
   ['tool.start','exec'],['tool.result','exec'],['tool.start','list_agents'],['tool.result','list_agents'],['tool.start','read_file'],['tool.result','read_file'],
  ]);
  expect(rows.find(row=>row.type==='tool.result'&&row.payload.name==='exec')?.payload).toMatchObject({source:'antigravity-cli',durationMs:300,summary:expect.stringContaining('found')});
  expect(JSON.stringify(rows)).not.toContain('tarsusFake'.repeat(5));
  expect(JSON.stringify(rows)).not.toContain('must not show');
  expect(rows.filter(row=>row.type==='message.final')).toMatchObject([{payload:{text:'확정 답변'}}]);
  const usage=rows.filter(row=>row.type==='run.usage');
 expect(usage.map(row=>row.payload)).toMatchObject([{contextTokens:100,totalTokens:112},{contextTokens:140,totalTokens:270},
  {contextTokens:140,turns:1,totalTokens:270,reply:{tokens:{input:100,cacheRead:140,output:30,reasoning:18}}}]);
 const final=new RunFold(run.runId,'main');
 for(const event of (await agent.detail(session.id)).events)if(event.runId===run.runId)final.apply(event);
 expect(final.status.context?.tokens).toBe(140);
 expect(statusSubtext(final)).toContain('컨텍스트 140/');
 expect(statusSubtext(final)).not.toContain('컨텍스트 270/');
 },30000);

 it('tarsus-live: cancels mid-stream and closes the display tool and reply-local endpoint',async()=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'tarsus-live cancel');
  const row=await opened('tarsus-live cancel'),settings=await config(row);
  await until(async()=> (await events(run.runId,'tool.start')).find(item=>item.payload.source==='antigravity-cli'),'CLI start event');
  await agent.cancel(run.runId);
  expect(await finished(agent,run.runId)).toMatchObject({state:'cancelled',finalText:null});
  expect(await events(run.runId,'tool.result')).toMatchObject([{payload:{source:'antigravity-cli',name:'exec',isError:true}}]);
  expect(await events(run.runId,'message.final')).toEqual([]);
  expect((await seen()).some(item=>item.step==='tarsus-live-ended')).toBe(false);
  await gone(row,settings);
 },30000);

 it('tarsus-live: keeps the CLI steps out of the replacement model request',async()=>{
  const {agent,session,claude}=await start({maxRecoveries:1,child:()=>({text:'tarsus replacement'})});
  const run=await ask(agent,session.id,'tarsus-live failover');
  await until(async()=> (await events(run.runId,'tool.start')).find(item=>item.payload.source==='antigravity-cli'),'CLI tool before failover');
  await writeFile(join(dir,'tarsus-live-release'),'');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'tarsus replacement'});
  const requests=JSON.stringify(claude.requests);
  expect(requests).toContain('tarsus-live failover');
  expect(requests).not.toContain('agy-cli-');
  expect(requests).not.toContain('파일을 보겠습니다.');
  expect(requests).not.toContain('echo ');
  expect(await events(run.runId,'run.question')).toEqual([]);
  expect(await events(run.runId,'tool.start')).toHaveLength(1);
 },30000);

 it('tarsus-legacy-output: retries explicit stream format rejection with JSON, retaining the MCP gate',async()=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'tarsus-legacy-output');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'구버전 응답'});
  const attempts=await replies('tarsus-legacy-output');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]?.cwd).toBe(attempts[0]?.cwd);
  expect(attempts[1]?.allow).toEqual(attempts[0]?.allow);
  expect(await events(run.runId,'tool.start')).toMatchObject([{payload:{name:'list_agents'}}]);
  const usage=await events(run.runId,'run.usage');
  expect(usage).toMatchObject([{payload:{turns:1,totalTokens:120,reply:{tokens:{reasoning:4}}}}]);
  expect(usage[0]?.payload).not.toHaveProperty('contextTokens');
 },30000);

 it('tarsus-queue: writes the main limit reason into history and live status until a slot opens',async()=>{
  await f.store.set('native-agent-limits.json',JSON.stringify({concurrentMainRuns:1}));
  const {agent,session}=await start();
  const busy=await ask(agent,session.id,'hold protocol tarsus-queue');
  await opened('hold protocol tarsus-queue');
  const next=await agent.createSession({});
  const queued=await ask(agent,next.id,'tarsus-queue next');
  const reason='다른 대화 1개가 실행 중이라 차례를 기다립니다 (한도 1개).';
  const waiting={state:'queued',waitReason:reason,waitSetting:'agent.limits.concurrentMainRuns'};
  const detail=await agent.detail(next.id,true);
  expect(detail.runs.find(run=>run.id===queued.runId)).toMatchObject(waiting);
  expect((await agent.historyPage(next.id,{waitReasons:true})).runs.find(run=>run.id===queued.runId)).toMatchObject(waiting);
  const fold=new RunFold(queued.runId,'main');
  for(const event of detail.events)if(event.runId===queued.runId)fold.apply(event);
  expect(stateLine(fold)).toContain(reason);
  await agent.cancel(busy.runId);
  await finished(agent,queued.runId);
  const updated=await agent.detail(next.id,true);
  expect(updated.runs.find(run=>run.id===queued.runId)).not.toHaveProperty('waitReason');
  for(const event of updated.events)if(event.runId===queued.runId)fold.apply(event);
  expect(stateLine(fold)).not.toContain(reason);
 },30000);

 it('tarsus-agy-polling: hands off a running child without repeated status chat',async()=>{
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const workspaceRoot=join(f.root,'hook-test-workspace');await mkdir(workspaceRoot);
  const {agent,session}=await start({workspaceRoot,mainModel:neonModelId,child:()=>({hold,text:'child answer: 43'})});
  const hook=JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'The wait hook ran.'}});
  await writeFile(agent.hooks.globalPath,JSON.stringify({hooks:{PostToolUse:[{matcher:'wait_agent',hooks:[{type:'command',command:`printf '%s' '${hook}'`}]}]}}),{mode:0o600});
  const run=await ask(agent,session.id,'tarsus-agy-polling');
  let childId:string;
  try{
   expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'I delegated the work.'});
   const attempts=(await seen()).filter(row=>row.step==='poll-result'),endpoint=await opened('tarsus-agy-polling');
   expect(attempts).toHaveLength(3);
   for(const attempt of [attempts[0],attempts[2]]){
    expect(attempt?.prompt).toContain('지금 답변을 끝내세요');
    expect(attempt?.prompt).toContain('The wait hook ran.');
   }
   const waits=(await events(run.runId,'tool.result')).filter(row=>row.payload.name==='wait_agent');
   expect(waits).toHaveLength(2);
   expect(waits.every(row=>row.payload.agyCall?.name==='wait_agent'&&row.payload.hook)).toBe(true);
   expect((await seen()).find(row=>row.step==='poll-spawn')?.prompt).toContain('지금 답변을 끝내세요');
   expect((await replies('tarsus-agy-polling'))[0]?.prompt).toContain('짧은 한 문장으로 지금 답변을 끝내세요');
   for(const name of ['spawn_agent','resume_agent','wait_agent'])expect(endpoint.descriptions?.[name]).toContain('지금 답변을 끝내세요');
   expect((await events(run.runId,'message.interim')).map(row=>row.payload.text)).toEqual(['I will delegate this task.','I will record the plan.']);
   expect(await events(run.runId,'message.final')).toMatchObject([{payload:{text:'I delegated the work.'}}]);
   const workers=await children(run.runId);expect(workers).toMatchObject([{state:'running'}]);
   childId=String(workers[0]!.id);
  }finally{release();}
  const wake=await until(async()=>(await f.db.sql`SELECT id,prompt FROM native_runs WHERE session_id=${session.id} AND id<>${run.runId}`).find(row=>String(row.prompt).includes('분리 실행한 하위')),'child completion wake');
  expect(await finished(agent,String(wake.id))).toMatchObject({state:'succeeded',finalText:'handled child wake'});
  const calls=await replies('분리 실행한 하위');expect(calls).toHaveLength(1);
  expect(calls[0]?.prompt).toContain('child answer: 43');
  expect(calls[0]?.prompt).toContain(childId);
  expect(calls[0]?.prompt).toContain('"name":"spawn_agent"');
  expect(calls[0]?.prompt).toContain('이미 맡긴 일을 다시 시작하지 말고');
  expect(await children(String(wake.id))).toEqual([]);
 },60000);

 it('tarsus-agy-resume: resumes a stopped worker and gives the same handoff instruction',async()=>{
  await linkedOnly();
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {agent,session}=await start({child:()=>({hold,text:'child answer: 43'})});
  try{
   const first=await ask(agent,session.id,'tarsus-agy-stop-child');
   expect(await finished(agent,first.runId)).toMatchObject({state:'succeeded'});
   expect(await children(first.runId)).toMatchObject([{state:'cancelled'}]);
   await f.store.set('native-detached-children.json','on');
   const run=await ask(agent,session.id,'tarsus-agy-resume');
   expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'I resumed the work.'});
   expect((await seen()).find(row=>row.step==='resumed')?.prompt).toContain('지금 답변을 끝내세요');
   expect(await children(run.runId)).toMatchObject([{state:'running'}]);
  }finally{release();}
 },60000);

 it('tarsus-agy-ask: receives an ask_user answer without ending the CLI reply',async()=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'tarsus-agy-ask');
  await until(async()=>(await events(run.runId,'run.question')).find(row=>row.payload.state==='asked'),'ask_user question');
  await ask(agent,session.id,'질문: Which color?\n답변: blue');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'answer received in the same CLI reply'});
  expect(await replies('tarsus-agy-ask')).toHaveLength(1);
 },60000);

 it('tarsus-late-notice: a collected child is not announced again, and narration stays out of the final answer',async()=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'tarsus-late-notice');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'답은 43입니다.'});
  expect((await seen()).filter(row=>row.step==='started'&&row.attached)).toHaveLength(1);
  expect((await events(run.runId,'message.interim')).map(row=>row.payload.text)).toEqual(['하위 에이전트를 시작하겠습니다.','The child result is ready.']);
  expect(await events(run.runId,'message.final')).toMatchObject([{payload:{text:'답은 43입니다.'}}]);
 },60000);

 it('tarsus-agy-linked: waits past both old caps and returns the Claude child result',async()=>{
  await linkedOnly();await shortLimit(40_000);
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {agent,session,claude}=await start({child:()=>({hold,text:'child answer: 43'})});
  const run=await ask(agent,session.id,'tarsus-agy-linked collect child result');
  const row=await opened('tarsus-agy-linked collect child result'),settings=await config(row);
  expect((await replies('tarsus-agy-linked collect child result'))[0]?.allow?.slice().sort()).toEqual(row.offered?.map(name=>`mcp(agentos/${name})`).sort());
  expect(row.readOnly?.slice().sort()).toEqual(['list_agents','memory_search']);
  expect(row.descriptions?.wait_agent).toContain('분리할 수 없습니다');
  const wait=await waiting(run.runId);expect(wait.payload.input.timeoutMs).toBe(0);
  await delay(20_500);
  expect((await events(run.runId,'tool.result')).map(item=>item.payload.name)).toEqual(['spawn_agent']);
  release();
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'Gemini used child answer: 43'});
  expect(await children(run.runId)).toMatchObject([{model:childModel,state:'succeeded'}]);
  expect(claude.requests.flatMap(userTexts).join('\n')).toContain('cross-provider child task');
  expect((await events(run.runId,'tool.result')).map(row=>row.payload)).toMatchObject([
   {name:'spawn_agent',isError:false},{name:'wait_agent',isError:false,summary:expect.stringContaining('child answer: 43')},
  ]);
  await gone(row,settings);
 },60000);

 it('sends the native confirmation card and honors a refusal',async()=>{
  const {agent,session}=await start();await agent.setSessionPermissionMode(session.id,{mode:'manual'});
  const run=await ask(agent,session.id,'refuse child');
  const card=await until(async()=>(await events(run.runId,'run.question')).find(row=>row.payload.state==='asked'),'confirmation card');
  await ask(agent,session.id,'질문: '+card.payload.ask.question+'\n답변: 거절');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:expect.stringContaining('refused:')});
  expect(await children(run.runId)).toHaveLength(0);
  expect((await events(run.runId,'tool.result')).map(row=>row.payload)).toMatchObject([{name:'spawn_agent',isError:true,permissionRefused:true}]);
 },60000);

 it('cancels the in-flight wait, the CLI and the linked child',async()=>{
  await linkedOnly();
  const hold=new Promise<void>(()=>{}),{agent,session}=await start({child:()=>({hold,text:'never'})});
  const run=await ask(agent,session.id,'cancel during child wait');
  const row=await opened('cancel during child wait'),settings=await config(row);
  await waiting(run.runId);
  expect((await events(run.runId,'tool.result')).map(row=>row.payload.name)).toEqual(['spawn_agent']);
  expect(await agent.cancel(run.runId)).toMatchObject({state:'cancelled'});
  expect(await children(run.runId)).toMatchObject([{state:'cancelled'}]);
  await gone(row,settings);
 },60000);

 it('hands a steer to the next CLI reply while the existing wait returns',async()=>{
  await linkedOnly();
  const hold=new Promise<void>(()=>{}),{agent,session}=await start({child:()=>({hold,text:'never'})});
  const run=await ask(agent,session.id,'wait before steer');
  const row=await opened('wait before steer'),settings=await config(row);
  await waiting(run.runId);
  expect((await events(run.runId,'tool.result')).map(row=>row.payload.name)).toEqual(['spawn_agent']);
  expect(await ask(agent,session.id,'steer while waiting')).toMatchObject({runId:run.runId,steered:true});
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'received steer'});
  expect((await replies('steer while waiting'))[0]?.prompt).toContain(String((await children(run.runId))[0]!.id));
  expect((await events(run.runId,'tool.result')).map(item=>item.payload)).toMatchObject([
   {name:'spawn_agent',isError:false},{name:'wait_agent',isError:false,summary:expect.stringContaining('아직 일하는 하위 에이전트')},
  ]);
  await gone(row,settings);
 },60000);

 it.each(['short','failed'])('tarsus-%s-steer: only acknowledges the full steer in a successful Neon CLI reply',async(kind)=>{
  const {agent}=await start({mainModel:neonModelId});
  agent.discordManager=id=>id==='123456789';
  const send=(message:string,idempotencyKey=randomUUID())=>agent.submitExternal({channel:'discord',externalRef:'42424242',title:'Synthetic DM',message,idempotencyKey,sender:'Fixture writer',origin:{kind:'dm',channelId:'42424242',userId:'123456789'}});
  const marker='tarsus-'+kind+'-steer';
  const run=await send('hold protocol '+marker+' HALT');
  const [row]=await f.db.sql`SELECT session_id FROM native_runs WHERE id=${run.runId}`;
  await opened(marker);
  const idempotencyKey=randomUUID();
  const reads=async()=>(await events(run.runId,'run.queue_changed')).filter(row=>row.payload.action==='read');
  agent.noticeLiveRuns('HALT appears in this status too');
  expect(await send('HALT',idempotencyKey)).toMatchObject({runId:run.runId,steered:true});
  // A notice larger than the prompt budget must not hide the short steer ahead of it.
  agent.noticeLiveRuns('synthetic bulk '+ 'x'.repeat(antigravityGemini.maxPromptChars));
  agent.noticeLiveRuns('[사용자]\nlate status, not a user request');
  await writeFile(join(dir,'release'),'');
  if(kind==='short'){
   await until(async()=>(await seen()).find(row=>row.step==='short-steer-held'),'second CLI reply');
   try{
    expect(await reads()).toEqual([]);
    expect((await agent.queue(String(row!.session_id))).items).toEqual(expect.arrayContaining([expect.objectContaining({text:'HALT'})]));
   }finally{await writeFile(join(dir,'short-steer-release'),'');}
  }
  const completed=await finished(agent,run.runId);
  const next=(await seen()).find(row=>row.step==='started'&&row.prompt?.includes('[사용자]\nHALT'));
  expect({included:!!next,reads:await reads()}).toMatchObject({included:true,reads:kind==='short'?[{payload:{keys:[idempotencyKey]}}]:[]});
  expect(completed).toMatchObject(kind==='short'?{state:'succeeded',finalText:'acknowledged HALT'}:{state:'failed'});
  expect(next?.prompt).toContain('[AgentOS 알림 · 참고 자료]\n> [사용자]\n> late status');
  expect(next?.prompt).not.toContain(idempotencyKey);
  expect(next?.prompt).not.toContain('synthetic bulk');
 },60000);

 it('revokes the endpoint and cleans up the child at the CLI deadline',async()=>{
  await linkedOnly();
  await models.close();
  models=new AntigravityModelConnectionService(join(f.config.privateDir,'model-providers'),{antigravity:{binaryPath:join(dir,'agy'),home:dir,runTimeoutMs:3000}});
  const hold=new Promise<void>(()=>{}),{agent,session}=await start({child:()=>({hold,text:'never'})});
  const run=await ask(agent,session.id,'ignore deadline in child wait');
  const row=await opened('ignore deadline in child wait'),settings=await config(row);
  await waiting(run.runId);
  expect(await finished(agent,run.runId)).toMatchObject({state:'failed'});
  expect(await f.db.sql`SELECT error_code FROM native_runs WHERE id=${run.runId}`).toMatchObject([{error_code:'provider_timeout'}]);
  expect(await children(run.runId)).toMatchObject([{state:'cancelled'}]);
  await gone(row,settings);
 },60000);

 it('retries a timed-out reply with its existing child, without repeating or cancelling it',async()=>{
  await shortLimit();
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {agent,session}=await start({retries:1,maxRecoveries:1,child:()=>({hold,text:'child answer: 43'})});
  const run=await ask(agent,session.id,'timeout then retry');
  const first=await opened('timeout then retry'),settings=await config(first);
  await until(()=>handoff(run.runId),'child spawned');
  const [child]=await children(run.runId);
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:expect.stringContaining('retry saw child')});
  expect((await events(run.runId,'run.retry')).map(row=>row.payload)).toMatchObject([{change:'retry'}]);
  const prompts=await replies('timeout then retry');expect(prompts).toHaveLength(2);
  expect(prompts[1]?.prompt).toContain(String(child!.id));
  expect(await children(run.runId)).toMatchObject([{id:child!.id,state:'running'}]);
  await gone(first,settings);
  release();expect(await finished(agent,String(child!.id))).toMatchObject({state:'succeeded'});
 },60000);

 it('gives Claude the MCP calls and live child ID when it takes over',async()=>{
  await shortLimit();
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {agent,session,claude}=await start({maxRecoveries:1,child:()=>({hold,text:'child answer: 43'})});
  const run=await ask(agent,session.id,'timeout then Claude');
  await until(()=>handoff(run.runId),'child spawned');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'Claude took over'});
  const [child]=await children(run.runId);
  expect(await children(run.runId)).toMatchObject([{state:'running'}]);
  const takeover=claude.requests.find(request=>userTexts(request).some(text=>text.includes('timeout then Claude')));
  expect(takeover).toBeDefined();
  expect(systemPromptOf(takeover!)).toContain(String(child!.id));
  expect(systemPromptOf(takeover!)).toContain('spawn_agent');
  expect(systemPromptOf(takeover!)).toContain('cross-provider child task');
  release();expect(await finished(agent,String(child!.id))).toMatchObject({state:'succeeded'});
 },60000);

 it('returns a near-deadline wait immediately, detaches the child and wakes the conversation',async()=>{
  await shortLimit();
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {agent,session}=await start({child:()=>({hold,text:'child answer: 43'})});
  const run=await ask(agent,session.id,'wait near deadline');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:expect.stringContaining('분리 실행 중')});
  const observations=await seen(),wait=observations.find(row=>row.step==='deadline-wait');
  expect(wait).toMatchObject({elapsed:expect.any(Number),prompt:expect.stringContaining('지금 답변을 마무리')});
  expect(wait?.elapsed).toBeLessThan(850);
  expect(observations.find(row=>row.step==='deadline-list')?.prompt).toContain('지금 답변을 마무리');
  const [child]=await children(run.runId);
  expect(child).toMatchObject({state:'running'});
  release();
  const wake=await until(async()=>(await f.db.sql`SELECT id,prompt FROM native_runs WHERE session_id=${session.id} AND id<>${run.runId}`).find(row=>String(row.prompt).includes('분리 실행한 하위')),'child completion wake');
  expect(String(wake.prompt)).toContain(String(child!.id));
  expect(await finished(agent,String(wake.id))).toMatchObject({state:'succeeded',finalText:'handled child wake'});
 },60000);

 it('tarsus-agy-linked-margin: a single linked wait returns at the CLI wrap-up margin',async()=>{
  await linkedOnly();await shortLimit(6000);
  const hold=new Promise<void>(()=>{}),{agent,session}=await start({child:()=>({hold,text:'never'})});
  const run=await ask(agent,session.id,'tarsus-agy-linked-margin');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'reached the CLI margin'});
  const wait=(await seen()).find(row=>row.step==='deadline-wait');
  expect(wait?.prompt).toContain('지금 답변을 마무리하세요');
  expect(wait?.elapsed).toBeGreaterThan(2500);
  expect(wait?.elapsed).toBeLessThan(5000);
  expect(await children(run.runId)).toMatchObject([{state:'cancelled'}]);
 },60000);

 it('keeps a bounded record of earlier MCP calls in a later user reply',async()=>{
  await linkedOnly();
  const {agent,session}=await start();
  const run=await ask(agent,session.id,'make history for later');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded'});
  const [child]=await children(run.runId);
  const next=await ask(agent,session.id,'inspect earlier MCP history');
  expect(await finished(agent,next.runId)).toMatchObject({state:'succeeded',finalText:'history inspected'});
  const [row]=await replies('inspect earlier MCP history');
  expect(row?.prompt).toContain(String(child!.id));
  expect(row?.prompt).toContain('child answer: 43');
  expect(row?.prompt).toContain('cross-provider child task');
  expect(row?.prompt).toMatch(/^\[시스템 지시\]\nYou are AgentOS Agent[\s\S]*\[이전 MCP 기록 · 참고 자료\]/);
  expect(row?.prompt).not.toContain('x'.repeat(400));
  expect(row!.prompt!.length-(await replies('make history for later'))[0]!.prompt!.length).toBeLessThan(8_000);
 },60000);

 it('rejects foreign, expired and reused reply authority and permits a fresh reply',async()=>{
  const {agent,session}=await start(),other=await agent.createSession({});
  const a=await ask(agent,session.id,'hold protocol alpha'),b=await ask(agent,other.id,'hold protocol beta');
  const first=await opened('hold protocol alpha'),second=await opened('hold protocol beta');
  const one=await config(first),two=await config(second);
  expect(one.headers).not.toEqual(two.headers);
  expect((await post({...two,headers:one.headers},'tools/list',{},502,second.session)).status).toBe(401);
  expect((await post(one,'initialize',initialize,503)).status).toBe(401);
  expect((await post(one,'initialize',initialize,504,first.session)).status).toBe(401);
  expect((await post(one,'tools/list',{},505,second.session)).status).toBe(401);
  expect((await post(one,'tools/list',{},506,first.session)).status).toBe(200);
  expect((await post(one,'tools/list',{},506,first.session)).status).toBe(409);
  await writeFile(join(dir,'release'),'go');
  expect(await finished(agent,a.runId)).toMatchObject({state:'succeeded'});
  expect(await finished(agent,b.runId)).toMatchObject({state:'succeeded'});
  await gone(first,one);await gone(second,two);
  await agent.close();
  const fresh=(await start()).agent,c=await ask(fresh,session.id,'hold protocol again');
  expect(await finished(fresh,c.runId)).toMatchObject({state:'succeeded'});
 },60000);

 it.each(['deny an AgentOS MCP call','legacy CLI without settings'])('reports %s as a Korean MCP permission error',async(message)=>{
  const {agent,session}=await start();
  const run=await ask(agent,session.id,message);
  expect(await finished(agent,run.runId)).toMatchObject({state:'failed'});
  const [done]=await events(run.runId,'run.finished');
  expect(done?.payload.providerMessage).toContain('AgentOS MCP 도구 권한');
  expect((await replies(message))).toHaveLength(1);
  expect(await children(run.runId)).toHaveLength(0);
  expect(await events(run.runId,'tool.start')).toHaveLength(0);
 },60000);

 it('does not attach to plan mode, Neon planning, titles or a child pinned to agy',async()=>{
  const {agent,session}=await start({withClaude:false});
  await agent.setSessionPermissionMode(session.id,{mode:'plan'});
  const plan=await ask(agent,session.id,'only plan this');
  expect(await finished(agent,plan.runId)).toMatchObject({state:'succeeded',finalText:'no endpoint'});
  await until(async()=>(await seen()).find(row=>row.kind==='title'),'agy title');
  const request={context:{systemPrompt:'test planning',messages:[{role:'user',content:'plan',timestamp:1}],tools:[]},options:{}};
  const output=[];for await(const event of models.streamNeonPlan(agyId,request,{signal:AbortSignal.timeout(10_000),assertCurrent:async()=>{}},5000))output.push(event);
  expect(output.at(-1)).toMatchObject({type:'done',message:{model:neonModelId}});
  await agent.setSessionPermissionMode(session.id,{mode:'auto'});
  await linkedOnly();
  const run=await ask(agent,session.id,'test agy child');
  expect(await finished(agent,run.runId)).toMatchObject({state:'succeeded',finalText:'child had no endpoint'});
  expect(await children(run.runId)).toMatchObject([{model:agyModel,state:'succeeded'}]);
  const observations=(await seen()).filter(row=>row.step==='started');
  for(const kind of ['title','planning','child']){
   expect(observations.filter(row=>row.kind===kind).length).toBeGreaterThan(0);
   expect(observations.filter(row=>row.kind===kind).every(row=>!row.attached&&row.allow===null)).toBe(true);
  }
  const planReply=observations.find(row=>row.kind==='main'&&row.prompt?.includes('only plan this'));
  expect(planReply).toMatchObject({attached:false,allow:null,prompt:expect.stringContaining('이 실행에서 호출할 수 없습니다')});
 },60000);
});
