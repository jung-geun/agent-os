import {afterEach,describe,expect,it,vi} from 'vitest';
import type {CliSettingEntry} from '@agent-os/contracts/local-cli';
import {clip,painter,stripAnsi,textWidth,wrap} from '../../scripts/agentos-cli/text.ts';
import {fitLine,frameDiff} from '../../scripts/agentos-cli/tui-terminal.ts';
import {layoutEditor,parseKeys} from '../../scripts/agentos-cli/tui-input.ts';
import {ControlError} from '../../scripts/agentos-cli/client.ts';
import {buildApp,buildLogs} from '../../scripts/agentos-cli/tui.ts';
import type {AgentScreen} from '../../scripts/agentos-cli/tui-agent.ts';
import type {DoctorReport} from '../../scripts/agentos-cli/doctor.ts';
import {LogsScreen,type SettingsScreen} from '../../scripts/agentos-cli/tui-screens.ts';
import {renderMarkdown} from '../../scripts/agentos-cli/tui-markdown.ts';

const setting=(key:string,value:unknown,values:string):CliSettingEntry=>({key,value,values,group:'에이전트',description:'설명 '+key,who:'owner',guarded:true,readable:true});
function fixture(guarded=false){
 const items=[setting('agent.enabled',true,'true | false'),setting('browser.engine','chrome','chrome | sandbox'),setting('policy.ext',{a:1,b:2},'JSON')];
 const changes:unknown[]=[];
 const client={settings:async()=>({items:structuredClone(items),secrets:[{key:'discord.token',state:'설정됨'}]}),setSetting:async(key:string,value:unknown,options?:{confirm?:boolean})=>{if(guarded&&!options?.confirm)throw new ControlError(409,'confirmation_required','위험한 변경입니다');changes.push([key,value]);items.find(i=>i.key===key)!.value=value;return {message:'저장됨'};}};
 const {app,screens}=buildApp({home:'/tmp/tui-design-empty-home',root:'/repo',colour:false,screen:'settings',client:client as never,invalidate:()=>{}});
 const keys=async(text:string)=>{for(const key of parseKeys(text))await app.handle(key);};
 const frame=(w=60,h=20)=>stripAnsi(app.frame(w,h).lines.join('\n'));
 return {app,screens,keys,frame,changes,items};
}
afterEach(()=>vi.unstubAllEnvs());
describe('terminal cell layout',()=>{
 it.each([['한Ａ',4],['한',2],['a\u0301',1],['👩🏽‍💻',2],['🇰🇷',2],['⚠️',2],['\x1b[31m漢字\x1b[0m',4]] as const)('measures %s', (s,width)=>expect(textWidth(s)).toBe(width));
 it('never breaks a grapheme when fitting, clipping, wrapping or placing the editor cursor',()=>{
  const joined='👩🏽‍💻';expect(stripAnsi(fitLine('\x1b[32m가'+joined+'a\x1b[0m',4))).toBe('가'+joined);
  expect(clip('가'+joined+'ab',5)).toBe('가'+joined+'…');expect(wrap(joined.repeat(3),4)).toEqual([joined+joined,joined]);
  expect(layoutEditor({text:'가'+joined,cursor:1+joined.length},4).cursorRow).toBe(1);
  expect(frameDiff(['한글'],['한글'],60)).toBe('');
 });
 it('detects indexed and RGB palettes, allows monochrome and preserves a non-colour selection',()=>{
  expect(painter(true,{TERM:'xterm-256color'})('ok','정상')).toContain('[38;5;');expect(painter(true,{COLORTERM:'truecolor'})('warn','주의')).toContain('[38;2;');
  const off=painter(true,{NO_COLOR:''});expect(off('error','문제')).toBe('문제');expect(off('selected','홈')).toContain('[1;4m');
 });
});
describe('shared shell and management screens',()=>{
 it.each([60,200])('/doctor shows the whole check beside the conversation in %i columns, long details wrapped',async width=>{
  const report:DoctorReport={at:'',home:'/h',root:'/r',ownInstall:true,summary:{ok:1,error:1,info:0,warn:0},checks:[{id:'a',title:'한글 검사',detail:'긴 설명 '.repeat(30),group:'환경',state:'ok'},{id:'b',title:'연결 검사',detail:'응답 없음',group:'서비스',state:'error'}]};
  const {app,screens}=buildApp({home:'/h',root:'/r',colour:false,screen:'chat',client:{} as never,invalidate:()=>{},agent:{setup:false,doctor:async()=>report}});
  const chat=screens.get('chat') as AgentScreen;app.frame(width,40);
  const {emptyChat}=await import('../../scripts/agentos-cli/chat-model.ts');chat.session={model:emptyChat('s'),connected:true,close:async()=>{}} as never;
  await chat.submit('/doctor');const text=stripAnsi(app.frame(width,40).lines.join('\n'));
  expect(app.current).toBe('chat');expect(text).toContain('한글 검사 (정상)');expect(text).toContain('연결 검사 (문제): 응답 없음');expect(text).toContain('agentos doctor --fix');
  expect(text.split(/긴\s+설명/).length-1).toBe(30);                       // nothing cut off
  for(const row of app.frame(width,40).lines)expect(textWidth(row)).toBeLessThanOrEqual(width);
 });
 it('filters keys without leaving the screen or quitting; edits booleans, enum and JSON using the existing client',async()=>{
  const {app,screens,keys,frame,changes}=fixture();await (screens.get('settings') as SettingsScreen).load();
  expect(frame()).toMatch(/agent.enabled\s+켜짐/);expect(frame()).toContain('{…} 2개 항목');await keys(' ');await vi.waitFor(()=>expect(frame()).toMatch(/agent.enabled\s+꺼짐/));
  await keys('\x1b[B\x1b[C');await vi.waitFor(()=>expect(frame()).toMatch(/browser.engine\s+sandbox/));await keys('/ext');expect(frame()).not.toContain('browser.engine');await keys('4q');expect(app.current).toBe('settings');await keys('\x1b');
  await keys('/ext\r\r');expect(frame()).toContain('{"a":1,"b":2}');await keys('\x15{"n":4}\r');await vi.waitFor(()=>expect(changes.at(-1)).toEqual(['policy.ext',{n:4}]));
 });
 it('never applies a guarded inline edit before the typed confirmation',async()=>{
  const {app,screens,keys,changes}=fixture(true);await (screens.get('settings') as SettingsScreen).load();
  await keys(' ');await vi.waitFor(()=>expect(app.modalOpen).toBe(true));await keys('y\r');expect(changes).toEqual([]);await keys('\x1b');
  await keys(' ');await vi.waitFor(()=>expect(app.modalOpen).toBe(true));await keys('확인\r');await vi.waitFor(()=>expect(changes).toEqual([['agent.enabled',false]]));
 });
 it('filters logs, dims time independently of severity, and pauses following',async()=>{
  const logs=buildLogs({home:'/h',root:'/r',invalidate:()=>{},colour:false}).screens.get('logs') as LogsScreen;logs.raw=[JSON.stringify({time:1,level:30,msg:'ready not an ERROR'}),JSON.stringify({time:2,level:40,msg:'slow'}),JSON.stringify({time:3,level:50,msg:'failed'})];
  logs.key({name:'char',text:'/'});logs.key({name:'char',text:'f'});const text=logs.render(60,20).lines.join('\n');expect(text).toContain('멈춤');expect(text).not.toContain('ready');expect(text).toContain('WARN slow');expect(text).toContain('ERROR failed');
 });
 it('ASCII mode uses plain chrome without altering Korean or literal Markdown code',async()=>{
  vi.stubEnv('AGENTOS_TUI_ASCII','1');const {screens,frame}=fixture();await (screens.get('settings') as SettingsScreen).load();expect(frame()).not.toMatch(/[›●←→…─]/);expect(frame()).toMatch(/^AgentOS v[\d.]+ \. 설정 \. \* Control/);expect(frame()).toContain('에이전트');
  expect(renderMarkdown('```txt\n│ 한글\n```',40,painter(false)).join('\n')).toContain('| │ 한글');
 });
});
