import {useState,type MouseEvent} from 'react';
import {Link} from 'react-router';
import {firstStateText} from '@agent-os/contracts/quota-control';
import type {NativeUsages} from '@agent-os/contracts/native-agent';
import {UsagesView} from './agent-chat-usages.tsx';
import {liveFirsts,useNow,useQuotaChange,useQuotaControl} from './quota-control-query.ts';
import {useWebDesktop} from './web-desktop-context.tsx';
import './quota-control.css';

/*
 * 먼저 쓰기 in the chat's /usages card: one list per provider with several sign-ins. Choosing here lasts until it is turned off; a time
 * limit is set in 설정 › AI 프로바이더, which the link opens. Nothing shows for anyone but the owner, or where nothing can be chosen.
 */
function FirstChoice({family,connectionIds}:{family:string;connectionIds:readonly string[]}){
 const {data}=useQuotaControl(),now=useNow(),save=useQuotaChange(),desktop=useWebDesktop(),[changed,setChanged]=useState(false);
 const accounts=data?.accounts.filter(account=>account.family===family&&account.canFirst&&connectionIds.includes(account.connectionId))??[];
 const first=liveFirsts(data,now).find(item=>item.family===family),path='/model-connections?provider='+encodeURIComponent(family);
 // A chosen account that signed out is in no list any more; it stays named here, so that the choice can be changed.
 const gone=first&&!accounts.some(account=>account.connectionId===first.connectionId);
 const choose=(id:string)=>void save.change(id?'/first':'/first/clear',id?{connectionId:id,duration:'manual'}:{family}).then(done=>{if(done)setChanged(true);});
 const open=(event:MouseEvent<HTMLAnchorElement>)=>{if(!desktop||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;event.preventDefault();desktop.openApp('model-connections',path);};
 return <div className="chat-usages-first">
  <div><label><span>먼저 쓰기</span><select value={first?.connectionId??''} disabled={save.busy} onChange={event=>choose(event.target.value)}>
   <option value="">고르지 않음 (자동 분산)</option>
   {accounts.map(account=><option key={account.connectionId} value={account.connectionId}>{account.label}</option>)}
   {gone&&<option value={first.connectionId} disabled>{first.label}</option>}
  </select></label><Link to={path} onClick={open}>기간 정하기</Link></div>
  {first&&<p data-state={first.state} role="status">{firstStateText(first)}</p>}
  {changed&&!save.error&&<small className="chat-usages-empty">다음 작업부터 적용됩니다. 분배 비율은 /usages를 다시 열면 바뀝니다.</small>}
  {save.error&&<p className="error" role="alert">바꾸지 못했습니다: {save.error}</p>}
 </div>;
}
/** The /usages card with 먼저 쓰기 under the providers that have a choice. */
export function ChatUsages({usages}:{usages:NativeUsages}){
 const {data}=useQuotaControl({poll:true});
 return <UsagesView usages={usages} controls={connectionIds=>[...new Set(data?.accounts.filter(account=>account.canFirst&&connectionIds.includes(account.connectionId)).map(account=>account.family))].map(family=><FirstChoice key={family} family={family} connectionIds={connectionIds}/>)}/>;
}
