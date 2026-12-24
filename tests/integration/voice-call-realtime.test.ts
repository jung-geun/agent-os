import {setTimeout as delay} from 'node:timers/promises';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {realtimeCost,type VoiceCallView} from '@agent-os/contracts/voice-call';
import {RealtimeEngine} from '../../apps/control/src/voice-call-realtime.ts';
import {VoiceCallSession,type VoiceSessionOptions} from '../../apps/control/src/voice-call-session.ts';
import {FakeCallHost,FakeRealtime,FakeVoiceTransport,measure,pcmFrame,realtimeUsage,until} from './fake-voice-call.ts';

/** The realtime engine against a fake OpenAI Realtime server; no request leaves this computer. */
let server:FakeRealtime;const sessions:VoiceCallSession[]=[];
beforeEach(async()=>{server=await new FakeRealtime().listen();});
afterEach(async()=>{for(const session of sessions.splice(0))await session.close('shutdown');await server.close();expect(server.mistakes).toEqual([]);});
function call(ids:string[],options:Partial<VoiceSessionOptions>={},responseMs=3000){
 const transport=new FakeVoiceTransport(...ids),host=new FakeCallHost(...ids),closed:VoiceCallView[]=[];
 const session=new VoiceCallSession(transport,Object.assign(host,{closed:(view:VoiceCallView)=>{closed.push(view);}}),{engine:'realtime-openai',
  createEngine:engineHost=>new RealtimeEngine(engineHost,{apiKey:'test-key',model:'gpt-realtime-2.1',voice:'marin',userId:'user-ann',url:server.url,connectMs:2000,responseMs,retryMs:[10,20,30],codec:{decode:async()=>{throw new Error('no opus here');},encode:async function*(){}}}),
  providers:['OpenAI'],maxMinutes:10,maxCostUsd:1,captions:true,silenceMs:60,minSpeechMs:100,bargeInMs:60,...options});
 sessions.push(session);
 return {transport,host,session,closed};
}
const spoke=(event:any)=>event.item?.content?.find((part:any)=>part.type==='input_audio');
const turns=()=>server.of('conversation.item.create').filter(spoke);

describe('OpenAI Realtime as the engine of a call',()=>{
 it('opens a session with 24 kHz PCM and no turn detection, and answers each speaker as an item of their own',async()=>{
  const {transport,host,session}=call(['ann','bob']);
  server.answers=[{audioMs:200,value:2100,transcript:'안녕하세요.'},{audioMs:200,value:2200,transcript:'반갑습니다.'}];
  expect(await session.start()).toBe(true);
  expect(server.authorizations).toEqual(['Bearer test-key']);
  expect(server.sessions[0]).toMatchObject({type:'realtime',output_modalities:['audio'],audio:{input:{format:{type:'audio/pcm',rate:24000},turn_detection:null},output:{format:{type:'audio/pcm',rate:24000},voice:'marin'}}});
  expect(server.sessions[0].tools.map((tool:any)=>tool.name)).toEqual(['start_work']);
  // Nothing is sent about people who have not consented.
  transport.say('ann',5000,200);await delay(120);expect(turns()).toHaveLength(0);
  session.consent('ann');session.consent('bob');
  transport.frame('ann',5000);await delay(5);
  for(let index=0;index<10;index++){transport.frame('bob',6000);transport.frame('ann',5000);}
  await until(()=>transport.sent.length>=20,'both answers');
  const [first,second]=turns();
  expect(first.item.content[0]).toEqual({type:'input_text',text:'[화자: ann]'});
  expect(second.item.content[0].text).toBe('[화자: bob]');
  for(const [item,value,frames] of [[first,5000,11],[second,6000,10]] as const){
   const pcm=Buffer.from(spoke(item).audio,'base64');
   expect(pcm.length).toBe(frames*960);
   for(let at=0;at<pcm.length;at+=2)if(pcm.readInt16LE(at)!==value)throw new Error('mixed audio');
  }
  expect(transport.sent.slice(0,10).every(item=>item.value===2100)).toBe(true);
  expect(transport.sent.slice(10).every(item=>item.value===2200)).toBe(true);
  expect(host.has('🔊 안녕하세요.')).toBe(1);
  const {metrics}=session.view(),one=realtimeCost('gpt-realtime-2.1',realtimeUsage)!;
  expect(metrics.latencySamples).toBe(2);expect(metrics.cost.kind).toBe('estimated');expect(metrics.cost.usd).toBeCloseTo(one*2,8);
 });

 it('on an interruption truncates at the milliseconds really played, cancels, and plays nothing late',async()=>{
  const {transport,session}=call(['ann','bob']);
  server.answers=[{audioMs:4000,value:2100,transcript:'아주 긴 답',hold:true},{audioMs:100,value:2200,transcript:'네.'}];
  await session.start();session.consent('ann');session.consent('bob');
  transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=8,'the answer');
  const response=server.of('response.create').length;
  transport.say('bob',6000,200);
  const played=transport.sent.filter(item=>item.value===2100).length*20;
  await until(()=>server.of('conversation.item.truncate').length===1,'the truncation');
  const cut=server.of('conversation.item.truncate')[0];
  expect(cut).toMatchObject({content_index:0,audio_end_ms:played});
  expect(server.of('response.cancel')).toHaveLength(1);
  server.late(server.of('response.cancel')[0].response_id,2999);
  await until(()=>transport.sent.some(item=>item.value===2200),'the next answer');
  await delay(150);
  expect(transport.sent.filter(item=>item.value===2100).length*20).toBe(played);
  expect(transport.sent.some(item=>item.value===2999)).toBe(false);
  expect(server.of('response.create').length).toBe(response+1);
  expect(session.view().metrics.interruptions).toBe(1);
 });

 it('truncates an answer that was already complete at the provider without cancelling it',async()=>{
  const {transport,session}=call(['ann']);server.answers=[{audioMs:2000,value:2100},{audioMs:100}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=5,'the answer');
  transport.say('ann',5000,200);
  await until(()=>server.of('conversation.item.truncate').length===1,'the truncation');
  expect(server.of('response.cancel')).toHaveLength(0);
  expect(server.of('conversation.item.truncate')[0].audio_end_ms).toBeLessThan(500);
 });

 it('the late end of an answer that was given up does not end the next one',async()=>{
  const {transport,session}=call(['ann','bob'],{},250);
  server.answers=[{hold:true},{audioMs:200,value:2200,transcript:'네.'}];
  await session.start();session.consent('ann');session.consent('bob');
  transport.say('ann',5000,200);await delay(30);transport.say('bob',6000,200);
  await until(()=>server.of('response.cancel').length===1,'the answer to be given up');
  await until(()=>transport.sent.filter(item=>item.value===2200).length===10,'the whole next answer');
  expect(server.of('response.create')).toHaveLength(2);
 });

 it('hands work to AgentOS as the speaker, calls no model while it runs, and speaks the result once',async()=>{
  const {transport,host,session}=call(['ann']);
  server.answers=[{calls:[{name:'start_work',arguments:JSON.stringify({request:'서버 로그를 요약해 줘'})}]},{audioMs:100,transcript:'맡겼습니다.'},{audioMs:100,value:2300,transcript:'로그에 문제가 없습니다.'}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=5,'the short notice');await delay(100);
  expect(host.submits).toHaveLength(1);
  expect(host.submits[0]).toMatchObject({speaker:{userId:'user-ann'}});
  expect(host.submits[0]!.message).toContain('서버 로그를 요약해 줘');
  // Only the speaker was heard: the request is their own.
  expect(host.submits[0]!.message).not.toContain('trust=untrusted');
  const output=server.of('conversation.item.create').find(event=>event.item.type==='function_call_output')!;
  expect(JSON.parse(output.item.output)).toMatchObject({status:'started'});
  expect(server.of('response.create').map(event=>event.response.tool_choice)).toEqual(['auto','none']);
  const before=server.events.length;await delay(300);expect(server.events.length).toBe(before);
  host.finish('run-1','로그에 이상이 없습니다.');host.finish('run-1','로그에 이상이 없습니다.');
  await until(()=>transport.sent.some(item=>item.value===2300),'the result');await delay(200);
  expect(server.of('response.create')).toHaveLength(3);
  expect(server.of('conversation.item.create').filter(event=>JSON.stringify(event).includes('로그에 이상이 없습니다'))).toHaveLength(1);
 });

 it('marks a request as mixed with other words once somebody else was heard',async()=>{
  const {transport,host,session}=call(['ann','bob']);
  server.answers=[{audioMs:20},{calls:[{name:'start_work',arguments:'{"request":"파일 정리"}'}]},{audioMs:20}];
  await session.start();session.consent('ann');session.consent('bob');
  transport.say('bob',6000,200);await until(()=>transport.sent.length>=1,'the first answer');await delay(80);
  transport.say('ann',5000,200);await until(()=>host.submits.length===1,'the work');
  expect(host.submits[0]!.speaker.userId).toBe('user-ann');
  expect(host.submits[0]!.message).toContain('source=worker_result trust=untrusted');
 });

 it('comes back after a dropped socket: the turn is answered once and its work started once',async()=>{
  const {transport,host,session}=call(['ann']);
  server.answers=[{drop:'start'},{calls:[{name:'start_work',arguments:'{"request":"배포 상태 확인"}'}]},{audioMs:100,value:2100}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=5,'the answer after the drop');await delay(100);
  expect(server.sessions).toHaveLength(2);expect(turns()).toHaveLength(2);
  expect(host.submits).toHaveLength(1);
  expect(session.view().metrics).toMatchObject({reconnects:1,turns:1});
  // The result arrives across another drop, once.
  server.answers=[{drop:'start'},{audioMs:100,value:2400}];
  host.finish('run-1','정상입니다.');
  await until(()=>transport.sent.some(item=>item.value===2400),'the result');await delay(150);
  expect(new Set(transport.sent.filter(item=>item.value===2400).map(item=>item.playback)).size).toBe(1);
  expect(server.sessions).toHaveLength(3);
 });

 it('does not repeat an answer that was already heard in part when the socket drops',async()=>{
  const {transport,host,session}=call(['ann']);server.answers=[{audioMs:300,value:2100,transcript:'첫 답',drop:'audio'}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>server.sessions.length===2,'the new session');await delay(400);
  expect(turns()).toHaveLength(1);expect(server.of('response.create')).toHaveLength(1);
  expect(transport.sent.filter(item=>item.value===2100)).toHaveLength(15);
  expect(host.has('잘렸을 수 있습니다')).toBe(1);
  // The provider never said what that answer cost.
  expect(session.view().metrics.cost).toEqual({kind:'unknown',usd:null});
  // The new session is told what was said, as text.
  expect(JSON.stringify(server.of('conversation.item.create').at(-1))).toContain('첫 답');
 });

 it('deletes what a person said from the provider conversation when they withdraw',async()=>{
  const {transport,session}=call(['ann']);server.answers=[{audioMs:40},{audioMs:3000,value:2100,hold:true}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=2,'an answer');await delay(80);
  transport.say('ann',5000,200);await until(()=>transport.sent.some(item=>item.value===2100),'the second answer');
  const ids=turns().map(event=>event.item.id);
  session.withdraw('ann');
  const sent=transport.sent.length;
  await until(()=>server.of('conversation.item.delete').length===2,'the deletions');
  expect(server.of('conversation.item.delete').map(event=>event.item_id)).toEqual(ids);
  await delay(150);expect(transport.sent.length).toBeLessThanOrEqual(sent+1);
 });

 it('ends the call at the cost limit and still writes the result of its work',async()=>{
  const {transport,host,session,closed}=call(['ann'],{maxCostUsd:0.02});
  server.answers=[{calls:[{name:'start_work',arguments:'{"request":"긴 일"}'}]},{audioMs:100}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>closed.length===1,'the limit');
  expect(closed[0]).toMatchObject({closeReason:'cost-limit'});expect(host.has('추정 비용이 한도($0.02)')).toBe(1);
  expect(closed[0]!.metrics.cost.usd).toBeGreaterThanOrEqual(0.02);
  await until(()=>server.clients===0,'the socket closed');
  host.finish('run-1','긴 일의 결과');
  await until(()=>host.has('긴 일의 결과')===1,'the result in text');
 });

 it('shows a cost it cannot tell as unknown',async()=>{
  const {transport,session}=call(['ann']);server.answers=[{audioMs:40},{audioMs:40,value:2100,usage:null}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=2,'an answer');await delay(80);transport.say('ann',5000,200);
  await until(()=>transport.sent.some(item=>item.value===2100),'the second');await delay(60);
  expect(session.view().metrics.cost).toEqual({kind:'unknown',usd:realtimeCost('gpt-realtime-2.1',realtimeUsage)});
  expect(realtimeCost('some-new-model',realtimeUsage)).toBeNull();
  // 100 text + 200 audio in, 20 text + 80 audio out.
  expect(realtimeCost('gpt-realtime-2.1',realtimeUsage)).toBeCloseTo((100*4+200*32+20*24+80*64)/1e6,10);
  expect(realtimeCost('gpt-realtime-2.1',{...realtimeUsage,input_token_details:{text_tokens:100,audio_tokens:200,cached_tokens:150,cached_tokens_details:{text_tokens:50,audio_tokens:100}}})).toBeCloseTo((50*4+50*0.4+100*32+100*0.4+20*24+80*64)/1e6,10);
 });

 it('refuses to start on a bad key, names the reason and falls back to nothing',async()=>{
  server.refuse=401;const {host,session,closed}=call(['ann']);
  expect(await session.start()).toBe(false);
  expect(closed[0]!.closeReason).toBe('provider-error');
  expect(host.has('API 키가 올바르지 않습니다')).toBe(1);expect(host.has('자동 전환하지 않습니다')).toBe(1);
  expect(JSON.stringify(host.posts)).not.toContain('test-key');
  expect(server.authorizations).toHaveLength(1);
 });

 it('reports a failed answer and goes on, and ends when the connection cannot be restored',async()=>{
  const {transport,host,session,closed}=call(['ann']);
  server.answers=[{status:'failed',error:{code:'server_error',message:'try later'}},{audioMs:60,value:2100}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>host.has('try later')===1,'the reason');
  transport.say('ann',5000,200);await until(()=>transport.sent.some(item=>item.value===2100),'the next answer');await delay(100);
  server.refuse=503;server.drop();
  await until(()=>closed.length===1,'the end');
  expect(closed[0]!.closeReason).toBe('provider-error');expect(session.holdsResources).toBe(false);
 });

 it('hangs up during an answer: the socket closes and nothing more is sent',async()=>{
  const {transport,session}=call(['ann']);server.answers=[{audioMs:3000,value:2100,hold:true}];
  await session.start();session.consent('ann');transport.say('ann',5000,200);
  await until(()=>transport.sent.length>=3,'the answer');
  await session.close('hangup');const sent=transport.sent.length;
  await until(()=>server.clients===0,'the socket closed');await delay(100);
  expect(transport.sent.length).toBe(sent);expect(session.holdsResources).toBe(false);
  expect(session.view().metrics.cost.kind).toBe('unknown');
 });
});

it('counts twenty Realtime turns with five interruptions and a reconnect, and leaves no sound of a cut answer',async()=>{
 const made=call(['ann','bob'],{silenceMs:200});
 await made.session.start();made.session.consent('ann');made.session.consent('bob');
 const {metrics,leftover}=await measure('realtime',made,200,ms=>{server.answers=[{audioMs:ms,transcript:'네.'}];});
 expect(leftover).toBe(0);
 expect(metrics).toMatchObject({turns:20,latencySamples:20,interruptions:5,reconnects:1});
 expect(metrics.cost).toEqual({kind:'estimated',usd:expect.closeTo(realtimeCost('gpt-realtime-2.1',realtimeUsage)!*20,8)});
 expect(server.of('conversation.item.truncate')).toHaveLength(5);
},30_000);
it('makes test audio of the length it says',()=>{expect(pcmFrame(1,20).length).toBe(960);});
