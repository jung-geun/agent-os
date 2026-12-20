import {createHash} from 'node:crypto';
import type {Action,HousekeepingProposal,HousekeepingSettings,Kind,Reason} from '@agent-os/contracts/housekeeping';

export const DAY=86_400_000;
export interface Facts {
 key:string; name:string; kind:Kind; created:string; revision:string; lastUsed:string|null;
 lastSuccess?:string|null; failures?:number; builtin?:boolean; inactive?:boolean;
 dangling?:string; outdated?:string; signature?:string; syntheticName?:boolean;
 actions:Action[]; group?:string; manualOnly?:boolean;
}

/** No I/O: classification, protection and stable action revisions all use one snapshot and clock. */
export function classify(rows:readonly Facts[],settings:HousekeepingSettings,now:number):HousekeepingProposal[]{
 const cutoff=now-settings.days*DAY,protectedKeys=new Set(settings.protected),seen=new Set<string>();
 const protectedItem=(r:Facts)=>!!r.builtin||protectedKeys.has(r.key)||!(Date.parse(r.created)<=cutoff);
 // A parent cannot be disabled/deleted around its child's protection. Do not suppress independent siblings.
 const protectedParents=new Set(rows.filter(r=>r.group&&(r.builtin||protectedKeys.has(r.key))).map(r=>r.group!));
 const youngChild=new Set(rows.filter(r=>!r.inactive&&r.group&&!(Date.parse(r.created)<=cutoff)).map(r=>r.group!));
 const excluded=(r:Facts)=>protectedItem(r)||protectedParents.has(r.key)||!!r.group&&protectedKeys.has(r.group);
 const sorted=[...rows].sort((a,b)=>Number(excluded(b))-Number(excluded(a))||a.created.localeCompare(b.created)||a.key.localeCompare(b.key));
 const found:HousekeepingProposal[]=[];
 for(const row of sorted){
  if(row.inactive)continue;
  const keys=[...row.syntheticName?[]:[row.kind+':name:'+row.name.trim().toLowerCase()],...row.signature?[row.kind+':definition:'+row.signature]:[]];
  const duplicate=keys.some(k=>seen.has(k));
  keys.forEach(k=>seen.add(k));
  if(excluded(row))continue;
  let reason:Reason,detail:string;
  if(row.dangling){reason='dangling';detail=row.dangling;}
  else if(row.outdated){reason='outdated';detail=row.outdated;}
  else if((row.failures??0)>=settings.failures&&(!row.lastSuccess||Date.parse(row.lastSuccess)<=cutoff)){
   reason='failing';detail=`최근 성공 없이 연속 ${row.failures}회 실패`;
  }else if(duplicate){reason='duplicate';detail='같은 이름 또는 같은 동작의 항목이 있습니다.';}
  else if(Date.parse(row.lastUsed??row.created)<=cutoff){reason='stale';detail=`${settings.days}일 동안 사용 기록이 없습니다.`;}
  else continue;
  // A recently discovered tool may itself be why its server needs a refresh. Allow a test, but not turning off the new tool via its parent.
  if(youngChild.has(row.key)&&reason!=='outdated')continue;
  const actions=row.actions.filter(action=>(action!=='update'||reason==='outdated')&&(!youngChild.has(row.key)||action==='keep'||action==='update'));
  const revision=createHash('sha256').update(JSON.stringify([row.revision,reason,detail,row.lastUsed,actions])).digest('hex');
  const recommended=reason==='outdated'&&actions.includes('update')?'update':actions.includes('disable')?'disable':'keep';
  found.push({key:row.key,kind:row.kind,name:row.name,lastUsed:row.lastUsed,reason,detail,actions,revision,recommended});
 }
 return found;
}
