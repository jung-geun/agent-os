import {z} from 'zod';
import {nativeAttachmentLimits,nativeImageTypes} from '@agent-os/contracts/native-agent';
import type {ChatHistoryMessage,ChatHistoryQuery,ChatHistorySource,ChatPlace} from './chat-history.ts';
import type {IncomingAttachment} from './native-attachments.ts';
import {readLimited} from './channel-common.ts';
import {catchUpLimits,compareIds,pickCatchUp,retryLabel,type ChatCatchUpLog} from './chat-retry.ts';

/*
 * Discord's message history for the chat_history tool, the "🔁 다시 시도" button, and the catch-up after a lost session
 * (discord-channel.ts wires them to its connection).
 *
 * - GET /channels/{channel.id}/messages {around | before | after, limit 1–100 (default 50)}: newest first; needs VIEW_CHANNEL and
 *   READ_MESSAGE_HISTORY (without it Discord returns no messages) —
 *   https://discord.com/developers/docs/resources/message#get-channel-messages . The bot's invite already asks for Read Message
 *   History (1 << 16, discord-channel.ts invitePermissions). GET /channels/{channel.id}/messages/{message.id} reads one message —
 *   https://discord.com/developers/docs/resources/message#get-channel-message . A 429 is waited out by the channel's REST helper.
 * - Without the Message Content intent, server messages that do not mention the bot come back with empty content and attachments
 *   (same page, "Message Object"); DMs and messages that mention the bot always have them.
 * - Attachments are fetched from Discord's CDN without the bot token (as discord-channel.ts does for incoming pictures).
 */

const Snowflake=z.string().regex(/^\d{5,25}$/);
const discordEpoch=1420070400000n;
/** When a Discord id was made (its top 42 bits are milliseconds since 2015). */
export const snowflakeTime=(id:string)=>Number((BigInt(id)>>22n)+discordEpoch);
const Attachment=z.object({id:z.string().max(40),filename:z.string().max(1024),size:z.number().int().nonnegative(),url:z.string().max(4000),content_type:z.string().max(200).nullish()}).loose();
export const HistoryMessage=z.object({
 id:Snowflake,channel_id:Snowflake,type:z.number().int().optional(),content:z.string().max(40000).default(''),timestamp:z.string().max(60).optional(),
 author:z.object({id:Snowflake,bot:z.boolean().optional(),username:z.string().max(100).optional(),global_name:z.string().max(100).nullish()}).loose(),
 member:z.object({nick:z.string().max(100).nullish()}).loose().optional(),webhook_id:Snowflake.nullish(),
 // A file Discord describes in a way not understood here leaves the message readable without it.
 attachments:z.array(z.unknown()).max(20).default([]).transform(items=>items.flatMap(item=>{const parsed=Attachment.safeParse(item);return parsed.success?[parsed.data]:[];})),message_reference:z.object({message_id:Snowflake.optional()}).loose().nullish(),
}).loose();
export type HistoryMessage=z.infer<typeof HistoryMessage>;
const timeOf=(message:HistoryMessage)=>{const at=message.timestamp?Date.parse(message.timestamp):Number.NaN;return Number.isFinite(at)?at:snowflakeTime(message.id);};

/** What the history needs from the Discord channel's live connection. */
export interface DiscordHistoryHost {
 /** Null when connected; else why not. */
 down():string|null;
 botId():string|null;
 /** A GET with the bot token (429 waited out). */
 get(path:string,signal?:AbortSignal):Promise<Response>;
 allowedChannel(chatId:string):boolean;
 /** Opens (or finds) the DM channel with a user. */
 openDm(userId:string):Promise<string>;
 /** Fetch for the CDN (no token), and whether local test hosts are trusted. */
 fetch:typeof fetch;local:boolean;
 signal():AbortSignal;
}

/** The "🔁 다시 시도" button under a failure answer: `retry:<message id>`. */
export const retryButtonId=(messageId:string)=>'retry:'+messageId;
export const readRetryButton=(customId:string)=>/^retry:(\d{5,25})$/.exec(customId)?.[1]??null;
export const retryButton=(messageId:string)=>({type:2,style:2,label:retryLabel,custom_id:retryButtonId(messageId)});
export const retryRow=(messageId:string)=>[{type:1,components:[retryButton(messageId)]}];

/** A refused history request, with Discord's HTTP status. */
export class DiscordHistoryError extends Error {constructor(readonly status:number,message:string){super(message);}}

export class DiscordHistory implements ChatHistorySource {
 readonly platform='discord' as const;
 constructor(readonly host:DiscordHistoryHost){}
 unavailable(){return this.host.down();}
 validChat(chatId:string,threadId?:string){return /^\d{5,25}$/.test(chatId)&&threadId===undefined;}
 validMessage(messageId:string){return /^\d{5,25}$/.test(messageId);}
 allowedChannel(chatId:string){return this.host.allowedChannel(chatId);}
 isDm(){return false;}
 async dmOf(userId:string){try{return await this.host.openDm(userId);}catch{return null;}}

 toMessage(message:HistoryMessage):ChatHistoryMessage{
  const botId=this.host.botId();
  const name=message.member?.nick||message.author.global_name||message.author.username||message.author.id;
  const text=botId?message.content.replace(new RegExp('<@!?'+botId+'>','g'),'@봇'):message.content;
  return {id:message.id,authorId:message.author.id,authorName:name,bot:!!message.author.bot||!!message.webhook_id,self:!!botId&&message.author.id===botId,at:timeOf(message),text,
   replyTo:message.message_reference?.message_id??null,attachments:message.attachments.map(file=>({name:file.filename,type:file.content_type??null,size:file.size}))};
 }

 async #json(path:string,signal?:AbortSignal):Promise<unknown>{
  const response=await this.host.get(path,signal);
  if(!response.ok){
   await response.body?.cancel().catch(()=>undefined);
   if(response.status===403)throw new DiscordHistoryError(403,'봇이 이 채널의 기록을 읽을 수 없습니다(HTTP 403). 봇에 "채널 보기"와 "메시지 기록 보기" 권한이 있는지 확인하세요.');
   if(response.status===404)throw new DiscordHistoryError(404,'Discord에서 채널이나 메시지를 찾지 못했습니다(HTTP 404).');
   throw new DiscordHistoryError(response.status,'Discord 기록을 읽지 못했습니다(HTTP '+response.status+').');
  }
  return response.json();
 }

 /** One page (newest first from Discord), as raw messages and parsed ones. */
 async page(chatId:string,query:{limit:number;before?:string|undefined;after?:string|undefined;around?:string|undefined},signal?:AbortSignal){
  const params=new URLSearchParams({limit:String(Math.min(100,Math.max(1,query.limit)))});
  if(query.before)params.set('before',query.before);else if(query.after)params.set('after',query.after);else if(query.around)params.set('around',query.around);
  const raw=z.array(z.unknown()).max(100).parse(await this.#json('/channels/'+chatId+'/messages?'+params.toString(),signal));
  return raw.flatMap(item=>{const parsed=HistoryMessage.safeParse(item);return parsed.success?[{raw:item,message:parsed.data}]:[];});
 }

 async read(place:ChatPlace,query:ChatHistoryQuery,signal?:AbortSignal){
  const items=await this.page(place.chatId,query,signal);
  const note=items.length===0?'Discord가 메시지를 돌려주지 않았습니다. 메시지가 없거나, 봇에 "메시지 기록 보기" 권한이 없을 수 있습니다.':items.some(item=>!item.message.content&&!item.message.attachments.length&&item.message.author.id!==this.host.botId())?'본문이 빈 서버 메시지는 Message Content Intent가 꺼져 있어 Discord가 내용을 주지 않은 것일 수 있습니다(봇 멘션과 DM은 항상 보입니다).':undefined;
  return {messages:items.map(item=>this.toMessage(item.message)),note};
 }

 /** One message, raw and parsed (for a retry). */
 async message(chatId:string,messageId:string,signal?:AbortSignal){
  const raw=await this.#json('/channels/'+chatId+'/messages/'+messageId,signal);
  return {raw,message:HistoryMessage.parse(raw)};
 }

 async files(place:ChatPlace,messageId:string,signal?:AbortSignal){
  const {message}=await this.message(place.chatId,messageId,signal);
  const files:IncomingAttachment[]=[],skipped:string[]=[];
  for(const file of message.attachments){
   const name=file.filename.replace(/\s+/g,' ').slice(0,80);
   const type=(file.content_type??'').split(';')[0]!.trim().toLowerCase();
   const picture=(nativeImageTypes as readonly string[]).includes(type)||!type&&/\.(png|jpe?g|gif|webp)$/i.test(file.filename);
   const limit=picture?nativeAttachmentLimits.bytes:nativeAttachmentLimits.fileBytes;
   if(files.length>=nativeAttachmentLimits.perMessage){skipped.push(name+': 한 번에 '+nativeAttachmentLimits.perMessage+'개까지 받습니다.');continue;}
   if(file.size>limit){skipped.push(name+': '+(picture?'사진은 5MB':'파일은 20MB')+'까지 받습니다.');continue;}
   try{
    const url=new URL(file.url);
    const trusted=url.protocol==='https:'&&['cdn.discordapp.com','media.discordapp.net'].includes(url.hostname)||this.host.local&&url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname);
    if(!trusted)throw new Error('untrusted host');
    const response=await this.host.fetch(url,{redirect:'error',signal:AbortSignal.any([this.host.signal(),...signal?[signal]:[],AbortSignal.timeout(30_000)])});
    if(!response.ok){await response.body?.cancel();throw new Error('HTTP '+response.status);}
    const data=await readLimited(response,limit);
    if(!data){skipped.push(name+': 너무 커서 받지 않았습니다.');continue;}
    files.push({name:file.filename,mimeType:type,data});
   }catch{
    signal?.throwIfAborted();
    skipped.push(name+': Discord에서 내려받지 못했습니다.');
   }
  }
  return {message:this.toMessage(message),files,skipped};
 }
}

/**
 * Reads what each chat with a read mark got after it (newest 20 chats) and hands the missed messages to `deliver`, one after another:
 * from allowed users, not handled yet, at most 30 minutes old, at most five per chat. Returns how many were handed over.
 */
export async function discordCatchUp(history:DiscordHistory,log:ChatCatchUpLog,options:{allowedUser:(userId:string)=>boolean;now:number;deliver:(raw:unknown,chat:{chatId:string;guildId:string|null;dm:boolean})=>Promise<void>;signal:AbortSignal;windowMs?:number;perChat?:number;onError?:(message:string)=>void}):Promise<number>{
 await log.load();
 let handed=0;
 for(const chat of await log.chats(catchUpLimits.chats)){
  options.signal.throwIfAborted();
  // A chat quiet for longer than the window has nothing young enough to catch up.
  if(options.now-chat.at>7*24*3_600_000)continue;
  let items:Awaited<ReturnType<DiscordHistory['page']>>;
  try{items=await history.page(chat.chatId,{limit:50,after:chat.last},options.signal);}
  // A channel that no longer exists (404) has nothing to catch up; anything else is reported.
  catch(error){options.signal.throwIfAborted();if(!(error instanceof DiscordHistoryError&&error.status===404))options.onError?.('Discord 채널 '+chat.chatId+'의 놓친 메시지를 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)));continue;}
  const picked=pickCatchUp(items,{id:item=>item.message.id,at:item=>timeOf(item.message),now:options.now,windowMs:options.windowMs,limit:options.perChat,handled:id=>log.has(chat.chatId,id),
   eligible:item=>!item.message.author.bot&&!item.message.webhook_id&&(item.message.type===undefined||item.message.type===0||item.message.type===19)&&options.allowedUser(item.message.author.id)});
  for(const item of picked){options.signal.throwIfAborted();await options.deliver(item.raw,chat);handed++;}
  const newest=items.map(item=>item.message.id).sort(compareIds).at(-1);
  if(newest)await log.passed(chat.chatId,newest);
 }
 return handed;
}
