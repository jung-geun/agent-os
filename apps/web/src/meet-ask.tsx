import {useState,type FormEvent} from 'react';
import {api} from './api.ts';
import type {MeetCapture} from './meet-capture.ts';

export function MeetAsk({session,capture}:{session:string;capture:MeetCapture|null}){
 const [question,setQuestion]=useState(''),[answer,setAnswer]=useState(''),[problem,setProblem]=useState(''),[busy,setBusy]=useState(false);
 const [record,setRecord]=useState<'ready'|'recording'|'transcribing'>('ready');
 const toggle=()=>{
  if(record==='recording'){capture?.finishQuestion();setRecord('transcribing');return;}
  if(!capture||record!=='ready')return;
  setProblem('');setRecord('recording');
  void capture.recordQuestion().then(setQuestion,error=>setProblem(error instanceof Error?error.message:'마이크 질문을 받지 못했습니다.')).finally(()=>setRecord('ready'));
 };
 const ask=async(event:FormEvent)=>{
  event.preventDefault();if(!question.trim()||busy)return;
  setBusy(true);setProblem('');
  try{const result=await api<{answer:string}>('/api/meet/listen/'+session+'/ask',{question:question.trim()});setAnswer(result.answer);setQuestion('');}
  catch(error){setProblem(error instanceof Error?error.message:'답을 받지 못했습니다.');}finally{setBusy(false);}
 };
 return <section className="meet-ask">
  <h3>회의에 대해 묻기</h3>
  <form onSubmit={ask} className="meet-form">
   <label>내 질문 <textarea value={question} maxLength={2000} rows={2} onChange={e=>setQuestion(e.target.value)}/></label>
   <div className="meet-actions"><button type="button" className="secondary" disabled={busy||record==='transcribing'} onClick={toggle}>{record==='recording'?'말하기 끝':record==='transcribing'?'음성 확인 중…':'눌러 말하기'}</button><button type="submit" disabled={busy||!question.trim()||record!=='ready'}>{busy?'답변 기다리는 중…':'질문 보내기'}</button></div>
  </form>
  {problem&&<p role="alert">{problem}</p>}
  {answer&&<p className="meet-answer" role="status">{answer}</p>}
 </section>;
}
