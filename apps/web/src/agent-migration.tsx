import {useMemo,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {migrationCategoryLabels,migrationOutcomeLabels,migrationStatusLabels,type MigrationApplyInput,type MigrationApplyResult,type MigrationCategory,type MigrationConflictMode,type MigrationItem,type MigrationScan,type MigrationSourceScan} from '@agent-os/contracts/agent-migration';
import {api} from './api.ts';
import './agent-migration.css';

/*
 * 마이그레이션 tab of the 에이전트 window (external-agents.tsx): copies the settings of OpenClaw (~/.openclaw) and Hermes Agent
 * (~/.hermes) on this Mac into AgentOS (apps/control/src/agent-migration.ts). The scan only reads the source folders; the owner ticks
 * items, picks what happens on a conflict and runs it; each item reports its own result. Secret values are never shown here.
 */

const scanKey=['agent-migration-scan'] as const;
const categoryOrder:MigrationCategory[]=['credential','channel','document','automation','skill','mcp','setting'];
const messageOf=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다.';
const when=(value:string|null)=>value?new Date(value).toLocaleString('ko-KR'):'';
const modeLabel=(mode:MigrationConflictMode,category:MigrationCategory)=>mode==='skip'?'건너뛰기 (AgentOS 것 유지)':mode==='overwrite'?'덮어쓰기':category==='channel'?'합치기 (허용 목록 합침)':'둘 다 유지';
const selectable=(item:MigrationItem)=>item.status==='ready'||item.status==='conflict';
/** Ready items start ticked, except skills (a Hermes install ships dozens of bundled ones): those are picked per folder. */
const preselected=(item:MigrationItem)=>item.status==='ready'&&item.category!=='skill';

interface Choice {selected:boolean;conflict:MigrationConflictMode}

export function AgentMigrationPanel(){
 const cache=useQueryClient();
 const scan=useQuery({queryKey:scanKey,queryFn:()=>api<MigrationScan>('/api/agent-migration/scan'),retry:false,refetchOnWindowFocus:false});
 const [choices,setChoices]=useState<Record<string,Choice>>({});
 const [secrets,setSecrets]=useState<'copy'|'omit'>('copy');
 const [confirming,setConfirming]=useState(false);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState<string|null>(null);
 const [result,setResult]=useState<MigrationApplyResult|null>(null);
 const items=useMemo(()=>scan.data?.sources.flatMap(source=>source.items)??[],[scan.data]);
 const choice=(item:MigrationItem):Choice=>choices[item.id]??{selected:preselected(item),conflict:'skip'};
 const update=(ids:string[],change:Partial<Choice>)=>setChoices(current=>{const next={...current};for(const id of ids){const item=items.find(entry=>entry.id===id);if(item)next[id]={...choice(item),...change};}return next;});
 const chosen=items.filter(item=>selectable(item)&&choice(item).selected);
 const secretCount=chosen.filter(item=>item.secret).length;

 const run=async()=>{
  setBusy(true);setError(null);setResult(null);
  try{
   const body:MigrationApplyInput={secrets,items:chosen.map(item=>({id:item.id,fingerprint:item.fingerprint,...item.status==='conflict'?{conflict:choice(item).conflict}:{}}))};
   const done=await api<MigrationApplyResult>('/api/agent-migration/apply',body);
   setResult(done);setChoices({});setConfirming(false);
   await cache.invalidateQueries({queryKey:scanKey});
  }catch(reason){setError(messageOf(reason));}
  finally{setBusy(false);}
 };

 return <section className="agent-migration" aria-labelledby="agent-migration-heading">
  <div className="migration-row migration-intro">
   <div>
    <h2 id="agent-migration-heading">OpenClaw · Hermes 설정 가져오기</h2>
    <p>이 Mac에 있는 OpenClaw와 Hermes Agent의 모델 자격 증명, 채팅 채널, 지침·메모리 문서, 예약 작업, 스킬, MCP 서버를 AgentOS로 옮깁니다. 스캔은 원본 폴더를 <strong>읽기만</strong> 하며 원본은 바뀌지 않습니다. 채널·자동화·MCP 서버는 원본 에이전트와 겹쳐 실행되지 않도록 <strong>꺼진 상태로</strong> 저장됩니다.</p>
   </div>
   <button type="button" className="secondary" disabled={scan.isFetching||busy} onClick={()=>{setResult(null);void scan.refetch();}}>{scan.isFetching?'스캔 중…':'다시 스캔'}</button>
  </div>
  {scan.isPending&&<p role="status">원본 폴더를 읽는 중…</p>}
  {scan.error&&<p role="alert" className="migration-error">스캔하지 못했습니다: {messageOf(scan.error)}</p>}
  {scan.data&&<>
   <p className="migration-counts" role="status">가져올 수 있음 <strong>{scan.data.counts.ready}</strong> · 이미 가져옴 <strong>{scan.data.counts.imported}</strong> · 충돌 <strong>{scan.data.counts.conflict}</strong> · 지원 안 함 <strong>{scan.data.counts.unsupported}</strong> <small>({when(scan.data.generatedAt)} 기준)</small></p>
   <div className="migration-sources">
    {scan.data.sources.map(source=><SourceCard key={source.source} source={source} choice={choice} update={update} disabled={busy}/>)}
   </div>
   <div className="migration-run">
    <fieldset className="migration-secrets" disabled={busy}>
     <legend>비밀값(API 키·봇 토큰·MCP 환경 변수)</legend>
     <label><input type="radio" name="migration-secrets" checked={secrets==='copy'} onChange={()=>setSecrets('copy')}/> AgentOS 비공개 저장소로 복사 <small>값은 화면·로그에 나오지 않습니다</small></label>
     <label><input type="radio" name="migration-secrets" checked={secrets==='omit'} onChange={()=>setSecrets('omit')}/> 옮기지 않음 <small>허용 목록·일정 같은 나머지만 옮기고, 키는 AgentOS에서 직접 입력하거나 SecretRef(env:·file:·keychain:)로 연결</small></label>
    </fieldset>
    {!confirming
     ?<button type="button" disabled={busy||!chosen.length} onClick={()=>{setConfirming(true);setError(null);}}>선택한 {chosen.length}개 가져오기</button>
     :<div className="migration-confirm" role="group" aria-label="가져오기 확인">
      <p>{chosen.length}개 항목을 AgentOS로 옮깁니다{secretCount?<> (비밀값이 있는 항목 {secretCount}개{secrets==='omit'?', 비밀값은 옮기지 않음':''})</>:null}. 충돌 항목은 고른 방법대로 처리합니다. 원본은 바뀌지 않습니다.</p>
      <div className="migration-row"><button type="button" disabled={busy} onClick={()=>void run()}>{busy?'가져오는 중…':'실행'}</button><button type="button" className="secondary" disabled={busy} onClick={()=>setConfirming(false)}>취소</button></div>
     </div>}
    {error&&<p role="alert" className="migration-error">{error}</p>}
   </div>
  </>}
  {result&&<ResultList result={result}/>}
 </section>;
}

function SourceCard({source,choice,update,disabled}:{source:MigrationSourceScan;choice:(item:MigrationItem)=>Choice;update:(ids:string[],change:Partial<Choice>)=>void;disabled:boolean}){
 const groups=categoryOrder.map(category=>({category,items:source.items.filter(item=>item.category===category)})).filter(group=>group.items.length);
 return <article className="migration-source" data-source={source.source} aria-label={source.label}>
  <header className="migration-row">
   <h3>{source.label}</h3>
   <span className="migration-badge" data-detected={source.detected}>{source.detected?'감지됨':'없음'}</span>
  </header>
  <p className="migration-path">위치 <code>{source.root}</code></p>
  {!source.detected&&<p className="muted">이 Mac에서 {source.label} 폴더를 찾지 못했습니다.</p>}
  {source.paths.length>0&&<details className="migration-more"><summary>읽은 파일 {source.paths.length}개</summary><ul>{source.paths.map(path=><li key={path}><code>{path}</code></li>)}</ul></details>}
  {source.warnings.length>0&&<ul className="migration-warnings">{source.warnings.map(text=><li key={text}>{text}</li>)}</ul>}
  {groups.map(group=>{
   const open=group.items.filter(selectable);
   const all=open.length>0&&open.every(item=>choice(item).selected);
   return <details key={group.category} className="migration-group" open={group.category!=='skill'&&group.category!=='setting'}>
    <summary><strong>{migrationCategoryLabels[group.category]}</strong> <small>{group.items.length}개{open.length?' · 선택 '+open.filter(item=>choice(item).selected).length+'개':''}</small></summary>
    {open.length>1&&<label className="migration-all"><input type="checkbox" checked={all} disabled={disabled} onChange={event=>update(open.map(item=>item.id),{selected:event.target.checked})}/> 이 묶음 모두 선택</label>}
    <ul className="migration-items">{group.items.map(item=><ItemRow key={item.id} item={item} choice={choice(item)} update={update} disabled={disabled}/>)}</ul>
   </details>;
  })}
 </article>;
}

function ItemRow({item,choice,update,disabled}:{item:MigrationItem;choice:Choice;update:(ids:string[],change:Partial<Choice>)=>void;disabled:boolean}){
 const id='migration-'+item.id.replace(/[^A-Za-z0-9_-]/g,'_');
 return <li className="migration-item" data-status={item.status}>
  <div className="migration-item-head">
   <input id={id} type="checkbox" checked={selectable(item)&&choice.selected} disabled={disabled||!selectable(item)} onChange={event=>update([item.id],{selected:event.target.checked})}/>
   <label htmlFor={id}>{item.label}</label>
   <span className="migration-badge" data-status={item.status}>{migrationStatusLabels[item.status]}</span>
   {item.secret&&<span className="migration-badge" data-secret="true" title="비밀값은 화면에 표시하지 않습니다">비밀값 포함</span>}
  </div>
  <div className="migration-item-body">
   {item.detail&&<p>{item.detail}</p>}
   <p className="muted">→ {item.target}</p>
   {item.reason&&<p className="migration-reason">{item.reason}</p>}
   {item.status==='conflict'&&<label className="migration-mode">충돌 처리<select value={choice.conflict} disabled={disabled||!choice.selected} onChange={event=>update([item.id],{conflict:event.target.value as MigrationConflictMode})}>{item.conflictModes.map(mode=><option key={mode} value={mode}>{modeLabel(mode,item.category)}</option>)}</select></label>}
   {item.importedAt&&<p className="muted">가져온 때 {when(item.importedAt)}</p>}
   <p className="migration-path"><code>{item.sourcePath}</code></p>
  </div>
 </li>;
}

function ResultList({result}:{result:MigrationApplyResult}){
 return <section className="migration-result" aria-labelledby="migration-result-heading">
  <h3 id="migration-result-heading">결과</h3>
  <p role="status">{(Object.keys(migrationOutcomeLabels) as (keyof typeof migrationOutcomeLabels)[]).filter(key=>result.counts[key]).map(key=>migrationOutcomeLabels[key]+' '+result.counts[key]).join(' · ')||'처리한 항목이 없습니다.'}</p>
  <ul className="migration-items">{result.results.map(item=><li key={item.id} className="migration-item" data-outcome={item.outcome}>
   <div className="migration-item-head"><strong>{item.label}</strong><span className="migration-badge" data-outcome={item.outcome}>{migrationOutcomeLabels[item.outcome]}</span><small className="muted">{migrationCategoryLabels[item.category]} · {item.source==='openclaw'?'OpenClaw':'Hermes'}</small></div>
   {(item.message||item.ref)&&<div className="migration-item-body">{item.message&&<p>{item.message}</p>}{item.ref&&<p className="migration-path"><code>{item.ref}</code></p>}</div>}
  </li>)}</ul>
 </section>;
}
