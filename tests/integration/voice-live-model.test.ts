import {afterEach,describe,expect,it,vi} from 'vitest';
import type {VoiceCallTurn} from '@agent-os/contracts/voice-live';
import {callMedian,concatFloat,deviceOptions,downsample,encodeWav,floatTo16,geminiActions,geminiToolResponse,insecureNote,LineReader,SpokenOrder,LiveToolBridge,microphoneConstraints,openAiActions,openAiFunctionOutput,openAiInject,pcm16Base64ToFloat,pickDevice,pipelinePlan,readDeviceChoice,speechLanguage,speechRecognitionError,rms,TurnLog,turnChanges,SampleRing,sinkSupported,toBase64,vadConfig,vadInit,vadStep,writeDeviceChoice,type AgentTurnResult,type DeviceInfo,type VadState} from '../../apps/web/src/voice-live-model.ts';

/*
 * The pure parts of the web live voice mode: device lists and choices, the voice activity detector (onset, end of speech, barge-in
 * threshold, noise floor), PCM helpers, the NDJSON reader, and the realtime function-call flow with fake OpenAI / Gemini models.
 */

describe('devices',()=>{
 const listed:DeviceInfo[]=[
  {deviceId:'default',kind:'audioinput',label:'Default - MacBook Pro Microphone'},
  {deviceId:'mic-a',kind:'audioinput',label:'MacBook Pro Microphone'},
  {deviceId:'mic-b',kind:'audioinput',label:'USB Headset'},
  {deviceId:'communications',kind:'audioinput',label:'Communications - USB Headset'},
  {deviceId:'default',kind:'audiooutput',label:'Default - Speakers'},
  {deviceId:'out-a',kind:'audiooutput',label:'Speakers'},
  {deviceId:'cam',kind:'videoinput',label:'Camera'},
 ];
 it('lists microphones and speakers with the default alias first and without the communications alias',()=>{
  expect(deviceOptions(listed,'audioinput')).toEqual({labelsHidden:false,options:[{id:'default',label:'기본 장치 (MacBook Pro Microphone)'},{id:'mic-a',label:'MacBook Pro Microphone'},{id:'mic-b',label:'USB Headset'}]});
  expect(deviceOptions(listed,'audiooutput').options.map(item=>item.id)).toEqual(['default','out-a']);
 });
 it('names devices by number before permission and says the names come later',()=>{
  const hidden:DeviceInfo[]=[{deviceId:'',kind:'audioinput',label:''},{deviceId:'x1',kind:'audioinput',label:''},{deviceId:'x2',kind:'audioinput',label:''},{deviceId:'',kind:'audiooutput',label:''}];
  expect(deviceOptions(hidden,'audioinput')).toEqual({labelsHidden:true,options:[{id:'default',label:'기본 장치'},{id:'x1',label:'마이크 1'},{id:'x2',label:'마이크 2'}]});
  expect(deviceOptions([],'audiooutput').options).toEqual([{id:'default',label:'기본 장치'}]);
  expect(deviceOptions([],'audioinput')).toEqual({labelsHidden:false,options:[]});
 });
 it('keeps the remembered device while it exists, else falls back to the default',()=>{
  const options=deviceOptions(listed,'audioinput').options;
  expect(pickDevice(options,'mic-b')).toBe('mic-b');
  expect(pickDevice(options,'unplugged')).toBe('default');
  expect(pickDevice(options.filter(item=>item.id!=='default'),null)).toBe('mic-a');
  expect(pickDevice([],null)).toBe('');
  const map=new Map<string,string>(),storage={getItem:(key:string)=>map.get(key)??null,setItem:(key:string,value:string)=>{map.set(key,value);}};
  writeDeviceChoice(storage,'audiooutput','out-a');
  expect(readDeviceChoice(storage,'audiooutput')).toBe('out-a');
  expect(readDeviceChoice(storage,'audioinput')).toBeNull();
  expect(readDeviceChoice({getItem:()=>{throw new Error('blocked');}},'audioinput')).toBeNull();
 });
 it('asks for the exact microphone with echo cancellation, and knows when a speaker can be chosen',()=>{
  expect(microphoneConstraints('mic-b')).toEqual({deviceId:{exact:'mic-b'},echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1});
  expect(microphoneConstraints('default')).not.toHaveProperty('deviceId');
  class Chrome{setSinkId(){}}class Safari{}
  expect(sinkSupported({HTMLMediaElement:Chrome})).toBe(true);
  expect(sinkSupported({HTMLMediaElement:Safari})).toBe(false);
  expect(sinkSupported(undefined)).toBe(false);
  expect(insecureNote(false,'192.168.0.5')).toContain('HTTPS');
  expect(insecureNote(false,'localhost')).toBeNull();
  expect(insecureNote(true,'agentos.example')).toBeNull();
 });
});

describe('voice activity detector',()=>{
 const run=(levels:readonly [number,number][],config=vadConfig('medium'),state:VadState=vadInit())=>{
  const events:{at:number;event:string}[]=[];
  for(const [at,level] of levels){const step=vadStep(state,level,at,config);state=step.state;if(step.event)events.push({at,event:step.event});}
  return {events,state};
 };
 const frames=(from:number,to:number,level:number,every=20)=>Array.from({length:Math.floor((to-from)/every)},(_,index)=>[from+index*every,level] as [number,number]);
 it('starts after voice lasts the minimum and ends after the silence time',()=>{
  const {events}=run([...frames(0,200,0.002),...frames(200,1200,0.1),...frames(1200,2200,0.003)]);
  expect(events.map(item=>item.event)).toEqual(['start','end']);
  expect(events[0]!.at).toBeGreaterThanOrEqual(200+180);
  expect(events[1]!.at).toBeGreaterThanOrEqual(1200+700-20);
 });
 it('ignores clicks shorter than the minimum',()=>{
  expect(run([...frames(0,200,0.002),...frames(200,260,0.2),...frames(260,1500,0.002)]).events).toEqual([]);
 });
 it('needs louder speech to barge in while the assistant speaks, and more in a noisy room',()=>{
  const speech=[...frames(0,600,0.05)];
  expect(run(speech,vadConfig('medium')).events.map(item=>item.event)).toEqual(['start']);
  expect(run(speech,vadConfig('medium',true)).events).toEqual([]);
  expect(run([...frames(0,600,0.09)],vadConfig('medium',true)).events.map(item=>item.event)).toEqual(['start']);
  // A steady hum raises the floor: the same quiet speech no longer counts.
  const hum=run(frames(0,4000,0.015));
  expect(hum.events).toEqual([]);
  expect(run(frames(4000,4600,0.035),vadConfig('medium'),hum.state).events).toEqual([]);
  expect(run(frames(4000,4600,0.1),vadConfig('medium'),hum.state).events.map(item=>item.event)).toEqual(['start']);
 });
 it('cuts a very long utterance',()=>{
  const config={...vadConfig('high'),maxUtteranceMs:1000};
  // Speech that goes on becomes the next utterance after the cut.
  expect(run(frames(0,2000,0.2),config).events.map(item=>item.event)).toEqual(['start','end','start']);
  expect(vadConfig('low').startLevel).toBeGreaterThan(vadConfig('high').startLevel);
 });
});

describe('PCM and the turn stream',()=>{
 it('downsamples, converts and wraps 16 kHz WAV',()=>{
  const tone=new Float32Array(4800).map((_,index)=>Math.sin(index/5)*0.5);
  const low=downsample(tone,48000,16000);
  expect(low.length).toBe(1600);
  expect(Math.abs(rms(low)-rms(tone))).toBeLessThan(0.05);
  const wav=encodeWav(floatTo16(low),16000),view=new DataView(wav.buffer);
  expect(String.fromCharCode(...wav.subarray(0,4))).toBe('RIFF');
  expect(view.getUint32(24,true)).toBe(16000);
  expect(view.getUint32(40,true)).toBe(3200);
  expect(floatTo16(new Float32Array([2,-2,0]))).toEqual(new Int16Array([32767,-32768,0]));
  const back=pcm16Base64ToFloat(toBase64(new Uint8Array(new Int16Array([16384,-16384]).buffer)));
  expect(Array.from(back)).toEqual([0.5,-0.5]);
 });
 it('keeps the moments before speech in a ring',()=>{
  const ring=new SampleRing(4);
  ring.push(new Float32Array([1,2,3]));ring.push(new Float32Array([4,5,6]));
  expect(Array.from(ring.take())).toEqual([3,4,5,6]);
  expect(ring.take().length).toBe(0);
  expect(Array.from(concatFloat([new Float32Array([1]),new Float32Array([2,3])]))).toEqual([1,2,3]);
 });
 it('reads NDJSON across chunk boundaries',()=>{
  const reader=new LineReader();
  expect(reader.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
  expect(reader.push(':2}\n\n{"c":3}')).toEqual(['{"b":2}']);
  expect(reader.end()).toEqual(['{"c":3}']);
 });
});

describe('realtime function calls with fake models',()=>{
 const agentWith=(script:(request:string,context:string,onStatus:(text:string)=>void)=>Promise<AgentTurnResult>)=>{
  const asked:{request:string;context:string}[]=[];
  return {asked,ask:async(request:string,context:string,onStatus:(text:string)=>void)=>{asked.push({request,context});return script(request,context,onStatus);}};
 };
 it('OpenAI: a function call in response.done runs the agent and returns its answer, then asks for a spoken response',async()=>{
  const agent=agentWith(async(_request,_context,onStatus)=>{onStatus('exec: df -h');return {state:'succeeded',text:'디스크는 40% 사용 중입니다.'};});
  const statuses:(string|null)[]=[];
  const bridge=new LiveToolBridge(agent.ask,{onStatus:status=>statuses.push(status)});
  const sent:unknown[]=[];
  // The fake model: transcripts first, then a response that calls ask_agent.
  const model=[
   {type:'session.created',session:{}},
   {type:'conversation.item.input_audio_transcription.completed',transcript:'디스크 얼마나 남았어?'},
   {type:'response.output_audio_transcript.done',transcript:'확인해 볼게요.'},
   {type:'response.done',response:{output:[{type:'message'},{type:'function_call',call_id:'call_1',name:'ask_agent',arguments:'{"request":"디스크 사용량 확인"}'}]}},
  ];
  for(const event of model)for(const action of openAiActions(event)){
   if(action.kind==='user_transcript'&&action.final)bridge.note('user',action.text);
   if(action.kind==='assistant_transcript'&&action.final)bridge.note('assistant',action.text);
   if(action.kind==='function_call')sent.push(...openAiFunctionOutput(action.callId,await bridge.call(action.name,action.args)));
  }
  expect(agent.asked).toEqual([{request:'디스크 사용량 확인',context:'사용자: 디스크 얼마나 남았어?\nAI: 확인해 볼게요.'}]);
  expect(sent).toEqual([
   {type:'conversation.item.create',item:{type:'function_call_output',call_id:'call_1',output:JSON.stringify({status:'succeeded',answer:'디스크는 40% 사용 중입니다.'})}},
   {type:'response.create'},
  ]);
  expect(statuses).toEqual(['요청을 보냈습니다','exec: df -h',null]);
  expect(await bridge.call('get_status',{})).toEqual({status:'idle',lastState:'succeeded',lastResult:'디스크는 40% 사용 중입니다.'});
  // The context was handed over once.
  await bridge.call('ask_agent',{request:'또'});
  expect(agent.asked[1]!.context).toBe('');
 });
 it('a long agent run answers "running" at once and pushes the result into the conversation later',async()=>{
  let finish:((value:AgentTurnResult)=>void)|null=null;
  const agent=agentWith(()=>new Promise(resolve=>{finish=resolve;}));
  const late:unknown[]=[];
  const bridge=new LiveToolBridge(agent.ask,{onLate:text=>late.push(...openAiInject(text))},30);
  const first=await bridge.call('ask_agent',{request:'전체 백업'});
  expect(first.status).toBe('running');
  const status=await bridge.call('get_status',{});
  expect(status).toMatchObject({status:'running',request:'전체 백업'});
  finish!({state:'succeeded',text:'백업 완료'});
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(late).toHaveLength(2);
  expect(JSON.stringify(late[0])).toContain('백업 완료');
  expect(late[1]).toEqual({type:'response.create'});
  expect(await bridge.call('ask_agent',{})).toEqual({error:'request is empty'});
  expect(await bridge.call('rm_rf',{})).toEqual({error:'unknown function rm_rf'});
 });
 it('a failing agent is reported to the model, not thrown',async()=>{
  const bridge=new LiveToolBridge(async()=>{throw new Error('에이전트를 지금 쓸 수 없습니다');});
  expect(await bridge.call('ask_agent',{request:'x'})).toEqual({status:'failed',answer:'에이전트를 지금 쓸 수 없습니다'});
 });
 it('Gemini: audio, transcripts, interruption and a tool call map to actions; the tool response carries the call id',async()=>{
  const actions=[
   ...geminiActions({setupComplete:{}}),
   ...geminiActions({serverContent:{inputTranscription:{text:'안녕'},outputTranscription:{text:'반가워요'},modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:'AAA='}}]}}}),
   ...geminiActions({serverContent:{interrupted:true}}),
   ...geminiActions({serverContent:{turnComplete:true}}),
   ...geminiActions({toolCall:{functionCalls:[{id:'fc-9',name:'ask_agent',args:{request:'메일 확인'}}]}}),
  ];
  expect(actions.map(action=>action.kind)).toEqual(['ready','user_transcript','assistant_transcript','audio','interrupted','turn_complete','function_call']);
  const call=actions.at(-1)!;
  if(call.kind!=='function_call')throw new Error('no call');
  const bridge=new LiveToolBridge(async request=>({state:'succeeded',text:request+' 완료'}));
  expect(geminiToolResponse(call.callId,call.name,await bridge.call(call.name,call.args))).toEqual({toolResponse:{functionResponses:[{id:'fc-9',name:'ask_agent',response:{output:{status:'succeeded',answer:'메일 확인 완료'}}}]}});
  expect(openAiActions({type:'error',error:{message:'bad'}})).toEqual([{kind:'error',message:'bad'}]);
  expect(openAiActions({type:'response.audio_transcript.delta',delta:'안'})).toEqual([{kind:'assistant_transcript',text:'안',final:false}]);
 });
});

describe('browser speech for the general engine',()=>{
 const none={ok:false,reason:'서버 음성 없음.',stt:[],tts:null};
 it('prefers the server and falls back to the browser, saying what that means',()=>{
  expect(pipelinePlan({ok:true,stt:['gemini'],tts:'gemini'},{stt:true,tts:true})).toMatchObject({ok:true,stt:'server',tts:'server'});
  const browser=pipelinePlan(none,{stt:true,tts:true},true);
  expect(browser).toMatchObject({ok:true,stt:'browser',tts:'browser'});
  expect(browser.instead).toBe('음성 인식(API 키나 Whisper)이 없어 브라우저가 대신 받아씁니다. Chrome은 말소리를 Google 서버로 보냅니다. 음성 읽기(API 키나 시스템 음성)가 없어 브라우저 목소리로 읽습니다.');
  expect(browser.note).toContain(browser.instead!);
  expect(pipelinePlan({ok:true,stt:['local'],tts:'macos'},{stt:true,tts:true})).toMatchObject({stt:'server',tts:'server',instead:null});
  expect(pipelinePlan({ok:false,stt:[],tts:'macos'},{stt:true,tts:false})).toMatchObject({ok:true,stt:'browser',tts:'server'});
  const nothing=pipelinePlan(none,{stt:false,tts:false});
  expect(nothing.ok).toBe(false);
  expect(nothing.reason).toBe('통화할 수 없습니다. 음성 인식·음성 읽기 기능이 AgentOS에도 이 브라우저에도 없습니다. 서버 음성 없음. API 키를 연결하거나 이 컴퓨터에 Whisper를 설치하거나 Chrome·Edge·Safari로 여세요. 메인에 글로 보내는 것은 됩니다.');
  // Only the voice is missing: another browser is no help, a system voice is.
  expect(pipelinePlan({ok:false,stt:['local'],tts:null},{stt:true,tts:false}).reason).toMatch(/^통화할 수 없습니다\. 음성 읽기 기능이 .*시스템 음성을 설치하세요/);
 });
 it('picks the language and explains recognition errors',()=>{
  expect(speechLanguage('','ko',undefined)).toBe('ko-KR');
  expect(speechLanguage('en','ko')).toBe('en-US');
  expect(speechLanguage('','', 'ja-JP')).toBe('ja-JP');
  expect(speechLanguage('','',undefined)).toBe('ko-KR');
  expect(speechRecognitionError('no-speech')).toBeNull();
  expect(speechRecognitionError('not-allowed')).toContain('허용');
  expect(speechRecognitionError('network')).toContain('인터넷');
 });
});

describe('diagnosis of a call',()=>{
 it('tarsus-voice: keeps unfinished phases unknown and attributes delayed playback to its own turn',()=>{
  const turns=new Map<number,VoiceCallTurn>(),log=new TurnLog('pipeline',(n,turn)=>turns.set(n,turn));
  log.ended(1000);const first=log.take(1700);log.queued(first,0);
  const second=log.take(2000,false);log.recognized(second,2000);
  log.recognized(first,2500);log.handed(first,2600);log.sound(2700,first);
  log.queued(second,600);log.handed(second,2750);
  expect(turns.get(0)).toMatchObject({transcriptMs:1500,acceptanceMs:100,acceptedToAudioMs:100,firstAudioMs:1700});
  expect(turns.get(1)).toMatchObject({transcriptMs:null,acceptanceMs:750,acceptedToAudioMs:null,firstAudioMs:null,handoverMs:null,queueMs:600});
 });
 it('measures each turn from the end of the words, and keeps a pause in one turn',()=>{
  const turns=new Map<number,VoiceCallTurn>(),log=new TurnLog('realtime-gemini',(n,turn)=>turns.set(n,turn));
  Object.assign(log.facts,{model:'m1',voice:'Kore',deviceRate:48000});
  log.sound(500);// nothing was said yet
  log.started();log.ended(1000);
  // A pause: the same turn, measured from its last word.
  log.started();log.sound(1200);log.ended(1900);
  const mark=log.take(2400);
  log.recognized(mark,2400);log.handed(mark,2500);
  log.facts.sampleRate=24000;log.sound(2700);log.sound(2900);
  expect([...turns]).toEqual([[0,{engine:'realtime-gemini',model:'m1',voice:'Kore',sampleRate:24000,deviceRate:48000,reconnects:0,firstAudioMs:800,handoverMs:600,transcriptMs:500,queueMs:null,acceptanceMs:100,acceptedToAudioMs:200}]]);
  // The next turn begins at once although it is soon; an answer that arrives late still belongs to the turn it was for.
  log.started();log.ended(3000);const second=log.take(3000);
  log.facts.reconnects++;Object.assign(log.facts,{voice:'Puck'});
  log.ended(9000);log.handed(second,9100);log.sound(9500);
  expect(turns.get(1)).toMatchObject({firstAudioMs:null,handoverMs:6100,reconnects:0,voice:'Kore'});
  expect(turns.get(2)).toMatchObject({firstAudioMs:500,handoverMs:null,reconnects:1,voice:'Puck'});
  expect(turns.size).toBe(3);
  expect(callMedian([...turns.values()].map(turn=>turn.firstAudioMs))).toBe(650);
  expect(callMedian([null])).toBeNull();
  expect(turnChanges(turns.get(1),turns.get(2)!)).toEqual(['목소리']);
  expect(turnChanges(undefined,turns.get(0)!)).toEqual([]);
  // Not known is not a change.
  expect(turnChanges({...turns.get(0)!,sampleRate:null},turns.get(0)!)).toEqual([]);
 });
});

describe('several spoken requests in a row',()=>{
 afterEach(()=>{vi.useRealTimers();});
 /** Requests said `gap` ms apart, recognised in `speech[n]` ms (null: that fails) and accepted in `accept` ms, as the general engine does it. */
 async function call(speech:readonly (number|null)[],{accept=200,gap=1000,atOnce=2,overlap=true}={}){
  vi.useFakeTimers();
  const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms)),from=Date.now(),order=new SpokenOrder(atOnce);
  const accepted:{n:number;at:number}[]=[],recognised:number[]=[];let busy=0,peak=0;
  const recognise=async(n:number)=>{
   peak=Math.max(peak,++busy);
   try{await wait(speech[n]??300);if(speech[n]===null)throw new Error('failed');recognised.push(n);}finally{busy--;}
  };
  const jobs=speech.map(async(_ms,n)=>{
   await wait(n*gap);
   const place=order.enter(),words=overlap&&place.ahead?order.recognise(()=>recognise(n)).then(()=>true,()=>false):null;
   try{
    await place.before;
    if(words?!await words:!await recognise(n).then(()=>true,()=>false))return;
    await wait(accept);accepted.push({n,at:Date.now()-from});
   }finally{place.leave();}
  });
  await vi.runAllTimersAsync();await Promise.all(jobs);
  return {order:accepted.map(item=>item.n),last:accepted.at(-1)?.at,recognised,peak};
 }
 it('hands them over as they were said although later ones are recognised first',async()=>{
  const result=await call([2500,4000,300,300,300]);
  expect(result.order).toEqual([0,1,2,3,4]);
  expect(result.recognised.indexOf(2)).toBeLessThan(result.recognised.indexOf(1));
 });
 it('goes on after a failure, in order, and gives its place back',async()=>{
  expect((await call([2500,null,900,null,300,300])).order).toEqual([0,2,4,5]);
  expect((await call([null,300,300])).order).toEqual([1,2]);
 });
 it('never recognises more than its bound besides the first',async()=>{
  const result=await call(Array(8).fill(5000),{gap:10});
  expect(result.peak).toBe(3);expect(result.order).toEqual([0,1,2,3,4,5,6,7]);
 });
 it('simulated: four requests a second apart wait for one recognition, not for four',async()=>{
  const speech=[2000,2000,2000,2000];
  // 2 s to recognise, 0.2 s to accept: the last is said at 3 s.
  expect((await call(speech,{overlap:false})).last).toBe(8800);
  expect((await call(speech)).last).toBe(5200);
 });
});
