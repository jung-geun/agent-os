import {describe,expect,it} from 'vitest';
import type {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {sessionKind} from '../../apps/web/src/agent-chat.tsx';

// The session list shows one small type symbol per session (Codex-style): sub-agent/worktree, project, automation, chat platform, local.
const base={id:'00000000-0000-4000-8000-000000000001',title:'t',channel:'console',parentSessionId:null,origin:null,traits:[]} as unknown as NativeSessionSummary;
const item=(patch:Record<string,unknown>)=>({...base,...patch}) as unknown as NativeSessionSummary;

describe('session list type symbol',()=>{
 it('picks the most telling kind from the listed fields only',()=>{
  expect(sessionKind(item({})).kind).toBe('local');
  expect(sessionKind(item({channel:'discord'})).kind).toBe('discord');
  expect(sessionKind(item({channel:'discord',origin:{platform:'telegram'}})).kind).toBe('telegram');
  expect(sessionKind(item({parentSessionId:base.id})).kind).toBe('sub');
  expect(sessionKind(item({parentSessionId:base.id,traits:['worktree']}))).toEqual({kind:'worktree',label:'하위 에이전트 · 워크트리 작업'});
  expect(sessionKind(item({traits:['project']})).kind).toBe('project');
  // A project conversation bound to a Discord channel still reads as the project.
  expect(sessionKind(item({channel:'discord',traits:['project']})).kind).toBe('project');
  expect(sessionKind(item({traits:['automation']})).kind).toBe('automation');
  // Older servers send no traits.
  expect(sessionKind(item({traits:undefined})).kind).toBe('local');
 });
});
