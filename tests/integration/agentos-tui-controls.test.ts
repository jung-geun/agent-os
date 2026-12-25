import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {CliModelTiers,CliTask,CliTierModel} from '@agent-os/contracts/cli-models';
import type {NativeEffortSetting,NativeEvent,NativeEventType} from '@agent-os/contracts/native-agent';
import {newRunStatus} from '@agent-os/contracts/native-run-status';
import {ControlError} from '../../scripts/agentos-cli/client.ts';
import {askFixes} from '../../scripts/agentos-cli/doctor-ask.ts';
import type {DoctorReport} from '../../scripts/agentos-cli/doctor.ts';
import {painter,stripAnsi,textWidth} from '../../scripts/agentos-cli/text.ts';
import {nextEffort,nextTier,tierOf,type AgentScreen} from '../../scripts/agentos-cli/tui-agent.ts';
import {infoLine} from '../../scripts/agentos-cli/tui-composer.ts';
import {KeyReader,parseKeys,type Key} from '../../scripts/agentos-cli/tui-input.ts';
import {slashMatches} from '../../scripts/agentos-cli/tui-slash.ts';
import {orderTasks} from '../../scripts/agentos-cli/tui-tasks.ts';
import {Terminal} from '../../scripts/agentos-cli/tui-terminal.ts';
import {buildApp,buildLogs} from '../../scripts/agentos-cli/tui.ts';

/*
 * The controls of the agent TUI (docs/tui.md 2.2): ← ← (tasks), Shift+Tab (effort), Ctrl+P (model tier), Ctrl+Y (permission mode), Esc
 * and F5, the wheel, /mouse, /settings, the log viewer and `agentos doctor`, against a fake Control.
 */

const wheelUp='\x1b[<64;10;5M',wheelDown='\x1b[<65;10;5M';
const names=(keys:Key[])=>keys.map(key=>key.name);
const tierModel=(connectionId:string,model:string,problem:string|null=null):CliTierModel=>({provider:'p-'+connectionId,providerName:'P '+connectionId,connectionId,model,name:model.toUpperCase(),billing:'api',efforts:['low','high'],problem});
const tiersFixture=():CliModelTiers=>({providers:[],tiers:[
 {tier:'light',main:tierModel('c1','small'),fallbacks:[],auto:true,effort:'low',defaultEffort:'low'},
 {tier:'standard',main:tierModel('c1','base'),fallbacks:[tierModel('c2','spare')],auto:true,effort:'low',defaultEffort:'low'},
 {tier:'heavy',main:tierModel('c2','vendor/big'),fallbacks:[],auto:true,effort:'low',defaultEffort:'low'},
 {tier:'frontier',main:tierModel('c2','huge','한도 소진'),fallbacks:[],auto:true,effort:'low',defaultEffort:'low'}]});
const task=(over:Partial<CliTask>):CliTask=>({id:randomUUID(),kind:'agent',state:'running',title:'일',sessionId:'s',sessionTitle:'대화',childSessionId:randomUUID(),runId:randomUUID(),model:'m',startedAt:new Date().toISOString(),finishedAt:null,detail:null,...over});

function fakeControl(){
 const main=randomUUID(),run=randomUUID(),calls:string[]=[];
 const state={effort:'auto' as NativeEffortSetting,reasoning:true,model:null as string|null,connectionId:null as string|null,tasks:[] as CliTask[],tiers:tiersFixture() as CliModelTiers|null};
 const listeners=new Map<string,(event:NativeEvent)=>void>(),parents=new Map<string,string>();
 let seq=0;
 const emit=(runId:string,type:NativeEventType,payload:Record<string,unknown>={},sessionId=main,parentRunId:string|null=null)=>listeners.get(sessionId)?.({seq:++seq,sessionId,runId,parentRunId,role:parentRunId?'task':'main',type,payload,at:new Date().toISOString()});
 const session=(id:string)=>({id,title:parents.has(id)?'하위 일':'시험 대화',channel:'console',externalRef:null,parentSessionId:parents.get(id)??null,connectionId:state.connectionId,model:state.model,permissionMode:'auto',createdAt:'2026-12-20T00:00:00Z',updatedAt:'2026-12-20T00:00:00Z'});
 const client={
  port:1,health:async()=>({ok:true,status:200,detail:''}),
  overview:async()=>({agent:{enabled:true,connectionId:'c1',model:'base',blocker:null,memory:{state:'off',detail:''}},discord:null,models:[{id:'c1',label:'P',providerId:'p',status:'connected',models:3}]}),
  sessions:async()=>({items:[{...session(main),role:'main',lastState:null,preview:''}]}),createSession:async()=>session(main),
  detail:async(id:string)=>({session:session(id),runs:[],events:[],lastSeq:0,truncated:false}),
  events:(id:string,_after:number,on:(event:NativeEvent)=>void,signal:AbortSignal)=>{listeners.set(id,on);return new Promise<number>(resolve=>signal.addEventListener('abort',()=>resolve(seq),{once:true}));},
  send:async(_id:string,message:string)=>{calls.push('send:'+message);return {runId:run,state:'queued' as const,position:0};},
  cancel:async(id:string)=>{calls.push('cancel:'+id);return {};},
  resume:async(id:string)=>{calls.push('resume:'+id);return {};},
  answerQuestions:async()=>({results:[]}),queue:async()=>({defaultMode:'steer',items:[]}),settings:async()=>({items:[],secrets:[]}),
  tasks:async(id?:string)=>{calls.push('tasks:'+(id===main?'main':id));return {items:state.tasks};},
  modelTiers:async()=>{if(!state.tiers)throw new ControlError(404,'not_found','없는 경로');return state.tiers;},
  side:async(message:string)=>{
   calls.push('side:'+message);
   const [name,arg='']=message.split(' ');
   if(name==='/effort')state.effort=arg as NativeEffortSetting;
   const chosen=/^\/model (c\d)\/(.+)$/.exec(message),refused=chosen?.[2]==='refused';
   if(chosen&&!refused){state.connectionId=chosen[1]!;state.model=chosen[2]!;}
   return {command:name!.slice(1),text:refused?'`x`에 맞는 모델이 없습니다.':'했습니다',effort:{setting:state.effort,effective:state.effort==='auto'?'medium':state.effort,supported:['low','medium','high'],reasoning:state.reasoning}};
  },
 };
 return {client,calls,state,main,run,emit,parents};
}
const closers:(()=>unknown)[]=[];
afterEach(async()=>{vi.useRealTimers();for(const close of closers.splice(0))await close();});
async function open(options:{mouse?:{on:boolean;set(on:boolean):void}}={}){
 const fake=fakeControl(),clock={now:1_000_000};
 const {app,screens}=buildApp({home:'/h/.agentos',root:'/r',screen:'chat',invalidate:()=>{},colour:false,client:fake.client as never,setup:{} as never,...options.mouse?{mouse:options.mouse}:{},agent:{readDir:()=>[],now:()=>clock.now}});
 const chat=screens.get('chat') as AgentScreen;
 closers.push(()=>Promise.all([...screens.values()].map(screen=>screen.close?.())));
 app.connection=true;app.go('chat');
 await vi.waitFor(()=>expect(app.notice?.text).toContain('대화 '));
 const press=async(text:string)=>{for(const key of parseKeys(text))await app.handle(key);};
 const frame=(width=100,height=30)=>stripAnsi(app.frame(width,height).lines.join('\n'));
 frame();
 return {...fake,app,screens,chat,clock,press,frame};
}

describe('terminal input: wheel, F5 and cut sequences',()=>{
 it('reads the wheel, ignores every other mouse event, and types none of it',()=>{
  expect(names(parseKeys(wheelUp+wheelDown))).toEqual(['wheelup','wheeldown']);
  expect(names(parseKeys('\x1b[<68;1;1M'))).toEqual(['wheelup']);                    // with Shift held
  // Press, release, drag, sideways wheel, and the release form of a wheel button.
  expect(parseKeys('\x1b[<0;3;4M\x1b[<0;3;4m\x1b[<32;3;5M\x1b[<66;1;1M\x1b[<64;1;1m')).toEqual([]);
  expect(names(parseKeys('\x1b[M`!!a\x1b[M !!b'))).toEqual(['wheelup','char','char']);  // the older three-byte form
 });
 it('reads F5 in the forms terminals send',()=>{
  for(const sequence of ['\x1b[15~','\x1b[15;2~','\x1b[[E','\x1bOt'])expect(names(parseKeys(sequence)),JSON.stringify(sequence)).toEqual(['f5']);
 });
 it('puts a sequence cut at any place together again',()=>{
  for(const sequence of [wheelUp,'\x1b[15~','\x1b[A','\x1b[13;2u','\x1b[200~가\n나\x1b[201~']){
   const whole=parseKeys(sequence);
   for(let cut=1;cut<sequence.length;cut++){
    const got:Key[]=[],reader=new KeyReader(keys=>got.push(...keys));
    reader.push(sequence.slice(0,cut));reader.push(sequence.slice(cut));reader.close();
    expect(got,JSON.stringify(sequence)+' cut at '+cut).toEqual(whole);
   }
  }
 });
 it('takes a lone ESC as Esc within 30 ms, and never types the rest of a mouse report that comes late',()=>{
  vi.useFakeTimers();
  const got:Key[]=[],reader=new KeyReader(keys=>got.push(...keys));
  reader.push('\x1b');expect(got).toEqual([]);vi.advanceTimersByTime(30);expect(names(got)).toEqual(['escape']);
  reader.push('[<64;10;5M');expect(names(got)).toEqual(['escape','wheelup']);
  reader.push('\x1b[<64;1');vi.advanceTimersByTime(5000);reader.push('0;5M');expect(names(got)).toEqual(['escape','wheelup','wheelup']);
  // Two quick presses are two Esc; a plain "[" after Esc is text.
  got.length=0;reader.push('\x1b\x1b');vi.advanceTimersByTime(30);reader.push('[');expect(names(got)).toEqual(['escape','escape','char']);
 });
});

describe('terminal modes',()=>{
 const streams=()=>{
  const written:string[]=[],raw:boolean[]=[];
  const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode:(on:boolean)=>{raw.push(on);},resume:()=>{},pause:()=>{}});
  const output=Object.assign(new EventEmitter(),{isTTY:true,columns:80,rows:24,write:(text:string)=>{written.push(text);return true;}});
  return {terminal:new Terminal(input as never,output as never),input,written,raw};
 };
 const ways=['SIGINT','SIGTERM','SIGHUP','exit'] as const;
 const listeners=(name:string)=>(process as EventEmitter).listeners(name);
 it('switches mouse reports on and off with the screen, whatever /mouse said, and leaves no handler behind',()=>{
  const before=ways.map(name=>listeners(name).length);
  for(const off of [false,true]){
   const {terminal,written,raw}=streams();
   terminal.start(()=>{},()=>{});
   expect(written.join('')).toContain('\x1b[?1000h\x1b[?1006h');
   if(off){terminal.setMouse(false);expect(written.at(-1)).toBe('\x1b[?1006l\x1b[?1000l');}
   terminal.stop();terminal.stop();
   const last=written.at(-1)!;
   for(const mode of ['?1000l','?1006l','?2004l','?25h','?1049l'])expect(last).toContain('\x1b['+mode);
   expect(raw).toEqual([true,false]);
  }
  expect(ways.map(name=>listeners(name).length)).toEqual(before);
 });
 it.each(ways)('restores the terminal on %s',name=>{
  const {terminal,written}=streams(),had=listeners(name);
  terminal.start(()=>{},()=>{});
  const handler=listeners(name).find(item=>!had.includes(item))! as ()=>void;
  const exit=vi.spyOn(process,'exit').mockImplementation((()=>undefined) as never);
  try{handler();if(name!=='exit')expect(exit).toHaveBeenCalled();}finally{exit.mockRestore();}
  expect(written.at(-1)).toContain('\x1b[?1006l\x1b[?1000l');
 });
 it('decodes a Korean letter cut between two chunks',()=>{
  const {terminal,input}=streams(),got:Key[]=[];terminal.start(keys=>got.push(...keys),()=>{});
  const bytes=Buffer.from('한');input.emit('data',bytes.subarray(0,1));input.emit('data',bytes.subarray(1));terminal.stop();
  expect(got).toEqual([{name:'char',text:'한'}]);
 });
});

describe('the shell is the conversation',()=>{
 it('has one header line (version · title · Control) and no tabs, in 60 and 100 columns',async()=>{
  const {app,frame,press}=await open();
  for(const [width,height] of [[100,30],[60,20]] as const){
   const lines=app.frame(width,height).lines;
   expect(lines).toHaveLength(height);for(const line of lines)expect(textWidth(line)).toBeLessThanOrEqual(width);
   expect(stripAnsi(lines[0]!)).toMatch(/^AgentOS v\S+ · 시험 대화 · ● Control 연결됨$/);
  }
  expect(frame()).not.toMatch(/1 홈|2 점검/);
  await press('\t');expect(app.current).toBe('chat');
  expect(slashMatches('/home')).toEqual([]);
 });
 it('/settings, /status and /models open full screen and Esc comes back; /home and /logs say where they went',async()=>{
  const {app,press,frame,calls}=await open();
  for(const name of ['settings','status','models'] as const){await press('/'+name+'\r');expect(app.current).toBe(name);await press('\x1b');expect(app.current).toBe('chat');}
  await press('/home\r');expect(frame()).toContain('홈 화면은 없어졌습니다');
  await press('/logs\r');expect(app.current).toBe('chat');expect(frame()).toContain('agentos logs');
  expect(calls.filter(call=>call.startsWith('send:'))).toEqual([]);
 });
});

describe('← ← : tasks and agents',()=>{
 it('opens on two quick presses with an empty input only',async()=>{
  const {app,press,clock,chat}=await open();
  await press('\x1b[D');clock.now+=600;await press('\x1b[D');expect(app.current).toBe('chat');     // too slow: counts as a first press
  clock.now+=300;await press('\x1b[D');expect(app.current).toBe('tasks');
  await press('\x1b[C');expect(app.current).toBe('chat');                                      // → closes
  await press('ab\x1b[D\x1b[D');expect(app.current).toBe('chat');expect(chat.editor).toEqual({text:'ab',cursor:0});
  await press('\x05\x15');expect(chat.editor.text).toBe('');
  await press('\x1b[D');await press('x\x7f');await press('\x1b[D');expect(app.current).toBe('chat');   // another key between
 });
 it('lists working ones first, the open conversation before the others, and keeps the choice while it updates',async()=>{
  const mine=task({title:'내 완료',sessionId:'me',state:'succeeded'}),other=task({title:'남의 진행',sessionId:'x'}),own=task({title:'내 진행',sessionId:'me',state:'queued'});
  expect(orderTasks([other,mine,own],'me').map(item=>item.title)).toEqual(['내 진행','남의 진행','내 완료']);
  const {app,press,frame,state,main,calls}=await open();
  state.tasks=[task({title:'둘째 일'}),{...mine,finishedAt:new Date().toISOString()},task({title:'첫째 일',sessionId:main})];
  await press('\x1b[D\x1b[D');await vi.waitFor(()=>expect(frame()).toContain('진행 중 2'));
  expect(calls).toContain('tasks:main');
  expect(frame()).toMatch(/첫째 일[\s\S]*둘째 일[\s\S]*최근 끝남 1[\s\S]*내 완료/);
  await press('\x1b[B');expect(frame()).toMatch(/› ● 작업 중 +에이전트 +둘째 일/);
  state.tasks=[task({title:'새 일',sessionId:main}),...state.tasks];
  await vi.waitFor(()=>expect(frame()).toContain('새 일'),{timeout:4000});                         // by itself, while open
  expect(frame()).toMatch(/› ● 작업 중 +에이전트 +둘째 일/);
  for(const width of [60,100])for(const line of app.frame(width,20).lines)expect(textWidth(line)).toBeLessThanOrEqual(width);
  await press(wheelDown);expect(frame()).toMatch(/› ✓ 완료/);
 });
 it('Enter opens an agent’s session, read-only, and Esc comes back without stopping it',async()=>{
  const {app,press,frame,state,main,chat,emit,calls,parents}=await open();
  const child=randomUUID(),run=randomUUID();parents.set(child,main);
  state.tasks=[task({title:'하위 일',sessionId:main,childSessionId:child,runId:run})];
  await press('\x1b[D\x1b[D');await vi.waitFor(()=>expect(frame()).toContain('하위 일'));
  await press('\r');expect(app.current).toBe('chat');await vi.waitFor(()=>expect(chat.session?.sessionId).toBe(child));
  await vi.waitFor(()=>expect(app.notice?.text).toContain('읽기 전용'));
  emit(run,'run.started',{},child,randomUUID());emit(run,'message.interim',{text:'하위가 쓴 말'},child,randomUUID());
  expect(frame()).toContain('● 하위가 쓴 말');expect(frame().split('\n')[0]).toContain('하위 에이전트');
  await press('해 줘\r');expect(calls.some(call=>call.startsWith('send:'))).toBe(false);expect(chat.editor.text).toBe('해 줘');
  await press('\x15');await press('\x1b');await vi.waitFor(()=>expect(chat.session?.sessionId).toBe(main));
  expect(calls.some(call=>call.startsWith('cancel:'))).toBe(false);
 });
 it('x stops a working agent after a confirmation; a job shows its facts and is not stopped here',async()=>{
  const {app,press,frame,state,main,calls}=await open();
  const agent=task({title:'멈출 일',sessionId:main}),job=task({kind:'job',title:'pnpm test',sessionId:main,childSessionId:null,runId:null,detail:'exec'});
  const cancels=()=>calls.filter(call=>call.startsWith('cancel:')),reads=()=>calls.filter(call=>call.startsWith('tasks:')).length;
  state.tasks=[agent,job];
  await press('\x1b[D\x1b[D');await vi.waitFor(()=>expect(frame()).toContain('멈출 일'));
  await press('x');expect(app.modalOpen).toBe(true);await press('n');expect(cancels()).toEqual([]);
  await press('x');await press('y');await vi.waitFor(()=>expect(cancels()).toEqual(['cancel:'+agent.runId]));
  await press('\x1b[B\r');expect(app.modalOpen).toBe(true);expect(frame()).toContain('종류: exec');await press('\x1b');
  await press('x');expect(app.modalOpen).toBe(false);expect(cancels()).toHaveLength(1);
  const before=reads();await press('r');await vi.waitFor(()=>expect(reads()).toBeGreaterThan(before));
  await press('\x1b');expect(app.current).toBe('chat');
 });
});

describe('Shift+Tab: reasoning effort',()=>{
 it('offers auto and the supported levels, going on from what an unsupported one became',()=>{
  const view=(setting:NativeEffortSetting,effective:'low'|'medium'|'high')=>nextEffort({setting,effective,supported:['low','medium','high']});
  expect([view('auto','medium'),view('low','low'),view('high','high'),view('xhigh','high'),view('minimal','low')]).toEqual(['low','medium','auto','auto','medium']);
 });
 it('changes the setting of all conversations, says so, and shows it at once',async()=>{
  const {app,press,frame,calls,state}=await open();
  await press('\x1b[Z');
  expect(calls).toContain('side:/effort low');expect(app.notice?.text).toBe('추론 강도: low — 모든 대화 공통, 다음 작업부터 적용');
  expect(frame()).toMatch(/base low/i);expect(frame(60,20)).toMatch(/base low/i);
  // Two quick presses are two steps.
  await Promise.all([app.handle({name:'backtab'}),app.handle({name:'backtab'})]);
  expect(state.effort).toBe('high');expect(frame()).toMatch(/base high/i);
  await press('\x1b[Z');expect(app.notice?.text).toContain('자동 (이 모델은 medium)');expect(frame()).toMatch(/base medium/i);
  state.reasoning=false;const before=calls.length;
  await press('\x1b[Z');expect(app.notice?.text).toContain('지원하지 않습니다');expect(calls.slice(before)).toEqual(['side:/model']);
 });
 it('names the new effort beside the one a working run keeps',()=>{
  const run={...newRunStatus(),model:'m-1',effort:'medium'};
  const facts={server:null,run,working:true,runStartedAt:0,context:null,mode:null,defaultModel:null,workspace:'/w',connected:true,now:1};
  expect(infoLine({...facts,nextEffort:'high'},100,painter(false))).toContain('medium→high');
  expect(infoLine({...facts,working:false,nextEffort:'high'},100,painter(false))).toMatch(/ high /);
 });
});

describe('Ctrl+P: model tier, Ctrl+Y: permission mode',()=>{
 it('finds the tier of a model and the next one that can serve',()=>{
  const {tiers}=tiersFixture();
  expect(tierOf(tiers,{connectionId:'c1',model:'base'})).toBe('standard');expect(tierOf(tiers,{connectionId:'c2',model:'spare'})).toBe('standard');expect(tierOf(tiers,{connectionId:'c1',model:'none'})).toBeNull();
  // frontier has a problem, so heavy goes round to light.
  expect(nextTier(tiers,'standard')?.tier).toBe('heavy');expect(nextTier(tiers,'heavy')?.tier).toBe('light');expect(nextTier(tiers,null)?.tier).toBe('light');
  expect(nextTier(tiers.slice(0,1),'light')).toBeNull();
 });
 it('rotates this conversation’s model by connection and exact id, and says when it applies',async()=>{
  const {app,press,frame,calls}=await open(),chosen=()=>calls.filter(call=>call.startsWith('side:/model '));
  await press('\x10');expect(chosen()).toEqual(['side:/model c2/vendor/big']);
  expect(app.notice?.text).toBe('모델 등급: heavy · VENDOR/BIG (P c2) — 이 대화만, 다음 턴부터 적용');expect(frame()).toMatch(/◑? ?VENDOR\/BIG/);
  await press('\x10');await press('\x10');expect(chosen().slice(1)).toEqual(['side:/model c1/small','side:/model c1/base']);
 });
 it('goes on when two tiers share a model',async()=>{
  const {press,calls,state}=await open();
  state.tiers!.tiers[2]!.main=tierModel('c1','base');state.tiers!.tiers[3]!.main=tierModel('c2','huge');
  await press('\x10');await press('\x10');expect(calls.filter(call=>call.startsWith('side:/model ')).at(-1)).toBe('side:/model c2/huge');
 });
 it('says so on an older Control, when nothing else can serve, and when Control did not switch',async()=>{
  const {app,press,calls,state}=await open();
  state.tiers=null;await press('\x10');expect(app.notice?.text).toContain('이전 버전');expect(calls.some(call=>call.startsWith('side:/model '))).toBe(false);
  state.tiers={providers:[],tiers:tiersFixture().tiers.slice(1,2)};await press('\x10');expect(app.notice?.text).toContain('다른 모델 등급이 없습니다');
  state.tiers=tiersFixture();state.tiers.tiers[2]!.main=tierModel('c2','refused');await press('\x10');expect(app.notice?.text).toContain('바꾸지 못했습니다');
 });
 it('Ctrl+Y turns the permission mode',async()=>{
  const {press,calls,app}=await open();
  await press('\x19');expect(calls).toContain('side:/mode manual');expect(app.notice?.text).toContain('권한 모드: ');
 });
});

describe('Esc and F5',()=>{
 it('Esc stops the run; the hint then names F5, which continues it once',async()=>{
  const {app,press,frame,calls,run,main,emit}=await open(),hint=(width=100,height=30)=>frame(width,height).split('\n').at(-1);
  await press('\x1b[15~');expect(app.notice?.text).toContain('이어서 진행할 작업이 없습니다');expect(calls).not.toContain('resume:'+main);
  await press('일해\r');emit(run,'run.started',{});expect(hint()).toContain('Esc 멈춤');
  await press('\x1b[15~');expect(app.notice?.text).toContain('이미 진행 중');
  await press('\x1b');expect(calls).toContain('cancel:'+run);emit(run,'run.finished',{state:'cancelled'});
  expect(hint()).toContain('F5 이어서 진행');expect(hint(60,20)).toContain('F5 이어서 진행');
  await Promise.all([app.handle({name:'f5'}),app.handle({name:'f5'})]);expect(calls.filter(call=>call==='resume:'+main)).toHaveLength(1);
 });
 it('closes a list first, then takes back an answer typed on a card, then stops the run',async()=>{
  const {press,chat,calls,run,emit}=await open();
  await press('일해\r');emit(run,'run.started',{});
  await press('/mo');await press('\x1b');expect(chat.editor.text).toBe('/mo');expect(calls).not.toContain('cancel:'+run);await press('\x15');
  emit(run,'run.question',{askId:'a1',state:'asked',ask:{question:'무엇?',kind:'single',options:[{label:'가'},{label:'나'}]}});
  await press('다른 답');await press('\x1b');expect(chat.editor.text).toBe('');expect(calls).not.toContain('cancel:'+run);
  await press('\x1b');expect(calls).toContain('cancel:'+run);
 });
});

describe('mouse wheel',()=>{
 it('scrolls three rows a notch and holds the view while new output arrives',async()=>{
  const {press,frame,run,emit}=await open();
  await press('줄\r');emit(run,'run.started',{});
  emit(run,'message.interim',{text:Array.from({length:80},(_,index)=>'- 줄'+String(index).padStart(3,'0')).join('\n')});
  const rows=()=>frame().split('\n').flatMap(row=>/줄(\d{3})/.exec(row)?.[1]??[]);
  const bottom=rows();expect(bottom.at(-1)).toBe('079');
  await press(wheelUp);expect(Number(rows()[0])).toBe(Number(bottom[0])-3);
  await press(wheelUp+wheelUp);const held=rows();expect(Number(held[0])).toBe(Number(bottom[0])-9);
  emit(run,'message.interim',{text:Array.from({length:30},(_,index)=>'- 새'+index).join('\n')});emit(run,'message.delta',{text:'더\n더\n더'});
  expect(rows()).toEqual(held);expect(frame()).toMatch(/아래에 \d+줄 더/);
  await press('\x1b[F');expect(frame()).not.toContain('줄 더 있습니다');expect(frame()).toContain('새29');
  for(let index=0;index<60;index++)await press(wheelUp);
  expect(frame()).toContain('› 줄');               // the very first row
  for(let index=0;index<60;index++)await press(wheelDown);
  expect(frame()).toContain('새29');
 });
 it('moves dialogs and lists, and leaves a typed answer alone',async()=>{
  const {app,press}=await open();
  const choice=app.choose({title:'고르기',items:Array.from({length:9},(_,index)=>({label:'항목'+index}))});
  await press(wheelDown+wheelDown+wheelUp+wheelDown);await press('\r');await expect(choice).resolves.toBe(6);
  void app.message({title:'긴 글',body:Array.from({length:60},(_,index)=>'글'+index)});
  const text=()=>stripAnsi(app.frame(80,20).lines.join('\n'));
  await press(wheelDown);expect(text()).not.toMatch(/글2\s/);expect(text()).toMatch(/글3\s/);await press('\x1b');
  const asked=app.prompt({title:'값',body:[],initial:'a'});await press(wheelUp);await press('\r');await expect(asked).resolves.toBe('a');
 });
 it('/mouse switches the reports off and on',async()=>{
  const said:boolean[]=[],mouse={on:true,set(on:boolean){this.on=on;said.push(on);}},{press,app}=await open({mouse});
  await press('/mouse \r');expect(app.notice?.text).toContain('껐습니다');
  await press('/mouse \r');expect(app.notice?.text).toContain('Option');
  await press('/mouse off\r');expect(said).toEqual([false,true,false]);
 });
});

describe('agentos logs and agentos doctor',()=>{
 it('the log viewer stands alone: no chat, the wheel scrolls, q and Esc end it',async()=>{
  for(const end of ['q','\x1b']){
   const app=buildLogs({home:'/nonexistent',root:'/r',invalidate:()=>{},colour:false}),press=async(text:string)=>{for(const key of parseKeys(text))await app.handle(key);};
   const logs=app.screens.get('logs') as unknown as {raw:string[]};logs.raw=Array.from({length:50},(_,index)=>'log line '+index);
   const text=()=>stripAnsi(app.frame(80,20).lines.join('\n'));
   expect(text()).toMatch(/^AgentOS v\S+ · 로그\n/);expect(text()).toContain('log line 49');expect(text()).toContain('q/Esc 끝내기');
   await press(wheelUp);expect(text()).not.toContain('log line 47');expect(text()).toContain('log line 46');
   await press(end);expect(app.done).toBe(true);
  }
 });
 it('after the printed check, a fix runs only when chosen and confirmed',async()=>{
  const fix=(kind:'restart-services'|'fix-permissions')=>({kind,label:kind,explain:'설명',safe:false});
  const report=(checks:DoctorReport['checks']):DoctorReport=>({at:'',home:'/h',root:'/r',ownInstall:true,summary:{ok:0,error:checks.length,info:0,warn:0},checks});
  const both=report([{id:'a',group:'g',title:'A',state:'error',detail:'',fix:fix('restart-services')},{id:'b',group:'g',title:'B',state:'error',detail:'',fix:fix('fix-permissions')}]);
  const ran:string[]=[];
  const run=async(answers:string[])=>askFixes(both,{out:()=>{},ask:async()=>answers.shift()??''},{home:'/h',root:'/r',check:async()=>report([]),
   apply:async(item,_deps,confirmation)=>{ran.push(item.kind+':'+(confirmation?.word??''));return {kind:item.kind,applied:true,message:'됨'};}});
  expect(await run([''])).toBe(both);expect(await run(['9','1','아니','2','n',''])).toBe(both);expect(ran).toEqual([]);
  expect((await run(['1','재시작'])).summary.error).toBe(0);await run(['2','y']);
  expect(ran).toEqual(['restart-services:재시작','fix-permissions:']);
 });
});

// Opt-in: this measures App.handle → App.frame, not terminal-emulator paint or network startup.
it.skipIf(!process.env.AGENTOS_TUI_BENCH)('measures first history frame and key-to-frame with 400 completed turns',async()=>{
 const {chat,press,frame}=await open();
 const model=chat.session!.model;
 for(let i=0;i<400;i++)model.runs.push({id:String(i),parentRunId:null,role:'main',prompt:'대화 '+i,sender:null,state:'succeeded',items:[{kind:'text',text:'A long **answer** with `markup` and 줄바꿈. '.repeat(8)}],streaming:'',finalText:null,errorMessage:null,status:newRunStatus(),startedAt:null,endedAt:null});
 chat.aside('End of history');const start=performance.now();expect(frame()).toContain('End of history');const first=performance.now()-start;
 const times:number[]=[];for(let i=0;i<25;i++){const t=performance.now();await press('x');const shown=frame();times.push(performance.now()-t);expect(shown).toContain('x'.repeat(i+1));}
 times.sort((a,b)=>a-b);console.log('TUI ms',JSON.stringify({first,p50:times[12],p95:times[23],max:times[24]}));
},60000);
