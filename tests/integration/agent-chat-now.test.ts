import {describe,expect,it} from 'vitest';
import type {NativeActivityItem} from '@agent-os/contracts/session-activity';
import type {AutomationView} from '@agent-os/contracts/automation';
import {nowCounts,nowOrder,nowText,outputPeek,withLiveOutput} from '../../apps/web/src/agent-chat-now-model.ts';
import {briefOrder,countsText,inProject,nextText,projectOptions,typeCounts} from '../../apps/web/src/automation-brief-model.ts';
import type {JobView} from '../../apps/web/src/task-console-model.ts';
import {taskNote} from '../../scripts/agentos-cli/tui-tasks.ts';
import {ids,items} from './automation-ui-fixtures.ts';

const item=(over:Partial<NativeActivityItem>):NativeActivityItem=>({kind:'job',id:'job:r:j',label:'pnpm test',state:'running',startedAt:null,waitsFor:null,step:null,output:null,runId:'r',jobId:'j',sessionId:null,host:null,stoppable:true,until:null,attach:null,...over});

describe('진행 상황: what runs and waits',()=>{
 it('counts cards apart and puts what waits first',()=>{
  const list=[item({id:'a'}),item({id:'b',state:'waiting'}),item({id:'c',kind:'card',state:'waiting'}),item({id:'d'})];
  expect(nowCounts(list)).toEqual({running:2,waiting:1,cards:1});
  expect(nowText(nowCounts(list))).toBe('실행 중 2 · 대기 1 · 답할 카드 1');
  expect(nowText(nowCounts([]))).toBe('');
  expect(nowOrder(list).map(({id})=>id)).toEqual(['c','b','a','d']);
 });
 it('gives a running command its output so far, and leaves an ended one its own',()=>{
  const job=(jobId:string,state:JobView['state'],summary?:string):JobView=>({jobId,tool:'exec',label:'x',state,startedAt:'2027-01-01T00:00:00Z',runId:'r',...summary?{summary}:{}});
  const live=[item({jobId:'j1',output:'50%'}),item({jobId:'j2',output:'오래된 출력'})];
  expect(withLiveOutput([job('j1','running'),job('j2','succeeded','끝')],live).map(({summary})=>summary)).toEqual(['50%','끝']);
  expect(outputPeek('1\n2\n3\n4')).toBe('2\n3\n4');
 });
 it('the TUI says what a job waits for, else its last line; nothing for an ended one',()=>{
  const task={id:'job:r:j',kind:'job' as const,state:'running' as const,title:'x',sessionId:'s',sessionTitle:'대화',childSessionId:null,runId:null,model:null,startedAt:null,finishedAt:null,detail:null};
  expect(taskNote({...task,waitsFor:'자리를 기다립니다',output:'a\nb'})).toBe('대기: 자리를 기다립니다');
  expect(taskNote({...task,output:'a\nb\n'})).toBe('b');
  expect(taskNote(task)).toBe('');
  expect(taskNote({...task,state:'succeeded',output:'a'})).toBe('');
 });
});

describe('automations in short',()=>{
 it('counts every type, so an empty tab can say where the others are',()=>{
  expect(typeCounts(items)).toEqual({event:3,cron:2,webhook:1,email:0});
  expect(countsText(typeCounts(items),'email')).toBe('훅 3 · 크론 2 · 웹훅 1');
  expect(countsText(typeCounts([]))).toBe('');
 });
 it('puts approvals first, then what the conversation made, then by what is due',()=>{
  expect(briefOrder(items,[{automationId:ids.hook}],[ids.webhook]).slice(0,2).map(({id})=>id)).toEqual([ids.hook,ids.webhook]);
  const rest=briefOrder(items,[],[]);
  expect(rest.at(-1)!.id).toBe(ids.hook);
  expect(rest[0]!.trigger.type).toBe('cron');
 });
 it('filters by project and keeps those of a project that is gone findable',()=>{
  const p='aaaaaaaa-1111-4111-8111-111111111111',gone='bbbbbbbb-1111-4111-8111-111111111111';
  const list:AutomationView[]=items.map((entry,index)=>index===0?{...entry,projectId:p,project:{id:p,slug:'demo',name:'데모'}}:index===1?{...entry,projectId:gone,project:null}:entry);
  expect(projectOptions(list)).toEqual([{id:p,name:'데모',count:1},{id:gone,name:'삭제된 프로젝트',count:1}]);
  expect(list.filter(entry=>inProject(entry,p))).toHaveLength(1);
  expect(list.filter(entry=>inProject(entry,'none'))).toHaveLength(items.length-2);
  expect(list.filter(entry=>inProject(entry,'all'))).toHaveLength(items.length);
 });
 it('says when each kind runs next',()=>{
  const at=(iso:string)=>iso,by=(id:string)=>items.find(entry=>entry.id===id)!;
  expect(nextText(by(ids.backup),at)).toBe('2026-12-10T09:30:00.000Z');
  expect(nextText(by(ids.webhook),at)).toBe('요청이 오면 실행');
  expect(nextText(by(ids.upgrade),at)).toBe('사건이 조건에 맞으면 실행');
  expect(nextText(by(ids.hook),at)).toBe('꺼져 있음');
  expect(nextText({...by(ids.backup),deferred:{at:'곧',reason:'한도'}},at)).toBe('곧 재시도');
 });
});
