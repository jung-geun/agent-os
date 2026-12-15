import {describe,expect,it} from 'vitest';
import {StandaloneActivityAction,StandaloneActivityTool} from '@agent-os/contracts/standalone-activity';
import {BrowserAction} from '@agent-os/contracts/browser';
import {Snapshot,summary} from '../../apps/web/src/standalone-control.tsx';

const at='2026-12-06T01:00:00.000Z';
const status=(lastActivity:Record<string,unknown>|null)=>({
 reportedAt:at,eventCursor:'42',
 items:[{id:'08b86831-e27a-4ccb-abcc-bacdf0816822',label:'기존 로컬 OpenClaw',status:'online',lastSeenAt:at,lastActivityAt:at,lastActivity}],
});

describe('owner status snapshot and Control activity share one vocabulary',()=>{
 it('reads a snapshot whose latest activity is an agent_os_browser call',()=>{
  // Regression: the owner UI used to reject this whole snapshot, which locked the host connection screen.
  const parsed=Snapshot.safeParse(status({id:'a1',tool:'agent_os_browser',action:'status',phase:'completed',startedAt:at,finishedAt:at}));
  expect(parsed.success).toBe(true);
 });
 it('accepts every action the browser tool can send, for every phase Control records',()=>{
  const actions=BrowserAction.options.map(option=>option.shape.action.value);
  expect(actions.length).toBeGreaterThan(10);
  for(const action of actions){
   expect(StandaloneActivityAction.safeParse(action).success,action).toBe(true);
   const parsed=Snapshot.safeParse(status({id:'a2',tool:'agent_os_browser',action,phase:'started',startedAt:at}));
   expect(parsed.success,action).toBe(true);
  }
 });
 it('labels browser activity as browser work instead of the generic desktop fallback',()=>{
  expect(StandaloneActivityTool.options).toContain('agent_os_browser');
  expect(summary({tool:'agent_os_browser',action:'snapshot',kind:undefined})).toBe('페이지 내용 읽기');
  expect(summary({tool:'agent_os_browser',action:'goto',kind:undefined})).not.toContain('바탕화면');
 });
});
