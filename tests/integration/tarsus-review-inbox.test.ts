import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {ReviewList} from '@agent-os/contracts/remote-watch';
import {reviewIssue,reviewOrder,reviewPull,waitingReasons} from '../../apps/control/src/remote-review.ts';
import {ReviewLists} from '../../apps/web/src/review-inbox.tsx';

const repo={host:'github.com',repository:'team/app',provider:'github' as const};
const pull=(number:number,more:object={})=>({number,state:'open' as const,approved:null,conflict:false,head:'a'.repeat(40),checks:{one:{kind:'check' as const,result:'success' as const}},...more});
const shown=(title:string,labels:string[]=[])=>({title,base:'dev',labels});

describe('tarsus review inbox',()=>{
 it('asks for a decision only when nothing known or unknown stands in the way',()=>{
  expect(waitingReasons(pull(1),[])).toEqual([]);
  expect(waitingReasons(pull(1,{checks:{}}),[])).toEqual([]);
  expect(waitingReasons(pull(1,{draft:true,conflict:true}),['waiting'])).toEqual(['초안','먼저 끝나야 할 일이 있음','병합 충돌']);
  expect(waitingReasons(pull(1,{conflict:null,checks:null}),[])).toEqual(['충돌 여부 확인 중','검사 결과를 읽지 못함']);
  expect(waitingReasons(pull(1,{checks:{a:{kind:'check',result:'failure'},b:{kind:'check',result:'pending'},c:{kind:'check',result:'skipped'}}}),[])).toEqual(['검사 실패 1개','검사 진행 중 1개']);
 });
 it('links each item, puts decisions first and escapes what others wrote',()=>{
  const items=[reviewPull(repo,pull(7,{draft:true,updatedAt:'2027-01-02T00:00:00.000Z'}),shown('초안 작업')),reviewPull(repo,pull(8),shown('<b>지금</b> 병합')),
   reviewIssue({...repo,provider:'gitlab',host:'git.example.com'},{number:3,...shown('결정 요청',['needs-decision'])})].sort(reviewOrder);
  expect(items.map(item=>[item.kind,item.number,item.state])).toEqual([['pr',8,'needed'],['issue',3,'needed'],['pr',7,'waiting']]);
  expect(items.map(item=>item.url)).toEqual(['https://github.com/team/app/pull/8','https://git.example.com/team/app/-/issues/3','https://github.com/team/app/pull/7']);
  const html=renderToStaticMarkup(createElement(ReviewLists,{list:ReviewList.parse({items,failed:['team/other']})}));
  expect(html).toContain('승인 필요 <em>2</em>');expect(html).toContain('대기 중 <em>1</em>');expect(html).toContain('초안');expect(html).toContain('team/other');
  expect(html).toContain('&lt;b&gt;지금&lt;/b&gt;');expect(html).toContain('rel="noopener noreferrer"');
 });
});
