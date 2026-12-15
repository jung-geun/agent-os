import {z} from 'zod';

/**
 * A Discord user as the owner picks them for the allowed-users and managers lists. A bot can never read an e-mail address: Discord gives
 * that only to an OAuth2 login with the `email` scope on the user's own authorization, so what identifies a person here is the display
 * name, the @username and the server nickname.
 */
export const NativeDiscordUserNick=z.object({guildId:z.string(),guildName:z.string().nullable(),nick:z.string()}).strict();
export const NativeDiscordUser=z.object({
 id:z.string().regex(/^\d{5,25}$/),
 /** "global_name (@username)", "@username", or the id while Discord has not been asked (or does not answer). */
 displayName:z.string(),
 username:z.string().nullable(),globalName:z.string().nullable(),
 /** False while only the id is known: the lookup failed or the bot is not connected. */
 resolved:z.boolean(),
 avatarUrl:z.string().nullable(),bot:z.boolean(),
 nicks:z.array(NativeDiscordUserNick),
 /** seen: the bot saw the user write to it; guild: found in a server's member list; lookup: only resolved from its id. */
 source:z.enum(['seen','guild','lookup']),
 firstSeen:z.string().nullable(),lastSeen:z.string().nullable(),messageCount:z.number().int().nonnegative(),
 /** Last time the user addressed the bot (a direct message, a mention or a command), whether or not it was allowed. */
 lastAddressed:z.string().nullable(),
 /** Where the user was last seen, for example "DM" or "서버 · #채널". */
 lastPlace:z.string().nullable(),
 allowed:z.boolean(),manager:z.boolean(),
}).strict();
export const NativeDiscordGuildSearch=z.object({
 /** ok: guild members were searched; intent_missing: Discord refused (Server Members Intent off); not_connected; skipped (no query); unavailable. */
 state:z.enum(['ok','intent_missing','not_connected','skipped','unavailable']),
 hint:z.string().nullable(),
}).strict();
export const NativeDiscordUserList=z.object({
 users:z.array(NativeDiscordUser),
 guildSearch:NativeDiscordGuildSearch,
 emailNote:z.string(),
}).strict();
export type NativeDiscordUser=z.infer<typeof NativeDiscordUser>;
export type NativeDiscordUserList=z.infer<typeof NativeDiscordUserList>;
export const discordEmailNote='Discord는 봇에게 이메일을 알려주지 않습니다. 이름(표시 이름·@사용자명·서버 별명)과 ID로 구분하세요.';
export const discordMembersIntentHint='서버 멤버 검색에는 Discord 개발자 포털 → 봇 → Privileged Gateway Intents에서 Server Members Intent를 켜야 합니다. 지금은 봇이 본 사용자와 ID로만 찾을 수 있습니다.';
