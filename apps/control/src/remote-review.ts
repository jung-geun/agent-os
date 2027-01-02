import {reviewLabels,type ReviewItem} from '@agent-os/contracts/remote-watch';
import type {RequestState} from './remote-watch-provider.ts';

/** What is shown of an open PR or issue but never stored: text written by others, kept in memory only. */
export interface ShownText {title:string;base:string|null;labels:string[]}
export interface OpenIssue extends ShownText {number:number;updatedAt?:string}
interface Repo {host:string;repository:string;provider:'github'|'gitlab'}
const webUrl=(repo:Repo,kind:'pr'|'issue',number:number)=>'https://'+repo.host+'/'+repo.repository+(repo.provider==='gitlab'?'/-/'+(kind==='pr'?'merge_requests':'issues'):kind==='pr'?'/pull':'/issues')+'/'+number;

/** Why an open PR cannot be merged yet; empty: the owner can decide now. What is not known counts as not ready. */
export function waitingReasons(state:Pick<RequestState,'draft'|'conflict'|'checks'>,labels:readonly string[]):string[]{
 const checks=Object.values(state.checks??{}),count=(result:string)=>checks.filter(check=>check.result===result).length;
 const failed=count('failure')+count('cancelled'),pending=count('pending');
 return [
  ...state.draft?['초안']:[],
  ...labels.includes(reviewLabels.wait)?['먼저 끝나야 할 일이 있음']:[],
  ...state.conflict===true?['병합 충돌']:state.conflict===null?['충돌 여부 확인 중']:[],
  ...failed?['검사 실패 '+failed+'개']:[],...pending?['검사 진행 중 '+pending+'개']:[],
  ...state.checks===null?['검사 결과를 읽지 못함']:[],
 ];
}
export function reviewPull(repo:Repo,state:RequestState,shown:ShownText|undefined):ReviewItem{
 const reasons=waitingReasons(state,shown?.labels??[]);
 return {kind:'pr',repository:repo.repository,number:state.number,title:shown?.title||'(제목을 아직 읽지 못함)',base:shown?.base??null,url:webUrl(repo,'pr',state.number),
  state:reasons.length?'waiting':'needed',reasons,updatedAt:state.updatedAt??null};
}
export function reviewIssue(repo:Repo,issue:OpenIssue):ReviewItem{
 const waits=issue.labels.includes(reviewLabels.wait);
 return {kind:'issue',repository:repo.repository,number:issue.number,title:issue.title,base:null,url:webUrl(repo,'issue',issue.number),
  state:waits?'waiting':'needed',reasons:waits?['먼저 끝나야 할 일이 있음']:[],updatedAt:issue.updatedAt??null};
}
/** To decide first, then the newest. */
export const reviewOrder=(a:ReviewItem,b:ReviewItem)=>(a.state===b.state?0:a.state==='needed'?-1:1)||(b.updatedAt??'').localeCompare(a.updatedAt??'')||a.repository.localeCompare(b.repository)||b.number-a.number;
