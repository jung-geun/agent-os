import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {AntigravityConnectResult,AntigravityStatus,antigravityCapabilities,antigravityLoginLabels,type AntigravityUsage} from '@agent-os/contracts/antigravity-gemini';
import {checkSummary,type ConnectionCheckResult} from '@agent-os/contracts/model-connection-guide';
import {api} from './api.ts';
import './cli-agent-connect.css';
import {errorText} from './format.ts';
import {quotaLine} from './provider-quota.tsx';

/*
 * "Gemini (Antigravity CLI)": the Gemini subscription through the owner's own Antigravity CLI (`agy`), as a model connection
 * (CLI 위임 mode; apps/control/src/antigravity-model-connections.ts, docs/antigravity.md). Detects the install, asks the CLI
 * (`agy login --status`) whether it is signed in, makes the connection with the models the CLI lists, tests it with one short
 * reply and reads the plan's quota. AgentOS never signs in for the CLI and never reads its token files.
 *
 * Usage: <AntigravityGeminiConnect/> inside the Google provider's CLI 실행 card (provider-add-flow.tsx).
 */

const statusKey=['antigravity-cli'] as const;
const supportText={yes:'지원',partial:'일부',no:'없음'} as const;

export function AntigravityGeminiConnect(){
 const client=useQueryClient();
 const status=useQuery({queryKey:statusKey,queryFn:async()=>AntigravityStatus.parse(await api('/api/model-cli/antigravity')),staleTime:15_000});
 const refreshAll=()=>Promise.all([client.invalidateQueries({queryKey:statusKey}),client.invalidateQueries({queryKey:['model-connections']})]);
 const connect=useMutation({retry:false,mutationFn:async()=>AntigravityConnectResult.parse(await api('/api/model-cli/antigravity/connect',{})),onSuccess:async result=>{client.setQueryData(statusKey,result.status);await refreshAll();}});
 const connection=status.data?.connection??null;
 const test=useMutation({retry:false,mutationFn:async()=>api<ConnectionCheckResult>('/api/model-connections/'+connection!.id+'/check',{inference:true})});
 const usage=useMutation({retry:false,mutationFn:async()=>{const row=await api<{antigravityUsage?:AntigravityUsage}>('/api/model-connections/'+connection!.id+'/usage',{});await refreshAll();return row.antigravityUsage;}});
 const remove=useMutation({retry:false,mutationFn:async()=>api('/api/model-connections/'+connection!.id+'/disconnect',{}),onSuccess:async()=>{test.reset();usage.reset();await refreshAll();}});
 if(status.isPending)return <section className="cli-agent-connect" aria-busy="true"><p>Antigravity CLI 상태를 확인하는 중…</p></section>;
 if(status.isError||!status.data)return <section className="cli-agent-connect"><p className="cli-agent-notice is-error" role="alert">{errorText(status.error)}</p></section>;
 const {probe}=status.data;
 const busy=connect.isPending||test.isPending||usage.isPending||remove.isPending||status.isFetching;
 const lines=usage.data??connection?.usage;
 return <section className="cli-agent-connect" aria-label="Gemini 구독 (Antigravity CLI) 모델 연결">
  <header className="cli-agent-head">
   <h3>Gemini 구독 모델 (Antigravity CLI)</h3>
   <span className={'cli-agent-login is-'+(probe.login==='ok'?'logged-in':probe.login==='required'?'logged-out':probe.login==='unknown'?'unknown':'not-installed')}>{antigravityLoginLabels[probe.login]}</span>
   {connection&&<span className="cli-agent-badge is-installed">연결됨</span>}
  </header>
  <p className="cli-agent-intro">이 Mac의 <code>agy</code>에 로그인된 Google 계정의 Gemini 구독을 모델 프로바이더로 씁니다. 답을 받을 때마다 CLI를 한 번 실행하는 <strong>CLI 위임</strong> 방식이라 아래 한계가 있습니다.</p>
  <p>{probe.installed?<>설치됨{probe.version?' · '+probe.version:''} <code>{probe.binaryPath}</code></>:<>설치되어 있지 않습니다. 설치: <code>{status.data.install.command}</code></>}</p>
  {probe.installed&&probe.login!=='ok'&&<p className="cli-agent-notice" role="status">{probe.detail??status.data.blocked} 이 결과는 AgentOS 서비스에서 확인한 상태입니다. 터미널에서는 이미 로그인됐다면 다시 로그인하기 전에 서비스와 터미널의 실행 환경 차이를 확인하세요.</p>}
  {connection&&<>
   <p>연결: <strong>{connection.label}</strong> · 모델 {connection.models.length}개 ({connection.modelSource==='cli'?'CLI가 알려 준 목록':connection.modelSource==='catalog'?'기본 목록':'CLI 기본 모델만'})</p>
   <ul className="cli-agent-detail">{connection.models.map(model=><li key={model.id}>{model.name} <code>{model.id}</code></li>)}</ul>
   {lines&&<p className="cli-agent-detail">남은 한도: {lines.available?quotaLine({antigravityUsage:lines}):'조회 불가'+(lines.reason?' — '+lines.reason:'')}</p>}
  </>}
  <div className="cli-agent-actions">
   <button type="button" className="secondary" disabled={busy} onClick={()=>void status.refetch()}>{status.isFetching?'확인 중…':'다시 확인'}</button>
   <button type="button" disabled={busy||!status.data.canConnect} onClick={()=>connect.mutate()}>{connect.isPending?'연결하는 중…':connection?'모델 목록 갱신':'연결 만들기'}</button>
   {connection&&<button type="button" disabled={busy||!status.data.canConnect} onClick={()=>test.mutate()}>{test.isPending?'시험 중…':'연결 시험'}</button>}
   {connection&&<button type="button" className="secondary" disabled={busy} onClick={()=>usage.mutate()}>{usage.isPending?'읽는 중…':'한도 조회'}</button>}
   {connection&&<button type="button" className="secondary" disabled={busy} onClick={()=>remove.mutate()}>연결 해제</button>}
  </div>
  {!status.data.canConnect&&status.data.blocked&&<p className="cli-agent-detail">{status.data.blocked}</p>}
  {[connect,test,usage,remove].map((mutation,index)=>mutation.isError?<p key={index} className="cli-agent-notice is-error" role="alert">{errorText(mutation.error)}</p>:null)}
  {test.data&&<p className={'cli-agent-notice'+(test.data.ok?'':' is-error')} role="status">{checkSummary(test.data)}</p>}
  <details>
   <summary>한계와 격리 (CLI 위임 방식)</summary>
   <table className="provider-caps"><caption>이 연결이 되는 것과 안 되는 것</caption>
    <thead><tr><th scope="col">기능</th><th scope="col">지원</th><th scope="col">설명</th></tr></thead>
    <tbody>{antigravityCapabilities.map(item=><tr key={item.item}><th scope="row">{item.item}</th><td data-support={item.support}>{supportText[item.support]}</td><td>{item.note}</td></tr>)}</tbody>
   </table>
   <p className="cli-agent-detail">격리: 매 답변마다 빈 임시 폴더에서 셸·표준입력 없이 실행하고(끝나면 삭제), 시간·출력 크기를 제한하며, API 키 환경 변수는 넘기지 않습니다. 권한 확인을 건너뛰는 옵션은 쓰지 않습니다.</p>
  </details>
 </section>;
}
