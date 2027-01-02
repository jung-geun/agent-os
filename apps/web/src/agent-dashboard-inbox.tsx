import {useEffect} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {NeonPlanCard,neonPlanText} from '@agent-os/contracts/neon-plan';
import {api} from './api.ts';
import {QuestionsPanel,type InboxApproval} from './agent-chat-questions.tsx';
import {ApprovalCard,decideMcpApproval,mcpApprovalsQuery,mcpApprovalOriginText} from './mcp-approvals.tsx';
import {Card as PlanCard} from './neon-plan.tsx';
import {ReviewInbox} from './review-inbox.tsx';

const Plans=z.object({items:z.array(z.object({sessionId:z.string(),title:z.string(),card:NeonPlanCard}))});
export function DashboardInbox({now,onOpen}:{now:number;onOpen:(id:string)=>void}){
 const cache=useQueryClient();
 useEffect(()=>{
  let stream:EventSource|undefined,timer:number|undefined;
  const refresh=()=>{if(timer!==undefined)return;timer=window.setTimeout(()=>{
   timer=undefined;
   if(document.hidden)return;
   for(const key of [['native-agent','questions'],['mcp-approvals'],['native-agent','dashboard-plans']])void cache.invalidateQueries({queryKey:key});
  },60);};
  const visibility=()=>{
   if(document.hidden){stream?.close();stream=undefined;}
   else if(!stream){stream=new EventSource('/api/native-agent/dashboard/inbox-events');stream.addEventListener('changed',refresh);}
  };
  visibility();document.addEventListener('visibilitychange',visibility);
  return ()=>{stream?.close();window.clearTimeout(timer);document.removeEventListener('visibilitychange',visibility);};
 },[cache]);
 const mcp=useQuery({...mcpApprovalsQuery,refetchIntervalInBackground:false});
 const plans=useQuery({queryKey:['native-agent','dashboard-plans'],queryFn:async()=>Plans.parse(await api('/api/native-agent/dashboard/plans')),retry:false,refetchInterval:5000,refetchIntervalInBackground:false});
 const extra:InboxApproval[]=(mcp.data?.items??[]).filter(item=>item.status==='pending').map(item=>({
  id:'mcp:'+item.id,kind:'mcp',at:item.requestedAt,sessionId:item.sessionId,title:item.sessionId,summary:`MCP · ${item.server} / ${item.tool} · 요청자 ${mcpApprovalOriginText(item.origin)}\n${item.args}`,
  decide:action=>decideMcpApproval(item.id,action==='once'?'approve-once':'deny'),card:<ApprovalCard item={item}/>,
 }));
 for(const {sessionId,title,card} of plans.data?.items??[])extra.push({
  id:'plan:'+card.id,kind:'plan',at:card.startedAt,sessionId,title,version:String(card.revision),summary:`${title} · ${card.goal}\n${card.plan?neonPlanText(card.plan):''}`,
  decide:action=>api(`/api/native-agent/sessions/${encodeURIComponent(sessionId)}/neon/plan/${action==='once'?'run':'discard'}`,{planId:card.id,revision:card.revision}),card:<PlanCard sessionId={sessionId} card={card}/>,
 });
 return <article className="dash-card dash-wide" aria-label="승인·질문 대기">
  <h3>승인·질문 대기</h3>
  {(mcp.isError||plans.isError)&&<p role="alert">{[mcp.isError&&'MCP',plans.isError&&'계획'].filter(Boolean).join('·')} 승인 목록을 불러오지 못했습니다.</p>}
  <QuestionsPanel sessionId={null} nowMs={now} onOpenSession={onOpen} approvals={extra} dashboard/>
  <ReviewInbox/>
 </article>;
}
