import {describe,expect,it} from 'vitest';
import {drainWindow,rankDrain,type DrainAccount} from '../../apps/control/src/account-drain-rank.ts';

const hour=3_600_000,now=Date.parse('2026-12-26T00:00:00Z');
const window=(usedPercent:number,hours:number,duration=5)=>({usedPercent,resetAt:now+hours*hour,durationMs:duration*hour});
const a=(id:string,overrides:Partial<DrainAccount>={})=>({id,blocked:false,recoverAt:null,paid:false,reserve:false,priority:1,...overrides});
const order=(...accounts:ReturnType<typeof a>[])=>rankDrain(accounts,now).map(row=>row.account.id);

describe('tarsus-drain ranking',()=>{
 it('uses the higher drain, not the higher remaining percentage',()=>{
  const rows=rankDrain([a('B',{primary:window(20,4)}),a('A',{primary:window(60,1)})],now);
  expect(rows.map(row=>row.account.id)).toEqual(['A','B']);
  expect(rows[0]?.why).toBe('5시간 한도 1시간 뒤 초기화, 40% 남음 · 먼저 씀');
 });
 it('guards a 5-hour window at exactly 85% before priority and drain',()=>{
  expect(order(a('hot',{primary:window(85,0.01),priority:10}),a('cool',{primary:window(84,4)}))).toEqual(['cool','hot']);
 });
 it('uses a full duration for unknown reset, caps long resets and floors at one minute',()=>{
  expect(drainWindow({durationMs:5*hour,usedPercent:20},now,5*hour).drain).toBeCloseTo(0.16);
  expect(drainWindow(window(20,10),now,5*hour).drain).toBeCloseTo(0.16);
  expect(drainWindow(window(20,0.001),now,5*hour).drain).toBeCloseTo(48);
 });
 it('assumes 50% used when unknown but prefers a measurement within a priority',()=>{
  expect(drainWindow(undefined,now,5*hour)).toMatchObject({used:0.5,measured:false,drain:0.1});
  expect(order(a('unknown'),a('measured',{primary:window(70,5)}))).toEqual(['measured','unknown']);
  expect(order(a('unknown',{priority:2}),a('measured',{primary:window(70,5)}))).toEqual(['unknown','measured']);
 });
 it('uses weekly drain, then lower weekly use, before the short window',()=>{
  const urgent=a('urgent',{primary:window(80,4),weekly:window(40,48,168)});
  const other=a('other',{primary:window(1,0.1),weekly:window(25,100,168)});
  expect(order(other,urgent)).toEqual(['urgent','other']);
  expect(order(a('more',{weekly:window(50,1,168)}),a('less',{weekly:window(0,2,168)}))).toEqual(['less','more']);
 });
 it('breaks tied short-window drain by lower usage and then stored order',()=>{
  expect(order(a('more',{primary:window(50,1)}),a('less',{primary:window(0,2)}),a('same',{primary:window(0,2)}))).toEqual(['less','same','more']);
 });
 it('orders blocked candidates only by recovery, unknown last',()=>{
  expect(order(a('unknown',{blocked:true}),a('late',{blocked:true,recoverAt:now+2*hour}),a('open'),a('soon',{blocked:true,recoverAt:now+hour,paid:true}))).toEqual(['open','soon','late','unknown']);
 });
 it('prefers a regular subscription, then reserve, then zero within the prepaid tier, before paid',()=>{
  expect(order(a('api',{paid:true,priority:10}),a('reserve',{reserve:true,priority:10}),a('zero',{priority:0}),a('regular'))).toEqual(['regular','reserve','zero','api']);
 });
 it('spends before the subscription ends even without a reset time',()=>{
  expect(order(a('later',{weekly:window(2,70,168)}),a('ending',{weekly:{durationMs:168*hour,usedPercent:60},endsAt:now+hour}))).toEqual(['ending','later']);
 });
});
