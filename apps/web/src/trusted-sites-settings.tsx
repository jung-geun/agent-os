import {useEffect,useId,useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from './api.ts';

/*
 * 설정 → 도구 허용 규칙 → 신뢰 사이트 (apps/control/src/safety-runtime.ts trustedSites): pages the agent reads with web_fetch from these
 * https sites do not make it ask before commands (taint). Only the owner changes the list, here (GET/PUT /api/safety/trusted-sites);
 * the agent sees it read-only (agentos_settings safety.trustedSites).
 */
interface TrustedSites {sites:string[];max:number}
export const trustedSitesQuery=queryOptions({queryKey:['trusted-sites'],queryFn:()=>api<TrustedSites>('/api/safety/trusted-sites')});
const lines=(text:string)=>text.split(/[\n,]/).map(item=>item.trim()).filter(Boolean);
const failure=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function TrustedSitesSettings(){
 const list=useQuery(trustedSitesQuery),cache=useQueryClient(),base=useId();
 const [text,setText]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState('');
 const stored=list.data?.sites.join('\n')??'';
 useEffect(()=>{if(list.data)setText(list.data.sites.join('\n'));},[list.data]);
 const entries=lines(text),changed=entries.join('\n')!==stored;
 async function submit(event:FormEvent){
  event.preventDefault();
  if(busy)return;
  setBusy(true);setError('');setSaved('');
  try{
   const next=await api<TrustedSites>('/api/safety/trusted-sites',{sites:entries},'PUT');
   cache.setQueryData(trustedSitesQuery.queryKey,next);
   setSaved('저장했습니다 ('+next.sites.length+'개). 다음 도구 호출부터 적용됩니다.');
  }catch(caught){setError(failure(caught));}
  finally{setBusy(false);}
 }
 return <section className="tool-rules trusted-sites" aria-labelledby={base+'title'}>
  <header className="tool-rules-head">
   <h3 id={base+'title'}>신뢰 사이트</h3>
   <p>여기 있는 https 사이트에서 읽은 내용은 명령 실행 전 안전 확인을 요구하지 않습니다. 사이트 내용이 바뀌거나 탈취되면 위험할 수 있으니 직접 관리하는 공식 문서 사이트만 넣으세요.</p>
   <p><small>web_fetch로 읽은 페이지에만 적용됩니다(리다이렉트한 모든 주소가 목록 안의 https여야 함). 웹 검색 결과·브라우저·파일·다른 에이전트 메시지는 계속 확인합니다. 읽은 내용은 그대로 신뢰할 수 없는 데이터로 표시됩니다. 에이전트는 이 목록을 바꿀 수 없습니다.</small></p>
  </header>
  {list.isPending&&<p role="status">불러오는 중…</p>}
  {list.error&&<p className="error" role="alert">{failure(list.error)}</p>}
  {list.data&&<form className="tool-rules-form" onSubmit={submit} aria-label="신뢰 사이트 편집">
   <label htmlFor={base+'sites'} className="tool-rules-wide">사이트 (한 줄에 하나, 최대 {list.data.max}개)
    <textarea id={base+'sites'} rows={Math.min(12,Math.max(4,entries.length+1))} value={text} onChange={event=>{setText(event.target.value);setSaved('');}}
     placeholder={'docs.ceph.com\ngithub.com\nraw.githubusercontent.com\n*.openstack.org'} spellCheck={false} autoComplete="off"/>
    <small>정확한 호스트(docs.example.com) 또는 하위 도메인 전체(*.example.com, example.com 자체는 포함 안 됨). https://·경로·포트·IP 주소는 넣을 수 없습니다. 비우면 모든 웹 페이지가 확인 대상입니다.</small>
   </label>
   {error&&<p className="error tool-rules-wide" role="alert">{error}</p>}
   {saved&&<p className="tool-rules-wide" role="status">{saved}</p>}
   <div className="tool-rules-form-actions tool-rules-wide">
    <button type="button" className="secondary" disabled={busy||!changed} onClick={()=>{setText(stored);setError('');}}>되돌리기</button>
    <button type="submit" disabled={busy||!changed||entries.length>list.data.max}>{busy?'저장하는 중…':'저장'}</button>
   </div>
  </form>}
 </section>;
}
