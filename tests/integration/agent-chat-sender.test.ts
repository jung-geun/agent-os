import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import type {NativeRun} from '@agent-os/contracts/native-agent';
import {OwnerMessage} from '../../apps/web/src/agent-chat-message.tsx';

// A message that came from Discord shows who sent it there; one typed here stays "소유자".
const run=(patch:Partial<NativeRun>={}):NativeRun=>({id:'r',sessionId:'s',parentRunId:null,role:'main',prompt:'정리해줘',state:'succeeded',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:'2026-12-09T04:00:00.000Z',startedAt:null,finishedAt:null,attachments:[],...patch});

describe('sender name in the agent chat',()=>{
 it('shows the Discord name, its first letter and where it came from',()=>{
  const html=renderToStaticMarkup(createElement(OwnerMessage,{run:run({sender:'알렉스'})}));
  expect(html).toContain('<strong>알렉스</strong>');
  expect(html).toContain('>Discord<');
  expect(html).toMatch(/chat-avatar[^>]*>알</);
  expect(html).not.toContain('소유자');
 });
 it('keeps "소유자" for a message typed in AgentOS',()=>{
  const html=renderToStaticMarkup(createElement(OwnerMessage,{run:run()}));
  expect(html).toContain('<strong>소유자</strong>');
  expect(html).toMatch(/chat-avatar[^>]*>나</);
  expect(html).not.toContain('Discord');
 });
});
