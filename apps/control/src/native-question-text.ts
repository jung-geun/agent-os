import {impactText} from '@agent-os/contracts/approval-summary';
import type {NativeQuestion as Question} from '@agent-os/contracts/native-agent';

/** A question as plain text, for channels that cannot show choices (Discord) and the session preview. */
export function questionText(question:Question):string{
 const options=(question.options??[]).map((option,index)=>(index+1)+'. '+option.label+(option.description?' — '+option.description:''));
 const fields=(question.fields??[]).map((field,index)=>(index+1)+'. '+field.label+(field.hint?' ('+field.hint+')':''));
 const hint=question.kind==='multi'||question.kind==='poll'&&question.multiple?'(여러 개를 고를 수 있습니다)':question.kind==='single'||question.kind==='poll'?'(하나를 고르세요)':question.kind==='survey'?'(각 항목에 답해 주세요)':'';
 // A confirmation card's text form (when its buttons cannot be posted) shows the call too: the tool and its input whole.
 const impact=question.call?.impact?['⚠️ 삭제 영향: '+impactText(question.call.impact)]:[];
 const call=question.call?['도구: '+question.call.tool,'```',question.call.input.replace(/```/g,'`\u200b`\u200b`'),'```']:[];
 return [question.question,question.automation?.details,...impact,...call,...options,...fields,[hint,question.allowOther&&question.kind!=='text'?'직접 입력해도 됩니다.':''].filter(Boolean).join(' ')].filter(Boolean).join('\n');
}
