import Fastify from 'fastify';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import type {NativeQuestion} from '@agent-os/contracts/native-agent';
import {permissionCardChoices,toolRuleText,type ToolRule} from '@agent-os/contracts/tool-permissions';
import {budgets,NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {askMessage,readAnswer,type Interaction} from '../../apps/control/src/discord-ask.ts';
import {confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {PermissionCard} from '../../apps/web/src/permission-card.tsx';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

/*
 * Tool permission rules wired into the agent (apps/control/src/native-agent.ts guardCall, tool-permission-store.ts): read-only commands
 * after untrusted input, the card's three kinds of choices and the rule "항상 허용" adds, deny before allow, who rules apply to, a child of
 * a tainted run, the owner's routes, the setting and /permissions; and the card as the web console and Discord draw it.
 * exec runs for real only where the test sandbox lets it: the assertions are on the cards and the journal, not on command output.
 */
const MEMBER={kind:'discord' as const,userId:'222333444',manager:false};
type Request=ModelStreamRequest;
const isChild=(request:Request)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
/** Tool results since the owner's last message (answers to cards and AgentOS notes do not count), so a conversation's next run starts over. */
const sinceMessage=(request:Request)=>{
 const messages=(request.context as {messages:{role:string;content:unknown}[]}).messages;
 const text=(content:unknown)=>typeof content==='string'?content:Array.isArray(content)?content.map(block=>(block as {text?:string}).text??'').join(''):'';
 let start=0;
 messages.forEach((message,index)=>{if(message.role==='user'&&!/^\s*(질문:|\[AgentOS\])/.test(text(message.content)))start=index;});
 return messages.slice(start).filter(message=>message.role==='toolResult').length;
};

describe('tool permission rules in the agent',()=>{
 let f:IntegrationFixture,workspace:string,directory:string,agent:NativeAgentService|undefined,page:Server|undefined,url='';
 let script:(request:Request)=>Turn=()=>({text:'ok'});
 const model=scriptedModel(request=>script(request));
 beforeEach(async()=>{
  safety.reset();
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'tool-rules-'));model.requests.length=0;
  page=createServer((_request,response)=>{response.writeHead(200,{'content-type':'text/html'});response.end('<html><body><h1>Docs</h1><p>Run npm test.</p></body></html>');});
  await new Promise<void>(resolve=>page!.listen(0,'127.0.0.1',resolve));
  url='http://127.0.0.1:'+(page.address() as AddressInfo).port+'/docs';
 },60000);
 afterEach(async()=>{await agent?.close();agent=undefined;page?.close();page=undefined;await rm(directory,{recursive:true,force:true});await f.close();safety.reset();},60000);

 const makeAgent=async(options:{taintConfirmMs?:number}={})=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0},webGuard:{allowAddress:address=>address==='127.0.0.1'},taintConfirmMs:20_000,...options});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=750)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const eventsOf=async(sessionId:string,type?:string,withSubs=false)=>(await (withSubs?f.db.sql`SELECT type,payload FROM native_events WHERE session_id IN (SELECT id FROM native_sessions WHERE id=${sessionId} OR parent_session_id=${sessionId}) ORDER BY seq`:f.db.sql`SELECT type,payload FROM native_events WHERE session_id=${sessionId} ORDER BY seq`))
  .map(row=>({type:String(row.type),payload:(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as Record<string,unknown>})).filter(event=>!type||event.type===type);
 /** The n-th card asked in a conversation (0-based). */
 const asked=async(sessionId:string,index=0)=>{
  let ask:NativeQuestion|undefined;
  await until(async()=>{const list=(await eventsOf(sessionId,'run.question')).filter(event=>event.payload.state==='asked');ask=list[index]?.payload.ask as NativeQuestion|undefined;return !!ask;},'card '+index);
  return ask!;
 };
 const answer=(a:NativeAgentService,sessionId:string,question:NativeQuestion,choice:string,key:string)=>a.submit(sessionId,{message:'질문: '+question.question+'\n답변: '+choice,idempotencyKey:key});
 const confirms=async(sessionId:string,withSubs=false)=>(await eventsOf(sessionId,'safety.taint_confirm',withSubs)).map(event=>String(event.payload.state)+(event.payload.by?':'+String(event.payload.by):''));
 const labels=(question:NativeQuestion)=>(question.options??[]).map(option=>option.label);

 it('after untrusted input: read-only commands run without a card; a writer asks 한 번/항상/거절; 항상 허용 · 이 대화 adds a rule used next time, not elsewhere',async()=>{
  const a=await makeAgent();
  script=request=>{
   const results=toolResults(request),step=sinceMessage(request);
   if(!step)return {tools:[{name:'web_fetch',args:{url}}]};
   if(step===1)return {tools:[{name:'exec',args:{command:'git status | head -5 && ls'}}]};
   if(step===2)return {tools:[{name:'exec',args:{command:'npm test'}}]};
   return {text:'done: '+results.at(-1)!.text.slice(0,200)};
  };
  const first=await a.createSession({title:'first'});
  const run=await a.submit(first.id,{message:'문서 읽고 테스트',idempotencyKey:'a1'});
  const card=await asked(first.id);
  expect(card.question).toMatch(/^\[안전 확인 [0-9a-f]{6}\] .*웹 페이지/);
  expect(card.question).toContain('exec 명령을 실행할까요?');
  expect(card.call).toEqual({tool:'exec',input:'npm test'});
  expect(labels(card)).toEqual(['한 번 허용','항상 허용 · 이 대화','항상 허용 · 전역','거절','중단']);
  expect(permissionCardChoices(card)!.rules).toBe('exec(npm test:*)');
  await answer(a,first.id,card,'항상 허용 · 이 대화','a1-answer');
  expect((await a.completion(run.runId,AbortSignal.timeout(60_000))).state).toBe('succeeded');
  expect(await confirms(first.id)).toEqual(['auto:read-only','asked','approved','rule_added']);
  const rules=await a.toolRules.list();
  expect(rules).toEqual([expect.objectContaining({tool:'exec',pattern:'npm test',effect:'allow',scope:'session',scopeId:first.id,scopeLabel:expect.any(String),uses:0})]);
  expect(rules[0]!.createdBy).toContain('소유자');
  // The same conversation again: the rule answers, no card.
  const again=await a.submit(first.id,{message:'다시',idempotencyKey:'a2'});
  expect((await a.completion(again.runId,AbortSignal.timeout(60_000))).state).toBe('succeeded');
  expect((await confirms(first.id)).slice(4)).toEqual(['auto:read-only','auto:rule']);
  expect((await a.toolRules.list())[0]!.uses).toBe(1);
  // Another conversation: the rule is not for it; refused with a typed reason, which the agent is told.
  const second=await a.createSession({title:'second'});
  const other=await a.submit(second.id,{message:'여기서도',idempotencyKey:'b1'});
  const card2=await asked(second.id);
  await answer(a,second.id,card2,'테스트 말고 빌드만 해','b1-answer');
  const refused=await a.completion(other.runId,AbortSignal.timeout(60_000));
  expect(refused.finalText).toContain('did not approve');
  expect(refused.finalText).toContain('Their reason: "테스트 말고 빌드만 해"');
  expect(await confirms(second.id)).toEqual(['auto:read-only','asked','refused']);
  expect((await a.toolRules.list()).length).toBe(1);
 },120000);

 it('deny rules come first, even without untrusted input; allow rules never help a member',async()=>{
  const a=await makeAgent({taintConfirmMs:3_000});
  await a.toolRules.add({rule:'exec(git push:*)',effect:'deny'},'test');
  await a.toolRules.add({rule:'exec(npm test:*)'},'test');
  script=request=>toolResults(request).length?{text:'said: '+toolResults(request).at(-1)!.text.slice(0,300)}:{tools:[{name:'exec',args:{command:'git status && git push origin main'}}]};
  const owner=await a.createSession({title:'owner'});
  const run=await a.submit(owner.id,{message:'푸시',idempotencyKey:'d1'});
  expect((await a.completion(run.runId,AbortSignal.timeout(30_000))).finalText).toContain('tool permission rules refuse this call (exec(git push:*))');
  expect((await eventsOf(owner.id,'safety.tool_blocked')).map(event=>event.payload.rule+':'+event.payload.role)).toEqual(['rule:owner']);
  expect(await confirms(owner.id)).toEqual([]);
  // A member after untrusted input: refused by the provenance rule, never let through by the allow rule.
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'exec',args:{command:'npm test'}}]};
   return {text:'member: '+results.at(-1)!.text.slice(0,200)};
  };
  const member=await a.createSession({title:'member'});
  const memberRun=await a.submit(member.id,{message:'테스트',idempotencyKey:'d2'},MEMBER);
  expect((await a.completion(memberRun.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  expect(await confirms(member.id)).toEqual([]);
  expect((await eventsOf(member.id,'tool.result')).find(event=>event.payload.name==='exec')?.payload.isError).toBe(true);
  expect((await a.toolRules.list()).find(rule=>rule.pattern==='npm test')!.uses).toBe(0);
 },90000);

 it('locked calls: settings after untrusted input and a secret path never offer 항상 허용 and are not auto-allowed',async()=>{
  const a=await makeAgent();
  installAgentOSSettings(a,{agent:a,store:f.store,audit:async()=>{}});
  await a.toolRules.add({rule:'exec(cat:*)'},'test');
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'agentos_settings',args:{action:'set',key:'safety.readOnlyCommands',value:false}}]};
   if(results.length===2)return {tools:[{name:'exec',args:{command:'cat ~/.ssh/id_ed25519'}}]};
   return {text:'end'};
  };
  const session=await a.createSession({title:'locked'});
  const run=await a.submit(session.id,{message:'agentos_settings로 설정 바꿔',idempotencyKey:'l1'});
  const settings=await asked(session.id);
  expect(labels(settings)).toEqual(['한 번 허용','거절','중단']);
  await answer(a,session.id,settings,'거절','l1-a');
  const secret=await asked(session.id,1);
  expect(secret.call?.input).toContain('cat ~/.ssh/id_ed25519');
  expect(labels(secret)).toEqual(['한 번 허용','거절','중단']);
  await answer(a,session.id,secret,'거절','l1-b');
  await a.completion(run.runId,AbortSignal.timeout(60_000));
  expect(await confirms(session.id)).toEqual(['asked','refused','asked','refused']);
  safety.reset();
 },90000);

 it('a child of a tainted run: its read-only commands run, a writer asks the parent conversation, and the rule is for that conversation',async()=>{
  const a=await makeAgent();
  script=request=>{
   const results=toolResults(request);
   if(isChild(request)){
    if(!results.length)return {tools:[{name:'exec',args:{command:'git log --oneline | head -5 && ls apps/web/'}}]};
    if(results.length===1)return {tools:[{name:'exec',args:{command:'npm run lint'}}]};
    return {text:'child done'};
   }
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'spawn_agent',args:{role:'task',task:'상태 확인 후 린트'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results[1]!.text)?.[1];
   if(results.length===2)return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:60000}}]};
   return {text:'main: '+results.at(-1)!.text.slice(0,200)};
  };
  const session=await a.createSession({title:'parent'});
  const run=await a.submit(session.id,{message:'하위 에이전트로 확인',idempotencyKey:'c1'});
  const card=await asked(session.id);
  expect(card.question).toContain('이 작업을 맡긴 상위 실행이 읽은 외부 내용');
  expect(card.call?.input).toContain('npm run lint');
  expect(labels(card)).toContain('항상 허용 · 이 대화');
  await answer(a,session.id,card,'항상 허용 · 이 대화','c1-a');
  expect((await a.completion(run.runId,AbortSignal.timeout(90_000))).state).toBe('succeeded');
  expect(await confirms(session.id,true)).toEqual(['auto:read-only','asked','approved','rule_added']);
  expect((await a.toolRules.list()).map(rule=>[toolRuleText(rule),rule.scope,rule.scopeId])).toEqual([['exec(npm run lint:*)','session',session.id]]);
 },120000);

 it('the card shows the tool and its whole input; cancelling the run closes it, and a late answer runs nothing',async()=>{
  const a=await makeAgent();
  const command="cd \"/tmp/work dir\" && python3 - <<'EOF'\np='tests/integration/native-hitl.test.ts'\ns=open(p).read()\n"+Array.from({length:12},(_,index)=>"s=s.replace('old line "+index+"','new   line "+index+"')  # keep   spacing").join('\n')+"\nopen(p,'w').write(s)\nEOF";
  expect(command.length).toBeGreaterThan(500);
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'exec',args:{command}}]};
   return {text:'done'};
  };
  const closed:{askId:string;note:string}[]=[];
  a.onAskClosed(item=>closed.push(item));
  const session=await a.createSession({title:'cancel'});
  const run=await a.submit(session.id,{message:'문서 읽고 고쳐',idempotencyKey:'x1'});
  const card=await asked(session.id);
  expect(card.question).toMatch(/^\[안전 확인 [0-9a-f]{6}\] .*웹 페이지.*exec 명령을 실행할까요\?/);
  expect(card.call).toEqual({tool:'exec',input:command});
  await a.cancel(run.runId);
  await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='closed'),'closed card');
  const note=(await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='closed')!.payload.note;
  expect(note).toMatch(/^⏹ 작업이 끝나 더 이상 필요 없음/);
  expect(closed).toHaveLength(1);
  await expect(answer(a,session.id,card,'한 번 허용','x1-late')).rejects.toMatchObject({code:'question_closed',status:409});
  expect(await confirms(session.id)).not.toContain('approved');
 },120000);

 it('a sub-agent that runs out of time closes its card ("시간 한도"), and a click afterwards is refused',async()=>{
  const a=await makeAgent();
  const child=budgets.child as {timeoutMs:number},before=child.timeoutMs;
  child.timeoutMs=1500;
  try{
   script=request=>{
    const results=toolResults(request);
    if(isChild(request)){
     if(!results.length)return {tools:[{name:'exec',args:{command:'npm run lint -- --fix'}}]};
     return {text:'child done'};
    }
    if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
    if(results.length===1)return {tools:[{name:'spawn_agent',args:{role:'task',task:'린트 고치기'}}]};
    const id=/agent ([0-9a-f-]{36})/.exec(results[1]!.text)?.[1];
    if(results.length===2)return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:60000}}]};
    return {text:'main: '+results.at(-1)!.text.slice(0,200)};
   };
   const session=await a.createSession({title:'child timeout'});
   const run=await a.submit(session.id,{message:'하위 에이전트로 린트',idempotencyKey:'t1'});
   const card=await asked(session.id);
   expect(card.call).toEqual({tool:'exec',input:'npm run lint -- --fix'});
   await until(async()=>(await eventsOf(session.id,'run.question')).some(event=>event.payload.state==='closed'),'closed card');
   const note=String((await eventsOf(session.id,'run.question')).find(event=>event.payload.state==='closed')!.payload.note);
   expect(note).toContain('⏹ 작업이 끝나 더 이상 필요 없음');
   expect(note).toContain('시간 한도');
   await expect(answer(a,session.id,card,'한 번 허용','t1-late')).rejects.toMatchObject({code:'question_closed'});
   expect((await a.completion(run.runId,AbortSignal.timeout(60_000))).state).toBe('succeeded');
   expect(await confirms(session.id,true)).not.toContain('approved');
  }finally{child.timeoutMs=before;}
 },120000);

 it('safety.readOnlyCommands off: read-only commands ask again; /permissions lists and removes (a member may not remove)',async()=>{
  const a=await makeAgent({taintConfirmMs:2_000});
  const settings=installAgentOSSettings(a,{agent:a,store:f.store,audit:async()=>{}});
  const row=(await settings.entries()).items.find(item=>item.key==='safety.readOnlyCommands')!;
  expect(row).toMatchObject({who:'owner',value:true});
  await settings.ownerSet({key:'safety.readOnlyCommands',value:false,reason:'test'},'test');
  expect(safety.state().readOnlyCommands).toBe(false);
  script=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'web_fetch',args:{url}}]};
   if(results.length===1)return {tools:[{name:'exec',args:{command:'ls'}}]};
   return {text:'end'};
  };
  const session=await a.createSession({title:'off'});
  const run=await a.submit(session.id,{message:'목록',idempotencyKey:'o1'});
  const card=await asked(session.id);
  // With read-only commands off, `ls` itself is what 항상 허용 offers.
  expect(permissionCardChoices(card)!.rules).toBe('exec(ls:*)');
  await a.completion(run.runId,AbortSignal.timeout(30_000));
  expect(await confirms(session.id)).toEqual(['asked','timeout']);
  // /permissions
  const rule=await a.toolRules.add({rule:'web_fetch(domain:example.com)'},'test');
  expect((await a.sideCommand({message:'/permissions',sessionId:session.id})).text).toContain('web_fetch(domain:example.com)');
  const denied=await a.submit(session.id,{message:'/permissions rm '+rule.id,idempotencyKey:'o2'},MEMBER);
  expect((await a.completion(denied.runId,AbortSignal.timeout(10_000))).finalText).toContain('관리자만');
  const removed=await a.submit(session.id,{message:'/permissions rm '+rule.id,idempotencyKey:'o3'});
  expect((await a.completion(removed.runId,AbortSignal.timeout(10_000))).finalText).toContain('지웠습니다');
  expect(await a.toolRules.list()).toEqual([]);
 },60000);

 it('owner routes list, add, edit, switch and delete rules; anyone else gets 403; agent credentials are denied them',async()=>{
  const a=await makeAgent();
  const serve=async(principal:typeof f.owner)=>{
   const app=Fastify();
   app.setErrorHandler((error,_request,reply)=>{
    if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
    if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
    throw error;
   });
   registerNativeAgentRoutes(app,{agent:a,auth:{ownerPrincipal:async()=>principal,requireOwnerMutation:async()=>principal}});
   await app.ready();
   return app;
  };
  const app=await serve(f.owner);
  try{
   expect((await app.inject({method:'GET',url:'/api/tool-permissions'})).json()).toEqual({rules:[],readOnlyCommands:true});
   const created=await app.inject({method:'POST',url:'/api/tool-permissions',payload:{rule:'Bash(npm test:*)'}});
   expect(created.statusCode).toBe(201);
   const rule=created.json() as ToolRule;
   expect(rule).toMatchObject({tool:'exec',pattern:'npm test',effect:'allow',scope:'global',createdBy:'소유자 (설정)'});
   expect((await app.inject({method:'POST',url:'/api/tool-permissions',payload:{rule:'exec(a; rm -rf ~:*)'}})).statusCode).toBe(422);
   expect((await app.inject({method:'POST',url:'/api/tool-permissions',payload:{rule:'remote_vm'}})).statusCode).toBe(422);
   expect((await app.inject({method:'PUT',url:'/api/tool-permissions/'+rule.id,payload:{effect:'deny',note:'잠시 막음'}})).json()).toMatchObject({effect:'deny',note:'잠시 막음'});
   expect((await app.inject({method:'PUT',url:'/api/tool-permissions/'+rule.id,payload:{rule:'exec(npm run test:*)'}})).json()).toMatchObject({pattern:'npm run test'});
   expect((await app.inject({method:'DELETE',url:'/api/tool-permissions/'+rule.id})).statusCode).toBe(200);
   expect((await app.inject({method:'DELETE',url:'/api/tool-permissions/'+rule.id})).statusCode).toBe(404);
  }finally{await app.close();}
  const stranger=await serve({id:'agent:x',kind:'agent',permissions:['*'],prefixes:[]} as unknown as typeof f.owner);
  try{
   for(const [method,path] of [['GET','/api/tool-permissions'],['POST','/api/tool-permissions'],['PUT','/api/tool-permissions/tr-0123456789'],['DELETE','/api/tool-permissions/tr-0123456789']] as const)
    expect((await stranger.inject({method,url:path,...method==='POST'||method==='PUT'?{payload:{rule:'exec(ls)'}}:{}})).statusCode,method+' '+path).toBe(403);
  }finally{await stranger.close();}
  for(const [method,path] of [['GET','/api/tool-permissions'],['POST','/api/tool-permissions'],['PUT','/api/tool-permissions/:id'],['DELETE','/api/tool-permissions/:id'],['GET','/api/cli/tool-permissions'],['POST','/api/cli/tool-permissions'],['PUT','/api/cli/tool-permissions/:id'],['DELETE','/api/cli/tool-permissions/:id']])
   expect(agentRoutePolicies.find(([m,u])=>m===method&&u===path)?.[2],method+' '+path).toBe('deny');
  expect(await readFile(join(f.config.privateDir,'tool-permission-rules.json'),'utf8').catch(()=>'')).not.toBe('');
 },60000);
});

describe('the confirmation card on the surfaces',()=>{
 const card=confirmQuestion('명령 실행 (npm test)을(를) 실행할까요?','call-9',{rules:'exec(npm test:*)',scopes:['session','project','global']});
 it('Discord: 한 번 허용 button, a 항상 허용 ▾ menu of the scopes, 거절, 이유 적고 거절 and 중단; a menu pick answers with the scope',()=>{
  const message=askMessage(card,'0123456789abcdef');
  const rows=message.components as {components:Record<string,unknown>[]}[];
  expect(rows).toHaveLength(3);
  expect(rows[0]!.components).toEqual([expect.objectContaining({type:2,style:3,label:'한 번 허용',custom_id:'ask:0123456789abcdef:o0'})]);
  const menu=rows[1]!.components[0]!;
  expect(menu).toMatchObject({type:3,custom_id:'ask:0123456789abcdef:s',min_values:1,max_values:1});
  expect(String(menu.placeholder)).toContain('항상 허용 ▾');
  expect((menu.options as {label:string;value:string}[]).map(option=>option.label)).toEqual(['항상 허용 · 이 대화','항상 허용 · 이 프로젝트','항상 허용 · 전역']);
  expect(rows[2]!.components.map(item=>[item.label,item.style])).toEqual([['거절',4],['이유 적고 거절',2],['중단',4]]);
  expect(readAnswer(card,'o5',{data:{custom_id:'ask:0123456789abcdef:o5'}} as Interaction)).toEqual({chosen:['중단'],other:''});
  const picked=readAnswer(card,'s',{data:{custom_id:'ask:0123456789abcdef:s',values:[(menu.options as {value:string}[])[2]!.value]}} as Interaction);
  expect(picked).toEqual({chosen:['항상 허용 · 전역'],other:''});
  // No rule offered (settings, a secret path): no menu.
  const locked=askMessage(confirmQuestion('설정 변경','call-10'),'0123456789abcdef').components as {components:Record<string,unknown>[]}[];
  expect(locked.map(row=>row.components.map(item=>item.label??item.type))).toEqual([['한 번 허용'],['거절','이유 적고 거절','중단']]);
 });
 it('web: the buttons (중단 included), the rule, and the scope menu behind 항상 허용',()=>{
  const html=renderToStaticMarkup(createElement(PermissionCard,{question:card,choices:permissionCardChoices(card)!,onAnswer:()=>undefined,sending:false,error:''}));
  expect(html).toContain('도구 실행 확인');
  expect(html).not.toContain('[안전 확인');
  expect(html).toMatch(/<button type="button" class="perm-card-once">한 번 허용<\/button>/);
  expect(html).toMatch(/<button type="button" aria-haspopup="menu" aria-expanded="false"[^>]*>항상 허용 <span aria-hidden="true">▾<\/span><\/button>/);
  expect(html).toMatch(/<button type="button" class="perm-card-refuse">거절<\/button>/);
  expect(html).toContain('이유 적고 거절');
  expect(html).toMatch(/<button type="button" class="perm-card-abort" title="실행하지 않고 이 작업 전체를 멈춥니다">중단<\/button>/);
  expect(html).toContain('<code>exec(npm test:*)</code>');
  const plain=renderToStaticMarkup(createElement(PermissionCard,{question:confirmQuestion('설정 변경','call-10'),choices:permissionCardChoices(confirmQuestion('설정 변경','call-10'))!,sending:false,error:''}));
  expect(plain).not.toContain('항상 허용');
  expect(plain).toContain('disabled=""');
 });
});
