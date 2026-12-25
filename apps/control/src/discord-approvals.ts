import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {UpgradeProposal,UpgradeState,UpgradeStep} from '@agent-os/contracts/upgrade';
import type {PrivateStore} from './config.ts';
import {interactionUser,mentionCard,type Interaction} from './discord-ask.ts';
import {clip,oneLine} from './discord-live.ts';

/**
 * Owner approvals in Discord. When an AgentOS upgrade proposal is waiting for the owner, the bot posts it, as an embed with
 * "✅ 승인", "❌ 거절" and "📄 자세히" buttons, in the Discord conversation whose run proposed it, else in each allowed user's DM.
 * Approving opens a form that asks for the first six characters of the proposal's confirm code (shown in the form), then calls
 * the same UpgradeService method as the web window. The message follows the proposal to its end: approved and applying, the
 * final result with its steps, rejected, decided in the web window, superseded or expired.
 *
 * The buttons carry the proposal id itself, so a click after a restart still finds what it belongs to. Which messages show
 * which proposal is kept in a small JSON file in Control's private store, so they are still updated after a restart (the
 * upgrade runner restarts Control in the middle of every upgrade).
 */

const stateFile='native-discord-approvals.json';
const Snowflake=z.string().regex(/^\d{5,25}$/);
const prefix='apv:';
const CustomId=/^apv:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(a|r|d|am|rm)$/;
/** States in which nothing more will happen to an upgrade: its message is final. */
const finalStates:ReadonlySet<UpgradeState>=new Set(['succeeded','rolled_back','failed','rejected','expired','uncertain','reverted','manual']);
const stepLabels:Record<UpgradeStep['name'],string>={drain:'실행 중인 작업 정리',recheck:'소스 확인',backup:'백업',stop:'AgentOS 중지',apply:'파일 적용',verify:'타입 검사',build:'웹 빌드',start:'다시 시작',health:'정상 확인',rollback:'이전 버전 복구',revert:'되돌리기'};
const stepIcons:Record<UpgradeStep['state'],string>={running:'⏳',ok:'✅',failed:'❌',skipped:'⏭️'};
const proposerLabels:Record<UpgradeProposal['proposer'],string>={agent:'에이전트 제안',owner:'소유자 제안',release:'릴리스'};
const colors={pending:0xf0b232,busy:0x5865f2,good:0x23a55a,bad:0xda373c,neutral:0x80848e} as const;
export const invalidRequest='이 요청은 더 이상 유효하지 않습니다.';

const Record_=z.object({
 messages:z.array(z.object({channelId:Snowflake,messageId:Snowflake})).max(10).default([]),
 /** The Discord channel of the conversation whose run proposed it; null: the owner's DMs. */
 origin:Snowflake.nullable().default(null),
 /** Hash of what the messages show now, so they are edited only when something changed. */
 shown:z.string().max(100).default(''),
 /** Failed attempts to post it; given up after a few so a refused DM is not retried forever. */
 attempts:z.number().int().nonnegative().default(0),
 /** Set when the decision was made in Discord; otherwise a decision is shown as made in the web window. */
 decided:z.object({action:z.enum(['approve','reject']),user:z.string().max(30),reason:z.string().max(500).optional()}).nullable().default(null),
 at:z.number(),
});
type ApprovalRecord=z.infer<typeof Record_>;
const Saved=z.object({items:z.record(z.string(),Record_)});

/** The part of UpgradeService the approvals use: exactly what the web window's routes call. */
export interface ApprovalUpgrades {
 list():Promise<UpgradeProposal[]>;
 approve(id:string,body:unknown):Promise<UpgradeProposal>;
 reject(id:string):Promise<UpgradeProposal>;
}

/** What the Discord bot lets this feature do: post and edit its own messages, open a DM with an allowed user, answer its interactions. */
export interface DiscordBridge {
 /** Connected and ready to post. */
 available():boolean;
 allowedUsers():readonly string[];
 send(channelId:string,body:Record<string,unknown>):Promise<string>;
 edit(channelId:string,messageId:string,body:Record<string,unknown>):Promise<void>;
 /** Deletes a message of the bot; false when Discord refused. */
 remove?(channelId:string,messageId:string):Promise<boolean>;
 /** The DM channel with a user. */
 openDm(userId:string):Promise<string>;
 /** The interaction's first response (within Discord's three seconds). */
 respond(interaction:Interaction,body:Record<string,unknown>):Promise<void>;
 /** A later message about the interaction (after a deferred response). */
 followup(interaction:Interaction,body:Record<string,unknown>):Promise<void>;
}

export interface DiscordApprovalOptions {
 /** The Discord channel of a native agent session when it is a Discord conversation, else null. */
 sessionChannel?:(sessionId:string)=>Promise<string|null>;
 /** An https origin of the web UI: "자세히" then links there instead of answering with the details. */
 publicUrl?:string|undefined;
 /** How often the proposals are read for changes (decided in the web window, progress, expiry). */
 intervalMs?:number;
 /** A pending proposal younger than this without a known origin waits, so the origin of a proposal just made can arrive first. */
 graceMs?:number;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}

const ephemeral=(content:string)=>({type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
/**
 * Text written by an agent or a person (a summary, a step's error, a reason), made safe to put into a Discord message: Discord would
 * render its backticks as code (a summary that mentioned "```markdown", "```table" or "```csv/tsv" showed as code boxes holding "·"),
 * `||` as spoilers and the underscores of snake_case names as italics. Those are escaped with backslashes, which Discord hides, so
 * the text reads exactly as written; headings, lists, bold and links keep working. Web addresses are left alone (a backslash in one
 * would become part of the link).
 */
export function discordText(value:string){
 return value.split(/(https?:\/\/[^\s<>()`|]+)/g).map((part,index)=>index%2?part:part.replace(/[\\`|]/g,match=>'\\'+match).replace(/(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}])/gu,'\\_')).join('');
}
/** Escapes, then cuts to `max` without leaving half of an escape at the end. */
export function discordClip(value:string,max:number){
 const escaped=discordText(value);
 if(escaped.length<=max)return escaped;
 let cut=clip(escaped,max);
 // An odd run of backslashes before the ellipsis would escape it: drop the dangling one.
 const tail=/(\\+)…$/.exec(cut)?.[1];
 if(tail&&tail.length%2===1)cut=cut.slice(0,-(tail.length+1))+'\\'.repeat(tail.length-1)+'…';
 return cut;
}
/** Discord refuses an embed whose title, description, field names and values and footer add up to more than 6000 characters. */
export const embedLimit=6000;
const embedLength=(embed:{title?:string;description?:string;fields?:{name:string;value:string}[];footer?:{text:string}})=>(embed.title?.length??0)+(embed.description?.length??0)+(embed.fields??[]).reduce((sum,field)=>sum+field.name.length+field.value.length,0)+(embed.footer?.text.length??0);
export function upgradeTitle(item:Pick<UpgradeProposal,'summary'|'version'>){
 const line=item.summary.split('\n').map(text=>text.replace(/^#+\s*/,'').trim()).find(Boolean)??'';
 return line?discordClip(line,200):item.version?'AgentOS '+item.version:'AgentOS 업그레이드';
}
const code6=(proposal:UpgradeProposal)=>proposal.confirm.slice(0,6);
const duration=(ms:number)=>{
 if(!Number.isFinite(ms)||ms<0)return '';
 if(ms<60_000)return (ms/1000).toFixed(1)+'초';
 const seconds=Math.round(ms/1000);
 return Math.floor(seconds/60)+'분 '+(seconds%60)+'초';
};
/**
 * One line per step with how long it took (the time since the step before it), and the total. The running step shows its note (the
 * drain: "실행 중인 작업 1개 정리 중…"), the drain its result ("작업 1개 저장됨") and a failed step its error. When that does not fit
 * the 1024 characters of a field, only the newest step keeps its note, so the newest lines are never the ones cut off.
 */
export function stepsSummary(proposal:UpgradeProposal){
 const start=Date.parse(proposal.decidedAt??proposal.createdAt);
 const render=(notes:'all'|'last')=>{
  let previous=start;
  const lines=proposal.steps.map((step,index)=>{
   const at=Date.parse(step.at),took=step.state==='running'?'':duration(at-previous);
   if(step.state!=='running')previous=at;
   const noted=step.detail&&(step.state==='failed'||step.state==='running'||step.name==='drain')&&(notes==='all'||step.state==='failed'||index===proposal.steps.length-1);
   return stepIcons[step.state]+' '+stepLabels[step.name]+(took?' · '+took:'')+(noted?' — '+discordClip(oneLine(step.detail),step.state==='failed'?120:80):'');
  });
  const last=proposal.steps.at(-1);
  if(last&&finalStates.has(proposal.state))lines.push('합계 '+duration(Date.parse(last.at)-start));
  return lines.join('\n');
 };
 const full=render('all');
 return full.length<=1024?full:clip(render('last'),1024);
}
const changeLine=(proposal:UpgradeProposal)=>{
 const added=proposal.files.reduce((sum,file)=>sum+(file.lines_added??0),0),removed=proposal.files.reduce((sum,file)=>sum+(file.lines_removed??0),0);
 return '파일 '+proposal.files.length+'개 · +'+added+' −'+removed;
};

/** What the message says about the proposal's state, and its colour. */
function statusOf(proposal:UpgradeProposal,decided:ApprovalRecord['decided']):{line:string;color:number}{
 const here=decided?.action;
 switch(proposal.state){
  case 'pending':return {line:'🔔 **AgentOS 업그레이드 승인 요청**',color:colors.pending};
  case 'approved':case 'running':return {line:(here==='approve'?'✅ 승인됨':'✅ 웹에서 승인됨')+' · 적용 중…',color:colors.busy};
  case 'succeeded':return {line:(here==='approve'?'✅ 승인됨':'✅ 웹에서 승인됨')+' · 🎉 적용 완료',color:colors.good};
  case 'rolled_back':return {line:'↩️ 적용 실패 · 이전 버전으로 복구됨',color:colors.bad};
  case 'failed':return {line:'❌ 적용 실패 · 바뀐 것 없음',color:colors.bad};
  case 'uncertain':return {line:'⚠️ 확인 필요 · 업그레이드 상태를 확인하세요',color:colors.bad};
  case 'reverted':return {line:'↩️ 되돌림',color:colors.neutral};
  case 'manual':return {line:'🛠️ 직접 설치 필요',color:colors.neutral};
  case 'expired':return {line:'⌛ 만료',color:colors.neutral};
  case 'rejected':
   if(here==='reject')return {line:'❌ 거절됨',color:colors.neutral};
   if(proposal.result?.message.includes('대체'))return {line:'↪️ 새 제안으로 대체됨',color:colors.neutral};
   return {line:'❌ 웹에서 거절됨',color:colors.neutral};
 }
}

/** The approval message for a proposal in its current state: buttons only while it waits. */
export function approvalMessage(proposal:UpgradeProposal,record:Pick<ApprovalRecord,'decided'>,publicUrl?:string){
 const {line,color}=statusOf(proposal,record.decided);
 const fields:{name:string;value:string;inline?:boolean}[]=[{name:'변경',value:changeLine(proposal),inline:true}];
 if(proposal.migrations.length)fields.push({name:'DB 마이그레이션',value:discordClip(proposal.migrations.length+'개: '+proposal.migrations.join(', '),1024),inline:true});
 if(proposal.reload)fields.push({name:'반영 방식',value:({none:'재시작 없음(문서·테스트)',web:'웹만 즉시 반영 · 중단 없음',worker:'워커만 교체 · 중단 없음',restart:'전체 재시작 · 약 '+proposal.reload.downtimeSeconds+'초 중단'} as const)[proposal.reload.mode],inline:true});
 if(proposal.state==='pending')fields.push({name:'만료',value:'<t:'+Math.floor(Date.parse(proposal.expiresAt)/1000)+':R>',inline:true});
 else fields.push({name:'상태',value:clip(line.replace(/\*\*/g,''),1024)});
 if(record.decided){
  const who='<@'+record.decided.user+'>';
  fields.push({name:record.decided.action==='approve'?'승인한 사람':'거절한 사람',value:who+(record.decided.reason?'\n사유: '+discordClip(oneLine(record.decided.reason),400):''),inline:true});
 }
 if(proposal.steps.length)fields.push({name:'진행',value:stepsSummary(proposal)});
 if(proposal.result&&proposal.state!=='pending')fields.push({name:'결과',value:discordClip(proposal.result.message,1024)});
 const embed={title:upgradeTitle(proposal),description:'',color,fields,footer:{text:'#'+proposal.id.slice(0,8)+' · '+proposerLabels[proposal.proposer]},timestamp:proposal.createdAt};
 // The summary gets what the embed limit leaves after everything else, so a long summary never makes Discord refuse the edit.
 embed.description=proposal.summary.trim()?discordClip(proposal.summary,Math.max(200,Math.min(3500,embedLimit-embedLength(embed)-50))):'(설명 없음)';
 const id=(action:string)=>prefix+proposal.id+':'+action;
 const details=publicUrl?{type:2,style:5,label:'📄 자세히',url:publicUrl}:{type:2,style:2,label:'📄 자세히',custom_id:id('d')};
 const components=proposal.state==='pending'?[{type:1,components:[{type:2,style:3,label:'✅ 승인',custom_id:id('a')},{type:2,style:4,label:'❌ 거절',custom_id:id('r')},details]}]:[];
 return {content:line,embeds:[embed],components,allowed_mentions:{parse:[]}};
}

/** The form "✅ 승인" opens: the first six characters of the confirm code must be typed, and new migrations accepted explicitly. */
export function approveModal(proposal:UpgradeProposal){
 const rows:Record<string,unknown>[]=[{type:1,components:[{type:4,custom_id:'code',style:1,label:clip('확인 코드 '+code6(proposal)+' 를 그대로 입력하세요',45),min_length:6,max_length:6,required:true}]}];
 if(proposal.migrations.length)rows.push({type:1,components:[{type:4,custom_id:'migrations',style:1,label:'DB 마이그레이션은 되돌릴 수 없습니다: 동의 입력',min_length:2,max_length:10,required:true}]});
 return {custom_id:prefix+proposal.id+':am',title:'AgentOS 업그레이드 승인',components:rows};
}
export function rejectModal(proposal:UpgradeProposal){
 return {custom_id:prefix+proposal.id+':rm',title:'AgentOS 업그레이드 거절',components:[{type:1,components:[{type:4,custom_id:'reason',style:2,label:'거절 사유 (선택)',required:false,max_length:500}]}]};
}
/** Everything "📄 자세히" shows when there is no web address to link to. */
export function detailsMessage(proposal:UpgradeProposal){
 // A path is shown as inline code, where a backslash does not escape: a backtick in it would end the code early.
 const files=proposal.files.slice(0,25).map(file=>'`'+clip(file.path.replaceAll('`','ˋ'),120)+'` '+({create:'추가',modify:'수정',delete:'삭제'} as const)[file.op]+(file.lines_added!==null||file.lines_removed!==null?' +'+(file.lines_added??0)+' −'+(file.lines_removed??0):''));
 if(proposal.files.length>25)files.push('…외 '+(proposal.files.length-25)+'개');
 const description=discordClip(proposal.summary,2500)+'\n\n**파일**\n'+files.join('\n');
 const fields=[{name:'변경',value:changeLine(proposal),inline:true},{name:'만료',value:'<t:'+Math.floor(Date.parse(proposal.expiresAt)/1000)+':R>',inline:true}];
 if(proposal.migrations.length)fields.push({name:'DB 마이그레이션',value:discordClip(proposal.migrations.join(', '),1024),inline:false});
 if(proposal.reload)fields.push({name:'반영 방식',value:({none:'재시작 없음(문서·테스트)',web:'웹만 즉시 반영 · 중단 없음',worker:'워커만 교체 · 중단 없음',restart:'전체 재시작 · 약 '+proposal.reload.downtimeSeconds+'초 중단'} as const)[proposal.reload.mode],inline:true});
 return {type:4,data:{flags:64,allowed_mentions:{parse:[]},embeds:[{title:upgradeTitle(proposal),description:clip(description,4096),fields,footer:{text:'#'+proposal.id.slice(0,8)+' · 전체 변경 내용(diff)은 AgentOS 웹의 "AgentOS 업그레이드" 창에서 볼 수 있습니다.'}}]}};
}
const modalValue=(interaction:Interaction,id:string)=>interaction.data.components?.flatMap(row=>row.components).find(item=>item.custom_id===id)?.value?.trim()??'';
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);

export class DiscordApprovals {
 #bridge:DiscordBridge|undefined;
 #items=new Map<string,ApprovalRecord>();
 #loaded=false;
 #serial:Promise<unknown>=Promise.resolve();
 #timer:NodeJS.Timeout|undefined;
 #closed=false;
 /** Proposals being decided right now: a second click while one is under way is refused, so a double press acts once. */
 #inflight=new Set<string>();

 constructor(readonly store:PrivateStore,readonly upgrades:ApprovalUpgrades,readonly options:DiscordApprovalOptions={}){}

 /** Connects the bot. Called once by the Discord channel service. */
 attach(bridge:DiscordBridge){this.#bridge=bridge;void this.sync();}

 start(){
  if(this.#timer||this.#closed)return;
  const tick=()=>{this.#timer=setTimeout(()=>{void this.sync().finally(()=>{if(!this.#closed)tick();});},this.options.intervalMs??5_000);this.#timer.unref?.();};
  tick();
  void this.sync();
 }

 async close(){this.#closed=true;clearTimeout(this.#timer);this.#timer=undefined;await this.#serial;}

 #report(message:string){try{this.options.onError?.(new Error(message));}catch{/* an observer never breaks the loop */}}
 #now(){return (this.options.now??Date.now)();}

 /** A proposal the native agent just made in a session: it goes to that session's Discord conversation when it is one. */
 proposed(result:unknown,context:{sessionId:string}){
  const parsed=z.object({id:z.uuid(),state:z.string()}).loose().safeParse(result);
  if(!parsed.success||parsed.data.state!=='pending')return;
  const proposal=parsed.data;
  void this.#run(async()=>{
   let origin:string|null=null;
   try{origin=await this.options.sessionChannel?.(context.sessionId)??null;}catch{origin=null;}
   if(origin!==null&&!Snowflake.safeParse(origin).success)origin=null;
   const current=this.#items.get(proposal.id);
   if(current)return;
   this.#items.set(proposal.id,Record_.parse({origin,at:this.#now()}));
   await this.#save();
  }).catch(()=>this.#report('Discord 승인 요청의 대화를 기록하지 못했습니다.')).then(()=>this.sync());
 }

 handles(customId:string){return customId.startsWith(prefix);}

 /** Runs `task` after everything queued before it, so reads and writes of the records never interleave. */
 #run<T>(task:()=>Promise<T>):Promise<T>{
  const next=this.#serial.then(async()=>{await this.#load();return task();});
  this.#serial=next.catch(()=>{});
  return next;
 }

 async #load(){
  if(this.#loaded)return;
  this.#loaded=true;
  try{
   const text=await this.store.get(stateFile);
   const parsed=text===undefined?undefined:Saved.safeParse(JSON.parse(text));
   if(parsed?.success)for(const [id,item] of Object.entries(parsed.data.items))this.#items.set(id,item);
  }catch{this.#report('Discord 승인 요청 기록을 읽지 못했습니다. 새로 시작합니다.');}
 }

 async #save(){
  // The newest 50 are enough: older ones are long decided.
  const entries=[...this.#items.entries()].sort((a,b)=>b[1].at-a[1].at).slice(0,50);
  this.#items=new Map(entries);
  try{await this.store.set(stateFile,JSON.stringify({items:Object.fromEntries(entries)}));}catch{this.#report('Discord 승인 요청 기록을 저장하지 못했습니다.');}
 }

 /**
  * Reads the proposals and brings Discord up to date: a pending proposal not posted yet is posted, and every message whose
  * proposal changed (decided anywhere, progressing, finished, expired) is edited. Never throws.
  */
 sync():Promise<void>{
  return this.#run(async()=>{
   const bridge=this.#bridge;
   if(this.#closed||!bridge?.available())return;
   let proposals:UpgradeProposal[];
   try{proposals=await this.upgrades.list();}catch{this.#report('업그레이드 제안을 읽지 못했습니다.');return;}
   let changed=false;
   const byId=new Map(proposals.map(item=>[item.id,item]));
   for(const proposal of proposals){
    if(proposal.state!=='pending'||proposal.proposer==='release')continue;
    let record=this.#items.get(proposal.id);
    if(record&&(record.messages.length||record.attempts>=3))continue;
    // No one to ask in Discord yet: the web window and its bell still have it, and it is posted once someone is allowed.
    if(!record?.origin&&!bridge.allowedUsers().length)continue;
    if(!record){
     // Just made: its origin may still be on the way from the agent's tool call.
     if(this.#now()-Date.parse(proposal.createdAt)<(this.options.graceMs??2_000))continue;
     record=Record_.parse({at:this.#now()});
     this.#items.set(proposal.id,record);
    }
    changed=true;
    await this.#post(bridge,proposal,record);
   }
   for(const [id,record] of this.#items){
    const proposal=byId.get(id);
    if(!proposal){
     // No longer listed (only the newest 30 are): nothing more will change on it.
     if(this.#now()-record.at>7*24*60*60*1000){this.#items.delete(id);changed=true;}
     continue;
    }
    if(!record.messages.length)continue;
    const body=approvalMessage(proposal,record,this.options.publicUrl),shown=hash(body);
    if(shown===record.shown)continue;
    let ok=true;
    for(const message of record.messages){
     try{await bridge.edit(message.channelId,message.messageId,body);}
     catch{ok=false;this.#report('Discord 승인 요청 메시지를 고치지 못했습니다.');}
    }
    // A failed edit is tried again on the next pass.
    if(ok){record.shown=shown;changed=true;}
   }
   if(changed)await this.#save();
  }).catch(()=>{this.#report('Discord 승인 요청을 갱신하지 못했습니다.');});
 }

 async #post(bridge:DiscordBridge,proposal:UpgradeProposal,record:ApprovalRecord){
  const body=approvalMessage(proposal,record,this.options.publicUrl);
  const targets:{channelId:string;users:readonly string[]}[]=[];
  if(record.origin)targets.push({channelId:record.origin,users:bridge.allowedUsers()});
  else{
   for(const user of bridge.allowedUsers().slice(0,5)){
    try{targets.push({channelId:await bridge.openDm(user),users:[user]});}catch{this.#report('Discord DM을 열지 못해 승인 요청을 보내지 못했습니다.');}
   }
  }
  for(const {channelId,users} of targets){
   try{record.messages.push({channelId,messageId:await bridge.send(channelId,mentionCard(body,users))});}
   catch{this.#report('Discord에 승인 요청을 올리지 못했습니다.');}
  }
  if(record.messages.length)record.shown=hash(body);
  else record.attempts++;
 }

 /** A click on an approval button, or a submitted approval form. Always answers, so Discord never shows a failed interaction. */
 async interact(interaction:Interaction,bridge=this.#bridge){
  if(!bridge)return;
  const respond=(body:Record<string,unknown>)=>bridge.respond(interaction,body);
  const user=interactionUser(interaction);
  if(!user||!bridge.allowedUsers().includes(user)){await respond(ephemeral('이 승인 요청은 허용된 소유자만 처리할 수 있습니다.'));return;}
  const match=CustomId.exec(interaction.data.custom_id);
  if(!match){await respond(ephemeral(invalidRequest));return;}
  const [,id,action]=match as unknown as [string,string,string];
  let proposal:UpgradeProposal|undefined;
  try{proposal=(await this.upgrades.list()).find(item=>item.id===id);}catch{proposal=undefined;}
  if(!proposal){await respond(ephemeral(invalidRequest));return;}
  if(action==='d'){await respond(detailsMessage(proposal));return;}
  if(proposal.state!=='pending'||this.#inflight.has(id)){
   await respond(ephemeral(proposal.state==='pending'?'이미 처리 중입니다.':'이미 처리된 요청입니다('+statusOf(proposal,this.#items.get(id)?.decided??null).line.replace(/\*\*/g,'')+').'));
   void this.sync();
   return;
  }
  if(action==='a'){await respond({type:9,data:approveModal(proposal)});return;}
  if(action==='r'){await respond({type:9,data:rejectModal(proposal)});return;}
  if(action==='am'){
   if(modalValue(interaction,'code').toLowerCase()!==code6(proposal)){await respond(ephemeral('확인 코드가 다릅니다. 승인하지 않았습니다. 다시 눌러 정확히 입력하세요.'));return;}
   if(proposal.migrations.length&&modalValue(interaction,'migrations')!=='동의'){await respond(ephemeral('DB 마이그레이션에 "동의"를 입력해야 승인할 수 있습니다. 승인하지 않았습니다.'));return;}
  }
  // Taken before anything waits, so a second press while this one runs is refused above.
  this.#inflight.add(id);
  try{
   // Read again now that it is taken: a press that read the list before an earlier one finished must not decide it twice.
   const fresh=await this.upgrades.list().then(items=>items.find(item=>item.id===id),()=>undefined);
   if(fresh?.state!=='pending'){await respond(ephemeral('이미 처리된 요청입니다.'));return;}
   await respond({type:6});
   const decided={action:action==='am'?'approve' as const:'reject' as const,user,...action==='rm'&&modalValue(interaction,'reason')?{reason:clip(modalValue(interaction,'reason'),500)}:{}};
   try{
    if(action==='am')await this.upgrades.approve(id,{confirm:proposal.confirm,...proposal.migrations.length?{acceptMigrations:true}:{}});
    else await this.upgrades.reject(id);
   }catch(error){
    const message=error instanceof Error?error.message:String(error);
    await bridge.followup(interaction,{content:'⚠️ '+(decided.action==='approve'?'승인':'거절')+'하지 못했습니다: '+clip(oneLine(message),400),flags:64,allowed_mentions:{parse:[]}}).catch(()=>this.#report('Discord에 승인 실패를 알리지 못했습니다.'));
    void this.sync();
    return;
   }
   await this.#run(async()=>{
    const record=this.#items.get(id)??Record_.parse({at:this.#now()});
    record.decided=decided;
    // A message posted before the record was kept (or by an older Control) is followed from now on too.
    const message=interaction.message?.id;
    if(message&&!record.messages.some(item=>item.messageId===message)&&record.messages.length<10)record.messages.push({channelId:interaction.channel_id,messageId:message});
    this.#items.set(id,record);
    await this.#save();
   });
   await this.sync();
  }finally{this.#inflight.delete(id);}
 }
}
