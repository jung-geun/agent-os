import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {describe,expect,it} from 'vitest';
import {ProjectsPage,projectsKey} from '../../apps/web/src/projects.tsx';
import {ago,runLabel,stateLabel,statusLine,usd} from '../../apps/web/src/projects-model.ts';
import {application,applicationForPath} from '../../apps/web/src/web-desktop-apps.ts';
import {DEFAULT_SHARED_PATHS,SharedDesktopApp} from '@agent-os/contracts/shared-desktop';
import {projectList} from './projects-ui-fixtures.ts';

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
