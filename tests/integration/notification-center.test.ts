import {describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import {MEMORY_CAP,NOTIFICATION_CAP,TOAST_LIMIT,approvalArrivals,decodeMemory,dismissNotifications,invalidationKeys,isLive,notificationFromEvent,parseOwnerEvent,pruneSelection,pushToast,rememberIds,replayCursor,safePreview,tickToasts,toggleSelected,unreadCount,upsertNotification,type CenterNotification,type OwnerEvent} from '../../apps/web/src/notification-center.ts';

const note=(id:string,at:string,title='알림'):CenterNotification=>({id,source:'테스트',title,body:'본문',tone:'info',at});
const event=(type:string,payload:unknown,extra:Partial<OwnerEvent>={}):OwnerEvent=>({seq:'10',type,payload,runId:null,at:'2026-11-07T00:00:00.000Z',...extra});

describe('notification store',()=>{
 it('deduplicates by id, keeps newest first and caps the list',()=>{
  let items=upsertNotification([],note('run:a','2026-11-07T00:00:00Z'));
  items=upsertNotification(items,note('run:b','2026-11-07T00:01:00Z'));
  const same=upsertNotification(items,note('run:b','2026-11-07T00:01:00Z'));
  expect(same).toBe(items);
  items=upsertNotification(items,note('run:a','2026-11-07T00:02:00Z','갱신'));
  expect(items.map(item=>item.id)).toEqual(['run:a','run:b']);expect(items[0]!.title).toBe('갱신');
  for(let index=0;index<NOTIFICATION_CAP+20;index++)items=upsertNotification(items,note('run:'+index,new Date(Date.UTC(2026,10,8,0,0,index)).toISOString()));
  expect(items).toHaveLength(NOTIFICATION_CAP);expect(items[0]!.id).toBe('run:'+(NOTIFICATION_CAP+19));
 });
 it('counts unread, marks read, dismisses selected ids and remembers them with a bound',()=>{
  const items=[note('run:a','2026-11-07T00:00:00Z'),note('run:b','2026-11-07T00:01:00Z'),note('run:c','2026-11-07T00:02:00Z')];
  expect(unreadCount(items,[])).toBe(3);
  const read=rememberIds([],['run:a']);expect(unreadCount(items,read)).toBe(2);
  const result=dismissNotifications(items,{read,dismissed:[]},['run:a','run:b']);
  expect(result.items.map(item=>item.id)).toEqual(['run:c']);expect(result.memory).toEqual({read:[],dismissed:['run:a','run:b']});
  const many=rememberIds([],Array.from({length:MEMORY_CAP+50},(_,index)=>'run:'+index));
  expect(many).toHaveLength(MEMORY_CAP);expect(many.at(-1)).toBe('run:'+(MEMORY_CAP+49));
 });
 it('selects, toggles and prunes selection to existing notifications',()=>{
  let selection=toggleSelected(new Set(),'run:a');selection=toggleSelected(selection,'run:b');selection=toggleSelected(selection,'run:a');
  expect([...selection]).toEqual(['run:b']);
  expect([...pruneSelection(new Set(['run:b','run:gone']),[note('run:b','2026-11-07T00:00:00Z')])]).toEqual(['run:b']);
  const kept=new Set(['run:b']);expect(pruneSelection(kept,[note('run:b','2026-11-07T00:00:00Z')])).toBe(kept);
 });
 it('decodes persisted memory defensively and drops malformed or oversized input',()=>{
  expect(decodeMemory(JSON.stringify({read:['run:a',42,'bad id with spaces','x'.repeat(300)],dismissed:['host:b']}))).toEqual({read:['run:a'],dismissed:['host:b']});
  expect(decodeMemory('not json')).toEqual({read:[],dismissed:[]});expect(decodeMemory('x'.repeat(70000))).toEqual({read:[],dismissed:[]});expect(decodeMemory(null)).toEqual({read:[],dismissed:[]});
 });
 it('stacks at most three toasts, evicts the oldest timed toast before pending approvals and expires timed toasts',()=>{
  let toasts=pushToast([],'approval:shell:1',null);
  for(const id of ['run:a','run:b','run:c'])toasts=pushToast(toasts,id,6000);
  expect(toasts.map(toast=>toast.id)).toEqual(['approval:shell:1','run:b','run:c']);expect(toasts).toHaveLength(TOAST_LIMIT);
  let persistent=pushToast(pushToast(pushToast([],'approval:shell:1',null),'approval:shell:2',null),'approval:shell:3',null);
  persistent=pushToast(persistent,'run:d',6000);
  expect(persistent.map(toast=>toast.id)).toEqual(['approval:shell:1','approval:shell:2','approval:shell:3']);
  expect(pushToast(persistent,'approval:shell:4',null).map(toast=>toast.id)).toEqual(['approval:shell:2','approval:shell:3','approval:shell:4']);
  toasts=pushToast(pushToast([],'approval:shell:1',null),'run:a',6000);
  toasts=tickToasts(toasts,5500);expect(toasts.map(toast=>toast.id)).toEqual(['approval:shell:1','run:a']);
  toasts=tickToasts(toasts,600);expect(toasts).toEqual([{id:'approval:shell:1',remaining:null}]);
  expect(tickToasts(toasts,1e9)).toBe(toasts);
 });
});

describe('no history replay as popups',()=>{
 it('starts at the snapshot seed without a stored cursor and replays only a bounded window otherwise',()=>{
  expect(replayCursor(null,'5000')).toBe('5000');
  expect(replayCursor('4990','5000')).toBe('4990');
  expect(replayCursor('10','5000',2000n)).toBe('3000');
  expect(replayCursor('9000','5000')).toBe('5000');
  expect(replayCursor('garbage','5000')).toBe('5000');
  expect(isLive('5000','5000')).toBe(false);expect(isLive('5001','5000')).toBe(true);
 });
 it('treats the first approval poll as history and only later ids as arrivals',()=>{
  const first=approvalArrivals(null,['a','b']);expect(first.added).toEqual([]);
  const second=approvalArrivals(first.known,['b','c']);expect(second.added).toEqual(['c']);
  expect(approvalArrivals(second.known,['b','c']).added).toEqual([]);
 });
});

describe('payload hygiene',()=>{
 it('never renders run results, errors, host output or tokens',()=>{
  const runId=randomUUID(),secret='do-not-render-secret';
  const run=notificationFromEvent(event('run.state',{state:'failed',result:{output:secret},error:{message:secret,token:secret}},{runId}));
  expect(run).toMatchObject({id:'run:'+runId,title:'작업 실패',tone:'error',target:{app:'tasks',path:'/tasks/'+runId}});
  expect(JSON.stringify(run)).not.toContain(secret);
  const host=notificationFromEvent(event('host.result',{operation_id:randomUUID(),state:'succeeded',result:secret,error:null,uncertain_effects:true}));
  expect(host?.title).toBe('호스트 작업 효과 미확인');expect(JSON.stringify(host)).not.toContain(secret);
  expect(notificationFromEvent(event('host.result',{operation_id:randomUUID(),state:'succeeded',result:secret,uncertain_effects:false}))).toBeNull();
  const shell=notificationFromEvent(event('shell.command_settled',{id:randomUUID(),actor:{kind:'main',id:'main'},state:'rejected',reason:secret,targetId:randomUUID()}));
  expect(shell?.title).toContain('거절됨');expect(JSON.stringify(shell)).not.toContain(secret);
 });
 it('ignores non-terminal runs, applied commands, external actors and approval requests that the poll owns',()=>{
  expect(notificationFromEvent(event('run.state',{state:'running'},{runId:randomUUID()}))).toBeNull();
  expect(notificationFromEvent(event('shell.command_settled',{id:randomUUID(),actor:{kind:'main',id:'main'},state:'applied'}))).toBeNull();
  expect(notificationFromEvent(event('shell.command_settled',{id:randomUUID(),actor:{kind:'main',id:'external:abc'},state:'rejected'}))).toBeNull();
  expect(notificationFromEvent(event('agent.host_approval_requested',{id:randomUUID(),actor:{kind:'main',id:'m'},method:'POST',path:'/x'}))).toBeNull();
  expect(invalidationKeys({type:'agent.host_approval_requested'})).toContain('shell-host-approvals');
  expect(invalidationKeys({type:'host.policy_changed'})).toContain('host-approval-policy');
  expect(invalidationKeys({type:'message.delta'})).toEqual([]);
 });
 it('labels computer approval use honestly without exposing actor ids',()=>{
  const actorId='private-actor-id';
  const consumed=notificationFromEvent(event('computer.approval_consumed',{id:randomUUID(),actor:{kind:'subagent',id:actorId},action:'start'}));
  expect(consumed).toMatchObject({title:'컴퓨터 승인 사용됨',body:'서브 에이전트 · 컴퓨터 시작'});expect(consumed?.note).toContain('실행 성공을 뜻하지 않습니다');
  expect(JSON.stringify(consumed)).not.toContain(actorId);
 });
 it('reports SSH results without output and agent connection proposals with sanitized proposed text',()=>{
  const approvalId=randomUUID(),secret='do-not-render-ssh-output';
  const failed=notificationFromEvent(event('ssh.exec_result',{approvalId,outcome:'failed',exitCode:3,stdout:secret,stderr:secret}));
  expect(failed).toMatchObject({id:'ssh:'+approvalId,title:'SSH 명령 실패',tone:'error',target:{app:'external-agents'}});expect(failed?.body).toContain('종료 코드 3');
  expect(JSON.stringify(failed)).not.toContain(secret);
  expect(notificationFromEvent(event('ssh.exec_result',{approvalId,outcome:'uncertain'}))?.note).toContain('확인되지 않았습니다');
  expect(invalidationKeys({type:'ssh.approval_requested'})).toContain('shell-host-approvals');
  const id=randomUUID();
  const proposed=notificationFromEvent(event('remote.connection_proposed',{id,actor:{kind:'main',id:'private-actor'},kind:'registered',type:'openclaw',endpoint:'https://remote.example:443',name:'evil\u202Ename\u0007'+'x'.repeat(200),fingerprint:'c'.repeat(64)}));
  expect(proposed).toMatchObject({id:'proposal:'+id,target:{app:'external-agents'}});
  expect(proposed?.body).not.toMatch(/[\u202e\u0007]/);expect(proposed!.body.length).toBeLessThan(200);expect(JSON.stringify(proposed)).not.toContain('private-actor');
  expect(notificationFromEvent(event('remote.connection_proposal_resolved',{id,state:'approved'}))).toMatchObject({id:'proposal:'+id,title:'원격 연결 제안 승인됨',tone:'success'});
  expect(notificationFromEvent(event('remote.connection_proposal_resolved',{id,state:'failed',code:'external_unavailable'}))).toMatchObject({title:'원격 연결 제안 승인 실패',tone:'error'});
  expect(notificationFromEvent(event('remote.connection_proposal_resolved',{id,state:'invalidated'}))).toMatchObject({tone:'warning'});
  expect(notificationFromEvent(event('remote.connection_proposal_resolved',{id,state:'unknown-state'}))?.tone).not.toBe('success');
 });
 it('parses stream rows defensively',()=>{
  expect(parseOwnerEvent('{"type":"run.state","payload":{},"run_id":null,"created_at":"2026-11-07T01:02:03Z"}','42')).toEqual({seq:'42',type:'run.state',payload:{},runId:null,at:'2026-11-07T01:02:03.000Z'});
  expect(parseOwnerEvent('{"type":"run.state","payload":{}}','not-a-seq')).toBeNull();
  expect(parseOwnerEvent('not json','1')).toBeNull();
  expect(parseOwnerEvent('{"payload":{}}','1')).toBeNull();
 });
 it('redacts approval previews',()=>{
  expect(safePreview({password:'p',nested:{token:'t',text:'free text'},url:'https://user:pw@example.invalid/a?token=x#f',plain:'ok'})).toEqual({password:'[민감한 값 숨김]',nested:{token:'[민감한 값 숨김]',text:'[민감한 값 숨김]'},url:'https://example.invalid/a [인증·query·fragment 숨김]',plain:'ok'});
 });
});
