import {automationApprovalChoices as approvalChoices,automationApprovalHint} from '@agent-os/contracts/automation-approval';
import {isQuietCompletion} from '@agent-os/contracts/native-wake';
import {DeferredWake,type NativeOutsideMessage} from './native-channel-mirror.ts';
import {channelDeadline} from './channel-deadline.ts';
import {deliveryDraft,DeliveryMessageMissing,type DeliveryRoute} from './channel-delivery.ts';
import {safety} from './safety-runtime.ts';
import {guestSessionKey} from './channel-guest.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import type {PrivateStore} from './config.ts';
import {AppError} from '@agent-os/contracts';
import {steeredAck} from '@agent-os/contracts/native-activity';
import {impactLine} from '@agent-os/contracts/approval-summary';
import {answeredCardTail} from '@agent-os/contracts/tool-permissions';
import {isSideCommand,parseNativeCommand,type NativeEvent,type NativeOrigin,NativeQuestion,type NativeQuestionCall,type NativeRunState} from '@agent-os/contracts/native-agent';
import type {NativeChatPlatform,NativeChatSighting} from '@agent-os/contracts/native-chat-channels';
import {RunStatusSource} from './run-status-source.ts';
import type {NativeAskResolution,NativeChannelGateway,NativeCompletion} from './native-channel.ts';
import type {IncomingAttachment} from './native-attachments.ts';
import {documentsOnlyMessage} from './native-documents.ts';
import {activeChildren,activityIcons,clip,InterimBatcher,InterimReplies,oneLine,renderLive,RunFold,stateLine,statusSubtext,type ChildLink,type InterimReply} from './discord-live.ts';
import {balanceFences,clipFenced,boxTables} from './discord-tables.ts';
import {answerText,callFileName,escapeFence,newAskToken,typedAnswerText} from './discord-ask.ts';
import {answeredAnswerNote,closedAnswerNote,singleAnswerQuestion} from './native-ask.ts';
import {chatAnswerShown} from './native-chat-answer.ts';
import {clipTitle,taskTitle} from './native-title.ts';
import {parsePairingCommand,runPairingCommand,type ChannelPairing} from './channel-pairing.ts';
import {parseRetryCommand,type ChatFailures} from './chat-retry.ts';

/*
 * What the Telegram and Slack channels (telegram-channel.ts, slack-channel.ts) share: the conversation logic of a chat channel
 * (side commands, /stop, pictures, the run's live view, the final answer, ask_user, state reactions) behind a small transport
 * interface, plus text helpers. Discord keeps its own implementation (discord-channel.ts); the pure helpers it exports (RunFold,
 * renderLive, the table and fence helpers, the ask texts) are reused here as they are, and the rest is written anew for these
 * channels rather than moved out of Discord.
 *
 * Telegram and Slack conversations are stored like Discord ones: session channel 'discord' (the database only knows console and
 * discord) with the external ref 'telegram:<chat>[:<topic>]' or 'slack:<channel>[:<thread_ts>]', and an origin whose
 * `platform` says which one it is; the requester of their runs is a 'telegram'/'slack' user with that platform's manager flag.
 */

/**
 * One settings operation at a time (save, start, pairing): each waits for the one before, and a failed one does not stop the next.
 * `idle()` resolves when everything queued so far has finished.
 */
export class SerialQueue {
 #tail:Promise<unknown>=Promise.resolve();
 run<T>(work:()=>Promise<T>):Promise<T>{const operation=this.#tail.then(work);this.#tail=operation.catch(()=>{});return operation;}
 idle():Promise<unknown>{return this.#tail;}
}
/** The connection state as the settings test shows it ("지금 상태: 연결됨"). */
export const connectionStateLabels={off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'} as const;
/** "<Platform> 연결 설정을 확인하세요: …" with the first three problems of a settings check. */
export function settingsProblem(platform:string,error:z.ZodError):string{
 return platform+' 연결 설정을 확인하세요: '+error.issues.slice(0,3).map(issue=>(issue.path.join('.')||'값')+' '+issue.message).join('; ');
}
/** The saved manager ids of a channel (`native-<platform>-managers.json`): none when the file is missing, cannot be read or is not a list of ids. */
export async function savedManagers(store:Pick<PrivateStore,'get'>,file:string):Promise<string[]>{
 return z.array(z.string()).max(20).catch([]).parse(await store.get(file).then(text=>text===undefined?[]:JSON.parse(text) as unknown,()=>[]));
}
/** Allowed users who are also managers must be allowed; a stray manager is refused with the ids. */
export function managerProblem(allowed:readonly string[],managers:readonly string[]):string|null{
 const stray=managers.filter(id=>!allowed.includes(id));
 return stray.length?'관리자는 허용된 사용자여야 합니다. 허용 목록에 없는 관리자: '+[...new Set(stray)].join(', '):null;
}
/**
 * Removes every secret from a text that may reach a chat, a log or a status: these values, and every other known secret value
 * (channel tokens registered with safety-runtime.ts; docs/guest-safety.md §5.2 exact match). Nothing else changes, as before.
 */
export function redactor(secrets:readonly (string|undefined)[]){
 const list=secrets.filter((item):item is string=>!!item&&item.length>=8);
 safety.registerSecrets(list);
 return (value:string)=>safety.maskExact(list.reduce((text,secret)=>text.replaceAll(secret,'[삭제됨]'),value));
}

// ---------------------------------------------------------------------------------------------------------------------------
// Splitting and formatting. The agent writes Markdown (as for Discord); each channel gets it in its own markup.

const fence=/^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)/gm;
/**
 * Splits Markdown into messages of at most `max` characters: tables become text tables (as for Discord), whole code blocks stay
 * together when they fit, and a code block cut by a split is closed and opened again in the next message.
 */
export function chunkMarkdown(text:string,max:number):string[]{
 // Room for the fence a split closes and reopens.
 const room=Math.max(50,max-40);
 const chunks=[...balanceFences(rawChunks(boxTables(text),room))].filter(item=>item.trim());
 return chunks.length?chunks:['…'];
}
function* rawChunks(text:string,max:number){
 const fences=text.matchAll(new RegExp(fence.source,'gm'));
 let marker=fences.next().value;
 let open:string|undefined;
 let start=0;
 while(start<text.length){
  let end=start,lastLine=start,lastSpace=start,lastSafe=start;
  while(end<text.length&&end-start<max){
   if(marker?.index===end){
    const token=marker[1]!;
    if(!open){lastSafe=end;open=token;}
    else if(token[0]===open[0]&&token.length>=open.length&&!marker[2]!.trim())open=undefined;
    marker=fences.next().value;
   }
   const cp=text.codePointAt(end)!;
   const next=end+(cp>0xffff?2:1);
   if(next-start>max)break;
   end=next;
   if(!open){if(cp===10)lastLine=end;else if(cp===32||cp===9)lastSpace=end;}
  }
  const split=end===text.length?end:open?Math.max(lastSafe,lastLine,lastSpace):lastLine>start?lastLine:lastSpace;
  if(split>start&&split<end){yield text.slice(start,split);start=split;}
  else{yield text.slice(start,end);start=end;}
 }
}

const html=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const attr=(value:string)=>html(value).replaceAll('"','&quot;');
const link=/^\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]{1,2000})\)/;
/**
 * Inline Markdown as `open(tag)`/`close(tag)` markup: `code`, **bold**, ~~strike~~, *italic* or _italic_, [links](https://…) and
 * backslash escapes. Unmatched markers stay as text.
 */
function inline(src:string,out:{text:(value:string)=>string;code:(value:string)=>string;wrap:(kind:'b'|'i'|'s',inner:string)=>string;link:(label:string,url:string)=>string}):string{
 let result='',i=0;
 const word=(c:string|undefined)=>!!c&&/[\p{L}\p{N}]/u.test(c);
 while(i<src.length){
  const c=src[i]!;
  if(c==='\\'&&i+1<src.length&&/[`*_~|>#\\[\]()-]/.test(src[i+1]!)){result+=out.text(src[i+1]!);i+=2;continue;}
  if(c==='`'){const end=src.indexOf('`',i+1);if(end>i+1){result+=out.code(src.slice(i+1,end));i=end+1;continue;}}
  if(src.startsWith('**',i)){const end=src.indexOf('**',i+2);if(end>i+2){result+=out.wrap('b',inline(src.slice(i+2,end),out));i=end+2;continue;}}
  if(src.startsWith('~~',i)){const end=src.indexOf('~~',i+2);if(end>i+2){result+=out.wrap('s',inline(src.slice(i+2,end),out));i=end+2;continue;}}
  if(c==='['){const match=link.exec(src.slice(i));if(match){result+=out.link(inline(match[1]!,out),match[2]!);i+=match[0].length;continue;}}
  if((c==='*'||c==='_')&&src[i+1]!==c&&src[i+1]&&src[i+1]!==' '&&!(c==='_'&&word(src[i-1]))){
   let end=i+1;
   while((end=src.indexOf(c,end+1))>0){if(src[end-1]!==' '&&src[end+1]!==c&&!(c==='_'&&word(src[end+1])))break;}
   if(end>i+1){result+=out.wrap('i',inline(src.slice(i+1,end),out));i=end+1;continue;}
  }
  result+=out.text(c);i++;
 }
 return result;
}

/**
 * Markdown (as the agent writes it for Discord) as Telegram HTML: code blocks as <pre>, quotes as <blockquote>, headings bold,
 * "-# " small print italic. Always well-formed: every tag opened here is closed here, and all other text is escaped.
 */
export function telegramHtml(markdown:string):string{
 const out={text:html,code:(value:string)=>'<code>'+html(value)+'</code>',wrap:(kind:'b'|'i'|'s',inner:string)=>'<'+kind+'>'+inner+'</'+kind+'>',link:(label:string,url:string)=>'<a href="'+attr(url)+'">'+label+'</a>'};
 const lines=markdown.split('\n'),result:string[]=[];
 let code:string[]|null=null,language='',marker='',quote:string[]=[];
 const endQuote=()=>{if(quote.length){result.push('<blockquote>'+quote.join('\n')+'</blockquote>');quote=[];}};
 for(const line of lines){
  const opener=/^[ \t]{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
  if(code){
   if(opener&&opener[1]![0]===marker[0]&&opener[1]!.length>=marker.length&&!opener[2]){result.push('<pre>'+(language?'<code class="language-'+language+'">':'<code>')+html(code.join('\n'))+'</code></pre>');code=null;}
   else code.push(line);
   continue;
  }
  if(opener){endQuote();code=[];marker=opener[1]!;language=/^[\w+-]{1,30}$/.test(opener[2]!)?opener[2]!:'';continue;}
  const quoted=/^>\s?(.*)$/.exec(line);
  if(quoted){quote.push(inline(quoted[1]!,out));continue;}
  endQuote();
  const small=/^-#\s+(.*)$/.exec(line),heading=/^#{1,6}\s+(.*)$/.exec(line),bullet=/^(\s*)[-*]\s+(.*)$/.exec(line);
  if(small)result.push('<i>'+inline(small[1]!,out)+'</i>');
  else if(heading)result.push('<b>'+inline(heading[1]!,out)+'</b>');
  else if(bullet)result.push(bullet[1]!+'• '+inline(bullet[2]!,out));
  else result.push(inline(line,out));
 }
 endQuote();
 // A code block the text left open is still shown as code.
 if(code)result.push('<pre><code>'+html(code.join('\n'))+'</code></pre>');
 return result.join('\n');
}

const slackText=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
/** Markdown as Slack mrkdwn: *bold*, _italic_, ~strike~, <url|label>, ``` blocks without a language; &, < and > escaped. */
export function slackMrkdwn(markdown:string):string{
 const out={text:slackText,code:(value:string)=>'`'+slackText(value)+'`',wrap:(kind:'b'|'i'|'s',inner:string)=>({b:'*',i:'_',s:'~'}[kind])+inner+({b:'*',i:'_',s:'~'}[kind]),link:(label:string,url:string)=>'<'+url.replace(/[<>|]/g,encodeURIComponent)+'|'+label.replace(/[<>|]/g,'')+'>'};
 const result:string[]=[];
 let code=false;
 for(const line of markdown.split('\n')){
  const opener=/^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
  if(opener){result.push('```');code=!code;continue;}
  if(code){result.push(slackText(line));continue;}
  const quoted=/^>\s?(.*)$/.exec(line),small=/^-#\s+(.*)$/.exec(line),heading=/^#{1,6}\s+(.*)$/.exec(line),bullet=/^(\s*)[-*]\s+(.*)$/.exec(line);
  if(quoted)result.push('>'+inline(quoted[1]!,out));
  else if(small)result.push('_'+inline(small[1]!,out)+'_');
  else if(heading)result.push('*'+inline(heading[1]!,out)+'*');
  else if(bullet)result.push(bullet[1]!+'• '+inline(bullet[2]!,out));
  else result.push(inline(line,out));
 }
 if(code)result.push('```');
 return result.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------------
// Rate limits.

/**
 * Requests for one chat, one after another: at least `gapMs` apart and, with a window, at most `window.limit` within any
 * `window.ms` (Telegram allows about one message per second in a chat and twenty per minute in a group; Slack about one per
 * second per channel). Live views coalesce, so a slow lane only skips intermediate views.
 */
export class ChatLane {
 #normal:(()=>Promise<void>)[]=[];
 #final:(()=>Promise<void>)[]=[];
 #last=0;
 #times:number[]=[];
 #pending=new Set<Promise<unknown>>();
 #running=false;
 constructor(readonly gapMs:number,readonly signal:AbortSignal,readonly window?:{limit:number;ms:number}|undefined,readonly deadlineMs=20_000){}
 run<T>(task:()=>Promise<T>,priority:'normal'|'final'='normal'):Promise<T>{
  const next=new Promise<T>((resolve,reject)=>{
   (priority==='final'?this.#final:this.#normal).push(async()=>{
    try{resolve(await channelDeadline(this.deadlineMs,this.signal,task));}catch(error){reject(error);}
   });
  });
  this.#pending.add(next);
  const settled=()=>{this.#pending.delete(next);};void next.then(settled,settled);
  if(!this.#running){this.#running=true;void this.#drain();}
  return next;
 }
 async #drain(){
  while(this.#final.length||this.#normal.length){
   if(!this.signal.aborted){
    const now=Date.now();
    this.#times=this.#times.filter(at=>now-at<(this.window?.ms??0));
    const windowWait=this.window&&this.#times.length>=this.window.limit?this.#times[this.#times.length-this.window.limit]!+this.window.ms-now:0;
    const wait=Math.max(this.#last+this.gapMs-now,windowWait);
    if(wait>0)await delay(wait,undefined,{signal:this.signal}).catch(()=>undefined);
   }
   const task=this.#final.shift()??this.#normal.shift()!;
   await task();this.#last=Date.now();if(this.window&&!this.signal.aborted)this.#times.push(this.#last);
  }
  this.#running=false;
 }
 get busy(){return this.#pending.size>0;}
 get recent(){return this.#times.length;}
 async idle(){await Promise.allSettled([...this.#pending]);}
}

/** A message that follows the newest view (Markdown): views that arrive while one is on its way replace each other. */
export class LiveView {
 id:string|null=null;
 failed=false;
 #shown='';
 #desired='';
 #scheduled=false;
 constructor(readonly io:{send(markdown:string):Promise<string>;edit(id:string,markdown:string):Promise<void>;posted?:(id:string)=>void},readonly lane:ChatLane,readonly limit:number,readonly report:(message:string)=>void){}
 set(markdown:string){
  this.#desired=clipFenced(boxTables(markdown).trim()||'…',this.limit);
  if(this.#scheduled)return;
  this.#scheduled=true;
  void this.lane.run(async()=>{
   this.#scheduled=false;
   const content=this.#desired;
   if(content===this.#shown||this.failed)return;
   if(this.id===null){this.id=await this.io.send(content);this.io.posted?.(this.id);}
   else await this.io.edit(this.id,content);
   this.#shown=content;
  }).catch(error=>{
   this.#scheduled=false;
   if(this.lane.signal.aborted)return;
   if(this.id===null)this.failed=true;
   this.report(error instanceof Error?error.message:'진행 메시지를 갱신하지 못했습니다.');
  });
 }
 async flush(){await this.lane.idle();if(this.#scheduled)await this.lane.idle();}
}

/**
 * Keeps one state reaction per owner message. A state that changes before its request goes out is coalesced (only the newest is
 * sent); `apply` replaces the previous reaction and says whether the platform took it. A refusal stops reactions in that chat
 * (reported once): the conversation then says in words what a reaction would have shown.
 */
export class StateReactions {
 #items=new Map<string,{shown:ReactionState|null;desired:ReactionState|null;scheduled:boolean}>();
 #dead=new Set<string>();
 constructor(readonly options:{apply:(target:ChatTarget,messageId:string,previous:ReactionState|null,next:ReactionState)=>Promise<boolean>;lane:(chatId:string)=>ChatLane;report:(message:string)=>void;signal:()=>AbortSignal}){}
 /** False once the platform refused a reaction in this chat. */
 works(chatId:string){return !this.#dead.has(chatId);}
 set(target:ChatTarget,messageId:string,state:ReactionState){
  if(this.#dead.has(target.chatId)||!messageId)return;
  const key=target.chatId+':'+messageId;
  let item=this.#items.get(key);
  if(!item){item={shown:null,desired:null,scheduled:false};this.#items.set(key,item);if(this.#items.size>500)this.#items.delete(this.#items.keys().next().value!);}
  item.desired=state;
  if(item.scheduled)return;
  item.scheduled=true;
  const entry=item;
  void this.options.lane(target.chatId).run(async()=>{
   entry.scheduled=false;
   const want=entry.desired;
   if(want===null||want===entry.shown||this.#dead.has(target.chatId))return;
   const ok=await this.options.apply(target,messageId,entry.shown,want);
   if(!ok){this.#dead.add(target.chatId);return;}
   entry.shown=want;
  }).catch(()=>{
   entry.scheduled=false;
   if(this.options.signal().aborted)return;
   this.#dead.add(target.chatId);
   this.options.report('반응을 달지 못했습니다. 이 채팅에서는 반응 대신 글로 알립니다.');
  });
 }
 async settled(target:ChatTarget,messageId:string){
  const item=this.#items.get(target.chatId+':'+messageId);
  if(!item)return false;
  try{await this.options.lane(target.chatId).idle();if(item.scheduled)await this.options.lane(target.chatId).idle();}catch{return false;}
  return !this.#dead.has(target.chatId)&&item.shown!==null;
 }
}

// ---------------------------------------------------------------------------------------------------------------------------
// Bot loops.

/**
 * Whether a message comes from something that is not a person: another bot or a webhook (Discord author.bot / webhook_id, Telegram
 * is_bot, Slack bot_id or a bot subtype), or the bot's own message echoed back. Such messages are never answered, so two bots can
 * not keep each other talking.
 */
export function automatedSender(sender:{bot?:boolean|null|undefined;webhook?:unknown;botId?:unknown;subtype?:string|null|undefined;userId?:string|null|undefined;selfId?:string|null|undefined}):boolean{
 return sender.bot===true||!!sender.webhook||!!sender.botId||sender.subtype==='bot_message'||sender.subtype==='bot_add'||(!!sender.userId&&sender.userId===sender.selfId);
}

/**
 * A ceiling on automatic answers in one chat: more than `limit` accepted messages within `ms` (default 8 per 60 s) pauses the chat
 * until the window has room again. `take` says 'ok', 'notice' (the first message over the ceiling: tell the chat once) or 'drop'
 * (stay silent). A person typing fast hits it too, but is told once and can go on a minute later.
 */
export class ReplyBudget {
 #chats=new Map<string,{times:number[];told:boolean}>();
 constructor(readonly limit=8,readonly ms=60_000,readonly now:()=>number=Date.now){}
 take(chatId:string):'ok'|'notice'|'drop'{
  const now=this.now();
  let chat=this.#chats.get(chatId);
  if(!chat){chat={times:[],told:false};this.#chats.set(chatId,chat);if(this.#chats.size>1000)this.#chats.delete(this.#chats.keys().next().value!);}
  chat.times=chat.times.filter(at=>now-at<this.ms);
  if(chat.times.length>=this.limit){if(chat.told)return 'drop';chat.told=true;return 'notice';}
  chat.told=false;
  chat.times.push(now);
  return 'ok';
 }
}
/** Said when a message was appended to the newest queued one because the conversation's queue was full (NativeAccepted.merged). */
export const mergedNotice='📎 대기열이 가득 차서 앞서 대기 중인 메시지에 합쳤습니다. 그 메시지와 함께 한 번에 처리합니다.';
export const loopNotice='이 대화에서 짧은 시간에 자동 응답이 너무 많아 잠시 멈춥니다. 봇끼리 대화가 이어지는 것일 수 있습니다. 1분쯤 뒤에 다시 보내 주세요.';

// ---------------------------------------------------------------------------------------------------------------------------
// Unknown senders.

const Sightings=z.array(z.object({userId:z.string().max(40),name:z.string().max(100),username:z.string().max(100).nullable(),place:z.string().max(200),chatId:z.string().max(40).nullable(),firstSeen:z.string(),lastSeen:z.string(),count:z.number().int().nonnegative()}));
/**
 * People (and chats) the bot refused, by name and place only — never what they wrote — so the owner can allow them from the settings.
 * Kept in a private file, newest 50; a damaged file starts empty.
 */
export class ChatSightings {
 #items:NativeChatSighting[]=[];
 #loaded=false;
 #saving:Promise<unknown>=Promise.resolve();
 constructor(readonly store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},readonly file:string){}
 async load(){
  if(this.#loaded)return;
  this.#items=Sightings.catch([]).parse(await this.store.get(this.file).then(text=>text===undefined?[]:JSON.parse(text) as unknown,()=>[]));
  this.#loaded=true;
 }
 /** Records a refused sender; true when this is the first time they are seen (they may be told their id once). */
 async observe(item:{userId:string;name:string;username?:string|null|undefined;place:string;chatId?:string|null|undefined}):Promise<boolean>{
  await this.load();
  const now=new Date().toISOString(),key=(entry:{userId:string;chatId:string|null})=>entry.userId+'|'+(entry.chatId??'');
  const chatId=item.chatId??null,found=this.#items.find(entry=>key(entry)===key({userId:item.userId,chatId}));
  const next:NativeChatSighting={userId:item.userId.slice(0,40),name:clip(oneLine(item.name)||item.userId,100),username:item.username?clip(item.username,100):null,place:clip(oneLine(item.place),200),chatId,firstSeen:found?.firstSeen??now,lastSeen:now,count:(found?.count??0)+1};
  this.#items=[next,...this.#items.filter(entry=>entry!==found)].slice(0,50);
  this.#saving=this.#saving.then(()=>this.store.set(this.file,JSON.stringify(this.#items))).catch(()=>undefined);
  return !found;
 }
 /** Newest first, without the users (and chats) that are allowed by now. */
 list(allowedUsers:readonly string[],allowedChats:readonly string[]=[]):NativeChatSighting[]{
  return this.#items.filter(item=>item.chatId&&item.userId===item.chatId?!allowedChats.includes(item.chatId):!allowedUsers.includes(item.userId)).map(item=>({...item}));
 }
 flush(){return this.#saving.then(()=>undefined);}
}

// ---------------------------------------------------------------------------------------------------------------------------
// The conversation logic.

/** Where a message came from and where answers go. `ref` is the session's external ref ('telegram:…', 'slack:…'). */
export interface ChatTarget {
 chatId:string;
 /** Telegram forum topic or Slack thread the answers go in. */
 threadId?:string|undefined;
 ref:string;dm:boolean;
 chatName?:string|undefined;teamId?:string|undefined;teamName?:string|undefined;
}
export type ReactionState='read'|'queued'|'working'|'succeeded'|'failed'|'cancelled'|'interrupted';
export const finalReactionState:Record<NativeRunState,ReactionState>={queued:'queued',running:'working',succeeded:'succeeded',failed:'failed',cancelled:'cancelled',interrupted:'interrupted'};
/** A question the agent ended its run on, waiting in a chat. `selected`: the choices ticked so far (several-choice questions). */
export interface PendingChatAsk {requesterId?:string|undefined;token:string;target:ChatTarget;runId:string;question:NativeQuestion;messageId:string|null;selected:number[];
 /** Asked while the run goes on (ask_user, waiting in its call or with wait:false): answered by its buttons only, never closed by a newer question. */live?:boolean|undefined;
 /** The open question it shows (native-async.ts): when that closes without an answer (its run ended), so does the card. */askId?:string|undefined;
 /** The message asking for a typed answer (Telegram ForceReply), whose reply is the answer. */promptId?:string|undefined;
 /** A file posted under the card with the whole call (Telegram). */fileId?:string|undefined}

const SavedChatAsk=z.object({
 requesterId:z.string().optional(),token:z.string(),runId:z.string(),askId:z.string(),question:NativeQuestion,
 target:z.object({chatId:z.string(),threadId:z.string().optional(),ref:z.string(),dm:z.boolean()}),
 messageId:z.string(),selected:z.array(z.number()).max(8),live:z.boolean().optional(),promptId:z.string().optional(),fileId:z.string().optional(),
});

/** What a channel does on its platform; everything here takes Markdown and converts it itself. */
export interface ChatSendOptions {replyTo?:string|undefined;retry?:string|undefined;silent?:boolean;mentionUserId?:string|undefined;signal?:AbortSignal}

export interface ChatTransport {
 readonly platform:Exclude<NativeChatPlatform,'discord'>;
 isManager?(userId:string):boolean;
 /** Longest Markdown chunk of an answer, and of a live view. */
 readonly limits:{message:number;live:number};
 /** The current connection's signal: aborted when the channel reconnects or closes. */
 signal():AbortSignal;
 lane(chatId:string):ChatLane;
 /** `retry`: the owner message a "🔁 다시 시도" button under this message handles again (chat-retry.ts). */
 send(target:ChatTarget,markdown:string,options?:ChatSendOptions):Promise<string>;
 edit(target:ChatTarget,messageId:string,markdown:string,options?:Pick<ChatSendOptions,'retry'|'signal'>):Promise<void>;
 /** Deletes a message the bot sent; without it (or when it fails) a moved live view is cut down to a pointer instead. */
 remove?(target:ChatTarget,messageId:string):Promise<void>;
 /** Puts the state reaction on an owner message (replacing the previous one); never throws. */
 react(target:ChatTarget,messageId:string,state:ReactionState):void;
 /** Whether a state reaction shows on that message once sent (false: say it in words). */
 reacted(target:ChatTarget,messageId:string):Promise<boolean>;
 typing?(target:ChatTarget):Promise<void>;
 readonly typingEveryMs?:number;
 /** Set for a question that belongs in the web console only: the chat gets this generic notice and nothing else, on every path. */
 askNotice?(question:NativeQuestion):string|undefined;
 /** Posts the question with its buttons; returns its message id. */
 postAsk(ask:PendingChatAsk):Promise<string>;
 publishAsk(ask:PendingChatAsk,signal:AbortSignal):Promise<void>;
 /** Shows the question as answered (`answer`), closed (`note`) or, with neither, with its current ticks. */
 updateAsk(ask:PendingChatAsk,change:{answer?:string;note?:string}):Promise<void>;
 redact(text:string):string;
 report(message:string):void;
}
/** A message (or a button answer) for the agent. `key` is set for button answers: no reactions, no side commands. */
export interface ChatIncoming {
 target:ChatTarget;messageId:string;userId:string;userName?:string|undefined;text:string;
 pictures?:IncomingAttachment[];voices?:number;/** How many of `pictures` are documents (PDF, HWP, DOCX…). */documents?:number;skipped?:string[];key?:string|undefined;
 /** Handled again (the retry button, /retry): a new idempotency key, so the agent starts a new run. */
 retry?:string|undefined;
 /** Told once the agent took the message (or it was answered without a run). */
 submitted?:(()=>void)|undefined;
 /** Someone not on the allow list, let in by <platform>.guestAccess: their own session, no commands, a stricter output mask. */
 guest?:boolean|undefined;
}
export type AskAction={kind:'option';index:number}|{kind:'toggle';index:number}|{kind:'select';indexes:number[]}|{kind:'done'}|{kind:'open'}|{kind:'text';value:string};
export const sideHeader='-# 💬 곁가지 답변 · 대화 기록에 남지 않습니다\n';
const maxConcurrent=32;

/** A spawn's task title; a long spawn input is recorded cut short as JSON text (`truncated`). */
function spawnTask(args:Record<string,unknown>){
 if(typeof args.task==='string')return args.task;
 const cut=typeof args.truncated==='string'?/"task"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(args.truncated)?.[1]:undefined;
 return cut?cut.replace(/\\./g,' '):'';
}

export class ChatCore {
 active=0;
 #requesters=new Map<string,string>();
 #asks=new Map<string,PendingChatAsk>();
 #askByRef=new Map<string,string>();
 /** Per run: its state reaction and the owner messages that carry it. */
 #runs=new Map<string,{state:ReactionState;messages:Map<string,{target:ChatTarget;messageId:string}>}>();
 #followed=new Set<string>();
 /** The newest owner message of each followed run: the final answer replies to it. */
 #latest=new Map<string,string>();
 /** Steered owner messages (`chat:message`) the agent already answered with an intermediate reply: they keep their ✅. */
 #answered=new Set<string>();
 /** Runs started from each conversation (ref) that are not finished, for `/stop`. */
 #byRef=new Map<string,Set<string>>();
 readonly budget:ReplyBudget;
 constructor(readonly agent:NativeChannelGateway,readonly transport:ChatTransport,readonly options:{liveTickMs?:number|undefined;askStore?:Pick<PrivateStore,'get'|'setAtomic'>;
  /** `/pairing` for managers (in a direct chat). */pairing?:{service:ChannelPairing;isManager:(userId:string)=>boolean}|undefined;
  /** Ceiling of automatic answers per chat (default 8 per 60 s). */replyLimit?:{limit:number;ms:number}|undefined;
  /** Failed owner messages (kept for the retry button and /retry), and `/retry [message id]` itself (the channel reads the message again). */
  /** Whether messages the agent wrote before its tools go to the chat (agent.interimMessages, channels); on when absent. */interim?:(()=>Promise<boolean>)|undefined;
  failures?:ChatFailures|undefined;retry?:((target:ChatTarget,messageId:string|undefined,user:{id:string;name?:string|undefined})=>Promise<string>)|undefined}={}){
  this.budget=new ReplyBudget(options.replyLimit?.limit,options.replyLimit?.ms);
 }

 /** Runs `job` as one more message being handled, or false when too many are (the caller says so). */
 admit(job:()=>Promise<void>):boolean{
  if(this.active>=maxConcurrent)return false;
  this.active++;
  void job().catch(error=>{if(!this.transport.signal().aborted)this.transport.report(this.transport.redact(error instanceof Error?error.message:'메시지를 처리하지 못했습니다.'));}).finally(()=>{this.active--;});
  return true;
 }
 static busyText='지금 동시에 처리 중인 메시지가 너무 많습니다('+maxConcurrent+'개). 하나가 끝난 뒤 다시 보내 주세요.';
 async idle(timeoutMs=30_000){for(let waited=0;this.active>0&&waited<timeoutMs;waited+=200)await delay(200,undefined,{ref:false});}

 /** Sends Markdown as one or more messages in the chat's lane; the first replies to `replyTo` (and carries the retry button for `retry`). */
 async reply(target:ChatTarget,markdown:string,replyTo?:string,retry?:string,guest=false,silent=false,mentionUserId?:string,priority:'normal'|'final'='normal'){
  const t=this.transport;
  let first=true,id='';
  // Masked before it is split, so a secret never straddles two messages; a guest's answer also loses secret shapes and paths.
  const masked=guest?safety.guestRedact(t.redact(markdown)):t.redact(markdown);
  for(const chunk of chunkMarkdown(masked,t.limits.message)){
   const sent=await t.lane(target.chatId).run(()=>t.send(target,chunk,{replyTo:first?replyTo:undefined,silent:silent||!first,mentionUserId:first?mentionUserId:undefined,...first&&retry?{retry}:{}}),priority);
   if(first)id=sent;
   first=false;
  }
  return id;
 }

 origin(input:ChatIncoming):NativeOrigin{
  const {target}=input,who={...input.userId?{userId:input.userId.slice(0,40)}:{},...input.userName?{userName:clip(input.userName,100)}:{},...input.guest?{guest:true as const}:{}};
  const channelId=(target.chatId+(target.threadId?'/'+target.threadId:'')).slice(0,40);
  if(target.dm)return {kind:'dm',channelId,platform:this.transport.platform,...who};
  return {kind:'guild',channelId,platform:this.transport.platform,...target.chatName?{channelName:clip(target.chatName,100)}:{},...target.teamId?{guildId:target.teamId.slice(0,40)}:{},...target.teamName?{guildName:clip(target.teamName,100)}:{},...who};
 }

 /** Cancels the runs this conversation started that are still going. */
 async stop(target:ChatTarget,everyThread=false):Promise<string>{
  // `everyThread`: also the conversations under this ref (the threads of a Slack channel).
  const runs=[...this.#byRef].filter(([ref])=>ref===target.ref||everyThread&&ref.startsWith(target.ref+':')).flatMap(([,ids])=>[...ids]);
  if(!this.agent.cancel)return '이 채널에서는 작업을 멈출 수 없습니다. 웹 콘솔에서 멈추세요.';
  let stopped=await this.agent.stopChannelWorkers?.(target.ref,everyThread)??0;
  for(const runId of runs){try{await this.agent.cancel(runId);stopped++;}catch{/* already finished */}}
  return stopped?'⏹ 진행 중인 작업 '+stopped+'개를 멈췄습니다.':'멈출 작업이 없습니다.';
 }

 /** Owner messages behind the runs they started, so a failed run's answer offers to handle the message again. */
 #retryable=new Map<string,{messageId:string;userId:string}>();
 /** Runs of guests: their answers and live views are masked once more on the way out (safety.guestRedact). */
 #guestRuns=new Set<string>();
 #fail(input:ChatIncoming,reason:string){
  if(input.key||!input.messageId||!this.options.failures)return false;
  void this.options.failures.record({chatId:input.target.chatId,threadId:input.target.threadId,messageId:input.messageId,userId:input.userId,reason});
  return true;
 }
 async deliver(input:ChatIncoming){
  // Whatever stops the answer on its way (the platform refused it, the connection dropped) is kept for a retry.
  try{await this.#deliver(input);}
  catch(error){this.#fail(input,'전송 실패: '+this.transport.redact(error instanceof Error?error.message:String(error)));throw error;}
 }
 async #deliver(input:ChatIncoming){
  const t=this.transport,signal=t.signal(),{target}=input;
  const text=input.text.trim(),pictures=input.pictures??[],skipped=input.skipped??[],voices=input.voices??0,documents=input.documents??0;
  const reacts=!input.key&&!!input.messageId,guest=input.guest===true;
  const mark=(state:ReactionState)=>{if(reacts)t.react(target,input.messageId,state);};
  const reply=(value:string)=>this.reply(target,value,input.key?undefined:input.messageId||undefined,undefined,guest);
  const interim=(value:string)=>this.reply(target,value,undefined,undefined,guest,true);
  if(text.length>32000){mark('interrupted');await reply('메시지가 너무 깁니다. 32,000자 이하로 줄여서 보내 주세요.');return;}
  // A guest only talks: no /stop, /retry, /pairing or side commands; their text goes to the agent as it is.
  if(!guest&&!input.key&&!pictures.length&&!skipped.length){
   if(/^\/stop$/i.test(text)){const answer=await this.stop(target);input.submitted?.();await reply(answer);mark('succeeded');return;}
   const retry=this.options.retry?parseRetryCommand(text):null;
   if(retry){const answer=await this.options.retry!(target,retry.id,{id:input.userId,name:input.userName});input.submitted?.();await reply(answer);mark('succeeded');return;}
   const pairingCommand=this.options.pairing?parsePairingCommand(text):null;
   if(pairingCommand){
    const {service,isManager}=this.options.pairing!;
    const by={platform:t.platform,userId:input.userId,name:input.userName};
    // Only a manager, only in a direct chat (the list shows names and codes); anyone else is refused and it is recorded.
    if(!isManager(input.userId)){void service.record({action:'refused',platform:null,userId:null,name:null,by:t.platform+':'+input.userId});mark('interrupted');await reply('/pairing은 관리자만 쓸 수 있습니다.');return;}
    if(!target.dm){mark('interrupted');await reply('/pairing은 봇과의 DM에서만 쓸 수 있습니다.');return;}
    const answer=await runPairingCommand(service,pairingCommand,by);
    input.submitted?.();mark('succeeded');await reply(answer);return;
   }
   const command=this.agent.side?parseNativeCommand(text):null;
   if(command&&isSideCommand(command)){
    let answer:Awaited<ReturnType<NonNullable<NativeChannelGateway['side']>>>;
    try{answer=await this.agent.side!({channel:'discord',externalRef:target.ref,message:text,userId:input.userId,sender:input.userName,platform:t.platform});}
    catch(error){
     signal.throwIfAborted();
     mark('interrupted');
     await reply('⚠️ '+t.redact(error instanceof Error?error.message:String(error)).slice(0,500));
     return;
    }
    if(answer){
     // Execution has finished even if the reply is refused or the connection has closed.
     input.submitted?.();
     signal.throwIfAborted();
     await reply((answer.channelBound===undefined?sideHeader:'')+(answer.text.trim()||'(빈 답변)'));mark('succeeded');return;
    }
    signal.throwIfAborted();
   }
  }
  if(!text&&!pictures.length){mark('interrupted');await reply('받을 수 있는 내용이 없습니다.'+(skipped.length?'\n'+skipped.map(line=>'⚠️ '+line).join('\n'):''));return;}
  const photos=pictures.length-voices;
  // Received pictures/voice are not announced; only problems are.
  let notice=skipped.map(line=>'⚠️ '+line).join('\n');
  // An audio-only message stays empty: its transcript becomes the text (NativeAgentService.submitExternal).
  let message=text||(voices&&!photos?'':documents&&documents===photos?documentsOnlyMessage:'(사진만 보냈습니다. 사진을 보고 무엇을 원하는지 판단하거나 물어보세요.)');
  // A message typed while a question waits carries the question and its numbered choices, and closes its buttons.
  const waiting=input.key||guest?undefined:this.#asks.get(this.#askByRef.get(target.ref)??'');
  if(waiting){message=typedAnswerText(waiting.question,message).replace('[Discord에서','[채팅에서');this.#expire(waiting.token,'메시지로 답했습니다.');}
  // Too many automatic answers in this chat within a minute (two bots feeding each other): pause, tell once, then stay silent.
  if(!input.key){
   const verdict=this.budget.take(target.chatId);
   if(verdict!=='ok'){mark('interrupted');if(verdict==='notice')await interim(loopNotice);return;}
  }
  let runId:string,steered:boolean|undefined,merged:boolean|undefined,card:boolean|undefined,submitted:{state:string;position:number};
  try{
   const title=[...(text||(voices?'음성 메시지':documents&&documents===photos?'문서':'사진'))].slice(0,60).join('');
   // A guest gets a session of their own (channel-guest.ts guestSessionKey): never the conversation of the allowed users here.
   const result=await this.agent.submitExternal({channel:'discord',externalRef:guest?guestSessionKey(target.ref,input.userId):target.ref,title,message,idempotencyKey:input.key??t.platform+':'+target.chatId+':'+input.messageId+(input.retry?':retry:'+input.retry:''),...input.userName?{sender:input.userName}:{},...pictures.length?{attachments:pictures}:{},origin:this.origin(input)});
   ({runId,steered,merged,card}=result);submitted=result;
   input.submitted?.();
   if(result.automationApproval){mark('succeeded');if(!result.automationApproval.waiting)await this.reply(target,result.automationApproval.message);return;}
  }catch(error){
   if(!(error instanceof AppError))throw error;
   mark('failed');
   const text=t.redact(error.message).slice(0,500);
   await this.reply(target,text,input.key?undefined:input.messageId||undefined,this.#fail(input,text)?input.messageId:undefined);
   return;
  }
  signal.throwIfAborted();
  if(guest){this.#guestRuns.add(runId);if(this.#guestRuns.size>500)this.#guestRuns.delete(this.#guestRuns.values().next().value!);}
  if(!input.key&&input.messageId&&this.options.failures&&!steered){
   this.#retryable.set(runId,{messageId:input.messageId,userId:input.userId});
   if(this.#retryable.size>500)this.#retryable.delete(this.#retryable.keys().next().value!);
  }
  let refs=this.#byRef.get(target.ref);
  if(!refs){refs=new Set();this.#byRef.set(target.ref,refs);}
  refs.add(runId);
  if(reacts)this.#track(target,runId,input.messageId,submitted);
  // The conversation's queue was full: the message joined the newest one still waiting (NativeAgentService.mergeQueued).
  if(merged){
   if(this.#followed.has(runId)){await interim((notice?notice+'\n':'')+mergedNotice);return;}
   notice=(notice?notice+'\n':'')+mergedNotice;
  }
  if(steered&&this.#followed.has(runId)){
   if(reacts)this.#latest.set(runId,input.messageId);
   // An answer to a card (a confirmation card, a question the run waits for) gets no reply: the card shows the answer and what it did.
   const reacted=reacts&&await t.reacted(target,input.messageId);
   if(!reacted&&!card||notice)await interim((notice?notice+'\n':'')+(reacted||card?'':steeredAck));
   return;
  }
  this.#requesters.set(runId,input.userId);
  if(this.#requesters.size>500)this.#requesters.delete(this.#requesters.keys().next().value!);
  const replyTo=reacts?input.messageId:'';
  const typing=new AbortController();
  this.#typing(target,AbortSignal.any([signal,typing.signal]));
  try{
   if(this.agent.watch)await this.#live(target,runId,replyTo,notice,typing);
   else{
    const result=await this.agent.completion(runId,signal);
    typing.abort();
    this.#runReaction(runId,finalReactionState[result.state]);
    await this.#answer(target,runId,replyTo,result,notice);
   }
  }finally{typing.abort();refs.delete(runId);if(!refs.size&&this.#byRef.get(target.ref)===refs)this.#byRef.delete(target.ref);}
 }

 /** Sends the typing indicator every few seconds until `signal` aborts (the platforms show it for about five seconds). */
 #typing(target:ChatTarget,signal:AbortSignal){
  const t=this.transport;
  if(!t.typing)return;
  void (async()=>{
   while(!signal.aborted){
    await t.typing!(target).catch(()=>undefined);
    try{await delay(t.typingEveryMs??5_000,undefined,{signal});}catch{return;}
   }
  })();
 }

 /** Follows a run started for this conversation elsewhere (after an upgrade restart, `/resume`): live view and answer, no reply reference. */
 async follow(target:ChatTarget,runId:string,notice:string,notifyFinal=false,wakeLine?:string|null){
  if(this.#followed.has(runId)||!this.agent.watch)return;
  let refs=this.#byRef.get(target.ref);
  if(!refs){refs=new Set();this.#byRef.set(target.ref,refs);}
  refs.add(runId);
  // A resumed run shows the typing indicator too, until its live view ends.
  const typing=new AbortController();
  if(wakeLine===undefined)this.#typing(target,AbortSignal.any([this.transport.signal(),typing.signal]));
  try{await this.#live(target,runId,'',notice,typing,notifyFinal,wakeLine);}
  finally{typing.abort();refs.delete(runId);if(!refs.size&&this.#byRef.get(target.ref)===refs)this.#byRef.delete(target.ref);}
 }

 /**
  * A message for this conversation sent from outside the chat (the web console, an automation; native-channel-mirror.ts): its line
  * first, then the run it started followed like a resumed one (live view, interim replies, answer, question). Messages from the chat
  * itself are never told, and a run followed already is not followed twice.
  */
 async outside(target:ChatTarget,item:Pick<NativeOutsideMessage,'runId'|'line'|'follow'|'notifyFinal'|'mode'|'deferredWake'>){
  const following=item.follow&&(item.mode??'queued')==='queued'&&!!this.agent.watch;
  const deferred=item.deferredWake?item.line:undefined;
  if(item.line&&(deferred===undefined||!following&&!isQuietCompletion(await this.agent.completion(item.runId,this.transport.signal()))))
   await this.reply(target,item.line,undefined,undefined,false,true);
  if(following)await this.follow(target,item.runId,'',item.notifyFinal,deferred);
 }

 /** The persistent final delivery runs even when there is no live subscriber. */
 async durable(target:ChatTarget,runId:string,replyTo?:string,notifyFinal=false,retry?:string,ref=target.ref,deliverySignal?:AbortSignal){
  const t=this.transport,delivery=this.agent.delivery;
  if(!delivery)return;
  const signal=deliverySignal??t.signal(),route:DeliveryRoute={platform:t.platform,runId,ref};
  return delivery.attempt(route,signal,{
   plan:async result=>{
    const webNotice=result.state==='succeeded'&&result.ask?t.askNotice?.(result.ask):undefined;
    if(webNotice)return [{text:webNotice,...replyTo?{replyTo}:{},silent:!replyTo&&!notifyFinal}];
    const query=result.ask&&result.ask.audience!=='everyone'?'질문이 있습니다. 웹 대화에서 확인하세요.':result.question??result.ask?.question;
    const ask=result.state==='succeeded'&&result.ask?.audience!=='private'&&!ref.includes('#guest:')?result.ask:null;
    const text=result.state==='succeeded'?[result.finalText?.trim(),ask?null:query].filter(Boolean).join('\n\n')||(ask?'':'에이전트가 답변을 남기지 않았습니다.'):failure(result.state,result.errorMessage,value=>t.redact(value),!ref.includes('#guest:'));
    const safe=ref.includes('#guest:')?safety.guestRedact(t.redact(text)):t.redact(text);
    const chunks=safe.trim()?chunkMarkdown(safe,t.limits.message).map(text=>({text})):[];
    return [...chunks,...ask?[{text:clip(t.redact(query??ask.question),t.limits.message),ask}]:[]].map((chunk,slot)=>({...chunk,...!slot&&replyTo?{replyTo}:{},...!slot&&retry?{retry}:{},silent:slot>0||!replyTo&&!notifyFinal}));
   },
   reserve:(chunk,_slot,task)=>t.lane(target.chatId).run(()=>{task.throwIfAborted();return t.send(target,deliveryDraft,{replyTo:chunk.replyTo,signal:task,...chunk.silent?{silent:true}:{}});},'final'),
   publish:(id,chunk,task)=>t.lane(target.chatId).run(async()=>{
    task.throwIfAborted();
    if(chunk.ask){
     try{
      const question=singleAnswerQuestion(chunk.ask),token=runId.replaceAll('-','').slice(0,16);
      const ask=await channelDeadline(6_000,task,async signal=>{
       const requesterId=question.audience==='everyone'||chunk.ask?.kind==='poll'||chunk.ask?.kind==='survey'?undefined:this.#requesters.get(runId)??await this.agent.requesterOf?.(runId).then(who=>who.requester?.kind===t.platform?who.requester.userId:undefined).catch(()=>undefined);
       if(question.audience==='requester'&&!requesterId)throw new Error('Question requester unavailable');
       const ask:PendingChatAsk=this.#asks.get(token)??{requesterId,token,target,runId,question,messageId:id,selected:[]};
       signal.throwIfAborted();
       await t.publishAsk(ask,signal);
       return ask;
      });
      const earlier=this.#askByRef.get(target.ref);
      if(earlier&&earlier!==token)this.#expire(earlier,'새 질문이 아래에 있습니다.');
      this.#rememberAsk(ask);
      return;
     }catch(error){if(error instanceof DeliveryMessageMissing)throw error;task.throwIfAborted();}
    }
    await t.edit(target,id,chunk.text,{retry:chunk.retry,signal:task});
   },'final'),
   remove:(id,task)=>t.lane(target.chatId).run(()=>{task.throwIfAborted();return t.remove?.(target,id)??Promise.resolve();},'final'),
   close:(liveId,answerId,_guild,task)=>t.lane(target.chatId).run(()=>{
    task.throwIfAborted();
    const url=t.platform==='slack'?`https://app.slack.com/archives/${target.chatId}/p${answerId.replace('.','')}`:target.chatId.startsWith('-100')?`https://t.me/c/${target.chatId.slice(4)}/${answerId}`:null;
    return t.edit(target,liveId,url?`작업 종료 · [답변 보기](${url})`:'작업 종료 · 답변은 아래에 있습니다.',{signal:task});
   },'final'),
  });
 }
 deliveryReady(targetOf:(ref:string)=>ChatTarget|null,ready:()=>boolean){
  const t=this.transport;
  return this.agent.delivery?.wake(t.platform,t.signal(),ready,async (route,signal)=>{
   const target=targetOf(route.ref.split('#')[0]!);
   if(target)await this.durable(target,route.runId,undefined,false,undefined,route.ref,signal);
  });
 }

 /** The final answer (or failure) as new messages replying to the newest owner message, then the question with its buttons. */
 async #answer(target:ChatTarget,runId:string,messageId:string,result:NativeCompletion,notice='',shown:string|null=null,notifyFinal=false){
  const t=this.transport;
  const asked=result.state==='succeeded'?result.ask??null:null;
  const replyTo=messageId?(this.#latest.get(runId)??messageId):undefined;
  // Telegram cannot attach a reply target to an existing interim post. Slack uses threads, so it can still reuse that post.
  const needsNewPost=t.platform==='telegram'&&(!!replyTo||notifyFinal);
  const webNotice=asked?t.askNotice?.(asked):undefined;
  const finalText=webNotice?'':result.finalText?.trim()??'',repeated=!needsNewPost&&result.state==='succeeded'&&!!finalText&&finalText===shown,said=repeated?'':finalText;
  const answer=result.state==='succeeded'?(asked?webNotice?'':said||(t.platform==='telegram'?'':'-# 아래 질문에 답해 주세요.'):[said,result.question].filter(Boolean).join('\n\n')||(repeated?'':'에이전트가 답변을 남기지 않았습니다.')):failure(result.state,result.errorMessage,value=>t.redact(value),!this.#guestRuns.has(runId));
  const text=(notice?notice+'\n\n':'')+answer;
  // A failed run of an owner message is kept, and its answer carries the retry button; a run that worked clears an earlier failure.
  const owner=this.#retryable.get(runId);
  this.#retryable.delete(runId);
  if(owner&&result.state==='failed')void this.options.failures?.record({chatId:target.chatId,threadId:target.threadId,messageId:owner.messageId,userId:owner.userId,reason:answer});
  else if(owner&&result.state==='succeeded')void this.options.failures?.resolve(target.chatId,owner.messageId);
  const durable=await this.durable(target,runId,replyTo,notifyFinal,owner&&result.state==='failed'?owner.messageId:undefined,this.#guestRuns.has(runId)&&this.#requesters.get(runId)?guestSessionKey(target.ref,this.#requesters.get(runId)!):target.ref);
  if(durable?.tracked||isQuietCompletion(result))return durable?.id??null;
  const answerId=text.trim()?await this.reply(target,text,replyTo,owner&&result.state==='failed'?owner.messageId:undefined,this.#guestRuns.has(runId),!replyTo&&!notifyFinal,undefined,'final'):null;
  if(asked)await this.postAsk(target,runId,asked,result.question??asked.question);
  return answerId;
 }

 /** Follows a run live: one message edited as it works, then the answer as new messages, and the live message cut to a status line. */
 async #live(target:ChatTarget,runId:string,messageId:string,notice:string,typing:AbortController,notifyFinal=false,wakeLine?:string|null){
  const t=this.transport,signal=t.signal(),lane=t.lane(target.chatId);
  this.#followed.add(runId);
  try{
  if(messageId)this.#latest.set(runId,messageId);
  const main=new RunFold(runId,'main');
  let mainSessionId:string|undefined;
  main.notice=notice;
  const statusSource=new RunStatusSource(this.agent,{platform:t.platform});
  statusSource.warm(target.ref);
  const children=new Map<string,ChildLink>(),titles=new Map<string,string>(),tasks:string[]=[];
  const links=()=>[...children.values()];
  const report=(message:string)=>{if(!signal.aborted)t.report(t.redact(message));};
  const shield=(markdown:string)=>this.#guestRuns.has(runId)?safety.guestRedact(t.redact(markdown)):markdown;
  const io={send:(markdown:string)=>t.send(target,shield(markdown),{silent:true}),edit:(id:string,markdown:string)=>t.edit(target,id,shield(markdown))};
  let view=new LiveView({...io,posted:id=>{void this.agent.delivery?.view(runId,target.ref,id).catch(()=>{});}},lane,t.limits.live,report);
  const deferred=new DeferredWake(wakeLine,text=>this.reply(target,text,undefined,undefined,false,true));
  const childTitle=(id:string)=>children.get(id)?.title;
  let drawn=0;
  const refresh=()=>{if(deferred.visible&&!main.terminal){if(main.state==='queued'&&mainSessionId&&this.agent.mainWaiting)main.waitReason=this.agent.mainWaiting(mainSessionId).waitReason??null;drawn=Date.now();statusSource.warm(target.ref);view.set(renderLive(main,links(),{childTitle,context:statusSource.context()}));}};
  // Intermediate replies (discord-live.ts InterimReplies): what the agent answers mid-run, to a steered message or at length, is sent
  // at once as its own reply; the live view moves below it (the old one is deleted, or cut to a pointer). The answer never repeats it.
  const prefix=t.platform+':'+target.chatId+':';
  const interims=new InterimReplies(key=>typeof key==='string'&&key.startsWith(prefix)&&key.length>prefix.length?key.slice(prefix.length):null);
  let interimWork:Promise<void>=Promise.resolve(),shown=null as string|null;
  const postInterim=(interim:InterimReply)=>{
   interimWork=interimWork.then(async()=>{
    // Written before tools: unless the owner switched channel messages off (agent.interimMessages), or it answers a steered message.
    if(interim.interim&&!interim.steers.length&&this.options.interim&&!(await this.options.interim()))return;
    await deferred.reveal();
    await this.reply(target,interim.text,undefined,undefined,this.#guestRuns.has(runId),true);
    shown=(interim.last??interim.text).trim();
    for(const steer of interim.steers)if(steer)this.#answerSteer(target,runId,steer);
    if(main.terminal)return;
    const old=view;
    view=new LiveView({...io,posted:id=>{void this.agent.delivery?.view(runId,target.ref,id).catch(()=>{});}},lane,t.limits.live,report);
    refresh();
    await view.flush();
    if(old.id===null||old.failed)return;
    const removed=t.remove?await t.remove(target,old.id).then(()=>true,()=>false):false;
    if(removed)void this.agent.delivery?.removedView(runId,target.ref,old.id).catch(()=>{});
    else if(!main.terminal){old.set('-# ↪ 진행 상황은 아래에서 이어집니다');await old.flush();}
   }).catch(()=>{report('중간 답변을 보내지 못했습니다.');});
  };
  const batcher=new InterimBatcher(postInterim);
  const listener=(event:NativeEvent)=>{
   if(event.runId===runId){
    mainSessionId=event.sessionId;
    main.apply(event);
    if(!deferred.visible&&(event.type==='message.delta'||event.type==='message.final')&&typeof event.payload.text==='string'&&event.payload.text.trim())void deferred.reveal().then(refresh);
    const interim=interims.feed(event);
    if(interim)batcher.add(interim);
    if(main.state==='running')this.#runReaction(runId,'working');
    else if(main.state==='queued'&&main.position>0)this.#runReaction(runId,'queued');
    if(event.payload.name==='spawn_agent'&&event.type==='tool.start'&&typeof event.payload.input==='object'&&event.payload.input!==null)tasks.push(spawnTask(event.payload.input as Record<string,unknown>));
    // A question asked while the run goes on (ask_user, waiting in its call or with wait:false) is shown at once; its answer goes into the run.
    if(event.type==='run.question'&&event.payload.state==='asked'){const asked=NativeQuestion.safeParse(event.payload.ask);if(asked.success)void deferred.reveal().then(()=>this.postAsk(target,runId,asked.data,asked.data.question,true,typeof event.payload.askId==='string'?event.payload.askId:undefined)).then(refresh).catch(()=>undefined);}
    refresh();
    return;
   }
   if(event.parentRunId!==runId)return;
   if(event.type==='session.titled'){
    const title=typeof event.payload.title==='string'?clipTitle(event.payload.title,60):'';
    const known=children.get(event.runId);
    if(title&&known){known.title=title;refresh();}
    else if(title)titles.set(event.runId,title);
    return;
   }
   let child=children.get(event.runId);
   if(!child){
    const task=tasks.shift()??'',title=titles.get(event.runId)??(task.trim()?taskTitle(task):undefined);
    child={fold:new RunFold(event.runId,event.role),index:children.size+1,threadId:null,...title?{title}:{}};
    children.set(event.runId,child);
   }
   child.fold.apply(event);
   if(event.type==='run.started'||event.type==='run.finished')refresh();
  };
  refresh();
  let unwatch=()=>{};
  const stopWatching=(stop:()=>void)=>{try{stop();}catch{report('진행 구독을 끝내지 못했습니다.');}};
  const watching=Promise.resolve().then(()=>this.agent.watch!(runId,event=>{
   if(!signal.aborted)try{listener(event);}catch{report('진행 이벤트를 표시하지 못했습니다.');}
  }));
  try{unwatch=await channelDeadline(4_000,signal,()=>watching);}catch{void watching.then(stopWatching,()=>{});}
  const tick=this.options.liveTickMs??10_000;
  const ticker=setInterval(()=>{try{if(Date.now()-drawn>=tick-50)refresh();}catch{report('진행 상황을 갱신하지 못했습니다.');}},tick);
  ticker.unref?.();
  let result:NativeCompletion;
  try{result=await this.agent.completion(runId,signal);batcher.flush();await channelDeadline(4_000,signal,()=>interimWork).catch(()=>undefined);}
  finally{batcher.flush();clearInterval(ticker);stopWatching(unwatch);}
  typing.abort();
  if(!main.terminal||main.state!==result.state){main.state=result.state;main.tools.clear();main.pending='';}
  try{
   if(isQuietCompletion(result)){
    if(deferred.visible)await view.flush();
    if(view.id)await this.agent.delivery?.view(runId,target.ref,view.id).catch(()=>{});
    const delivered=await this.durable(target,runId);
    if(!delivered?.tracked&&view.id)await t.remove?.(target,view.id).catch(()=>{});
    return;
   }
   await deferred.reveal();
   if(view.id)void this.agent.delivery?.view(runId,target.ref,view.id).catch(()=>{});
   const asked=result.state==='succeeded'&&!!result.ask;
   let answerId:string|null=null;
   try{answerId=await this.#answer(target,runId,messageId,result,'',shown,notifyFinal);}
   catch(error){if(signal.aborted)throw error;report('답변을 보내지 못했습니다.');}
   this.#runReaction(runId,finalReactionState[result.state]);
   if(view.id!==null&&!(await this.agent.delivery?.tracked(runId))){
    const done=main.todos.filter(todo=>todo.status==='completed').length;
    // Nothing new was sent because the answer is the intermediate reply above: the status points up at it.
    const above=answerId===null&&result.state==='succeeded'&&!!shown&&result.finalText?.trim()===shown;
    const answerStatus=above?' · 답변은 위 ↑':answerId!==null?' · 답변은 아래 ↓':'';
    view.set(stateLine(main)+(main.todos.length?' · 할 일 '+done+'/'+main.todos.length:'')+(result.state==='succeeded'?answerStatus:'')+(asked?' · 질문이 있습니다':'')+activeChildren(links()).map(child=>'\n'+activityIcons.thread+' #'+child.index+(child.title?' '+child.title:'')+' · 분리 실행').join('')+(statusSubtext(main,statusSource.context())?'\n'+statusSubtext(main,statusSource.context()):''));
    await view.flush();
   }
  }finally{
   this.#runReaction(runId,finalReactionState[result.state]);
  }
  }finally{
   this.#followed.delete(runId);this.#latest.delete(runId);
   this.#runs.delete(runId);
  }
 }

 #track(target:ChatTarget,runId:string,messageId:string,submitted:{state:string;position:number}){
  let entry=this.#runs.get(runId);
  if(!entry){
   entry={state:submitted.state==='running'?'working':submitted.state==='queued'&&submitted.position>0?'queued':'read',messages:new Map()};
   this.#runs.set(runId,entry);
  }
  const key=target.chatId+':'+messageId;
  // Answered already (the agent replied before this message was put under its run): it stays ✅.
  if(this.#answered.has(key)){this.transport.react(target,messageId,'succeeded');return;}
  entry.messages.set(key,{target,messageId});
  this.transport.react(target,messageId,entry.state);
 }
 /** A steered owner message got its intermediate reply: ✅ on it, and it no longer follows the run's state. */
 #answerSteer(target:ChatTarget,runId:string,messageId:string){
  const key=target.chatId+':'+messageId;
  this.#answered.add(key);
  if(this.#answered.size>500)this.#answered.delete(this.#answered.values().next().value!);
  this.#runs.get(runId)?.messages.delete(key);
  this.transport.react(target,messageId,'succeeded');
 }
 #runReaction(runId:string,state:ReactionState){
  const entry=this.#runs.get(runId);
  if(!entry||entry.state===state)return;
  entry.state=state;
  for(const item of entry.messages.values())this.transport.react(item.target,item.messageId,state);
 }

 // --- Questions (ask_user) ---

 /** Posts a question with its buttons; when that fails, as numbered text. Closes the question waiting in the same conversation. */
 /** An answered card shows the answer and then leaves the chat (AgentOS keeps the record); one the platform keeps stays without buttons. */
 #settlingAsks=new Set<string>();
 async #settleAsk(ask:PendingChatAsk,change:{answer?:string;note?:string}){
  if(this.#settlingAsks.has(ask.token))return;
  this.#settlingAsks.add(ask.token);
  await this.transport.lane(ask.target.chatId).run(async()=>{
   try{await this.transport.updateAsk(ask,change);}catch(error){if(!(error instanceof DeliveryMessageMissing))throw error;}
   if(change.answer!==undefined)for(const id of [ask.messageId,ask.promptId,ask.fileId])if(id)await this.transport.remove?.(ask.target,id).catch(()=>undefined);
   this.#retained.delete(ask.token);await this.#saveAsks();
  }).catch(()=>undefined).finally(()=>this.#settlingAsks.delete(ask.token)); // Keep failed edits on disk for the next connection.
 }
 #ended=new Map<string,string>();
 #resolutions=new Map<string,NativeAskResolution>();
 #unclosed:(()=>void)|undefined;
 #unanswered:(()=>void)|undefined;
 #approvalTrials:(()=>void)|undefined;
 #retained=new Map<string,PendingChatAsk>();
 #loadingAsks:Promise<void>|undefined;
 #savingAsks:Promise<void>=Promise.resolve();
 #postingAsks=new Set<string>();
 #askFile(){return this.transport.platform+'-question-cards.json';}
 #loadAsks(){
  return this.#loadingAsks??=(async()=>{
   const text=await this.options.askStore?.get(this.#askFile());
   if(!text)return;
   const rows:unknown=JSON.parse(text);
   if(!Array.isArray(rows))return;
   for(const row of rows.slice(-200)){
    const saved=SavedChatAsk.safeParse(row);
    if(saved.success&&saved.data.target.ref.startsWith(this.transport.platform+':')){
     const ask=saved.data;this.#retained.set(ask.token,ask);this.#rememberAsk(ask);
    }
   }
  })().catch(()=>undefined);
 }
 #saveAsks(){
  const store=this.options.askStore;
  if(!store)return Promise.resolve();
  return this.#savingAsks=this.#savingAsks.catch(()=>undefined).then(()=>store.setAtomic(this.#askFile(),JSON.stringify([...this.#retained.values()]))).catch(()=>undefined);
 }
 #listenAsks(){
  this.#unclosed??=this.agent.onAskClosed?.(item=>this.closeAsk(item.askId,item.note));
  this.#unanswered??=this.agent.onAskAnswered?.(item=>this.answerAsk(item.askId,item.answer,item.by,item.via));
 }
 async restoreAsks(){
  await this.#loadAsks();this.#listenAsks();
  for(const askId of new Set([...this.#retained.values()].flatMap(ask=>ask.askId?[ask.askId]:[]))){
   const resolution=await this.#resolution(askId).catch(()=>null);
   if(resolution)this.#applyResolution(resolution);
  }
 }
 async stopAskSync(){
  this.#unclosed?.();this.#unclosed=undefined;this.#unanswered?.();this.#unanswered=undefined;
  this.#approvalTrials?.();this.#approvalTrials=undefined;
  await this.#savingAsks;
  this.#loadingAsks=undefined;
  for(const token of this.#retained.keys())this.#asks.delete(token);
  this.#retained.clear();
  this.#resolutions.clear();
 }
 async #resolution(askId:string){
  const known=this.#resolutions.get(askId);if(known)return known;
  const found=await this.agent.askResolution?.(askId);
  return found??this.#resolutions.get(askId)??null;
 }
 #applyResolution(resolution:NativeAskResolution){
  const {askId}=resolution;
  this.#resolutions.set(askId,resolution);
  if(this.#resolutions.size>500)this.#resolutions.delete(this.#resolutions.keys().next().value!);
  const cards=new Map([...this.#retained,...this.#asks]);
  for(const ask of cards.values()){
   if(ask.askId!==askId)continue;
   this.#asks.delete(ask.token);
   if(this.#askByRef.get(ask.target.ref)===ask.token)this.#askByRef.delete(ask.target.ref);
   this.#ended.set(ask.token,resolution.state==='answered'?answeredAnswerNote:closedAnswerNote);
   if(this.#ended.size>200)this.#ended.delete(this.#ended.keys().next().value!);
   if(!ask.messageId)continue;
   if(resolution.state==='closed'){void this.#settleAsk(ask,{note:resolution.note});continue;}
   const {answer,by,via}=resolution;
   const shown=via==='chat'?chatAnswerShown(clip(oneLine(answer),200))+' · '+by:by+': '+clip(oneLine(answer),200);
   const label=ask.question.audience==='private'?by+' · 답변함':ask.live?shown+' · '+answeredCardTail(ask.question,answer):shown;
   void this.#settleAsk(ask,{answer:label});
  }
 }
 answerAsk(askId:string,answer:string,by:string,via?:'chat'){
  this.#applyResolution({state:'answered',askId,answer,by,runId:'',sessionId:'',...via?{via}:{}});
 }
 closeAsk(askId:string,note:string){this.#applyResolution({state:'closed',askId,note,runId:'',sessionId:''});}
 async postAsk(target:ChatTarget,runId:string,asked:NativeQuestion,fallback:string,live=false,askId?:string){
  if(asked.automation&&askId){
   if([...this.#asks.values()].some(item=>item.askId===askId&&item.target.ref===target.ref))return;
   this.#approvalTrials??=this.agent.onAutomationTrial?.(item=>{
    for(const ask of this.#asks.values())if(ask.askId===item.askId&&!this.transport.askNotice?.(ask.question))void this.reply(ask.target,item.note,ask.messageId??undefined).catch(()=>undefined);
   });
  }
  if(askId){await this.#loadAsks();this.#listenAsks();}
  // A poll or survey is collected from several people only in Discord; here it takes one answer: a choice, or text for a survey.
  const t=this.transport,webNotice=t.askNotice?.(asked);
  const question=webNotice?asked:singleAnswerQuestion(asked);
  // A question asked while the run goes on stays beside the others: typed messages keep going to the run, not to it.
  const earlier=live||webNotice?undefined:this.#askByRef.get(target.ref);
  if(earlier)this.#expire(earlier,'새 질문이 아래에 있습니다.');
  const requesterId=asked.kind==='poll'||asked.kind==='survey'||asked.audience==='everyone'?undefined:this.#requesters.get(runId)??await this.agent.requesterOf?.(runId).then(who=>{const requester=who.requester;return requester?.kind===t.platform?requester.userId:undefined;}).catch(()=>undefined);
  const ask:PendingChatAsk={requesterId,token:newAskToken(),target,runId,question,messageId:null,selected:[],...live?{live:true}:{},...askId?{askId}:{}};
  const key=askId?target.ref+'\n'+askId:null;
  if(key&&(this.#postingAsks.has(key)||[...this.#retained.values(),...this.#asks.values()].some(item=>item.askId===askId&&item.target.ref===target.ref)))return;
  if(key)this.#postingAsks.add(key);
  try{
   const messageId=await t.lane(target.chatId).run(async()=>{
    if(askId&&await this.#resolution(askId))return null;
    return t.postAsk(ask);
   });
   if(!messageId)return;
   ask.messageId=messageId;
   this.#rememberAsk(ask);
   if(askId){
    this.#retained.set(ask.token,ask);
    if(this.#retained.size>200)this.#retained.delete(this.#retained.keys().next().value!);
    await this.#saveAsks();
    const after=await this.#resolution(askId).catch(()=>null);
    if(after)this.#applyResolution(after);
   }
  }catch{
   if(t.signal().aborted||askId&&await this.#resolution(askId).catch(()=>true))return;
   t.report(webNotice?'질문 알림을 다시 보냅니다.':'선택지 버튼을 올리지 못해 질문을 글로 보냅니다.');
   await this.reply(target,webNotice??fallback,undefined,undefined,false,!requesterId,requesterId).catch(()=>undefined);
  }finally{if(key)this.#postingAsks.delete(key);}
 }

 #rememberAsk(ask:PendingChatAsk){
  this.#asks.set(ask.token,ask);
  if(!ask.live&&!this.transport.askNotice?.(ask.question))this.#askByRef.set(ask.target.ref,ask.token);
  if(this.#asks.size>200){const oldest=this.#asks.keys().next().value!;const item=this.#asks.get(oldest)!;this.#asks.delete(oldest);if(this.#askByRef.get(item.target.ref)===oldest)this.#askByRef.delete(item.target.ref);}
 }
 ask(token:string){return this.#asks.get(token);}
 /** The question whose typed-answer prompt is `messageId` (Telegram ForceReply). */
 askByPrompt(chatId:string,messageId:string){return [...this.#asks.values()].find(item=>item.target.chatId===chatId&&item.promptId===messageId);}
 #expire(token:string,note:string){
  const ask=this.#asks.get(token);
  if(!ask)return;
  this.#asks.delete(token);
  if(this.#askByRef.get(ask.target.ref)===token)this.#askByRef.delete(ask.target.ref);
  if(ask.messageId)void this.#settleAsk(ask,{note});
 }
 /**
  * A click on a question's button (or a typed answer to its prompt) from an allowed user (the caller checks who). Answers the
  * question once and sends the answer to the agent like a message; `note` is what the clicker is told instead, `open` asks the
  * channel to show a text input, `ticked` means the ticks changed (the channel redraws them).
  */
  async askAction(token:string,chatId:string,user:{id:string;name?:string|undefined},action:AskAction,key:string):Promise<{note:string}|{open:PendingChatAsk}|{ticked:PendingChatAsk}|{answered:string}>{
  let ask=this.#asks.get(token);
  if(ask?.askId){const terminal=await this.#resolution(ask.askId).catch(()=>null);if(terminal)this.#applyResolution(terminal);ask=this.#asks.get(token);}
  if(!ask&&this.#ended.has(token))return {note:this.#ended.get(token)!};
  if(!ask||ask.target.chatId!==chatId)return {note:'이 질문은 이미 답했거나 만료되었습니다(AgentOS가 다시 시작됐을 수 있습니다). 메시지로 답해 주세요.'};
  if(ask.question.automation){
   if(Date.parse(ask.question.automation.expiresAt)<=Date.now())return {note:'자동화 승인 요청이 만료되었습니다.'};
   if(ask.question.automation.ownerOnly)return {note:automationApprovalHint(ask.question.automation)};
   if(!this.transport.isManager?.(user.id))return {note:'관리자만 자동화 승인에 답할 수 있습니다.'};
  }
  const options=ask.question.options??[];
  let chosen:string[]=[],other='';
  if(action.kind==='open')return {open:ask};
  if(action.kind==='select'){
   if(action.indexes.some(index=>!options[index]))return {note:'선택한 내용을 읽지 못했습니다.'};
   ask.selected=[...new Set(action.indexes)].sort((a,b)=>a-b);
   return {ticked:ask};
  }
  if(action.kind==='toggle'){
   if(!options[action.index])return {note:'선택한 내용을 읽지 못했습니다.'};
   ask.selected=ask.selected.includes(action.index)?ask.selected.filter(index=>index!==action.index):[...ask.selected,action.index].sort((a,b)=>a-b);
   return {ticked:ask};
  }
  if(action.kind==='option'){const option=options[action.index];if(!option)return {note:'선택한 내용을 읽지 못했습니다.'};chosen=[option.label];}
  else if(action.kind==='done'){if(!ask.selected.length)return {note:'하나 이상 고른 뒤 완료를 누르세요.'};chosen=ask.selected.map(index=>options[index]!.label);}
  else{other=action.value.trim();if(!other)return {note:'답변이 비어 있습니다.'};}
  if(ask.question.automation){
   if(chosen[0]===approvalChoices.refuse||chosen[0]===approvalChoices.revise)return {open:ask};
   if(!this.admit(()=>this.deliver({target:ask.target,messageId:ask.messageId??'',userId:user.id,userName:user.name,text:answerText(ask.question,chosen,other),key})))return {note:ChatCore.busyText};
   return {answered:'자동화 결정 요청을 보냈습니다.'};
  }
  // Taken before anything is sent, so a double click answers once.
  this.#asks.delete(token);
  if(this.#askByRef.get(ask.target.ref)===token)this.#askByRef.delete(ask.target.ref);
  const shown=[...chosen,...other?[other]:[]].map(item=>clip(oneLine(item),200)).join(', ');
  void this.#settleAsk(ask,{answer:ask.live?shown+' · '+answeredCardTail(ask.question,chosen[0]??other):shown});
  if(!this.admit(()=>this.deliver({target:ask.target,messageId:ask.messageId??'',userId:user.id,userName:user.name,text:answerText(ask.question,chosen,other),key})))
   void this.reply(ask.target,ChatCore.busyText).catch(()=>undefined);
  return {answered:shown};
 }
}

function failure(state:NativeRunState,error:string|null,redact:(value:string)=>string,resumable:boolean){
 const prefix='에이전트 실행 '+(state==='cancelled'?'취소':state==='interrupted'?'중단':'실패');
 // 900: room for the line naming the failed connection and where to fix it (connection-failure-hint.ts).
 // A guest has no commands, so nothing is offered to them.
 return (error?prefix+': '+redact(error):prefix+'.').slice(0,900)+(resumable?'\n`/continue`로 이어서 진행할 수 있습니다.':'');
}

/** Reads a response body up to `max` bytes; null when it is bigger. */
export async function readLimited(response:Response,max:number):Promise<Buffer|null>{
 if(!response.body)return Buffer.alloc(0);
 const chunks:Uint8Array[]=[];let size=0;
 for await(const chunk of response.body as AsyncIterable<Uint8Array>){
  size+=chunk.byteLength;
  if(size>max){await response.body.cancel().catch(()=>undefined);return null;}
  chunks.push(chunk);
 }
 return Buffer.concat(chunks);
}
/**
 * The call a confirmation card asks about (NativeQuestion.call) as Markdown: "도구: `exec`" and its input whole in a code block, line
 * breaks kept, with notes when secrets were hidden or the middle left out. Beyond `max` characters the block keeps the input's start
 * and says the whole is in the attached file (`cut`: the channel attaches callFileName).
 */
export function callText(call:NativeQuestionCall,max=Number.POSITIVE_INFINITY):{text:string;cut:boolean}{
 const lang=call.tool==='exec'||call.tool==='terminal'?'sh':'';
 let body=escapeFence(call.input),cut=false;
 if(body.length>max){body=body.slice(0,Math.max(0,max)).replace(/`+$/,'')+'\n…';cut=true;}
 const notes=[cut?'_… 전체 입력은 첨부 파일 '+callFileName+'에 있습니다._':'',call.redacted?'_🔒 비밀값으로 보이는 부분은 [가림]으로 바꿔 보여 줍니다 (실행은 원래 값으로)._':'',call.truncated?'_✂️ 입력이 너무 길어 가운데를 생략해 보여 줍니다._':''].filter(Boolean);
 return {text:[...call.impact?['⚠️ 삭제 영향: `'+impactLine(call.impact)!.replace(/`/g,"'")+'`']:[],'도구: `'+call.tool.replace(/`/g,"'")+'`','```'+lang,body,'```',...notes].join('\n'),cut};
}
/** The question as text with its choices, for the message that carries the buttons; a confirmation card shows its call (callText). */
export function askText(question:NativeQuestion,hint:string,callMax?:number){
 if(question.automation){
  const card=question.automation,body=escapeFence(card.details),limit=callMax??body.length;
  return ['**'+oneLine(question.question)+'**','```',body.length<=limit?body:clip(body,limit)+'\n전체 정의는 첨부 파일에서 확인하세요.','```',automationApprovalHint(card)].join('\n');
 }
 const options=question.options??[],kind=options.length?question.kind:'text';
 const described=options.filter(option=>option.description).map(option=>'**'+oneLine(option.label)+'** — '+oneLine(option.description!));
 const call=question.call?callText(question.call,callMax).text:'';
 return ['❓ **'+oneLine(question.question)+'**',...call?[call]:[],...kind!=='text'?described:[],'-# '+hint+' 메시지로 답해도 됩니다.'].join('\n');
}
