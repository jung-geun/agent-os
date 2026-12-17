import type {ProjectCheck,ProjectCost,ProjectSummary} from '@agent-os/contracts/projects';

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

// ---- steps O3/O4: cost and periodic checks ----
/** "30분", "6시간", "1일" — an interval in minutes as the owner reads it. */
export const intervalLabel=(minutes:number)=>minutes%1440===0?(minutes/1440)+'일':minutes%60===0?(minutes/60)+'시간':minutes+'분';
/** Token counts: 950, 12K, 3.4M. */
export const tokensLabel=(value:number)=>value>=1e6?(value/1e6).toFixed(1)+'M':value>=1e3?Math.round(value/1e3)+'K':String(value);
const outcomes:Record<string,string>={started:'점검 실행','skipped-idle':'건너뜀 (지난 점검 뒤 변화 없음)','skipped-busy':'건너뜀 (실행·작업자 진행 중)','skipped-hourly':'건너뜀 (시간당 실행 상한)',failed:'시작하지 못함'};
export const outcomeLabel=(outcome:string|null)=>outcome===null?'':outcomes[outcome]??outcome;
/** In how long (or how long ago) a time is: "3시간 뒤", "곧". */
export function untilLabel(at:string|null,now=Date.now()):string{
 if(!at)return '';
 const ms=Date.parse(at)-now;
 if(!Number.isFinite(ms))return '';
 if(ms<60_000)return '곧';
 if(ms<3600_000)return Math.round(ms/60_000)+'분 뒤';
 if(ms<86_400_000)return Math.round(ms/3600_000)+'시간 뒤';
 return Math.round(ms/86_400_000)+'일 뒤';
}
/** The check as one line for a card: "6시간마다 · 다음 3시간 뒤", "꺼짐 (이 프로젝트)", "일시정지라 점검 안 함". */
export function checkLabel(item:Pick<ProjectSummary,'state'>&{check:ProjectCheck|null},now=Date.now()):string{
 const check=item.check;
 if(!check)return '알 수 없음';
 if(item.state!=='active')return (item.state==='paused'?'일시정지':'보관')+'라 점검하지 않음';
 if(check.effectiveMinutes<=0)return check.minutes===0?'꺼짐 (이 프로젝트)':'꺼짐';
 const next=untilLabel(check.nextAt,now);
 return intervalLabel(check.effectiveMinutes)+'마다'+(check.minutes===null?' (기본)':'')+(next?' · 다음 '+next:'');
}
/** The card's cost line: today, this month, total (API-equivalent), the API-key part when there is one. */
export function costLabel(cost:ProjectCost):string{
 return '오늘 '+usd(cost.todayUsd)+' · 이번 달 '+usd(cost.monthUsd)+' · 누계 '+usd(cost.totalUsd)+(cost.apiKey.monthUsd>0?' · API 키 실청구 이번 달 '+usd(cost.apiKey.monthUsd):'');
}
/** Interval choices of a project's own check (null: follow projects.checkMinutes). */
export const checkChoices:readonly {value:number|null;label:string}[]=[{value:null,label:'기본값 따르기'},{value:0,label:'끄기'},...[60,180,360,720,1440,4320].map(value=>({value,label:intervalLabel(value)+'마다'}))];
