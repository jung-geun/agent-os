import {useQuery} from '@tanstack/react-query';
import {UpgradeStatus,type UpgradeProposal,type UpgradeState} from '@agent-os/contracts/upgrade';
import {api} from './api.ts';
import {upgradePollMs} from './upgrade-progress.ts';

/**
 * The small, always-loaded part of the AgentOS upgrade UI: the shared status query, labels and the event that opens the upgrade
 * window. The notification bell uses it without pulling in the full window (agent-upgrade.tsx), which is loaded on demand.
 */
export const upgradeStateLabels:Record<UpgradeState,string>={pending:'승인 대기',approved:'시작하는 중',running:'진행 중',succeeded:'적용됨',rolled_back:'이전 버전으로 복구됨',failed:'적용 안 됨',rejected:'거절함',expired:'만료됨',uncertain:'확인 필요',reverted:'되돌림',manual:'직접 설치 필요'};
export const upgradeBusyStates:readonly UpgradeState[]=['approved','running'];
/** States that end an upgrade and are worth a notification. */
export const upgradeOutcomeStates:readonly UpgradeState[]=['succeeded','rolled_back','failed','uncertain','reverted','manual'];
export const upgradeProposerLabels:Record<UpgradeProposal['proposer'],string>={agent:'에이전트 제안',owner:'소유자 제안',release:'릴리스 자동 업그레이드'};

/** The first non-empty line of the summary, without markdown heading marks. */
export function upgradeTitle(item:Pick<UpgradeProposal,'summary'|'version'>){
 const line=item.summary.split('\n').map(text=>text.replace(/^#+\s*/,'').trim()).find(Boolean)??'';
 return (line||(item.version?'AgentOS '+item.version:'AgentOS 업그레이드')).slice(0,140);
}
/** Version tag for releases, short id for proposals. */
export const upgradeLabel=(item:Pick<UpgradeProposal,'id'|'version'>)=>item.version??'#'+item.id.slice(0,8);
/** When the upgrade last changed: its newest step, else its decision, else its creation. */
export function upgradeChangedAt(item:UpgradeProposal){return item.steps.at(-1)?.at??item.decidedAt??item.createdAt;}

export const upgradeQueryKey=['upgrade'] as const;
/** A request that hangs (Control stopping with the connection still open) must not hold up the next one. */
export const upgradeRequestMs=10_000;
export async function fetchUpgradeStatus():Promise<UpgradeStatus>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 const timeout=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new DOMException('업그레이드 상태 요청이 끝나지 않았습니다.','TimeoutError')),upgradeRequestMs);});
 try{return UpgradeStatus.parse(await Promise.race([api('/api/upgrade'),timeout]));}
 finally{clearTimeout(timer);}
}
/** Counts progress overlays that are polling the status themselves (see upgrade-progress.tsx); the query's own interval then only backs them up. */
export const upgradeWatch={polling:0};
/**
 * Polls faster while an upgrade runs (so steps and times follow it), whatever the last answer was: a failed request during an
 * upgrade (Control restarting, a rate limit, a proxy error) must never stop the polling. Upgrade 7a072782 froze on its first view
 * because one rate-limited answer (HTTP 429) made this return `false` and nothing asked again.
 */
export function useUpgradeStatus(enabled=true){
 return useQuery({queryKey:upgradeQueryKey,queryFn:fetchUpgradeStatus,retry:false,refetchOnWindowFocus:false,enabled,
  refetchInterval:query=>{
   const busy=query.state.data?.busy===true;
   // While an upgrade runs: every 1.5 s (or only as a backup of the overlay's own polling), whatever the last answer was.
   if(busy)return upgradeWatch.polling>0?10_000:upgradePollMs;
   return query.state.data?.releases?.checking?2000:10_000;
  }});
}

const openEvent='agentos:upgrade-window';
/** Opens the upgrade window (rendered next to the notification bell), optionally scrolled to one upgrade. */
export function openUpgradeWindow(id?:string){if(typeof window!=='undefined')window.dispatchEvent(new CustomEvent(openEvent,{detail:{id:id??null}}));}
export function onUpgradeWindow(listener:(id:string|null)=>void){
 const handler=(event:Event)=>{const detail=(event as CustomEvent<{id:string|null}>).detail;listener(typeof detail?.id==='string'?detail.id:null);};
 window.addEventListener(openEvent,handler);
 return()=>window.removeEventListener(openEvent,handler);
}
