import {useEffect,useId,useState,type FormEvent} from 'react';
import {queryOptions,useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {autoModeBlockedLabel,autoModeDefaults,autoModeDefaultsToken,autoModeSectionInfo,autoModeSections,autoModeWarning,type AutoModeBlocked,type AutoModeCritique,type AutoModeDraft,type AutoModeSection,type AutoModeSettings,type AutoModeView} from '@agent-os/contracts/auto-mode';
import {api} from './api.ts';
import {errorText,whenShort} from './format.ts';
import './tool-permissions-settings.css';
import './auto-mode-settings.css';

/*
 * 설정 → 자동 모드 분류기 (apps/control/src/auto-mode.ts, docs/auto-mode.md): the switch (off by default), the owner's four prose lists,
 * the setup draft, the critique, and 최근 차단 with approve-once-and-retry. The owner's alone (/api/auto-mode).
 */
export const autoModeQuery=queryOptions({queryKey:['auto-mode'],queryFn:()=>api<AutoModeView>('/api/auto-mode')});
const post=<T,>(path:string,body:unknown={})=>api<T>('/api/auto-mode'+path,body);
const textOf=(settings:AutoModeSettings,section:AutoModeSection)=>(settings[section]??[autoModeDefaultsToken]).join('\n');
const linesOf=(text:string)=>text.split('\n').map(line=>line.trim()).filter(Boolean);
type Texts=Record<AutoModeSection,string>;
const textsOf=(settings:AutoModeSettings)=>Object.fromEntries(autoModeSections.map(section=>[section,textOf(settings,section)])) as Texts;

function Lists({view,onSaved}:{view:AutoModeView;onSaved:(view:AutoModeView)=>void}){
 const base=useId(),[texts,setTexts]=useState(()=>textsOf(view.settings)),[confirming,setConfirming]=useState(false);
 const stored=textsOf(view.settings),changed=autoModeSections.some(section=>linesOf(texts[section]).join('\n')!==stored[section]);
 const key=JSON.stringify(stored);
 useEffect(()=>{setTexts(JSON.parse(key) as Texts);},[key]);
 const save=useMutation({mutationFn:()=>{
  // A list that is just the built-in one is left out, so it follows later versions.
  const own=Object.fromEntries(autoModeSections.flatMap(section=>{const list=linesOf(texts[section]);return list.length===1&&list[0]===autoModeDefaultsToken?[]:[[section,list]];}));
  return api<AutoModeView>('/api/auto-mode',{enabled:view.settings.enabled,classifyAllShell:view.settings.classifyAllShell,...own},'PUT');
 },onSuccess:onSaved});
 const reset=useMutation({mutationFn:()=>post<AutoModeView>('/reset'),onSuccess:next=>{setConfirming(false);onSaved(next);}});
 const critique=useMutation({mutationFn:()=>post<AutoModeCritique>('/critique')});
 return <form className="tool-rules-form auto-mode-lists" aria-label="자동 모드 목록 편집" onSubmit={(event:FormEvent)=>{event.preventDefault();save.mutate();}}>
  <p className="tool-rules-wide auto-mode-text">한 줄에 한 항목, 문장으로 적습니다. <code>{autoModeDefaultsToken}</code> 줄은 기본 항목이 들어갈 자리입니다. 순서: 거부 규칙과 확인을 요구하는 훅 → 하드 차단 → 대화에서 정한 경계 → 소프트 차단 → 허용 → 콕 집어 시킨 말.</p>
  {autoModeSections.map(section=>{
   const list=linesOf(texts[section]);
   return <div key={section} className="tool-rules-wide auto-mode-list">
    <label htmlFor={base+section}>{autoModeSectionInfo[section].label} ({section})
     <textarea id={base+section} rows={Math.min(12,Math.max(3,list.length+1))} value={texts[section]} spellCheck={false} aria-describedby={base+section+'-help'} onChange={event=>setTexts(now=>({...now,[section]:event.target.value}))}/>
    </label>
    <small id={base+section+'-help'}>{autoModeSectionInfo[section].description}</small>
    {!list.includes(autoModeDefaultsToken)&&<p className="auto-mode-missing" role="status">기본 항목이 빠져 있습니다. 함께 쓰려면 <code>{autoModeDefaultsToken}</code> 줄을 넣으세요.</p>}
    <details><summary>기본 항목 {autoModeDefaults[section].length}개 보기</summary><ul>{autoModeDefaults[section].map(item=><li key={item}>{item}</li>)}</ul></details>
   </div>;
  })}
  {(save.error??reset.error??critique.error)&&<p className="error tool-rules-wide" role="alert">{errorText(save.error??reset.error??critique.error)}</p>}
  {save.isSuccess&&!changed&&<p className="tool-rules-wide auto-mode-text" role="status">저장했습니다. 다음 도구 호출부터 적용됩니다.</p>}
  {critique.data&&<div className="tool-rules-wide auto-mode-critique" role="status">
   {critique.data.notes.length>0&&<ul>{critique.data.notes.map(note=><li key={note}>{note}</li>)}</ul>}
   {critique.data.review&&<p>{critique.data.review}</p>}
   {critique.data.problem&&<p>{critique.data.problem}</p>}
  </div>}
  <div className="tool-rules-form-actions tool-rules-wide">
   {confirming
    ?<><button type="button" className="danger" disabled={reset.isPending} onClick={()=>reset.mutate()}>정말 기본값으로 (분류기도 꺼짐)</button><button type="button" className="secondary" onClick={()=>setConfirming(false)}>취소</button></>
    :<button type="button" className="secondary" onClick={()=>setConfirming(true)}>기본값으로</button>}
   <button type="button" className="secondary" disabled={critique.isPending||changed} title="작은 모델이 직접 적은 항목을 검토합니다 (플랜 사용량을 씀)" onClick={()=>critique.mutate()}>{critique.isPending?'검토하는 중…':'항목 검토'}</button>
   <button type="button" className="secondary" disabled={!changed||save.isPending} onClick={()=>setTexts(stored)}>되돌리기</button>
   <button type="submit" disabled={!changed||save.isPending}>{save.isPending?'저장하는 중…':'저장'}</button>
  </div>
 </form>;
}

function Setup({onSaved}:{onSaved:(view:AutoModeView)=>void}){
 const base=useId(),[cwd,setCwd]=useState('');
 const draft=useMutation({mutationFn:()=>post<AutoModeDraft>('/setup',cwd.trim()?{cwd:cwd.trim()}:{})});
 const accept=useMutation({mutationFn:(id:string)=>post<AutoModeView>('/setup/'+id+'/accept'),onSuccess:next=>{draft.reset();onSaved(next);}});
 return <section className="auto-mode-setup" aria-labelledby={base+'title'}>
  <h4 id={base+'title'}>환경 초안 만들기</h4>
  <p className="auto-mode-text">git 원격, 프로젝트의 파일 이름, 에이전트가 실행한 명령의 이름만 봅니다. 메시지와 파일 내용은 읽지 않습니다. 초안은 받아들인 뒤에만 저장됩니다.</p>
  <form className="tool-rules-toolbar" onSubmit={event=>{event.preventDefault();draft.mutate();}}>
   <label htmlFor={base+'cwd'} className="tool-rules-search">프로젝트 폴더 (비우면 에이전트 작업 공간)<input id={base+'cwd'} value={cwd} placeholder="/Users/me/project" spellCheck={false} onChange={event=>setCwd(event.target.value)}/></label>
   <button type="submit" className="secondary" disabled={draft.isPending}>{draft.isPending?'만드는 중…':'초안 만들기'}</button>
  </form>
  {(draft.error??accept.error)&&<p className="error" role="alert">{errorText(draft.error??accept.error)}</p>}
  {draft.data&&<div className="auto-mode-draft" role="status">
   {draft.data.entries.length?<ul>{draft.data.entries.map(item=><li key={item}>{item}</li>)}</ul>:<p>초안을 만들 단서를 찾지 못했습니다.</p>}
   <small>읽은 것: {draft.data.read.join(', ')}</small>
   <div className="tool-rules-actions">
    {draft.data.entries.length>0&&<button type="button" disabled={accept.isPending} onClick={()=>accept.mutate(draft.data.id)}>환경 목록에 더하기</button>}
    <button type="button" className="secondary" onClick={()=>draft.reset()}>버리기</button>
   </div>
  </div>}
 </section>;
}

function Blocked({item,enabled,onSaved}:{item:AutoModeBlocked;enabled:boolean;onSaved:(view:AutoModeView)=>void}){
 const base=useId(),cache=useQueryClient(),[adding,setAdding]=useState<'allow'|'environment'|null>(null),[text,setText]=useState('');
 const approve=useMutation({mutationFn:()=>post('/blocked/'+item.id+'/approve'),onSuccess:()=>cache.invalidateQueries({queryKey:['auto-mode']})});
 const add=useMutation({mutationFn:()=>post<AutoModeView>('/entries',{section:adding,text:text.trim()}),onSuccess:next=>{setAdding(null);setText('');onSaved(next);}});
 const open=(section:'allow'|'environment')=>setAdding(now=>now===section?null:section);
 return <li className="tool-rules-item">
  <div className="tool-rules-main"><span className="tool-rules-effect" data-effect="deny">{item.state==='used'?'다시 실행함':item.state==='approved'?'승인함':'차단'}</span><strong className="auto-mode-rule">{autoModeBlockedLabel(item)}</strong></div>
  <p className="auto-mode-text">{item.reason}</p>
  <pre className="auto-mode-call" tabIndex={0} aria-label={'막은 호출: '+item.call.tool}>{item.call.input}</pre>
  <dl className="tool-rules-meta">
   <div><dt>도구</dt><dd>{item.tool}</dd></div><div><dt>시각</dt><dd>{whenShort(item.at)}</dd></div>
   <div><dt>대화</dt><dd>{item.sessionTitle??item.sessionId.slice(0,8)}</dd></div>
   {item.call.redacted&&<div><dt>비밀 값</dt><dd>가려서 표시</dd></div>}
  </dl>
  <div className="tool-rules-actions">
   <button type="button" className="secondary" disabled={!enabled||item.state!=='blocked'||approve.isPending} onClick={()=>approve.mutate()}>한 번 승인하고 다시 시도</button>
   <button type="button" className="secondary" aria-expanded={adding==='allow'} onClick={()=>open('allow')}>허용 항목 추가</button>
   <button type="button" className="secondary" aria-expanded={adding==='environment'} onClick={()=>open('environment')}>환경에 추가</button>
  </div>
  {adding&&<form className="tool-rules-form" aria-label={autoModeSectionInfo[adding].label+' 항목 추가'} onSubmit={event=>{event.preventDefault();add.mutate();}}>
   <label htmlFor={base+'text'} className="tool-rules-wide">{adding==='allow'?'앞으로 괜찮은 일':'믿는 대상'}
    <input id={base+'text'} value={text} maxLength={600} autoFocus onChange={event=>setText(event.target.value)} placeholder={adding==='allow'?'빌드 서버의 /srv/old-builds 정리: 매일 다시 만들어지는 폴더입니다':'신뢰하는 컴퓨터: 빌드 서버 build-box의 /srv/builds'}/>
    {adding==='allow'&&item.section==='hard_deny'&&<small>하드 차단은 허용 항목으로 풀리지 않습니다.</small>}
   </label>
   <div className="tool-rules-form-actions tool-rules-wide"><button type="submit" disabled={!text.trim()||add.isPending}>추가</button></div>
  </form>}
  {(approve.error??add.error)&&<p className="error" role="alert">{errorText(approve.error??add.error)}</p>}
 </li>;
}

export function AutoModeSettingsPage(){
 const view=useQuery(autoModeQuery),cache=useQueryClient(),base=useId();
 const saved=(next:AutoModeView)=>cache.setQueryData(autoModeQuery.queryKey,next);
 const change=useMutation({mutationFn:(settings:Partial<AutoModeSettings>)=>api<AutoModeView>('/api/auto-mode',{...view.data!.settings,...settings},'PUT'),onSuccess:saved});
 const data=view.data;
 return <section className="tool-rules auto-mode" aria-labelledby={base+'title'}>
  <header className="tool-rules-head">
   <h3 id={base+'title'}>자동 모드 분류기</h3>
   <p>권한 모드가 <strong>자동</strong>일 때, 확인 카드가 뜰 호출의 일부를 작은 모델이 먼저 판단합니다. 허용이면 바로 실행하고, 차단이면 실행하지 않고 아래 <strong>최근 차단</strong>에 남깁니다. 답이 없거나 분명하지 않으면 전처럼 카드가 뜹니다.</p>
   <p className="auto-mode-warning">{autoModeWarning}</p>
   <p><small>소유자의 실행에서만, 훅이나 권한 모드가 따로 요구한 확인이 아닐 때만 판단합니다. 외부 내용이나 비밀 경로를 읽은 실행, 설정·원격 관리 도구, 거부 규칙과 계획 모드는 이 설정과 관계없이 그대로입니다. 그래서 지금 대신 판단하는 카드는 주로 개발 컴퓨터의 작업 루트 밖을 건드리는 명령입니다.</small></p>
  </header>
  {view.isPending&&<p role="status">불러오는 중…</p>}
  {view.error&&<p className="error" role="alert">{errorText(view.error)}</p>}
  {data&&<>
   {data.problem&&<p className="error" role="alert">{data.problem}</p>}
   <div className="auto-mode-switches">
    <label><input type="checkbox" checked={data.settings.enabled} disabled={change.isPending} onChange={event=>change.mutate({enabled:event.target.checked})}/> 분류기 사용 <small>(기본 꺼짐)</small></label>
    <label><input type="checkbox" checked={data.settings.classifyAllShell} disabled={change.isPending} onChange={event=>change.mutate({classifyAllShell:event.target.checked})}/> 자동 모드에서 셸 허용 규칙 멈추기 <small>(classifyAllShell · 항상 허용한 명령도 다시 확인합니다)</small></label>
   </div>
   {change.error&&<p className="error" role="alert">{errorText(change.error)}</p>}
   <section className="auto-mode-blocked" aria-labelledby={base+'blocked'}>
    <h4 id={base+'blocked'}>최근 차단</h4>
    {data.blocked.length?<ul className="tool-rules-list">{data.blocked.map(item=><Blocked key={item.id} item={item} enabled={data.settings.enabled} onSaved={saved}/>)}</ul>:<p className="tool-rules-empty">막은 호출이 없습니다.</p>}
   </section>
   <Lists view={data} onSaved={saved}/>
   <Setup onSaved={saved}/>
  </>}
  <p className="tool-rules-hint">채팅·TUI에서는 <code>/permissions auto</code>, <code>/permissions blocked</code>. CLI: <code>agentos auto-mode defaults|config|critique|reset</code>.</p>
 </section>;
}
