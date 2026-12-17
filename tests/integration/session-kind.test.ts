import {describe,expect,it} from 'vitest';
import type {NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SessionKindIcon,sessionKind} from '../../apps/web/src/agent-chat.tsx';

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
 it('draws every kind with its own glyph and keeps the tooltip',()=>{
  const cases:[Record<string,unknown>,string,string][]=[
   [{},'local','로컬 세션 (웹 콘솔)'],
   [{channel:'discord'},'discord','Discord'],
   [{channel:'discord',origin:{platform:'telegram'}},'telegram','Telegram'],
   [{channel:'discord',origin:{platform:'slack'}},'slack','Slack'],
   [{parentSessionId:base.id},'sub','하위 에이전트'],
   [{parentSessionId:base.id,traits:['worktree']},'worktree','하위 에이전트 · 워크트리 작업'],
   [{traits:['project']},'project','프로젝트 (오케스트레이터)'],
   [{traits:['automation']},'automation','자동화로 시작된 대화'],
  ];
  const inner=new Set<string>();
  for(const [patch,kind,label] of cases){
   const html=renderToStaticMarkup(createElement(SessionKindIcon,{item:item(patch)}));
   expect(html).toContain('data-kind="'+kind+'"');
   expect(html).toContain('aria-label="'+label+'"');expect(html).toContain('<title>'+label+'</title>');
   expect(html).toContain('width="15"');
   inner.add(html.replace(/^.*?<\/title>/,'').replace(/<\/svg>$/,''));
  }
  // No two kinds share a drawing (the old Discord, Telegram and Slack marks were near-identical speech bubbles).
  expect(inner.size).toBe(cases.length);
 });
});
