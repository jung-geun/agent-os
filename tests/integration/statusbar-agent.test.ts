import {afterEach,describe,expect,it} from 'vitest';
import {createElement} from 'react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {renderToStaticMarkup} from 'react-dom/server';
import {agentSummaries,formatCost,formatTokens,longestRunning,shortModel,type AgentBarView} from '../../apps/web/src/statusbar-agent-state.ts';
import {AgentPanel} from '../../apps/web/src/statusbar-agent-panels.tsx';
import {agentItemIds,isAgentItem,menubarGroupOf,menubarItemIds,type AgentItemId} from '../../apps/web/src/menubar-state.ts';
import {pendingChatSession,requestChatSession,subscribeChatSessionRequests} from '../../apps/web/src/agent-chat-open.ts';
import {statusbarFixture} from './statusbar-fixtures.ts';

const now=Date.parse('2026-12-09T09:30:00.000Z');
const view=(extra:Partial<AgentBarView>={}):AgentBarView=>({data:statusbarFixture(now),error:null,authorized:true,fetching:false,...extra});
const text=(html:string)=>html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
const panel=(item:AgentItemId,bar:AgentBarView,opened:string[]=[],apps:string[]=[])=>renderToStaticMarkup(createElement(QueryClientProvider,{client:new QueryClient()},createElement(AgentPanel,{item,titleId:'t',view:bar,now,actions:{monitor:()=>{},app:(id:string)=>{apps.push(id);},chat:(id:string)=>{opened.push(id);}}})));

describe('agent items of the menu bar',()=>{
 it('formats tokens, cost and model names compactly',()=>{
  expect([formatTokens(0),formatTokens(950),formatTokens(12_345),formatTokens(2_380_000),formatTokens(96_200_000),formatTokens(null)]).toEqual(['0','950','12K','2.4M','96M','—']);
  expect([formatCost(0),formatCost(0.004),formatCost(4.519),formatCost(182.6)]).toEqual(['$0','<$0.01','$4.52','$183']);
  expect([shortModel('claude-sonnet-4-5-20250929'),shortModel('openai-codex/gpt-5.1'),shortModel(null)]).toEqual(['claude-sonnet-4-5','gpt-5.1',null]);
 });
 it('keeps the agent items in their own group beside the system items',()=>{
  expect(agentItemIds).toEqual(['agent','quota','tokens']);
  for(const id of agentItemIds){expect(isAgentItem(id)).toBe(true);expect(menubarGroupOf(id)).toBe(agentItemIds);}
  for(const id of menubarItemIds){expect(isAgentItem(id)).toBe(false);expect(menubarGroupOf(id)).toBe(menubarItemIds);}
 });
 it('summarises work, the tightest quota and tokens with honest names',()=>{
  const [agent,quota,tokens]=agentSummaries(view(),now);
  expect(longestRunning(view().data,now)).toBe(47*60_000);
  expect(agent).toMatchObject({id:'agent',label:'에이전트 · 47분',value:'2개 · 하위 3',state:'ok'});
  expect(agent!.accessibleName).toBe('에이전트 · 실행 중인 대화 2개, 하위 에이전트 3개, 가장 오래 47분, 오늘 실행 17회 · 활동 3:12');
  // Claude work account: 18% of the 5-hour window left (amber); the tightest 7-day window is 42% on the same account.
  expect(quota).toMatchObject({id:'quota',value:'5h 18%',secondary:'7d 42%',tone:'warn',state:'ok'});
  expect(quota!.accessibleName).toContain('5시간 18% 남음, 7일 42% 남음');
  expect(quota!.accessibleName).toContain('2h 10m 뒤 초기화');
  expect(tokens).toMatchObject({id:'tokens',value:'1h 2.4M',secondary:'오늘 18M'});
 });
 it('marks a spent quota red, an idle agent as waiting and an empty install as no subscription',()=>{
  const [, tight]=agentSummaries(view({data:statusbarFixture(now,'tight')}),now);
  expect(tight).toMatchObject({value:'5h 1%',tone:'bad',state:'attention'});
  const [background]=agentSummaries(view({data:{...statusbarFixture(now,'idle'),background:2}}),now);
  expect(background!.value).toBe('백그라운드 2');expect(background!.accessibleName).toContain('백그라운드 작업 중인 대화 2개');
  const [idle]=agentSummaries(view({data:statusbarFixture(now,'idle')}),now);
  expect(idle).toMatchObject({label:'에이전트',value:'대기'});
  const empty=statusbarFixture(now);empty.quota={...empty.quota,tone:'none',fiveHour:null,sevenDay:null,tightest:null,accounts:0,usages:{checkedAt:empty.generatedAt,providers:[]}};
  expect(agentSummaries(view({data:empty}),now)[1]).toMatchObject({value:'없음',state:'unavailable'});
 });
 it('says "확인 중" before the first answer and marks a failed refresh as stale, never as zero',()=>{
  for(const item of agentSummaries(view({data:undefined}),now)){expect(item.value).toBe('—');expect(item.state).toBe('unavailable');expect(item.accessibleName).toContain('확인 중');}
  for(const item of agentSummaries(view({data:undefined,error:Error('x'),authorized:false}),now))expect(item.accessibleName).toContain('인증 만료');
  for(const item of agentSummaries(view({error:Error('down')}),now))expect(item.state).toBe('stale');
 });
});

describe('agent popovers',()=>{
 it('lists working conversations and sub-agents with channel, model and elapsed time',()=>{
  const html=text(panel('agent',view()));
  for(const value of ['에이전트','오늘 실행 17회 · 활동 시간 3:12','2026.12 릴리스 준비와 마이그레이션 롤백 경로 검토','웹','claude-opus-4-1','대기 메시지 1','47분','Discord','gpt-5.1-codex','6분',
   '통합 테스트 로그를 읽고 느린 테스트 5개 찾기','티어 standard','claude-sonnet-4-5','21분','코딩','티어 heavy','대기 1분','에이전트 채팅 열기','1분마다 갱신'])expect(html).toContain(value);
  expect(text(panel('agent',view({data:statusbarFixture(now,'idle')})))).toContain('실행 중인 대화가 없습니다.');
 });
 it('shows every provider and account window with what is left, the reset and the next account',()=>{
  const html=text(panel('quota',view()));
  for(const value of ['구독 한도','가장 빠듯한 곳 · Claude 5h','Claude','owner@example.invalid','Max 20x','7d Opus','88%','team@example.invalid','다음 실행','ChatGPT · Codex','ChatGPT Pro','91%','Gemini','아직 한도를 읽지 않았습니다.','2h 10m 뒤 초기화','AI 프로바이더 열기'])expect(html).toContain(value);
  expect(panel('quota',view())).toContain('role="meter"');
 });
 it('shows tokens for the hour, today and 7 days with the split, cost and a 24-hour sparkline',()=>{
  const html=text(panel('tokens',view()));
  for(const value of ['토큰 사용량','1시간','오늘','7일','입력','출력','캐시 읽기','캐시 쓰기','API 환산','$34.96','최근 24시간 · 시간별','가격을 모르는 요청 2건','자세히 → 사용량 통계 앱'])expect(html).toContain(value);
  expect(panel('tokens',view()).match(/<figure class="statusbar-spark">.*?<\/figure>/)?.[0].match(/<rect /g)?.length).toBe(24);
 });
 it('explains a missing answer instead of rendering empty numbers',()=>{
  expect(text(panel('tokens',view({data:undefined})))).toContain('불러오는 중');
  expect(text(panel('quota',view({data:undefined,error:Error('서버 오류')})))).toContain('서버 오류');
 });
});

describe('agent chat open request',()=>{
 const original=Reflect.get(globalThis,'window');
 afterEach(()=>{if(original===undefined)Reflect.deleteProperty(globalThis,'window');else Reflect.set(globalThis,'window',original);});
 it('opens the conversation in a chat that mounts later and switches an open one',()=>{
  Reflect.set(globalThis,'window',new EventTarget());
  requestChatSession('s1');expect(pendingChatSession()).toBe('s1');
  const seen:string[]=[],stop=subscribeChatSessionRequests(id=>seen.push(id));
  expect(seen).toEqual(['s1']);expect(pendingChatSession()).toBeNull();
  requestChatSession('s2');expect(seen).toEqual(['s1','s2']);
  stop();requestChatSession('s3');expect(seen).toEqual(['s1','s2']);
  subscribeChatSessionRequests(()=>{})();
 });
});
