/** A conservative, bounded intake rule. Do not infer completion from a model's final words. */
export interface RequestedTodo {content:string;deferred:boolean}
const deferred=/\b(?:defer|postpone|shelve|hold off|leave\b.{0,55}\bfor later)\b|\b(?:later|follow[- ]up)\s*:|미뤄|미루|보류|나중에|추후\s*(?:진행|처리|작업)/iu;
const action=/\b(?:add|apply|build|check|clean|commit|compare|configure|create|delete|deploy|document|edit|fix|implement|install|merge|migrate|open|publish|push|record|refactor|remove|rename|replace|report|review|run|send|set up|split|start|test|track|update|verify|write)\b|(?:수정|추가|삭제|만들|작성|정리|검증|테스트|빌드|실행|구현|보고|커밋|배포|반영|확인|기록|등록|변경|적용|열어|보내|올려|나눠)/iu;
const interrogative=/^(?:what|why|where|when|who|which|how|is|are|does|do you know|tell me (?:what|why|where|when|who|which|how))\b|어떻게|무엇인가|뭐야|알려\s*줄\s*수|해야\s*하나요/iu;
const connector=/\s*(?:;|(?<!\d)\.(?=\s+[A-Z가-힣])|,\s*(?:(?:then|and)\b)?|\b(?:and then|then|and)\b|(?:그런 다음|그다음|그리고|이후에)|(?<=하고|한 뒤|한 후|해서)\s+)\s*/iu;
const listLead=/^\s*(?:[-*•]|\d{1,2}[.)]|\([1-9]\d?\))\s+/u;
const clean=(text:string)=>text.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/gu,' ').trim().slice(0,115).trimEnd();
export function requestedTodos(request:string):RequestedTodo[]{
 const text=request.slice(0,12_000).replace(/```[^`]*(?:```|$)|`[^`\n]*`|^\s*>.*$/gm,' ').trim();
 if(!text||/^\s*(?:\/|\[AgentOS\b)/i.test(text)||interrogative.test(text.split('\n',1)[0]??'')&&!deferred.test(text))return [];
 const lines=text.split('\n').slice(0,60),parts=lines.flatMap(line=>line.replace(listLead,'').split(connector));
 const found:RequestedTodo[]=[];
 for(const part of parts){
  const content=clean(part);
  if(content.length<4||content.endsWith('?')||!(action.test(content)||deferred.test(content)))continue;
  const waiting=deferred.test(content)&&!/(?:do not|don't|never)\s+(?:defer|postpone)|(?:미루지|보류하지)\s*말/iu.test(content);
  if(!found.some(item=>item.content.toLowerCase()===content.toLowerCase()))found.push({content,deferred:waiting});
  if(found.length===6)break;
 }
 return found.length>1||found.some(item=>item.deferred)?found:[];
}
