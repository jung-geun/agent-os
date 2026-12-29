import {randomUUID} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import type {NativeEvent,NativeEventType,NativeRole} from '@agent-os/contracts/native-agent';
import {parseCli,settingValue,UsageError} from '../../scripts/agentos-cli/args.ts';
import {applyEvent,chatFromDetail,emptyChat,latestTodos,notePrompt,pendingQuestion,renderChat,toolLine} from '../../scripts/agentos-cli/chat-model.ts';
import {defaultSession} from '../../scripts/agentos-cli/chat-session.ts';
import {formatLogLine,summarizeErrors} from '../../scripts/agentos-cli/logs.ts';
import {clip,painter,redact,stripAnsi,textWidth,wrap} from '../../scripts/agentos-cli/text.ts';
import {App,type Screen,type ScreenId} from '../../scripts/agentos-cli/tui-app.ts';
import {questionAnswer} from '../../scripts/agentos-cli/tui-chat.ts';
import {editKey,emptyEditor,layoutEditor,parseKeys,type Editor,type Key} from '../../scripts/agentos-cli/tui-input.ts';
import {fitLine,frameDiff} from '../../scripts/agentos-cli/tui-terminal.ts';
import {viewport} from '../../scripts/agentos-cli/tui-screens.ts';
import {renderDoctor,renderSettings,renderStatus,settingLine} from '../../scripts/agentos-cli/views.ts';
import type {StatusSnapshot} from '../../scripts/agentos-cli/status.ts';
import type {DoctorReport} from '../../scripts/agentos-cli/doctor.ts';

/* The agentos CLI/TUI as pure functions: argument parsing, keyboard and text field, frame drawing, the shell and the chat view. */

describe('agentos: argument parsing',()=>{
 it('parses every subcommand and its options',()=>{
  expect(parseCli([],true).command).toEqual({kind:'tui',screen:'chat'});
  expect(parseCli([],false).command).toEqual({kind:'help'});
  expect(parseCli(['doctor','--fix','--json']).command).toEqual({kind:'doctor',fix:true,json:true});
  expect(parseCli(['doctor']).command).toEqual({kind:'doctor',fix:false,json:false});
  const id=randomUUID();
  expect(parseCli(['chat','안녕','하세요','--session',id]).command).toEqual({kind:'chat',message:'안녕 하세요',session:id,newSession:false,json:false});
  expect(parseCli(['chat','--new'],true).command).toEqual({kind:'chat',newSession:true,json:false});
  expect(parseCli(['settings']).command).toMatchObject({kind:'settings',action:'list'});
  expect(parseCli(['settings','get','turns.turns']).command).toMatchObject({kind:'settings',action:'get',key:'turns.turns'});
  expect(parseCli(['settings','set','agent.enabled','false','--confirm','--reason','점검']).command).toMatchObject({kind:'settings',action:'set',key:'agent.enabled',value:'false',confirm:true,reason:'점검'});
  expect(parseCli(['status','--json']).command).toEqual({kind:'status',json:true});
  expect(parseCli(['logs','host-bridge','-f','-n','50']).command).toEqual({kind:'logs',name:'host-bridge',follow:true,lines:50,errors:false});
  expect(parseCli(['logs']).command).toMatchObject({name:'control',lines:200,viewer:true});
  // With a flag, or without a terminal, the log is printed as before.
  for(const command of [parseCli(['logs','--lines','200']).command,parseCli(['logs','--errors']).command,parseCli(['logs','-f']).command,parseCli(['logs'],false).command])expect(command).not.toHaveProperty('viewer');
  for(const screen of ['chat','setup','settings','status','models'])expect(parseCli(['tui',screen]).command).toEqual({kind:'tui',screen});
  expect(()=>parseCli(['tui','home'])).toThrow(/agentos status/);expect(()=>parseCli(['tui','doctor'])).toThrow(/agentos doctor/);expect(()=>parseCli(['tui','logs'])).toThrow(/agentos logs/);
  expect(parseCli(['up']).command).toEqual({kind:'service',action:'up',stopActive:false});
  expect(parseCli(['down','--stop-active']).command).toEqual({kind:'service',action:'down',stopActive:true});
  expect(parseCli(['restart']).command).toEqual({kind:'restart',graceful:false,resume:true,yes:false,json:false,stopActive:false,source:'cli',waitSeconds:300});
  expect(parseCli(['restart','--graceful','--wait','60','--no-resume','--yes','--json']).command).toEqual({kind:'restart',graceful:true,resume:false,yes:true,json:true,stopActive:false,source:'cli',waitSeconds:60});
  expect(parseCli(['restart','--yes','--id','abc-1','--source','web','--reason','웹','--by','웹 콘솔 소유자']).command).toMatchObject({kind:'restart',source:'web',id:'abc-1',reason:'웹',by:'웹 콘솔 소유자'});
  expect(parseCli(['restart','--help']).command).toEqual({kind:'help',topic:'restart'});
  for(const argv of [['restart','now'],['restart','--wait','10'],['restart','--graceful','--wait','-1'],['restart','--source','agent'],['restart','--follow'],['up','--graceful']])expect(()=>parseCli(argv),argv.join(' ')).toThrow(UsageError);
  expect(parseCli(['upgrade','status','--json']).command).toEqual({kind:'upgrade',action:'status',json:true});
  expect(parseCli(['--home','/tmp/x','status'])).toEqual({command:{kind:'status',json:false},home:'/tmp/x'});
  expect(parseCli(['--help']).command).toEqual({kind:'help'});
  expect(parseCli(['--version']).command).toEqual({kind:'version'});
 });
 it('refuses what it does not understand with a usage error',()=>{
  for(const argv of [['nope'],['doctor','--follow'],['doctor','extra'],['chat','--session','not-a-uuid'],['chat','--session',randomUUID(),'--new'],['logs','secrets'],['logs','--lines','0'],['upgrade','run','x'],['settings','set','k'],['up','--json'],['--bogus']])
   expect(()=>parseCli(argv),argv.join(' ')).toThrow(UsageError);
  // Without a terminal, chat needs a message to send.
  expect(()=>parseCli(['chat'],false)).toThrow(UsageError);
 });
 it('reads setting values as JSON when they parse, else as text',()=>{
  expect(settingValue('true')).toBe(true);expect(settingValue('150')).toBe(150);expect(settingValue('null')).toBeNull();
  expect(settingValue('["1","2"]')).toEqual(['1','2']);expect(settingValue('high')).toBe('high');expect(settingValue(' {"a":1} ')).toEqual({a:1});
 });
});

describe('agentos: terminal text',()=>{
 it('measures Korean and emoji as two columns and clips and wraps by columns',()=>{
  expect(textWidth('abc')).toBe(3);expect(textWidth('한글')).toBe(4);expect(textWidth('✅')).toBe(2);expect(textWidth('⚠️')).toBe(2);
  expect(textWidth(painter(true)('error','오류'))).toBe(4);
  expect(textWidth(clip('가나다라마바사',7))).toBeLessThanOrEqual(7);
  for(const line of wrap('에이전트가 작업 폴더 밖의 파일을 다루지 못하게 제한합니다 and some english words',20))expect(textWidth(line)).toBeLessThanOrEqual(20);
 });
 it('adds no escape codes without colour except bold/inverse, which carry no colour',()=>{
  const plain=painter(false);
  expect(plain('error','x')).toBe('x');expect(plain('muted','x')).toBe('x');
  expect(stripAnsi(plain('inverse','x'))).toBe('x');
 });
 it('hides credentials in text shown to the owner',()=>{
  const text=redact('auth Bearer abcdefghijklmnopqrstuvwxyz token=sk-abcdefghijklmn aos_cli_'+'a'.repeat(43)+' {"password":"hunter2hunter2"}');
  expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz');expect(text).not.toContain('hunter2');expect(text).not.toContain('a'.repeat(43));
 });
 it('fits ANSI lines to the width and rewrites only changed rows',()=>{
  const line='\x1b[31m'+'가'.repeat(50)+'\x1b[39m';
  const fitted=fitLine(line,80);
  expect(textWidth(fitted)).toBe(80);expect(fitted.endsWith('\x1b[0m')).toBe(true);
  expect(fitLine('short',80)).toBe('short');
  const diff=frameDiff(['a','b','c'],['a','B','c'],80);
  expect(diff).toContain('\x1b[2;1HB');expect(diff).not.toContain('\x1b[1;1H');expect(diff).not.toContain('\x1b[3;1H');
  expect(frameDiff(null,['a','b'],80)).toContain('\x1b[1;1Ha');
 });
 it('scrolls a viewport to keep the focused row visible',()=>{
  const lines=Array.from({length:50},(_,index)=>String(index));
  expect(viewport(lines,10,0,25)).toEqual({rows:lines.slice(16,26),offset:16});
  expect(viewport(lines,10,30,5).offset).toBe(5);
  expect(viewport(lines,10,100).offset).toBe(40);
 });
});

describe('agentos: keyboard and text field',()=>{
 it('parses keys, modified keys and bracketed paste',()=>{
  expect(parseKeys('a한')).toEqual([{name:'char',text:'a'},{name:'char',text:'한'}]);
  expect(parseKeys('\r')).toEqual([{name:'enter'}]);
  expect(parseKeys('\n')).toEqual([{name:'newline'}]);                    // Ctrl+J
  expect(parseKeys('\x1b[13;2u')[0]).toMatchObject({name:'newline',shift:true}); // Shift+Enter (kitty)
  expect(parseKeys('\x1b[27;2;13~')[0]).toMatchObject({name:'newline'});    // Shift+Enter (xterm)
  expect(parseKeys('\x1b\r')[0]).toMatchObject({name:'newline',alt:true});  // Option+Enter
  expect(parseKeys('\x1b[A\x1b[B\x1b[C\x1b[D').map(key=>key.name)).toEqual(['up','down','right','left']);
  expect(parseKeys('\x1b[1;5A')[0]).toMatchObject({name:'up',ctrl:true});
  expect(parseKeys('\x1b[5~\x1b[6~\x1b[3~\x1b[Z\t').map(key=>key.name)).toEqual(['pageup','pagedown','delete','backtab','tab']);
  expect(parseKeys('\x1b')).toEqual([{name:'escape'}]);
  expect(parseKeys('\x03')).toEqual([{name:'ctrl',ctrl:true,letter:'c'}]);
  expect(parseKeys('\x1b[200~첫 줄\r\n둘째 줄\x1b[201~x')).toEqual([{name:'paste',text:'첫 줄\n둘째 줄'},{name:'char',text:'x'}]);
  expect(parseKeys('😀')).toEqual([{name:'char',text:'😀'}]);
 });
 it('edits multi-line text by code points',()=>{
  let editor:Editor=emptyEditor();
  const type=(...keys:Key[])=>{for(const key of keys)editor=editKey(editor,key)??editor;};
  type(...parseKeys('안녕'),{name:'newline'},...parseKeys('😀b'));
  expect(editor).toEqual({text:'안녕\n😀b',cursor:6});
  type({name:'left'},{name:'backspace'});
  expect(editor.text).toBe('안녕\nb');
  type({name:'up'});expect(editor.cursor).toBe(0);
  expect(editKey(editor,{name:'up'})).toBeNull();                         // the screen scrolls instead
  type({name:'end'},{name:'ctrl',letter:'w'});expect(editor.text).toBe('\nb');
  type({name:'ctrl',letter:'e'},{name:'down'});expect(editor.cursor).toBe(1);
  type({name:'ctrl',letter:'e'},{name:'ctrl',letter:'u'});expect(editor).toEqual({text:'\n',cursor:1});
  type({name:'up'},{name:'ctrl',letter:'u'});expect(editor).toEqual({text:'\n',cursor:0});
  expect(editKey(editor,{name:'tab'})).toBeNull();
 });
 it('lays the field out in rows with the cursor position in columns',()=>{
  expect(layoutEditor({text:'',cursor:0},10)).toEqual({rows:[''],cursorRow:0,cursorCol:0});
  expect(layoutEditor({text:'가나다',cursor:3},10)).toEqual({rows:['가나다'],cursorRow:0,cursorCol:6});
  const wrapped=layoutEditor({text:'가나다라마바',cursor:6},6);
  expect(wrapped.rows).toEqual(['가나다','라마바','']);expect([wrapped.cursorRow,wrapped.cursorCol]).toEqual([2,0]);
  const middle=layoutEditor({text:'ab\ncd',cursor:4},10);
  expect([middle.cursorRow,middle.cursorCol]).toEqual([1,1]);
 });
});

class FakeScreen implements Screen {
 keys:Key[]=[];
 constructor(readonly id:ScreenId,private readonly typing=false){}
 render(width:number){return {lines:Array.from({length:40},(_,index)=>'줄 '+index+' '+'가'.repeat(width))};}
 key(key:Key){this.keys.push(key);return this.typing&&key.name==='char';}
 hints(){return '테스트 화면';}
 capturesText(){return this.typing;}
}
describe('agentos: TUI shell',()=>{
 const make=()=>{
  const screens=new Map<ScreenId,Screen>([['chat',new FakeScreen('chat',true)],['settings',new FakeScreen('settings')],['status',new FakeScreen('status')]]);
  return new App(screens,'settings',painter(false));
 };
 it('draws exactly the terminal size in 80x24, never wider',()=>{
  const app=make();
  const frame=app.frame(80,24);
  expect(frame.lines).toHaveLength(24);
  for(const line of frame.lines)expect(textWidth(fitLine(line,80))).toBeLessThanOrEqual(80);
  // One header line, then the screen: no tab bar.
  expect(stripAnsi(frame.lines[0]!)).toMatch(/^AgentOS v\d+\.\d+\.\d+ · 설정 · ● Control 확인 중$/);
  expect(stripAnsi(frame.lines[1]!)).toContain('줄 0');expect(stripAnsi(frame.lines[23]!)).toContain('Esc 대화로');
 });
 it('has no tabs: Tab and digits switch nothing, Esc and q come back to the conversation, Ctrl+C quits',async()=>{
  const app=make();
  for(const key of [{name:'tab'},{name:'backtab'},{name:'char',text:'1'},{name:'char',text:'3'}] as Key[]){await app.handle(key);expect(app.current).toBe('settings');}
  await app.handle({name:'escape'});expect(app.current).toBe('chat');
  // The conversation takes q and digits as text, and Esc does not leave it.
  await app.handle({name:'char',text:'q'});await app.handle({name:'char',text:'1'});await app.handle({name:'escape'});
  expect(app.done).toBe(false);expect(app.current).toBe('chat');
  app.go('status');await app.handle({name:'char',text:'q'});expect(app.current).toBe('chat');expect(app.done).toBe(false);
  await app.handle({name:'ctrl',letter:'c'});expect(app.done).toBe(true);
 });
 it('asks for the shown word before a risky action, and Esc cancels',async()=>{
  const app=make();
  const answer=app.confirm({title:'다시 시작',body:['설명'],word:'재시작'});
  expect(stripAnsi(app.frame(80,24).lines.join('\n'))).toContain('"재시작"');
  for(const key of parseKeys('재시작아님'))await app.handle(key);
  await app.handle({name:'enter'});
  expect(app.modalOpen).toBe(true);                                       // wrong word: still asking
  for(const key of parseKeys('재시작'))await app.handle(key);
  await app.handle({name:'enter'});
  await expect(answer).resolves.toBe(true);
  const cancelled=app.confirm({title:'x',body:[],word:'복구'});
  await app.handle({name:'escape'});
  await expect(cancelled).resolves.toBe(false);
  const plain=app.confirm({title:'y',body:[]});
  await app.handle({name:'char',text:'n'});
  await expect(plain).resolves.toBe(false);
 });
 it('prompts for text and lets the owner choose from a list',async()=>{
  const app=make();
  const value=app.prompt({title:'값',body:[],initial:'100'});
  await app.handle({name:'backspace'});await app.handle({name:'char',text:'5'});await app.handle({name:'enter'});
  await expect(value).resolves.toBe('105');
  const choice=app.choose({title:'대화',items:[{label:'+ 새 대화'},{label:'첫 대화'},{label:'둘째'}]});
  await app.handle({name:'down'});await app.handle({name:'down'});await app.handle({name:'enter'});
  await expect(choice).resolves.toBe(2);
 });
});

const sessionId=randomUUID();
let seq=0;
const event=(runId:string,type:NativeEventType,payload:Record<string,unknown>,role:NativeRole='main',parentRunId:string|null=null):NativeEvent=>({seq:++seq,sessionId,runId,parentRunId,role,type,payload,at:new Date().toISOString()});
describe('agentos: chat view',()=>{
 it('folds the stream into text, tool lines with duration, thinking, todos and sub-agents',()=>{
  const model=emptyChat(sessionId,'테스트');
  const run=randomUUID(),child=randomUUID();
  notePrompt(model,run,'파일 목록 보여줘',false);
  for(const item of [
   event(run,'run.started',{}),
   event(run,'message.thinking',{text:'먼저 ls를 '}),event(run,'message.thinking',{text:'실행하자'}),
   event(run,'tool.start',{toolCallId:'t1',name:'exec',input:{command:'ls -la'}}),
   event(run,'tool.result',{toolCallId:'t1',name:'exec',isError:false,summary:'3 files',durationMs:1500,exitCode:0}),
   event(run,'tool.start',{toolCallId:'t2',name:'todo_write',input:{todos:[{content:'목록 확인',status:'completed'},{content:'정리',status:'in_progress'}]}}),
   event(run,'tool.result',{toolCallId:'t2',name:'todo_write',isError:false,summary:'ok',durationMs:5}),
   event(run,'tool.start',{toolCallId:'t3',name:'spawn_agent',input:{task:'조사'}}),
   event(child,'run.started',{},'task',run),
   event(child,'message.final',{text:'조사 결과'},'task',run),
   event(child,'run.finished',{state:'succeeded'},'task',run),
   event(run,'tool.result',{toolCallId:'t3',name:'spawn_agent',isError:false,summary:'done',durationMs:61_000}),
   event(run,'message.delta',{text:'스트리밍 중'}),
  ])applyEvent(model,item);
  const tool=model.runs[0]!.items.find(item=>item.kind==='tool'&&item.name==='exec');
  expect(tool&&tool.kind==='tool'?toolLine(tool):'').toMatch(/^✓ .*ls -la \(2s\) → exit 0$/);
  const hidden=renderChat(model,{width:80,showThinking:false}).join('\n');
  expect(hidden).toContain('🧑 파일 목록 보여줘');expect(hidden).toContain('ls -la');expect(hidden).not.toContain('실행하자');
  expect(hidden).toContain('하위 에이전트 (task)');expect(hidden).toContain('조사 결과');
  expect(hidden).toContain('[x] 목록 확인');expect(hidden).toContain('[>] 정리');
  expect(hidden).toContain('스트리밍 중');
  expect(renderChat(model,{width:80,showThinking:true}).join('\n')).toContain('💭 먼저 ls를 실행하자');
  for(const line of renderChat(model,{width:40,showThinking:true}))expect(textWidth(line)).toBeLessThanOrEqual(40);
  expect(latestTodos(model)?.todos).toHaveLength(2);
  // A repeated or older event is ignored.
  expect(applyEvent(model,{...event(run,'message.final',{text:'x'}),seq:3})).toEqual({newRun:false});
  applyEvent(model,event(run,'message.final',{text:'끝났습니다'}));
  applyEvent(model,event(run,'run.finished',{state:'succeeded'}));
  const done=renderChat(model,{width:80,showThinking:false}).join('\n');
  expect(done).toContain('끝났습니다');expect(done).not.toContain('스트리밍 중');
 });
 it('shows a failed run with how to resume, and an ask_user question with its options',()=>{
  const run=randomUUID();
  const model=chatFromDetail({session:{id:sessionId,title:'질문',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:'',updatedAt:''},
   runs:[{id:run,sessionId,parentRunId:null,role:'main',prompt:'배포할까?',state:'succeeded',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:1,createdAt:'',startedAt:null,finishedAt:null,attachments:[]}],
   events:[event(run,'tool.start',{toolCallId:'q',name:'ask_user',input:{question:'어디에 배포할까요?',kind:'single',options:[{label:'스테이징'},{label:'운영',description:'주의'}]}}),event(run,'tool.result',{toolCallId:'q',name:'ask_user',isError:false,summary:'asked',durationMs:1}),event(run,'run.finished',{state:'succeeded'})],
   lastSeq:seq,truncated:false});
  const question=pendingQuestion(model)!;
  expect(question.question).toBe('어디에 배포할까요?');
  expect(renderChat(model,{width:80,showThinking:false}).join('\n')).toContain('❓ 어디에 배포할까요?');
  expect(questionAnswer(question,1,new Set(),'')).toBe('질문: 어디에 배포할까요?\n답변: 운영');
  expect(questionAnswer(question,0,new Set(),'내일 하자')).toBe('질문: 어디에 배포할까요?\n답변: 내일 하자');
  expect(questionAnswer({...question,kind:'multi'},0,new Set(['운영','스테이징']),'')).toBe('질문: 어디에 배포할까요?\n답변: 스테이징, 운영');
  const failed=emptyChat(sessionId),other=randomUUID();
  notePrompt(failed,other,'해줘',false);
  applyEvent(failed,event(other,'run.finished',{state:'interrupted',errorMessage:'재시작'}));
  expect(renderChat(failed,{width:80,showThinking:false}).join('\n')).toContain('/continue');
 });
 it('picks the newest console conversation by default',()=>{
  const base={title:'',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:'',role:'main' as const,lastState:null,preview:''};
  const items=[{...base,id:randomUUID(),channel:'console' as const,updatedAt:'2026-01-01'},{...base,id:randomUUID(),channel:'discord' as const,updatedAt:'2026-03-01'},{...base,id:randomUUID(),channel:'console' as const,updatedAt:'2026-02-01'}];
  expect(defaultSession(items)?.id).toBe(items[2]!.id);
  expect(defaultSession([])).toBeNull();
 });
});

describe('agentos: logs and views',()=>{
 it('formats pino lines and counts errors by kind without the raw values',()=>{
  const lines=[
   JSON.stringify({level:50,time:Date.UTC(2026,0,1,1,2,3),msg:'Native run failed',errorName:'TypeError',reason:'Bearer abcdefghijklmnopqrstuvwxyz'}),
   JSON.stringify({level:50,time:Date.UTC(2026,0,1,1,2,4),msg:'Native run failed',errorName:'TypeError'}),
   JSON.stringify({level:40,time:Date.UTC(2026,0,1,1,2,5),msg:'Discord reconnect 3 of 10'}),
   JSON.stringify({level:30,msg:'ok'}),
   'plain error: connect failed /Users/someone/private/x',
  ];
  expect(formatLogLine(lines[0]!)).toBe('01:02:03 ERROR Native run failed (TypeError Bearer [가림])');
  const summary=summarizeErrors(lines);
  expect(summary).toMatchObject({total:5,errors:3,warnings:1});
  expect(summary.kinds[0]).toEqual({signature:'Native run failed (TypeError)',count:2,level:'error'});
  expect(JSON.stringify(summary)).not.toContain('/Users/someone');
 });
 it('renders doctor, status and settings as readable lines with symbols and words',()=>{
  const report:DoctorReport={home:'/h',root:'/r',at:'',ownInstall:true,summary:{ok:1,warn:0,error:1,info:0},checks:[
   {id:'a',group:'기본',title:'Node',state:'ok',detail:'24'},
   {id:'b',group:'서비스',title:'Control',state:'error',detail:'꺼짐',fix:{kind:'start-services',label:'서비스 시작',explain:'up',safe:true}},
  ]};
  const text=renderDoctor(report,{width:80}).join('\n');
  expect(text).toContain('✅ Node (정상)');expect(text).toContain('❌ Control (문제): 꺼짐');expect(text).toContain('→ 고치기: 서비스 시작 (안전');
  expect(renderDoctor(report,{width:80,selected:1,explain:true}).join('\n')).toContain('▶ ❌ Control');
  const STATUS_ARG:StatusSnapshot={home:'/h',port:4310,at:'',paused:false,health:{ok:true,detail:'응답함'},overviewProblem:null,
   services:[{name:'control',running:true,pid:12,note:null},{name:'host-bridge',running:false,pid:null,note:null}],
   overview:{agent:{enabled:true,connectionId:null,model:'gpt-x',blocker:null,memory:{state:'ready',detail:''}},discord:{enabled:true,tokenSet:true,state:'ready',botName:'bot',error:null,warning:null},models:[{id:'m',label:'OpenAI',providerId:'openai',status:'configured',models:3}],upgrade:{busy:false,items:[],releases:null}}};
  const status=renderStatus(STATUS_ARG,{width:80}).join('\n');
  // A release-bundle install shows its last `agentos update`, not the proposals of an earlier source install.
  const bundled=renderStatus(JSON.parse(JSON.stringify(STATUS_ARG).replace('"upgrade":{','"upgrade":{"package":{"current":"0.1.17","last":{"at":"2026-12-16T20:42:43.686Z","from":"0.1.12","to":"0.1.17","outcome":"succeeded","error":null}},')),{width:80}).join('\n');
  expect(bundled).toContain('마지막 업데이트: 2026-12-16 20:42 0.1.12 → 0.1.17 성공');expect(bundled).not.toMatch(/마지막: /);
  expect(status).toContain('✅ Control: 실행 중 (pid 12)');expect(status).toContain('❌ host-bridge: 꺼짐');expect(status).toContain('토큰 설정됨');expect(status).toContain('1/1 로그인됨');
  const settings={items:[{key:'turns.turns',group:'작업 구간',description:'d',values:'10 ~ 280',who:'manager' as const,guarded:false,value:150,readable:true},{key:'agent.enabled',group:'에이전트',description:'d',values:'true | false',who:'manager' as const,guarded:true,value:true,readable:true}],secrets:[{key:'discord.token',state:'설정됨'}]};
  const list=renderSettings(settings,{width:80}).join('\n');
  expect(list).toContain('turns.turns = 150');expect(list).toContain('discord.token: 설정됨');
  expect(settingLine(settings.items[1]!,60)).toContain('⚠️확인');
 });
});

describe('agentos: chat session over a fake Control client',()=>{
 it('sends a message, follows the stream to the end, and runs /stop, /resume, /new and side commands',async()=>{
  const {ChatSession}=await import('../../scripts/agentos-cli/chat-session.ts');
  const {ControlError}=await import('../../scripts/agentos-cli/client.ts');
  const id=randomUUID(),runId=randomUUID(),calls:string[]=[];
  let listener:((event:NativeEvent)=>void)|null=null;
  let n=0;
  const emit=(type:NativeEventType,payload:Record<string,unknown>={})=>listener?.({seq:++n,sessionId:id,runId,parentRunId:null,role:'main',type,payload,at:''});
  const client={
   detail:async()=>({session:{id,title:'대화',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:'',updatedAt:''},runs:[],events:[],lastSeq:0,truncated:false}),
   events:(_session:string,after:number,onEvent:(event:NativeEvent)=>void,signal:AbortSignal)=>{calls.push('events:'+after);listener=onEvent;return new Promise<number>(resolve=>signal.addEventListener('abort',()=>resolve(n),{once:true}));},
   send:async(_session:string,message:string)=>{calls.push('send:'+message);setTimeout(()=>{emit('run.queued');emit('run.started');emit('message.final',{text:'답입니다'});emit('run.finished',{state:'succeeded'});},20);return {runId,state:'queued' as const,position:0};},
   cancel:async(run:string)=>{calls.push('cancel:'+run);return {};},
   resume:async(_session:string,note?:string)=>{calls.push('resume:'+(note??''));return {};},
   createSession:async()=>({id:'new-session'}),
   side:async(message:string)=>{if(message.startsWith('/help'))return {command:'help',text:'명령 목록'};throw new ControlError(422,'invalid_input','곁가지 아님');},
  };
  const session=new ChatSession(client as never,id);
  await session.load();session.start();
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(await session.input('/stop')).toEqual({kind:'stopped',runId:null});
  const sent=await session.input('안녕');
  expect(sent).toEqual({kind:'sent',runId,steered:false});
  await expect(session.waitFor(runId,5000)).resolves.toBe('succeeded');
  expect(renderChat(session.model,{width:60,showThinking:false}).join('\n')).toMatch(/🧑 안녕[\s\S]*답입니다/);
  expect(await session.input('/resume 계속')).toMatchObject({kind:'info'});
  expect(await session.input('/new')).toEqual({kind:'new',sessionId:'new-session'});
  expect(await session.input('/help')).toEqual({kind:'info',text:'명령 목록'});
  // A slash word Control does not answer on the side goes to the agent as a message.
  await session.input('/unknown 해줘');
  expect(calls).toEqual(expect.arrayContaining(['events:0','send:안녕','resume:계속','send:/unknown 해줘']));
  await session.close();
 });
 it('while a run works: Alt+Enter sends the other way, a >> message shows without its prefix, /stop means the working run',async()=>{
  const {ChatSession}=await import('../../scripts/agentos-cli/chat-session.ts');
  const {activeRun}=await import('../../scripts/agentos-cli/chat-model.ts');
  const id=randomUUID(),working=randomUUID(),waiting=randomUUID(),sent:unknown[][]=[];
  const run=(runId:string,state:'running'|'queued',prompt:string)=>({id:runId,sessionId:id,parentRunId:null,role:'main',prompt,state,finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:'',startedAt:null,finishedAt:null,attachments:[]});
  const client={
   detail:async()=>({session:{id,title:'대화',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:'',updatedAt:''},runs:[run(working,'running','일')],events:[],lastSeq:0,truncated:false}),
   events:(_session:string,_after:number,_on:unknown,signal:AbortSignal)=>new Promise<number>(resolve=>signal.addEventListener('abort',()=>resolve(0),{once:true})),
   send:async(...args:unknown[])=>{sent.push(args.slice(1));return {runId:waiting,state:'queued' as const,position:1,followUp:true};},
   queue:async()=>({sessionId:id,defaultMode:'steer',running:true,items:[]}),
   side:async()=>{throw new (await import('../../scripts/agentos-cli/client.ts')).ControlError(422,'invalid_input','곁가지 아님');},
  };
  const session=new ChatSession(client as never,id);
  await session.load();
  expect(await session.defaultQueueMode()).toBe('steer');
  expect(await session.input('>> 끝나면 정리','followUp')).toEqual({kind:'sent',runId:waiting,steered:false,followUp:true});
  expect(sent[0]).toEqual(['>> 끝나면 정리',undefined,'followUp']);
  expect(session.model.runs.find(item=>item.id===waiting)?.prompt).toBe('끝나면 정리');
  // The follow-up waits after the working run: /stop still means the run at work.
  expect(activeRun(session.model)?.id).toBe(working);
  await session.close();
 });
});
