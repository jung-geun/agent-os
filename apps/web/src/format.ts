/**
 * Display text shared by the web screens: error lines, numbers, byte sizes, dates, connection states and ID lists.
 * Pure (no React). Every helper keeps the exact strings the screens printed before they were gathered here.
 */

/** The generic line for a failed request whose error carries no readable message. */
const requestFailed='요청을 처리하지 못했습니다.';
/** The error's own message, or `fallback` when it is not an Error. */
export const errorText=(error:unknown,fallback:string=requestFailed)=>error instanceof Error?error.message:fallback;

/** ko-KR number with at most one decimal place (1,234.5). */
export const decimal1=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
/** Bytes in 1024 steps: below 1024 in B, then KiB…TiB (`'KB'`: KB…TB), one decimal place. */
export function binaryBytes(value:number,units:'KiB'|'KB'='KiB'){
 if(value<1024)return decimal1.format(value)+' B';
 const names=units==='KiB'?['KiB','MiB','GiB','TiB']:['KB','MB','GB','TB'];let size=value/1024,index=0;
 while(size>=1024&&index<names.length-1){size/=1024;index++;}
 return decimal1.format(size)+' '+names[index];
}
/** Bytes always in GiB, one decimal place. */
export const gib=(value:number)=>decimal1.format(value/1024**3)+' GiB';

/** dateStyle short + timeStyle short (25. 12. 19. 오후 3:04). */
export const shortDateTime:Intl.DateTimeFormatOptions={dateStyle:'short',timeStyle:'short'};
/** dateStyle short + timeStyle medium (with seconds). */
export const shortDateSeconds:Intl.DateTimeFormatOptions={dateStyle:'short',timeStyle:'medium'};
/** Month, day, hour and minute (12. 19. 오후 03:04). */
export const monthDayTime:Intl.DateTimeFormatOptions={month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'};
export interface WhenOptions {
 /** Shown for null, undefined or ''. Default '—'. */
 empty?:string;
 /** toLocaleString options; default is the plain ko-KR date and time. */
 style?:Intl.DateTimeFormatOptions;
 /** A value that is not a date: true (default) shows it as it came, false lets Date print 'Invalid Date'. */
 keepRaw?:boolean;
}
/** An absolute ko-KR date and time for a timestamp (ISO string or epoch ms). */
export function when(value:string|number|null|undefined,{empty='—',style,keepRaw=true}:WhenOptions={}):string{
 if(value==null||value==='')return empty;
 const date=new Date(value);
 return keepRaw&&Number.isNaN(date.getTime())?String(value):date.toLocaleString('ko-KR',style);
}
/** `when` with shortDateTime: the settings tables' 마지막 사용·만든 때 column ('—' when empty). */
export const whenShort=(value:string|null|undefined)=>when(value,{style:shortDateTime});

/** A channel connection's state (Discord, Slack, Telegram), as the settings screens say it. */
export const connectionStateLabels={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as const;

/** IDs or names typed into one box, split on whitespace and commas; `unique` drops repeats (first one kept). */
export function splitList(text:string,unique=false){
 const items=text.split(/[\s,]+/).filter(Boolean);
 return unique?[...new Set(items)]:items;
}
