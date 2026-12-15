import {randomUUID} from 'node:crypto';
import {describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {execStatus,shortDuration,thinkingHidden,thinkingTail,toolBrief,toolOutcome} from '@agent-os/contracts/native-activity';
import {activitySteps,liveLimit,renderActivity,renderLive,RunFold,type ChildLink} from '../../apps/control/src/discord-live.ts';

/*
 * The Discord live view's rolling activity log: narrative lines, the current reasoning and each tool call with its key argument,
 * elapsed time and outcome, within Discord's message limit. Pure folding and rendering; the channel service is covered elsewhere.
 */
const SESSION=randomUUID();
const start=Date.parse('2026-12-09T10:00:00.000Z');
function folder(role:'main'|'coding'='main'){
 const runId=randomUUID(),fold=new RunFold(runId,role);
 let seq=0;
 const at=(ms:number)=>new Date(start+ms).toISOString();
 const apply=(type:NativeEvent['type'],payload:Record<string,unknown>,ms=seq*1000)=>{seq++;fold.apply({seq,sessionId:SESSION,runId,parentRunId:null,role,type,payload,at:at(ms)});};
 return {fold,apply};
}

describe('tool argument summaries',()=>{
 it('names each tool by icon, friendly name and key argument',()=>{
  expect(toolBrief('exec',{command:'cd ~/code\nnpm test -- --reporter=dot'})).toEqual({icon:'💻',name:'명령 실행',arg:'cd ~/code'});
  expect(toolBrief('exec',{command:'x'.repeat(300)}).arg).toHaveLength(100);
  for(const name of ['read_file','write_file','edit_file','list_dir'])expect(toolBrief(name,{path:'/etc/hosts',content:'secret'}).arg).toBe('/etc/hosts');
  expect(toolBrief('browser',{action:'open',url:'https://example.com'}).arg).toBe('open https://example.com');
  expect(toolBrief('memory_search',{query:'배포 결정'})).toEqual({icon:'🔍',name:'기억 검색',arg:'배포 결정'});
  expect(toolBrief('spawn_agent',{role:'coding',tier:'heavy',task:'GOAL: 로그인 버그 수정\n자세히'},{taskTitle:task=>task.split('\n')[0]!.replace('GOAL: ','')}).arg).toBe('coding · heavy · 로그인 버그 수정');
  const a='11111111-0000-4000-8000-000000000001',b='22222222-0000-4000-8000-000000000002';
  expect(toolBrief('wait_agent',{runIds:[a,b]},{childTitle:id=>id===a?'로그인 버그 수정':undefined}).arg).toBe('2개: 로그인 버그 수정, 22222222');
  expect(toolBrief('wait_agent',{runId:a},{childTitle:()=>'테스트 작성'}).arg).toBe('테스트 작성');
  expect(toolBrief('cancel_agent',{runId:b}).arg).toBe('22222222');
  expect(toolBrief('agentos_upgrade',{action:'propose',summary:'...'})).toEqual({icon:'🛠️',name:'AgentOS 업그레이드',arg:'propose'});
  expect(toolBrief('ask_user',{question:'어느 쪽으로 할까요?',kind:'single'}).arg).toBe('어느 쪽으로 할까요?');
  expect(toolBrief('future_tool',{x:1})).toEqual({icon:'🔧',name:'future_tool',arg:''});
  // A long input is recorded cut short; its key fields are read from what was kept.
  expect(toolBrief('exec',{truncated:JSON.stringify({command:'pnpm build && pnpm test',content:'y'.repeat(5000)}).slice(0,4000)}).arg).toBe('pnpm build && pnpm test');
 });
 it('says how a call ended in one line',()=>{
  expect(toolOutcome('exec','$ npm test\nok\n[exit code 0]',false)).toBe('exit 0');
  expect(toolOutcome('exec','$ npm test\nError: boom\n[exit code 1]',true)).toBe('exit 1 · Error: boom');
  expect(toolOutcome('exec','$ x\n'+'y'.repeat(2000),false,0)).toBe('exit 0');
  expect(execStatus('$ sleep\n[timed out after 120000 ms]')).toBe('시간 초과');
  expect(toolOutcome('write_file','Wrote 120 bytes to a.txt\nmore',false)).toBe('Wrote 120 bytes to a.txt');
  expect(shortDuration(400)).toBe('0.4s');expect(shortDuration(41_000)).toBe('41s');expect(shortDuration(185_000)).toBe('3m 05s');
  expect(thinkingTail('먼저 로그를 봅니다. 그 다음 필터를 다시 뽑고 비교해야겠습니다.')).toBe('먼저 로그를 봅니다. 그 다음 필터를 다시 뽑고 비교해야겠습니다.');
  expect(thinkingTail('a'.repeat(50)+'. '+'긴 문장 '.repeat(100),200).length).toBeLessThanOrEqual(200);
 });
});

describe('Discord rolling activity log',()=>{
 it('shows narrative, thinking and tools with elapsed time, then their outcome',()=>{
  const {fold,apply}=folder();
  apply('run.started',{model:'m'},0);
  apply('message.thinking',{text:'컨트롤러 상태를 먼저 봐야 한다. '},1000);
  apply('message.thinking',{text:'SSH로 직접 확인하겠다.',final:true},1500);
  apply('message.final',{text:'컨트롤러 3대와 컴퓨트 전체를 SSH로 직접 보겠습니다.'},2000);
  apply('tool.start',{toolCallId:'a',name:'exec',input:{command:'npm test'}},3000);
  let view=renderLive(fold,[],{now:start+15_000});
  expect(view).toContain('-# 💭 *컨트롤러 상태를 먼저 봐야 한다. SSH로 직접 확인하겠다.*');
  expect(view).toContain('💬 컨트롤러 3대와 컴퓨트 전체를 SSH로 직접 보겠습니다.');
  expect(view).toContain('💻 `npm test` · 12s…');
  apply('tool.result',{toolCallId:'a',name:'exec',isError:false,durationMs:41_000,summary:'$ npm test\nok\n[exit code 0]',exitCode:0},44_000);
  view=renderLive(fold,[],{now:start+45_000});
  expect(view).toContain('✅ 💻 `npm test` · 41s · exit 0');
  expect(view).toMatch(/-# .*도구 1회$/m);
  apply('tool.start',{toolCallId:'b',name:'read_file',input:{path:'README.md'}},46_000);
  apply('tool.result',{toolCallId:'b',name:'read_file',isError:true,durationMs:5,summary:'ENOENT: no such file'},46_100);
  expect(renderLive(fold,[],{now:start+47_000})).toContain('❌ 📖 파일 읽기 · `README.md` · 0.0s · ENOENT: no such file');
 });

 it('groups calls that run at the same time, and names the children wait_agent waits for',()=>{
  const {fold,apply}=folder(),child='11111111-0000-4000-8000-000000000001';
  apply('run.started',{model:'m'},0);
  apply('tool.start',{toolCallId:'a',name:'exec',input:{command:'sleep 1'}},1000);
  apply('tool.start',{toolCallId:'b',name:'read_file',input:{path:'a.txt'}},1000);
  apply('tool.start',{toolCallId:'c',name:'wait_agent',input:{runIds:[child]}},1000);
  apply('tool.result',{toolCallId:'b',name:'read_file',isError:false,durationMs:3,summary:'1 hello'},1100);
  const view=renderActivity(fold,900,{now:start+5000,childTitle:id=>id===child?'로그인 버그 수정':undefined});
  expect(view.split('\n')).toEqual(['⚡ 동시에 3개 · ✅ 1 · ⏳ 2','↳ 💻 `sleep 1` · 4s…','↳ ✅ 📖 파일 읽기 · `a.txt` · 0.0s','↳ ⏳ 하위 에이전트 대기 · 로그인 버그 수정 · 4s…']);
  // A call after the group finished is a step of its own.
  apply('tool.result',{toolCallId:'a',name:'exec',isError:false,durationMs:1000,summary:'[exit code 0]'},2000);
  apply('tool.result',{toolCallId:'c',name:'wait_agent',isError:false,durationMs:1000,summary:'done'},2000);
  apply('tool.start',{toolCallId:'d',name:'list_dir',input:{path:'.'}},3000);
  expect(renderActivity(fold,900,{now:start+4000}).split('\n').at(-1)).toBe('📂 폴더 보기 · `.` · 1s…');
 });

 it('keeps the newest steps, counts the older ones and stays within Discord\'s limit with every section full',()=>{
  const {fold,apply}=folder();
  apply('run.started',{model:'m'},0);
  apply('tool.start',{toolCallId:'todo',name:'todo_write',input:{todos:Array.from({length:20},(_,index)=>({content:'할 일 항목 '.repeat(12).slice(0,110)+index,status:index<8?'completed':index===8?'in_progress':'pending'}))}});
  for(let index=0;index<30;index++){
   apply('message.thinking',{text:'생각 '.repeat(400)+'다음에는 '+index+'번 파일을 확인한다.',final:true});
   apply('message.final',{text:'진행 '+index+': '+'설명 '.repeat(200)});
   apply('tool.start',{toolCallId:'t'+index,name:'exec',input:{command:'grep -rn "'+'x'.repeat(200)+'" .'}});
   apply('tool.result',{toolCallId:'t'+index,name:'exec',isError:index%5===0,durationMs:1200,summary:'$ grep\nmatch\n[exit code '+(index%5===0?1:0)+']'});
  }
  fold.pending='최종 답변을 쓰는 중 '.repeat(300);
  const children:ChildLink[]=Array.from({length:12},(_,index)=>{const child=new RunFold(randomUUID(),'task');child.state='running';return {fold:child,index:index+1,threadId:null,title:'하위 작업 '.repeat(8)+index};});
  const view=renderLive(fold,children,{now:start+200_000});
  expect(view.length).toBeLessThanOrEqual(liveLimit);
  // The todo list keeps its head and the item in progress; done items are dropped first.
  expect(view.startsWith('**📋 할 일** 8/20')).toBe(true);
  expect(view).toContain('🔥 **');
  expect(view).toMatch(/… \d+개 더/);
  expect(view).toMatch(/-# … 이전 단계 \d+개/);
  // The newest step is shown; the oldest are not.
  expect(view).toContain('exit 0');
  expect(view).toContain('🧵 #1 ');
  expect(view).not.toContain('진행 0:');
  const activity=renderActivity(fold,900,{now:start+200_000});
  expect(activity.split('\n').filter(line=>!line.startsWith('-# …')).length).toBeLessThanOrEqual(activitySteps);
  expect(activity).toContain('29번 파일을 확인한다');
  expect(activity.length).toBeLessThanOrEqual(900);
 });

 it('says when reasoning was kept hidden and never puts reasoning in the final view',()=>{
  const {fold,apply}=folder('coding');
  apply('run.started',{model:'m'},0);
  apply('message.thinking',{text:'',redacted:true,final:true},500);
  expect(renderLive(fold,[],{now:start+1000})).toContain('-# 💭 '+thinkingHidden);
  apply('message.thinking',{text:'비밀스러운 추론'},600);
  apply('message.final',{text:'끝났습니다.'},700);
  apply('run.finished',{state:'succeeded'},800);
  // The child's answer (what its final message shows) is its last message only.
  expect(fold.lastText).toBe('끝났습니다.');
  expect(fold.text).not.toContain('추론');
 });
});
