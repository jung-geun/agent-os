import {afterEach,describe,expect,it,vi} from 'vitest';
import type {CliComposerStatus} from '@agent-os/contracts/cli-composer';
import {newRunStatus} from '@agent-os/contracts/native-run-status';
import {painter,stripAnsi,textWidth} from '../../scripts/agentos-cli/text.ts';
import {ComposerFeed,displayFolder,infoLine,span,statusBar,type ComposerFacts} from '../../scripts/agentos-cli/tui-composer.ts';

const server:CliComposerStatus={
 generatedAt:'2026-12-21T00:00:00Z',
 providers:[{key:'claude',name:'Claude',plan:'Max 20x',accounts:1,subscription:true,current:true},{key:'chatgpt',name:'ChatGPT',plan:'Plus',accounts:1,subscription:true,current:false}],
 quota:{subscription:true,windows:[{label:'5h',usedPercent:63,resetsAt:null},{label:'7d',usedPercent:92,resetsAt:null}],cost24h:null},
 context:{tokens:379_000,window:1_000_000,compactAtTokens:900_000,auto:true},
 model:{id:'claude-opus-5-5',name:'Opus 5.5',effort:'medium'},
 git:{branch:'dev',detached:false,dirty:2,untracked:1,ahead:1,behind:0},
 workspace:{root:'/Users/k/code/afterglow',home:'/Users/k'},
 mode:'auto',
};
const facts=(over:Partial<ComposerFacts>={}):ComposerFacts=>({server,run:null,working:false,runStartedAt:null,context:null,mode:'auto',defaultModel:null,workspace:'/Users/k/code/afterglow',home:'/Users/k',connected:true,now:Date.now(),...over});
afterEach(()=>vi.unstubAllEnvs());
describe('composer status lines',()=>{
 it('shows provider, quota, context, model, branch and folder on a wide terminal',()=>{
  const plain=painter(false),all=stripAnsi(statusBar(facts(),120,plain)+'\n'+infoLine(facts(),120,plain));
  for(const part of ['Claude Max 20x','5h 63%','7d 92%','37.9%','Opus 5.5','medium','dev','*2','~/code/afterglow'])expect(all).toContain(part);
 });
 it.each([100,60,40])('never exceeds %i columns, with and without colour or glyphs',width=>{
  for(const ascii of [false,true]){
   vi.stubEnv('AGENTOS_TUI_ASCII',ascii?'1':'');
   for(const paint of [painter(false),painter(true)])for(const row of [statusBar(facts(),width,paint),infoLine(facts(),width,paint)])expect(textWidth(row)).toBeLessThanOrEqual(width);
  }
 });
 it('keeps the essentials at 60 columns and leaves out what is unknown',()=>{
  const row=stripAnsi(statusBar(facts(),60,painter(false)));
  expect(row).toMatch(/Claude/);expect(row).toMatch(/%/);
  expect(stripAnsi(infoLine(facts({server:null}),60,painter(false)))).toContain('afterglow');
  expect(stripAnsi(statusBar(facts({server:null}),60,painter(false)))).not.toMatch(/undefined|null|NaN/);
 });
 it('formats spans and folders',()=>{
  expect(span(45_000)).toBe('45s');expect(span(3*3600_000+27*60_000)).toBe('3h 27m');
  expect(displayFolder('/Users/k/code/x','/Users/k')).toBe('~/code/x');
 });
});
describe('without the composer route',()=>{
 const run={...newRunStatus(),model:'claude-sonnet-5-5',name:'Sonnet 5.5',effort:'high',turns:3,tokens:1200,replaced:'Opus 5.5',pending:{model:'m2',name:'Haiku 5.5'},sandbox:{alias:'box',state:'끊김'}};
 it('keeps what the old status line showed: stand-in model, next model, sandbox, turns and tokens',()=>{
  const value=facts({server:null,run,working:true,context:{tokens:50_000,window:200_000}});
  const all=stripAnsi(statusBar(value,160,painter(false))+'\n'+infoLine(value,160,painter(false)));
  for(const part of ['Sonnet 5.5','Opus 5.5 대신','high','다음 턴: Haiku 5.5','box (끊김)','턴 3','토큰 1.2k','25%','모드 자동','연결됨'])expect(all).toContain(part);
 });
 it('treats a 404 as an older Control and pauses',async()=>{
  let now=0,reads=0;
  const feed=new ComposerFeed({fetch:async()=>{reads++;throw Object.assign(new Error('nf'),{status:404});},onChange:()=>{},now:()=>now});
  await feed.refresh(true);now=30_000;await feed.poll();expect(reads).toBe(1);expect(feed.status).toBeNull();
 });
});
describe('ComposerFeed',()=>{
 it('reads, reports changes once and drops a failing answer after three failures',async()=>{
  let now=0,fail=false,changes=0;
  const feed=new ComposerFeed({fetch:async()=>{if(fail)throw new Error('x');return server;},onChange:()=>{changes++;},now:()=>now,intervalMs:5000});
  await feed.refresh(true);expect(feed.status?.model?.name).toBe('Opus 5.5');expect(changes).toBe(1);
  await feed.refresh(true);expect(changes).toBe(1);
  fail=true;for(let i=0;i<3;i++)await feed.refresh(true);
  expect(feed.status).toBeNull();
 });
 it('does not read while typing unless forced',async()=>{
  let now=1000,reads=0;
  const feed=new ComposerFeed({fetch:async()=>{reads++;return server;},onChange:()=>{},now:()=>now});
  feed.typed();await feed.refresh();expect(reads).toBe(0);
  await feed.refresh(true);expect(reads).toBe(1);
 });
});
