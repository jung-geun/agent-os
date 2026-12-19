import {useEffect,useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {NativeQueue,type NativeQueueItem,type NativeQueueMode} from '@agent-os/contracts/native-agent';
import {api} from './api.ts';
import {messageOf} from './agent-chat-settings.tsx';
import './agent-chat-queue.css';

/**
 * The conversation's message queue above the composer (native-queue-mode.ts): "대기 중 N개" folds open to every waiting message —
 * "끝난 뒤" (sent as a follow-up), "대기" (could not go into the run), "전달 중" (steered into the working run, not yet read by the
 * model; shown only). Once the model has read a steered message it leaves the list (run.queue_changed "read"), so the strip goes
 * away when nothing is left; answers to questions never show here (their cards show them).
 * A waiting one can be edited, cancelled and moved up or down until it starts; "모두 비우기" cancels all of them. Other windows and
 * channels change the queue too: the conversation's events (run.queued, run.started, run.finished, run.steered, run.queue_changed)
 * read it again (queueKey), and it is polled slowly while anything is listed (a "전달 중" one too: the "read" event can be missed
 * while the stream reconnects after an AgentOS restart or a generation handover). Once the conversation is no longer busy nothing can
 * still be in delivery, so the strip drops the "전달 중" ones at once and reads the queue again.
 */
export const queueKey=(sessionId:string|null)=>['native-agent','queue',sessionId] as const;
export const queueEvents:ReadonlySet<string>=new Set(['run.queued','run.started','run.finished','run.steered','run.merged','run.queue_changed']);
const path=(sessionId:string)=>'/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/queue';

export function useQueue(sessionId:string|null){
 return useQuery({queryKey:queueKey(sessionId),enabled:!!sessionId,retry:false,refetchOnWindowFocus:false,
  queryFn:async()=>NativeQueue.parse(await api(path(sessionId!))),
  refetchInterval:query=>query.state.data?.items.length?5000:false});
}

export const modeLabel=(mode:NativeQueueMode)=>mode==='followUp'?'끝난 뒤 보내기':'지금 끼어들기';
const kindLabel=(item:NativeQueueItem)=>item.delivered?'전달 중':item.kind==='followUp'?'끝난 뒤':item.resumed?'이어서 진행':'대기';
const kindTitle=(item:NativeQueueItem)=>item.delivered?'진행 중인 작업에 전달되었고 다음 단계에서 읽습니다(읽으면 여기서 사라집니다). 취소할 수 없습니다.':item.kind==='followUp'?'지금 작업이 끝나면 새 턴으로 보냅니다.':'진행 중인 작업에 넣을 수 없어(권한·재시작·한도) 끝난 뒤 따로 처리합니다.';

export function QueueStrip({sessionId,initialOpen=false,working=true}:{sessionId:string|null;/** Unfolded from the start (tests, a deep link). */initialOpen?:boolean;/** Whether the conversation still works (its run, or one queued): false drops "전달 중" ones. */working?:boolean}){
 const cache=useQueryClient(),queue=useQueue(sessionId);
 const [open,setOpen]=useState(initialOpen),[editing,setEditing]=useState<{id:string;text:string}|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 // The run ended (or was taken over): read the queue again rather than wait for the next poll.
 const was=useRef(working);
 useEffect(()=>{if(was.current&&!working&&sessionId)void cache.invalidateQueries({queryKey:queueKey(sessionId)});was.current=working;},[working,sessionId,cache]);
 const all=queue.data?.items??[],items=working&&queue.data?.running!==false?all:all.filter(item=>!item.delivered);
 const pending=items.filter(item=>!item.delivered),delivered=items.filter(item=>item.delivered);
 if(!sessionId||!items.length)return null;
 const act=async(run:()=>Promise<unknown>)=>{
  setBusy(true);setError('');
  try{const next=await run();if(next&&typeof next==='object'&&'items' in next)cache.setQueryData(queueKey(sessionId),NativeQueue.parse(next));else await cache.invalidateQueries({queryKey:queueKey(sessionId)});void cache.invalidateQueries({queryKey:['native-agent','sessions']});}
  catch(reason){setError(messageOf(reason));await cache.invalidateQueries({queryKey:queueKey(sessionId)});}
  finally{setBusy(false);}
 };
 const cancel=(item:NativeQueueItem)=>act(()=>api(path(sessionId)+'/'+encodeURIComponent(item.id),undefined,'DELETE'));
 const save=(item:NativeQueueItem,text:string)=>act(async()=>{const next=await api(path(sessionId)+'/'+encodeURIComponent(item.id),{message:text},'PUT');setEditing(null);return next;});
 const move=(index:number,by:-1|1)=>{
  const order=pending.map(item=>item.runId),target=index+by;
  if(target<0||target>=order.length)return;
  [order[index],order[target]]=[order[target]!,order[index]!];
  void act(()=>api(path(sessionId)+'/order',{order},'PUT'));
 };
 const clear=()=>act(async()=>(await api<{queue:unknown}>(path(sessionId),undefined,'DELETE')).queue);
 const summary=pending.length?'대기 중 '+pending.length+'개':'전달 중 '+delivered.length+'개';
 return <section className="chat-queue" aria-label="대기 중인 메시지">
  <div className="chat-queue-bar">
   <button type="button" className="chat-queue-toggle" aria-expanded={open} aria-controls="chat-queue-list" onClick={()=>setOpen(value=>!value)}>
    <span aria-hidden="true">{open?'▾':'▸'}</span> {summary}{pending.length>0&&delivered.length>0&&<span className="chat-queue-muted"> · 전달 중 {delivered.length}개</span>}
   </button>
   {open&&pending.length>1&&<button type="button" className="chat-link-button" disabled={busy} onClick={()=>void clear()}>모두 비우기</button>}
  </div>
  {error&&<p role="alert" className="chat-error">{error}</p>}
  {open&&<ol id="chat-queue-list" className="chat-queue-list">
   {delivered.map(item=><li key={item.id} className="chat-queue-item" data-delivered="true">
    <span className="chat-queue-kind" title={kindTitle(item)}>{kindLabel(item)}</span>
    <span className="chat-queue-text">{item.sender?<b>{item.sender}: </b>:null}{item.text}</span>
   </li>)}
   {pending.map((item,index)=><li key={item.id} className="chat-queue-item">
    <span className="chat-queue-kind" data-kind={item.kind} title={kindTitle(item)}>{kindLabel(item)}</span>
    {editing?.id===item.id
     ?<form className="chat-queue-edit" onSubmit={event=>{event.preventDefault();if(editing.text.trim())void save(item,editing.text.trim());}}>
      <textarea aria-label="대기 중인 메시지 고치기" rows={2} maxLength={32000} value={editing.text} autoFocus onChange={event=>setEditing({id:item.id,text:event.target.value})}
       onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();setEditing(null);}else if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();if(editing.text.trim())void save(item,editing.text.trim());}}}/>
      <div className="chat-queue-actions"><button type="submit" className="chat-link-button" disabled={busy||!editing.text.trim()}>저장</button><button type="button" className="chat-link-button" onClick={()=>setEditing(null)}>취소</button></div>
     </form>
     :<>
      <span className="chat-queue-text">{item.sender?<b>{item.sender}: </b>:null}{item.text}</span>
      <span className="chat-queue-actions">
       <button type="button" className="chat-icon-button" aria-label="위로" title="위로" disabled={busy||index===0} onClick={()=>move(index,-1)}>↑</button>
       <button type="button" className="chat-icon-button" aria-label="아래로" title="아래로" disabled={busy||index===pending.length-1} onClick={()=>move(index,1)}>↓</button>
       <button type="button" className="chat-link-button" disabled={busy} onClick={()=>setEditing({id:item.id,text:item.text})}>수정</button>
       <button type="button" className="chat-link-button" disabled={busy} onClick={()=>void cancel(item)}>취소</button>
      </span>
     </>}
   </li>)}
  </ol>}
 </section>;
}
