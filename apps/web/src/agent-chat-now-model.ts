import type {NativeActivityItem} from '@agent-os/contracts/session-activity';
import type {JobView} from './task-console-model.ts';

/* Pure helpers of the 진행 상황 panel (agent-chat-now.tsx). */

export interface NowCounts {running:number;waiting:number;cards:number}
export function nowCounts(items:readonly Pick<NativeActivityItem,'kind'|'state'>[]):NowCounts{
 const counts={running:0,waiting:0,cards:0};
 for(const item of items)if(item.kind==='card')counts.cards++;else counts[item.state]++;
 return counts;
}
/** "실행 중 2 · 대기 1 · 답할 카드 1"; '' when nothing runs or waits. */
export const nowText=(counts:NowCounts)=>[counts.running?'실행 중 '+counts.running:'',counts.waiting?'대기 '+counts.waiting:'',counts.cards?'답할 카드 '+counts.cards:''].filter(Boolean).join(' · ');
/** What waits comes first (it may need the owner), cards before the rest; then what runs, as Control ordered it. */
export function nowOrder(items:readonly NativeActivityItem[]):NativeActivityItem[]{
 const rank=(item:NativeActivityItem)=>item.kind==='card'?0:item.state==='waiting'?1:2;
 return items.map((item,index)=>({item,index})).sort((a,b)=>rank(a.item)-rank(b.item)||a.index-b.index).map(({item})=>item);
}
/** The background command view shows a running command's output from here: its journal entry has none until it ends. */
export function withLiveOutput(jobs:readonly JobView[],items:readonly NativeActivityItem[]):JobView[]{
 const outputs=new Map(items.filter(item=>item.jobId&&item.output).map(item=>[item.runId+':'+item.jobId,item.output!]));
 return outputs.size?jobs.map(job=>{const output=job.state==='running'?outputs.get(job.runId+':'+job.jobId):undefined;return output?{...job,summary:output}:job;}):[...jobs];
}
export const outputPeek=(output:string,lines=3)=>output.split('\n').slice(-lines).join('\n');
