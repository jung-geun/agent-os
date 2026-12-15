import {test} from 'vitest';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {randomUUID} from 'node:crypto';
import {NotificationBell,NotificationCenterProvider,NotificationToasts} from '../../apps/web/src/notification-center.tsx';

function render(cache:QueryClient,enabled:boolean){
 return renderToStaticMarkup(createElement(QueryClientProvider,{client:cache},createElement(NotificationCenterProvider,{enabled,ownerId:randomUUID(),seedCursor:async()=>'0',openApp:()=>{},children:[createElement(NotificationBell,{key:'bell'}),createElement(NotificationToasts,{key:'toasts'})]})));
}

test('owner notification center lists both approval queues first, discloses exact bindings, redacts secrets and keeps the mode controls',()=>{
 const cache=new QueryClient({defaultOptions:{queries:{retry:false}}}),actor={kind:'main',id:randomUUID()},expires=new Date(Date.now()+60000).toISOString();
 try{
  cache.setQueryData(['host-approval-policy'],{mode:'automatic',revision:2});
  cache.setQueryData(['shell-host-approvals'],{items:[{id:randomUUID(),actor,method:'POST',path:'/api/system/memory',body:{action:'sync',confirmation:'SYNC_MAC_HOST'},state:'pending',expiresAt:expires,scopeEligible:true,executionKind:'owner-replay'},{id:randomUUID(),actor,method:'COMPUTER',path:'/computer/start',body:{action:'start',input:{id:randomUUID(),controllerEpoch:1}},state:'pending',expiresAt:expires,scopeEligible:true,executionKind:'computer-retry'}]});
  const hash='a'.repeat(64),resource=randomUUID();
  cache.setQueryData(['notification-host-approvals'],{items:[{id:randomUUID(),agent_id:randomUUID(),run_id:randomUUID(),tool_id:'browser_fill',resource_name:'Controlled browser',resource_id:resource,resource_revision:4,input:{target_id:'fixture',text:'do-not-render-private-input',password:'do-not-render-password',url:'https://example.invalid/path?token=do-not-render-url-secret'},input_hash:hash,state:'pending',expires_at:expires,risk:'실제 호스트 효과',scopeEligible:false},{id:randomUUID(),agent_id:randomUUID(),run_id:randomUUID(),tool_id:'browser_fill',resource_name:'Resolved',resource_id:randomUUID(),resource_revision:1,input:{},input_hash:hash,state:'approved',expires_at:expires,risk:'resolved',scopeEligible:false}]});
  cache.setQueryData(['shell-host-scopes'],{items:[]});cache.setQueryData(['notification-host-grants'],{items:[]});
  const html=render(cache,true);
  // Badge and accessible bell count only pending approvals (resolved bridge items are not pending).
  assert.ok(html.includes('알림 센터 · 대기 승인 3건 · 읽지 않은 알림 0건'));
  assert.ok(html.includes('popover="auto"'));
  for(const text of ['대기 중 승인 · 3건','호스트 작업 요청','컴퓨터 수명 주기','호스트 bridge','한 번 승인','거절','동일 sync 자동 승인 · 15분/10회','동일 컴퓨터 시작 자동 승인 · 15분/10회','인자·리소스·실행 확인 · 민감한 값 숨김','호스트·컴퓨터 작업 모드','모드 적용','값 표시','수동','보안','자동',hash,resource,'활성 자동 범위 · 즉시 회수','최근 알림','선택 지우기','모두 지우기'])assert.ok(html.includes(text),text);
  assert.equal(html.includes('Resolved'),false,'resolved bridge approvals are not listed as pending');
  // Pending approvals come before recent notifications and the policy section.
  assert.ok(html.indexOf('대기 중 승인')<html.indexOf('최근 알림')&&html.indexOf('최근 알림')<html.indexOf('호스트·컴퓨터 작업 모드'));
  for(const secret of ['do-not-render-private-input','do-not-render-password','do-not-render-url-secret'])assert.equal(html.includes(secret),false,secret);
  assert.ok(html.includes('aria-live="polite"'));assert.ok(html.includes('<summary>요청 내용 확인 · 민감한 값 숨김</summary>'));assert.ok(html.includes('외부 에이전트의 자체 실행 권한은 바꾸지 않습니다'));assert.ok(html.includes('승인 대기 중인 Pi 도구는 같은 run에서 검증 후 계속되며 끝난 run으로 승인을 넘기지 않습니다'));
 }finally{cache.clear();}
});

test('SSH retry approvals disclose alias, every argv element, target and host-key fingerprint with approve/deny only',()=>{
 const cache=new QueryClient({defaultOptions:{queries:{retry:false}}}),expires=new Date(Date.now()+60000).toISOString(),fingerprint='SHA256:'+'b'.repeat(43);
 try{
  cache.setQueryData(['host-approval-policy'],{mode:'automatic',revision:3});
  cache.setQueryData(['shell-host-approvals'],{items:[{id:randomUUID(),actor:{kind:'main',id:'main'},method:'SSH',path:'/ssh/exec',body:{alias:'build-box',argv:['systemctl','restart','web app'],timeoutMs:30000,maxOutput:65536,hostId:randomUUID(),revision:2,target:'deploy@10.0.0.5:22',fingerprint},state:'pending',expiresAt:expires,scopeEligible:false,executionKind:'ssh-retry'}]});
  cache.setQueryData(['notification-host-approvals'],{items:[]});cache.setQueryData(['shell-host-scopes'],{items:[]});cache.setQueryData(['notification-host-grants'],{items:[]});
  const html=render(cache,true);
  for(const text of ['SSH build-box','SSH 원격 명령','<code>build-box</code>','<code>systemctl</code>','<code>restart</code>','<code>web app</code>','<code>deploy@10.0.0.5:22</code>','<code>'+fingerprint+'</code>','명령 argv · 3개','자동 범위로 승인할 수 없습니다','한 번 승인','거절'])assert.ok(html.includes(text),text);
  assert.equal(html.includes('자동 승인 · 15분'),false,'SSH requests are never scope-approved, even in automatic mode');
 }finally{cache.clear();}
});

test('agent screens get no notification center, bell or toasts',()=>{
 const cache=new QueryClient({defaultOptions:{queries:{retry:false}}});
 try{
  cache.setQueryData(['shell-host-approvals'],{items:[{id:randomUUID(),actor:{kind:'main',id:'x'},method:'POST',path:'/api/system/memory',body:{},state:'pending',expiresAt:new Date(Date.now()+60000).toISOString(),scopeEligible:false,executionKind:'owner-replay'}]});
  assert.equal(render(cache,false),'');
 }finally{cache.clear();}
});
