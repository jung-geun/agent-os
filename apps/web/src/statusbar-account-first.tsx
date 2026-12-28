import {useRef,useState} from 'react';
import {firstStateText,firstUntilText,firstWaitText,type FirstDuration,type FirstView,type QuotaControlOverview} from '@agent-os/contracts/quota-control';
import {FirstForm} from './account-first.tsx';
import {isAuthError} from './api.ts';
import {liveFirsts,useQuotaChange,useQuotaControl} from './quota-control-query.ts';

/** One owner-only read per open quota popover, with the same cache and mutation path as the providers screen. */
export function useStatusbarFirst(enabled:boolean,now:number){
 const {data,error}=useQuotaControl({poll:true,enabled});
 return enabled&&data&&!isAuthError(error)?{overview:data,firsts:liveFirsts(data,now)}:null;
}
export function QuotaAccountFirst({overview,firsts,connectionId,name}:{overview:QuotaControlOverview;firsts:FirstView[];connectionId:string;name:string}){
 const account=overview.accounts.find(item=>item.connectionId===connectionId);
 const current=firsts.find(first=>first.family===account?.family||first.connectionId===connectionId);
 const mine=current?.connectionId===connectionId?current:undefined;
 if(!mine&&!account?.canFirst)return null;
 return <FirstToggle account={account} current={current} mine={mine} connectionId={connectionId} name={name}/>;
}
function FirstToggle({account,current,mine,connectionId,name}:{account:QuotaControlOverview['accounts'][number]|undefined;current:FirstView|undefined;mine:FirstView|undefined;connectionId:string;name:string}){
 const [open,setOpen]=useState(false),save=useQuotaChange(),trigger=useRef<HTMLButtonElement>(null);
 const close=()=>{setOpen(false);trigger.current?.focus();};
 async function choose(duration:FirstDuration,until:string|undefined){
  if(await save.change('/first',{connectionId,duration,...until?{until}:{}}))close();
 }
 return <div className="statusbar-first" data-expanded={(open&&!mine)||!!save.error||undefined}>
  <div className="statusbar-first-line">
   <button ref={trigger} type="button" aria-label={'먼저 쓰기: '+name} aria-pressed={!!mine} aria-expanded={open&&!mine}
    aria-disabled={save.busy} onClick={()=>{if(save.busy)return;save.clearError();if(mine)void save.change('/first/clear',{family:mine.family});else if(open)close();else setOpen(true);}}>먼저 쓰기</button>
   <small role="status" data-state={mine?.state} title={mine?.state==='waiting'?firstWaitText(mine):undefined}>{!mine?'꺼짐':mine.state==='waiting'?'대기 · '+firstUntilText(mine):firstStateText(mine)}</small>
  </div>
  {mine?.state==='waiting'&&<small className="statusbar-first-wait">{firstWaitText(mine)}</small>}
  {open&&!mine&&account&&<FirstForm compact account={account} name={name} mine={undefined} replaced={current} busy={save.busy} onSave={(duration,until)=>void choose(duration,until)} onCancel={()=>{save.clearError();close();}}/>}
  {save.error&&<small role="alert">바꾸지 못했습니다: {save.error}</small>}
 </div>;
}
