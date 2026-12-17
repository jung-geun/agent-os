import {useId,useMemo,useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {ProjectList} from '@agent-os/contracts/projects';
import {parseToolRuleText,toolRuleScopeLabels,toolRuleText,type ToolRule,type ToolRuleEffect,type ToolRuleList,type ToolRuleScope} from '@agent-os/contracts/tool-permissions';
import {api} from './api.ts';
import {TrustedSitesSettings} from './trusted-sites-settings.tsx';
import './tool-permissions-settings.css';

/*
 * 설정 → 도구 허용 규칙 (apps/control/src/tool-permission-store.ts): the "항상 허용 / 항상 거절" rules the confirmation cards and the
 * owner made, with where they apply, how often they were used and when last. Search, add, edit, delete and switch allow ↔ deny.
 * The rules are the owner's alone (GET/POST/PUT/DELETE /api/tool-permissions).
 */
export const toolPermissionsQuery=queryOptions({queryKey:['tool-permissions'],queryFn:()=>api<ToolRuleList>('/api/tool-permissions')});
const sessionsQuery=queryOptions({queryKey:['native-agent','sessions','rule-scopes'],queryFn:()=>api<{items:{id:string;title:string;parentSessionId:string|null}[]}>('/api/native-agent/sessions')});
const projectsQuery=queryOptions({queryKey:['projects','rule-scopes'],queryFn:async()=>ProjectList.parse(await api('/api/projects'))});
const when=(value:string|null)=>{if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',{dateStyle:'short',timeStyle:'short'});};
const failure=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';
const effectLabel:Record<ToolRuleEffect,string>={allow:'허용',deny:'거부'};
const examples='exec(git log:*) · edit(/Users/me/project/**) · web_fetch(domain:example.com) · mcp__server__tool';

function scopeText(rule:ToolRule){
 if(rule.scope==='global')return '전역';
 return toolRuleScopeLabels[rule.scope]+(rule.scopeLabel?': '+rule.scopeLabel:rule.scopeId?' ('+rule.scopeId.slice(0,8)+')':'');
}

/** Scope fields of the add and edit forms: 전역, a conversation or a project picked from the lists. */
function ScopeFields({scope,scopeId,onScope,onScopeId,idBase}:{scope:ToolRuleScope;scopeId:string;onScope:(scope:ToolRuleScope)=>void;onScopeId:(id:string)=>void;idBase:string}){
 const sessions=useQuery({...sessionsQuery,enabled:scope==='session'}),projects=useQuery({...projectsQuery,enabled:scope==='project'});
 const choices=scope==='session'?(sessions.data?.items??[]).filter(item=>item.parentSessionId===null).map(item=>({id:item.id,label:item.title||item.id})):scope==='project'?(projects.data?.items??[]).map(item=>({id:item.id,label:item.name})):[];
 return <>
  <label htmlFor={idBase+'scope'}>범위
   <select id={idBase+'scope'} value={scope} onChange={event=>{onScope(event.target.value as ToolRuleScope);onScopeId('');}}>
    <option value="global">전역</option><option value="session">대화 하나</option><option value="project">프로젝트 하나</option>
   </select>
  </label>
  {scope!=='global'&&<label htmlFor={idBase+'target'}>{scope==='session'?'대화':'프로젝트'}
   <select id={idBase+'target'} value={scopeId} onChange={event=>onScopeId(event.target.value)} required>
    <option value="">{(scope==='session'?sessions:projects).isPending?'불러오는 중…':'선택하세요'}</option>
    {scopeId&&!choices.some(item=>item.id===scopeId)&&<option value={scopeId}>{scopeId}</option>}
    {choices.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
   </select>
  </label>}
 </>;
}

function AddRule({onDone}:{onDone:()=>void}){
 const cache=useQueryClient(),base=useId();
 const [text,setText]=useState(''),[effect,setEffect]=useState<ToolRuleEffect>('allow'),[scope,setScope]=useState<ToolRuleScope>('global'),[scopeId,setScopeId]=useState(''),[note,setNote]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const parsed=text.trim()?parseToolRuleText(text):null;
 async function submit(event:FormEvent){
  event.preventDefault();
  if(busy)return;
  setBusy(true);setError('');
  try{
   await api('/api/tool-permissions',{method:'POST',body:JSON.stringify({rule:text.trim(),effect,scope,...scope==='global'?{}:{scopeId},...note.trim()?{note:note.trim()}:{}})});
   await cache.invalidateQueries({queryKey:['tool-permissions']});
   onDone();
  }catch(caught){setError(failure(caught));}
  finally{setBusy(false);}
 }
 return <form className="tool-rules-form" onSubmit={submit} aria-label="규칙 추가">
  <label htmlFor={base+'rule'} className="tool-rules-wide">규칙
   <input id={base+'rule'} type="text" value={text} onChange={event=>setText(event.target.value)} placeholder="exec(npm test:*)" required maxLength={400} autoComplete="off" spellCheck={false}/>
   <small>{text.trim()&&!parsed?'읽을 수 없는 형식입니다. ':parsed?'→ '+toolRuleText(parsed)+' · ':''}예: {examples}</small>
  </label>
  <label htmlFor={base+'effect'}>효과
   <select id={base+'effect'} value={effect} onChange={event=>setEffect(event.target.value as ToolRuleEffect)}><option value="allow">항상 허용</option><option value="deny">항상 거부</option></select>
  </label>
  <ScopeFields scope={scope} scopeId={scopeId} onScope={setScope} onScopeId={setScopeId} idBase={base}/>
  <label htmlFor={base+'note'} className="tool-rules-wide">메모 (선택)
   <input id={base+'note'} type="text" value={note} onChange={event=>setNote(event.target.value)} maxLength={200}/>
  </label>
  {error&&<p className="error tool-rules-wide" role="alert">{error}</p>}
  <div className="tool-rules-form-actions tool-rules-wide">
   <button type="button" className="secondary" onClick={onDone}>취소</button>
   <button type="submit" disabled={busy||!parsed||scope!=='global'&&!scopeId}>{busy?'추가하는 중…':'추가'}</button>
  </div>
 </form>;
}

function EditRule({rule,onDone}:{rule:ToolRule;onDone:()=>void}){
 const cache=useQueryClient(),base=useId();
 const [text,setText]=useState(toolRuleText(rule)),[scope,setScope]=useState<ToolRuleScope>(rule.scope),[scopeId,setScopeId]=useState(rule.scopeId??''),[note,setNote]=useState(rule.note??'');
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 async function submit(event:FormEvent){
  event.preventDefault();
  if(busy)return;
  setBusy(true);setError('');
  try{
   await api('/api/tool-permissions/'+encodeURIComponent(rule.id),{method:'PUT',body:JSON.stringify({rule:text.trim(),scope,scopeId:scope==='global'?null:scopeId,note:note.trim()})});
   await cache.invalidateQueries({queryKey:['tool-permissions']});
   onDone();
  }catch(caught){setError(failure(caught));}
  finally{setBusy(false);}
 }
 return <form className="tool-rules-form" onSubmit={submit} aria-label={'규칙 편집: '+toolRuleText(rule)}>
  <label htmlFor={base+'rule'} className="tool-rules-wide">규칙
   <input id={base+'rule'} type="text" value={text} onChange={event=>setText(event.target.value)} required maxLength={400} autoComplete="off" spellCheck={false}/>
  </label>
  <ScopeFields scope={scope} scopeId={scopeId} onScope={setScope} onScopeId={setScopeId} idBase={base}/>
  <label htmlFor={base+'note'} className="tool-rules-wide">메모
   <input id={base+'note'} type="text" value={note} onChange={event=>setNote(event.target.value)} maxLength={200}/>
  </label>
  {error&&<p className="error tool-rules-wide" role="alert">{error}</p>}
  <div className="tool-rules-form-actions tool-rules-wide">
   <button type="button" className="secondary" onClick={onDone}>취소</button>
   <button type="submit" disabled={busy||!parseToolRuleText(text)||scope!=='global'&&!scopeId}>{busy?'저장하는 중…':'저장'}</button>
  </div>
 </form>;
}

function RuleRow({rule}:{rule:ToolRule}){
 const cache=useQueryClient();
 const [editing,setEditing]=useState(false),[confirming,setConfirming]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function act(work:()=>Promise<unknown>){
  if(busy)return;
  setBusy(true);setError('');
  try{await work();await cache.invalidateQueries({queryKey:['tool-permissions']});}
  catch(caught){setError(failure(caught));}
  finally{setBusy(false);setConfirming(false);}
 }
 const text=toolRuleText(rule);
 if(editing)return <li className="tool-rules-item" data-editing><EditRule rule={rule} onDone={()=>setEditing(false)}/></li>;
 return <li className="tool-rules-item" data-effect={rule.effect}>
  <div className="tool-rules-main">
   <span className="tool-rules-effect" data-effect={rule.effect}>{effectLabel[rule.effect]}</span>
   <code className="tool-rules-text">{text}</code>
  </div>
  <dl className="tool-rules-meta">
   <div><dt>범위</dt><dd>{scopeText(rule)}</dd></div>
   <div><dt>사용</dt><dd>{rule.uses.toLocaleString('ko-KR')}회</dd></div>
   <div><dt>마지막 사용</dt><dd>{when(rule.lastUsedAt)}</dd></div>
   <div><dt>만든 사람</dt><dd title={when(rule.createdAt)}>{rule.createdBy}</dd></div>
   {rule.note&&<div className="tool-rules-note"><dt>메모</dt><dd>{rule.note}</dd></div>}
  </dl>
  <div className="tool-rules-actions">
   <button type="button" className="secondary" disabled={busy} onClick={()=>void act(()=>api('/api/tool-permissions/'+encodeURIComponent(rule.id),{method:'PUT',body:JSON.stringify({effect:rule.effect==='allow'?'deny':'allow'})}))}
    aria-label={(rule.effect==='allow'?'거부로 바꾸기: ':'허용으로 바꾸기: ')+text}>{rule.effect==='allow'?'거부로 전환':'허용으로 전환'}</button>
   <button type="button" className="secondary" disabled={busy} onClick={()=>setEditing(true)} aria-label={'편집: '+text}>편집</button>
   {confirming
    ?<><button type="button" className="danger" disabled={busy} onClick={()=>void act(()=>api('/api/tool-permissions/'+encodeURIComponent(rule.id),{method:'DELETE'}))} aria-label={'삭제 확인: '+text}>정말 삭제</button>
     <button type="button" className="secondary" onClick={()=>setConfirming(false)}>취소</button></>
    :<button type="button" className="secondary" disabled={busy} onClick={()=>setConfirming(true)} aria-label={'삭제: '+text}>삭제</button>}
  </div>
  {error&&<p className="error" role="alert">{error}</p>}
 </li>;
}

export function ToolPermissionsSettings(){
 const list=useQuery(toolPermissionsQuery),base=useId();
 const [search,setSearch]=useState(''),[effect,setEffect]=useState<'all'|ToolRuleEffect>('all'),[adding,setAdding]=useState(false);
 const rules=useMemo(()=>{
  const needle=search.trim().toLowerCase();
  return (list.data?.rules??[]).filter(rule=>(effect==='all'||rule.effect===effect)&&(!needle||[toolRuleText(rule),rule.scopeLabel??'',rule.createdBy,rule.note??''].some(value=>value.toLowerCase().includes(needle))))
   .sort((a,b)=>(a.effect===b.effect?0:a.effect==='deny'?-1:1)||(b.lastUsedAt??b.createdAt).localeCompare(a.lastUsedAt??a.createdAt));
 },[list.data,search,effect]);
 return <section className="tool-rules" aria-labelledby={base+'title'}>
  <header className="tool-rules-head">
   <h3 id={base+'title'}>도구 허용 규칙</h3>
   <p>확인 카드의 <strong>항상 허용</strong>이 만든 규칙과 직접 만든 규칙입니다. 판정 순서: 거부 규칙 → 허용 규칙 → 확인 카드. 규칙은 소유자·관리자 실행에만 적용되고(거부 규칙은 모든 실행), 설정 변경·업그레이드·원격 작업·터미널과 비밀 경로를 읽은 뒤의 송신은 규칙과 관계없이 매번 확인합니다.</p>
   {list.data&&<p className="tool-rules-readonly">읽기 전용 명령(ls, git status/log/diff …) 자동 허용: <strong>{list.data.readOnlyCommands?'켜짐':'꺼짐'}</strong> <small>(AgentOS 설정 safety.readOnlyCommands)</small></p>}
  </header>
  <div className="tool-rules-toolbar">
   <label htmlFor={base+'search'} className="tool-rules-search">검색
    <input id={base+'search'} type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="git, example.com, 대화 이름…"/>
   </label>
   <label htmlFor={base+'effect'}>보기
    <select id={base+'effect'} value={effect} onChange={event=>setEffect(event.target.value as typeof effect)}><option value="all">전체</option><option value="allow">허용</option><option value="deny">거부</option></select>
   </label>
   <button type="button" onClick={()=>setAdding(value=>!value)} aria-expanded={adding}>규칙 추가</button>
  </div>
  {adding&&<AddRule onDone={()=>setAdding(false)}/>}
  {list.isPending&&<p role="status">불러오는 중…</p>}
  {list.error&&<p className="error" role="alert">{failure(list.error)}</p>}
  {list.data&&(rules.length
   ?<ul className="tool-rules-list" aria-label={'규칙 '+rules.length+'개'}>{rules.map(rule=><RuleRow key={rule.id} rule={rule}/>)}</ul>
   :<p className="tool-rules-empty">{list.data.rules.length?'검색에 맞는 규칙이 없습니다.':'아직 규칙이 없습니다. 확인 카드에서 항상 허용을 고르거나 규칙 추가로 만드세요.'}</p>)}
  <p className="tool-rules-hint">채팅에서는 <code>/permissions</code>로 목록을 보고 <code>/permissions rm &lt;id&gt;</code>로 지웁니다. CLI: <code>agentos permissions list|add|rm</code>.</p>
  <TrustedSitesSettings/>
 </section>;
}
