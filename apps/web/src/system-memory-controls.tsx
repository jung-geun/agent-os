import { useId, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from './api.ts';
import { ErrorNotice } from './agent-ui.tsx';
import { useSystemMemory, systemMemoryQueryKey, systemMemoryLabel, type SystemMemoryAction, type SystemMemoryStatus, type DiskCleanupPreview } from './system-memory-query.tsx';
import './system-memory-controls.css';

type Selection = SystemMemoryAction | 'acknowledge';
const confirmation: Record<Selection, string> = { sync: 'SYNC_MAC_HOST', purge: 'PURGE_MAC_HOST', cleanup:'DELETE_SELECTED_MAC_CACHE', acknowledge: 'ACKNOWLEDGE_UNCERTAIN_MAC_HOST' };
const bytes=(value:number)=>new Intl.NumberFormat('ko-KR',{style:'unit',unit:'megabyte',maximumFractionDigits:1}).format(value/1_000_000);

export function SystemMemoryControls() {
  const { status, authorized, refetchMetrics } = useSystemMemory();
  const client = useQueryClient(), inputId = useId();
  const [selected, setSelected] = useState<Selection | null>(null), [typed, setTyped] = useState(''), [acknowledgmentId, setAcknowledgmentId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false), [error, setError] = useState<unknown>(null);
  const [preview,setPreview]=useState<DiskCleanupPreview|null>(null);
  const operation = status.data?.operation;
  const unavailable = submitting || !authorized || !status.data || !!status.error || status.isFetching;
  const disabled = unavailable || !!status.data?.busy;
  const acknowledgmentDisabled = unavailable || operation?.state !== 'uncertain' || !!operation.acknowledgedAt;
  const selectedDisabled = selected === 'acknowledge' ? acknowledgmentDisabled || acknowledgmentId !== operation?.id : disabled || selected==='cleanup'&&(!preview||!preview.selectedFiles||Date.now()>Date.parse(preview.expiresAt));
  function choose(action: Selection) { setSelected(action); setTyped(''); setError(null); setAcknowledgmentId(action === 'acknowledge' ? operation?.id ?? null : null); }
  async function previewCleanup(){
    setSubmitting(true);setError(null);setPreview(null);setSelected(null);
    try{const next=await api<DiskCleanupPreview>('/api/system/memory/cleanup/preview',{});setPreview(next);choose('cleanup');}
    catch(failure){setError(failure);}finally{setSubmitting(false);}
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || typed !== confirmation[selected] || selectedDisabled) return;
    setSubmitting(true); setError(null);
    try {
      const next = selected === 'acknowledge'
        ? await api<SystemMemoryStatus>('/api/system/memory/acknowledge', { operationId: acknowledgmentId, confirmation: confirmation.acknowledge })
        : await api<SystemMemoryStatus>('/api/system/memory', { action: selected, confirmation: confirmation[selected],...(selected==='cleanup'?{previewId:preview?.id}:{}) });
      client.setQueryData(systemMemoryQueryKey, next); setSelected(null); setTyped('');setPreview(null);
    } catch (failure) {
      setError(failure);
      // A lost HTTP response does not prove that the host command was not admitted.
      await status.refetch();
    } finally { setSubmitting(false); }
  }
  return <section className="system-memory-controls" aria-label="Mac 호스트 메모리 관리">
    <h3>Mac 호스트 메모리 관리</h3>
    <p className="system-memory-warning"><strong>보통은 실행할 필요가 없습니다.</strong> macOS는 회수 가능한 캐시를 자동으로 관리합니다. 캐시 비우기는 모든 앱과 컨테이너를 느리게 할 수 있으며, RAM 확보량을 보장하지 않습니다. sync는 파일 쓰기를 디스크에 반영하는 명령이지 RAM 비우기가 아닙니다.</p>
    <p>대상은 Control 서버가 실행 중인 <strong>Mac 호스트 한 대</strong>입니다. Linux VM·컨테이너의 drop_caches 또는 전체 엔진 제어는 하지 않습니다. 캐시 정리는 고정 명령 <code>sudo -n /usr/sbin/purge</code>만 비대화형으로 실행합니다. 호스트에 사전 권한이 없으면 승인 창을 기다리지 않고 실패로 보고합니다. 웹에서 관리자 암호를 받거나 sudoers를 자동 변경하지 않습니다.</p>
    <p>요청이 접수되면 즉시 실행 요청 전송됨으로 표시합니다. 완료를 기다릴 필요 없이 다른 작업을 하거나 이 창을 닫아도 됩니다. 결과는 바탕화면 리소스 위젯과 이 화면에 나중에 표시됩니다.</p>
    {status.data?.platform !== undefined && <p className="muted">호스트 플랫폼: {status.data.platform}</p>}
    <ErrorNotice error={status.error || error}/>
    {status.data?.legacyCleanupBlock&&<p role="alert">이전 리소스 정리 기록 때문에 모든 호스트 작업이 차단되었습니다. {status.data.legacyCleanupBlock} 서버 Mac에서 기존 프로세스와 원래 기록을 확인해야 합니다. 현재 메모리 작업의 인지 기록으로 해제되지 않습니다.</p>}
    {error != null && <p role="status">응답 오류만으로 실행 취소를 판단할 수 없습니다. 호스트 작업 상태를 확인한 뒤 다시 시도하세요.</p>}
    <div className="system-memory-actions">
      <button type="button" disabled={disabled || !status.data?.actions.find(item => item.action === 'sync')?.available} onClick={() => choose('sync')}>디스크 쓰기 동기화…</button>
      <button type="button" className="danger system-memory-purge" disabled={disabled || !status.data?.actions.find(item => item.action === 'purge')?.available} onClick={() => choose('purge')}>호스트 캐시 비우기…</button>
      <button type="button" disabled={disabled || !status.data?.actions.find(item=>item.action==='cleanup')?.available} onClick={()=>{void previewCleanup();}}>삭제 가능한 디스크 캐시 미리보기…</button>
    </div>
    {status.data?.actions.filter(item => !item.available).map(item => <p className="muted" key={item.action}>{item.action}: {item.unavailableReason}</p>)}
    <p>디스크의 <strong>회수 가능 추정치</strong>는 삭제할 파일 목록이 아닙니다. APFS 추정치를 강제로 확보하기 위한 디스크 채우기·스냅샷 삭제는 하지 않습니다. 아래 정리는 24시간 이상 지난 npm 다운로드 콘텐츠 캐시만 선택합니다. pnpm 저장소·설치 패키지·모델·백업·Docker·사용자 파일은 보존합니다.</p>
    {selected && <form onSubmit={submit} className="system-memory-confirm" aria-label="호스트 작업 명시적 확인">
      <h4>{selected === 'acknowledge' ? '불확실 결과 인지 기록 확인' : selected==='cleanup'?'선택한 디스크 캐시 삭제 확인': selected === 'purge' ? 'Mac 호스트 캐시 비우기 확인' : 'Mac 호스트 디스크 동기화 확인'}</h4>
      <p>{selected === 'acknowledge' ? `서버 Mac을 직접 확인한 후 작업 ${acknowledgmentId}의 불확실성을 인지했다고 기록합니다. 명령 완료·중단·RAM 확보의 증명이 아닙니다. 원래 기록은 보존되고, 이후 호스트 작업의 차단만 해제됩니다. 어떤 명령도 재실행하지 않습니다.` : selected==='cleanup'?'아래 미리보기의 변경되지 않은 파일만 삭제합니다. 새 파일·심볼릭 링크·하드 링크는 건너뜁니다. npm은 이후 해당 콘텐츠를 다시 다운로드할 수 있습니다. 다른 패키지 관리자 작업을 감지하면 거절하지만 외부 작업의 시작을 독점 차단하지는 못하므로 설치·업데이트가 없는 때 실행하세요.':selected === 'purge' ? '비동기 실행 요청을 전송합니다. 호스트에서 사전 허용된 권한으로 /usr/sbin/purge를 실행하고 나중에 결과를 표시합니다. 사전 권한이 없으면 실패로 표시하며 관리자 승인 창이나 암호 입력을 기다리지 않습니다.' : '/bin/sync의 비동기 실행 요청을 전송합니다. 완료 결과는 나중에 표시되며, RAM 또는 캐시를 비우지 않습니다.'}</p>
      {selected==='cleanup'&&preview&&<div className="system-memory-result">
        <p>고정 범위: <code>{preview.path}</code></p>
        <p>선택: <strong>{preview.selectedFiles.toLocaleString('ko-KR')}개 파일 · 할당 {bytes(preview.selectedBytes)}</strong> (논리 크기 {bytes(preview.selectedLogicalBytes)})</p>
        <p>미리보기 시점 실제 즉시 가용: {bytes(preview.immediateAvailableBytes)}. 선택 바이트는 확보 보장이 아니며 APFS 추정 회수량과 별개입니다.</p>
        <p>승인 유효 시각: {new Date(preview.expiresAt).toLocaleTimeString('ko-KR')}. 만료되면 새 미리보기를 요청하세요.</p>
        {!preview.selectedFiles&&<p role="status">안전 조건을 만족하는 삭제 대상이 없습니다. 더 넓은 범위로 자동 확장하지 않습니다.</p>}
      </div>}
      <label htmlFor={inputId}>직접 <code>{confirmation[selected]}</code>를 입력하여 이 호스트 작업을 확인하세요. 음성 승인은 받지 않습니다.</label>
      <input id={inputId} value={typed} onChange={event => setTyped(event.target.value)} autoComplete="off" spellCheck={false} disabled={submitting} required/>
      <div className="system-memory-actions"><button type="submit" disabled={selectedDisabled || typed !== confirmation[selected]}>{submitting ? '요청 전송 중…' : selected === 'acknowledge' ? '확인 · 불확실성 인지 기록' : selected==='cleanup'?'확인 · 선택한 캐시만 삭제':selected === 'purge' ? '확인 · 캐시 정리 요청 전송' : '확인 · sync 요청 전송'}</button><button type="button" disabled={submitting} onClick={() => { setSelected(null); setTyped('');setPreview(null); }}>돌아가기</button></div>
    </form>}
    {operation && <div role="status" aria-live="polite" className="system-memory-result">
      <strong>{operation.action} · {systemMemoryLabel(operation)}</strong>
      <p>{operation.message}</p>
      {operation.selection&&<p>확인한 선택: <code>{operation.selection.path}</code> · {operation.selection.selectedFiles}개 · 할당 {bytes(operation.selection.selectedBytes)}. 이 선택은 실제 삭제 완료의 증명이 아닙니다.</p>}
      {operation.selection?.recoveryUrl&&<p>실행 전에 보존된 복구 경로: <code>{operation.selection.quarantinePath}</code>. <a href={operation.selection.recoveryUrl} download>원래 파일명·승인 identity 복구 기록 다운로드</a>. 결과가 불확실하면 이 기록과 실제 보존 파일을 대조하세요. 기록은 삭제 완료의 증명이 아닙니다.</p>}
      {operation.disk&&<><p>선택 {operation.disk.selectedFiles}개 중 삭제 {operation.disk.removedFiles}개 · 변경/누락으로 건너뜀 {operation.disk.skippedFiles}개 · 실패 {operation.disk.failedFiles}개</p><p>삭제 파일의 할당량 {bytes(operation.disk.removedAllocatedBytes)} · 실제 즉시 가용 변화 {bytes(operation.disk.observedAvailableDeltaBytes)}. 변화에는 동시 파일시스템 활동이 포함되며, 삭제 바이트가 그대로 가용 공간이 되었다는 뜻은 아닙니다.</p></>}
      {operation.disk?.quarantinePath&&<p role="alert">동시 변경된 파일 {operation.disk.retainedFiles}개는 삭제하지 않고 <code>{operation.disk.quarantinePath}</code>에 보존했습니다. 서버 Mac에서 소유자가 직접 확인하세요. 자동 재시도·보존 파일 삭제는 하지 않습니다.</p>}
      {!!operation.disk?.retainedEntries?.length&&<ul>{operation.disk.retainedEntries.map(entry=><li key={entry.entry}>복구 충돌/보존: <code>{entry.entry}</code> → 원래 상대 경로 <code>{entry.originalRelativePath}</code></li>)}</ul>}
      {operation.state === 'running' && <p>실행 요청을 전송했습니다. 완료를 기다리지 않고 창을 닫아도 되며 결과는 바탕화면 위젯에 표시됩니다. 창을 닫는 것은 작업 취소가 아닙니다.</p>}
      {operation.state === 'uncertain' && !operation.acknowledgedAt && <><p>Control 재시작이나 새로고침으로 차단을 해제하지 않습니다. 서버 Mac에서 직접 상황을 확인한 소유자만 불확실성 인지를 기록할 수 있습니다. 이는 작업이 안전하게 중단되었다는 증명이 아닙니다.</p><button type="button" disabled={acknowledgmentDisabled} onClick={() => choose('acknowledge')}>호스트 확인 후 불확실 결과 인지…</button></>}
      <p>실행 전후 수치는 백엔드의 실제 센서에서만 읽습니다. 해제된 바이트 수를 추정하지 않습니다.</p>
      <button type="button" onClick={() => { void status.refetch(); void refetchMetrics(); }} disabled={status.isFetching}>작업 상태와 실제 메트릭 새로고침</button>
    </div>}
  </section>;
}
