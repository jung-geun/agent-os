/**
 * A tiny in-process event bus for hooks (apps/control/src/automation.ts). Services publish what happened; a publish never throws
 * and never waits for subscribers, so emitting from a hot path (a run settling, a session being created) costs nothing.
 * `origin` marks an event caused by an automation's own run (loop guard); the engine also attributes events by run and session id.
 * Event names and their data fields are listed in packages/contracts/src/automation.ts (automationEvents, automationEventFields).
 */
export interface AutomationEventOrigin {automationId:string;depth:number}
export interface AutomationBusEvent {event:string;data:Record<string,unknown>;at:string;origin?:AutomationEventOrigin|undefined}
type Listener=(event:AutomationBusEvent)=>void;
const listeners=new Set<Listener>();

export function publish(event:string,data:Record<string,unknown>={},origin?:AutomationEventOrigin){
 if(!listeners.size)return;
 const item:AutomationBusEvent={event,data,at:new Date().toISOString(),...origin?{origin}:{}};
 for(const listener of [...listeners]){
  queueMicrotask(()=>{try{listener(item);}catch{/* a subscriber's failure never reaches the publisher */}});
 }
}
export function subscribe(listener:Listener):()=>void{listeners.add(listener);return ()=>{listeners.delete(listener);};}
/** Whether anything listens: a publisher may skip work (a lookup for the event data) when nothing does. */
export const hasSubscribers=()=>listeners.size>0;
/** The first line of a text, for one-line summaries (commit messages, notices). */
export const firstLine=(text:string,max=200)=>{const line=(text.split('\n').find(item=>item.trim())??'').trim();return line.length>max?line.slice(0,max-1)+'…':line;};

/** The part of an upgrade record (UpgradeProposal) that upgrade.* events carry. */
export interface UpgradeEventSource {id:string;state:string;proposer:string;summary:string;version?:string|undefined;files?:readonly unknown[];result?:{message:string}|null}
/**
 * The data of an upgrade.* event: kind upgrade or release, the summary and its first line, and `headline`, one line fit for a commit
 * message ("AgentOS 업그레이드 1a2b3c4d: <first line>" or "AgentOS 릴리스 v1.2.3: <first line>").
 */
export function upgradeEventData(item:UpgradeEventSource,liveRoot?:string):Record<string,unknown>{
 const kind=item.proposer==='release'?'release':'upgrade';
 const summaryLine=firstLine(item.summary.replace(/^#+\s*/gm,''),160)||(item.version?'AgentOS '+item.version:'AgentOS 업그레이드');
 const headline=(kind==='release'?'AgentOS 릴리스 '+(item.version??item.id.slice(0,8)):'AgentOS 업그레이드 '+item.id.slice(0,8))+': '+summaryLine;
 return {upgradeId:item.id,kind,state:item.state,summary:item.summary.slice(0,2000),summaryLine,headline,proposer:item.proposer,version:item.version??null,files:item.files?.length??0,message:item.result?.message??null,...liveRoot?{liveRoot}:{}};
}
