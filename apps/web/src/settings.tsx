import {useRef,useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {Link} from 'react-router';
import {api} from './api.ts';
import {MacGroup,MacGroupItem,MacValueRow} from './mac-app/index.ts';
import './settings.css';

interface Limits{maxRuns:number;maxSandboxes:number;cpu:number;memoryMiB:number;maxDepth:number;maxChildren:number}
export interface Settings{home:string;vault:string;origin:string;remoteMcpReady:boolean;platform:string;arch:string;limits:Limits;credentials:{openai:boolean;anthropic:boolean;mem0:boolean}}
interface Grant{grant_id:string;oauth_client_id:string;prefixes:string[];permissions:string[];state:string}
interface VaultStatus{vault?:{id:string;state:string;managed_writes_enabled:boolean;reconciliation_generation:number;reconciliation_completed_at:string|null}|null;embedding_configured:boolean;diagnostics:number}
/** Shared query definitions: control-panel tiles and detail views read the same cache entries. */
export const settingsQuery=queryOptions({queryKey:['settings'],queryFn:()=>api<Settings>('/api/settings')});
export const vaultStatusQuery=queryOptions({queryKey:['knowledge','status'],queryFn:()=>api<VaultStatus>('/api/knowledge/index-status')});
export const clientGrantsQuery=queryOptions({queryKey:['client-grants'],queryFn:()=>api<{grants:Grant[]}>('/api/owner/oauth/grants')});

export function useSettingsMutation(){
 const cache=useQueryClient();
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const lock=useRef(false);
 async function run(fn:()=>Promise<unknown>,message='설정을 저장했습니다.'){
  if(lock.current)return;
  lock.current=true;setError('');setNotice('');setBusy(true);
  try{await fn();setNotice(message);await cache.invalidateQueries();}
  catch(error){setError(error instanceof Error?error.message:'설정 실패');}
  finally{lock.current=false;setBusy(false);}
 }
 return {run,error,notice,busy};
}

export function EnvironmentSettings(){
 const settings=useQuery(settingsQuery);
 return <section aria-labelledby="environment-heading" className="mac-pane"><h2 id="environment-heading">실행 환경</h2>
  {settings.isPending?<p role="status">설정 확인 중…</p>:settings.error?<p role="alert" className="error">{settings.error.message}</p>:settings.data&&<MacGroup title="호스트" footer="실제 macOS 작업은 별도 host bridge 승인 범위에서 실행합니다. Linux sandbox의 격리 보장을 native 작업에 적용하지 않습니다.">
   <MacValueRow label="호스트">{settings.data.platform}/{settings.data.arch}</MacValueRow>
   <MacValueRow label="데이터 루트"><code>{settings.data.home}</code></MacValueRow>
   <MacValueRow label="서비스 origin"><code>{settings.data.origin}</code></MacValueRow>
  </MacGroup>}
 </section>;
}

export function VaultSettings(){
 const settings=useQuery(settingsQuery);
 const vault=useQuery({...vaultStatusQuery,refetchInterval:15000});
 const {run,error,notice,busy}=useSettingsMutation();
 return <section aria-labelledby="vault-heading" className="mac-pane"><h2 id="vault-heading">Obsidian vault 등록·상태</h2>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {settings.isPending?<p role="status">설정 확인 중…</p>:settings.error?<p role="alert" className="error">{settings.error.message}</p>:settings.data&&<MacGroup title="경로" footer={<>이 경로는 호스트의 <code>AGENT_OS_VAULT</code> 설정입니다. 경로 변경은 호스트 설정에서 수행합니다. 기존 사용자 노트는 읽기 전용이며 앱이 닫혀 있어도 색인합니다.</>}><MacValueRow label="설정된 vault"><code>{settings.data.vault}</code></MacValueRow></MacGroup>}
  {vault.isPending?<p role="status">vault 상태 확인 중…</p>:vault.error?<p role="alert" className="error">{vault.error.message}</p>:vault.data&&<>
   <MacGroup title="상태">
    <MacValueRow label="vault 상태">{vault.data.vault?.state??'미등록'}</MacValueRow>
    <MacValueRow label="관리 폴더 소유">{vault.data.vault?.managed_writes_enabled?'등록됨':'등록되지 않음'}</MacValueRow>
    {vault.data.vault&&<><MacValueRow label="vault ID"><code>{vault.data.vault.id}</code></MacValueRow><MacValueRow label="마지막 전체 조정">{vault.data.vault.reconciliation_completed_at??'완료 이력 없음'} · generation {vault.data.vault.reconciliation_generation}</MacValueRow></>}
    <MacValueRow label="임베딩">{vault.data.embedding_configured?'구성됨':'미설정 · keyword 검색 사용 가능'}</MacValueRow>
    <MacValueRow label="색인 진단">{vault.data.diagnostics}개</MacValueRow>
   </MacGroup>
   {!vault.data.vault?.managed_writes_enabled&&<MacGroup title="관리 폴더"><MacGroupItem><form onSubmit={event=>{event.preventDefault();void run(()=>api('/api/knowledge/register',{}),'서비스 전용 폴더를 등록했습니다. 기존 사용자 노트는 변경하지 않습니다.');}} className="settings-form">
    <p>등록 시 <code>AgentOS/records/</code>와 <code>AgentOS/relations/</code>에 소유 marker와 새 기록을 만들 수 있습니다. 이미 있는 폴더에 marker가 없거나 다른 vault 소유이면 서버가 거부합니다.</p>
    <label className="settings-check"><input type="checkbox" required disabled={busy}/>위 두 관리 폴더의 소유 등록과 append-only 기록을 허용합니다.</label>
    <button disabled={busy} type="submit">서비스 전용 폴더 소유 등록</button>
   </form></MacGroupItem></MacGroup>}
  </>}
  <p><Link to="/vault?tab=knowledge">Agent Vault에서 지식 검색·원본·색인 진단·재색인 열기</Link></p>
 </section>;
}

export function KnowledgeMcpSettings(){
 const settings=useQuery(settingsQuery);
 const grants=useQuery(clientGrantsQuery);
 const {run,error,notice,busy}=useSettingsMutation();
 return <section aria-labelledby="mcp-heading"><h2 id="mcp-heading">외부 지식 MCP</h2>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {settings.isPending?<p role="status">설정 확인 중…</p>:settings.error?<p role="alert" className="error">{settings.error.message}</p>:settings.data&&<><p>{settings.data.remoteMcpReady?'공개 HTTPS origin이 설정되었습니다. 각 클라이언트의 실제 OAuth 연결을 별도로 확인하세요.':'현재 주소는 loopback 또는 LAN 테스트용입니다. Notion 원격 연결에는 별도의 공개 HTTPS 주소가 필요합니다.'}</p><p><code>{settings.data.origin}/mcp</code></p></>}
  <p>클라이언트의 OAuth 연결에서 경로와 read/write를 선택합니다. 외부 클라이언트는 승인한 지식 도구만 사용하며 터미널·에이전트·공유/개인 메모리·호스트 도구 권한은 받지 않습니다.</p>
  {grants.isPending?<p role="status">클라이언트 승인 확인 중…</p>:grants.error?<p role="alert" className="error">{grants.error.message}</p>:<><div className="table-scroll"><table className="table-stack"><caption>외부 클라이언트의 경로·권한 승인</caption><thead><tr><th scope="col">클라이언트 / grant</th><th scope="col">허용 경로</th><th scope="col">권한</th><th scope="col">상태</th><th scope="col">관리</th></tr></thead><tbody>{grants.data?.grants.map(grant=><tr key={grant.grant_id}><td className="cell-wide"><code className="cell-title">{grant.oauth_client_id}</code><small>{grant.grant_id}</small></td><td data-label="허용 경로">{grant.prefixes.join(', ')}</td><td className="nowrap" data-label="권한">{grant.permissions.join(', ')}</td><td className="nowrap" data-label="상태">{grant.state}</td><td data-label="관리"><button className="secondary" disabled={busy||grant.state==='revoked'} onClick={()=>void run(()=>api('/api/owner/oauth/grants/'+grant.grant_id+'/revoke',{}),'승인을 취소했습니다. 기존 token으로 이 grant에 접근할 수 없습니다.')} aria-label={`${grant.oauth_client_id} 승인 취소`}>승인 취소</button></td></tr>)}</tbody></table></div>{grants.data?.grants.length===0&&<p className="empty">승인된 외부 클라이언트가 없습니다. 클라이언트에서 MCP URL로 OAuth 연결을 시작하세요.</p>}</>}
 </section>;
}
