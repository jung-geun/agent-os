import {describe,expect,it} from 'vitest';
import {newRunStatus,applyRunStatus} from '@agent-os/contracts/native-run-status';
import {callEngine} from '../../apps/web/src/voice-live-model.ts';
import {nextCaption} from '../../apps/web/src/voice-call.tsx';
import {effortWord,runText,shortModel} from '../../apps/web/src/agent-chat-status.tsx';

/*
 * The pure parts of the simplified composer: which engine a voice call uses (the saved one when it can start, else the pipeline with a
 * note, else why not), the call's newest caption, and the short texts of the bottom row ("Opus 5.5 중간", "턴 46 · 17.2M").
 */
const status=(engine:'pipeline'|'realtime-openai'|'realtime-gemini',over:Partial<Record<'pipeline'|'realtime-openai'|'realtime-gemini',{ok:boolean;reason?:string}>>={},pipeline={stt:['openai'],tts:'openai' as string|null})=>({
 settings:{engine},engines:{pipeline:{ok:true},'realtime-openai':{ok:true},'realtime-gemini':{ok:true},...over},pipeline,
});

describe('voice call engine',()=>{
 it('uses the saved realtime engine when it can start',()=>{
  expect(callEngine(status('realtime-gemini'),{stt:false,tts:false})).toMatchObject({engine:'realtime-gemini',note:null});
  expect(callEngine(status('realtime-openai'),{stt:false,tts:false})).toMatchObject({engine:'realtime-openai',note:null});
 });
 it('falls back to the pipeline (any model, Claude included) with the reason when the realtime engine has no key',()=>{
  const choice=callEngine(status('realtime-openai',{'realtime-openai':{ok:false,reason:'API 키 연결이 필요합니다.'}}),{stt:false,tts:false});
  expect(choice.engine).toBe('pipeline');
  expect(choice.plan).toEqual({stt:'server',tts:'server'});
  expect(choice.note).toBe('OpenAI Realtime을(를) 쓸 수 없어 일반 엔진으로 연결합니다: API 키 연결이 필요합니다.');
  expect(callEngine(status('pipeline'),{stt:false,tts:false}).note).toBeNull();
 });
 it('uses the browser speech when the server has none, and says why it cannot start when neither has it',()=>{
  const browser=callEngine(status('pipeline',{},{stt:[],tts:'macos'}),{stt:true,tts:true},true);
  expect(browser).toMatchObject({engine:'pipeline',plan:{stt:'browser',tts:'server'}});
  // The call itself says what is missing and what happens to the owner's voice instead.
  expect(browser.note).toBe('음성 인식(API 키나 Whisper)이 없어 브라우저가 대신 받아씁니다. Chrome은 말소리를 Google 서버로 보냅니다.');
  expect(callEngine(status('realtime-gemini',{'realtime-gemini':{ok:false,reason:'키가 없습니다.'}},{stt:[],tts:null}),{stt:true,tts:true}).note).toMatch(/^Gemini Live을\(를\) 쓸 수 없어 .*키가 없습니다\. 음성 인식.*브라우저 목소리로 읽습니다\.$/);
  const none=callEngine(status('pipeline',{pipeline:{ok:false,reason:'음성 인식 백엔드가 없습니다.'}},{stt:[],tts:null}),{stt:false,tts:false});
  expect(none.engine).toBeNull();
  expect(none.note).toContain('음성 인식 백엔드가 없습니다.');
 });
});

describe('call caption',()=>{
 it('keeps only the newest words: deltas add to the open caption of the same speaker, a final closes it',()=>{
  let caption=nextCaption(null,'ai','디스크는 ','delta');
  caption=nextCaption(caption,'ai','40%입니다.','delta');
  expect(caption).toEqual({who:'ai',text:'디스크는 40%입니다.',open:true});
  caption=nextCaption(caption,'ai','','final');
  expect(caption).toEqual({who:'ai',text:'디스크는 40%입니다.',open:false});
  caption=nextCaption(caption,'user','다음은?','final');
  expect(caption).toEqual({who:'user',text:'다음은?',open:false});
  expect(nextCaption(caption,'ai','  ','delta')).toBe(caption);
 });
});

describe('bottom row texts',()=>{
 it('names the model short and the effort in one word',()=>{
  expect(shortModel({id:'claude-opus-5-5',name:'Claude Opus 5.5'},null)).toBe('Opus 5.5');
  expect(shortModel(undefined,'claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5');
  expect(shortModel({id:'gpt-6.1-sol',name:'GPT-6.1 Sol'},null)).toBe('GPT-6.1 Sol');
  expect(shortModel(undefined,null)).toBe('모델 선택');
  expect(effortWord('medium',{reasoning:true})).toBe('중간');
  expect(effortWord('auto',{reasoning:true,efforts:['low','medium','high'],defaultEffort:'high'})).toBe('높음');
  expect(effortWord('high',{reasoning:false})).toBeNull();
 });
 it('shows turns and tokens beside the ring, with the limit only in the accessible name',()=>{
  const run={turns:46,tokens:17_200_000,turnLimit:{turns:150,unlimited:true},quota:'',standIn:null,line:''};
  expect(runText(run)).toBe('턴 46 · 17.2M');
  expect(runText(run,true)).toBe('턴 46/∞ · 토큰 17.2M');
  expect(runText({...run,tokens:0})).toBe('턴 46');
  expect(runText({...run,turns:0,tokens:0})).toBe('');
  expect(runText(null)).toBe('');
 });
 it('a failover names the stand-in model for the ⚠️ beside the model',()=>{
  const fold=newRunStatus();
  applyRunStatus(fold,{type:'run.started',payload:{model:'claude-opus-5-5',modelName:'Claude Opus 5.5'}});
  applyRunStatus(fold,{type:'run.failover',payload:{from:{model:'claude-opus-5-5',name:'Claude Opus 5.5'},to:{model:'gpt-6.2',name:'GPT-6.2'},model:'gpt-6.2'}});
  expect([fold.name,fold.replaced]).toEqual(['GPT-6.2','Opus 5.5']);
 });
});
