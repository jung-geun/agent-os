import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import type {ReleaseWatchStatus} from '@agent-os/contracts/upgrade';
import {api} from '../../api.ts';
import {MacButton,MacGroup,MacRow,MacValueRow} from '../../mac-app/index.ts';
import {errorText,when} from '../../format.ts';

/* 업데이트 패널: 현재 버전·채널·새 버전과 적용 방법. npm은 터미널의 agentos update, 소스(git)는 릴리스 태그 자동 적용(upgrade.autoRelease). */
export interface UpdateCheck{at:string;channel:string;distTag:string;current:string|null;latest:string|null;available:boolean;downloaded:string|null;error:string|null;source?:"npm"|"github";applying?:string|null}
export interface InstalledReleases{releases:{version:string;installedAt:string}[];last:{at:string;from:string|null;to:string|null;outcome:string;error:string|null}|null;rolledBack:Record<string,number>}
export interface UpdateStatus{installed?:InstalledReleases|null;installMethod:string;applies:boolean;guidance:string;settings:{channel:string;auto:string};last:UpdateCheck|null;checking:boolean;applyCommand:string;releases?:ReleaseWatchStatus|null}
export const updateStatusKey=['plugin','agent-update','status'] as const;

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
 return <section className="agent-update-panel mac-pane" aria-labelledby="agent-update-heading">
  <h2 id="agent-update-heading">AgentOS 업데이트</h2>
  {query.isPending&&<p role="status">불러오는 중…</p>}
  {query.error&&<p role="alert">{errorText(query.error)}</p>}
  {check.error&&<p role="alert">{errorText(check.error)}</p>}
  {status&&<>
   <MacGroup title="상태" footer={updateSummary(status)}>
    <MacValueRow label="설치 방식">{status.installMethod==='npm'&&status.last?.source==='github'?'릴리스 번들 (GitHub 릴리스)':status.installMethod==='npm'?'npm 패키지':status.installMethod==='source'?'소스(git)':status.installMethod}</MacValueRow>
    {status.applies&&status.installMethod!=='source'&&<MacValueRow label="채널 · 자동">{status.settings.channel} · {status.settings.auto}</MacValueRow>}
    {status.releases&&<MacValueRow label="설치된 버전 · 최신 태그">{status.releases.installedVersion??'알 수 없음'} · {status.releases.latestTag??'없음'}</MacValueRow>}
    {status.releases&&<MacValueRow label="자동 적용">{status.releases.auto?'켜짐(upgrade.autoRelease)':'꺼짐 — 확인만'}</MacValueRow>}
    {status.releases?.lastCheckAt&&<MacValueRow label="마지막 확인">{status.releases.lastCheckAt}</MacValueRow>}
    {status.last?.current&&<MacValueRow label="설치된 버전">{status.last.current}</MacValueRow>}
    {status.last?.latest&&<MacValueRow label={status.last.source==='github'?'최신 릴리스':'레지스트리 최신'}>{status.last.latest}</MacValueRow>}
    {status.last&&<MacValueRow label="마지막 확인">{when(status.last.at,{empty:'아직 없음',keepRaw:false})}{status.applies&&status.installMethod!=='source'?' · '+(status.last.source==='github'?'1':'24')+'시간마다':''}</MacValueRow>}
    {status.applies&&<MacRow label="새 버전 확인" description={status.installMethod==='source'
     ?'새 태그는 업그레이드 실행기(백업·검사·재시작·실패 시 복구)로 적용됩니다. 되돌리기는 업그레이드 창에서 합니다.'
     :status.settings.auto==='apply'
      ?<>자동 적용이 켜져 있어 새 버전을 찾으면 바로 적용합니다(진행 중인 에이전트 작업은 이전 버전에서 끝까지). 되돌리기: <code>agentos update --rollback</code></>
      :<>적용은 터미널에서 <code>{status.applyCommand}</code> 로 합니다. 되돌리기: <code>agentos update --rollback</code></>}>
     <MacButton role="secondary" disabled={check.isPending||status.checking} onClick={()=>check.mutate()}>{check.isPending||status.checking?'확인 중…':status.settings.auto==='apply'&&status.installMethod!=='source'?'지금 확인·적용':'지금 확인'}</MacButton>
    </MacRow>}
   </MacGroup>
  </>}
 </section>;
}
