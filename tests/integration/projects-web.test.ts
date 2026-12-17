import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {describe,expect,it} from 'vitest';
import {ProjectDetails,ProjectsPage,projectsKey} from '../../apps/web/src/projects.tsx';
import {ago,checkLabel,costLabel,intervalLabel,outcomeLabel,runLabel,stateLabel,statusLine,tokensLabel,untilLabel,usd} from '../../apps/web/src/projects-model.ts';
import {application,applicationForPath} from '../../apps/web/src/web-desktop-apps.ts';
import {DEFAULT_SHARED_PATHS,SharedDesktopApp} from '@agent-os/contracts/shared-desktop';
import {projectDetail,projectList} from './projects-ui-fixtures.ts';

// The 프로젝트 app (projects.tsx) rendered with a busy list: every card, its state, latest activity, cost and the button that opens its conversation.
function markup(){
 const client=new QueryClient();
 client.setQueryData(['me'],{id:'owner'});
 client.setQueryData(projectsKey,projectList);
 // Text pieces React joins with comment markers are read as the owner sees them.
 return renderToStaticMarkup(createElement(MemoryRouter,{initialEntries:['/projects']},createElement(QueryClientProvider,{client},createElement(ProjectsPage)))).replaceAll('<!-- -->','');
}

describe('프로젝트 app',()=>{
 it('lists the projects with state, latest activity, cost (shown only) and a button that opens each conversation',()=>{
  const html=markup();
  for(const item of projectList.items)expect(html).toContain(item.slug);
  expect(html).toContain('결제 모듈 개편');
  expect(html).toContain('활성');expect(html).toContain('일시정지');expect(html).toContain('보관된 프로젝트 1개');
  expect(html).toContain('오늘 $4.27 · 이번 달 $182 · 누계 $182');
  expect(html).toContain('작업자 3/8');
  expect(html).toContain('환불 API 이전 완료');
  expect(html.match(/>대화 열기</g)?.length).toBe(projectList.items.length);
  expect(html).toContain('오케스트레이터 heavy 등급');
  // Steps O3/O4: the API-key part of the cost, the periodic check, the button to the detail, the global settings line.
  expect(html).toContain('오늘 $4.27 · 이번 달 $182 · 누계 $182 · API 키 실청구 이번 달 $11.05');
  expect(html).toContain('정기 점검');expect(html).toContain('6시간마다 (기본)');
  expect(html).toContain('꺼짐 (이 프로젝트)');expect(html).toContain('일시정지라 점검하지 않음');
  expect(html.match(/>비용·점검</g)?.length).toBe(projectList.items.length);
  expect(html).toContain('정기 점검 6시간마다 · 하루 $20.00 넘으면 알림');
 });
 it('shows one project\'s cost by window, model and conversation and its check interval (steps O3/O4)',()=>{
  const client=new QueryClient(),item=projectList.items[0]!;
  client.setQueryData([...projectsKey,item.id],projectDetail);
  const html=renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(ProjectDetails,{id:'d',item,onNotice:()=>{},onError:()=>{}}))).replaceAll('<!-- -->','');
  for(const text of ['기간별 비용','모델별 비용','대화별 비용','claude-opus-4-5','gpt-5-mini','오케스트레이터','영수증 PDF 생성기','삭제된 작업자','API 키 (실청구)','$11.05','12.4M','이 프로젝트의 주기','기본값 따르기','건너뜀 (실행·작업자 진행 중)'])expect(html).toContain(text);
 });
 it('formats cost and checks (steps O3/O4)',()=>{
  const now=Date.parse('2026-12-09T09:30:00.000Z');
  expect(intervalLabel(360)).toBe('6시간');expect(intervalLabel(1440)).toBe('1일');expect(intervalLabel(90)).toBe('90분');
  expect(tokensLabel(950)).toBe('950');expect(tokensLabel(12_400)).toBe('12K');expect(tokensLabel(3_400_000)).toBe('3.4M');
  expect(outcomeLabel('skipped-idle')).toBe('건너뜀 (지난 점검 뒤 변화 없음)');expect(outcomeLabel(null)).toBe('');
  expect(untilLabel(new Date(now+3*3600_000).toISOString(),now)).toBe('3시간 뒤');
  expect(checkLabel({state:'active',check:{minutes:720,effectiveMinutes:720,lastAt:null,lastOutcome:null,nextAt:new Date(now+30*60_000).toISOString()}},now)).toBe('12시간마다 · 다음 30분 뒤');
  expect(checkLabel({state:'active',check:null},now)).toBe('알 수 없음');
  expect(costLabel(projectList.items[1]!.cost)).toBe('오늘 $0 · 이번 달 $3.10 · 누계 $12.75');
 });
 it('formats states, runs, cost and time',()=>{
  expect(stateLabel({state:'paused',pausedReason:'error'})).toBe('일시정지 (오류)');
  expect(runLabel('running')).toBe('작업 중');expect(runLabel(null)).toBe('아직 실행 없음');
  expect(usd(0)).toBe('$0');expect(usd(0.004)).toBe('<$0.01');expect(usd(1234.5)).toBe('$1,235');
  const now=Date.parse('2026-12-09T09:30:00.000Z');
  expect(ago(new Date(now-5*60_000).toISOString(),now)).toBe('5분 전');expect(ago(null,now)).toBe('활동 없음');
  expect(statusLine('## 현재 상태\n본문')).toBe('본문');expect(statusLine('## 제목만')).toBe('제목만');expect(statusLine('')).toBe('');
 });
 it('is a launcher app of the desktop and the shared desktop',()=>{
  expect(application('projects')).toMatchObject({path:'/projects',launcher:true,group:'작업'});
  expect(applicationForPath('/projects')).toBe('projects');
  expect(SharedDesktopApp.options).toContain('projects');
  expect(DEFAULT_SHARED_PATHS.projects).toBe('/projects');
 });
});
