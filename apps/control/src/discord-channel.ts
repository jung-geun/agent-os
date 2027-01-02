import {isMessengerRef} from '@agent-os/contracts/native-chat-channels';
import {observedNow,type MessengerDiscovery} from './messenger-projects.ts';
import {deliveryDraft,DeliveryMessageMissing,type DeliveryChunk,type DeliveryRoute} from './channel-delivery.ts';
import {channelDeadline} from './channel-deadline.ts';
import {safety} from './safety-runtime.ts';
import {guestSessionKey} from './channel-guest.ts';
import {createHash,randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {publish as publishAutomationEvent} from './automation-events.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {steeredAck,steeredLine} from '@agent-os/contracts/native-activity';
import {isSideCommand,nativeAttachmentLimits,nativeImageTypes,parseNativeCommand,type NativeOrigin,type NativeQuestion,NativeDiscordChannel,NativeDiscordUpdate,type NativeDiscordChannelList,type NativeDiscordChannelOption,type NativeDiscordGreeting,type NativeDiscordGuildOption,type NativeDiscordStatus,type NativeEvent,type NativeRequester} from '@agent-os/contracts/native-agent';
import {requireOwner} from '@agent-os/contracts/security';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import type {PrivateStore} from './config.ts';
import {RunStatusSource} from './run-status-source.ts';
import type {NativeAskedRun,NativeChannelGateway,NativeChildMessage,NativeCompletion} from './native-channel.ts';
import {DeferredWake,type NativeOutsideMessage} from './native-channel-mirror.ts';
import {isQuietCompletion} from '@agent-os/contracts/native-wake';
import {requestHeaders} from './settings.ts';
import {sniffImage,type IncomingAttachment} from './native-attachments.ts';
import {documentBytesMatch,documentFormatOf,documentsOnlyMessage,unsupportedFileNotice} from './native-documents.ts';
import {audioLimits,sniffAudio,type NativeVoice} from './native-voice.ts';
import {discordVoiceKey,uploadVoice,voiceCommand} from './discord-voice.ts';
import {DiscordVoiceCalls,readConsentButton,type VoiceCallOptions,type VoiceSessionGate} from './discord-voice-call.ts';
import {Interaction,interactionName,interactionUser,mentionCard,typedAnswerText} from './discord-ask.ts';
import {DiscordForms} from './discord-forms.ts';
import {applicationCommands,CommandInteraction,pairingButtons,readPairingButton,commandMessage,commandsFile,commandsHash,commandUser,commandUserName,sideHeader} from './discord-commands.ts';
import {isNeonButton,neonButtons,readNeonButton} from './discord-neon-card.ts';
import {continueButtonId,isResumePick,noResumeChoices,readResumeAction,resumeMenu,stoppedRow,switchedMessage} from './discord-resume-picker.ts';
import {isModelPick,modelMenu,pickedMessage,providerMenu,readModelPick} from './discord-model-picker.ts';
import {balanceFences,discordTables,formatTable,tableLinks} from './discord-tables.ts';
import {sendAnswer,tableAnswer,type AnswerImage,type AnswerPart,type AnswerSender} from './discord-answer.ts';
import type {TableRenderer} from './discord-table-image.ts';
import {readInterimSettings} from './interim-messages.ts';
import {suppressNotifications,activeChildren,activityIcons,clip,InterimBatcher,InterimReplies,isInterimReply,Lane,LiveMessage,oneLine,renderHead,renderLive,roleNames,RunFold,stateLine,statusSubtext,threadName,type ChildLink,type DiscordPoster,type InterimReply} from './discord-live.ts';
import {clipTitle,taskTitle} from './native-title.ts';
import {automatedSender,loopNotice,managerProblem,savedManagers,mergedNotice,ReplyBudget,SerialQueue,settingsProblem} from './channel-common.ts';
import {pairedMessage,pairingFullMessage,pairingMessage,parsePairingCommand,runPairingCommand,type ChannelPairing} from './channel-pairing.ts';
import {applyBotProfile,botPresence} from './discord-profile.ts';
import {DiscordUsers,sightingOf,type UserRest} from './discord-users.ts';
import type {NativeDiscordUser,NativeDiscordUserList} from '@agent-os/contracts/native-discord-users';
import {finalReaction,reactionIcons,Reactions} from './discord-reactions.ts';
import {invalidRequest,type DiscordApprovals,type DiscordBridge} from './discord-approvals.ts';
import type {DiscordMcpApprovals} from './discord-mcp-approvals.ts';
import {DiscordHistory,discordCatchUp,readRetryButton,retryButton,retryRow} from './discord-history.ts';
import {ChatCatchUpLog,ChatFailures,parseRetryCommand,readChatHistorySettings,retryStamp} from './chat-retry.ts';
import {looksLikeSessionId} from '@agent-os/contracts/native-resume';
import {DiscordTaskForums,handoverIntro,lookUpProjectChannel,listProjectChannels,type DiscordProjectHost,type DiscordRest,type ProjectChannelLink} from './discord-projects.ts';
import {DiscordPlaceNames} from './chat-place-names.ts';
import {childAnswerLimit,childThreadKey,ChildThreadReconciler,ChildThreadRecords,type ChildThreadHost,type ChildThreadTiming} from './discord-child-threads.ts';
import {appliedTags,baseTitle,boardNote,ChannelFactsCache,ChannelFacts,childIntro,DiscordBoards,forumTypes,isStop,knownPostOf,missingTags,placeOf,postName,readForumSettings,RenameBudget,sameTags,statusTag,worktreeKey,worktreeLine,WorktreeNote,boardTagNames,type BoardPost,type BoardTag,type Place,type PostState} from './discord-forum.ts';

const configFile='native-discord.json',tokenFile='native-discord-token',greetedFile='native-discord-greeted.json';
/** Managers (allowed users whose requests may change AgentOS settings) live beside the config, so an older version that reads the config strictly still starts after a rollback. */
const managersFile='native-discord-managers.json';
/** Sent once to each allowed user when the bot first connects for them, so the owner sees at once that the connection works. */
const greetingText='AgentOS 에이전트가 이 대화(DM)에 연결되었습니다. 여기로 메시지를 보내면 에이전트가 작업을 시작하고 결과를 이 대화로 답합니다. 이 에이전트는 AgentOS가 설치된 컴퓨터에서 명령을 실행할 수 있으니 이 대화는 본인만 쓰세요.';
const DiscordError=z.object({code:z.number().int()});
const greetFailures:Readonly<Record<number,string>>={
 50007:'Discord는 봇과 같은 서버에 있는 사람에게만 DM을 보낼 수 있게 합니다. 아래 링크로 본인 서버(혼자 쓰는 빈 서버여도 됩니다)에 봇을 추가하고, 그 서버 멤버의 DM이 허용되어 있는지 확인한 뒤 다시 저장하세요.',
 10013:'Discord에 없는 사용자 ID입니다.',
 50278:'Discord는 봇과 같은 서버에 있는 사람에게만 DM을 보낼 수 있게 합니다. 아래 링크로 본인 서버(혼자 쓰는 빈 서버여도 됩니다)에 봇을 추가한 뒤 다시 저장하세요.',
};
/** Messages handled at the same time, each following its own run; enough for several conversations working in parallel. */
const maxConcurrentDeliveries=32;
const DiscordConfig=NativeDiscordUpdate.pick({enabled:true,allowedUserIds:true,botProfile:true,pairing:true}).extend({allowedChannels:z.array(NativeDiscordChannel).max(50).default([])});
/** The privileged intent that lets the bot read the text of server messages that do not mention it. */
const messageContentIntent=1<<15;
/** Text and announcement channels, and forum and media channels (each post a conversation, docs/discord-forum.md): the kinds a conversation can happen in. */
const talkChannelTypes=new Set([0,5,15,16]);
const contentWarning='Discord 개발자 포털에서 이 봇의 Message Content Intent를 켜기 전까지는 허용한 채널에서도 봇을 멘션한 메시지에만 응답합니다. 켠 뒤 Discord 설정을 다시 저장하세요.';
const Snowflake=z.string().regex(/^\d{5,25}$/);
const ChannelInfo=z.object({id:Snowflake,guild_id:Snowflake.optional(),name:z.string().optional(),type:z.number().int()});
const GuildInfo=z.object({name:z.string()});
const Guild=z.object({id:Snowflake,name:z.string(),owner:z.boolean().optional(),permissions:z.string().regex(/^\d{1,25}$/)});
const Member=z.object({roles:z.array(Snowflake)});
const Overwrite=z.object({id:Snowflake,type:z.union([z.number().int(),z.string()]),allow:z.string().regex(/^\d{1,25}$/),deny:z.string().regex(/^\d{1,25}$/)});
const GuildChannel=z.object({id:Snowflake,type:z.number().int(),name:z.string().nullish(),position:z.number().optional(),parent_id:Snowflake.nullish(),permission_overwrites:z.array(Overwrite).optional()});
const P={admin:1n<<3n,view:1n<<10n,send:1n<<11n,threads:1n<<35n,sendInThreads:1n<<38n};
/**
 * What the bot may do in one channel: its base permissions in the server (as Discord reports them for its own guild list), then the
 * channel's overrides for @everyone, for its roles together and for itself, in Discord's order. Administrators bypass overrides.
 */
export function channelPermissions(base:bigint,guildId:string,botId:string,roles:readonly string[],overwrites:readonly z.infer<typeof Overwrite>[]):bigint {
 if(base&P.admin)return ~0n;
 let perms=base;
 const apply=(allow:bigint,deny:bigint)=>{perms=(perms&~deny)|allow;};
 const everyone=overwrites.find(item=>item.id===guildId);
 if(everyone)apply(BigInt(everyone.allow),BigInt(everyone.deny));
 let allow=0n,deny=0n;
 for(const item of overwrites)if(item.id!==guildId&&roles.includes(item.id)){allow|=BigInt(item.allow);deny|=BigInt(item.deny);}
 apply(allow,deny);
 const own=overwrites.find(item=>item.id===botId);
 if(own)apply(BigInt(own.allow),BigInt(own.deny));
 return perms;
}
const DmChannel=z.object({id:Snowflake});
const Me=z.object({id:Snowflake});
const getPaths=new Set(['/gateway/bot','/users/@me']);
/**
 * What the invite link asks for. Replies: view channel, send messages, embed links (approval and question cards), attach files, read
 * history, add reactions (the state reaction on each message), connect/speak (voice). Threads and forums: create public and private
 * threads, send in threads, manage threads (rename a post or a thread someone else started to "⚡ 진행 중 · …", archive, lock),
 * manage messages (pin the live status, remove the bot's stale cards in a thread), manage channels (forum tags: create the state tags
 * ⚡/✅/❌/❓ when discord.forumTags is on, and edit a forum post's tags). Re-inviting with the same link updates the bot's role.
 */
export const invitePermissions=String(
 (1n<<4n)|  // MANAGE_CHANNELS
 (1n<<6n)|  // ADD_REACTIONS
 (1n<<10n)| // VIEW_CHANNEL
 (1n<<11n)| // SEND_MESSAGES
 (1n<<13n)| // MANAGE_MESSAGES
 (1n<<14n)| // EMBED_LINKS
 (1n<<15n)| // ATTACH_FILES
 (1n<<16n)| // READ_MESSAGE_HISTORY
 (1n<<20n)| // CONNECT
 (1n<<21n)| // SPEAK
 (1n<<34n)| // MANAGE_THREADS
 (1n<<35n)| // CREATE_PUBLIC_THREADS
 (1n<<36n)| // CREATE_PRIVATE_THREADS
 (1n<<38n)  // SEND_MESSAGES_IN_THREADS
);
const inviteUrl=(botId:string)=>'https://discord.com/oauth2/authorize?client_id='+botId+'&scope=bot&permissions='+invitePermissions;
const Created=z.object({id:Snowflake});
const threadNote='이 쓰레드는 하위 에이전트의 진행 기록입니다. 새 지시는 원래 채널에서 봇을 멘션해 보내 주세요.';
const GatewayUrl=z.object({url:z.url()});
const Frame=z.object({op:z.number().int(),s:z.number().int().nonnegative().nullish(),t:z.string().nullish(),d:z.unknown()});
const Hello=z.object({heartbeat_interval:z.number().int().positive().max(2_147_483_647)});
const Ready=z.object({resume_gateway_url:z.url(),session_id:z.string().min(1),user:z.object({id:Snowflake,username:z.string().min(1)}),application:z.object({id:Snowflake}).loose().optional()});
/** A file attached to a message, as Discord describes it; the bytes are fetched from its CDN. */
const Attachment=z.object({id:Snowflake,filename:z.string().max(1024),size:z.number().int().nonnegative(),url:z.url(),content_type:z.string().max(200).nullish()});
const Message=z.object({id:Snowflake,channel_id:Snowflake,guild_id:Snowflake.optional(),webhook_id:Snowflake.nullish(),content:z.string(),attachments:z.array(Attachment).max(20).optional(),author:z.object({id:Snowflake,bot:z.boolean().optional(),username:z.string().max(100).optional(),global_name:z.string().max(100).nullish()}),member:z.object({nick:z.string().max(100).nullish()}).optional(),mentions:z.array(z.object({id:Snowflake})).optional()});
/** What matters of any message of a channel: who wrote it and of which kind (0 and 19, a reply, are ordinary messages; 18 is "started a thread"). */
const Seen=z.object({id:Snowflake,channel_id:Snowflake,type:z.number().int().optional(),author:z.object({id:Snowflake}).optional()});
const RateLimit=z.object({retry_after:z.number().nonnegative()});
/** A reaction someone added (MESSAGE_REACTION_ADD): 🛑 in a child's forum post stops it. */
const ReactionAdd=z.object({user_id:Snowflake,channel_id:Snowflake,message_id:Snowflake,guild_id:Snowflake.optional(),emoji:z.object({name:z.string().nullish()}).loose()}).loose();
// No MESSAGE_CONTENT: Discord still gives an app the text of direct messages and of messages that mention it, which is all it answers.
const intents=(1<<0)|(1<<9)|(1<<12);
/** GUILD_MESSAGE_REACTIONS (not privileged): a 🛑 reaction in a child agent's post stops it (discord-forum.ts); asked for only when the bot can have such posts. */
const reactionsIntent=1<<10;
/** GUILD_VOICE_STATES (not privileged): who is in which voice channel, and the bot's own voice session (discord-voice-call.ts). */
const voiceStatesIntent=1<<7;
const voiceEvents=new Set(['GUILD_CREATE','CHANNEL_CREATE','CHANNEL_UPDATE','VOICE_STATE_UPDATE','VOICE_SERVER_UPDATE']);
const fatalErrors:Readonly<Record<number,string>>={
 4004:'Discord 봇 토큰이 올바르지 않습니다.',
 4010:'Discord 게이트웨이의 샤드 설정이 올바르지 않습니다.',
 4011:'Discord에서 이 봇에 샤드 연결을 요구합니다.',
 4012:'Discord 게이트웨이 버전을 사용할 수 없습니다.',
 4013:'Discord 게이트웨이 인텐트 설정이 올바르지 않습니다.',
 4014:'Discord 개발자 포털에서 MESSAGE_CONTENT 인텐트를 활성화하세요.',
};

/** Where a server channel stands for a project. `task`: a public thread of its main channel, which is a conversation of its own. */
type ProjectPlace={link:ProjectChannelLink;post:string|null;legacy:boolean;task?:string};
const projectRef=({link,task}:ProjectPlace)=>task??(link.categoryId?'discord-category:'+link.categoryId:link.channelId!);
/** Told to the agent with a message, so it lands in the conversation it was admitted for (NativeAgentService.submitExternal). */
const forProject=(place:ProjectPlace|null)=>place?{project:{id:place.link.projectId,kind:place.task?'task' as const:'main' as const}}:{};
const categoryRef=(ref:string)=>ref.startsWith('discord-category:');
// Guild channel snapshots may omit parent_id after a channel leaves its category. Thread events are merged as sent.
const guildChannel=(raw:unknown)=>raw&&typeof raw==='object'?{parent_id:null,...raw}:raw;

type Connection={
 token:string; controller:AbortController; gateway?:URL;
 session?:{id:string;url:URL;botId:string}; seq:number|null;
 socket?:WebSocket; stopSocket?:()=>void; reconnect?:NodeJS.Timeout; attempts:number;
};

/** Splits a reply into Discord messages: tables become cards (or aligned ASCII), and no message leaves a code block open. */
export function replyChunks(text:string){return balanceFences(rawChunks(discordTables(text)));}
/** The same for the text between the table images of an answer, whose tables are converted already. */
const answerChunks=(text:string)=>[...balanceFences(rawChunks(text))];
/** A message as Discord returns it, as far as an answer with images needs it. */
const Posted=z.object({id:Snowflake,attachments:z.array(z.unknown()).optional()});
class DiscordRefusal extends Error{constructor(readonly status:number){super('Discord 메시지 요청에 실패했습니다(HTTP '+status+').');}}
/** How long the upload of a table image may take before the table goes out as text, and how long a channel that refused files is not asked again. */
const imageUploadMs=10_000,imageRefusalMs=600_000;
function* rawChunks(text:string){
 // Keep complete fenced blocks together when they fit; oversized blocks still need hard splits.
 const fences=text.matchAll(/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)/gm);
 let fence=fences.next().value;
 let open:string|undefined;
 let start=0;
 while(start<text.length){
  let end=start,lastLine=start,lastSpace=start,lastSafe=start;
  while(end<text.length&&end-start<1900){
   if(fence?.index===end){
    const marker=fence[1]!;
    if(!open){lastSafe=end;open=marker;}
    else if(marker[0]===open[0]&&marker.length>=open.length&&!fence[2]!.trim())open=undefined;
    fence=fences.next().value;
   }
   const cp=text.codePointAt(end)!;
   const next=end+(cp>0xffff?2:1);
   if(next-start>1900)break;
   end=next;
   if(!open){if(cp===10)lastLine=end;else if(cp===32||cp===9)lastSpace=end;}
  }
  const split=end===text.length?end:open?Math.max(lastSafe,lastLine,lastSpace):lastLine>start?lastLine:lastSpace;
  if(split>start&&split<end){
   // Restore fence state before resuming the scan from a previously safe boundary.
   if(lastSafe>=split&&open){
    const restart=text.slice(lastSafe).match(/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)/);
    if(restart){
     yield text.slice(start,lastSafe);
     start=lastSafe;
     continue;
    }
   }
   yield text.slice(start,split);
   start=split;
  }else{
   yield text.slice(start,end);
   start=end;
  }
 }
}

export class DiscordChannelService {
 #config:z.infer<typeof DiscordConfig>={enabled:false,allowedUserIds:[],allowedChannels:[]};
 /** Allowed users who are also managers (always a subset of the allowed users). */
 #managers:string[]=[];
 #warning:string|null=null;
 /** Set when Discord refused the Message Content intent: the bot then runs without it until the owner saves again. */
 #contentRefused=false;
 #token:string|undefined;
 #state:NativeDiscordStatus['state']='off';
 #botName:string|null=null;
 #botId:string|null=null;
 #error:string|null=null;
 #connection:Connection|undefined;
 readonly #serial=new SerialQueue();
 #loaded=false;
 #closed=false;
 #recent=new Set<string>();
 #active=0;
 /** `botId:userId` of everyone already greeted, so saving the settings again does not message them again. */
 #greeted=new Set<string>();
 #greetings:NativeDiscordGreeting[]=[];

  /** Threads this bot opened for child agents: a message there is not a new conversation. */
 #threads=new Set<string>();
 /** One request lane per Discord channel, shared by every run that posts there. */
 #lanes=new Map<string,Lane>();
 /** Runs whose live view is being kept in some channel. */
 #followed=new Set<string>();
 #deliveryWake:(()=>void)|undefined;
 #refollow=new Map<string,{channelId:string;messageId:string;guild:boolean;guildId?:string|undefined;notifyFinal:boolean;retryable?:{userId?:string|undefined}|undefined;previous:string[];wakeLine?:string|null|undefined}>();
 /** The newest owner message of each followed run (the instruction, then every steered message): the final answer replies to it. */
 #latest=new Map<string,string>();
 /** Per followed run: moves its live status message under a newly steered owner message (see #live). */
 #relive=new Map<string,()=>void>();
 /** Per followed run: its channel and what to do when a message appears below its live status (see #live). */
 #below=new Map<string,{channelId:string;notify:()=>void;reveal:()=>Promise<void>}>();
 /** The typing loops running, one per run (or child thread), so a run never has two. */
 #typers=new Map<string,AbortController>();
 /** Stops following the runs that continue work an upgrade restart stopped. */
 #unresumed:(()=>void)|undefined;
 /** Stops showing messages sent to Discord conversations from outside Discord (see #outside). */
 #unoutside:(()=>void)|undefined;
 /** Stops listening for the questions runs of Discord conversations end on (see #followAsk). */
 #unasked:(()=>void)|undefined;
 #automationTrials:(()=>void)|undefined;
 #unclosedAsks:(()=>void)|undefined;
 #unansweredAsks:(()=>void)|undefined;
 /** Which thread, post or DM message shows which child, and what keeps them matching the runs (discord-child-threads.ts). */
 readonly #childRecords:ChildThreadRecords;
 readonly #childThreads:ChildThreadReconciler;
 #unchild:(()=>void)|undefined;
 /** Stops listening for conversation titles (see #titlePost). */
 #untitled:(()=>void)|undefined;
 /** A forum post's or thread's conversation title (the web's), the name AgentOS gave the post last, the posts that refused a rename, and who waits for a title. */
 #postTitles=new Map<string,string>();
 #postNamed=new Map<string,string>();
 #postDenied=new Set<string>();
 #titleWaiters=new Map<string,()=>void>();
 /** Runs whose question was posted here (or is being posted): it goes out once, whichever path notices it first. */
 #askPosted=new Set<string>();
 /** Runs a Discord path other than the live view waits on (a slash command, a reply without live view, a resume being joined); that path posts their question. */
 #handling=new Set<string>();
 /** Per run: its state reaction and the owner messages that carry it (the instruction and every steered message). */
 #runs=new Map<string,{emoji:string;ids:Set<string>}>();
 /** Steered owner messages (`channel:message`) the agent already answered with an intermediate reply: they keep ✅ whatever the run does next. */
 #answered=new Set<string>();
 #reactions?:{signal:AbortSignal;value:Reactions};
 #reactLanes=new Map<string,Lane>();
 /** Questions, polls and surveys waiting in Discord (discord-forms.ts), kept in the private store across restarts. */
 #formsValue:DiscordForms|undefined;
 /** The application the bot belongs to (from READY), which owns its slash commands and their webhooks. */
 #applicationId:string|null=null;
 /** Applications whose commands are being registered right now, so two READYs never PUT at once. */
 #registering=new Set<string>();
 /** Channel and server names looked up for a message's origin, by channel; a failed lookup is kept only briefly. */
 #names=new Map<string,{until:number;value:Promise<{channelName?:string;guildName?:string}>}>();
 /** Messages that failed (retried with the button or /retry) and messages accepted per channel (for the catch-up), chat-retry.ts. */
 readonly failures:ChatFailures;
 readonly #seen:ChatCatchUpLog;
 #historyValue:DiscordHistory|undefined;
 /** The channel's history for chat_history (discord-history.ts), read through the connection of the moment. */
 get history():DiscordHistory{
  return this.#historyValue??=new DiscordHistory({
   down:()=>this.#closed||this.#state!=='ready'||!this.#connection?'Discord에 연결되어 있지 않습니다.':null,
   botId:()=>this.#botId??this.#connection?.session?.botId??null,
   get:(path,signal)=>{const connection=this.#connection;if(!connection)return Promise.reject(new Error('Discord에 연결되어 있지 않습니다.'));return this.#rest(connection,path,undefined,AbortSignal.any([connection.controller.signal,...signal?[signal]:[]]),'GET');},
   allowedChannel:chatId=>this.#config.allowedChannels.some(item=>item.channelId===chatId||item.channelId===knownPostOf(this.#facts,chatId)),
   openDm:async userId=>{const connection=this.#connection;if(!connection)throw new Error('Discord에 연결되어 있지 않습니다.');const response=await this.#rest(connection,'/users/@me/channels',{recipient_id:userId});if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}return DmChannel.parse(await response.json()).id;},
   fetch:this.options.fetch??fetch,local:!!this.options.apiBase,signal:()=>this.#connection?.controller.signal??AbortSignal.abort(),
  });
 }

 /**
  * `editGapMs`: the least time between two requests in one channel (Discord allows about five per five seconds). `titleWaitMs`: how
  * long a finished child's thread waits for the title written from its answer before it is renamed to its final state anyway.
  * `threadTitleWaitMs`: how long a child's thread waits for the model's first title before it is created (default 4 s).
  * `renameWindowMs`: the sliding window in which a thread is renamed at most twice (Discord's limit; default ten minutes).
  */
 constructor(readonly store:PrivateStore,readonly agent:NativeChannelGateway,readonly options:{/** Draws the tables of final answers as images (discord-table-image.ts, given by main.ts); without it they are sent as text. */tables?:TableRenderer;/** Speech-to-text and spoken answers (native-voice.ts). */voice?:NativeVoice;/** Channel, category and server names as Discord has them now (chat-place-names.ts), shared with the session list; one of its own when left out. */places?:DiscordPlaceNames;/** After a channel, category or server was renamed and the allowed channels' labels follow (main.ts tells the web). */onNamesChanged?:(ids:ReadonlySet<string>)=>void;fetch?:typeof fetch;WebSocket?:typeof WebSocket;apiBase?:string;onError?:(error:unknown)=>void;now?:()=>number;editGapMs?:number;requestDeadlineMs?:number;finishGraceMs?:number;liveTickMs?:number;reactionGapMs?:number;titleWaitMs?:number;threadTitleWaitMs?:number;renameWindowMs?:number;/** How often open polls and surveys are checked for their closing time (default 5 s). */formTickMs?:number;/** How often the typing indicator is sent while an agent works (default 8 s; Discord shows it for 10 s). */typingEveryMs?:number;/** The least time between two moves of a live status message to the bottom of its channel (default 20 s). */moveGapMs?:number;/** Pairing codes for strangers who write in a DM, approved with /pairing (channel-pairing.ts). */pairing?:ChannelPairing;/** Generation mode (control-generation.ts): the service stays stopped until start() — only the leader generation connects, and a settings save meanwhile only saves. */startStopped?:boolean;/** Ceiling of automatic answers per channel (default 8 per 60 s). */replyLimit?:{limit:number;ms:number};/** Voice channel calls (`/voice join`), on when `voice` is given; false switches them off. */voiceCalls?:false|VoiceCallOptions;/** The owner's voice-call layer (voice-calls.ts): consent, engines, limits. */voiceSessions?:VoiceSessionGate;/** Timing of child threads' reconciliation; `detachedFollowMs`: how long children still working after their parent ended are followed live (default 6 h). */childThreads?:ChildThreadTiming&{detachedFollowMs?:number}}={}){
  this.#budget=new ReplyBudget(options.replyLimit?.limit,options.replyLimit?.ms);
  this.failures=new ChatFailures(store,'native-discord-failures.json',options.now);this.#seen=new ChatCatchUpLog(store,'native-discord-seen.json',options.now);
  this.calls=options.voice&&options.voiceCalls!==false?this.#voiceCalls(options.voice,options.voiceCalls||{}):undefined;
  this.#boards=new DiscordBoards(store,{onError:message=>this.#report(message)});
  this.#childRecords=new ChildThreadRecords(store,{onError:message=>this.#report(message)});
  this.#childThreads=new ChildThreadReconciler(this.#childHost(),options.childThreads);
  this.#postRenames=new RenameBudget(options.renameWindowMs??600_000,2,options.now??Date.now);
  this.#facts=new ChannelFactsCache(async id=>{
   const connection=this.#connection;
   if(!connection)throw new Error('Discord에 연결되어 있지 않습니다.');
   const response=await this.#rest(connection,'/channels/'+id,undefined,AbortSignal.any([connection.controller.signal,AbortSignal.timeout(8_000)]),'GET');
   if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
   return response.json() as Promise<unknown>;
  });
  this.places=options.places??new DiscordPlaceNames(store);
  this.places.subscribe(ids=>void this.#relabel(ids));
  this.#closed=options.startStopped===true;
  if(!this.#closed)this.#pair();
 }
 /** Names by id (chat-place-names.ts): what the gateway says now, over the labels saved with a channel or a conversation. */
 readonly places:DiscordPlaceNames;
 #messengerProjects?:MessengerDiscovery;
 #placeReads=new Map<string,number>();
 #learnedPlaces=new Map<string,{guildId:string;channelId:string}>();
 #acceptedPlaces=new Map<string,Promise<void>>();
 connectMessengerProjects(service:MessengerDiscovery){
  this.#messengerProjects=service;
  if(this.#connection)this.#restoreDiscovery(this.#connection);
 }
 #discoveryRules(){return [...new Map([...this.#learnedPlaces.values(),...this.#config.allowedChannels].map(rule=>[rule.channelId,rule])).values()];}
 #restoreDiscovery(connection:Connection){
  this.#learnedPlaces.clear();this.#acceptedPlaces.clear();
  if(this.#config.allowedChannels.length)this.#discoverAllowed(connection,true);
  const service=this.#messengerProjects,applicationId=this.#applicationId;
  if(!service||!applicationId)return;
  void service.knownDiscord(applicationId).then(places=>{
   if(connection.controller.signal.aborted||this.#applicationId!==applicationId)return;
   for(const place of places)this.#learnedPlaces.set(place.channelId,place);
   this.#discoverAllowed(connection,true);
  }).catch(error=>this.options.onError?.(error));
 }
 #discoverAccepted(connection:Connection,guildId:string|undefined,channelId:string){
  if(!guildId||!this.#messengerProjects||!this.#applicationId||this.#threads.has(channelId))return;
  const existing=this.#acceptedPlaces.get(channelId);
  if(existing)return (async()=>{
   let pending:Promise<void>|undefined=existing;
   while(pending){await pending;const latest=this.#acceptedPlaces.get(channelId);if(latest===pending)return;pending=latest;}
  })();
  const rule={guildId,channelId};this.#learnedPlaces.set(channelId,rule);
  return this.#observeDiscord(connection,rule,this.places.channelType(channelId)===undefined);
 }
 #observeDiscord(connection:Connection,rule:{guildId:string;channelId:string},lookup:boolean){
  const work=this.#discoverChannel(connection,rule,lookup).catch(error=>{
   if(this.#acceptedPlaces.get(rule.channelId)===work)this.#acceptedPlaces.delete(rule.channelId);
   this.options.onError?.(error);
  });
  this.#acceptedPlaces.set(rule.channelId,work);
  return work;
 }
 #discoverAllowed(connection:Connection,lookup=false,guild?:string,changed?:string){
  if(!this.#messengerProjects||!this.#applicationId||!connection.session)return;
  for(const rule of this.#discoveryRules()){
   const parent=this.places.parentId(rule.channelId);
   if((!guild||guild===rule.guildId)&&(!changed||changed===rule.channelId||changed===parent||changed===this.places.parentId(parent??'')))
    void this.#observeDiscord(connection,rule,lookup);
  }
 }
 async #discoverChannel(connection:Connection,rule:{guildId:string;channelId:string},lookup:boolean){
  const service=this.#messengerProjects,connectorId=this.#applicationId;
  if(!service||!connectorId||connection.controller.signal.aborted)return;
  const {channelId, guildId:teamId}=rule,address={platform:'discord' as const,connectorId,teamId,channelId};
  const observedAt=observedNow(),version=(this.#placeReads.get(channelId)??0)+1;this.#placeReads.set(channelId,version);
  if(lookup){
   const response=await this.#rest(connection,'/channels/'+channelId,undefined,AbortSignal.any([connection.controller.signal,AbortSignal.timeout(3000)]),'GET','return');
   if(this.#placeReads.get(channelId)!==version||connection.controller.signal.aborted){await response.body?.cancel();return;}
   if(!response.ok){await response.body?.cancel();if(response.status===404)await service.gone(address,observedAt);return;}
   const raw:unknown=await response.json();
   if(this.#placeReads.get(channelId)!==version||connection.controller.signal.aborted)return;
   const info=ChannelInfo.safeParse(raw);
   if(!info.success||info.data.guild_id!==teamId)return;
   this.places.channel(raw,teamId);
  }
  const type=this.places.channelType(channelId),name=this.places.channelName(channelId);
  if(!name||type===undefined||!(talkChannelTypes.has(type)||[10,11,12].includes(type)))return;
  let parentId=this.places.parentId(channelId);
  if(parentId&&[10,11,12].includes(type)){
   const parent=this.#facts.known(parentId)??await this.#facts.facts(parentId);
   parentId=parent?.parent_id??undefined;
  }
  let categoryName=parentId?this.places.channelName(parentId):undefined;
  if(parentId&&!categoryName&&!this.#deletedCategories.has(parentId)){
   const category=this.#facts.known(parentId)??await this.#facts.facts(parentId);
   if(category?.type===4&&(category.guild_id??teamId)===teamId)categoryName=category.name??undefined;
  }
  if(this.#placeReads.get(channelId)!==version||connection.controller.signal.aborted)return;
  await service.seen({...address,name,categoryId:categoryName&&parentId&&!this.#deletedCategories.has(parentId)?parentId:undefined,category:categoryName??'Discord',observedAt});
 }
 #discoverEvent(connection:Connection,type:string|null|undefined,raw:unknown){
  const service=this.#messengerProjects,connectorId=this.#applicationId;
  if(!service||!connectorId||!raw||typeof raw!=='object')return;
  const event=raw as {id?:string;guild_id?:string;channels?:unknown;type?:number};
  if(type==='GUILD_CREATE'&&event.id&&Array.isArray(event.channels))this.#discoverAllowed(connection,false,event.id);
  if(type==='CHANNEL_CREATE'||type==='CHANNEL_UPDATE'||type==='THREAD_CREATE'||type==='THREAD_UPDATE'){
   this.#discoverAllowed(connection,false,event.guild_id,event.id);
  }
  if((type==='CHANNEL_DELETE'||type==='THREAD_DELETE')&&event.id&&event.guild_id){
   const channelId=event.id;
   this.#placeReads.set(channelId,(this.#placeReads.get(channelId)??0)+1);
   this.#acceptedPlaces.delete(channelId);this.#learnedPlaces.delete(channelId);
   void service.gone({platform:'discord',connectorId,teamId:event.guild_id,channelId}).catch(error=>this.options.onError?.(error));
  }
 }

 /**
  * The gateway's word on servers and channels: every connect lists each server's channels and active threads (GUILD_CREATE), and
  * renames follow (GUILD_UPDATE, CHANNEL_*, THREAD_*). A renamed one's name looked up for message origins is looked up again.
  */
 #placeEvent(type:string|null|undefined,raw:unknown){
  if(typeof raw!=='object'||raw===null)return;
  const data=raw as {id?:unknown;channels?:unknown;threads?:unknown};
  if(type==='GUILD_CREATE'||type==='GUILD_UPDATE'){
   if(this.places.guild(raw))this.#names.clear();
   if(type==='GUILD_CREATE'&&typeof data.id==='string')for(const list of [data.channels,data.threads])if(Array.isArray(list))for(const item of list.slice(0,2000))if(this.places.channel(list===data.channels?guildChannel(item):item,data.id))this.#names.clear();
   // Labels saved before the names were known here (or renamed while Control was down) are brought in step on connect.
   if(this.#loaded&&this.#config.allowedChannels.some(rule=>(this.places.channelName(rule.channelId)??rule.name)!==rule.name||(this.places.guildName(rule.guildId)??rule.guildName)!==rule.guildName))void this.#relabel(new Set());
  }else if((type==='CHANNEL_CREATE'||type==='CHANNEL_UPDATE'||type==='THREAD_CREATE'||type==='THREAD_UPDATE')&&this.places.channel(type.startsWith('CHANNEL_')?guildChannel(raw):raw)&&typeof data.id==='string')this.#names.delete(data.id);
 }
 /** Renamed channels and servers: the allowed channels keep their labels in step (saved), then the web is told to read again. */
 async #relabel(ids:ReadonlySet<string>){
  let touched=false;
  const operation=this.#serial.run(async()=>{
   if(this.#closed||!this.#loaded)return;
   const allowedChannels=this.#config.allowedChannels.map(rule=>{
    const name=this.places.channelName(rule.channelId)??rule.name,guildName=this.places.guildName(rule.guildId)??rule.guildName;
    if(name===rule.name&&guildName===rule.guildName)return rule;
    touched=true;
    return {...rule,name,guildName};
   });
   if(touched){
    const config={...this.#config,allowedChannels};
    await this.store.set(configFile,JSON.stringify(config));
    this.#config=config;
   }
  });
  try{await operation;}catch(error){this.options.onError?.(error);}
  if(ids.size||touched)this.options.onNamesChanged?.(ids);
 }
 /** Pairing codes approved with /pairing add users here (registered while the service runs: one leader generation at a time). */
 #pair(){this.#unpaired??=this.options.pairing?.register('discord',{allow:userId=>this.allowUser(userId),isAllowed:userId=>this.#config.allowedUserIds.includes(userId),notify:request=>this.#tell(request.userId,pairedMessage)});}
 #budget:ReplyBudget;
 #unpaired:(()=>void)|undefined;
 /** Channel facts (type, parent, tags) of forum posts and their forums (discord-forum.ts), read through the connection of the moment. */
 readonly #facts:ChannelFactsCache;
 /** Child agents' forum posts and sibling threads (discord-forum.ts), kept across restarts. */
 readonly #boards:DiscordBoards;
 /** Renames of conversation posts (Discord allows about two per ten minutes per thread), the state each post should show, and the change under way. */
 readonly #postRenames:RenameBudget;
 #postWanted=new Map<string,{state:PostState;place:Place&{kind:'forum'|'thread'}}>();
 #postWork=new Map<string,Promise<void>>();
 /** Forums whose missing AgentOS tags were tried to be created, and problems already reported (once each while Control runs). */
 #tagCreating=new Map<string,Promise<void>>();
 #forumReported=new Set<string>();
 /**
  * Projects linked to Discord channels (discord-projects.ts, connectProjects): the posts of their task forums known so far (post id →
  * project id), the project conversations watched for runs that start outside Discord, and whether the gateway was identified with
  * the Message Content intent (a project channel is talked to without a mention).
  */
 #projects:DiscordProjectHost|undefined;
 #taskForums:DiscordTaskForums|undefined;
 #taskPosts=new Map<string,string>();
 #deletedCategories=new Set<string>();
 #projectWatch=new Map<string,()=>void>();
 #identifiedContent=false;
 /** The agent in voice channels (discord-voice-call.ts): fed with the main gateway's voice events, driven by `/voice join|leave`. */
 readonly calls:DiscordVoiceCalls|undefined;
 #voiceCalls(voice:NativeVoice,options:VoiceCallOptions){
  return new DiscordVoiceCalls({
   botId:()=>this.#botId,
   gatewaySend:payload=>{const socket=this.#connection?.socket;if(this.#state!=='ready'||!socket||socket.readyState!==1)return false;socket.send(JSON.stringify(payload));return true;},
   post:async(channelId,content,components)=>{const connection=this.#connection;if(!connection)throw new Error('Discord에 연결되어 있지 않습니다.');await this.#lane(connection,channelId).run(()=>this.#poster(connection).send(channelId,{content:content.replaceAll(connection.token,'[삭제됨]'),allowed_mentions:{parse:[]},...components?{components}:{}}));},
   rest:async(method,path,body)=>{const connection=this.#connection;if(!connection)return {ok:false,status:0};const response=await this.#rest(connection,path,body,connection.controller.signal,method);await response.body?.cancel();return {ok:response.ok,status:response.status};},
   isAllowed:userId=>this.#config.allowedUserIds.includes(userId),
   isManager:userId=>this.isManager(userId),
   agent:{submitExternal:input=>this.#voiceSubmit(input),completion:(runId,signal)=>this.agent.completion(runId,signal)},voice,report:message=>this.#report(message),
   ...this.options.voiceSessions?{sessions:this.options.voiceSessions}:{},
  },options);
 }

 /** Words said in a call reach a project's conversation only from people it accepts, as typed ones do. */
 async #voiceSubmit(input:Parameters<NativeChannelGateway['submitExternal']>[0]){
  const place=await this.#projectPlace(input.externalRef),refusal=place?this.#projectRefusal(place.link,input.origin?.userId):null;
  if(refusal)throw new AppError('forbidden','🔒 '+refusal,403);
  return this.agent.submitExternal(place?{...input,externalRef:projectRef(place),...forProject(place)}:input);
 }

 /** Pairing: adds an allowed user without reconnecting (at most 20). */
 allowUser(userId:string):Promise<void>{
  return this.#serial.run(async()=>{
   try{await this.#load();}catch{throw new AppError('service_unavailable','Discord 연결 설정을 읽지 못했습니다.',503);}
   if(this.#config.allowedUserIds.includes(userId))return;
   if(this.#config.allowedUserIds.length>=20)throw new AppError('invalid_input','Discord 허용 사용자는 20명까지입니다. 설정에서 한 명을 뺀 뒤 승인하세요.',422);
   const config={...this.#config,allowedUserIds:[...this.#config.allowedUserIds,userId]};
   await this.store.set(configFile,JSON.stringify(config));
   this.#config=config;
  });
 }
 /** A direct message to a user (opens the DM first); a refusal by Discord is an error for the caller to report. */
 async #tell(userId:string,content:string){
  const connection=this.#connection;
  if(!connection||this.#state!=='ready')return;
  const opened=await this.#rest(connection,'/users/@me/channels',{recipient_id:userId});
  if(!opened.ok){await opened.body?.cancel();throw new Error('Discord DM을 열지 못했습니다.');}
  const channel=DmChannel.parse(await opened.json());
  const sent=await this.#rest(connection,`/channels/${channel.id}/messages`,{content,allowed_mentions:{parse:[]}});
  await sent.body?.cancel();
 }


 status():NativeDiscordStatus {
  return {...this.#config,allowedUserIds:[...this.#config.allowedUserIds],managerUserIds:[...this.#managers],allowedChannels:this.#config.allowedChannels.map(rule=>({...rule,name:this.places.channelName(rule.channelId)??rule.name,guildName:this.places.guildName(rule.guildId)??rule.guildName})),warning:this.#warning,tokenSet:!!this.#token,state:this.#state,botName:this.#botName,error:this.#error,greetings:this.#greetings.map(item=>({...item})),inviteUrl:this.#botId?inviteUrl(this.#botId):null};
 }

 update(input:unknown):Promise<NativeDiscordStatus> {
  return this.#serial.run(async()=>{
   const parsed=NativeDiscordUpdate.safeParse(input);
   if(!parsed.success)throw new AppError('invalid_input','Discord 연결 설정을 확인하세요.',422);
   const {enabled,allowedUserIds,token,clearToken}=parsed.data;
   // A stopped service (another generation leads, or Control is closing) saves the settings without connecting; start() reads them.
   try{await this.#load();}catch{throw new AppError('service_unavailable','Discord 연결 설정을 읽지 못했습니다.',503);}
   const nextToken=clearToken?undefined:token??this.#token;
   if(enabled&&!nextToken)throw new AppError('invalid_input','Discord 연결을 켜려면 봇 토큰이 필요합니다.',422);
   const allowedChannels=await this.#verifyChannels(parsed.data.allowedChannels??this.#config.allowedChannels);
   const botProfile=parsed.data.botProfile??this.#config.botProfile,pairing=parsed.data.pairing??this.#config.pairing;
   const config={enabled,allowedUserIds,allowedChannels,...botProfile===undefined?{}:{botProfile},...pairing===undefined?{}:{pairing}};
   // Managers given must be allowed users; left out, the saved managers stay as far as they are still allowed.
   const managers=parsed.data.managerUserIds??this.#managers.filter(id=>allowedUserIds.includes(id));
   const stray=managerProblem(allowedUserIds,managers);
   if(stray)throw new AppError('invalid_input',stray,422);
   try{
    if(nextToken!==this.#token)await this.store.set(tokenFile,nextToken??'');
    await this.store.set(managersFile,JSON.stringify([...new Set(managers)]));
    await this.store.set(configFile,JSON.stringify(config));
   }catch{this.#loaded=false;throw new AppError('service_unavailable','Discord 연결 설정을 저장하지 못했습니다.',503);}
   this.#managers=[...new Set(managers)];
   const before=this.#discoveryRules();
   this.#config=config;
   if(this.#connection&&this.#state==='ready'){
    const service=this.#messengerProjects,connectorId=this.#applicationId;
    if(service&&connectorId)for(const rule of before)if(!enabled||allowedChannels.length>0&&!allowedChannels.some(next=>next.channelId===rule.channelId&&next.guildId===rule.guildId)){
     this.#placeReads.set(rule.channelId,(this.#placeReads.get(rule.channelId)??0)+1);
     void service.gone({platform:'discord',connectorId,teamId:rule.guildId,channelId:rule.channelId}).catch(error=>this.options.onError?.(error));
    }
    if(enabled)this.#restoreDiscovery(this.#connection);
   }
   this.#token=nextToken;
   // Saving again is how the owner retries a refused intent.
   this.#contentRefused=false;this.#warning=null;
   // Saving is what asks for the first message; a plain Control restart only reconnects.
   this.#restart(true);
   return this.status();
  });
 }

 /** Whether a Discord user is a manager now: on the allowed list and on the manager list. */
 isManager(userId:string):boolean{return this.#config.allowedUserIds.includes(userId)&&this.#managers.includes(userId);}
 /** Why `update(input)` would be refused before it reaches Discord (schema, managers, token), or null. Channels are checked on Discord only when saved. */
 check(input:unknown):string|null{
  const parsed=NativeDiscordUpdate.safeParse(input);
  if(!parsed.success)return settingsProblem('Discord',parsed.error);
  if(parsed.data.enabled&&!(parsed.data.clearToken?undefined:parsed.data.token??this.#token))return 'Discord 연결을 켜려면 봇 토큰이 필요합니다.';
  return managerProblem(parsed.data.allowedUserIds,parsed.data.managerUserIds??this.#managers.filter(id=>parsed.data.allowedUserIds.includes(id)));
 }
 /** Resolves once no message is being delivered (or after `timeoutMs`), so a settings change that reconnects the bot does not cut off a reply. */
 async idle(timeoutMs=30_000){for(let waited=0;this.#active>0&&waited<timeoutMs&&!this.#closed;waited+=200)await delay(200,undefined,{ref:false});}

 /**
  * Each channel is looked up on Discord when it is added (and only then): it must be a text channel of the server it was entered with and
  * visible to the bot. Names come from Discord, never from the request. While the bot is not connected a channel is kept unverified.
  */
 async #verifyChannels(rules:readonly z.infer<typeof NativeDiscordChannel>[]){
  const seen=new Set<string>();
  for(const rule of rules){
   if(seen.has(rule.channelId))throw new AppError('invalid_input','같은 채널이 두 번 들어 있습니다: '+rule.channelId,422);
   seen.add(rule.channelId);
  }
  const connection=this.#state==='ready'?this.#connection:undefined;
  return Promise.all(rules.map(async rule=>{
   const known=this.#config.allowedChannels.find(item=>item.channelId===rule.channelId&&item.guildId===rule.guildId&&item.name!==null);
   if(known)return {...rule,name:known.name,guildName:known.guildName};
   if(!connection)return {...rule,name:null,guildName:null};
   const look=async(path:string)=>{
    const response=await this.#rest(connection,path,undefined,connection.controller.signal,'GET');
    if(!response.ok){await response.body?.cancel();return undefined;}
    return response.json();
   };
   const channel=ChannelInfo.safeParse(await look('/channels/'+rule.channelId).catch(()=>undefined));
   if(!channel.success)throw new AppError('invalid_input','봇이 채널 '+rule.channelId+'을(를) 볼 수 없습니다. 비공개 채널·포럼(🔒)이면 그 채널의 설정 → 권한에 봇(또는 봇 역할)을 추가하고 "채널 보기"를 허용하세요. 봇이 그 서버에 있는지도 확인하세요.',422);
   if(channel.data.guild_id!==rule.guildId)throw new AppError('invalid_input','채널 '+rule.channelId+'은(는) 서버 '+rule.guildId+'에 속해 있지 않습니다.',422);
   if(!talkChannelTypes.has(channel.data.type))throw new AppError('invalid_input','채널 '+rule.channelId+'은(는) 대화할 수 있는 텍스트 채널이나 포럼 채널이 아닙니다.',422);
   const guild=GuildInfo.safeParse(await look('/guilds/'+rule.guildId).catch(()=>undefined));
   return {...rule,name:channel.data.name?.slice(0,100)??null,guildName:guild.success?guild.data.name.slice(0,100):null};
  }));
 }

 /**
  * Starts (or starts again after close: generation mode stops the channel on the generation that hands the leader lease back and
  * starts it again if that generation leads again after a rollback). A start after close reads the settings and the shared state
  * files again (another generation may have changed them) and subscribes each listener once.
  */
 start():Promise<void> {
  if(this.#closed){this.#closed=false;this.#loaded=false;void this.#seen.reload();void this.failures.reload();}
  this.#pair();
  if(this.#projects)this.#projectsChanged();
  // Work an upgrade restart stopped continues in its conversation; when that conversation is a Discord channel, it is followed there.
  // Telegram and Slack conversations share the 'discord' session channel with a 'telegram:'/'slack:' ref; their channels follow them.
  this.#unresumed??=this.agent.onResumed?.(item=>{if(item.channel==='discord'&&item.externalRef&&!isMessengerRef(item.externalRef)&&!categoryRef(item.externalRef)&&!item.externalRef.includes('#category-left:'))void this.#followResumed(item.runId,item.externalRef.split('#')[0]!,item.notice);});
  // A message for a Discord conversation sent from outside Discord (the web, an automation) is shown here, and its run followed.
  this.#unoutside??=this.agent.onOutside?.(item=>{if(item.channel==='discord'&&!isMessengerRef(item.externalRef)&&!item.externalRef.includes('#'))void this.#outside(item).catch(()=>{if(!this.#closed)this.#report('웹에서 보낸 메시지를 Discord에 표시하지 못했습니다.');});});
  // A question a run of a Discord conversation ends on is shown here with its choices, also when the run was started elsewhere.
  // A question that closed with its run (a confirmation card of a sub-agent that timed out, say) turns its card into the note.
  this.#unclosedAsks??=this.agent.onAskClosed?.(item=>void this.forms.closeAsk(item.askId,item.note).catch(()=>undefined));
  // A question answered anywhere else (the web, the CLI, Telegram, Slack): its cards here (DM, channel, report route) show the answer.
  this.#unansweredAsks??=this.agent.onAskAnswered?.(item=>void this.forms.answerAsk(item.askId,item.answer,item.by,item.via).catch(()=>undefined));
  // An automation's run shown on its report route (reportFollow): a question it asks while it goes on is posted in that channel (its
  // card answers into the run's own conversation, managers only); the question it ends on comes below its answer (#live).
  this.#automationTrials??=this.agent.onAutomationTrial?.(item=>void this.forms.trialAsk(item.askId,item.note).catch(()=>undefined));
  this.#unasked??=this.agent.onAsked?.(item=>{
   const report=item.askId?this.#reportRuns.get(item.runId):undefined;
   if(report){void this.#liveAsk({...item,externalRef:report.channelId}).catch(()=>{if(!this.#closed)this.#report('보고 채널에 질문 선택지를 올리지 못했습니다.');});return;}
   if(item.channel==='discord'&&item.externalRef&&!isMessengerRef(item.externalRef))void (item.askId?this.#liveAsk(item):this.#followAsk(item)).catch(()=>{if(!this.#closed)this.#report('Discord에 질문 선택지를 올리지 못했습니다.');});
  });
  // A conversation's title (a model's, or one chosen in the web or by the agent) is shown on its forum post or thread.
  this.#untitled??=this.agent.onTitled?.(item=>{if(item.channel==='discord'&&item.externalRef&&/^\d{5,25}$/.test(item.externalRef))this.#titlePost(item.externalRef,item.title);});
  // Polls and surveys left open by the last run of Control keep counting, and close once connected when their time ran out.
  if(this.agent.askResolution)void this.forms.restoreAsks(id=>this.agent.askResolution!(id));
  else void this.forms.load();
  return this.#serial.run(async()=>{
   if(this.#closed||this.#connection)return;
   try{await this.#load();}catch{this.#fail('Discord 연결 설정을 읽지 못했습니다.');return;}
   if(this.#config.enabled&&!this.#token){this.#fail('Discord 봇 토큰이 설정되지 않았습니다.');return;}
   this.#restart();
  });
 }

 async close():Promise<void> {
  this.#closed=true;
  this.#refollow.clear();
  this.#unpaired?.();this.#unpaired=undefined;
  this.#unresumed?.();this.#unresumed=undefined;
  this.#unoutside?.();this.#unoutside=undefined;
  this.#automationTrials?.();this.#automationTrials=undefined;
  this.#unasked?.();this.#unasked=undefined;this.#unclosedAsks?.();this.#unclosedAsks=undefined;this.#unansweredAsks?.();this.#unansweredAsks=undefined;
  this.#untitled?.();this.#untitled=undefined;
  this.#unchild?.();this.#unchild=undefined;
  this.#childThreads.stop();
  for(const stop of this.#projectWatch.values())stop();
  this.#projectWatch.clear();
  const forms=this.#formsValue;this.#formsValue=undefined;
  forms?.stop();
  await forms?.flush();
  this.#stop();
  this.#state='off';
  this.#botName=this.#error=null;
  await this.#serial.idle();
  await this.users.flush();
  await Promise.all([this.failures.flush(),this.#seen.flush(),this.#boards.flush(),this.#childRecords.flush()]);
 }

 #directory:DiscordUsers|undefined;
 /** Everyone the bot has seen, allowed or not (discord-users.ts). */
 get users():DiscordUsers{return this.#directory??=new DiscordUsers(this.store,{onError:message=>this.#report(message)});}

 /** Records who sent a gateway message or interaction, whether or not they are allowed; names of the server and channel follow when known. */
 #sighted(connection:Connection,type:'MESSAGE_CREATE'|'INTERACTION_CREATE',data:unknown){
  const botId=connection.session?.botId;
  const sighting=botId?sightingOf(type,data,botId):null;
  if(!sighting)return;
  const {channelId,...seen}=sighting;
  void this.users.observe(seen);
  if(!seen.guildId||!channelId)return;
  // The names come from the allowed-channel list, else from Discord (once per channel); a stranger who did not address the bot costs no request.
  const rule=this.#config.allowedChannels.find(item=>item.channelId===channelId&&item.guildId===seen.guildId);
  if(rule?.name||rule?.guildName)void this.users.setPlace(seen.id,{guildId:seen.guildId,...rule.guildName?{guildName:rule.guildName}:{},...rule.name?{channelName:rule.name}:{}});
  if(rule?.name&&rule.guildName||!seen.addressed&&!this.#config.allowedUserIds.includes(seen.id))return;
  void this.#origin(connection,channelId,seen.guildId,undefined,undefined).then(origin=>{
   if(origin.kind==='guild')return this.users.setPlace(seen.id,{guildId:seen.guildId,...origin.guildName?{guildName:origin.guildName}:{},...origin.channelName?{channelName:origin.channelName}:{}});
  }).catch(()=>{});
 }

 /** GETs against Discord for the user lookups; undefined while the bot is not connected. */
 #userRest():UserRest|undefined{
  const connection=this.#state==='ready'?this.#connection:undefined;
  if(!connection)return undefined;
  return async path=>{
   const response=await this.#rest(connection,path,undefined,AbortSignal.any([connection.controller.signal,AbortSignal.timeout(8_000)]),'GET');
   const body=await response.json().catch(()=>undefined) as unknown;
   return {status:response.status,body};
  };
 }

 /** Known users, the allowed and manager users by name, and (with a query) members of the bot's servers. */
 async userList(query?:string):Promise<NativeDiscordUserList>{
  await this.#serial.idle();
  return this.users.view({...query?{query}:{},allowed:this.#config.allowedUserIds,managers:this.#managers,rest:this.#userRest()});
 }

 /** One user by id, resolved on Discord when connected. */
 async userInfo(id:string):Promise<NativeDiscordUser>{
  if(!/^\d{5,25}$/.test(id))throw new AppError('invalid_input','사용자 ID는 5~25자리 숫자여야 합니다.',422);
  await this.#serial.idle();
  return this.users.one(id,{allowed:this.#config.allowedUserIds,managers:this.#managers,rest:this.#userRest()});
 }

 async #load(){
  if(this.#loaded)return;
  const [config,token]=await Promise.all([this.store.get(configFile),this.store.get(tokenFile)]);
  if(config!==undefined)this.#config=DiscordConfig.parse(JSON.parse(config));
  this.#token=token?.trim()||undefined;
  // A damaged manager file means no managers (nobody gains rights by it); managers no longer allowed are dropped.
  const managers=await savedManagers(this.store,managersFile);
  this.#managers=managers.filter(id=>this.#config.allowedUserIds.includes(id));
  // The record is only a courtesy: an unreadable one means greeting again, never a failed start.
  this.#greeted=new Set(z.array(z.string()).max(200).catch([]).parse(await this.store.get(greetedFile).then(text=>text===undefined?[]:JSON.parse(text) as unknown,()=>[])));
  // Child agents' posts of forums (never fails: an unreadable record starts empty).
  await this.#boards.load();
  await this.#childRecords.load();
  // Child posts recorded before child threads were: reconciled like any other.
  for(const board of this.#boards.all())if(!this.#childRecords.get(board.post))this.#childRecords.put({channel:board.post,thread:true,parentChannel:board.parentChannel,guildId:board.guildId,sessionId:board.childSessionId,runId:board.childRunId,title:board.title,forum:board.kind==='forum'?board.board:null,worktree:!!board.worktree,message:null,after:null,named:null,assumed:null,shown:null,endedAt:null,archived:false});
  // A message in a child's thread of a text channel is not a new conversation, also after a restart.
  for(const [,entry] of this.#childRecords.all())if(entry.thread&&!entry.forum&&!this.#boards.get(entry.channel))this.#threads.add(entry.channel);
  this.#loaded=true;
 }

 #report(message:string){
  try{this.options.onError?.(new Error(message));}catch{/* An observer cannot break the gateway loop. */}
 }

 #fail(message:string){
  this.#stop();
  this.#state='error';
  this.#botName=null;
  this.#error=message;
  this.#report(message);
 }

 #stop(){
  const connection=this.#connection;
  this.#connection=undefined;
  if(!connection)return;
  clearTimeout(connection.reconnect);
  connection.stopSocket?.();
  connection.controller.abort();
  this.calls?.closeAll();
 }

 #restart(greet=false){
  this.#stop();
  this.#state='off';
  this.#botName=this.#botId=this.#error=null;
  this.#greetings=[];
  if(this.#closed||!this.#config.enabled||!this.#token)return;
  this.#state='connecting';
  if(greet)this.#greetings=this.#config.allowedUserIds.map(userId=>({userId,state:'pending',detail:'보내는 중입니다.'}));
  const connection:Connection={token:this.#token,controller:new AbortController(),seq:null,attempts:0};
  // Known to the output guard, so the token is masked wherever it would leave (docs/guest-safety.md §5.2).
  safety.registerSecrets([this.#token]);
  this.#connection=connection;
  this.#unchild??=this.agent.onChildRun?.(item=>this.#childThreads.changed(item.sessionId));
  this.#deliveryWake=this.agent.delivery?.wake('discord',connection.controller.signal,()=>this.#state==='ready',async (route,signal)=>{await this.#durableDiscord(connection,route,undefined,signal);});
  void this.#connect(connection);
  // The first message needs only the REST API, so a gateway that cannot connect does not hold it back.
  if(greet)void this.#greetAll(connection).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Discord 첫 메시지를 보내지 못했습니다.');});
 }

 #reconnect(connection:Connection,resetSession=false){
  if(connection.controller.signal.aborted||connection.reconnect)return;
  connection.stopSocket?.();
  if(resetSession){connection.session=undefined;connection.seq=null;this.#botName=null;}
  this.#state='connecting';
  const wait=Math.min(30_000,100*2**connection.attempts);
  connection.attempts=Math.min(connection.attempts+1,9);
  connection.reconnect=setTimeout(()=>{connection.reconnect=undefined;void this.#connect(connection);},wait);
 }

 #gatewayUrl(value:string):URL {
  const url=new URL(value);
  const localTest=this.options.apiBase&&url.protocol==='ws:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if((url.protocol!=='wss:'&&!localTest)||url.username||url.password)throw new Error('Invalid Discord gateway URL');
  url.searchParams.set('v','10');
  url.searchParams.set('encoding','json');
  return url;
 }

 async #connect(connection:Connection){
  const {signal}=connection.controller;
  try{
   if(!connection.gateway){
    const response=await this.#rest(connection,'/gateway/bot');
    if(response.status===401||response.status===403){await response.body?.cancel();if(!signal.aborted)this.#fail(fatalErrors[4004]!);return;}
    if(!response.ok){await response.body?.cancel();throw new Error('Discord gateway discovery failed');}
    connection.gateway=this.#gatewayUrl(GatewayUrl.parse(await response.json()).url);
   }
   if(signal.aborted)return;
   const Socket=this.options.WebSocket??WebSocket;
   const socket=new Socket(connection.session?.url??connection.gateway);
   connection.socket=socket;
   let heartbeat:NodeJS.Timeout|undefined;
   let interval:number|undefined;
   let awaitingAck=false;
   const handshake=setTimeout(()=>this.#reconnect(connection),15_000);
   const active=()=>connection.socket===socket&&!signal.aborted;
   const send=(op:number,d:unknown)=>{if(active()&&socket.readyState===1)socket.send(JSON.stringify({op,d}));};
   const tick=()=>{
    if(!active()||interval===undefined)return;
    if(awaitingAck){this.#reconnect(connection);return;}
    try{send(1,connection.seq);awaitingAck=true;}catch{this.#reconnect(connection);return;}
    heartbeat=setTimeout(tick,interval);
   };
   connection.stopSocket=()=>{
    connection.socket=undefined;
    connection.stopSocket=undefined;
    clearTimeout(handshake);
    clearTimeout(heartbeat);
    if(socket.readyState<2)socket.close();
   };
   socket.addEventListener('close',event=>{
    if(!active())return;
    // Discord refuses the privileged intent until it is switched on for the bot: run on without it rather than going down.
    if(event.code===4014&&this.#wantsContent()){this.#contentRefused=true;this.#warning=contentWarning;this.#report(contentWarning);this.#reconnect(connection,true);return;}
    const fatal=fatalErrors[event.code];
    if(fatal){this.#fail(fatal);return;}
    this.#reconnect(connection,event.code===4007||event.code===4009);
   });
   // The WebSocket close event follows errors and carries the authoritative close code.
   socket.addEventListener('message',event=>{
    if(!active()||typeof event.data!=='string')return;
    try{
     const parsed=Frame.safeParse(JSON.parse(event.data));
     if(!parsed.success)return;
     const {op,d,s,t}=parsed.data;
     if(op===0&&s!=null)connection.seq=s;
     // Threads and forum posts as Discord changes them: what a forum post's place and tags are known by (discord-forum.ts).
     if(op===0&&t==='THREAD_UPDATE')this.#threadRenamed(d);
     // Project channels and their task forums (discord-projects.ts): a deleted one is told or unlinked, a renamed channel's forum follows.
     if(op===0&&(t==='CHANNEL_DELETE'||t==='CHANNEL_UPDATE')&&this.#taskForums&&typeof d==='object'&&d!==null&&typeof (d as {id?:unknown}).id==='string'){
      const changed=d as {id:string;name?:unknown};
      if(t==='CHANNEL_DELETE')void this.#taskForums.deleted(changed.id).catch(()=>undefined);
      else if(typeof changed.name==='string')void this.#taskForums.renamed(changed.id,changed.name).catch(()=>undefined);
     }
     if(op===0&&t==='READY')this.#facts.clear();
     if(op===0&&(t==='CHANNEL_CREATE'||t==='CHANNEL_UPDATE'||t==='THREAD_CREATE'||t==='THREAD_UPDATE'))this.#facts.put(t.startsWith('CHANNEL_')?guildChannel(d):d);
     if(op===0&&t==='GUILD_CREATE'&&d&&typeof d==='object'){
      const guild=d as {id?:string;channels?:unknown[];threads?:unknown[]};
      for(const list of [guild.channels,guild.threads])if(Array.isArray(list))for(const item of list){
       if(item&&typeof item==='object')this.#facts.put({parent_id:null,...item,guild_id:guild.id});
      }
     }
     if(op===0&&(t==='CHANNEL_DELETE'||t==='THREAD_DELETE')&&d&&typeof d==='object'&&typeof (d as {id?:unknown}).id==='string'){
      const {id,type}=d as {id:string;type?:number};
      if(t==='CHANNEL_DELETE'&&(type===4||this.#facts.known(id)?.type===4||this.places.channelType(id)===4||this.#projects?.links().some(link=>link.categoryId===id))){
       this.#deletedCategories.add(id);
       if(this.#deletedCategories.size>3000)this.#deletedCategories.delete(this.#deletedCategories.values().next().value!);
      }
      this.#facts.drop(id);this.#taskPosts.delete(id);
     }
     if(op===0){this.#placeEvent(t,d);this.#discoverEvent(connection,t,d);}
     if(op===10&&interval===undefined){
      interval=Hello.parse(d).heartbeat_interval;
      const jitter=this.options.now?Math.abs(this.options.now()%1000)/1000:Math.random();
      heartbeat=setTimeout(tick,Math.floor(interval*jitter));
      if(connection.session)send(6,{token:connection.token,session_id:connection.session.id,seq:connection.seq});
      else{
       this.#identifiedContent=this.#wantsContent();
       send(2,{token:connection.token,intents:(this.#wantsContent()?intents|messageContentIntent:intents)|(this.calls?voiceStatesIntent:0)|(this.#wantsReactions()?reactionsIntent:0),properties:{os:process.platform,browser:'AgentOS',device:'AgentOS'}});
      }
     }else if(op===1){send(1,connection.seq);awaitingAck=true;}
     else if(op===11)awaitingAck=false;
     else if(op===7)this.#reconnect(connection);
     else if(op===9)this.#reconnect(connection,d!==true);
     else if(op===0&&t==='READY'){
      const ready=Ready.parse(d);
      connection.session={id:ready.session_id,url:this.#gatewayUrl(ready.resume_gateway_url),botId:ready.user.id};
      this.#botName=ready.user.username.replaceAll(connection.token,'[삭제됨]');
      this.#botId=ready.user.id;
      this.#state='ready';
      this.#refollowReady(connection);
      this.#childThreads.start(connection.controller.signal);
      this.#deliveryWake?.();
      void this.#sendProjectReports();
      connection.attempts=0;
      clearTimeout(handshake);
      this.#applicationId=ready.application?.id??ready.user.id;
      this.#restoreDiscovery(connection);
      void this.#registerCommands(connection,this.#applicationId);
      // A new session (not a resume): what arrived while there was none is read from the channels (discord-history.ts).
      void this.#catchUp(connection).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Discord에서 놓친 메시지를 읽지 못했습니다.');});
      // Each project channel's task forum is checked (found or created when missing) whenever the bot connects.
      void this.#taskForums?.ensureAll();
      if(this.#config.botProfile!==false){send(3,botPresence);void this.#setProfile(connection,ready.user.id);}
     }else if(op===0&&t==='RESUMED'&&connection.session){
      this.#state='ready';
      this.#refollowReady(connection);
      this.#childThreads.start(connection.controller.signal);
      this.#deliveryWake?.();
      void this.#sendProjectReports();
      connection.attempts=0;
      clearTimeout(handshake);
     }else if(op===0&&t==='MESSAGE_CREATE'&&connection.session){
      this.#sighted(connection,'MESSAGE_CREATE',d);
      const seen=Seen.safeParse(d);
      if(seen.success)this.#appeared(connection.session.botId,seen.data);
      const message=Message.safeParse(d);
      if(message.success)this.#receive(connection,connection.session.botId,message.data);
     }else if(op===0&&t==='INTERACTION_CREATE'&&connection.session){
      this.#sighted(connection,'INTERACTION_CREATE',d);
      // A slash command: the agent's commands, registered for the bot on READY.
      const command=CommandInteraction.safeParse(d);
      if(command.success){void this.#command(connection,command.data).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Discord 슬래시 명령을 처리하지 못했습니다.');});return;}
      // A click on a question's button or menu, or its submitted form; no intent is needed for these.
      const interaction=Interaction.safeParse(d);
      if(interaction.success)void this.#interact(connection,interaction.data).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Discord 선택지 응답을 처리하지 못했습니다.');});
      else if([3,5].includes(Number((d as {type?:unknown}|null)?.type)))this.#report('Discord 선택지 응답의 형식을 읽지 못했습니다.');
     }else if(op===0&&t==='MESSAGE_REACTION_ADD'&&connection.session){
      const reaction=ReactionAdd.safeParse(d);
      if(reaction.success)void this.#reacted(connection,connection.session.botId,reaction.data).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Discord 반응을 처리하지 못했습니다.');});
     }else if(op===0&&t&&connection.session&&this.calls&&voiceEvents.has(t))this.calls.gatewayEvent(t,d);
    }catch{this.#report('Discord 게이트웨이 이벤트를 처리하지 못했습니다.');}
   });
  }catch{
   if(signal.aborted)return;
   this.#report('Discord 게이트웨이에 연결하지 못했습니다.');
   this.#reconnect(connection);
  }
 }

 /** Whether the identify asks for the Message Content intent: some allowed channel is answered without a mention, and Discord has not refused it. */
 #wantsContent(){return !this.#contentRefused&&(this.#config.allowedChannels.some(rule=>!rule.requireMention)||!!this.#projects?.links().some(link=>!link.main&&(link.channelId||link.forumId)));}
 /** Whether the identify asks for reactions: a channel list (a forum on it gets child posts) or child posts kept from before. */
 #wantsReactions(){return this.#config.allowedChannels.length>0||this.#boards.size>0||!!this.#projects?.links().length;}

 /**
  * A message appeared in a channel: a live status of that channel is no longer at its bottom and moves down (#live debounces it).
  * The bot's own ordinary messages (live views, replies, answers) are handled where they are posted; its system messages
  * ("started a thread") and everybody else's messages count.
  */
 #appeared(botId:string,message:z.infer<typeof Seen>){
  if(message.author?.id===botId&&(message.type===undefined||message.type===0||message.type===19))return;
  for(const view of this.#below.values())if(view.channelId===message.channel_id)view.notify();
 }
 /**
  * Sends the typing indicator to a channel every few seconds until the returned function is called (or the connection closes). One
  * loop per `key`: asking again while it runs changes nothing and returns a no-op, so a run never gets two.
  */
 #typing(connection:Connection,key:string,channelId:string):()=>void{
  if(this.#typers.has(key))return ()=>undefined;
  const control=new AbortController(),signal=AbortSignal.any([connection.controller.signal,control.signal]);
  this.#typers.set(key,control);
  void (async()=>{
   let reported=false;
   try{
    while(!signal.aborted){
     try{const response=await this.#rest(connection,`/channels/${channelId}/typing`,undefined,signal);await response.body?.cancel();if(!response.ok)throw new Error('HTTP '+response.status);}
     catch{if(!signal.aborted&&!reported){reported=true;this.#report('Discord 입력 중 표시를 보내지 못했습니다.');}}
     try{await delay(this.options.typingEveryMs??8_000,undefined,{signal});}catch{return;}
    }
   }finally{if(this.#typers.get(key)===control)this.#typers.delete(key);}
  })();
  return ()=>control.abort();
 }

 /**
  * A message for the agent. `hooks.retry`: handled again although it was before (the retry button, /retry), under a new idempotency
  * key; `hooks.submitted`: told once the agent took it (a catch-up hands messages over one after another). Returns the delivery.
  */
 #receive(connection:Connection,botId:string,message:z.infer<typeof Message>,hooks:{retry?:string;submitted?:()=>void;guest?:boolean}={}):Promise<void>|undefined{
  const {author,id,channel_id,guild_id,mentions,webhook_id}=message;
  // Other bots, webhooks and the bot's own messages are never answered (no bot-to-bot loops).
  if(automatedSender({bot:author.bot,webhook:webhook_id,userId:author.id,selfId:botId}))return;
  const mentioned=mentions?.some(mention=>mention.id===botId)===true;
  // Someone not on the allow list is a guest only where discord.guestAccess lets them in (off by default: as before, refused).
  const guest=!this.#config.allowedUserIds.includes(author.id)&&safety.admitGuest('discord',author.id,!guild_id||mentioned);
  if(!guest&&!this.#config.allowedUserIds.includes(author.id)){
   // A stranger in a DM gets a pairing code a manager approves with /pairing; in a server channel nothing is issued.
   if(!guild_id)void this.#stranger(connection,message).catch(()=>undefined);
   return;
  }
  if(guest)hooks={...hooks,guest:true};
  // A child agent's forum post (or sibling thread): the owner manages that child there (discord-forum.ts).
  const board=guild_id?this.#boards.get(channel_id):undefined;
  if(board)return guest?undefined:this.#boardMessage(connection,message,board,mentioned,hooks);
  // Only grandfathered project channels (and their task posts) bypass ordinary channel/mention rules.
  if(guild_id&&!this.#threads.has(channel_id)&&this.#projects?.links().some(link=>link.guildId===guild_id&&(link.channelId||link.forumId))){
   return this.#projectPlace(channel_id).then(found=>{
    if(found?.legacy&&found.link.guildId===guild_id)return guest?undefined:this.#accept(connection,botId,message,hooks);
    return this.#listedChannel(connection,botId,message,hooks,mentioned);
   });
  }
  return this.#listedChannel(connection,botId,message,hooks,mentioned);
 }
 /** A message of a DM or of a server channel that is not a project's: the allowed-channel and mention rules (see #receive). */
 #listedChannel(connection:Connection,botId:string,message:z.infer<typeof Message>,hooks:{retry?:string;submitted?:()=>void;guest?:boolean},mentioned:boolean):Promise<void>|undefined{
  const {channel_id,guild_id}=message;
  // A thread the bot opened for a child agent is not a channel to talk in: a mention there is answered with a note.
  if(guild_id&&!this.#threads.has(channel_id)){
   const channels=this.#config.allowedChannels;
   // With a list, only its channels count, and a channel set to require a mention still needs one; without one, any channel on a mention.
   if(channels.length){
    const rule=channels.find(item=>item.channelId===channel_id&&item.guildId===guild_id);
    // Not listed itself: it may be a post of a listed forum (Discord gives the post's id, the forum is its parent); looked up once.
    if(!rule){
     if(!channels.some(item=>item.guildId===guild_id))return;
     return this.#ruleOf(channel_id,guild_id).then(found=>{
      if(!found||found!=='any'&&found.requireMention&&!mentioned)return;
      return this.#accept(connection,botId,message,hooks);
     });
    }
    if(rule.requireMention&&!mentioned)return;
   }else if(!mentioned)return;
  }else if(guild_id&&!mentioned)return;
  return this.#accept(connection,botId,message,hooks);
 }
 /**
  * The allowed-channel rule a server channel is answered under: its own, or for a post of a listed forum the forum's. 'any': there
  * is no list (every channel, on a mention). Null: not allowed. A forum post's parent is looked up once (discord-forum.ts).
  */
 async #ruleOf(channelId:string,guildId:string):Promise<NativeDiscordChannel|'any'|null>{
  const channels=this.#config.allowedChannels;
  const own=channels.find(item=>item.channelId===channelId&&item.guildId===guildId);
  if(own)return own;
  const legacy=this.#projects?.links().some(link=>link.guildId===guildId&&(link.channelId||link.forumId))?await this.#projectPlace(channelId):null;
  if(legacy?.legacy&&legacy.link.guildId===guildId)return {guildId,channelId,name:null,guildName:null,requireMention:false};
  if(!channels.length)return 'any';
  if(!channels.some(item=>item.guildId===guildId))return null;
  const place=await placeOf(this.#facts,channelId).catch(():Place=>({kind:'channel'}));
  // A public thread of a project's main channel is one of its task conversations, under the rule of that channel.
  if(place.kind==='thread'&&!legacy?.task){return null;}
  if(place.kind==='channel')return null;
  return channels.find(item=>item.channelId===place.board&&item.guildId===guildId)??null;
 }
 /** Whether the bot is used in this server channel at all (slash commands, buttons): listed, a post of a listed forum, or no list. */
 async #usableIn(channelId:string,guildId:string):Promise<boolean>{return !!await this.#ruleOf(channelId,guildId);}
 /** A message that passed the user and channel checks (see #receive). */
 #accept(connection:Connection,botId:string,message:z.infer<typeof Message>,hooks:{retry?:string;submitted?:()=>void;guest?:boolean}):Promise<void>|undefined{
  const {author,id,channel_id,guild_id}=message;
  if(this.#threads.has(channel_id)){
   if(this.#recent.has(id))return;
   this.#recent.add(id);
   void this.#rest(connection,`/channels/${channel_id}/messages`,{content:threadNote,allowed_mentions:{parse:[]},flags:suppressNotifications}).then(response=>response.body?.cancel()).catch(()=>{});
   return;
  }
  const text=(guild_id?message.content.replace(new RegExp(`<@!?${botId}>`,'g'),''):message.content).trim();
  const files=message.attachments??[];
  // A message with only a picture is still a message: it is never dropped silently.
  if(!text&&!files.length)return;
  if(!hooks.retry&&this.#recent.delete(id)){this.#recent.add(id);return;}
  // Many messages can be worked on at once; past that the owner is told, never silently ignored.
  if(this.#active>=maxConcurrentDeliveries){
   this.#recent.add(id);
   this.#react(connection,channel_id,id,reactionIcons.failed);
   void this.#rest(connection,`/channels/${channel_id}/messages`,{content:'지금 동시에 처리 중인 메시지가 너무 많습니다('+maxConcurrentDeliveries+'개). 하나가 끝난 뒤 다시 보내 주세요.',allowed_mentions:{parse:[]},flags:suppressNotifications}).then(response=>response.body?.cancel()).catch(()=>{});
   return;
  }
  this.#recent.add(id);
  if(this.#recent.size>500)this.#recent.delete(this.#recent.values().next().value!);
  this.#seen.accepted(channel_id,id,{dm:!guild_id,userId:author.id,guildId:guild_id??null});
  // Too many automatic answers in this channel within a minute: pause, say so once, then stay silent.
  const verdict=this.#budget.take(channel_id);
  if(verdict!=='ok'){
   if(verdict==='notice')void this.#rest(connection,`/channels/${channel_id}/messages`,{content:loopNotice,allowed_mentions:{parse:[]},flags:suppressNotifications}).then(response=>response.body?.cancel()).catch(()=>{});
   return;
  }
  // A guest's message never triggers automations (they could act with the owner's rights).
  if(!hooks.guest)publishAutomationEvent('discord.message',{channelId:channel_id,guildId:guild_id??null,dm:!guild_id,sender:message.member?.nick||author.global_name||author.username||null,userId:author.id,message:text.slice(0,2000),messageId:id});
  this.#active++;
  // Read: the owner sees at once that the bot has the message.
  this.#react(connection,channel_id,id,reactionIcons.read);
  // The name shown for this message in AgentOS: the server nickname, else the display name, else the user name.
  const sender=message.member?.nick||author.global_name||author.username||undefined;
  const discovery=hooks.guest?undefined:this.#discoverAccepted(connection,guild_id,channel_id);
  const deliver=()=>this.#deliver(connection,channel_id,id,text,!!guild_id,files,{...sender?{sender}:{},from:{guildId:guild_id,userId:author.id},...hooks});
  const delivery=(discovery?discovery.then(deliver):deliver()).catch(error=>{
   // The answer never arrived (Discord refused it, the connection dropped): kept for the retry button and /retry.
   void this.failures.record({chatId:channel_id,messageId:id,userId:author.id,reason:'전송 실패: '+(error instanceof Error?error.message:String(error)).replaceAll(connection.token,'[삭제됨]')});
   if(!connection.controller.signal.aborted)this.#report('Discord 메시지를 전달하지 못했습니다.');
  }).finally(()=>{this.#active--;});
  return delivery;
 }

 /** A stranger wrote the bot in a DM: with pairing on they get their six-digit code (once; a live code is not repeated). */
 async #stranger(connection:Connection,message:z.infer<typeof Message>){
  const pairing=this.options.pairing;
  if(!pairing||this.#config.pairing===false||this.#recent.has(message.id))return;
  this.#recent.add(message.id);
  if(this.#recent.size>500)this.#recent.delete(this.#recent.values().next().value!);
  const {author}=message,name=message.author.global_name||author.username||author.id;
  const issued=await pairing.request({platform:'discord',userId:author.id,name,username:author.username??null,place:'DM'});
  const content=issued===null?pairingFullMessage:issued.fresh?pairingMessage('discord',issued.code,pairing.minutes):null;
  if(content)await this.#lane(connection,message.channel_id).run(async()=>{const response=await this.#rest(connection,`/channels/${message.channel_id}/messages`,{content,allowed_mentions:{parse:[]}});await response.body?.cancel();});
 }

 /** What the child-thread reconciler needs of this connection. */
 #childHost():ChildThreadHost{
  const current=()=>{const connection=this.#connection;if(!connection||this.#state!=='ready')throw new Error('Discord에 연결되어 있지 않습니다.');return connection;};
  return {
   store:this.store,agent:this.agent,records:this.#childRecords,
   request:async(method,path,body)=>{
    const connection=current(),renamed=method==='PATCH'?/^\/channels\/(\d+)$/.exec(path)?.[1]:undefined,name=(body as {name?:unknown}|undefined)?.name;
    // Its own rename, not the owner's (#threadRenamed).
    if(renamed&&typeof name==='string')this.#postNamed.set(renamed,name);
    return this.#rest(connection,path,body,connection.controller.signal,method==='POST'?undefined:method,'return');
   },
   lane:(channelId,task)=>this.#lane(current(),channelId).run(task),
   tags:async(entry,state)=>{
    if(!entry.forum)return null;
    const connection=current(),facts=await this.#facts.facts(entry.channel);
    return this.#boardTags(connection,entry.forum,['child',...entry.worktree?['worktree' as const]:[],statusTag(state)],facts?.applied_tags??[]);
   },
   botId:()=>this.#botId,
   guilds:()=>[...new Set([...this.#config.allowedChannels.map(rule=>rule.guildId),...(this.#projects?.links()??[]).flatMap(link=>link.guildId?[link.guildId]:[])])],
   redact:text=>{const connection=this.#connection;return connection?this.#mask(connection,text):text;},
   report:message=>this.#report(message),
  };
 }

 /** A 429 is waited out and retried (up to three times), unless `rateLimited` is 'return': then the 429 response is returned as it is. */
 async #rest(connection:Connection,path:string,body?:object,signal=connection.controller.signal,method?:'PATCH'|'GET'|'PUT'|'DELETE',rateLimited:'wait'|'return'='wait'):Promise<Response>{
  const apiBase=(this.options.apiBase??'https://discord.com/api/v10').replace(/\/+$/,'');
  const fetcher=this.options.fetch??fetch;
  // `attachedFiles` (a confirmation card's command.txt, discord-ask.ts callFile; the table images of an answer) go as multipart files beside the JSON payload.
  const files=body&&Array.isArray((body as {attachedFiles?:unknown}).attachedFiles)?(body as {attachedFiles:{name:string;content:string|Uint8Array<ArrayBuffer>;type?:string;description?:string}[]}).attachedFiles:undefined;
  const headers={Authorization:`Bot ${connection.token}`,...(body&&!files?{'Content-Type':'application/json'}:{})};
  let requestBody:string|FormData|undefined=body===undefined?undefined:JSON.stringify(body);
  if(files){
   const {attachedFiles:_files,...payload}=body as Record<string,unknown>;
   const form=new FormData();
   form.set('payload_json',JSON.stringify({...payload,attachments:files.map((file,index)=>({id:index,filename:file.name,...file.description?{description:file.description}:{}}))}));
   files.forEach((file,index)=>form.set('files['+index+']',new Blob([file.content],{type:file.type??'text/plain;charset=utf-8'}),file.name));
   requestBody=form;
  }
  // Own a single budget for headers, the body, and every rate-limit retry.
  const budget=this.options.requestDeadlineMs??15_000,end=Date.now()+budget;
  return channelDeadline(budget,signal,async requestSignal=>{
   for(let attempt=0;;attempt++){
    requestSignal.throwIfAborted();
    const remote=await fetcher(apiBase+path,{method:method??(getPaths.has(path)?'GET':'POST'),headers,body:requestBody,redirect:'error',signal:requestSignal});
    const bytes=remote.body?await remote.arrayBuffer():null;
    const response=new Response(bytes,{status:remote.status,statusText:remote.statusText,headers:remote.headers});
    if(response.status!==429||rateLimited==='return')return response;
    const limit=RateLimit.safeParse(await response.json());
    const wait=limit.success?Math.ceil(limit.data.retry_after*1000):Infinity;
    if(attempt===3||wait>=end-Date.now())throw new Error('Discord 요청 제한을 초과했습니다.');
    await delay(wait,undefined,{signal:requestSignal});
   }
  });
 }

 /** Opens a DM with each allowed user who has not been greeted by this bot yet and sends them the first message. */
 async #greetAll(connection:Connection){
  const {signal}=connection.controller;
  const allowed=new Set(this.#config.allowedUserIds);
  let botId:string;
  try{
   const me=await this.#rest(connection,'/users/@me');
   if(!me.ok){
    await me.body?.cancel();
    const detail=me.status===401?fatalErrors[4004]!:'Discord에서 봇 정보를 읽지 못했습니다(HTTP '+me.status+').';
    if(!signal.aborted)this.#greetings=this.#greetings.map(item=>({...item,state:'failed',detail}));
    return;
   }
   botId=Me.parse(await me.json()).id;
  }catch{
   signal.throwIfAborted();
   this.#greetings=this.#greetings.map(item=>({...item,state:'failed',detail:'Discord에 연결하지 못했습니다.'}));
   return;
  }
  this.#botId=botId;
  // Removing someone and adding them back greets them again; a user who stays on the list is greeted only once.
  this.#greeted=new Set([...this.#greeted].filter(key=>!key.startsWith(botId+':')||allowed.has(key.slice(botId.length+1))));
  for(const userId of allowed){
   const key=botId+':'+userId;
   const set=(item:NativeDiscordGreeting)=>{if(!signal.aborted)this.#greetings=this.#greetings.map(current=>current.userId===userId?item:current);};
   if(this.#greeted.has(key)){set({userId,state:'already',detail:'이미 첫 메시지를 보냈습니다.'});continue;}
   const result=await this.#greetOne(connection,userId);
   signal.throwIfAborted();
   set(result);
   if(result.state==='sent')this.#greeted.add(key);
  }
  try{await this.store.set(greetedFile,JSON.stringify([...this.#greeted]));}catch{this.#report('Discord 첫 메시지 기록을 저장하지 못했습니다.');}
 }

 /**
  * The text channels of every server the bot was invited to, with whether it may post and open threads there. Read live from
  * Discord each time; nothing is stored. Needs a connected bot.
  */
 async channels():Promise<NativeDiscordChannelList>{
  const connection=this.#connection,botId=this.#botId??connection?.session?.botId;
  if(!connection||!botId)throw new AppError('conflict','먼저 봇 토큰을 저장하고 Discord 연결을 켜세요. 연결된 뒤에 채널 목록을 불러올 수 있습니다.',409);
  const get=async(path:string)=>{
   const response=await this.#rest(connection,path,undefined,connection.controller.signal,'GET');
   if(!response.ok){await response.body?.cancel();throw Object.assign(new Error('Discord 요청 실패'),{status:response.status});}
   return await response.json() as unknown;
  };
  let guilds:z.infer<typeof Guild>[];
  try{guilds=z.array(Guild).parse(await get('/users/@me/guilds?limit=200'));}
  catch{
   if(connection.controller.signal.aborted)throw new AppError('service_unavailable','Discord 연결이 바뀌었습니다. 다시 시도하세요.',503);
   throw new AppError('service_unavailable','Discord에서 봇이 들어간 서버 목록을 읽지 못했습니다.',503);
  }
  const result:NativeDiscordGuildOption[]=[];
  const redact=(value:string)=>clip(value.replaceAll(connection.token,'[삭제됨]'),100);
  for(const guild of guilds.slice(0,25)){
   try{
    const [member,raw]=await Promise.all([get(`/guilds/${guild.id}/members/${botId}`),get(`/guilds/${guild.id}/channels`)]);
    const roles=Member.parse(member).roles,list=z.array(GuildChannel).parse(raw);
    const base=guild.owner?P.admin:BigInt(guild.permissions);
    const categories=new Map(list.filter(item=>item.type===4).map(item=>[item.id,item]));
    const order=(item:z.infer<typeof GuildChannel>)=>{const parent=item.parent_id?categories.get(item.parent_id):undefined;return [parent?parent.position??0:-1,item.position??0] as const;};
    const channels:NativeDiscordChannelOption[]=list.filter(item=>talkChannelTypes.has(item.type))
     .sort((a,b)=>{const [pa,ca]=order(a),[pb,cb]=order(b);return pa-pb||ca-cb;})
     .flatMap(item=>{
      const perms=channelPermissions(base,guild.id,botId,roles,item.permission_overwrites??[]);
      const parent=item.parent_id?categories.get(item.parent_id):undefined;
      // A forum's posts are created with Send Messages alone (Discord ignores Create Public Threads there).
      const forum=forumTypes.has(item.type);
      // A channel the bot cannot see is listed too, disabled with the reason: a private channel or forum the bot was not added to
      // used to vanish from this list, and adding it by id failed with "봇이 채널을 볼 수 없습니다" (2026-12-14, a private forum).
      if(!(perms&P.view))return [{id:item.id,name:redact(item.name??item.id),category:parent?.name?redact(parent.name):null,canSend:false,canThread:false,canView:false,...forum?{forum:true}:{}}];
      return [{id:item.id,name:redact(item.name??item.id),category:parent?.name?redact(parent.name):null,canSend:!!(perms&P.send),canThread:(forum||!!(perms&P.threads))&&!!(perms&P.sendInThreads),...forum?{forum:true}:{}}];
     });
    result.push({id:guild.id,name:redact(guild.name),channels,error:null});
   }catch{
    if(connection.controller.signal.aborted)throw new AppError('service_unavailable','Discord 연결이 바뀌었습니다. 다시 시도하세요.',503);
    result.push({id:guild.id,name:redact(guild.name),channels:[],error:'이 서버의 채널을 읽지 못했습니다.'});
   }
  }
  return {guilds:result};
 }

 async #greetOne(connection:Connection,userId:string):Promise<NativeDiscordGreeting>{
  const refused=async(response:Response):Promise<NativeDiscordGreeting>=>{
   const code=DiscordError.safeParse(await response.json().catch(()=>null));
   return {userId,state:'failed',detail:(code.success?greetFailures[code.data.code]:undefined)??'Discord가 첫 메시지를 거부했습니다(HTTP '+response.status+').'};
  };
  try{
   const opened=await this.#rest(connection,'/users/@me/channels',{recipient_id:userId});
   if(!opened.ok)return await refused(opened);
   const channel=DmChannel.parse(await opened.json());
   const sent=await this.#rest(connection,`/channels/${channel.id}/messages`,{content:greetingText,allowed_mentions:{parse:[]}});
   if(!sent.ok)return await refused(sent);
   await sent.body?.cancel();
   return {userId,state:'sent',detail:'첫 메시지를 보냈습니다.'};
  }catch{
   connection.controller.signal.throwIfAborted();
   return {userId,state:'failed',detail:'Discord에 첫 메시지를 보내지 못했습니다.'};
  }
 }

 /** A text on its way out: the bot token and every other known secret value masked; for a guest also secret shapes and paths. */
 #mask(connection:Connection,value:string,guest=false):string{
  const text=safety.maskExact(value.replaceAll(connection.token,'[삭제됨]'));
  return guest?safety.guestRedact(text):text;
 }
 /** Runs of guests (their live view is masked like their answer). */
 #guestRuns=new Set<string>();
 async #deliver(connection:Connection,channelId:string,id:string,text:string,guild:boolean,files:readonly z.infer<typeof Attachment>[]=[],options:{key?:string;sender?:string;from?:{guildId?:string|undefined;userId?:string|undefined};retry?:string;submitted?:()=>void;guest?:boolean}={}){
  const {signal}=connection.controller,guest=options.guest===true;
  // In a project's channel or a post of its task forum the conversation is the project's (bound to its channel, discord-projects.ts):
  // `ref` names it, while the answer is shown where the message was written. A guest never talks to a project.
  const project=guild?await this.#projectPlace(channelId):null,ref=project?projectRef(project):channelId;
  if(project&&guest)return;
  // The bot token and every other known secret value; a guest's answer also loses secret shapes and paths (docs/guest-safety.md §5.2).
  const redact=(value:string)=>this.#mask(connection,value,guest);
  const post=async(path:string,body?:object,requestSignal=signal)=>{
   const response=await this.#rest(connection,`/channels/${channelId}/${path}`,body,requestSignal);
   await response.body?.cancel();
   if(!response.ok)throw new Error('Discord 메시지 요청에 실패했습니다.');
  };
  const reply=async(value:string,interim=false,ping=false)=>{
   let first=true;
   for(const content of replyChunks(redact(value))){
    const target=first&&!interim&&!options.key&&id;
    await post('messages',{content,allowed_mentions:{parse:[],...target&&guild&&ping?{replied_user:true}:{}},...target?{message_reference:{message_id:target,fail_if_not_exists:false}}:{flags:suppressNotifications}});
    first=false;
   }
  };
  // Only a message the owner typed carries a state reaction; an answer to a button has no message of theirs.
  const reacts=!options.key;
  const mark=(emoji:string)=>{if(reacts)this.#react(connection,channelId,id,emoji);};
  // A failure of an owner message is kept and answered with the retry button (an answer to a button has no message to retry).
  const failed=async(value:string)=>{
   if(options.key){await reply(value);return;}
   void this.failures.record({chatId:channelId,messageId:id,userId:options.from?.userId,reason:value});
   await post('messages',{content:clip(redact(value),1900),components:retryRow(id),allowed_mentions:{parse:[],...guild?{replied_user:true}:{}},message_reference:{message_id:id,fail_if_not_exists:false}});
  };
  if(project){
   // The project's access (and its state) decide, besides the allowed list; the channel stays the project's (no /new, no switching). A task thread is a conversation of its own.
   const refusal=this.#projectRefusal(project.link,options.from?.userId);
   if(refusal){mark(reactionIcons.failed);await reply('🔒 '+refusal);return;}
   const named=parseNativeCommand(text);
   if(!project.task&&named&&(named.name==='new'||named.name==='sessions'||named.name==='resume'&&(!named.args||looksLikeSessionId(named.args)))){mark(reactionIcons.interrupted);await reply('이 채널은 프로젝트 "'+project.link.name+'"의 대화에 고정되어 있어 세션을 바꾸지 않습니다. 멈춘 작업은 `/resume <메모>`로 이어 갑니다.');return;}
  }
  // `/retry [message id]`: the newest failed message of this channel (or the one named) is handled again.
  const retry=!options.key&&!files.length&&!guest?parseRetryCommand(text):null;
  if(retry){await reply(await this.#retry(connection,channelId,retry.id,options.from?.userId??'',options.from?.guildId));mark(reactionIcons.succeeded);return;}
  if(text.length>32000){mark(reactionIcons.interrupted);await reply('메시지가 너무 깁니다. 32,000자 이하로 줄여서 보내 주세요.');return;}
  // `/voice on|off` switches spoken answers of this channel; it is answered here and never reaches the agent.
  const spoken=!options.key&&!files.length&&!guest&&this.options.voice?await voiceCommand(this.options.voice,channelId,text):null;
  if(spoken!==null){await reply(spoken);mark(reactionIcons.succeeded);return;}
  // A typed side command (/usage, /btw …) is answered beside the conversation: no run, nothing recorded.
  // A guest only talks: no side commands, no /resume (their message goes to the agent as it is).
  const command=!options.key&&!files.length&&!guest&&this.agent.side?parseNativeCommand(text):null;
  // `/resume` alone: the list of earlier sessions as a select menu (discord-resume-picker.ts), usable only by whoever typed it.
  if(command?.name==='resume'&&!command.args&&this.agent.resumeChoices&&this.agent.switchSession&&options.from?.userId){
   let choices:Awaited<ReturnType<NonNullable<NativeChannelGateway['resumeChoices']>>>;
   try{choices=await this.agent.resumeChoices({channel:'discord',externalRef:channelId});}
   catch(error){signal.throwIfAborted();mark(reactionIcons.interrupted);await reply('⚠️ '+redact(error instanceof Error?error.message:String(error)).slice(0,500));return;}
   signal.throwIfAborted();
   const menu=resumeMenu(choices,{user:options.from.userId});
   if(!menu){await reply(noResumeChoices);mark(reactionIcons.succeeded);return;}
   await post('messages',{content:menu.content,components:menu.components,allowed_mentions:{parse:[]},message_reference:{message_id:id,fail_if_not_exists:false}});mark(reactionIcons.succeeded);return;
  }
  if(command&&isSideCommand(command)){
   let answer:Awaited<ReturnType<NonNullable<NativeChannelGateway['side']>>>;
   try{answer=await this.agent.side!({channel:'discord',externalRef:ref,message:text,userId:options.from?.userId,sender:options.sender});}
   catch(error){signal.throwIfAborted();mark(reactionIcons.interrupted);await reply('⚠️ '+redact(error instanceof Error?error.message:String(error)).slice(0,500));return;}
   signal.throwIfAborted();
   // `/model` alone comes back as a form: a select menu of the models (discord-model-picker.ts).
   const menu=answer?.choices||answer?.providers?modelMenu(answer):null;
   if(menu){await post('messages',{content:sideHeader+menu.content,components:menu.components,allowed_mentions:{parse:[]},message_reference:{message_id:id,fail_if_not_exists:false}});mark(reactionIcons.succeeded);return;}
   if(answer?.neon){await reply(sideHeader+answer.text.trim());await post('messages',{...neonButtons(answer.neon),allowed_mentions:{parse:[]}});mark(reactionIcons.succeeded);return;}
   if(answer){await reply((answer.channelBound===undefined?sideHeader:'')+(answer.text.trim()||'(빈 답변)'));mark(reactionIcons.succeeded);return;}
  }
  const {pictures,voices,documents,skipped}=await this.#pictures(connection,files);
  // What could not be taken is said plainly, so the owner knows exactly what the agent got.
  if(!text&&!pictures.length){mark(reactionIcons.interrupted);await reply('받을 수 있는 내용이 없습니다.'+(skipped.length?'\n'+skipped.map(line=>'⚠️ '+line).join('\n'):''));return;}
  const photos=pictures.filter(item=>!voices.includes(item));
  // Received pictures/voice are not announced (owner: just keep answering in place); only problems are.
  let notice=skipped.map(line=>'⚠️ '+line).join('\n');
  // An audio-only message stays empty here: its transcript becomes the text (NativeAgentService.submitExternal).
  let message=text||(photos.length?photos.every(item=>documents.includes(item))?documentsOnlyMessage:'(사진만 보냈습니다. 사진을 보고 무엇을 원하는지 판단하거나 물어보세요.)':'');
  // A message typed while a question waits here carries the question and its numbered choices, and closes its buttons.
  const waiting=options.key||guest?undefined:this.forms.waiting(channelId,options.from?.userId);
  if(waiting){message=typedAnswerText(waiting.question,message);this.forms.expire(waiting.token,'메시지로 답했습니다.');}
  // Written in a post of the project's task forum: the orchestrator knows which work thread it came from (the answer goes there).
  if(project?.post&&message){const name=baseTitle(this.#facts.known(channelId)?.name??'');message='[AgentOS] 작업 포럼 게시물 "'+clip(oneLine(name||'게시물'),80)+'"(Discord <#'+channelId+'>)에 쓴 메시지입니다. 진행과 답은 그 게시물에 표시됩니다.\n'+message;}
  let runId:string,steered:boolean|undefined,merged:boolean|undefined,card:boolean|undefined,submitted:{state:string;position:number}={state:'queued',position:0};
  try{
   let title='',count=0;
   for(const cp of text||(voices.length?'음성 메시지':photos.length&&photos.every(item=>documents.includes(item))?'문서':'사진')){title+=cp;if(++count===60)break;}
   const origin=await this.#origin(connection,channelId,options.from?.guildId,options.from?.userId,options.sender);
   // A guest gets a session of their own (channel-guest.ts guestSessionKey): never the conversation of the allowed users here.
   const result=await this.agent.submitExternal({channel:'discord',externalRef:guest?guestSessionKey(channelId,options.from?.userId??''):ref,title,...guest?{origin:{...origin,guest:true as const}}:{},message,idempotencyKey:options.key??(options.retry?`discord:${id}:retry:${options.retry}`:`discord:${id}`),...options.sender?{sender:options.sender}:{},...pictures.length?{attachments:pictures}:{},...guest?{}:{origin},...forProject(project)});
   ({runId,steered,merged,card}=result);submitted=result;
   if(guest){this.#guestRuns.add(runId);if(this.#guestRuns.size>500)this.#guestRuns.delete(this.#guestRuns.values().next().value!);}
   options.submitted?.();
  }catch(error){
   if(!(error instanceof AppError))throw error;
   mark(reactionIcons.failed);
   await failed(redact(error.message).slice(0,500));
   return;
  }
  signal.throwIfAborted();
  // A run that is already followed here (the message that started it, or an earlier one joined) must not get a second view that repeats every step.
  // A run started elsewhere, such as the web, is followed from here on so its answer reaches this channel too.
  if(reacts)this.#track(connection,runId,channelId,id,submitted);
  // The conversation's queue was full: the message joined the newest one still waiting (NativeAgentService.mergeQueued).
  if(merged){
   if(this.#followed.has(runId)){await reply((notice?notice+'\n':'')+mergedNotice,true);return;}
   notice=(notice?notice+'\n':'')+mergedNotice;
  }
  if(steered&&this.#followed.has(runId)){
   // A project's run shown in another place (its channel, or another post of its task forum): the message went in, the answer comes there.
   const shown=this.#below.get(runId)?.channelId;
   if(shown&&shown!==channelId){await reply((notice?notice+'\n':'')+'-# ✅ 진행 중인 프로젝트 작업에 전달했습니다. 진행과 답은 <#'+shown+'>에서 이어집니다.',true);return;}
   if(reacts)this.#latest.set(runId,id);
   this.#relive.get(runId)?.();
   // The reaction says the message reached the run; the text reply stays only when no reaction could be put on it. An answer to a
   // card (a confirmation card, a question the run waits for) gets none: the card itself shows the answer and what it did.
   const reacted=reacts&&await this.#reactor(connection).settled(channelId,id);
   if(!reacted&&!card||notice)await reply((notice?notice+'\n':'')+(reacted||card?'':steeredAck),true);
   return;
  }
  const stopTyping=this.#typing(connection,runId,channelId);
  if(this.agent.watch){
   try{await this.#live(connection,{channelId,messageId:reacts?id:'',runId,guild,guildId:options.from?.guildId,reply,notice,...options.key?{}:{retryable:{userId:options.from?.userId}}});}finally{stopTyping();}
   await this.#speak(connection,channelId,runId,value=>reply(value,true));
   return;
  }
  this.#handling.add(runId);
  try{
  const result=await this.agent.completion(runId,signal).finally(stopTyping);
  this.#runReaction(connection,runId,finalReaction[result.state]);
  // A run that ended on a question shows it with buttons below the answer; without its choices it falls back to numbered text.
  // A question without words before it is just its card: no "answer below" line.
  const answer=result.ask?result.finalText?.trim()||'':[result.finalText?.trim(),result.question].filter(Boolean).join('\n\n');
  if(isQuietCompletion(result))return;
  if(result.state==='succeeded'){
   if(!options.key)void this.failures.resolve(channelId,id);
   if(answer||notice||!result.ask){
    const text=(notice?notice+'\n\n':'')+(answer||'에이전트가 답변을 남기지 않았습니다.'),parts=await this.#tableAnswer(channelId,redact(text),redact);
    if(parts)await sendAnswer(parts,answerChunks,this.#answerSender(connection,channelId,this.#lane(connection,channelId),options.key||!id?{allowed_mentions:{parse:[]},flags:suppressNotifications}:{allowed_mentions:{parse:[],...guild?{replied_user:true}:{}},message_reference:{message_id:id,fail_if_not_exists:false}}),error=>this.#imageFailed(channelId,error));
    else await reply(text,false,true);
   }
   if(result.ask)await this.#postAsk(connection,this.#poster(connection),{channelId,guild,guildId:options.from?.guildId,runId,question:result.ask,fallback:result.question??result.ask.question});
   await this.#speak(connection,channelId,runId,value=>reply(value,true));
  }
  else {
   const state=result.state==='cancelled'?'취소':result.state==='interrupted'?'중단':'실패';
   const prefix=`에이전트 실행 ${state}`;
   const text=(result.errorMessage?`${prefix}: ${redact(result.errorMessage)}`:`${prefix}.`).slice(0,500);
   if(result.state==='failed')await failed(text);else await reply(text,false,true);
  }
  }finally{this.#handling.delete(runId);}
 }

 /**
  * Fetches the pictures, voice messages and documents of a message from Discord's CDN. Only supported files within the limits are
  * taken; everything else is listed with the reason so the reply can say so. The CDN gets no bot token.
  */
 async #pictures(connection:Connection,files:readonly z.infer<typeof Attachment>[]){
  const pictures:IncomingAttachment[]=[],voices:IncomingAttachment[]=[],documents:IncomingAttachment[]=[],skipped:string[]=[];
  const fetcher=this.options.fetch??fetch;
  const local=!!this.options.apiBase;
  for(const file of files){
   const name=clip(oneLine(file.filename),80);
   const type=(file.content_type??'').split(';')[0]!.trim().toLowerCase();
   const looksImage=(nativeImageTypes as readonly string[]).includes(type)||(!type&&/\.(png|jpe?g|gif|webp)$/i.test(file.filename));
   // Audio (a voice message is audio/ogg) is kept and transcribed; the bytes decide what it is.
   const looksAudio=!looksImage&&(type.startsWith('audio/')||(!type||type==='application/octet-stream')&&/\.(ogg|oga|opus|mp3|m4a|wav|webm|flac)$/i.test(file.filename));
   // Documents (PDF, HWP, DOCX…) are kept for read_document; the bytes must be what the name says.
   const document=looksImage||looksAudio?null:documentFormatOf(file.filename,type);
   const limit=looksAudio?audioLimits.bytes:document?nativeAttachmentLimits.fileBytes:nativeAttachmentLimits.bytes;
   if(!looksImage&&!looksAudio&&!document){skipped.push(unsupportedFileNotice(name));continue;}
   if(pictures.length>=nativeAttachmentLimits.perMessage){skipped.push(name+': 첨부는 한 번에 '+nativeAttachmentLimits.perMessage+'개까지 받습니다.');continue;}
   if(file.size>limit){skipped.push(name+': '+(looksAudio||document?Math.round(limit/1024/1024)+'MB':'5MB')+'가 넘어서 받지 않았습니다.');continue;}
   try{
    const url=new URL(file.url);
    const trusted=url.protocol==='https:'&&['cdn.discordapp.com','media.discordapp.net'].includes(url.hostname)||local&&url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname);
    if(!trusted)throw new Error('untrusted host');
    const response=await fetcher(url,{redirect:'error',signal:AbortSignal.any([connection.controller.signal,AbortSignal.timeout(20_000)])});
    if(!response.ok||!response.body){await response.body?.cancel();throw new Error('HTTP '+response.status);}
    const chunks:Uint8Array[]=[];let size=0;
    for await(const chunk of response.body as AsyncIterable<Uint8Array>){
     size+=chunk.byteLength;
     if(size>limit)throw new Error('too large');
     chunks.push(chunk);
    }
    const data=Buffer.concat(chunks);
    if(looksAudio){
     if(!sniffAudio(data,file.filename)){skipped.push(name+': 지원하지 않는 음성 형식이라 읽지 않았습니다(ogg·mp3·m4a·wav·webm).');continue;}
     const voice={name:file.filename,mimeType:type,data};
     pictures.push(voice);voices.push(voice);continue;
    }
    if(document){
     if(!documentBytesMatch(data,document)){skipped.push(name+': 문서 파일로 읽을 수 없었습니다(내용이 이름의 형식과 다릅니다).');continue;}
     const item={name:file.filename,mimeType:type,data};
     pictures.push(item);documents.push(item);continue;
    }
    if(!sniffImage(data)){skipped.push(name+': 사진 파일로 읽을 수 없었습니다.');continue;}
    pictures.push({name:file.filename,mimeType:type,data});
   }catch{
    connection.controller.signal.throwIfAborted();
    skipped.push(name+': Discord에서 내려받지 못했습니다.');
   }
  }
  return {pictures,voices,documents,skipped};
 }

 /** Speaks the answer of a run into the channel when voice is on for it: after the text, never instead of it; a failure is a small note. */
 async #speak(connection:Connection,channelId:string,runId:string,reply:(value:string)=>Promise<void>){
  const voice=this.options.voice;
  if(!voice||!await voice.enabled(discordVoiceKey(channelId)))return;
  const {signal}=connection.controller;
  try{
   const result=await this.agent.completion(runId,signal);
   if(result.state!=='succeeded'||!result.finalText?.trim())return;
   const answer=await voice.speak(runId,result.finalText);
   if(answer.state==='failed'){await reply('-# 🔇 '+(answer.note??'음성 답변을 만들지 못했습니다.'));return;}
   const file=answer.state==='ready'?await voice.audioFile(runId):null;
   if(!file)return;
   await uploadVoice({apiBase:this.options.apiBase??'https://discord.com/api/v10',token:connection.token,fetch:this.options.fetch??fetch,channelId,file,signal});
  }catch(error){
   signal.throwIfAborted();
   await reply('-# 🔇 음성 답변을 올리지 못했습니다.').catch(()=>undefined);
   this.#report('Discord 음성 답변 전송에 실패했습니다'+(error instanceof Error?'('+error.message+')':'')+'.');
  }
 }

 /** The reaction manager of this connection: its own lane per channel (reactions have a tighter limit than messages). */
 #reactor(connection:Connection){
  if(this.#reactions?.signal===connection.controller.signal)return this.#reactions.value;
  const signal=connection.controller.signal,gapMs=this.options.reactionGapMs??300;
  this.#reactLanes.clear();
  const value=new Reactions({
   request:(path,method)=>this.#rest(connection,path,undefined,signal,method),
   lane:channelId=>{let lane=this.#reactLanes.get(channelId);if(!lane){lane=new Lane(gapMs,signal);this.#reactLanes.set(channelId,lane);}return lane;},
   gapMs,signal,report:message=>{if(!signal.aborted)this.#report(message);},
  });
  this.#reactions={signal,value};
  return value;
 }

 #react(connection:Connection,channelId:string,messageId:string,emoji:string){this.#reactor(connection).set(channelId,messageId,emoji);}

 /** Puts an owner message under the state reaction of its run (the run's current state, or what the submit said). */
 #track(connection:Connection,runId:string,channelId:string,messageId:string,submitted:{state:string;position:number}){
  let entry=this.#runs.get(runId);
  if(!entry){
   entry={emoji:submitted.state==='running'?reactionIcons.working:submitted.state==='queued'&&submitted.position>0?reactionIcons.queued:reactionIcons.read,ids:new Set()};
   this.#runs.set(runId,entry);
  }
  const key=channelId+':'+messageId;
  // Answered already (the agent replied before this message was put under its run): it stays ✅.
  if(this.#answered.has(key)){this.#react(connection,channelId,messageId,reactionIcons.succeeded);return;}
  entry.ids.add(key);
  this.#react(connection,channelId,messageId,entry.emoji);
 }

 /** A steered owner message got its intermediate reply: ✅ on it, and it no longer follows the run's state. */
 #answerSteer(connection:Connection,runId:string,channelId:string,messageId:string){
  const key=channelId+':'+messageId;
  this.#answered.add(key);
  if(this.#answered.size>500)this.#answered.delete(this.#answered.values().next().value!);
  this.#runs.get(runId)?.ids.delete(key);
  this.#react(connection,channelId,messageId,reactionIcons.succeeded);
 }

 /** A run changed state: every owner message of the run follows. */
 #runReaction(connection:Connection,runId:string,emoji:string){
  const entry=this.#runs.get(runId);
  if(!entry||entry.emoji===emoji)return;
  entry.emoji=emoji;
  for(const key of entry.ids){const at=key.indexOf(':');this.#react(connection,key.slice(0,at),key.slice(at+1),emoji);}
 }

 #lane(connection:Connection,channelId:string){
  const current=this.#lanes.get(channelId);
  if(current&&current.signal===connection.controller.signal)return current;
  const lane=new Lane(this.options.editGapMs??1100,connection.controller.signal);
  this.#lanes.set(channelId,lane);
  return lane;
 }

 /** Posts a question with its card (discord-forms.ts). If Discord refuses it, the question still goes out as numbered text. */
 async #postAsk(connection:Connection,poster:DiscordPoster,{channelId,guild,guildId,runId,question,fallback,key=runId,live,source}:{channelId:string;guild:boolean;guildId?:string|undefined;runId:string;question:NativeQuestion;fallback:string;/** Once per key: the run (the question it ended on) or a question asked while it goes on. */key?:string;live?:boolean;/** Where a confirmation card comes from, shown small on it. */source?:string|undefined}){
  // Once per run: the live view, a slash command and #followAsk may all see the same question.
  if(this.#askPosted.has(key))return;
  this.#askPosted.add(key);
  if(this.#askPosted.size>500)this.#askPosted.delete(this.#askPosted.values().next().value!);
  const redact=(value:string)=>this.#mask(connection,value);
  // Who the run works for decides who may answer (audience "requester"/"private").
  const who=await this.agent.requesterOf?.(runId).catch(()=>null);
  const requester=who?.requester?.kind==='discord'&&who.requester.userId?{id:who.requester.userId,name:who.sender?.slice(0,100)??null}:null;
  try{
   const report=this.#reportRuns.get(runId);
   await this.forms.post({channelId,guild,guildId,runId,question,requester,...live?{live:true,askId:key,resolution:async()=>await this.agent.askResolution?.(key)??null}:{},...report?{sessionId:report.sessionId}:{},...source?{source}:{},send:body=>poster.send(channelId,JSON.parse(redact(JSON.stringify(body))) as Record<string,unknown>)});
  }catch{
   if(connection.controller.signal.aborted||live&&await this.agent.askResolution?.(key).catch(()=>true))return;
   this.#report('Discord에 선택지 버튼을 올리지 못해 질문을 글로 보냅니다.');
   let first=true;
   for(const content of replyChunks(redact(fallback))){
    const notify=first&&requester&&question.kind!=='poll'&&question.kind!=='survey'&&question.audience!=='everyone'&&!this.#reportRuns.has(runId);
    const body={content,allowed_mentions:{parse:[]}};
    await poster.send(channelId,notify?mentionCard(body,[requester.id]):{...body,flags:suppressNotifications}).catch(()=>undefined);
    first=false;
   }
  }
 }

 /** The forms of this channel: their cards go out and are answered through the connection of the moment. */
 get forms():DiscordForms{
  return this.#formsValue??=new DiscordForms(this.store,{
   ...this.agent.askResolution?{resolve:id=>this.agent.askResolution!(id)}:{},
   ready:()=>!this.#closed&&this.#state==='ready'&&!!this.#connection,
   send:(channelId,body)=>{const connection=this.#connection;if(!connection)return Promise.reject(new Error('Discord에 연결되어 있지 않습니다.'));return this.#poster(connection).send(channelId,body);},
   // A card closed before the gateway is up (questions closed at start reach the channel as it starts) is edited once it is.
   edit:async(channelId,messageId,body)=>{
    for(let waited=0;waited<120_000&&!this.#closed&&!(this.#state==='ready'&&this.#connection);waited+=500)await delay(500,undefined,{ref:false});
    const connection=this.#connection;if(!connection||this.#closed)return;
    await this.#lane(connection,channelId).run(()=>this.#poster(connection).edit(channelId,messageId,body));
   },
   remove:async(channelId,messageId)=>{const connection=this.#connection;return !!connection&&!this.#closed&&this.#deleteMessage(connection,channelId,messageId);},
   respond:(interaction,body)=>{const connection=this.#connection;if(!connection)return Promise.reject(new Error('Discord에 연결되어 있지 않습니다.'));return this.#callback(connection,interaction,body);},
   allowed:userId=>this.#config.allowedUserIds.includes(userId),
   manager:userId=>this.isManager(userId),
   deliver:(form,text,{key,sender,userId,guildId})=>{
    const connection=this.#state==='ready'?this.#connection:undefined;
    if(!connection||this.#closed)return false;
    if(form.sessionId)return this.#answerReport(form.channelId,form.sessionId,text,key,userId);
    // The answer to an open question is never turned away: work already running waits for it.
    if(this.#active>=maxConcurrentDeliveries&&!form.askId){
     void this.#rest(connection,`/channels/${form.channelId}/messages`,{content:'지금 동시에 처리 중인 메시지가 너무 많습니다('+maxConcurrentDeliveries+'개). 하나가 끝난 뒤 다시 답해 주세요.',allowed_mentions:{parse:[]},flags:suppressNotifications}).then(response=>response.body?.cancel()).catch(()=>{});
     return true;
    }
    this.#active++;
    void this.#deliver(connection,form.channelId,form.messageId??'',text,form.guild,[],{key,...sender?{sender}:{},from:{guildId:guildId??form.guildId??undefined,userId}}).catch(()=>{
     if(!connection.controller.signal.aborted)this.#report('Discord 질문 답변을 전달하지 못했습니다.');
    }).finally(()=>{this.#active--;});
    return true;
   },
   report:message=>this.#report(message),
   now:()=>this.options.now?.()??Date.now(),
  },{tickMs:this.options.formTickMs});
 }

 /** Deletes a message the bot posted; false when Discord refused. */
 async #deleteMessage(connection:Connection,channelId:string,messageId:string):Promise<boolean>{
  try{const response=await this.#lane(connection,channelId).run(()=>this.#rest(connection,`/channels/${channelId}/messages/${messageId}`,undefined,connection.controller.signal,'DELETE'));await response.body?.cancel();return response.ok;}
  catch{return false;}
 }
 /** Answers Discord within its three seconds: a form to open, the question message updated, or a note only the clicker sees. */
 async #callback(connection:Connection,interaction:Interaction,body:Record<string,unknown>){
  const response=await this.#rest(connection,`/interactions/${interaction.id}/${interaction.token}/callback`,body);
  await response.body?.cancel();
  if(!response.ok)throw new Error('Discord 상호작용 응답 실패(HTTP '+response.status+')');
 }

 /** Owner approval requests (discord-approvals.ts): their buttons and forms go to them, and they post through this bot. */
 #approvals:DiscordApprovals|undefined;
 connectApprovals(approvals:DiscordApprovals){this.#approvals=approvals;approvals.attach(this.#approvalBridge());}
 /** Approval cards of MCP tool calls (discord-mcp-approvals.ts): same bot, buttons forwarded from #interact. */
 #mcpApprovals:DiscordMcpApprovals|undefined;
 connectMcpApprovals(approvals:DiscordMcpApprovals){this.#mcpApprovals=approvals;approvals.attach(this.#approvalBridge());}
 /** More owner-decision cards (discord-remote-approvals.ts, discord-vm-hostkeys.ts): same bot, their buttons forwarded from #interact; a new one of the same kind replaces the old. */
 #cards:{handles(customId:string):boolean;interact(interaction:Interaction):Promise<void>}[]=[];
 connectCards(cards:{attach(bridge:DiscordBridge):void;handles(customId:string):boolean;interact(interaction:Interaction):Promise<void>}){this.#cards=[...this.#cards.filter(item=>item.constructor!==cards.constructor),cards];cards.attach(this.#approvalBridge());}
 /**
  * Projects in Discord (discord-projects.ts, docs/orchestrators.md §11 D4): a project's text channel is its conversation (bound to the
  * channel, so the usual paths answer there), its forum "<channel>-task" holds a post per worker and per hand-over, and a post of
  * that forum is a work thread of the project's conversation. Connected once the projects are loaded (main.ts).
  */
 connectProjects(host:DiscordProjectHost){
  this.#projects=host;
  this.#taskForums=new DiscordTaskForums({host,rest:(method,path,body)=>this.#projectRest(method,path,body),post:(channelId,content)=>this.#projectSay(channelId,content),report:message=>this.#report(message)});
  // A channel can be the main conversation only where the bot answers already: choosing it adds no right.
  const rule=(guildId:string,channelId:string)=>!this.#config.allowedChannels.length?{requireMention:true}:this.#config.allowedChannels.find(item=>item.guildId===guildId&&item.channelId===channelId)??null;
  host.attach({resolve:channelId=>lookUpProjectChannel(this.#projectRest,channelId,guildId=>rule(guildId,channelId)),
   channels:()=>listProjectChannels(this.#projectRest,rule),
   announce:async(channelId,content)=>{if(!(this.#state==='ready'&&this.#connection))throw new Error('Discord에 연결되어 있지 않습니다.');await this.#projectSay(channelId,content);},
   openThread:(channelId,name)=>this.#openTaskThread(channelId,name),
   reports:()=>{void this.#sendProjectReports();}});
  host.onChange(()=>this.#projectsChanged());
  this.#projectsChanged();
 }
 #projectRest:DiscordRest=async(method,path,body)=>{
  const connection=this.#state==='ready'?this.#connection:undefined;
  if(!connection)throw new AppError('service_unavailable','Discord에 연결되어 있지 않습니다.',503);
  const response=await this.#rest(connection,path,body,AbortSignal.any([connection.controller.signal,AbortSignal.timeout(15_000)]),method==='POST'?undefined:method);
  const text=await response.text().catch(()=>'');
  let value:unknown;
  try{value=text?JSON.parse(text):undefined;}catch{value=undefined;}
  return {status:response.status,body:value};
 };
 async #projectSay(channelId:string,content:string){
  const connection=this.#state==='ready'?this.#connection:undefined;
  if(!connection)return;
  await this.#lane(connection,channelId).run(()=>this.#poster(connection).send(channelId,{content:this.#mask(connection,content),allowed_mentions:{parse:[]},flags:suppressNotifications}));
 }
 /** A thread of a main channel for a task conversation the owner opens there. */
 async #openTaskThread(channelId:string,name:string){
  const made=await this.#projectRest('POST','/channels/'+channelId+'/threads',{name:clip(oneLine(name)||'작업 대화',90),type:11,auto_archive_duration:1440});
  const created=Created.safeParse(made.body);
  if(made.status>=300||!created.success)throw new AppError('conflict','Discord가 스레드를 열지 못했습니다(HTTP '+made.status+'). 봇의 공개 스레드 만들기 권한을 확인하세요.',409);
  this.#facts.put(made.body);
  return created.data.id;
 }
 /** Completion lines of workers for the main channels: one at a time, recorded as sent once Discord has them. */
 #reporting:Promise<void>=Promise.resolve();
 #sendProjectReports(){
  return this.#reporting=this.#reporting.then(async()=>{
   const host=this.#projects;
   if(!host?.pendingReports||!this.#config.enabled)return;
   // A channel that refuses its line waits for the next try; the lines of other projects still go out.
   const refused=new Set<string>();
   for(const item of await host.pendingReports()){
    const connection=this.#state==='ready'?this.#connection:undefined;
    if(!connection||this.#closed)return;
    if(refused.has(item.channelId))continue;
    // The nonce makes a line whose acknowledgement was lost one message, not two.
    const nonce=createHash('sha256').update('project-report:'+item.id).digest('hex').slice(0,25);
    try{await this.#lane(connection,item.channelId).run(()=>this.#poster(connection).send(item.channelId,{content:this.#mask(connection,item.body),nonce,enforce_nonce:true,allowed_mentions:{parse:[]},flags:suppressNotifications}));}
    catch{refused.add(item.channelId);this.#report('프로젝트 작업 완료 보고를 Discord에 올리지 못했습니다. 다음 보고나 재연결 때 다시 보냅니다.');continue;}
    await host.reportSent?.(item.id);
   }
  }).catch(()=>{if(!this.#closed)this.#report('프로젝트 작업 완료 보고를 처리하지 못했습니다.');});
 }
 /** The links changed (or were loaded): runs of their conversations are watched, their forums checked, the intents kept right. */
 #projectsChanged(){
  const links=this.#projects?.links()??[],sessions=new Set(links.map(link=>link.sessionId));
  for(const [id,stop] of this.#projectWatch)if(!sessions.has(id)){stop();this.#projectWatch.delete(id);}
  const subscribe=this.agent.subscribe?.bind(this.agent);
  if(subscribe&&!this.#closed)for(const link of links)if(!this.#projectWatch.has(link.sessionId)){const sessionId=link.sessionId;this.#projectWatch.set(sessionId,subscribe(sessionId,event=>this.#projectEvent(sessionId,event)));}
  if(this.#state!=='ready'||!this.#connection)return;
  // A project channel is talked to without a mention: a connection identified without the message text reconnects, once nothing is
  // under way (its READY checks the forums).
  if(links.length&&!this.#identifiedContent&&this.#wantsContent()){
   if(this.#active===0&&this.#followed.size===0){this.#restart();return;}
   this.#forumNote('project:content','프로젝트 채널에서 멘션 없이 대화하려면 Discord에 다시 연결해야 합니다. 진행 중인 작업이 끝난 뒤 Discord 설정을 다시 저장하세요.');
  }
  void this.#taskForums?.ensureAll();
  void this.#sendProjectReports();
 }
 /**
  * A step of a project's conversation: a run that did not start from a Discord message (a hand-over from a main conversation, the
  * web, a worker's result waking the orchestrator) is followed here too — a hand-over in a post of its own in the task forum,
  * anything else in the project channel. Runs started from Discord are followed where they were asked.
  */
 #projectEvent(sessionId:string,event:NativeEvent){
  if(event.type!=='run.queued'||event.role!=='main'||event.parentRunId||event.sessionId!==sessionId||event.payload.origin)return;
  // With the chat mirror (#outside) only a hand-over is taken here: anything else is shown and followed there, after its line.
  const handover=typeof event.payload.requester==='object'&&event.payload.requester!==null&&(event.payload.requester as {kind?:unknown}).kind==='orchestrator';
  if(this.agent.onOutside&&!handover)return;
  void this.#followProjectRun(sessionId,event.runId,event.payload.requester).catch(()=>{if(!this.#closed)this.#report('프로젝트 작업을 Discord에 표시하지 못했습니다.');});
 }
 async #followProjectRun(sessionId:string,runId:string,requester:unknown,shown?:string,/** #outside holds it already. */claimed=false,notifyFinal=false,wakeLine?:string|null){
  if(!this.#config.enabled)return;
  for(let waited=0;waited<120_000&&!this.#closed&&!(this.#state==='ready'&&this.#connection);waited+=1_000)await delay(1_000,undefined,{ref:false});
  const connection=this.#state==='ready'?this.#connection:undefined,link=this.#projects?.links().find(item=>item.sessionId===sessionId);
  const taken=()=>this.#followed.has(runId)||this.#handling.has(runId);
  if(!connection||!link?.channelId||link.categoryId||this.#closed||!this.agent.watch||!claimed&&taken())return;
  this.#handling.add(runId);
  try{
   // `shown`: the line #outside already posted for the message, which says where it came from.
   let channelId=link.channelId,notice=shown??'-# ⚙️ 웹·자동화·작업자 결과로 시작된 프로젝트 작업입니다.';
   const handover=typeof requester==='object'&&requester!==null&&(requester as {kind?:unknown}).kind==='orchestrator';
   if(handover)notice='-# 📥 메인 대화의 하달로 시작된 작업입니다.';
   if(handover&&link.forumId){
    const {title,intro}=handoverIntro({text:await this.#projects!.runText(runId).catch(()=>null)??'',channelId:link.channelId});
    const tags=await this.#boardTags(connection,link.forumId,['agent','running']).catch(()=>null);
    const response=await this.#rest(connection,`/channels/${link.forumId}/threads`,{name:postName('running',title),auto_archive_duration:1440,message:{content:this.#mask(connection,intro),allowed_mentions:{parse:[]},flags:suppressNotifications},...tags?{applied_tags:tags}:{}}).catch(()=>undefined);
    if(response?.ok){
     const created:unknown=await response.json();
     const post=Created.parse(created).id;
     this.#facts.put(created);this.#taskPosts.set(post,link.projectId);
     await this.#projectSay(link.channelId,'📥 하달 작업 → <#'+post+'>').catch(()=>undefined);
     channelId=post;notice='';
    }else{
     await response?.body?.cancel();
     this.#forumNote('handover:'+link.forumId,'작업 기록 포럼에 하달 게시물을 만들지 못해 프로젝트 채널에 표시합니다'+(response?' (HTTP '+response.status+')':'')+'.');
    }
   }
   const poster=this.#poster(connection);
   const reply=async(content:string)=>{await this.#lane(connection,channelId).run(()=>poster.send(channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications}));};
   if(this.#followed.has(runId))return;
   await this.#live(connection,{channelId,messageId:'',runId,guild:true,guildId:link.guildId,reply,notice,notifyFinal,wakeLine});
  }finally{this.#handling.delete(runId);}
 }
 /** Resolve membership from the current parent chain, never a cached project/channel assignment. */
 async #projectPlace(channelId:string):Promise<ProjectPlace|null>{
  const links=this.#projects?.links()??[];
  if(!links.length)return null;
  const own=links.find(link=>!link.categoryId&&(link.channelId===channelId||link.forumId===channelId));
  if(own)return {link:own,post:null,legacy:!own.main};
  const channel=this.#facts.known(channelId)??await this.#facts.facts(channelId);
  if(!channel?.parent_id)return null;
  const thread=[10,11,12].includes(channel.type);
  const parent=thread?(this.#facts.known(channel.parent_id)??await this.#facts.facts(channel.parent_id)):channel;
  if(!parent)return null;
  const guildId=parent.guild_id??channel.guild_id;
  const current=this.#projects?.links()??[];
  // Before any category: a channel the owner chose belongs to its project wherever it sits.
  const main=channel.type===11?current.find(item=>item.main&&item.guildId===guildId&&item.channelId===parent.id):undefined;
  // The bot's own threads are its workers' progress, except those the owner opened for a task conversation.
  if(main&&(channel.owner_id!==this.#botId||main.threads?.includes(channelId))){return {link:main,post:null,legacy:false,task:channelId};}
  if(main){return null;}
  const link=current.find(item=>item.guildId===guildId&&item.categoryId&&item.categoryId===parent.parent_id&&!this.#deletedCategories.has(item.categoryId))
   ??current.find(item=>thread&&channel.type===11&&item.guildId===guildId&&!item.categoryId&&item.forumId===parent.id);
  if(!link)return null;
  const taskPost=channel.type===11&&parent.id===link.forumId;
  if(taskPost){
   this.#taskPosts.set(channelId,link.projectId);
   if(this.#taskPosts.size>2000)this.#taskPosts.delete(this.#taskPosts.keys().next().value!);
  }
  const legacy=taskPost||(!thread&&channelId===link.channelId);
  return {link,post:thread?channelId:null,legacy};
 }
 /** Why this allowed user may not talk to the project (its access, its state), or null. */
 #projectRefusal(link:ProjectChannelLink,userId:string|undefined){return this.#projects?.refusal(link,{userId:userId??'',manager:!!userId&&this.isManager(userId)})??null;}
 // ---- report routes (packages/contracts/src/report-route.ts, report-routes.ts) ----
 /** Agent runs shown in a report route's channel (run → its own conversation): their question cards answer into that conversation. */
 #reportRuns=new Map<string,{sessionId:string;channelId:string}>();
 /** The connection once ready, waiting up to `ms` (a report right after a start or reconnect); undefined when it does not come. */
 async #readyConnection(ms:number){
  for(let waited=0;waited<ms&&!this.#closed&&!(this.#state==='ready'&&this.#connection);waited+=250)await delay(250,undefined,{ref:false});
  return this.#state==='ready'&&!this.#closed?this.#connection:undefined;
 }
 /** Why Discord refused a request on a report route's channel, in words the owner can act on. */
 static reportRefusal(status:number){
  if(status===403)return '봇에게 그 채널을 보거나 글을 쓸 권한이 없습니다 (HTTP 403). 채널 권한에 봇을 추가하세요';
  if(status===404)return '채널을 찾을 수 없습니다 — 삭제되었거나 봇이 그 서버에서 나갔습니다 (HTTP 404)';
  if(status===401)return 'Discord 봇 토큰이 거절되었습니다 (HTTP 401)';
  return 'Discord가 요청을 거절했습니다 (HTTP '+status+')';
 }
 /**
  * Checks a report route's place when it is set: the bot is connected and in that server, sees the channel and the channel is in that
  * server (a thread: of that channel). A forum channel needs a post (thread) id: a forum takes no plain message. Returns its name
  * "#채널 (서버)". Throws an AppError the owner can act on. Sending is not tried here: a refusal later falls back to the DM.
  */
 async reportCheck(guildId:string,channelId:string,threadId?:string):Promise<{label:string}>{
  const connection=await this.#readyConnection(5_000);
  if(!connection)throw new AppError('conflict','Discord 봇이 연결되어 있지 않아 보고 경로를 확인할 수 없습니다. Discord 연결을 켠 뒤 다시 저장하세요.',409);
  const look=async(path:string)=>{
   const response=await this.#rest(connection,path,undefined,connection.controller.signal,'GET').catch(()=>undefined);
   if(!response)return {status:0,value:undefined};
   if(!response.ok){await response.body?.cancel();return {status:response.status,value:undefined};}
   return {status:response.status,value:await response.json().catch(()=>undefined) as unknown};
  };
  const Place=ChannelInfo.extend({parent_id:Snowflake.nullable().optional()});
  const guild=await look('/guilds/'+guildId);
  if(!guild.value)throw new AppError('invalid_input','봇이 서버 '+guildId+'에 없거나 그 서버를 볼 수 없습니다'+(guild.status?' (HTTP '+guild.status+')':'')+'. 봇을 그 서버에 초대했는지 확인하세요.',422);
  const channel=await look('/channels/'+channelId),info=Place.safeParse(channel.value);
  if(!info.success)throw new AppError('invalid_input','봇이 채널 '+channelId+'을(를) 볼 수 없습니다 — '+(channel.status?DiscordChannelService.reportRefusal(channel.status):'Discord에 묻지 못했습니다')+'. 비공개 채널이면 그 채널 권한에 봇을 추가하세요.',422);
  if(info.data.guild_id!==guildId)throw new AppError('invalid_input','채널 '+channelId+'은(는) 서버 '+guildId+'에 속해 있지 않습니다.',422);
  if(!talkChannelTypes.has(info.data.type))throw new AppError('invalid_input','채널 '+channelId+'은(는) 글을 올릴 수 있는 텍스트 채널이나 포럼이 아닙니다.',422);
  let where='#'+clip(info.data.name??channelId,80);
  if(threadId){
   const thread=await look('/channels/'+threadId),post=Place.safeParse(thread.value);
   if(!post.success)throw new AppError('invalid_input','봇이 스레드 '+threadId+'을(를) 볼 수 없습니다 — '+(thread.status?DiscordChannelService.reportRefusal(thread.status):'Discord에 묻지 못했습니다')+'.',422);
   if(post.data.guild_id!==guildId||post.data.parent_id!==channelId)throw new AppError('invalid_input','스레드 '+threadId+'은(는) 채널 '+channelId+'의 스레드가 아닙니다.',422);
   where+=' › '+clip(post.data.name??threadId,80);
  }else if(forumTypes.has(info.data.type))throw new AppError('invalid_input','채널 '+channelId+'은(는) 포럼입니다. 포럼에는 글을 바로 올릴 수 없으니 게시물(스레드) ID까지 discord:<서버>/<포럼>/<게시물> 로 지정하세요.',422);
  const name=GuildInfo.safeParse(guild.value);
  return {label:this.#mask(connection,where+' ('+(name.success?clip(name.data.name,80):guildId)+')')};
 }
 /** Posts a report line in a route's channel or thread (secrets masked, split as Discord requires). Throws with the reason. */
 async reportSend(channelId:string,text:string,authorize?:()=>Promise<void>):Promise<void>{
  const connection=await this.#readyConnection(30_000);
  if(!connection)throw new Error('Discord 봇이 연결되어 있지 않습니다');
  const poster=this.#poster(connection);
  try{
   await this.#lane(connection,channelId).run(async()=>{if(authorize)await authorize();for(const content of replyChunks(this.#mask(connection,text)))await poster.send(channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications});});
  }catch(error){
   const status=/HTTP (\d{3})/.exec(error instanceof Error?error.message:'')?.[1];
   throw new Error(status?DiscordChannelService.reportRefusal(Number(status)):'Discord에 보내지 못했습니다');
  }
 }
 /**
  * Shows an automation's agent run in a report route's channel as a run of its own (live view, interim replies, answer, and the
  * question it ends on as a card that managers answer into the run's conversation). Resolves once the channel was found; throws with
  * the reason when it cannot be (the caller reports to the DM instead). The people of that channel get nothing to run: a card there
  * takes managers' answers only, and typed messages in the channel stay the channel's own conversation.
  */
 async reportFollow(channelId:string,run:{runId:string;sessionId:string},notice:string):Promise<true>{
  const connection=await this.#readyConnection(30_000);
  if(!connection)throw new Error('Discord 봇이 연결되어 있지 않습니다');
  if(!this.agent.watch)throw new Error('이 에이전트는 실행을 채널에 보여 줄 수 없습니다');
  const response=await this.#rest(connection,'/channels/'+channelId,undefined,connection.controller.signal,'GET').catch(()=>undefined);
  if(!response)throw new Error('Discord에 채널을 묻지 못했습니다');
  await response.body?.cancel();
  if(!response.ok)throw new Error(DiscordChannelService.reportRefusal(response.status));
  this.#reportRuns.set(run.runId,{sessionId:run.sessionId,channelId});
  if(this.#reportRuns.size>500)this.#reportRuns.delete(this.#reportRuns.keys().next().value!);
  void this.#followResumedNow(run.runId,channelId,notice,'자동화 작업');
  return true;
 }
 /**
  * The answer to a question card of a report run (DiscordForms with `sessionId`): from a manager only, into the run's own conversation
  * (not the channel's), and the run it starts is shown in the channel too. Anyone else's click was already refused by the form.
  */
 #answerReport(channelId:string,sessionId:string,text:string,key:string,userId:string|undefined):boolean{
  const submit=this.agent.submit;
  if(!submit){this.#report('보고 채널의 질문 답을 대화에 전할 수 없습니다.');return true;}
  // A poll's or survey's result (no single person) goes in as the automation's; a click as the manager who answered.
  const requester:NativeRequester|undefined=userId?this.isManager(userId)?{kind:'discord',userId,manager:true}:undefined:{kind:'automation',id:'discord-report'};
  if(!requester)return true;
  void submit.call(this.agent,sessionId,{message:text,idempotencyKey:key.slice(0,200)},requester).then(accepted=>{
   this.#reportRuns.set(accepted.runId,{sessionId,channelId});
   void this.#followResumedNow(accepted.runId,channelId,'','자동화 대화에서 이어진 작업');
  }).catch(()=>{if(!this.#closed)this.#report('보고 채널의 질문 답을 대화에 전하지 못했습니다.');});
  return true;
 }

 #approvalBridge():DiscordBridge{
  const live=()=>{const connection=this.#connection;if(!connection||this.#closed)throw new Error('Discord에 연결되어 있지 않습니다.');return connection;};
  const redact=(connection:Connection,body:Record<string,unknown>)=>JSON.parse(this.#mask(connection,JSON.stringify(body))) as Record<string,unknown>;
  return {
   available:()=>!this.#closed&&!!this.#connection&&this.#state==='ready',
   allowedUsers:()=>[...this.#config.allowedUserIds],
   send:(channelId,body)=>{const connection=live();return this.#lane(connection,channelId).run(()=>this.#poster(connection).send(channelId,redact(connection,body)));},
   remove:(channelId,messageId)=>this.#deleteMessage(live(),channelId,messageId),
   edit:(channelId,messageId,body)=>{const connection=live();return this.#lane(connection,channelId).run(()=>this.#poster(connection).edit(channelId,messageId,redact(connection,body)));},
   openDm:async userId=>{
    const connection=live(),response=await this.#rest(connection,'/users/@me/channels',{recipient_id:userId});
    if(!response.ok){await response.body?.cancel();throw new Error('Discord DM을 열지 못했습니다(HTTP '+response.status+').');}
    return DmChannel.parse(await response.json()).id;
   },
   respond:(interaction,body)=>{const connection=live();return this.#callback(connection,interaction,redact(connection,body));},
   followup:async(interaction,body)=>{
    const connection=live(),response=await this.#rest(connection,`/webhooks/${this.#applicationId??connection.session?.botId}/${interaction.token}`,redact(connection,body));
    await response.body?.cancel();
    if(!response.ok)throw new Error('Discord 후속 메시지 실패(HTTP '+response.status+')');
   },
  };
 }

 /**
  * A choice in the `/model` form (discord-model-picker.ts), from an allowed user only. A provider (or "‹ 프로바이더") edits the
  * form to the next (or first) step, read fresh from the agent. A model or effort is sent to this channel's conversation as
  * `/model <provider>/<model>` or `/effort <level>`, applied and recorded like a typed command; the form then says what is in use.
  */
 async #pickModel(connection:Connection,interaction:Interaction,note:(content:string)=>Promise<void>){
  const user=interactionUser(interaction),channelId=interaction.channel_id,guildId=interaction.guild_id;
  if(!user||!this.#config.allowedUserIds.includes(user)){await note('모델은 허용된 사용자만 바꿀 수 있습니다.');return;}
  if(guildId&&(this.#threads.has(channelId)||!await this.#usableIn(channelId,guildId))){await note('이 채널에서는 봇을 쓸 수 없습니다.');return;}
  const project=guildId?await this.#projectPlace(channelId):null,ref=project?projectRef(project):channelId;
  if(project){const refusal=this.#projectRefusal(project.link,user);if(refusal){await note('🔒 '+refusal);return;}}
  const pick=readModelPick(interaction.data.custom_id,interaction.data.values);
  if(!pick){await note('선택한 내용을 읽지 못했습니다. `/model`을 다시 실행해 주세요.');return;}
  await this.#callback(connection,interaction,{type:6});
  const edit=async(body:Record<string,unknown>)=>{const response=await this.#rest(connection,`/webhooks/${this.#applicationId??connection.session?.botId}/${interaction.token}/messages/@original`,{...body,allowed_mentions:{parse:[]}},connection.controller.signal,'PATCH');await response.body?.cancel();};
  try{
   if(pick.kind==='provider'||pick.kind==='back'){
    const form=this.agent.side?await this.agent.side({channel:'discord',externalRef:ref,message:'/model'}):null;
    const next=form?pick.kind==='back'?modelMenu(form):providerMenu(form,pick.value):null;
    await edit(next??{content:'⚠️ 이 프로바이더의 모델을 찾지 못했습니다. `/model`을 다시 실행해 주세요.',components:[]});
    return;
   }
   const sender=interactionName(interaction)??undefined,origin=await this.#origin(connection,channelId,guildId,user,sender);
   const {runId}=await this.agent.submitExternal({channel:'discord',externalRef:ref,title:pick.message,message:pick.message,idempotencyKey:'discord:i:'+interaction.id,...sender?{sender}:{},origin,...forProject(project)});
   const result=await this.agent.completion(runId,connection.controller.signal);
   const after=this.agent.side?await this.agent.side({channel:'discord',externalRef:ref,message:'/model'}):null;
   // The chosen model may sit beyond the 25 flat choices: the provider lists hold it too.
   const current=after?.choices?.find(choice=>choice.current)??after?.providers?.flatMap(item=>item.models).find(choice=>choice.current);
   const applied=result.state==='succeeded'&&(pick.kind==='effort'?/바꿨습니다/.test(result.finalText??''):current?.value===pick.value||!this.agent.side);
   await edit(pickedMessage(pick,current,applied,(result.finalText??result.errorMessage??'').replaceAll(connection.token,'[삭제됨]'),after?.effort));
  }catch(error){
   connection.controller.signal.throwIfAborted();
   await edit({content:'⚠️ '+(error instanceof Error?error.message:String(error)).replaceAll(connection.token,'[삭제됨]').slice(0,500),components:[]}).catch(()=>undefined);
  }
 }

 /**
  * A choice in the `/resume` list (discord-resume-picker.ts), from an allowed user only (and, for a menu posted as a message, only
  * its asker). A session picked becomes this channel's session; one that stopped without finishing then offers "이어서 진행"
  * (the usual `/resume` continuation, for this user) or "여기서 대화만 이어가기".
  */
 async #pickResume(connection:Connection,interaction:Interaction,note:(content:string)=>Promise<void>){
  const user=interactionUser(interaction),channelId=interaction.channel_id,guildId=interaction.guild_id;
  if(!user||!this.#config.allowedUserIds.includes(user)){await note('세션은 허용된 사용자만 바꿀 수 있습니다.');return;}
  if(guildId&&(this.#threads.has(channelId)||!await this.#usableIn(channelId,guildId))){await note('이 채널에서는 봇을 쓸 수 없습니다.');return;}
  const project=guildId?await this.#projectPlace(channelId):null,refusal=project?this.#projectRefusal(project.link,user):null;
  if(refusal){await note('🔒 '+refusal);return;}
  if(project&&!project.task){await note('이 채널은 프로젝트의 대화에 고정되어 있어 세션을 바꾸지 않습니다.');return;}
  const action=readResumeAction(interaction.data.custom_id,interaction.data.values);
  if(!action){await note('선택한 내용을 읽지 못했습니다. `/resume`을 다시 실행해 주세요.');return;}
  if(action.user&&action.user!==user){await note('이 메뉴는 `/resume`을 입력한 사람만 쓸 수 있습니다.');return;}
  if(!this.agent.switchSession){await note(invalidRequest);return;}
  await this.#callback(connection,interaction,{type:6});
  const edit=async(body:Record<string,unknown>)=>{const response=await this.#rest(connection,`/webhooks/${this.#applicationId??connection.session?.botId}/${interaction.token}/messages/@original`,{...body,allowed_mentions:{parse:[]}},connection.controller.signal,'PATCH');await response.body?.cancel();};
  try{
   const result=await this.agent.switchSession({channel:'discord',externalRef:channelId,sessionId:action.sessionId});
   connection.controller.signal.throwIfAborted();
   if(action.kind==='pick'){await edit(switchedMessage(result,action.user));return;}
   if(action.kind==='stay'){await edit(switchedMessage({...result,resumable:false}));return;}
   // "이어서 진행": the session is bound; the usual `/resume` continues it for this user and this channel follows the run.
   const answer=this.agent.side?await this.agent.side({channel:'discord',externalRef:channelId,message:'/resume',userId:user,sender:interactionName(interaction)??undefined}):null;
   connection.controller.signal.throwIfAborted();
   await edit({content:('✅ 세션 전환: '+result.title+'\n'+(answer?.text??'이어서 진행하지 못했습니다.')).replaceAll(connection.token,'[삭제됨]').slice(0,1900),components:[]});
  }catch(error){
   connection.controller.signal.throwIfAborted();
   await edit({content:'⚠️ '+(error instanceof Error?error.message:String(error)).replaceAll(connection.token,'[삭제됨]').slice(0,500),components:[]}).catch(()=>undefined);
  }
 }

 /** "이어서 진행" under a stopped run's answer: `/continue` for the presser. The buttons go once it continues; a refusal is told to them alone. */
 async #continueButton(connection:Connection,interaction:Interaction,note:(content:string)=>Promise<void>){
  const user=interactionUser(interaction),channelId=interaction.channel_id,guildId=interaction.guild_id;
  if(!user||!this.#config.allowedUserIds.includes(user)){await note('허용된 사용자만 이어서 진행할 수 있습니다.');return;}
  if(interaction.type!==3||!this.agent.side){await note(invalidRequest);return;}
  if(guildId&&(this.#threads.has(channelId)||!await this.#usableIn(channelId,guildId))){await note('이 채널에서는 봇을 쓸 수 없습니다.');return;}
  const project=guildId?await this.#projectPlace(channelId):null,refusal=project?this.#projectRefusal(project.link,user):null;
  if(refusal){await note('🔒 '+refusal);return;}
  // Opening admission first can take longer than Discord waits for an answer.
  await this.#callback(connection,interaction,{type:6});
  const send=async(path:string,body:Record<string,unknown>,method?:'PATCH')=>{const response=await this.#rest(connection,`/webhooks/${this.#applicationId??connection.session?.botId}/${interaction.token}${path}`,{...body,allowed_mentions:{parse:[]}},connection.controller.signal,method);await response.body?.cancel();};
  try{
   const answer=await this.agent.side({channel:'discord',externalRef:project?projectRef(project):channelId,message:'/continue',userId:user,sender:interactionName(interaction)??undefined});
   connection.controller.signal.throwIfAborted();
   const text=answer?.text??'이어서 진행하지 못했습니다.';
   if(text.startsWith('이어서 진행하지 못했습니다'))await send('',{content:this.#mask(connection,text).slice(0,1900),flags:64});
   else await send('/messages/@original',{components:[]},'PATCH');
  }catch(error){
   connection.controller.signal.throwIfAborted();
   await send('',{content:'⚠️ '+this.#mask(connection,error instanceof Error?error.message:String(error)).slice(0,500),flags:64}).catch(()=>undefined);
  }
 }

 /** 실행 / 버리기 under a Neon plan (discord-neon-card.ts). Control decides who may; a refusal is told to the presser alone and the buttons stay. */
 async #neonButton(connection:Connection,interaction:Interaction,note:(content:string)=>Promise<void>){
  const user=interactionUser(interaction),channelId=interaction.channel_id,button=readNeonButton(interaction.data.custom_id);
  if(!user||!this.#config.allowedUserIds.includes(user)){await note('이 봇을 쓸 권한이 없습니다.');return;}
  if(!button||interaction.type!==3||!this.agent.neonAction){await note(invalidRequest);return;}
  const project=interaction.guild_id?await this.#projectPlace(channelId):null,refusal=project?this.#projectRefusal(project.link,user):null;
  if(refusal){await note('🔒 '+refusal);return;}
  await this.#callback(connection,interaction,{type:6});
  const send=async(path:string,body:Record<string,unknown>,method?:'PATCH')=>{const response=await this.#rest(connection,`/webhooks/${this.#applicationId??connection.session?.botId}/${interaction.token}${path}`,{...body,allowed_mentions:{parse:[]}},connection.controller.signal,method);await response.body?.cancel();};
  try{
   const text=await this.agent.neonAction({channel:'discord',externalRef:project?projectRef(project):channelId,userId:user,...button});
   connection.controller.signal.throwIfAborted();
   await send('/messages/@original',{content:this.#mask(connection,text).slice(0,1900),components:[]},'PATCH');
  }catch(error){
   connection.controller.signal.throwIfAborted();
   await send('',{content:'⚠️ '+this.#mask(connection,error instanceof Error?error.message:String(error)).slice(0,500),flags:64}).catch(()=>undefined);
  }
 }

 async #interact(connection:Connection,interaction:Interaction){
  const note=(content:string)=>this.#callback(connection,interaction,{type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
  if(interaction.type!==3&&interaction.type!==5)return;
  if(this.#approvals?.handles(interaction.data.custom_id)){await this.#approvals.interact(interaction);return;}
  if(this.#mcpApprovals?.handles(interaction.data.custom_id)){await this.#mcpApprovals.interact(interaction);return;}
  const cards=this.#cards.find(item=>item.handles(interaction.data.custom_id));
  if(cards){await cards.interact(interaction);return;}
  const retryOf=readRetryButton(interaction.data.custom_id);
  if(retryOf&&interaction.type===3){await this.#retryButton(connection,interaction,retryOf,note);return;}
  const pairButton=readPairingButton(interaction.data.custom_id);
  const consentButton=interaction.type===3?readConsentButton(interaction.data.custom_id):null;
  if(consentButton&&this.calls){
   const user=interactionUser(interaction);
   await note(user&&this.#config.allowedUserIds.includes(user)?this.calls.consentButton(consentButton,user):'AgentOS에 등록된 사용자만 참여할 수 있습니다. 말소리는 듣지 않습니다.');
   return;
  }
  if(pairButton&&interaction.type===3){await this.#pairingButton(connection,interaction,pairButton);return;}
  if(isModelPick(interaction.data.custom_id)){await this.#pickModel(connection,interaction,note);return;}
  if(isNeonButton(interaction.data.custom_id)){await this.#neonButton(connection,interaction,note);return;}
  if(interaction.data.custom_id===continueButtonId){await this.#continueButton(connection,interaction,note);return;}
  if(isResumePick(interaction.data.custom_id)){await this.#pickResume(connection,interaction,note);return;}
  // A button of something this Control no longer knows (an older version, a feature switched off): said, never left to time out.
  // Other components (such as the model picker's menus) must be dispatched above this line.
  if(!this.forms.handles(interaction.data.custom_id)){await note(invalidRequest);return;}
  await this.forms.interact(interaction);
 }

 /** The bot's profile (avatar, banner, description), applied once per content; problems are reported once. */
 async #setProfile(connection:Connection,botId:string){
  if(this.#profiling)return;
  this.#profiling=true;
  try{
   const problems=await applyBotProfile({store:this.store,botId,rest:(path,body)=>this.#rest(connection,path,body,connection.controller.signal,'PATCH','return')});
   if(problems.length&&!this.#profileReported&&!connection.controller.signal.aborted){this.#profileReported=true;this.#report(problems[0]!);}
  }finally{this.#profiling=false;}
 }
 #profiling=false;
 #profileReported=false;

 /**
  * Bulk-overwrites the bot's global slash commands with the agent's commands, only when the set differs from the one last
  * registered for this application. A failure is reported and tried again on the next READY; it never touches the connection.
  */
 async #registerCommands(connection:Connection,applicationId:string){
  if(this.#registering.has(applicationId))return;
  this.#registering.add(applicationId);
  try{
   const body=applicationCommands(),hash=commandsHash(body);
   const Saved=z.record(z.string(),z.string());
   const saved=await this.store.get(commandsFile).then(text=>Saved.catch({}).parse(text===undefined?{}:JSON.parse(text) as unknown)).catch(()=>({} as Record<string,string>));
   if(saved[applicationId]===hash)return;
   const response=await this.#rest(connection,`/applications/${applicationId}/commands`,body,connection.controller.signal,'PUT');
   await response.body?.cancel();
   if(!response.ok){this.#report('Discord 슬래시 명령을 등록하지 못했습니다(HTTP '+response.status+'). 다음 연결 때 다시 시도합니다.');return;}
   try{await this.store.set(commandsFile,JSON.stringify({...saved,[applicationId]:hash}));}catch{this.#report('Discord 슬래시 명령 등록 기록을 저장하지 못했습니다.');}
  }catch{
   if(!connection.controller.signal.aborted)this.#report('Discord 슬래시 명령을 등록하지 못했습니다. 다음 연결 때 다시 시도합니다.');
  }finally{this.#registering.delete(applicationId);}
 }

 /**
  * Where a message came from. A server channel's names come from the allowed-channel list when it has them, else from Discord,
  * looked up once and kept in memory; the lookup never holds a message back for more than about two seconds.
  */
 async #origin(connection:Connection,channelId:string,guildId:string|undefined,userId:string|undefined,userName:string|undefined):Promise<NativeOrigin>{
  const who={...userId?{userId}:{},...userName?{userName:userName.slice(0,100)}:{}};
  if(!guildId)return {kind:'dm',channelId,...who};
  const rule=this.#config.allowedChannels.find(item=>item.channelId===channelId&&item.guildId===guildId);
  let names:{channelName?:string;guildName?:string}={};
  // What the gateway says now first: an allowed channel's label is only what it was called when it was added (or last renamed).
  const nowChannel=this.places.channelName(channelId),nowGuild=this.places.guildName(guildId);
  if(nowChannel&&nowGuild)names={channelName:nowChannel,guildName:nowGuild};
  else if(rule?.name&&rule.guildName)names={channelName:rule.name,guildName:rule.guildName};
  else{
   const now=Date.now();
   let entry=this.#names.get(channelId);
   if(!entry||entry.until<=now){
    const look=async(path:string)=>{
     const response=await this.#rest(connection,path,undefined,AbortSignal.any([connection.controller.signal,AbortSignal.timeout(5_000)]),'GET');
     if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
     return response.json() as Promise<unknown>;
    };
    const fresh:{until:number;value:Promise<{channelName?:string;guildName?:string}>}={until:Infinity,value:Promise.resolve({})};
    fresh.value=(async()=>{
     const [channel,guild]=await Promise.all([look('/channels/'+channelId).then(value=>{this.places.channel(value);return ChannelInfo.parse(value);}),look('/guilds/'+guildId).then(value=>{const parsed=GuildInfo.parse(value);this.places.guild({id:guildId,name:parsed.name});return parsed;})]);
     return {...channel.name?{channelName:channel.name.slice(0,100)}:{},guildName:guild.name.slice(0,100)};
    })().catch(()=>{fresh.until=Date.now()+60_000;return {};});
    entry=fresh;
    this.#names.set(channelId,entry);
    if(this.#names.size>500)this.#names.delete(this.#names.keys().next().value!);
   }
   let timer:NodeJS.Timeout|undefined;
   names=await Promise.race([entry.value,new Promise<{}>(resolve=>{timer=setTimeout(()=>resolve({}),2_000);})]).finally(()=>clearTimeout(timer));
   if(rule?.name&&!names.channelName)names={...names,channelName:rule.name};
   if(rule?.guildName&&!names.guildName)names={...names,guildName:rule.guildName};
  }
  return {kind:'guild',channelId,guildId,...names,...who};
 }

 /**
  * A slash command. Side commands (/btw, /usage, /help, and /model, /effort, /fast without a value) are answered only to the
  * person who typed them, beside the conversation; the rest go to the conversation like a message and the answer replaces the
  * "thinking" response. Discord gets its first response (a deferral) before anything waits on the agent.
  */
 async #command(connection:Connection,interaction:CommandInteraction){
  const {signal}=connection.controller;
  const redact=(value:string)=>this.#mask(connection,value);
  const callback=(body:Record<string,unknown>)=>this.#rest(connection,`/interactions/${interaction.id}/${interaction.token}/callback`,body).then(async response=>{await response.body?.cancel();if(!response.ok)throw new Error('Discord 상호작용 응답 실패(HTTP '+response.status+')');});
  const refuse=(content:string)=>callback({type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
  const user=commandUser(interaction),channelId=interaction.channel_id,guildId=interaction.guild_id;
  if(!user||!this.#config.allowedUserIds.includes(user)){await refuse('이 봇을 쓸 권한이 없습니다.');return;}
  if(guildId){
   if(this.#boards.get(channelId)){await refuse(boardNote);return;}
   if(this.#threads.has(channelId)){await refuse(threadNote);return;}
   // A slash command is an explicit address to the bot, so without a list any channel will do; with one, only its channels (and posts of its forums).
   if(!await this.#usableIn(channelId,guildId)){await refuse('이 채널에서는 봇을 쓸 수 없습니다. 허용된 채널이나 DM에서 써 주세요.');return;}
  }
  // A project's channel or task post: the project's conversation, under its access; its channel is not switched to another session.
  const project=guildId?await this.#projectPlace(channelId):null,ref=project?projectRef(project):channelId;
  if(project){const refusal=this.#projectRefusal(project.link,user);if(refusal){await refuse('🔒 '+refusal);return;}}
  const message=commandMessage(interaction),parsed=parseNativeCommand(message);
  if(project&&!project.task&&parsed&&(parsed.name==='new'||parsed.name==='sessions'||parsed.name==='resume'&&(!parsed.args||looksLikeSessionId(parsed.args)))){await refuse('이 채널은 프로젝트 "'+project.link.name+'"의 대화에 고정되어 있어 세션을 바꾸지 않습니다.');return;}
  // `/pairing` belongs to the channel: managers only, answered only to the asker, with a button per waiting request.
  if(!parsed&&interaction.data.name==='pairing'){await this.#pairingCommand(connection,interaction,user,message,refuse,callback);return;}
  // `/retry [message]`: the newest failed message of this channel (or the one named) is handled again; answered only to the asker.
  const retry=!parsed&&interaction.data.name==='retry'?parseRetryCommand(message):null;
  if(retry){await refuse(await this.#retry(connection,channelId,retry.id,user,guildId));return;}
  // `/voice` belongs to the channel, not to the agent: answered at once, only to the asker.
  // `/voice join|leave`: the agent in a voice channel (discord-voice-call.ts), managers only.
  const called=!parsed&&this.calls&&interaction.data.name==='voice'?await this.calls.command({guildId,textChannelId:channelId,userId:user,text:message}):null;
  if(called!==null){await refuse(called);return;}
  const voiced=!parsed&&this.options.voice&&interaction.data.name==='voice'?await voiceCommand(this.options.voice,channelId,message):null;
  if(voiced!==null){const call=this.calls?.describe(guildId);await refuse(call?voiced+'\n'+call:voiced);return;}
  if(!parsed&&interaction.data.name!=='run'){await refuse('알 수 없는 명령입니다: '+clip(message,100));return;}
  const applicationId=interaction.application_id??this.#applicationId??connection.session?.botId;
  const webhook=async(path:string,body:Record<string,unknown>,method?:'PATCH')=>{
   const response=await this.#rest(connection,`/webhooks/${applicationId}/${interaction.token}${path}`,body,signal,method);
   await response.body?.cancel();
   if(!response.ok)throw new Error('Discord 응답 수정 실패(HTTP '+response.status+')');
  };
  /** Replaces the deferred response with the text; what does not fit goes in follow-up messages with the same visibility. */
  const answer=async(text:string,ephemeral:boolean)=>{
   const chunks=[...replyChunks(redact(text)||'(빈 답변)')];
   await webhook('/messages/@original',{content:chunks[0]??'',allowed_mentions:{parse:[]}},'PATCH');
   for(const content of chunks.slice(1))await webhook('',{content,allowed_mentions:{parse:[]},flags:ephemeral?64:suppressNotifications});
  };
  /** The agent's final answer: as `answer`, with its tables as images. A webhook has no nonce, so a file is added to a message that exists already. */
  const finalAnswer=async(text:string,ephemeral:boolean)=>{
   const parts=await this.#tableAnswer(channelId,redact(text),redact);
   if(!parts){await answer(text,ephemeral);return;}
   const base=`/webhooks/${applicationId}/${interaction.token}`,paths=new Map([[0,'/messages/@original']]);
   await sendAnswer(parts,answerChunks,async({slot,content,image})=>{
    const placed=paths.get(slot);
    if(!placed){
     const response=await this.#rest(connection,base,{content:content||'-# 표',allowed_mentions:{parse:[]},flags:ephemeral?64:suppressNotifications},signal);
     if(!response.ok){await response.body?.cancel();throw new DiscordRefusal(response.status);}
     paths.set(slot,'/messages/'+Posted.parse(await response.json()).id);
     if(!image)return false;
    }
    const response=await this.#rest(connection,base+paths.get(slot)!,{content,allowed_mentions:{parse:[]},...image?{attachedFiles:DiscordChannelService.#imageFile(image)}:{attachments:[]}},image?AbortSignal.any([signal,AbortSignal.timeout(imageUploadMs)]):signal,'PATCH');
    await response.body?.cancel();
    if(!response.ok)throw new DiscordRefusal(response.status);
    return !!image;
   },error=>this.#imageFailed(channelId,error));
  };
  // `/resume` without a value: the earlier sessions as a select menu, shown only to the asker.
  if(parsed?.name==='resume'&&!parsed.args&&this.agent.resumeChoices&&this.agent.switchSession){
   await callback({type:5,data:{flags:64}});
   try{
    const menu=resumeMenu(await this.agent.resumeChoices({channel:'discord',externalRef:ref}));
    signal.throwIfAborted();
    await webhook('/messages/@original',menu?{content:menu.content,components:menu.components,allowed_mentions:{parse:[]}}:{content:noResumeChoices,components:[],allowed_mentions:{parse:[]}},'PATCH');
   }catch(error){
    signal.throwIfAborted();
    await answer('⚠️ '+(error instanceof Error?error.message:String(error)).slice(0,500),true);
   }
   return;
  }
  const side=parsed&&isSideCommand(parsed)&&this.agent.side;
  await callback({type:5,...side?{data:{flags:64}}:{}});
  await this.#discoverAccepted(connection,guildId,channelId);
  if(side){
   try{
    const result=await this.agent.side!({channel:'discord',externalRef:ref,message,userId:user,sender:commandUserName(interaction)??undefined});
    signal.throwIfAborted();
    const menu=result?.choices||result?.providers?modelMenu(result):null;
    if(menu){await webhook('/messages/@original',{content:menu.content,components:menu.components,allowed_mentions:{parse:[]}},'PATCH');return;}
    // A Neon plan: its text, then the buttons in a message of their own (a long plan takes several).
    if(result?.neon){await answer(result.text.trim(),true);await webhook('',{...neonButtons(result.neon),flags:64,allowed_mentions:{parse:[]}});return;}
    if(result){await answer(result.text.trim()||'(빈 답변)',true);return;}
   }catch(error){
    signal.throwIfAborted();
    await answer('⚠️ '+(error instanceof Error?error.message:String(error)).slice(0,500),true);
    return;
   }
  }
  const verdict=this.#budget.take(channelId);
  if(verdict!=='ok'){await answer(loopNotice,true);return;}
  if(this.#active>=maxConcurrentDeliveries){await answer('지금 동시에 처리 중인 메시지가 너무 많습니다('+maxConcurrentDeliveries+'개). 하나가 끝난 뒤 다시 보내 주세요.',!!side);return;}
  this.#active++;
  let handled:string|undefined,stopTyping=()=>{};
  try{
   const sender=commandUserName(interaction)??undefined;
   let runId:string,steered:boolean|undefined,merged:boolean|undefined;
   try{
    const origin=await this.#origin(connection,channelId,guildId,user,sender);
    ({runId,steered,merged}=await this.agent.submitExternal({channel:'discord',externalRef:ref,title:clip(message,60),message,idempotencyKey:`discord:i:${interaction.id}`,...sender?{sender}:{},origin}));
   }catch(error){
    if(!(error instanceof AppError))throw error;
    await answer('⚠️ '+error.message.slice(0,500),!!side);
    return;
   }
   signal.throwIfAborted();
   // Joined into a run already working here, which this channel follows; its answer arrives there.
   if(steered){await answer(steeredAck,!!side);return;}
   // Joined the newest message still waiting in the full queue; its answer arrives where that message is followed.
   if(merged&&this.#followed.has(runId)){await answer(mergedNotice,!!side);return;}
   this.#handling.add(runId);handled=runId;
   stopTyping=this.#typing(connection,runId,channelId);
   const result=await this.agent.completion(runId,signal);
   stopTyping();
   // A question goes below the answer with its choices, as for a message (#live); without them it is numbered text.
   if(result.state==='succeeded'&&result.ask){
    await finalAnswer(result.finalText?.trim()||'-# ❓ 질문이 있습니다 ↓',!!side);
    await this.#lane(connection,channelId).run(()=>this.#postAsk(connection,this.#poster(connection),{channelId,guild:!!guildId,guildId,runId,question:result.ask!,fallback:result.question??result.ask!.question}));
   }
   else if(result.state==='succeeded')await finalAnswer([result.finalText?.trim(),result.question].filter(Boolean).join('\n\n')||'완료했습니다.',!!side);
   else{
    const prefix=`에이전트 실행 ${result.state==='cancelled'?'취소':result.state==='interrupted'?'중단':'실패'}`;
    await answer((result.errorMessage?`${prefix}: ${result.errorMessage}`:`${prefix}.`).slice(0,500),!!side);
   }
  }finally{stopTyping();this.#active--;if(handled)this.#handling.delete(handled);}
 }

 async #pairingCommand(connection:Connection,interaction:CommandInteraction,user:string,message:string,refuse:(content:string)=>Promise<void>,callback:(body:Record<string,unknown>)=>Promise<void>){
  const pairing=this.options.pairing;
  if(!pairing){await refuse('페어링이 설정되어 있지 않습니다.');return;}
  if(!this.isManager(user)){void pairing.record({action:'refused',platform:null,userId:null,name:null,by:'discord:'+user});await refuse('/pairing은 관리자만 쓸 수 있습니다.');return;}
  const command=parsePairingCommand(message)??{action:'usage' as const};
  const text=await runPairingCommand(pairing,command,{platform:'discord',userId:user,name:commandUserName(interaction)??undefined});
  const items=command.action==='list'?(await pairing.list()).items:[];
  const content=text.replaceAll(connection.token,'[삭제됨]').slice(0,1900);
  await callback({type:4,data:{content,flags:64,allowed_mentions:{parse:[]},...items.length?{components:pairingButtons(items)}:{}}});
 }
 /** A click on a pairing button: the same decision as the command, from a manager only. */
 async #pairingButton(connection:Connection,interaction:Interaction,button:{action:'approve'|'deny';code:string}){
  const user=interactionUser(interaction),pairing=this.options.pairing;
  const note=(content:string)=>this.#callback(connection,interaction,{type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
  if(!pairing){await note('페어링이 설정되어 있지 않습니다.');return;}
  if(!user||!this.isManager(user)){void pairing.record({action:'refused',platform:null,userId:null,name:null,by:'discord:'+(user??'?')});await note('/pairing은 관리자만 쓸 수 있습니다.');return;}
  const text=await runPairingCommand(pairing,button,{platform:'discord',userId:user,name:interactionName(interaction)??undefined});
  await note(text.replaceAll(connection.token,'[삭제됨]').slice(0,1900));
 }

 /**
  * Handles a message again (the retry button, /retry): the newest failure of the channel, or the message named. It is read anew from
  * Discord (text and attachments, which need Read Message History) and goes through the usual checks under a new idempotency key.
  * Returns what to tell the asker.
  */
 async #retry(connection:Connection,channelId:string,messageId:string|undefined,userId:string,guildId:string|undefined):Promise<string>{
  const botId=connection.session?.botId;
  if(!botId||this.#state!=='ready')return 'Discord에 연결되어 있지 않아 다시 처리할 수 없습니다.';
  if(!this.#config.allowedUserIds.includes(userId))return '허용된 사용자만 다시 시도할 수 있습니다.';
  if(messageId!==undefined&&!/^\d{5,25}$/.test(messageId))return '메시지 ID는 숫자여야 합니다: '+clip(messageId,40);
  const failure=await this.failures.find(channelId,messageId);
  const id=messageId??failure?.messageId;
  if(!id)return '이 채널에 다시 처리할 실패한 메시지가 없습니다. `/retry <메시지 ID>`로 지정할 수 있습니다.';
  let raw:unknown;
  try{raw=(await this.history.message(channelId,id,connection.controller.signal)).raw;}
  catch(error){connection.controller.signal.throwIfAborted();return '원래 메시지를 다시 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)).replaceAll(connection.token,'[삭제됨]');}
  // A message read over REST has no guild_id: the server it is in comes from where the retry was asked.
  const message=Message.safeParse(typeof raw==='object'&&raw!==null?{...raw,...guildId?{guild_id:guildId}:{}}:raw);
  if(!message.success||message.data.channel_id!==channelId)return '원래 메시지를 읽지 못했습니다.';
  if(!this.#config.allowedUserIds.includes(message.data.author.id)||message.data.author.bot||message.data.webhook_id)return '허용된 사용자가 보낸 메시지만 다시 처리할 수 있습니다.';
  if(!await this.failures.claim(channelId,id))return '이 메시지는 방금 다시 처리하기 시작했습니다.';
  const started=this.#receive(connection,botId,message.data,{retry:retryStamp()});
  return started?'🔁 메시지 '+id+'을(를) 다시 처리합니다.':'이 메시지는 이 채널에서 처리할 수 없습니다(허용된 채널·멘션 규칙을 확인하세요).';
 }
 /** A click on "🔁 다시 시도": an allowed user in a channel the bot talks in; the button goes away once the retry starts. */
 async #retryButton(connection:Connection,interaction:Interaction,messageId:string,note:(content:string)=>Promise<void>){
  const user=interactionUser(interaction),channelId=interaction.channel_id,guildId=interaction.guild_id;
  if(!user||!this.#config.allowedUserIds.includes(user)){await note('허용된 사용자만 다시 시도할 수 있습니다.');return;}
  if(guildId&&(this.#threads.has(channelId)||!await this.#usableIn(channelId,guildId))){await note('이 채널에서는 봇을 쓸 수 없습니다.');return;}
  const answer=await this.#retry(connection,channelId,messageId,user,guildId);
  if(!answer.startsWith('🔁')){await note(answer);return;}
  // Type 7 updates the message the button is on: the same text, without the button (one retry per click).
  await this.#callback(connection,interaction,{type:7,data:{components:[]}});
 }
 /** After a new session (READY): the messages allowed users sent meanwhile, unless the owner switched it off (discord.catchUp). */
 async #catchUp(connection:Connection){
  const botId=connection.session?.botId;
  if(!botId||!(await readChatHistorySettings(this.store)).discordCatchUp)return;
  const {signal}=connection.controller;
  await discordCatchUp(this.history,this.#seen,{allowedUser:userId=>this.#config.allowedUserIds.includes(userId),now:Date.now(),signal,onError:message=>this.#report(message.replaceAll(connection.token,'[삭제됨]')),
   // One after another: the next goes once the agent took this one (or it was dropped), so the conversation keeps their order.
   deliver:(raw,chat)=>new Promise<void>(resolve=>{
    const message=Message.safeParse(typeof raw==='object'&&raw!==null?{...raw,...chat.guildId?{guild_id:chat.guildId}:{}}:raw);
    if(!message.success||signal.aborted){resolve();return;}
    const timer=setTimeout(resolve,60_000);timer.unref?.();
    const done=()=>{clearTimeout(timer);resolve();};
    const started=this.#receive(connection,botId,message.data,{submitted:done});
    if(!started)done();else void started.finally(done);
   }),
  });
 }

 /**
  * A message in a child agent's post (discord-forum.ts) from an allowed user, under the rule of the forum (or text channel) the post
  * belongs to: `/stop` stops the child; anything else goes into the child while it works, or continues it when it has ended. A child
  * that continues apart from a run this channel follows (its parent has ended) is followed in its post like any run.
  */
 async #boardMessage(connection:Connection,message:z.infer<typeof Message>,board:BoardPost,mentioned:boolean,hooks:{retry?:string;submitted?:()=>void}):Promise<void>{
  const {author,id,channel_id,guild_id}=message,botId=connection.session?.botId??this.#botId??'';
  try{
   const rule=await this.#ruleOf(board.board,guild_id!);
   // Without a list a server channel answers mentions only; a forum set to require a mention needs one in its child posts too.
   if(!rule||(rule==='any'||rule.requireMention)&&!mentioned)return;
   if(!hooks.retry&&this.#recent.has(id))return;
   this.#recent.add(id);
   if(this.#recent.size>500)this.#recent.delete(this.#recent.values().next().value!);
  }finally{hooks.submitted?.();}
  const text=message.content.replace(new RegExp(`<@!?${botId}>`,'g'),'').trim();
  const redact=(value:string)=>this.#mask(connection,value);
  const reply=async(value:string,interim=false,ping=false)=>{
   let first=true;
   for(const content of replyChunks(redact(value))){
    await this.#lane(connection,channel_id).run(()=>this.#poster(connection).send(channel_id,{content,allowed_mentions:{parse:[]},...first&&!interim?{message_reference:{message_id:id,fail_if_not_exists:false}}:{flags:suppressNotifications}}));
    first=false;
   }
  };
  // A worker of a project (its post in the project's task forum) is managed under the project's access.
  const project=(await this.#projectPlace(board.board))?.link;
  const refusal=board.projectId&&board.projectId!==project?.projectId?'이 작업 게시물은 더 이상 원래 프로젝트에 연결되어 있지 않습니다.':project?this.#projectRefusal(project,author.id):null;
  if(refusal){await reply('🔒 '+refusal);return;}
  if(!text){if(message.attachments?.length)await reply('하위 게시물에서는 글로 지시해 주세요. 사진·파일은 원래 대화 게시물로 보내 주세요.');return;}
  if(isStop(text)){await this.#stopChild(connection,board,reply);return;}
  if(!this.agent.childMessage){await reply(threadNote,true);return;}
  this.#seen.accepted(channel_id,id,{dm:false,userId:author.id,guildId:guild_id??null});
  const verdict=this.#budget.take(channel_id);
  if(verdict!=='ok'){if(verdict==='notice')await reply(loopNotice,true);return;}
  this.#active++;
  this.#react(connection,channel_id,id,reactionIcons.read);
  try{
   const sender=message.member?.nick||author.global_name||author.username||undefined;
   let result:NativeChildMessage;
   try{
    const origin=await this.#origin(connection,channel_id,guild_id,author.id,sender);
    result=await this.agent.childMessage({sessionId:board.childSessionId,message:text,idempotencyKey:hooks.retry?`discord:${id}:retry:${hooks.retry}`:`discord:${id}`,...sender?{sender}:{},origin});
   }catch(error){
    if(!(error instanceof AppError))throw error;
    this.#react(connection,channel_id,id,reactionIcons.failed);
    await reply('⚠️ '+error.message.slice(0,500));
    return;
   }
   await this.#boards.update(channel_id,{childRunId:result.runId});
   const recorded=this.#childRecords.get(channel_id);
   // Continued: open again (Discord takes a thread out of the archive when someone writes in it).
   if(result.mode==='resumed'&&recorded&&recorded.runId!==result.runId)this.#childRecords.update(channel_id,{runId:result.runId,shown:null,endedAt:null,archived:false,named:null,message:null,after:recorded.message??recorded.after});
   if(result.mode==='steered'){this.#react(connection,channel_id,id,reactionIcons.succeeded);return;}
   // Back under its parent run, which this channel follows: that run's view shows it in this post (its child view finds the post).
   if(result.attached&&result.parentRunId&&this.#followed.has(result.parentRunId)){
    this.#react(connection,channel_id,id,reactionIcons.working);
    const ended=await this.agent.completion(result.runId,connection.controller.signal);
    this.#react(connection,channel_id,id,finalReaction[ended.state]);
    return;
   }
   this.#track(connection,result.runId,channel_id,id,{state:'running',position:0});
   await this.#live(connection,{channelId:channel_id,messageId:id,runId:result.runId,guild:true,guildId:guild_id,reply,notice:'-# '+result.text});
  }finally{this.#active--;}
 }
 /** `/stop` or 🛑 in a child's post: its newest run is cancelled (the usual cancel path); says what happened. */
 async #stopChild(connection:Connection,board:BoardPost,reply:(value:string)=>Promise<void>){
  if(!this.agent.cancel){await reply('이 연결에서는 하위 에이전트를 멈출 수 없습니다.');return;}
  let state:string|undefined;
  try{state=z.object({state:z.string()}).loose().safeParse(await this.agent.cancel(board.childRunId)).data?.state;}
  catch(error){connection.controller.signal.throwIfAborted();await reply('⚠️ 하위 에이전트를 멈추지 못했습니다: '+(error instanceof Error?error.message:String(error)).replaceAll(connection.token,'[삭제됨]').slice(0,300));return;}
  await reply(state==='cancelled'?'🛑 하위 에이전트를 멈췄습니다.':state==='running'||state==='queued'?'🛑 하위 에이전트를 멈추는 중입니다.':'이 하위 에이전트는 지금 작업하고 있지 않습니다. 메시지를 보내면 이어서 실행합니다.');
 }
 /** A reaction: 🛑 from an allowed user on a message of a child's post stops that child. */
 async #reacted(connection:Connection,botId:string,reaction:z.infer<typeof ReactionAdd>){
  if(reaction.user_id===botId||reaction.emoji.name!=='🛑'||!reaction.guild_id)return;
  const board=this.#boards.get(reaction.channel_id);
  if(!board||!this.#config.allowedUserIds.includes(reaction.user_id))return;
  if(!await this.#ruleOf(board.board,reaction.guild_id))return;
  const project=(await this.#projectPlace(board.board))?.link;
  if(board.projectId&&board.projectId!==project?.projectId||project&&this.#projectRefusal(project,reaction.user_id))return;
  const key='stop:'+reaction.message_id+':'+reaction.user_id;
  if(this.#recent.has(key))return;
  this.#recent.add(key);
  const channelId=reaction.channel_id,poster=this.#poster(connection);
  await this.#stopChild(connection,board,async content=>{await this.#lane(connection,channelId).run(()=>poster.send(channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications}));});
 }
 /** A problem with a forum (tags, renames), reported once per kind while Control runs. */
 #forumNote(key:string,message:string){if(this.#forumReported.has(key))return;this.#forumReported.add(key);this.#report(message);}
 /**
  * A conversation's title arrived (a model's, the web's, the agent's, or the person's own rename of the post): the post is renamed
  * with it in front of its state, within the rename budget (#applyPostState applies only the newest wish).
  */
 #titlePost(post:string,title:string){
  // A post of a project's task forum keeps its own name (a hand-over's, or the one its author gave it), never the project conversation's title.
  if(this.#taskPosts.has(post))return;
  const clean=title.replace(/\s+/g,' ').trim();
  if(!clean)return;
  this.#postTitles.set(post,clean);
  this.#titleWaiters.get(post)?.();
  const connection=this.#state==='ready'?this.#connection:undefined,wanted=this.#postWanted.get(post);
  if(connection&&wanted)this.#postState(connection,post,wanted.place,wanted.state);
 }
 /** A thread was renamed in Discord: when it is a conversation's post and the change is not AgentOS's own, the name becomes the conversation's title. */
 #threadRenamed(raw:unknown){
  const parsed=ChannelFacts.safeParse(raw);
  if(!parsed.success||parsed.data.type!==11||!parsed.data.name)return;
  const {id,name}=parsed.data,before=this.#facts.known(id)?.name;
  if(before===undefined||before===name||this.#postNamed.get(id)===name||this.#boards.get(id))return;
  const title=baseTitle(name);
  if(!title||title===this.#postTitles.get(id)||!this.agent.renameSession)return;
  void this.agent.renameSession({channel:'discord',externalRef:id,title}).then(result=>{if(result.found)this.#postTitles.set(id,title);}).catch(error=>this.options.onError?.(error));
 }
 /**
  * The tag ids a post of `forumId` should carry for `wanted` (its other tags kept), or null when the forum has none of AgentOS's
  * tags. Missing tags are created once per forum when the owner switched discord.forumTags on (needs Manage Channels).
  */
 async #boardTags(connection:Connection,forumId:string,wanted:readonly BoardTag[],current:readonly string[]=[]):Promise<string[]|null>{
  let forum=await this.#facts.facts(forumId);
  if(!forum||!forumTypes.has(forum.type))return null;
  const missing=missingTags(forum.available_tags??[]);
  if(missing.length&&(this.#tagCreating.has(forumId)||(await readForumSettings(this.store)).forumTags)){
   // Tried once per forum; whoever asks meanwhile waits for that one attempt.
   let creating=this.#tagCreating.get(forumId);
   if(!creating){
    const available=[...forum.available_tags??[],...missing.map(key=>({name:boardTagNames[key]}))].slice(0,20);
    creating=(async()=>{
     const response=await this.#rest(connection,'/channels/'+forumId,{available_tags:available},connection.controller.signal,'PATCH','return');
     if(response.ok){this.#facts.put(await response.json());return;}
     await response.body?.cancel();
     this.#forumNote('tags:'+forumId,'Discord 포럼에 AgentOS 태그를 만들지 못했습니다(HTTP '+response.status+'). 봇에 "채널 관리" 권한이 있어야 합니다. 태그 없이 계속합니다.');
    })().catch(()=>undefined);
    this.#tagCreating.set(forumId,creating);
   }
   await creating;
   forum=this.#facts.known(forumId)??forum;
  }
  return appliedTags(forum.available_tags??[],current,wanted);
 }
 /**
  * Shows a conversation's state on its forum post: "⚡ 진행 중 · <제목>" and the matching tags (a child's post shows a child's title).
  * Changes of one post go one after another and always apply the newest state; a running state is skipped when it would use the
  * last rename Discord allows for now (about two per ten minutes), an end state waits for a free one.
  */
 #postState(connection:Connection,post:string,place:Place,state:PostState){
  if(place.kind==='channel')return;
  this.#postWanted.set(post,{state,place});
  // A public thread of a text channel is renamed only for the conversation's title, a forum post also shows the state under its own name.
  if(place.kind==='thread'&&!this.#postTitles.has(post))return;
  const work=(this.#postWork.get(post)??Promise.resolve()).then(()=>this.#applyPostState(connection,post)).catch(()=>undefined);
  this.#postWork.set(post,work);
  void work.finally(()=>{if(this.#postWork.get(post)===work)this.#postWork.delete(post);});
 }
 async #applyPostState(connection:Connection,post:string){
  const wanted=this.#postWanted.get(post),{signal}=connection.controller;
  if(!wanted||signal.aborted)return;
  const facts=await this.#facts.facts(post);
  if(!facts)return;
  if(this.#postDenied.has(post))return;
  const child=this.#boards.get(post),final=wanted.state!=='running'&&wanted.state!=='queued',title=child?baseTitle(facts.name??''):this.#postTitles.get(post)??baseTitle(facts.name??'');
  const name=child?threadName(wanted.state==='asked'?'succeeded':wanted.state,title):postName(wanted.state,title);
  const keys:BoardTag[]=child?['child',...child.worktree?['worktree' as const]:[],statusTag(wanted.state)]:['agent',statusTag(wanted.state)];
  const tags=await this.#boardTags(connection,wanted.place.board,keys,facts.applied_tags??[]);
  const body:Record<string,unknown>={};
  if(name!==facts.name)body.name=name;
  if(tags&&!sameTags(tags,facts.applied_tags))body.applied_tags=tags;
  if(body.name!==undefined){
   const wait=this.#postRenames.wait(post,final?0:1);
   if(wait>0&&!final)delete body.name;
   else if(wait>0){
    await delay(wait,undefined,{signal,ref:false});
    // A newer state came meanwhile: the change queued after this one applies it.
    if(this.#postWanted.get(post)!==wanted)return;
   }
  }
  if(!Object.keys(body).length)return;
  for(let attempt=0;attempt<2;attempt++){
   const response=await this.#rest(connection,'/channels/'+post,body,signal,'PATCH','return');
   if(response.status===429&&attempt===0){
    const limit=RateLimit.safeParse(await response.json().catch(()=>null)),wait=limit.success?Math.ceil(limit.data.retry_after*1000):60_000;
    if(wait>900_000)return;
    await delay(wait,undefined,{signal,ref:false});
    continue;
   }
   if(response.status===403&&!child){
    // The bot may not manage a post somebody else created: said once in the post, and not tried again.
    await response.body?.cancel();
    this.#postDenied.add(post);
    this.#postNamed.delete(post);
    const poster=this.#poster(connection);
    await this.#lane(connection,post).run(()=>poster.send(post,{content:"-# ⚠️ 봇에 '스레드 관리' 권한이 있어야 게시물 제목을 바꿀 수 있습니다. 권한을 주면 다음 대화부터 제목과 상태가 게시물 이름에 표시됩니다.",allowed_mentions:{parse:[]},flags:suppressNotifications})).catch(()=>undefined);
    this.#forumNote('post:403','Discord 포럼 게시물·스레드의 이름을 바꾸지 못했습니다(HTTP 403). 봇에 "스레드 관리" 권한이 필요합니다.');
    return;
   }
   if(!response.ok){await response.body?.cancel();this.#forumNote('post:'+response.status,'Discord 포럼 게시물의 제목·태그를 바꾸지 못했습니다(HTTP '+response.status+'). 다른 사람이 만든 게시물을 바꾸려면 봇에 "스레드 관리" 권한이 필요합니다. 에이전트 작업에는 영향이 없습니다.');return;}
   if(body.name!==undefined){this.#postRenames.used(post);this.#postNamed.set(post,String(body.name));}
   this.#facts.put({...facts,...body});
   await response.body?.cancel();
   return;
  }
 }

 #poster(connection:Connection):DiscordPoster{
  const call=async(path:string,body:Record<string,unknown>,method?:'PATCH',signal=connection.controller.signal)=>{
   const response=await this.#rest(connection,path,body,signal,method);
   if(!response.ok){
    if(method==='PATCH'&&response.status===404){
     const missing=z.object({code:z.literal(10008)}).safeParse(await response.json().catch(()=>null));
     if(missing.success)throw new DeliveryMessageMissing();
    }else await response.body?.cancel();
    throw new DiscordRefusal(response.status);
   }
   return response;
  };
  return {
   send:async(channelId,body,signal)=>Created.parse(await(await call(`/channels/${channelId}/messages`,body,undefined,signal)).json()).id,
   edit:async(channelId,messageId,body,signal)=>{await(await call(`/channels/${channelId}/messages/${messageId}`,body,'PATCH',signal)).body?.cancel();},
  };
 }

 /** Channels that refused a file (no Attach Files permission), until when their tables go out as text without trying. */
 #filesRefused=new Map<string,number>();
 /** An answer with its tables drawn as images, or null when it goes out as text (no table, no renderer, no permission, not drawn in time). */
 async #tableAnswer(channelId:string,text:string,redact:(value:string)=>string):Promise<AnswerPart[]|null>{
  if(!this.options.tables||(this.#filesRefused.get(channelId)??0)>Date.now())return null;
  const renderer=this.options.tables;
  return channelDeadline(this.options.finishGraceMs??4_000,undefined,()=>tableAnswer(text,renderer,redact)).catch(()=>null);
 }
 #imageFailed(channelId:string,error:unknown){
  if(error instanceof DiscordRefusal&&error.status===403){
   this.#filesRefused.set(channelId,Date.now()+imageRefusalMs);
   if(this.#filesRefused.size>500)this.#filesRefused.delete(this.#filesRefused.keys().next().value!);
  }
  if(!this.#connection?.controller.signal.aborted)this.#report('Discord에 표 이미지를 올리지 못해 글로 보냅니다. 봇에 "파일 첨부" 권한이 있는지 확인하세요.');
 }
 static #imageFile(image:AnswerImage){return [{name:image.name,content:new Uint8Array(image.data),type:'image/png',description:image.description}];}
 /**
  * Posts the messages of an answer with table images in a channel; `first` is what only its first message carries (the reply, its ping).
  * Every message has a nonce Discord enforces: sent again after an unclear failure (a timeout, a 5xx), Discord returns the message that
  * did arrive instead of posting another, so no part of the answer appears twice.
  */
 #answerSender(connection:Connection,channelId:string,lane:Lane,first:Record<string,unknown>,posted:(id:string)=>void=()=>{}):AnswerSender{
  const {signal}=connection.controller,nonce=randomBytes(8).toString('hex');
  return async({slot,content,image})=>{
   const body={content,...slot===0?first:{allowed_mentions:{parse:[]},flags:suppressNotifications},nonce:nonce+'-'+slot,enforce_nonce:true,...image?{attachedFiles:DiscordChannelService.#imageFile(image)}:{}};
   for(let attempt=0;;attempt++){
    try{
     const message=await lane.run(async taskSignal=>{
      const request=(requestSignal:AbortSignal)=>this.#rest(connection,`/channels/${channelId}/messages`,body,requestSignal);
      const response=await (image?channelDeadline(imageUploadMs,taskSignal,request):request(taskSignal));
      if(!response.ok){await response.body?.cancel();throw new DiscordRefusal(response.status);}
      return Posted.parse(await response.json());
     },'final');
     if(slot===0)posted(message.id);
     return !!image||!!message.attachments?.length;
    }catch(error){
     // A failed image goes out as text at once (sendAnswer, same nonce); a text is tried once more unless Discord refused it.
     if(image||attempt||signal.aborted||error instanceof DiscordRefusal&&error.status<500)throw error;
    }
   }
  };
 }
 /**
  * Streams a run into Discord: one silent status message that is edited as the agent writes (its todo list, the tail of its text and what it
  * is doing), and for each child agent a thread of its own with the same live view. A DM has no threads, so there a child
  * gets its own message in the conversation instead. The finished reply holds the whole answer, split as Discord requires.
  */
 /**
  * Follows a run that continues work an upgrade restart stopped, in the Discord channel of its conversation: a live status message
  * (not a reply: there is no new owner message) and the answer, as for any run. Waits up to two minutes for the bot to connect.
  */
 async #followResumed(runId:string,channelId:string,notice?:string,what='업그레이드 후 이어서 진행하는 작업'){
  // Its question is posted below its answer by #live; #followAsk leaves it alone meanwhile.
  this.#handling.add(runId);
  try{await this.#followResumedNow(runId,channelId,notice,what);}finally{this.#handling.delete(runId);}
 }
 /**
  * A message for a conversation bound to a Discord channel, thread or forum post that came from outside Discord (the web console, the
  * CLI, an automation, an AgentOS notice; native-channel-mirror.ts): the channel shows its line, then follows the run it started like a
  * run of its own messages (live view, interim replies, answer, question). A message steered or merged into a run is only shown: that
  * run is followed already (it started here, or outside and was followed then). Messages from Discord itself never come here, so nothing is shown twice. A
  * project's channel follows such runs whatever agent.channelMirror says (as before) and leaves a hand-over to #projectEvent.
  */
 async #outside(item:NativeOutsideMessage){
  if(!this.#config.enabled)return;
  const link=this.#projects?.links().find(entry=>entry.sessionId===item.sessionId);
  if(categoryRef(item.externalRef)||link&&item.requester?.kind==='orchestrator')return;
  const {runId}=item,follow=item.mode==='queued'&&(item.follow||!!link)&&!this.#followed.has(runId)&&!this.#handling.has(runId);
  if(!item.line&&!follow)return;
  // Taken before the line is posted: a question the run ends on meanwhile waits for this path (#followAsk) and comes below the answer.
  if(follow)this.#handling.add(runId);
  try{
   for(let waited=0;waited<120_000&&!this.#closed&&!(this.#state==='ready'&&this.#connection);waited+=1_000)await delay(1_000,undefined,{ref:false});
   const connection=this.#state==='ready'?this.#connection:undefined,channelId=item.externalRef;
   if(!connection||this.#closed)return;
   const wakeLine=item.deferredWake?item.line:undefined;
   if(item.line&&(wakeLine===undefined||!follow&&!isQuietCompletion(await this.agent.completion(runId,connection.controller.signal)))){
    const poster=this.#poster(connection),content=this.#mask(connection,item.line);
    await this.#lane(connection,channelId).run(()=>poster.send(channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications})).catch(()=>{if(!this.#closed)this.#report('웹에서 보낸 메시지를 Discord에 표시하지 못했습니다.');});
   }
   if(!follow||this.#followed.has(runId))return;
   if(link)await this.#followProjectRun(item.sessionId,runId,item.requester,item.line?'':undefined,true,item.notifyFinal,wakeLine);
   else await this.#followResumedNow(runId,channelId,'','채널 밖에서 시작된 작업',item.notifyFinal,wakeLine);
  }finally{if(follow)this.#handling.delete(runId);}
 }
 async #followResumedNow(runId:string,channelId:string,notice?:string,what='업그레이드 후 이어서 진행하는 작업',notifyFinal=false,wakeLine?:string|null){
  for(let waited=0;waited<120_000&&!this.#closed&&!(this.#state==='ready'&&this.#connection);waited+=1_000)await delay(1_000,undefined,{ref:false});
  const connection=this.#state==='ready'?this.#connection:undefined;
  if(!connection||this.#closed||this.#followed.has(runId)||!this.agent.watch)return;
  const response=await this.#rest(connection,'/channels/'+channelId,undefined,connection.controller.signal,'GET').catch(()=>undefined);
  const info=response?.ok?ChannelInfo.safeParse(await response.json().catch(()=>undefined)):undefined;
  if(response&&!response.ok)await response.body?.cancel().catch(()=>undefined);
  // Another path (a project's run started elsewhere, discord-projects.ts) may have taken it meanwhile.
  if(this.#followed.has(runId))return;
  const guildId=info?.success?info.data.guild_id:undefined,poster=this.#poster(connection);
  const reply=async(content:string)=>{await this.#lane(connection,channelId).run(()=>poster.send(channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications}));};
  await this.#live(connection,{channelId,messageId:'',runId,guild:!!guildId,guildId,reply,notifyFinal,wakeLine,notice:notice??'🔄 AgentOS 업그레이드 후 멈췄던 작업을 이어서 진행합니다.'}).catch(()=>{if(!this.#closed)this.#report(what+'을 Discord에 표시하지 못했습니다.');});
 }
 /**
  * Shows the question a run of this channel's conversation ended on when no Discord path did: a run started from the web or by an
  * automation, a resume this channel did not follow, or one whose live view stopped before its end. A path that follows the run
  * here (live view, slash command, resume) posts it below its answer, so this waits for that path first and then posts only
  * what it did not. A click answers in this conversation like a message (#interact), the same session the web continues.
  */
 /** A question asked while its run goes on (ask_user, waiting in its call or with wait:false): posted at once, its answer goes into the run (once per question). */
 async #liveAsk(item:NativeAskedRun){
  const ref=item.externalRef!,channelId=categoryRef(ref)?this.#below.get(item.runId)?.channelId:ref,key=item.askId!;
  if(!channelId)return;
  if(channelId.includes('#')||this.#askPosted.has(key))return;
  const connection=this.#state==='ready'?this.#connection:undefined;
  if(!connection||this.#closed)return;
  const response=await this.#rest(connection,'/channels/'+channelId,undefined,connection.controller.signal,'GET').catch(()=>undefined);
  const info=response?.ok?ChannelInfo.safeParse(await response.json().catch(()=>undefined)):undefined;
  if(response&&!response.ok)await response.body?.cancel().catch(()=>undefined);
  const poster=this.#poster(connection);
  await this.#below.get(item.runId)?.reveal();
  await this.#lane(connection,channelId).run(()=>this.#postAsk(connection,poster,{channelId,guild:!!(info?.success&&info.data.guild_id),guildId:info?.success?info.data.guild_id:undefined,runId:item.runId,question:item.ask,fallback:item.question??item.ask.question,key,live:true,source:item.source}));
 }
 async #followAsk(item:NativeAskedRun){
  // A conversation this channel no longer talks to (`/new` archived it) is left out: a click would answer the channel's current one.
  const {runId}=item,channelId=item.externalRef!;
  if(channelId.includes('#')||categoryRef(channelId))return;
  if(await this.agent.delivery?.tracked(runId))return;
  for(let waited=0;!this.#closed&&(this.#followed.has(runId)||this.#handling.has(runId))&&waited<3_600_000;waited+=250)await delay(250,undefined,{ref:false});
  for(let waited=0;waited<120_000&&!this.#closed&&!this.#askPosted.has(runId)&&!(this.#state==='ready'&&this.#connection);waited+=1_000)await delay(1_000,undefined,{ref:false});
  const connection=this.#state==='ready'?this.#connection:undefined;
  if(!connection||this.#closed||this.#askPosted.has(runId))return;
  const response=await this.#rest(connection,'/channels/'+channelId,undefined,connection.controller.signal,'GET').catch(()=>undefined);
  const info=response?.ok?ChannelInfo.safeParse(await response.json().catch(()=>undefined)):undefined;
  if(response&&!response.ok)await response.body?.cancel().catch(()=>undefined);
  if(this.#askPosted.has(runId))return;
  const poster=this.#poster(connection);
  await this.#lane(connection,channelId).run(async()=>{
   if(this.#askPosted.has(runId))return;
   await poster.send(channelId,{content:'-# 💬 이 대화의 작업(웹·자동화·이어서 진행 등)이 질문으로 끝났습니다. 아래에서 고르면 같은 대화로 이어집니다.',allowed_mentions:{parse:[]},flags:suppressNotifications}).catch(()=>undefined);
   await this.#postAsk(connection,poster,{channelId,guild:!!(info?.success&&info.data.guild_id),guildId:info?.success?info.data.guild_id:undefined,runId,question:item.ask,fallback:item.question??item.ask.question});
  });
 }
 async #durableDiscord(connection:Connection,route:DeliveryRoute,head?:{messageId:string;guild:boolean;retry?:string|undefined;notify:boolean},signal=connection.controller.signal){
  const channelId=route.ref.split('#')[0]!;
  if(!/^\d{5,25}$/.test(channelId))return;
  const redact=(text:string)=>this.#mask(connection,text,route.ref.includes('#guest:'));
  const lane=this.#lane(connection,channelId),poster=this.#poster(connection);
  return this.agent.delivery?.attempt(route,signal,{
   plan:async result=>{
    const query=result.ask&&result.ask.audience!=='everyone'?'질문이 있습니다. 웹 대화에서 확인하세요.':result.question??result.ask?.question;
    const ask=result.state==='succeeded'&&!route.ref.includes('#guest:')?result.ask:null;
    const text=result.state==='succeeded'?[result.finalText?.trim(),ask?null:query].filter(Boolean).join('\n\n')||(ask?'':'에이전트가 답변을 남기지 않았습니다.'):`에이전트 실행 ${result.state==='cancelled'?'취소':result.state==='interrupted'?'중단':'실패'}${result.errorMessage?': '+result.errorMessage:'.'}`;
    const safe=redact(text),chunks:DeliveryChunk[]=[];
    // Keep the journal's plan small. If drawing or an upload fails, the same slot contains the full table as text.
    const parts=await channelDeadline(2_500,signal,()=>this.#tableAnswer(channelId,safe,redact)).catch(()=>null);
    let budget=2*1024*1024;
    const add=(text:string)=>{if(text.trim())chunks.push(...[...replyChunks(text)].map(text=>({text})));};
    for(const part of parts??[{type:'text' as const,text:safe}]){
     if(part.type==='text'){add(part.text);continue;}
     const table=part.table,images=part.images,total=images?.reduce((sum,item)=>sum+item.data.length,0)??Infinity;
     const fallbacks=images?.map((item,index)=>{
      const slice={...table,rows:table.rows.slice(item.from,index+1===images.length?undefined:item.to)};
      return [...replyChunks(formatTable(slice))];
     });
     if(!images?.length||total>budget||!fallbacks?.every(chunks=>chunks.length===1)){add(formatTable(table));continue;}
     budget-=total;
     for(const [index,item] of images.entries())chunks.push({text:index===images.length-1?clip(tableLinks(table).join('\n')||'-# 표',1900):'-# 표',image:{name:item.name,base64:item.data.toString('base64'),description:item.description,fallback:fallbacks[index]![0]!}});
    }
    if(ask)chunks.push({text:clip(redact(query??ask.question),1900),ask});
    return chunks.map((chunk,slot)=>({...chunk,...slot===0&&head?.messageId?{replyTo:head.messageId,guild:head.guild}:{},...slot===0&&head?.retry?{retry:head.retry}:{},...slot===0&&result.state!=='succeeded'&&!route.ref.includes('#guest:')?{resume:true}:{},silent:slot>0||!head?.notify}));
   },
   reserve:(chunk,slot,signal,revision)=>lane.run(async()=>{
    signal.throwIfAborted();
    const nonce=route.runId.replaceAll('-','').slice(0,15)+'-'+slot.toString(36)+'-'+revision.toString(36);
    // Text goes out as it is, so the notification shows the answer: sent again with the same nonce, Discord returns the first message.
    return poster.send(channelId,{content:chunk.ask||chunk.image?deliveryDraft:chunk.text,nonce,enforce_nonce:true,
     allowed_mentions:{parse:[],...chunk.replyTo&&chunk.guild?{replied_user:true}:{}},...chunk.replyTo?{message_reference:{message_id:chunk.replyTo,fail_if_not_exists:false}}:chunk.silent?{flags:suppressNotifications}:{}},signal);
   },'final'),
   publish:(id,chunk,signal)=>lane.run(async()=>{
    signal.throwIfAborted();
    const body={content:chunk.text,allowed_mentions:{parse:[]},...stoppedRow(chunk.retry?[retryButton(chunk.retry)]:undefined,chunk.resume===true)};
    if(chunk.ask){
     try{
      const ask=chunk.ask;
      await channelDeadline(6_000,signal,async task=>{
       const info=this.#facts.known(channelId);
       const who=await this.agent.requesterOf?.(route.runId).catch(()=>null);
       const requester=who?.requester?.kind==='discord'&&who.requester.userId?{id:who.requester.userId,name:who.sender?.slice(0,100)??null}:null;
       if(ask.audience&&ask.audience!=='everyone'&&!requester)throw new Error('Question requester unavailable');
       await this.forms.post({deliveryId:id,runId:route.runId,channelId,guild:chunk.guild??!!info?.guild_id,guildId:info?.guild_id??undefined,question:ask,requester,
        send:async body=>{task.throwIfAborted();await poster.edit(channelId,id,JSON.parse(redact(JSON.stringify(body))) as Record<string,unknown>,task);return id;}});
      });
      return;
     }catch(error){if(error instanceof DeliveryMessageMissing)throw error;signal.throwIfAborted();}
    }
    if(chunk.image){
     const file=new Blob([Buffer.from(chunk.image.base64,'base64')],{type:'image/png'});
     try{
      await channelDeadline(4_000,signal,task=>poster.edit(channelId,id,{...body,attachedFiles:[{name:chunk.image!.name,content:file,type:'image/png',description:chunk.image!.description}]},task));
      return;
     }catch(error){if(error instanceof DeliveryMessageMissing)throw error;signal.throwIfAborted();this.#imageFailed(channelId,error);}
    }
    await poster.edit(channelId,id,chunk.image?{...body,content:chunk.image.fallback,attachments:[]}:chunk.ask?{...body,components:[],embeds:[],attachments:[]}:body,signal);
   },'final'),
   remove:(id,task)=>lane.run(async()=>{
    const response=await this.#rest(connection,`/channels/${channelId}/messages/${id}`,undefined,task,'DELETE');
    await response.body?.cancel();
    if(!response.ok&&response.status!==404)throw new Error('Discord live message deletion failed');
   },'final'),
   close:async(liveId,answerId,guildId,signal)=>{
    const guild=guildId??this.#facts.known(channelId)?.guild_id??'@me';
    const content=`-# 작업 종료 · [답변 보기](https://discord.com/channels/${guild}/${channelId}/${answerId})`;
    await lane.run(async()=>{signal.throwIfAborted();await poster.edit(channelId,liveId,{content,allowed_mentions:{parse:[]}},signal);},'final');
   },
  });
 }

 #refollowReady(connection:Connection){
  if(this.#closed||this.#state!=='ready'||this.#connection!==connection||connection.controller.signal.aborted)return;
  for(const [runId,options] of this.#refollow){
   if(this.#followed.has(runId))continue;
   this.#refollow.delete(runId);
   const reply=async(content:string)=>{await this.#lane(connection,options.channelId).run(signal=>this.#poster(connection).send(options.channelId,{content,allowed_mentions:{parse:[]},flags:suppressNotifications},signal),'final');};
   void this.#live(connection,{...options,runId,reply}).catch(()=>{if(!connection.controller.signal.aborted)this.#report('Discord에서 이어서 진행하는 작업을 표시하지 못했습니다.');});
  }
 }

 async #live(connection:Connection,{channelId,messageId,runId,guild,guildId,reply,notice='',retryable,notifyFinal=false,previous=[],wakeLine}:{previous?:string[];wakeLine?:string|null|undefined;channelId:string;messageId:string;runId:string;guild:boolean;guildId?:string|undefined;reply:(value:string,interim?:boolean,ping?:boolean)=>Promise<void>;notice?:string;notifyFinal?:boolean;/** An owner message started it: a failure gets the retry button. */retryable?:{userId?:string|undefined}|undefined}){
  const {signal}=connection.controller;
  this.#followed.add(runId);
  this.#latest.set(runId,messageId);
  this.#childThreads.hold(runId);
  const deferred=new DeferredWake(wakeLine,text=>reply(text,true));
  let delivered=false,viewId=()=>null as string|null;
  /** Set once the run ended normally: what is followed after this view. */
  let followChildren:(()=>void)|undefined;
  try{
  // Where the conversation sits (discord-forum.ts): a forum post shows its state in its title and tags, and children of a forum post
  // or of a text channel's thread get sibling posts or threads, since Discord has no thread inside a thread.
  const place:Promise<Place>=guild?placeOf(this.#facts,channelId).catch(():Place=>({kind:'channel'})):Promise.resolve({kind:'channel'});
  // A project's channel (discord-projects.ts): its children get posts in the project's task forum instead of threads of the channel.
  const projectPlace=guild?this.#projectPlace(channelId).catch(()=>null):Promise.resolve(null);
  const childPlace:Promise<Place>=Promise.all([place,projectPlace]).then(([where,project])=>project&&!project.link.categoryId&&!project.post&&project.link.forumId?{kind:'forum',board:project.link.forumId,post:channelId}:where);
  if(deferred.visible)void place.then(async where=>{
   // The title a model writes from the first message usually follows within seconds: waited for briefly, so the post starts with a real name instead of spending a rename on the owner's.
   const wait=this.options.threadTitleWaitMs??4_000;
   if(where.kind!=='channel'&&!this.#postTitles.has(channelId)&&wait>0){
    const arrived=new AbortController();this.#titleWaiters.set(channelId,()=>arrived.abort());
    await delay(wait,undefined,{signal:AbortSignal.any([signal,arrived.signal]),ref:false}).catch(()=>undefined);
    this.#titleWaiters.delete(channelId);
   }
   this.#postState(connection,channelId,where,'running');
  });
  // The typing indicator runs as long as the run works, whichever path started it (message, resume, steer); one loop per run.
  if(deferred.visible)this.#typing(connection,runId,channelId);
  const stopMainTyping=()=>this.#typers.get(runId)?.abort();
  const syncReaction=()=>{
   if(main.state==='running')this.#runReaction(connection,runId,reactionIcons.working);
   else if(main.state==='queued'&&main.position>0)this.#runReaction(connection,runId,reactionIcons.queued);
  };
  const redact=(value:string)=>this.#mask(connection,value,this.#guestRuns.has(runId));
  const report=(message:string)=>{if(!signal.aborted)this.#report(redact(message));};
  const poster=this.#poster(connection);
  const lane=(id:string)=>this.#lane(connection,id);
  type Child=ChildLink&{message?:LiveMessage;ready:Promise<void>;channelId:string;
   /** The thread's name as Discord has it, and when it was renamed (Discord allows about two renames per ten minutes per thread). */
   named:string|null;renames:number[];
   /** The rename under way, so the renames of one thread never overlap, and a title rename put off until a rename slot is free. */
   renaming:Promise<void>;deferred?:NodeJS.Timeout|undefined;
   /** Whether a title the model wrote has arrived; `titled` ends the short wait for it before the thread is created. */
   modelTitled:boolean;titled?:(()=>void)|undefined;
   /** Whether the title written from the child's answer has arrived; `wake` ends the wait for it. */
   finalTitle:boolean;wake?:()=>void;
   /** The final rename (to the child's end state), started when the child finishes. */
   finalizing?:Promise<void>;renameReported:boolean;
   /** Its intermediate replies (posted in its thread), the posting under way, and the text of the last one posted. */
   interims:InterimReplies;interimWork:Promise<void>;interimText:string|null;
   /** Stops the typing indicator in its thread (while it works). */
   stopTyping?:(()=>void)|undefined;
   /** Its record (discord-child-threads.ts); `delivered`: its end was shown before this view (the run is followed again). */
   record?:string|undefined;delivered?:boolean;released?:boolean;
   /** Settles when its run ends (`ended`). */
   done:Promise<void>;ended:()=>void;
   /** Its own post of the forum (or sibling thread of the text channel) the conversation sits in (discord-forum.ts), with the tags put on it. */
   board?:(Place&{kind:'forum'|'thread'})|undefined;appliedTags?:string[]|undefined;
   /** Its model (from its start) and worktree (`run.worktree`), and the worktree state already shown in its post. */
   model?:string|undefined;worktree?:WorktreeNote|undefined;worktreeShown?:string|undefined};
  const main=new RunFold(runId,'main'),children=new Map<string,Child>(),spawns:{toolCallId:string;role:string;task:string}[]=[];
  let mainSessionId:string|undefined;
  /** Titles that arrived before their child's first step. */
  const early=new Map<string,string>();
  main.notice=notice;
  const statusSource=new RunStatusSource(this.agent);
  statusSource.warm(channelId);
  const posted=(id:string)=>{void this.agent.delivery?.view(runId,channelId,id,guildId).catch(()=>this.#report('Discord 진행 메시지 상태를 기록하지 못했습니다.'));};
  let mainMessage=new LiveMessage(poster,lane(channelId),channelId,{redact,report,posted}),lastMoveAt=Date.now();
  viewId=()=>mainMessage.id;
  const links=()=>[...children.values()];
  /** Set once the run's final status is shown: it shows that status again, e.g. when a child's title changed afterwards. */
  let ended:(()=>void)|null=null;
  // wait_agent names the children it waits for by their titles; `drawn` is when a view was last redrawn (see the ticker below).
  const childTitle=(id:string)=>children.get(id)?.title,drawn=new Map<RunFold,number>();
  const refresh=()=>{if(deferred.visible&&!main.terminal){if(main.state==='queued'&&mainSessionId&&this.agent.mainWaiting)main.waitReason=this.agent.mainWaiting(mainSessionId).waitReason??null;drawn.set(main,Date.now());statusSource.warm(channelId);mainMessage.set(renderLive(main,links(),{childTitle,context:statusSource.context()}));}};
  const refreshChild=(child:Child)=>{if(!child.fold.terminal){drawn.set(child.fold,Date.now());child.message?.set(renderLive(child.fold,[],{childTitle,context:statusSource.context()}));}};
  const titleWait=this.options.titleWaitMs??45_000,threadTitleWait=this.options.threadTitleWaitMs??4_000;
  const renameWindow=this.options.renameWindowMs??600_000,renameLimit=2;
  let threadsRefused=false;
  /**
   * How long until a thread may be renamed with `reserve` renames of the window left over afterwards (0: now). Renames are counted
   * per thread over a sliding window of `renameWindow`, as Discord limits them; a title rename keeps one slot for the final state.
   */
  const slotIn=(child:Child,reserve:number)=>{
   const now=Date.now();
   child.renames=child.renames.filter(at=>now-at<renameWindow).sort((a,b)=>a-b);
   const expire=child.renames.length-(renameLimit-reserve)+1;
   return expire<=0?0:Math.max(1,child.renames[expire-1]!+renameWindow-now);
  };
  /** Renames a child's thread. 'ok', 'failed' (reported once per thread), or how long Discord asks to wait when it rate-limits the rename. */
  /** The tags a child's forum post carries for its state, its other tags kept; null outside a forum or without AgentOS tags. */
  const childTags=async(child:Child)=>child.board?.kind==='forum'&&child.threadId?this.#boardTags(connection,child.board.board,['child',...child.worktree?['worktree' as const]:[],statusTag(child.fold.state)],child.appliedTags??this.#facts.known(child.threadId)?.applied_tags??[]).catch(()=>null):null;
  const rename=async(child:Child,name:string):Promise<'ok'|'failed'|number>=>{
   try{
    const tags=await childTags(child);
    const response=await this.#rest(connection,`/channels/${child.threadId}`,{name,...tags&&!sameTags(tags,child.appliedTags)?{applied_tags:tags}:{}},signal,'PATCH','return');
    if(response.status===429){const limit=RateLimit.safeParse(await response.json().catch(()=>null));return limit.success?Math.max(1,Math.ceil(limit.data.retry_after*1000)):60_000;}
    await response.body?.cancel();
    if(!response.ok)throw new Error('HTTP '+response.status);
    child.named=name;child.renames.push(Date.now());
    if(child.record)this.#childRecords.update(child.record,{named:name});
    if(tags)child.appliedTags=tags;
    return 'ok';
   }catch(error){
    if(!signal.aborted&&!child.renameReported){child.renameReported=true;report('Discord 쓰레드 이름을 바꾸지 못했습니다'+(error instanceof Error?'('+error.message+')':'')+'. 하위 에이전트 작업에는 영향이 없습니다.');}
    return 'failed';
   }
  };
  /** Renames a running child's thread for its newest title within the rename budget; without a free slot the rename waits for one (a timer, never dropped). */
  const renameRunning=(child:Child)=>{
   clearTimeout(child.deferred);child.deferred=undefined;
   child.renaming=child.renaming.then(async()=>{
    await child.ready;
    if(!child.threadId||child.fold.terminal||child.finalizing||signal.aborted)return;
    const name=threadName('running',child.title??'');
    if(name===child.named)return;
    const free=slotIn(child,1);
    const wait=free>0?free:await rename(child,name);
    if(typeof wait==='number'&&!child.finalizing&&!signal.aborted){child.deferred=setTimeout(()=>renameRunning(child),wait);child.deferred.unref?.();}
   });
  };
  /**
   * A new title for a child (its sub-session's). The live message shows it at once; while the child runs, its thread is renamed for
   * it too, within Discord's rename budget (see slotIn). The title written from its answer (`final`) ends the wait in `finalize`.
   */
  const retitled=(child:Child,title:string,final:boolean)=>{
   const changed=title!==child.title;
   child.title=title;child.modelTitled=true;child.titled?.();
   if(changed&&child.record)this.#childRecords.update(child.record,{title:clip(title,200)});
   if(changed&&child.board&&child.threadId)void this.#boards.update(child.threadId,{title:clip(title,200)});
   if(changed){refresh();ended?.();}
   if(final){child.finalTitle=true;child.wake?.();return;}
   if(!changed||child.fold.terminal||child.finalizing)return;
   renameRunning(child);
  };
  /**
   * Renames a finished child's thread to its end state ("✅ 완료 · <title>"), after the title written from its answer arrived or
   * `titleWait` passed. It takes the rename slot kept for it, or waits for the next free one; when Discord still rate-limits it,
   * it is tried once more after the wait Discord asks for, however long, without holding anything up.
   */
  const finalize=(child:Child)=>{
   if(child.finalizing)return;
   clearTimeout(child.deferred);child.deferred=undefined;
   child.finalizing=(async()=>{
    if(!child.finalTitle){
     const stop=new AbortController();child.wake=()=>stop.abort();
     await delay(titleWait,undefined,{signal:AbortSignal.any([signal,stop.signal]),ref:false}).catch(()=>undefined);
    }
    await child.ready;await child.renaming;
    if(!child.threadId||signal.aborted)return;
    if(threadName(child.fold.state,child.title??'')===child.named)return;
    const free=slotIn(child,0);
    if(free>0)await delay(free,undefined,{signal,ref:false}).catch(()=>undefined);
    if(signal.aborted)return;
    const wait=await rename(child,threadName(child.fold.state,child.title??''));
    if(typeof wait!=='number'||wait>2_147_483_647)return;
    void delay(wait,undefined,{signal,ref:false}).then(async()=>{
     const again=await rename(child,threadName(child.fold.state,child.title??''));
     if(typeof again==='number'&&!child.renameReported&&!signal.aborted){child.renameReported=true;report('Discord 요청 제한 때문에 쓰레드 이름을 최종 상태로 바꾸지 못했습니다.');}
    }).catch(()=>undefined);
   })().catch(()=>undefined);
  };
  /** A live view of a child, its message recorded so its end can be shown in it later. */
  const childMessage=(child:Child)=>new LiveMessage(poster,lane(child.channelId),child.channelId,{redact,report,posted:id=>{if(child.record)this.#childRecords.update(child.record,{message:id});}});
  /** This view is done with a child (after its final rename): the reconciler takes it from here. */
  const letGo=(child:Child)=>{
   if(child.released)return;
   child.released=true;
   void Promise.resolve(child.finalizing).then(()=>child.message?.flush()).catch(()=>undefined).finally(()=>this.#childThreads.release(child.fold.runId));
  };
  /** The parent run's answer is out: children still working are detached from it. */
  let over=false;
  const openChild=(event:NativeEvent):Child=>{
   const at=[(spawn:{role:string})=>spawn.role===event.role,(spawn:{role:string})=>!spawn.role,()=>true].map(test=>spawns.findIndex(test)).find(index=>index>=0)??-1,task=at>=0?spawns.splice(at,1)[0]!.task:'';
   const title=early.get(event.runId)??(task.trim()?taskTitle(task):undefined);
   let ended!:()=>void;
   const done=new Promise<void>(resolve=>{ended=resolve;});
   // While this view draws it, the reconciler leaves it alone.
   this.#childThreads.hold(event.runId);
   const child:Child={done,ended,fold:new RunFold(event.runId,event.role),index:children.size+1,threadId:null,channelId,ready:Promise.resolve(),...title?{title}:{},named:null,renames:[],renaming:Promise.resolve(),modelTitled:early.has(event.runId),finalTitle:false,renameReported:false,interims:new InterimReplies(),interimWork:Promise.resolve(),interimText:null};
   children.set(event.runId,child);
   child.ready=(async()=>{
    const where=await childPlace;
    const board=where.kind==='forum'||where.kind==='thread'?where:undefined;
    /** The first message of the child's view is already posted (a forum post is created with it), or the post is the child's from before. */
    let introduced=false,resumed=false;
    // A child that continues its sub-session (resumed from its post or with resume_agent) keeps the post or thread it had.
    const known=guild&&board?this.#boards.bySession(event.sessionId):undefined;
    await this.#childRecords.load();
    const recorded=known?this.#childRecords.get(known.post):this.#childRecords.bySession(event.sessionId,channelId);
    if(!known&&!board&&recorded?.thread){
     child.threadId=child.channelId=recorded.channel;child.named=recorded.named;resumed=true;
     if(!child.title&&recorded.title){child.title=recorded.title;refresh();}
     this.#threads.add(recorded.channel);
    }else if(known){
     child.threadId=child.channelId=known.post;child.board=board;resumed=true;
     // Its title from before, until its sub-session's title arrives.
     if(!child.title&&known.title){child.title=known.title;refresh();}
     void this.#boards.update(known.post,{childRunId:event.runId,parentRunId:runId,parentChannel:channelId});
    }else if(guild&&!threadsRefused){
     // The title the model writes as a child starts usually follows within a few seconds: waited for briefly, so the thread
     // starts with a real name instead of spending a rename on it.
     if(!child.modelTitled&&threadTitleWait>0){
      const arrived=new AbortController();child.titled=()=>arrived.abort();
      await delay(threadTitleWait,undefined,{signal:AbortSignal.any([signal,arrived.signal]),ref:false}).catch(()=>undefined);
      child.titled=undefined;
     }
     try{
      const name=threadName('running',child.title??'');
      let response:Response,intro='';
      if(board?.kind==='forum'){
       // A post of the same forum, created with its first message (Discord requires one): the task, the parent post, role, model, worktree.
       intro=redact(childIntro({index:child.index,role:event.role,task,parentChannel:channelId,model:child.model,worktree:child.worktree}));
       const tags=await this.#boardTags(connection,board.board,['child',...child.worktree?['worktree' as const]:[],'running']).catch(()=>null);
       if(tags)child.appliedTags=tags;
       response=await this.#rest(connection,`/channels/${board.board}/threads`,{name,auto_archive_duration:1440,message:{content:intro,allowed_mentions:{parse:[]},flags:suppressNotifications},...tags?{applied_tags:tags}:{}});
      }else response=await this.#rest(connection,`/channels/${board?board.board:channelId}/threads`,{name,type:11,auto_archive_duration:1440});
      if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
      const created:unknown=await response.json();
      const thread=Created.parse(created).id;
      this.#facts.put(created);
      this.#threads.add(thread);
      if(this.#threads.size>500)this.#threads.delete(this.#threads.values().next().value!);
      child.threadId=child.channelId=thread;child.named=name;
      if(board){
       child.board=board;introduced=board.kind==='forum';
       if(introduced&&child.worktree)child.worktreeShown=worktreeKey(child.worktree);
       const projectId=(await projectPlace)?.link.projectId;
       await this.#boards.put({post:thread,...projectId?{projectId}:{},kind:board.kind,board:board.board,guildId:guildId??null,parentChannel:channelId,parentRunId:runId,childSessionId:event.sessionId,childRunId:event.runId,title:clip(child.title??'',200),at:Date.now(),...child.worktree?{worktree:true}:{}});
      }
      if(!child.fold.terminal)child.stopTyping=this.#typing(connection,'child:'+event.runId,thread);
      refresh();
      // Discord put a "started a thread" message under the live status: it moves below it (a sibling's notice goes elsewhere).
      if(!board)scheduleMove();
     }catch{
      if(signal.aborted)return;
      threadsRefused=true;
      report(board?.kind==='forum'
       ?'Discord 포럼에 하위 에이전트 게시물을 만들지 못해 진행을 이 게시물에 바로 표시합니다. 봇에 그 포럼의 "메시지 보내기"와 "스레드에서 메시지 보내기" 권한이 있는지, 포럼이 태그를 필수로 요구하지 않는지 확인하세요.'
       :'Discord 쓰레드를 만들지 못해 하위 에이전트 진행을 채널에 바로 표시합니다. 봇에 "공개 스레드 만들기"와 "스레드에서 메시지 보내기" 권한이 있는지 확인하세요.');
     }
    }
    // The same run followed again (a reconnect, a replay): no second introduction, and its message goes on.
    const again=!!recorded&&recorded.runId===event.runId&&recorded.channel===child.channelId&&recorded.message!==null;
    const earlier=recorded&&recorded.channel===child.channelId?recorded:undefined;
    child.delivered=again&&recorded!.shown===event.runId;
    child.named??=earlier?.named??null;
    const entry={channel:child.channelId,thread:!!child.threadId,parentChannel:channelId,guildId:guildId??null,sessionId:event.sessionId,runId:event.runId,title:clip(child.title??earlier?.title??'',200),forum:child.board?.kind==='forum'?child.board.board:null,worktree:!!child.worktree||!!earlier?.worktree,
     message:again?earlier!.message:null,after:again?earlier!.after:earlier?.message??earlier?.after??null,named:child.named,assumed:null,shown:child.delivered?event.runId:null,endedAt:child.delivered?earlier!.endedAt:null,archived:child.delivered&&earlier!.archived};
    child.record=childThreadKey(entry);
    this.#childRecords.put(entry);
    if(resumed&&!child.delivered){
     if(earlier?.archived){const response=await this.#rest(connection,`/channels/${child.channelId}`,{archived:false},signal,'PATCH','return').catch(()=>null);await response?.body?.cancel();}
     if(!child.fold.terminal)child.stopTyping=this.#typing(connection,'child:'+event.runId,child.channelId);
     refresh();
     renameRunning(child);
    }
    if(child.delivered){refresh();return;}
    const childLane=lane(child.channelId);
    const quoted=task?'\n'+clip(task.trim(),300).split('\n').map(line=>'> '+line).join('\n'):'';
    const start=resumed?'↩️ **'+roleNames[event.role]+'** 이어서 실행'+quoted
     :child.board&&child.threadId?childIntro({index:child.index,role:event.role,task,parentChannel:channelId,model:child.model,worktree:child.worktree})
     :activityIcons.child+' **'+roleNames[event.role]+'** #'+child.index+' 시작'+quoted;
    if(child.board&&!introduced&&child.worktree)child.worktreeShown=worktreeKey(child.worktree);
    if(!introduced&&!again)await childLane.run(()=>poster.send(child.channelId,{content:redact(start),allowed_mentions:{parse:[]},flags:suppressNotifications})).catch(()=>report('Discord에 하위 에이전트 시작을 알리지 못했습니다.'));
    child.message=childMessage(child);
    if(entry.message)child.message.id=entry.message;
    refreshChild(child);
   })().catch(()=>{report('Discord에 하위 에이전트 진행을 준비하지 못했습니다.');});
   return child;
  };
  /** A child's worktree in its post (forum posts and sibling threads): where it works, then what it changed, each shown once. */
  const postWorktree=(child:Child)=>{
   child.interimWork=child.interimWork.then(async()=>{
    await child.ready;
    const info=child.worktree;
    if(!info||!child.board||!child.threadId||child.delivered||signal.aborted||child.worktreeShown===worktreeKey(info))return;
    child.worktreeShown=worktreeKey(info);
    void this.#boards.update(child.threadId,{worktree:true});
    await lane(child.channelId).run(()=>poster.send(child.channelId,{content:redact(worktreeLine(info)),allowed_mentions:{parse:[]},flags:suppressNotifications}));
   }).catch(()=>{report('Discord에 하위 에이전트의 워크트리 정보를 올리지 못했습니다.');});
  };
  /** A spawn's task; a long spawn input is recorded cut short as JSON text (`truncated`), and the task is read from that. */
  const spawnTask=(args:Record<string,unknown>)=>{
   if(typeof args.task==='string')return args.task;
   let cut=typeof args.truncated==='string'?/"task"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(args.truncated)?.[1]:undefined;
   if(!cut)return '';
   if((/\\+$/.exec(cut)?.[0].length??0)%2)cut=cut.slice(0,-1);
   try{return JSON.parse('"'+cut.replace(/\\u[0-9a-fA-F]{0,3}$/,'')+'"') as string;}catch{return '';}
  };
  /** Deletes a message the bot posted (a live view that moved below a reply); false when Discord refused. */
  const removeMessage=async(channel:string,id:string)=>{
   try{
    const response=await lane(channel).run(()=>this.#rest(connection,`/channels/${channel}/messages/${id}`,undefined,signal,'DELETE'));
    await response.body?.cancel();
    return response.ok;
   }catch{return false;}
  };
  /** Posts Markdown as new messages in `channel` (tables rendered, code blocks kept whole), silently; returns the first id. */
  const sendChunks=async(channel:string,text:string)=>{
   let first:string|null=null;
   for(const content of replyChunks(redact(text))){
    const id=await lane(channel).run(()=>poster.send(channel,{content,allowed_mentions:{parse:[]},flags:suppressNotifications}));
    first??=id;
   }
   return first;
  };
  /**
   * Moves the live status of the run below everything posted so far: a new silent live message takes
   * over. The old one is deleted when it only sat above a reply posted right under it (`remove`), and otherwise (or when Discord refuses
   * the deletion) cut down to one line pointing at the new one.
   */
  const moveMain=(old:'point'|'remove')=>{
   if(main.terminal)return Promise.resolve();
   lastMoveAt=Date.now();
   const before=mainMessage;
   // What the steered message does now, from the tools running as it arrived (waits stop, a long command moves to the background).
   const pointer=old==='point'?'-# '+steeredLine([...main.toolKinds.values()])+' · 진행 상황은 아래에서 이어집니다':'-# ↪ 진행 상황은 아래에서 이어집니다';
   mainMessage=new LiveMessage(poster,lane(channelId),channelId,{redact,report,posted});
   refresh();
   return (async()=>{
    await mainMessage.flush();
    if(before.id===null||before.failed)return;
    // The run may have ended meanwhile: the old message is still cut down, or it would show work in progress for ever.
    if(old==='remove'&&!movesStopped&&await removeMessage(channelId,before.id)){void this.agent.delivery?.removedView(runId,channelId,before.id).catch(()=>{});return;}
    const link=mainMessage.id?' · [이동](https://discord.com/channels/'+(guildId??'@me')+'/'+channelId+'/'+mainMessage.id+')':'';
    before.set(pointer+link);
    await before.flush();
   })().catch(()=>undefined);
  };
  /**
   * Keeps the live status at the bottom of the channel: other messages (a thread's "started a thread" notice, somebody's message)
   * push it up, and then it moves below them. Moves are debounced: at most one per `moveGapMs`, and many events make one move.
   */
  const moveGap=this.options.moveGapMs??20_000;
  let moveTimer:NodeJS.Timeout|undefined,dirtyAt=0,movesStopped=false;
  const scheduleMove=()=>{
   if(movesStopped||main.terminal||signal.aborted)return;
   dirtyAt=Date.now();
   if(moveTimer)return;
   moveTimer=setTimeout(()=>{
    moveTimer=undefined;
    // Moved for another reason since (a steered message, an intermediate reply): it is at the bottom already.
    if(movesStopped||main.terminal||signal.aborted||lastMoveAt>=dirtyAt||mainMessage.id===null)return;
    void moveMain('remove');
   },Math.max(0,lastMoveAt+moveGap-Date.now()));
   moveTimer.unref?.();
  };
  const reveal=async()=>{await deferred.reveal();refresh();};
  this.#below.set(runId,{channelId,notify:scheduleMove,reveal});
  // Intermediate replies (discord-live.ts InterimReplies): what the agent answers mid-run, to a steered message or at length, is posted
  // at once as its own reply, like the web shows it; the live status moves below it. The final answer never repeats the last one.
  const interims=new InterimReplies(key=>typeof key==='string'?/^discord:(\d{5,25})$/.exec(key)?.[1]??null:null);
  let interimWork:Promise<void>=Promise.resolve(),lastInterim=null as {text:string;id:string}|null;
  const postInterim=(interim:InterimReply)=>{
   interimWork=interimWork.then(async()=>{
    // Written before tools: unless the owner switched channel messages off (agent.interimMessages), or it answers a steered message.
    if(interim.interim&&!interim.steers.length&&!(await readInterimSettings(this.store)).channels)return;
    await deferred.reveal();
    const id=await sendChunks(channelId,interim.text);
    if(id!==null)lastInterim={text:(interim.last??interim.text).trim(),id};
    for(const steer of interim.steers)if(steer)this.#answerSteer(connection,runId,channelId,steer);
    await moveMain('remove');
   }).catch(()=>{report('Discord에 중간 답변을 올리지 못했습니다.');});
  };
  const batcher=new InterimBatcher(postInterim);
  /** A child's intermediate reply goes in its thread (never the main channel); in a DM it stays in the child's live view. */
  const postChildInterim=(child:Child,interim:InterimReply)=>{
   child.interimWork=child.interimWork.then(async()=>{
    await child.ready;
    if(!child.threadId||child.delivered||signal.aborted)return;
    await sendChunks(child.channelId,interim.text);
    child.interimText=interim.text.trim();
    const old=child.message;
    if(!old)return;
    // Its live view continues below the reply (a finished child's result is posted there by `finish`).
    child.message=childMessage(child);
    refreshChild(child);
    await child.message.flush();
    if(old.id===null||old.failed||await removeMessage(child.channelId,old.id))return;
    old.set('-# ↪ 진행 상황은 아래에서 이어집니다');
    await old.flush();
   }).catch(()=>{report('Discord 쓰레드에 하위 에이전트의 중간 답변을 올리지 못했습니다.');});
  };
  // After the main status is finalized, only follow child events: late main events must not redraw it as running.
  let mainClosed=false;
  const listener=(event:NativeEvent)=>{
   if(event.runId===runId){
    // Titles may arrive after completion even though the finished progress view must not be redrawn.
    if(event.type==='session.titled'&&typeof event.payload.title==='string')this.#titlePost(channelId,event.payload.title);
    if(mainClosed)return;
    mainSessionId=event.sessionId;
    main.apply(event);
    if(!deferred.visible&&(((event.type==='message.delta'||event.type==='message.final')&&typeof event.payload.text==='string'&&event.payload.text.trim())||(event.type==='run.question'&&event.payload.state==='asked')))void reveal();
    syncReaction();
    const interim=interims.feed(event);
    if(interim)batcher.add(interim);
    const {name,toolCallId,input,isError}=event.payload;
    if(name==='spawn_agent'&&typeof toolCallId==='string'){
     if(event.type==='tool.start'&&typeof input==='object'&&input!==null){
      const args=input as Record<string,unknown>;
      spawns.push({toolCallId,role:String(args.role??''),task:spawnTask(args)});
     }else if(event.type==='tool.result'&&isError===true){const at=spawns.findIndex(spawn=>spawn.toolCallId===toolCallId);if(at>=0)spawns.splice(at,1);}
    }
    if(main.terminal)stopMainTyping();
    refresh();
    return;
   }
   if(event.parentRunId!==runId)return;
   // A child's sub-session got a title: never a reason to open a child view of its own.
   if(event.type==='session.titled'){
    const title=typeof event.payload.title==='string'?clipTitle(event.payload.title,60):'';
    const known=children.get(event.runId);
    if(title&&known)retitled(known,title,event.payload.final===true);
    else if(title)early.set(event.runId,title);
    return;
   }
   const child=children.get(event.runId)??openChild(event);
   if(event.type==='run.started'&&typeof event.payload.model==='string')child.model=event.payload.model;
   if(event.type==='run.worktree'){const note=WorktreeNote.safeParse(event.payload);if(note.success){child.worktree=note.data;postWorktree(child);}}
   child.fold.apply(event);
   if(child.fold.terminal)child.stopTyping?.();
   const interim=child.interims.feed(event);
   // A child's short narration before its tools stays in its live view (as before); its substantial replies get their own message.
   if(interim&&(!interim.interim||interim.steers.length||isInterimReply(interim.text)))postChildInterim(child,interim);
   refreshChild(child);
   if(event.type==='run.started'||event.type==='run.finished')refresh();
   if(event.type==='run.finished'){
    finalize(child);child.ended();
    // A detached child that ended: the reconciler puts its result in its thread, and the parent's status drops its line.
    if(over){letGo(child);ended?.();}
   }
  };
  /**
   * An owner message steered into this run while it works: the live status moves under it, so the progress is shown below the
   * newest instruction instead of far up at the first one. The old status message is cut down to one line pointing at the new one.
   */
  this.#relive.set(runId,()=>{void moveMain('point');});
  refresh();
  let unwatch:(()=>void)|undefined;
  const stopWatching=(stop?:()=>void)=>{try{stop?.();}catch{report('Discord에서 에이전트 진행 구독을 끝내지 못했습니다.');}};
  const watching=Promise.resolve().then(()=>this.agent.watch!(runId,event=>{
   if(!signal.aborted)try{listener(event);}catch{report('Discord 진행 이벤트를 표시하지 못했습니다.');}
  }));
  try{unwatch=await channelDeadline(this.options.finishGraceMs??4_000,signal,()=>watching);}
  catch{void watching.then(stopWatching,()=>{});report('Discord에서 에이전트 진행을 구독하지 못했습니다.');}
  // The elapsed time of running steps moves on without events: a view that no event redrew for `liveTickMs` is redrawn, so a quiet
  // view is edited at most that often and a busy one no more often than before.
  const tick=this.options.liveTickMs??10_000;
  const ticker=setInterval(()=>{
   const now=Date.now();
   try{if(now-(drawn.get(main)??0)>=tick-50)refresh();}catch{report('Discord 진행 상황을 갱신하지 못했습니다.');}
   for(const child of children.values())try{if(now-(drawn.get(child.fold)??0)>=tick-50)refreshChild(child);}catch{report('Discord 하위 에이전트 진행 상황을 갱신하지 못했습니다.');}
  },tick);
  ticker.unref?.();
  let result:NativeCompletion,followed=false;
  try{
   result=await this.agent.completion(runId,signal);
   movesStopped=true;clearTimeout(moveTimer);stopMainTyping();
   for(const child of links())child.stopTyping?.();
   // Give already queued progress only a short grace period; a failed child cannot suppress the main answer.
   await channelDeadline(this.options.finishGraceMs??4_000,signal,async grace=>{
    for(let attempt=0;attempt<30&&links().some(child=>!child.fold.terminal);attempt++)await delay(100,undefined,{signal:grace});
    await Promise.allSettled(links().map(child=>child.ready));
    grace.throwIfAborted();
    batcher.flush();
    await Promise.allSettled([interimWork,...links().map(child=>child.interimWork)]);
   }).catch(()=>undefined);
   followed=true;
  }finally{
   batcher.flush();
   clearInterval(ticker);
   movesStopped=true;clearTimeout(moveTimer);stopMainTyping();
   for(const child of links())child.stopTyping?.();
   if(!followed){stopWatching(unwatch);for(const child of links())letGo(child);}
  }
  mainClosed=true;
  if(!main.terminal||main.state!==result.state){main.state=result.state;main.tools.clear();main.pending='';}
  // A move triggered just before completion may still be creating the current view. Finish it before posting the answer or testing its id.
  await mainMessage.flush();
  /**
   * Followed on after it ended normally: children still working are shown until they end, and a child's title written from its
   * answer arrives after the run, so its thread is renamed with it. A restart meanwhile is the reconciler's to finish.
   */
  followChildren=()=>{
   over=true;
   for(const child of links())if(child.fold.terminal)letGo(child);
   const working=links().filter(child=>!child.fold.terminal);
   const cap=this.options.childThreads?.detachedFollowMs??21_600_000;
   void (async()=>{
    if(working.length)await Promise.race([Promise.all(working.map(child=>child.done)),delay(cap,undefined,{signal,ref:false})]);
    await Promise.race([Promise.all(links().map(child=>child.finalizing)),delay(titleWait+20_000,undefined,{signal,ref:false})]);
   })().catch(()=>undefined).finally(()=>{if(unwatch)stopWatching(unwatch);for(const child of links())letGo(child);});
  };
  if(isQuietCompletion(result)){
   if(deferred.visible)await mainMessage.flush();
   if(mainMessage.id)await this.agent.delivery?.view(runId,channelId,mainMessage.id,guildId).catch(()=>{});
   const receipt=await this.#durableDiscord(connection,{platform:'discord',runId,ref:channelId});
   if(!receipt?.tracked)for(const id of [...previous,...mainMessage.id?[mainMessage.id]:[]])await removeMessage(channelId,id);
   delivered=true;
   return;
  }
  await deferred.reveal();
  const failure=(state:string,error:string|null)=>{
   const prefix=`에이전트 실행 ${state==='cancelled'?'취소':state==='interrupted'?'중단':'실패'}`;
   // 900: room for the line naming the failed connection and where to fix it (connection-failure-hint.ts).
   return (error?`${prefix}: ${redact(error)}`:`${prefix}.`).slice(0,900);
  };
  const finish=async(message:LiveMessage,head:string,text:string,channel:string)=>{
   const parts=await this.#tableAnswer(channel,redact(text),redact);
   if(parts){
    message.set(head||'-# ↓');
    await message.flush();
    if(message.failed)return false;
    await sendAnswer(parts,answerChunks,this.#answerSender(connection,channel,message.lane,{allowed_mentions:{parse:[]},flags:suppressNotifications}),error=>this.#imageFailed(channel,error));
    return true;
   }
   const chunks=[...replyChunks(redact(text))],first=chunks[0]??'',joined=head?head+'\n\n'+first:first;
   let rest=chunks;
   if(joined.length<=1990){message.set(joined);rest=chunks.slice(1);}else message.set(head);
   await message.flush();
   if(message.failed)return false;
   for(const content of rest)await message.lane.run(()=>poster.send(channel,{content,allowed_mentions:{parse:[]},flags:suppressNotifications}));
   return true;
  };
  const asked=result.state==='succeeded'?result.ask??null:null;
  const target=messageId&&(this.#latest.get(runId)??messageId);
  // An interim post cannot become a reply by editing it. Only silent runs without a reply target can reuse that post.
  const finalText=result.finalText?.trim()??'',repeated=!target&&!notifyFinal&&result.state==='succeeded'&&!!finalText&&finalText===lastInterim?.text;
  const said=repeated?'':finalText;
  const answer=result.state==='succeeded'?(asked?said:[said,result.question].filter(Boolean).join('\n\n')||(repeated?'':'에이전트가 답변을 남기지 않았습니다.')):failure(result.state,result.errorMessage);
  try{
   // The answer is always a NEW message replying to the newest owner message of this run (the last steered one, else the instruction),
   // so it sits at the bottom of the channel. The live message is then cut down to a one-line status pointing at it.
   const mainLane=lane(channelId);
   let answerId:string|null=null;
   // A model error: kept, and the answer carries the retry button for the message that started the run.
   const retryHere=retryable&&messageId&&result.state==='failed'?messageId:null;
   if(retryHere)void this.failures.record({chatId:channelId,messageId:retryHere,userId:retryable?.userId,reason:answer});
   else if(retryable&&messageId&&result.state==='succeeded')void this.failures.resolve(channelId,messageId);
   const durable=this.agent.delivery?await this.#durableDiscord(connection,{platform:'discord',runId,ref:this.#guestRuns.has(runId)&&retryable?.userId?guestSessionKey(channelId,retryable.userId):channelId},{messageId:target,guild,retry:retryHere??undefined,notify:notifyFinal}):undefined;
   if(durable?.tracked)answerId=durable.id;
   else {
   // Its tables are drawn while the live view settles; without one this is over at once.
   const drawing=this.#tableAnswer(channelId,redact(answer),redact);
   let parts:AnswerPart[]|null=null;
   try{
    parts=await drawing;
    const head={allowed_mentions:{parse:[],...target&&guild?{replied_user:true}:{}},...(target?{message_reference:{message_id:target,fail_if_not_exists:false}}:notifyFinal?{}:{flags:suppressNotifications}),...stoppedRow(retryHere?[retryButton(retryHere)]:undefined,result.state!=='succeeded'&&!this.#guestRuns.has(runId))};
    if(parts)await sendAnswer(parts,answerChunks,this.#answerSender(connection,channelId,mainLane,head,id=>{answerId=id;}),error=>this.#imageFailed(channelId,error));
    else{
     let first=true;
     for(const content of replyChunks(redact(answer))){
      const id=await mainLane.run(taskSignal=>poster.send(channelId,{content,...first?head:{allowed_mentions:{parse:[]},flags:suppressNotifications}},taskSignal),'final');
      if(first)answerId=id;
      first=false;
     }
    }
   }catch(error){
    // An answer with images was tried again already, message by message; as a whole it could appear twice.
    if(signal.aborted||parts&&answerId===null)throw error;
    if(parts)report('Discord에 답변의 나머지를 올리지 못했습니다. 전체 답변은 웹 대화에 있습니다.');
    if(answerId===null)await reply(answer,false,true);
   }
   }
   delivered=!durable?.tracked||!!durable.id;
   this.#runReaction(connection,runId,finalReaction[result.state]);
   // The post's title and tags show how the run ended (a question waits for its answer).
   void place.then(where=>this.#postState(connection,channelId,where,asked?'asked':result.state));
   if(mainMessage.id!==null&&(!durable?.tracked||answerId!==null)){
    const done=main.todos.filter(todo=>todo.status==='completed').length;
    // Nothing new posted because the answer is the intermediate reply already above: the status points up at it.
    const above=repeated&&answerId===null,shownId=above?lastInterim?.id??null:answerId;
    const link=shownId?' · [답변 보기](https://discord.com/channels/'+(guildId??'@me')+'/'+channelId+'/'+shownId+')':'';
    // No claim of "working" that would stay after a restart: the thread's name carries the child's state.
    const detachedLines=()=>activeChildren(links()).map(child=>'\n'+activityIcons.thread+' '+(child.threadId?'<#'+child.threadId+'>':'#'+child.index+(child.title?' '+child.title:''))+' · 분리 실행').join('');
    const status=()=>stateLine(main)+(main.todos.length?' · 할 일 '+done+'/'+main.todos.length:'')+(result.state==='succeeded'?above?' · 답변은 위 ↑':' · 답변은 아래 ↓':'')+link+(main.notice?'\n'+main.notice:'')+detachedLines()+(statusSubtext(main,statusSource.context())?'\n'+statusSubtext(main,statusSource.context()):'');
    mainMessage.set(status());
    for(const id of previous)void mainLane.run(taskSignal=>poster.edit(channelId,id,{content:stateLine(main)+link,allowed_mentions:{parse:[]}},taskSignal)).catch(()=>{});
    ended=()=>mainMessage.set(status());
    await mainMessage.flush();
   }
   // The question goes in a message of its own right below the answer, in the same lane so it never overtakes it.
   if(asked&&!durable?.tracked)await lane(channelId).run(()=>this.#postAsk(connection,poster,{channelId,guild,guildId,runId,question:asked,fallback:result.question??asked.question}));
   for(const child of links()){
    // A child still working (detached) keeps its live view: its end is shown when it comes.
    if(!child.message||!child.fold.terminal)continue;
    const fold=child.fold,last=fold.lastText.trim();
    // A result already posted in the thread as an intermediate reply is not repeated.
    const text=fold.state==='succeeded'?last&&last===child.interimText?'-# 결과는 위 메시지에 있습니다 ↑':clip(last,childAnswerLimit)||'답변을 남기지 않았습니다.':failure(fold.state,fold.errorMessage);
    try{
     if(await finish(child.message,[renderHead(fold),'-# '+stateLine(fold),statusSubtext(fold,statusSource.context())].filter(Boolean).join('\n\n'),text,child.channelId)&&child.record)
      this.#childRecords.update(child.record,{shown:fold.runId,endedAt:Date.now(),message:child.message.id});
    }catch{report('Discord에 하위 에이전트 결과를 올리지 못했습니다.');}
   }
   // A child's own post followed as this conversation (continued from there): its end is shown now.
   const own=this.#childRecords.get(channelId);
   if(own?.sessionId&&own.sessionId===mainSessionId)this.#childRecords.update(channelId,{runId,shown:runId,endedAt:Date.now(),message:mainMessage.id,archived:false});
  }finally{
   this.#runReaction(connection,runId,finalReaction[result.state]);
  }
  }finally{
   followChildren?.();
   if(signal.aborted&&!this.#closed&&!delivered){
    const id=viewId();
    this.#refollow.set(runId,{channelId,messageId:this.#latest.get(runId)??messageId,guild,guildId,notifyFinal,retryable,wakeLine:deferred.visible&&wakeLine!==undefined?null:wakeLine,previous:id?[...previous,id]:previous});
   }
   this.#followed.delete(runId);this.#latest.delete(runId);this.#relive.delete(runId);this.#below.delete(runId);
   this.#runs.delete(runId);
   this.#childThreads.release(runId);
   for(const [key,value] of this.#lanes)if(!value.busy)this.#lanes.delete(key);
   if(this.#connection&&this.#connection!==connection)this.#refollowReady(this.#connection);
  }
 }
}

export function registerDiscordChannelRoutes(app:FastifyInstance,{discord,auth}:{discord:DiscordChannelService;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}):void {
 const authorize=async(request:FastifyRequest,mutation:boolean)=>{
  const denied=()=>new AppError('forbidden','소유자만 Discord 연결을 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
 };
 app.get('/api/native-agent/discord',async(request,reply)=>{
  reply.header('cache-control','no-store');
  await authorize(request,false);
  return discord.status();
 });
 app.put('/api/native-agent/discord',async(request,reply)=>{
  reply.header('cache-control','no-store');
  await authorize(request,true);
  return discord.update(request.body);
 });
 app.get('/api/native-agent/discord/channels',async(request,reply)=>{
  reply.header('cache-control','no-store');
  await authorize(request,false);
  return discord.channels();
 });
 app.get('/api/native-agent/discord/users',async(request,reply)=>{
  reply.header('cache-control','no-store');
  await authorize(request,false);
  const query=z.object({query:z.string().max(100).optional()}).safeParse(request.query);
  if(!query.success)throw new AppError('invalid_input','검색어를 확인하세요.',422);
  return discord.userList(query.data.query);
 });
 app.get('/api/native-agent/discord/users/:id',async(request,reply)=>{
  reply.header('cache-control','no-store');
  await authorize(request,false);
  return discord.userInfo((request.params as {id:string}).id);
 });
}
