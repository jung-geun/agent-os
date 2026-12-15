import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {NativeConfig} from '@agent-os/contracts/native-agent';
import {compactAtChoices,defaultCompactAt,NativeContextReport} from '@agent-os/contracts/native-context';
import {NativeAgentService,readStoredConfig,storedConfig} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {compactAt} from '../../apps/control/src/native-compaction.ts';
import {conversationParts,scaleTo} from '../../apps/control/src/native-context.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,toolResults} from './native-model.ts';

// The context breakdown behind the chat's side panel: a real Fastify server, real SQLite and transcript files, a scripted model.
describe('native agent context breakdown',()=>{
 let f:IntegrationFixture,app:FastifyInstance,service:NativeAgentService,base:string,who:'owner'|'agent'|'none',workspace:string,sentTools:string[];
 beforeEach(async()=>{
  f=await integrationFixture();who='owner';sentTools=[];
  workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const model=scriptedModel(request=>{
   sentTools=toolNamesOf(request);
   return toolResults(request).length?{text:'답변 완료: 파일 목록을 확인했습니다.',input:12_345}:{tools:[{name:'exec',args:{command:'echo context-ok'}}],input:9_000};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  // Agent credentials reach Control as a delegated owner principal; the agent routes refuse it.
  const owner=async()=>{if(who==='none')throw new AppError('unauthorized','Owner sign-in required',401);return who==='agent'?{...f.owner,delegated:true as const}:f.owner;};
  registerNativeAgentRoutes(app,{agent:service,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{await service.close();await app.close();await f.close();},60000);
 const call=async(method:string,path:string,body?:unknown)=>{
  const response=await fetch(base+path,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,cache:response.headers.get('cache-control'),json:await response.json() as Record<string,unknown>};
 };
 const enable=(extra:Record<string,unknown>={})=>call('PUT','/api/native-agent/config',{enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false,...extra});
 const sum=(report:NativeContextReport)=>report.parts.reduce((total,part)=>total+part.tokens,0);

 it('is owner-only: no sign-in is 401 and agent credentials are 403, on both routes',async()=>{
  expect(agentRoutePolicies.filter(([,url])=>url.endsWith('/context')).map(([method,url,policy])=>method+' '+url+' '+policy)).toEqual(['GET /api/native-agent/context deny','GET /api/native-agent/sessions/:id/context deny']);
  const id=String((await call('POST','/api/native-agent/sessions',{})).json.id);
  for(const path of ['/api/native-agent/context','/api/native-agent/sessions/'+id+'/context']){
   who='none';expect((await call('GET',path)).status,path).toBe(401);
   who='agent';expect((await call('GET',path)).status,path).toBe(403);
   who='owner';expect((await call('GET',path)).status,path).toBe(200);
  }
  expect((await call('GET','/api/native-agent/sessions/3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11/context')).status).toBe(404);
  expect((await call('GET','/api/native-agent/sessions/not-a-uuid/context')).status).toBe(422);
 });

 it('answers for an empty conversation with the standing parts only, and for no conversation at all',async()=>{
  await enable();
  // The workspace is a git checkout on a feature branch with an AGENTS.md.
  await mkdir(join(workspace,'.git'),{recursive:true});await writeFile(join(workspace,'.git','HEAD'),'ref: refs/heads/feature/side-panel\n');
  await writeFile(join(workspace,'AGENTS.md'),'# 지침\n테스트는 vitest로 돌립니다.\n');
  const id=String((await call('POST','/api/native-agent/sessions',{})).json.id);
  const answer=await call('GET','/api/native-agent/sessions/'+id+'/context');
  expect(answer).toMatchObject({status:200,cache:'no-store'});
  const report=NativeContextReport.parse(answer.json);
  expect(report).toMatchObject({sessionId:id,estimated:true,measured:false,contextWindow:nativeSpec.contextWindow,model:{id:nativeSpec.id,name:nativeSpec.name}});
  expect(report.contextTokens).toBe(sum(report));
  const part=(key:string)=>report.parts.find(item=>item.key===key)!;
  for(const key of ['messages','toolResults','images','summary'])expect(part(key).tokens,key).toBe(0);
  expect(part('system').tokens).toBeGreaterThan(500);
  expect(part('tools').count).toBeGreaterThan(5);
  expect(part('tools').items!.map(item=>item.name)).toEqual(expect.arrayContaining(['exec','read_file','write_file','edit_file','todo_write','spawn_agent','ask_user']));
  expect(part('memory').tokens).toBe(0);
  // Default compaction: 45% of the window; used + free + buffer = window.
  expect(report.compaction).toMatchObject({threshold:defaultCompactAt,auto:true,thresholdTokens:90_000,count:0,failed:0,last:null});
  expect(report.contextTokens+report.compaction.freeTokens+report.compaction.bufferTokens).toBe(report.contextWindow);
  expect(report.workspace).toMatchObject({root:workspace,git:{root:workspace,branch:'feature/side-panel',detached:false},instructions:[{name:'AGENTS.md',path:join(workspace,'AGENTS.md'),truncated:false}]});
  expect(report.workspace.instructions[0]!.preview).toContain('vitest');
  const none=NativeContextReport.parse((await call('GET','/api/native-agent/context')).json);
  expect(none).toMatchObject({sessionId:null,measured:false,contextWindow:nativeSpec.contextWindow});
  expect(none.contextTokens).toBe(sum(none));
 });

 it('after a run, scales the parts to the provider count and lists the tools the run really sent',async()=>{
  await enable();
  const id=String((await call('POST','/api/native-agent/sessions',{title:'컨텍스트'})).json.id);
  const accepted=await call('POST','/api/native-agent/sessions/'+id+'/messages',{message:'작업 폴더의 파일을 보여줘',idempotencyKey:'context-1'});
  await service.completion(String(accepted.json.runId),AbortSignal.timeout(15_000));await service.whenIdle();
  const detail=await call('GET','/api/native-agent/sessions/'+id);
  const usage=(detail.json.events as {type:string;payload:{contextTokens:number}}[]).filter(event=>event.type==='run.usage').at(-1)!.payload.contextTokens;
  expect(usage).toBeGreaterThan(12_000);
  const report=NativeContextReport.parse((await call('GET','/api/native-agent/sessions/'+id+'/context')).json);
  expect(report).toMatchObject({measured:true,contextTokens:usage});
  expect(sum(report)).toBe(usage);
  const part=(key:string)=>report.parts.find(item=>item.key===key)!;
  expect(part('messages').tokens).toBeGreaterThan(0);expect(part('messages').count).toBe(2);
  expect(part('toolResults').tokens).toBeGreaterThan(0);expect(part('toolResults').count).toBe(1);
  // The tool lists are the ones the model was sent, nothing more and nothing less.
  expect([...report.tools.builtin,...report.tools.memory,...report.tools.extra].sort()).toEqual([...sentTools].sort());
  expect(report.compaction.freeTokens).toBe(90_000-usage);
 },30_000);

 it('keeps an owner-chosen compaction threshold, applied and stored apart from the file older versions read',async()=>{
  expect(compactAt).toBe(defaultCompactAt);
  expect(compactAtChoices).toContain(defaultCompactAt);
  expect((await enable({compactAt:0.95})).status).toBe(422);
  expect((await enable({compactAt:0.6})).json).toMatchObject({config:{compactAt:0.6}});
  const report=NativeContextReport.parse((await call('GET','/api/native-agent/context')).json);
  expect(report.compaction).toMatchObject({threshold:0.6,auto:false,thresholdTokens:120_000});
  // native-agent.json keeps the shape older versions parse strictly; the threshold rides in the effort file, which they read only for `effort`.
  const config=JSON.parse(String(await f.store.get('native-agent.json'))) as Record<string,unknown>;
  expect(config).not.toHaveProperty('compactAt');
  expect(JSON.parse(String(await f.store.get('native-agent-effort.json')))).toEqual({effort:'auto',compactAt:0.6});
  const restarted=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:scriptedModel(()=>({text:'x'})).api,store:f.store,audit:async()=>{}});
  await restarted.start();
  expect((await restarted.status()).config.compactAt).toBe(0.6);
  await restarted.close();
  // Back to automatic: the field disappears again.
  expect(((await enable()).json.config as Record<string,unknown>).compactAt).toBeUndefined();
  expect(JSON.parse(String(await f.store.get('native-agent-effort.json')))).toEqual({effort:'auto'});
  const base={enabled:true,connectionId,model:'m',restrictToWorkspace:false,effort:'high' as const,fast:false};
  const files=storedConfig(NativeConfig.parse({...base,compactAt:0.75}));
  expect(readStoredConfig(files.config,files.effort)).toEqual({...base,compactAt:0.75});
  expect(readStoredConfig(files.config,JSON.stringify({effort:'high',compactAt:'lots'}))).toEqual(base);
 });

 it('splits a transcript into messages, tool calls and results, pictures and the summary, and scales exactly',()=>{
  const parts=conversationParts([
   {role:'user',content:[{type:'text',text:'[AgentOS 컨텍스트 요약] 이 대화의 앞부분은 길이 때문에 아래 요약으로 압축되었습니다. 요약은 이 시점까지의 사실이며, 이어지는 메시지가 그 뒤의 진행입니다.\n\n앞의 일'},{type:'text',text:'다음 지시'}],timestamp:0},
   {role:'user',content:[{type:'text',text:'사진 봐줘'},{type:'image',data:'x',mimeType:'image/png'}],timestamp:0},
   {role:'assistant',content:[{type:'text',text:'보겠습니다'},{type:'toolCall',id:'t',name:'read_file',arguments:{path:'/tmp/a'}}],timestamp:0} as never,
   {role:'toolResult',toolCallId:'t',toolName:'read_file',content:[{type:'text',text:'파일 내용'}],isError:false,timestamp:0} as never,
  ]);
  expect(parts.summary.count).toBe(1);expect(parts.summary.tokens).toBeGreaterThan(30);
  expect(parts.images).toEqual({tokens:1500,count:1});
  expect(parts.messages.count).toBe(2);expect(parts.toolResults.count).toBe(1);
  expect(scaleTo([3,0,7,1],100)).toEqual([27,0,64,9]);
  expect(scaleTo([1,1,1],10).reduce((a,b)=>a+b,0)).toBe(10);
  expect(scaleTo([0,0],50)).toEqual([0,0]);
 });
});
