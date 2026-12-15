import {useState,type FormEvent} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api} from '../../api.ts';
import {MacGroup,MacGroupItem,MacRow,MacTable,type MacColumn} from '../../mac-app/index.ts';
import '../../api-tokens.css';

/* 피드 앱: RSS/Atom 피드 목록(마지막 확인·오류), 추가·삭제·지금 확인, 최근 항목. 서버: plugins/feeds, apps/control/src/feeds.ts. */
export interface FeedView{id:string;url:string;title:string;siteTitle:string;enabled:boolean;action:'notify'|'agent';prompt?:string;keywords:string[];excludeKeywords:string[];intervalMin:number|null;effectiveIntervalMin:number;lastCheckedAt:string|null;lastOkAt:string|null;lastError:string|null;failures:number;seenCount:number;newTotal:number;nextCheckAt:string|null;createdBy:'owner'|'agent'}
export interface FeedItemView{feedId:string;title:string;link:string;published:string|null;summary:string;seenAt:string;announced:boolean;baseline:boolean}
export const feedsKey=['plugin','feeds','list'] as const;
export const feedItemsKey=['plugin','feeds','items'] as const;
const when=(value:string|null)=>{if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'});};
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const words=(text:string)=>[...new Set(text.split(/[,\n]+/).map(item=>item.trim()).filter(Boolean))];
const safeHref=(link:string)=>/^https?:\/\//i.test(link)?link:undefined;

export function FeedsPanel(){
 const client=useQueryClient();
 const list=useQuery({queryKey:feedsKey,queryFn:()=>api<{items:FeedView[];defaults:{defaultIntervalMin:number}}>('/api/plugins/feeds/list'),refetchInterval:30_000});
 const items=useQuery({queryKey:feedItemsKey,queryFn:()=>api<{items:FeedItemView[]}>('/api/plugins/feeds/items'),refetchInterval:30_000});
 const refresh=()=>Promise.all([client.invalidateQueries({queryKey:feedsKey}),client.invalidateQueries({queryKey:feedItemsKey})]);
 const [form,setForm]=useState({url:'',title:'',intervalMin:'',keywords:'',action:'notify' as 'notify'|'agent',prompt:''});
 const add=useMutation({mutationFn:()=>api('/api/plugins/feeds/list',{url:form.url.trim(),...form.title.trim()?{title:form.title.trim()}:{},...form.intervalMin?{intervalMin:Number(form.intervalMin)}:{},...words(form.keywords).length?{keywords:words(form.keywords)}:{},action:form.action,...form.action==='agent'&&form.prompt.trim()?{prompt:form.prompt.trim()}:{}}),
  onSuccess:async()=>{setForm({url:'',title:'',intervalMin:'',keywords:'',action:'notify',prompt:''});await refresh();}});
 const check=useMutation({mutationFn:(id:string)=>api('/api/plugins/feeds/list/'+id+'/check',{}),onSettled:()=>refresh()});
 const toggle=useMutation({mutationFn:(feed:FeedView)=>api('/api/plugins/feeds/list/'+feed.id,{enabled:!feed.enabled},'PATCH'),onSuccess:()=>refresh()});
 const remove=useMutation({mutationFn:(id:string)=>api('/api/plugins/feeds/list/'+id,undefined,'DELETE'),onSuccess:()=>refresh()});
 const feeds=list.data?.items??[],titleOf=(id:string)=>feeds.find(feed=>feed.id===id)?.title??'';
 const error=list.error??add.error??check.error??toggle.error??remove.error;
 const columns:MacColumn<FeedView>[]=[
  {key:'feed',label:'피드',sortValue:feed=>feed.title,render:feed=><><strong>{feed.title}</strong><br/><small className="api-token-target">{feed.url}</small>{feed.keywords.length?<small> · 키워드 {feed.keywords.join(', ')}</small>:null}</>},
  {key:'action',label:'처리',sortValue:feed=>feed.action,render:feed=><>{feed.action==='agent'?'에이전트 요약':'알림'} · {feed.effectiveIntervalMin}분{feed.createdBy==='agent'?' · 에이전트가 추가':''}</>},
  {key:'checked',label:'마지막 확인',sortValue:feed=>feed.lastCheckedAt??'',render:feed=><>{when(feed.lastCheckedAt)}<br/><small>성공 {when(feed.lastOkAt)}</small></>},
  {key:'state',label:'상태',sortValue:feed=>!feed.enabled?2:feed.lastError?1:0,render:feed=><>{!feed.enabled?'꺼짐':feed.lastError?<span className="error">오류: {feed.lastError}</span>:'정상'}<br/><small>본 글 {feed.seenCount}건 · 새 글 {feed.newTotal}건</small></>},
  {key:'actions',label:'관리',render:feed=><span className="cell-actions"><button type="button" className="secondary" disabled={check.isPending} onClick={()=>check.mutate(feed.id)}>지금 확인</button>
   <button type="button" className="secondary" onClick={()=>toggle.mutate(feed)}>{feed.enabled?'끄기':'켜기'}</button>
   <button type="button" className="secondary" onClick={()=>{if(window.confirm('피드 "'+feed.title+'"을 지울까요?'))remove.mutate(feed.id);}}>삭제</button></span>},
 ];
 return <section aria-labelledby="feeds-heading" className="api-tokens feeds-panel mac-pane">
  <h2 id="feeds-heading">피드 (RSS · Atom)</h2>
  <p>주소를 등록하면 처음에는 지금 있는 글을 “본 것”으로만 표시하고, 이후 새 글만 알립니다(기본 {list.data?.defaults.defaultIntervalMin??30}분마다, 피드별로 바꿀 수 있습니다). 피드 내용은 신뢰할 수 없는 데이터로 다루며, 사설·loopback 주소는 등록할 수 없습니다.</p>
  {error&&<p className="error" role="alert">{message(error)}</p>}
  <MacGroup title="새 피드"><MacGroupItem><form className="api-token-form" onSubmit={(event:FormEvent)=>{event.preventDefault();add.mutate();}}>
   <label>피드 주소<input required type="url" maxLength={2000} value={form.url} onChange={event=>setForm({...form,url:event.target.value})} placeholder="https://example.com/feed.xml"/></label>
   <div className="api-token-row">
    <label>이름 (선택)<input maxLength={120} value={form.title} onChange={event=>setForm({...form,title:event.target.value})}/></label>
    <label>간격(분, 선택)<input type="number" min={5} max={10080} value={form.intervalMin} onChange={event=>setForm({...form,intervalMin:event.target.value})}/></label>
    <label>새 글 처리<select value={form.action} onChange={event=>setForm({...form,action:event.target.value as 'notify'|'agent'})}><option value="notify">알림만</option><option value="agent">에이전트가 요약</option></select></label>
   </div>
   <label>키워드 (선택, 쉼표로 구분 — 제목·요약에 하나라도 있는 글만)<input value={form.keywords} onChange={event=>setForm({...form,keywords:event.target.value})}/></label>
   {form.action==='agent'&&<label>요약 지시 (선택)<textarea rows={2} maxLength={2000} value={form.prompt} onChange={event=>setForm({...form,prompt:event.target.value})} placeholder="새 글을 항목마다 한 줄로 요약해 줘"/></label>}
   <button type="submit" disabled={add.isPending}>{add.isPending?'확인하는 중…':'피드 추가'}</button>
  </form></MacGroupItem></MacGroup>
  <MacGroup title={'등록된 피드'+(feeds.length?' '+feeds.length+'개':'')}>
   {list.isPending?<MacGroupItem><p role="status">불러오는 중…</p></MacGroupItem>:feeds.length?<MacTable caption="등록된 피드" columns={columns} rows={feeds} rowKey={feed=>feed.id}/>:<MacGroupItem><p>등록된 피드가 없습니다.</p></MacGroupItem>}
  </MacGroup>
  <MacGroup title="최근 항목">
   {items.data?.items.length?items.data.items.slice(0,30).map(item=><MacRow key={item.feedId+item.title+item.seenAt}
    label={safeHref(item.link)?<a href={safeHref(item.link)} target="_blank" rel="noreferrer noopener">{item.title||item.link}</a>:(item.title||'(제목 없음)')}
    description={<>{titleOf(item.feedId)} · {when(item.published??item.seenAt)}{item.baseline?' · 기존 글':item.announced?' · 알림':''}</>}/>)
    :<MacGroupItem><p>아직 항목이 없습니다.</p></MacGroupItem>}
  </MacGroup>
 </section>;
}
