import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {GoogleChatAppType,GoogleChatAudience,GoogleChatUserId,NativeGoogleChatSpace,NativeGoogleChatTestRequest,NativeGoogleChatUpdate,type NativeChatTest,type NativeGoogleChatStatus} from '@agent-os/contracts/native-chat-channels';
import type {PrivateStore} from './config.ts';
import type {NativeChannelGateway} from './native-channel.ts';
import {DeliveryMessageMissing} from './channel-delivery.ts';
import {ChatCore,ChatLane,ChatSightings,managerProblem,redactor,savedManagers,SerialQueue,settingsProblem,type ChatSendOptions,type ChatTarget,type ChatTransport,type PendingChatAsk} from './channel-common.ts';
import {oneLine} from './discord-live.ts';
import {GoogleLibraryChatAuth,googleChatCaller,parseGoogleChatKey,type ChatAppAuth,type GoogleChatKey} from './google-chat-auth.ts';
import {readGoogleChatMessage,type GoogleChatMessage} from './google-chat-event.ts';
import {GoogleChatInbox} from './google-chat-inbox.ts';
import {readInterimSettings} from './interim-messages.ts';

/*
 * Google Chat as a chat channel of the native agent (docs/google-chat.md; nothing to do with Google Meet, meet-*.ts). Google calls an
 * HTTPS endpoint for every message to the app; answers are posted afterwards with the Chat API as the app. Written against (2026-12):
 *
 * - events and repeats: https://developers.google.com/workspace/chat/receive-respond-interactions
 * - who is calling:     https://developers.google.com/workspace/chat/verify-requests-from-chat (google-chat-auth.ts)
 * - answers:            https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/create
 *
 * A message reaches the agent only when all of this holds, in this order:
 *   1. the connection is on and complete (endpoint URL, calling account, service account key)
 *   2. the bearer is Google's ID token for this endpoint from this app's calling account; otherwise 401, before the body is parsed
 *   3. it is a text message from a person (never an app: the bot's own messages and other bots are dropped)
 *   4. the sender is an allowed user AND the DM or space is an allowed place of that kind; otherwise it is only noted for the owner
 *   5. in a space, the app is mentioned
 *   6. it was not taken before (google-chat-inbox.ts, by message name, across restarts)
 * What the sender may then do is decided as for every channel, from the owner's lists by user id: names, e-mail addresses and roles in
 * the event give no rights, and there are no guests here.
 *
 * Answers go to the DM or thread the message came from, and only while that place is still allowed. Nothing else is posted: messages
 * written elsewhere (the web console, automations, report routes) are not mirrored into Google Chat.
 *
 * Conversations are stored like Slack's: external ref 'googlechat:<space>[:<thread>]'. First stage: text only. No cards or buttons, so
 * a tool confirmation is answered in the web console; no files, reactions, /retry, pairing codes or history.
 */

const configFile='native-google-chat.json',keyFile='native-google-chat-key',managersFile='native-google-chat-managers.json',seenFile='native-google-chat-seen.json';
const Config=z.object({enabled:z.boolean(),appType:GoogleChatAppType,projectNumber:z.string().nullable(),audience:GoogleChatAudience.nullable(),
 allowedUserIds:z.array(GoogleChatUserId).max(20),allowedSpaces:z.array(NativeGoogleChatSpace).max(50)});
type Config=z.infer<typeof Config>;
const defaults:Config={enabled:false,appType:'addon',projectNumber:null,audience:null,allowedUserIds:[],allowedSpaces:[]};
interface Connection {audience:string;caller:string;key:GoogleChatKey;controller:AbortController;redact:(text:string)=>string}
export interface GoogleChatAnswer {status:number;body:Record<string,unknown>}
const answer=(status:number):GoogleChatAnswer=>({status,body:{}});

export class GoogleChatError extends Error {constructor(readonly status:number,message:string){super(message);}}

/**
 * The agent's Markdown for Google Chat, which reads Markdown itself (markupSyntax). Changed outside code: "-# " small print loses its
 * marker and a lone "~" ("3~5개") is escaped, as pairs of them would strike the text through. Everywhere: a mention tag is broken, so
 * nothing the agent repeats can notify a person or everyone in the space.
 */
export function googleChatMarkdown(markdown:string):string{
 let code=false;
 const lines=markdown.split('\n').map(line=>{
  if(/^[ \t]{0,3}(`{3,}|~{3,})/.test(line)){code=!code;return line;}
  if(code)return line;
  // Odd parts are inline code and addresses, which stay as they are.
  return line.replace(/^-#\s+/,'').split(/(`[^`]*`|https?:\/\/[^\s)>\]]+)/).map((part,index)=>index%2?part:part.replace(/(?<![~\\])~(?!~)/g,'\\~')).join('');
 });
 return lines.join('\n').replace(/<(?=\/?(?:users\/|chat-))/gi,'<\u200b');
}

export class GoogleChatChannelService implements ChatTransport {
 readonly platform='googlechat' as const;
 /** A message holds 32,000 bytes; Korean takes three per character. */
 readonly limits={message:8_000,live:3_000};
 readonly core:ChatCore;
 readonly sightings:ChatSightings;
 readonly inbox:GoogleChatInbox;
 readonly appAuth:ChatAppAuth;
 #config:Config={...defaults};
 #managers:string[]=[];
 #keyText:string|undefined;
 #connection:Connection|undefined;
 #error:string|null=null;
 #loaded=false;
 #closed:boolean;
 #unresumed:(()=>void)|undefined;
 readonly #serial=new SerialQueue();
 readonly #lanes=new Map<string,ChatLane>();

 /** `apiBase`, `fetch`, `appAuth`: replaced in tests. `submitMs`: how long Google waits for its answer (it gives up after 30 s). */
 constructor(readonly store:PrivateStore,db:Database,readonly agent:NativeChannelGateway,readonly options:{appAuth?:ChatAppAuth;fetch?:typeof fetch;apiBase?:string;onError?:(error:unknown)=>void;gapMs?:number;liveTickMs?:number;submitMs?:number;/** Generation mode: stopped until start(). */startStopped?:boolean}={}){
  this.appAuth=options.appAuth??new GoogleLibraryChatAuth();
  this.inbox=new GoogleChatInbox(db);
  this.sightings=new ChatSightings(store,seenFile);
  this.core=new ChatCore(agent,this,{liveTickMs:options.liveTickMs,interim:async()=>(await readInterimSettings(store)).channels});
  this.#closed=options.startStopped===true;
 }

 // ---- settings ----
 status():NativeGoogleChatStatus{
  const {allowedUserIds,allowedSpaces,...config}=this.#config;
  return {...config,serviceAccountKeySet:!!this.#keyText,serviceAccountEmail:parseGoogleChatKey(this.#keyText??'')?.email??null,
   allowedUserIds:[...allowedUserIds],managerUserIds:[...this.#managers],allowedSpaces:allowedSpaces.map(item=>({...item})),
   state:this.#connection?'ready':this.#error?'error':'off',error:this.#error,sightings:this.sightings.list(allowedUserIds,allowedSpaces.map(item=>item.spaceId))};
 }
 isManager(userId:string){return this.#config.allowedUserIds.includes(userId)&&this.#managers.includes(userId);}
 update(input:unknown):Promise<NativeGoogleChatStatus>{
  return this.#serial.run(async()=>{
   const invalid=(message:string)=>new AppError('invalid_input',message,422);
   const parsed=NativeGoogleChatUpdate.safeParse(input);
   if(!parsed.success)throw invalid(settingsProblem('Google Chat',parsed.error));
   try{await this.#load();}catch{throw new AppError('native_agent_blocked','Google Chat 연결 설정을 읽지 못했습니다.',503);}
   const {serviceAccountKey,clearKey,managerUserIds,...rest}=parsed.data;
   const keyText=clearKey?undefined:serviceAccountKey||this.#keyText;
   if(serviceAccountKey&&!clearKey&&!parseGoogleChatKey(serviceAccountKey))throw invalid('서비스 계정 JSON 키 파일의 내용이 아닙니다.');
   const config:Config={...rest,allowedUserIds:[...new Set(rest.allowedUserIds)]},managers=[...new Set(managerUserIds)];
   const problem=managerProblem(config.allowedUserIds,managers)??(config.enabled?this.#missing(config,keyText):null);
   if(problem)throw invalid(problem);
   if(new Set(config.allowedSpaces.map(item=>item.spaceId)).size!==config.allowedSpaces.length)throw invalid('같은 대화 공간이 두 번 들어 있습니다.');
   const reconnect=!this.#connection||keyText!==this.#keyText||(['enabled','appType','projectNumber','audience'] as const).some(name=>config[name]!==this.#config[name]);
   try{
    if(keyText!==this.#keyText)await this.store.set(keyFile,keyText??'');
    await this.store.set(managersFile,JSON.stringify(managers));
    await this.store.set(configFile,JSON.stringify(config));
   }catch{this.#loaded=false;throw new AppError('native_agent_blocked','Google Chat 연결 설정을 저장하지 못했습니다.',503);}
   this.#config=config;this.#managers=managers;this.#keyText=keyText;
   // Lists alone take effect at once, without cutting answers on their way.
   if(reconnect)this.#connect();
   return this.status();
  });
 }
 /** Asks Google for a token with the key given (or the saved one). Posts nothing; whether events arrive shows only a real message. */
 async test(input:unknown):Promise<NativeChatTest>{
  const parsed=NativeGoogleChatTestRequest.safeParse(input??{});
  await this.#serial.idle();
  try{await this.#load();}catch{/* the saved key stays unknown */}
  const key=parsed.success?parseGoogleChatKey(parsed.data.serviceAccountKey||(this.#keyText??'')):null;
  if(!key)return {ok:false,detail:'서비스 계정 JSON 키가 없거나 올바르지 않습니다.'};
  const redact=redactor([key.privateKey]);
  try{await this.appAuth.accessToken(key);}
  catch(error){return {ok:false,detail:('Google에서 앱 토큰을 받지 못했습니다: '+redact(error instanceof Error?error.message:String(error))).slice(0,400)};}
  const missing=this.#missing(this.#config,this.#keyText);
  return {ok:true,detail:'앱 토큰을 받았습니다 ('+key.email+'). 메시지 수신은 Google Chat에서 앱에 메시지를 보내 확인하세요.'+(missing?'\n남은 설정: '+missing:'')};
 }
 /** What keeps the connection from working, or null. */
 #missing(config:Config,keyText:string|undefined):string|null{
  if(!config.audience)return 'HTTP 엔드포인트 URL이 필요합니다.';
  if(!googleChatCaller(config.appType,config.projectNumber))return 'Google Workspace 부가기능 앱은 Cloud 프로젝트 번호가 필요합니다.';
  if(!keyText)return '서비스 계정 JSON 키가 필요합니다.';
  return parseGoogleChatKey(keyText)?null:'저장된 서비스 계정 키를 읽을 수 없습니다. 다시 넣으세요.';
 }
 async #load(){
  if(this.#loaded)return;
  const [config,key]=await Promise.all([this.store.get(configFile),this.store.get(keyFile)]);
  this.#config=config?Config.parse(JSON.parse(config)):{...defaults};
  this.#keyText=key?.trim()||undefined;
  this.#managers=(await savedManagers(this.store,managersFile)).filter(id=>this.#config.allowedUserIds.includes(id));
  await this.sightings.load();
  this.#loaded=true;
 }
 #connect(){
  this.#connection?.controller.abort();
  this.#connection=undefined;this.#error=null;
  const config=this.#config;
  if(this.#closed||!config.enabled)return;
  const missing=this.#missing(config,this.#keyText),key=parseGoogleChatKey(this.#keyText??''),caller=googleChatCaller(config.appType,config.projectNumber);
  if(missing||!key||!caller||!config.audience){this.#error=missing??'설정이 완전하지 않습니다.';this.report(this.#error);return;}
  this.#connection={audience:config.audience,caller,key,controller:new AbortController(),redact:redactor([key.privateKey,this.#keyText])};
 }
 start():Promise<void>{
  this.#closed=false;
  // A run that goes on after an upgrade restart is followed again. onOutside is left alone on purpose: nothing is mirrored here.
  this.#unresumed??=this.agent.onResumed?.(item=>{
   const target=item.channel==='discord'?this.#targetOf(item.externalRef??''):null;
   if(target&&this.#connection)void this.core.follow(target,item.runId,item.notice??'🔄 AgentOS 업그레이드 후 멈췄던 작업을 이어서 진행합니다.').catch(()=>{if(!this.#closed)this.report('이어서 진행하는 작업을 Google Chat에 표시하지 못했습니다.');});
  });
  return this.#serial.run(async()=>{
   if(this.#closed||this.#connection)return;
   this.#loaded=false;
   try{await this.#load();}catch{this.#error='Google Chat 연결 설정을 읽지 못했습니다.';this.report(this.#error);return;}
   this.#connect();
  });
 }
 idle(timeoutMs=30_000){return this.core.idle(timeoutMs);}
 async close(){
  this.#closed=true;
  this.#unresumed?.();this.#unresumed=undefined;
  this.#connection?.controller.abort();this.#connection=undefined;
  await this.#serial.idle();
  await this.sightings.flush();
 }

 // ---- receiving ----
 /** One request to the events route; the answer is always empty, as the agent's words are posted later. */
 async receive(bearer:string|undefined,body:Buffer):Promise<GoogleChatAnswer>{
  const connection=this.#connection;
  // On but not running here (starting, or another Control generation leads): Google asks again.
  if(!connection)return answer(this.#config.enabled&&!this.#error?503:404);
  const idToken=/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(bearer??'')?.[1];
  if(!idToken||idToken.length>8_192||!await this.appAuth.verify(idToken,connection))return answer(401);
  if(this.#connection!==connection)return answer(503);
  let raw:unknown;
  try{raw=JSON.parse(body.toString('utf8'));}catch{return answer(400);}
  const message=readGoogleChatMessage(raw,this.#config.appType);
  if(!message||!this.#admitted(message))return answer(200);
  return this.#accept(connection,message);
 }
 /** The mention, then both lists. A refused person or place is noted by name only, for the owner's settings page; nobody is answered. */
 #admitted(message:GoogleChatMessage):boolean{
  const {userId,spaceId,dm}=message,place=dm?'DM '+spaceId:(message.spaceName??'스페이스')+' ('+spaceId+')';
  // Google sends a space's message only to the app it mentions (or whose link preview matches, and then no app need be mentioned).
  if(!dm&&!message.mentionedApps.length)return false;
  const note=(item:Parameters<ChatSightings['observe']>[0])=>{void this.sightings.observe(item).catch(()=>undefined);return false;};
  if(!this.#config.allowedUserIds.includes(userId))return note({userId,name:message.userName??userId,place,chatId:dm?null:spaceId});
  const rule=this.#config.allowedSpaces.find(item=>item.spaceId===spaceId);
  if(!rule)return note({userId:spaceId,name:dm?'DM · '+(message.userName??userId):message.spaceName??'스페이스 '+spaceId,place:(dm?'DM ':'스페이스 ')+spaceId+' (허용되지 않음)',chatId:spaceId});
  return rule.kind===(dm?'dm':'space');
 }
 /** Hands the message to the agent once. 200 only after the agent has it, so a crash or a failure before that makes Google repeat it. */
 async #accept(connection:Connection,message:GoogleChatMessage):Promise<GoogleChatAnswer>{
  const taken=await this.inbox.claim(message.name);
  if(taken.state!=='new')return answer(taken.state==='done'?200:503);
  const rule=this.#config.allowedSpaces.find(item=>item.spaceId===message.spaceId),chatName=rule?.name??message.spaceName;
  const target:ChatTarget={chatId:message.spaceId,threadId:message.threadId,ref:'googlechat:'+message.spaceId+(message.threadId?':'+message.threadId:''),dm:message.dm,...chatName&&!message.dm?{chatName}:{}};
  let settle!:(ok:boolean)=>void;
  const handed=new Promise<boolean>(resolve=>{settle=resolve;});
  const stored=handed.then(async ok=>{await(ok?this.inbox.done(message.name,taken.claim):this.inbox.release(message.name,taken.claim));return ok;});
  const admitted=this.core.admit(async()=>{
   try{
    await this.core.deliver({target,messageId:message.id,userId:message.userId,userName:message.userName??undefined,text:message.text,
     ...message.attachments?{skipped:['첨부 파일 '+message.attachments+'개는 받지 않았습니다. Google Chat 연결은 아직 글만 읽습니다.']}:{},submitted:()=>settle(true)});
    // Answered without a run (a command, an empty message).
    settle(!connection.controller.signal.aborted);
   }finally{settle(false);}
  });
  if(!admitted)settle(false);
  const waited=new AbortController();
  try{return answer(await Promise.race([stored,delay(this.options.submitMs??20_000,false,{signal:waited.signal,ref:false})])?200:503);}
  finally{waited.abort();}
 }

 // ---- sending (ChatTransport) ----
 #live(){if(!this.#connection)throw new Error('Google Chat에 연결되어 있지 않습니다.');return this.#connection;}
 signal(){return this.#connection?.controller.signal??AbortSignal.abort();}
 lane(chatId:string){
  const signal=this.signal();let lane=this.#lanes.get(chatId);
  // One write per second in a space.
  if(!lane||lane.signal!==signal){lane=new ChatLane(this.options.gapMs??1_100,signal);this.#lanes.set(chatId,lane);}
  return lane;
 }
 redact(text:string){return this.#connection?.redact(text)??text;}
 report(message:string){try{this.options.onError?.(new Error(this.redact(message)));}catch{/* an observer cannot break the channel */}}
 /** App authentication cannot add reactions: the conversation says in words what one would have shown. */
 react(){}
 async reacted(){return false;}
 async send(target:ChatTarget,markdown:string,options:ChatSendOptions={}):Promise<string>{
  const space='spaces/'+target.chatId,query=new URLSearchParams({requestId:randomUUID()});
  // Into the thread it came from or not at all: never a new thread in the space.
  if(target.threadId)query.set('messageReplyOption','REPLY_MESSAGE_OR_FAIL');
  if(options.silent)query.set('createMessageNotificationOptions.notificationType','NOTIFICATION_TYPE_SILENT');
  const sent=await this.#api(target,'POST',space+'/messages?'+query,{...this.#text(markdown),...target.threadId?{thread:{name:space+'/threads/'+target.threadId}}:{}},options.signal);
  const name=z.object({name:z.string()}).loose().parse(sent).name,prefix=space+'/messages/';
  if(!name.startsWith(prefix)||!/^[A-Za-z0-9_.-]{1,120}$/.test(name.slice(prefix.length)))throw new Error('Google Chat이 메시지 이름을 주지 않았습니다.');
  return name.slice(prefix.length);
 }
 async edit(target:ChatTarget,messageId:string,markdown:string,options:Pick<ChatSendOptions,'signal'>={}){
  try{await this.#api(target,'PATCH',this.#message(target,messageId)+'?updateMask=text',this.#text(markdown),options.signal);}
  catch(error){if(error instanceof GoogleChatError&&error.status===404)throw new DeliveryMessageMissing();throw error;}
 }
 async remove(target:ChatTarget,messageId:string){
  try{await this.#api(target,'DELETE',this.#message(target,messageId));}
  catch(error){if(!(error instanceof GoogleChatError&&error.status===404))throw error;}
 }
 postAsk(ask:PendingChatAsk){return this.send(ask.target,this.#askText(ask));}
 async publishAsk(ask:PendingChatAsk,signal:AbortSignal){await this.edit(ask.target,ask.messageId!,this.#askText(ask),{signal});}
 async updateAsk(ask:PendingChatAsk,change:{answer?:string;note?:string}){
  if(!ask.messageId)return;
  const notice=this.askNotice(ask.question);
  // Neither a web answer nor a closure note belongs in the space.
  if(notice){await this.edit(ask.target,ask.messageId,notice+'\n이 질문은 종료되었습니다.');return;}
  const end=change.answer?'✅ **답변:** '+change.answer:change.note??'';
  await this.edit(ask.target,ask.messageId,'❓ **'+oneLine(this.redact(ask.question.question))+'**'+(end?'\n'+this.redact(end):''));
 }
 /** Questions decided in the web console: private ones, and confirmations (a tool call, an automation). */
 askNotice(question:PendingChatAsk['question']){
  if(question.audience==='private'||question.call||question.automation||permissionCardChoices(question)!==null)
   return '🔐 확인이나 답이 필요한 질문이 있습니다. AgentOS 웹 콘솔의 이 대화에서 보고 결정하세요.';
 }
 /**
  * A question as text with numbered choices, answered by a message. A confirmation is only announced: a typed message never approves
  * one (native-chat-answer.ts), and what it would run is not shown to a whole space.
  */
 #askText(ask:PendingChatAsk):string{
  const notice=this.askNotice(ask.question);
  if(notice)return notice;
  const options=(ask.question.options??[]).map((option,index)=>(index+1)+'. '+oneLine(option.label)+(option.description?' — '+oneLine(option.description):''));
  return this.redact(['❓ **'+oneLine(ask.question.question)+'**',...options,options.length?'이 대화에 번호나 답을 적어 주세요.':'이 대화에 답을 적어 주세요.'].join('\n'));
 }
 #text(markdown:string){return {text:googleChatMarkdown(markdown),markupSyntax:'MARKUP_SYNTAX_MARKDOWN'};}
 #message(target:ChatTarget,messageId:string){return 'spaces/'+target.chatId+'/messages/'+messageId;}
 /** The conversation a session ref stands for, when its place is still allowed. */
 #targetOf(ref:string):ChatTarget|null{
  const match=/^googlechat:([A-Za-z0-9_-]{5,40})(?::([A-Za-z0-9_-]{1,80}))?$/.exec(ref.split('#')[0]!);
  const rule=match&&this.#config.allowedSpaces.find(item=>item.spaceId===match[1]);
  if(!match||!rule)return null;
  const dm=rule.kind==='dm';
  return {chatId:rule.spaceId,threadId:match[2],ref:match[0],dm,...rule.name&&!dm?{chatName:rule.name}:{}};
 }
 /** One Chat API call as the app. Repeats are safe: a new message carries a request id, an edit and a deletion say the same again. */
 async #api(target:ChatTarget,method:'POST'|'PATCH'|'DELETE',path:string,body?:object,signal?:AbortSignal):Promise<unknown>{
  // Space, thread and message names come from events: only Chat resource paths under the fixed host are requested.
  if(!/^spaces\/[A-Za-z0-9_-]+\/messages(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)?(?:\?[A-Za-z0-9_.=&%-]*)?$/.test(path))throw new Error('잘못된 Google Chat 경로입니다.');
  const connection=this.#live(),fetcher=this.options.fetch??fetch,stop=AbortSignal.any([connection.controller.signal,...signal?[signal]:[]]);
  for(let attempt=0;;attempt++){
   const bearer=await this.appAuth.accessToken(connection.key);
   stop.throwIfAborted();
   // Checked for each request: a place taken off the list gets nothing more, also not the rest of an answer.
   if(!this.#config.allowedSpaces.some(item=>item.spaceId===target.chatId&&item.kind===(target.dm?'dm':'space')))throw new Error('허용되지 않은 Google Chat 대화 공간입니다.');
   let response:Response;
   try{
    response=await fetcher((this.options.apiBase??'https://chat.googleapis.com')+'/v1/'+path,{method,redirect:'error',signal:AbortSignal.any([stop,AbortSignal.timeout(8_000)]),
     headers:{authorization:'Bearer '+bearer,...body?{'content-type':'application/json; charset=utf-8'}:{}},...body?{body:JSON.stringify(body)}:{}});
   }catch(error){
    stop.throwIfAborted();
    if(attempt<1)continue;
    throw new Error('Google Chat에 연결하지 못했습니다: '+connection.redact(error instanceof Error?error.message:String(error)).slice(0,200));
   }
   if(response.ok)return await response.json().catch(()=>({}));
   await response.body?.cancel().catch(()=>undefined);
   if((response.status===429||response.status>=500)&&attempt<2){
    const wait=Number(response.headers.get('retry-after')??NaN);
    await delay(Number.isFinite(wait)?Math.min(5,Math.max(0,wait))*1_000:500*2**attempt,undefined,{signal:stop});
    continue;
   }
   throw new GoogleChatError(response.status,'Google Chat API '+method+' 오류 (HTTP '+response.status+')');
  }
 }
}
