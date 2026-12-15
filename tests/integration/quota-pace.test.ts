import {describe,expect,it} from 'vitest';
import {paceText,quotaPace} from '../../packages/contracts/src/quota-pace.ts';

const now=Date.UTC(2026,11,13,12,0);
const week=(usedPercent:number,daysLeft:number)=>({key:'sevenDay',usedPercent,resetsAt:Math.round(now/1000+daysLeft*86400),windowSeconds:604800});

describe('quota pace',()=>{
 it('day 4 of 7 with 23% used is slow (the owner\'s Claude screenshot): marker at what an even pace leaves',()=>{
  const pace=quotaPace(week(23,3.5),now)!;
  expect(pace.elapsedPercent).toBe(50);
  expect(pace.markerPercent).toBe(50);
  expect(pace.state).toBe('slow');
  expect(pace.dayOf).toEqual({day:4,days:7});
  expect(paceText(pace)).toContain('여유 · 초기화 때 약 54% 남음');
 });
 it('more used than time passed is fast, with the time it runs out at this pace',()=>{
  const pace=quotaPace(week(80,3.5),now)!;
  expect(pace.state).toBe('fast');
  expect(pace.projectedPercent).toBe(160);
  // 80% in 3.5 days → the last 20% in 0.875 days.
  expect(pace.runsOutAt).toBe(now+0.875*86400_000);
  expect(paceText(pace,'Asia/Seoul')).toContain('빠르게 쓰는 중 · 이대로면');
 });
 it('within ±5 points of the time passed is even; unknown, reset or just-started windows have no pace',()=>{
  expect(quotaPace(week(52,3.5),now)!.state).toBe('even');
  expect(quotaPace({...week(10,3),resetsAt:null},now)).toBeNull();
  expect(quotaPace(week(10,-1),now)).toBeNull();
  expect(quotaPace(week(0,6.99),now)).toBeNull();
  const fiveHour=quotaPace({key:'fiveHour',usedPercent:79,resetsAt:Math.round(now/1000+4*3600),windowSeconds:18000},now)!;
  expect(fiveHour.state).toBe('fast');
  expect(fiveHour.dayOf).toBeUndefined();
 });
});
