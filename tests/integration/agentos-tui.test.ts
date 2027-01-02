import {randomUUID} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import type {NativeEvent,NativeEventType} from '@agent-os/contracts/native-agent';
import {painter,textWidth} from '../../scripts/agentos-cli/text.ts';
import {parseKeys,editKey,emptyEditor,type Key} from '../../scripts/agentos-cli/tui-input.ts';
import {fitLine,frameDiff} from '../../scripts/agentos-cli/tui-terminal.ts';
import {renderMarkdown,wrapSpans} from '../../scripts/agentos-cli/tui-markdown.ts';
import {applyPath,applySlash,atToken,localCommand,pathMatches,slashMatches} from '../../scripts/agentos-cli/tui-slash.ts';
import {nextMode,type AgentScreen} from '../../scripts/agentos-cli/tui-agent.ts';
import type {SetupScreen,SetupDeps} from '../../scripts/agentos-cli/tui-setup.ts';
import {buildApp} from '../../scripts/agentos-cli/tui.ts';
import {applyEvent,emptyChat} from '../../scripts/agentos-cli/chat-model.ts';
import {renderTranscript} from '../../scripts/agentos-cli/tui-transcript.ts';

/*
 * The agent TUI (docs/tui.md): the renderer (widths, wrapping, Korean, line diffs), the input (history, several lines, slash and @
 * completion), one conversation turn against a fake Control client replaying the SSE events (message, folded tool line, confirmation
 * card, ask_user card, Esc, Ctrl+Y, status line, Ctrl+C twice) and the setup wizard against fake deps. The keys of the shell and the
 * wheel: agentos-tui-controls.test.ts.
 */

const plain=painter(false);
const strip=(text:string)=>text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g,'');
const tick=(ms=5)=>new Promise(resolve=>setTimeout(resolve,ms));

it('tarsus-quiet: the TUI renders no answer for a deliberate quiet completion',()=>{
 const sessionId=randomUUID(),runId=randomUUID(),model=emptyChat(sessionId);
 applyEvent(model,{seq:1,sessionId,runId,parentRunId:null,role:'main',type:'run.started',payload:{},at:new Date().toISOString()});
 applyEvent(model,{seq:2,sessionId,runId,parentRunId:null,role:'main',type:'run.finished',payload:{state:'succeeded',quiet:true},at:new Date().toISOString()});
 const text=renderTranscript(model,{width:80,paint:plain,showThinking:false,expandTools:false}).join('\n');
 expect(text).not.toMatch(/NO_REPLY|답변을 남기지 않았습니다|답변은 아래/);
 expect(model.runs[0]?.items.filter(item=>item.kind==='text')).toEqual([]);
});

describe('agent TUI: renderer',()=>{
 it('counts Korean as two columns and never draws a row wider than the terminal',()=>{
  expect(textWidth('한글abc')).toBe(7);
  const line=fitLine('\x1b[1m가나다라마바사\x1b[0m',7);
  expect(textWidth(line)).toBeLessThanOrEqual(7);
  expect(strip(line)).toBe('가나다');
  // Markdown wrapping by columns: every row fits, Korean words are kept whole when they fit.
  const rows=renderMarkdown('에이전트가 **작업 폴더**를 살펴보고 `AGENTS.md` 초안을 씁니다. 한국어 문장은 단어 단위로 접힙니다.',20,plain);
  for(const row of rows)expect(textWidth(row)).toBeLessThanOrEqual(20);
  expect(rows.length).toBeGreaterThan(2);
  expect(rows.join(' ')).toContain('AGENTS.md');
 });
 it('draws fenced code in a frame without re-wrapping it, and an unclosed fence while streaming',()=>{
  const rows=renderMarkdown('예시:\n```ts\nconst x = 1;\n```\n끝',40,plain).map(strip);
  expect(rows.some(row=>row.includes('ts'))).toBe(true);
  expect(rows.some(row=>row.includes('const x = 1;'))).toBe(true);
  expect(rows.at(-1)).toContain('끝');
  const open=renderMarkdown('```sh\nls -la',40,plain).map(strip);
  expect(open.some(row=>row.includes('ls -la'))).toBe(true);
  const wrapped=wrapSpans([{text:'가나다 라마바 사아자 차카타'}],9,plain,{first:'• ',rest:'  '});
  expect(wrapped[0]!.startsWith('• ')).toBe(true);
  for(const row of wrapped)expect(textWidth(row)).toBeLessThanOrEqual(9);
 });
 it('rewrites only the rows that changed (differential frames)',()=>{
  const first=['머리','본문 1','본문 2','상태'];
  const second=['머리','본문 1','본문 2 바뀜','상태'];
  const diff=frameDiff(first,second,40);
  expect(diff).toContain('\x1b[3;1H');
  expect(diff).not.toContain('\x1b[1;1H');
  expect(diff).not.toContain('\x1b[4;1H');
  expect(frameDiff(second,second,40)).toBe('');
  // A shorter frame clears the rows it no longer uses.
  expect(frameDiff(second,second.slice(0,2),40)).toContain('\x1b[4;1H\x1b[K');
 });
});

describe('agent TUI: input',()=>{
 it('parses Shift+Enter and Alt+Enter as a new line and edits several lines',()=>{
  expect(parseKeys('\x1b[13;2u')).toEqual([{name:'newline',shift:true}]);
  expect(parseKeys('\x1b\r')).toEqual([{name:'newline',alt:true}]);
  expect(parseKeys('\x1b[Z')[0]?.name).toBe('backtab');
  let editor=emptyEditor();
  for(const key of [...parseKeys('첫 줄'),{name:'newline'} as Key,...parseKeys('둘째 줄')])editor=editKey(editor,key)??editor;
  expect(editor.text).toBe('첫 줄\n둘째 줄');
 });
 it('completes slash commands (TUI and Control commands) and @ paths',()=>{
  expect(slashMatches('/mo').map(command=>command.name)).toEqual(expect.arrayContaining(['model','mode']));
  expect(slashMatches('/re').map(command=>command.name)).toContain('resume');
  expect(slashMatches('/model gpt')).toEqual([]);
  expect(slashMatches('/').map(command=>command.name).slice(0,3)).toEqual(['new','resume','sessions']);
  expect(applySlash(slashMatches('/eff')[0]!)).toEqual({text:'/effort ',cursor:8});
  expect(localCommand('/resume')).toEqual({name:'resume',args:''});
  expect(localCommand('/model x')).toBeNull();
  const tree:Record<string,{name:string;directory:boolean}[]>={'/w/':[{name:'src',directory:true},{name:'README.md',directory:false},{name:'.env',directory:false},{name:'node_modules',directory:true}],'/w/src/':[{name:'main.ts',directory:false}]};
  const read=(path:string)=>{const found=tree[path.endsWith('/')?path:path+'/'];if(!found)throw new Error('none');return found;};
  expect(pathMatches('/w','',read)).toEqual(['src/','README.md']);
  expect(pathMatches('/w','src/m',read)).toEqual(['src/main.ts']);
  expect(pathMatches('/w','../etc',read)).toEqual([]);
  const editor={text:'이 파일 @src/m 봐',cursor:11};
  const token=atToken(editor)!;
  expect(token.query).toBe('src/m');
  expect(applyPath(editor,token,'src/main.ts').text).toBe('이 파일 @src/main.ts  봐');
 });
 it('cycles the permission mode like Claude Code (default → manual → edits → plan → default)',()=>{
  expect(nextMode('auto')).toBe('manual');expect(nextMode('manual')).toBe('acceptEdits');expect(nextMode('acceptEdits')).toBe('plan');expect(nextMode('plan')).toBe('auto');expect(nextMode('full')).toBe('auto');
 });
});

/** A Control client that keeps one conversation and replays the events a test pushes, as the SSE stream would. */
function fakeControl(){
 const sessionId=randomUUID(),calls:string[]=[];
 let listener:((event:NativeEvent)=>void)|null=null,seq=0,mode='auto';
 const emit=(runId:string,type:NativeEventType,payload:Record<string,unknown>={})=>listener?.({seq:++seq,sessionId,runId,parentRunId:null,role:'main',type,payload,at:new Date().toISOString()});
 const session=()=>({id:sessionId,title:'설치 확인',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,permissionMode:mode,createdAt:'2026-12-20T00:00:00Z',updatedAt:'2026-12-20T00:00:00Z'});
 let nextRun=randomUUID();
 const client={
  port:4100,
  health:async()=>({ok:true,status:200,detail:'응답함'}),
  overview:async()=>({agent:{enabled:true,connectionId:'c1',model:'claude-sonnet-5',blocker:null,memory:{state:'off',detail:''}},discord:null,models:[{id:'c1',label:'Anthropic',providerId:'anthropic',status:'connected',models:3}]}),
  sessions:async()=>({items:[{...session(),role:'main',lastState:null,preview:''}]}),
  createSession:async()=>session(),
  detail:async()=>({session:session(),runs:[],events:[],lastSeq:0,truncated:false}),
  events:(_id:string,_after:number,onEvent:(event:NativeEvent)=>void,signal:AbortSignal)=>{listener=onEvent;return new Promise<number>(resolve=>signal.addEventListener('abort',()=>resolve(seq),{once:true}));},
  send:async(_id:string,message:string)=>{calls.push('send:'+message);const runId=nextRun;return {runId,state:'queued' as const,position:0};},
  cancel:async(runId:string)=>{calls.push('cancel:'+runId);return {};},
  side:async(message:string)=>{calls.push('side:'+message);const match=/^\/mode (\S+)/.exec(message);if(match)mode=match[1]==='edits'?'acceptEdits':match[1]!;return {command:'mode',text:'모드를 바꿨습니다'};},
  queue:async()=>({defaultMode:'steer',items:[]}),
  answerQuestions:async(items:{askId:string;answer?:string}[])=>{calls.push(...items.map(item=>'answer:'+item.askId+'='+item.answer));return {results:items.map(item=>({askId:item.askId,ok:true}))};},
  resume:async()=>({}),
 };
 return {client,calls,emit,sessionId,run:()=>nextRun,newRun:()=>{nextRun=randomUUID();return nextRun;}};
}
const setupFake=(overrides:Partial<SetupDeps>={}):SetupDeps&{calls:string[]}=>{
 const calls:string[]=[];
 let up=false;
 return {
  calls,workspace:'/home/me/.agentos/native-workspace',
  health:async()=>({ok:up,detail:up?'응답함':'연결 거부'}),
  startControl:async()=>{calls.push('up');up=true;},
  overview:async()=>({agent:{enabled:false,connectionId:null,model:null,blocker:null,memory:{state:'off',detail:''}},discord:null,models:[]}) as unknown as Awaited<ReturnType<SetupDeps['overview']>>,
  connectKey:async(provider,key)=>{calls.push('key:'+provider+':'+key.length);return {connectionId:'c9',label:provider,models:['claude-opus-5','claude-sonnet-5']};},
  models:async()=>['m1'],
  setSetting:async(key,value)=>{calls.push('set:'+key+'='+JSON.stringify(value));return key+' 저장';},
  webUrl:async()=>'http://127.0.0.1:4100/',
  ...overrides,
 };
};
async function type(app:{handle(key:Key):Promise<void>},text:string){for(const key of parseKeys(text))await app.handle(key);}

describe('agent TUI: one turn against a fake Control',()=>{
 it('opens a new conversation instead of joining one at work, says what works in the background, and leaves it working on /detach',async()=>{
  const fake=fakeControl(),busy=randomUUID(),opened:string[]=[];
  const row=(id:string,lastState:string|null,updatedAt:string)=>({id,title:'일',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:updatedAt,updatedAt,role:'main',lastState,preview:''});
  const now=Date.parse('2026-12-23T09:00:00Z');
  let items=[row(busy,'running','2026-12-23T08:59:00Z')];
  const client={...fake.client,sessions:async()=>({items}),createSession:async()=>{opened.push('new');return fake.client.createSession();}};
  const make=(options:object)=>buildApp({home:'/home/me/.agentos',root:'/repo',screen:'chat',invalidate:()=>{},colour:false,client:client as never,setup:setupFake(),agent:{readDir:()=>[],now:()=>now},...options});
  const open=async(options:object={})=>{const built=make(options),chat=built.screens.get('chat') as AgentScreen;built.app.go('chat');await vi.waitFor(()=>expect(chat.session).not.toBeNull());await tick();return {app:built.app,chat};};
  const first=await open();
  expect(first.chat.session!.sessionId).toBe(fake.sessionId);expect(opened).toEqual(['new']);
  expect(strip(first.app.frame(110,30).lines.join('\n'))).toContain('작업 중인 대화 1개');
  expect(first.chat.farewell()).toBeNull();                  // nothing was asked here: nothing to come back to
  // Work starts here; /detach closes the TUI, cancels nothing and says how to come back.
  await type(first.app,'오래 걸리는 일');await first.app.handle({name:'enter'});
  fake.emit(fake.run(),'run.started',{model:'claude-sonnet-5'});
  await type(first.app,'/detach');await first.app.handle({name:'enter'});if(!first.app.done)await first.app.handle({name:'enter'});
  expect(first.app.done).toBe(true);
  expect(first.chat.farewell()).toContain('백그라운드에서 계속');
  expect(first.chat.farewell()).toContain('agentos chat --session '+fake.sessionId);
  await first.chat.close();
  expect(fake.calls.filter(call=>call.startsWith('cancel:'))).toEqual([]);
  // --continue still opens the last one; an unused conversation is taken again only when it is old enough not to be another terminal's.
  const last=await open({continueLast:true});expect(last.chat.session!.sessionId).toBe(busy);await last.chat.close();
  const unused=randomUUID();
  items=[row(busy,'running','2026-12-23T08:59:00Z'),row(unused,null,'2026-12-23T08:50:00Z')];
  const fresh=await open();expect(fresh.chat.session!.sessionId).toBe(fake.sessionId);await fresh.chat.close();
  items=[row(busy,'running','2026-12-23T08:59:00Z'),row(unused,null,'2026-12-23T06:00:00Z')];
  const again=await open();expect(again.chat.session!.sessionId).toBe(unused);await again.chat.close();
 });
 it('keeps a standing schedule card after the run ends, tests once and refuses with a reason',async()=>{
  const fake=fakeControl();
  const {app,screens}=buildApp({home:'/home/me/.agentos',root:'/repo',screen:'chat',invalidate:()=>{},colour:false,client:fake.client as never,setup:setupFake(),agent:{readDir:()=>[]}});
  const chat=screens.get('chat') as AgentScreen;app.go('chat');
  try{
   await vi.waitFor(()=>expect(chat.session).not.toBeNull());await tick();
   const run=fake.run(),id='a-abcdef12345678';
   fake.emit(run,'run.started',{model:'claude-sonnet-5'});
   fake.emit(run,'run.question',{state:'asked',askId:id,ask:{question:'[자동화 승인 '+id+'] 일일 요약',kind:'single',options:['켜기','한 번 시험 실행','거절','수정 요청'].map(label=>({label})),automation:{id,automationId:randomUUID(),name:'일일 요약',ownerOnly:true,operation:'enable',hash:'a'.repeat(64),expiresAt:'2099-12-31T00:00:00Z',details:'실행 내용: 명령: printf review\n다음 실행: 내일',next:[],perDay:1}}});
   fake.emit(run,'run.finished',{state:'succeeded',finalText:'승인을 요청했습니다.'});
   const frame=()=>strip(app.frame(90,32).lines.join('\n'));
   expect(frame()).toContain('자동화 승인 대기');expect(frame()).toContain('printf review');
   await app.handle({name:'down'});await app.handle({name:'enter'});
   expect(fake.calls).toContain('answer:'+id+'=한 번 시험 실행');
   fake.emit(run,'run.question',{state:'trial',askId:id,note:'시험 실행 ok: review'});
   expect(frame()).toContain('시험 실행 ok: review');
   await app.handle({name:'down'});await app.handle({name:'enter'});
   expect(fake.calls.filter(call=>call.startsWith('answer:'))).toEqual(['answer:'+id+'=한 번 시험 실행']);
   await type(app,'중복 일정');await app.handle({name:'enter'});
   expect(fake.calls).toContain('answer:'+id+'=거절: 중복 일정');
   expect(frame()).not.toContain('자동화 승인 대기');
  }finally{await chat.close();}
 });
 it('keeps an empty row between tool calls and around the todo list, and drops the latter on a low terminal',async()=>{
  const fake=fakeControl();
  const {app,screens}=buildApp({home:'/home/me/.agentos',root:'/repo',screen:'chat',invalidate:()=>{},colour:false,client:fake.client as never,setup:setupFake(),agent:{readDir:()=>[],now:()=>1_000_000}});
  const chat=screens.get('chat') as AgentScreen;app.go('chat');
  await vi.waitFor(()=>expect(chat.session).not.toBeNull());await tick();
  const run=fake.run();await type(app,'확인해 줘');await app.handle({name:'enter'});
  fake.emit(run,'run.started',{model:'claude-sonnet-5'});
  fake.emit(run,'tool.start',{toolCallId:'t0',name:'todo_write',input:{todos:[{content:'첫 할 일',status:'in_progress'},{content:'둘째 할 일',status:'pending'}]}});
  fake.emit(run,'tool.result',{toolCallId:'t0',name:'todo_write',summary:'ok',durationMs:1});
  for(const [id,command] of [['t1','echo one'],['t2','echo two']] as const){
   fake.emit(run,'tool.start',{toolCallId:id,name:'exec',input:{command}});
   fake.emit(run,'tool.result',{toolCallId:id,name:'exec',summary:command+'\n[exit code 0]',durationMs:5,exitCode:0});
  }
  const rows=strip(app.frame(90,34).lines.join('\n')).split('\n').map(row=>row.trim()),at=(text:string)=>{const index=rows.findIndex(row=>row.includes(text));expect(index,text).toBeGreaterThan(0);return index;};
  expect(at('echo two')-at('echo one')).toBe(2);expect(rows[at('echo two')-1]).toBe('');
  expect(rows[at('echo two')+1]).toBe('');expect(rows[at('둘째 할 일')+1]).toBe('');
  // The cursor stays on the input line with the extra rows, and a low terminal keeps its rows for the text.
  for(const height of [34,14,10]){const frame=app.frame(90,height);expect(frame.lines.length).toBeLessThanOrEqual(height);expect(strip(frame.lines[frame.cursor!.row]!)).toContain('❯');}
  await chat.close();
 });
 it('renders the message, folds the tool call, answers the confirmation and question cards, stops with Esc and shows the status line',async()=>{
  const fake=fakeControl();
  let clock=1_000_000;
  const {app,screens}=buildApp({home:'/home/me/.agentos',root:'/repo',screen:'chat',invalidate:()=>{},colour:false,client:fake.client as never,setup:setupFake(),agent:{readDir:()=>[],now:()=>clock}});
  const chat=screens.get('chat') as AgentScreen;
  app.go('chat');
  await vi.waitFor(()=>expect(chat.session).not.toBeNull());
  await tick();
  let screen=strip(app.frame(90,30).lines.join('\n'));
  expect(screen).toContain('AgentOS');
  expect(screen).toMatch(/sonnet/i);                      // the status line: the agent's default model before the first run
  expect(screen).toContain('연결됨');

  // Typing "/mo" opens the completion list; Esc closes it, Esc twice clears the input.
  await type(app,'/mo');
  expect(strip(app.frame(90,30).lines.join('\n'))).toMatch(/\/model[\s\S]*\/mode/);
  await app.handle({name:'escape'});await app.handle({name:'escape'});clock+=200;await app.handle({name:'escape'});
  expect(chat.editor.text).toBe('');

  // One turn: the message, a tool call folded to one line, a confirmation card answered with y.
  const run=fake.run();
  await type(app,'저장소 구조를 알려 줘');
  await app.handle({name:'enter'});
  expect(fake.calls).toContain('send:저장소 구조를 알려 줘');
  fake.emit(run,'run.started',{model:'claude-sonnet-5',effort:'high'});
  fake.emit(run,'tool.start',{toolCallId:'t1',name:'exec',input:{command:'ls -la'}});
  fake.emit(run,'tool.result',{toolCallId:'t1',name:'exec',summary:'total 8\nREADME.md\nsrc\n[exit code 0]',durationMs:1200,exitCode:0});
  fake.emit(run,'run.question',{askId:'ask-1',state:'asked',ask:{question:'[안전 확인 ab12] 빌드 폴더를 지울까요?',kind:'single',options:[{label:'한 번 허용'},{label:'거절'},{label:'중단'}],call:{tool:'exec',input:'rm -rf build'}}});
  screen=strip(app.frame(90,30).lines.join('\n'));
  expect(screen).toContain('› 저장소 구조를 알려 줘');
  expect(screen).toMatch(/● .*ls -la.*exit 0/);
  expect(screen).not.toContain('README.md');                // folded: the result is not shown
  expect(screen).toContain('승인 필요 · exec');
  expect(screen).toContain('rm -rf build');
  expect(screen).toMatch(/▶ 1 한 번 허용 +2 거절 +3 중단/);   // the choices on one row
  await app.handle({name:'ctrl',letter:'o'});                // Ctrl+O unfolds the tool calls
  expect(strip(app.frame(90,40).lines.join('\n'))).toContain('README.md');
  await app.handle({name:'ctrl',letter:'o'});
  await app.handle({name:'char',text:'y'});
  expect(fake.calls).toContain('answer:ask-1=한 번 허용');
  fake.emit(run,'run.question',{askId:'ask-1',state:'answered'});

  // An ask_user question: its options on a card, chosen with the keyboard.
  fake.emit(run,'run.question',{askId:'ask-2',state:'asked',ask:{question:'어떤 형식으로 정리할까요?',kind:'single',options:[{label:'표'},{label:'목록'}]}});
  screen=strip(app.frame(90,30).lines.join('\n'));
  expect(screen).toContain('어떤 형식으로 정리할까요?');
  expect(screen).toMatch(/▶ 1\. 표/);
  await app.handle({name:'down'});await app.handle({name:'enter'});
  expect(fake.calls).toContain('answer:ask-2=목록');
  fake.emit(run,'run.question',{askId:'ask-2',state:'answered'});

  // The answer in Markdown, the usage on the status line; Esc stops the run in progress.
  fake.emit(run,'message.final',{text:'## 구조\n- `src/` 소스\n```sh\nls src\n```'});
  fake.emit(run,'run.usage',{contextTokens:50_000,contextWindow:200_000});
  screen=strip(app.frame(90,30).lines.join('\n'));
  expect(screen).toContain('구조');
  expect(screen).toContain('ls src');
  expect(screen).toMatch(/25%/);
  expect(screen).toMatch(/Esc 멈추기/);
  await app.handle({name:'escape'});
  expect(fake.calls).toContain('cancel:'+run);
  fake.emit(run,'run.finished',{state:'cancelled'});

  // Ctrl+Y: the next permission mode through /mode; ↑ brings back the last message.
  await app.handle({name:'ctrl',letter:'y'});
  expect(fake.calls).toContain('side:/mode manual');
  expect(strip(app.frame(90,30).lines.join('\n'))).toContain('수동');
  await app.handle({name:'up'});
  expect(chat.editor.text).toBe('저장소 구조를 알려 줘');
  await app.handle({name:'ctrl',letter:'c'});
  expect(chat.editor.text).toBe('');

  // Ctrl+C twice (within 2 s) quits; the first only says so.
  clock+=5000;
  await app.handle({name:'ctrl',letter:'c'});
  expect(app.done).toBe(false);
  clock+=300;
  await app.handle({name:'ctrl',letter:'c'});
  expect(app.done).toBe(true);
  for(const line of app.frame(90,30).lines)expect(textWidth(fitLine(line,90))).toBeLessThanOrEqual(90);
  await chat.close();
 });
});

describe('agent TUI: setup wizard',()=>{
 it('starts Control, connects an API key, sets the default model and mode, and ends at the web console address',async()=>{
  const deps=setupFake();
  const fake=fakeControl();
  const {app,screens}=buildApp({home:'/home/me/.agentos',root:'/repo',screen:'setup',invalidate:()=>{},colour:false,client:fake.client as never,setup:deps,agent:{readDir:()=>[],setup:false}});
  const setup=screens.get('setup') as SetupScreen;
  app.go('setup');
  await vi.waitFor(()=>expect(setup.busy).toBeNull());
  let screen=strip(app.frame(90,24).lines.join('\n'));
  expect(screen).toContain('설정 마법사');
  expect(screen).toContain('Control이 응답하지 않습니다');
  await app.handle({name:'enter'});                          // Control 시작 (agentos up)
  await vi.waitFor(()=>expect(strip(app.frame(90,24).lines.join('\n'))).toContain('Control이 실행 중'));
  expect(deps.calls).toContain('up');
  await app.handle({name:'enter'});                          // 다음 → AI 프로바이더
  await vi.waitFor(()=>expect(setup.step).toBe(1));
  await vi.waitFor(()=>expect(setup.busy).toBeNull());
  expect(strip(app.frame(90,24).lines.join('\n'))).toContain('Anthropic (Claude) API 키');
  await app.handle({name:'enter'});                          // Anthropic: the key field
  await type(app,'sk-ant-secret-123');
  screen=strip(app.frame(90,24).lines.join('\n'));
  expect(screen).not.toContain('sk-ant-secret-123');           // shown as dots only
  expect(screen).toContain('•••••');
  await app.handle({name:'enter'});
  await vi.waitFor(()=>expect(setup.step).toBe(2));
  expect(deps.calls).toContain('key:anthropic:17');
  expect(strip(app.frame(90,24).lines.join('\n'))).toContain('claude-opus-5');
  await app.handle({name:'enter'});                          // the first model
  await vi.waitFor(()=>expect(setup.step).toBe(3));
  expect(deps.calls).toEqual(expect.arrayContaining(['set:agent.defaultModel={"connectionId":"c9","model":"claude-opus-5"}','set:agent.enabled=true']));
  expect(strip(app.frame(90,24).lines.join('\n'))).toContain('/home/me/.agentos/native-workspace');
  await app.handle({name:'char',text:'2'});                  // 수동
  await vi.waitFor(()=>expect(setup.step).toBe(4));
  expect(deps.calls).toContain('set:agent.permissionMode="manual"');
  await app.handle({name:'escape'});                         // 메신저: skipped
  await vi.waitFor(()=>expect(setup.step).toBe(5));
  screen=strip(app.frame(90,24).lines.join('\n'));
  expect(screen).toContain('http://127.0.0.1:4100/');
  expect(screen).toContain('기본 모델: claude-opus-5');
  await app.handle({name:'enter'});                          // 대화 시작
  expect(app.current).toBe('chat');
  await (screens.get('chat') as AgentScreen).close();
 });
 it('opens by itself when Control does not answer, and Ctrl+C leaves it for the conversation',async()=>{
  const fake=fakeControl();
  fake.client.health=async()=>({ok:false,status:0,detail:'연결 거부'});
  const {app,screens}=buildApp({home:'/h',root:'/repo',screen:'chat',invalidate:()=>{},colour:false,client:fake.client as never,setup:setupFake(),agent:{readDir:()=>[]}});
  app.go('chat');
  await vi.waitFor(()=>expect(app.current).toBe('setup'));
  const setup=screens.get('setup') as SetupScreen;
  await vi.waitFor(()=>expect(setup.busy).toBeNull());
  expect(strip(app.frame(80,24).lines.join('\n'))).toContain('Control이 응답하지 않아 열었습니다');
  await app.handle({name:'ctrl',letter:'c'});
  expect(app.current).toBe('chat');
  expect(app.done).toBe(false);
  await (screens.get('chat') as AgentScreen).close();
 });
});
