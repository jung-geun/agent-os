/**
 * How a quota window is being spent against time: compares the share used with the share of the window that has passed.
 * Shown as a marker ("|") on the remaining-quota bar at the remaining share that an even pace would leave now, and a colour:
 * - fast:  more used than time passed (the bar ends left of the marker) — at this pace it runs out before the reset;
 * - even:  within ±tolerance of the time passed;
 * - slow:  less used than time passed (the bar ends right of the marker) — quota will be left at the reset (spend it).
 * Projection assumes the pace so far continues: used / elapsed at the reset, and when it would reach 100%.
 */
export interface PaceWindow {usedPercent:number;resetsAt:number|null;windowSeconds?:number|null|undefined;key?:string}
export interface QuotaPace {
 /** Share of the window that has passed, 0–100. */elapsedPercent:number;
 /** Where the marker goes on a remaining-quota bar: what an even pace would leave now, 0–100. */markerPercent:number;
 state:'fast'|'even'|'slow';
 /** Used share at the reset if the pace so far continues (may exceed 100). */projectedPercent:number;
 /** When it would run out at this pace (epoch ms), null when it lasts to the reset. */runsOutAt:number|null;
 /** Hours since the window started / its length, for "7일 중 4일째". */dayOf?:{day:number;days:number}|undefined;
}
export const paceTolerance=5;
const defaultSeconds=(key='')=>/seven|7d|week/i.test(key)?604800:/thirty|30d|month/i.test(key)?2592000:/day|1d/i.test(key)?86400:18000;

/** null when the window has no reset time, already reset, or has barely started (under 2% of its length). */
export function quotaPace(window:PaceWindow,now:number):QuotaPace|null{
 if(window.resetsAt===null||window.resetsAt===undefined)return null;
 const seconds=window.windowSeconds&&window.windowSeconds>0?window.windowSeconds:defaultSeconds(window.key);
 const resetMs=window.resetsAt*1000,lengthMs=seconds*1000,leftMs=resetMs-now;
 if(leftMs<=0||leftMs>lengthMs*1.01)return null;
 const elapsed=Math.min(1,Math.max(0,1-leftMs/lengthMs));
 if(elapsed<0.02)return null;
 const used=Math.min(100,Math.max(0,window.usedPercent));
 const elapsedPercent=Math.round(elapsed*1000)/10;
 const state=used>elapsedPercent+paceTolerance?'fast':used<elapsedPercent-paceTolerance?'slow':'even';
 const rate=used/(elapsed*lengthMs);// percent per ms
 const projectedPercent=Math.round(used/elapsed);
 const runsOutAt=rate>0&&projectedPercent>100?Math.round(now+(100-used)/rate):null;
 const days=Math.round(seconds/86400);
 return {elapsedPercent,markerPercent:Math.round((100-elapsedPercent)*10)/10,state,projectedPercent,runsOutAt,
  ...days>=2?{dayOf:{day:Math.min(days,Math.floor(elapsed*days)+1),days}}:{}};
}

/** "빠르게 쓰는 중 · 이대로면 목 18:00에 소진" / "여유 · 초기화 때 약 40% 남음" / "적정 속도". */
export function paceText(pace:QuotaPace,timeZone?:string):string{
 const day=pace.dayOf?pace.dayOf.days+'일 중 '+pace.dayOf.day+'일째 · ':'';
 if(pace.state==='fast'){
  const at=pace.runsOutAt?new Date(pace.runsOutAt).toLocaleString('ko-KR',{weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false,...timeZone?{timeZone}:{}}):null;
  return day+'빠르게 쓰는 중'+(at?' · 이대로면 '+at+'에 소진':'');
 }
 if(pace.state==='slow')return day+'여유 · 초기화 때 약 '+Math.max(0,100-pace.projectedPercent)+'% 남음';
 return day+'적정 속도';
}
