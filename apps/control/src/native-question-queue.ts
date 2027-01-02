import {approvalQuestion,parseApprovalAnswer,type StoredApproval} from './automation-approval.ts';
import {AutomationApprovalId,automationApprovalChoices,type AutomationApprovalDecision,type AutomationApprovalResult} from '@agent-os/contracts/automation-approval';
import {AppError} from '@agent-os/contracts';
import {NativeQuestionCloseBody,NativeQueueAnswerBody,NativeQueueDismissBody,NativeQuestionScope,questionCardCloseNote,questionQueueDismissNote,type NativeQueuedQuestion,type NativeQuestionQueue,type NativeQueueResult} from '@agent-os/contracts/native-agent';
import {alwaysChoiceLabel,permissionChoice,permissionCardChoices,toolRuleScopes} from '@agent-os/contracts/tool-permissions';
import type {NativeAccepted} from '@agent-os/contracts/native-agent';
import {isConfirmCard,type AsyncAsk,type AsyncQuestions} from './native-async.ts';

/*
 * The question queue (질문함): every question waiting for an answer in one list, for the web console to answer or close in one go.
 * It reads the open questions of AsyncQuestions (conversations and what their sub-agents asked, confirmation cards included) and
 * acts through the same paths as a single answer or a withdrawn question: an answer is a message of the owner to the question's
 * conversation (so a late answer is refused with 409 as ever), closing is NativeAgentService.dismissAsks (every card is updated, the
 * agent is told the owner declined or ignored it). The 닫기 of a card in the conversation (closeIn) is the same close for that
 * conversation's questions. A confirmation card (a tool call, the plan approval) is closed by refusing it: "거절", as its own button.
 */

export interface QuestionQueueHost {
 questions:()=>AsyncQuestions;
 approvals?:()=>StoredApproval[];
 decideApproval?:(id:string,input:AutomationApprovalDecision)=>Promise<AutomationApprovalResult>;
 titles:(sessionIds:readonly string[])=>Promise<Map<string,string>>;
 /** The conversation (main session) a session belongs to. */
 mainSession:(sessionId:string)=>Promise<string>;
 /**
  * Closes questions the owner dismissed without an answer (NativeAgentService.dismissAsks): every card says `note`, a call waiting for
  * one returns at once, and the run that asked (or the conversation's next run) is told once that they were declined or ignored.
  */
 close:(asks:AsyncAsk[],note:string)=>Promise<void>;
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
  const approvals=(this.host.approvals?.()??[]).filter(item=>scope==='all'||scope==='session:'+item.origin.sessionId);
  const titles=await this.host.titles([...new Set([...wanted.map(ask=>ask.sessionId),...approvals.map(item=>item.origin.sessionId)])]);
  const questions=wanted.slice(0,500).map((ask):NativeQueuedQuestion=>{
   const kind=this.kindOf(ask),sub=/하위 에이전트 「(.+?)」/u.exec(ask.source??'')?.[1]??null;
   return {askId:ask.id,sessionId:ask.sessionId,sessionTitle:oneLine(titles.get(ask.sessionId)??'')||'제목 없음',subAgent:sub,runId:(ask.askerRunId??ask.runId).slice(0,8),kind,askedAt:new Date(ask.askedAt).toISOString(),question:ask.question,batchable:kind!=='card'||permissionCardChoices(ask.question)!==null};
  });
  for(const {card,origin} of approvals)questions.push({askId:card.id,sessionId:origin.sessionId,sessionTitle:oneLine(titles.get(origin.sessionId)??'')||'제목 없음',subAgent:null,runId:origin.runId.slice(0,8),kind:'card',askedAt:new Date(Date.parse(card.expiresAt)-7*24*3600_000).toISOString(),question:approvalQuestion(card),batchable:true});
  return {scope,questions:questions.sort((a,b)=>a.askedAt.localeCompare(b.askedAt)).slice(0,500)};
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
  const {items,singleCard}=NativeQueueAnswerBody.parse(body),results:NativeQueueResult[]=[];
  for(const sent of items){
   const ask=this.host.questions().find(sent.askId);
   // The dashboard's card sends its complete message ("질문: …\n답변: …"): only the answer counts, or it is wrapped twice and refused.
   const own=ask?'질문: '+ask.question.question.trim()+'\n답변: ':null,item=own&&sent.answer?.startsWith(own)?{...sent,answer:sent.answer.slice(own.length).trim()}:sent;
   try{
    if(AutomationApprovalId.safeParse(item.askId).success&&this.host.decideApproval){
     const request=this.host.approvals?.().find(row=>row.card.id===item.askId);
     if(!request)throw this.closedError({state:'closed'} as AsyncAsk);
     const text=(item.answer??'').trim(),input=parseApprovalAnswer(text,request.card.hash);
     if(!input||text===automationApprovalChoices.enable&&request.card.operation==='delete'||text===automationApprovalChoices.delete&&request.card.operation!=='delete')throw new AppError('invalid_input','카드의 선택지를 고르세요. 거절·수정 요청에는 이유를 적어 주세요.',422);
     const result=await this.host.decideApproval(item.askId,input);
     results.push({askId:item.askId,ok:true,status:200,message:result.message});continue;
    }
    if(!ask)throw new AppError('not_found' ,'질문을 찾을 수 없습니다. 이미 사라졌을 수 있습니다.',404);
    if(ask.state!=='waiting')throw this.closedError(ask);
    if(isConfirmCard(ask.question)&&ask.question.call?.tool!=='plan'){
     const text=(item.answer??'').trim();
     // A confirmation card is answered once or refused here; "항상 허용" adds a rule, so it is chosen on the card alone.
     const choices=singleCard?permissionCardChoices(ask.question):null;
     if(choices){
      const allowed=[choices.once.label,choices.refuse.label,choices.abort?.label,...choices.always.map(choice=>choice.label)];
      if(!allowed.includes(text)&&!(ask.question.allowOther&&text&&!isAlwaysAnswer(text)))throw new AppError('invalid_input','이 카드에서 고를 수 없는 답입니다.',422);
     }else{
      if(isAlwaysAnswer(text))throw new AppError('invalid_input','"항상 허용"은 질문함에서 한꺼번에 고를 수 없습니다. 카드에서 하나씩 고르세요.',422);
      if(text!==permissionChoice.once&&text!==permissionChoice.refuse)throw new AppError('invalid_input','확인 카드는 "한 번 허용" 또는 "거절"로만 답할 수 있습니다.',422);
     }
    }
    else if(ask.question.kind==='survey'&&!item.values?.length)throw new AppError('invalid_input','설문은 항목별 답이 필요합니다.',422);
    else if(ask.question.kind!=='survey'&&!item.answer?.trim())throw new AppError('invalid_input','답이 비어 있습니다.',422);
    await this.host.send(ask,queueAnswerMessage(ask,item),'question-queue:'+ask.id);
    results.push({askId:ask.id,ok:true,status:200});
   }catch(error){results.push(this.fail(item.askId,error));}
  }
  return results;
 }
 /**
  * The owner closes many questions without an answer (declined or ignored): closed, every card updated, a late answer 409. A
  * confirmation card is refused instead ("거절", the same as its button). `sessionId`: only questions of that conversation.
  */
 async dismiss(body:unknown,note=questionQueueDismissNote,sessionId?:string):Promise<NativeQueueResult[]>{
  const {items}=NativeQueueDismissBody.parse(body),results:NativeQueueResult[]=[],closing:AsyncAsk[]=[];
  for(const item of items){
   const ask=this.host.questions().find(item.askId);
   try{
    if(AutomationApprovalId.safeParse(item.askId).success)throw new AppError('invalid_input','자동화 승인 카드에서 이유를 적어 거절하거나 수정 요청하세요.',422);
    if(!ask||sessionId!==undefined&&await this.host.mainSession(ask.sessionId).catch(()=>ask.sessionId)!==sessionId)throw new AppError('not_found','질문을 찾을 수 없습니다. 이미 사라졌을 수 있습니다.',404);
    if(ask.state!=='waiting')throw this.closedError(ask);
    if(isConfirmCard(ask.question)||ask.question.call?.tool==='plan'){await this.host.send(ask,queueAnswerMessage(ask,{answer:permissionChoice.refuse}),'question-close:'+ask.id);results.push({askId:ask.id,ok:true,status:200});continue;}
    if(!closing.includes(ask))closing.push(ask);
    results.push({askId:ask.id,ok:true,status:200});
   }catch(error){results.push(this.fail(item.askId,error));}
  }
  if(closing.length)await this.host.close(closing,note);
  return results;
 }
 /** The 닫기 of cards in one conversation: the given questions of it, or every open one (none open: an empty list). */
 async closeIn(sessionId:string,body:unknown):Promise<NativeQueueResult[]>{
  const {askIds}=NativeQuestionCloseBody.parse(body??{});
  let ids=askIds;
  if(!ids){
   const open=this.host.questions().allOpen(),mine:string[]=[];
   for(const ask of open)if(await this.host.mainSession(ask.sessionId).catch(()=>ask.sessionId)===sessionId)mine.push(ask.id);
   ids=mine.slice(0,50);
  }
  if(!ids.length)return [];
  return this.dismiss({items:[...new Set(ids)].map(askId=>({askId}))},questionCardCloseNote,sessionId);
 }
}
