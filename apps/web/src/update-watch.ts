import {useEffect,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {UpdateProgressView,downloadPercent,updateStageText,type UpdateActivity} from '@agent-os/contracts/update-progress';
import {api} from './api.ts';
import {isUnreachableError} from './upgrade-progress.ts';

/*
 * An update of a package install (`agentos update`, whoever started it) as an open console follows it: GET
 * /api/plugins/agent-update/progress, asked every 1.5 s while one runs — also while Control is replaced and nobody answers. Shared by
 * the menu bar (update-indicator.tsx) and 설정 › 업데이트 (plugins/agent-update/progress-card.tsx). A source install's upgrades have
 * their own overlay (upgrade-progress.tsx).
 */
export const updateProgressKey=['plugin','agent-update','progress'] as const;
export const updatePollMs=1500,updateIdleMs=20_000,updateDrainMs=5_000;
const requestMs=8_000;
/** Without an answer for this long the page says what the owner can do. */
export const reconnectHelpSeconds=180;
/** The installed version should answer within this time after the updater was done. */
export const confirmSeconds=60;
/** How long the menu bar tells a result. */
const resultMs=10*60_000;

/** null: this server does not tell (an older Control, the plugin switched off, an answer of an unknown shape). */
export async function fetchUpdateProgress():Promise<UpdateProgressView|null>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 const timeout=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new DOMException('업데이트 진행 상황 요청이 끝나지 않았습니다.','TimeoutError')),requestMs);});
 try{
  const parsed=UpdateProgressView.safeParse(await Promise.race([api('/api/plugins/agent-update/progress'),timeout]));
  return parsed.success?parsed.data:null;
 }catch(error){
  if((error as {status?:unknown}).status===404||(error as {code?:unknown}).code==='plugin_disabled')return null;
  throw error;
 }finally{clearTimeout(timer);}
}

/** The updater has said it is done, but the version it installed does not answer (yet). */
export const unconfirmed=(view:UpdateProgressView)=>view.update?.state==='succeeded'&&view.update.to!==null&&view.running!==null&&view.running!==view.update.to;
const age=(view:UpdateProgressView,at:string|null)=>at?Date.parse(view.now)-Date.parse(at):Infinity;
/** Something is still going to change, so the page keeps asking closely. */
export const updateBusy=(view:UpdateProgressView|null|undefined)=>Boolean(view&&(view.update?.state==='running'||unconfirmed(view)&&age(view,view.update!.finishedAt)<resultMs));

export interface UpdateWatch {
 /** undefined: not asked yet; null: this server does not tell. While nobody answers it is the last answer. */
 view:UpdateProgressView|null|undefined;
 /** An update was running and the server does not answer: since when (this browser's clock). */
 reconnectingSince:number|null;
 /** This browser's clock minus the server's, so elapsed times are right on a machine whose clock is off. */
 clockOffset:number;
}
export function useUpdateWatch({enabled=true,idleMs=updateIdleMs}:{enabled?:boolean;idleMs?:number}={}):UpdateWatch{
 const query=useQuery({queryKey:updateProgressKey,queryFn:fetchUpdateProgress,enabled,retry:false,refetchOnWindowFocus:true,staleTime:1_000,
  // Whatever the last request's outcome was: a refused connection is what a restart looks like.
  refetchInterval:state=>updateBusy(state.state.data)?updatePollMs:state.state.data?.drain?updateDrainMs:idleMs});
 const view=query.data,away=Boolean(query.error)&&isUnreachableError(query.error)&&updateBusy(view);
 return {view,reconnectingSince:away?query.dataUpdatedAt:null,clockOffset:view?query.dataUpdatedAt-Date.parse(view.now):0};
}

/** The version that answered this page first. When another one answers later, this page is an older version's. */
export function useVersionChange(view:UpdateProgressView|null|undefined):string|null{
 const [loaded,setLoaded]=useState<string|null>(null),running=view?.running??null;
 useEffect(()=>{if(running&&loaded===null)setLoaded(running);},[running,loaded]);
 // While the update still runs it may be taken back: then the version that answered first answers again and nothing needs to be done.
 return running&&loaded&&running!==loaded&&view?.update?.state!=='running'?running:null;
}

export interface UpdateIndicatorView {tone:'active'|'good'|'warn'|'bad';label:string;/** The accessible name and the tooltip. */name:string;percent:number|null}
const what=(update:UpdateActivity)=>(update.to??'새 버전')+(update.kind==='rollback'?'(으)로 되돌리기':' 업데이트');
/** What the menu bar shows, or null: an update under way, then its result until it was looked at (`seen`) or ten minutes passed. */
export function indicatorOf(watch:Pick<UpdateWatch,'view'|'reconnectingSince'>,seen:string|null):UpdateIndicatorView|null{
 const view=watch.view;
 if(!view)return null;
 const update=view.update;
 if(watch.reconnectingSince!==null)return {tone:'active',label:'다시 연결 중',name:'AgentOS '+(update?what(update):'업데이트')+' · 서버에 다시 연결하는 중',percent:null};
 if(update?.state==='running'){
  const percent=update.stages.some(stage=>stage.name==='download'&&stage.state==='active')?downloadPercent(update.download):null,text=updateStageText(update);
  return {tone:'active',label:percent===null?(update.kind==='rollback'?'되돌리는 중':'업데이트 중'):'업데이트 '+percent+'%',name:'AgentOS '+what(update)+' · '+text,percent};
 }
 const drain=view.drain?{tone:'active' as const,label:'이전 작업 '+view.drain.runs,name:'이전 버전 '+view.drain.version+'이(가) 진행 중이던 작업 '+view.drain.runs+'개를 마무리하는 중',percent:null}:null;
 if(!update||update.id===seen||age(view,update.finishedAt)>resultMs)return drain;
 if(update.state==='succeeded'){
  if(unconfirmed(view))return age(view,update.finishedAt)<confirmSeconds*1000?{tone:'active',label:'버전 확인 중',name:'AgentOS '+what(update)+' · 새 버전이 응답하는지 확인하는 중',percent:null}
   :{tone:'warn',label:'재시작 필요',name:'AgentOS '+update.to+'을(를) 설치했지만 '+view.running+'이(가) 실행 중입니다',percent:null};
  return drain??{tone:'good',label:update.to+' 적용됨',name:'AgentOS '+(update.from?update.from+' → ':'')+update.to+(update.kind==='rollback'?' 되돌렸습니다':' 업데이트했습니다'),percent:null};
 }
 return update.state==='deferred'?{tone:'warn',label:'업데이트 미룸',name:'AgentOS '+what(update)+'을(를) 미뤘습니다',percent:null}
  :{tone:'bad',label:update.state==='rolled_back'?'업데이트 되돌림':'업데이트 실패',name:'AgentOS '+what(update)+(update.state==='rolled_back'?' 뒤 이전 버전으로 되돌렸습니다':'에 실패했습니다'),percent:null};
}
