import {createHash} from 'node:crypto';

/*
 * Loop guard for the native agent loop (hooked from NativeAgentService with beforeToolCall / afterToolCall).
 *
 * The same tool called with identical arguments 3 times in a row, or the same call failing 3 times, earns the agent a short
 * [AgentOS] note (steered into the run) telling it to change approach; the 6th identical call in a row is refused with a tool
 * error. Any different call in between starts the streak over. Tools whose repeats are normal are exempt. Polling the children
 * (wait_agent, list_agents) counts only while nothing changes: a different result, or other children working (`state`), starts it over.
 *
 * Ping-pong: two or three different calls taking turns (A B A B …, A B C A B C …) with the same arguments and, as far as they are
 * known, the same results each round. The 3rd round earns the note, the 5th round is refused. A call whose result differs from
 * the one a round before is progress (polling a build that moves on, say) and starts the count over.
 */
export const loopWarnAt=3,loopBlockAt=6;
/** Rounds of an alternating pattern: noted at the 3rd, refused at the 5th. */
export const pingPongWarnAt=3,pingPongBlockAt=5;
const pingPongPeriods=[2,3] as const,historyLimit=40;
const exempt:ReadonlySet<string>=new Set(['todo_write','ask_user','agentos_settings']);
export const pollingTools:ReadonlySet<string>=new Set(['wait_agent','list_agents']);
/** How long ago a child's last step was (NativeAgentService childNow) is no change. */
const ages=/\(\d+s ago\)/g;

function stable(value:unknown):string{
 if(value===null||typeof value!=='object')return JSON.stringify(value)??'null';
 if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
 return '{'+Object.entries(value as Record<string,unknown>).filter(([,item])=>item!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,item])=>JSON.stringify(key)+':'+stable(item)).join(',')+'}';
}
export interface LoopCall {id:string;name:string;args:unknown;/** What a polling call looks at, as known before it runs. */state?:string}
interface Entry {id:string;name:string;sig:string;result?:string}

export class LoopGuard {
 private last='';
 private streak=0;
 private readonly failures=new Map<string,number>();
 /** The last result of each polling call. */
 private readonly polled=new Map<string,string>();
 /** The streak each started call belongs to, for its note once it has finished. */
 private readonly streaks=new Map<string,number>();
 /** Recent non-exempt calls in the order they started, with a digest of their result once known. */
 private readonly history:Entry[]=[];
 /** The ping-pong round each started call completes (period and the names in order), for its note. */
 private readonly rounds=new Map<string,{rounds:number;complete:boolean;names:string[]}>();
 private signature(call:LoopCall){return call.name+' '+stable(call.args);}

 /**
  * How many rounds of an alternating pattern of 2 or 3 different calls end with the latest call. Unknown results (calls still
  * running, refused calls) count as the same; a known result that differs from the one a round before breaks the pattern.
  */
 private pingPong():{rounds:number;complete:boolean;names:string[]}|undefined{
  const items=this.history,n=items.length;
  let best:{rounds:number;complete:boolean;names:string[]}|undefined;
  for(const period of pingPongPeriods){
   if(n<period*2)continue;
   const pattern=items.slice(n-period);
   if(new Set(pattern.map(item=>item.sig)).size<2)continue;
   let matched=0;
   for(let index=n-1;index-period>=0;index--){
    const now=items[index]!,before=items[index-period]!;
    if(now.sig!==before.sig)break;
    if(now.result!==undefined&&before.result!==undefined&&now.result!==before.result)break;
    matched++;
   }
   const rounds=Math.floor((matched+period)/period);
   // `complete`: this call ends a round (so a round is noted once, not at each of its calls).
   if(rounds>=2&&(!best||rounds>best.rounds))best={rounds,complete:matched%period===0,names:pattern.map(item=>item.name)};
  }
  return best;
 }

 /** Records a call that is about to run; a reason when it must be refused. */
 before(call:LoopCall):{block:true;reason:string}|undefined{
  if(exempt.has(call.name))return undefined;
  const sig=this.signature(call)+(call.state===undefined?'':' @'+call.state);
  this.streak=sig===this.last?this.streak+1:1;this.last=sig;
  this.streaks.set(call.id,this.streak);
  this.history.push({id:call.id,name:call.name,sig});
  if(this.history.length>historyLimit)this.history.splice(0,this.history.length-historyLimit);
  if(this.streak>=loopBlockAt&&pollingTools.has(call.name))return {block:true,reason:'[AgentOS] '+call.name+'을(를) '+this.streak+'번 연속 호출했지만 달라진 것이 없어 차단했습니다. 하위 에이전트가 끝나면 알려 드립니다. 다른 일을 하거나, 기다리는 할 일을 waitingOn "work"로 표시하고 끝내세요.'};
  if(this.streak>=loopBlockAt)return {block:true,reason:'[AgentOS] 같은 도구 호출('+call.name+')이 같은 인자로 '+this.streak+'번 연속 반복되어 차단했습니다. 같은 호출을 더 하지 말고 접근 방식을 바꾸세요: 다른 인자나 다른 도구를 쓰거나, 막힌 이유를 사용자에게 설명하세요.'};
  const pong=this.pingPong();
  if(pong)this.rounds.set(call.id,pong);
  if(pong&&pong.rounds>=pingPongBlockAt)return {block:true,reason:'[AgentOS] 도구 호출이 '+pong.names.join(' → ')+' 순서로 같은 인자·같은 결과로 '+pong.rounds+'번째 번갈아 반복되어 차단했습니다. 이 순서를 더 반복하지 말고 접근 방식을 바꾸세요: 다른 인자나 다른 도구를 쓰거나, 막힌 이유를 사용자에게 설명하세요.'};
  return undefined;
 }
 /** Called when a call has finished (with its result content when known); a note to steer into the run when the agent seems to be stuck. */
 after(call:LoopCall,isError:boolean,result?:unknown):string|undefined{
  const streak=this.streaks.get(call.id);this.streaks.delete(call.id);
  const pong=this.rounds.get(call.id);this.rounds.delete(call.id);
  if(exempt.has(call.name))return undefined;
  const entry=this.history.findLast(item=>item.id===call.id);
  const polling=pollingTools.has(call.name),said=result===undefined?'':stable(result);
  const digest=(isError?'error:':'ok:')+createHash('sha256').update(polling?said.replace(ages,''):said).digest('base64url').slice(0,22);
  if(entry)entry.result=digest;
  if(polling&&entry){
   const before=this.polled.get(entry.sig);this.polled.set(entry.sig,digest);
   if(before!==undefined&&before!==digest){if(this.last===entry.sig)this.streak=1;return undefined;}
  }
  const sig=this.signature(call),failed=isError?(this.failures.get(sig)??0)+1:0;
  if(isError)this.failures.set(sig,failed);else this.failures.delete(sig);
  if(isError&&failed===loopWarnAt)return '[AgentOS] '+call.name+' 호출이 같은 인자로 '+failed+'번 실패했습니다. 같은 호출을 반복하지 말고 오류 내용을 읽고 접근 방식을 바꾸세요(다른 인자, 다른 도구, 또는 사용자에게 질문). '+loopBlockAt+'번째 같은 호출은 차단됩니다.';
  if(streak===loopWarnAt)return '[AgentOS] '+call.name+'을(를) 같은 인자로 '+streak+'번 연속 호출했습니다. 결과가 달라지지 않으면 접근 방식을 바꾸세요(다른 인자, 다른 도구, 또는 사용자에게 질문). '+loopBlockAt+'번째 같은 호출은 차단됩니다.';
  // The round is confirmed only if this call's own result matches the one a round before.
  if(pong?.rounds===pingPongWarnAt&&pong.complete&&this.pingPongHolds(call.id))return '[AgentOS] 도구 호출이 '+pong.names.join(' → ')+' 순서로 같은 인자·같은 결과로 '+pong.rounds+'번 번갈아 반복되고 있습니다(핑퐁). 진전이 없으면 접근 방식을 바꾸세요(다른 인자, 다른 도구, 또는 사용자에게 질문). 이 순서를 '+pingPongBlockAt+'번째 반복하면 차단됩니다.';
  return undefined;
 }
 /** Whether the finished call's result is the same as that of the same call one round earlier (for any period that matches). */
 private pingPongHolds(id:string){
  const index=this.history.findLastIndex(item=>item.id===id);
  if(index<0)return false;
  const entry=this.history[index]!;
  return pingPongPeriods.some(period=>{const before=this.history[index-period];return before!==undefined&&before.sig===entry.sig&&(before.result===undefined||before.result===entry.result);});
 }
}
