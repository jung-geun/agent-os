/**
 * Same-document request to show one conversation (or a sub-agent's sub-session) in the agent chat, e.g. from the menu bar's
 * 에이전트 popover. Like the resource monitor's tab deep link (system-metrics-tabs.ts): never a route or URL state (the shared
 * desktop keeps no query on /task-console). An open chat switches on the event; a chat mounting within 10 s starts on it.
 */
const openEvent='agent-os:agent-chat-open',ttlMs=10_000;
let pending:{sessionId:string;at:number}|null=null;
export function requestChatSession(sessionId:string){pending={sessionId,at:performance.now()};window.dispatchEvent(new CustomEvent<string>(openEvent,{detail:sessionId}));}
export function pendingChatSession():string|null{return pending&&performance.now()-pending.at<=ttlMs?pending.sessionId:null;}
/** Consumes a pending request (so a chat opened later does not jump to it again) and follows later ones. */
export function subscribeChatSessionRequests(listener:(sessionId:string)=>void){
 const waiting=pendingChatSession();pending=null;
 if(waiting)listener(waiting);
 const handle=(event:Event)=>{const id=event instanceof CustomEvent&&typeof event.detail==='string'?event.detail:null;if(id){pending=null;listener(id);}};
 window.addEventListener(openEvent,handle);
 return ()=>window.removeEventListener(openEvent,handle);
}
