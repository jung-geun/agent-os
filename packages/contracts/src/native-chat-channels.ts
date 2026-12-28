import {z} from 'zod';

/*
 * Telegram and Slack as chat channels of the native agent, beside Discord (native-agent.ts has Discord's own contracts).
 * Tokens are write-only: a status only says whether each one is set. Allowed users may talk to the agent; managers (a subset)
 * may also have it change AgentOS settings (agentos-settings.ts). Unknown senders are refused and listed by name (never by what
 * they wrote) so the owner can allow them with one click.
 */

export const NativeChatPlatform=z.enum(['telegram','slack','googlechat','discord']);
export type NativeChatPlatform=z.infer<typeof NativeChatPlatform>;
export const chatPlatformNames:Record<NativeChatPlatform,string>={telegram:'Telegram',slack:'Slack',googlechat:'Google Chat',discord:'Discord'};
/** Whether a session ref belongs to a chat platform stored under the 'discord' session channel (else it is a Discord channel id). */
export const isMessengerRef=(ref:string|null|undefined):boolean=>/^(telegram|slack|googlechat):/.test(ref??'');

/** Telegram user ids are positive integers; chat ids of groups and supergroups are negative. */
export const TelegramUserId=z.string().regex(/^\d{1,16}$/);
export const TelegramChatId=z.string().regex(/^-?\d{1,20}$/);
/** Slack ids: users U…/W…, conversations C…/G…/D…, workspaces T…/E…. */
export const SlackUserId=z.string().regex(/^[UW][A-Z0-9]{2,20}$/);
export const SlackChannelId=z.string().regex(/^[CGD][A-Z0-9]{2,20}$/);

/** Someone the bot saw who is not allowed (or a chat it is not allowed in): names and where, never the message text. */
export const NativeChatSighting=z.object({
 userId:z.string().max(40),name:z.string().max(100),username:z.string().max(100).nullable(),
 /** "DM" or the group/channel name (and id) where they wrote. */
 place:z.string().max(200),chatId:z.string().max(40).nullable(),
 firstSeen:z.string(),lastSeen:z.string(),count:z.number().int().nonnegative(),
}).strict();
export type NativeChatSighting=z.infer<typeof NativeChatSighting>;
export const NativeChatState=z.enum(['off','connecting','ready','error']);
export const NativeChatTest=z.object({ok:z.boolean(),detail:z.string().max(1000)}).strict();
export type NativeChatTest=z.infer<typeof NativeChatTest>;

/** A Telegram group (or supergroup) the bot talks in. `requireMention`: answer only messages that mention the bot or reply to it (default). */
export const NativeTelegramChat=z.object({chatId:TelegramChatId,title:z.string().max(200).nullable().default(null),requireMention:z.boolean().default(true)}).strict();
export type NativeTelegramChat=z.infer<typeof NativeTelegramChat>;
/** `allowedChats` and `managerUserIds` left out keep the saved lists (managers minus users no longer allowed). */
export const NativeTelegramUpdate=z.object({
 enabled:z.boolean(),token:z.string().trim().regex(/^\d{3,16}:[A-Za-z0-9_-]{20,100}$/,'Telegram 봇 토큰 형식이 아닙니다 (123456:ABC…)').optional(),clearToken:z.boolean().optional(),
 allowedUserIds:z.array(TelegramUserId).max(20),managerUserIds:z.array(TelegramUserId).max(20).optional(),
 allowedChats:z.array(NativeTelegramChat).max(50).optional(),
}).strict();
export const NativeTelegramStatus=z.object({
 enabled:z.boolean(),tokenSet:z.boolean(),allowedUserIds:z.array(TelegramUserId),managerUserIds:z.array(TelegramUserId),allowedChats:z.array(NativeTelegramChat),
 state:NativeChatState,botName:z.string().nullable(),error:z.string().nullable(),warning:z.string().nullable(),
 /** Unknown senders and chats, newest first. */
 sightings:z.array(NativeChatSighting),
}).strict();
export type NativeTelegramStatus=z.infer<typeof NativeTelegramStatus>;

/** A Slack channel the bot talks in. `requireMention`: answer only messages that mention the bot (default), except in a thread it already answers. */
export const NativeSlackChannel=z.object({channelId:SlackChannelId,name:z.string().max(200).nullable().default(null),requireMention:z.boolean().default(true)}).strict();
export type NativeSlackChannel=z.infer<typeof NativeSlackChannel>;
export const NativeSlackUpdate=z.object({
 enabled:z.boolean(),
 /** Bot token (xoxb-…) for the Web API, and app-level token (xapp-…, connections:write) for Socket Mode. */
 botToken:z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{10,250}$/,'Slack 봇 토큰은 xoxb-로 시작합니다').optional(),
 appToken:z.string().trim().regex(/^xapp-[A-Za-z0-9-]{10,250}$/,'Slack 앱 토큰은 xapp-로 시작합니다').optional(),
 clearTokens:z.boolean().optional(),
 allowedUserIds:z.array(SlackUserId).max(20),managerUserIds:z.array(SlackUserId).max(20).optional(),
 allowedChannels:z.array(NativeSlackChannel).max(50).optional(),
}).strict();
export const NativeSlackStatus=z.object({
 enabled:z.boolean(),botTokenSet:z.boolean(),appTokenSet:z.boolean(),allowedUserIds:z.array(SlackUserId),managerUserIds:z.array(SlackUserId),allowedChannels:z.array(NativeSlackChannel),
 state:NativeChatState,botName:z.string().nullable(),teamName:z.string().nullable(),error:z.string().nullable(),warning:z.string().nullable(),
 sightings:z.array(NativeChatSighting),
}).strict();
export type NativeSlackStatus=z.infer<typeof NativeSlackStatus>;
/**
 * Pairing (channel-pairing.ts): someone who is not allowed writes to the bot in a DM and gets a six-digit code (valid ten minutes);
 * the owner approves that code in the web console and the person is added to the allowed users. Codes are shown to the owner only.
 */
export const NativeChannelPairingCode=z.string().trim().regex(/^\d{6}$/,'페어링 코드는 6자리 숫자입니다');
export const NativeChannelPairingRequest=z.object({
 platform:NativeChatPlatform,userId:z.string().max(40),name:z.string().max(100),username:z.string().max(100).nullable(),place:z.string().max(200),
 code:NativeChannelPairingCode,createdAt:z.string(),expiresAt:z.string(),
}).strict();
export type NativeChannelPairingRequest=z.infer<typeof NativeChannelPairingRequest>;
export const NativeChannelPairingList=z.object({items:z.array(NativeChannelPairingRequest),
 /** Wrong codes lock approval for a while (brute force); when, if locked. */lockedUntil:z.string().nullable()}).strict();
export type NativeChannelPairingList=z.infer<typeof NativeChannelPairingList>;
export const NativeChannelPairingDecision=z.object({platform:NativeChatPlatform.optional(),code:NativeChannelPairingCode}).strict();
export const NativeChannelPairingResult=z.object({ok:z.literal(true),platform:NativeChatPlatform,userId:z.string().max(40),name:z.string().max(100)}).strict();
/** "연결 테스트": tokens given here are tried without being saved; left out, the saved ones are tried. */
export const NativeTelegramTestRequest=z.object({token:NativeTelegramUpdate.shape.token}).strict();
export const NativeSlackTestRequest=z.object({botToken:NativeSlackUpdate.shape.botToken,appToken:NativeSlackUpdate.shape.appToken}).strict();

/**
 * Google Chat (google-chat-channel.ts, docs/google-chat.md): users/<digits>, spaces/<id>, spaces/<id>/threads/<id>. Only the ids are
 * kept. A place (a DM or a space) and a sender must both be on the owner's lists.
 */
export const GoogleChatUserId=z.string().regex(/^\d{5,30}$/);
export const GoogleChatSpaceId=z.string().regex(/^[A-Za-z0-9_-]{5,40}$/);
export const NativeGoogleChatSpace=z.object({spaceId:GoogleChatSpaceId,kind:z.enum(['dm','space']),name:z.string().max(100).nullable().default(null)}).strict();
export type NativeGoogleChatSpace=z.infer<typeof NativeGoogleChatSpace>;
/** `addon`: built as a Google Workspace add-on (the default of new Chat apps); `chat`: a Chat app with the older interaction events. */
export const GoogleChatAppType=z.enum(['addon','chat']);
/** The HTTP endpoint URL as entered in the Chat API configuration: the audience of Google's ID tokens, compared exactly. */
export const GoogleChatAudience=z.string().trim().max(500).refine(value=>{
 try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.hash&&!url.search&&url.pathname==='/api/channels/googlechat/events';}catch{return false;}
},'https://<공개 주소>/api/channels/googlechat/events 형식이어야 합니다');
export const NativeGoogleChatUpdate=z.object({
 enabled:z.boolean(),appType:GoogleChatAppType,
 projectNumber:z.string().trim().regex(/^\d{6,20}$/,'Google Cloud 프로젝트 번호는 숫자입니다').nullable(),
 audience:GoogleChatAudience.nullable(),
 /** The JSON key file of the app's service account; stored privately and never shown again. */
 serviceAccountKey:z.string().trim().max(20_000).optional(),clearKey:z.boolean().optional(),
 allowedUserIds:z.array(GoogleChatUserId).max(20),managerUserIds:z.array(GoogleChatUserId).max(20),
 allowedSpaces:z.array(NativeGoogleChatSpace).max(50),
}).strict();
export type NativeGoogleChatUpdate=z.infer<typeof NativeGoogleChatUpdate>;
export const NativeGoogleChatStatus=z.object({
 enabled:z.boolean(),appType:GoogleChatAppType,projectNumber:z.string().nullable(),audience:z.string().nullable(),
 serviceAccountKeySet:z.boolean(),serviceAccountEmail:z.string().nullable(),
 allowedUserIds:z.array(GoogleChatUserId),managerUserIds:z.array(GoogleChatUserId),allowedSpaces:z.array(NativeGoogleChatSpace),
 state:NativeChatState,error:z.string().nullable(),sightings:z.array(NativeChatSighting),
}).strict();
export type NativeGoogleChatStatus=z.infer<typeof NativeGoogleChatStatus>;
/** "연결 테스트": a key given here is tried without being saved; left out, the saved one is tried. */
export const NativeGoogleChatTestRequest=z.object({serviceAccountKey:NativeGoogleChatUpdate.shape.serviceAccountKey}).strict();
