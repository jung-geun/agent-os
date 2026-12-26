import {externalModelLabels,replyPurposeLabels,type ExternalModelSummary,type ModelReply,type ModelReplySummary,type ReplyTokens} from '@agent-os/contracts/native-reply';
import type {ExternalStep,ReplyStretch} from './task-console-model.ts';
import {ReportCard} from './agent-chat-work.tsx';
import './agent-chat-replies.css';

const count=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});
const seconds=(ms:number)=>new Intl.NumberFormat('ko',{maximumFractionDigits:1}).format(ms/1000)+'초';
function tokenLine(tokens:ReplyTokens|undefined,exact=false){
 if(!tokens)return '';
 const {input,output,cacheRead,cacheWrite,reasoning,total}=tokens;
 const f=(n:number)=>exact?n.toLocaleString('ko'):count.format(n).toLowerCase();
 return [input!==undefined?'입력 '+f(input+(cacheRead??0)+(cacheWrite??0))+(cacheRead?' (캐시 '+f(cacheRead)+')':''):'',output!==undefined?'출력 '+f(output):'',exact&&cacheWrite?'캐시 기록 '+f(cacheWrite):'',reasoning!==undefined?'추론 '+f(reasoning):'',total!==undefined&&(exact||input===undefined&&output===undefined)?'합계 '+f(total):''].filter(Boolean).join(' · ');
}
function meta(reply:ModelReply){return [reply.name,reply.effort,reply.connectionLabel,tokenLine(reply.tokens)].filter(Boolean).join(' · ');}
export function ReplyStretchLine({step}:{step:ReplyStretch}){
 const first=step.turns[0]!;
 return <details className="chat-reply-meta" data-change={!!step.reason}><summary>{step.reason&&<strong>{step.reason} · </strong>}{meta(first)}{step.turns.some(reply=>reply.requestedModel)&&' · 요청 모델과 다름'}</summary><ul aria-label="턴별 모델 사용량">{step.turns.map((reply,index)=><li key={index}>{[reply.turn!==undefined?`${reply.turn}턴`:null,reply.provider,reply.model,reply.requestedModel&&`요청: ${reply.requestedModel}`,tokenLine(reply.tokens,true),reply.durationMs!==undefined?seconds(reply.durationMs):null].filter(Boolean).join(' · ')}</li>)}</ul></details>;
}
const kinds={advisor:['🧭','조언 모델'],neon:['◎','Neon'],worker:['↳','하위 에이전트'],cli:['⌘','CLI 에이전트'],a2a:['⇄','외부 A2A 에이전트'],mcp:['🔌','외부 도구']} as const;
const states={running:'실행 중',done:'완료',failed:'실패'};
export function ExternalReplyCard({step,onOpen}:{step:ExternalStep;/** Shows the whole work of a sub-agent in the side panel. */onOpen?:()=>void}){
 const [icon,label]=kinds[step.source],ms=step.reply?.durationMs??step.reported?.durationMs??step.durationMs;
 // What a sub-agent answered comes back as a report: who sent it and a few lines at once, the rest on a press.
 if((step.source==='worker'||step.source==='cli')&&step.state!=='running')return <ReportCard className="chat-external-reply" title={label+'의 보고'} from={step.sourceName} meta={[states[step.state],step.reply?meta(step.reply):[step.reported?.model??step.reportedModel??'모델 정보 없음',step.reported?.effort,tokenLine(step.reported?.tokens)].filter(Boolean).join(' · '),ms!=null?seconds(ms):''].filter(Boolean).join(' · ')} text={step.body} {...onOpen?{onOpen}:{}}/>;
 return <details className="chat-reply-meta chat-external-reply"><summary><span aria-hidden="true">{icon} </span><strong>{label}</strong>{step.sourceName&&' · '+step.sourceName} · {states[step.state]}{step.source!=='mcp'&&(step.reply?[meta(step.reply)]:[step.reported?.model??step.reportedModel??(step.state==='running'?null:'모델 정보 없음'),step.reported?.effort,tokenLine(step.reported?.tokens)]).filter(Boolean).map(part=>' · '+part).join('')}{ms!=null&&' · '+seconds(ms)}</summary>{step.body&&<p>{step.body}</p>}</details>;
}
export function ReplySummary({entries,external=[]}:{entries:readonly ModelReplySummary[];external?:readonly ExternalModelSummary[]}){
 if(!entries.length&&!external.length)return null;
 const main=entries.filter(item=>!item.purpose),aux=entries.filter(item=>item.purpose);
 const list=(items:readonly ModelReplySummary[])=>items.map((item,index)=><li key={index}>{[item.purpose&&replyPurposeLabels[item.purpose],item.name,`${item.turns}턴`,tokenLine(item.tokens,true)].filter(Boolean).join(' · ')}</li>);
 return <details className="chat-reply-meta"><summary>모델별 사용량{main.length>0&&` · ${main.length}개 모델`}</summary>{main.length>0&&<ul>{list(main)}</ul>}{external.length>0&&<><strong>다른 출처</strong><ul>{external.map(item=><li key={item.source+':'+item.model}>{[externalModelLabels[item.source],item.name,`응답 ${item.answers}회`,tokenLine(item.tokens,true)].filter(Boolean).join(' · ')}</li>)}</ul></>}{aux.length>0&&<><strong>보조</strong><ul>{list(aux)}</ul></>}</details>;
}
