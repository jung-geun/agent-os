import {randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {compactionPolicySettingRows,contextOverflow,defaultCompactionPolicy,filesSection,isContextOverflow,planCutByTurns,readCompactionPolicy,trackFiles} from '../../apps/control/src/native-compaction-policy.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,type Turn} from './native-model.ts';

/*
 * Compaction policy (native-compaction-policy.ts): the settings, turns kept, the structured summary with the files read and changed,
 * and one compaction plus one retry when the provider reports a context overflow. Real NativeAgentService, SQLite and Pi loop.
 */
const user=(text:string,timestamp=1):AgentMessage=>({role:'user',content:[{type:'text',text}],timestamp});
const assistant=(content:unknown[],timestamp=2)=>({role:'assistant',content,api:'x',provider:'x',model:'x',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp}) as unknown as AgentMessage;
const call=(name:string,path:string,id='c1')=>assistant([{type:'toolCall',id,name,arguments:{path}}]);

describe('compaction policy: settings and pure parts',()=>{
 it('reads defaults, and writes and validates the three settings through their rows',async()=>{
  const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  expect(await readCompactionPolicy(store)).toEqual(defaultCompactionPolicy);
  const [turns,format,retry]=compactionPolicySettingRows(store);
  expect(turns!.key).toBe('agent.compactKeepTurns');expect(format!.key).toBe('agent.compactFormat');expect(retry!.key).toBe('agent.compactRetryOnOverflow');
  await turns!.write(turns!.parse('5'));await format!.write(format!.parse('free'));await retry!.write(retry!.parse(false));
  expect(await readCompactionPolicy(store)).toEqual({keepTurns:5,format:'free',retryOnOverflow:false});
  expect(await turns!.read()).toBe(5);
  await turns!.write(turns!.parse(null));
  expect((await readCompactionPolicy(store)).keepTurns).toBeNull();
  for(const bad of ['0','51','2.5','abc'])expect(()=>turns!.parse(bad)).toThrow();
  expect(()=>format!.parse('fancy')).toThrow();expect(()=>retry!.parse('maybe')).toThrow();
  files.set('native-compaction-policy.json','not json');
  expect(await readCompactionPolicy(store)).toEqual(defaultCompactionPolicy);
 });
 it('recognizes context-overflow errors of the common providers, and nothing else',()=>{
  for(const text of ['prompt is too long: 250000 tokens > 200000 maximum','This model\'s maximum context length is 128000 tokens','context_length_exceeded','Your input exceeds the context window of this model','input + max_tokens exceed the context window (1 + 2 > 3)','request too large'])expect(isContextOverflow(text),text).toBe(true);
  for(const text of ['rate limit reached','invalid api key','overloaded',undefined,''])expect(isContextOverflow(text),String(text)).toBe(false);
  expect(contextOverflow.global).toBe(false);
 });
 it('keeps the newest N user turns: the cut is the Nth user message from the end; null when there are not that many or they are too large',()=>{
  const messages=[user('a',1),assistant([{type:'text',text:'A'}]),user('b',3),assistant([{type:'text',text:'B'}]),user('c',5),assistant([{type:'text',text:'C'}]),user('d',7)];
  expect(planCutByTurns(messages,null,200000,1)).toBe(6);
  expect(planCutByTurns(messages,null,200000,2)).toBe(4);
  expect(planCutByTurns(messages,null,200000,3)).toBe(2);
  expect(planCutByTurns(messages,null,200000,4)).toBeNull();
  expect(planCutByTurns(messages,null,40,3)).toBeNull();
  // After an earlier compaction only the messages since count.
  expect(planCutByTurns(messages,{upTo:4,at:7,summary:'s'},200000,1)).toBe(6);
  expect(planCutByTurns(messages,{upTo:4,at:7,summary:'s'},200000,2)).toBeNull();
 });
 it('tracks files the agent read and changed, newest last, and carries them across compactions inside the summary text',()=>{
  const first=trackFiles([user('go'),call('read_file','src/a.ts','1'),call('write_file','src/b.ts','2'),call('edit_file','src/a.ts','3'),call('exec','ignored','4')]);
  expect(first).toEqual({read:['src/a.ts'],modified:['src/b.ts','src/a.ts']});
  const section=filesSection(first);
  expect(section).toContain('## 수정한 파일 / 읽은 파일');
  expect(section).toContain('<modified-files>\nsrc/b.ts\nsrc/a.ts\n</modified-files>');
  expect(section).not.toContain('<read-files>');
  // A later run starts from a transcript that only holds the summary note; its files are read back from it.
  const note=user('[AgentOS 컨텍스트 요약] 이 대화의…\n\n요약 본문'+section);
  const second=trackFiles([note,call('read_file','docs/c.md','5'),call('write_file','src/b.ts','6')]);
  expect(second.modified).toEqual(['src/a.ts','src/b.ts']);
  expect(second.read).toEqual(['docs/c.md']);
  expect(trackFiles([],'x'+section).modified).toEqual(['src/b.ts','src/a.ts']);
  expect(filesSection({read:[],modified:[]})).toBe('');
 });
});

describe('compaction policy in runs',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 const small={...nativeSpec,contextWindow:20000};
 const isSummary=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You compress');
 const lastText=(request:ModelStreamRequest)=>JSON.stringify((request.context as {messages:unknown[]}).messages.at(-1));
 async function make(model:ReturnType<typeof scriptedModel>){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:small.id,restrictToWorkspace:false});
  return service;
 }
 const say=async(service:NativeAgentService,sessionId:string,message:string)=>{
  const accepted=await service.submit(sessionId,{message,idempotencyKey:randomUUID()});
  return service.completion(accepted.runId,AbortSignal.timeout(20_000));
 };
 const compactions=async(service:NativeAgentService,sessionId:string,type='run.compacted')=>(await service.detail(sessionId)).events.filter(event=>event.type===type);

 it('writes the summary in the structured format and appends the files changed; the next run starts from both',async()=>{
  const summaries:ModelStreamRequest[]=[];
  const model=scriptedModel((request):Turn=>{
   if(isSummary(request)){summaries.push(request);return {text:'## 목표\nREADME 정리\n\n## 결정\n간단하게\n\n## 진행 상황\n파일을 만들었다\n\n## 남은 일\n없음',input:1000};}
   const text=lastText(request);
   if(text.includes('write-it'))return {tools:[{name:'write_file',args:{path:'notes.txt',content:'hello'}}],input:100};
   if((request.context as {messages:{role:string}[]}).messages.at(-1)?.role==='toolResult')return {text:'written',input:100};
   return {text:'ok',input:100};
  },[small]);
  const service=await make(model),session=await service.createSession({});
  await say(service,session.id,'write-it');
  await say(service,session.id,'가'.repeat(12000));
  await say(service,session.id,'다음');
  expect(await compactions(service,session.id)).toHaveLength(1);
  expect(systemPromptOf(summaries[0]!)).toContain('"## 목표"');
  expect(systemPromptOf(summaries[0]!)).toContain('"## 남은 일"');
  await say(service,session.id,'마지막');
  const next=JSON.stringify(model.requests.at(-1)!.context);
  expect(next).toContain('## 목표');
  expect(next).toContain('<modified-files>\\nnotes.txt\\n</modified-files>');
  expect(next).toContain('컨텍스트 요약');
 });

 it('writes a free-form summary when the format setting is free (no structure instruction)',async()=>{
  const [,format]=compactionPolicySettingRows(f.store);await format!.write('free');
  const summaries:ModelStreamRequest[]=[];
  const model=scriptedModel((request):Turn=>isSummary(request)?(summaries.push(request),{text:'자유 요약',input:1000}):{text:'ok',input:100},[small]);
  const service=await make(model),session=await service.createSession({});
  await say(service,session.id,'처음');
  await say(service,session.id,'가'.repeat(12000));
  await say(service,session.id,'다음');
  expect(summaries).toHaveLength(1);
  expect(systemPromptOf(summaries[0]!)).not.toContain('"## 목표"');
 });

 it('keeps the newest user turns the setting names (instead of a fifth of the window) and summarizes only what is before them',async()=>{
  const [turns]=compactionPolicySettingRows(f.store);await turns!.write(2);
  const summaries:ModelStreamRequest[]=[];
  const model=scriptedModel((request):Turn=>isSummary(request)?(summaries.push(request),{text:'요약',input:500}):{text:'ok',input:100},[small]);
  const service=await make(model),session=await service.createSession({});
  await say(service,session.id,'alpha');
  await say(service,session.id,'bravo');
  await say(service,session.id,'charlie '+'가'.repeat(9500));
  expect(summaries).toHaveLength(1);
  const summarized=String((summaries[0]!.context as {messages:{content:unknown}[]}).messages[0]!.content);
  expect(summarized).toContain('alpha');
  expect(summarized).not.toContain('bravo');
  const sent=JSON.stringify(model.requests.at(-1)!.context);
  expect(sent).toContain('bravo');expect(sent).toContain('charlie');expect(sent).toContain('컨텍스트 요약');
  expect(sent).not.toContain('"text":"alpha"');
 });

 it('answers a context-overflow error with one compaction and one retry of the same request',async()=>{
  let overflowed=0;
  const model=scriptedModel((request):Turn=>{
   if(isSummary(request))return {text:'## 목표\n요약됨',input:500};
   if(lastText(request).includes('bravo')&&!JSON.stringify(request.context).includes('컨텍스트 요약')){overflowed++;return {fail:{message:'prompt is too long: 250000 tokens > 200000 maximum',code:'invalid_request_error'}};}
   return {text:'answer',input:100};
  },[small]);
  const service=await make(model),session=await service.createSession({});
  await say(service,session.id,'alpha');
  const done=await say(service,session.id,'bravo');
  expect(done.state).toBe('succeeded');
  expect(done.finalText).toBe('answer');
  expect(overflowed).toBe(1);
  const order=model.requests.map(request=>isSummary(request)?'summary':JSON.stringify(request.context).includes('컨텍스트 요약')?'retry':'normal');
  expect(order.slice(-4)).toEqual(['normal','normal','summary','retry']);
  const [record]=await compactions(service,session.id);
  expect(record).toBeDefined();
  expect(record!.payload.trigger).toBe('auto');
  expect(await compactions(service,session.id,'run.compaction_failed')).toHaveLength(0);
  // The retried request still carries the owner's message once.
  expect(JSON.stringify(model.requests.at(-1)!.context).split('bravo').length-1).toBe(1);
 });

 it('does not retry a second overflow: the run fails with the provider\'s message',async()=>{
  const model=scriptedModel((request):Turn=>{
   if(isSummary(request))return {text:'요약',input:500};
   if(lastText(request).includes('bravo')||JSON.stringify(request.context).includes('bravo'))return {fail:{message:'prompt is too long: 250000 tokens > 200000 maximum',code:'invalid_request_error'}};
   return {text:'answer',input:100};
  },[small]);
  const service=await make(model),session=await service.createSession({});
  await say(service,session.id,'alpha');
  const done=await say(service,session.id,'bravo').catch(error=>error);
  const detail=await service.detail(session.id);
  expect(detail.runs.at(-1)!.state).toBe('failed');
  expect(model.requests.filter(isSummary)).toHaveLength(1);
  void done;
 });

 it('fails at once on an overflow when the retry setting is off',async()=>{
  const [,,retry]=compactionPolicySettingRows(f.store);await retry!.write(false);
  const model=scriptedModel((request):Turn=>{
   if(isSummary(request))return {text:'요약',input:500};
   if(lastText(request).includes('bravo'))return {fail:{message:'prompt is too long',code:'invalid_request_error'}};
   return {text:'answer',input:100};
  },[small]);
  const service=await make(model),session=await service.createSession({});
  await say(service,session.id,'alpha');
  await say(service,session.id,'bravo').catch(()=>undefined);
  expect((await service.detail(session.id)).runs.at(-1)!.state).toBe('failed');
  expect(model.requests.filter(isSummary)).toHaveLength(0);
 });
 void writeFile;
});
