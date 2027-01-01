import {observedNow,type MessengerDiscovery} from './messenger-projects.ts';
import {DeliveryMessageMissing} from './channel-delivery.ts';
import {safety} from './safety-runtime.ts';
import {readInterimSettings} from './interim-messages.ts';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {nativeAttachmentLimits,nativeImageTypes} from '@agent-os/contracts/native-agent';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {callFileName} from './discord-ask.ts';
import {NativeTelegramStatus,NativeTelegramTestRequest,NativeTelegramUpdate,type NativeChatTest,type NativeTelegramChat} from '@agent-os/contracts/native-chat-channels';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {PrivateStore} from './config.ts';
import type {NativeChannelGateway} from './native-channel.ts';
import {requestHeaders} from './settings.ts';
import {sniffImage,type IncomingAttachment} from './native-attachments.ts';
import {documentBytesMatch,documentFormatOf,unsupportedFileNotice,type DocumentFormat} from './native-documents.ts';
import type {TelegramApprovalBridge,TelegramMcpApprovals} from './telegram-mcp-approvals.ts';
import {type ChatSendOptions,askText,automatedSender,ChatCore,ChatLane,ChatSightings,type ChatTarget,type ChatTransport,connectionStateLabels,managerProblem,savedManagers,type PendingChatAsk,type ReactionState,readLimited,redactor,SerialQueue,settingsProblem,StateReactions,telegramHtml} from './channel-common.ts';
import {clip,oneLine} from './discord-live.ts';
import {pairedMessage,pairingFullMessage,pairingMessage,type ChannelPairing} from './channel-pairing.ts';
import {ChatFailures,readChatHistorySettings,retryLabel,retryStamp} from './chat-retry.ts';
import {TelegramHistory,TelegramHistorySource} from './telegram-history.ts';

/*
 * Telegram as a chat channel of the native agent (Bot API, long polling with getUpdates: no public URL needed). Allowed users talk
 * to the agent in a direct chat and in the groups the owner allowed (there the bot must be mentioned, or replied to, unless the
 * group is set otherwise). The conversation logic is shared with Slack (channel-common.ts): live progress edited into one message
 * (about one edit per second per chat and twenty messages per minute in a group), the answer as a reply to the newest owner
 * message split at Telegram's 4096 characters, ask_user as inline buttons (several choices as toggles with 완료, a typed answer
 * through ForceReply), pictures (getFile) and state reactions (setMessageReaction).
 */

const configFile='native-telegram.json',tokenFile='native-telegram-token',managersFile='native-telegram-managers.json',seenFile='native-telegram-seen.json';
const Config=z.object({enabled:z.boolean(),allowedUserIds:z.array(z.string()).max(20),allowedChats:NativeTelegramUpdate.shape.allowedChats.unwrap().default([])});
type Config=z.infer<typeof Config>;
/** Telegram's reactions are a fixed emoji set without ✅ and ❌: the nearest ones it accepts. */
export const telegramReactions:Record<ReactionState,string>={read:'👀',queued:'🥱',working:'⚡',succeeded:'👌',failed:'👎',cancelled:'🙈',interrupted:'🤯'};
/** The commands offered in Telegram's command menu (setMyCommands). Others still work when typed. */
export const telegramCommands=[
 {command:'help',description:'쓸 수 있는 명령어를 봅니다'},
 {command:'new',description:'새 세션으로 맥락 없이 다시 시작합니다'},
 {command:'continue',description:'현재 세션에서 멈춘 작업을 이어서 진행합니다'},
 {command:'resume',description:'멈춘 작업을 이어서 진행합니다 (세션 id: 이전 세션으로)'},
 {command:'sessions',description:'이 채팅의 최근 세션 목록을 봅니다'},
 {command:'model',description:'이 대화의 모델을 보거나 바꿉니다'},
 {command:'usage',description:'컨텍스트와 남은 사용량을 봅니다'},
 {command:'settings',description:'AgentOS 설정을 봅니다 (읽기 전용)'},
 {command:'later',description:'작업이 끝난 뒤 새 턴으로 보냅니다 (/later 내용 · 줄 앞 >> 도 같음)'},
 {command:'queue',description:'대기 중인 메시지를 보거나 취소합니다 (clear · cancel 번호)'},
 {command:'stop',description:'진행 중인 작업을 멈춥니다'},
 {command:'retry',description:'처리하지 못한 메시지를 다시 처리합니다 (메시지 id: 그 메시지)'},
] as const;
const strangerNote=(id:string)=>'이 봇은 허용된 사용자만 쓸 수 있습니다. AgentOS 소유자에게 이 Telegram 사용자 ID를 알려 주세요: '+id;

const User=z.object({id:z.number().int(),is_bot:z.boolean().optional(),first_name:z.string().max(200).optional(),last_name:z.string().max(200).optional(),username:z.string().max(100).optional()}).loose();
const Chat=z.object({id:z.number().int(),type:z.string(),title:z.string().max(300).optional(),username:z.string().max(100).optional()}).loose();
const Entity=z.object({type:z.string(),offset:z.number().int(),length:z.number().int(),user:User.optional()}).loose();
const FileRef=z.object({file_id:z.string().max(300),file_size:z.number().int().optional()}).loose();
const Message=z.object({
 message_id:z.number().int(),from:User.optional(),chat:Chat,date:z.number().optional(),
 text:z.string().max(40000).optional(),caption:z.string().max(5000).optional(),entities:z.array(Entity).max(200).optional(),caption_entities:z.array(Entity).max(200).optional(),
 photo:z.array(FileRef.extend({width:z.number().optional(),height:z.number().optional()})).max(20).optional(),
 document:FileRef.extend({file_name:z.string().max(300).optional(),mime_type:z.string().max(200).optional()}).optional(),
 voice:FileRef.extend({duration:z.number().optional(),mime_type:z.string().max(200).optional()}).optional(),
 audio:FileRef.extend({duration:z.number().optional(),mime_type:z.string().max(200).optional(),file_name:z.string().max(300).optional()}).optional(),
 reply_to_message:z.object({message_id:z.number().int(),from:User.optional()}).loose().optional(),
 message_thread_id:z.number().int().optional(),is_topic_message:z.boolean().optional(),media_group_id:z.string().max(100).optional(),
}).loose();
type Message=z.infer<typeof Message>;
const Callback=z.object({id:z.string().max(100),from:User,data:z.string().max(64).optional(),message:z.object({message_id:z.number().int(),chat:Chat,message_thread_id:z.number().int().optional(),is_topic_message:z.boolean().optional()}).loose().optional()}).loose();
const Update=z.object({update_id:z.number().int(),message:z.unknown().optional(),callback_query:z.unknown().optional()}).loose();
const Reply=z.object({ok:z.boolean(),result:z.unknown().optional(),description:z.string().optional(),error_code:z.number().int().optional(),parameters:z.object({retry_after:z.number().optional()}).loose().optional()}).loose();
const Me=z.object({id:z.number().int(),username:z.string(),first_name:z.string().optional(),can_read_all_group_messages:z.boolean().optional()}).loose();

class TelegramError extends Error {constructor(readonly code:number,message:string){super(message);}}
type Connection={token:string;controller:AbortController;botId:number|null;username:string|null;offset:number;redact:(value:string)=>string};
const nameOf=(user:z.infer<typeof User>)=>clip(oneLine([user.first_name,user.last_name].filter(Boolean).join(' '))||(user.username?'@'+user.username:String(user.id)),100);

export class TelegramChannelService implements ChatTransport {
 readonly platform='telegram' as const;
 readonly limits={message:3900,live:3500};
 readonly typingEveryMs:number;
 #config:Config={enabled:false,allowedUserIds:[],allowedChats:[]};
 #managers:string[]=[];
 #token:string|undefined;
 #state:'off'|'connecting'|'ready'|'error'='off';
 #botName:string|null=null;
 #error:string|null=null;
 #warning:string|null=null;
 #connection:Connection|undefined;
 readonly #serial=new SerialQueue();
 #loaded=false;
 #closed=false;
 #recent=new Set<string>();
 #lanes=new Map<string,ChatLane>();
 #reactLanes=new Map<string,ChatLane>();
 #albums=new Map<string,{messages:Message[];timer:NodeJS.Timeout}>();
 #unresumed:(()=>void)|undefined;
 /** Stops showing messages sent to this platform's conversations from outside it (ChatCore.outside). */
 #unoutside:(()=>void)|undefined;
 #unpaired:(()=>void)|undefined;
 readonly core:ChatCore;
 #deliveryWake:(()=>void)|undefined;
 readonly sightings:ChatSightings;
 readonly reactions:StateReactions;
 /** Failed messages (retry button, /retry) and the messages received (telegram-history.ts: chat_history, retries). */
 readonly failures:ChatFailures;
 readonly received:TelegramHistory;
 readonly history:TelegramHistorySource;

 /**
  * `apiBase`: the Bot API root (tests use a local fake). `editGapMs`: least time between two requests in one chat (default 1 s);
  * `groupWindow`: messages per window in a group (default 20 per minute). `pollTimeoutSec`: the long-poll wait (default 25 s).
  */
 constructor(readonly store:PrivateStore,readonly agent:NativeChannelGateway,readonly options:{fetch?:typeof fetch;apiBase?:string;onError?:(error:unknown)=>void;editGapMs?:number;groupWindow?:{limit:number;ms:number};pollTimeoutSec?:number;liveTickMs?:number;reactionGapMs?:number;albumWaitMs?:number;typingEveryMs?:number;/** Pairing codes for people who are not allowed yet (channel-pairing.ts). */pairing?:ChannelPairing;/** Generation mode (control-generation.ts): stopped until start() — only the leader generation polls/connects; a settings save meanwhile only saves. */startStopped?:boolean}={}){
  this.typingEveryMs=options.typingEveryMs??4_500;
  this.failures=new ChatFailures(store,'native-telegram-failures.json');
  this.received=new TelegramHistory(store,async()=>(await readChatHistorySettings(store)).telegramHistory);
  this.history=new TelegramHistorySource(this.received,{
   down:()=>this.#closed||this.#state!=='ready'||!this.#connection?'Telegram에 연결되어 있지 않습니다.':null,
   botId:()=>this.#connection?.botId??null,
   allowedGroup:chatId=>this.#config.allowedChats.some(item=>item.chatId===chatId),
   download:(fileId,limit,signal)=>this.#download(this.#live(),fileId,limit,signal),
  });
  this.core=new ChatCore(agent,this,{askStore:store,liveTickMs:options.liveTickMs,...options.pairing?{pairing:{service:options.pairing,isManager:userId=>this.isManager(userId)}}:{},failures:this.failures,interim:async()=>(await readInterimSettings(store)).channels,retry:(target,messageId,user)=>this.#retry(target,messageId,user.id)});
  this.sightings=new ChatSightings(store,seenFile);
  this.reactions=new StateReactions({
   apply:async(target,messageId,_previous,next)=>{
    const connection=this.#live();
    const result=await this.#call(connection,'setMessageReaction',{chat_id:target.chatId,message_id:Number(messageId),reaction:[{type:'emoji',emoji:telegramReactions[next]}]}).then(()=>true,error=>{if(error instanceof TelegramError){this.#report('Telegram 반응을 달지 못했습니다('+error.message+'). 이 채팅에서는 반응 대신 글로 알립니다.');return false;}throw error;});
    return result;
   },
   lane:chatId=>{let lane=this.#reactLanes.get(chatId);const signal=this.signal();if(!lane||lane.signal!==signal){lane=new ChatLane(this.options.reactionGapMs??300,signal);this.#reactLanes.set(chatId,lane);}return lane;},
   report:message=>this.#report(message),signal:()=>this.signal(),
  });
  this.#closed=options.startStopped===true;
  if(!this.#closed)this.#pair();
 }
 #messengerProjects?:MessengerDiscovery;
 connectMessengerProjects(service:MessengerDiscovery){
  this.#messengerProjects=service;
  if(this.#connection?.botId!=null)this.#discoverGroups(this.#connection);
 }
 #projectAddress(connection:Connection,channelId:string){
  return {platform:'telegram' as const,connectorId:String(connection.botId),teamId:channelId,channelId};
 }
 async #discoverGroup(connection:Connection,rule:NativeTelegramChat,title?:string){
  const service=this.#messengerProjects,observedAt=observedNow(),address=this.#projectAddress(connection,rule.chatId);
  if(!service||connection.botId==null)return;
  if(!title){
   const info=await this.#call(connection,'getChat',{chat_id:rule.chatId}).catch(error=>{
    if(error instanceof TelegramError&&[400,403,404].includes(error.code))return null;
    throw error;
   });
   if(connection.controller.signal.aborted)return;
   const chat=Chat.safeParse(info);
   if(!chat.success||String(chat.data.id)!==rule.chatId||!['group','supergroup'].includes(chat.data.type)){
    await service.gone(address,observedAt);return;
   }
   title=chat.data.title??rule.title??rule.chatId;
  }
  if(this.#connection===connection&&!connection.controller.signal.aborted&&this.#config.allowedChats.some(item=>item.chatId===rule.chatId)){
   await service.seen({...address,name:title,category:'Telegram',categoryId:String(connection.botId),observedAt});
  }
 }
 #discoverGroups(connection:Connection){
  if(this.#messengerProjects)for(const rule of this.#config.allowedChats)void this.#discoverGroup(connection,rule).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Telegram 프로젝트 채널을 읽지 못했습니다.');});
 }
 /** Pairing approvals add users here while the service runs (one leader generation at a time). */
 #pair(){
  this.#unpaired??=this.options.pairing?.register('telegram',{allow:userId=>this.allowUser(userId),isAllowed:userId=>this.#config.allowedUserIds.includes(userId),
   notify:async request=>{const connection=this.#connection;if(connection)await this.#call(connection,'sendMessage',{chat_id:request.userId,text:pairedMessage});}});
 }

 status():z.infer<typeof NativeTelegramStatus>{
  return {enabled:this.#config.enabled,tokenSet:!!this.#token,allowedUserIds:[...this.#config.allowedUserIds],managerUserIds:[...this.#managers],allowedChats:this.#config.allowedChats.map(item=>({...item})),
   state:this.#state,botName:this.#botName,error:this.#error,warning:this.#warning,sightings:this.sightings.list(this.#config.allowedUserIds,this.#config.allowedChats.map(item=>item.chatId))};
 }
 isManager(userId:string){return this.#config.allowedUserIds.includes(userId)&&this.#managers.includes(userId);}
 check(input:unknown):string|null{
  const parsed=NativeTelegramUpdate.safeParse(input);
  if(!parsed.success)return settingsProblem('Telegram',parsed.error);
  if(parsed.data.enabled&&!(parsed.data.clearToken?undefined:parsed.data.token??this.#token))return 'Telegram 연결을 켜려면 봇 토큰이 필요합니다.';
  return managerProblem(parsed.data.allowedUserIds,parsed.data.managerUserIds??this.#managers.filter(id=>parsed.data.allowedUserIds.includes(id)));
 }
 idle(timeoutMs=30_000){return this.core.idle(timeoutMs);}

 update(input:unknown):Promise<z.infer<typeof NativeTelegramStatus>>{
  return this.#serial.run(async()=>{
   const parsed=NativeTelegramUpdate.safeParse(input);
   if(!parsed.success)throw new AppError('invalid_input','Telegram 연결 설정을 확인하세요: '+parsed.error.issues.slice(0,2).map(issue=>issue.message).join('; '),422);
   // A stopped service (another generation leads, or Control is closing) saves the settings without connecting; start() reads them.
   try{await this.#load();}catch{throw new AppError('service_unavailable','Telegram 연결 설정을 읽지 못했습니다.',503);}
   const {enabled,allowedUserIds,token,clearToken}=parsed.data;
   const nextToken=clearToken?undefined:token??this.#token;
   if(enabled&&!nextToken)throw new AppError('invalid_input','Telegram 연결을 켜려면 봇 토큰이 필요합니다.',422);
   const chats=parsed.data.allowedChats??this.#config.allowedChats;
   if(new Set(chats.map(item=>item.chatId)).size!==chats.length)throw new AppError('invalid_input','같은 그룹이 두 번 들어 있습니다.',422);
   if(chats.some(item=>!item.chatId.startsWith('-')))throw new AppError('invalid_input','그룹 ID는 -로 시작합니다. 개인 대화(DM)는 허용한 사용자라면 따로 추가하지 않아도 됩니다.',422);
   const managers=[...new Set(parsed.data.managerUserIds??this.#managers.filter(id=>allowedUserIds.includes(id)))];
   const stray=managerProblem(allowedUserIds,managers);
   if(stray)throw new AppError('invalid_input',stray,422);
   const config:Config={enabled,allowedUserIds:[...new Set(allowedUserIds)],allowedChats:await this.#titled(chats)};
   try{
    if(nextToken!==this.#token)await this.store.set(tokenFile,nextToken??'');
    await this.store.set(managersFile,JSON.stringify(managers));
    await this.store.set(configFile,JSON.stringify(config));
   }catch{this.#loaded=false;throw new AppError('service_unavailable','Telegram 연결 설정을 저장하지 못했습니다.',503);}
   const old=this.#connection,service=this.#messengerProjects;
   if(old&&old.botId!=null&&service)for(const group of this.#config.allowedChats){
    if(!config.enabled||!config.allowedChats.some(item=>item.chatId===group.chatId))void service.gone(this.#projectAddress(old,group.chatId)).catch(()=>this.#report('Telegram 프로젝트 채널을 해제하지 못했습니다.'));
   }
   this.#config=config;this.#managers=managers;this.#token=nextToken;
   this.#restart();
   return this.status();
  });
 }

 /** Pairing: adds an allowed user without reconnecting (at most 20). */
 allowUser(userId:string):Promise<void>{
  return this.#serial.run(async()=>{
   await this.#load();
   if(this.#config.allowedUserIds.includes(userId))return;
   if(this.#config.allowedUserIds.length>=20)throw new AppError('invalid_input','Telegram 허용 사용자는 20명까지입니다. 설정에서 한 명을 뺀 뒤 승인하세요.',422);
   const config:Config={...this.#config,allowedUserIds:[...this.#config.allowedUserIds,userId]};
   await this.store.set(configFile,JSON.stringify(config));
   this.#config=config;
  });
 }

 /** Group titles from Telegram for groups added without one (best effort while connected; a group the bot is not in keeps none). */
 async #titled(chats:readonly NativeTelegramChat[]):Promise<NativeTelegramChat[]>{
  const connection=this.#state==='ready'?this.#connection:undefined;
  return Promise.all(chats.map(async chat=>{
   const known=this.#config.allowedChats.find(item=>item.chatId===chat.chatId&&item.title);
   if(chat.title||!connection)return {...chat,title:chat.title??known?.title??null};
   if(known)return {...chat,title:known.title};
   const info=await this.#call(connection,'getChat',{chat_id:chat.chatId}).then(value=>Chat.safeParse(value),()=>undefined);
   return {...chat,title:info?.success&&info.data.title?clip(info.data.title,200):null};
  }));
 }

 /** "연결 테스트": checks a token (the one given, else the saved one) with getMe and getWebhookInfo, without saving anything. */
 async test(input:unknown):Promise<NativeChatTest>{
  const parsed=NativeTelegramTestRequest.safeParse(input??{});
  if(!parsed.success)return {ok:false,detail:'토큰 형식이 올바르지 않습니다 (123456:ABC… 형식).'};
  await this.#serial.idle();
  try{await this.#load();}catch{/* the saved token stays unknown */}
  const token=parsed.data.token??this.#token;
  if(!token)return {ok:false,detail:'봇 토큰이 없습니다. BotFather에서 받은 토큰을 넣으세요.'};
  const connection:Connection={token,controller:new AbortController(),botId:null,username:null,offset:0,redact:redactor([token])};
  try{
   const me=Me.parse(await this.#call(connection,'getMe',{},{timeoutMs:10_000}));
   const hook=z.object({url:z.string()}).loose().safeParse(await this.#call(connection,'getWebhookInfo',{},{timeoutMs:10_000}).catch(()=>null));
   const notes=['@'+me.username+' 봇을 확인했습니다.'];
   if(hook.success&&hook.data.url)notes.push('⚠️ 이 봇에 웹훅이 설정되어 있어 getUpdates를 쓸 수 없습니다. BotFather나 deleteWebhook으로 웹훅을 지우세요.');
   if(me.can_read_all_group_messages===false)notes.push('그룹에서는 프라이버시 모드가 켜져 있어 봇을 멘션하거나 답장한 메시지와 명령만 받습니다(이 연결은 그래도 동작합니다).');
   if(this.#connection&&this.#connection.token===token)notes.push('지금 상태: '+connectionStateLabels[this.#state]+(this.#error?' — '+this.#error:''));
   return {ok:!(hook.success&&hook.data.url),detail:notes.join('\n')};
  }catch(error){
   return {ok:false,detail:error instanceof TelegramError&&error.code===401?'Telegram 봇 토큰이 올바르지 않습니다.':'Telegram에 연결하지 못했습니다: '+connection.redact(error instanceof Error?error.message:String(error)).slice(0,300)};
  }finally{connection.controller.abort();}
 }

 /** Starts, also again after close (generation mode: the leader lease came back after a rollback); settings and shared files are read again. */
 start():Promise<void>{
  if(this.#closed){this.#closed=false;this.#loaded=false;void this.failures.reload();}
  this.#pair();
  this.#unresumed??=this.agent.onResumed?.(item=>{
   if(item.channel!=='discord'||!item.externalRef?.startsWith('telegram:'))return;
   const target=this.#targetOf(item.externalRef.split('#')[0]!);
   if(target)void this.#whenReady().then(ready=>ready?this.core.follow(target,item.runId,item.notice??'🔄 AgentOS 업그레이드 후 멈췄던 작업을 이어서 진행합니다.'):undefined).catch(()=>{if(!this.#closed)this.#report('이어서 진행하는 작업을 Telegram에 표시하지 못했습니다.');});
  });
  // A message for a Telegram conversation sent from outside Telegram (the web, an automation) is shown here, and its run followed.
  this.#unoutside??=this.agent.onOutside?.(item=>{
   if(item.channel!=='discord'||!item.externalRef.startsWith('telegram:'))return;
   const target=this.#targetOf(item.externalRef);
   if(target)void this.#whenReady().then(ready=>ready?this.core.outside(target,item):undefined).catch(()=>{if(!this.#closed)this.#report('웹에서 보낸 메시지를 Telegram에 표시하지 못했습니다.');});
  });
  return this.#serial.run(async()=>{
   if(this.#closed||this.#connection)return;
   try{await this.#load();}catch{this.#fail('Telegram 연결 설정을 읽지 못했습니다.');return;}
   if(this.#config.enabled&&!this.#token){this.#fail('Telegram 봇 토큰이 설정되지 않았습니다.');return;}
   this.#restart();
  });
 }
 async close(){
  this.#closed=true;
  await this.core.stopAskSync();
  this.#unresumed?.();this.#unresumed=undefined;
  this.#unoutside?.();this.#unoutside=undefined;
  this.#unpaired?.();this.#unpaired=undefined;
  this.#stop();
  this.#state='off';
  await this.#serial.idle();
  await Promise.all([this.sightings.flush(),this.failures.flush(),this.received.flush()]);
 }
 async #whenReady(){for(let waited=0;waited<120_000&&!this.#closed&&this.#state!=='ready';waited+=1_000)await delay(1_000,undefined,{ref:false});return this.#state==='ready'&&!this.#closed;}

 async #load(){
  if(this.#loaded)return;
  const [config,token]=await Promise.all([this.store.get(configFile),this.store.get(tokenFile)]);
  if(config!==undefined)this.#config=Config.parse(JSON.parse(config));
  this.#token=token?.trim()||undefined;
  const managers=await savedManagers(this.store,managersFile);
  this.#managers=managers.filter(id=>this.#config.allowedUserIds.includes(id));
  await this.sightings.load();
  this.#loaded=true;
 }
 #report(message:string){try{this.options.onError?.(new Error(this.#connection?.redact(message)??message));}catch{/* an observer cannot break the loop */}}
 #fail(message:string){this.#stop();this.#state='error';this.#botName=null;this.#error=message;this.#report(message);}
 #stop(){
  const connection=this.#connection;
  this.#connection=undefined;
  connection?.controller.abort();
  for(const album of this.#albums.values())clearTimeout(album.timer);
  this.#albums.clear();
 }
 #restart(){
  this.#stop();
  this.#state='off';this.#botName=this.#error=this.#warning=null;
  if(this.#closed||!this.#config.enabled||!this.#token)return;
  this.#state='connecting';
  const connection:Connection={token:this.#token,controller:new AbortController(),botId:null,username:null,offset:0,redact:redactor([this.#token])};
  this.#connection=connection;
  this.#deliveryWake=this.core.deliveryReady(ref=>this.#targetOf(ref),()=>this.#connection===connection&&this.#state==='ready');
  void this.#poll(connection);
 }
 #live(){const connection=this.#connection;if(!connection||this.#closed)throw new Error('Telegram에 연결되어 있지 않습니다.');return connection;}

 /** One Bot API call. 429 is waited out (up to three times); a refusal throws TelegramError with Telegram's description. */
 async #call(connection:Connection,method:string,body:Record<string,unknown>={},options:{timeoutMs?:number;signal?:AbortSignal}={}):Promise<unknown>{
  const base=(this.options.apiBase??'https://api.telegram.org').replace(/\/+$/,'');
  const fetcher=this.options.fetch??fetch;
  for(let attempt=0;;attempt++){
   const signal=AbortSignal.any([options.signal??connection.controller.signal,AbortSignal.timeout(options.timeoutMs??15_000)]);
   const response=await fetcher(base+'/bot'+connection.token+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),redirect:'error',signal});
   const parsed=Reply.safeParse(await response.json().catch(()=>null));
   if(parsed.success&&parsed.data.ok)return parsed.data.result;
   const code=parsed.success?parsed.data.error_code??response.status:response.status;
   const retry=parsed.success?parsed.data.parameters?.retry_after:undefined;
   if(code===429&&attempt<3&&retry!==undefined&&retry<=60){await delay(Math.ceil(retry*1000),undefined,{signal:options.signal??connection.controller.signal});continue;}
   throw new TelegramError(code,connection.redact(parsed.success?parsed.data.description??'HTTP '+response.status:'HTTP '+response.status).slice(0,300));
  }
 }

 async #poll(connection:Connection){
  const {signal}=connection.controller;
  let attempts=0;
  while(!signal.aborted){
   try{
    if(connection.botId===null){
     const me=Me.parse(await this.#call(connection,'getMe'));
     connection.botId=me.id;connection.username=me.username;
     this.#discoverGroups(connection);
     this.#botName='@'+me.username;this.#state='ready';this.#error=null;this.#deliveryWake?.();void this.core.restoreAsks();
     void this.#call(connection,'setMyCommands',{commands:telegramCommands}).catch(()=>{if(!signal.aborted)this.#report('Telegram 명령 메뉴를 등록하지 못했습니다.');});
    }
    const timeout=this.options.pollTimeoutSec??25;
    const updates=z.array(Update).parse(await this.#call(connection,'getUpdates',{offset:connection.offset,timeout,allowed_updates:['message','callback_query']},{timeoutMs:(timeout+15)*1000}));
    if(signal.aborted)return;
    if(this.#state!=='ready')void this.core.restoreAsks();
    this.#state='ready';this.#error=null;this.#deliveryWake?.();attempts=0;
    for(const update of updates){
     connection.offset=Math.max(connection.offset,update.update_id+1);
     try{this.#handle(connection,update);}catch{this.#report('Telegram 업데이트를 처리하지 못했습니다.');}
    }
   }catch(error){
    if(signal.aborted)return;
    if(error instanceof TelegramError&&(error.code===401||error.code===404)){this.#fail('Telegram 봇 토큰이 올바르지 않습니다.');return;}
    // 409: a webhook is set, or another program polls with the same token.
    const message=error instanceof TelegramError&&error.code===409?'다른 프로그램이 같은 봇 토큰으로 업데이트를 받고 있거나 웹훅이 설정되어 있습니다('+error.message+'). 다른 연결을 끄거나 웹훅을 지우세요.':'Telegram에 연결하지 못했습니다. 다시 시도합니다.';
    if(this.#error!==message)this.#report(message);
    this.#state=error instanceof TelegramError&&error.code===409?'error':'connecting';this.#error=message;
    const wait=Math.min(30_000,500*2**attempts);attempts=Math.min(attempts+1,8);
    await delay(wait,undefined,{signal}).catch(()=>undefined);
   }
  }
 }

 #handle(connection:Connection,update:z.infer<typeof Update>){
  if(update.callback_query!==undefined){const query=Callback.safeParse(update.callback_query);if(query.success)void this.#callback(connection,query.data).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Telegram 버튼 응답을 처리하지 못했습니다.');});return;}
  const parsed=Message.safeParse(update.message);
  if(!parsed.success)return;
  const message=parsed.data;
  // An album arrives as one message per picture: they are taken together, with the caption of the one that has it.
  if(message.media_group_id){
   const key=message.chat.id+':'+message.media_group_id;
   const album=this.#albums.get(key);
   if(album){album.messages.push(message);return;}
   const timer=setTimeout(()=>{const done=this.#albums.get(key);this.#albums.delete(key);if(done&&!connection.controller.signal.aborted)this.#receive(connection,done.messages);},this.options.albumWaitMs??800);
   timer.unref?.();
   this.#albums.set(key,{messages:[message],timer});
   return;
  }
  this.#receive(connection,[message]);
 }

 /** Who may talk where: an allowed user in a direct chat, or in an allowed group (addressed to the bot unless the group says otherwise). */
 #receive(connection:Connection,messages:Message[],retry?:string){
  const first=messages[0]!,from=first.from,chat=first.chat;
  if(!from||automatedSender({bot:from.is_bot,userId:String(from.id),selfId:connection.botId===null?null:String(connection.botId)})||first.via_bot||first.sender_chat||chat.type==='channel'||connection.botId===null)return false;
  const key=chat.id+':'+first.message_id;
  if(!retry&&this.#recent.has(key))return false;
  const userId=String(from.id),chatId=String(chat.id),dm=chat.type==='private';
  const withText=messages.find(item=>item.text!==undefined||item.caption!==undefined)??first;
  const raw=withText.text??withText.caption??'',entities=withText.entities??withText.caption_entities??[];
  const username=connection.username??'';
  const mentioned=entities.some(entity=>entity.type==='mention'&&raw.slice(entity.offset,entity.offset+entity.length).toLowerCase()==='@'+username.toLowerCase()||entity.type==='text_mention'&&entity.user?.id===connection.botId)
   ||new RegExp('^/[a-z0-9_]+@'+username+'\\b','i').test(raw);
  const repliedToBot=first.reply_to_message?.from?.id===connection.botId;
  const place=dm?'DM':(chat.title?clip(chat.title,100):'그룹')+' ('+chatId+')';
  // Someone not on the allow list is a guest only where telegram.guestAccess lets them in (off by default: as before, refused).
  const guest=!this.#config.allowedUserIds.includes(userId)&&safety.admitGuest('telegram',userId,dm||mentioned||repliedToBot);
  if(!guest&&!this.#config.allowedUserIds.includes(userId)){
   // Refused and noted by name only; a stranger in a direct chat is told their id once, so the owner can allow them.
   // With pairing, a stranger in a direct chat gets a code the owner can approve (sent again only once it expired).
   const pairing=this.options.pairing;
   void this.sightings.observe({userId,name:nameOf(from),username:from.username??null,place,chatId:dm?null:chatId}).then(async firstTime=>{
    if(!dm)return;
    const issued=pairing?await pairing.request({platform:'telegram',userId,name:nameOf(from),username:from.username??null,place}):undefined;
    const text=!pairing?(firstTime?strangerNote(userId):null):issued===null?pairingFullMessage:issued?.fresh?pairingMessage('telegram',issued.code,pairing.minutes):null;
    if(text)await this.#call(connection,'sendMessage',{chat_id:chatId,text});
   }).catch(()=>undefined);
   return false;
  }
  let rule:NativeTelegramChat|undefined;
  if(!dm){
   rule=this.#config.allowedChats.find(item=>item.chatId===chatId);
   if(!rule){
    if(mentioned||repliedToBot)void this.sightings.observe({userId:chatId,name:chat.title??'그룹 '+chatId,username:chat.username??null,place:'그룹 '+chatId+' (허용되지 않은 그룹)',chatId}).catch(()=>undefined);
    return false;
   }
   // An allowed user's message in an allowed group is kept for chat_history even when it is not addressed to the bot.
   if(!retry&&!guest)for(const message of messages)this.received.record(message);
   if(rule.requireMention&&!mentioned&&!repliedToBot)return false;
  }else if(!retry&&!guest)for(const message of messages)this.received.record(message);
  this.#recent.add(key);
  if(this.#recent.size>1000)this.#recent.delete(this.#recent.values().next().value!);
  const threadId=first.is_topic_message&&first.message_thread_id!==undefined?String(first.message_thread_id):undefined;
  const target:ChatTarget={chatId,threadId,ref:'telegram:'+chatId+(threadId?':'+threadId:''),dm,...!dm?{teamId:chatId}:{},...!dm&&chat.title?{chatName:clip(chat.title,100)}:{}};
  // The bot's name is no part of the message; "/new@bot" is "/new".
  const text=raw.replace(new RegExp('^(/[a-z0-9_]+)@'+username+'\\b','i'),'$1').replace(new RegExp('@'+username+'\\b','gi'),'').trim();
  const user={id:userId,name:nameOf(from)};
  // A reply to the bot's "type your answer" prompt is the answer to its question.
  const prompt=first.reply_to_message?this.core.askByPrompt(chatId,String(first.reply_to_message.message_id)):undefined;
  if(prompt&&text&&!retry&&!guest){void this.core.askAction(prompt.token,chatId,user,{kind:'text',value:text},'telegram:fr:'+key).then(result=>'note' in result?this.core.reply(target,result.note,String(first.message_id)):undefined).catch(()=>undefined);return true;}
  const admitted=this.core.admit(async()=>{
   if(rule&&chat.title&&!guest)await this.#discoverGroup(connection,rule,chat.title).catch(()=>this.#report('Telegram 프로젝트 채널을 읽지 못했습니다.'));
   const {pictures,voices,documents,skipped}=await this.#files(connection,messages);
   await this.core.deliver({target,messageId:String(first.message_id),userId,userName:user.name,text,pictures,voices,documents,skipped,...retry?{retry}:{},...guest?{guest:true}:{}});
  });
  if(!admitted){this.reactions.set(target,String(first.message_id),'failed');void this.core.reply(target,ChatCore.busyText,undefined,undefined,false,true).catch(()=>undefined);}
  return admitted;
 }

 /**
  * Handles a message again (the retry button, /retry): the newest failure of the chat (of its topic) or the message named, as AgentOS
  * kept it (telegram-history.ts: text, files and the rest of its album), through the usual checks under a new idempotency key.
  */
 async #retry(target:ChatTarget,messageId:string|undefined,userId:string):Promise<string>{
  const connection=this.#connection;
  if(!connection||this.#state!=='ready')return 'Telegram에 연결되어 있지 않아 다시 처리할 수 없습니다.';
  if(!this.#config.allowedUserIds.includes(userId))return '허용된 사용자만 다시 시도할 수 있습니다.';
  if(messageId!==undefined&&!/^\d{1,12}$/.test(messageId))return '메시지 id는 숫자여야 합니다: '+clip(messageId,40);
  const failure=await this.failures.find(target.chatId,messageId,messageId?undefined:target.threadId??null);
  const id=messageId??failure?.messageId;
  if(!id)return '이 채팅에 다시 처리할 실패한 메시지가 없습니다. /retry <메시지 id>로 지정할 수 있습니다.';
  const kept=(await this.received.get(target.chatId,id)).flatMap(item=>{const parsed=Message.safeParse(item);return parsed.success?[parsed.data]:[];});
  const own=kept.find(item=>String(item.message_id)===id);
  if(!own)return '메시지 '+id+'을(를) AgentOS가 보관한 기록에서 찾지 못했습니다(기록 보관이 꺼져 있었거나 오래되었을 수 있습니다). 다시 보내 주세요.';
  if(!own.from||!this.#config.allowedUserIds.includes(String(own.from.id)))return '허용된 사용자가 보낸 메시지만 다시 처리할 수 있습니다.';
  if(!await this.failures.claim(target.chatId,id))return '이 메시지는 방금 다시 처리하기 시작했습니다.';
  // The message with the caption leads an album, as when it arrived.
  const ordered=[own,...kept.filter(item=>item!==own)];
  return this.#receive(connection,ordered,retryStamp())?'🔁 메시지 '+id+'을(를) 다시 처리합니다.':'이 메시지는 이 채팅에서 처리할 수 없습니다(허용된 그룹·멘션 규칙을 확인하세요).';
 }
 /** getFile and the file's bytes (the token stays in the URL, never in what is reported). */
 async #download(connection:Connection,fileId:string,limit:number,signal?:AbortSignal):Promise<Buffer|null>{
  const info=z.object({file_path:z.string().max(500)}).loose().parse(await this.#call(connection,'getFile',{file_id:fileId}));
  if(info.file_path.includes('..'))throw new Error('bad path');
  const base=(this.options.apiBase??'https://api.telegram.org').replace(/\/+$/,''),fetcher=this.options.fetch??fetch;
  const response=await fetcher(base+'/file/bot'+connection.token+'/'+info.file_path,{redirect:'error',signal:AbortSignal.any([connection.controller.signal,...signal?[signal]:[],AbortSignal.timeout(30_000)])});
  if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
  return readLimited(response,limit);
 }

 /** Pictures, voice notes and documents of the messages, fetched through getFile within the limits; what could not be taken is said. */
 async #files(connection:Connection,messages:readonly Message[]){
  const pictures:IncomingAttachment[]=[],skipped:string[]=[];let voices=0,documents=0;
  const wanted:{id:string;name:string;size?:number|undefined;type:string;audio:boolean;document?:DocumentFormat}[]=[];
  for(const message of messages){
   const photo=message.photo?.length?[...message.photo].sort((a,b)=>(b.file_size??b.width??0)-(a.file_size??a.width??0)).find(size=>(size.file_size??0)<=nativeAttachmentLimits.bytes)??message.photo[message.photo.length-1]!:undefined;
   if(photo)wanted.push({id:photo.file_id,name:'photo-'+message.message_id+'.jpg',size:photo.file_size,type:'image/jpeg',audio:false});
   const document=message.document;
   if(document){
    const type=(document.mime_type??'').toLowerCase(),name=document.file_name??'file';
    const format=documentFormatOf(name,type);
    if((nativeImageTypes as readonly string[]).includes(type))wanted.push({id:document.file_id,name,size:document.file_size,type,audio:false});
    // Documents (PDF, HWP, DOCX…) are kept for read_document.
    else if(format)wanted.push({id:document.file_id,name,size:document.file_size,type,audio:false,document:format});
    else skipped.push(unsupportedFileNotice(clip(oneLine(name),80)));
   }
   const audio=message.voice??message.audio;
   if(audio)wanted.push({id:audio.file_id,name:message.voice?'voice-'+message.message_id+'.ogg':message.audio?.file_name??'audio',size:audio.file_size,type:audio.mime_type??'audio/ogg',audio:true});
  }
  const base=(this.options.apiBase??'https://api.telegram.org').replace(/\/+$/,''),fetcher=this.options.fetch??fetch;
  for(const file of wanted){
   const name=clip(oneLine(file.name),80),limit=file.audio?20*1024*1024:file.document?nativeAttachmentLimits.fileBytes:nativeAttachmentLimits.bytes;
   if(pictures.length>=nativeAttachmentLimits.perMessage){skipped.push(name+': 한 번에 '+nativeAttachmentLimits.perMessage+'개까지 받습니다.');continue;}
   if(file.size!==undefined&&file.size>limit){skipped.push(name+': '+(file.audio||file.document?Math.round(limit/1024/1024)+'MB':'5MB')+'가 넘어서 받지 않았습니다.');continue;}
   try{
    const info=z.object({file_path:z.string().max(500)}).loose().parse(await this.#call(connection,'getFile',{file_id:file.id}));
    if(info.file_path.includes('..'))throw new Error('bad path');
    const response=await fetcher(base+'/file/bot'+connection.token+'/'+info.file_path,{redirect:'error',signal:AbortSignal.any([connection.controller.signal,AbortSignal.timeout(30_000)])});
    if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
    const data=await readLimited(response,limit);
    if(!data){skipped.push(name+': 너무 커서 받지 않았습니다.');continue;}
    if(file.audio){pictures.push({name:file.name,mimeType:file.type,data});voices++;continue;}
    if(file.document){
     if(!documentBytesMatch(data,file.document)){skipped.push(name+': 문서 파일로 읽을 수 없었습니다(내용이 이름의 형식과 다릅니다).');continue;}
     pictures.push({name:file.name,mimeType:file.type,data});documents++;continue;
    }
    const sniffed=sniffImage(data);
    if(!sniffed){skipped.push(name+': 사진 파일로 읽을 수 없었습니다.');continue;}
    pictures.push({name:file.name,mimeType:sniffed,data});
   }catch{
    connection.controller.signal.throwIfAborted();
    skipped.push(name+': Telegram에서 내려받지 못했습니다.');
   }
  }
  // Voices go last, so the count of pictures is what comes first.
  return {pictures:[...pictures.filter(item=>!item.mimeType.startsWith('audio/')),...pictures.filter(item=>item.mimeType.startsWith('audio/'))],voices,documents,skipped};
 }

 /** Approval cards of MCP tool calls (telegram-mcp-approvals.ts): same bot; their buttons are forwarded from #callback. */
 #mcpApprovals:TelegramMcpApprovals|undefined;
 connectMcpApprovals(approvals:TelegramMcpApprovals){
  this.#mcpApprovals=approvals;
  const live=()=>{const connection=this.#connection;if(!connection||this.#closed)throw new Error('Telegram에 연결되어 있지 않습니다.');return connection;};
  const bridge:TelegramApprovalBridge={
   available:()=>!this.#closed&&!!this.#connection&&this.#state==='ready',
   allowedUsers:()=>[...this.#config.allowedUserIds],
   send:async(chatId,text,keyboard,mentionIds)=>{
    const connection=live(),names=(mentionIds??[]).filter(id=>/^\d{1,20}$/.test(id)).slice(0,20).map((id,index)=>({id,label:'승인 요청 '+(index+1)}));
    let offset=0;
    const prefix=names.map(({label})=>label+' ').join('');
    const entities=names.map(({id,label})=>{const item={type:'text_link',offset,length:label.length,url:'tg://user?id='+id};offset+=label.length+1;return item;});
    const body={chat_id:chatId,text:prefix+(prefix?'\n':'')+connection.redact(clip(text,4000-prefix.length)),...entities.length?{entities}:{},reply_markup:{inline_keyboard:keyboard}};
    const sent=await this.lane(chatId).run(()=>this.#call(connection,'sendMessage',body));
    return String(z.object({message_id:z.number().int()}).loose().parse(sent).message_id);
   },
   remove:(chatId,messageId)=>this.lane(chatId).run(()=>this.#call(live(),'deleteMessage',{chat_id:chatId,message_id:Number(messageId)})).then(()=>true,()=>false),
   edit:async(chatId,messageId,text,keyboard)=>{await this.lane(chatId).run(()=>this.#call(live(),'editMessageText',{chat_id:chatId,message_id:Number(messageId),text:live().redact(clip(text,4000)),reply_markup:{inline_keyboard:keyboard}})).catch(error=>{if(!(error instanceof TelegramError&&/not modified/i.test(error.message)))throw error;});},
   answer:async(id,text)=>{await this.#call(live(),'answerCallbackQuery',{callback_query_id:id,...text?{text:clip(text,190),show_alert:false}:{}});},
  };
  approvals.attach(bridge);
 }

 async #callback(connection:Connection,query:z.infer<typeof Callback>){
  if(this.#mcpApprovals?.handles(query.data)&&query.message){await this.#mcpApprovals.interact({id:query.id,userId:String(query.from.id),data:query.data??'',chatId:String(query.message.chat.id),messageId:String(query.message.message_id)});return;}
  const answer=(text?:string)=>this.#call(connection,'answerCallbackQuery',{callback_query_id:query.id,...text?{text:clip(text,190),show_alert:false}:{}}).catch(()=>undefined);
  const userId=String(query.from.id),message=query.message;
  // "🔁 다시 시도" under a failure answer: `r:<message id>`.
  const retryOf=/^r:(\d{1,12})$/.exec(query.data??'')?.[1];
  if(retryOf&&message){
   const chatId=String(message.chat.id);
   if(!this.#config.allowedUserIds.includes(userId)){await answer('허용된 사용자만 다시 시도할 수 있습니다.');return;}
   if(message.chat.type!=='private'&&!this.#config.allowedChats.some(item=>item.chatId===chatId)){await answer('이 그룹에서는 봇을 쓸 수 없습니다.');return;}
   const threadId=message.is_topic_message&&message.message_thread_id!==undefined?String(message.message_thread_id):undefined;
   const note=await this.#retry({chatId,threadId,ref:'telegram:'+chatId+(threadId?':'+threadId:''),dm:message.chat.type==='private'},retryOf,userId);
   await answer(note);
   if(note.startsWith('🔁'))await this.lane(chatId).run(()=>this.#call(connection,'editMessageReplyMarkup',{chat_id:chatId,message_id:message.message_id,reply_markup:{inline_keyboard:[]}})).catch(()=>undefined);
   return;
  }
  const match=/^a:([0-9a-f]{16}):(o\d|t\d|d|x)$/.exec(query.data??'');
  if(!match||!message){await answer('이 버튼은 더 이상 쓸 수 없습니다.');return;}
  if(!this.#config.allowedUserIds.includes(userId)){await answer('이 질문에는 허용된 사용자만 답할 수 있습니다.');return;}
  const chatId=String(message.chat.id);
  if(message.chat.type!=='private'&&!this.#config.allowedChats.some(item=>item.chatId===chatId)){await answer('이 그룹에서는 봇을 쓸 수 없습니다.');return;}
  const token=match[1]!,code=match[2]!;
  const action=code==='d'?{kind:'done' as const}:code==='x'?{kind:'open' as const}:{kind:code[0]==='o'?'option' as const:'toggle' as const,index:Number(code.slice(1))};
  const result=await this.core.askAction(token,chatId,{id:userId,name:nameOf(query.from)},action,'telegram:cb:'+query.id);
  if('note' in result){await answer(result.note);return;}
  if('ticked' in result){await answer();await this.lane(chatId).run(()=>this.#call(connection,'editMessageReplyMarkup',{chat_id:chatId,message_id:Number(result.ticked.messageId),reply_markup:{inline_keyboard:this.#keyboard(result.ticked)}})).catch(()=>undefined);return;}
  if('open' in result){
   await answer();
   const ask=result.open;
   const sent=await this.lane(chatId).run(()=>this.#call(connection,'sendMessage',{chat_id:chatId,disable_notification:true,text:'✏️ '+ask.question.question+(ask.question.automation?'\n이 메시지에 거절: 이유 또는 수정 요청: 바꿀 내용 형식으로 답장하세요.':'\n이 메시지에 답장으로 답을 입력하세요.'),...ask.target.threadId?{message_thread_id:Number(ask.target.threadId)}:{},reply_markup:{force_reply:true,selective:true,input_field_placeholder:clip(ask.question.placeholder??'답변을 입력하세요',64)}}));
   ask.promptId=String(z.object({message_id:z.number().int()}).loose().parse(sent).message_id);
   return;
  }
  await answer('답변을 보냈습니다.');
 }

 /** The buttons of a question: one per choice; several-choice questions as toggles with 완료; a typed answer through ForceReply. */
 #keyboard(ask:PendingChatAsk){
  const options=ask.question.options??[],kind=options.length?ask.question.kind:'text',id=(action:string)=>'a:'+ask.token+':'+action;
  const rows:({text:string;callback_data:string}|{text:string;url:string})[][]=[];
  if(kind==='single')for(const [index,option] of options.entries())rows.push([{text:clip(oneLine(option.label),60),callback_data:id('o'+index)}]);
  if(kind==='multi'){
   for(const [index,option] of options.entries())rows.push([{text:(ask.selected.includes(index)?'☑️ ':'⬜ ')+clip(oneLine(option.label),56),callback_data:id('t'+index)}]);
   rows.push([{text:'✅ 완료'+(ask.selected.length?' ('+ask.selected.length+')':''),callback_data:id('d')}]);
  }
  if(ask.question.automation?.ownerOnly&&ask.question.automation.reviewUrl)rows.push([{text:'소유자 승인 열기',url:ask.question.automation.reviewUrl}]);
  if(!ask.question.automation&&(kind==='text'||ask.question.allowOther))rows.push([{text:kind==='text'?'✏️ 답변 입력':permissionCardChoices(ask.question)?'✏️ 이유 적고 거절':'✏️ 직접 입력',callback_data:id('x')}]);
  return rows;
 }
 #askBody(ask:PendingChatAsk){return this.#askContent(ask).text;}
 /**
  * The question message. A confirmation card shows its call in a <pre> block; one that would pass Telegram's 4096 characters keeps
  * the start of the input (`cut`) and the whole goes along as a file (postAsk).
  */
 #askContent(ask:PendingChatAsk):{text:string;cut:boolean}{
  const options=ask.question.options??[],kind=options.length?ask.question.kind:'text',call=ask.question.call;
  const hint=kind==='single'?'아래에서 하나를 고르세요.':kind==='multi'?'여러 개를 고른 뒤 완료를 누르세요.':'아래 버튼을 눌러 답을 입력하세요.';
  let text=askText(ask.question,hint);
  if((!call&&!ask.question.automation)||telegramHtml(text).length<=telegramAskMax)return {text,cut:false};
  let max=call?.input.length??ask.question.automation?.details.length??0;
  do{max=Math.floor(max*0.8);text=askText(ask.question,hint,max);}while(max>0&&telegramHtml(text).length>telegramAskMax);
  return {text,cut:true};
 }
 /** Sends a text file (a confirmation card's whole call, command.txt) silently below the card. */
 async #document(connection:Connection,target:ChatTarget,name:string,content:string){
  const base=(this.options.apiBase??'https://api.telegram.org').replace(/\/+$/,''),fetcher=this.options.fetch??fetch;
  const form=new FormData();
  form.set('chat_id',target.chatId);
  if(target.threadId)form.set('message_thread_id',target.threadId);
  form.set('disable_notification','true');
  form.set('document',new Blob([connection.redact(content)],{type:'text/plain;charset=utf-8'}),name);
  const response=await fetcher(base+'/bot'+connection.token+'/sendDocument',{method:'POST',body:form,redirect:'error',signal:AbortSignal.any([connection.controller.signal,AbortSignal.timeout(30_000)])});
  const parsed=Reply.safeParse(await response.json().catch(()=>null));
  if(!parsed.success||!parsed.data.ok)throw new TelegramError(parsed.success?parsed.data.error_code??response.status:response.status,'sendDocument failed');
  return z.object({message_id:z.number().int()}).loose().safeParse((parsed.data as {result?:unknown}).result).data?.message_id;
 }

 // --- ChatTransport ---
 signal(){return this.#connection?.controller.signal??AbortSignal.abort();}
 redact(text:string){return this.#connection?.redact(text)??text;}
 report(message:string){this.#report(message);}
 lane(chatId:string){
  const signal=this.signal();
  let lane=this.#lanes.get(chatId);
  if(!lane||lane.signal!==signal){
   lane=new ChatLane(this.options.editGapMs??1_000,signal,chatId.startsWith('-')?this.options.groupWindow??{limit:20,ms:60_000}:undefined);
   this.#lanes.set(chatId,lane);
  }
  return lane;
 }
 #where(target:ChatTarget){return {chat_id:target.chatId,...target.threadId?{message_thread_id:Number(target.threadId)}:{}};}
 /** Sends HTML; when Telegram cannot parse it, the same text goes out plain. */
 async #html(connection:Connection,method:'sendMessage'|'editMessageText',body:Record<string,unknown>,markdown:string,mention='',signal?:AbortSignal){
  const options=signal?{signal}:{};
  try{return await this.#call(connection,method,{...body,text:mention+telegramHtml(markdown),parse_mode:'HTML',link_preview_options:{is_disabled:true}},options);}
  catch(error){
   if(!(error instanceof TelegramError)||error.code!==400||!/parse entities|can't parse|unsupported start tag|can't find end/i.test(error.message))throw error;
   return this.#call(connection,method,{...body,text:clip(markdown,4096),link_preview_options:{is_disabled:true}},options);
  }
 }
 #retryButton(id?:string){
  return id&&/^\d{1,12}$/.test(id)?{reply_markup:{inline_keyboard:[[{text:retryLabel,callback_data:'r:'+id}]]}}:{};
 }
 async send(target:ChatTarget,markdown:string,options:ChatSendOptions={}){
  const connection=this.#live(),retry=this.#retryButton(options.retry);
  const sent=await this.#html(connection,'sendMessage',{...this.#where(target),...options.replyTo?{reply_parameters:{message_id:Number(options.replyTo),allow_sending_without_reply:true}}:{},...options.silent?{disable_notification:true}:{},...retry},markdown,this.#mention(target,options.mentionUserId),options.signal);
  return String(z.object({message_id:z.number().int()}).loose().parse(sent).message_id);
 }
 async edit(target:ChatTarget,messageId:string,markdown:string,options:Pick<ChatSendOptions,'retry'|'signal'>={}){
  const connection=this.#live();
  try{await this.#html(connection,'editMessageText',{chat_id:target.chatId,message_id:Number(messageId),...this.#retryButton(options.retry)},markdown,'',options.signal);}
  catch(error){if(error instanceof TelegramError&&error.code===400&&/message to edit not found/i.test(error.message))throw new DeliveryMessageMissing();if(!(error instanceof TelegramError&&/not modified/i.test(error.message)))throw error;}
 }
 /** Deletes a message the bot sent (a live view that moved below an intermediate reply). */
 async remove(target:ChatTarget,messageId:string){
  try{await this.#call(this.#live(),'deleteMessage',{chat_id:target.chatId,message_id:Number(messageId)});}
  catch(error){if(!(error instanceof TelegramError&&error.code===400&&/message to delete not found/i.test(error.message)))throw error;}
 }
 react(target:ChatTarget,messageId:string,state:ReactionState){this.reactions.set(target,messageId,state);}
 reacted(target:ChatTarget,messageId:string){return this.reactions.settled(target,messageId);}
 async typing(target:ChatTarget){await this.#call(this.#live(),'sendChatAction',{...this.#where(target),action:'typing'});}
 #mention(target:ChatTarget,userId?:string){
  return !target.dm&&userId&&/^\d{1,20}$/.test(userId)?'<a href="tg://user?id='+userId+'">답변 요청</a>\n':'';
 }
 async postAsk(ask:PendingChatAsk){
  const connection=this.#live(),content=this.#askContent(ask);
  const sent=await this.#html(connection,'sendMessage',{...this.#where(ask.target),reply_markup:{inline_keyboard:this.#keyboard(ask)}},content.text,this.#mention(ask.target,ask.requesterId));
  const id=String(z.object({message_id:z.number().int()}).loose().parse(sent).message_id);
  // The whole call when the card could not hold it: a file under the card.
  const full=ask.question.automation?.details??ask.question.call?.input;
  if(content.cut&&full)await this.#document(connection,ask.target,ask.question.automation?'automation.txt':callFileName,full).then(file=>{if(file!==undefined)ask.fileId=String(file);}).catch(()=>this.#report('확인 카드의 전체 입력을 파일로 보내지 못했습니다.'));
  return id;
 }
 async publishAsk(ask:PendingChatAsk,signal:AbortSignal){
  try{await this.#html(this.#live(),'editMessageText',{chat_id:ask.target.chatId,message_id:Number(ask.messageId),reply_markup:{inline_keyboard:this.#keyboard(ask)}},this.#askContent(ask).text,this.#mention(ask.target,ask.requesterId),signal);}
  catch(error){if(error instanceof TelegramError&&error.code===400&&/message to edit not found/i.test(error.message))throw new DeliveryMessageMissing();if(!(error instanceof TelegramError&&/not modified/i.test(error.message)))throw error;}
 }
 async updateAsk(ask:PendingChatAsk,change:{answer?:string;note?:string}){
  const connection=this.#live();
  if(!ask.messageId)return;
  if(change.answer===undefined&&change.note===undefined){await this.#call(connection,'editMessageReplyMarkup',{chat_id:ask.target.chatId,message_id:Number(ask.messageId),reply_markup:{inline_keyboard:this.#keyboard(ask)}});return;}
  const body=this.#askBody(ask).replace(/\n-# [^\n]*$/,'')+'\n'+(change.answer!==undefined?'✅ **답변:** '+change.answer:'-# '+change.note);
  await this.#html(connection,'editMessageText',{chat_id:ask.target.chatId,message_id:Number(ask.messageId),reply_markup:{inline_keyboard:[]}},body).catch(error=>{if(!(error instanceof TelegramError&&/not modified/i.test(error.message)))throw error;});
 }
 /** The conversation a session ref ('telegram:<chat>[:<topic>]') stands for. */
 #targetOf(ref:string):ChatTarget|null{
  const match=/^telegram:(-?\d{1,20})(?::(\d{1,12}))?$/.exec(ref);
  if(!match)return null;
  const chatId=match[1]!,title=this.#config.allowedChats.find(item=>item.chatId===chatId)?.title;
  return {chatId,threadId:match[2],ref,dm:!chatId.startsWith('-'),...title?{chatName:title}:{}};
 }
}

/** Longest question message (Telegram HTML) before a confirmation card's call is cut and sent as a file (Telegram allows 4096). */
const telegramAskMax=4000;

export function registerTelegramChannelRoutes(app:FastifyInstance,{telegram,auth}:{telegram:TelegramChannelService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}):void{
 const authorize=async(request:FastifyRequest,mutation:boolean)=>{
  const denied=()=>new AppError('forbidden','소유자만 Telegram 연결을 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get('/api/native-agent/telegram',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,false);return telegram.status();});
 app.put('/api/native-agent/telegram',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,true);return telegram.update(request.body);});
 app.post('/api/native-agent/telegram/test',async(request,reply)=>{reply.header('cache-control','no-store');await authorize(request,true);return telegram.test(request.body??{});});
}
