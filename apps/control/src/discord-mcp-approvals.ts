import {createHash} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {interactionUser,mentionCard,type Interaction} from './discord-ask.ts';
import {discordClip,type DiscordBridge} from './discord-approvals.ts';
import {clip,oneLine} from './discord-live.ts';
import {McpApprovals,mcpApprovalWhoLabel,type McpApprovalRecord} from './mcp-approvals.ts';

/**
 * Approval cards for MCP tool calls in Discord (the store and the rules are mcp-approvals.ts). A call that waits for the owner is
 * posted as an embed with "✅ 이번만", "🔁 이 세션 동안" and "❌ 거부" buttons, in the Discord conversation whose run made the call, else
 * in the DM of each manager. When the request is decided anywhere (here, the web, Telegram), expires or is cancelled, the message is
 * edited to say so and loses its buttons. Only managers may press; anyone else gets a note only they see. A second press on a
 * decided request is answered "이미 처리된 요청" (the store lets exactly one decision through).
 *
 * The buttons carry the request id, and the messages are remembered in the store, so they still work and are still updated after a
 * restart. The Discord channel only forwards interactions whose custom id this class `handles` (discord-channel.ts).
 */

const prefix='mcpa:';
const CustomId=/^mcpa:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(o|s|d)$/;
const colors={pending:0xf0b232,good:0x23a55a,bad:0xda373c,neutral:0x80848e} as const;
const ephemeral=(content:string)=>({type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);

export interface DiscordMcpApprovalOptions {
 /** The Discord channel of a native agent session when it is a Discord conversation, else null. */
 sessionChannel?:(sessionId:string)=>Promise<string|null>;
 /** Who may decide (the Discord managers) and whom to DM when the run did not start in Discord. */
 isManager:(userId:string)=>boolean;
 intervalMs?:number;
 onError?:(error:unknown)=>void;
}

const decidedBy=(record:McpApprovalRecord)=>{
 const by=record.decision?.by;
 return !by?'':by.kind==='discord'&&by.userId?'<@'+by.userId+'>':mcpApprovalWhoLabel(by);
};
const statusLine=(record:McpApprovalRecord)=>{
 const mode=record.decision?.mode;
 switch(record.status){
  case 'pending':return '🔐 **MCP 도구 승인 요청**';
  case 'approved':return mode==='approve-always-this-tool'?'🔁 승인됨 · 이 세션 동안 같은 도구 자동 승인':'✅ 승인됨 · 이번 한 번';
  case 'denied':return '❌ 거부됨';
  case 'expired':return '⌛ 만료 · 거부로 처리됨';
  case 'cancelled':return '🚫 취소됨 · 실행이 끝났거나 취소됨';
 }
};
const originLabel=(record:McpApprovalRecord)=>record.origin.kind==='discord'&&record.origin.userId?'<@'+record.origin.userId+'>':mcpApprovalWhoLabel(record.origin);

/** The card of a request in its current state: buttons only while it waits. */
export function mcpApprovalMessage(record:McpApprovalRecord){
 const pending=record.status==='pending';
 const color=pending?colors.pending:record.status==='approved'?colors.good:record.status==='denied'?colors.bad:colors.neutral;
 const fields:{name:string;value:string;inline?:boolean}[]=[
  {name:'서버',value:discordClip(record.server,200),inline:true},
  {name:'도구',value:discordClip(record.tool,200),inline:true},
  {name:'요청자',value:originLabel(record),inline:true},
  {name:'인자',value:'```json\n'+clip(record.args.replaceAll('```','ˋˋˋ'),950)+'\n```'},
 ];
 if(pending)fields.push({name:'만료',value:'<t:'+Math.floor(Date.parse(record.expiresAt)/1000)+':R>',inline:true});
 else fields.push({name:record.status==='denied'?'거부한 사람':'결정',value:(decidedBy(record)||'—')+(record.decision?.reason?'\n사유: '+discordClip(oneLine(record.decision.reason),300):''),inline:true});
 const embed={title:'🔐 '+clip(record.server+' / '+record.tool,240),description:'에이전트가 승인이 필요한 MCP 도구를 실행하려고 합니다.',color,fields,footer:{text:'#'+record.id.slice(0,8)},timestamp:record.requestedAt};
 const id=(action:string)=>prefix+record.id+':'+action;
 const components=pending?[{type:1,components:[{type:2,style:3,label:'✅ 이번만',custom_id:id('o')},...record.singleUse?[]:[{type:2,style:1,label:'🔁 이 세션 동안',custom_id:id('s')}],{type:2,style:4,label:'❌ 거부',custom_id:id('d')}]}]:[];
 return {content:statusLine(record),embeds:[embed],components,allowed_mentions:{parse:[]}};
}

export class DiscordMcpApprovals {
 #bridge:DiscordBridge|undefined;
 #serial:Promise<unknown>=Promise.resolve();
 #timer:NodeJS.Timeout|undefined;
 #closed=false;
 #off:(()=>void)|undefined;
 #attempts=new Map<string,number>();
 constructor(readonly approvals:McpApprovals,readonly options:DiscordMcpApprovalOptions){
  approvals.setManagerCheck('discord',(_kind,userId)=>options.isManager(userId));
 }

 /** Connects the bot (called by the Discord channel service) and starts following the requests. */
 attach(bridge:DiscordBridge){
  this.#bridge=bridge;
  this.#off??=this.approvals.onChange(()=>{void this.sync();});
  if(!this.#timer&&!this.#closed){
   const tick=()=>{this.#timer=setTimeout(()=>{void this.sync().finally(()=>{if(!this.#closed)tick();});},this.options.intervalMs??5_000);this.#timer.unref?.();};
   tick();
  }
  void this.sync();
 }
 async close(){this.#closed=true;clearTimeout(this.#timer);this.#off?.();await this.#serial;}
 handles(customId:string){return customId.startsWith(prefix);}
 #report(error:unknown){try{this.options.onError?.(error);}catch{/* never breaks the loop */}}

 /** Posts the requests not posted yet and edits every message whose request changed. Never throws. */
 sync():Promise<void>{
  const next=this.#serial.then(async()=>{
   const bridge=this.#bridge;
   if(this.#closed||!bridge?.available())return;
   await this.approvals.start();
   for(const record of this.approvals.records()){
    const messages=record.messages.filter(item=>item.platform==='discord');
    if(!messages.length){
     if(record.status!=='pending'||(this.#attempts.get(record.id)??0)>=3)continue;
     await this.#post(bridge,record);
     continue;
    }
    const body=mcpApprovalMessage(record),shown=hash(body);
    if(record.rendered.discord===shown||record.rendered.discord==='removed')continue;
    let ok=true;
    for(const message of messages){try{await bridge.edit(message.channelId,message.messageId,body);}catch(error){ok=false;this.#report(error);}}
    // Decided: the request leaves the chat (AgentOS keeps the record). What cannot be deleted stays, without buttons.
    if(ok&&record.decision&&bridge.remove&&(await Promise.all(messages.map(message=>bridge.remove!(message.channelId,message.messageId).catch(()=>false)))).every(Boolean)){this.approvals.setRendered(record.id,'discord','removed');continue;}
    if(ok)this.approvals.setRendered(record.id,'discord',shown);
   }
  }).catch(error=>this.#report(error));
  this.#serial=next;
  return next;
 }

 async #post(bridge:DiscordBridge,record:McpApprovalRecord){
  let origin:string|null=null;
  // Only a run that started from a Discord user goes back to its conversation; a console or Telegram run asks the managers in DM.
  if(record.origin.kind==='discord'){try{origin=await this.options.sessionChannel?.(record.sessionId)??null;}catch{origin=null;}}
  const managers=bridge.allowedUsers().filter(this.options.isManager),targets:{channelId:string;users:readonly string[]}[]=[];
  if(origin)targets.push({channelId:origin,users:record.origin.userId&&managers.includes(record.origin.userId)?[record.origin.userId]:managers});
  else for(const user of managers.slice(0,5)){
   try{targets.push({channelId:await bridge.openDm(user),users:[user]});}catch(error){this.#report(error);}
  }
  const body=mcpApprovalMessage(record);
  let sent=0;
  for(const {channelId,users} of targets){
   try{this.approvals.attachMessage(record.id,{platform:'discord',channelId,messageId:await bridge.send(channelId,mentionCard(body,users))});sent++;}
   catch(error){this.#report(error);}
  }
  if(sent)this.approvals.setRendered(record.id,'discord',hash(body));
  else this.#attempts.set(record.id,(this.#attempts.get(record.id)??0)+1);
 }

 /** A click on an approval button. Always answers, so Discord never shows a failed interaction. */
 async interact(interaction:Interaction,bridge=this.#bridge){
  if(!bridge)return;
  const respond=(body:Record<string,unknown>)=>bridge.respond(interaction,body);
  const user=interactionUser(interaction);
  if(!user||!this.approvals.mayDecide({kind:'discord',userId:user})){await respond(ephemeral('이 승인 요청은 소유자 또는 관리자만 처리할 수 있습니다.'));return;}
  const match=CustomId.exec(interaction.data.custom_id);
  const record=match?this.approvals.get(match[1]!):undefined;
  if(!match||!record){await respond(ephemeral('이 요청은 더 이상 유효하지 않습니다.'));return;}
  if(record.status!=='pending'){await respond(ephemeral('이미 처리된 요청입니다('+statusLine(record).replace(/\*\*/g,'')+').'));void this.sync();return;}
  const action=match[2]!,decision=action==='o'?'approve-once' as const:action==='s'?'approve-always-this-tool' as const:'deny' as const;
  try{await this.approvals.decide(record.id,{decision},{kind:'discord',userId:user});}
  catch(error){
   await respond(ephemeral(error instanceof AppError&&error.code==='conflict'?'이미 처리된 요청입니다.':'처리하지 못했습니다: '+clip(oneLine(error instanceof Error?error.message:String(error)),300)));
   void this.sync();
   return;
  }
  // A message posted before it was remembered (or by an older Control) is followed from now on too.
  if(interaction.message?.id)this.approvals.attachMessage(record.id,{platform:'discord',channelId:interaction.channel_id,messageId:interaction.message.id});
  await respond({type:6});
  await this.sync();
 }
}
