import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {InterimBatcher,InterimReplies,interimBatch} from '../../apps/control/src/discord-live.ts';
import {interimSettingRows,readInterimSettings} from '../../apps/control/src/interim-messages.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';
import {chatItems} from '../../apps/web/src/agent-chat-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,type Turn} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

const script=(call:number):Turn=>call===0?{text:'네, 먼저 폴더를 볼게요.',tools:[{name:'list_dir',args:{path:'.'}}]}
 :call===1?{text:'이제 파일을 확인할게요.',tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'모두 끝났습니다.'};

describe('interim messages: what the agent says before its tools',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined,discord:FakeDiscord,directory:string,store:PrivateStore,service:DiscordChannelService|undefined;
 beforeEach(async()=>{
  f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'interim-'));store=new PrivateStore(directory);await store.initialize();
  interimBatch.ms=0;
 },60000);
 afterEach(async()=>{interimBatch.ms=2000;await service?.close();service=undefined;await agent?.close();agent=undefined;await discord.close();await rm(directory,{recursive:true,force:true});await f.close();},60000);
 const boot=async(decide:(call:number)=>Turn=script)=>{
  const model=scriptedModel((_request,call)=>decide(call));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return model;
 };
 const until=async(check:()=>boolean,what:string)=>{for(let i=0;i<400;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out: '+what);};
 const web=async(key:string)=>{
  const session=await agent!.createSession({}),accepted=await agent!.submit(session.id,{message:'점검해 줘',idempotencyKey:key});
  await agent!.completion(accepted.runId);
  return (await agent!.transcript(session.id)).events.filter(event=>event.runId===accepted.runId);
 };

 it('journals each text before tools as message.interim and the last one as message.final; the web shows them in order, also after a reload',async()=>{
  await boot();
  const events=await web('k1');
  expect(events.filter(event=>event.type==='message.interim').map(event=>event.payload.text)).toEqual(['네, 먼저 폴더를 볼게요.','이제 파일을 확인할게요.']);
  expect(events.filter(event=>event.type==='message.final').map(event=>event.payload.text)).toEqual(['모두 끝났습니다.']);
  const types=events.map(event=>event.type).filter(type=>['message.interim','message.final','tool.start','tool.result'].includes(type));
  expect(types).toEqual(['message.interim','tool.start','tool.result','message.interim','tool.start','tool.result','message.final']);
  // The web console folds the same journal (live, or read again after a reload) into bubbles and tool lines in time order.
  const fold=(list:NativeEvent[])=>list.reduce<ConsoleHistory|null>((state,event)=>consoleHistoryReducer(state,event.type==='run.queued'||!state?{type:'snapshot',detail:{session:{id:event.sessionId,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:event.at,updatedAt:event.at},runs:[{id:event.runId,sessionId:event.sessionId,parentRunId:null,role:'main',prompt:'p',state:'running',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:event.at,startedAt:event.at,finishedAt:null,attachments:[]}],events:[],lastSeq:0,truncated:false}}:{type:'event',event:ConsoleEvent.parse(event)}),null);
  for(const list of [events,[...events]]){
   const history=list.reduce<ConsoleHistory|null>((state,event)=>state?consoleHistoryReducer(state,{type:'event',event:ConsoleEvent.parse(event)}):fold([event]),null)!;
   const items=chatItems(buildRunTree(history)[0]!.timeline).filter(item=>item.kind!=='reply').map(item=>item.kind==='say'?'say:'+item.step.text:item.kind);
   expect(items).toEqual(['say:네, 먼저 폴더를 볼게요.','work','say:이제 파일을 확인할게요.','work','say:모두 끝났습니다.']);
  }
 },60000);

 it('the web switch of agent.interimMessages keeps the text out of the web timeline only',async()=>{
  await boot();
  await f.store.set('native-interim-messages.json',JSON.stringify({web:false,channels:true}));
  const events=await web('k2');
  expect(events.filter(event=>event.type==='message.interim').map(event=>event.payload)).toMatchObject([{text:'네, 먼저 폴더를 볼게요.',web:false},{text:'이제 파일을 확인할게요.',web:false}]);
  const history=events.reduce<ConsoleHistory|null>((state,event)=>consoleHistoryReducer(state,state?{type:'event',event:ConsoleEvent.parse(event)}:{type:'snapshot',detail:{session:{id:event.sessionId,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:event.at,updatedAt:event.at},runs:[{id:event.runId,sessionId:event.sessionId,parentRunId:null,role:'main',prompt:'p',state:'running',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:event.at,startedAt:event.at,finishedAt:null,attachments:[]}],events:[],lastSeq:0,truncated:false}}),null)!;
  expect(chatItems(buildRunTree(history)[0]!.timeline).filter(item=>item.kind==='say').map(item=>item.step.text)).toEqual(['모두 끝났습니다.']);
 },60000);

 it('the setting row reads, merges and rejects',async()=>{
  const [row]=interimSettingRows(f.store);
  expect(await row!.read()).toEqual({web:true,channels:true});
  await row!.write(row!.parse({channels:false}));
  expect(await readInterimSettings(f.store)).toEqual({web:true,channels:false});
  await row!.write(row!.parse(true));
  expect(await readInterimSettings(f.store)).toEqual({web:true,channels:true});
  expect(()=>row!.parse({foo:1})).toThrow();
  expect(()=>row!.parse('x')).toThrow();
 });

 it('InterimReplies reports an interim event at once, empty ones not at all; the batcher merges quick ones',async()=>{
  const replies=new InterimReplies(),event=(type:string,payload:Record<string,unknown>)=>({type,payload} as unknown as NativeEvent);
  expect(replies.feed(event('message.interim',{text:'  '}))).toBeNull();
  expect(replies.feed(event('message.interim',{text:'짧게'}))).toEqual({text:'짧게',steers:[],interim:true});
  interimBatch.ms=40;
  const sent:string[]=[],batcher=new InterimBatcher(reply=>sent.push(reply.text));
  batcher.add({text:'하나',steers:[],interim:true});batcher.add({text:'둘',steers:[],interim:true});
  await new Promise(resolve=>setTimeout(resolve,120));
  batcher.add({text:'셋',steers:[],interim:true});batcher.flush();
  expect(sent).toEqual(['하나\n\n둘','셋']);
 });

 const startDiscord=async()=>{
  service=new DiscordChannelService(store,agent!,{apiBase:discord.apiBase,editGapMs:15,reactionGapMs:5,onError:()=>undefined});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service!.status().state==='ready','ready');
 };
 const texts=()=>discord.in(CHANNEL).map(message=>message.content);

 it('Discord gets each interim text as its own new message, in order, then the final answer; none is an edit',async()=>{
  await boot();await startDiscord();
  discord.message('점검해 줘');
  await until(()=>texts().some(text=>text.trim()==='모두 끝났습니다.'),'final');
  await agent!.whenIdle();
  const all=discord.in(CHANNEL);const at=(needle:string)=>all.findIndex(message=>message.content.trim()===needle);
  expect(at('네, 먼저 폴더를 볼게요.')).toBeGreaterThanOrEqual(0);
  expect(at('네, 먼저 폴더를 볼게요.')).toBeLessThan(at('이제 파일을 확인할게요.'));
  expect(at('이제 파일을 확인할게요.')).toBeLessThan(at('모두 끝났습니다.'));
  for(const needle of ['네, 먼저 폴더를 볼게요.','이제 파일을 확인할게요.']){
   const message=all.find(item=>item.content.trim()===needle)!;
   expect(message).toBeTruthy();
   expect(message.body).toMatchObject({allowed_mentions:{parse:[]}});
   // A message of its own that no edit created: the text was never in an edited status message.
   expect(message.history.length).toBeLessThanOrEqual(1);
  }
  expect(all.filter(message=>message.content.trim()==='모두 끝났습니다.')).toHaveLength(1);
 },60000);

 it('turns that follow each other within the window go as one message',async()=>{
  interimBatch.ms=1500;
  await boot();await startDiscord();
  discord.message('점검해 줘');
  await until(()=>texts().some(text=>text.trim()==='모두 끝났습니다.'),'final');
  const merged=discord.in(CHANNEL).filter(message=>message.content.includes('네, 먼저 폴더를 볼게요.'));
  expect(merged.some(message=>message.content.includes('이제 파일을 확인할게요.'))).toBe(true);
 },60000);

 it('switching channel messages off sends the final answer only',async()=>{
  await boot();await startDiscord();
  for(const target of [store,f.store])await target.set('native-interim-messages.json',JSON.stringify({web:true,channels:false}));
  discord.message('점검해 줘');
  await until(()=>texts().some(text=>text.trim()==='모두 끝났습니다.'),'final');
  await agent!.whenIdle();
  expect(texts().some(text=>text.trim()==='네, 먼저 폴더를 볼게요.')).toBe(false);
 },60000);
});
