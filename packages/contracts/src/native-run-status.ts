import {ExternalModelSummary,ModelReply,ModelReplySummary,withoutAccountEmail} from './native-reply.ts';
import type {NativeUsages,NativeUsageWindow} from './native-agent.ts';
import {ownWindows,windowLeft} from './stored-quota.ts';
import {windowSpan as span} from './native-statusbar.ts';
import {shortModelName} from './native-failover.ts';
import {PermissionMode,permissionModeInfo} from './permission-mode.ts';

/**
 * What a chat shows about the run it follows, in one short line (Discord, Telegram, Slack and the web share it):
 * "🧠 Opus 5.5 · effort high · 턴 47/∞ · 쿼터 5h 62% 남음 (리셋 21:40) · 주간 81%". Folded from the run's own events
 * (run.started: model, effort, connectionLabel; run.usage and run.finished: turns, totalTokens; run.failover: the model that stood in;
 * run.model_changed: a model chosen while the run works, "다음 턴: X" while it waits for the next model request, then the model itself);
 * the quota comes from the `/usages` overview and the turn limit from the checkpoint settings, both given by the caller. Every part
 * that is not known is left out. Account names (mostly e-mail addresses) are only used to find the quota and are never printed.
 */
export interface RunStatus {
 reply?:ModelReply;
 change?:string;
 replies?:ModelReplySummary[];
 externalReplies?:ExternalModelSummary[];
 sandbox?:{alias:string;state:string};
 /** The model id now serving the run, its readable name when an event carried one, and the effort applied to it. */
 model:string|null;name:string|null;effort:string|null;
 /** Model calls so far and the tokens they used. */
 turns:number;tokens:number;
 /** A CLI usage snapshot is replaced, not summed, when its request reports final usage. */
 provisionalUsage?:true;
 /** The label of the connection (account) serving the run, to find its quota window; never printed. */
 connection:string|null;
 /** Set while another model stands in: the readable name of the one it replaced. */
 replaced:string|null;
 /** A model chosen while the run works, waiting for the run's next model request (run.model_changed "pending"): its readable name. */
 pending?:{model:string;name:string}|null;
 /** The tool permission mode the run works in (run.started, then run.mode when it is switched during the run). */
 mode?:string|null;
 /** The conversation's context now: tokens in it and the model's window (run.usage contextTokens/contextWindow). */
 context?:{tokens:number;window:number}|null;
}
export const newRunStatus=():RunStatus=>({model:null,name:null,effort:null,turns:0,tokens:0,connection:null,replaced:null,pending:null,mode:null,context:null});
export interface RunStatusEvent {type:string;payload:Record<string,unknown>}
const text=(value:unknown)=>typeof value==='string'&&value.trim()?value.trim().slice(0,120):null;
const count=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?Math.floor(value):null;

/** Folds one event into the status. */
export function applyRunStatus(status:RunStatus,event:RunStatusEvent):void{
 const payload=event.payload;
 if((event.type==='run.started'||event.type==='run.usage')&&typeof payload.sandbox==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(payload.sandbox)){
  const state=payload.sandboxState==='connected'?'연결됨':payload.sandboxState==='reconnecting'?'재연결 중':'끊김';status.sandbox={alias:payload.sandbox,state};
 }else if(event.type==='run.started'){delete status.sandbox;}
 switch(event.type){
  case 'run.started':{
   const model=text(payload.model);
   if(model&&model!==status.model){status.model=model;status.name=text(payload.modelName)??(status.replaced?status.name:null);}
   else if(text(payload.modelName))status.name=text(payload.modelName);
   status.effort=text(payload.effort)??status.effort;
   status.connection=text(payload.connectionLabel)??status.connection;
   status.mode=text(payload.permissionMode)??status.mode??null;
   break;
  }
  case 'run.mode':status.mode=text(payload.permissionMode)??status.mode??null;break;
  case 'run.usage':{
   const {data:reply}=ModelReply.safeParse(payload.reply),before=status.reply;
   if(reply&&reply.stopReason!=='error'&&reply.stopReason!=='aborted'){
    status.reply=reply;status.model=reply.model;status.name=reply.name;status.effort=reply.effort??null;status.connection=reply.connectionLabel??null;
    if(before&&(before.model!==reply.model||before.provider!==reply.provider||before.connectionId!==reply.connectionId||before.effort!==reply.effort))status.change=(text(payload.changeReason)??'응답 경로 변경')+' · '+withoutAccountEmail(reply.name);
   }
   const used=count(payload.contextTokens),window=count(payload.contextWindow);
   if(used!==null&&window!==null&&window>0)status.context={tokens:used,window};
   const turns=count(payload.turns),tokens=count(payload.totalTokens);
   const snapshot=payload.provisional===true||status.provisionalUsage;
   if(turns!==null&&(snapshot||turns>0))status.turns=snapshot?turns:Math.max(status.turns,turns);
   if(tokens!==null&&(snapshot||tokens>0))status.tokens=snapshot?tokens:Math.max(status.tokens,tokens);
   if(payload.provisional===true)status.provisionalUsage=true;
   else if(status.provisionalUsage){delete status.provisionalUsage;if(!reply||reply.stopReason==='aborted'||reply.stopReason==='error')delete status.reply;}
   break;
  }
  case 'run.finished':{
   if(Array.isArray(payload.replies))status.replies=payload.replies.flatMap(value=>{const parsed=ModelReplySummary.safeParse(value);return parsed.success?[parsed.data]:[];});
   if(Array.isArray(payload.externalReplies))status.externalReplies=payload.externalReplies.flatMap(value=>{const parsed=ExternalModelSummary.safeParse(value);return parsed.success?[parsed.data]:[];});
   // A change still pending when the run ended is the next run's model, not this run's.
   status.pending=null;
   const turns=count(payload.turns),tokens=count(payload.totalTokens);
   if(turns!==null)status.turns=status.provisionalUsage?turns:Math.max(status.turns,turns);
   if(tokens!==null)status.tokens=status.provisionalUsage?tokens:Math.max(status.tokens,tokens);
   if(status.provisionalUsage){delete status.provisionalUsage;delete status.reply;}
   break;
  }
  case 'run.failover':{
   // Only a switch to another model counts; moving to another account of the same model leaves the model as it was.
   const from=payload.from,to=payload.to;
   const named=(value:unknown)=>typeof value==='object'&&value!==null?value as Record<string,unknown>:null;
   const a=named(from),b=named(to);
   const toModel=text(b?.model)??text(payload.model),fromModel=text(a?.model);
   if(!toModel||!b||toModel===(fromModel??status.model))break;
   status.replaced=text(a?.name)?shortModelName(text(a?.name)!):status.name??(status.model?modelLabel(status.model):null);
   status.model=toModel;status.name=text(b.name)?shortModelName(text(b.name)!):null;
   break;
  }
  case 'run.model_changed':{
   // The conversation's model changed while the run works: pending until its next model request, then the model it runs on.
   const named=(value:unknown)=>typeof value==='object'&&value!==null?value as Record<string,unknown>:null;
   const to=named(payload.to),toModel=text(to?.model),toName=text(to?.name),state=text(payload.state);
   const effort=named(payload.effort),toEffort=text(effort?.to);
   if(state==='cancelled'){status.pending=null;break;}
   if(state==='pending'){status.pending=toModel?{model:toModel,name:toName?shortModelName(toName):modelLabel(toModel)}:null;break;}
   if(state!=='applied')break;
   status.pending=null;
   if(toModel){status.model=toModel;status.name=toName?shortModelName(toName):null;status.replaced=null;}
   if(toEffort)status.effort=toEffort;
   else if(effort&&effort.to===null)status.effort=null;
   if(text(to?.connectionLabel))status.connection=text(to?.connectionLabel);
   break;
  }
  case 'run.retry':{
   const model=text(payload.model);
   if(model&&model!==status.model){status.model=model;status.name=null;}
   status.effort=text(payload.effort)??status.effort;
   break;
  }
  default:break;
 }
}

const upper=(word:string)=>word?word[0]!.toUpperCase()+word.slice(1):word;
/** "claude-opus-4-5-20251101" → "Opus 4.5", "gpt-5.2" → "GPT-5.2", "gemini-2.5-pro" → "Gemini 2.5 Pro"; what it cannot read stays as it is. */
export function modelLabel(id:string):string{
 let value=id.trim().replace(/^.*\//,'').replace(/[-_]?(\d{8}|latest)$/,'');
 const claude=/^claude-(?:(\d+(?:-\d+)?)-)?(opus|sonnet|haiku|[a-z]+)(?:-(\d+(?:-\d+)*))?$/i.exec(value);
 if(claude&&(claude[1]||claude[3]))return upper(claude[2]!)+' '+(claude[1]??claude[3]!).replace(/-/g,'.');
 if(/^gpt-/i.test(value))return 'GPT-'+value.slice(4);
 if(/^o\d/i.test(value))return value;
 value=value.replace(/^(gemini|grok|llama|qwen|mistral|deepseek)-/i,(_match,name:string)=>upper(name.toLowerCase())+' ');
 return value.split(/[-_]/).map(part=>/^\d/.test(part)?part:upper(part)).join(' ').replace(/\s+/g,' ').trim()||id;
}
/** The readable model name: the one an event carried, else made from the id. */
export const statusModelName=(status:Pick<RunStatus,'model'|'name'>)=>status.name??(status.model?modelLabel(status.model):null);

/** Local clock time "21:40" of an epoch-seconds reset (this machine's time zone). */
export function resetClock(resetsAt:number):string{
 const date=new Date(resetsAt*1000);
 return String(date.getHours()).padStart(2,'0')+':'+String(date.getMinutes()).padStart(2,'0');
}
const remaining=(window:NativeUsageWindow,now:number)=>window.resetsAt!==null&&window.resetsAt*1000<=now?100:Math.max(0,Math.round(100-window.usedPercent));

/** The windows with a known value of the account with this connection label (null when no account matches). */
export function accountWindows(usages:NativeUsages|null|undefined,connection:string|null,now=Date.now()):NativeUsageWindow[]|null{
 if(!usages||!connection)return null;
 for(const provider of usages.providers)for(const account of provider.accounts)if(account.label===connection||account.connectionId===connection)return ownWindows(account).filter(window=>windowLeft(account,window,now)!==null);
 return null;
}
/** "5h 62% 남음 (리셋 21:40) · 주간 81%" from the 5-hour and weekly windows (any one window when it has neither); '' when none. */
export function quotaText(windows:readonly NativeUsageWindow[]|null,now:number):string{
 if(!windows?.length)return '';
 const five=windows.find(window=>span(window)==='5h'),week=windows.find(window=>span(window)==='7d');
 const parts:string[]=[];
 const first=five??week??windows[0]!;
 parts.push((first===week?'주간':span(first))+' '+remaining(first,now)+'% 남음'+(first.resetsAt!==null&&first.resetsAt*1000>now?' (리셋 '+resetClock(first.resetsAt)+')':''));
 if(five&&week)parts.push('주간 '+remaining(week,now)+'%');
 return parts.join(' · ');
}
/** 1234 → "1.2k", 1_200_000 → "1.2M". */
export function compactTokens(value:number):string{
 if(value>=1_000_000)return (value/1_000_000).toFixed(1).replace(/\.0$/,'')+'M';
 if(value>=1_000)return (value/1_000).toFixed(value>=100_000?0:1).replace(/\.0$/,'')+'k';
 return String(value);
}

export interface RunStatusContext {
 /** The `/usages` overview, when the caller has one. */
 usages?:NativeUsages|null|undefined;
 /** The checkpoint settings (turns per stretch, or unlimited). */
 turnLimit?:{turns:number;unlimited:boolean}|null|undefined;
 now?:number|undefined;
}
/** The one-line summary, or '' when nothing is known yet. */
/** The permission mode as the status line words it: "모드 자동", "⚠ 전체 권한". */
export function modeWord(mode:string|null|undefined):string{
 const parsed=PermissionMode.safeParse(mode);
 if(!parsed.success)return '';
 return parsed.data==='full'?'⚠ 전체 권한':'모드 '+permissionModeInfo[parsed.data].label;
}
/** The context in use: "컨텍스트 61k/200k (31%)". */
export function contextWord(context:RunStatus['context']):string{
 if(!context||context.window<=0)return '';
 return '컨텍스트 '+compactTokens(context.tokens)+'/'+compactTokens(context.window)+' ('+Math.min(100,Math.round(context.tokens/context.window*100))+'%)';
}
/** agy reports cache as a subset of input and reasoning as a subset of output. */
function agyTokenSplit(status:RunStatus):string{
 const reply=status.reply,t=reply?.provider==='antigravity-cli'?reply.tokens:undefined;
 if(!t)return '';
 return [t.input!=null?'입력 '+compactTokens(t.input+(t.cacheRead??0)):'',t.cacheRead?'캐시 '+compactTokens(t.cacheRead):'',t.output!=null?'출력 '+compactTokens(t.output):'',t.reasoning!=null?'추론 '+compactTokens(t.reasoning):''].filter(Boolean).join(' · ');
}
export function runStatusLine(status:RunStatus,context:RunStatusContext={},options:{besideComposer?:boolean}={}):string{
 const now=context.now??Date.now(),parts:string[]=[];
 const name=statusModelName(status);
 // Beside the web composer, which already shows the model and the effort: only what it does not (a stand-in model, turns, quota).
 if(options.besideComposer){if(name&&status.replaced)parts.push('⚠️ '+name+' 사용 중 ('+status.replaced+' 대신)');}
 else{
  if(name)parts.push('🧠 '+name+(status.replaced?' (⚠️ '+status.replaced+' 대신)':''));
  if(status.effort)parts.push('effort '+status.effort);
  // The mode and the context in use (the web shows both beside the composer already).
  const mode=modeWord(status.mode);if(mode)parts.push(mode);
 }
 if(status.sandbox)parts.push('🖥 '+status.sandbox.alias+' ('+status.sandbox.state+')');
 // Shown beside the composer too: the model button names what the conversation chose, this line what the run still works with.
 if(status.pending&&status.pending.model!==status.model)parts.push('다음 턴: '+status.pending.name);
 if(status.turns>0||(name&&context.turnLimit))parts.push('턴 '+status.turns+(context.turnLimit?'/'+(context.turnLimit.unlimited?'∞':context.turnLimit.turns):''));
 const split=!options.besideComposer&&agyTokenSplit(status);if(split)parts.push(split);
 const quota=quotaText(accountWindows(context.usages,status.connection,now),now);
 if(quota)parts.push('쿼터 '+quota);
 else if(status.tokens>0)parts.push('토큰 '+compactTokens(status.tokens));
 if(!options.besideComposer){const used=contextWord(status.context);if(used)parts.push(used);}
 return parts.length?(name||options.besideComposer?'':'🧠 ')+parts.join(' · '):'';
}
/** A child's own short mention: "Sonnet 5.5" (with the replaced model when one stands in). */
export function runModelBrief(status:RunStatus):string{
 const name=statusModelName(status);
 return name?name+(status.replaced?' (⚠️ '+status.replaced+' 대신)':''):'';
}

/** 3000 → "3초", 192000 → "3분 12초", 3900000 → "1시간 5분"; '' for a time that is not known. */
export function shortDuration(ms:number):string{
 if(!Number.isFinite(ms)||ms<0)return '';
 const seconds=Math.round(ms/1000);
 if(seconds<60)return seconds+'초';
 const minutes=Math.floor(seconds/60);
 return minutes<60?minutes+'분 '+String(seconds%60)+'초':Math.floor(minutes/60)+'시간 '+minutes%60+'분';
}
export interface RunSummaryOptions {
 /** The checkpoint settings, when the surface knows them: "턴 7/∞". */
 turnLimit?:{turns:number;unlimited:boolean}|null|undefined;
 /** How long the run has worked. */
 elapsedMs?:number|null|undefined;
 /** Leave the model out (the surface prints it on its own) or the effort out. */
 model?:boolean;effort?:boolean;
 /** Only the model (false leaves effort, turns, tokens and time out). */
 stats?:boolean;
}
/**
 * What a child agent works with and has used, in one phrase every surface shares (web card, Discord line, CLI):
 * "Opus 5.5 · effort high · 턴 7/∞ · 토큰 3.8M · 3분 12초". The same words and the same token format as runStatusLine, without the
 * quota (a child's quota is its parent's); every part that is not known is left out.
 */
export function runSummaryLine(status:RunStatus,options:RunSummaryOptions={}):string{
 const parts:string[]=[],name=statusModelName(status);
 if(options.model!==false&&name)parts.push(name+(status.replaced?' (⚠️ '+status.replaced+' 대신)':''));
 if(options.stats===false)return parts.join(' · ');
 if(options.effort!==false&&status.effort)parts.push('effort '+status.effort);
 if(status.turns>0)parts.push('턴 '+status.turns+(options.turnLimit?'/'+(options.turnLimit.unlimited?'∞':options.turnLimit.turns):''));
 const split=agyTokenSplit(status);
 if(split)parts.push(split);else if(status.tokens>0)parts.push('토큰 '+compactTokens(status.tokens));
 const used=contextWord(status.context);if(used)parts.push(used);
 const took=options.elapsedMs!==undefined&&options.elapsedMs!==null?shortDuration(options.elapsedMs):'';
 if(took)parts.push(took);
 return parts.join(' · ');
}

/** Channel-safe final note, not shown for an account-only change. */
export function modelBreakdown(status:RunStatus):string{
 const rows=status.replies?.filter(row=>!row.purpose)??[],external=status.externalReplies??[];
 if(rows.length<2&&new Set([...rows,...external].map(row=>row.model)).size<2)return '';
 const labels=[...rows.map(row=>[row.name,row.turns+'턴']),...external.map(row=>[row.name,row.answers+'회'])];
 return ' · 모델별 '+labels.slice(0,3).map(([name,count])=>withoutAccountEmail(name??'').slice(0,48)+' '+count).join(' / ')+(labels.length>3?' 외 '+(labels.length-3)+'개':'');
}
