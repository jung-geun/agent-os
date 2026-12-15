/* Helpers of the 활동 app (activity.tsx, activity-settings.tsx): durations, local dates and app colours. */

/** "3시간 12분", "45분", "30초" (the same words as the agent's summary, apps/control/src/activity.ts). */
export function duration(ms:number):string{
 const minutes=Math.round(ms/60_000);
 if(minutes<1)return ms>0?Math.max(1,Math.round(ms/1000))+'초':'0분';
 const h=Math.floor(minutes/60),m=minutes%60;
 return h?h+'시간'+(m?' '+m+'분':''):m+'분';
}
const pad=(value:number)=>String(value).padStart(2,'0');
export const localDate=(at:number|Date)=>{const date=new Date(at);return date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate());};
/** The local date `days` after `date` (YYYY-MM-DD). */
export function shiftDate(date:string,days:number):string{const [y,m,d]=date.split('-').map(Number);return localDate(new Date(y!,m!-1,d!+days));}
const weekdays=['일','월','화','수','목','금','토'];
/** "12월 14일 (월)". */
export function dateLabel(date:string):string{const [y,m,d]=date.split('-').map(Number);const value=new Date(y!,m!-1,d!);return (value.getMonth()+1)+'월 '+value.getDate()+'일 ('+weekdays[value.getDay()]+')';}
export const clock=(at:number)=>new Date(at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit',hour12:false});
/** mm:ss or h:mm:ss for the focus timer. */
export function countdown(ms:number):string{
 const total=Math.max(0,Math.ceil(ms/1000)),h=Math.floor(total/3600),m=Math.floor(total%3600/60),s=total%60;
 return h?h+':'+pad(m)+':'+pad(s):pad(m)+':'+pad(s);
}
const palette=['#2f6fb5','#c3573a','#2d8a5b','#8a4fbf','#b8860b','#1f8a9c','#c2407a','#5d6f2a','#6a5acd','#a0522d','#3b7f3b','#9b3d3d'];
/** A stable colour per app key. */
export function appColor(key:string):string{
 let hash=0;for(const char of key)hash=(hash*31+char.codePointAt(0)!)>>>0;
 return palette[hash%palette.length]!;
}
export const percent=(part:number,whole:number)=>whole>0?Math.round(part/whole*1000)/10:0;
/** Lines of a textarea as a list (empty lines dropped). */
export const lines=(text:string)=>text.split('\n').map(line=>line.trim()).filter(Boolean);
