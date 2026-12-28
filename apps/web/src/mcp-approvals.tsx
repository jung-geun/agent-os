import {useId,useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpApprovalList,McpApprovalView,type McpApprovalDecision} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import './mcp-servers.css';
import {errorText} from './format.ts';

/*
 * Pending approvals of MCP tool calls (apps/control/src/mcp-approvals.ts): a card per call with the server, the tool, the arguments
 * (secret values are already masked by Control) and "이번만 승인 / 이 세션 동안 승인 / 거부". Shown in 알림 센터 and in 설정 → MCP 서버.
 * The list is polled; a request decided elsewhere (Discord, Telegram) disappears by itself.
 */
export const mcpApprovalsKey=['mcp-approvals'] as const;
export const mcpApprovalsQuery={queryKey:mcpApprovalsKey,queryFn:async()=>McpApprovalList.parse(await api('/api/mcp/approvals')),refetchInterval:5_000,retry:false};
const statusText:Record<McpApprovalView['status'],string>={pending:'대기 중',approved:'승인됨',denied:'거부됨',expired:'만료됨',cancelled:'취소됨'};
export const mcpApprovalOriginText=(origin:McpApprovalView['origin'])=>origin.kind==='owner'?'웹 콘솔':origin.kind==='unknown'?'알 수 없음':origin.kind+(origin.userId?' 사용자 '+origin.userId:'');

/** How many calls wait for a decision (0 while the list is unavailable): the bell's badge. */
export function useMcpApprovalCount():number{
 const query=useQuery(mcpApprovalsQuery);
 return query.data?.items.length??0;
}

export const decideMcpApproval=(id:string,decision:McpApprovalDecision,reason='')=>api('/api/mcp/approvals/'+id+'/decision',{decision,...decision==='deny'&&reason.trim()?{reason:reason.trim()}:{}});

export function ApprovalCard({item}:{item:McpApprovalView}){
 const client=useQueryClient(),id=useId();
 const [reason,setReason]=useState('');
 const decide=useMutation({retry:false,
  mutationFn:async(decision:McpApprovalDecision)=>decideMcpApproval(item.id,decision,reason),
  onSettled:()=>client.invalidateQueries({queryKey:mcpApprovalsKey})});
 const busy=decide.isPending;
 return <article id={'notification-approval-'+item.id} tabIndex={-1} className="notification-approval mcp-approval" aria-labelledby={id+'-title'}>
  <h4 id={id+'-title'}>MCP 도구 승인 · <code>{item.server}</code> / <code>{item.tool}</code></h4>
  <p>요청자 {mcpApprovalOriginText(item.origin)} · 만료 {new Date(item.expiresAt).toLocaleTimeString('ko-KR')}</p>
  <details open><summary>인자 미리보기 · 비밀 값은 가려져 있습니다</summary><pre tabIndex={0}>{item.args}</pre></details>
  <label className="mcp-approval-reason">거부 사유 (선택)<input value={reason} maxLength={500} disabled={busy} autoComplete="off" onChange={event=>setReason(event.target.value)}/></label>
  <div className="notification-actions mcp-actions">
   <button type="button" disabled={busy} onClick={()=>decide.mutate('approve-once')}>이번만 승인</button>
   {!item.singleUse&&<button type="button" className="secondary" disabled={busy} title="이 대화(세션)가 끝날 때까지 같은 서버의 같은 도구는 묻지 않고 실행합니다" onClick={()=>decide.mutate('approve-always-this-tool')}>이 세션 동안 승인</button>}
   <button type="button" className="secondary" disabled={busy} onClick={()=>decide.mutate('deny')}>거부</button>
  </div>
  {decide.error&&<p className="mcp-notice is-error" role="alert">{errorText(decide.error)}</p>}
 </article>;
}

/** The pending cards (nothing at all while none wait and `quiet`), and the last few decisions in the MCP screen. */
export function McpApprovalCards({quiet=false,showRecent=false}:{quiet?:boolean;showRecent?:boolean}){
 const query=useQuery(mcpApprovalsQuery);
 const items=query.data?.items??[],recent=showRecent?query.data?.recent??[]:[];
 if(quiet&&!items.length&&!recent.length)return null;
 return <section className="notification-group mcp-approvals" aria-labelledby="mcp-approvals-heading">
  <h3 id="mcp-approvals-heading">MCP 도구 승인 대기 · {items.length}건</h3>
  {query.error&&!query.data&&<p className="mcp-notice is-error" role="alert">승인 대기 목록을 읽지 못했습니다. {errorText(query.error)}</p>}
  {items.map(item=><ApprovalCard key={item.id} item={item}/>)}
  {!items.length&&!query.error&&<p className="notification-empty">승인을 기다리는 MCP 도구 호출이 없습니다.</p>}
  {recent.length>0&&<details><summary>최근 처리 {recent.length}건</summary><ul className="mcp-approval-recent">{recent.map(item=><li key={item.id}><code>{item.server}/{item.tool}</code> · {statusText[item.status]}{item.decision?.reason?' · '+item.decision.reason:''}</li>)}</ul></details>}
 </section>;
}
