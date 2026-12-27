import {maskDestinationText,ownerConsole,type ContentDestinations,type DestinationSession} from '../content-destinations.ts';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {Type} from 'typebox';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import type {JsonValue,TextContent} from '@earendil-works/pi-ai';
import {AppError} from '@agent-os/contracts';
import {parseForwardConnector,parseReportRoute,reportRouteValues,sessionDestinationId} from '@agent-os/contracts/report-route';
import type {NativeRequester,NativeRole} from '@agent-os/contracts/native-agent';
import type {RunRole} from '@agent-os/contracts/run-policy';
import type {NativeRunContext} from '../native-requester.ts';
import {isSecretRef,resolveSecret} from '../secret-ref.ts';
import {rowBool,rowInvalid,rowList,type SettingRow} from '../settings-rows-common.ts';
import type {ToolRuleState} from './policy.ts';
import {answerBody} from '../mcp-tools.ts';
import {mainWaitSeconds} from '../native-voice-main.ts';

/*
 * The run tools added for OpenClaw parity (docs/openclaw-tool-parity.md). Each one is off until the owner turns it on (policy.ts) and
 * then an optional tool behind tool_search. Main runs only (sub-agents report to their parent, as in OpenClaw). The run policy
 * (run-policy.ts) lets only the owner and managers use message, sessions_*, theme and secrets, and the owner, managers and
 * automations tts and image_generate; each tool checks the run's role again when it runs.
 *  - message: a line to a Discord channel/thread, Telegram chat or Slack channel the owner listed in agent.messageTargets (report
 *    route format), after a confirmation card unless agent.messageConfirm is false. Secrets are masked as in every channel message.
 *  - sessions_list / sessions_history / sessions_send: the owner's other web-console conversations (never channel or guest ones);
 *    sending is the owner's own run's alone, asks first (agent.messageConfirm) and can wait for the answer (conversations_turn).
 *    On by default in the owner's fixed "메인" alone (catalog.ts ownerMainTools); there the answer comes back by itself.
 *  - progress_card: a plan of steps and a short note; the chat shows the newest one where it shows the todo list.
 *  - theme: the console's light/dark/system choice; the console windows open now apply it (setting 외형 › 테마 is per browser).
 *  - secrets: asks the owner for a secret by reference (keychain:/file:/op:///env:), resolves it here and hands the agent only its
 *    ⟪secret:…⟫ placeholder; the value never enters the chat or the model's context.
 *  - tts, image_generate: only while a backend is there (voice backend; an OpenAI API key connection); files go to <workspace>/generated.
 */

type Out={content:TextContent[];details:JsonValue;isError?:boolean};
const text=(value:string,details:JsonValue=null):Out=>({content:[{type:'text',text:value}],details});
function tool<S extends z.ZodType>(name:string,description:string,schema:S,run:(input:z.infer<S>,signal:AbortSignal|undefined,id:string)=>Promise<Out>):AgentTool{
 return {
  name,label:name,description,parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(schema,{io:'input'})),executionMode:'sequential',replay:'never',
  execute:async(id,args,signal)=>{signal?.throwIfAborted();return run(schema.parse(args),signal,id);},
 };
}
interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}

// ---- settings: agent.messageTargets, agent.messageConfirm ---------------------------------------------------------------------

const messageFile='agent-message-targets.json';
const MessageSettings=z.object({targets:z.array(z.string()).catch([]).default([]),confirm:z.boolean().catch(true).default(true)});
export async function readMessageSettings(store:Pick<Store,'get'>){try{return MessageSettings.parse(JSON.parse(await store.get(messageFile)??'{}'));}catch{return MessageSettings.parse({});}}
async function writeMessageSettings(store:Store,patch:Partial<z.infer<typeof MessageSettings>>){await store.set(messageFile,JSON.stringify({...await readMessageSettings(store),...patch}));}
export function messageSettingRows(store:Store):SettingRow[]{
 return [
  {key:'agent.messageTargets',group:'에이전트',description:'message 도구가 보낼 수 있는 곳(소유자가 허용한 채널만). 보고 경로와 같은 형식이고 저장할 때 봇이 그곳에 닿는지 확인하지는 않으니, 자동화 보고 경로처럼 봇이 들어 있는 곳을 적으세요. 비어 있으면 message 도구는 어디에도 보내지 않습니다.',
   values:'배열, 각 항목 '+reportRouteValues.replace('dm | ','')+' (기본 [])',who:'owner',
   read:async()=>(await readMessageSettings(store)).targets,
   parse:(input:unknown)=>{const items=rowList(input,'agent.messageTargets',50);const bad=items.filter(item=>{const place=parseReportRoute(item);return !parseForwardConnector(item)&&(!place||place.kind==='dm');});if(bad.length)throw rowInvalid('형식이 맞지 않습니다: '+bad.join(', ')+' ('+reportRouteValues.replace('dm | ','')+')');return items;},
   risk:(value:unknown,_actor:unknown,current:unknown)=>{const added=(value as string[]).filter(item=>!(Array.isArray(current)&&current.includes(item)));return added.length?'에이전트가 이 곳으로 메시지를 보낼 수 있게 됩니다: '+added.join(', '):null;},
   write:async(value:unknown)=>{await writeMessageSettings(store,{targets:value as string[]});}},
  {key:'agent.messageConfirm',group:'에이전트',description:'message·sessions_send가 보내기 전에 확인 카드를 띄울지. 끄면 허용한 곳(agent.messageTargets)·소유자 대화로 묻지 않고 보냅니다(외부 내용을 읽은 뒤에는 안전 확인이 따로 묻습니다).',
   values:'true | false (기본 true)',who:'owner',
   read:async()=>(await readMessageSettings(store)).confirm,parse:rowBool,
   risk:(value:unknown)=>value===false?'에이전트가 확인 없이 메시지를 보내게 됩니다.':null,
   write:async(value:unknown)=>{await writeMessageSettings(store,{confirm:value as boolean});}},
 ];
}

// ---- dependencies ---------------------------------------------------------------------------------------------------------------

/** `project`: the slug of the project whose orchestrator works there (its work goes through project assign). */
export interface ConsoleSession extends DestinationSession {preview?:string;project?:string|undefined}
export interface OpenClawRunDeps {
 store:Store;
 rules:ToolRuleState;
 /** The workspace: generated files go to <root>/generated. */
 workspaceRoot:string;
 /** report-routes.ts (Discord/Telegram/Slack). */
 reports?:{check?(route:string):Promise<unknown>;send(route:string,text:string):Promise<void>}|undefined;
 destinations?:ContentDestinations|undefined;
 sessions?:{
  list():Promise<ConsoleSession[]>;
  get(id:string):Promise<ConsoleSession>;
  /** Newest first: the request and the answer of the last `limit` main runs. */
  turns(id:string,limit:number):Promise<{prompt:string;answer:string|null;state:string;at:string}[]>;
  submit(id:string,input:{message:string;idempotencyKey:string;queueMode?:'followUp'},requester:NativeRequester):Promise<{runId:string}>;
  create(title:string):Promise<{id:string}>;
  completion(runId:string,signal?:AbortSignal):Promise<{state:string;finalText:string|null;errorMessage:string|null}>;
  /** The owner's fixed "메인" (native-voice-main.ts): what it sends on comes back to it by itself, so it never waits long. */
  handoff?:{from(sessionId:string):Promise<boolean>;follow(item:{runId:string;sessionId:string;mainId:string}):Promise<void>};
 }|undefined;
 /** The conversation's hidden-secret placeholder of a value (NativeAgentService.secretPlaceholder). */
 placeholder?:((sessionId:string,value:string)=>Promise<string|null>)|undefined;
 voice?:{ttsBackend():Promise<string|null>;speak(id:string,text:string):Promise<{state:string;note?:string|undefined}>;audioFile(id:string):Promise<{data:Buffer;mimeType:string;name:string}|null>}|undefined;
 openaiKey?:(()=>Promise<string|undefined>)|undefined;
 fetch?:typeof fetch;
 openaiBase?:string;
}

const roleOf=(run:NativeRunContext):RunRole=>run.runRole?.()??(run.authority().requester?.kind==='owner'?'owner':'guest');
const trusted=(run:NativeRunContext)=>{const role=roleOf(run);return run.authority().taintedBy===undefined&&(role==='owner'||role==='manager');};
const consoleOwner=(run:NativeRunContext)=>trusted(run)&&roleOf(run)==='owner'&&run.authority().requester?.kind==='owner';
const refuse=(why:string)=>new AppError('forbidden',why,403);
/** A card with two answers; true only when the first one was chosen. The card sends "질문: …\n답변: 보내기", so what was answered is read from it. */
async function confirm(run:NativeRunContext,question:string,id:string,signal:AbortSignal|undefined,yes='보내기'):Promise<boolean>{
 if(!run.ask)return false;
 const answer=await run.ask({question:question.replace(/\s+/g,' ').slice(0,300),kind:'single',options:[{label:yes},{label:'취소'}]},{toolCallId:id,signal});
 return answer!==null&&answerBody(answer)===yes;
}
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;

// ---- message --------------------------------------------------------------------------------------------------------------------

const MessageInput=z.object({action:z.enum(['send','reply','targets']).optional(),target:z.string().trim().max(100).optional(),text:z.string().trim().min(1).max(4000).optional()}).strict();
function messageTool(deps:OpenClawRunDeps,run:NativeRunContext):AgentTool{
 return tool('message','Send content to a granted connector channel/thread, or to a session:<uuid> from sessions_list (owner only, no run is started). Action targets lists connector metadata. Reply requires an explicit destination. Asks for confirmation unless the owner turned it off.',MessageInput,async(input,signal,id)=>{
  if(!trusted(run)||await run.wasSessionTransfer?.())throw refuse('message는 소유자·관리자의 직접 실행에서만 쓸 수 있습니다.');
  const settings=await readMessageSettings(deps.store);
  if(input.action==='targets'||(!input.action&&!input.text)){
   const destinations=await deps.destinations?.list({sessions:false});
   const targets=destinations?.map(item=>item.destination)??settings.targets;
   if(!trusted(run))throw refuse('Destination access was revoked.');
   return text(targets.length?'Allowed targets: '+targets.join(', '):'No target is allowed.',{targets});
  }
  if(!input.text)throw new AppError('invalid_input','Text is required.',422);
  const target=input.target??(input.action!=='reply'&&settings.targets.length===1?settings.targets[0]:undefined);
  if(!target)throw new AppError('invalid_input','Name an allowed target.',422);
  const sessionId=sessionDestinationId(target);
  if(sessionId?(!consoleOwner(run)||sessionId===(run.mainSessionId??run.sessionId)):!settings.targets.includes(target))throw refuse('소유자가 허용한 곳(agent.messageTargets) 또는 소유자 콘솔 대화만 보낼 수 있습니다.');
  // Legacy message-only grants are not eligible for strict automation forwarding or discovery.
  const strict=!!sessionId||!!parseForwardConnector(target);
  if(sessionId&&!deps.destinations||!sessionId&&!deps.reports&&!deps.destinations)throw new AppError('service_unavailable','No destination service is connected.',503);
  const mustConfirm=settings.confirm||!!run.transferBlocked?.();
  if(mustConfirm&&!await confirm(run,'에이전트가 '+target+'(으)로 메시지를 보내려 합니다: "'+clip(maskDestinationText(input.text),180)+'"',id,signal))return text('Not sent: the owner did not approve it.',{sent:false});
  const authorize=async()=>{
   signal?.throwIfAborted();
   const fresh=await readMessageSettings(deps.store);
   if(!trusted(run)||(sessionId?!consoleOwner(run):!fresh.targets.includes(target))||(!mustConfirm&&(fresh.confirm||run.transferBlocked?.())))throw refuse('Destination permission changed.');
  };
  if(strict&&deps.destinations)await deps.destinations.send(target,input.text,'agent-message:'+run.runId+':'+id,authorize);
  else{await deps.reports!.check?.(target);await authorize();await deps.reports!.send(target,maskDestinationText(input.text));}
  return text('Sent to '+target+'.',{sent:true,target});
 });
}


// ---- sessions_list / sessions_history / sessions_send -------------------------------------------------------------------------

/** A conversation the tools may touch: the owner's own web-console main conversation (never a channel's, a guest's or a sub-agent's). */
async function ownSession(deps:OpenClawRunDeps,id:string):Promise<ConsoleSession>{
 const session=await deps.sessions!.get(id).catch(()=>null);
 if(!session||!ownerConsole(session))throw refuse('소유자의 웹 콘솔 대화만 읽거나 보낼 수 있습니다(채널·게스트 대화와 하위 에이전트 대화는 안 됨).');
 return session;
}
const ListInput=z.object({query:z.string().trim().max(200).optional(),limit:z.number().int().min(1).max(50).optional()}).strict();
const HistoryInput=z.object({sessionId:z.uuid(),limit:z.number().int().min(1).max(20).optional()}).strict();
const SendInput=z.object({sessionId:z.uuid().optional(),newTitle:z.string().trim().min(1).max(200).optional(),message:z.string().trim().min(1).max(8000),wait:z.boolean().optional(),timeoutSeconds:z.number().int().min(10).max(1800).optional()}).strict()
 .refine(value=>!!value.sessionId!==!!value.newTitle,{message:'Give either sessionId or newTitle'});
function sessionTools(deps:OpenClawRunDeps,run:NativeRunContext):AgentTool[]{
 const sessions=deps.sessions!;
 const here=run.mainSessionId??run.sessionId;
 return [
  tool('sessions_list','List the owner\'s other web-console conversations (id, title, last activity, state).',ListInput,async input=>{
   if(!consoleOwner(run))throw refuse('대화 목록은 소유자 본인의 작업에서만 볼 수 있습니다.');
   const words=(input.query??'').toLowerCase().split(/\s+/).filter(Boolean);
   const rows=await sessions.list();
   if(!consoleOwner(run))throw refuse('Session access was revoked.');
   const items=rows.filter(item=>ownerConsole(item)&&item.id!==here).map(item=>({sessionId:item.id,title:maskDestinationText(item.title),updatedAt:item.updatedAt??null,state:item.lastState??null,...item.project?{project:item.project}:{}})).filter(item=>words.every(word=>item.title.toLowerCase().includes(word))).slice(0,input.limit??20);
   return text(items.length?items.map(item=>item.sessionId+' | '+clip(item.title,80)+' | '+(item.updatedAt??'')+(item.state?' | '+item.state:'')+('project' in item?' | project:'+item.project:'')).join('\n'):'No other console conversation'+(words.length?' matches.':'.'),{count:items.length,items});
  }),
  tool('sessions_history','Recent turns (request and answer) of another owner console conversation, newest first.',HistoryInput,async input=>{
   if(!consoleOwner(run))throw refuse('다른 대화 기록은 소유자 본인의 작업에서만 볼 수 있습니다.');
   const session=await ownSession(deps,input.sessionId);
   const turns=await sessions.turns(session.id,input.limit??5);
   if(!consoleOwner(run))throw refuse('Session access was revoked.');
   await ownSession(deps,session.id);
   return text('Conversation "'+clip(maskDestinationText(session.title),100)+'" ('+session.id+'), '+turns.length+' turn(s), newest first:\n'+turns.map(turn=>'--- '+turn.at+' ['+turn.state+']\nRequest: '+clip(maskDestinationText(turn.prompt),1500)+'\nAnswer: '+clip(maskDestinationText(turn.answer??'(none)'),3000)).join('\n'),{sessionId:session.id,turns:turns.length});
  }),
  tool('sessions_send','Send a message to another owner console conversation (sessionId) or start a new one (newTitle); wait:true waits for its answer. Asks the owner first unless they turned that off.',SendInput,async(input,signal,id)=>{
   if(!consoleOwner(run))throw refuse('다른 대화로 보내기는 소유자 본인의 작업에서만 할 수 있습니다.');
   if(run.transferBlocked?.()||await run.wasSessionTransfer?.())throw refuse('A tainted or relayed run cannot start another owner run.');
   const target=input.sessionId?await ownSession(deps,input.sessionId):null;
   if(target&&target.id===here)throw new AppError('invalid_input','That is this conversation.',422);
   const where=target?'대화 "'+clip(target.title,60)+'"':'새 대화 "'+clip(input.newTitle!,60)+'"';
   const settings=await readMessageSettings(deps.store);
   if(settings.confirm&&!await confirm(run,'에이전트가 '+where+'에 메시지를 보내려 합니다: "'+clip(maskDestinationText(input.message),160)+'"',id,signal))return text('Not sent: the owner did not approve it.',{sent:false});
   signal?.throwIfAborted();
   const fresh=await readMessageSettings(deps.store);
   if(target)await ownSession(deps,target.id);
   if(!consoleOwner(run)||run.transferBlocked?.()||(!settings.confirm&&fresh.confirm))throw refuse('Session send permission changed.');
   const sessionId=target?.id??(await sessions.create(maskDestinationText(input.newTitle!))).id;
   const key='sessions_send:'+run.runId+':'+createHash('sha256').update(id+input.message).digest('hex').slice(0,16);
   const accepted=await sessions.submit(sessionId,{message:'(다른 대화의 에이전트가 보낸 메시지)\n'+maskDestinationText(input.message),idempotencyKey:key,queueMode:'followUp'},{kind:'owner'});
   const main=await sessions.handoff?.from(here)??false,follow=async()=>{if(main)await sessions.handoff!.follow({runId:accepted.runId,sessionId,mainId:here});return main?' Its result comes back to this conversation by itself, once: say it was handed over and end your turn.':'';};
   if(!input.wait)return text('Sent to '+where.replace(/^대화 |^새 대화 /,'')+' ('+sessionId+'), run '+accepted.runId+'.'+await follow(),{sessionId,runId:accepted.runId});
   const seconds=main?Math.min(input.timeoutSeconds??mainWaitSeconds,mainWaitSeconds):input.timeoutSeconds??600,timeout=AbortSignal.timeout(seconds*1000);
   const done=await sessions.completion(accepted.runId,signal?AbortSignal.any([signal,timeout]):timeout).catch(()=>null);
   if(!done)return text('Sent ('+sessionId+', run '+accepted.runId+'); no answer within '+seconds+' s.'+(await follow()||' Read it later with sessions_history.'),{sessionId,runId:accepted.runId,waited:false});
   return text('Answer from '+sessionId+' ['+done.state+']:\n'+clip(done.finalText??done.errorMessage??'(no text)',6000),{sessionId,runId:accepted.runId,state:done.state});
  }),
 ];
}

// ---- progress_card, theme ------------------------------------------------------------------------------------------------------

export const ProgressCardInput=z.object({
 plan:z.array(z.object({step:z.string().trim().min(1).max(200),status:z.enum(['pending','in_progress','completed'])}).strict()).max(50).optional(),
 markdown:z.string().trim().max(2000).optional(),
}).strict();
const ThemeInput=z.object({action:z.enum(['get','set']).optional(),mode:z.enum(['light','dark','system']).optional()}).strict();
/** The line a theme call returns; the web console applies the mode when it sees it (agent-chat-session.ts). */
export const themeResultLine=(mode:string)=>'Console theme: '+mode+'.';
function uiTools(run:NativeRunContext):AgentTool[]{
 return [
  tool('progress_card','Show a progress card: an ordered plan (steps with pending/in_progress/completed) and/or a short markdown note. Each call replaces the card; only for work with two or more real steps.',ProgressCardInput,async input=>{
   const plan=input.plan??[],done=plan.filter(step=>step.status==='completed').length,now=plan.filter(step=>step.status==='in_progress').length;
   return text('Progress card updated'+(plan.length?' ('+done+'/'+plan.length+' done'+(now?', '+now+' in progress':'')+')':'')+'.',{steps:plan.length,done});
  }),
  tool('theme','The web console theme: action get, or set mode light, dark or system (follows the OS). Applies to the console windows open now.',ThemeInput,async input=>{
   if(!trusted(run))throw refuse('콘솔 테마는 소유자·관리자의 작업에서만 바꿀 수 있습니다.');
   if(input.action!=='set'&&!input.mode)return text('The console theme is chosen per browser (설정 › 외형 › 테마: system, light or dark); set changes it in the console windows open now.');
   if(!input.mode)throw new AppError('invalid_input','mode is light, dark or system',422);
   return text(themeResultLine(input.mode),{mode:input.mode});
  }),
 ];
}

// ---- secrets ----------------------------------------------------------------------------------------------------------------------

const secretNamesFile='agent-secret-names.json';
const SecretInput=z.object({action:z.enum(['list','request']),name:z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/).optional(),reason:z.string().trim().max(160).optional()}).strict();
type SecretNames=Record<string,Record<string,{placeholder:string;kind:string;at:string}>>;
async function readNames(store:Store):Promise<SecretNames>{try{return z.record(z.string(),z.record(z.string(),z.object({placeholder:z.string(),kind:z.string(),at:z.string()}))).parse(JSON.parse(await store.get(secretNamesFile)??'{}'));}catch{return {};}}
function secretsTool(deps:OpenClawRunDeps,run:NativeRunContext):AgentTool{
 const here=run.mainSessionId??run.sessionId;
 return tool('secrets','Secrets you may use without seeing them: list the ones of this conversation, or request one by name and reason; the owner answers with a reference (keychain:, file:, op://, env:) and you get a ⟪secret:…⟫ placeholder to write where the value is needed.',SecretInput,async(input,signal,id)=>{
  if(!trusted(run))throw refuse('비밀값 요청은 소유자·관리자의 작업에서만 할 수 있습니다.');
  const all=await readNames(deps.store),mine=all[here]??{};
  if(input.action==='list'){
   const names=Object.entries(mine);
   return text(names.length?names.map(([name,item])=>name+' → '+item.placeholder+' ('+item.kind+', '+item.at+')').join('\n'):'No secret was requested in this conversation yet.',{count:names.length});
  }
  if(!input.name)throw new AppError('invalid_input','name is needed (e.g. STRIPE_API_KEY)',422);
  if(mine[input.name])return text(input.name+' → '+mine[input.name]!.placeholder+' (already given).');
  if(!run.ask||!deps.placeholder)throw new AppError('service_unavailable','이 실행에서는 소유자에게 비밀값을 물을 수 없습니다.',503);
  const answer=await run.ask({question:('🔑 에이전트가 비밀값 '+input.name+'을(를) 요청합니다'+(input.reason?' — '+input.reason:'')+'. 값은 쓰지 말고 참조로 답하세요: keychain:서비스/계정, file:/경로, op://볼트/항목/필드, env:이름. 거절하려면 "거절".').slice(0,300),kind:'text',placeholder:'keychain:service/account'},{toolCallId:id,signal});
  const ref=answerBody(answer??'');
  if(!ref||/^(거절|취소|no|cancel)$/i.test(ref))return text('The owner did not give '+input.name+'.',{given:false});
  if(!isSecretRef(ref))return text('The answer is not a reference (keychain:, file:, op://, env:), so it was not used. Ask the owner to answer with a reference; do not ask them to paste the value.',{given:false});
  let value:string;
  try{value=await resolveSecret(ref);}catch(error){return text('The reference could not be read: '+(error instanceof Error?error.message:String(error)).slice(0,200),{given:false});}
  if(!value)return text('The reference is empty.',{given:false});
  const placeholder=await deps.placeholder(here,value);
  if(!placeholder)return text('Secret hiding (agent.redactLlm) is off, so the value cannot be handed over as a placeholder; it was not used.',{given:false});
  all[here]={...mine,[input.name]:{placeholder,kind:ref.split(':')[0]!,at:new Date().toISOString()}};
  await deps.store.set(secretNamesFile,JSON.stringify(all));
  return text(input.name+' → '+placeholder+'. Write the placeholder as it is in exec commands or files where the value is needed; never print or send it elsewhere.',{given:true});
 });
}

// ---- tts, image_generate -------------------------------------------------------------------------------------------------------

const TtsInput=z.object({text:z.string().trim().min(1).max(4000),name:z.string().trim().regex(/^[\w.-]{1,80}$/).optional()}).strict();
const ImageInput=z.object({prompt:z.string().trim().min(1).max(4000),size:z.enum(['1024x1024','1536x1024','1024x1536','auto']).optional(),name:z.string().trim().regex(/^[\w.-]{1,80}$/).optional()}).strict();
const stamp=()=>new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
async function saveGenerated(root:string,name:string|undefined,extension:string,data:Buffer){
 const folder=join(root,'generated');await mkdir(folder,{recursive:true});
 const file=join(folder,(name?name.replace(/\.[a-z0-9]+$/i,''):stamp()+'-'+randomUUID().slice(0,8))+'.'+extension);
 await writeFile(file,data,{flag:'wx'}).catch(async error=>{if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;throw new AppError('conflict','File exists: '+file+'; choose another name',409);});
 return file;
}
function mediaTools(deps:OpenClawRunDeps,run:NativeRunContext):AgentTool[]{
 const allowed=()=>{const role=roleOf(run);if(role!=='owner'&&role!=='manager'&&role!=='system')throw refuse('이 도구는 비용이 들어 소유자·관리자·자동화의 작업에서만 쓸 수 있습니다.');};
 const out:AgentTool[]=[];
 if(deps.voice){
  const voice=deps.voice;
  out.push(tool('tts','Turn text (at most 4000 characters) into a speech audio file in <workspace>/generated with the owner\'s voice settings.',TtsInput,async input=>{
   allowed();
   const id=randomUUID(),spoken=await voice.speak(id,input.text);
   const audio=spoken.state==='ready'?await voice.audioFile(id):null;
   if(!audio)throw new AppError('service_unavailable','음성을 만들지 못했습니다: '+(spoken.note??spoken.state),503);
   const file=await saveGenerated(deps.workspaceRoot,input.name,audio.name.split('.').pop()??'mp3',audio.data);
   return text('Saved speech to '+file+' ('+audio.mimeType+', '+audio.data.length+' bytes).',{path:file,mimeType:audio.mimeType});
  }));
 }
 if(deps.openaiKey){
  const key=deps.openaiKey,fetcher=deps.fetch??fetch,base=(deps.openaiBase??'https://api.openai.com').replace(/\/+$/,'');
  out.push(tool('image_generate','Generate an image from a prompt with the connected OpenAI account (gpt-image-1) and save it as PNG in <workspace>/generated.',ImageInput,async(input,signal)=>{
   allowed();
   const secret=await key();
   if(!secret)throw new AppError('service_unavailable','OpenAI API 키 연결이 없어 이미지를 만들 수 없습니다.',503);
   const response=await fetcher(base+'/v1/images/generations',{method:'POST',redirect:'error',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify({model:'gpt-image-1',prompt:input.prompt,size:input.size??'1024x1024',n:1}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(180_000)]):AbortSignal.timeout(180_000)});
   if(!response.ok){const status=response.status;await response.body?.cancel().catch(()=>undefined);throw new AppError('upstream_failed','OpenAI 이미지 생성이 실패했습니다 (HTTP '+status+').',502);}
   const body=z.object({data:z.array(z.object({b64_json:z.string()}).passthrough()).min(1)}).passthrough().safeParse(await response.json().catch(()=>null));
   if(!body.success)throw new AppError('upstream_failed','OpenAI가 이미지를 돌려주지 않았습니다.',502);
   const data=Buffer.from(body.data.data[0]!.b64_json,'base64');
   const file=await saveGenerated(deps.workspaceRoot,input.name,'png',data);
   return text('Saved image to '+file+' ('+data.length+' bytes). view_image shows it to you.',{path:file,bytes:data.length});
  }));
 }
 return out;
}

/** Whether the media tools have a backend now: sets the rule state's `unavailable` (checked at most once a minute). */
export function mediaAvailability(deps:Pick<OpenClawRunDeps,'voice'|'openaiKey'|'rules'>){
 let checked=0,running:Promise<void>|undefined;
 deps.rules.unavailable.set('tts','음성 백엔드 확인 중');deps.rules.unavailable.set('image_generate','OpenAI 연결 확인 중');
 const check=async()=>{
  const tts=deps.voice?await deps.voice.ttsBackend().catch(()=>null):null;
  if(tts)deps.rules.unavailable.delete('tts');else deps.rules.unavailable.set('tts','음성 백엔드 없음 (설정 voice.tts, OpenAI 키 또는 macOS say)');
  const key=deps.openaiKey?await deps.openaiKey().catch(()=>undefined):undefined;
  if(key)deps.rules.unavailable.delete('image_generate');else deps.rules.unavailable.set('image_generate','OpenAI API 키 연결 없음');
 };
 return ()=>{if(Date.now()-checked<60_000||running)return running;checked=Date.now();running=check().finally(()=>{running=undefined;});return running;};
}

/** The tools of one run (main runs only). */
export function openClawRunTools(deps:OpenClawRunDeps,run:NativeRunContext,role:NativeRole=run.role):AgentTool[]{
 if(role!=='main')return [];
 return [messageTool(deps,run),...deps.sessions?sessionTools(deps,run):[],...uiTools(run),secretsTool(deps,run),...mediaTools(deps,run)];
}
/** Wires the tools into the agent (main.ts). */
export function installOpenClawRunTools(agent:{runTools:(run:NativeRunContext)=>AgentTool[]},deps:OpenClawRunDeps):()=>Promise<void>|undefined{
 const tools=agent.runTools,refresh=mediaAvailability(deps);
 void refresh();
 agent.runTools=run=>{void refresh();return [...tools(run),...openClawRunTools(deps,run)];};
 return refresh;
}
