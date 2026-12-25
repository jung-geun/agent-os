import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {actions,reasons,type Action,type HousekeepingSettings as Settings,type HousekeepingView,type Kind} from '@agent-os/contracts/housekeeping';
import {api} from './api.ts';
import {StorageCleanSettings} from './storage-clean-settings.tsx';
import './housekeeping-settings.css';
const key=['housekeeping'],url='/api/housekeeping';
const kinds:Record<Kind,string>={cron:'크론',hook:'훅',skill:'스킬',tool:'도구',mcp:'MCP 서버',host:'개발 컴퓨터'};
const date=(at:number|string|null)=>at==null?'기록 없음':new Date(at).toLocaleString('ko-KR');
function Preferences({v,busy,save}:{v:HousekeepingView;busy:boolean;save:(v:Settings)=>void}){
 const [draft,set]=useState(v.settings),num=(k:'interval'|'days'|'failures',n:number)=>set({...draft,[k]:n});
 return <details><summary>점검 설정 · 보호 목록</summary><form onSubmit={e=>{e.preventDefault();save(draft);}}><fieldset disabled={busy}><legend>점검 기준</legend>
 <label>점검 주기 (일, 0은 끔)<input type="number" min={0} max={365} required value={draft.interval} onChange={e=>num('interval',Number(e.target.value))}/></label>
 <label>미사용·새 항목 보호 (일)<input type="number" min={1} max={3650} required value={draft.days} onChange={e=>num('days',Number(e.target.value))}/></label>
 <label>연속 실패 기준 (회)<input type="number" min={1} max={200} required value={draft.failures} onChange={e=>num('failures',Number(e.target.value))}/></label>
 <label><input type="checkbox" checked={draft.autoDisable} onChange={e=>set({...draft,autoDisable:e.target.checked})}/>미사용·연속 실패·대상 없음 제안 자동 끄기</label>
 <details><summary>보호할 항목 ({draft.protected.length})</summary>{Array.from(new Map([...draft.protected.map(key=>({key,name:key})),...v.inventory].map(i=>[i.key,i])).values()).map(i=><label key={i.key}><input type="checkbox" checked={draft.protected.includes(i.key)} onChange={e=>set({...draft,protected:e.target.checked?[...draft.protected,i.key]:draft.protected.filter(k=>k!==i.key)})}/>{i.name}</label>)}</details>
 <button type="submit">설정 저장</button></fieldset></form></details>;
}
export function HousekeepingSettings(){const cache=useQueryClient(),q=useQuery({queryKey:key,queryFn:()=>api<HousekeepingView>(url)}),[tab,setTab]=useState<Kind|'all'|'archive'>('all'),[selected,select]=useState<string[]>([]),[busy,wait]=useState(false),[message,note]=useState(''),[err,error]=useState(''),[confirm,ask]=useState(false);
 const v=q.data,visible=v?.items.filter(i=>tab==='all'||i.kind===tab)??[],picked=visible.filter(i=>selected.includes(i.key));
 async function send(path:string,body:unknown,success:string,method='POST'){if(busy)return;wait(true);error('');note('');try{const next=await api<HousekeepingView>(url+path,body,method);cache.setQueryData(key,next);void cache.invalidateQueries({queryKey:['housekeeping-notice']});select([]);ask(false);note(success);}catch(e){error(e instanceof Error?e.message:'요청하지 못했습니다.');await q.refetch();}finally{wait(false);}}
 function apply(action:Action){void send('/apply',{selected:picked.map(({key,revision})=>({key,revision})),action,confirmDelete:action==='delete'&&confirm},`${picked.length}건에 ‘${actions[action]}’ 적용했습니다.`);}
 return <section className="mac-pane hk-pane" aria-labelledby="hk-title"><h2 id="hk-title">정리</h2><p>안 쓰거나 고장 난 항목을 함께 살펴보세요. 아래 도구·자동화 제안은 직접 확인한 뒤 삭제할 수 있습니다.</p>
 <StorageCleanSettings/>
 {q.error&&<p role="alert">{q.error.message}</p>}{err&&<p role="alert">{err}</p>}{message&&<p role="status">{message}</p>}{!v&&!q.error&&<p role="status">점검 기록 읽는 중…</p>}
 {v&&<><div className="hk-summary"><div>마지막 점검 <strong>{date(v.last)}</strong></div><div>다음 점검 <strong>{v.next===null?'예약 꺼짐':date(v.next)}</strong></div><button disabled={busy} onClick={()=>void send('/run',{},'점검을 마쳤습니다.')}>지금 점검</button></div>
 <nav aria-label="정리 종류">{(['all',...Object.keys(kinds),'archive'] as const).map(k=><button key={k} aria-pressed={tab===k} disabled={busy} onClick={()=>{setTab(k as typeof tab);select([]);ask(false);}}>{k==='all'?'전체':k==='archive'?`보관함 (${v.archive.length})`:kinds[k as Kind]}</button>)}</nav>
 {tab==='archive'?<><h3>30일 보관함</h3>{!v.archive.length&&<p>보관된 항목이 없습니다.</p>}{v.archive.map(a=><article key={a.id}><strong>{a.name}</strong><span>{actions[a.action]}{a.pending?' · 조치 완료 여부 확인 필요':''} · {date(a.expires)}까지</span><button disabled={busy} onClick={()=>void send('/restore',{id:a.id},'항목을 되돌렸습니다.')}>되돌리기</button></article>)}</>:<><h3>정리 제안 {visible.length}건</h3>{visible.length>0?<><label><input type="checkbox" disabled={busy} checked={picked.length===visible.length} onChange={e=>{select(e.target.checked?visible.map(i=>i.key):[]);ask(false);}}/>전체 선택</label>
 {visible.map(i=><article key={i.key}><label><input type="checkbox" disabled={busy} checked={selected.includes(i.key)} onChange={e=>{select(e.target.checked?[...selected,i.key]:selected.filter(k=>k!==i.key));ask(false);}}/>{i.name}</label><span>{kinds[i.kind]} · {reasons[i.reason]} · 권장: {actions[i.recommended]}</span><span>{i.detail}</span><small>마지막 사용: {date(i.lastUsed)}</small></article>)}
 <div className="hk-actions">{(Object.keys(actions) as Action[]).map(a=><button key={a} disabled={busy||!picked.length||!picked.every(i=>i.actions.includes(a))} onClick={()=>a==='delete'?ask(true):apply(a)}>{actions[a]}</button>)}</div>
 {confirm&&<fieldset><legend>선택한 {picked.length}건을 삭제할까요?</legend><p>정의는 30일간 보관됩니다. 실행 이력은 복원되지 않습니다.</p><button disabled={busy} onClick={()=>apply('delete')}>삭제 확인</button> <button disabled={busy} onClick={()=>ask(false)}>취소</button></fieldset>}</>:<p>이 종류에 정리할 항목이 없습니다.</p>}</>}
 <Preferences key={JSON.stringify(v.settings)} v={v} busy={busy} save={s=>void send('/settings',s,'설정을 저장했습니다.','PUT')}/></>}
 </section>;
}
