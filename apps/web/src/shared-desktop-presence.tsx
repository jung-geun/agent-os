import type {SharedDesktopPresence} from '@agent-os/contracts/shared-desktop';
import type {CSSProperties} from 'react';
import {projectPoint,type DesktopBounds} from './web-desktop-state.ts';
import type {SharedDesktopStatus} from './use-shared-desktop.ts';
import './shared-desktop.css';

/** Deterministic, well-separated hue per connection; identity itself is never displayed. */
export function peerColor(clientId:string){
 let hash=2166136261;
 for(const character of clientId)hash=Math.imul(hash^character.charCodeAt(0),16777619)>>>0;
 return `hsl(${(hash%24)*15} 72% 40%)`;
}
export function peerLabel(peer:Pick<SharedDesktopPresence,'clientId'|'kind'>){
 return (peer.kind==='owner'?'소유자 화면':'에이전트 화면')+' '+peer.clientId.slice(0,4).toUpperCase();
}

/** Peer pointers: decorative overlay only, so cursor motion never reaches assistive technology. Same workspace pixel, clamped to this workspace. */
export function SharedPeerCursors({peers,bounds}:{peers:readonly SharedDesktopPresence[];bounds:DesktopBounds}){
 return <div className="shared-cursors" aria-hidden="true">{peers.map(peer=>{if(!peer.cursor)return null;const point=projectPoint(peer.cursor,bounds);return <div key={peer.clientId} className="shared-cursor" style={{'--peer-color':peerColor(peer.clientId),transform:`translate(${point.x}px,${point.y}px)`} as CSSProperties}>
  <svg viewBox="0 0 16 20" width="16" height="20"><path d="M1 1 L1 16 L5 12 L8 19 L11 17.6 L8 11 L14 11 Z"/></svg>
  <span>{peerLabel(peer)}</span>
 </div>;})}</div>;
}

const statusLabels:Record<SharedDesktopStatus,string>={connecting:'공유 화면 연결 중',connected:'공유 화면',reconnecting:'공유 화면 재연결 중',offline:'공유 화면 오프라인'};
export function SharedDesktopStatusChip({status,pending,peers}:{status:SharedDesktopStatus;pending:number;peers:number}){
 const detail=status==='connected'?`다른 연결 ${peers}개`:status==='connecting'?'서버 화면 상태를 불러오는 중':'서버에 연결되지 않아 다른 화면의 변경을 받지 못합니다';
 return <span className="shared-desktop-status" data-state={status} title={statusLabels[status]+' · '+detail+(pending?` · 저장 대기 ${pending}건`:'')}>
  <span className="shared-desktop-dot" aria-hidden="true"/>
  <span role="status">{statusLabels[status]}</span>
  {status==='connected'&&peers>0&&<span className="shared-desktop-peers" aria-hidden="true">+{peers}</span>}
  {pending>0&&status!=='connected'&&<span className="shared-desktop-pending" aria-hidden="true">저장 대기 {pending}</span>}
 </span>;
}
