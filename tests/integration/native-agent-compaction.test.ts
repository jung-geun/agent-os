import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {exportMarkdown} from '../../apps/control/src/native-export.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

// Real SQLite, real Pi agent loop and real files; only the model is scripted.
describe('context compaction records and /compact',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 // A 20 000-token window: automatic compaction starts above 9 000 tokens. Priced, so the summary request has a cost.
 const small={...nativeSpec,contextWindow:20000,name:'Haiku 5.5',cost:{input:1,output:5,cacheRead:0.1,cacheWrite:1.25}};
 const big='가'.repeat(12000);
 const isSummary=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You compress');
 async function make(model:ReturnType<typeof scriptedModel>,errors:unknown[]=[]){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},onError:error=>errors.push(error)});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:small.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const events=async(service:NativeAgentService,sessionId:string,type?:NativeEvent['type'])=>(await service.detail(sessionId)).events.filter(event=>!type||event.type===type);
 const command=async(service:NativeAgentService,sessionId:string,message:string)=>{const accepted=await send(service,sessionId,message);return {accepted,text:(await finish(service,accepted.runId)).finalText??''};};
 const until=async(check:()=>boolean)=>{for(let index=0;index<200&&!check();index++)await new Promise(resolve=>setTimeout(resolve,25));expect(check()).toBe(true);};

 it('journals an automatic compaction with its full record: sizes, messages, summary, model, cost and time',async()=>{
  const summary='요약: 사용자가 긴 자료를 보냈고 에이전트가 답했다. '+'세부 '.repeat(200);
  const model=scriptedModel(request=>isSummary(request)?{text:summary,input:2000}:{text:'답변',input:12000},[small]),service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,big)).runId);
  const second=await finish(service,(await send(service,session.id,'그다음 할 일을 알려줘')).runId);
  expect(second.state).toBe('succeeded');
  const [compacted]=await events(service,session.id,'run.compacted');
  expect(compacted).toBeDefined();
  const record=compacted!.payload;
  expect(record).toMatchObject({trigger:'auto',summarizedMessages:1,contextWindow:20000,model:small.id,modelName:'Haiku 5.5',inputTokens:2000,outputTokens:5,messagesBefore:3,messagesAfter:3,summaryChars:summary.trim().length+'\n\n[요약 입력에서 일부 텍스트 또는 이미지 원본이 생략되었습니다.]'.length});
  expect(Date.parse(String(record.at))).toBeGreaterThan(Date.now()-60_000);
  expect(Number(record.contextAfter)).toBeLessThan(Number(record.contextBefore));
  expect(record.savedPercent).toBeCloseTo((Number(record.contextBefore)-Number(record.contextAfter))/Number(record.contextBefore)*100,0);
  expect(Number(record.windowBefore)).toBeGreaterThan(45);
  expect(Number(record.windowAfter)).toBeLessThan(Number(record.windowBefore));
  expect(Number(record.summaryTokens)).toBeGreaterThan(100);
  expect(String(record.summaryExcerpt).length).toBeLessThanOrEqual(300);
  expect(String(record.summaryExcerpt)).toMatch(/^요약: 사용자가 긴 자료를/);
  // 2000 input at $1/M plus 5 output at $5/M.
  expect(Number(record.cost)).toBeCloseTo(0.002025,6);
  expect(typeof record.durationMs).toBe('number');
  // The usage statistics count it, and /usage and the export show it.
  const stats=await service.stats({range:'24h'});
  expect(stats.compaction).toMatchObject({count:1,failed:0,tokens:2005});
  expect(stats.compaction!.cost).toBeCloseTo(0.002025,6);
  expect((await command(service,session.id,'/usage')).text).toMatch(/컨텍스트 압축: 1회 · 마지막 .*\(자동\) [\d.k]+ → [\d.k]+ 토큰 \(−\d+%\)/);
  const markdown=exportMarkdown(await service.transcript(session.id));
  expect(markdown).toMatch(/🗜 컨텍스트 압축 \(자동\) · [\d.k]+ → [\d.k]+ 토큰 \(−\d+%\) · 메시지 1개 요약/);
  expect(markdown).toContain('요약 모델 Haiku 5.5');
  expect(markdown).toContain('요약: 요약: 사용자가 긴 자료를');
 });

 it('compacts an idle conversation on /compact, even under the threshold, with the focus, and the next run starts from the summary',async()=>{
  let summaries=0;
  const model=scriptedModel(request=>isSummary(request)?(summaries++,{text:'요약: API 키 이름은 FOO_TOKEN, 엔드포인트는 /v2/items.',input:800}):{text:'답변 '+userTexts(request).length,input:3000},[small]);
  const service=await make(model),session=await service.createSession({});
  for(const text of ['첫 요청: API 문서 정리','두 번째 요청: 엔드포인트 확인','세 번째 요청: 키 이름'])await finish(service,(await send(service,session.id,text)).runId);
  expect(summaries).toBe(0);
  const {accepted,text}=await command(service,session.id,'/compact API 세부 사항은 꼭 남겨');
  expect(accepted.state).toBe('succeeded');
  expect(text).toMatch(/^압축 완료 · [\d.k]+ → [\d.k]+ 토큰 \(−\d+%\) · 메시지 \d+개 요약 · 요약 모델 Haiku 5\.5 · [\d.]+(ms|초)$/);
  // The owner's focus went to the summarizer as guidance.
  const summaryRequest=model.requests.find(isSummary)!;
  expect(systemPromptOf(summaryRequest)).toContain('API 세부 사항은 꼭 남겨');
  expect(userTexts(summaryRequest).join('')).toContain('첫 요청: API 문서 정리');
  // Recorded in the conversation on the command's run, with the context meter updated.
  const [compacted]=await events(service,session.id,'run.compacted');
  expect(compacted!.runId).toBe(accepted.runId);
  expect(compacted!.payload).toMatchObject({trigger:'manual',focus:'API 세부 사항은 꼭 남겨',model:small.id});
  const usage=(await events(service,session.id,'run.usage')).at(-1)!;
  expect(usage.runId).toBe(accepted.runId);
  expect(usage.payload.contextTokens).toBe(compacted!.payload.contextAfter);
  // The stored transcript is the compacted one: the next run starts from the summary, and does not compact again at once.
  const stored=await readFile(join(f.config.home,'native-agent','sessions',session.id+'.json'),'utf8');
  expect(stored).toContain('[AgentOS 컨텍스트 요약]');
  expect(stored).not.toContain('첫 요청: API 문서 정리');
  await finish(service,(await send(service,session.id,'네 번째 요청')).runId);
  const next=model.requests.at(-1)!;
  expect(isSummary(next)).toBe(false);
  expect(userTexts(next)[0]).toMatch(/^\[AgentOS 컨텍스트 요약\][\s\S]*FOO_TOKEN/);
  expect(userTexts(next).join('\n')).not.toContain('첫 요청: API 문서 정리');
  expect(userTexts(next).at(-1)).toBe('네 번째 요청');
  expect(summaries).toBe(1);
  // Nothing to summarize in an empty conversation: said plainly and journaled as a failed attempt, not an error.
  const errors:unknown[]=[],other=await (await make(scriptedModel(()=>({text:'ok'}),[small]),errors)).createSession({});
  const empty=await command(services.at(-1)!,other.id,'/compact');
  expect(empty.text).toContain('압축하지 못했습니다');
  expect((await events(services.at(-1)!,other.id,'run.compaction_failed'))[0]!.payload).toMatchObject({trigger:'manual',reason:expect.stringContaining('대화')});
  expect(errors).toHaveLength(0);
 });

 it('hands /compact to the working run, which compacts before its next model request; /compact log answers beside it while busy',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(request=>{
   if(isSummary(request))return {text:'요약: 앞선 요청과 첫 단계.',input:900};
   if(userTexts(request).at(-1)==='이전 대화')return {text:'이전 답',input:4000};
   return toolResults(request).length?{text:'끝',input:5000}:{hold:gate,tools:[{name:'exec',args:{command:'echo step'}}],input:6000};
  },[small]);
  const service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,'이전 대화')).runId);
  const running=await send(service,session.id,'긴 작업');
  await until(()=>model.requests.length===2);
  const {accepted,text}=await command(service,session.id,'/compact');
  expect(text).toContain('다음 모델 요청 직전에 압축합니다');
  // While the run works, the log answers beside the conversation and records nothing.
  const runsBefore=(await service.detail(session.id)).runs.length;
  const pending=await service.sideCommand({message:'/compact log',sessionId:session.id});
  expect(pending).toMatchObject({command:'compact'});
  expect(pending.text).toContain('아직 압축하지 않았습니다');
  expect((await service.detail(session.id)).runs.length).toBe(runsBefore);
  release();
  expect(await finish(service,running.runId)).toMatchObject({state:'succeeded',finalText:'끝'});
  // The summary came right after the tool result, before the agent's next request, which starts from it.
  const kinds=model.requests.map(request=>isSummary(request)?'summary':'agent');
  expect(kinds).toEqual(['agent','agent','summary','agent']);
  expect(userTexts(model.requests.at(-1)!)[0]).toMatch(/^\[AgentOS 컨텍스트 요약\][\s\S]*요약: 앞선 요청과 첫 단계/);
  const [compacted]=await events(service,session.id,'run.compacted');
  expect(compacted!.runId).toBe(running.runId);
  expect(compacted!.runId).not.toBe(accepted.runId);
  expect(compacted!.payload).toMatchObject({trigger:'manual'});
  const log=await service.sideCommand({message:'/compact log',sessionId:session.id});
  expect(log.text).toMatch(/\*\*컨텍스트 압축 기록\*\* — 1회 \(자동 0 · 수동 1\)/);
  expect(log.text).toMatch(/- .* · 수동 · [\d.k]+ → [\d.k]+ \(−\d+%\) · 메시지 \d+개 · Haiku 5\.5/);
  expect(log.text).toContain('합계: 줄인 컨텍스트');
  // `/compact history` is the same side answer; `/compact` with a focus is not.
  expect((await service.sideCommand({message:'/compact history',sessionId:session.id})).text).toBe(log.text);
  await expect(service.sideCommand({message:'/compact 이것만 남겨',sessionId:session.id})).rejects.toMatchObject({code:'invalid_input'});
 });

 it('journals a failed summary once, continues with a local digest, and shows the failure in the log',async()=>{
  const errors:unknown[]=[];
  const model=scriptedModel(request=>isSummary(request)?{fail:{message:'overloaded',code:'x'}}:{text:'답변',input:12000},[small]),service=await make(model,errors),session=await service.createSession({});
  await finish(service,(await send(service,session.id,big)).runId);
  expect(await finish(service,(await send(service,session.id,'이어서')).runId)).toMatchObject({state:'succeeded',finalText:'답변'});
  expect((await events(service,session.id,'run.compacted')).map(event=>event.payload)).toMatchObject([{method:'local'}]);
  const [failed]=await events(service,session.id,'run.compaction_failed');
  expect(failed!.payload).toMatchObject({trigger:'auto',reason:expect.stringContaining('컨텍스트 요약 요청이 실패했습니다'),contextWindow:20000,model:small.id});
  expect(Number(failed!.payload.contextBefore)).toBeGreaterThan(9000);
  // Still reported as an error, as before.
  expect(errors.length).toBeGreaterThan(0);
  const log=await service.sideCommand({message:'/compact log',sessionId:session.id});
  expect(log.text).toContain('실패 1회');
  expect(log.text).toMatch(/자동 · ❌ 실패: 컨텍스트 요약 요청이 실패했습니다/);
  // A failed manual compaction of an idle conversation says why.
  const manual=await command(service,session.id,'/compact');
  expect(manual.text).toMatch(/^압축하지 못했습니다: 컨텍스트 요약 요청이 실패했습니다/);
  expect(await events(service,session.id,'run.compaction_failed')).toHaveLength(2);
 });

 it.each([false,true])('tries a smaller summary at most once (still too large: %s)',async rejectBoth=>{
  let attempts=0;
  const model=scriptedModel(request=>!isSummary(request)?{text:'답변',input:12000}:
   ++attempts===1||rejectBoth?{fail:{message:'request_too_large (413): request too large',code:'provider_request_too_large'}}:{text:'fixture summary'},[small]);
  const service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,big)).runId);
  expect(await finish(service,(await send(service,session.id,'이어서')).runId)).toMatchObject({state:'succeeded'});
  const requests=model.requests.filter(isSummary);
  expect(requests).toHaveLength(2);
  expect(userTexts(requests[1]!).join('').length).toBeLessThan(userTexts(requests[0]!).join('').length/2);
  expect(userTexts(model.requests.at(-1)!).join('')).toContain(rejectBoth?'로컬 요약':'입력 크기 제한');
  expect(await events(service,session.id,'run.compaction_failed')).toHaveLength(rejectBoth?1:0);
 });

 it('does not repeatedly request or warn for the same safety failure across runs',async()=>{
  const model=scriptedModel(request=>isSummary(request)?{fail:{message:'sensitive: provider stopped for sensitive content',code:'provider_sensitive'}}:{text:'답변',input:12000},[small]);
  const service=await make(model),session=await service.createSession({});
  for(const text of ['Remember src/fixture.ts. '+big,'이어서 1','이어서 2','이어서 3']){
   expect(await finish(service,(await send(service,session.id,text)).runId)).toMatchObject({state:'succeeded'});
  }
  expect(model.requests.filter(isSummary)).toHaveLength(1);
  expect((await events(service,session.id,'run.compaction_failed')).map(event=>event.payload.reason)).toEqual([expect.stringContaining('민감한 콘텐츠')]);
  expect(model.requests.filter(request=>!isSummary(request)).some(request=>userTexts(request).join('').includes('로컬 요약'))).toBe(true);
 });

 it('retries a rejected conversation-bound thinking block once without losing the tool results',async()=>{
  const model=scriptedModel(request=>{
   if(!toolNamesOf(request).includes('list_dir'))return {text:'fixture side answer'};
   if(!toolResults(request).length)return {hiddenThinking:true,tools:[{name:'list_dir',args:{path:workspace}}]};
   if(JSON.stringify(request.context).includes('encrypted-reasoning'))return {fail:{message:'thinking_bound (400): thinking block is bound to another conversation',code:'provider_thinking_bound'}};
   return {text:'recovered'};
  },[{...small,reasoning:true}]);
  const service=await make(model),session=await service.createSession({});
  expect(await finish(service,(await send(service,session.id,'List the test directory')).runId)).toMatchObject({state:'succeeded',finalText:'recovered'});
  const turns=model.requests.filter(request=>toolNamesOf(request).includes('list_dir'));
  expect(turns).toHaveLength(3);
  expect(JSON.stringify(turns[1]!.context)).toContain('encrypted-reasoning');
  expect(JSON.stringify(turns[2]!.context)).not.toContain('encrypted-reasoning');
  expect(toolResults(turns[2]!)).toEqual(toolResults(turns[1]!));
  expect((await events(service,session.id,'run.repaired')).map(event=>event.payload)).toMatchObject([{state:'succeeded'}]);
 });

});
