import {AppError} from '@agent-os/contracts';
import {nativePollMinutes,nativeSurveyMinutes,type NativeQuestion} from '@agent-os/contracts/native-agent';
import {asyncLimits} from './native-async.ts';

/**
 * The `ask_user` forms beyond a plain question, shared by every surface: what the agent is told about them, the texts a poll or a
 * survey reaches it with once closed, and the plain form a channel that cannot collect several answers (Telegram, Slack) shows.
 */

/** How long an ask_user call waits for its answer inside the run (`agent.askWaitMinutes`). */
export const askWaitLimits={defaultMinutes:15,minMinutes:1,maxMinutes:120} as const;
const askWaitFile='ask-wait.json';

/**
 * The ask_user description for a run whose calls wait `minutes` for an answer: by default the call waits and returns the answer as
 * its result (the run goes on in the same turn); wait:false (the default of poll and survey) returns the id at once.
 */
export function askUserText(minutes:number=askWaitLimits.defaultMinutes):string{
 return [
  'Ask the owner (or the people of a chat channel) a question: by default the call waits here and returns their answer (labels chosen, typed text, who answered); children and background jobs keep running.',
  'For a long poll or survey, or a question you will not wait for, use wait:false (the default of poll/survey): it returns the id at once, the answer arrives between your steps, ask_wait waits for it; up to '+asyncLimits.openQuestions+' may be open.',
  'With no answer in '+minutes+' minutes the call returns "no answer yet" and the question stays open: do other work, or sum up and finish (a later answer starts a new run).',
  'kind: single|multi (2-8 options: label, description; allowOther adds typed text), text, poll (multiple, anonymous), survey (1-5 fields: label, hint, long, optional); poll/survey close after durationMinutes (default '+nativePollMinutes.default+'/'+nativeSurveyMinutes.default+'); audience: requester (default), private, everyone (poll/survey).',
 ].join(' ');
}
export const askUserDescription=askUserText();

/** Whether an ask_user call waits for its answer in the run: unless wait:false, and for poll and survey only with wait:true. */
export function waitsInRun(question:Pick<NativeQuestion,'kind'|'wait'>):boolean{
 return question.wait??!(question.kind==='poll'||question.kind==='survey');
}

/** agent.askWaitMinutes from the settings store (default when unset or unreadable). */
export async function readAskWaitMinutes(store:{get(name:string):Promise<string|undefined>}):Promise<number>{
 try{
  const value=(JSON.parse(await store.get(askWaitFile)??'{}') as {minutes?:unknown}).minutes;
  return typeof value==='number'&&Number.isInteger(value)&&value>=askWaitLimits.minMinutes&&value<=askWaitLimits.maxMinutes?value:askWaitLimits.defaultMinutes;
 }catch{return askWaitLimits.defaultMinutes;}
}
/** Rows for the agentos_settings catalogue (spread into its list). */
export function askWaitSettingRows(store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}){
 return [{
  key:'agent.askWaitMinutes',group:'에이전트',
  description:'에이전트가 ask_user로 질문하면 그 자리에서 답을 기다리는 최대 시간(분). 이 시간 안에 답이 없으면 질문은 열린 채로 두고 "아직 답 없음"을 돌려받아 다른 일을 하거나 정리하고 끝냅니다(나중에 온 답은 새 실행으로 이어짐). 다음 실행부터 적용.',
  values:askWaitLimits.minMinutes+' ~ '+askWaitLimits.maxMinutes+' (분), 기본 '+askWaitLimits.defaultMinutes,who:'manager' as const,
  read:async()=>readAskWaitMinutes(store),
  parse:(input:unknown)=>{
   const value=typeof input==='string'&&input.trim()!==''?Number(input.trim().replace(/\s*(분|min|minutes?)$/i,'')):input;
   if(typeof value!=='number'||!Number.isInteger(value)||value<askWaitLimits.minMinutes||value>askWaitLimits.maxMinutes)throw new AppError('invalid_input',askWaitLimits.minMinutes+'~'+askWaitLimits.maxMinutes+' 사이의 정수(분)여야 합니다.',422);
   return value;
  },
  write:async(value:unknown)=>{await store.set(askWaitFile,JSON.stringify({minutes:value}));},
 }];
}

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
/** What a late answer to a card someone already answered is told. */
export const answeredAnswerNote='이미 답한 확인 카드입니다. 같은 카드에 다시 답해도 실행되지 않습니다.';

/** What an answer message chose, as a card shows it: the "답변:" line ("한 번 허용"), else the message's first line. */
export function answerSummary(message:string):string{
 const chosen=/^답변:[ \t]*(.*)$/m.exec(message)?.[1]?.trim();
 const line=chosen||message.split('\n').map(item=>item.trim()).find(item=>item&&!/^(질문|답한 사람):/.test(item))||'';
 return line.length>200?line.slice(0,199)+'…':line;
}
/** Who answered, as a card shows it: the name written under the answer (a chat user), else the owner or the chat user. */
export function answererName(message:string,requester:{kind:string;userId?:string}|null,sender?:string|null):string{
 const named=/^답한 사람:\s*(.+)$/m.exec(message)?.[1]?.trim()||sender?.trim();
 if(named)return named.slice(0,100);
 if(!requester||requester.kind==='owner')return '소유자';
 return requester.kind==='automation'?'자동화':requester.kind==='orchestrator'?'프로젝트':requester.kind+(requester.userId?' '+requester.userId:'');
}
