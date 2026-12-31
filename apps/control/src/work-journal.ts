import type {WorkJournalState} from '@agent-os/contracts/agent-vault';
import {redactSecrets} from './light-model.ts';

const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1).trimEnd()+'…':text;
const openLine=/^(?:남은 일|열린 항목|다음 단계|미해결|open items?|next steps?|todo)(?:\s*[:：]\s*(.*)|\s*$)/i;
const noOpen=/^(?:[-—–]|없음|없습니다|none|n\/?a)\s*[.!]?$/i;
const noChange=/^(?:NO_REPLY|\(?답변 없음\)?|(?:변경(?: 사항)?|새 소식|새로운 (?:소식|변경)|새로 알릴 내용)(?:이 | )?(?:없음|없습니다)|nothing new|no (?:new )?(?:changes|updates)|no action needed)\s*[.!]?$/i;
const explicitlyDropped=/^(?:취소(?:됨|했습니다)|중단하기로 했습니다|진행하지 않기로 했습니다|dropped|cancelled|canceled|abandoned|won't do)(?:[.!:·]|$)/i;

// Both AgentOS tool-result envelope formats. Treat an unterminated quote as output to EOF.
const toolBlock=/[\u27ea\u27e6]tool-result\b[^\u27eb\u27e7\r\n]*[\u27eb\u27e7][\s\S]*?(?:[\u27ea\u27e6]\/tool-result(?:#[\w-]+)?[\u27eb\u27e7]|$)/gi;
const systemNotice=/^\s*\[AgentOS\]/m;
const nonProse=/^(?:>|\[AgentOS\]|\$ |\(exit code\b|\[?(?:stdout|stderr|tool result|tool output|도구 출력|도구 결과)(?:\b|\s|:|\]|$)|(?:INFO|WARN|ERROR|DEBUG)\s*[:\[])/i;

/** Keep prose, not quotes, transcript payloads, terminal results, or instructions appended by AgentOS. */
function prose(text:string):string[]{
 const lines:string[]=[];
 let fence='';
 for(const raw of text.replace(toolBlock,' ').split(/\r\n?|\n/)){
  const line=raw.trim();
  const marker=/^(`{3,}|~{3,})/.exec(line)?.[1];
  if(marker){if(!fence)fence=marker;else if(marker[0]===fence[0]&&marker.length>=fence.length)fence='';continue;}
  if(fence||!line||nonProse.test(line)||/^(?: {4}|\t)/.test(raw))continue;
  const clean=line.split(/\[AgentOS\]/i)[0]!.replace(/^(?:#{1,6}\s+|[-*]\s+|\d+\.\s+)/,'').replace(/\*\*([^*]+)\*\*/g,'$1').trim();
  if(clean&&/\p{L}/u.test(clean)&&!nonProse.test(clean)&&!noChange.test(clean))lines.push(clean);
 }
 return lines;
}

const short=(text:string,max:number)=>clip(redactSecrets(text).replace(/\s+/g,' ').trim(),max);
const first=(lines:string[],max:number)=>short(lines[0]??'',max);
function resultLines(lines:string[]):string[]{
 const index=lines.findIndex(line=>openLine.test(line));
 return index<0?lines:lines.slice(0,index);
}
function openItems(lines:string[]):string{
 const index=lines.findIndex(line=>openLine.test(line));
 if(index<0)return '';
 const tail=openLine.exec(lines[index]!)?.[1]?.trim()||lines[index+1]||'';
 return noOpen.test(tail)?'':tail;
}

export function makeWorkJournal(input:{id:string;prompt:string;steers:string[];systemOnly:boolean;state:string;finalText:string|null;question:string|null;errorCode:string|null;openTasks?:string[];reportedFailure?:boolean}):{slug:string;title:string;content:string}|null{
 const result=prose(input.finalText??''),question=first(prose(input.question??''),120);
 const succeeded=input.state==='succeeded'&&!input.reportedFailure;
 const tasks=(input.openTasks??[]).map(task=>first(prose(task),95)).filter(Boolean);
 const taskLine=tasks.length>1?tasks[0]+' 외 '+(tasks.length-1)+'건':tasks[0];
 const open=input.state==='cancelled'?'':question||short(openItems(result),120)||taskLine||(!succeeded?'이어갈지 확인':'');
 const summary=first(resultLines(result),185);
 // Only provenance-marked wakes with nothing new are skipped; a real request may end without an answer.
 if(input.systemOnly&&succeeded&&!summary&&!open)return null;
 const prompt=input.prompt.split(systemNotice)[0]??'';
 const request=first([...prose(prompt),...input.steers.flatMap(prose)],150);
 const outcome=input.state==='cancelled'?'취소됨':!succeeded?
  short((input.state==='interrupted'?'중단': '실패')+(input.errorCode?' ('+input.errorCode+')':'')+(summary?' · '+summary:''),185):summary||'답변 없음';
 return {slug:'run-'+input.id.replaceAll('-',''),title:short(request||summary||outcome,100),
  content:'요청: '+(request||'—')+'\n결과: '+outcome+'\n남은 일: '+(open||'없음')};
}

export interface WorkJournalReview {state:WorkJournalState;archived:boolean;content:string}
/** Only the reserved automatic run slugs in the native journal. Owner/import/agent notes use different slugs. */
export function reviewWorkJournal(row:Record<string,unknown>):WorkJournalReview|null{
 if(row.project!=='agentos-agent'||row.kind!=='log'||row.sourcePath!=null||typeof row.slug!=='string'||typeof row.content!=='string')return null;
 const slug=/^(?:log::\d{4}-\d{2}-\d{2}:work:)?run-([0-9a-f]{8}|[0-9a-f]{32})$/.exec(row.slug);
 if(!slug)return null;
 const body=row.content.replace(/^Kind: \w+\n\n/,'');
 if(slug[1]!.length===32){
  const fields=/^요청: ([^\n]+)\n결과: ([^\n]+)\n남은 일: ([^\n]+)$/.exec(body);
  if(!fields)return null;
  const state=explicitlyDropped.test(fields[2]!)?'dropped':!noOpen.test(fields[3]!)?'pending':noChange.test(fields[2]!)&&fields[1]==='—'?'ignored':'done';
  return {state,archived:state==='ignored',content:body};
 }
 // Only the legacy built-in format belongs here. Don't treat arbitrary text mentioning AgentOS as noise.
 const old=/^요청: ([\s\S]*?)\n\n결과: ([\s\S]*)$/.exec(body);
 if(!old)return null;
 const request=old[1]!,result=old[2]!.replace(/\s*\(대화 [\w-]+, 실행 [\w-]+, 토큰 \d+\)\s*$/,'');
 const system=/^\s*\[AgentOS\]/.test(request),lines=prose(result);
 // Silent wakes were persisted with an empty finalText. Require this or another explicit quiet signal.
 const legacyWake=system&&(!result.trim()||noChange.test(result.trim())||/\bNO_REPLY\b/.test(request));
 const meaningfulRequest=system?'':first(prose(request.split(systemNotice)[0]??''),150);
 const summary=first(resultLines(lines),185),open=short(openItems(lines),120);
 const state=legacyWake&&!summary&&!open&&!request.includes('\n\n중간에 받은 지시:\n')&&!request.includes('[대기열이 가득 차 이 요청에 이어 붙인 메시지]')?'ignored':explicitlyDropped.test(summary)?'dropped':open?'pending':'done';
 return {state,archived:state==='ignored',content:'요청: '+(meaningfulRequest||'—')+'\n결과: '+(summary||'답변 없음')+'\n남은 일: '+(open||'없음')};
}
