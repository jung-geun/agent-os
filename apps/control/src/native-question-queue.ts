import {AppError} from '@agent-os/contracts';
import {NativeQueueAnswerBody,NativeQueueDismissBody,NativeQuestionScope,questionQueueDismissNote,type NativeQueuedQuestion,type NativeQuestionQueue,type NativeQueueResult} from '@agent-os/contracts/native-agent';
import {alwaysChoiceLabel,permissionChoice,permissionCardChoices,toolRuleScopes} from '@agent-os/contracts/tool-permissions';
import type {NativeAccepted} from '@agent-os/contracts/native-agent';
import {isConfirmCard,type AsyncAsk,type AsyncQuestions} from './native-async.ts';

/*
 * The question queue (질문함): every question waiting for an answer in one list, for the web console to answer or close in one go.
 * It reads the open questions of AsyncQuestions (conversations and what their sub-agents asked, confirmation cards included) and
 * acts through the same paths as a single answer or a withdrawn question: an answer is a message of the owner to the question's
 * conversation (so a late answer is refused with 409 as ever), closing is NativeAgentService.closeAsk (every card is updated).
 */

export interface QuestionQueueHost {
 questions:()=>AsyncQuestions;
 titles:(sessionIds:readonly string[])=>Promise<Map<string,string>>;
 /** The conversation (main session) a session belongs to. */
 mainSession:(sessionId:string)=>Promise<string>;
 close:(ask:AsyncAsk,note:string)=>Promise<void>;
 /** Sends `message` as the owner's message to the conversation of `ask` (idempotent by `key`). */
 send:(ask:AsyncAsk,message:string,key:string)=>Promise<NativeAccepted>;
}

const oneLine=(value:string)=>value.replace(/\s+/g,' ').trim();
const alwaysLabels=new Set<string>(toolRuleScopes.map(scope=>alwaysChoiceLabel(scope)));
export const isAlwaysAnswer=(answer:string)=>alwaysLabels.has(answer.trim())||answer.trim().startsWith(permissionChoice.alwaysPrefix.trim());

/** The message that answers `ask`, in the words every surface uses ("질문: …\n답변: …"). */
export function queueAnswerMessage(ask:Pick<AsyncAsk,'question'>,item:{answer?:string|undefined;values?:string[]|undefined}):string{
 const question=ask.question;
 if(question.kind==='survey'){
  const fields=question.fields??[],values=item.values??[];
  return '질문: '+question.question+'\n답변:\n'+fields.map((field,index)=>'- '+field.label+': '+((values[index]??'').trim()||'(빈 답)')).join('\n');
 }
 return '질문: '+question.question+'\n답변: '+(item.answer??item.values?.join(', ')??'');
}

export class NativeQuestionQueueService {
 constructor(private readonly host:QuestionQueueHost){}

 private kindOf(ask:AsyncAsk):NativeQueuedQuestion['kind']{
  return isConfirmCard(ask.question)?'card':ask.question.kind==='poll'||ask.question.kind==='survey'?'form':'question';
 }
 /** The open questions of `scope`, oldest first. */
 async list(rawScope:unknown):Promise<NativeQuestionQueue>{
  const parsed=NativeQuestionScope.safeParse(rawScope??'all');
  if(!parsed.success)throw new AppError('invalid_input','scope는 all 또는 session:<id>여야 합니다.',422);
  const scope=parsed.data,all=this.host.questions().allOpen();
  const mains=new Map<string,string>();
  for(const id of new Set(all.map(ask=>ask.sessionId)))mains.set(id,await this.host.mainSession(id).catch(()=>id));
  const wanted=scope==='all'?all:all.filter(ask=>(mains.get(ask.sessionId)??ask.sessionId)===scope.slice('session:'.length));
  const titles=await this.host.titles([...new Set(wanted.map(ask=>ask.sessionId))]);
  const questions=wanted.slice(0,500).map((ask):NativeQueuedQuestion=>{
   const kind=this.kindOf(ask),sub=/하위 에이전트 「(.+?)」/u.exec(ask.source??'')?.[1]??null;
   return {askId:ask.id,sessionId:ask.sessionId,sessionTitle:oneLine(titles.get(ask.sessionId)??'')||'제목 없음',subAgent:sub,runId:(ask.askerRunId??ask.runId).slice(0,8),kind,askedAt:new Date(ask.askedAt).toISOString(),question:ask.question,batchable:kind!=='card'||permissionCardChoices(ask.question)!==null};
  });
  return {scope,questions};
 }
 private fail(askId:string,error:unknown):NativeQueueResult{
  if(error instanceof AppError)return {askId,ok:false,status:error.status,code:error.code,message:error.message};
  return {askId,ok:false,status:500,code:'internal_error',message:error instanceof Error?error.message:String(error)};
 }
 private closedError(ask:AsyncAsk){
  return ask.state==='answered'?new AppError('question_answered','이미 답한 질문입니다.',409):new AppError('question_closed','이미 닫힌 질문입니다. 하던 일이 끝났을 수 있습니다.',409);
 }
 /** Answers many at once; each result is its own (a late one is 409 question_closed / question_answered). */
 async answer(body:unknown):Promise<NativeQueueResult[]>{
  const {items}=NativeQueueAnswerBody.parse(body),results:NativeQueueResult[]=[];
  for(const item of items){
   const ask=this.host.questions().find(item.askId);
   try{
    if(!ask)throw new AppError('not_found','질문을 찾을 수 없습니다. 이미 사라졌을 수 있습니다.',404);
    if(ask.state!=='waiting')throw this.closedError(ask);
    if(isConfirmCard(ask.question)){
     const text=(item.answer??'').trim();
     // A confirmation card is answered once or refused here; "항상 허용" adds a rule, so it is chosen on the card alone.
     if(isAlwaysAnswer(text))throw new AppError('invalid_input','"항상 허용"은 질문함에서 한꺼번에 고를 수 없습니다. 카드에서 하나씩 고르세요.',422);
     if(text!==permissionChoice.once&&text!==permissionChoice.refuse)throw new AppError('invalid_input','확인 카드는 "한 번 허용" 또는 "거절"로만 답할 수 있습니다.',422);
    }
    else if(ask.question.kind==='survey'&&!item.values?.length)throw new AppError('invalid_input','설문은 항목별 답이 필요합니다.',422);
    else if(ask.question.kind!=='survey'&&!item.answer?.trim())throw new AppError('invalid_input','답이 비어 있습니다.',422);
    await this.host.send(ask,queueAnswerMessage(ask,item),'question-queue:'+ask.id);
    results.push({askId:ask.id,ok:true,status:200});
   }catch(error){results.push(this.fail(item.askId,error));}
  }
  return results;
 }
 /** The owner closes many questions: like the agent's withdraw (closed, every card updated, a late answer 409). */
 async dismiss(body:unknown):Promise<NativeQueueResult[]>{
  const {items}=NativeQueueDismissBody.parse(body),results:NativeQueueResult[]=[];
  for(const item of items){
   const ask=this.host.questions().find(item.askId);
   try{
    if(!ask)throw new AppError('not_found','질문을 찾을 수 없습니다. 이미 사라졌을 수 있습니다.',404);
    if(ask.state!=='waiting')throw this.closedError(ask);
    await this.host.close(ask,questionQueueDismissNote);
    results.push({askId:ask.id,ok:true,status:200});
   }catch(error){results.push(this.fail(item.askId,error));}
  }
  return results;
 }
}
