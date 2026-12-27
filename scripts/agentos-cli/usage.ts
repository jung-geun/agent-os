import type {DashboardUsage,UsageRow} from '@agent-os/contracts/native-dashboard';
import {redact} from './text.ts';

const n=(value:number)=>value.toLocaleString('ko-KR');
const ms=(value:number|null)=>value===null?'—':n(value)+' ms';
const line=(value:string)=>redact(value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,''));
const labels={providers:'프로바이더',models:'모델',tools:'도구'} as const;
export type UsageGroup=keyof typeof labels;
export function usageLines(data:DashboardUsage,group?:UsageGroup):string[]{
 const rows=(row:UsageRow,tools:boolean)=>[
  line(row.label)+` · ${tools?'호출':'요청'} ${n(row.requests)} · 성공 ${n(row.success)} · 실패 ${n(row.failure)}`,
  tools?`  권한 거절 ${n(row.refused)} · 평균 ${ms(row.averageMs)}`:`  입력 ${n(row.input)} · 캐시 읽기 ${n(row.cached)} · 출력 ${n(row.output)} · 전체 ${n(row.tokens)} 토큰`,
  ...tools?[]:[`  평균 ${ms(row.averageMs)} · p95 ${ms(row.p95Ms)}${row.cost===null?'':` · 비용 추정 $${row.cost.toLocaleString('en-US',{maximumFractionDigits:6})}`}`],
  ...row.reasons.length?['  사유: '+row.reasons.map(entry=>line(entry.reason)+' '+n(entry.count)).join(' · ')]:[],
 ];
 const groups:UsageGroup[]=group?[group]:['providers','models','tools'];
 return ['대시보드 사용량 · '+({'24h':'24시간','7d':'7일','30d':'30일'} as const)[data.period],
  ...data.backfilling?['이전 사용량 집계 중 · 일부 기록이 빠져 있습니다.']:[],
  ...groups.flatMap(key=>['',labels[key],...rows(key==='tools'?data.toolTotal:data.total,key==='tools'),...data[key].flatMap(row=>rows(row,key==='tools'))]),
  '비용은 가격이 있는 요청의 추정치이며, 구독 플랜의 청구액이 아닙니다.'];
}
