import {nativePollMinutes,nativeSurveyMinutes,type NativeQuestion} from '@agent-os/contracts/native-agent';
import {asyncLimits} from './native-async.ts';

/**
 * The `ask_user` forms beyond a plain question, shared by every surface: what the agent is told about them, the texts a poll or a
 * survey reaches it with once closed, and the plain form a channel that cannot collect several answers (Telegram, Slack) shows.
 */

export const askUserDescription=[
 'Ask the owner (or the people of a chat channel) a question (up to 300 characters).',
 'Default wait:false: returns its id at once, you keep working, and the answer arrives between your steps (ask_wait blocks for it; an answer after your run ended starts a new run). Up to '+asyncLimits.openQuestions+' may wait at once.',
 'wait:true ends your run and the answer comes as the next message: only alone, as your last call, with no children running.',
 'kind: single or multi (2-8 options: label, optional description; allowOther adds a typed answer), text, poll (people vote; multiple, anonymous), survey (several people fill 1-5 fields: label, hint, long, optional). poll/survey close after durationMinutes (default '+nativePollMinutes.default+' / '+nativeSurveyMinutes.default+') or when the requester closes them.',
 'audience in chat channels: requester (default for single/multi/text), private (only the requester sees the choices), everyone (default for poll/survey).',
].join(' ');

/** Minutes a poll or survey stays open. */
export const formMinutes=(question:NativeQuestion)=>question.durationMinutes??(question.kind==='survey'?nativeSurveyMinutes.default:nativePollMinutes.default);

/** Who may answer: `requester`/`private` need a known requester, otherwise anyone allowed may. Polls and surveys default to everyone. */
export const formAudience=(question:NativeQuestion)=>question.audience??(question.kind==='poll'||question.kind==='survey'?'everyone':'requester');

export interface PollVote {name:string|null;picks:number[]}
export interface SurveyResponse {name:string|null;values:string[]}

const clip=(value:string,max:number)=>value.length<=max?value:value.slice(0,max-1)+'…';

/** The result of a closed poll as the agent reads it: counts in option order, voters unless anonymous. */
export function pollResultText(question:NativeQuestion,votes:readonly PollVote[],reason:string):string{
 const options=question.options??[];
 const lines=options.map((option,index)=>{
  const voters=votes.filter(vote=>vote.picks.includes(index));
  return (index+1)+'. '+option.label+' — '+voters.length+'표'+(!question.anonymous&&voters.length?' ('+voters.map(vote=>vote.name??'이름 없음').join(', ')+')':'');
 });
 return ['[투표 결과] 질문: '+question.question,'참여 '+votes.length+'명 · '+reason+(question.multiple?' · 여러 개 선택 가능':''),...lines].join('\n');
}

/** The responses of a closed survey as the agent reads them, one block per person, within what a message may carry. */
export function surveyResultText(question:NativeQuestion,responses:readonly SurveyResponse[],reason:string):string{
 const fields=question.fields??[];
 const head=['[설문 결과] 질문: '+question.question,'응답 '+responses.length+'명 · '+reason];
 const blocks=responses.map(response=>['['+(response.name??'이름 없음')+']',...fields.map((field,index)=>'- '+field.label+': '+clip((response.values[index]??'').trim()||'(빈 답)',1500))].join('\n'));
 let text=head.join('\n');
 for(const [index,block] of blocks.entries()){
  if(text.length+block.length+2>30000){text+='\n\n(이하 '+(blocks.length-index)+'명의 응답은 길이 제한으로 생략했습니다.)';break;}
  text+='\n\n'+block;
 }
 return text;
}

/** One person's survey answers as one message (the web console, or a chat that takes a single answer). */
export function surveyAnswerText(question:NativeQuestion,values:readonly string[]):string{
 return '질문: '+question.question+'\n답변:\n'+(question.fields??[]).map((field,index)=>'- '+field.label+': '+((values[index]??'').trim()||'(빈 답)')).join('\n');
}

/**
 * A question as a channel that takes one answer shows it: a poll becomes a choice (one person's vote), a survey a typed answer
 * that lists its fields. Plain questions are returned as they are.
 */
export function singleAnswerQuestion(question:NativeQuestion):NativeQuestion{
 if(question.kind==='poll')return {question:'📊 '+question.question,kind:question.multiple?'multi':'single',options:question.options??[]};
 if(question.kind==='survey'){
  const fields=(question.fields??[]).map((field,index)=>(index+1)+'. '+field.label+(field.hint?' ('+field.hint+')':''));
  return {question:['📝 '+question.question,...fields].join('\n'),kind:'text',placeholder:'항목마다 번호를 붙여 답해 주세요'};
 }
 return question;
}

/** What a card that closed with its run says ("⏹ 작업이 끝나 더 이상 필요 없음 (이 실행의 시간 한도를 넘었습니다.)"). */
export function endedNote(reason?:unknown):string{
 const why=typeof reason==='string'?reason.replace(/\s+/g,' ').trim().slice(0,120):'';
 return '⏹ 작업이 끝나 더 이상 필요 없음'+(why?' ('+why+')':'');
}
/** What a late answer to a closed card is told: nothing runs. */
export const closedAnswerNote='이미 끝난 작업입니다. 이 확인 카드는 닫혔고, 답해도 실행되지 않습니다.';
