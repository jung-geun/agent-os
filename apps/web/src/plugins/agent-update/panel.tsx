import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import type {ReleaseWatchStatus} from '@agent-os/contracts/upgrade';
import {api} from '../../api.ts';

/* 업데이트 패널: 현재 버전·채널·새 버전과 적용 방법. npm은 터미널의 agentos update, 소스(git)는 릴리스 태그 자동 적용(upgrade.autoRelease). */
export interface UpdateCheck{at:string;channel:string;distTag:string;current:string|null;latest:string|null;available:boolean;downloaded:string|null;error:string|null}
export interface UpdateStatus{installMethod:string;applies:boolean;guidance:string;settings:{channel:string;auto:string};last:UpdateCheck|null;checking:boolean;applyCommand:string;releases?:ReleaseWatchStatus|null}
export const updateStatusKey=['plugin','agent-update','status'] as const;
const message=(error:unknown)=>error instanceof Error?error.message:'요청을 처리하지 못했습니다.';

export function updateSummary(status:UpdateStatus):string{
 if(status.installMethod==='source'&&status.releases){
  const r=status.releases;
  if(r.notApplicable)return r.notApplicable;
  if(!r.lastResult)return '아직 확인한 적이 없습니다.'+(r.auto?' 새 릴리스 태그는 자동으로 적용됩니다.':' 자동 적용이 꺼져 있어 확인만 합니다.');
  return r.lastResult.message;
 }
 if(!status.applies)return status.guidance;
 const last=status.last;
 if(!last)return '아직 확인한 적이 없습니다.';
 if(last.error)return '지난 확인이 실패했습니다: '+last.error;
 if(last.latest===null)return '자동 확인이 꺼져 있습니다(설정 update.auto).';
 return last.available?'새 버전 '+last.latest+'이(가) 있습니다.'+(last.downloaded?' 내려받아 검증해 두었습니다.':''):'최신 버전입니다.';
}

export function AgentUpdatePanel(){
 const client=useQueryClient();
 const query=useQuery({queryKey:updateStatusKey,queryFn:()=>api<UpdateStatus>('/api/plugins/agent-update/status'),staleTime:15_000});
 const check=useMutation({mutationFn:()=>api<{last:UpdateCheck}>('/api/plugins/agent-update/check',{}),onSuccess:()=>client.invalidateQueries({queryKey:updateStatusKey})});
 const status=query.data;
 return <section className="agent-update-panel">
  <h1>AgentOS 업데이트</h1>
  {query.isPending&&<p role="status">불러오는 중…</p>}
  {query.error&&<p role="alert">{message(query.error)}</p>}
  {check.error&&<p role="alert">{message(check.error)}</p>}
  {status&&<>
   <dl>
    <div><dt>설치 방식</dt><dd>{status.installMethod}</dd></div>
    {status.applies&&status.installMethod!=='source'&&<div><dt>채널 · 자동</dt><dd>{status.settings.channel} · {status.settings.auto}</dd></div>}
    {status.releases&&<div><dt>설치된 버전 · 최신 태그</dt><dd>{status.releases.installedVersion??'알 수 없음'} · {status.releases.latestTag??'없음'}</dd></div>}
    {status.releases&&<div><dt>자동 적용</dt><dd>{status.releases.auto?'켜짐(upgrade.autoRelease)':'꺼짐 — 확인만'}</dd></div>}
    {status.releases?.lastCheckAt&&<div><dt>마지막 확인</dt><dd>{status.releases.lastCheckAt}</dd></div>}
    {status.last?.current&&<div><dt>설치된 버전</dt><dd>{status.last.current}</dd></div>}
    {status.last?.latest&&<div><dt>레지스트리 최신</dt><dd>{status.last.latest}</dd></div>}
    {status.last&&<div><dt>마지막 확인</dt><dd>{status.last.at}</dd></div>}
   </dl>
   <p>{updateSummary(status)}</p>
   {status.applies&&<>
    {status.installMethod==='source'
     ?<p>새 태그는 업그레이드 실행기(백업·검사·재시작·실패 시 복구)로 적용됩니다. 되돌리기는 업그레이드 창에서 합니다.</p>
     :<p>적용은 터미널에서 <code>{status.applyCommand}</code> 로 합니다. 되돌리기: <code>agentos update --rollback</code></p>}
    <button type="button" disabled={check.isPending||status.checking} onClick={()=>check.mutate()}>{check.isPending||status.checking?'확인 중…':'지금 확인'}</button>
   </>}
  </>}
 </section>;
}
