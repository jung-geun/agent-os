import {randomUUID} from 'node:crypto';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {expect,it} from 'vitest';
import type {UpgradeProposal,UpgradeStatus} from '@agent-os/contracts/upgrade';
import {NotificationBell,NotificationCenterProvider,NotificationToasts} from '../../apps/web/src/notification-center.tsx';
import {upgradeTitle} from '../../apps/web/src/agent-upgrade-status.ts';

const now=Date.now();
const item=(state:UpgradeProposal['state'],extra:Partial<UpgradeProposal>={}):UpgradeProposal=>({id:randomUUID(),proposer:'agent',summary:'채팅 입력창 개선\n\n자세한 설명',createdAt:new Date(now-60_000).toISOString(),expiresAt:new Date(now+3_600_000).toISOString(),decidedAt:null,
 files:[{path:'apps/web/src/a.ts',op:'modify',before_sha256:null,after_sha256:null,after_bytes:1,mode:420,lines_added:1,lines_removed:0}],totalBytes:1,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state,steps:[],result:null,...extra}) as UpgradeProposal;

it('lists pending AgentOS upgrades in the bell, counts them as pending approvals and shows releases that need a manual install',()=>{
 const cache=new QueryClient({defaultOptions:{queries:{retry:false}}});
 try{
  for(const key of ['shell-host-approvals','notification-host-approvals','shell-host-scopes','notification-host-grants'])cache.setQueryData([key],{items:[]});
  cache.setQueryData(['host-approval-policy'],{mode:'security',revision:1});
  const status:UpgradeStatus={busy:false,candidate:null,items:[
   item('pending'),
   item('manual',{proposer:'release',version:'v0.3.0',summary:'AgentOS v0.3.0 릴리스\n\n- deps',decidedAt:new Date(now).toISOString(),problems:[{path:'package.json',reason:'dependency or script changes need pnpm install'}],result:{message:'직접 설치하세요',backup:null}}),
   item('rejected',{summary:'거절된 제안'}),
  ]};
  cache.setQueryData(['upgrade'],status);
  const html=renderToStaticMarkup(createElement(QueryClientProvider,{client:cache},createElement(NotificationCenterProvider,{enabled:true,ownerId:randomUUID(),seedCursor:async()=>'0',openApp:()=>{},children:[createElement(NotificationBell,{key:'bell'}),createElement(NotificationToasts,{key:'toasts'})]})));
  expect(html).toContain('알림 센터 · 대기 승인 1건');
  expect(html).toContain('AgentOS 업그레이드 · 승인 대기 1건');
  expect(html).toContain('<h4 id="upgrade-approval-'+status.items[0]!.id+'">채팅 입력창 개선</h4>');
  expect(html).not.toContain('자세한 설명');
  expect(html).toContain('자세히');expect(html).toContain('업데이트 기록');
  expect(html).toContain('v0.3.0 · 직접 설치 필요');expect(html).toContain('package.json — dependency or script changes need pnpm install');
  expect(html).not.toContain('거절된 제안');
  // The section comes before host approvals and recent notifications.
  expect(html.indexOf('AgentOS 업그레이드 · 승인 대기')).toBeLessThan(html.indexOf('대기 중 승인 · 0건'));
  expect(html.indexOf('대기 중 승인 · 0건')).toBeLessThan(html.indexOf('최근 알림'));
 }finally{cache.clear();}
});

it('titles an upgrade by the first line of its summary',()=>{
 expect(upgradeTitle({summary:'## AgentOS v1.2.3 릴리스\n\n본문',version:'v1.2.3'})).toBe('AgentOS v1.2.3 릴리스');
 expect(upgradeTitle({summary:'\n\n첫 줄\n둘째 줄'})).toBe('첫 줄');
 expect(upgradeTitle({summary:'',version:'v2.0.0'})).toBe('AgentOS v2.0.0');
});
