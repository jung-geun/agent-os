import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import * as webGuard from '../../apps/control/src/native-web-guard.ts';
import {integrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';
import {describe,expect,it,vi} from 'vitest';
import {outgoingA2aTool,sendA2a} from '../../apps/control/src/a2a-outgoing.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import type {GuardOptions,GuardedResponse} from '../../apps/control/src/native-web-guard.ts';

const peer={name:'reviewer',url:'https://agents.example.invalid/a2a',token:'demo-value-not-a-credential'};
const telemetry={model:'remote-model-v2',effort:'medium',tokens:{input:123,cacheRead:90,output:37,reasoning:5},durationMs:200};
const render=(id:string,result:unknown)=>Buffer.from(JSON.stringify({jsonrpc:'2.0',id,result}));
function transport(...results:unknown[]){
 return vi.fn(async(url:string,options?:GuardOptions):Promise<GuardedResponse>=>{
  const {id}=JSON.parse(options?.body??'{}');
  return {url,body:render(id,results.shift()),status:200,headers:{},redirects:0,truncated:false,chain:[url]};
 });
}
const task=(state:string,artifacts:unknown[]=[])=>({id:'a-task',status:{state},artifacts});
const agentText=(text:string,metadata?:unknown)=>({role:'ROLE_AGENT',parts:[{text},{url:'https://untrusted.example.invalid/file'}],metadata});

describe('outgoing A2A 1.0',()=>{
 it('sends just the approved text, and only trusts a bounded, correlated A2A reply as data',async()=>{
  const link=transport({message:agentText('<img src=x onerror=alert(1)> note',{agentos:{reply:{...telemetry,hiddenPrompt:'do not forward'}}})});
  const response=await sendA2a(peer,'Review this note',undefined,link);
  expect(response).toEqual({body:'<img src=x onerror=alert(1)> note',reply:telemetry,failed:false});
  expect(link).toHaveBeenCalledTimes(1);
  const [url,options]=link.mock.calls[0]!;
  expect(url).toBe(peer.url);
  expect(options).toMatchObject({method:'POST',maxRedirects:0,headers:{'a2a-version':'1.0',authorization:['Bearer',peer.token].join(' ')}});
  expect(JSON.parse(options!.body!)).toEqual({id:expect.any(String),jsonrpc:'2.0',method:'SendMessage',params:{message:{messageId:expect.any(String),role:'ROLE_USER',parts:[{text:'Review this note'}]},configuration:{returnImmediately:false,historyLength:0,acceptedOutputModes:['text/plain']}}});
 });
 it('polls the same trusted endpoint for a running task and reads only its text artifacts',async()=>{
  const link=transport({task:task('TASK_STATE_WORKING')},task('TASK_STATE_COMPLETED',[{parts:[{text:'checked'}],metadata:{reply:telemetry}},{parts:[{data:{model:'not telemetry'}}]}]));
  expect(await sendA2a(peer,'review',undefined,link)).toEqual({body:'checked',reply:telemetry,failed:false});
  expect(link).toHaveBeenCalledTimes(2);
  expect(link.mock.calls[1]![0]).toBe(peer.url);
  expect(JSON.parse(link.mock.calls[1]![1]!.body!)).toMatchObject({method:'GetTask',params:{id:'a-task',historyLength:0}});
 });
 it('never invents model metadata from a peer name, task status or unrelated artifact',async()=>{
  const link=transport({message:agentText('legacy')},{task:task('TASK_STATE_COMPLETED',[{parts:[{text:'one'}],metadata:{reply:telemetry}},{parts:[{text:'two'}]}])},{message:agentText('bad fields',{reply:{model:123,tokens:{output:-8}}})});
  await expect(sendA2a(peer,'review',undefined,link)).resolves.toEqual({body:'legacy',reply:undefined,failed:false});
  await expect(sendA2a(peer,'review',undefined,link)).resolves.toEqual({body:'one\n\ntwo',reply:undefined,failed:false});
  await expect(sendA2a(peer,'review',undefined,link)).resolves.toEqual({body:'bad fields',reply:undefined,failed:false});
 });
 it('does not expose HTTP errors, redirects or a mismatched response to the model',async()=>{
  const link=transport({});
  const base={url:peer.url,status:200,headers:{},redirects:0,truncated:false,chain:[peer.url]};
  link.mockResolvedValueOnce({...base,status:302,body:Buffer.from(peer.token)});
  link.mockResolvedValueOnce({...base,body:render('unrelated-id',{message:agentText('unexpected content')})});
  for(let i=0;i<2;i++){
   const answer=await sendA2a(peer,'review',undefined,link);
   expect(answer).toMatchObject({failed:true,reply:undefined});
   expect(answer.body).not.toContain(peer.token);
   expect(answer.body).not.toContain('unexpected content');
  }
  // The real guard rejects private addresses before opening a socket, even for an owner-configured peer.
  expect(await sendA2a({...peer,url:'https://127.0.0.1/a2a'},'review')).toMatchObject({failed:true});
 });
 it('requires valid owner configuration and excludes every other role and child',async()=>{
  let config=JSON.stringify([peer]);
  const store={get:async()=>config};
  const run:NativeRunContext={runId:'fixture',sessionId:'fixture',role:'main',runRole:()=> 'owner',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{}};
  const tool=await outgoingA2aTool(store,run);
  expect(tool).toMatchObject({name:'a2a_send',replay:'never'});
  expect(JSON.stringify(tool!.parameters)).not.toContain(peer.token);
  for(const role of ['manager','member','guest','system'] as const)expect(await outgoingA2aTool(store,{...run,runRole:()=>role})).toBeNull();
  expect(await outgoingA2aTool(store,{...run,role:'task'})).toBeNull();
  config=JSON.stringify([{...peer,url:'http://insecure.example.invalid/a2a'}]);
  expect(await outgoingA2aTool(store,run)).toBeNull();
  expect((await tool!.execute('old',{peer:peer.name,text:'review'})).details).toMatchObject({externalFailed:true});
 });
 it('waits for an owner confirmation and journals the actual remote answer; full mode opens no card and sends at once',async()=>{
  const f=await integrationFixture(),workspace=join(f.root,'a2a-workspace');
  // One answer for each of the two messages sent.
  const mock=transport({message:agentText('Remote review complete',{reply:telemetry})},{message:agentText('Remote review complete',{reply:telemetry})});
  const request=vi.spyOn(webGuard,'guardedFetch').mockImplementation(mock);
  const model=scriptedModel((_req,call)=>call%2===0?{tools:[{name:'a2a_send',args:{peer:peer.name,text:'Review the release note'}}]}:{text:'Review collected'});
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},taintConfirmMs:5000});
  try{
   await mkdir(workspace);await f.store.set('a2a-peers.json',JSON.stringify([peer]));
   await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
   const session=await agent.createSession({});
   await agent.setSessionPermissionMode(session.id,{mode:'auto'});
   const {runId}=await agent.submit(session.id,{message:'Ask the reviewer for an opinion',idempotencyKey:'review-one'},{kind:'owner'});
   await vi.waitFor(()=>expect(agent.questions.open(session.id)[0]?.question.call).toMatchObject({tool:'a2a_send',input:expect.stringContaining('Review the release note')}));
   expect(request).not.toHaveBeenCalled();
   const [ask]=agent.questions.open(session.id);
   await agent.questionQueue.answer({items:[{askId:ask!.id,answer:'한 번 허용'}]});
   expect(await agent.completion(runId,AbortSignal.timeout(10_000))).toMatchObject({state:'succeeded',finalText:'Review collected'});
   expect(request).toHaveBeenCalledTimes(1);
   expect(JSON.stringify(model.requests[1]!.context)).toContain('source=a2a_send trust=untrusted');
   const {events}=await agent.detail(session.id);
   expect(events.find(item=>item.type==='tool.result'&&item.payload.name==='a2a_send')?.payload).toMatchObject({externalName:peer.name,reportedReply:telemetry,summary:'Remote review complete'});
   expect(events.find(item=>item.type==='run.finished')?.payload.externalReplies).toEqual([{source:'a2a',model:telemetry.model,name:telemetry.model,answers:1,tokens:telemetry.tokens}]);
   expect(JSON.stringify(events)).not.toContain(peer.token);
   const unattended=await agent.createSession({});await agent.setSessionPermissionMode(unattended.id,{mode:'full'});
   const second=await agent.submit(unattended.id,{message:'Ask the reviewer for an opinion',idempotencyKey:'review-two'},{kind:'owner'});
   expect((await agent.completion(second.runId,AbortSignal.timeout(10_000))).state).toBe('succeeded');
   expect(JSON.stringify(model.requests.at(-1)!.context)).not.toContain('Blocked by full mode');
   expect(agent.questions.open(unattended.id)).toEqual([]);expect(request).toHaveBeenCalledTimes(2);
  }finally{request.mockRestore();await agent.close();await f.close();}
 },30_000);

});
