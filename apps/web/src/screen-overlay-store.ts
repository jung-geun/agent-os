import {AgentSignal,OverlayEvent,type OverlayRunRef,type OverlayTarget} from '@agent-os/contracts/screen-overlay';
import {ScreenMonitor} from '@agent-os/contracts/shell-screen';
import {api} from './api.ts';

/*
 * Client state of the screen overlay (표시층): the drawings and action marks the server sends over the shared desktop bus
 * (`overlay` events), who is operating (for the stop button / Esc twice) and the human-input pause signal. Module-level so the
 * AgentOS-screen viewer and the guest-computer viewer (and every tab) show the same marks. Nothing here is persisted.
 */
type Draw=Extract<OverlayEvent,{kind:'draw'}>;
type Act=Extract<OverlayEvent,{kind:'act'}>;
export interface OverlayItem<T>{event:T;until:number|null}
/** The agent counts as operating this long after its last drawing or action mark. */
export const OPERATING_MS=8000;
const ACT_MS=2200;
export const ESC_WINDOW_MS=900;
const HUMAN_THROTTLE_MS=1000;

const listeners=new Set<()=>void>();
let version=0;
const draws=new Map<string,OverlayItem<Draw>>();
const acts=new Map<string,OverlayItem<Act>>();
const runs=new Map<string,{ref:OverlayRunRef;at:number}>();
let pausedUntil=0,stopping=false,stopNote='',escAt=0,lastHuman=0;
const timers=new Set<ReturnType<typeof setTimeout>>();

export const overlayKey=(target:OverlayTarget,computerId?:string)=>target+':'+(computerId??'');
const refKey=(ref:OverlayRunRef)=>ref.kind+':'+ref.id;
function changed(){version++;for(const listener of [...listeners])listener();}
function later(ms:number){const timer=setTimeout(()=>{timers.delete(timer);prune();},ms+30);timers.add(timer);}
function prune(){
 const now=Date.now();let dirty=false;
 for(const [id,item] of draws)if(item.until!==null&&item.until<=now){draws.delete(id);dirty=true;}
 for(const [id,item] of acts)if(item.until!==null&&item.until<=now){acts.delete(id);dirty=true;}
 for(const [key,run] of runs)if(now-run.at>OPERATING_MS){runs.delete(key);dirty=true;}
 if(pausedUntil&&pausedUntil<=now){pausedUntil=0;dirty=true;}
 if(dirty)changed();
}
function touch(ref:OverlayRunRef|undefined,now:number){
 if(!ref){runs.set('unknown',{ref:{kind:'screen',id:'unknown'},at:now});}
 else runs.set(refKey(ref),{ref,at:now});
 stopping=false;stopNote='';later(OPERATING_MS);
}

/** Feeds one bus event (from SharedDesktopClient.onEvent). Malformed payloads are ignored. */
export function feedScreenOverlay(type:'overlay'|'agent-signal',data:unknown):void{
 const now=Date.now();
 if(type==='agent-signal'){
  const parsed=AgentSignal.safeParse(data);
  if(parsed.success){pausedUntil=now+parsed.data.pauseMs;later(parsed.data.pauseMs);changed();}
  return;
 }
 const parsed=OverlayEvent.safeParse(data);
 if(!parsed.success)return;
 const event=parsed.data;
 if(event.kind==='clear'){
  for(const [id,item] of draws)if(item.event.target===event.target&&(!event.computerId||item.event.computerId===event.computerId))draws.delete(id);
  changed();return;
 }
 if(event.kind==='draw'){
  // Server and browser clocks may differ: the remaining life is the server-side duration, counted from arrival.
  const until=event.expiresAt===null?null:now+Math.max(500,event.expiresAt-event.at);
  draws.set(event.id,{event,until});
  if(until!==null)later(until-now);
  touch(event.run,now);
  while(draws.size>32)draws.delete(draws.keys().next().value!);
  changed();return;
 }
 acts.set(overlayKey(event.target,event.computerId),{event,until:now+ACT_MS});
 later(ACT_MS);touch(event.run,now);changed();
}

export const subscribeScreenOverlay=(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};};
export const screenOverlayVersion=()=>version;
export interface OverlayView{draws:Draw[];act:Act|null;operating:boolean;paused:boolean;stopping:boolean;note:string}
export function overlayView(target:OverlayTarget,computerId?:string,agentActive=false):OverlayView{
 const now=Date.now(),key=overlayKey(target,computerId);
 // A drawing without a computer id belongs to every guest computer viewer (the agent may not know the id).
 const mine=(event:{target:OverlayTarget;computerId?:string})=>overlayKey(event.target,event.computerId)===key||target==='computer'&&event.target==='computer'&&!event.computerId;
 // A single guest computer viewer shows marks without an id (the agent may omit it) too.
 const own=[...draws.values()].filter(item=>mine(item.event)&&(item.until===null||item.until>now)).map(item=>item.event);
 const act=acts.get(key);
 return {draws:own,act:act&&act.until!==null&&act.until>now?act.event:null,operating:agentActive||[...runs.values()].some(run=>now-run.at<OPERATING_MS),paused:pausedUntil>now,stopping,note:stopNote};
}

/** Stops whatever is operating the screen through the existing cancel paths; resolves with a short owner-facing note. */
export async function stopAgentOperation():Promise<string>{
 if(stopping)return stopNote;
 stopping=true;stopNote='정지 요청 중…';changed();
 const refs=[...runs.values()].map(run=>run.ref);
 const failures:string[]=[];
 const screen=refs.length===0||refs.some(ref=>ref.kind==='screen');
 for(const ref of refs){
  try{
   if(ref.kind==='native')await api('/api/native-agent/runs/'+encodeURIComponent(ref.id)+'/cancel',{});
   else if(ref.kind==='run')await api('/api/runs/'+encodeURIComponent(ref.id)+'/cancel',{cascade:false});
  }catch(reason){failures.push(reason instanceof Error?reason.message:'실행을 중지하지 못했습니다.');}
 }
 if(screen){
  try{
   const monitor=ScreenMonitor.parse(await api('/api/shell/screen'));
   if(monitor.mode!=='idle')await api('/api/shell/screen/control',{action:'stop',expectedEpoch:monitor.controlEpoch});
  }catch(reason){failures.push(reason instanceof Error?reason.message:'화면 제어를 중지하지 못했습니다.');}
 }
 runs.clear();draws.clear();acts.clear();stopping=false;
 stopNote=failures.length?'정지하지 못한 항목이 있습니다: '+failures[0]:'정지했습니다.';
 changed();
 const timer=setTimeout(()=>{timers.delete(timer);stopNote='';changed();},4000);timers.add(timer);
 return stopNote;
}

/** Tells the server a person used a viewer while an agent is operating (the pause signal for ①), at most once per second. */
export function reportHumanInput(target:OverlayTarget,computerId?:string):void{
 const now=Date.now();
 if(now-lastHuman<HUMAN_THROTTLE_MS||!overlayView(target,computerId).operating)return;
 lastHuman=now;
 void api('/api/screen-overlay/human-input',{target,...computerId?{computerId}:{}}).catch(()=>undefined);
}

// ---- Esc twice -------------------------------------------------------------------------------------------------------------------

const probes=new Set<()=>boolean>();
const operatingNow=()=>[...runs.values()].some(run=>Date.now()-run.at<OPERATING_MS)||[...probes].some(probe=>probe());
const onKey=(event:KeyboardEvent)=>{
 if(event.key!=='Escape'||event.repeat||!operatingNow())return;
 const now=Date.now();
 if(now-escAt<=ESC_WINDOW_MS){escAt=0;stopNote='';void stopAgentOperation();return;}
 escAt=now;stopNote='Esc를 한 번 더 누르면 에이전트를 정지합니다.';changed();
 const timer=setTimeout(()=>{timers.delete(timer);if(escAt===now){escAt=0;stopNote='';changed();}},ESC_WINDOW_MS+50);timers.add(timer);
};
/**
 * Viewers register while mounted; one window listener serves all of them. `agentActive` also arms Esc twice (the monitor says the
 * agent operates even though no overlay event arrived yet).
 */
export function registerEscapeStop(agentActive:()=>boolean):()=>void{
 if(probes.size===0)window.addEventListener('keydown',onKey,true);
 probes.add(agentActive);
 return()=>{probes.delete(agentActive);if(probes.size===0)window.removeEventListener('keydown',onKey,true);};
}

/** Test hook: forget everything. */
export function resetScreenOverlay():void{
 draws.clear();acts.clear();runs.clear();for(const timer of timers)clearTimeout(timer);timers.clear();
 pausedUntil=0;stopping=false;stopNote='';escAt=0;lastHuman=0;changed();
}
