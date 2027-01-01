import Fastify from 'fastify';
import {mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import {modeDecision,permissionModes} from '@agent-os/contracts/permission-mode';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {builtinToolRisk} from '../../apps/control/src/run-policy.ts';
import {modeCall,modeConfirmText,modeHiddenTools,permissionModeFile} from '../../apps/control/src/native-permission-mode.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,type Turn} from './native-model.ts';

/*
 * Tool permission modes (packages/contracts/src/permission-mode.ts, apps/control/src/native-permission-mode.ts) wired into the real
 * agent: scripted model, real file tools and database. exec is never actually run here (the test sandbox cannot): its card is
 * refused, and its decision is checked with modeCall.
 */
const MEMBER={kind:'discord' as const,userId:'222333444',manager:false};
type Request=ModelStreamRequest;
const isChild=(request:Request)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

describe('permission modes: the decision with a call\'s arguments',()=>{
 const root='/work/space';
 it('judges every built-in tool of run-policy.ts as the contract does, and the contract table lists each with its risk',async()=>{
  const table=await readFile(new URL('../../packages/contracts/src/permission-mode.test.ts',import.meta.url),'utf8');
  for(const [tool,risk] of Object.entries(builtinToolRisk)){
   expect(table,tool+' in the contract table').toContain(`['${tool}','${risk}'`);
   for(const mode of permissionModes){
    const call=modeCall(mode,tool,{},{root});
    // apply_patch only changes files inside the work folder (native-tools-openclaw/fs-tools.ts), so it is always in it.
    expect(call.decision,mode+' '+tool).toBe(modeDecision(mode,{tool,risk,inWorkspace:tool==='write_file'||tool==='edit_file'?false:tool==='apply_patch'?true:undefined}));
   }
  }
  const names=Object.keys(builtinToolRisk);
  expect([...modeHiddenTools('plan',names)].sort()).toEqual(names.filter(name=>builtinToolRisk[name]!=='read').sort());
  for(const mode of ['auto','manual','acceptEdits'] as const)expect(modeHiddenTools(mode,names).size).toBe(0);
 });

 it('refines it by arguments: the work folder, read-only actions, vendor CLI children, MCP tools',()=>{
  const at=(mode:Parameters<typeof modeCall>[0],tool:string,args:unknown)=>modeCall(mode,tool,args,{root}).decision;
  expect([at('manual','exec',{command:'ls'}),at('acceptEdits','exec',{command:'ls'}),at('plan','exec',{command:'ls'}),at('auto','exec',{command:'ls'})]).toEqual(['confirm','confirm','hide','allow']);
  expect(modeCall('acceptEdits','exec',{command:'npm test'},{root}).summary).toBe('npm test');
  expect(at('acceptEdits','write_file',{path:'src/a.ts',content:''})).toBe('allow');
  expect(at('acceptEdits','edit_file',{path:root+'/src/a.ts',oldText:'a',newText:'b'})).toBe('allow');
  expect(at('acceptEdits','write_file',{path:'../outside.txt',content:''})).toBe('confirm');
  expect(at('acceptEdits','write_file',{path:'~/notes.txt',content:''})).toBe('confirm');
  expect(at('acceptEdits','write_file',{content:''})).toBe('confirm');
  expect(at('manual','write_file',{path:'src/a.ts',content:''})).toBe('confirm');
  expect(modeCall('manual','write_file',{path:'../o.txt'},{root}).summary).toContain('작업 폴더 밖');
  expect([at('manual','terminal',{action:'read'}),at('manual','terminal',{action:'send',input:'rm -rf x'}),at('manual','agentos_settings',{action:'get',key:'a'}),at('manual','agentos_settings',{action:'set',key:'a',value:1})]).toEqual(['allow','confirm','allow','confirm']);
  expect([at('acceptEdits','worktree',{action:'diff'}),at('acceptEdits','worktree',{action:'merge'}),at('manual','remote_vm',{action:'list'}),at('manual','remote_vm',{action:'create'})]).toEqual(['allow','confirm','allow','confirm']);
  // A child on a vendor CLI runs tools the mode cannot see: it asks like a command; a native child is judged call by call itself.
  expect([at('manual','spawn_agent',{role:'task',task:'x'}),at('manual','spawn_agent',{role:'task',task:'x',engine:'native'}),at('manual','spawn_agent',{role:'task',task:'x',engine:'antigravity'}),at('acceptEdits','spawn_agent',{engine:'muse-code'}),at('plan','spawn_agent',{engine:'muse-code'})]).toEqual(['allow','allow','confirm','confirm','hide']);
  expect([at('manual','mcp__notion__search',{}),at('plan','mcp__notion__search',{}),at('manual','some_plugin_tool',{})]).toEqual(['confirm','hide','confirm']);
  const text=modeConfirmText(modeCall('manual','edit_file',{path:'src/a.ts'},{root}),'x'.repeat(400));
  expect(text).toContain('권한 모드 "수동": 파일 편집');
 });
});

describe('permission modes in the agent',()=>{
 let f:IntegrationFixture,workspace:string,directory:string,agent:NativeAgentService|undefined;
 let script:(request:Request)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request));
 beforeEach(async()=>{
  safety.reset();
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'permission-mode-'));model.requests.length=0;
 },60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await rm(directory,{recursive:true,force:true});await f.close();safety.reset();},60000);

 const makeAgent=async(options:{taintConfirmMs?:number}={})=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},...options});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=500)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const eventsOf=async(sessionId:string,type?:string,withSubs=false)=>(await (withSubs?f.db.sql`SELECT type,payload FROM native_events WHERE session_id IN (SELECT id FROM native_sessions WHERE id=${sessionId} OR parent_session_id=${sessionId}) ORDER BY seq`:f.db.sql`SELECT type,payload FROM native_events WHERE session_id=${sessionId} ORDER BY seq`))
  .map(row=>({type:String(row.type),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>})).filter(event=>!type||event.type===type);
 /** The n-th confirmation card asked in a conversation (0-based). */
 const asked=async(sessionId:string,index=0)=>{
  let question='';
  await until(async()=>{const list=(await eventsOf(sessionId,'run.question')).filter(event=>event.payload.state==='asked');question=String((list[index]?.payload.ask as {question?:string}|undefined)?.question??'');return !!question;},'card '+index);
  return question;
 };
 const answer=(a:NativeAgentService,sessionId:string,question:string,choice:'실행 허용'|'거절',key:string)=>a.submit(sessionId,{message:'질문: '+question+'\n답변: '+choice,idempotencyKey:key});
 const exists=(path:string)=>stat(path).then(()=>true,()=>false);
 const confirmStates=async(sessionId:string,withSubs=false)=>(await eventsOf(sessionId,'safety.taint_confirm',withSubs)).map(event=>event.payload.state+':'+String(event.payload.mode??'-'));

 it('keeps a mode per conversation that follows the owner default until chosen, in list, detail, /mode and the settings catalogue',async()=>{
  const a=await makeAgent();
  const session=await a.createSession({title:'one'});
  expect((await a.getSession(session.id)).permissionMode).toBe('auto');
  expect(await a.permissionMode(session.id)).toEqual({mode:'auto',own:false});
  // The owner's default (agent.permissionMode): the owner's alone, read by every conversation that has not chosen.
  const settings=installAgentOSSettings(a,{agent:a,store:f.store,audit:async()=>{}});
  const row=(await settings.entries()).items.find(item=>item.key==='agent.permissionMode')!;
  expect(row).toMatchObject({who:'owner',value:'auto',group:'에이전트'});
  await settings.ownerSet({key:'agent.permissionMode',value:'manual',reason:'test'},'test');
  expect(JSON.parse((await f.store.get(permissionModeFile))!)).toEqual({mode:'manual'});
  expect((await a.getSession(session.id)).permissionMode).toBe('manual');
  expect((await a.listSessions()).items.find(item=>item.id===session.id)?.permissionMode).toBe('manual');
  await expect(settings.ownerSet({key:'agent.permissionMode',value:'bypass',reason:'test'},'test')).rejects.toThrow(/auto, manual, acceptEdits, plan/);
  // The conversation's own choice wins over the default from then on.
  expect((await a.setSessionPermissionMode(session.id,{mode:'plan'})).permissionMode).toBe('plan');
  await settings.ownerSet({key:'agent.permissionMode',value:'auto',reason:'test'},'test');
  expect(await a.permissionMode(session.id)).toEqual({mode:'plan',own:true});
  await expect(a.setSessionPermissionMode(session.id,{mode:'yolo'})).rejects.toMatchObject({code:'invalid_input'});
  // /mode: shown beside the conversation, changed on record; in a chat channel only a manager changes it.
  expect((await a.sideCommand({message:'/mode',sessionId:session.id})).text).toMatch(/권한 모드: \*\*계획\*\*[\s\S]*계획 — 편집하기 전에 탐색하고 계획을 제시 ← 사용 중/);
  const changed=await a.submit(session.id,{message:'/mode edits',idempotencyKey:'m1'});
  expect((await a.completion(changed.runId,AbortSignal.timeout(10_000))).finalText).toContain('**편집 수락**');
  expect((await a.getSession(session.id)).permissionMode).toBe('acceptEdits');
  const refused=await a.submit(session.id,{message:'/mode auto',idempotencyKey:'m2'},MEMBER);
  expect((await a.completion(refused.runId,AbortSignal.timeout(10_000))).finalText).toContain('관리자만');
  expect((await a.getSession(session.id)).permissionMode).toBe('acceptEdits');
  const wrong=await a.submit(session.id,{message:'/mode bypass',idempotencyKey:'m3'});
  expect((await a.completion(wrong.runId,AbortSignal.timeout(10_000))).finalText).toContain('`plan`, `full`, `allowed` 중 하나');
 },60000);

 it('plan: only read tools are offered, the prompt says to plan, and a write called by name is refused and never runs',async()=>{
  const a=await makeAgent();
  const session=await a.createSession({title:'plan'});
  await a.setSessionPermissionMode(session.id,{mode:'plan'});
  const target=join(workspace,'plan.txt');
  script=request=>toolResults(request).length?{text:'plan: '+toolResults(request).at(-1)!.text.slice(0,200)}:{tools:[{name:'write_file',args:{path:target,content:'x'}}]};
  const run=await a.submit(session.id,{message:'계획 세워줘',idempotencyKey:'p1'});
  const done=await a.completion(run.runId,AbortSignal.timeout(20_000));
  expect(done.state).toBe('succeeded');
  const offered=toolNamesOf(model.requests[0]!);
  expect(offered).toContain('read_file');
  expect(offered).toContain('todo_write');
  for(const name of ['write_file','edit_file','exec','terminal','spawn_agent','rename_conversation','agentos_settings'])expect(offered,name).not.toContain(name);
  expect(offered.filter(name=>builtinToolRisk[name]!=='read')).toEqual([]);
  expect(systemPromptOf(model.requests[0]!)).toContain('권한 모드: 계획');
  expect(await exists(target)).toBe(false);
  expect((await eventsOf(session.id,'safety.tool_blocked')).map(event=>event.payload)).toEqual([expect.objectContaining({tool:'write_file',rule:'mode-plan',role:'owner'})]);
  expect((await eventsOf(session.id,'tool.result')).find(event=>event.payload.name==='write_file')?.payload.isError).toBe(true);
 },60000);

 it('plan switched on while a run works refuses its next call before it runs (checked at the call, not only in the list)',async()=>{
  const a=await makeAgent();
  const session=await a.createSession({title:'switch'});
  const target=join(workspace,'switch.txt');
  let release=()=>{};const hold=new Promise<void>(resolve=>{release=resolve;});
  script=request=>toolResults(request).length?{text:'said: '+toolResults(request).at(-1)!.text.slice(0,300)}:{hold,tools:[{name:'write_file',args:{path:target,content:'x'}}]};
  const run=await a.submit(session.id,{message:'써줘',idempotencyKey:'s1'});
  await until(()=>model.requests.length>=1,'first request');
  expect(toolNamesOf(model.requests[0]!)).toContain('write_file');
  await a.setSessionPermissionMode(session.id,{mode:'plan'});
  release();
  const done=await a.completion(run.runId,AbortSignal.timeout(20_000));
  expect(done.finalText).toContain('not available in plan mode');
  expect(await exists(target)).toBe(false);
  expect((await eventsOf(session.id,'safety.tool_blocked')).map(event=>event.payload.rule)).toEqual(['mode-plan']);
 },60000);

 it('manual: reading runs, edit_file asks the requester; 실행 허용 runs it once, 거절 leaves the file alone',async()=>{
  const a=await makeAgent({taintConfirmMs:20_000});
  const file=join(workspace,'notes.txt');await writeFile(file,'old text');
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'read_file',args:{path:file}}]};
   if(results.length===1)return {tools:[{name:'edit_file',args:{path:file,oldText:'old',newText:'new'}}]};
   return {text:'edit said: '+results.at(-1)!.text.slice(0,200)};
  };
  const session=await a.createSession({title:'manual'});
  await a.setSessionPermissionMode(session.id,{mode:'manual'});
  const run=await a.submit(session.id,{message:'고쳐줘',idempotencyKey:'n1'});
  const question=await asked(session.id);
  expect(question).toMatch(/^\[안전 확인 [0-9a-f]{6}\] 권한 모드 "수동": 파일 편집 전에 확인합니다 — edit_file: /);
  // Asked before it ran: the file is as it was.
  expect(await readFile(file,'utf8')).toBe('old text');
  const card=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='asked')!.payload.ask as {options:{label:string;description:string}[]};
  // 한 번 허용 / 항상 허용 (the folder of the file, tool-permissions.ts) / 거절; the older "실행 허용" answer still approves once.
  expect(card.options.map(option=>option.label+' · '+option.description)).toEqual(['한 번 허용 · 이 호출만 실행합니다','항상 허용 · 이 대화 · edit('+workspace+'/**)','항상 허용 · 전역 · edit('+workspace+'/**)','거절 · 실행하지 않습니다 · 직접 입력하면 이유와 함께 거절','중단 · 실행하지 않고 이 작업 전체를 멈춥니다']);
  await answer(a,session.id,question,'실행 허용','n1-a');
  expect((await a.completion(run.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect(await readFile(file,'utf8')).toBe('new text');
  expect(await confirmStates(session.id)).toEqual(['asked:manual','approved:manual']);
  expect(systemPromptOf(model.requests[0]!)).toContain('권한 모드: 수동');
  // Refused: the call never runs, the model is told not to work around it.
  await writeFile(file,'old again');
  const second=await a.createSession({title:'manual 2'});
  await a.setSessionPermissionMode(second.id,{mode:'manual'});
  const refused=await a.submit(second.id,{message:'고쳐줘',idempotencyKey:'n2'});
  await answer(a,second.id,await asked(second.id),'거절','n2-a');
  expect((await a.completion(refused.runId,AbortSignal.timeout(20_000))).finalText).toContain('did not approve');
  expect(await readFile(file,'utf8')).toBe('old again');
  expect(await confirmStates(second.id)).toEqual(['asked:manual','refused:manual']);
 },90000);

 it('acceptEdits: a file in the work folder is written at once; a write outside and exec ask (exec refused, never run)',async()=>{
  const a=await makeAgent({taintConfirmMs:20_000});
  const inside=join(workspace,'inside.txt'),outside=join(directory,'outside.txt'),marker=join(directory,'ran');
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'write_file',args:{path:inside,content:'in'}}]};
   if(results.length===1)return {tools:[{name:'write_file',args:{path:outside,content:'out'}}]};
   if(results.length===2)return {tools:[{name:'exec',args:{command:'touch '+marker}}]};
   return {text:'exec said: '+results.at(-1)!.text.slice(0,200)};
  };
  const session=await a.createSession({title:'edits'});
  await a.setSessionPermissionMode(session.id,{mode:'acceptEdits'});
  const run=await a.submit(session.id,{message:'써줘',idempotencyKey:'e1'});
  const first=await asked(session.id,0);
  // The card is for the write outside; the one inside was already written without asking.
  expect(first).toContain('write_file: '+outside+' (작업 폴더 밖)');
  expect(await readFile(inside,'utf8')).toBe('in');
  expect(await exists(outside)).toBe(false);
  await answer(a,session.id,first,'실행 허용','e1-a');
  const second=await asked(session.id,1);
  expect(second).toContain('명령 실행 전에 확인합니다 — exec: touch');
  expect(await readFile(outside,'utf8')).toBe('out');
  await answer(a,session.id,second,'거절','e1-b');
  const done=await a.completion(run.runId,AbortSignal.timeout(20_000));
  expect(done.finalText).toContain('did not approve');
  expect(await exists(marker)).toBe(false);
  expect(await confirmStates(session.id)).toEqual(['asked:acceptEdits','approved:acceptEdits','asked:acceptEdits','refused:acceptEdits']);
 },90000);

 it('sub-agents follow their parent conversation: a child\'s write asks on the parent\'s card in manual, and plan reaches a running child',async()=>{
  const a=await makeAgent({taintConfirmMs:20_000});
  const target=join(workspace,'child.txt');
  let release=()=>{};let hold:Promise<void>|undefined;
  script=request=>{
   const results=toolResults(request);
   if(isChild(request))return results.length?{text:'child: '+results.at(-1)!.text.slice(0,200)}:{...hold?{hold}:{},tools:[{name:'write_file',args:{path:target,content:'by child'}}]};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'write the file'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1];
   if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};
   return {text:'main: '+results.at(-1)!.text.slice(0,300)};
  };
  const session=await a.createSession({title:'children'});
  await a.setSessionPermissionMode(session.id,{mode:'manual'});
  const run=await a.submit(session.id,{message:'하위 에이전트로 써줘',idempotencyKey:'c1'});
  // spawn_agent itself never asks (the child is judged call by call); the child's write asks the parent conversation's requester.
  const question=await asked(session.id);
  expect(question).toContain('권한 모드 "수동"');
  expect(question).toContain('write_file');
  expect(await exists(target)).toBe(false);
  await answer(a,session.id,question,'실행 허용','c1-a');
  expect((await a.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(await readFile(target,'utf8')).toBe('by child');
  const child=model.requests.find(isChild)!;
  expect(systemPromptOf(child)).toContain('권한 모드: 수동');
  expect(await confirmStates(session.id,true)).toEqual(['asked:manual','approved:manual']);
  // A child already at work when its parent conversation switches to plan: its next call is refused.
  await rm(target);
  hold=new Promise<void>(resolve=>{release=resolve;});
  const other=await a.createSession({title:'children 2'}),before=model.requests.filter(isChild).length;
  const second=await a.submit(other.id,{message:'하위 에이전트로 써줘',idempotencyKey:'c2'});
  await until(()=>model.requests.filter(isChild).length>before,'second child request');
  await a.setSessionPermissionMode(other.id,{mode:'plan'});
  release();
  await a.completion(second.runId,AbortSignal.timeout(30_000));
  expect(await exists(target)).toBe(false);
  expect((await eventsOf(other.id,'safety.tool_blocked',true)).map(event=>event.payload.tool+':'+event.payload.rule)).toEqual(['write_file:mode-plan']);
 },120000);

 it('with the role policy the stricter wins: a member in acceptEdits is refused outside the work folder (no card) and gets no write tool in plan',async()=>{
  const a=await makeAgent({taintConfirmMs:5_000});
  const inside=join(workspace,'member.txt'),outside=join(directory,'member-out.txt');
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'write_file',args:{path:outside,content:'x'}}]};
   if(results.length===1)return {tools:[{name:'write_file',args:{path:inside,content:'member'}}]};
   return {text:'done: '+results.map(item=>item.text.slice(0,80)).join(' | ')};
  };
  const session=await a.createSession({title:'member'});
  await a.setSessionPermissionMode(session.id,{mode:'acceptEdits'});
  const run=await a.submit(session.id,{message:'써줘',idempotencyKey:'r1'},MEMBER);
  expect((await a.completion(run.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect(await exists(outside)).toBe(false);
  expect(await readFile(inside,'utf8')).toBe('member');
  expect((await eventsOf(session.id,'safety.tool_blocked')).map(event=>event.payload.rule+':'+event.payload.role)).toEqual(['policy:member']);
  expect(await confirmStates(session.id)).toEqual([]);
  // plan on top of the member policy: the write tool is not even offered.
  model.requests.length=0;
  await a.setSessionPermissionMode(session.id,{mode:'plan'});
  script=()=>({text:'plan only'});
  const planned=await a.submit(session.id,{message:'계획만',idempotencyKey:'r2'},MEMBER);
  await a.completion(planned.runId,AbortSignal.timeout(20_000));
  expect(toolNamesOf(model.requests[0]!)).not.toContain('write_file');
  expect(systemPromptOf(model.requests[0]!)).toContain('일반 사용자');
 },60000);

 it('owner routes: read and set a conversation\'s mode, read the default; agent credentials are denied them',async()=>{
  const a=await makeAgent();
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  registerNativeAgentRoutes(app,{agent:a,auth:{ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner}});
  await app.ready();
  try{
   const session=await a.createSession({title:'routes'});
   expect((await app.inject({method:'GET',url:'/api/native-agent/permission-mode'})).json()).toEqual({mode:'auto',own:false});
   expect((await app.inject({method:'GET',url:'/api/native-agent/sessions/'+session.id+'/permission-mode'})).json()).toEqual({mode:'auto',own:false});
   const put=await app.inject({method:'PUT',url:'/api/native-agent/sessions/'+session.id+'/permission-mode',payload:{mode:'manual'}});
   expect(put.statusCode).toBe(200);
   expect(put.json()).toMatchObject({id:session.id,permissionMode:'manual'});
   expect((await app.inject({method:'PUT',url:'/api/native-agent/sessions/'+session.id+'/permission-mode',payload:{mode:'bypass'}})).statusCode).toBe(422);
   expect((await app.inject({method:'GET',url:'/api/native-agent/sessions/'+session.id+'/permission-mode'})).json()).toEqual({mode:'manual',own:true});
   expect((await app.inject({method:'GET',url:'/api/native-agent/sessions/'+session.id})).json().session.permissionMode).toBe('manual');
   expect((await app.inject({method:'GET',url:'/api/native-agent/sessions'})).json().items[0].permissionMode).toBe('manual');
   expect((await app.inject({method:'GET',url:'/api/native-agent/sessions/00000000-0000-4000-8000-000000000000/permission-mode'})).statusCode).toBe(404);
  }finally{await app.close();}
  for(const [method,url] of [['PUT','/api/native-agent/sessions/:id/permission-mode'],['GET','/api/native-agent/sessions/:id/permission-mode'],['GET','/api/native-agent/permission-mode']])
   expect(agentRoutePolicies.find(([m,u])=>m===method&&u===url)?.[2],method+' '+url).toBe('deny');
 },60000);
});
