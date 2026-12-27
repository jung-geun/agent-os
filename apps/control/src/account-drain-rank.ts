/** Usage order inspired by oh-my-pi (MIT), packages/ai/src/auth/rank.ts and usage helpers.
 * Inputs are resolved for one provider/model by the caller. No clock, I/O or rotation state.
 */
export interface DrainWindow {
 durationMs:number;
 usedPercent?:number;
 resetAt?:number;
}
export interface DrainAccount {
 blocked:boolean;
 recoverAt:number|null;
 paid:boolean;
 reserve:boolean;
 priority:number;
 primary?:DrainWindow;
 weekly?:DrainWindow;
 endsAt?:number;
}

const hour=3_600_000,day=24*hour;
export function drainWindow(window:DrainWindow|undefined,now:number,durationMs:number,endsAt?:number){
 const measured=window?.usedPercent!==undefined&&Number.isFinite(window.usedPercent);
 const used=measured?Math.min(100,Math.max(0,window!.usedPercent!))/100:0.5;
 const duration=window?.durationMs??durationMs;
 const reset=window?.resetAt??Infinity;
 // Only shorten an actual allowance window; absent windows are neutral estimates.
 const deadline=Math.min(reset,window?endsAt??Infinity:Infinity);
 const hours=Math.max(60_000,Math.min(duration,deadline-now))/hour;
 return {measured,used,drain:(1-used)/hours,deadline,ends:deadline<reset};
}

type Criterion='blocked'|'recovery'|'zero'|'paid'|'reserve'|'hot'|'priority'|'measured'|'weekly'|'weeklyUsed'|'primary'|'primaryUsed'|'stored';
function measure<T extends DrainAccount>(account:T,now:number){
 const primary=drainWindow(account.primary,now,5*hour,account.endsAt);
 const weekly=drainWindow(account.weekly,now,7*day,account.endsAt);
 return {account,primary,weekly,measured:primary.measured||weekly.measured};
}
type Measured=ReturnType<typeof measure>;
// Differences smaller than telemetry precision should fall through to the next criterion.
function compareMetric(a:number,b:number){
 const delta=a-b;
 return Math.abs(delta)<=Math.max(1e-9,Math.abs(a)/1e6,Math.abs(b)/1e6)?0:delta;
}
/** Negative means the left candidate is preferred; only the first differing criterion counts. */
function compare(a:Measured,b:Measured):[number,Criterion]{
 const left=a.account,right=b.account;
 if(left.blocked!==right.blocked)return [left.blocked?1:-1,'blocked'];
 if(left.blocked&&right.blocked){
  const l=left.recoverAt??Infinity,r=right.recoverAt??Infinity;
  return [l===r?0:l-r,'recovery'];
 }
 const criteria:[number,Criterion][]=[
  [Number(left.paid)-Number(right.paid),'paid'],
  [Number(left.priority===0)-Number(right.priority===0),'zero'],
  [Number(left.reserve)-Number(right.reserve),'reserve'],
  [Number(a.primary.used>=0.85)-Number(b.primary.used>=0.85),'hot'],
  [right.priority-left.priority,'priority'],
  [Number(b.measured)-Number(a.measured),'measured'],
  [compareMetric(b.weekly.drain,a.weekly.drain),'weekly'],[compareMetric(a.weekly.used,b.weekly.used),'weeklyUsed'],
  [compareMetric(b.primary.drain,a.primary.drain),'primary'],[compareMetric(a.primary.used,b.primary.used),'primaryUsed'],
 ];
 return criteria.find(([value])=>value!==0)??[0,'stored'];
}

function windowReason(window:Measured['primary'],label:string,now:number){
 if(!window.measured)return label+' 사용량 미확인';
 const left=Math.round((1-window.used)*100)+'% 남음';
 if(!Number.isFinite(window.deadline))return label+' 초기화 시각 미확인, '+left;
 const ms=window.deadline-now;
 const time=ms>=day?Math.ceil(ms/day)+'일 뒤':ms>=hour?Math.ceil(ms/hour)+'시간 뒤':Math.max(1,Math.ceil(ms/60_000))+'분 뒤';
 return label+' '+time+(window.ends?' 구독 종료':' 초기화')+', '+left;
}
function explanation(row:Measured,criterion:Criterion,first:boolean,now:number):string{
 switch(criterion){
  case 'zero':return first?'가중치 0인 계정보다 먼저 씀':'가중치 0: 다른 계정이 없을 때 씀';
  case 'paid':return first?'구독 한도부터 씀':'API 키: 구독 계정 뒤에 씀';
  case 'reserve':return first?'마지막에 쓰기로 지정한 계정보다 먼저 씀':'마지막에 쓰기로 지정됨';
  case 'hot':return first?'5시간 한도를 85% 미만 사용해 먼저 씀':'5시간 한도를 85% 이상 사용해 나중에 씀';
  case 'priority':return first?'소유자가 정한 우선순위가 높아 먼저 씀':'소유자가 정한 우선순위가 낮아 대기';
  case 'measured':return first?'한도 사용량을 확인한 계정부터 씀':'한도 사용량 미확인';
  case 'weekly':case 'weeklyUsed':case 'primary':case 'primaryUsed': {
   const weekly=criterion.startsWith('weekly');
   return windowReason(weekly?row.weekly:row.primary,weekly?'주간 한도':'5시간 한도',now)+(first?' · 먼저 씀':' · 차례 대기');
  }
  default:return first?'저장된 순서대로 먼저 씀':'조건이 같아 저장된 순서대로 대기';
 }
}

/** Best first; stable sort preserves stored order on ties. The reason names the decisive comparison. */
export function rankDrain<T extends DrainAccount>(accounts:readonly T[],now:number):{account:T;why:string}[]{
 const ranked=accounts.map(account=>measure(account,now)).sort((a,b)=>compare(a,b)[0]);
 const first=ranked[0];
 return ranked.map((row,index)=>{
  let why='';
  if(!row.account.blocked){
   const next=ranked[1];
   why=index>0?explanation(row,compare(row,first!)[1],false,now):next&&!next.account.blocked?explanation(row,compare(row,next)[1],true,now):
    row.account.priority===0?'가중치 0: 다른 계정이 없어 씀':row.account.paid?'사용 가능한 API 키':'지금 쓸 수 있는 구독 계정';
  }
  return {account:row.account,why};
 });
}
