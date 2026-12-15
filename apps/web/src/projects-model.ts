import type {ProjectSummary} from '@agent-os/contracts/projects';

/* Pure helpers of the 프로젝트 app (projects.tsx): labels, cost and time as the cards show them. */

export const stateLabel=(item:Pick<ProjectSummary,'state'|'pausedReason'>)=>item.state==='active'?'활성':item.state==='archived'?'보관됨':'일시정지'+(item.pausedReason==='error'?' (오류)':item.pausedReason==='budget'?' (예산)':'');
export const runLabel=(state:string|null)=>state===null?'아직 실행 없음':({queued:'대기 중',running:'작업 중',succeeded:'최근 실행 완료',failed:'최근 실행 실패',cancelled:'최근 실행 취소',interrupted:'최근 실행 중단'} as Record<string,string>)[state]??state;
export const usd=(value:number)=>value===0?'$0':value<0.01?'<$0.01':value<100?'$'+value.toFixed(2):'$'+Math.round(value).toLocaleString('en-US');
/** "방금", "5분 전", "3시간 전", "2일 전", or the date. */
export function ago(at:string|null,now=Date.now()):string{
 if(!at)return '활동 없음';
 const ms=now-Date.parse(at);
 if(!Number.isFinite(ms))return '활동 없음';
 if(ms<60_000)return '방금';
 if(ms<3600_000)return Math.floor(ms/60_000)+'분 전';
 if(ms<86_400_000)return Math.floor(ms/3600_000)+'시간 전';
 if(ms<7*86_400_000)return Math.floor(ms/86_400_000)+'일 전';
 return new Date(at).toLocaleDateString('ko-KR');
}
/** The first line of the status summary that says something (a heading only when nothing else does); '' when there is none. */
export function statusLine(text:string):string{
 const lines=text.split('\n').map(line=>line.trim()).filter(Boolean);
 const body=lines.find(line=>!/^#+\s/.test(line))??lines[0]?.replace(/^#+\s*/,'')??'';
 return body.replace(/^[-*]\s+/,'').slice(0,200);
}
