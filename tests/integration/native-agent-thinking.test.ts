import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {thinkingCutNote,thinkingLimits} from '@agent-os/contracts/native-activity';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {buildTurns,exportHtml,exportMarkdown} from '../../apps/control/src/native-export.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,type Turn} from './native-model.ts';

/** The reasoning a model shows is recorded as `message.thinking` steps (capped), never as part of an answer, and exported. */
describe('reasoning of a native run',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f.close();},60000);
 const run=async(decide:(call:number)=>Turn,message='점검해 줘')=>{
  const model=scriptedModel((_request,call)=>decide(call));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await agent.createSession({});
  const accepted=await agent.submit(session.id,{message,idempotencyKey:'k'});
  const done=await agent.completion(accepted.runId);
  const input=await agent.transcript(session.id);
  return {model,done,input,events:input.events.filter(event=>event.runId===accepted.runId)};
 };
 /** The reasoning blocks of a run as they were recorded: their text joined, and how each ended. */
 const blocks=(events:NativeEvent[])=>{
  const found:{text:string;final:boolean;redacted:boolean}[]=[];let open=false;
  for(const event of events){
   if(event.type!=='message.thinking')continue;
   if(!open)found.push({text:'',final:false,redacted:false});
   const block=found.at(-1)!;
   block.text+=String(event.payload.text);
   block.redacted||=event.payload.redacted===true;
   open=event.payload.final!==true;block.final=!open;
  }
  return found;
 };

 it('records the reasoning before the text and tools of its turn, keeps every intermediate message and never mixes reasoning into answers',async()=>{
  const {done,events,input}=await run(call=>call===0
   ?{thinking:'설정 파일부터 봐야 한다. 그 다음 테스트를 돌린다.',text:'설정 파일을 먼저 확인하겠습니다.',tools:[{name:'list_dir',args:{path:'.'}}]}
   :{thinking:'목록이 비어 있다.',text:'확인했습니다. 작업 폴더가 비어 있습니다.'});
  expect(done).toMatchObject({state:'succeeded',finalText:'확인했습니다. 작업 폴더가 비어 있습니다.'});
  expect(blocks(events)).toEqual([{text:'설정 파일부터 봐야 한다. 그 다음 테스트를 돌린다.',final:true,redacted:false},{text:'목록이 비어 있다.',final:true,redacted:false}]);
  // In order: the reasoning, then the turn's text, then its tool call; the narrative of the first turn is a message of its own.
  const types=events.map(event=>event.type).filter(type=>!['run.usage','session.titled'].includes(type));
  expect(types).toEqual(['run.queued','run.started','message.thinking','message.delta','message.interim','tool.start','tool.result','message.thinking','message.delta','message.final','run.finished']);
  expect(events.filter(event=>event.type==='message.interim'||event.type==='message.final').map(event=>event.payload.text)).toEqual(['설정 파일을 먼저 확인하겠습니다.','확인했습니다. 작업 폴더가 비어 있습니다.']);
  for(const event of events)if(event.type==='message.final'||event.type==='message.interim'||event.type==='message.delta')expect(String(event.payload.text)).not.toContain('봐야 한다');
  // The export shows the reasoning folded, as a quote, before the message it led to.
  const [turn]=buildTurns(input);
  expect(turn!.steps.map(step=>step.kind)).toEqual(['think','note','say','tool','think','note','say','note']);
  const markdown=exportMarkdown(input);
  expect(markdown).toContain('입력 10 · 출력 5');
  expect(markdown).toContain('모델별');
  expect(markdown).toContain('<details><summary>💭 생각</summary>\n\n> 설정 파일부터 봐야 한다. 그 다음 테스트를 돌린다.\n\n</details>');
  expect(markdown.indexOf('💭 생각')).toBeLessThan(markdown.indexOf('설정 파일을 먼저 확인하겠습니다.'));
  expect(exportHtml(input)).toContain('<details class="think"><summary>💭 생각</summary><blockquote>목록이 비어 있다.</blockquote></details>');
 },60000);

 it('caps the reasoning kept per reply and per run, saying where it was cut',async()=>{
  const long='가'.repeat(thinkingLimits.turn+5000);
  const turns=Math.ceil(thinkingLimits.run/thinkingLimits.turn)+1;
  const {done,events}=await run(call=>call<turns-1?{thinking:long,tools:[{name:'list_dir',args:{path:'.'}}]}:{thinking:long,text:'끝'});
  expect(done.state).toBe('succeeded');
  const found=blocks(events);
  expect(found).toHaveLength(turns);
  // Each reply keeps its first `turn` characters and a note; once the run has kept `run` characters, a reply keeps only the note.
  expect(found[0]!.text).toBe('가'.repeat(thinkingLimits.turn)+thinkingCutNote);
  expect(found.at(-1)!.text).toBe(thinkingCutNote);
  const kept=found.reduce((sum,block)=>sum+block.text.replaceAll(thinkingCutNote,'').length,0);
  expect(kept).toBe(thinkingLimits.run);
  // Recorded in batches, not one step per streamed piece.
  expect(events.filter(event=>event.type==='message.thinking').length).toBeLessThan(turns*4);
 },60000);

 it('says the model reasoned when the provider kept the reasoning hidden',async()=>{
  const {events,input}=await run(()=>({hiddenThinking:true,text:'답입니다.'}));
  expect(blocks(events)).toEqual([{text:'',final:true,redacted:true}]);
  expect(exportMarkdown(input)).toContain('> 생각 중 (내용 비공개)');
 },60000);
});
