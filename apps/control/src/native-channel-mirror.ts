import {z} from 'zod';
import {isQuietWake,wakeIcons,wakeLine,wakeOf} from '@agent-os/contracts/native-wake';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {NativeRequester,type NativeEvent} from '@agent-os/contracts/native-agent';

/**
 * Chat-channel mirror: a conversation bound to a Discord, Telegram or Slack chat (session channel 'discord', external_ref the chat)
 * also gets there what was sent to it from outside that chat — the web console, the CLI, an automation, a project's report waking it.
 * The chat shows a short line for the message ("🌐 웹에서 소유자: …") and follows the run it started (live view, interim replies,
 * answer and question), as it does for its own messages. Messages that came from the chat itself carry an `origin` and are left
 * alone: the chat already follows them, so nothing is shown twice. Guest and archived conversations (`#…` refs) are never mirrored.
 * `agent.channelMirror` switches the two parts off (both on by default).
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const channelMirrorSettingsFile='native-channel-mirror.json';
const Settings=z.object({runs:z.boolean().default(true),messages:z.boolean().default(true)});
export type ChannelMirrorSettings=z.infer<typeof Settings>;
const defaults:ChannelMirrorSettings={runs:true,messages:true};
/** Both on; an unreadable file means the defaults. */
export async function readChannelMirrorSettings(store:Store|undefined):Promise<ChannelMirrorSettings>{
 try{const text=await store?.get(channelMirrorSettingsFile);return text===undefined?{...defaults}:Settings.catch({...defaults}).parse(JSON.parse(text));}catch{return {...defaults};}
}
function parse(input:unknown):Partial<ChannelMirrorSettings>{
 if(input===true||input==='true')return {runs:true,messages:true};
 if(input===false||input==='false')return {runs:false,messages:false};
 const value=typeof input==='string'?(()=>{try{return JSON.parse(input) as unknown;}catch{return null;}})():input;
 const parsed=z.strictObject({runs:z.boolean().optional(),messages:z.boolean().optional()}).safeParse(value);
 if(!parsed.success||parsed.data.runs===undefined&&parsed.data.messages===undefined)throw new AppError('invalid_input','true | false 또는 {"runs":true|false,"messages":true|false} 여야 합니다.',422);
 return parsed.data;
}
/** Row for agentos-settings.ts: `...channelMirrorSettingRows(this.deps.store)`. */
export function channelMirrorSettingRows(store:Store){
 return [
  {key:'agent.channelMirror',group:'에이전트',description:'Discord·Telegram·Slack 채널(스레드·포럼 게시물 포함)에 묶인 대화에 웹 콘솔·CLI·자동화 등 채널 밖에서 메시지가 들어왔을 때. runs: 그 실행의 진행 표시·중간 응답·최종 답·질문 카드를 채널에도 보냄. messages: 웹에서 보낸 메시지를 채널에 한 줄로 표시("🌐 웹에서 소유자: …", 첨부는 이름만). 채널에서 온 메시지는 지금처럼 한 번만 표시. 기본 둘 다 켜짐.',values:'{"runs":true|false,"messages":true|false} 또는 true | false (둘 다)',who:'manager' as const,
   read:async()=>readChannelMirrorSettings(store),parse,write:async(value:unknown)=>{await store.set(channelMirrorSettingsFile,JSON.stringify({...await readChannelMirrorSettings(store),...value as Partial<ChannelMirrorSettings>}));}},
 ];
}

/** A message from outside the chat for a conversation bound to it (NativeChannelGateway.onOutside). */
export interface NativeOutsideMessage {
 runId:string;sessionId:string;channel:string;externalRef:string;
 /** queued: it started a run (or waits as one); steered: it went into the run working there; merged: it joined a queued run. */
 mode:'queued'|'steered'|'merged';
 /** What the chat shows first (plain text, one or two lines); null: nothing (switched off, or an internal continuation). */
 line:string|null;
 /** An AgentOS wake: delay its line and progress until there is something to show. */
 deferredWake?:boolean;
 /**
  * Whether the chat follows the run (unless it already does): agent.channelMirror runs, for a run the message started (`queued`) only.
  * A message steered or merged into a run goes where that run is followed already (its own chat message or its queued message),
  * and following it again could post the answer of a run that ended meanwhile twice. A project channel follows a queued run anyway.
  */
 follow:boolean;
 /** Explicit work from the web/CLI, not an AgentOS wake or an automation. */
 notifyFinal?:boolean;
 /** Who the run works for (a project hand-over is followed in its own forum post). */
 requester:NativeRequester|null;
}

const lineMax=300;
/** The line a chat shows for a message sent from outside it; null when it shows none (an internal continuation, a hand-over). */
export function outsideLine(input:{wake?:unknown;mode:NativeOutsideMessage['mode'];text:string;attachments:readonly string[];sender:string|null;requester:NativeRequester|null;key:string}):string|null{
 const {requester}=input;
 // Words steered too late into a run start one of their own: the chat already showed them when they arrived.
 if(input.key.startsWith('steered-after:'))return null;
 // A project hand-over is announced by the project channel itself (discord-projects.ts).
 if(requester?.kind==='orchestrator')return null;
 const how=input.mode==='steered'?' (진행 중인 작업에 추가)':input.mode==='merged'?' (대기 중인 메시지에 합침)':'';
 // AgentOS's own notices (a project's report, a resumed sub-agent's result): only one that starts a run is said; one read by a run
 // already at work is part of that run.
 const wake=wakeOf(input.wake,input.sender,input.text);
 if(input.sender==='AgentOS')return input.mode!=='queued'?null:wake&&wake.kind!=='notice'?wakeIcons[wake.kind]+' '+clip(wakeLine(wake),120):'⚙️ AgentOS 알림(작업 결과·보고)으로 이어서 작업합니다.';
 // An automation's words may come from outside (a feed, a hook): only that it started something is said.
 if(requester?.kind==='automation')return '⚙️ 자동화('+clip((wake?.kind==='schedule'&&wake.name||requester.id).replace(/\s+/g,' '),60)+')'+(input.mode==='queued'?'로 시작된 작업입니다.':how);
 const lines=input.text.replace(/\r/g,'').split('\n').map(line=>line.trim()).filter(Boolean);
 let first=clip(lines[0]??'',lineMax);
 if(lines.length>1&&!first.endsWith('…'))first+=' …';
 const files=input.attachments.length?' [첨부: '+input.attachments.slice(0,5).map(name=>clip(name,60)).join(', ')+(input.attachments.length>5?' 외 '+(input.attachments.length-5)+'개':'')+']':'';
 const who=requester&&requester.kind!=='owner'&&'userId' in requester?requester.kind+' '+requester.userId:'소유자';
 return ('🌐 웹에서 '+who+how+': '+first+files).trim();
}
function clip(text:string,max:number){const chars=[...text];return chars.length>max?chars.slice(0,max-1).join('')+'…':text;}

/** Watches the journal of the native agent (NativeAgentService.emit) and tells chat channels about messages that did not come from them. */
export class ChannelMirror {
 readonly #listeners=new Set<(item:NativeOutsideMessage)=>void>();
 #chain:Promise<void>=Promise.resolve();
 constructor(readonly deps:{sql:Database['sql'];attachmentsOf:(runId:string)=>Promise<readonly {name:string}[]>;store?:Store|undefined;onError?:((error:unknown)=>void)|undefined}){}
 on(listener:(item:NativeOutsideMessage)=>void){
  this.#listeners.add(listener);
  return ()=>{this.#listeners.delete(listener);};
 }
 /** One recorded step; only a main run's queued, steered or merged message without a chat origin matters. Never throws. */
 observe(event:NativeEvent){
  if(!this.#listeners.size||event.role!=='main'||event.parentRunId)return;
  if(event.type!=='run.queued'&&event.type!=='run.steered'&&event.type!=='run.merged')return;
  const payload=event.payload as Record<string,unknown>;
  if(payload.origin)return;
  // In order: a message steered right after the one that started the run is shown after it.
  this.#chain=this.#chain.then(()=>this.#handle(event,payload)).catch(error=>this.deps.onError?.(error));
 }
 /** Settles once every step observed so far was handled (tests). */
 idle(){return this.#chain;}
 async #handle(event:NativeEvent,payload:Record<string,unknown>){
  const [row]=await this.deps.sql`SELECT s.channel,s.external_ref,s.parent_session_id,r.prompt,r.idempotency_key FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE r.id=${event.runId}`;
  if(!row||row.parent_session_id!==null&&row.parent_session_id!==undefined)return;
  const channel=typeof row.channel==='string'?row.channel:'',externalRef=typeof row.external_ref==='string'?row.external_ref:'';
  // Only a conversation bound to a chat; never a guest's or an archived one (their refs carry '#guest:' or '#archived:').
  if(channel==='console'||!channel||!externalRef||externalRef.includes('#'))return;
  const mode=event.type==='run.queued'?'queued':event.type==='run.steered'?'steered':'merged';
  const key=mode==='queued'?String(row.idempotency_key??''):typeof payload.key==='string'?payload.key:'';
  // A resumed run is announced as such (onResumed) and followed there.
  if(mode==='queued'&&/^(upgrade-)?resume:/.test(key))return;
  const settings=await readChannelMirrorSettings(this.deps.store);
  const requester=NativeRequester.safeParse(payload.requester);
  const who=requester.success?requester.data:null;
  let line:string|null=null;
  if(settings.messages){
   const text=mode==='queued'?String(row.prompt??''):typeof payload.text==='string'?payload.text:'';
   const files=mode==='queued'?await this.deps.attachmentsOf(event.runId).catch(()=>[]):Array.isArray(payload.attachments)?payload.attachments as {name?:unknown}[]:[];
   const names=files.map(item=>typeof item?.name==='string'?item.name:'').filter(Boolean);
   line=outsideLine({wake:payload.wake,mode,text,attachments:names,sender:typeof payload.sender==='string'?payload.sender:null,requester:who,key});
  }
  // Told also when both are off: a Discord project channel followed such runs before this mirror existed (discord-projects.ts).
  const deferredWake=mode==='queued'&&isQuietWake(wakeOf(payload.wake,null,''));
  const item:NativeOutsideMessage={runId:event.runId,sessionId:event.sessionId,channel,externalRef,mode,line,...deferredWake?{deferredWake}:{},follow:settings.runs&&mode==='queued',requester:who,notifyFinal:who?.kind==='owner'&&payload.sender!=='AgentOS'&&!key.startsWith('steered-after:')};
  for(const listener of this.#listeners){try{listener(item);}catch(error){this.deps.onError?.(error);}}
 }
}

/** Opens once, in order: the wake line before the first visible content. Undefined means no delay. */
export class DeferredWake {
 #opening?:Promise<void>;
 #visible:boolean;
 constructor(readonly line:string|null|undefined,readonly post:(text:string)=>Promise<unknown>){this.#visible=line===undefined;}
 get visible(){return this.#visible;}
 reveal():Promise<void>{
  return this.#opening??=(async()=>{if(this.line)await this.post(this.line).catch(()=>{});this.#visible=true;})();
 }
}
