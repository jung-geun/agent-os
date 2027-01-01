import {observedNow,type MessengerDiscovery} from './messenger-projects.ts';
import {DeliveryMessageMissing} from './channel-delivery.ts';
import {safety} from './safety-runtime.ts';
import {readInterimSettings} from './interim-messages.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {nativeAttachmentLimits,nativeImageTypes} from '@agent-os/contracts/native-agent';
import {permissionChoice,permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {NativeSlackChannel,NativeSlackStatus,NativeSlackTestRequest,NativeSlackUpdate,SlackUserId,type NativeChatTest} from '@agent-os/contracts/native-chat-channels';
import type {PrivateStore} from './config.ts';
import type {NativeChannelGateway} from './native-channel.ts';
import {sniffImage,type IncomingAttachment} from './native-attachments.ts';
import {documentBytesMatch,documentFormatOf,unsupportedFileNotice} from './native-documents.ts';
import {type ChatSendOptions,type AskAction,askText,automatedSender,ChatCore,ChatLane,ChatSightings,type ChatTarget,type ChatTransport,chunkMarkdown,connectionStateLabels,managerProblem,savedManagers,type PendingChatAsk,type ReactionState,readLimited,redactor,SerialQueue,settingsProblem,slackMrkdwn,StateReactions} from './channel-common.ts';
import {pairedMessage,pairingFullMessage,pairingMessage,type ChannelPairing} from './channel-pairing.ts';
import {clip,oneLine} from './discord-live.ts';
import {ChatCatchUpLog,ChatFailures,readChatHistorySettings,retryLabel,retryStamp} from './chat-retry.ts';
import {SlackHistory,slackCatchUp} from './slack-history.ts';

/*
 * Slack as a chat channel of the native agent, through Socket Mode: no public URL. Written against Slack's documentation
 * (checked 2026-12) with Node's fetch and the `ws` package already in the dependencies, without the Slack SDK:
 *
 * - Socket Mode — https://docs.slack.dev/apis/events-api/using-socket-mode
 *   apps.connections.open (app-level token xapp-…, connections:write, sent in the Authorization header) gives a temporary wss URL —
 *   https://docs.slack.dev/reference/methods/apps.connections.open . Slack says `hello`, then sends envelopes
 *   {envelope_id,type:'events_api'|'interactive'|'slash_commands',payload}; each is acknowledged at once with {envelope_id}
 *   (unacknowledged events are sent again: deduplicated by event_id). `disconnect` (reason warning / refresh_requested /
 *   link_disabled) is answered by opening a new connection; connections refresh every few hours. A lost socket reconnects with
 *   backoff (0.5 s doubling to 30 s); a ping every 30 s finds a dead one.
 * - Events API: message.im (im:history) — https://docs.slack.dev/reference/events/message.im ; app_mention (app_mentions:read) —
 *   https://docs.slack.dev/reference/events/app_mention ; message.channels (channels:history; message.groups/groups:history for
 *   private channels). A mention that arrives both as message and as app_mention is handled once (channel + ts).
 * - Web API, form-encoded POST with the bot token (xoxb-…) as Bearer: chat.postMessage (chat:write, about one message per second
 *   per channel) — https://docs.slack.dev/reference/methods/chat.postMessage ; chat.update (Tier 3) —
 *   https://docs.slack.dev/reference/methods/chat.update ; chat.delete, chat.postEphemeral; reactions.add/remove (reactions:write) —
 *   https://docs.slack.dev/reference/methods/reactions.add ; users.info (users:read); files.info (files:read); auth.test.
 *   HTTP 429 / `ratelimited` waits out Retry-After (up to three times).
 * - Messages are Block Kit section blocks of mrkdwn, at most 3000 characters each —
 *   https://docs.slack.dev/reference/block-kit/blocks/section-block — with the text also as `text` for notifications; tables
 *   become code blocks (discord-tables.ts). ask_user choices are buttons (text ≤ 75 characters) —
 *   https://docs.slack.dev/reference/block-kit/block-elements/button-element — whose clicks come as `interactive` block_actions.
 *   (Slack also accepts `markdown_text` since 2025; it is not used because it cannot carry the question buttons.)
 * - Pictures (and audio clips): GET url_private_download with the bot token (files:read) —
 *   https://docs.slack.dev/messaging/working-with-files — only for Slack-hosted files (remote files are skipped) and only to
 *   https://files.slack.com, following redirects by hand without the token for any other host, as that page now requires.
 * - Slack bots have no typing indicator: the owner's message gets :eyes: → :hourglass: (working) → :white_check_mark:/:x:, and the
 *   live progress message is edited in place (channel-common.ts).
 *
 * Where it talks: allowed users in a DM with the bot, and in the channels the owner allowed (there only when the bot is mentioned,
 * unless the channel says otherwise; replies go in a thread under the message, and the bot keeps answering that thread without a
 * mention). Conversations are stored like Telegram's: external ref 'slack:<channel>[:<thread_ts>]'. Commands are typed as text like
 * in Telegram (/new, /resume, /stop … — Slack itself treats a message starting with "/" as a slash command, so register the slash
 * command /agentos (text "new", "resume …") or start the message with a space or the bot's mention).
 */

const configFile='native-slack.json',botTokenFile='native-slack-bot-token',appTokenFile='native-slack-app-token',managersFile='native-slack-managers.json',seenFile='native-slack-seen.json';
const Config=z.object({enabled:z.boolean(),allowedUserIds:z.array(SlackUserId).max(20),allowedChannels:z.array(NativeSlackChannel).max(50).default([])});
type Config=z.infer<typeof Config>;
/** Emoji names of the state reactions. */
export const slackReactions:Record<ReactionState,string>={read:'eyes',queued:'inbox_tray',working:'hourglass',succeeded:'white_check_mark',failed:'x',cancelled:'no_entry_sign',interrupted:'warning'};
/** Bot scopes the channel uses (users:read for names; channels:history for allowed channels). */
export const slackBotScopes=['chat:write','im:history','app_mentions:read','channels:history','reactions:write','files:read','users:read'] as const;
const strangerNote=(id:string)=>'이 봇은 허용된 사용자만 쓸 수 있습니다. AgentOS 소유자에게 이 Slack 사용자 ID를 알려 주세요: '+id;
const tsPattern=/^\d{1,12}\.\d{1,8}$/;
/** Characters of Markdown per section block (its mrkdwn may grow by escaping; a section is at most 3000). */
const sectionMarkdown=2600,sectionMax=3000;

const SlackFile=z.object({id:z.string().max(40),name:z.string().max(300).optional(),title:z.string().max(300).optional(),mimetype:z.string().max(200).optional(),filetype:z.string().max(50).optional(),size:z.number().optional(),
 url_private:z.string().max(3000).optional(),url_private_download:z.string().max(3000).optional(),mode:z.string().max(50).optional(),is_external:z.boolean().optional(),subtype:z.string().max(50).optional()}).loose();
type SlackFile=z.infer<typeof SlackFile>;
const SlackEvent=z.object({type:z.string(),subtype:z.string().optional(),user:z.string().max(40).optional(),bot_id:z.string().optional(),app_id:z.string().optional(),text:z.string().max(40000).optional(),
 ts:z.string().regex(tsPattern),thread_ts:z.string().regex(tsPattern).optional(),channel:z.string().max(40),channel_type:z.string().optional(),team:z.string().max(40).optional(),files:z.array(SlackFile).max(20).optional()}).loose();
type SlackEvent=z.infer<typeof SlackEvent>;
const Envelope=z.object({type:z.string(),envelope_id:z.string().max(200).optional(),payload:z.unknown().optional(),reason:z.string().optional()}).loose();
const EventCallback=z.object({type:z.literal('event_callback'),event_id:z.string().max(100).optional(),team_id:z.string().optional(),event:z.unknown()}).loose();
const BlockActions=z.object({type:z.literal('block_actions'),user:z.object({id:z.string().max(40),name:z.string().optional(),username:z.string().optional()}).loose(),
 channel:z.object({id:z.string().max(40)}).loose().optional(),container:z.object({channel_id:z.string().optional(),message_ts:z.string().optional(),thread_ts:z.string().optional()}).loose().optional(),
 message:z.object({ts:z.string(),thread_ts:z.string().optional()}).loose().optional(),actions:z.array(z.object({action_id:z.string().max(255),value:z.string().max(2000).optional(),action_ts:z.string().optional()}).loose()).max(5)}).loose();
const SlashCommand=z.object({command:z.string().max(100),text:z.string().max(4000).default(''),user_id:z.string().max(40),user_name:z.string().optional(),channel_id:z.string().max(40),channel_name:z.string().optional(),team_id:z.string().optional(),trigger_id:z.string().max(200).optional()}).loose();
type SlashCommand=z.infer<typeof SlashCommand>;
const AuthTest=z.object({user_id:z.string(),bot_id:z.string().optional(),user:z.string().optional(),team:z.string().optional(),team_id:z.string().optional()}).loose();
const UserInfo=z.object({user:z.object({id:z.string(),name:z.string().optional(),real_name:z.string().optional(),is_bot:z.boolean().optional(),profile:z.object({display_name:z.string().optional(),real_name:z.string().optional()}).loose().optional()}).loose()}).loose();

export class SlackError extends Error {constructor(readonly code:string,readonly status:number,message?:string){super(message??code);}}
const fatalAuth=new Set(['invalid_auth','not_authed','account_inactive','token_revoked','token_expired','not_allowed_token_type','missing_scope']);
type Connection={botToken:string;appToken:string;controller:AbortController;botUserId:string|null;botId:string|null;teamId:string|null;teamName:string|null;redact:(value:string)=>string;/** Read what was missed on the next hello (a new connection, or after the socket was lost). */catchUp?:boolean};
type Person={name:string;username:string|null;at:number};

/** Markdown as section texts of at most 3000 characters (code blocks and tables kept whole where they fit). */
export function slackSections(markdown:string,size=sectionMarkdown):string[]{
 return chunkMarkdown(markdown,size).flatMap(chunk=>{
  const text=slackMrkdwn(chunk);
  if(text.length<=sectionMax)return [text];
  // Much escaping (&, <, >) made it longer than a section: split that part smaller.
  return size>400?slackSections(chunk,Math.floor(size/2)):[clip(text,sectionMax)];
 });
}
/** What a Slack message's text says, as plain text: mentions, channels and links in words, entities decoded, the bot's mention dropped. */
export function slackPlain(text:string,botUserId?:string|null){
 return text
  .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g,(_all,id:string,label?:string)=>id===botUserId?'':'@'+(label||id))
  .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g,(_all,id:string,label?:string)=>'#'+(label||id))
  .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g,'@$1')
  .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g,(_all,label?:string)=>label??'@group')
  .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g,(_all,url:string,label:string)=>label===url.replace(/^mailto:/,'')?label:label+' ('+url+')')
  .replace(/<((?:https?|mailto):[^>]+)>/g,'$1')
  .replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&')
  .replace(/[ \t]{2,}/g,' ').trim();
}

export class SlackChannelService implements ChatTransport {
 readonly platform='slack' as const;
 /** A message carries several section blocks; a live view is one. */
 readonly limits={message:10_000,live:sectionMarkdown};
 #config:Config={enabled:false,allowedUserIds:[],allowedChannels:[]};
 #managers:string[]=[];
 #botToken:string|undefined;
 #appToken:string|undefined;
 #state:'off'|'connecting'|'ready'|'error'='off';
 #botName:string|null=null;
 #teamName:string|null=null;
 #error:string|null=null;
 #warning:string|null=null;
 #connection:Connection|undefined;
 #socket:WebSocket|undefined;
 readonly #serial=new SerialQueue();
 #loaded=false;
 #closed=false;
 #recent=new Set<string>();
 #events=new Set<string>();
 #messengerProjects?:MessengerDiscovery;
 #projectReads=new Map<string,number>();
 connectMessengerProjects(service:MessengerDiscovery){this.#messengerProjects=service;if(this.#connection)this.#discoverAllowed(this.#connection);}
 #projectAddress(connection:Connection,channelId:string){
  if(!this.#messengerProjects||!connection.teamId||!connection.botUserId||!/^([CG])[A-Z0-9]+$/.test(channelId)||!this.#config.allowedChannels.some(rule=>rule.channelId===channelId))return null;
  return {platform:'slack' as const,connectorId:connection.botId??connection.botUserId,teamId:connection.teamId,channelId};
 }
 #discoverAllowed(connection:Connection){
  if(!this.#messengerProjects)return;
  for(const rule of this.#config.allowedChannels)void this.#discoverChannel(connection,rule.channelId).catch(error=>this.options.onError?.(error));
 }
 async #discoverChannel(connection:Connection,channelId:string,eventName?:string){
  const service=this.#messengerProjects,address=this.#projectAddress(connection,channelId);
  if(!service||!address||connection.controller.signal.aborted)return;
  const observedAt=observedNow(),generation=(this.#projectReads.get(channelId)??0)+1;this.#projectReads.set(channelId,generation);
  let name=eventName;
  if(!name){
   const info=await this.#api(connection,'conversations.info',{channel:channelId}).catch(async error=>{
    if(error instanceof SlackError&&error.code==='channel_not_found'&&this.#projectReads.get(channelId)===generation)await service.gone(address,observedAt);
    return null;
   });
   const parsed=z.object({channel:z.object({name:z.string(),is_channel:z.boolean().optional(),is_group:z.boolean().optional(),is_im:z.boolean().optional(),is_mpim:z.boolean().optional(),is_archived:z.boolean().optional()})}).safeParse(info);
   if(!parsed.success)return;
   const channel=parsed.data.channel;
   if(channel.is_im||channel.is_mpim||(!channel.is_channel&&!channel.is_group))return;
   if(channel.is_archived){if(this.#projectReads.get(channelId)===generation)await service.gone(address,observedAt);return;}
   name=channel.name;
  }
  if(this.#projectReads.get(channelId)===generation&&!connection.controller.signal.aborted&&this.#projectAddress(connection,channelId))await service.seen({...address,name,category:connection.teamName??'Slack',observedAt});
 }
 #projectEvent(connection:Connection,raw:unknown){
  if(!this.#messengerProjects)return;
  const parsed=z.object({type:z.string(),channel:z.union([z.string(),z.object({id:z.string(),name:z.string().optional()})])}).safeParse(raw);
  if(!parsed.success)return;
  const {type,channel}=parsed.data,channelId=typeof channel==='string'?channel:channel.id;
  const address=this.#projectAddress(connection,channelId);
  if(!address)return;
  if(/^(channel|group)_(deleted|archive)$/.test(type)){
   this.#projectReads.set(channelId,(this.#projectReads.get(channelId)??0)+1);
   void this.#messengerProjects.gone(address).catch(error=>this.options.onError?.(error));
  }else if(/^(channel|group)_(created|rename|unarchive)$/.test(type)){
   void this.#discoverChannel(connection,channelId,channelId.startsWith('C')&&typeof channel!=='string'?channel.name:undefined).catch(error=>this.options.onError?.(error));
  }
 }

 /** Channel threads the bot answers (refs): it keeps answering them without a mention. */
 #threads=new Set<string>();
 #people=new Map<string,Person>();
 #lanes=new Map<string,ChatLane>();
 #reactLanes=new Map<string,ChatLane>();
 #unresumed:(()=>void)|undefined;
 /** Stops showing messages sent to this platform's conversations from outside it (ChatCore.outside). */
 #unoutside:(()=>void)|undefined;
 #unpaired:(()=>void)|undefined;
 /** Socket connections opened so far (tests and status). */
 connections=0;
 readonly core:ChatCore;
 #deliveryWake:(()=>void)|undefined;
 readonly sightings:ChatSightings;
 readonly reactions:StateReactions;
 /** Failed messages (retry button, /retry), messages accepted per channel (catch-up) and the history for chat_history (slack-history.ts). */
 readonly failures:ChatFailures;
 readonly #seen:ChatCatchUpLog;
 readonly history:SlackHistory;

 /**
  * `apiBase`: the Web API root (tests use a local fake; then the socket URL and file hosts it names are trusted too). `fileOrigins`:
  * where the bot token may be sent with a file download (default https://files.slack.com). `editGapMs`: least time between two
  * requests in one channel (default 1.1 s). `pingMs`: socket heartbeat. `pairing`: codes for people who are not allowed yet.
  */
 constructor(readonly store:PrivateStore,readonly agent:NativeChannelGateway,readonly options:{fetch?:typeof fetch;apiBase?:string;fileOrigins?:string[];onError?:(error:unknown)=>void;editGapMs?:number;liveTickMs?:number;reactionGapMs?:number;pingMs?:number;backoffMs?:number;pairing?:ChannelPairing;/** Generation mode (control-generation.ts): stopped until start() — only the leader generation polls/connects; a settings save meanwhile only saves. */startStopped?:boolean}={}){
  this.failures=new ChatFailures(store,'native-slack-failures.json');
  this.#seen=new ChatCatchUpLog(store,'native-slack-seen.json');
  this.history=new SlackHistory({
   down:()=>this.#closed||this.#state!=='ready'||!this.#connection?'Slack에 연결되어 있지 않습니다.':null,
   botUserId:()=>this.#connection?.botUserId??null,botId:()=>this.#connection?.botId??null,
   api:(method,params,signal)=>{const connection=this.#live();return this.#request(connection.botToken,method,params,{signal:AbortSignal.any([connection.controller.signal,...signal?[signal]:[]])}).then(result=>result.data);},
   person:userId=>this.#person(this.#live(),userId),
   allowedChannel:chatId=>this.#config.allowedChannels.some(item=>item.channelId===chatId),
   dmOf:userId=>this.#seen.dmOf(userId),
   download:(url,limit)=>this.#download(this.#live(),url,limit),
   plain:text=>slackPlain(text,this.#connection?.botUserId),
  });
  this.core=new ChatCore(agent,this,{askStore:store,liveTickMs:options.liveTickMs,...options.pairing?{pairing:{service:options.pairing,isManager:userId=>this.isManager(userId)}}:{},failures:this.failures,interim:async()=>(await readInterimSettings(store)).channels,retry:(target,messageId,user)=>this.#retry(target,messageId,user.id)});
  this.sightings=new ChatSightings(store,seenFile);
  this.reactions=new StateReactions({
   apply:async(target,messageId,previous,next)=>{
    const connection=this.#live();
    if(previous)await this.#api(connection,'reactions.remove',{channel:target.chatId,timestamp:messageId,name:slackReactions[previous]}).catch(()=>undefined);
    return this.#api(connection,'reactions.add',{channel:target.chatId,timestamp:messageId,name:slackReactions[next]}).then(()=>true,error=>{
     if(error instanceof SlackError&&error.code==='already_reacted')return true;
     if(error instanceof SlackError){this.#report('Slack 반응을 달지 못했습니다('+error.code+'). 이 채널에서는 반응 대신 글로 알립니다.');return false;}
     throw error;
    });
   },
   lane:chatId=>{let lane=this.#reactLanes.get(chatId);const signal=this.signal();if(!lane||lane.signal!==signal){lane=new ChatLane(this.options.reactionGapMs??300,signal);this.#reactLanes.set(chatId,lane);}return lane;},
   report:message=>this.#report(message),signal:()=>this.signal(),
  });
  this.#closed=options.startStopped===true;
  if(!this.#closed)this.#pair();
 }
 /** Pairing approvals add users here while the service runs (one leader generation at a time). */
 #pair(){
  this.#unpaired??=this.options.pairing?.register('slack',{allow:userId=>this.allowUser(userId),isAllowed:userId=>this.#config.allowedUserIds.includes(userId),
   notify:async request=>{const connection=this.#connection;if(connection)await this.#api(connection,'chat.postMessage',{channel:request.userId,text:pairedMessage});}});
 }

 status():NativeSlackStatus{
  return {enabled:this.#config.enabled,botTokenSet:!!this.#botToken,appTokenSet:!!this.#appToken,allowedUserIds:[...this.#config.allowedUserIds],managerUserIds:[...this.#managers],allowedChannels:this.#config.allowedChannels.map(item=>({...item})),
   state:this.#state,botName:this.#botName,teamName:this.#teamName,error:this.#error,warning:this.#warning,sightings:this.sightings.list(this.#config.allowedUserIds,this.#config.allowedChannels.map(item=>item.channelId))};
 }
 isManager(userId:string){return this.#config.allowedUserIds.includes(userId)&&this.#managers.includes(userId);}
 check(input:unknown):string|null{
  const parsed=NativeSlackUpdate.safeParse(input);
  if(!parsed.success)return settingsProblem('Slack',parsed.error);
  const {botToken,appToken}=this.#nextTokens(parsed.data);
  if(parsed.data.enabled&&(!botToken||!appToken))return 'Slack 연결을 켜려면 봇 토큰(xoxb-)과 앱 토큰(xapp-)이 모두 필요합니다.';
  return managerProblem(parsed.data.allowedUserIds,parsed.data.managerUserIds??this.#managers.filter(id=>parsed.data.allowedUserIds.includes(id)));
 }
 idle(timeoutMs=30_000){return this.core.idle(timeoutMs);}
 #nextTokens(input:z.infer<typeof NativeSlackUpdate>){
  return {botToken:input.clearTokens?undefined:input.botToken??this.#botToken,appToken:input.clearTokens?undefined:input.appToken??this.#appToken};
 }

 update(input:unknown):Promise<NativeSlackStatus>{
  return this.#serial.run(async()=>{
   const parsed=NativeSlackUpdate.safeParse(input);
   if(!parsed.success)throw new AppError('invalid_input','Slack 연결 설정을 확인하세요: '+parsed.error.issues.slice(0,2).map(issue=>issue.message).join('; '),422);
   // A stopped service (another generation leads, or Control is closing) saves the settings without connecting; start() reads them.
   try{await this.#load();}catch{throw new AppError('service_unavailable','Slack 연결 설정을 읽지 못했습니다.',503);}
   const {enabled,allowedUserIds}=parsed.data,{botToken,appToken}=this.#nextTokens(parsed.data);
   if(enabled&&(!botToken||!appToken))throw new AppError('invalid_input','Slack 연결을 켜려면 봇 토큰(xoxb-)과 앱 토큰(xapp-)이 모두 필요합니다.',422);
   const channels=parsed.data.allowedChannels??this.#config.allowedChannels;
   if(new Set(channels.map(item=>item.channelId)).size!==channels.length)throw new AppError('invalid_input','같은 채널이 두 번 들어 있습니다.',422);
   if(channels.some(item=>item.channelId.startsWith('D')))throw new AppError('invalid_input','채널 ID는 C 또는 G로 시작합니다. DM은 허용한 사용자라면 따로 추가하지 않아도 됩니다.',422);
   const managers=[...new Set(parsed.data.managerUserIds??this.#managers.filter(id=>allowedUserIds.includes(id)))];
   const stray=managerProblem(allowedUserIds,managers);
   if(stray)throw new AppError('invalid_input',stray,422);
   const config:Config={enabled,allowedUserIds:[...new Set(allowedUserIds)],allowedChannels:channels.map(item=>({...item,name:item.name??this.#config.allowedChannels.find(known=>known.channelId===item.channelId)?.name??null}))};
   try{
    if(botToken!==this.#botToken)await this.store.set(botTokenFile,botToken??'');
    if(appToken!==this.#appToken)await this.store.set(appTokenFile,appToken??'');
    await this.store.set(managersFile,JSON.stringify(managers));
    await this.store.set(configFile,JSON.stringify(config));
   }catch{this.#loaded=false;throw new AppError('service_unavailable','Slack 연결 설정을 저장하지 못했습니다.',503);}
   const reconnect=enabled!==this.#config.enabled||botToken!==this.#botToken||appToken!==this.#appToken||!this.#connection&&enabled;
   const connection=this.#connection,service=this.#messengerProjects;
   if(connection&&service)for(const channel of this.#config.allowedChannels)if(!enabled||!channels.some(rule=>rule.channelId===channel.channelId)){
    const address=this.#projectAddress(connection,channel.channelId);
    if(address){this.#projectReads.set(channel.channelId,(this.#projectReads.get(channel.channelId)??0)+1);void service.gone(address).catch(error=>this.options.onError?.(error));}
   }
   this.#config=config;
   if(enabled&&!reconnect&&connection&&this.#state==='ready')this.#discoverAllowed(connection);
   this.#managers=managers;this.#botToken=botToken;this.#appToken=appToken;
   // Lists alone change without dropping the connection (and the answers on their way).
   if(reconnect)this.#restart();
   return this.status();
  });
 }

 /** Pairing: adds an allowed user without reconnecting (at most 20). */
 allowUser(userId:string):Promise<void>{
  return this.#serial.run(async()=>{
   if(!SlackUserId.safeParse(userId).success)throw new AppError('invalid_input','Slack 사용자 ID가 아닙니다.',422);
   await this.#load();
   if(this.#config.allowedUserIds.includes(userId))return;
   if(this.#config.allowedUserIds.length>=20)throw new AppError('invalid_input','Slack 허용 사용자는 20명까지입니다. 설정에서 한 명을 뺀 뒤 승인하세요.',422);
   const config:Config={...this.#config,allowedUserIds:[...this.#config.allowedUserIds,userId]};
   await this.store.set(configFile,JSON.stringify(config));
   this.#config=config;
  });
 }

 /** "연결 테스트": the bot token with auth.test (and its scopes), the app token with apps.connections.open; nothing is saved. */
 async test(input:unknown):Promise<NativeChatTest>{
  const parsed=NativeSlackTestRequest.safeParse(input??{});
  if(!parsed.success)return {ok:false,detail:'토큰 형식이 올바르지 않습니다 (봇 토큰 xoxb-…, 앱 토큰 xapp-…).'};
  await this.#serial.idle();
  try{await this.#load();}catch{/* the saved tokens stay unknown */}
  const botToken=parsed.data.botToken??this.#botToken,appToken=parsed.data.appToken??this.#appToken;
  if(!botToken||!appToken)return {ok:false,detail:'봇 토큰(xoxb-)과 앱 토큰(xapp-)이 모두 필요합니다. Slack 앱 설정의 OAuth & Permissions와 Basic Information → App-Level Tokens에서 받으세요.'};
  const connection:Connection={botToken,appToken,controller:new AbortController(),botUserId:null,botId:null,teamId:null,teamName:null,redact:redactor([botToken,appToken])};
  const notes:string[]=[];let ok=true;
  try{
   const {data,response}=await this.#request(botToken,'auth.test',{},{signal:connection.controller.signal,timeoutMs:10_000});
   const me=AuthTest.parse(data);
   notes.push('봇 '+(me.user?'@'+me.user:me.user_id)+(me.team?' (워크스페이스 '+me.team+')':'')+'을 확인했습니다.');
   const missing=missingScopes(response);
   if(missing.length){ok=false;notes.push('⚠️ 봇 토큰에 없는 권한(scope): '+missing.join(', ')+' — OAuth & Permissions에서 추가하고 앱을 다시 설치하세요.');}
  }catch(error){
   return {ok:false,detail:error instanceof SlackError&&fatalAuth.has(error.code)?'Slack 봇 토큰이 올바르지 않습니다 ('+error.code+').':'Slack에 연결하지 못했습니다: '+connection.redact(error instanceof Error?error.message:String(error)).slice(0,300)};
  }
  try{
   await this.#request(appToken,'apps.connections.open',{},{signal:connection.controller.signal,timeoutMs:10_000});
   notes.push('앱 토큰으로 Socket Mode 연결 주소를 받았습니다.');
  }catch(error){
   ok=false;
   notes.push(error instanceof SlackError?'⚠️ 앱 토큰으로 Socket Mode에 연결할 수 없습니다 ('+error.code+'). Socket Mode를 켜고 connections:write 권한의 앱 토큰(xapp-)을 넣으세요.':'⚠️ Socket Mode 주소를 받지 못했습니다: '+connection.redact(error instanceof Error?error.message:String(error)).slice(0,200));
  }finally{connection.controller.abort();}
  if(this.#connection&&this.#connection.botToken===botToken)notes.push('지금 상태: '+connectionStateLabels[this.#state]+(this.#error?' — '+this.#error:''));
  return {ok,detail:notes.join('\n')};
 }

 /** Starts, also again after close (generation mode: the leader lease came back after a rollback); settings and shared files are read again. */
 start():Promise<void>{
  if(this.#closed){this.#closed=false;this.#loaded=false;void this.#seen.reload();void this.failures.reload();}
  this.#pair();
  this.#unresumed??=this.agent.onResumed?.(item=>{
   if(item.channel!=='discord'||!item.externalRef?.startsWith('slack:'))return;
   const target=this.#targetOf(item.externalRef.split('#')[0]!);
   if(target)void this.#whenReady().then(ready=>ready?this.core.follow(target,item.runId,item.notice??'🔄 AgentOS 업그레이드 후 멈췄던 작업을 이어서 진행합니다.'):undefined).catch(()=>{if(!this.#closed)this.#report('이어서 진행하는 작업을 Slack에 표시하지 못했습니다.');});
  });
  // A message for a Slack conversation sent from outside Slack (the web, an automation) is shown here, and its run followed.
  this.#unoutside??=this.agent.onOutside?.(item=>{
   if(item.channel!=='discord'||!item.externalRef.startsWith('slack:'))return;
   const target=this.#targetOf(item.externalRef);
   if(target)void this.#whenReady().then(ready=>ready?this.core.outside(target,item):undefined).catch(()=>{if(!this.#closed)this.#report('웹에서 보낸 메시지를 Slack에 표시하지 못했습니다.');});
  });
  return this.#serial.run(async()=>{
   if(this.#closed||this.#connection)return;
   try{await this.#load();}catch{this.#fail('Slack 연결 설정을 읽지 못했습니다.');return;}
   if(this.#config.enabled&&(!this.#botToken||!this.#appToken)){this.#fail('Slack 토큰이 설정되지 않았습니다.');return;}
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
  await Promise.all([this.sightings.flush(),this.failures.flush(),this.#seen.flush()]);
 }
 async #whenReady(){for(let waited=0;waited<120_000&&!this.#closed&&this.#state!=='ready';waited+=1_000)await delay(1_000,undefined,{ref:false});return this.#state==='ready'&&!this.#closed;}

 async #load(){
  if(this.#loaded)return;
  const [config,bot,app]=await Promise.all([this.store.get(configFile),this.store.get(botTokenFile),this.store.get(appTokenFile)]);
  if(config!==undefined)this.#config=Config.parse(JSON.parse(config));
  this.#botToken=bot?.trim()||undefined;this.#appToken=app?.trim()||undefined;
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
  this.#socket?.terminate();this.#socket=undefined;
 }
 #restart(){
  this.#stop();
  this.#state='off';this.#botName=this.#teamName=this.#error=this.#warning=null;
  if(this.#closed||!this.#config.enabled||!this.#botToken||!this.#appToken)return;
  this.#state='connecting';
  const connection:Connection={botToken:this.#botToken,appToken:this.#appToken,controller:new AbortController(),botUserId:null,botId:null,teamId:null,teamName:null,redact:redactor([this.#botToken,this.#appToken]),catchUp:true};
  this.#connection=connection;
  this.#deliveryWake=this.core.deliveryReady(ref=>this.#targetOf(ref),()=>this.#connection===connection&&this.#state==='ready');
  void this.#loop(connection);
 }
 #live(){const connection=this.#connection;if(!connection||this.#closed)throw new Error('Slack에 연결되어 있지 않습니다.');return connection;}

 /** One Web API call (form-encoded, objects as JSON) with its response; 429 is waited out up to three times. */
 async #request(token:string,method:string,params:Record<string,unknown>,options:{signal:AbortSignal;timeoutMs?:number}):Promise<{data:Record<string,unknown>;response:Response}>{
  const base=(this.options.apiBase??'https://slack.com/api').replace(/\/+$/,''),fetcher=this.options.fetch??fetch;
  const body=new URLSearchParams();
  for(const [key,value] of Object.entries(params))if(value!==undefined)body.set(key,typeof value==='string'?value:JSON.stringify(value));
  for(let attempt=0;;attempt++){
   const signal=AbortSignal.any([options.signal,AbortSignal.timeout(options.timeoutMs??15_000)]);
   const response=await fetcher(base+'/'+method,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/x-www-form-urlencoded; charset=utf-8'},body:body.toString(),redirect:'error',signal});
   const data=await response.json().catch(()=>null) as Record<string,unknown>|null;
   if(response.ok&&data?.ok===true)return {data,response};
   const code=typeof data?.error==='string'?data.error.slice(0,100):'http_'+response.status;
   const retry=Number(response.headers.get('retry-after')??NaN);
   if((response.status===429||code==='ratelimited')&&attempt<3&&Number.isFinite(retry)&&retry<=60){await delay(Math.max(50,Math.ceil(retry*1000)),undefined,{signal:options.signal});continue;}
   throw new SlackError(code,response.status,'Slack '+method+': '+code);
  }
 }
 async #api(connection:Connection,method:string,params:Record<string,unknown>={},options:{timeoutMs?:number;signal?:AbortSignal}={}):Promise<Record<string,unknown>>{
  return (await this.#request(connection.botToken,method,params,{signal:connection.controller.signal,...options})).data;
 }

 /** Keeps a Socket Mode connection open while this connection lives: auth.test once, then open, run, and reopen. */
 async #loop(connection:Connection){
  const {signal}=connection.controller;
  let attempts=0;
  while(!signal.aborted){
   let outcome:'refresh'|'disabled'|'lost'='lost';
   try{
    if(connection.botUserId===null){
     const {data,response}=await this.#request(connection.botToken,'auth.test',{},{signal});
     const me=AuthTest.parse(data);
     connection.botUserId=me.user_id;connection.botId=me.bot_id??null;connection.teamId=me.team_id??null;connection.teamName=me.team??null;
     this.#botName=me.user?'@'+me.user:me.user_id;this.#teamName=me.team??null;
     const missing=missingScopes(response);
     this.#warning=missing.length?'봇 토큰에 없는 권한(scope): '+missing.join(', ')+'. Slack 앱 설정에서 추가하고 다시 설치하세요.':null;
    }
    const opened=z.object({url:z.string().max(3000)}).loose().parse((await this.#request(connection.appToken,'apps.connections.open',{},{signal})).data);
    if(!this.#socketAllowed(opened.url))throw new Error('Slack이 알려 준 연결 주소가 Slack 주소가 아닙니다.');
    outcome=await this.#run(connection,opened.url,()=>{
     attempts=0;
     this.#discoverAllowed(connection);
     // A first connection, or one after the socket was lost: what allowed users wrote meanwhile is read back (slack.catchUp).
     if(connection.catchUp){connection.catchUp=false;void this.#catchUp(connection).catch(()=>{if(!signal.aborted)this.#report('Slack에서 놓친 메시지를 읽지 못했습니다.');});}
    });
   }catch(error){
    if(signal.aborted)return;
    if(error instanceof SlackError&&fatalAuth.has(error.code)){
     this.#fail(error.code==='not_allowed_token_type'?'Slack 앱 토큰(xapp-)과 봇 토큰(xoxb-)이 서로 바뀌었거나 잘못되었습니다.':'Slack 토큰이 올바르지 않습니다 ('+error.code+').');
     return;
    }
    const message='Slack에 연결하지 못했습니다'+(error instanceof SlackError?' ('+error.code+')':'')+'. 다시 시도합니다.';
    if(this.#error!==message)this.#report(message);
    this.#state='connecting';this.#error=message;
   }
   if(signal.aborted)return;
   if(outcome==='refresh'){this.#state='connecting';continue;}
   connection.catchUp=true;
   if(outcome==='disabled'){const message='Slack 앱의 Socket Mode가 꺼졌습니다. 앱 설정에서 Socket Mode를 켜세요.';if(this.#error!==message)this.#report(message);this.#state='error';this.#error=message;}
   else if(this.#state==='ready')this.#state='connecting';
   const base=this.options.backoffMs??500,wait=outcome==='disabled'?Math.max(30_000,base):Math.min(30_000,base*2**attempts);
   attempts=Math.min(attempts+1,8);
   await delay(wait,undefined,{signal}).catch(()=>undefined);
  }
 }
 /** The socket URL Slack handed out: wss on a slack.com host (a test API base trusts what its fake names). */
 #socketAllowed(url:string){
  try{const parsed=new URL(url);return this.options.apiBase?/^wss?:$/.test(parsed.protocol):parsed.protocol==='wss:'&&(parsed.hostname==='slack.com'||parsed.hostname.endsWith('.slack.com'));}catch{return false;}
 }

 /** One socket: acknowledges and dispatches envelopes until Slack asks to reconnect, the socket dies, or the connection ends. */
 #run(connection:Connection,url:string,onHello:()=>void):Promise<'refresh'|'disabled'|'lost'>{
  const {signal}=connection.controller;
  return new Promise(resolve=>{
   const ws=new WebSocket(url,{handshakeTimeout:15_000,maxPayload:8*1024*1024});
   this.#socket=ws;this.connections++;
   let done=false,alive=true;
   const finish=(why:'refresh'|'disabled'|'lost')=>{
    if(done)return;
    done=true;clearInterval(beat);signal.removeEventListener('abort',onAbort);
    if(this.#socket===ws)this.#socket=undefined;
    try{ws.terminate();}catch{/* already closed */}
    resolve(why);
   };
   const onAbort=()=>finish('lost');
   signal.addEventListener('abort',onAbort,{once:true});
   const beat=setInterval(()=>{if(!alive){finish('lost');return;}alive=false;try{ws.ping();}catch{finish('lost');}},this.options.pingMs??30_000);
   beat.unref?.();
   ws.on('pong',()=>{alive=true;});
   ws.on('close',()=>finish('lost'));
   ws.on('error',()=>finish('lost'));
   ws.on('message',data=>{
    alive=true;
    let envelope:z.infer<typeof Envelope>;
    try{envelope=Envelope.parse(JSON.parse(String(data)));}catch{return;}
    if(envelope.type==='hello'){this.#state='ready';this.#error=null;this.#deliveryWake?.();void this.core.restoreAsks();onHello();return;}
    if(envelope.type==='disconnect'){finish(envelope.reason==='link_disabled'?'disabled':'refresh');return;}
    if(!envelope.envelope_id)return;
    // Acknowledged first (Slack waits three seconds), then handled.
    const ack:Record<string,unknown>={envelope_id:envelope.envelope_id};
    try{
     if(envelope.type==='slash_commands'){const answer=this.#slashAnswer(connection,envelope.payload);if(answer)ack.payload={response_type:'ephemeral',text:answer};}
     ws.send(JSON.stringify(ack));
    }catch{/* the socket is closing; Slack sends it again */}
    try{
     if(envelope.type==='events_api')this.#event(connection,envelope.payload);
     else if(envelope.type==='interactive')this.#interactive(connection,envelope.payload);
     else if(envelope.type==='slash_commands')this.#slash(connection,envelope.payload);
    }catch{this.#report('Slack 이벤트를 처리하지 못했습니다.');}
   });
  });
 }

 #event(connection:Connection,payload:unknown){
  const callback=EventCallback.safeParse(payload);
  if(!callback.success)return;
  if(callback.data.event_id){
   if(this.#events.has(callback.data.event_id))return;
   this.#events.add(callback.data.event_id);
   if(this.#events.size>2000)this.#events.delete(this.#events.values().next().value!);
  }
  this.#projectEvent(connection,callback.data.event);
  const parsed=SlackEvent.safeParse(callback.data.event);
  if(!parsed.success||(parsed.data.type!=='message'&&parsed.data.type!=='app_mention'))return;
  this.#receive(connection,parsed.data,callback.data.team_id);
 }

 /** Who may talk where: an allowed user in a DM, or in an allowed channel (mentioning the bot, or in a thread it answers). */
 #receive(connection:Connection,event:SlackEvent,teamId?:string,hooks:{retry?:string;submitted?:()=>void}={}):boolean{
  if(connection.botUserId===null||!event.user||automatedSender({botId:event.bot_id,subtype:event.subtype,userId:event.user,selfId:connection.botUserId}))return false;
  if(event.subtype&&event.subtype!=='file_share'&&event.subtype!=='thread_broadcast')return false;
  const key=event.channel+':'+event.ts;
  if(!hooks.retry&&this.#recent.has(key))return false;
  const userId=event.user,chatId=event.channel,dm=event.channel_type==='im'||chatId.startsWith('D');
  const raw=event.text??'';
  const mentioned=event.type==='app_mention'||raw.includes('<@'+connection.botUserId+'>')||raw.includes('<@'+connection.botUserId+'|');
  // Someone not on the allow list is a guest only where slack.guestAccess lets them in (off by default: as before, refused).
  const guest=!this.#config.allowedUserIds.includes(userId)&&safety.admitGuest('slack',userId,dm||mentioned);
  if(!guest&&!this.#config.allowedUserIds.includes(userId)){
   if(!dm&&!mentioned)return false;
   this.#recent.add(key);
   void this.#stranger(connection,{userId,chatId,dm}).catch(()=>undefined);
   return false;
  }
  const threadId=dm?event.thread_ts:event.thread_ts??event.ts;
  const ref='slack:'+chatId+(threadId?':'+threadId:'');
  let rule:z.infer<typeof NativeSlackChannel>|undefined;
  if(!dm){
   rule=this.#config.allowedChannels.find(item=>item.channelId===chatId);
   if(!rule){
    if(mentioned){this.#recent.add(key);void this.sightings.observe({userId:chatId,name:'채널 '+chatId,place:'채널 '+chatId+' (허용되지 않은 채널)',chatId}).catch(()=>undefined);}
    return false;
   }
   if(rule.requireMention&&!mentioned&&!(event.thread_ts&&this.#threads.has(ref)))return false;
   this.#threads.add(ref);
   if(this.#threads.size>2000)this.#threads.delete(this.#threads.values().next().value!);
  }
  this.#recent.add(key);
  if(this.#recent.size>2000)this.#recent.delete(this.#recent.values().next().value!);
  // Thread replies are not read back by the catch-up (conversations.history lists top-level messages only).
  if(!guest&&(!event.thread_ts||event.thread_ts===event.ts))this.#seen.accepted(chatId,event.ts,{dm,userId});
  const target:ChatTarget={chatId,threadId,ref,dm,...rule?.name?{chatName:rule.name}:{},...(event.team??teamId??connection.teamId)?{teamId:event.team??teamId??connection.teamId!}:{},...connection.teamName?{teamName:connection.teamName}:{}};
  const text=slackPlain(raw,connection.botUserId);
  const admitted=this.core.admit(async()=>{
   try{
    const [person,files]=await Promise.all([this.#person(connection,userId),this.#files(connection,event.files??[])]);
    // A catch-up hands the next message over once this one has reached the agent.
    await this.core.deliver({target,messageId:event.ts,userId,userName:person.name,text,...files,...hooks.retry?{retry:hooks.retry}:{},...hooks.submitted?{submitted:hooks.submitted}:{},...guest?{guest:true}:{}});
   }finally{hooks.submitted?.();}
  });
  if(!admitted){this.reactions.set(target,event.ts,'failed');void this.core.reply(target,ChatCore.busyText,event.ts).catch(()=>undefined);}
  return admitted;
 }

 /**
  * Handles a message again (the retry button, /retry): the newest failure of the conversation or the message named, read anew from
  * Slack (conversations.history / conversations.replies) with its files, through the usual checks under a new idempotency key.
  */
 async #retry(target:ChatTarget,messageId:string|undefined,userId:string):Promise<string>{
  const connection=this.#connection;
  if(!connection||this.#state!=='ready')return 'Slack에 연결되어 있지 않아 다시 처리할 수 없습니다.';
  if(!this.#config.allowedUserIds.includes(userId))return '허용된 사용자만 다시 시도할 수 있습니다.';
  if(messageId!==undefined&&!tsPattern.test(messageId))return '메시지 id는 Slack ts 형식(1234567890.123456)이어야 합니다: '+clip(messageId,40);
  const failure=await this.failures.find(target.chatId,messageId,messageId?undefined:target.threadId??null);
  const id=messageId??failure?.messageId;
  if(!id)return '이 대화에 다시 처리할 실패한 메시지가 없습니다. /retry <메시지 ts>로 지정할 수 있습니다.';
  let found:Awaited<ReturnType<SlackHistory['message']>>;
  try{found=await this.history.message({chatId:target.chatId,threadId:failure?.threadId??target.threadId},id,connection.controller.signal);}
  catch(error){connection.controller.signal.throwIfAborted();return '원래 메시지를 다시 읽지 못했습니다: '+connection.redact(error instanceof Error?error.message:String(error)).slice(0,200);}
  if(!found)return 'Slack에서 메시지 '+id+'을(를) 찾지 못했습니다.';
  if(!found.message.user||!this.#config.allowedUserIds.includes(found.message.user))return '허용된 사용자가 보낸 메시지만 다시 처리할 수 있습니다.';
  const event=SlackEvent.safeParse({...found.raw as object,type:'message',channel:target.chatId,...target.chatId.startsWith('D')?{channel_type:'im'}:{}});
  if(!event.success)return '원래 메시지를 읽지 못했습니다.';
  if(!await this.failures.claim(target.chatId,id))return '이 메시지는 방금 다시 처리하기 시작했습니다.';
  return this.#receive(connection,event.data,connection.teamId??undefined,{retry:retryStamp()})?'🔁 메시지 '+id+'을(를) 다시 처리합니다.':'이 메시지는 이 대화에서 처리할 수 없습니다(허용된 채널·멘션 규칙을 확인하세요).';
 }
 /** After a first or lost connection: missed top-level messages of allowed users (slack-history.ts), unless slack.catchUp is off. */
 async #catchUp(connection:Connection){
  if(!(await readChatHistorySettings(this.store)).slackCatchUp)return;
  const {signal}=connection.controller;
  await slackCatchUp(this.history,this.#seen,{allowedUser:userId=>this.#config.allowedUserIds.includes(userId),now:Date.now(),signal,onError:message=>this.#report(message),
   deliver:(raw,chat)=>new Promise<void>(resolve=>{
    const event=SlackEvent.safeParse({...raw as object,type:'message',channel:chat.chatId,...chat.dm?{channel_type:'im'}:{}});
    if(!event.success||signal.aborted||!this.#receive(connection,event.data,connection.teamId??undefined,{submitted:resolve}))resolve();
   }),
  });
 }

 /** Someone not allowed: noted by name only; in a DM they get a pairing code (or, without pairing, their id once). */
 async #stranger(connection:Connection,{userId,chatId,dm}:{userId:string;chatId:string;dm:boolean}){
  const person=await this.#person(connection,userId);
  const place=dm?'DM':'채널 '+(this.#config.allowedChannels.find(item=>item.channelId===chatId)?.name??chatId)+' ('+chatId+')';
  const firstTime=await this.sightings.observe({userId,name:person.name,username:person.username,place,chatId:dm?null:chatId});
  if(!dm)return;
  const pairing=this.options.pairing;
  let text:string|null=null;
  if(pairing){
   const issued=await pairing.request({platform:'slack',userId,name:person.name,username:person.username,place:'DM'});
   text=issued===null?pairingFullMessage:issued.fresh?pairingMessage('slack',issued.code,pairing.minutes):null;
  }else if(firstTime)text=strangerNote(userId);
  if(text)await this.lane(chatId).run(()=>this.#api(connection,'chat.postMessage',{channel:chatId,text}));
 }

 /** A user's display name (users.info, cached for an hour); their id when Slack does not say. */
 async #person(connection:Connection,userId:string):Promise<Person>{
  const known=this.#people.get(userId);
  if(known&&Date.now()-known.at<3_600_000)return known;
  const info=await this.#api(connection,'users.info',{user:userId},{timeoutMs:5_000}).then(value=>UserInfo.safeParse(value),()=>undefined);
  const user=info?.success?info.data.user:undefined;
  const person:Person={name:clip(oneLine(user?.profile?.display_name||user?.real_name||user?.profile?.real_name||user?.name||userId),100),username:user?.name?clip(user.name,100):null,at:Date.now()};
  this.#people.set(userId,person);
  if(this.#people.size>500)this.#people.delete(this.#people.keys().next().value!);
  return person;
 }

 /** Pictures, audio clips and documents of a message within the limits; what could not be taken is said. */
 async #files(connection:Connection,files:readonly SlackFile[]){
  const pictures:IncomingAttachment[]=[],skipped:string[]=[];let voices=0,documents=0;
  for(const listed of files){
   let file=listed;
   const name=clip(oneLine(file.name??file.title??'file'),80);
   if(file.mode==='external'||file.is_external||file.filetype==='remote'){skipped.push(name+': Slack 밖에 있는 파일이라 읽지 않았습니다.');continue;}
   if(!file.url_private&&!file.url_private_download){
    // Some events carry only the id (a file still being processed): files.info has the rest.
    const info=await this.#api(connection,'files.info',{file:file.id}).then(value=>z.object({file:SlackFile}).loose().safeParse(value),()=>undefined);
    if(info?.success)file=info.data.file;
   }
   const type=(file.mimetype??'').toLowerCase(),audio=type.startsWith('audio/')||file.subtype==='slack_audio';
   // Documents (PDF, HWP, DOCX…) are kept for read_document.
   const document=audio||(nativeImageTypes as readonly string[]).includes(type)?null:documentFormatOf(file.name??file.title??'',type);
   if(!audio&&!document&&!(nativeImageTypes as readonly string[]).includes(type)){skipped.push(unsupportedFileNotice(name));continue;}
   const limit=audio?20*1024*1024:document?nativeAttachmentLimits.fileBytes:nativeAttachmentLimits.bytes;
   if(pictures.length>=nativeAttachmentLimits.perMessage){skipped.push(name+': 한 번에 '+nativeAttachmentLimits.perMessage+'개까지 받습니다.');continue;}
   if(file.size!==undefined&&file.size>limit){skipped.push(name+': '+(audio||document?Math.round(limit/1024/1024)+'MB':'5MB')+'가 넘어서 받지 않았습니다.');continue;}
   const url=file.url_private_download??file.url_private;
   if(!url){skipped.push(name+': 내려받을 주소가 없습니다.');continue;}
   try{
    const data=await this.#download(connection,url,limit);
    if(!data){skipped.push(name+': 너무 커서 받지 않았습니다.');continue;}
    if(audio){pictures.push({name:file.name??'audio',mimeType:type||'audio/mp4',data});voices++;continue;}
    if(document){
     if(!documentBytesMatch(data,document)){skipped.push(name+': 문서 파일로 읽을 수 없었습니다(내용이 이름의 형식과 다르거나 files:read 권한이 없습니다).');continue;}
     pictures.push({name:file.name??file.title??'document',mimeType:type,data});documents++;continue;
    }
    const sniffed=sniffImage(data);
    if(!sniffed){skipped.push(name+': 사진 파일로 읽을 수 없었습니다 (files:read 권한을 확인하세요).');continue;}
    pictures.push({name:file.name??'image',mimeType:sniffed,data});
   }catch{
    connection.controller.signal.throwIfAborted();
    skipped.push(name+': Slack에서 내려받지 못했습니다.');
   }
  }
  return {pictures:[...pictures.filter(item=>!item.mimeType.startsWith('audio/')),...pictures.filter(item=>item.mimeType.startsWith('audio/'))],voices,documents,skipped};
 }
 /** GETs a Slack-hosted file: the bot token only goes to the Slack file host; redirects are followed by hand (at most three). */
 async #download(connection:Connection,url:string,limit:number):Promise<Buffer|null>{
  const origins=this.options.fileOrigins??['https://files.slack.com'],fetcher=this.options.fetch??fetch;
  let current=new URL(url);
  if(!origins.includes(current.origin))throw new Error('not a Slack file host');
  for(let hop=0;hop<4;hop++){
   const trusted=origins.includes(current.origin);
   if(!trusted&&current.protocol!=='https:')throw new Error('insecure redirect');
   const response=await fetcher(current,{headers:trusted?{authorization:'Bearer '+connection.botToken}:{},redirect:'manual',signal:AbortSignal.any([connection.controller.signal,AbortSignal.timeout(30_000)])});
   const location=response.status>=300&&response.status<400?response.headers.get('location'):null;
   if(location){await response.body?.cancel();current=new URL(location,current);continue;}
   if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
   return readLimited(response,limit);
  }
  throw new Error('too many redirects');
 }

 /** A click on a question's button. */
 #interactive(connection:Connection,payload:unknown){
  const parsed=BlockActions.safeParse(payload);
  if(!parsed.success)return;
  void this.#click(connection,parsed.data).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Slack 버튼 응답을 처리하지 못했습니다.');});
 }
 async #click(connection:Connection,click:z.infer<typeof BlockActions>){
  const userId=click.user.id,chatId=click.channel?.id??click.container?.channel_id;
  const action=click.actions[0];
  if(!chatId||!action)return;
  const threadTs=click.container?.thread_ts??click.message?.thread_ts;
  const tell=(text:string)=>this.#api(connection,'chat.postEphemeral',{channel:chatId,user:userId,text:clip(slackMrkdwn(text),500),link_names:false,...threadTs?{thread_ts:threadTs}:{}}).then(()=>undefined,()=>undefined);
  // "🔁 다시 시도" under a failure answer: `retry:<message ts>`.
  const retryOf=/^retry:(\d{1,12}\.\d{1,8})$/.exec(action.action_id)?.[1];
  if(retryOf){
   if(!this.#config.allowedUserIds.includes(userId)){await tell('허용된 사용자만 다시 시도할 수 있습니다.');return;}
   if(!chatId.startsWith('D')&&!this.#config.allowedChannels.some(item=>item.channelId===chatId)){await tell('이 채널에서는 봇을 쓸 수 없습니다.');return;}
   const dm=chatId.startsWith('D');
   await tell(await this.#retry({chatId,threadId:threadTs,ref:'slack:'+chatId+(threadTs?':'+threadTs:''),dm},retryOf,userId));
   return;
  }
  const match=/^a:([0-9a-f]{16}):(o\d{1,2}|t\d{1,2}|d|x)$/.exec(action.action_id);
  if(!match){await tell('이 버튼은 더 이상 쓸 수 없습니다.');return;}
  if(!this.#config.allowedUserIds.includes(userId)){await tell('이 질문에는 허용된 사용자만 답할 수 있습니다.');return;}
  if(!chatId.startsWith('D')&&!this.#config.allowedChannels.some(item=>item.channelId===chatId)){await tell('이 채널에서는 봇을 쓸 수 없습니다.');return;}
  const token=match[1]!,code=match[2]!;
  const kind:AskAction=code==='d'?{kind:'done'}:code==='x'?{kind:'open'}:{kind:code[0]==='o'?'option':'toggle',index:Number(code.slice(1))};
  const person=await this.#person(connection,userId);
  const result=await this.core.askAction(token,chatId,{id:userId,name:person.name},kind,'slack:cb:'+userId+':'+(action.action_ts??click.message?.ts??Date.now()));
  if('note' in result){await tell(result.note);return;}
  if('ticked' in result){await this.lane(chatId).run(()=>this.updateAsk(result.ticked,{})).catch(()=>undefined);return;}
  // Slack has no "reply to this" prompt: a message typed in the conversation while the question waits is its answer.
  if('open' in result&&result.open.question.automation)await tell('이 대화에 다음 형식으로 답을 보내세요:\n질문: '+result.open.question.question+'\n답변: 거절: 이유 (또는 수정 요청: 바꿀 내용)');
  else if('open' in result)await tell('✏️ '+oneLine(result.open.question.question)+'\n이 대화'+(result.open.target.threadId&&!result.open.target.dm?' 스레드':'')+'에 답을 메시지로 입력하세요.');
 }

 /** The acknowledgement text of a slash command from someone who may not use it here (shown only to them), or null. */
 #slashAnswer(connection:Connection,payload:unknown):string|null{
  const parsed=SlashCommand.safeParse(payload);
  if(!parsed.success||connection.botUserId===null)return '지금은 명령을 처리할 수 없습니다.';
  const {user_id:userId,channel_id:chatId}=parsed.data;
  if(!this.#config.allowedUserIds.includes(userId))return this.options.pairing?'이 봇은 허용된 사용자만 쓸 수 있습니다. 봇에게 DM을 보내면 페어링 코드를 받을 수 있습니다.':strangerNote(userId);
  if(!chatId.startsWith('D')&&!this.#config.allowedChannels.some(item=>item.channelId===chatId))return '이 채널에서는 봇을 쓸 수 없습니다. AgentOS 소유자가 Slack 설정에서 이 채널('+chatId+')을 허용해야 합니다.';
  return null;
 }
 /** A slash command: "/agentos new" is "/new"; another registered command is its own name ("/new …"). */
 #slash(connection:Connection,payload:unknown){
  const parsed=SlashCommand.safeParse(payload);
  if(!parsed.success||this.#slashAnswer(connection,payload)!==null)return;
  const command:SlashCommand=parsed.data,chatId=command.channel_id,dm=chatId.startsWith('D');
  const words=command.text.trim();
  const text=command.command==='/agentos'?(words?(words.startsWith('/')?words:'/'+words):'/help'):command.command+(words?' '+words:'');
  const rule=this.#config.allowedChannels.find(item=>item.channelId===chatId);
  const target:ChatTarget={chatId,ref:'slack:'+chatId,dm,...rule?.name?{chatName:rule.name}:{},...(command.team_id??connection.teamId)?{teamId:command.team_id??connection.teamId!}:{},...connection.teamName?{teamName:connection.teamName}:{}};
  // Not a message: no reactions (its id is not a message ts), and /stop at the top of a channel stops its threads too.
  const messageId='cmd.'+(command.trigger_id??Date.now()).toString().slice(0,60);
  const admitted=this.core.admit(async()=>{
   if(/^\/stop$/i.test(text)){await this.core.reply(target,await this.core.stop(target,!dm));return;}
   const person=await this.#person(connection,command.user_id);
   await this.core.deliver({target,messageId,userId:command.user_id,userName:person.name,text});
  });
  if(!admitted)void this.core.reply(target,ChatCore.busyText).catch(()=>undefined);
 }

 // --- ChatTransport ---
 signal(){return this.#connection?.controller.signal??AbortSignal.abort();}
 redact(text:string){return this.#connection?.redact(text)??text;}
 report(message:string){this.#report(message);}
 lane(chatId:string){
  const signal=this.signal();
  let lane=this.#lanes.get(chatId);
  if(!lane||lane.signal!==signal){lane=new ChatLane(this.options.editGapMs??1_100,signal);this.#lanes.set(chatId,lane);}
  return lane;
 }
 /** The message body: section blocks of mrkdwn, and the same text (cut short) for notifications and screen readers. */
 #body(markdown:string,extra:object[]=[]){
  const sections=slackSections(markdown).slice(0,45);
  return {text:clip(sections.join('\n'),3000),blocks:[...sections.map(text=>({type:'section',text:{type:'mrkdwn',text,verbatim:true}})),...extra]};
 }
 /** chat.postMessage also turns link previews off; chat.update has no unfurl arguments (it keeps the message's own). */
 #postBody(markdown:string,extra:object[]=[],userId?:string){
  const body=this.#body(markdown,extra);
  if(userId&&/^[UW][A-Z0-9]+$/.test(userId)){
   const text='<@'+userId+'>';
   body.text=clip(text+'\n'+body.text,3000);
   body.blocks.unshift({type:'section',text:{type:'mrkdwn',text}});
  }
  return {...body,unfurl_links:false,unfurl_media:false,link_names:false};
 }
 #retryButton(id?:string){
  return id&&tsPattern.test(id)?[{type:'actions',block_id:'retry-'+id,elements:[{type:'button',text:{type:'plain_text',text:retryLabel,emoji:true},action_id:'retry:'+id,value:id}]}]:[];
 }
 async send(target:ChatTarget,markdown:string,options:ChatSendOptions={}){
  const connection=this.#live(),retry=this.#retryButton(options.retry);
  // Replies go in the conversation's thread (channels); a DM answers in place.
  const sent=await this.#api(connection,'chat.postMessage',{channel:target.chatId,...target.threadId?{thread_ts:target.threadId}:{},...this.#postBody(markdown,retry,options.mentionUserId)},{...options.signal?{signal:options.signal}:{}});
  if(target.threadId&&!target.dm)this.#threads.add(target.ref);
  return z.object({ts:z.string()}).loose().parse(sent).ts;
 }
 async edit(target:ChatTarget,messageId:string,markdown:string,options:Pick<ChatSendOptions,'retry'|'signal'>={}){
  await this.#edit(target.chatId,messageId,this.#body(markdown,this.#retryButton(options.retry)),options.signal);
 }
 async remove(target:ChatTarget,messageId:string){
  try{await this.#api(this.#live(),'chat.delete',{channel:target.chatId,ts:messageId});}
  catch(error){if(!(error instanceof SlackError&&error.code==='message_not_found'))throw error;}
 }
 react(target:ChatTarget,messageId:string,state:ReactionState){if(tsPattern.test(messageId))this.reactions.set(target,messageId,state);}
 reacted(target:ChatTarget,messageId:string){return tsPattern.test(messageId)?this.reactions.settled(target,messageId):Promise.resolve(false);}
 async postAsk(ask:PendingChatAsk){
  const connection=this.#live();
  const sent=await this.#api(connection,'chat.postMessage',{channel:ask.target.chatId,...ask.target.threadId?{thread_ts:ask.target.threadId}:{},...this.#postBody(this.#askBody(ask),this.#buttons(ask),ask.requesterId)});
  return z.object({ts:z.string()}).loose().parse(sent).ts;
 }
 async publishAsk(ask:PendingChatAsk,signal:AbortSignal){
  const {text,blocks}=this.#postBody(this.#askBody(ask),this.#buttons(ask),ask.requesterId);
  await this.#edit(ask.target.chatId,ask.messageId!,{text,blocks},signal);
 }
 async #edit(channel:string,ts:string,body:object,signal?:AbortSignal){
  try{await this.#api(this.#live(),'chat.update',{channel,ts,...body},{...signal?{signal}:{}});}
  catch(error){if(error instanceof SlackError&&error.code==='message_not_found')throw new DeliveryMessageMissing();throw error;}
 }
 async updateAsk(ask:PendingChatAsk,change:{answer?:string;note?:string}){
  const connection=this.#live();
  if(!ask.messageId)return;
  if(change.answer===undefined&&change.note===undefined){await this.#api(connection,'chat.update',{channel:ask.target.chatId,ts:ask.messageId,...this.#body(this.#askBody(ask),this.#buttons(ask))});return;}
  const body=this.#askBody(ask).replace(/\n-# [^\n]*$/,'')+'\n'+(change.answer!==undefined?'✅ **답변:** '+change.answer:'-# '+change.note);
  await this.#api(connection,'chat.update',{channel:ask.target.chatId,ts:ask.messageId,...this.#body(body)});
 }
 /** The buttons of a question: one per choice; several-choice questions as toggles with 완료; a typed answer is a message. */
 #buttons(ask:PendingChatAsk):object[]{
  const options=ask.question.options??[],kind=options.length?ask.question.kind:'text',id=(action:string)=>'a:'+ask.token+':'+action;
  const permission=permissionCardChoices(ask.question)!==null;
  const button=(text:string,action:string,style?:'primary'|'danger')=>({type:'button',text:{type:'plain_text',text:clip(text,75),emoji:true},action_id:id(action),value:action,...style?{style}:{}});
  const buttons:object[]=[];
  if(kind==='single')for(const [index,option] of options.entries())buttons.push(button(clip(oneLine(option.label),70),'o'+index,permission&&option.label===permissionChoice.once?'primary':permission&&(option.label===permissionChoice.refuse||option.label===permissionChoice.abort)?'danger':undefined));
  if(kind==='multi'){
   for(const [index,option] of options.entries())buttons.push(button((ask.selected.includes(index)?'☑️ ':'⬜ ')+clip(oneLine(option.label),66),'t'+index));
   buttons.push(button('✅ 완료'+(ask.selected.length?' ('+ask.selected.length+')':''),'d','primary'));
  }
  if(ask.question.automation?.ownerOnly&&ask.question.automation.reviewUrl)buttons.push({type:'button',text:{type:'plain_text',text:'소유자 승인 열기'},action_id:'review-'+ask.token,url:ask.question.automation.reviewUrl});
  if(!ask.question.automation&&(kind==='text'||ask.question.allowOther))buttons.push(button(kind==='text'?'✏️ 답변 입력':permission?'✏️ 이유 적고 거절':'✏️ 직접 입력','x'));
  const blocks:object[]=[];
  // An actions block holds at most 25 elements; a block id is new on every redraw (Slack's advice for updated messages).
  for(let start=0;start<buttons.length;start+=25)blocks.push({type:'actions',block_id:'ask-'+ask.token+'-'+start+'-'+ask.selected.join('.'),elements:buttons.slice(start,start+25)});
  return blocks;
 }
 #askBody(ask:PendingChatAsk){
  const options=ask.question.options??[],kind=options.length?ask.question.kind:'text';
  return askText(ask.question,kind==='single'?'아래에서 하나를 고르세요.':kind==='multi'?'여러 개를 고른 뒤 완료를 누르세요.':'아래 버튼을 누르거나 이 대화에 답을 입력하세요.');
 }
 /** The conversation a session ref ('slack:<channel>[:<thread_ts>]') stands for. */
 #targetOf(ref:string):ChatTarget|null{
  const match=/^slack:([CGD][A-Z0-9]{2,20})(?::(\d{1,12}\.\d{1,8}))?$/.exec(ref);
  if(!match)return null;
  const chatId=match[1]!,name=this.#config.allowedChannels.find(item=>item.channelId===chatId)?.name;
  if(match[2]&&!chatId.startsWith('D'))this.#threads.add(ref);
  return {chatId,threadId:match[2],ref,dm:chatId.startsWith('D'),...name?{chatName:name}:{}};
 }
}

/** Bot scopes the channel needs that the token's `x-oauth-scopes` header does not list (none when Slack does not say). */
function missingScopes(response:Response):string[]{
 const header=response.headers.get('x-oauth-scopes');
 if(header===null)return [];
 const granted=new Set(header.split(',').map(item=>item.trim()));
 return slackBotScopes.filter(scope=>!granted.has(scope));
}
