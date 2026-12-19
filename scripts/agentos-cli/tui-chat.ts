import type {NativeQuestion} from '@agent-os/contracts/native-agent';
import {answerText} from './chat-model.ts';

/*
 * What the TUI's question cards send as the owner's answer. The chat screen itself is the agent TUI (tui-agent.ts), which replaced the
 * earlier chat tab: the same conversation view in the full-screen layout (`agentos`, `agentos tui`, `agentos chat`) and as tab 3.
 */

/** The answer the owner gives to a question: the highlighted or marked options plus any typed text. */
export function questionAnswer(question:NativeQuestion,selected:number,marked:ReadonlySet<string>,typed:string):string|null{
 const options=question.options??[];
 if(question.kind==='text'||!options.length)return typed.trim()?answerText(question,[],typed):null;
 if(question.kind==='multi'){const chosen=[...marked];if(!chosen.length&&!typed.trim()&&options[selected])chosen.push(options[selected]!.label);return chosen.length||typed.trim()?answerText(question,chosen,typed):null;}
 if(typed.trim())return answerText(question,[],typed);
 return options[selected]?answerText(question,[options[selected]!.label],''):null;
}
