import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {
 AgentVaultEmbedStatus,AgentVaultUpdateStatus,AgentVaultWikiLint,AgentVaultWikiLintStatus,
 type AgentVaultAutoUpdate,type AgentVaultUpdateJob,
} from '@agent-os/contracts/agent-vault-update';
import {api} from './api.ts';
import {when} from './format.ts';

/*
 * Agent Vault 앱 › 상태 (apps/control/src/agent-vault-updater.ts, agent-vault-maintenance.ts, docs/agent-vault.md):
 *  - Agent Vault 업데이트: installed and newest version, update/install, rollback, automatic update (off/notify/apply);
 *  - 임베딩: provider, model, endpoint and how many memories have a vector; "임베딩 다시 만들기" in the background; the Neural Engine
 *    server advice on macOS 27+;
 *  - 위키 점검: the wiki lint of Agent Vault 1.4+ (report only).
 */
const base='/api/agent-vault';
const jobStates:Record<AgentVaultUpdateJob['state'],string>={running:'진행 중',succeeded:'완료',failed:'실패','rolled-back':'되돌림'};
const jobKinds:Record<AgentVaultUpdateJob['kind'],string>={install:'설치',update:'업데이트',rollback:'되돌리기'};
const autoLabels:Record<AgentVaultAutoUpdate,string>={off:'확인 안 함',notify:'알림만 (기본)',apply:'자동 설치'};
const severity:Record<string,string>={error:'오류',warn:'경고',info:'알림'};
const errorText=(reason:unknown)=>reason instanceof Error?reason.message:'처리하지 못했습니다.';

function useWork(keys:readonly (readonly string[])[]){
 const cache=useQueryClient();
 const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');
 async function work(task:()=>Promise<string>){
  setBusy(true);setError('');setNotice('');
  try{setNotice(await task());}catch(reason){setError(errorText(reason));}
  finally{setBusy(false);await Promise.all(keys.map(key=>cache.invalidateQueries({queryKey:[...key]})));}
 }
 return {busy,error,notice,work};
}

/** Agent Vault 업데이트: also shown when the bundle is missing (then the button installs it). */
export function VaultUpdatePanel(){
 const status=useQuery({queryKey:['agent-vault','update'],queryFn:async()=>AgentVaultUpdateStatus.parse(await api(base+'/update')),
  refetchInterval:query=>query.state.data?.job?.state==='running'?1500:false});
 const {busy,error,notice,work}=useWork([['agent-vault','update'],['agent-vault','status'],['agent-vault','embed']]);
 const data=status.data,running=data?.job?.state==='running';
 const installed=data?.installed;
 const update=(reinstall=false)=>work(async()=>{await api(base+'/update/apply',reinstall?{reinstall:true}:{});return installed?.found?'업데이트를 시작했습니다. 진행 상황이 아래에 표시됩니다.':'설치를 시작했습니다.';});
 const rollback=()=>work(async()=>{await api(base+'/update/rollback',{});return '이전 번들로 되돌리기를 시작했습니다.';});
 const check=()=>work(async()=>{const next=AgentVaultUpdateStatus.parse(await api(base+'/update/check',{}));return next.checkError?'확인하지 못했습니다: '+next.checkError:next.updateAvailable?'새 버전 '+next.latest?.version+'이 있습니다.':'최신 버전입니다.';});
 const setAuto=(value:AgentVaultAutoUpdate)=>work(async()=>{await api(base+'/update/settings',{autoUpdate:value},'PUT');return '자동 업데이트를 "'+autoLabels[value]+'"(으)로 저장했습니다.';});
 return <section aria-labelledby="vault-update-heading" className="vault-update">
  <div className="vault-section-head"><h2 id="vault-update-heading">Agent Vault 업데이트</h2>
   <div className="vault-form-actions">
    <button type="button" disabled={busy||running} onClick={()=>void check()}>지금 확인</button>
    {data&&(data.updateAvailable||!installed?.found)&&<button type="button" disabled={busy||running} onClick={()=>void update()}>{installed?.found?data.latest?data.latest.version+'(으)로 업데이트':'업데이트':'최신 버전 설치'}</button>}
    {data&&installed?.found&&!installed.managed&&!data.updateAvailable&&<button type="button" disabled={busy||running} onClick={()=>void update(true)} title="직접 복사한 번들을 검증된 릴리스로 바꿉니다">검증된 릴리스로 다시 설치</button>}
    {data&&data.backups.length>0&&<button type="button" disabled={busy||running} onClick={()=>void rollback()}>되돌리기 ({data.backups[0]!.version??data.backups[0]!.name})</button>}
   </div></div>
  <p className="muted">AgentOS가 <code>tools/agent-vault</code>의 스킬 번들을 관리합니다. 업데이트는 GitHub 릴리스 아카이브를 받아 태그 커밋을 확인하고, 임시 vault에서 새 MCP 서버를 시험한 뒤 바꿉니다. 이전 번들은 2개까지 보관하고, 진행 중인 기억 호출은 끝날 때까지 기다린 뒤 다음 호출부터 새 버전을 씁니다. 실패하면 이전 번들로 되돌립니다.</p>
  {status.error&&<p role="alert" className="error">{errorText(status.error)}</p>}{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {data&&<>
   {data.updateAvailable&&installed?.found&&<p role="status" className="vault-banner">새 버전 <strong>{data.latest?.version}</strong>이 있습니다(설치 {installed.version??'알 수 없음'}).</p>}
   {data.restartNeeded&&<p role="status" className="vault-banner">설치했습니다. Agent Vault 플러그인을 껐다 켜거나(설정 › 플러그인) Control을 다시 시작하면 기본 저장소로 연결됩니다.</p>}
   <dl className="facts">
    <dt>설치 버전</dt><dd>{installed?.found?installed.version??'알 수 없음':'설치되어 있지 않음'}{installed?.managed?<> · AgentOS가 {when(installed.managed.installedAt,{keepRaw:false})}에 설치{installed.managed.commit&&<> · 커밋 <code>{installed.managed.commit.slice(0,12)}</code></>}</>:installed?.found?' · 직접 복사한 번들':''}</dd>
    <dt>사용 중</dt><dd>{data.active.path?<>{data.active.version??'다음 호출 때 연결'}{!data.active.managedFolder&&<> · 다른 위치 <code>{data.active.path}</code></>}</>:'연결된 Agent Vault 없음'}</dd>
    <dt>최신 릴리스</dt><dd>{data.latest?<>{data.latest.url?<a href={data.latest.url} target="_blank" rel="noreferrer">{data.latest.tag}</a>:data.latest.tag}{data.latest.publishedAt&&' · '+data.latest.publishedAt.slice(0,10)}</>:'모름'} · 확인 {when(data.checkedAt,{keepRaw:false})}{data.checkError&&<span className="error"> · 확인 실패: {data.checkError}</span>}</dd>
    <dt>자동 업데이트</dt><dd><label className="visually-hidden" htmlFor="vault-auto-update">자동 업데이트</label>
     <select id="vault-auto-update" value={data.settings.autoUpdate} disabled={busy} onChange={event=>void setAuto(event.target.value as AgentVaultAutoUpdate)}>
      {(Object.keys(autoLabels) as AgentVaultAutoUpdate[]).map(value=><option key={value} value={value}>{autoLabels[value]}</option>)}</select> (설정 <code>agentVault.autoUpdate</code>)</dd>
    {data.job&&<><dt>마지막 작업</dt><dd>{jobKinds[data.job.kind]} {data.job.from??'없음'} → {data.job.to??'?'} · <span className="badge">{jobStates[data.job.state]}</span>{data.job.state==='running'?<> · {data.job.step}…</>:<> · {when(data.job.finishedAt,{keepRaw:false})}</>}{data.job.detail&&<> — {data.job.detail}</>}
     {data.job.archive&&<div className="muted">sha256 <code>{data.job.archive.sha256.slice(0,16)}…</code> · {Math.round(data.job.archive.bytes/1024)} KiB · {data.job.archive.source}</div>}</dd></>}
    {data.backups.length>0&&<><dt>보관한 이전 번들</dt><dd>{data.backups.map(item=>item.name+(item.version?' ('+item.version+')':'')).join(', ')}</dd></>}
   </dl>
   {data.notes.length>0&&<ul className="vault-checks">{data.notes.map(note=><li key={note}>{note}</li>)}</ul>}
   {data.latest?.notes&&data.updateAvailable&&<details><summary>{data.latest.tag} 릴리스 노트</summary><pre className="vault-release-notes">{data.latest.notes}</pre></details>}
  </>}
 </section>;
}

/** 임베딩: what the vault's similar search ranks with, and "임베딩 다시 만들기". */
export function VaultEmbeddingPanel(){
 const status=useQuery({queryKey:['agent-vault','embed'],queryFn:async()=>AgentVaultEmbedStatus.parse(await api(base+'/embed')),
  refetchInterval:query=>query.state.data?.job?.state==='running'?2000:false});
 const {busy,error,notice,work}=useWork([['agent-vault','embed']]);
 const data=status.data,embedding=data?.embedding??null,job=data?.job??null,running=job?.state==='running';
 const ratio=embedding&&embedding.coverage.total?Math.round(embedding.coverage.embedded/embedding.coverage.total*100):null;
 const start=()=>work(async()=>{await api(base+'/embed/run',{});return '임베딩을 다시 만들기 시작했습니다. 기억이 많으면 몇 분 걸립니다.';});
 return <section aria-labelledby="vault-embed-heading" className="vault-embedding">
  <div className="vault-section-head"><h2 id="vault-embed-heading">임베딩 (비슷한 내용 검색)</h2>
   <button type="button" disabled={busy||running||!embedding} onClick={()=>void start()}>{running?'만드는 중…':'임베딩 다시 만들기'}</button></div>
  <p className="muted">Agent Vault 1.4부터 auto 임베딩 검색은 범위 안의 모든 활성 기억에 벡터가 있을 때만 임베딩으로 순위를 매기고, 아니면 최근 500개를 문자 유사도로 찾습니다. 업데이트 뒤나 임베딩 모델이 바뀐 뒤 한 번 다시 만드세요(이미 최신인 벡터는 건너뜁니다).</p>
  {status.error&&<p role="alert" className="error">{errorText(status.error)}</p>}{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {data&&<dl className="facts">
   <dt>설정</dt><dd>{embedding?<>{embedding.provider}{embedding.available?' · 사용 가능':' · 서버 없음'}{embedding.reason&&!embedding.available&&<> ({embedding.reason})</>}</>:'Agent Vault 없음'}</dd>
   {embedding?.model&&<><dt>모델</dt><dd><code>{embedding.model}</code>{embedding.endpoint&&<> · <code>{embedding.endpoint}</code></>}</dd></>}
   {embedding&&<><dt>벡터가 있는 기억</dt><dd>{embedding.coverage.embedded} / {embedding.coverage.total}{ratio!==null&&' ('+ratio+'%)'} <span className="muted">(기본 프로젝트와 전역의 활성 기억)</span></dd></>}
   {data.vectors&&<><dt>저장된 벡터</dt><dd>{data.vectors}</dd></>}
   {job&&<><dt>다시 만들기</dt><dd><span className="badge">{job.state==='running'?'진행 중':job.state==='succeeded'?'완료':'실패'}</span> 범위 {job.scopes.done}/{job.scopes.total}{job.current&&<> · 지금 <code>{job.current}</code></>} · 만든 벡터 {job.embedded}{job.remaining?' · 남음 '+job.remaining:''}{job.finishedAt&&' · '+when(job.finishedAt,{keepRaw:false})}{job.detail&&<> — {job.detail}</>}
    {running&&<progress max={job.scopes.total} value={job.scopes.done} aria-label="임베딩 진행"/>}</dd></>}
  </dl>}
  {data?.neuralEngine.hint&&<p role="note" className="vault-banner">{data.neuralEngine.hint}</p>}
 </section>;
}

/** 위키 점검 (Agent Vault 1.4+ `tidy` wiki): report only, the owner edits the notes. */
export function VaultWikiLintPanel(){
 const status=useQuery({queryKey:['agent-vault','wiki-lint'],queryFn:async()=>AgentVaultWikiLintStatus.parse(await api(base+'/wiki-lint'))});
 const {busy,error,notice,work}=useWork([['agent-vault','wiki-lint'],['agent-vault','status']]);
 const runNow=()=>work(async()=>{const result=AgentVaultWikiLint.parse(await api(base+'/wiki-lint/run',{}));return '위키 노트 '+result.scope.notes+'개를 점검했습니다.';});
 const last=status.data?.last??null;
 return <section aria-labelledby="vault-wiki-heading" className="vault-wiki-lint">
  <div className="vault-section-head"><h2 id="vault-wiki-heading">위키 점검</h2>
   <button type="button" disabled={busy||!status.data?.supported} onClick={()=>void runNow()}>{busy?'점검 중…':'지금 점검'}</button></div>
  <p className="muted">프로젝트 <code>wiki/</code>와 <code>shared/knowledge/</code> 노트의 프런트매터, 중복 id·별칭, 인덱스 누락, 출처 표시, 오래된 검토, CONFLICT 줄을 확인합니다. 노트는 고치지 않습니다.</p>
  {status.error&&<p role="alert" className="error">{errorText(status.error)}</p>}{error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {status.data&&!status.data.supported&&<p className="muted">Agent Vault 1.4.0 이상에서 쓸 수 있습니다. 위에서 업데이트하세요.</p>}
  {last&&<>
   <p>{when(last.auditedAt,{keepRaw:false})} · 노트 {last.scope.notes}개 · 오류 {last.counts.error} · 경고 {last.counts.warn} · 알림 {last.counts.info} · 깨진 링크 {last.links.broken}{last.links.fixable?' (고칠 수 있음 '+last.links.fixable+')':''}</p>
   {last.checks.length>0?<ul className="vault-checks">{last.checks.map(check=><li key={check.id} data-status={check.severity}>
    <strong>{check.id}</strong> <span className="badge">{severity[check.severity]} {check.total}</span>
    {check.items.length>0&&<details><summary>노트 {check.items.length}개{check.total>check.items.length?' (전체 '+check.total+')':''}</summary><ul>{check.items.map((item,index)=><li key={item.note+index}><code>{item.note}{item.line?':'+item.line:''}</code> {item.detail}</li>)}</ul></details>}
   </li>)}</ul>:<p className="muted">발견된 문제가 없습니다.</p>}
  </>}
 </section>;
}
