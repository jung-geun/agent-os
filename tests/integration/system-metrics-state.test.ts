import {afterEach,describe,expect,it,vi} from 'vitest';
import {metricSampleFresh,metricUptime,memoryPressureLabel} from '../../apps/web/src/system-metrics-state.ts';

afterEach(()=>vi.restoreAllMocks());
describe('cross-device metric freshness',()=>{
 it('keeps a recent server sample fresh when the browser wall clock trails by an hour',()=>{
  const server=1793588800000;vi.spyOn(Date,'now').mockReturnValue(server-3600000);
  expect(metricSampleFresh(server-5000,server,100,200)).toBe(true);
  expect(metricSampleFresh(server-5000,server,100,10100)).toBe(true);
  expect(metricSampleFresh(server-5000,server,100,10101)).toBe(false);
 });
 it('does not revive an old cached sample when a new response is received',()=>{
  expect(metricSampleFresh(10000,26000,500,500)).toBe(false);
  expect(metricSampleFresh(10000,24000,500,1501)).toBe(false);
 });
 it('rejects inconsistent server timestamps or monotonic time regressions',()=>{
  expect(metricSampleFresh(10001,10000,500,500)).toBe(false);
  expect(metricSampleFresh(10000,10000,500,499)).toBe(false);
 });
 it('formats host uptime without confusing it with Control process uptime',()=>{
  expect(metricUptime(59)).toBe('0분');
  expect(metricUptime(3661)).toBe('1시간 1분');
  expect(metricUptime(90061)).toBe('1일 1시간 1분');
 });
 it('labels actual kernel pressure with color and text, never shows stale pressure as healthy',()=>{
  expect(memoryPressureLabel('normal',true)).toBe('정상 · 녹색');
  expect(memoryPressureLabel('warning',true)).toBe('경고 · 노란색');
  expect(memoryPressureLabel('critical',true)).toBe('위험 · 빨간색');
  expect(memoryPressureLabel(null,true)).toBe('측정 불가');
  expect(memoryPressureLabel('normal',false)).toBe('확인 불가 · 최신 표본 필요');
 });
});
