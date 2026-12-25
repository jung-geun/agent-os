import {refreshConversation} from './composer-refresh.ts';
import {useEffect,useId,useRef,useState,type FormEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {neonNeverSends,NeonPlan,neonPlanLimits,neonPlanOrder,neonPlanStages,neonRoleLabels,neonSends,NeonView,type NeonPlanCard,type NeonPlanNode} from '@agent-os/contracts/neon-plan';
import {api} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import './neon-plan.css';

/*
 * "Neon plans, AgentOS executes" in the web chat (apps/control/src/neon-plans.ts, docs/orchestrators.md):
 *  - <NeonPlannerChoice/> in the model picker: who plans larger tasks of this conversation, the current model (default) or the Neon
 *    orchestrator of the owner's Antigravity CLI. Choosing Neon is the consent to send what it lists.
 *  - <NeonPlanStrip/> above the composer: the plan `/neon <목표>` asked for, with its order and 실행 / 수정 / 버리기. Everything in it is
 *    another model's text, shown as plain text; nothing starts before 실행.
 * An older Control has no such route: both then show nothing.
 */

const keyOf=(sessionId:string|null)=>['native-agent','neon',sessionId] as const;
const path=(sessionId:string)=>'/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/neon';
export function useNeon(sessionId:string|null){
 return useQuery({queryKey:keyOf(sessionId),enabled:!!sessionId,retry:false,queryFn:async()=>NeonView.parse(await api(path(sessionId!))),
  refetchInterval:query=>query.state.data?.card?.state==='planning'?1500:false});
}
/** Asks for a plan; the strip shows it as it is made. */
export async function requestNeonPlan(sessionId:string,goal:string):Promise<NeonView>{return NeonView.parse(await api(path(sessionId)+'/plan',{goal}));}
const toComposer=()=>document.querySelector<HTMLTextAreaElement>('textarea[aria-label="에이전트에게 보낼 지시"]')?.focus();

export function NeonPlannerChoice({sessionId}:{sessionId:string|null}){
 const cache=useQueryClient(),view=useNeon(sessionId),name=useId(),[saving,setSaving]=useState(false),[error,setError]=useState('');
 if(sessionId&&!view.data)return null;
 const enabled=view.data?.enabled===true;
 const choose=async(next:boolean)=>{
  if(!sessionId||next===enabled)return;
  setSaving(true);setError('');
  try{cache.setQueryData(keyOf(sessionId),NeonView.parse(await api(path(sessionId),{enabled:next},'PUT')));}
  catch(reason){setError(messageOf(reason));}
  finally{setSaving(false);}
 };
 return <fieldset className="neon-choice" aria-busy={saving||undefined}>
  <legend>계획</legend>
  <div className="neon-choice-options">
   <label><input type="radio" name={name} checked={!enabled} disabled={!sessionId} onChange={()=>void choose(false)}/><span>현재 모델</span></label>
   <label><input type="radio" name={name} checked={enabled} disabled={!sessionId} onChange={()=>void choose(true)}/><span>Neon 오케스트레이터</span></label>
  </div>
  {!sessionId?<p>대화를 시작하면 고를 수 있습니다.</p>
   :<p>{enabled?'큰 작업이면 이 대화의 모델이 Neon에게 계획을 물을 수 있습니다. 실행은 그대로 이 대화의 모델이 합니다.':'켜면 큰 작업의 계획만 Neon에게 물을 수 있습니다.'}</p>}
  {view.data&&!view.data.ready&&<p className="neon-warn">{view.data.reason}</p>}
  {error&&<p role="alert" className="neon-error">{error}</p>}
  <details><summary>Neon에게 보내는 것</summary>
   <ul>{neonSends.map(item=><li key={item}>{item}</li>)}<li>켜 두었을 때는 이 대화의 모델이 쓴 목표와 짧은 배경 설명 (비밀값은 지움)</li></ul>
   <p>{neonNeverSends} Antigravity CLI에 로그인한 Google 계정으로 보냅니다.</p>
  </details>
 </fieldset>;
}

const seconds=(ms:number)=>Math.max(1,Math.round(ms/1000))+'초';
function Elapsed({from}:{from:string}){
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(timer);},[]);
 const past=now-Date.parse(from);
 return past>1000&&past<600_000?<span className="neon-meta" aria-hidden="true">{seconds(past)}</span>:null;
}

function Steps({plan}:{plan:NeonPlan}){
 const order=neonPlanOrder(plan),number=new Map(order.map((node,index)=>[node.id,index+1])),stages=neonPlanStages(plan);
 return <div className="neon-plan-body" tabIndex={0} role="group" aria-label="계획 내용">
  <ol className="neon-stages">{stages.map((stage,index)=><li key={index}>
   <p className="neon-stage">{index+1}단계{stage.length>1&&<span> · {stage.length}개를 함께 진행할 수 있음</span>}</p>
   <ul>{stage.map(node=><li key={node.id} className="neon-node">
    <details><summary><span className="neon-number">{number.get(node.id)}</span><span className="neon-title">{node.title}</span><span className="neon-role">{neonRoleLabels[node.role]}</span></summary>
     <dl><dt>할 일</dt><dd>{node.task}</dd><dt>확인</dt><dd>{node.check}</dd></dl>
    </details>
    {node.dependsOn.length>0&&<p className="neon-after">{node.dependsOn.map(id=>number.get(id)).sort((a,b)=>a!-b!).join('·')}번이 끝난 뒤</p>}
   </li>)}</ul>
  </li>)}</ol>
  {([['가정',plan.assumptions],['위험',plan.risks]] as const).map(([title,items])=>items.length>0&&<section key={title} className="neon-notes"><h4>{title}</h4><ul>{items.map((item,index)=><li key={index}>{item}</li>)}</ul></section>)}
 </div>;
}

type Draft=Omit<NeonPlanNode,'dependsOn'>&{after:string};
function PlanEditor({plan,busy,onSave,onCancel}:{plan:NeonPlan;busy:boolean;onSave:(plan:NeonPlan)=>void;onCancel:()=>void}){
 const [nodes,setNodes]=useState<Draft[]>(()=>neonPlanOrder(plan).map(({dependsOn,...node})=>({...node,after:dependsOn.join(', ')}))),[problem,setProblem]=useState('');
 const first=useRef<HTMLInputElement>(null),form=useRef<HTMLFormElement>(null);
 useEffect(()=>first.current?.focus(),[]);
 const set=(id:string,patch:Partial<Draft>)=>setNodes(list=>list.map(node=>node.id===id?{...node,...patch}:node));
 const ids=(text:string)=>[...new Set(text.split(/[\s,]+/).filter(Boolean))];
 const remove=(id:string)=>{setNodes(list=>list.filter(node=>node.id!==id).map(node=>({...node,after:ids(node.after).filter(item=>item!==id).join(', ')})));form.current?.querySelector<HTMLElement>('input')?.focus();};
 const save=(event:FormEvent)=>{
  event.preventDefault();
  const next=NeonPlan.safeParse({...plan,nodes:nodes.map(({after,...node})=>({...node,dependsOn:ids(after)}))});
  if(next.success){setProblem('');onSave(next.data);return;}
  const issue=next.error.issues[0]!,at=typeof issue.path[1]==='number'?nodes[issue.path[1]]:undefined;
  setProblem((at?'"'+(at.title||at.id)+'": ':'')+(issue.code==='custom'?/cycle/.test(issue.message)?'단계의 순서가 서로 물려 있습니다.':/unknown dependency/.test(issue.message)?'없는 단계를 먼저 할 단계로 적었습니다.':'계획이 올바르지 않습니다.':issue.code==='too_big'?'너무 깁니다.':'빈 칸이나 잘못된 값이 있습니다.'));
 };
 return <form ref={form} className="neon-editor" aria-label="계획 수정" onSubmit={save} onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();onCancel();}}}>
  <div className="neon-plan-body">{nodes.map((node,index)=><fieldset key={node.id} className="neon-edit-node">
   <legend>{index+1}. <code>{node.id}</code></legend>
   <label>제목<input ref={index===0?first:undefined} value={node.title} maxLength={neonPlanLimits.titleChars} onChange={event=>set(node.id,{title:event.target.value})}/></label>
   <label>할 일<textarea rows={3} value={node.task} maxLength={neonPlanLimits.taskChars} onChange={event=>set(node.id,{task:event.target.value})}/></label>
   <label>확인 방법<textarea rows={2} value={node.check} maxLength={neonPlanLimits.checkChars} onChange={event=>set(node.id,{check:event.target.value})}/></label>
   <div className="neon-edit-row">
    <label>종류<select value={node.role} onChange={event=>set(node.id,{role:event.target.value as NeonPlanNode['role']})}>{Object.entries(neonRoleLabels).map(([role,label])=><option key={role} value={role}>{label}</option>)}</select></label>
    <label className="neon-edit-after">먼저 끝낼 단계 (이름을 쉼표로)<input value={node.after} onChange={event=>set(node.id,{after:event.target.value})}/></label>
    <button type="button" className="neon-button" disabled={nodes.length===1} aria-label={(index+1)+'번 단계 빼기'} onClick={()=>remove(node.id)}>빼기</button>
   </div>
  </fieldset>)}</div>
  {problem&&<p role="alert" className="neon-error">{problem}</p>}
  <div className="neon-actions"><button type="submit" className="neon-button is-primary" disabled={busy}>저장</button><button type="button" className="neon-button" onClick={onCancel}>수정 취소</button></div>
 </form>;
}

/** The conversation's plan card. */
export function NeonPlanStrip({sessionId}:{sessionId:string|null}){
 const view=useNeon(sessionId),card=view.data?.card;
 return sessionId&&card?<Card key={card.id} sessionId={sessionId} card={card}/>:null;
}
export function Card({sessionId,card}:{sessionId:string;card:NeonPlanCard}){
 const cache=useQueryClient(),[open,setOpen]=useState(true),[editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const editButton=useRef<HTMLButtonElement>(null),wasEditing=useRef(false),body=useId();
 // The focus goes back to 수정 when the editor closes.
 useEffect(()=>{if(wasEditing.current&&!editing)editButton.current?.focus();wasEditing.current=editing;},[editing]);
 const act=async(work:()=>Promise<unknown>,done?:()=>void)=>{
  setBusy(true);setError('');
  try{cache.setQueryData(keyOf(sessionId),NeonView.parse(await work()));done?.();}
  catch(reason){setError(messageOf(reason));void cache.invalidateQueries({queryKey:keyOf(sessionId)});}
  finally{setBusy(false);void cache.invalidateQueries({queryKey:['native-agent','dashboard-plans']});}
 };
 const at={planId:card.id,revision:card.revision};
 const run=()=>act(async()=>(await api<{view:unknown}>(path(sessionId)+'/plan/run',at)).view,()=>{void refreshConversation(cache,sessionId,'send');toComposer();});
 const discard=()=>act(()=>api(path(sessionId)+'/plan/discard',at),toComposer);
 const again=()=>act(()=>requestNeonPlan(sessionId,card.goal));
 const save=(plan:NeonPlan)=>act(()=>api(path(sessionId)+'/plan',{...at,plan},'PUT'),()=>setEditing(false));
 const plan=card.state==='ready'?card.plan:null;
 const meta=[card.state!=='planning'&&(card.reply?.name??'모델 정보 없음'),card.reply?.effort,card.durationMs===null?'':seconds(card.durationMs),card.state==='ready'||card.state==='draft'?card.tokens===null?'토큰 수 알 수 없음':'토큰 '+card.tokens.toLocaleString('ko-KR'):'',card.revision?'수정됨':''].filter(Boolean).join(' · ');
 return <section className="neon-card" aria-label="Neon 계획" data-state={card.state} aria-busy={busy||undefined}>
  <header>
   <strong>{plan?'Neon의 계획 · '+plan.nodes.length+'개 작업':card.state==='planning'?'Neon이 계획을 만드는 중…':card.state==='draft'?'Neon의 초안':'Neon 계획을 받지 못했습니다'}</strong>
   {card.state==='planning'?<Elapsed from={card.startedAt}/>:meta&&<span className="neon-meta">{meta}</span>}
   {plan&&!editing&&<button type="button" className="neon-button is-quiet" aria-expanded={open} aria-controls={body} onClick={()=>setOpen(value=>!value)}>{open?'접기':'펼치기'}</button>}
  </header>
  <p className="neon-goal" title={card.goal}>목표: {card.goal}</p>
  <p className="neon-sr-only" role="status">{card.state==='planning'?'Neon이 계획을 만드는 중입니다.':card.state==='ready'?'Neon의 계획이 도착했습니다. 확인한 뒤 실행하세요.':card.state==='draft'?'Neon의 초안이 도착했습니다.':'Neon 계획을 받지 못했습니다.'}</p>
  {card.state==='failed'&&<p className="neon-warn">{card.reason} 다른 계정·모델·유료 API로 바꾸지 않았습니다. {card.fallback?'대신 이 대화의 모델에게 계획을 맡겼습니다.':'메시지를 보내면 이 대화의 모델이 직접 계획합니다.'}</p>}
  {card.state==='draft'&&<><p className="neon-warn">{card.reason} 실행할 수 없고 참고만 할 수 있습니다.</p><pre className="neon-plan-body neon-draft" tabIndex={0} aria-label="초안 내용">{card.draft}</pre></>}
  {plan&&(editing?<PlanEditor plan={plan} busy={busy} onSave={next=>void save(next)} onCancel={()=>setEditing(false)}/>
   :<div id={body} hidden={!open}><Steps plan={plan}/><p className="neon-hint">다른 모델이 쓴 제안입니다. 실행을 눌러야 이 대화의 모델이 시작하고, 권한 모드와 확인 카드는 평소와 같습니다.</p></div>)}
  {error&&<p role="alert" className="neon-error">{error}</p>}
  {!editing&&<div className="neon-actions">
   {plan&&<><button type="button" className="neon-button is-primary" disabled={busy} onClick={()=>void run()}>실행</button><button ref={editButton} type="button" className="neon-button" disabled={busy} onClick={()=>{setOpen(true);setEditing(true);}}>수정</button></>}
   {(card.state==='draft'||card.state==='failed')&&<button type="button" className="neon-button" disabled={busy} onClick={()=>void again()}>다시 요청</button>}
   <button type="button" className="neon-button" disabled={busy} onClick={()=>void discard()}>{card.state==='planning'?'취소':card.state==='failed'?'닫기':'버리기'}</button>
  </div>}
 </section>;
}
