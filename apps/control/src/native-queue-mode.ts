import {AppError} from '@agent-os/contracts';
import {NativeQueueMode,type NativeQueue} from '@agent-os/contracts/native-agent';

/**
 * Message queue mode (pi `steeringMode`/`followUpMode`, Claude Code·Codex "queue"): how a message sent while the conversation's run
 * works is delivered. `steer` (지금 끼어들기, the default) puts it into the working run, read before its next model request;
 * `followUp` (끝난 뒤 보내기) keeps it as a queued run of its own that starts when the working run ends. The owner picks the default
 * (`agent.queueMode`); a message can choose for itself (web Alt+Enter / the send menu, the body's `queueMode`, or the prefixes `>>`,
 * `/later`, `/now` on every surface: contracts parseQueuePrefix). Queued messages can be listed, edited, reordered and cancelled
 * until they start (NativeAgentService.queue*); a steered one is already in the run's context and is only shown as delivered.
 */
const queueModeFile='queue-mode.json';
export const defaultQueueMode:NativeQueueMode='steer';

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};

/** agent.queueMode from the settings store (the default when unset or unreadable). */
export async function readQueueMode(store:Pick<Store,'get'>):Promise<NativeQueueMode>{
 try{
  const value=NativeQueueMode.safeParse((JSON.parse(await store.get(queueModeFile)??'{}') as {mode?:unknown}).mode);
  return value.success?value.data:defaultQueueMode;
 }catch{return defaultQueueMode;}
}

const aliases:Record<string,NativeQueueMode>={steer:'steer',now:'steer','지금':'steer','끼어들기':'steer',followup:'followUp','follow-up':'followUp',later:'followUp','끝난뒤':'followUp','끝난 뒤':'followUp','나중에':'followUp'};
export function parseQueueModeInput(input:unknown):NativeQueueMode{
 const value=typeof input==='string'?aliases[input.trim().toLowerCase()]??aliases[input.trim()]:undefined;
 if(!value)throw new AppError('invalid_input','steer(지금 끼어들기) 또는 followUp(끝난 뒤 보내기)여야 합니다.',422);
 return value;
}

/** Rows for the agentos_settings catalogue (spread into its list). */
export function queueModeSettingRows(store:Store){
 return [{
  key:'agent.queueMode',group:'에이전트',
  description:'작업 중인 대화에 보낸 메시지를 어떻게 전달할지 기본값. steer: 지금 끼어들기(다음 단계 전에 진행 중인 작업에 바로 반영), followUp: 끝난 뒤 보내기(지금 작업이 끝나면 새 턴으로, 보낸 순서대로). 메시지마다 바꿀 수 있습니다: 웹은 Alt+Enter 또는 보내기 메뉴, 채널·CLI는 줄 앞 `>>`·`/later 내용`(끝난 뒤), `/now 내용`(지금). 진행 중인 작업이 기다리는 질문의 답은 언제나 바로 전달됩니다.',
  values:'steer | followUp (기본 steer)',who:'manager' as const,
  read:async()=>readQueueMode(store),
  parse:parseQueueModeInput,
  write:async(value:unknown)=>{await store.set(queueModeFile,JSON.stringify({mode:value}));},
 }];
}

/** `/queue` as text, for chat channels and the CLI: the waiting messages, numbered as `/queue cancel <번호>` takes them. */
export function queueText(queue:NativeQueue):string{
 const pending=queue.items.filter(item=>!item.delivered),delivered=queue.items.filter(item=>item.delivered);
 const one=(text:string)=>{const line=text.replace(/\s+/g,' ').trim();return line.length>120?line.slice(0,119)+'…':line||'(첨부만)';};
 const head='기본 전달 방식: '+(queue.defaultMode==='followUp'?'끝난 뒤 보내기':'지금 끼어들기')+(queue.running?' · 작업 진행 중':' · 진행 중인 작업 없음');
 if(!queue.items.length)return head+'\n대기 중인 메시지가 없습니다.';
 const lines=[head];
 if(pending.length){
  lines.push('**대기 중 '+pending.length+'개** (아직 전달 전 — 취소: `/queue cancel <번호>`, 모두 비우기: `/queue clear`)');
  pending.forEach((item,index)=>lines.push((index+1)+'. ['+(item.kind==='followUp'?'끝난 뒤':item.resumed?'이어서 진행':'대기')+'] '+(item.sender?item.sender+': ':'')+one(item.text)));
 }
 if(delivered.length){
  lines.push('**진행 중인 작업에 전달 중 '+delivered.length+'개** (다음 단계에서 읽음 · 취소할 수 없음)');
  for(const item of delivered)lines.push('- '+(item.sender?item.sender+': ':'')+one(item.text));
 }
 return lines.join('\n');
}
