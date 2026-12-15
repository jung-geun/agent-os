import {AppError,type Principal} from '@agent-os/contracts';
import {interactionUser,type Interaction} from './discord-ask.ts';
import {discordClip,invalidRequest,type DiscordBridge} from './discord-approvals.ts';
import {CardRecord,DiscordCards,cardColors,channelOf,discordManagerPrincipal,ephemeral,managersOnly,modalValue} from './discord-cards.ts';
import {clip,oneLine} from './discord-live.ts';
import type {RemoteAgentService} from './remote-agents.ts';

/**
 * Remote agent plans (remote-agents.ts: install / update / uninstall / 모델 연결 on the owner's SSH servers) as Discord approval cards.
 * A pending plan is posted in the Discord conversation whose run proposed it, else (a plan the owner made in the web console, or a run
 * from the console, Telegram or Slack) in each Discord manager's DM: server, agent, operation, requester, the agent's reason, the steps,
 * "📄 명령 보기" (every step's exact shell text, the key of a model plan only as its placeholder), "✅ 승인" and "❌ 거절".
 *
 * ✅ 승인 approves an ordinary plan (install, update, 모델 연결, an uninstall that keeps the data) with one press, no code to type;
 * only an uninstall that deletes data opens a form asking for the server alias. Either way RemoteAgentService.approvePlan runs exactly
 * like the web console's: it re-derives the plan from the current server record and refuses a changed, expired or already decided
 * plan. A plan of an agent that is busy is queued (⏳ 대기 중 · 앞 작업) and runs, verified again, when the job before it ends. The card then follows the job step by step (⏳ / ✅ / ❌) to its
 * result; a plan decided in the web console, expired or invalidated is shown so too.
 */

const prefix='rap:';
const CustomId=/^rap:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(a|r|d|am|rm)$/;
const stateFile='native-discord-remote-plans.json';
export type RemotePlanCard=Awaited<ReturnType<RemoteAgentService['approvalFeed']>>[number];
export type RemotePlanSource=Pick<RemoteAgentService,'approvalFeed'|'approvePlan'|'rejectPlan'|'onChange'>;
const actionLabels={install:'설치',update:'업데이트',uninstall:'제거',model:'모델 연결'} as const;
const stepIcons={pending:'▫️',running:'⏳',ok:'✅',failed:'❌',skipped:'⏭️',cancelled:'🚫'} as const;
const purging=(plan:RemotePlanCard)=>plan.action==='uninstall'&&plan.options.purge;
const duration=(from:string|null,to:string|null)=>{
 if(!from||!to)return '';
 const ms=Date.parse(to)-Date.parse(from);
 if(!Number.isFinite(ms)||ms<0)return '';
 if(ms<60_000)return (ms/1000).toFixed(1)+'초';
 const seconds=Math.round(ms/1000);return Math.floor(seconds/60)+'분 '+(seconds%60)+'초';
};

export function remotePlanTitle(plan:RemotePlanCard){
 return clip(plan.kindLabel+' '+actionLabels[plan.action]+(purging(plan)?' (데이터 삭제 포함)':'')+' @ '+plan.alias,250);
}
/** What the card says about the plan's state, and its colour. */
function statusOf(plan:RemotePlanCard,decided:CardRecord['decided']):{line:string;color:number}{
 const here=decided?.action;
 switch(plan.state){
  case 'pending':return {line:'🔔 **원격 에이전트 작업 승인 요청**',color:cardColors.pending};
  case 'rejected':return {line:here==='reject'?'❌ 거절됨':'❌ 웹에서 거절됨',color:cardColors.neutral};
  case 'expired':return {line:'⌛ 만료 · 실행하지 않았습니다',color:cardColors.neutral};
  case 'invalidated':return {line:'⚠️ 무효화됨 · 계획 이후 서버나 명령이 바뀌어 실행하지 않았습니다',color:cardColors.bad};
  case 'approved':{
   const who=here==='approve'?'✅ 승인됨':'✅ 웹에서 승인됨',job=plan.job;
   if(job?.state==='queued')return {line:who+' · ⏳ 대기 중'+(job.queuedBehind?' · 앞 작업: '+clip(oneLine(job.queuedBehind),80):''),color:cardColors.busy};
   if(!job||job.state==='running')return {line:who+' · 실행 중…',color:cardColors.busy};
   if(job.state==='succeeded')return {line:who+' · 🎉 완료',color:cardColors.good};
   if(job.state==='cancelled')return {line:who+' · 🚫 작업 취소됨',color:cardColors.neutral};
   const failed=job.steps.find(step=>step.id===job.failedStep);
   return {line:who+' · ❌ 실패'+(failed?' (「'+clip(failed.label,60)+'」)':''),color:cardColors.bad};
  }
 }
}
/** One line per step: before approval numbered, afterwards with the job's state and how long each step took. */
export function remotePlanSteps(plan:RemotePlanCard){
 const lines=plan.job
  ?plan.job.steps.map(step=>stepIcons[step.state]+' '+discordClip(oneLine(step.label),110)+(step.state==='ok'||step.state==='failed'?(duration(step.startedAt,step.endedAt)?' · '+duration(step.startedAt,step.endedAt):''):'')+(step.state==='failed'&&step.exitCode!==null?' · 종료 코드 '+step.exitCode:''))
  :plan.steps.map((step,index)=>(index+1)+'. '+discordClip(oneLine(step.label),110)+(step.stdin?' · 표준입력: '+discordClip(oneLine(step.stdin),80):''));
 const text=lines.join('\n');
 return text.length<=1024?text:clip(text,1024);
}
const requesterOf=(plan:RemotePlanCard)=>plan.origin.kind==='owner'?'웹 콘솔 소유자':discordClip(oneLine(plan.origin.requester),200)+' (에이전트 제안)';
const operationOf=(plan:RemotePlanCard)=>{
 if(plan.action==='model'&&plan.model)return '모델 연결: \''+discordClip(oneLine(plan.model.label),80)+'\' ('+discordClip(plan.model.providerLabel,60)+') · 모델 '+discordClip(plan.model.model,80);
 if(purging(plan))return '제거 · ⚠️ 데이터 폴더까지 영구 삭제';
 if(plan.action==='uninstall')return '제거 · 데이터 폴더는 남김';
 return actionLabels[plan.action]+(plan.options.service?' · 서비스 등록':'');
};

/** The card of a plan in its current state: buttons only while it waits. */
export function remotePlanMessage(plan:RemotePlanCard,record:Pick<CardRecord,'decided'>){
 const {line,color}=statusOf(plan,record.decided);
 const fields:{name:string;value:string;inline?:boolean}[]=[
  {name:'서버',value:discordClip(plan.alias,100)+'\n'+discordClip(plan.target,200),inline:true},
  {name:'에이전트',value:discordClip(plan.kindLabel,100),inline:true},
  {name:'작업',value:operationOf(plan),inline:true},
  {name:'요청자',value:requesterOf(plan),inline:true},
 ];
 if(plan.reason)fields.push({name:'이유 (에이전트가 쓴 글)',value:discordClip(plan.reason,1000)});
 fields.push({name:plan.job?'진행':'단계 ('+plan.steps.length+'개)',value:remotePlanSteps(plan)||'(단계 없음)'});
 if(plan.state==='pending')fields.push({name:'만료',value:'<t:'+Math.floor(Date.parse(plan.expiresAt)/1000)+':R>',inline:true});
 if(record.decided)fields.push({name:record.decided.action==='approve'?'승인한 사람':'거절한 사람',value:'<@'+record.decided.user+'>'+(record.decided.reason?'\n사유: '+discordClip(oneLine(record.decided.reason),300):''),inline:true});
 const result=plan.job?.error??plan.error;
 if(result)fields.push({name:'결과',value:discordClip(oneLine(result),1000)});
 else if(plan.job?.state==='succeeded')fields.push({name:'결과',value:'모든 단계가 끝났습니다'+(plan.job.endedAt?' · 합계 '+duration(plan.job.startedAt,plan.job.endedAt):'')+'.'});
 const warnings=plan.warnings.map(item=>'⚠️ '+discordClip(oneLine(item),400)).join('\n');
 const embed={title:'🛰️ '+remotePlanTitle(plan),description:clip(warnings,1500),color,fields,footer:{text:'#'+plan.id.slice(0,8)+' · 원격 에이전트 · 명령 전체는 📄 명령 보기'},timestamp:plan.createdAt};
 const id=(action:string)=>prefix+plan.id+':'+action;
 const components=plan.state==='pending'?[{type:1,components:[{type:2,style:3,label:purging(plan)?'✅ 승인 (서버 별칭 입력)':'✅ 승인',custom_id:id('a')},{type:2,style:4,label:'❌ 거절',custom_id:id('r')},{type:2,style:2,label:'📄 명령 보기',custom_id:id('d')}]}]:[];
 return {content:line,embeds:[embed],components,allowed_mentions:{parse:[]}};
}

/**
 * "📄 명령 보기": every step's exact shell text, only to the person who pressed. A step's script is split over several embeds when it is
 * long, and the embeds over several messages (Discord: 10 embeds, 6000 characters per message), so nothing is ever cut off.
 */
export function remotePlanCommands(plan:RemotePlanCard):Record<string,unknown>[]{
 const embeds:{title:string;description:string;footer?:{text:string}}[]=[];
 for(const [index,step] of plan.steps.entries()){
  const script=step.script.replaceAll('```','ˋˋˋ'),lang=step.shell==='bash'?'bash':'sh',head=(step.note?discordClip(oneLine(step.note),300)+'\n':'')+(step.stdin?'표준입력: '+discordClip(oneLine(step.stdin),300)+'\n':'')+'제한 시간 '+Math.round(step.timeoutMs/1000)+'초\n';
  const chunks:string[]=[];for(let at=0;at<script.length||at===0;at+=3600)chunks.push(script.slice(at,at+3600));
  for(const [part,chunk] of chunks.entries())embeds.push({title:clip((index+1)+'. '+oneLine(step.label)+(chunks.length>1?' ('+(part+1)+'/'+chunks.length+')':''),250),description:(part===0?head:'')+'```'+lang+'\n'+chunk+'\n```'});
 }
 const messages:Record<string,unknown>[]=[];let current:typeof embeds=[],size=0;
 const header='📄 **'+remotePlanTitle(plan)+'** — 실행할 명령 전체 · 계획 지문 '+plan.hash.slice(0,12)+'…'+(plan.action==='model'?'\n🔒 API 키는 자리표시자로만 보입니다. 승인 뒤 실행할 때만 읽어 해당 단계의 SSH 표준입력으로 보냅니다.':'');
 const flush=()=>{if(!current.length)return;messages.push({...messages.length?{}:{content:header},embeds:current,flags:64,allowed_mentions:{parse:[]}});current=[];size=0;};
 for(const embed of embeds){
  const length=embed.title.length+embed.description.length;
  if(current.length>=10||size+length>5600)flush();
  current.push(embed);size+=length;
 }
 flush();
 if(!messages.length)messages.push({content:header+'\n(단계 없음)',flags:64,allowed_mentions:{parse:[]}});
 return messages;
}

/** Only an uninstall that deletes data asks for confirmation: the server alias. */
export function remoteApproveModal(plan:RemotePlanCard){
 const rows:Record<string,unknown>[]=[{type:1,components:[{type:4,custom_id:'alias',style:1,label:clip('데이터 영구 삭제: 서버 별칭 '+plan.alias+' 입력',45),min_length:1,max_length:100,required:true}]}];
 return {custom_id:prefix+plan.id+':am',title:'원격 에이전트 작업 승인 (데이터 삭제)',components:rows};
}
export function remoteRejectModal(plan:RemotePlanCard){
 return {custom_id:prefix+plan.id+':rm',title:'원격 에이전트 작업 거절',components:[{type:1,components:[{type:4,custom_id:'reason',style:2,label:'거절 사유 (선택)',required:false,max_length:500}]}]};
}

export interface DiscordRemoteApprovalOptions {
 /** The Discord channel of a native agent session when it is a Discord conversation, else null. */
 sessionChannel?:(sessionId:string)=>Promise<string|null>;
 isManager:(userId:string)=>boolean;
 /** A plan the owner just made in the web console waits this long before it goes to the managers' DMs (they may decide it right there). */
 ownerGraceMs?:number;
 intervalMs?:number;
 now?:()=>number;
 onError?:(error:unknown)=>void;
}

export class DiscordRemoteApprovals {
 readonly cards:DiscordCards<RemotePlanCard>;
 #off:(()=>void)|undefined;
 /** Plans being decided right now: a second press while one is under way is refused, so a double press acts once. */
 #inflight=new Set<string>();
 constructor(store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},readonly plans:RemotePlanSource,readonly options:DiscordRemoteApprovalOptions){
  this.cards=new DiscordCards(store,stateFile,{
   list:()=>plans.approvalFeed(),
   id:plan=>plan.id,
   pending:plan=>plan.state==='pending',
   ready:(plan,now)=>plan.origin.kind!=='owner'||now-Date.parse(plan.createdAt)>=(options.ownerGraceMs??60_000),
   origin:async plan=>plan.origin.kind==='agent'&&plan.origin.sessionId&&options.sessionChannel?channelOf(await options.sessionChannel(plan.origin.sessionId)):null,
   render:(plan,record)=>remotePlanMessage(plan,record),
  },{isManager:options.isManager,...options.intervalMs!==undefined?{intervalMs:options.intervalMs}:{},...options.now?{now:options.now}:{},...options.onError?{onError:options.onError}:{}});
 }
 /** Connects the bot (called by the Discord channel service) and starts following the plans. */
 attach(bridge:DiscordBridge){this.#off??=this.plans.onChange(()=>this.cards.poke());this.cards.attach(bridge);}
 async close(){this.#off?.();await this.cards.close();}
 handles(customId:string){return customId.startsWith(prefix);}
 sync(){return this.cards.sync();}

 /** A click on a card button, or a submitted form. Always answers, so Discord never shows a failed interaction. */
 async interact(interaction:Interaction,bridge=this.cards.bridge){
  if(!bridge)return;
  const respond=(body:Record<string,unknown>)=>bridge.respond(interaction,body);
  const user=interactionUser(interaction);
  if(!user||!this.options.isManager(user)){await respond(ephemeral(managersOnly));return;}
  const match=CustomId.exec(interaction.data.custom_id);
  if(!match){await respond(ephemeral(invalidRequest));return;}
  const [,id,action]=match as unknown as [string,string,string];
  const find=async()=>(await this.plans.approvalFeed().catch(()=>[] as RemotePlanCard[])).find(item=>item.id===id);
  const plan=await find();
  if(!plan){await respond(ephemeral(invalidRequest));return;}
  if(action==='d'){
   const [first,...rest]=remotePlanCommands(plan);
   await respond({type:4,data:first});
   for(const body of rest)await bridge.followup(interaction,body).catch(error=>this.cards.report(error));
   return;
  }
  if(plan.state!=='pending'||this.#inflight.has(id)){
   await respond(ephemeral(plan.state==='pending'?'이미 처리 중입니다.':'이미 처리된 요청입니다('+statusOf(plan,this.cards.record(id)?.decided??null).line.replace(/\*\*/g,'')+').'));
   void this.sync();
   return;
  }
  if(action==='a'&&purging(plan)){await respond({type:9,data:remoteApproveModal(plan)});return;}
  if(action==='r'){await respond({type:9,data:remoteRejectModal(plan)});return;}
  if(action==='am'){
   if(purging(plan)&&modalValue(interaction,'alias')!==plan.alias){await respond(ephemeral('데이터까지 지우려면 서버 별칭('+plan.alias+')을 정확히 입력해야 합니다. 승인하지 않았습니다.'));return;}
  }
  // Taken before anything waits, so a second press while this one runs is refused above.
  this.#inflight.add(id);
  try{
   const fresh=await find();
   if(fresh?.state!=='pending'){await respond(ephemeral('이미 처리된 요청입니다.'));return;}
   await respond({type:6});
   const approve=action==='a'||action==='am',principal:Principal=discordManagerPrincipal(user);
   const decided={action:approve?'approve' as const:'reject' as const,user,...!approve&&modalValue(interaction,'reason')?{reason:clip(modalValue(interaction,'reason'),500)}:{}};
   await this.cards.decided(id,decided,interaction,false);
   try{
    if(approve)await this.plans.approvePlan(principal,id,{hash:plan.hash,...purging(plan)?{confirm:plan.alias}:{}});
    else await this.plans.rejectPlan(principal,id);
   }catch(error){
    await this.cards.decided(id,null,interaction,false);
    const message=error instanceof AppError||error instanceof Error?error.message:String(error);
    await bridge.followup(interaction,{content:'⚠️ '+(approve?'승인':'거절')+'하지 못했습니다: '+clip(oneLine(message),400),flags:64,allowed_mentions:{parse:[]}}).catch(failure=>this.cards.report(failure));
    void this.sync();
    return;
   }
   await this.cards.sync();
  }finally{this.#inflight.delete(id);}
 }
}
