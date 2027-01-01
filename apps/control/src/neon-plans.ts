import {replyAttribution,type ModelReply} from '@agent-os/contracts/native-reply';
import {randomUUID} from 'node:crypto';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {z} from 'zod';
import {AppError,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import {neonModelId} from '@agent-os/contracts/antigravity-gemini';
import type {NativeAccepted,NativeRequester} from '@agent-os/contracts/native-agent';
import {neonNeverSends,NeonPlanAction,NeonPlanCard,NeonPlanEdit,neonPlanLimits as limits,neonPlanOrder,NeonPlanRequest,neonPlanText,neonSends,NeonSwitch,neonVisible,parseNeonCommand,readNeonPlan,type NeonPlan,type NeonView} from '@agent-os/contracts/neon-plan';
import {HostAssistant} from '../../../packages/runner/src/harness/pi-model-stream.ts';
import type {NeonPlanner} from './antigravity-model-connections.ts';
import type {CommandLimit} from './custom-commands.ts';
import type {NativeRunContext} from './native-requester.ts';
import {clip,neonContextLine,neonMask,neonPlain,neonPlanTool,neonPrompt,neonRepairPrompt,neonRunMessage} from './neon-plan-text.ts';

/*
 * "Neon plans, AgentOS executes" (docs/orchestrators.md; contracts: packages/contracts/src/neon-plan.ts). The Neon orchestrator model of
 * the owner's Antigravity CLI is asked for a plan and nothing else:
 *  - `/neon <목표>` (web, TUI, chat channels): one plan now, kept beside the conversation as a card to run, edit or discard. Only "run"
 *    sends it, as an ordinary message to the conversation's own model, under the usual permission modes and confirmations.
 *  - `neon_plan` (main runs, only while `/neon on` is set for the conversation): the plan goes back as an untrusted tool result.
 * Rules kept here: owner and managers only; what is sent is short, built from the goal and the requester's own words, and masked for good
 * (no placeholder that could be turned back); the exact model on the connection that advertises it, or a plain sentence why not: never
 * another model, account or paid API. A plan is untrusted text wherever it goes: the message that runs it carries the same boundary as a
 * worker's result, which marks the run as having read outside content (neon-plan-text.ts).
 * State: one small file of the private store, per conversation the switch and the card.
 */

export const neonFile='native-neon.json';
const keepSessions=500,keepCards=40;
/** `pendingUsage`: usage records of a conversation that had no run yet to keep them with. */
const StoredCard=NeonPlanCard.extend({pendingUsage:z.array(z.unknown()).max(10).optional()});
type StoredCard=z.infer<typeof StoredCard>;
interface Entry {on?:boolean;at:number;card?:StoredCard|undefined}
const Stored=z.object({sessions:z.record(z.string(),z.object({on:z.boolean().optional(),at:z.number(),card:z.unknown().optional()}))});

type Authority={signal:AbortSignal;assertCurrent:()=>Promise<void>};
export interface NeonModels {
 neonPlanner?():Promise<NeonPlanner>;
 streamNeonPlan?(connectionId:string,request:ModelStreamRequest,authority:Authority,timeoutMs:number):AsyncIterable<ModelStreamEvent>;
}
export interface NeonHost {
 inboxChanged?:()=>void;
 decision?:(input:{sessionId:string;planId:string;revision:number;runId:string|null;requester:NativeRequester|null;goal:string;steps?:string[];model?:string;
  answer:'계획 제안'|'계획 수정'|'실행'|'버리기'})=>Promise<void>;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 models:NeonModels;
 /** Whether this requester is the owner or a manager now. */
 allowed(requester:NativeRequester):boolean;
 knownSecrets():readonly string[];
 /** The newest messages the owner or a manager typed in the conversation, newest first (never an agent's or AgentOS's words). */
 recentMessages(sessionId:string,count:number):Promise<string[]>;
 /** Records one request as usage of the connection; returns the record when the conversation has no run to keep it with, else null. */
 usage(sessionId:string,runId:string|null,request:{connectionId:string;label:string;startedAt:number;message:unknown}):Promise<unknown>;
 /** Keeps records `usage` gave back, once the conversation has a run; false when it still has none. */
 pendingUsage(sessionId:string,records:readonly unknown[]):Promise<boolean>;
 /** Why the conversation's model cannot run a plan (no model, or one without AgentOS tools); null when it can. */
 cannotRun(sessionId:string):Promise<string|null>;
 /** An ordinary turn of the conversation, for `requester`; it waits for a run at work to end. */
 enqueue(sessionId:string,message:string,key:string,requester:NativeRequester):Promise<NativeAccepted>;
 /** The same for the plan the conversation's own model makes instead: that run is given read-only tools (neonFallbackLimit). Refused when it could not have a run of its own. */
 askToPlan(sessionId:string,message:string,key:string,requester:NativeRequester):Promise<NativeAccepted>;
 audit(type:string,payload:Record<string,unknown>):Promise<unknown>;
 closed():boolean;
 onError(error:unknown):void;
}

export type NeonAnswer=(
 |{kind:'plan';plan:NeonPlan;tokens:number|null}
 |{kind:'draft';text:string;reason:string;tokens:number|null}
 |{kind:'failed';reason:string;cancelled:boolean;tokens:number|null})&{reply?:ModelReply};
type Reply=({text:string;tokens:number|null}|{reason:string;tokens:number|null})&{reply?:ModelReply};

const actionsText='`/neon run` 실행 · `/neon edit <번호> <할 일>` 고치기 · `/neon discard` 버리기';
export const neonManagersOnly='`/neon`은 소유자·관리자만 쓸 수 있습니다.';
const noConnection='이 AgentOS에는 Antigravity CLI 연결이 없습니다.';
/** The request key of a fallback run. It is stored with the run, so the limit holds after a restart and in another generation too. */
const fallbackKey='neon-fallback:';
/** What a run started under `key` may use when it only has to plan: tools that read, whatever the conversation's permission mode; null for any other run. */
export const neonFallbackLimit=(key:string):CommandLimit|null=>key.startsWith(fallbackKey)?{command:'neon',restrict:true,tools:[],bash:null,guarded:[],guardedFrom:''}:null;
const missing=()=>new AppError('conflict','이 대화에 그 계획이 없습니다. 이미 실행했거나 버렸거나 새로 받은 계획입니다.',409);

export class NeonPlans {
 /** Plans being made in this process, by conversation. */
 private readonly working=new Map<string,{id:string;controller:AbortController;done:Promise<void>}>();
 private asking=0;
 private writing:Promise<unknown>=Promise.resolve();
 constructor(private readonly host:NeonHost){}

 // ---- state ----
 private async load():Promise<Record<string,Entry>>{
  try{
   const parsed=Stored.safeParse(JSON.parse(await this.host.store.get(neonFile)??'{}'));
   if(!parsed.success)return {};
   return Object.fromEntries(Object.entries(parsed.data.sessions).map(([id,entry])=>{
    const card=StoredCard.safeParse(entry.card);
    return [id,{at:entry.at,...entry.on===true?{on:true}:{},...card.success?{card:card.data}:{}}];
   }));
  }catch{return {};}
 }
 /** Changes one conversation's entry; the changes of this process follow one another. */
 private change<T>(sessionId:string,apply:(entry:Entry)=>T):Promise<T>{
  const next=this.writing.catch(()=>undefined).then(async()=>{
   const sessions=await this.load(),entry:Entry=sessions[sessionId]??{at:0},before=JSON.stringify(entry);
   const result=apply(entry);
   if(JSON.stringify(entry)===before)return result;
   entry.at=Date.now();sessions[sessionId]=entry;
   const newest=Object.entries(sessions).filter(([,item])=>item.on||item.card).sort((a,b)=>b[1].at-a[1].at).slice(0,keepSessions);
   let cards=0;
   for(const [,item] of newest)if(item.card&&++cards>keepCards)delete item.card;
   await this.host.store.set(neonFile,JSON.stringify({sessions:Object.fromEntries(newest)}));
   this.host.inboxChanged?.();
   return result;
  });
  this.writing=next;return next;
 }
 async enabled(sessionId:string):Promise<boolean>{return (await this.load())[sessionId]?.on===true;}
 private async card(sessionId:string):Promise<StoredCard|null>{
  const card=(await this.load())[sessionId]?.card??null;
  // Its process ended (a restart) before the answer came.
  if(card?.state==='planning'&&this.working.get(sessionId)?.id!==card.id&&Date.now()-Date.parse(card.startedAt)>limits.attemptTimeoutMs+limits.repairTimeoutMs+90_000)
   return {...card,state:'failed',reason:'AgentOS가 다시 시작되어 계획을 받지 못했습니다. 다시 요청하세요.'};
  return card;
 }
 private planner():Promise<NeonPlanner>{return this.host.models.neonPlanner?.()??Promise.resolve({connectionId:null,label:null,reason:noConnection});}
 async view(sessionId:string):Promise<NeonView>{
  const [enabled,planner,card]=await Promise.all([this.enabled(sessionId),this.planner(),this.card(sessionId)]);
  return {enabled,ready:planner.connectionId!==null,reason:planner.reason,connection:planner.label,model:neonModelId,card:card?NeonPlanCard.parse(card):null};
 }
 /** Ready plans only; the dashboard still uses run/discard and their revision checks. */
 async pendingPlans(){
  return Object.entries(await this.load()).flatMap(([sessionId,entry])=>entry.card?.state==='ready'?[{sessionId,card:NeonPlanCard.parse(entry.card)}]:[]);
 }
 private permit(requester:NativeRequester){if(!this.host.allowed(requester))throw new AppError('forbidden',neonManagersOnly,403);}

 async setEnabled(sessionId:string,input:unknown,requester:NativeRequester):Promise<NeonView>{
  this.permit(requester);
  const {enabled}=NeonSwitch.parse(input);
  await this.change(sessionId,entry=>{if(enabled)entry.on=true;else delete entry.on;});
  await this.host.audit('native_agent.neon_switch',{sessionId,enabled,by:requester.kind});
  return this.view(sessionId);
 }

 // ---- asking Neon ----
 private async assertOpen(){if(this.host.closed())throw new AppError('native_agent_blocked','Control가 종료되는 중입니다.',409);}
 /** One request to the model: its text, or why there is none. */
 private async request(planner:Extract<NeonPlanner,{reason:null}>,prompt:string,signal:AbortSignal,timeoutMs:number,owner:{sessionId:string;runId:string|null;pending:unknown[]}):Promise<Reply>{
  const startedAt=Date.now();
  // Without a system prompt the CLI adapter passes the text as it is (buildAgyPrompt).
  const body={context:{messages:[{role:'user',content:prompt,timestamp:startedAt}],tools:[]},options:{}} as unknown as ModelStreamRequest;
  const note=async(message:unknown)=>{
   const record=await this.host.usage(owner.sessionId,owner.runId,{connectionId:planner.connectionId,label:planner.label,startedAt,message}).catch(error=>{this.host.onError(error);return null;});
   if(record)owner.pending.push(record);
   const usage=(message as {usage?:{totalTokens?:number;input?:number;output?:number}}|null)?.usage;
   return usage?.totalTokens||(usage?.input??0)+(usage?.output??0)||null;
  };
  try{
   for await(const event of this.host.models.streamNeonPlan!(planner.connectionId,body,{signal,assertCurrent:()=>this.assertOpen()},timeoutMs)){
    if(event.type==='error'){
     const tokens=await note(event.error),failed=(event.error??{}) as {providerMessage?:string;errorMessage?:string};
     return {reason:clip(failed.providerMessage??failed.errorMessage??'Antigravity CLI가 답하지 못했습니다.',400),tokens};
    }
    if(event.type==='done'){
     const tokens=await note(event.message),reply=HostAssistant.safeParse(event.message);
     const text=reply.success?reply.data.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('').trim():'';
     const meta=reply.success?replyAttribution({provider:reply.data.provider,model:neonModelId,name:neonModelId,connectionId:planner.connectionId,connectionLabel:planner.label},reply.data,Date.now()-startedAt):undefined;
     return text?{text,tokens,reply:meta}:{reason:'Neon이 빈 답을 돌려주었습니다.',tokens};
    }
   }
   return {reason:'Neon의 답이 끝나기 전에 연결이 끊겼습니다.',tokens:null};
  }catch(error){return {reason:error instanceof AppError?error.message:'Antigravity CLI를 실행하지 못했습니다.',tokens:null};}
 }
 /**
  * A plan for `goal`. The goal and the background are masked and cut here, so no caller can send more. One repair attempt when the
  * reply is not a valid plan, then its text as a draft. Nothing else is tried: not another model, account or API.
  */
 async ask(input:{sessionId:string;runId:string|null;goal:string;context:string;signal:AbortSignal},pending:unknown[]=[]):Promise<NeonAnswer>{
  const failed=(reason:string,tokens:number|null=null):NeonAnswer=>({kind:'failed',reason:input.signal.aborted?'취소했습니다.':reason,cancelled:input.signal.aborted,tokens});
  if(input.signal.aborted)return failed('');
  const planner=await this.planner();
  if(planner.connectionId===null)return failed(planner.reason);
  if(!this.host.models.streamNeonPlan)return failed(noConnection);
  if(this.asking>=limits.atOnce)return failed('Neon에게 묻는 계획이 이미 '+limits.atOnce+'개입니다. 끝난 뒤 다시 요청하세요.');
  this.asking++;
  try{
   const known=this.host.knownSecrets(),owner={sessionId:input.sessionId,runId:input.runId,pending};
   // Masked before it is cut, so no secret is left half visible at the cut.
   const prompt=neonPrompt(clip(neonMask(input.goal,known).trim(),limits.goalChars),clip(neonMask(input.context,known).trim(),limits.contextChars));
   const first=await this.request(planner,prompt,input.signal,limits.attemptTimeoutMs,owner);
   if(input.signal.aborted)return failed('',first.tokens);
   if('reason' in first)return failed(first.reason,first.tokens);
   const read=readNeonPlan(first.text);
   if(read.ok)return {kind:'plan',plan:read.plan,tokens:first.tokens,reply:first.reply};
   const second=await this.request(planner,neonRepairPrompt(prompt,neonMask(first.text,known),read.problem),input.signal,limits.repairTimeoutMs,owner);
   const tokens=first.tokens===null||second.tokens===null?null:first.tokens+second.tokens;
   if(input.signal.aborted)return failed('',tokens);
   if('reason' in second)return {kind:'draft',text:clip(neonVisible(first.text),limits.draftChars),reason:'정해진 형식의 계획이 아니어서 한 번 고쳐 달라고 했지만 실패했습니다: '+second.reason,tokens,reply:first.reply};
   const again=readNeonPlan(second.text);
   if(again.ok)return {kind:'plan',plan:again.plan,tokens,reply:second.reply};
   return {kind:'draft',text:clip(neonVisible(second.text),limits.draftChars),reason:'정해진 형식의 계획이 아닙니다. 한 번 고쳐 달라고 했지만 여전히 맞지 않습니다.',tokens,reply:second.reply};
  }finally{this.asking--;}
 }

 // ---- the card ----
 /** The background of `/neon`: the starts of the requester's own newest messages, oldest first. */
 private async background(sessionId:string):Promise<string>{
  const out:string[]=[],known=this.host.knownSecrets();let size=0;
  for(const message of await this.host.recentMessages(sessionId,limits.contextMessages*3).catch(()=>[] as string[])){
   // Masked whole first: a secret must not survive as the half before a cut.
   const text=neonContextLine(message.length>limits.skipMessageChars?message:neonMask(message,known));
   if(!text)continue;
   if(out.length>=limits.contextMessages||size+text.length+3>limits.contextChars)break;
   size+=text.length+3;out.unshift('- '+text);
  }
  return out.join('\n');
 }
 /** Asks for a plan and returns at once; the card shows how it goes and `done` resolves when the answer is on it. */
 async start(sessionId:string,input:unknown,requester:NativeRequester):Promise<{id:string;done:Promise<void>}>{
  this.permit(requester);await this.assertOpen();
  const {goal}=NeonPlanRequest.parse(input),id=randomUUID(),controller=new AbortController(),startedAt=Date.now();
  if(this.working.has(sessionId))throw new AppError('conflict','이 대화의 계획을 이미 만드는 중입니다. 기다리거나 취소하세요 (`/neon cancel`).',409);
  const {promise:done,resolve:finish}=Promise.withResolvers<void>();
  this.working.set(sessionId,{id,controller,done});
  const end=()=>{this.working.delete(sessionId);finish();};
  const shown=neonMask(goal,this.host.knownSecrets()),pending:unknown[]=[];
  try{
   await this.change(sessionId,entry=>{
    pending.push(...entry.card?.pendingUsage??[]);
    entry.card={id,revision:0,state:'planning',goal:shown,plan:null,draft:null,reason:null,fallback:false,startedAt:new Date(startedAt).toISOString(),durationMs:null,tokens:null};
   });
   await this.host.audit('native_agent.neon_plan',{sessionId,planId:id,by:requester.kind});
  }catch(error){end();throw error;}
  const work=async()=>{
   const answer=await this.ask({sessionId,runId:null,goal,context:await this.background(sessionId),signal:controller.signal},pending);
   const kept=pending.length&&!await this.host.pendingUsage(sessionId,pending)?{pendingUsage:pending.slice(-10)}:{};
   const mine=await this.change(sessionId,entry=>{
    // Discarded, or replaced by a newer request, while it was made.
    if(entry.card?.id!==id)return false;
    if(answer.kind==='failed'&&answer.cancelled){delete entry.card;return false;}
    const result=answer.kind==='plan'?{state:'ready' as const,plan:answer.plan}:answer.kind==='draft'?{state:'draft' as const,draft:answer.text,reason:answer.reason}:{state:'failed' as const,reason:answer.reason};
    entry.card={...entry.card,...kept,...result,durationMs:Date.now()-startedAt,tokens:answer.tokens,reply:answer.reply};
    return true;
   });
   if(mine&&answer.kind==='plan')await this.host.decision?.({sessionId,planId:id,revision:0,runId:null,requester:null,goal:shown,
    steps:answer.plan.nodes.map(node=>node.title),model:answer.reply?.model??neonModelId,answer:'계획 제안'}).catch(error=>this.host.onError(error));
   if(mine&&answer.kind==='failed')await this.fallback(sessionId,id,shown,requester);
  };
  void work().catch(async error=>{
   this.host.onError(error);
   await this.change(sessionId,entry=>{if(entry.card?.id===id)entry.card={...entry.card,state:'failed',reason:'계획을 저장하지 못했습니다. 다시 요청하세요.'};}).catch(()=>undefined);
  }).finally(end);
  return {id,done};
 }
 /** Neon gave nothing: the conversation's own model is asked to plan, and only to plan. The card says why; the message does not, for a reason may quote what the CLI printed. */
 private async fallback(sessionId:string,id:string,goal:string,requester:NativeRequester){
  const message='[AgentOS] Neon 오케스트레이터에게 계획을 받지 못했습니다 (이유는 요청자에게 이미 보여 주었습니다). 다른 계정·모델·유료 API로 바꾸지 않았습니다. 대신 다음 목표의 계획을 직접 세워 보여 주세요. 아직 실행하지 말고, 요청자가 확인하면 진행하세요.\n\n목표: '+goal;
  try{
   await this.host.askToPlan(sessionId,message,fallbackKey+id,requester);
   await this.change(sessionId,entry=>{if(entry.card?.id===id)entry.card.fallback=true;});
  }catch(error){if(!(error instanceof AppError))this.host.onError(error);}
 }
 private shownCard(entry:Entry,planId:string,revision:number|null):StoredCard{
  const card=entry.card;
  if(!card||card.id!==planId)throw missing();
  if(revision!==null&&card.revision!==revision)throw new AppError('conflict','다른 화면에서 계획을 고쳤습니다. 바뀐 내용을 확인한 뒤 다시 누르세요.',409);
  return card;
 }
 async edit(sessionId:string,input:unknown,requester:NativeRequester):Promise<NeonView>{
  this.permit(requester);
  const parsed=NeonPlanEdit.safeParse(input);
  if(!parsed.success)throw new AppError('invalid_input','계획을 저장할 수 없습니다: '+parsed.error.issues.slice(0,3).map(issue=>(issue.path.join('.')||'plan')+' '+issue.message).join(', '),422);
  const {planId,revision,plan}=parsed.data;
  const goal=await this.change(sessionId,entry=>{
   const card=this.shownCard(entry,planId,revision);
   if(card.state!=='ready')throw missing();
   entry.card={...card,plan,revision:card.revision+1};return card.goal;
  });
  await this.host.decision?.({sessionId,planId,revision:revision+1,runId:null,requester,goal,steps:plan.nodes.map(node=>node.title),answer:'계획 수정'}).catch(error=>this.host.onError(error));
  return this.view(sessionId);
 }
 /** Removes the card; a plan still being made is stopped. */
 async discard(sessionId:string,input:unknown,requester:NativeRequester):Promise<NeonView>{
  this.permit(requester);
  const {planId}=NeonPlanAction.partial({revision:true}).parse(input);
  const card=await this.change(sessionId,entry=>{const found=this.shownCard(entry,planId,null);delete entry.card;return found;});
  const pending=card.pendingUsage??[];
  await this.host.decision?.({sessionId,planId,revision:card.revision,runId:null,requester,goal:card.goal,
   ...card.plan?{steps:card.plan.nodes.map(node=>node.title)}:{},answer:'버리기'}).catch(error=>this.host.onError(error));
  const working=this.working.get(sessionId);
  if(working?.id===planId){working.controller.abort();await working.done;}
  if(pending.length)await this.host.pendingUsage(sessionId,pending).catch(error=>this.host.onError(error));
  return this.view(sessionId);
 }
 /** The approval: the plan becomes an ordinary message to the conversation's own model. Once. */
 async run(sessionId:string,input:unknown,requester:NativeRequester):Promise<{accepted:NativeAccepted;view:NeonView}>{
  this.permit(requester);await this.assertOpen();
  const {planId,revision}=NeonPlanAction.parse(input);
  const cannot=await this.host.cannotRun(sessionId);
  if(cannot)throw new AppError('native_agent_blocked',cannot,409);
  // Taken off first, so two presses never send it twice; put back when it could not be sent.
  const {card,plan}=await this.change(sessionId,entry=>{
   const found=this.shownCard(entry,planId,revision);
   if(found.state!=='ready'||!found.plan)throw missing();
   delete entry.card;return {card:found,plan:found.plan};
  });
  let accepted:NativeAccepted;
  try{accepted=await this.host.enqueue(sessionId,neonRunMessage(sessionId,card.id,card.goal,plan),'neon-plan:'+card.id+':'+card.revision,requester);}
  catch(error){await this.change(sessionId,entry=>{entry.card??=card;});throw error;}
  await this.host.decision?.({sessionId,planId,revision,runId:accepted.runId,requester,goal:card.goal,steps:plan.nodes.map(node=>node.title),answer:'실행'}).catch(error=>this.host.onError(error));
  await this.host.audit('native_agent.neon_run',{sessionId,planId:card.id,revision:card.revision,steps:plan.nodes.length,runId:accepted.runId,by:requester.kind});
  if(card.pendingUsage?.length)await this.host.pendingUsage(sessionId,card.pendingUsage).catch(error=>this.host.onError(error));
  return {accepted,view:await this.view(sessionId)};
 }
 /** The plan waiting for an answer, for a channel's buttons. */
 async waiting(sessionId:string):Promise<{planId:string;revision:number}|null>{
  const card=await this.card(sessionId);
  return card?.state==='ready'?{planId:card.id,revision:card.revision}:null;
 }

 // ---- /neon ----
 /** The card as text (TUI, chat channels). */
 private describe(card:StoredCard|null):string{
  if(!card)return '받아 둔 계획이 없습니다.';
  const goal='목표: '+neonPlain(clip(card.goal,300));
  if(card.state==='planning')return '⏳ Neon이 계획을 만드는 중입니다. `/neon status`로 확인하고 `/neon cancel`로 멈춥니다.\n'+goal;
  if(card.state==='failed')return '⚠️ Neon 계획을 받지 못했습니다: '+(card.reason??'')+'\n다른 계정·모델·유료 API로 바꾸지 않았습니다.'+(card.fallback?' 대신 이 대화의 모델에게 계획을 맡겼습니다.':' 메시지를 보내면 이 대화의 모델이 직접 계획합니다.')+'\n'+goal;
  if(card.state==='draft')return '📝 Neon의 초안입니다. '+(card.reason??'')+' 실행할 수 없으니 참고만 하세요 (`/neon discard` 버리기).\n'+goal+'\n\n'+(card.draft??'').split('\n').map(neonPlain).join('\n');
  return '🗺 **Neon의 계획** (아직 아무것도 실행하지 않았습니다'+(card.revision?' · '+card.revision+'번 고침':'')+')\n'+goal+'\n\n'+neonPlanText(card.plan!,neonPlain)+'\n\n'+actionsText;
 }
 /** Answers `/neon …`; `waitMs` is how long it may wait for a plan before it says that one is being made. */
 async command(sessionId:string,args:string,requester:NativeRequester,waitMs:number):Promise<string>{
  if(!this.host.allowed(requester))return neonManagersOnly;
  const command=parseNeonCommand(args),card=await this.card(sessionId);
  if(command.kind==='status'){
   const view=await this.view(sessionId);
   return 'Neon 오케스트레이터: 이 대화에서 **'+(view.enabled?'켜짐':'꺼짐')+'**'+(view.enabled?' — 큰 작업이면 이 대화의 모델이 Neon에게 계획을 물을 수 있습니다.':' — `/neon on`으로 켜거나 `/neon <목표>`로 계획 하나만 받습니다.')
    +'\n'+(view.ready?'연결: '+neonPlain(view.connection??'')+' · `'+view.model+'`':'⚠️ '+view.reason)
    +'\n보내는 것: '+neonSends.join(' · ')+'. '+neonNeverSends+'\n\n'+this.describe(card);
  }
  if(command.kind==='on'||command.kind==='off'){
   const view=await this.setEnabled(sessionId,{enabled:command.kind==='on'},requester);
   if(!view.enabled)return '이 대화의 계획은 **현재 모델**이 세웁니다 (Neon 끔).';
   return '이 대화에서 **Neon 오케스트레이터**를 켰습니다. 큰 작업이면 이 대화의 모델이 실행마다 최대 '+limits.callsPerRun+'번 Neon에게 계획을 물을 수 있습니다. 그때는 모델이 쓴 목표와 짧은 배경 설명(비밀값은 지움)을 Antigravity CLI의 Google 계정으로 보냅니다. 실행과 확인은 지금처럼 이 대화의 모델과 AgentOS가 합니다.'+(view.ready?'':'\n⚠️ 지금은 쓸 수 없습니다: '+view.reason);
  }
  if(command.kind==='plan'){
   if(command.goal.length>limits.goalChars)return '목표가 너무 깁니다. '+limits.goalChars.toLocaleString('en-US')+'자 이하로 줄여 주세요.';
   const {id,done}=await this.start(sessionId,{goal:command.goal},requester);
   let timer:NodeJS.Timeout|undefined;
   if(Number.isFinite(waitMs)){await Promise.race([done,new Promise<void>(resolve=>{timer=setTimeout(resolve,waitMs);})]);clearTimeout(timer);}else await done;
   const now=await this.card(sessionId);
   return now?.id===id?this.describe(now):'계획을 취소했습니다.';
  }
  if(command.kind==='cancel'){
   if(card?.state!=='planning')return '만들고 있는 계획이 없습니다.';
   await this.discard(sessionId,{planId:card.id},requester);return '계획 만들기를 취소했습니다.';
  }
  if(!card)return '받아 둔 계획이 없습니다. `/neon <목표>`로 받으세요.';
  if(command.kind==='discard'){await this.discard(sessionId,{planId:card.id},requester);return '계획을 버렸습니다.';}
  if(card.state!=='ready'||!card.plan)return this.describe(card);
  const action={planId:card.id,revision:card.revision};
  // What is left is `run` or `edit`.
  if(command.kind!=='edit'){
   const {accepted}=await this.run(sessionId,action,requester);
   return neonSentText(accepted);
  }
  const target=neonPlanOrder(card.plan)[command.step-1];
  if(!target)return command.step+'번 단계가 없습니다. 1–'+card.plan.nodes.length+' 중에서 고르세요.';
  await this.edit(sessionId,{...action,plan:{...card.plan,nodes:card.plan.nodes.map(node=>node.id===target.id?{...node,task:command.task}:node)}},requester);
  return this.describe(await this.card(sessionId));
 }

 // ---- neon_plan ----
 /**
  * The main agent's tool for one run, or null: only while the conversation's switch is on (the owner's consent) and the run works for the
  * owner or a manager. Both are read again at every call.
  */
 async tool(run:Pick<NativeRunContext,'runId'|'sessionId'|'role'|'runRole'>):Promise<AgentTool|null>{
  const trusted=()=>{const role=run.runRole?.();return role==='owner'||role==='manager';};
  if(run.role!=='main'||!trusted()||!await this.enabled(run.sessionId))return null;
  let calls=0;
  return neonPlanTool(async(input,signal)=>{
   if(!trusted()||!await this.enabled(run.sessionId))throw new AppError('forbidden','Neon planning is switched off for this conversation (or the run no longer works for the owner or a manager alone). Plan it yourself.',403);
   if(++calls>limits.callsPerRun)throw new AppError('capacity_exceeded','neon_plan can be called '+limits.callsPerRun+' times in one run. Go on with the plan you have.',409);
   const answer=await this.ask({sessionId:run.sessionId,runId:run.runId,goal:input.goal,context:input.context??'',signal});
   signal.throwIfAborted();
   await this.host.audit('native_agent.neon_tool',{sessionId:run.sessionId,runId:run.runId,result:answer.kind});
   if(answer.kind==='failed')return {text:'No plan from Neon: '+answer.reason+' Nothing else was tried (no other model, account or API). Tell the requester in one sentence and plan it yourself.',failed:true};
   if(answer.kind==='draft')return {text:'Neon answered, but not with a valid plan. Its text, as a draft only:\n'+answer.text,reply:answer.reply};
   return {text:JSON.stringify(answer.plan),reply:answer.reply};
  });
 }
 /** Stops the plans being made (Control closes). */
 async close():Promise<void>{
  const all=[...this.working.values()];
  for(const item of all)item.controller.abort();
  await Promise.all(all.map(item=>item.done));
 }
}
export const neonSentText=(accepted:Pick<NativeAccepted,'state'|'position'>)=>'▶️ 승인한 계획을 이 대화의 모델에게 보냈습니다'+(accepted.state==='queued'&&accepted.position>0?' (지금 작업이 끝나면 시작합니다)':'')+'. 권한 모드와 확인 카드는 평소와 같습니다.';
