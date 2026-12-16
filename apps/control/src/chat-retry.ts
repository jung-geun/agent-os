import {z} from 'zod';
import {AppError} from '@agent-os/contracts';

/*
 * Messages a chat channel (Discord, Telegram, Slack) could not handle, and the bookkeeping that lets it handle them again:
 *
 * - ChatFailures: per channel, the messages whose run failed (a model error) or whose answer could not be sent, with the reason and
 *   the time. A failure answer carries a "🔁 다시 시도" button; `/retry` (Discord slash command, Telegram/Slack text) takes the newest
 *   failure of the chat or a given message id. Only ids, reasons and times are kept (never what the message said): the message is read
 *   again from the platform (Discord, Slack) or from the received-message log (Telegram, telegram-history.ts) when it is retried.
 * - ChatCatchUpLog: the messages a channel accepted (so nothing is answered twice) and the newest accepted message per chat, from which
 *   a reconnected channel reads what it missed (Discord READY after a lost session or a Control restart, a Slack socket that was lost).
 * - pickCatchUp: which missed messages to handle: from allowed users, not handled yet, at most 30 minutes old, at most five per chat,
 *   oldest first.
 * - The owner's switches for all of this (chatHistorySettingRows): discord.catchUp, slack.catchUp, telegram.keepHistory.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};

export const retryLabel='🔁 다시 시도';
/** `/retry` or `/retry <message id>` (also "/retry@bot" as Telegram groups send it); null for anything else. */
export function parseRetryCommand(text:string):{id?:string}|null{
 const match=/^\/retry(?:@[a-z0-9_]{1,64})?(?:\s+(\S{1,40}))?\s*$/i.exec(text.trim());
 if(!match)return null;
 return match[1]?{id:match[1]}:{};
}
/** A retry key part for the agent's idempotency key: new on every retry, so the agent starts a new run instead of returning the failed one. */
export const retryStamp=(now=Date.now())=>now.toString(36)+Math.floor(Math.random()*1296).toString(36);

// ---------------------------------------------------------------------------------------------------------------------------
// Settings.

export const chatHistorySettingsFile='native-chat-history.json';
const Settings=z.object({discordCatchUp:z.boolean().default(true),slackCatchUp:z.boolean().default(true),telegramHistory:z.boolean().default(true)});
export type ChatHistorySettings=z.infer<typeof Settings>;
const defaults:ChatHistorySettings={discordCatchUp:true,slackCatchUp:true,telegramHistory:true};
/** The switches; an unreadable file means the defaults (everything on). */
export async function readChatHistorySettings(store:Store):Promise<ChatHistorySettings>{
 try{const text=await store.get(chatHistorySettingsFile);return text===undefined?{...defaults}:Settings.catch({...defaults}).parse(JSON.parse(text));}catch{return {...defaults};}
}
async function writeChatHistorySetting(store:Store,patch:Partial<ChatHistorySettings>){
 await store.set(chatHistorySettingsFile,JSON.stringify({...await readChatHistorySettings(store),...patch}));
}
/** The Telegram received-message log (telegram-history.ts); emptied when its switch goes off. */
export const telegramHistoryFile='native-telegram-history.json';
const bool=(input:unknown)=>{
 if(input===true||input==='true')return true;
 if(input===false||input==='false')return false;
 throw new AppError('invalid_input','true 또는 false여야 합니다.',422);
};
/** Rows for agentos-settings.ts (like terminalSettingRows): the parent adds `...chatHistorySettingRows(this.deps.store)`. */
export function chatHistorySettingRows(store:Store){
 return [
  {key:'discord.catchUp',group:'Discord',description:'Discord 게이트웨이가 끊겼다 다시 연결되거나 AgentOS가 다시 시작된 뒤, 그동안 놓친 허용 사용자의 메시지(최근 30분, 채널당 5개까지)를 채널 기록에서 읽어 순서대로 처리합니다. 기본 켜짐.',values:'true | false',who:'manager' as const,
   read:async()=>(await readChatHistorySettings(store)).discordCatchUp,parse:bool,write:async(value:unknown)=>{await writeChatHistorySetting(store,{discordCatchUp:value as boolean});}},
  {key:'slack.catchUp',group:'Slack',description:'Slack 연결이 끊겼다 다시 연결되거나 AgentOS가 다시 시작된 뒤, 놓친 허용 사용자의 메시지(최근 30분, 채널당 5개까지, 스레드 답글 제외)를 conversations.history로 읽어 처리합니다. 기본 켜짐.',values:'true | false',who:'manager' as const,
   read:async()=>(await readChatHistorySettings(store)).slackCatchUp,parse:bool,write:async(value:unknown)=>{await writeChatHistorySetting(store,{slackCatchUp:value as boolean});}},
  {key:'telegram.keepHistory',group:'Telegram',description:'Telegram은 봇이 채팅 기록을 읽을 수 없어서, AgentOS가 받은 허용 사용자의 메시지(본문·첨부 정보)를 채팅별 최근 200개·7일까지 비공개 저장소에 보관해 chat_history와 다시 시도에 씁니다. 끄면 보관한 기록을 지우고 더 보관하지 않습니다. 기본 켜짐.',values:'true | false',who:'manager' as const,
   read:async()=>(await readChatHistorySettings(store)).telegramHistory,parse:bool,write:async(value:unknown)=>{await writeChatHistorySetting(store,{telegramHistory:value as boolean});if(value===false)await store.set(telegramHistoryFile,'{}');}},
 ];
}

// ---------------------------------------------------------------------------------------------------------------------------
// A small JSON file written after a short pause (many changes, one write).

class Saver {
 #timer:NodeJS.Timeout|undefined;
 #saving:Promise<unknown>=Promise.resolve();
 constructor(readonly store:Store,readonly file:string,readonly value:()=>unknown,readonly delayMs=250){}
 schedule(){
  if(this.#timer)return;
  this.#timer=setTimeout(()=>{this.#timer=undefined;this.#write();},this.delayMs);
  this.#timer.unref?.();
 }
 #write(){this.#saving=this.#saving.then(()=>this.store.set(this.file,JSON.stringify(this.value()))).catch(()=>undefined);}
 async flush(){if(this.#timer){clearTimeout(this.#timer);this.#timer=undefined;this.#write();}await this.#saving;}
}

// ---------------------------------------------------------------------------------------------------------------------------
// Failures.

const Failure=z.object({chatId:z.string().max(60),threadId:z.string().max(40).nullable(),messageId:z.string().max(40),userId:z.string().max(40).nullable(),reason:z.string().max(300),at:z.number(),attempts:z.number().int().nonnegative()});
export type ChatFailure=z.infer<typeof Failure>;
const failureMaxAgeMs=24*3_600_000,perChat=20,total=300;

/** The messages of one platform that failed, newest last; kept a day, 20 per chat. Only ids, the reason and the time. */
export class ChatFailures {
 #items:ChatFailure[]=[];
 #loaded:Promise<void>|undefined;
 #claims=new Map<string,number>();
 readonly #saver:Saver;
 constructor(readonly store:Store,readonly file:string,readonly now:()=>number=Date.now){this.#saver=new Saver(store,file,()=>this.#items);}
 load(){
  return this.#loaded??=this.store.get(this.file).then(text=>{this.#items=z.array(Failure).max(total).catch([]).parse(text===undefined?[]:JSON.parse(text) as unknown);},()=>{this.#items=[];});
 }
 /** Reads the file again on the next use: a channel started again (generation mode) sees what another generation recorded meanwhile. */
 async reload(){await this.#saver.flush();this.#loaded=undefined;await this.load();}
 #prune(){
  const now=this.now();
  this.#items=this.#items.filter(item=>now-item.at<failureMaxAgeMs);
  const counts=new Map<string,number>();
  this.#items=this.#items.reverse().filter(item=>{const count=(counts.get(item.chatId)??0)+1;counts.set(item.chatId,count);return count<=perChat;}).reverse().slice(-total);
 }
 async record(item:{chatId:string;threadId?:string|null|undefined;messageId:string;userId?:string|null|undefined;reason:string}){
  await this.load();
  const found=this.#items.find(entry=>entry.chatId===item.chatId&&entry.messageId===item.messageId);
  const reason=item.reason.replace(/\s+/g,' ').trim().slice(0,300)||'처리하지 못했습니다.';
  this.#items=this.#items.filter(entry=>entry!==found);
  this.#items.push({chatId:item.chatId.slice(0,60),threadId:item.threadId?item.threadId.slice(0,40):null,messageId:item.messageId.slice(0,40),userId:item.userId?item.userId.slice(0,40):null,reason,at:this.now(),attempts:found?.attempts??0});
  this.#prune();
  this.#saver.schedule();
 }
 /** The newest failure of a chat (of its thread, when given), or of one of its messages. */
 async find(chatId:string,messageId?:string,threadId?:string|null):Promise<ChatFailure|undefined>{
  await this.load();
  this.#prune();
  return [...this.#items].reverse().find(item=>item.chatId===chatId&&(messageId?item.messageId===messageId:threadId===undefined||threadId===null||item.threadId===threadId));
 }
 async list(chatId?:string){await this.load();this.#prune();return this.#items.filter(item=>chatId===undefined||item.chatId===chatId).map(item=>({...item}));}
 /** A retry starts: counted, and refused (false) when the same message is being retried already (a double click). */
 async claim(chatId:string,messageId:string,holdMs=30_000):Promise<boolean>{
  await this.load();
  const key=chatId+':'+messageId,now=this.now(),held=this.#claims.get(key);
  if(held!==undefined&&now-held<holdMs)return false;
  this.#claims.set(key,now);
  if(this.#claims.size>200)this.#claims.delete(this.#claims.keys().next().value!);
  const found=this.#items.find(item=>item.chatId===chatId&&item.messageId===messageId);
  if(found){found.attempts++;this.#saver.schedule();}
  return true;
 }
 /** The message was handled after all (its retry succeeded). */
 async resolve(chatId:string,messageId:string){
  await this.load();
  const before=this.#items.length;
  this.#items=this.#items.filter(item=>!(item.chatId===chatId&&item.messageId===messageId));
  this.#claims.delete(chatId+':'+messageId);
  if(this.#items.length!==before)this.#saver.schedule();
 }
 flush(){return this.#saver.flush();}
}

// ---------------------------------------------------------------------------------------------------------------------------
// Catch-up.

const Seen=z.object({
 handled:z.array(z.string().max(120)).max(2000),
 chats:z.array(z.object({chatId:z.string().max(60),last:z.string().max(40),at:z.number(),dm:z.boolean(),userId:z.string().max(40).nullable(),guildId:z.string().max(40).nullable()})).max(200),
});
export type CatchUpChat=z.infer<typeof Seen>['chats'][number];
/** Compares two message ids of one platform: Discord snowflakes as numbers, Slack ts as decimals. */
export function compareIds(a:string,b:string):number{
 if(/^\d+$/.test(a)&&/^\d+$/.test(b)){const x=BigInt(a),y=BigInt(b);return x<y?-1:x>y?1:0;}
 const [ai='0',af='']=a.split('.'),[bi='0',bf='']=b.split('.');
 const whole=compareIds(ai.replace(/\D/g,'')||'0',bi.replace(/\D/g,'')||'0');
 if(whole)return whole;
 const width=Math.max(af.length,bf.length);
 return compareIds((af.padEnd(width,'0').replace(/\D/g,'')||'0'),(bf.padEnd(width,'0').replace(/\D/g,'')||'0'));
}

/** The messages a channel accepted, and the newest accepted message of each chat (newest 100 chats); kept in the private store. */
export class ChatCatchUpLog {
 #handled=new Set<string>();
 #chats=new Map<string,CatchUpChat>();
 #loaded:Promise<void>|undefined;
 readonly #saver:Saver;
 constructor(readonly store:Store,readonly file:string,readonly now:()=>number=Date.now){
  this.#saver=new Saver(store,file,()=>({handled:[...this.#handled].slice(-2000),chats:[...this.#chats.values()].slice(-200)}));
 }
 load(){
  return this.#loaded??=this.store.get(this.file).then(text=>{
   const value=Seen.safeParse(text===undefined?{handled:[],chats:[]}:JSON.parse(text) as unknown);
   if(!value.success)return;
   for(const id of value.data.handled)this.#handled.add(id);
   // Merged (reload after another generation wrote the file): the further read mark wins.
   for(const chat of value.data.chats){const known=this.#chats.get(chat.chatId);if(!known||compareIds(chat.last,known.last)>0)this.#chats.set(chat.chatId,chat);}
  },()=>undefined);
 }
 /** Merges the file again into what is known (generation mode: a channel started again after another generation handled messages). */
 reload(){this.#loaded=undefined;return this.load();}
 /** A message was accepted in a chat: it is not handled again, and the chat is read from it on the next catch-up. */
 accepted(chatId:string,messageId:string,meta:{dm:boolean;userId?:string|null|undefined;guildId?:string|null|undefined}){
  void this.load().then(()=>{
   this.#handled.add(chatId+':'+messageId);
   if(this.#handled.size>2000)this.#handled.delete(this.#handled.values().next().value!);
   const known=this.#chats.get(chatId);
   const last=known&&compareIds(known.last,messageId)>0?known.last:messageId;
   this.#chats.delete(chatId);
   this.#chats.set(chatId,{chatId,last,at:this.now(),dm:meta.dm,userId:meta.userId??known?.userId??null,guildId:meta.guildId??known?.guildId??null});
   if(this.#chats.size>100)this.#chats.delete(this.#chats.keys().next().value!);
   this.#saver.schedule();
  });
 }
 /** Moves a chat's read mark past messages a catch-up looked at (handled or not). */
 async passed(chatId:string,messageId:string){
  await this.load();
  const known=this.#chats.get(chatId);
  if(!known||compareIds(known.last,messageId)>=0)return;
  known.last=messageId;this.#saver.schedule();
 }
 async handled(chatId:string,messageId:string){await this.load();return this.#handled.has(chatId+':'+messageId);}
 /** The same, once loaded (catch-up loads first). */
 has(chatId:string,messageId:string){return this.#handled.has(chatId+':'+messageId);}
 /** Chats with a read mark, the most recently active first. */
 async chats(limit=20):Promise<CatchUpChat[]>{await this.load();return [...this.#chats.values()].reverse().slice(0,limit).map(chat=>({...chat}));}
 /** The DM chat of a user, as far as one was seen. */
 async dmOf(userId:string){await this.load();return [...this.#chats.values()].reverse().find(chat=>chat.dm&&chat.userId===userId)?.chatId??null;}
 flush(){return this.#saver.flush();}
}

export const catchUpLimits={windowMs:30*60_000,perChat:5,chats:20};

/**
 * The missed messages of one chat to handle: eligible ones (from an allowed user, not a bot), not handled yet, no older than the window,
 * the newest `limit` of them, oldest first.
 */
export function pickCatchUp<T>(items:readonly T[],options:{id:(item:T)=>string;at:(item:T)=>number;eligible:(item:T)=>boolean;handled:(id:string)=>boolean;now:number;windowMs?:number;limit?:number}):T[]{
 const windowMs=options.windowMs??catchUpLimits.windowMs,limit=options.limit??catchUpLimits.perChat;
 return items.filter(item=>options.eligible(item)&&!options.handled(options.id(item))&&options.now-options.at(item)<=windowMs&&options.at(item)<=options.now+60_000)
  .sort((a,b)=>compareIds(options.id(a),options.id(b)))
  .slice(-limit);
}
