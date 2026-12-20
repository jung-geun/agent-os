import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import type {NativeRun,NativeWorktreeInfo} from '@agent-os/contracts/native-agent';
import {recordedFiles} from '../../apps/web/src/agent-chat-changes.tsx';
import {taskWorktree} from '../../apps/web/src/agent-chat-tasks.ts';
import {TasksPanel} from '../../apps/web/src/agent-chat-task-panel.tsx';
import {buildRunTree,consoleHistoryReducer,type RunView} from '../../apps/web/src/task-console-model.ts';

// The web side of worktree isolation: `run.worktree` events folded into the child's view and shown under its task card.
const ids={session:'11111111-1111-4111-8111-111111111111',sub:'22222222-2222-4222-8222-222222222222',main:'33333333-3333-4333-8333-333333333333',child:'44444444-4444-4444-8444-444444444444'};
const at=(second:number)=>new Date(Date.UTC(2026,11,12,0,0,second)).toISOString();
const row=(id:string,patch:Partial<NativeRun>):NativeRun=>({id,sessionId:ids.session,parentRunId:null,role:'main',prompt:'p',state:'running',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:at(0),startedAt:at(0),finishedAt:null,attachments:[],...patch});
const info=(patch:Partial<NativeWorktreeInfo>):NativeWorktreeInfo=>({mode:'git',state:'active',branch:'agentos/fix-login-44444444',dir:'/Users/k/Library/Application Support/AgentOS/worktrees/repo/44444444',repo:'/Users/k/code/repo',base:'abcdef012345',snapshot:false,files:0,insertions:0,deletions:0,commits:[],...patch});

function tree(payloads:NativeWorktreeInfo[]):RunView{
 const runs=[row(ids.main,{}),row(ids.child,{sessionId:ids.sub,parentRunId:ids.main,role:'coding',state:'succeeded',finishedAt:at(9)})];
 const events=payloads.map((payload,index)=>({seq:index+1,sessionId:ids.sub,runId:ids.child,parentRunId:ids.main,role:'coding' as const,type:'run.worktree' as const,payload:{...payload},at:at(index+1)}));
 const session={id:ids.session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at(0),updatedAt:at(0)};
 const history=consoleHistoryReducer(null,{type:'snapshot',detail:{session,runs,events,lastSeq:events.length,truncated:false} as never})!;
 return buildRunTree(history)[0]!.children[0]!;
}

describe('worktree line of a child agent',()=>{
 it('folds run.worktree events: the newest state, keeping the diff the child ended with after a merge',()=>{
  const commits=[{sha:'0123456789ab',subject:'AgentOS sub-agent: fix login'}];
  const child=tree([info({}),info({state:'finished',files:2,insertions:3,deletions:1,commits,stat:' a.ts | 2 +-',patch:'diff --git a/a.ts b/a.ts\n-old\n+new\n'}),info({state:'merged',files:2,insertions:3,deletions:1,commits})]);
  expect(child.worktree).toMatchObject({state:'merged',files:2,patch:expect.stringContaining('+new')});
  const line=taskWorktree(child)!;
  expect(line.text).toBe('워크트리 · agentos/fix-login-44444444 · 변경 2파일 · 병합됨');
  // The chips the card shows: branch, commits ahead of the base, files with the lines added and removed, the base, the state.
  expect(line.chips.map(chip=>chip.kind)).toEqual(['branch','commits','files','base','state']);
  expect(line.chips.find(chip=>chip.kind==='commits')!.label).toBe('↑1 커밋');
  expect(line.chips.find(chip=>chip.kind==='files')).toMatchObject({label:'2파일',plus:3,minus:1});
 });
 it('preserves quoted UTF-8 filenames and stat-only rows of a saved, cut patch',()=>{
  const quoted=String.raw`\355\225\234.txt`,snapshot=info({stat:` "${quoted}" | 1 +\n second.txt | 4 ++--`,patch:`diff --git "a/${quoted}" "b/${quoted}"\n--- "a/${quoted}"\n+++ "b/${quoted}"\n@@ -1 +1 @@\n+new`,truncated:true});
  expect(recordedFiles(snapshot).files.map(file=>[file.path,file.added])).toEqual([['한.txt',null],['second.txt',null]]);
 });
 it('ignores a malformed payload and shows nothing for a child without a worktree',()=>{
  const child=tree([{mode:'svn'} as unknown as NativeWorktreeInfo]);
  expect(child.worktree).toBeUndefined();
  expect(taskWorktree(child)).toBeNull();
 });
 it('says "복사본" for a non-git copy, and shows the line as a changes-panel link under the task card',()=>{
  const copy=tree([info({mode:'copy',branch:null,dir:'/h/worktrees/notes/44444444',state:'finished',files:1,stat:' x.md | 1 +',patch:'+x\n'})]);
  expect(taskWorktree(copy)!.text).toBe('복사본 · notes/44444444 · 변경 1파일');
  expect(taskWorktree(copy)!.chips.map(chip=>chip.kind)).toEqual(['branch','files']);
  const html=renderToStaticMarkup(createElement(TasksPanel,{views:[copy],titleOf:()=>'메모 정리',nowMs:Date.parse(at(10)),onOpen:()=>undefined}));
  expect(html).toContain('복사본 · notes/44444444 · 변경 1파일');
  expect(html).not.toContain('diff 보기');
  expect(html).toContain('변경 사항 열기');
  expect(html).not.toContain('+x');
  // A running child shows the line without the button: its diff comes when it ends.
  const live=tree([info({files:0})]);
  const liveHtml=renderToStaticMarkup(createElement(TasksPanel,{views:[live],titleOf:()=>'로그인 수정',nowMs:Date.parse(at(10)),onOpen:()=>undefined}));
  expect(liveHtml).toContain('워크트리 · agentos/fix-login-44444444 · 변경 0파일');
  expect(liveHtml).not.toContain('diff 보기');
 });
});
