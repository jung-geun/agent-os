import {z} from 'zod';
import {nativeAttachmentLimits,nativeImageTypes} from '@agent-os/contracts/native-agent';
import type {ChatHistoryAttachment,ChatHistoryMessage,ChatHistoryQuery,ChatHistorySource,ChatPlace} from './chat-history.ts';
import type {IncomingAttachment} from './native-attachments.ts';
import {telegramHistoryFile} from './chat-retry.ts';

/*
 * Telegram's chat history as AgentOS keeps it. The Bot API cannot read a chat's earlier messages (only getUpdates, which hands each
 * update out once: https://core.telegram.org/bots/api#getupdates), so the channel keeps the messages it received from allowed users
 * in the chats it talks in: the newest 200 per chat, at most 7 days, in the private store (`telegram.keepHistory`, on by default;
 * off: nothing is written and the file is emptied, and only the last messages stay in memory for a retry until Control restarts).
 * This is the same content the conversation's own record already keeps (session events), and strangers' messages are never kept
 * (as ChatSightings keeps only their names). Files are kept as Telegram file ids and fetched again with getFile when asked for.
 */

const User=z.object({id:z.number().int(),is_bot:z.boolean().optional(),first_name:z.string().max(200).optional(),last_name:z.string().max(200).optional(),username:z.string().max(100).optional()}).loose();
const FileRef=z.object({file_id:z.string().max(300),file_size:z.number().int().optional()}).loose();
/** What is kept of a received message: enough to show it, to fetch its files and to hand it to the agent again. */
export const KeptMessage=z.object({
 message_id:z.number().int(),from:User.optional(),chat:z.object({id:z.number().int(),type:z.string().max(40),title:z.string().max(300).optional()}).loose(),date:z.number().optional(),
 text:z.string().max(40000).optional(),caption:z.string().max(5000).optional(),
 entities:z.array(z.unknown()).max(200).optional(),caption_entities:z.array(z.unknown()).max(200).optional(),
 photo:z.array(FileRef.extend({width:z.number().optional(),height:z.number().optional()})).max(20).optional(),
 document:FileRef.extend({file_name:z.string().max(300).optional(),mime_type:z.string().max(200).optional()}).optional(),
 voice:FileRef.extend({duration:z.number().optional(),mime_type:z.string().max(200).optional()}).optional(),
 audio:FileRef.extend({duration:z.number().optional(),mime_type:z.string().max(200).optional(),file_name:z.string().max(300).optional()}).optional(),
 video:FileRef.extend({mime_type:z.string().max(200).optional(),file_name:z.string().max(300).optional()}).optional(),
 reply_to_message:z.object({message_id:z.number().int()}).loose().optional(),
 message_thread_id:z.number().int().optional(),is_topic_message:z.boolean().optional(),media_group_id:z.string().max(100).optional(),
});
export type KeptMessage=z.infer<typeof KeptMessage>;
const keep=(value:unknown):KeptMessage|null=>{
 const parsed=KeptMessage.safeParse(value);
 if(!parsed.success)return null;
 // Only the known fields: whatever else Telegram sent is not kept.
 const {reply_to_message,...rest}=parsed.data;
 return {...rest,...reply_to_message?{reply_to_message:{message_id:reply_to_message.message_id}}:{}} as KeptMessage;
};
export const telegramHistoryLimits={perChat:200,maxAgeMs:7*24*3_600_000,chats:100};

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};

export class TelegramHistory {
 #chats=new Map<string,KeptMessage[]>();
 #loaded:Promise<void>|undefined;
 #timer:NodeJS.Timeout|undefined;
 #saving:Promise<unknown>=Promise.resolve();
 #wasOn=true;
 constructor(readonly store:Store,readonly enabled:()=>Promise<boolean>,readonly now:()=>number=Date.now){}
 load(){
  return this.#loaded??=(async()=>{
   if(!await this.enabled()){this.#wasOn=false;return;}
   const text=await this.store.get(telegramHistoryFile).catch(()=>undefined);
   const raw=z.record(z.string(),z.array(z.unknown()).max(telegramHistoryLimits.perChat)).catch({}).parse(text===undefined?{}:(()=>{try{return JSON.parse(text) as unknown;}catch{return {};}})());
   for(const [chatId,items] of Object.entries(raw))this.#chats.set(chatId,items.flatMap(item=>{const kept=keep(item);return kept?[kept]:[];}));
  })();
 }
 #prune(){
  const now=this.now();
  for(const [chatId,items] of this.#chats){
   const fresh=items.filter(item=>item.date===undefined||now-item.date*1000<telegramHistoryLimits.maxAgeMs).slice(-telegramHistoryLimits.perChat);
   if(fresh.length)this.#chats.set(chatId,fresh);else this.#chats.delete(chatId);
  }
  while(this.#chats.size>telegramHistoryLimits.chats)this.#chats.delete(this.#chats.keys().next().value!);
 }
 /** Whether keeping is on now; switching it off empties the file (and memory keeps only the newest few for a retry). */
 async #on(){
  const on=await this.enabled();
  if(!on&&this.#wasOn){
   for(const [chatId,items] of this.#chats)this.#chats.set(chatId,items.slice(-10));
   this.#saving=this.#saving.then(()=>this.store.set(telegramHistoryFile,'{}')).catch(()=>undefined);
  }
  this.#wasOn=on;
  return on;
 }
 /** A message received from an allowed user in a chat the bot talks in. */
 record(message:unknown){
  const kept=keep(message);
  if(!kept)return;
  void this.load().then(async()=>{
   const chatId=String(kept.chat.id),items=this.#chats.get(chatId)??[];
   this.#chats.delete(chatId);
   this.#chats.set(chatId,[...items.filter(item=>item.message_id!==kept.message_id),kept].sort((a,b)=>a.message_id-b.message_id));
   this.#prune();
   if(!await this.#on()){for(const [id,list] of this.#chats)this.#chats.set(id,list.slice(-10));return;}
   this.#schedule();
  }).catch(()=>undefined);
 }
 #schedule(){
  if(this.#timer)return;
  this.#timer=setTimeout(()=>{this.#timer=undefined;this.#write();},250);
  this.#timer.unref?.();
 }
 #write(){this.#saving=this.#saving.then(()=>this.store.set(telegramHistoryFile,JSON.stringify(Object.fromEntries(this.#chats)))).catch(()=>undefined);}
 async flush(){if(this.#timer){clearTimeout(this.#timer);this.#timer=undefined;if(this.#wasOn)this.#write();}await this.#saving;}
 /** A kept message, and the other pictures of its album. */
 async get(chatId:string,messageId:string):Promise<KeptMessage[]>{
  await this.load();
  const items=this.#chats.get(chatId)??[],found=items.find(item=>String(item.message_id)===messageId);
  if(!found)return [];
  return found.media_group_id?items.filter(item=>item.media_group_id===found.media_group_id):[found];
 }
 /** Messages of a chat (of its topic, when given) for chat_history; refused while keeping is off. */
 async read(place:ChatPlace,query:ChatHistoryQuery):Promise<KeptMessage[]>{
  await this.load();
  if(!await this.#on())throw new Error('Telegram 기록 보관이 꺼져 있습니다(telegram.keepHistory). 소유자가 켜야 읽을 수 있습니다.');
  this.#prune();
  const all=(this.#chats.get(place.chatId)??[]).filter(item=>place.threadId===undefined||String(item.message_thread_id??'')===place.threadId);
  const limit=Math.max(1,Math.min(100,query.limit));
  if(query.before)return all.filter(item=>item.message_id<Number(query.before)).slice(-limit);
  if(query.after)return all.filter(item=>item.message_id>Number(query.after)).slice(0,limit);
  if(query.around){
   const at=all.findIndex(item=>item.message_id>=Number(query.around));
   const center=at<0?all.length:at,start=Math.max(0,center-Math.floor(limit/2));
   return all.slice(start,start+limit);
  }
  return all.slice(-limit);
 }
}

const nameOf=(user:KeptMessage['from'])=>user?[user.first_name,user.last_name].filter(Boolean).join(' ')||(user.username?'@'+user.username:String(user.id)):'?';
function attachmentsOf(message:KeptMessage):(ChatHistoryAttachment&{fileId:string;kind:'photo'|'file'|'audio'})[]{
 const list:(ChatHistoryAttachment&{fileId:string;kind:'photo'|'file'|'audio'})[]=[];
 const photo=message.photo?.length?[...message.photo].sort((a,b)=>(b.file_size??b.width??0)-(a.file_size??a.width??0)).find(size=>(size.file_size??0)<=nativeAttachmentLimits.bytes)??message.photo[message.photo.length-1]!:undefined;
 if(photo)list.push({name:'photo-'+message.message_id+'.jpg',type:'image/jpeg',size:photo.file_size??null,fileId:photo.file_id,kind:'photo'});
 if(message.document)list.push({name:message.document.file_name??'file',type:message.document.mime_type??null,size:message.document.file_size??null,fileId:message.document.file_id,kind:'file'});
 if(message.voice)list.push({name:'voice-'+message.message_id+'.ogg',type:message.voice.mime_type??'audio/ogg',size:message.voice.file_size??null,fileId:message.voice.file_id,kind:'audio'});
 if(message.audio)list.push({name:message.audio.file_name??'audio',type:message.audio.mime_type??null,size:message.audio.file_size??null,fileId:message.audio.file_id,kind:'audio'});
 if(message.video)list.push({name:message.video.file_name??'video-'+message.message_id+'.mp4',type:message.video.mime_type??'video/mp4',size:message.video.file_size??null,fileId:message.video.file_id,kind:'file'});
 return list;
}

/** What the Telegram history needs from the channel's live connection. */
export interface TelegramHistoryHost {
 down():string|null;
 botId():number|null;
 allowedGroup(chatId:string):boolean;
 /** getFile, then the file's bytes within `limit` (null when bigger). */
 download(fileId:string,limit:number,signal?:AbortSignal):Promise<Buffer|null>;
}

export class TelegramHistorySource implements ChatHistorySource {
 readonly platform='telegram' as const;
 constructor(readonly history:TelegramHistory,readonly host:TelegramHistoryHost){}
 unavailable(){return this.host.down();}
 validChat(chatId:string,threadId?:string){return /^-?\d{1,20}$/.test(chatId)&&(threadId===undefined||/^\d{1,12}$/.test(threadId));}
 validMessage(messageId:string){return /^\d{1,12}$/.test(messageId);}
 allowedChannel(chatId:string){return chatId.startsWith('-')&&this.host.allowedGroup(chatId);}
 isDm(chatId:string){return !chatId.startsWith('-');}
 /** A Telegram user's direct chat has the user's own id. */
 async dmOf(userId:string){return /^\d{1,20}$/.test(userId)?userId:null;}
 toMessage(message:KeptMessage):ChatHistoryMessage{
  const botId=this.host.botId();
  return {id:String(message.message_id),authorId:String(message.from?.id??''),authorName:nameOf(message.from),bot:!!message.from?.is_bot,self:botId!==null&&message.from?.id===botId,
   at:(message.date??0)*1000,text:message.text??message.caption??'',replyTo:message.reply_to_message?String(message.reply_to_message.message_id):null,
   attachments:attachmentsOf(message).map(({name,type,size})=>({name,type,size}))};
 }
 async read(place:ChatPlace,query:ChatHistoryQuery){
  const items=await this.history.read(place,query);
  return {messages:items.map(item=>this.toMessage(item)),note:'Telegram은 기록을 읽는 API가 없어 AgentOS가 받은 허용 사용자의 메시지만 보여 줍니다(봇의 답변과 다른 사람의 메시지는 없음, 최근 200개·7일).'};
 }
 async files(place:ChatPlace,messageId:string,signal?:AbortSignal){
  const [message]=(await this.history.get(place.chatId,messageId)).filter(item=>String(item.message_id)===messageId);
  if(!message)throw new Error('AgentOS가 보관한 Telegram 메시지 중에 '+messageId+'이(가) 없습니다(기록 보관이 꺼져 있거나 7일이 지났을 수 있습니다).');
  const files:IncomingAttachment[]=[],skipped:string[]=[];
  for(const file of attachmentsOf(message)){
   const picture=file.kind==='photo'||(nativeImageTypes as readonly string[]).includes((file.type??'').toLowerCase());
   // getFile hands out files of up to 20 MB (https://core.telegram.org/bots/api#getfile).
   const limit=picture?nativeAttachmentLimits.bytes:nativeAttachmentLimits.fileBytes;
   if(file.size!==null&&file.size>limit){skipped.push(file.name+': '+(picture?'사진은 5MB':'파일은 20MB')+'까지 받습니다.');continue;}
   try{
    const data=await this.host.download(file.fileId,limit,signal);
    if(!data){skipped.push(file.name+': 너무 커서 받지 않았습니다.');continue;}
    files.push({name:file.name,mimeType:file.type??'',data});
   }catch{signal?.throwIfAborted();skipped.push(file.name+': Telegram에서 내려받지 못했습니다.');}
  }
  return {message:this.toMessage(message),files,skipped};
 }
}
