import {deepStrictEqual} from 'node:assert';
import {test} from 'vitest';
import {alwaysChoiceLabel,answeredCardTail,permissionCardChoices,permissionChoice} from '@agent-os/contracts/tool-permissions';
import {confirmAnswer,confirmAnswerSummary,confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {queueAnswerMessage} from '../../apps/control/src/native-question-queue.ts';
import {cardVerdict} from '../../apps/web/src/permission-card.tsx';
import {typedAnswerText} from '../../apps/control/src/discord-ask.ts';
import {answerText} from '../../apps/web/src/agent-chat-model.ts';

const question=confirmQuestion('외부 내용을 읽은 뒤 실행합니다.\n답변: 검토 중', 'call');
const pick=(label:string)=>queueAnswerMessage({question},{answer:label});

test('web button reads the answer after the complete question',()=>{
 deepStrictEqual(confirmAnswer(answerText(question,[permissionChoice.once],''),[],question.question),{choice:'once'});
});
test('a complete card answer wrapped once more (the dashboard question queue) keeps its decision',()=>{
 const wrapped=(label:string)=>pick(answerText(question,[],label));
 deepStrictEqual(confirmAnswer(wrapped(permissionChoice.once),[],question.question),{choice:'once'});
 deepStrictEqual(confirmAnswer(wrapped(permissionChoice.refuse),[],question.question),{choice:'refuse'});
 deepStrictEqual(confirmAnswer(wrapped('하지 마세요'),[],question.question),{choice:'refuse',reason:'하지 마세요'});
 // Only an answer to this very question is unwrapped.
 const other=pick('질문: 다른 질문\n답변: '+permissionChoice.once);
 deepStrictEqual(confirmAnswer(other,[],question.question).choice,'refuse');
});
test('question queue and the legacy approval label approve only once',()=>{
 deepStrictEqual(confirmAnswer(pick('실행 허용'),[],question.question),{choice:'once'});
});
test('explicit refusal is not replaced with text from the card',()=>{
 deepStrictEqual(confirmAnswer(pick(permissionChoice.refuse),[],question.question),{choice:'refuse'});
});
test('missing answer does not use the question as a reason',()=>{
 deepStrictEqual(confirmAnswer('질문: '+question.question,[],question.question),{choice:'refuse'});
});
test('multiline refusal reason is not reduced to an approval label',()=>{
 const reason='한 번 허용\n아니요, 실행하지 마세요.';
 deepStrictEqual(confirmAnswer(pick(reason),[],question.question),{choice:'refuse',reason});
});
test('an always scope must be offered and a channel answer can name its responder',()=>{
 const label=alwaysChoiceLabel('global'),answer=pick(label)+'\n답한 사람: 소유자';
 deepStrictEqual(confirmAnswer(answer,['global'],question.question),{choice:'always',scope:'global',by:'소유자'});
 deepStrictEqual(confirmAnswer(answer,[],question.question),{choice:'refuse',reason:label,by:'소유자'});
});
test('abort remains distinct and ambiguous approval prose does not approve',()=>{
 deepStrictEqual(confirmAnswer(pick('중단'),[],question.question),{choice:'abort'});
 deepStrictEqual(confirmAnswer(pick('실행 허용하지 마세요'),[],question.question),{choice:'refuse',reason:'실행 허용하지 마세요'});
});

test('web and chat cards show the decision rather than the first line of a refusal',()=>{
 const choices=permissionCardChoices(question)!;
 const allowed=confirmAnswerSummary(confirmAnswer(pick(permissionChoice.once),[],question.question));
 deepStrictEqual(cardVerdict(choices,{state:'answered',answer:allowed})?.tone,'allow');
 for(const value of [alwaysChoiceLabel('project'),'한 번 허용\n아니요, 실행하지 마세요.']){
  const answer=confirmAnswerSummary(confirmAnswer(pick(value),[],question.question));
  deepStrictEqual(cardVerdict(choices,{state:'answered',answer})?.tone,'refuse');
  deepStrictEqual(answeredCardTail(question,answer),'⏹ 거절됨');
 }
});
test('typed chat reply reads the message after the complete question and options',()=>{
 deepStrictEqual(confirmAnswer(typedAnswerText(question,'실행 허용'),[],question.question),{choice:'once'});
 deepStrictEqual(confirmAnswer(typedAnswerText(question,'실행 허용\n하지 마세요'),[],question.question),{choice:'refuse',reason:'실행 허용\n하지 마세요'});
});
test('spacing changed on the way (a question cut at 300 characters ends with a space, trimmed by the event) keeps the decision',()=>{
 const cut=confirmQuestion('가'.repeat(284)+'  끝 '.repeat(5),'call');
 const spaced={...cut,question:cut.question.slice(0,299)+' '},shown={...spaced,question:spaced.question.replace(/\s+/g,' ').trim()};
 for(const write of [(label:string)=>answerText(shown,[],label),(label:string)=>typedAnswerText(shown,label)]){
  deepStrictEqual(confirmAnswer(write(permissionChoice.once),[],spaced.question),{choice:'once'});
  deepStrictEqual(confirmAnswer(write(permissionChoice.refuse),[],spaced.question),{choice:'refuse'});
  deepStrictEqual(confirmAnswer(write('한 번 허용 하지 마세요'),[],spaced.question),{choice:'refuse',reason:'한 번 허용 하지 마세요'});
 }
});
test('an answer that names another question never approves',()=>{
 const other=confirmQuestion('다른 명령을 실행할까요?','other-call');
 deepStrictEqual(confirmAnswer(answerText(other,[permissionChoice.once],''),[],question.question),{choice:'refuse'});
});
test('a question that ends with a line break is read whole',()=>{
 const broken={...question,question:question.question+'\n'};
 deepStrictEqual(confirmAnswer(queueAnswerMessage({question:broken},{answer:permissionChoice.once}),[],broken.question),{choice:'once'});
 deepStrictEqual(confirmAnswer(typedAnswerText({...broken,options:undefined},permissionChoice.once),[],broken.question),{choice:'once'});
});
