import {
 automationEventLabels,automationStatusLabels,expandCron,isMonitorEvent,
 type Automation,type AutomationRunDetail,type AutomationAction,type AutomationEventName,type AutomationFilterOp,type AutomationHistoryEntry,type AutomationRunStatus,type AutomationTrigger,
} from '@agent-os/contracts/automation';
import {ForwardDestination,reportRoutePattern,reportRouteText,reportRouteValues,type ReportRouteInEffect} from '@agent-os/contracts/report-route';

/* Pure helpers of the 자동화 app: Korean one-line summaries, the editor draft and its conversion to and from the API shape. */

export const statusLabels:Record<AutomationRunStatus,string>=automationStatusLabels;
export const detailLabels:Record<AutomationRunDetail,string>={timeout:'시간 초과',cancelled:'취소됨',exit_code:'종료 코드 오류',error:'오류',overlap:'이전 실행이 끝나지 않음',rate_limited:'시간당 횟수 제한',queue_full:'대기열이 가득 참',unavailable:'실행할 수 없는 상태',filtered:'필터에 맞지 않음'};
export const reasonLabels:Record<AutomationHistoryEntry['reason'],string>={cron:'예약 실행',event:'훅',manual:'수동 실행',missed:'놓친 실행 보충',webhook:'웹훅 수신',email:'새 메일'};
export const metricLabels={cpu:'CPU 사용률',memory:'메모리',disk_free:'디스크 여유 공간'} as const;
export type Metric=keyof typeof metricLabels;

const eventWhen:Record<AutomationEventName,string>={
 'run.started':'에이전트 실행 시작 시','run.finished':'에이전트 실행 종료 시','session.created':'새 대화 생성 시','discord.message':'Discord 메시지 수신 시',
 'upgrade.proposed':'업그레이드 제안 시','upgrade.approved':'업그레이드 승인 시','upgrade.succeeded':'업그레이드 성공 시','upgrade.failed':'업그레이드 실패 시','upgrade.rolled_back':'업그레이드 롤백 시',
 'release.available':'새 릴리스 발견 시','agentos.updated':'AgentOS 버전이 바뀔 때(업데이트·되돌림)','control.started':'AgentOS 시작 시','memory.recorded':'메모리 기록 시','skill.installed':'스킬 설치 시',
 'git.remote.opened':'PR/MR이 열릴 때','git.remote.approved':'PR/MR이 승인될 때','git.remote.merged':'PR/MR이 병합될 때',
 'git.remote.closed':'PR/MR이 닫힐 때','git.remote.conflict':'PR/MR에 병합 충돌이 생길 때','git.remote.ci':'PR/MR의 CI 상태가 바뀔 때',
 'monitor.cpu':'CPU 사용률 조건','monitor.memory':'메모리 사용률 조건','monitor.disk_free':'디스크 여유 공간 조건',
};
const signs:Record<AutomationFilterOp,string>={eq:'=',ne:'≠',contains:'포함',regex:'~',gt:'>',gte:'≥',lt:'<',lte:'≤'};
const two=(value:number|string)=>String(value).padStart(2,'0');
const dayNames=['일','월','화','수','목','금','토'];
const dayTokens:Record<string,number>={SUN:0,MON:1,TUE:2,WED:3,THU:4,FRI:5,SAT:6};

export function durationText(seconds:number){
 if(seconds<60)return seconds+'초';
 if(seconds<3600)return seconds%60?Math.floor(seconds/60)+'분 '+seconds%60+'초':seconds/60+'분';
 return seconds%3600?Math.floor(seconds/3600)+'시간 '+Math.round(seconds%3600/60)+'분':seconds/3600+'시간';
}

/** "매일 09:00 (Asia/Seoul)" for the usual schedules; anything unusual is shown as the expression itself. */
export function cronText(expr:string,timezone:string){
 const zone=' ('+timezone+')';
 let parts:string[];
 try{parts=expandCron(expr).split(' ');}catch{return '크론 '+expr+zone;}
 const [m='',h='',d='',mo='',w='']=parts;
 const time=/^\d+$/.test(m)&&/^\d+$/.test(h)?two(h)+':'+two(m):null;
 const step=(text:string)=>/^\*\/(\d+)$/.exec(text)?.[1];
 if(mo==='*'&&d==='*'){
  if(w==='*'){
   if(time)return '매일 '+time+zone;
   if(m==='*'&&h==='*')return '매분'+zone;
   if(h==='*'&&step(m))return step(m)+'분마다'+zone;
   if(h==='*'&&m==='0')return '매시 정각'+zone;
   if(m==='0'&&step(h))return step(h)+'시간마다'+zone;
  }else if(time){
   if(/^(1-5|MON-FRI)$/i.test(w))return '평일 '+time+zone;
   const days=w.split(',').map(token=>/^\d$/.test(token)?Number(token)%7:dayTokens[token.toUpperCase()]);
   if(days.every(day=>day!==undefined))return '매주 '+days.map(day=>dayNames[day!]).join('·')+' '+time+zone;
  }
 }else if(mo==='*'&&w==='*'&&/^\d+$/.test(d)&&time)return '매월 '+d+'일 '+time+zone;
 return '크론 '+expr+zone;
}

/** "업그레이드 성공 시", "메모리 90% 초과 5분 지속", "매일 09:00 (Asia/Seoul)". */
export function triggerText(trigger:AutomationTrigger){
 if(trigger.type==='cron')return cronText(trigger.expr,trigger.timezone)+(trigger.missed==='run_once'?' · 놓친 실행 1회 보충':'');
 if(trigger.type==='email'){
  const f=trigger.filter,parts=[f?.from?'보낸이 '+f.from:'',f?.subject?'제목 '+f.subject:'',f?.regex?'정규식 '+f.regex:''].filter(Boolean);
  return '새 메일 ('+trigger.user+'@'+trigger.host+' '+trigger.folder+', '+trigger.intervalMin+'분마다)'+(parts.length?' · '+parts.join(', '):'')+(trigger.cooldownSec?' · 재실행 간격 '+durationText(trigger.cooldownSec):'');
 }
 const filters=trigger.filter??[];
 if(trigger.type==='webhook')return '웹훅 수신 ('+[trigger.token?'토큰':'',trigger.signature==='github'?'GitHub 서명':trigger.signature==='generic'?'HMAC 서명':''].filter(Boolean).join('+')+')'+(filters.length?' · '+filters.map(item=>item.field+' '+signs[item.op]+' '+item.value).join(', '):'')+(trigger.cooldownSec?' · 재실행 간격 '+durationText(trigger.cooldownSec):'');
 if(isMonitorEvent(trigger.event)){
  const metric=trigger.event.slice('monitor.'.length) as Metric,rule=filters.find(item=>item.field==='percent'&&(item.op==='gt'||item.op==='gte'||item.op==='lt'||item.op==='lte'));
  if(rule){
   const high=rule.op==='gt'||rule.op==='gte';
   return (metricLabels[metric]??metric)+' '+rule.value+'%'+(high?' 초과':' 미만')+(trigger.forSec?' '+durationText(trigger.forSec)+' 지속':'');
  }
 }
 const text=filters.map(item=>item.field+' '+signs[item.op]+' '+item.value).join(', ');
 return eventWhen[trigger.event]+(text?' · '+text:'')+(trigger.forSec?' · '+durationText(trigger.forSec)+' 지속':'')+(trigger.cooldownSec?' · 재실행 간격 '+durationText(trigger.cooldownSec):'');
}

export function actionText(action:AutomationAction){
 switch(action.type){
  case 'agent':return '에이전트: '+action.prompt;
  case 'skill':return '스킬 '+action.skill+': '+action.task;
  case 'command':return '명령: '+action.command+(action.cwd?' (폴더 '+action.cwd+')':'');
  case 'webhook':return '웹훅 '+action.method+' '+action.url;
  case 'notify':return 'Discord 알림: '+action.message;
 }
}
export const notifyLabels={off:'알림 없음',always:'Discord: 항상',failure:'Discord: 실패했을 때',success:'Discord: 성공했을 때'} as const;
/** Where its reports go now, as the list shows it: "#채널 (서버)", "… (프로젝트 기본)", "관리자 DM (기본)". */
export const reportText=(effect:ReportRouteInEffect|undefined)=>reportRouteText(effect).replace(/^보고: /,'');
export const notifyText=(notify:Automation['notify'])=>notifyLabels[notify?.when??'off']+(notify&&notify.target==='origin'?' (원래 채널)':'');

export function runSeconds(entry:Pick<AutomationHistoryEntry,'startedAt'|'endedAt'>){
 if(!entry.endedAt)return null;
 const ms=Date.parse(entry.endedAt)-Date.parse(entry.startedAt);
 return Number.isFinite(ms)&&ms>=0?ms/1000:null;
}
export function runDuration(entry:Pick<AutomationHistoryEntry,'startedAt'|'endedAt'|'status'>){
 const seconds=runSeconds(entry);
 if(seconds===null)return entry.status==='running'?'진행 중':'—';
 return seconds<1?'1초 미만':seconds<10?seconds.toFixed(1)+'초':durationText(Math.round(seconds));
}

export type TriggerKind='event'|'cron'|'monitor'|'webhook'|'email';
export type ActionKind=AutomationAction['type'];
export interface Draft {
 id:string|null;original:(Automation&{deferred?:{at:string;reason:string}})|null;retryAfterQuotaReset:boolean;retryOnFailure:boolean;name:string;enabled:boolean;notify:'off'|'always'|'failure'|'success';notifyTarget:'dm'|'origin';overlap:'skip'|'queue';kind:TriggerKind;
 /** Report route (report-route.ts): '' — the project's route or the managers' DM; `dm`, `discord:<서버>/<채널>[/<스레드>]`, `telegram:<id>`, `slack:<id>`. */
 report:string;
 forwardTo:string;
 contextSource:string;
 event:AutomationEventName;filters:{field:string;op:AutomationFilterOp;value:string}[];cooldownSec:string;
 expr:string;timezone:string;missed:'skip'|'run_once';
 metric:Metric;compare:'gt'|'lt';threshold:string;durationMin:string;
 hookToken:boolean;hookSignature:'none'|'github'|'generic';
 mailHost:string;mailUser:string;mailPassword:string;mailHasPassword:boolean;mailFolder:string;mailFrom:string;mailSubject:string;mailRegex:string;mailInterval:string;
 backupFreq:'daily'|'weekly';backupTime:string;backupDay:string;backupKeep:string;backupDir:string;backupExternal:string;
 action:ActionKind;prompt:string;sessionMode:'dedicated'|'new'|'fixed';sessionId:string;skill:string;task:string;
 command:string;cwd:string;timeoutSec:string;url:string;method:'POST'|'PUT';message:string;
}
export const emptyDraft=(kind:TriggerKind,timezone:string):Draft=>({
 id:null,original:null,retryAfterQuotaReset:false,retryOnFailure:false,name:'',enabled:true,notify:'off',notifyTarget:'dm',overlap:'skip',kind,report:'',forwardTo:'',contextSource:'',
 event:'upgrade.succeeded',filters:[],cooldownSec:'',expr:'0 9 * * *',timezone,missed:'skip',metric:'memory',compare:'gt',threshold:'90',durationMin:'5',hookToken:true,hookSignature:'none',
 mailHost:'imap.gmail.com',mailUser:'',mailPassword:'',mailHasPassword:false,mailFolder:'INBOX',mailFrom:'',mailSubject:'',mailRegex:'',mailInterval:'5',
 backupFreq:'daily',backupTime:'03:00',backupDay:'0',backupKeep:'7',backupDir:'',backupExternal:'',
 action:'agent',prompt:'',sessionMode:'dedicated',sessionId:'',skill:'',task:'',command:'',cwd:'',timeoutSec:'120',url:'',method:'POST',message:'',
});

export function draftOf(item:Automation&{email?:{hasPassword:boolean}},timezone:string):Draft{
 const draft:Draft={...emptyDraft(item.trigger.type==='cron'?'cron':item.trigger.type==='webhook'?'webhook':item.trigger.type==='email'?'email':'event',timezone),id:item.id,original:item,forwardTo:item.forwardTo??'',contextSource:item.contextSource??'',retryAfterQuotaReset:!!item.retryAfterQuotaReset,retryOnFailure:!!item.retryOnFailure,name:item.name,enabled:item.enabled,notify:item.notify?.when??'off',notifyTarget:item.notify?.target??'dm',overlap:item.overlap,report:item.report??''};
 const trigger=item.trigger;
 if(trigger.type==='cron'){draft.expr=trigger.expr;draft.timezone=trigger.timezone;draft.missed=trigger.missed;}
 else if(trigger.type==='email'){
  draft.mailHost=trigger.host;draft.mailUser=trigger.user;draft.mailHasPassword=Boolean(item.email?.hasPassword);draft.mailFolder=trigger.folder;draft.mailFrom=trigger.filter?.from??'';draft.mailSubject=trigger.filter?.subject??'';draft.mailRegex=trigger.filter?.regex??'';draft.mailInterval=String(trigger.intervalMin);draft.cooldownSec=trigger.cooldownSec?String(trigger.cooldownSec):'';
 }else if(trigger.type==='webhook'){
  draft.hookToken=trigger.token;draft.hookSignature=trigger.signature;draft.filters=(trigger.filter??[]).map(filter=>({...filter,value:String(filter.value)}));draft.cooldownSec=trigger.cooldownSec?String(trigger.cooldownSec):'';
 }else{
  draft.event=trigger.event;
  const rule=(trigger.filter??[]).find(filter=>filter.field==='percent'&&(filter.op==='gt'||filter.op==='lt')&&Number.isFinite(Number(filter.value)));
  if(isMonitorEvent(trigger.event)&&rule&&(trigger.filter??[]).length===1){
   draft.kind='monitor';draft.metric=trigger.event.slice('monitor.'.length) as Metric;draft.compare=rule.op as 'gt'|'lt';draft.threshold=String(rule.value);draft.durationMin=trigger.forSec?String(Math.round(trigger.forSec/60*10)/10):'';
  }else{draft.filters=(trigger.filter??[]).map(filter=>({...filter,value:String(filter.value)}));if(trigger.forSec)draft.durationMin=String(Math.round(trigger.forSec/60*10)/10);}
  draft.cooldownSec=trigger.cooldownSec?String(trigger.cooldownSec):'';
 }
 const action=item.action;
 draft.action=action.type;
 if(action.type==='agent'){draft.prompt=action.prompt;draft.sessionMode=action.sessionMode;draft.sessionId=action.sessionId??'';}
 else if(action.type==='skill'){draft.skill=action.skill;draft.task=action.task;draft.sessionMode=action.sessionMode;draft.sessionId=action.sessionId??'';}
 else if(action.type==='command'){draft.command=action.command;draft.cwd=action.cwd??'';draft.timeoutSec=String(action.timeoutSec);}
 else if(action.type==='webhook'){draft.url=action.url;draft.method=action.method;draft.timeoutSec=String(action.timeoutSec);}
 else draft.message=action.message;
 if(item.builtin==='backup'){const settings=backupSettingsOf(item);Object.assign(draft,settings);}
 return draft;
}

/**
 * The report field of the request body: left out when unchanged (the server keeps the name it checked), null to drop the own route
 * (the project's or the DM again), else the route, which the server checks on Discord (or Telegram/Slack) before it saves.
 */
export function reportBody(draft:Pick<Draft,'id'|'original'|'report'>&Partial<Pick<Draft,'forwardTo'|'contextSource'>>):{report?:string|null;forwardTo?:string|null;contextSource?:string|null}|{problem:string}{
 const value=draft.report.trim(),forwardTo=draft.forwardTo?.trim()??'',contextSource=draft.contextSource?.trim()??'';
 if(value&&!reportRoutePattern.test(value))return {problem:'보고 경로는 '+reportRouteValues+' 형식이어야 합니다.'};
 if(forwardTo&&!ForwardDestination.safeParse(forwardTo).success)return {problem:'허용된 전달 목적지를 선택하세요.'};
 return {
  ...value!==(draft.original?.report??'')?{report:value||null}:{},
  ...forwardTo!==(draft.original?.forwardTo??'')?{forwardTo:forwardTo||null}:{},
  ...contextSource!==(draft.original?.contextSource??'')?{contextSource:contextSource||null}:{},
 };
}
const filterValue=(op:AutomationFilterOp,value:string):string|number=>(op==='gt'||op==='gte'||op==='lt'||op==='lte')&&value.trim()!==''&&Number.isFinite(Number(value))?Number(value):value;

/** The request body for POST / PATCH, or the first problem the owner can fix before sending. */
export function bodyOf(draft:Draft):{body:Record<string,unknown>}|{problem:string}{
 if(!draft.name.trim())return {problem:'이름을 입력하세요.'};
 const report=reportBody(draft);
 if('problem' in report)return report;
 let trigger:Record<string,unknown>;
 if(draft.kind==='cron'&&draft.original?.builtin==='backup'){
  const built=backupBody(draft);
  if('problem' in built)return built;
  return {body:{name:draft.name.trim(),enabled:draft.enabled,trigger:{type:'cron',expr:built.expr,timezone:draft.timezone.trim(),missed:draft.missed},action:built.action,notify:draft.notify==='off'?(draft.id?null:undefined):{when:draft.notify,target:draft.notifyTarget},overlap:draft.overlap,...report}};
 }
 if(draft.kind==='cron'){
  if(!draft.expr.trim())return {problem:'크론 식을 입력하세요.'};
  trigger={type:'cron',expr:draft.expr.trim(),timezone:draft.timezone.trim(),missed:draft.missed};
 }else if(draft.kind==='email'){
  const interval=Number(draft.mailInterval);
  if(!draft.mailHost.trim()||!draft.mailUser.trim())return {problem:'IMAP 서버와 사용자 이름을 입력하세요.'};
  if(!Number.isInteger(interval)||interval<1||interval>1440)return {problem:'확인 간격은 1–1440분(정수)이어야 합니다.'};
  const mailFilter={...draft.mailFrom.trim()?{from:draft.mailFrom.trim()}:{},...draft.mailSubject.trim()?{subject:draft.mailSubject.trim()}:{},...draft.mailRegex.trim()?{regex:draft.mailRegex.trim()}:{}};
  trigger={type:'email',host:draft.mailHost.trim(),port:993,user:draft.mailUser.trim(),folder:draft.mailFolder.trim()||'INBOX',intervalMin:interval,...Object.keys(mailFilter).length?{filter:mailFilter}:{},...draft.mailPassword?{password:draft.mailPassword}:{},...draft.cooldownSec.trim()?{cooldownSec:Number(draft.cooldownSec)}:{}};
 }else if(draft.kind==='webhook'){
  if(!draft.hookToken&&draft.hookSignature==='none')return {problem:'토큰이나 서명 중 하나는 켜야 합니다.'};
  const filter=draft.filters.filter(item=>item.field.trim()).map(item=>({field:item.field.trim(),op:item.op,value:filterValue(item.op,item.value)}));
  trigger={type:'webhook',token:draft.hookToken,signature:draft.hookSignature,...filter.length?{filter}:{},...draft.cooldownSec.trim()?{cooldownSec:Number(draft.cooldownSec)}:{}};
 }else if(draft.kind==='monitor'){
  const threshold=Number(draft.threshold);
  if(!draft.threshold.trim()||!Number.isFinite(threshold)||threshold<0||threshold>100)return {problem:'기준값은 0–100 사이의 숫자여야 합니다.'};
  const minutes=draft.durationMin.trim()?Number(draft.durationMin):0;
  if(!Number.isFinite(minutes)||minutes<0||minutes>1440)return {problem:'지속 시간은 0–1440분 사이여야 합니다.'};
  trigger={type:'event',event:'monitor.'+draft.metric,filter:[{field:'percent',op:draft.compare,value:threshold}],...minutes?{forSec:Math.round(minutes*60)}:{},...draft.cooldownSec.trim()?{cooldownSec:Number(draft.cooldownSec)}:{}};
 }else{
  const filter=draft.filters.filter(item=>item.field.trim()).map(item=>({field:item.field.trim(),op:item.op,value:filterValue(item.op,item.value)}));
  trigger={type:'event',event:draft.event,...filter.length?{filter}:{},...draft.cooldownSec.trim()?{cooldownSec:Number(draft.cooldownSec)}:{}};
 }
 const old=draft.original?.action.type===draft.action?draft.original.action:{};
 let action:Record<string,unknown>;
 const session={sessionMode:draft.sessionMode,...draft.sessionMode==='fixed'?{sessionId:draft.sessionId.trim()}:{}};
 if(draft.action==='agent'){if(!draft.prompt.trim())return {problem:'에이전트에게 전달할 지시를 입력하세요.'};action={...old,type:'agent',prompt:draft.prompt,...session};}
 else if(draft.action==='skill'){if(!draft.skill.trim()||!draft.task.trim())return {problem:'스킬 이름과 작업 내용을 입력하세요.'};action={...old,type:'skill',skill:draft.skill.trim(),task:draft.task,...session};}
 else if(draft.action==='command'){
  if(!draft.command.trim())return {problem:'실행할 명령을 입력하세요.'};
  const {cwd:_cwd,...rest}=old as Record<string,unknown>;
  action={...rest,type:'command',command:draft.command,...draft.cwd.trim()?{cwd:draft.cwd.trim()}:{},timeoutSec:Number(draft.timeoutSec)||120};
 }else if(draft.action==='webhook'){if(!draft.url.trim())return {problem:'웹훅 주소를 입력하세요.'};action={...old,type:'webhook',url:draft.url.trim(),method:draft.method,timeoutSec:Number(draft.timeoutSec)||30};}
 else{if(!draft.message.trim())return {problem:'알림 내용을 입력하세요.'};action={type:'notify',message:draft.message};}
 if(draft.action==='agent'||draft.action==='skill'){delete action.timeoutSec;}
 return {body:{name:draft.name.trim(),enabled:draft.enabled,...draft.retryOnFailure||draft.original?.retryOnFailure?{retryOnFailure:draft.action==='command'&&draft.retryOnFailure}:{},...draft.retryAfterQuotaReset||draft.original?.retryAfterQuotaReset?{retryAfterQuotaReset:(draft.action==='agent'||draft.action==='skill')&&draft.sessionMode!=='fixed'&&draft.retryAfterQuotaReset}:{},trigger,action,notify:draft.notify==='off'?(draft.id?null:undefined):{when:draft.notify,target:draft.notifyTarget},overlap:draft.overlap,...report}};
}
export {automationEventLabels};

/*
 * 예약 백업 (built-in 'backup'): a cron trigger plus a command action (scripts/backup-schedule.ts) whose settings live in the action's
 * environment: AGENTOS_BACKUP_KEEP (how many to keep), AGENTOS_BACKUP_DIR (local folder) and AGENTOS_BACKUP_EXTERNAL (external folder).
 * The editor shows them as a daily/weekly time, a number and two folders; these helpers convert both ways.
 */
export const backupEnvNames={keep:'AGENTOS_BACKUP_KEEP',dir:'AGENTOS_BACKUP_DIR',external:'AGENTOS_BACKUP_EXTERNAL'} as const;
export function backupSettingsOf(item:Pick<Automation,'trigger'|'action'>):Pick<Draft,'backupFreq'|'backupTime'|'backupDay'|'backupKeep'|'backupDir'|'backupExternal'>{
 const out={backupFreq:'daily' as 'daily'|'weekly',backupTime:'03:00',backupDay:'0',backupKeep:'7',backupDir:'',backupExternal:''};
 if(item.trigger.type==='cron'){
  const [m='0',h='3',,,w='*']=expandCron(item.trigger.expr).split(' ');
  if(/^\d+$/.test(m)&&/^\d+$/.test(h))out.backupTime=two(h)+':'+two(m);
  if(/^[0-6]$/.test(w)){out.backupFreq='weekly';out.backupDay=w;}
 }
 const env=item.action.type==='command'?item.action.env??{}:{};
 out.backupKeep=env[backupEnvNames.keep]??out.backupKeep;out.backupDir=env[backupEnvNames.dir]??'';out.backupExternal=env[backupEnvNames.external]??'';
 return out;
}
function backupBody(draft:Draft):{expr:string;action:Record<string,unknown>}|{problem:string}{
 const time=/^(\d{1,2}):(\d{2})$/.exec(draft.backupTime.trim()),keep=Number(draft.backupKeep);
 if(!time||Number(time[1])>23||Number(time[2])>59)return {problem:'백업 시각은 HH:MM 형식이어야 합니다.'};
 if(!Number.isInteger(keep)||keep<1||keep>365)return {problem:'보관 개수는 1–365 사이의 정수여야 합니다.'};
 for(const [label,value] of [['로컬 백업 폴더',draft.backupDir],['외부 보관 위치',draft.backupExternal]] as const)if(value.trim()&&!value.trim().startsWith('/')&&!value.trim().startsWith('~/'))return {problem:label+'는 절대 경로(/ 또는 ~/로 시작)여야 합니다.'};
 const old=draft.original?.action.type==='command'?draft.original.action:undefined;
 if(!old)return {problem:'기본 백업 작업을 찾을 수 없습니다.'};
 const env={...old.env??{}};
 delete env[backupEnvNames.dir];delete env[backupEnvNames.external];
 env[backupEnvNames.keep]=String(keep);
 if(draft.backupDir.trim())env[backupEnvNames.dir]=draft.backupDir.trim();
 if(draft.backupExternal.trim())env[backupEnvNames.external]=draft.backupExternal.trim();
 return {expr:Number(time[2])+' '+Number(time[1])+' * * '+(draft.backupFreq==='weekly'?draft.backupDay:'*'),action:{...old,env}};
}
