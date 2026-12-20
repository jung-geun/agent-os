import {afterEach,describe,expect,it,vi} from 'vitest';
import {Attention,BackgroundJobs,asyncLimits} from '../../apps/control/src/native-async.ts';
import {interactiveRun,foregroundDefaults,foregroundPolicy,foregroundFiles,pureDelay} from '../../apps/control/src/native-foreground.ts';
import {agentLimitSettingRows} from '../../apps/control/src/native-limits.ts';

const result=(text:string)=>({content:[{type:'text' as const,text}],details:null});
function fixture(name='exec',budgetMs=10_000){
 const delivered=vi.fn(()=>true),attention=new Attention(),jobs=new BackgroundJobs({signal:new AbortController().signal,changed:()=>{},deliver:delivered,attention,foreground:{guard:true,budgetMs}});
 let finish!:()=>void;
 const execute=vi.fn(async()=>{await new Promise<void>(resolve=>{finish=resolve;});return result('fake output');});
 const tool=jobs.wrap({name,execute} as never);
 return {jobs,delivered,attention,execute,tool,finish:()=>finish()};
}
describe('interactive scheduling',()=>{
 afterEach(()=>vi.useRealTimers());
 it.each(['sleep 30','sleep 1; sleep 1','sleep 2s','timeout /t 5','timeout 5 sleep 30','while true; do sleep 1; done','until test -f ready; do sleep 0.2; done','while ! [ -e ready ]; do date; sleep 1; done','watch -n 2 ps','wait $!'])('blocks a delay-only foreground command: %s',cmd=>expect(pureDelay(cmd)).toBe(true));
 it.each(['sleep 1','echo "sleep 30"','cat wait','git show watch','timeout 30 make','sleep 30; make','while true; do make; sleep 2; done','while make; do sleep 3; done','echo watch; ls','watch ps; make','watch date -s tomorrow','wait && deploy'])('leaves other commands alone: %s',cmd=>expect(pureDelay(cmd)).toBe(false));
 it('distinguishes a user-facing main from workers',()=>{
  expect(interactiveRun('main',{kind:'owner'})).toBe(true);expect(interactiveRun('task',{kind:'owner'})).toBe(false);expect(interactiveRun('coding',null)).toBe(false);expect(interactiveRun('main',{kind:'automation',id:'fake-task'})).toBe(false);
 });
 it('settings default safely and independently disable the two rules',async()=>{
  const values=new Map<string,string>(),store={get:async(key:string)=>values.get(key),set:async(k:string,v:string)=>{values.set(k,v);}};
  expect(await foregroundPolicy(store)).toEqual(foregroundDefaults);
  const rows=agentLimitSettingRows(store),budget=rows.find(r=>r.key==='agent.foregroundBudgetSeconds')!,guard=rows.find(r=>r.key==='agent.blockingGuard')!;
  expect(()=>budget.parse(-1)).toThrow();expect(()=>budget.parse('')).toThrow();await budget.write(budget.parse('0'));await guard.write('off');
  expect(await foregroundPolicy(store)).toEqual({guard:false,budgetMs:0});values.set(foregroundFiles.budget,'bad');expect(await budget.read()).toBe(10);
 });
 it.each(['exec','browser'])('hands the same %s invocation to jobs at 10s and delivers once',async name=>{
  vi.useFakeTimers();const f=fixture(name);const call=f.tool.execute('id',{action:'wait'} as never);await vi.advanceTimersByTimeAsync(9999);expect(f.jobs.list()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);const out=await call;expect(out.content[0]).toMatchObject({text:expect.stringContaining(f.jobs.list()[0]!.id)});expect(f.execute).toHaveBeenCalledTimes(1);
  f.finish();await f.jobs.list()[0]!.done;expect(f.delivered).toHaveBeenCalledTimes(1);expect(f.jobs.list()[0]!.text).toBe('fake output');expect(vi.getTimerCount()).toBe(0);
 });
 it('returns a quick command normally and does not even start a guarded command',async()=>{
  vi.useFakeTimers();const f=fixture();expect((await f.tool.execute('blocked',{command:'sleep 30'} as never)).content[0]).toMatchObject({text:expect.stringContaining('automation_save')});expect(f.execute).not.toHaveBeenCalled();
  const call=f.tool.execute('quick',{command:'sleep 1'} as never);f.finish();expect(await call).toEqual(result('fake output'));expect(f.jobs.list()).toHaveLength(0);expect(vi.getTimerCount()).toBe(0);
 });
 it('caps jobs wait without consuming the future notification',async()=>{
  vi.useFakeTimers();const f=fixture();const {details}=await f.tool.execute('bg',{command:'sleep 30',background:true} as never);const wait=f.jobs.wait({id:(details as {job:string}).job,timeoutMs:60000});await vi.advanceTimersByTimeAsync(10000);expect(await wait).toContain('아직 진행 중');f.finish();await f.jobs.list()[0]!.done;expect(f.delivered).toHaveBeenCalledOnce();
 });
 it('with budget off only a steer hands off a long browser wait, within 1s',async()=>{
  vi.useFakeTimers();const f=fixture('browser',0);const call=f.tool.execute('browser',{action:'wait'} as never);await vi.advanceTimersByTimeAsync(60_000);expect(f.jobs.list()).toHaveLength(0);f.attention.fire();await vi.advanceTimersByTimeAsync(999);expect((await call).content[0]).toMatchObject({text:expect.stringContaining('사용자 메시지')});f.finish();await f.jobs.list()[0]!.done;
 });
 it('refuses before execution when no handoff slot is available',async()=>{
  const f=fixture();for(let i=0;i<asyncLimits.runningJobs;i++)await f.tool.execute('bg'+i,{background:true} as never);
  await expect(f.tool.execute('over',{} as never)).rejects.toThrow('Too many');expect(f.execute).toHaveBeenCalledTimes(asyncLimits.runningJobs);f.jobs.close();
 });
});
