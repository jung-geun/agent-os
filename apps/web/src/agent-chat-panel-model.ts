import type {ConsoleEvent} from './task-console-model.ts';
import type {NativeRole} from '@agent-os/contracts/native-agent';

/** Token counts in Korean units, as the side panel shows them: 850, 4.7천, 2.4만, 18만, 1.2억. */
export function koreanCount(value:number):string{
 const n=Math.max(0,Math.round(value));
 const short=(x:number,digits:number)=>String(Number(x.toFixed(digits)));
 if(n<1000)return String(n);
 if(n<10_000)return short(n/1000,1)+'천';
 if(n<100_000_000)return short(n/10_000,n<100_000?1:0)+'만';
 return short(n/100_000_000,1)+'억';
}
/** "45%" of a whole, never above 100; "<1%" for a small non-zero share. */
export function share(part:number,whole:number):string{
 if(whole<=0||part<=0)return '0%';
 const value=part/whole*100;
 return value<1?'<1%':Math.min(100,Math.round(value))+'%';
}
/** "방금", "12분 전", "3시간 전", "어제", "그저께", "4일 전", "5. 12." */
export function koreanAgo(iso:string,nowMs:number):string{
 const at=new Date(iso);
 if(Number.isNaN(at.getTime()))return '';
 const minutes=Math.floor((nowMs-at.getTime())/60000);
 if(minutes<1)return '방금';
 if(minutes<60)return minutes+'분 전';
 const day=(ms:number)=>{const d=new Date(ms);return new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime();};
 const days=Math.round((day(nowMs)-day(at.getTime()))/86_400_000);
 if(days<=0)return Math.floor(minutes/60)+'시간 전';
 if(days===1)return '어제';
 if(days===2)return '그저께';
 if(days<7)return days+'일 전';
 return at.toLocaleDateString('ko-KR',{month:'numeric',day:'numeric'});
}
/** A path for a narrow row: inside `root` relative to it, inside `home` with "~", else as it is. */
export function shortPath(path:string,{home,root}:{home?:string|undefined;root?:string|undefined}={}):string{
 const strip=(base:string|undefined)=>base&&base!=='/'&&(path===base||path.startsWith(base.endsWith('/')?base:base+'/'))?path.slice(base.length).replace(/^\//,''):null;
 const inRoot=strip(root);
 if(inRoot!==null)return inRoot||'.';
 const inHome=strip(home);
 return inHome!==null?'~'+(inHome?'/'+inHome:''):path;
}

/** A file the conversation's agents wrote or edited, newest change first. */
export interface ChangedFile {path:string;at:string;tool:'write_file'|'edit_file';changes:number;failed:boolean;role:NativeRole;runId:string}
const writers=new Set(['write_file','edit_file']);
/**
 * The files changed by the session's runs (sub-agents included), from the `tool.start` steps of write_file and edit_file: one entry
 * per path, at its newest change, newest first. A change whose tool failed is marked. Commands run through exec are not seen here.
 */
export function changedFiles(events:readonly ConsoleEvent[]):ChangedFile[]{
 const failed=new Set<string>();
 for(const event of events)if(event.type==='tool.result'&&event.payload.isError)failed.add(event.runId+'\u0000'+event.payload.toolCallId);
 const byPath=new Map<string,ChangedFile>();
 for(const event of events){
  if(event.type!=='tool.start'||!writers.has(event.payload.name))continue;
  const input=event.payload.input,path=typeof input==='object'&&input!==null&&'path' in input&&typeof input.path==='string'?input.path.trim():'';
  if(!path)continue;
  const known=byPath.get(path),bad=failed.has(event.runId+'\u0000'+event.payload.toolCallId);
  byPath.set(path,{path,at:event.at,tool:event.payload.name as ChangedFile['tool'],changes:(known?.changes??0)+1,failed:bad,role:event.role,runId:event.runId});
 }
 return [...byPath.values()].sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
}

/** The newest seq of the steps that change what the context holds (a reply measured, a compaction, a clear): the panel refetches on it. */
export function contextVersion(events:readonly ConsoleEvent[]):number{
 for(let index=events.length-1;index>=0;index--){const event=events[index]!;if(event.type==='run.usage'||event.type==='run.compacted'||event.type==='run.finished')return event.seq;}
 return 0;
}

/** How full a provider's accounts are: the worst quota window among them. */
export type QuotaState='ok'|'warn'|'exhausted'|'unknown';
export function quotaState(accounts:readonly {account?:{usage?:{fiveHour?:{usedPercent:number};sevenDay?:{usedPercent:number}}|undefined}|undefined}[]):QuotaState{
 const used=accounts.flatMap(item=>[item.account?.usage?.fiveHour?.usedPercent,item.account?.usage?.sevenDay?.usedPercent]).filter((value):value is number=>typeof value==='number');
 if(!used.length)return 'unknown';
 // A provider is spent only when every account is; otherwise the router moves the next run to one with room.
 const best=Math.min(...accounts.map(item=>Math.max(item.account?.usage?.fiveHour?.usedPercent??0,item.account?.usage?.sevenDay?.usedPercent??0)));
 return best>=100?'exhausted':best>=80?'warn':'ok';
}
