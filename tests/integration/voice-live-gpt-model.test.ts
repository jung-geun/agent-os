import {describe,expect,it} from 'vitest';
import {earlyLength as serverEarlyLength} from '../../apps/control/src/native-voice-live.ts';
import {callEngine,commentaryChunks,delegationRequest,earlyLength,gptLiveActions,gptLiveAppend,gptLiveClose,TranscriptBatch,TranscriptLines} from '../../apps/web/src/voice-live-model.ts';

/*
 * The pure parts of GPT-Live in the page: data-channel events as actions (documented shapes from the Live primary WebSocket reference),
 * transcript lines without a turn end, the request of a delegation taken from the transcript, result appends within the 500-token
 * limit, transcript batches for the chat record, the call's engine choice with GPT-Live, and the early-start word count.
 */
describe('GPT-Live in the page',()=>{
 it('reads the documented events',()=>{
  expect(gptLiveActions({type:'session.started',event_id:'e',session:{id:'live_1'}})).toEqual([{kind:'ready',sessionId:'live_1'}]);
  expect(gptLiveActions({type:'session.input_transcript.delta',event_id:'e',delta:'What is',start_ms:1000,end_ms:1200})).toEqual([{kind:'user_transcript',text:'What is'}]);
  expect(gptLiveActions({type:'session.output_transcript.delta',event_id:'e',delta:'Sure',start_ms:1,end_ms:2})).toEqual([{kind:'assistant_transcript',text:'Sure'}]);
  expect(gptLiveActions({type:'session.delegation.created',event_id:'e',offset_ms:1000,delegation:{id:'item_9',type:'delegation',target:'client'}})).toEqual([{kind:'delegation',id:'item_9'}]);
  // Responses-owned work is not the page's to run.
  expect(gptLiveActions({type:'session.delegation.created',event_id:'e',offset_ms:1,delegation:{id:'item_8',type:'delegation',target:'responses',response_id:'resp_1'}})).toEqual([]);
  expect(gptLiveActions({type:'session.usage.updated',event_id:'e',usage:{seconds:12},context_window:{usage_ratio:0.4}})).toEqual([{kind:'usage',seconds:12}]);
  expect(gptLiveActions({type:'session.closed',event_id:'e',reason:'close_requested',session:{id:'live_1'},usage:{seconds:45}})).toEqual([{kind:'closed',seconds:45,reason:'close_requested'}]);
  expect(gptLiveActions({type:'error',event_id:'e',error:{type:'invalid_request_error',code:'immutable_field_update',message:'nope'}})).toEqual([{kind:'error',message:'nope',code:'immutable_field_update'}]);
  expect(gptLiveActions({type:'session.output_audio.delta',delta:'AAAA'})).toEqual([]);
  const commentary=gptLiveAppend('item_9','done'),thinking=gptLiveAppend(null,'progress',true);
  expect(commentary).toMatchObject({type:'session.commentary.append',delegation_id:'item_9',content:'done'});
  expect(thinking).toMatchObject({type:'session.thinking.append',delegation_id:null,content:'progress'});
  expect(commentary.event_id).not.toBe(thinking.event_id);
  expect(gptLiveClose()).toMatchObject({type:'session.close'});
 });

 it('closes a speaker\'s line after a pause, independently of the other speaker (full duplex)',()=>{
  const lines=new TranscriptLines(1500);
  lines.push('user','I\'d like',0);lines.push('ai','Sure',300);lines.push('user',' to change my booking',800);
  expect(lines.close(1700)).toEqual([]);
  expect(lines.close(1900)).toEqual([{who:'ai',text:'Sure'}]);
  expect(lines.close(2400)).toEqual([{who:'user',text:'I\'d like to change my booking'}]);
  lines.push('user','  ',3000);
  expect(lines.close(3001,true)).toEqual([]);
 });

 it('takes a delegation\'s request from what the owner said since the last one, with the recent talk as context',()=>{
  const history=[{who:'user' as const,text:'안녕'},{who:'ai' as const,text:'안녕하세요'},{who:'user' as const,text:'디스크 확인해 줘'},{who:'ai' as const,text:'확인해 볼게요'}];
  expect(delegationRequest(history.slice(2),history)).toEqual({request:'디스크 확인해 줘',context:'사용자: 안녕\nAI: 안녕하세요\n사용자: 디스크 확인해 줘\nAI: 확인해 볼게요'});
  // Nothing new said: the last thing the owner said.
  expect(delegationRequest([],history).request).toBe('디스크 확인해 줘');
  expect(delegationRequest([],[]).request).toBe('');
 });

 it('cuts a result into appends within the limit, at sentence ends, without code',()=>{
  const long='가'.repeat(500)+'다. '+'나'.repeat(500)+'다. '+'라'.repeat(900);
  const chunks=commentaryChunks(long);
  expect(chunks).toHaveLength(3);
  for(const chunk of chunks)expect(chunk.length).toBeLessThanOrEqual(600);
  expect(chunks[0]!.endsWith('다.')).toBe(true);
  expect(chunks[2]!.endsWith('…')).toBe(true);
  expect(commentaryChunks('결과입니다.\n```\nsecret\n```\n끝.')).toEqual(['결과입니다. 끝.']);
 });

 it('batches lines for the chat record by count or age',()=>{
  const batch=new TranscriptBatch(3,10_000);
  batch.add([{who:'user',text:'a'}],0);
  expect(batch.due(5000)).toBe(false);
  expect(batch.due(10_000)).toBe(true);
  batch.add([{who:'ai',text:'b'},{who:'user',text:'c'}],6000);
  expect(batch.due(6000)).toBe(true);
  expect(batch.take()).toEqual([{who:'user',text:'a'},{who:'ai',text:'b'},{who:'user',text:'c'}]);
  expect(batch.due(99_999)).toBe(false);
 });

 it('uses GPT-Live when it can start, else the pipeline with the reason',()=>{
  const status=(ok:boolean)=>({settings:{engine:'gpt-live' as const},engines:{pipeline:{ok:true},'realtime-openai':{ok:false},'realtime-gemini':{ok:false},'gpt-live':ok?{ok:true}:{ok:false,reason:'OpenAI API 키 연결이 없습니다.'}},pipeline:{stt:['openai'],tts:'openai'}});
  expect(callEngine(status(true),{stt:false,tts:false})).toMatchObject({engine:'gpt-live',note:null});
  expect(callEngine(status(false),{stt:false,tts:false})).toMatchObject({engine:'pipeline',note:'GPT-Live을(를) 쓸 수 없어 일반 엔진으로 연결합니다: OpenAI API 키 연결이 없습니다.'});
 });

 it('counts the early-start words the same way as the server',()=>{
  for(const text of ['오늘 일정하고, 회의 시간!','Check the disk, please.','  ','디스크 40% 확인'])expect(earlyLength(text)).toBe(serverEarlyLength(text));
  expect(earlyLength('오늘 일정하고 회의 시간 알려')).toBe(12);
 });
});
