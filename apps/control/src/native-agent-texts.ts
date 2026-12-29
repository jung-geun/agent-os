/**
 * Fixed texts of the native agent (native-agent.ts): notes it adds to runs, messages a run ends with when AgentOS restarts, and the
 * reminder about open todo items. Moved here unchanged from native-agent.ts, which re-exports the exported ones.
 */
import type {NativeTodo} from '@agent-os/contracts/native-agent';

/** agentos-settings.ts managerOnly (not imported: that module pulls in the whole settings catalogue). */
export const managerOnly='이 설정 변경은 관리자만 요청할 수 있습니다.';
/** What a held run ("말하는 도중 시작") is told with its words (not shown in the chat). */
export const heldRunNote='\n\n[AgentOS] 사용자가 아직 말하는 중입니다. 위 말은 끝나지 않은 음성 요청의 앞부분이라 바뀔 수 있고, 최종 요청이 이 작업에 곧 이어서 들어옵니다. 그 전까지는 읽기 전용 도구로 필요한 정보만 미리 찾아 두세요. 파일 변경·명령 실행·외부 전송·하위 에이전트는 최종 요청이 올 때까지 막혀 있습니다. 답을 확정하거나 길게 말하지 말고, 준비가 끝나면 "준비됨"처럼 한두 마디로만 끝내세요.';
export const heldBlockedReason=(tool:string)=>'"'+tool+'" is held until the owner finishes speaking (말하는 도중 시작: only read tools before the final request). Do not run it another way; wait for the final request, which arrives in this conversation.';
/** A run that Control's restart cut off ends with this message (it is not resumed by itself). */
export const interruptedMessage='Control가 재시작되어 실행이 중단되었습니다. 같은 요청을 자동으로 다시 실행하지 않았습니다. 이어서 하려면 "이어서 진행" 버튼이나 /resume 을 쓰세요.';
/** A run stopped on purpose so AgentOS could restart for an upgrade; it continues after the restart (see drainForRestart). */
export const suspendedMessage='AgentOS 업그레이드로 잠시 멈췄습니다. 재시작 뒤 이어서 진행합니다.';
/** A forced restart (agentos restart, agentos-restart.ts): stopped runs continue after it, or with --no-resume they end like a plain restart. */
export const restartSuspendedMessage='AgentOS 재시작으로 잠시 멈췄습니다(사유: restart). 재시작 뒤 이어서 진행합니다.',restartStoppedMessage='AgentOS가 다시 시작되어 실행이 중단되었습니다(자동 재개 끔). 이어서 하려면 "이어서 진행" 버튼이나 /resume 을 쓰세요.';
/** What the cards of a confirmation 전체 권한 approved show as its answer (NativeAgentService.approveCardsForFull). */
export const fullApprovedAnswer='✅ 전체 권한으로 승인됨';
const todoLines=(open:readonly NativeTodo[])=>open.map(todo=>'- ['+todo.status+(todo.waitingOn?', waiting on '+todo.waitingOn:'')+'] '+todo.content).join('\n');
/** Joins the message of a new run whose conversation still has open items; `stopped`: the owner stopped that work. */
export const openWorkNote=(open:readonly NativeTodo[],stopped:boolean)=>'\n\n[AgentOS] Open items of your todo list in this conversation (your own notes, not a new request):\n'+todoLines(open)+(stopped?'\nThe owner stopped this work: continue it only if the message asks for it.':'');
/** Ends the answer of a run that stopped getting anywhere with these items open (native-work-ledger.ts). */
export const stalledNote=(open:readonly NativeTodo[])=>'(할 일 '+open.length+'개가 남았지만 진전이 없어 멈췄습니다: '+open.map(todo=>todo.content).join(', ')+')';
/** Sent as the next message when the agent stops with todo items open: it goes on, or says why it cannot. `keeps`: a main agent, whose list stays with the conversation. */
export const todoReminder=(open:readonly NativeTodo[],keeps:boolean,readsAll:boolean)=>'[AgentOS] Your todo list still has open items:\n'+todoLines(open)+'\nContinue with the next item. '+(keeps?'If one waits for the owner (ask_user) or for a running job or child, set its waitingOn; drop one that should not be done, with the reason. If you are blocked, say by what. ':'If an item cannot or should not be done, update the list with todo_write (remove it or mark it completed) and say why. ')+(readsAll?'The person has already read your answer above: do not repeat or rephrase it. Write only what is new since then; if nothing can be done now, one short sentence is enough.':'Only your last message is delivered as your answer, so end with the complete final answer, not just a status line.');
