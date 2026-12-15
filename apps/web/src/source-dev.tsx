import {useRef,useState,type FormEvent} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {SourcePatchDetail,SourcePatchList,SourceRootView,SourceVerification,type SourcePatchView} from '@agent-os/contracts/source-dev';
import {api} from './api.ts';
import './source-dev.css';

export const sourcePatchesQuery=queryOptions({queryKey:['source-dev-patches'],queryFn:async()=>SourcePatchList.parse(await api('/api/source-dev/patches'))});
const rootQuery=queryOptions({queryKey:['source-dev-root'],queryFn:async()=>SourceRootView.parse(await api('/api/source-dev/root'))});
const messageOf=(reason:unknown)=>reason instanceof Error?reason.message:'요청을 처리하지 못했습니다. 결과를 다시 확인하세요.';
export const sourcePatchStateLabels:Record<SourcePatchView['state'],string>={pending:'검토 대기',approved:'적용 중',rejected:'거절됨',applied:'적용됨',failed:'적용 안 됨',rolled_back:'되돌림',rolling_back:'되돌리는 중',expired:'만료됨',uncertain:'결과 미확인 · 직접 확인 필요'};
const liveLabels={matches_base:'현재 파일이 검토 기준과 같음',changed:'현재 파일이 바뀜 · 적용 시 거부',missing:'현재 파일 없음 · 적용 시 거부',exists:'같은 경로에 파일이 이미 있음 · 적용 시 거부',applied:'현재 파일이 적용 결과와 같음',unreadable:'안전하게 읽을 수 없음 (심볼릭 링크 등)'} as const;
export const formatBytes=(bytes:number)=>bytes<1024?bytes+' B':bytes<1024*1024?(bytes/1024).toFixed(1)+' KiB':(bytes/1024/1024).toFixed(1)+' MiB';
const time=(value:string|null)=>value?new Date(value).toLocaleString('ko-KR'):'—';

function RootSection(){
 const cache=useQueryClient(),root=useQuery({...rootQuery,retry:false});
 const [path,setPath]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[clearing,setClearing]=useState(false);const lock=useRef(false);
 async function run(work:()=>Promise<unknown>){if(lock.current)return;lock.current=true;setBusy(true);setError('');try{cache.setQueryData(rootQuery.queryKey,SourceRootView.parse(await work()));setPath('');setClearing(false);}catch(reason){setError(messageOf(reason));}finally{lock.current=false;setBusy(false);}}
 function register(event:FormEvent){event.preventDefault();void run(()=>api('/api/source-dev/root',{path:path.trim()},'PUT'));}
 const data=root.data;
 return <section className="source-dev-section" aria-labelledby="source-root-heading">
  <h2 id="source-root-heading">소스 루트</h2>
  <p className="source-dev-note" role="note">실행 중인 설치에 패치를 적용해도 <strong>파일만 바뀝니다.</strong> Control과 서비스는 소유자가 직접 재시작할 때까지 이전 코드를 계속 사용하며, 마이그레이션·이미지 빌드·배포·재시작은 하지 않습니다.</p>
  {root.error?<p className="error" role="alert">소스 루트 상태를 불러오지 못했습니다: {messageOf(root.error)}</p>:!data?<p role="status">확인 중…</p>:data.root?<dl className="source-dev-facts">
   <div><dt>등록된 경로</dt><dd><code>{data.root.display}</code></dd></div>
   <div><dt>상태</dt><dd>{data.root.valid?'AgentOS 저장소 확인됨':<span className="error">{data.root.problem}</span>}</dd></div>
   <div><dt>적용 후 검증</dt><dd>{data.root.verification.available?'tsc --noEmit 실행 가능':<span className="error">tsc 실행 불가 · {data.root.verification.reason}</span>}</dd></div>
   <div><dt>등록 시각</dt><dd>{time(data.root.registeredAt)}</dd></div>
  </dl>:<p className="muted">등록된 소스 루트가 없어 소스 개발이 꺼져 있습니다. 메인 에이전트 연결에 <code>source:develop</code> 권한도 따로 승인해야 합니다.</p>}
  <form className="source-dev-form" onSubmit={register} autoComplete="off">
   <label>AgentOS 저장소 절대 경로<input required value={path} maxLength={1024} placeholder="/Users/me/code/agent-os" spellCheck={false} disabled={busy||data?.applying} onChange={event=>setPath(event.target.value)}/></label>
   <p className="muted">심볼릭 링크가 없는 실제 디렉터리여야 하며 <code>package.json</code>의 이름이 <code>agent-os</code>이고 <code>apps/control</code>이 있어야 합니다. AgentOS 데이터 홈과 <code>agent-os-frozen-stage-*</code> 배포 스테이지는 거부합니다.</p>
   <div className="source-dev-actions"><button type="submit" disabled={busy||!path.trim()||data?.applying}>{data?.root?'소스 루트 변경':'소스 루트 등록'}</button>{data?.root&&<button type="button" className="secondary" disabled={busy||data.applying} onClick={()=>setClearing(value=>!value)}>등록 해제…</button>}</div>
   {clearing&&<div className="source-dev-confirm"><p>등록을 해제하면 새 개발 요청과 패치 적용이 거부됩니다. 저장소 파일과 기존 패치 기록은 그대로 남습니다.</p><button type="button" disabled={busy} onClick={()=>void run(()=>api('/api/source-dev/root',undefined,'DELETE'))}>등록 해제</button></div>}
   {error&&<p className="error" role="alert">{error}</p>}
  </form>
 </section>;
}

/** Inert plain-text diff: each line is a text node, colour comes only from its leading marker. */
function DiffText({text}:{text:string}){
 return <pre className="source-diff" tabIndex={0}>{text.split('\n').map((line,index)=><span key={index} data-kind={line.startsWith('@@')?'hunk':line.startsWith('+++')||line.startsWith('---')?'file':line.startsWith('+')?'add':line.startsWith('-')?'remove':undefined}>{line+'\n'}</span>)}</pre>;
}
function Result({patch}:{patch:SourcePatchView}){
 const result=patch.result;if(!result)return null;
 const verification=SourceVerification.partial().safeParse(result.verification).data;
 const list=(value:unknown)=>Array.isArray(value)?value.map(item=>typeof item==='string'?item:typeof item==='object'&&item&&'path' in item?String(item.path):JSON.stringify(item)):[];
 return <div className="source-dev-result">
  <h4>결과</h4>
  {typeof result.reason==='string'&&<p>사유 · <code>{result.reason}</code>{typeof result.message==='string'?' · '+result.message:''}</p>}
  {list(result.conflicts).length>0&&<p className="error">기준과 다른 현재 파일: {list(result.conflicts).join(', ')}</p>}
  {list(result.unrestored).length>0&&<p className="error" role="alert">복원을 확인하지 못한 파일: {list(result.unrestored).join(', ')} · 백업은 AgentOS 데이터 홈의 source-dev/backups에 남아 있습니다.</p>}
  {list(result.possiblyWritten).length>0&&<p className="error" role="alert">중단 시 쓰였을 수 있는 파일: {list(result.possiblyWritten).join(', ')} · 자동으로 다시 실행하지 않습니다.</p>}
  {list(result.restored).length>0&&<p>원래 내용으로 복원한 파일: {list(result.restored).join(', ')}</p>}
  {verification&&(verification.skipped?<p className="error">tsc 검증을 소유자 확인으로 생략했습니다.</p>:<><p>검증 · <code>{verification.command}</code> · 종료 코드 {String(verification.exitCode)}{verification.timedOut?' · 시간 초과':''}</p>{verification.outputTail&&<pre className="source-diff" tabIndex={0}>{verification.outputTail}</pre>}</>)}
  {typeof result.restartRequired==='string'&&<p className="source-dev-note">{result.restartRequired}</p>}
 </div>;
}
function PatchDetail({id,onChanged}:{id:string;onChanged:()=>void}){
 const detail=useQuery({queryKey:['source-dev-patch',id],queryFn:async()=>SourcePatchDetail.parse(await api('/api/source-dev/patches/'+id)),retry:false});
 const [confirm,setConfirm]=useState(''),[skip,setSkip]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');const lock=useRef(false);
 async function send(path:string,body:unknown,message:string){if(lock.current)return;lock.current=true;setBusy(true);setError('');setNotice('');try{const view=await api<SourcePatchView>(path,body);setNotice(message+' · 현재 상태: '+sourcePatchStateLabels[view.state]);setConfirm('');setSkip(false);}catch(reason){setError(messageOf(reason));}finally{lock.current=false;setBusy(false);await detail.refetch();onChanged();}}
 if(detail.error)return <p className="error" role="alert">패치를 불러오지 못했습니다: {messageOf(detail.error)}</p>;
 const patch=detail.data;if(!patch)return <p role="status">패치 확인 중…</p>;
 const blocked=patch.diffs.some(diff=>['changed','missing','exists','unreadable'].includes(diff.live));
 return <article className="source-dev-detail" aria-labelledby={'source-patch-'+patch.id}>
  <h3 id={'source-patch-'+patch.id}>패치 <code>{patch.confirm}</code> · {sourcePatchStateLabels[patch.state]}</h3>
  <p className="muted">제안 · 메인 에이전트 <code>{patch.proposer.id}</code> · 작업 <code>{patch.run_id.slice(0,8)}</code> · 기준 스냅샷 <code>{patch.base_manifest_hash.slice(0,12)}</code> · 대상 <code>{patch.root}</code> · 만료 {time(patch.expires_at)}</p>
  {patch.summary&&<><h4>에이전트가 작성한 설명 (신뢰하지 않는 텍스트)</h4><p className="source-dev-summary">{patch.summary}</p></>}
  <table className="source-dev-files table-stack"><thead><tr><th scope="col">경로</th><th scope="col">작업</th><th scope="col">크기</th><th scope="col">줄 변경</th><th scope="col">현재 파일</th></tr></thead>
   <tbody>{patch.files.map(file=>{const live=patch.diffs.find(diff=>diff.path===file.path)?.live;return <tr key={file.path}><td className="cell-wide"><code>{file.path}</code></td><td className="nowrap" data-label="작업">{file.op==='create'?'새 파일':'수정'}</td><td className="nowrap" data-label="크기">{formatBytes(file.after_bytes)}</td><td className="nowrap" data-label="줄 변경">{file.lines_added===null?'계산 불가':'+'+file.lines_added+' / -'+file.lines_removed}</td><td data-label="현재 파일">{live?liveLabels[live]:'—'}</td></tr>;})}</tbody></table>
  {patch.diffs.map(diff=><details key={diff.path} className="source-dev-fold" open={patch.diffs.length===1}>
   <summary><code>{diff.path}</code> · {liveLabels[diff.live]}</summary>
   {diff.diff!==null?<><DiffText text={diff.diff}/>{diff.diffTruncated&&<p className="muted">diff 표시 한도를 넘어 일부만 보여 줍니다. 아래 적용 후 전체 내용을 확인하세요.</p>}</>:<p className="muted">현재 파일이 검토 기준과 달라 diff를 만들 수 없습니다.</p>}
   <details className="source-dev-fold"><summary>적용 후 파일 내용{diff.afterTruncated?' (앞부분 64 KiB)':''}</summary><pre className="source-diff" tabIndex={0}>{diff.afterText}</pre></details>
  </details>)}
  <Result patch={patch}/>
  {patch.state==='pending'&&<form className="source-dev-confirm" onSubmit={event=>event.preventDefault()}>
   <p>승인하면 Control이 모든 파일의 현재 해시를 다시 비교하고(하나라도 다르면 전체 거부), 원본을 AgentOS 데이터 홈에 백업한 뒤 쓰고, <code>tsc --noEmit</code>이 실패하면 원래 바이트로 복원합니다.</p>
   {blocked&&<p className="error" role="alert">현재 파일이 검토 기준과 달라 승인해도 적용이 거부됩니다.</p>}
   <label>확인을 위해 패치 해시 앞 12자 <code>{patch.confirm}</code>를 입력하세요<input value={confirm} onChange={event=>setConfirm(event.target.value.trim())} autoComplete="off" spellCheck={false} disabled={busy}/></label>
   <label className="source-dev-check"><input type="checkbox" checked={skip} disabled={busy} onChange={event=>setSkip(event.target.checked)}/>tsc 검증 없이 적용 (위험: 타입 오류가 있어도 복원하지 않습니다. 검증을 실행할 수 없을 때만 사용하세요)</label>
   <div className="source-dev-actions">
    <button type="button" disabled={busy||confirm!==patch.confirm} onClick={()=>void send('/api/source-dev/patches/'+patch.id+'/decision',{decision:'approve',confirm,...skip?{skipVerification:true}:{}},'승인 요청을 처리했습니다')}>{busy?'처리 중…':skip?'검증 없이 승인·적용':'승인하고 적용'}</button>
    <button type="button" className="secondary" disabled={busy||confirm!==patch.confirm||skip} onClick={()=>void send('/api/source-dev/patches/'+patch.id+'/decision',{decision:'reject',confirm},'거절했습니다')}>거절</button>
   </div>
  </form>}
  {patch.state==='applied'&&<form className="source-dev-confirm" onSubmit={event=>event.preventDefault()}>
   <p>되돌리기는 적용 후 아무도 파일을 바꾸지 않았을 때만(현재 해시가 적용 결과와 모두 같을 때) 백업 원본으로 복원합니다. 새로 만든 파일은 삭제합니다.</p>
   <label>확인을 위해 패치 해시 앞 12자 <code>{patch.confirm}</code>를 입력하세요<input value={confirm} onChange={event=>setConfirm(event.target.value.trim())} autoComplete="off" spellCheck={false} disabled={busy}/></label>
   <div className="source-dev-actions"><button type="button" disabled={busy||confirm!==patch.confirm} onClick={()=>void send('/api/source-dev/patches/'+patch.id+'/rollback',{confirm},'되돌리기 요청을 처리했습니다')}>{busy?'처리 중…':'적용 되돌리기'}</button></div>
  </form>}
  {error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
 </article>;
}

/** Owner review of patches the local OpenClaw proposed through its source:develop Pi children. */
export function SourceDevSettings(){
 const cache=useQueryClient(),patches=useQuery({...sourcePatchesQuery,retry:false,refetchInterval:5000});
 const [selected,setSelected]=useState<string|null>(null);
 const refresh=()=>{void cache.invalidateQueries({queryKey:sourcePatchesQuery.queryKey});void cache.invalidateQueries({queryKey:rootQuery.queryKey});void cache.invalidateQueries({queryKey:['notification-source-patches']});};
 return <div className="source-dev">
  <p className="muted">로컬 OpenClaw는 AgentOS 소스를 직접 편집하지 않습니다. 메인 에이전트가 격리된 Pi 서브 에이전트에게 읽기 전용 스냅샷을 주어 작업시키고, 결과 패치를 제안하면 여기서 한 건씩 검토해 승인합니다.</p>
  <RootSection/>
  <section className="source-dev-section" aria-labelledby="source-patches-heading">
   <h2 id="source-patches-heading">제안된 패치</h2>
   {patches.error?<p className="error" role="alert">패치 목록을 불러오지 못했습니다: {messageOf(patches.error)}</p>:!patches.data?<p role="status">확인 중…</p>:!patches.data.items.length?<p className="muted">아직 제안된 패치가 없습니다.</p>:
   <table className="source-dev-files table-stack"><thead><tr><th scope="col">상태</th><th scope="col">파일</th><th scope="col">크기</th><th scope="col">해시</th><th scope="col">제안 시각</th><th scope="col"><span className="visually-hidden">열기</span></th></tr></thead>
    <tbody>{patches.data.items.map(patch=><tr key={patch.id} aria-selected={selected===patch.id}><td className="nowrap" data-label="상태">{sourcePatchStateLabels[patch.state]}</td><td className="nowrap" data-label="파일">{patch.files.length}개</td><td className="nowrap" data-label="크기">{formatBytes(patch.total_bytes)}</td><td className="nowrap" data-label="해시"><code>{patch.confirm}</code></td><td data-label="제안 시각">{time(patch.created_at)}</td><td><button type="button" className="secondary" onClick={()=>setSelected(selected===patch.id?null:patch.id)}>{selected===patch.id?'닫기':'검토'}</button></td></tr>)}</tbody></table>}
  </section>
  {selected&&<PatchDetail key={selected} id={selected} onChanged={refresh}/>}
 </div>;
}
