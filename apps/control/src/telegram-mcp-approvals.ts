import {createHash} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {clip,oneLine} from './discord-live.ts';
import {McpApprovals,mcpApprovalWhoLabel,type McpApprovalRecord} from './mcp-approvals.ts';

/**
 * The Telegram side of MCP tool approvals (store and rules: mcp-approvals.ts; the Discord side: discord-mcp-approvals.ts). A waiting
 * call is sent as a plain-text message with inline buttons "✅ 이번만 / 🔁 이 세션 동안 / ❌ 거부", in the Telegram chat whose run made
 * it, else in the DM of each Telegram manager; a decision anywhere edits it to the result and removes the buttons. Only managers
 * may press (others get a short note); a repeated press is answered "이미 처리된 요청". Callback data is `mcpa:<id>:<o|s|d>`.
 */
const prefix='mcpa:';
const Data=/^mcpa:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(o|s|d)$/;
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);

/** What the Telegram bot lets this feature do. */
export interface TelegramApprovalBridge {
 available():boolean;
 /** Allowed Telegram users (a private chat has the id of its user). */
 allowedUsers():readonly string[];
 send(chatId:string,text:string,keyboard:unknown[][],mentionIds?:readonly string[]):Promise<string>;
 edit(chatId:string,messageId:string,text:string,keyboard:unknown[][]):Promise<void>;
 /** Deletes a message of the bot; false when Telegram refused. */
 remove?(chatId:string,messageId:string):Promise<boolean>;
 /** Answers a button press (a short note only the presser sees). */
 answer(callbackId:string,text?:string):Promise<void>;
}
export interface TelegramMcpApprovalOptions {
 isManager:(userId:string)=>boolean;
 /** The Telegram chat of a session when it is a Telegram conversation, else null. */
 sessionChat?:(sessionId:string)=>Promise<string|null>;
 intervalMs?:number;
 onError?:(error:unknown)=>void;
}
const who=(record:McpApprovalRecord)=>{const by=record.decision?.by;return !by?'—':mcpApprovalWhoLabel(by);};
/** The message text of a request in its current state. */
export function mcpApprovalText(record:McpApprovalRecord):string{
 const head={
  pending:'🔐 MCP 도구 승인 요청',
  approved:record.decision?.mode==='approve-always-this-tool'?'🔁 승인됨 · 이 세션 동안 같은 도구 자동 승인':'✅ 승인됨 · 이번 한 번',
  denied:'❌ 거부됨',expired:'⌛ 만료 · 거부로 처리됨',cancelled:'🚫 취소됨',
 }[record.status];
 return [head,'서버: '+record.server,'도구: '+record.tool,'요청자: '+mcpApprovalWhoLabel(record.origin),'인자:',clip(record.args,2500),
  record.status==='pending'?'만료: '+new Date(record.expiresAt).toLocaleTimeString('ko-KR'):'결정: '+who(record)+(record.decision?.reason?' · 사유: '+clip(oneLine(record.decision.reason),300):''),'#'+record.id.slice(0,8)].join('\n');
}
export function mcpApprovalKeyboard(record:McpApprovalRecord):unknown[][]{
 return record.status==='pending'?[[{text:'✅ 이번만',callback_data:prefix+record.id+':o'},...record.singleUse?[]:[{text:'🔁 이 세션 동안',callback_data:prefix+record.id+':s'}],{text:'❌ 거부',callback_data:prefix+record.id+':d'}]]:[];
}

export class TelegramMcpApprovals {
 #bridge:TelegramApprovalBridge|undefined;
 #serial:Promise<unknown>=Promise.resolve();
 #timer:NodeJS.Timeout|undefined;
 #closed=false;
 #off:(()=>void)|undefined;
 #attempts=new Map<string,number>();
 constructor(readonly approvals:McpApprovals,readonly options:TelegramMcpApprovalOptions){
  approvals.setManagerCheck('telegram',(_kind,userId)=>options.isManager(userId));
 }
 attach(bridge:TelegramApprovalBridge){
  this.#bridge=bridge;
  this.#off??=this.approvals.onChange(()=>{void this.sync();});
  if(!this.#timer&&!this.#closed){
   const tick=()=>{this.#timer=setTimeout(()=>{void this.sync().finally(()=>{if(!this.#closed)tick();});},this.options.intervalMs??5_000);this.#timer.unref?.();};
   tick();
  }
  void this.sync();
 }
 async close(){this.#closed=true;clearTimeout(this.#timer);this.#off?.();await this.#serial;}
 handles(data:string|undefined){return !!data&&data.startsWith(prefix);}
 #report(error:unknown){try{this.options.onError?.(error);}catch{/* never breaks the loop */}}

 sync():Promise<void>{
  const next=this.#serial.then(async()=>{
   const bridge=this.#bridge;
   if(this.#closed||!bridge?.available())return;
   await this.approvals.start();
   for(const record of this.approvals.records()){
    const messages=record.messages.filter(item=>item.platform==='telegram');
    const text=mcpApprovalText(record),keyboard=mcpApprovalKeyboard(record),shown=hash([text,keyboard]);
    if(!messages.length){
     if(record.status!=='pending'||(this.#attempts.get(record.id)??0)>=3)continue;
     // Only a run that started from a Telegram user goes back to its chat; others ask the Telegram managers in DM.
     let chat:string|null=null;
     if(record.origin.kind==='telegram'){try{chat=await this.options.sessionChat?.(record.sessionId)??null;}catch{chat=null;}}
     const managers=bridge.allowedUsers().filter(this.options.isManager);
     const targets=chat?[chat]:managers.slice(0,5);
     const requesterId=record.origin.userId;
     const mentions=requesterId&&managers.includes(requesterId)?[requesterId]:managers;
     let sent=0;
     for(const chatId of targets){
      try{this.approvals.attachMessage(record.id,{platform:'telegram',channelId:chatId,messageId:await bridge.send(chatId,text,keyboard,chatId.startsWith('-')?mentions:undefined)});sent++;}catch(error){this.#report(error);}
     }
     if(sent)this.approvals.setRendered(record.id,'telegram',shown);else this.#attempts.set(record.id,(this.#attempts.get(record.id)??0)+1);
     continue;
    }
    if(record.rendered.telegram===shown||record.rendered.telegram==='removed')continue;
    let ok=true;
    for(const message of messages){try{await bridge.edit(message.channelId,message.messageId,text,keyboard);}catch(error){ok=false;this.#report(error);}}
    // Decided: the request leaves the chat (AgentOS keeps the record). What cannot be deleted stays, without buttons.
    if(ok&&record.decision&&bridge.remove&&(await Promise.all(messages.map(message=>bridge.remove!(message.channelId,message.messageId).catch(()=>false)))).every(Boolean)){this.approvals.setRendered(record.id,'telegram','removed');continue;}
    if(ok)this.approvals.setRendered(record.id,'telegram',shown);
   }
  }).catch(error=>this.#report(error));
  this.#serial=next;
  return next;
 }

 /** A button press. `message` is the message the button sits on. */
 async interact(query:{id:string;userId:string;data:string;chatId:string;messageId:string}){
  const bridge=this.#bridge;
  if(!bridge)return;
  const answer=(text?:string)=>bridge.answer(query.id,text).catch(()=>undefined);
  if(!this.approvals.mayDecide({kind:'telegram',userId:query.userId})){await answer('이 승인 요청은 소유자 또는 관리자만 처리할 수 있습니다.');return;}
  const match=Data.exec(query.data),record=match?this.approvals.get(match[1]!):undefined;
  if(!match||!record){await answer('이 요청은 더 이상 유효하지 않습니다.');return;}
  if(record.status!=='pending'){await answer('이미 처리된 요청입니다.');void this.sync();return;}
  const code=match[2]!,decision=code==='o'?'approve-once' as const:code==='s'?'approve-always-this-tool' as const:'deny' as const;
  try{await this.approvals.decide(record.id,{decision},{kind:'telegram',userId:query.userId});}
  catch(error){await answer(error instanceof AppError&&error.code==='conflict'?'이미 처리된 요청입니다.':'처리하지 못했습니다.');void this.sync();return;}
  this.approvals.attachMessage(record.id,{platform:'telegram',channelId:query.chatId,messageId:query.messageId});
  await answer('처리했습니다.');
  await this.sync();
 }
}
