import type {AgentVaultArchiveFormat,AgentVaultConflictChoice,AgentVaultFolderScan,AgentVaultUploadJob,AgentVaultUploadPlan,AgentVaultUploadResult} from '@agent-os/contracts/agent-vault';
import {agentVaultArchiveLimits,agentVaultUnreadableReason} from '@agent-os/contracts/agent-vault';
import {actionLabels,bytes,PlanTable} from './agent-vault-upload.tsx';
import {ConflictStep} from './agent-vault-upload-conflicts.tsx';
import {JobProgress,elapsed} from './agent-vault-upload-progress.tsx';

export function ArchivePreview({archive,phase,available,busy,uploadArchiveFile,reset}:{archive:{file:File;format:AgentVaultArchiveFormat};phase:string;available:boolean;busy:boolean;uploadArchiveFile:()=>Promise<void>;reset:()=>Promise<void>}){
 return <div className="vault-upload-preview" aria-labelledby="vault-archive-heading">
   <h3 id="vault-archive-heading">올릴 압축 파일 · <code>{archive.file.name}</code></h3>
   <dl className="facts vault-facts">
    <dt>크기</dt><dd>{bytes(archive.file.size)}</dd>
    <dt>형식</dt><dd>{archive.format==='zip'?'ZIP':archive.format==='tar'?'tar':'tar.gz'}</dd>
   </dl>
   {archive.file.size>agentVaultArchiveLimits.archiveBytes&&<p role="alert" className="error">압축 파일이 200MB를 넘습니다. 하위 폴더를 나누어 압축하세요.</p>}
   {phase==='select'&&<div className="vault-form-actions"><button type="button" disabled={!available||busy||archive.file.size>agentVaultArchiveLimits.archiveBytes||!archive.file.size} onClick={()=>void uploadArchiveFile()}>올리기 ({bytes(archive.file.size)})</button><button type="button" className="secondary" onClick={()=>void reset()}>다시 고르기</button></div>}
  </div>;
}

export function UploadProgress({session,progress,phase,selection,uploadable,left,cancelled,summary}:{summary:{size:number}|null;session:{archive?:unknown};progress:{files:number;bytes:number;skipped:number;sent:number;total:number;wait:number|null};phase:string;selection:unknown;uploadable:{length:number};left:unknown;cancelled:{current:boolean}}){
 return <div className="vault-upload-progress">
   {session.archive
    ?<label htmlFor="vault-upload-bar">{phase==='uploading'?(selection?'압축해서 올리는 중':'올리는 중'):phase==='extracting'?'서버가 압축을 푸는 중':'올리기 완료'}{selection?' · 파일 '+progress.files.toLocaleString()+'/'+(uploadable.length).toLocaleString():''} · 보냄 {bytes(progress.sent)}{selection?'':' / '+bytes(progress.total)}{progress.skipped?' · 건너뜀 '+progress.skipped.toLocaleString()+'개':''}{phase==='uploading'&&progress.wait?' · 요청 한도에 걸려 '+progress.wait+'초 뒤 다시 보냅니다':''}</label>
    :<label htmlFor="vault-upload-bar">{phase==='uploading'?'올리는 중':'올리기 완료'} · 파일 {progress.files.toLocaleString()}/{uploadable.length.toLocaleString()} · {bytes(progress.bytes)}/{bytes(summary?.size??0)}{progress.skipped?' · 건너뜀 '+progress.skipped.toLocaleString()+'개':''}{phase==='uploading'&&progress.wait?' · 요청 한도에 걸려 '+progress.wait+'초 뒤 다시 보냅니다':''}</label>}
   <progress id="vault-upload-bar" max={Math.max(progress.total,1)} value={phase!=='uploading'?Math.max(progress.total,1):session.archive&&!selection?progress.sent:progress.bytes}/>
   {phase==='uploading'&&<div className="vault-form-actions"><button type="button" className="secondary" onClick={()=>{cancelled.current=true;}}>취소</button></div>}
  </div>;
}

export function SkippedReport({left,databaseMissing}:{left:{path:string}[];databaseMissing:boolean}){
 return <div className="vault-upload-report" role="status">
   <h3>올리기 결과: 건너뛴 파일 {left.length.toLocaleString()}개</h3>
   {left.length>0&&<p>{agentVaultUnreadableReason}인 파일은 건너뛰고 나머지를 올렸습니다. 다시 올리려면 폴더를 다시 고르세요.</p>}
   {databaseMissing&&<p className="vault-graph-warning">기억 데이터베이스(memory.db)를 읽지 못해 <strong>기억(memories, 영구 메모)과 작업 기록은 가져오지 않습니다</strong>. 해결: 폴더를 다시 골라 올리거나(다른 에이전트가 쓰는 중이면 잠시 뒤), 위의 “이 Mac의 폴더 경로로 가져오기”를 쓰세요. 문서(Markdown)만 가져오는 것은 그대로 계속할 수 있습니다.</p>}
   {left.length>0&&<details className="vault-upload-skipped"><summary>건너뛴 파일 보기</summary><ul>{left.slice(0,200).map(item=><li key={item.path}><code>{item.path}</code></li>)}{left.length>200&&<li className="muted">… 외 {(left.length-200).toLocaleString()}개</li>}</ul></details>}
  </div>;
}

export function ScanPreview({scan,mode,left}:{scan:AgentVaultFolderScan;mode:'browser'|'path';left:{path:string}[]}){
 return <div className="vault-upload-preview" aria-labelledby="vault-scan-heading">
   <h3 id="vault-scan-heading">{mode==='path'?'읽은 내용':'푼 내용'} · <code>{scan.root}</code></h3>
   <dl className="facts vault-facts">
    <dt>{mode==='path'?'폴더 안 파일':'압축 안 파일'}</dt><dd>{scan.scanned.toLocaleString()}개</dd>
    <dt>가져올 파일</dt><dd>{scan.uploaded.toLocaleString()}개 · {bytes(scan.bytes)}</dd>
    <dt>기억 데이터베이스</dt><dd>{scan.database==='copied'?'일관되게 복사함':scan.database==='missing'?'없음':'가져오지 않음'}</dd>
    <dt>빼는 파일</dt><dd>{(scan.skipped.reduce((sum,item)=>sum+item.count,0)+left.length).toLocaleString()}개</dd>
   </dl>
   {scan.databaseNote&&<p className="vault-graph-warning">{scan.databaseNote}</p>}
   {(scan.skipped.length>0||left.length>0)&&<details className="vault-upload-skipped"><summary>빼는 파일 보기</summary><ul>
    {left.length>0&&<li><strong>{agentVaultUnreadableReason}</strong> {left.length.toLocaleString()}개<span className="muted"> — {left.slice(0,3).map(item=>item.path).join(', ')}{left.length>3?' …':''}</span></li>}
    {scan.skipped.map(item=><li key={item.reason}><strong>{item.reason}</strong> {item.count.toLocaleString()}개<span className="muted"> — {item.examples.join(', ')}{item.count>item.examples.length?' …':''}</span></li>)}
   </ul></details>}
  </div>;
}

export function PlanPreview({plan,notWritten,all,setAll,own,setOwn,resolved,confirmed,setConfirmed,writes,phase,apply,reset}:{plan:AgentVaultUploadPlan;notWritten:number;all:AgentVaultConflictChoice;setAll:(value:AgentVaultConflictChoice)=>void;own:ReadonlyMap<string,AgentVaultConflictChoice>;setOwn:(value:ReadonlyMap<string,AgentVaultConflictChoice>)=>void;resolved:Record<AgentVaultConflictChoice,number>;confirmed:boolean;setConfirmed:(value:boolean)=>void;writes:number;phase:string;apply:()=>Promise<void>;reset:()=>Promise<void>}){
 return <div className="vault-upload-plan">
   <h3>미리보기 (아직 아무것도 쓰지 않았습니다)</h3>
   <p role="status">새로 추가 {plan.counts.create.toLocaleString()} · 이미 있음 {plan.counts.duplicate.toLocaleString()} · 충돌 {plan.conflictsTotal.toLocaleString()} · 건너뜀 {plan.counts.skipped.toLocaleString()}{plan.counts.credential?' · 자격 증명 '+plan.counts.credential:''}{plan.counts.invalid?' · 올바르지 않음 '+plan.counts.invalid:''}{plan.counts.append?' · 덧붙임 '+plan.counts.append:''}</p>
   <p className="muted">{plan.layout==='agent-vault'?'Agent Vault 구조':'일반 Markdown 폴더'} · 기억 {plan.detected.memories.toLocaleString()}개 · 작업 기록 {plan.detected.journal.toLocaleString()}개 (데이터베이스)</p>
   {plan.warnings.filter(warning=>!warning.startsWith('Agent Vault에 없는 프로젝트')).map(warning=><p key={warning} className="vault-graph-warning">{warning}</p>)}
   {plan.newProjects.length>0&&<details className="vault-upload-skipped"><summary>새 프로젝트 {plan.newProjects.length}개 · 보기</summary><p className="vault-upload-names">{plan.newProjects.join(', ')}</p></details>}
   {plan.groups.length>0&&<details className="vault-upload-skipped"><summary>가져오지 않는 항목 {notWritten.toLocaleString()}개 · 이유별 보기</summary><ul>{plan.groups.filter(group=>group.action!=='conflict').map(group=><li key={group.action+group.reason}><strong>{actionLabels[group.action]}</strong> {group.reason} — {group.count.toLocaleString()}개<span className="muted"> (예: {group.examples.join(', ')}{group.count>group.examples.length?' …':''})</span></li>)}</ul></details>}
   <details className="vault-upload-skipped"><summary>전체 목록 보기</summary><PlanTable items={plan.items.map(item=>({...item,outcome:item.action,ref:null,error:null}))} total={plan.itemsTotal} caption="미리보기"/></details>
   {plan.conflictsTotal>0&&<ConflictStep plan={plan} all={all} setAll={setAll} own={own} setOwn={setOwn} counts={resolved}/>}
   <label className="field-row vault-check"><input type="checkbox" checked={confirmed} disabled={!writes} onChange={event=>setConfirmed(event.target.checked)}/>미리보기를 확인했고 {writes.toLocaleString()}개를 이 vault에 씁니다 (먼저 백업)</label>
   <div className="vault-form-actions"><button type="button" disabled={!confirmed||!writes||phase!=='uploaded'} onClick={()=>void apply()}>가져오기 실행</button><button type="button" className="secondary" disabled={phase!=='uploaded'} onClick={()=>void reset()}>취소하고 지우기</button></div>
  </div>;
}

export function ImportResult({result,job,reset}:{result:AgentVaultUploadResult;job:AgentVaultUploadJob|null;reset:()=>Promise<void>}){
 return <div className="vault-upload-result">
   <h3>가져오기 결과</h3>
   <p role="status">추가 {result.counts.created.toLocaleString()} · 둘 다 보관 {result.counts['kept-both'].toLocaleString()} · 덮어씀 {result.counts.replaced.toLocaleString()}{result.counts.appended?' · 덧붙임 '+result.counts.appended:''} · 이미 있음 {result.counts.duplicate.toLocaleString()} · 건너뜀 {(result.counts.skipped+result.counts.conflict+result.counts.credential+result.counts.invalid).toLocaleString()} · 실패 {result.counts.failed.toLocaleString()}</p>
   <dl className="facts vault-facts">
    <dt>백업</dt><dd>{result.backup?<code>{result.backup}</code>:'바뀐 기존 파일이 없어 백업하지 않았습니다.'}</dd>
    {job&&<><dt>걸린 시간</dt><dd>{elapsed(Date.parse(job.finishedAt??job.updatedAt)-Date.parse(job.startedAt))}</dd></>}
    {result.linkCheck&&<><dt>연결 점검</dt><dd>링크 {result.linkCheck.total}개 · 깨진 링크 {result.linkCheck.broken}개 · 아무도 가리키지 않는 문서 {result.linkCheck.orphans}개 (Agent Vault tidy)</dd></>}
   </dl>
   {result.createdProjects.length>0&&<details className="vault-upload-skipped"><summary>새로 만든 프로젝트 {result.createdProjects.length}개 · 보기</summary><p className="vault-upload-names">{result.createdProjects.join(', ')}</p></details>}
   {result.warnings.filter(warning=>!warning.startsWith('Agent Vault에 없는 프로젝트')).map(warning=><p key={warning} className="vault-graph-warning">{warning}</p>)}
   <details className="vault-upload-skipped"><summary>전체 결과 보기</summary><PlanTable items={result.items} total={result.itemsTotal} caption="가져오기 결과"/></details>
   <div className="vault-form-actions"><button type="button" className="secondary" onClick={()=>void reset()}>다른 폴더 가져오기</button></div>
  </div>;
}

