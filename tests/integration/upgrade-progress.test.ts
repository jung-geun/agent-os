import {describe,expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeStep} from '@agent-os/contracts/upgrade';
import {assetSignature,buildProgress,decidePhase,defaultStepSeconds,describeProblem,formatSeconds,isUnreachableError,lastNews,median,newsKey,outcomeOf,parseRecord,planKind,recordFor,serializeRecord,stepDurations,stepEstimates,upgradePlan} from '../../apps/web/src/upgrade-progress.ts';

const t0=Date.parse('2026-12-08T10:00:00.000Z');
const at=(seconds:number)=>new Date(t0+seconds*1000).toISOString();
const step=(name:UpgradeStep['name'],state:UpgradeStep['state'],seconds:number,detail=''):UpgradeStep=>({name,state,detail,at:at(seconds)});
/** A real run: backup 36s, stop 5s, verify 4s, build 1s, start 6s. */
const fullSteps=(shift=0):UpgradeStep[]=>[step('recheck','ok',1),step('backup','ok',37+shift),step('stop','ok',42+shift),step('apply','ok',43+shift),step('verify','ok',47+shift),step('build','ok',48+shift),step('start','ok',54+shift),step('health','ok',56+shift)];
const proposal=(state:UpgradeProposal['state'],steps:UpgradeStep[],extra:Partial<UpgradeProposal>={}):UpgradeProposal=>({id:crypto.randomUUID(),proposer:'owner',summary:'x',createdAt:at(-60),expiresAt:at(3600),decidedAt:at(0),files:[],totalBytes:0,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps,result:null,...extra}) as UpgradeProposal;

describe('step durations and estimates',()=>{
 it('measures each step from the previous finish, the first from the decision',()=>{
  expect(stepDurations({decidedAt:at(0),steps:fullSteps()})).toMatchObject({recheck:1,backup:36,stop:5,apply:1,verify:4,build:1,start:6,health:2});
 });
 it('ignores a running step and uses defaults without history',()=>{
  expect(stepDurations({decidedAt:at(0),steps:[step('recheck','ok',1),step('backup','running',1)]})).toEqual({recheck:1});
  expect(stepEstimates([])).toEqual(defaultStepSeconds);
 });
 it('uses the median of earlier successful upgrades only',()=>{
  const fast=proposal('succeeded',fullSteps()),slow=proposal('succeeded',fullSteps(24));
  const failed=proposal('failed',[step('recheck','ok',1),step('backup','ok',500)]);
  expect(stepEstimates([fast,slow,failed,proposal('succeeded',fullSteps())]).backup).toBe(36);
  expect(stepEstimates([fast,slow]).backup).toBe(48);
  expect(stepEstimates([fast,slow]).stop).toBe(5);
  expect(stepEstimates([failed]).backup).toBe(defaultStepSeconds.backup);
  expect(median([3,1,2])).toBe(2);expect(median([])).toBeNull();
 });
 it('drops absurd durations (a stale decision time)',()=>{
  const stale=proposal('reverted',[step('stop','ok',5),step('revert','ok',25)],{decidedAt:'2026-01-01T00:00:00.000Z'});
  const estimates=stepEstimates([stale],'revert');
  expect(estimates.stop).toBe(defaultStepSeconds.stop);expect(estimates.revert).toBe(20);
 });
 it('formats seconds',()=>{expect(formatSeconds(4.4)).toBe('4초');expect(formatSeconds(65)).toBe('1분 05초');expect(formatSeconds(-3)).toBe('0초');});
});

describe('progress view',()=>{
 it('marks finished, current and pending steps with the elapsed time of the current one',()=>{
  const source=proposal('running',[step('recheck','ok',1),step('backup','running',1)]);
  const view=buildProgress(source,t0+11_000);
  expect(view.steps.map(entry=>entry.state)).toEqual(['done','active','pending','pending','pending','pending','pending','pending']);
  expect(view.steps[0]!.seconds).toBe(1);expect(view.current?.name).toBe('backup');expect(view.current?.seconds).toBe(10);
  expect(view.elapsed).toBe(11);
  // remaining: backup 35-10 + stop 5 + apply 1 + verify 4 + build 1 + start 7 + health 2
  expect(view.remaining).toBe(25+5+1+4+1+7+2);expect(view.estimatedTotal).toBe(11+view.remaining);
  expect(view.percent).toBe(Math.round(11/(11+view.remaining)*100));
 });
 it('treats the first unfinished step as current right after the previous one ended',()=>{
  const view=buildProgress(proposal('running',[step('recheck','ok',1),step('backup','ok',37)]),t0+40_000);
  expect(view.current?.name).toBe('stop');expect(view.current?.seconds).toBe(3);
 });
 it('never reports 100% or zero remaining while still running, even when a step is overdue',()=>{
  const view=buildProgress(proposal('running',[step('recheck','ok',1),step('backup','running',1)]),t0+400_000);
  expect(view.percent).toBeLessThanOrEqual(99);expect(view.remaining).toBeGreaterThan(0);
 });
 it('reports a succeeded upgrade with its real total and 100%',()=>{
  const view=buildProgress(proposal('succeeded',fullSteps()),t0+999_000);
  expect(view.ended).toBe(true);expect(view.elapsed).toBe(56);expect(view.percent).toBe(100);expect(view.steps.every(entry=>entry.state==='done')).toBe(true);
 });
 it('shows the failing step, skips the rest and lists the rollback',()=>{
  const view=buildProgress(proposal('rolled_back',[step('recheck','ok',1),step('backup','ok',37),step('stop','ok',42),step('apply','ok',43),step('verify','failed',47,'TS2322'),step('rollback','ok',80)]),t0+90_000);
  expect(view.steps.map(entry=>entry.name+':'+entry.state)).toEqual(['recheck:done','backup:done','stop:done','apply:done','verify:failed','build:skipped','start:skipped','health:skipped','rollback:done']);
  expect(view.failed?.detail).toBe('TS2322');expect(view.percent).toBeLessThan(100);
 });
 it('shows the rollback as the current step while it runs',()=>{
  const view=buildProgress(proposal('running',[step('recheck','ok',1),step('backup','ok',37),step('stop','ok',42),step('apply','ok',43),step('verify','failed',47),step('rollback','running',47)]),t0+57_000);
  expect(view.current?.name).toBe('rollback');expect(view.current?.seconds).toBe(10);
 });
 it('plans a revert as stop then revert',()=>{
  const source=proposal('running',[step('stop','ok',5)]);
  expect(planKind(source.steps)).toBe('revert');
  const view=buildProgress(source,t0+9_000);
  expect(view.steps.map(entry=>entry.name)).toEqual(['stop','revert']);expect(view.current?.name).toBe('revert');
 });
 it('advances through the estimates by the clock while Control is unreachable, and stays on the last step',()=>{
  const source=proposal('running',[step('recheck','ok',1),step('backup','ok',37),step('stop','ok',42)]);
  // 8s after stop finished: apply 1 + verify 4 + build 1 are used up, start (7s) has run 2s.
  let view=buildProgress(source,t0+50_000,{unreachable:true});
  expect(view.steps.map(entry=>entry.state)).toEqual(['done','done','done','done','done','done','active','pending']);
  expect(view.current?.name).toBe('start');expect(view.current?.seconds).toBe(2);expect(view.current?.estimated).toBe(true);
  expect(view.steps[3]!.estimated).toBe(true);expect(view.steps[2]!.estimated).toBe(false);
  view=buildProgress(source,t0+500_000,{unreachable:true});
  expect(view.current?.name).toBe('health');expect(view.remaining).toBe(1);
  // Without it the same data stays at "apply".
  expect(buildProgress(source,t0+50_000).current?.name).toBe('apply');
 });
 it('falls back to a stored start time when the decision time is stale',()=>{
  const source=proposal('running',[],{decidedAt:'2026-01-01T00:00:00.000Z'});
  expect(buildProgress(source,t0+10_000,{startedAt:t0}).elapsed).toBe(10);
 });
 it('uses the supplied estimates',()=>{
  const view=buildProgress(proposal('running',[step('recheck','ok',1)]),t0+1_000,{estimates:{backup:60}});
  expect(view.steps[1]!.estimate).toBe(60);expect(upgradePlan.length).toBe(view.steps.length);
 });
});

describe('overlay phase',()=>{
 const busy=proposal('running',[step('recheck','ok',1),step('backup','running',1)]);
 const done=proposal('succeeded',fullSteps());
 it('is idle without a running upgrade or a remembered one',()=>{
  expect(decidePhase({items:[done],unreachable:false,record:null,now:t0}).kind).toBe('idle');
  expect(decidePhase({items:undefined,unreachable:false,record:null,now:t0}).kind).toBe('idle');
  expect(decidePhase({items:undefined,unreachable:true,record:null,now:t0}).kind).toBe('idle');
 });
 it('shows progress for an upgrade started elsewhere (any busy item)',()=>{
  for(const state of ['approved','running'] as const)expect(decidePhase({items:[proposal(state,[]),done],unreachable:false,record:null,now:t0}).kind).toBe('running');
 });
 it('is restarting when Control is unreachable during a busy upgrade, or from the remembered record alone',()=>{
  expect(decidePhase({items:[busy],unreachable:true,record:null,now:t0}).kind).toBe('restarting');
  const record=recordFor(busy,[],t0);
  const phase=decidePhase({items:undefined,unreachable:true,record,now:t0+5000});
  expect(phase.kind).toBe('restarting');
  if(phase.kind==='restarting'){expect(phase.startedAt).toBe(t0);expect(phase.source.steps).toHaveLength(2);}
 });
 it('finishes with the remembered upgrade once Control reports an end state, and not for other ones',()=>{
  const record=recordFor(done,[],t0);
  expect(decidePhase({items:[done],unreachable:false,record,now:t0}).kind).toBe('finished');
  expect(decidePhase({items:[proposal('rolled_back',[])],unreachable:false,record,now:t0}).kind).toBe('idle');
  const stillBusy={...done,state:'running' as const};
  expect(decidePhase({items:[stillBusy],unreachable:false,record,now:t0}).kind).toBe('running');
 });
 it('describes the outcome and whether the page should reload',()=>{
  expect(outcomeOf({state:'succeeded',result:null}).reload).toBe(true);
  expect(outcomeOf({state:'reverted',result:null}).reload).toBe(true);
  for(const state of ['rolled_back','failed','uncertain'] as const)expect(outcomeOf({state,result:null}).reload).toBe(false);
  expect(outcomeOf({state:'uncertain',result:null}).tone).toBe('error');
 });
});

describe('session record',()=>{
 it('round-trips and expires',()=>{
  const record=recordFor(proposal('running',[step('recheck','ok',1)]),[],t0);
  expect(parseRecord(serializeRecord(record),t0+60_000)).toEqual(record);
  expect(parseRecord(serializeRecord(record),t0+31*60_000)).toBeNull();
 });
 it('rejects garbage',()=>{
  for(const raw of [null,'','not json','{}','{"upgradeId":1,"startedAt":2}',JSON.stringify({upgradeId:'a',startedAt:'x'})])expect(parseRecord(raw,t0)).toBeNull();
 });
 it('tells a dropped connection from a real error',()=>{
  expect(isUnreachableError(new TypeError('Failed to fetch'))).toBe(true);
  expect(isUnreachableError({status:503})).toBe(true);expect(isUnreachableError({status:502})).toBe(true);
  expect(isUnreachableError({status:403})).toBe(false);expect(isUnreachableError({status:500})).toBe(false);
  expect(isUnreachableError(new Error('x'))).toBe(false);expect(isUnreachableError(null)).toBe(false);
 });
});

// Upgrade 7a072782: approved 11:30:32, drain ok 11:31:33 ("작업 1개 저장됨"), then the runner's steps up to health 11:32:28.
describe('the drain step (work tidied up inside Control before the runner starts)',()=>{
 const drainNotes=(seconds:number)=>[step('drain','running',seconds,'실행 중인 작업 1개 정리 중…')];
 it('comes first while the proposal is still approved, and counts its time from the decision, not from its latest progress note',()=>{
  const source=proposal('approved',drainNotes(40));
  const view=buildProgress(source,t0+61_000);
  expect(view.steps.map(entry=>entry.name)).toEqual(['drain',...upgradePlan]);
  expect(view.current?.name).toBe('drain');expect(view.current?.seconds).toBe(61);expect(view.current?.detail).toBe('실행 중인 작업 1개 정리 중…');
  expect(view.steps.slice(1).every(entry=>entry.state==='pending')).toBe(true);
  expect(view.ended).toBe(false);expect(view.percent).toBeLessThan(100);
  expect(decidePhase({items:[source],unreachable:false,record:null,now:t0}).kind).toBe('running');
 });
 it('is done once Control wrote it ok, and the next step is current from then',()=>{
  const view=buildProgress(proposal('running',[step('drain','ok',61,'작업 1개 저장됨'),step('recheck','ok',62)]),t0+70_000);
  expect(view.steps[0]).toMatchObject({name:'drain',state:'done',seconds:61});
  expect(view.current?.name).toBe('backup');expect(view.current?.seconds).toBe(8);
 });
 it('never estimates the drain at 1 s, whatever history or an old stored record says',()=>{
  const quick=proposal('succeeded',[step('drain','ok',1,'정리할 작업 없음'),...fullSteps(1)]);
  expect(stepEstimates([quick,quick,quick]).drain).toBeGreaterThanOrEqual(30);
  expect(defaultStepSeconds.drain).toBeGreaterThanOrEqual(30);
  const view=buildProgress(proposal('approved',drainNotes(2)),t0+5_000,{estimates:{drain:1}});
  expect(view.current?.estimate).toBeGreaterThanOrEqual(30);
  expect(view.remaining).toBeGreaterThanOrEqual(25);
 });
 it('lists every step done with its real duration in the finished record',()=>{
  const steps=[step('drain','ok',61,'작업 1개 저장됨'),step('recheck','ok',62),step('backup','ok',100),step('stop','ok',105),step('apply','ok',106),step('verify','ok',110),step('build','ok',111),step('start','ok',116),step('health','ok',116)];
  const view=buildProgress(proposal('succeeded',steps),t0+999_000);
  expect(view.steps.map(entry=>entry.name+':'+entry.state)).toEqual(['drain:done','recheck:done','backup:done','stop:done','apply:done','verify:done','build:done','start:done','health:done']);
  expect(view.elapsed).toBe(116);expect(view.percent).toBe(100);
 });
 it('changes the news key with every progress note and state, and reports the last step as the last news',()=>{
  const first=proposal('approved',[step('drain','running',0,'실행 중인 작업 확인 중…')]);
  const second={...first,steps:[step('drain','running',0,'실행 중인 작업 1개 정리 중…')]};
  expect(newsKey(first)).not.toBe(newsKey(second));
  expect(newsKey({...second,state:'running'})).not.toBe(newsKey(second));
  expect(newsKey(second)).toBe(newsKey({...second}));
  expect(lastNews(second)).toEqual({at:t0,step:second.steps[0]});
  expect(lastNews(proposal('approved',[]))).toEqual({at:t0,step:null});
 });
});

describe('what the overlay does when Control answers but not readably',()=>{
 it('names the problem without calling it a restart',()=>{
  expect(describeProblem({status:429})).toContain('429');
  expect(describeProblem({status:401})).toContain('401');
  expect(describeProblem({name:'ZodError'})).toBe('알 수 없는 응답 형식');
  expect(describeProblem({status:500})).toBe('HTTP 500');
  for(const error of [{status:429},{status:401},{status:500},{name:'ZodError'}])expect(isUnreachableError(error)).toBe(false);
  expect(isUnreachableError({name:'TimeoutError'})).toBe(true);
 });
 it('reads the build of a page from its content-hashed entry script',()=>{
  const built='<!doctype html><html lang="ko"><head><title>Agent OS</title>  <script type="module" crossorigin src="/assets/index-BSWZpZwK.js"></script>\n  <link rel="stylesheet" crossorigin href="/assets/index-kDXzQD5w.css">\n</head><body><div id="root"></div></body></html>';
  expect(assetSignature(built)).toBe('/assets/index-BSWZpZwK.js');
  expect(assetSignature(built.replace('BSWZpZwK','Zq81aXc0'))).not.toBe(assetSignature(built));
  expect(assetSignature('<script src="https://agentos.example.com/assets/index-a1.js" crossorigin type="module"></script>')).toBe('/assets/index-a1.js');
  // A dev server (no hashed entry) or a page without scripts has no build id, so it is never taken as a new build.
  expect(assetSignature('<script type="module" src="/@vite/client"></script><script type="module" src="/src/main.tsx"></script>')).toBeNull();
  expect(assetSignature('<script src="/assets/legacy.js"></script>')).toBeNull();
  expect(assetSignature('')).toBeNull();
 });
});
