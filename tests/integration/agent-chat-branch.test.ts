import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import type {NativeRun} from '@agent-os/contracts/native-agent';
import {NativeBranchTree,branchNumber,rewindOptions} from '@agent-os/contracts/native-branch';
import {MessageBranchMenu,RewoundFold,type BranchActions} from '../../apps/web/src/agent-chat-branch.tsx';
import {branchKey,branchPosition,foldRewound,rewindBody} from '../../apps/web/src/agent-chat-branch-model.ts';

/* The web chat's conversation branches (agent-chat-branch.tsx): folding rewound messages, "< 1/2 >", the message menu. */
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const run=(n:number,patch:Partial<NativeRun>={}):NativeRun=>({id:id(n),sessionId:id(99),parentRunId:null,role:'main',prompt:'메시지 '+n,state:'succeeded',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:new Date(Date.UTC(2026,11,18,9,n)).toISOString(),startedAt:null,finishedAt:null,attachments:[],...patch});
const tree=NativeBranchTree.parse({sessionId:id(99),title:'t',ancestors:[],otherForks:[],turns:[
 {runId:id(1),number:1,prompt:'메시지 1',state:'succeeded',hidden:false,command:false,files:0,forks:[]},
 {runId:id(2),number:null,prompt:'메시지 2',state:'succeeded',hidden:true,command:false,files:1,forks:[],rewindId:id(50)},
 {runId:id(3),number:2,prompt:'고친 메시지',state:'succeeded',hidden:false,command:false,files:0,forks:[],branches:[{rewindId:id(50),prompt:'메시지 2',runs:1},{rewindId:null,prompt:'고친 메시지',runs:1}]},
]});
const actions=(patch:Partial<BranchActions>={}):BranchActions=>({sessionId:id(99),busy:false,tree,changed:()=>undefined,forked:()=>undefined,draft:()=>undefined,...patch});

describe('conversation branches in the web chat',()=>{
 it('folds the runs of one rewind together and leaves the rest as turns; a sub-agent run is never folded',()=>{
  const views=[run(1),run(2,{rewoundAt:'2026-12-18T09:10:00.000Z',rewindId:id(50)}),run(4,{rewoundAt:'2026-12-18T09:10:00.000Z',rewindId:id(50)}),run(5,{rewoundAt:'2026-12-18T09:11:00.000Z',rewindId:id(51)}),run(3)].map(item=>({run:item}));
  const folded=foldRewound(views);
  expect(folded.map(item=>item.kind==='turn'?item.view.run.id:item.rewindId+':'+item.views.length)).toEqual([id(1),id(50)+':2',id(51)+':1',id(3)]);
  expect(foldRewound([{run:run(6,{parentRunId:id(1),role:'task',rewoundAt:'2026-12-18T09:10:00.000Z'})}])[0]!.kind).toBe('turn');
  expect(branchKey(views)).toBe('5:3:'+id(3));
 });
 it('"< 1/2 >": the position among sibling branches; nothing for a message with one branch',()=>{
  expect(branchPosition(tree,id(3))).toEqual({index:1,total:2,previous:id(50),next:null});
  expect(branchPosition(tree,id(1))).toBeNull();
  expect(branchPosition(undefined,id(3))).toBeNull();
 });
 it('rewind choices map to the request (대화만 / 대화 + 파일 / 파일만), and the chat command reads the same',()=>{
  expect(rewindBody(id(1),'conversation')).toEqual({runId:id(1),code:false,conversation:true});
  expect(rewindBody(id(1),'both',{force:true})).toEqual({runId:id(1),code:true,conversation:true,force:true});
  expect(rewindBody(id(1),'files',{dryRun:true})).toEqual({runId:id(1),code:true,conversation:false,dryRun:true});
  expect(rewindOptions('3')).toEqual({code:false,conversation:true,force:false});
  expect(rewindOptions('3 code force')).toEqual({code:true,conversation:true,force:true});
  expect(rewindOptions('3 파일만')).toEqual({code:true,conversation:false,force:false});
  expect([branchNumber('2 code'),branchNumber(''),branchNumber('x'),branchNumber('0')]).toEqual([2,null,null,null]);
 });
 it('renders the message menu with "< 2/2 >", and disables it while the message works; folded messages offer to come back',()=>{
  const html=renderToStaticMarkup(createElement(MessageBranchMenu,{actions:actions(),run:run(3)}));
  expect(html).toContain('2/2');
  expect(html).toContain('aria-label="이전 가지"');
  expect(html).toContain('aria-haspopup="menu"');
  expect(renderToStaticMarkup(createElement(MessageBranchMenu,{actions:actions(),run:run(3,{state:'running'})}))).toMatch(/aria-haspopup="menu"[^>]*disabled=""/);
  // While the conversation works, switching waits.
  expect(renderToStaticMarkup(createElement(MessageBranchMenu,{actions:actions({busy:true}),run:run(3)}))).toMatch(/aria-label="이전 가지"[^>]*disabled=""/);
  const fold=renderToStaticMarkup(createElement(RewoundFold,{actions:actions(),rewindId:id(50),count:2,children:null}));
  expect(fold).toContain('되감긴 메시지 2개');
  expect(fold).toContain('이 가지로 돌아가기');
 });
});
