import {z} from 'zod';
import {nativeAttachmentLimits,nativeImageTypes} from '@agent-os/contracts/native-agent';
import type {ChatHistoryMessage,ChatHistoryQuery,ChatHistorySource,ChatPlace} from './chat-history.ts';
import type {IncomingAttachment} from './native-attachments.ts';
import {catchUpLimits,compareIds,pickCatchUp,type ChatCatchUpLog} from './chat-retry.ts';

/*
 * Slack's message history for chat_history, retries and the catch-up after a lost socket (slack-channel.ts wires it):
 *
 * - conversations.history {channel, latest, oldest, inclusive, limit}: newest first, needs channels:history / groups:history /
 *   im:history / mpim:history for the conversation's type — https://docs.slack.dev/reference/methods/conversations.history .
 *   conversations.replies {channel, ts, latest, oldest, inclusive, limit}: a thread, its parent first —
 *   https://docs.slack.dev/reference/methods/conversations.replies . The app manifest the settings show (slack-settings.tsx) already
 *   asks for channels:history, groups:history and im:history.
 * - Apps installed outside the Slack Marketplace since 2025-05-29 get Tier 1 for both (one request a minute) and at most 15 messages
 *   a request (same pages); 429 waits out Retry-After (slack-channel.ts). A short page is said so in the result.
 * - Files: url_private(_download) with the bot token, only to Slack's file host (slack-channel.ts #download).
 */

const tsPattern=/^\d{1,12}\.\d{1,8}$/;
const SlackFile=z.object({id:z.string().max(40),name:z.string().max(300).optional(),title:z.string().max(300).optional(),mimetype:z.string().max(200).optional(),filetype:z.string().max(50).optional(),size:z.number().optional(),
 url_private:z.string().max(3000).optional(),url_private_download:z.string().max(3000).optional(),mode:z.string().max(50).optional(),is_external:z.boolean().optional()}).loose();
export const SlackHistoryMessage=z.object({type:z.string().max(40).optional(),subtype:z.string().max(60).optional(),user:z.string().max(40).optional(),bot_id:z.string().max(40).optional(),username:z.string().max(100).optional(),
 text:z.string().max(40000).default(''),ts:z.string().regex(tsPattern),thread_ts:z.string().regex(tsPattern).optional(),files:z.array(SlackFile).max(20).optional(),bot_profile:z.object({name:z.string().max(100).optional()}).loose().optional()}).loose();
export type SlackHistoryMessage=z.infer<typeof SlackHistoryMessage>;
const Page=z.object({messages:z.array(z.unknown()).max(1000).default([]),has_more:z.boolean().optional()}).loose();

export interface SlackHistoryHost {
 down():string|null;
 botUserId():string|null;botId():string|null;
 api(method:string,params:Record<string,unknown>,signal?:AbortSignal):Promise<Record<string,unknown>>;
 person(userId:string):Promise<{name:string}>;
 allowedChannel(chatId:string):boolean;
 dmOf(userId:string):Promise<string|null>;
 /** A Slack-hosted file within `limit` bytes (null when bigger). */
 download(url:string,limit:number):Promise<Buffer|null>;
 /** Plain text of a Slack message (mentions and links in words). */
 plain(text:string):string;
}

export class SlackHistory implements ChatHistorySource {
 readonly platform='slack' as const;
 constructor(readonly host:SlackHistoryHost){}
 unavailable(){return this.host.down();}
 validChat(chatId:string,threadId?:string){return /^[CGD][A-Z0-9]{2,20}$/.test(chatId)&&(threadId===undefined||tsPattern.test(threadId));}
 validMessage(messageId:string){return tsPattern.test(messageId);}
 allowedChannel(chatId:string){return !chatId.startsWith('D')&&this.host.allowedChannel(chatId);}
 isDm(chatId:string){return chatId.startsWith('D');}
 dmOf(userId:string){return this.host.dmOf(userId);}

 /** One request: a thread (replies) or the conversation (history), as raw and parsed messages, oldest first. */
 async page(place:ChatPlace,params:{limit:number;latest?:string;oldest?:string;inclusive?:boolean},signal?:AbortSignal){
  const thread=place.threadId;
  const data=await this.host.api(thread?'conversations.replies':'conversations.history',{channel:place.chatId,...thread?{ts:thread}:{},limit:Math.min(100,Math.max(1,params.limit)),...params.latest?{latest:params.latest}:{},...params.oldest?{oldest:params.oldest}:{},...params.inclusive?{inclusive:true}:{}},signal);
  const page=Page.parse(data);
  const items=page.messages.flatMap(item=>{const parsed=SlackHistoryMessage.safeParse(item);return parsed.success?[{raw:item,message:parsed.data}]:[];}).sort((a,b)=>compareIds(a.message.ts,b.message.ts));
  return {items,more:page.has_more===true};
 }

 async toMessages(messages:readonly SlackHistoryMessage[]):Promise<ChatHistoryMessage[]>{
  const users=[...new Set(messages.flatMap(item=>item.user&&!item.bot_id?[item.user]:[]))];
  const names=new Map(await Promise.all(users.map(async id=>[id,(await this.host.person(id).catch(()=>({name:id}))).name] as const)));
  const botUser=this.host.botUserId(),botId=this.host.botId();
  return messages.map(item=>{
   const self=!!botUser&&item.user===botUser||!!botId&&item.bot_id===botId;
   return {id:item.ts,authorId:item.user??item.bot_id??'',authorName:item.user?names.get(item.user)??item.user:item.bot_profile?.name??item.username??'bot',bot:!!item.bot_id||item.subtype==='bot_message',self,
    at:Math.round(Number(item.ts)*1000),text:this.host.plain(item.text),replyTo:item.thread_ts&&item.thread_ts!==item.ts?item.thread_ts:null,
    attachments:(item.files??[]).map(file=>({name:file.name??file.title??'file',type:file.mimetype??null,size:file.size??null}))};
  });
 }

 async read(place:ChatPlace,query:ChatHistoryQuery,signal?:AbortSignal){
  const limit=query.limit;
  let items:Awaited<ReturnType<SlackHistory['page']>>['items'],more=false;
  if(query.around){
   const half=Math.max(1,Math.ceil(limit/2));
   const [older,newer]=[await this.page(place,{limit:half,latest:query.around,inclusive:true},signal),await this.page(place,{limit:Math.max(1,limit-half),oldest:query.around},signal)];
   items=[...older.items,...newer.items.filter(item=>!older.items.some(other=>other.message.ts===item.message.ts))];more=older.more||newer.more;
  }else{
   const page=await this.page(place,{limit,...query.before?{latest:query.before}:{},...query.after?{oldest:query.after}:{}},signal);
   items=page.items;more=page.more;
  }
  // A thread's parent comes first in every replies page: it is shown only when it belongs to the range asked for.
  if(place.threadId&&(query.after||query.before))items=items.filter(item=>(!query.after||compareIds(item.message.ts,query.after)>0)&&(!query.before||compareIds(item.message.ts,query.before)<0));
  const note=more&&items.length<limit?'Slack이 '+items.length+'개만 돌려주었습니다(마켓플레이스 밖 앱은 한 번에 15개, 분당 1회로 제한될 수 있습니다). 더 보려면 before/after로 이어서 읽으세요.':undefined;
  return {messages:await this.toMessages(items.map(item=>item.message)),note};
 }

 /** One message (also a thread reply), raw and parsed; undefined when Slack does not return it. */
 async message(place:ChatPlace,messageId:string,signal?:AbortSignal){
  const exact={limit:1,latest:messageId,oldest:messageId,inclusive:true};
  const tries:ChatPlace[]=[...place.threadId&&place.threadId!==messageId?[{chatId:place.chatId,threadId:place.threadId}]:[],{chatId:place.chatId}];
  for(const where of tries){
   const {items}=await this.page(where,{...exact,limit:where.threadId?2:1},signal);
   const found=items.find(item=>item.message.ts===messageId);
   if(found)return found;
  }
  return undefined;
 }

 async files(place:ChatPlace,messageId:string,signal?:AbortSignal){
  const found=await this.message(place,messageId,signal);
  if(!found)throw new Error('Slack에서 메시지 '+messageId+'을(를) 찾지 못했습니다.');
  const files:IncomingAttachment[]=[],skipped:string[]=[];
  for(const file of found.message.files??[]){
   const name=(file.name??file.title??'file').replace(/\s+/g,' ').slice(0,80);
   if(file.mode==='external'||file.is_external||file.filetype==='remote'){skipped.push(name+': Slack 밖에 있는 파일이라 읽지 않았습니다.');continue;}
   const type=(file.mimetype??'').toLowerCase(),picture=(nativeImageTypes as readonly string[]).includes(type);
   const limit=picture?nativeAttachmentLimits.bytes:nativeAttachmentLimits.fileBytes;
   if(files.length>=nativeAttachmentLimits.perMessage){skipped.push(name+': 한 번에 '+nativeAttachmentLimits.perMessage+'개까지 받습니다.');continue;}
   if(file.size!==undefined&&file.size>limit){skipped.push(name+': '+(picture?'사진은 5MB':'파일은 20MB')+'까지 받습니다.');continue;}
   const url=file.url_private_download??file.url_private;
   if(!url){skipped.push(name+': 내려받을 주소가 없습니다.');continue;}
   try{
    const data=await this.host.download(url,limit);
    if(!data){skipped.push(name+': 너무 커서 받지 않았습니다.');continue;}
    files.push({name:file.name??'file',mimeType:type,data});
   }catch{signal?.throwIfAborted();skipped.push(name+': Slack에서 내려받지 못했습니다 (files:read 권한을 확인하세요).');}
  }
  const [message]=await this.toMessages([found.message]);
  return {message:message!,files,skipped};
 }
}

/**
 * What each chat with a read mark got after it (newest 20 chats; top-level messages only, thread replies are not in
 * conversations.history), handed to `deliver` one after another: from allowed users, not handled yet, at most 30 minutes old, at most
 * five per chat. Returns how many were handed over.
 */
export async function slackCatchUp(history:SlackHistory,log:ChatCatchUpLog,options:{allowedUser:(userId:string)=>boolean;now:number;deliver:(raw:unknown,chat:{chatId:string;dm:boolean})=>Promise<void>;signal:AbortSignal;windowMs?:number;perChat?:number;onError?:(message:string)=>void}):Promise<number>{
 await log.load();
 let handed=0;
 for(const chat of await log.chats(catchUpLimits.chats)){
  options.signal.throwIfAborted();
  if(options.now-chat.at>7*24*3_600_000)continue;
  let items:Awaited<ReturnType<SlackHistory['page']>>['items'];
  try{items=(await history.page({chatId:chat.chatId},{limit:15,oldest:chat.last},options.signal)).items;}
  catch(error){options.signal.throwIfAborted();options.onError?.('Slack 채널 '+chat.chatId+'의 놓친 메시지를 읽지 못했습니다: '+(error instanceof Error?error.message:String(error)));continue;}
  const picked=pickCatchUp(items,{id:item=>item.message.ts,at:item=>Math.round(Number(item.message.ts)*1000),now:options.now,windowMs:options.windowMs,limit:options.perChat,handled:id=>log.has(chat.chatId,id),
   eligible:item=>!!item.message.user&&!item.message.bot_id&&(!item.message.subtype||item.message.subtype==='file_share'||item.message.subtype==='thread_broadcast')&&options.allowedUser(item.message.user)});
  for(const item of picked){options.signal.throwIfAborted();await options.deliver(item.raw,chat);handed++;}
  const newest=items.map(item=>item.message.ts).sort(compareIds).at(-1);
  if(newest)await log.passed(chat.chatId,newest);
 }
 return handed;
}
