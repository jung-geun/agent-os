import {AppError} from '@agent-os/contracts';
import {SecurityOptions,SecurityScheduleInput,type SecurityScan,type SecurityTarget} from '@agent-os/contracts/security-check';
import type {AutomationService} from './automation.ts';
import {changeNotice,type SecurityCheck} from './security-check.ts';
import type {SecurityFixes} from './security-fix.ts';

/*
 * The weekly check of the 보안 점검 is an ordinary automation (cron and a command) that the owner switches on per folder: it is listed, timed,
 * stopped and deleted with the others. Its command asks Control for one check; Control says something only when that check found new high or
 * critical findings, and prepares fixes by itself only when the owner switched that on as well.
 */
export interface ScheduleOptions {
 automations:Pick<AutomationService,'list'|'create'|'update'|'remove'>;
 /** AgentOS home, for the command of the automation. */
 home:string;
 notifyOwner(text:string):Promise<void>;
}
export const autoFixesPerCheck=3;
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
/** Run where this version lives: AGENTOS_LIVE_ROOT is set by automation.ts at every run, so an update does not break it. */
export const scheduledCommand=(home:string,targetId:string)=>'cd "$AGENTOS_LIVE_ROOT" && node_modules/.bin/tsx scripts/agentos.ts security scheduled '+targetId+' --home '+quote(home);

export class SecuritySchedule {
 private readonly working=new Set<Promise<void>>();
 constructor(private readonly security:SecurityCheck,private readonly fixes:Pick<SecurityFixes,'start'>|null,private readonly options:ScheduleOptions){}
 private async settings(targetId:string):Promise<{name:string;options:SecurityOptions}>{const row=await this.security.targetRow(targetId);return {name:String(row.name),options:SecurityOptions.parse(JSON.parse(String(row.options)))};}
 private automation(id:string|undefined){return id?this.options.automations.list().items.find(item=>item.id===id)??null:null;}
 /** As the automation is now: the owner may have changed or deleted it on its own screen. */
 describe(options:SecurityOptions):NonNullable<SecurityTarget['schedule']>{
  const found=this.automation(options.schedule);
  return {enabled:found?.enabled===true,autoFix:options.autoFix===true,automationId:found?.id??null};
 }
 with(target:SecurityTarget):SecurityTarget{return {...target,schedule:this.describe(target.options)};}
 async set(targetId:string,input:unknown,by:string):Promise<SecurityTarget>{
  const value=SecurityScheduleInput.parse(input),{name,options}=await this.settings(targetId),found=this.automation(options.schedule),automations=this.options.automations;
  if(found){if(found.enabled!==value.enabled)await automations.update(found.id,{enabled:value.enabled});}
  else if(value.enabled)options.schedule=(await automations.create({name:('보안 점검: '+name).slice(0,120),enabled:true,trigger:{type:'cron',expr:'0 9 * * 1',timezone:automations.list().timezone},
   action:{type:'command',command:scheduledCommand(this.options.home,targetId),timeoutSec:1800},notify:{when:'failure',target:'dm'}},'owner')).id;
  options.autoFix=value.enabled&&value.autoFix;
  await this.security.saveOptions(targetId,options);
  await this.security.audit('security.schedule_changed',{target:targetId,enabled:value.enabled,autoFix:options.autoFix,by});
  return this.with(await this.security.view(await this.security.targetRow(targetId)));
 }
 /** Forgets the automation together with its folder. */
 async remove(targetId:string,by:string):Promise<{removed:true}>{
  const {options}=await this.settings(targetId),done=await this.security.remove(targetId,by),found=this.automation(options.schedule);
  if(found)await this.options.automations.remove(found.id);
  return done;
 }
 /** One check of the automation. Answers when it has started; what follows happens here, whether or not anybody waits. */
 async run(targetId:string):Promise<{scan:SecurityScan;settled:Promise<void>}>{
  const {options}=await this.settings(targetId);
  if(!this.describe(options).enabled)throw new AppError('conflict','이 대상의 주간 점검이 꺼져 있습니다.',409);
  const {scan,wait}=await this.security.scan(targetId,'schedule'),settled:Promise<void>=wait.then(done=>this.after(targetId,done)).catch(error=>{this.security.options.onError?.(error);}).finally(()=>{this.working.delete(settled);});
  this.working.add(settled);
  return {scan,settled};
 }
 private async after(targetId:string,scan:SecurityScan){
  let notice=await changeNotice(this.security,targetId,scan.changes);
  if(!notice)return;
  const {options}=await this.settings(targetId);let started=0;
  if(options.autoFix&&this.fixes){
   const ids=new Set([...scan.changes!.new,...scan.changes!.reopened]);
   const wanted=(await this.security.findings.list(targetId)).filter(item=>ids.has(item.id)&&item.kind==='package'&&item.fixAvailable&&(item.severity==='critical'||item.severity==='high'));
   for(const item of wanted.slice(0,autoFixesPerCheck))try{await this.fixes.start(item.id,{publish:true},'automation');started++;}catch(error){this.security.options.onError?.(error);}
  }
  if(started)notice+='\n이 가운데 '+started+'건을 고치기 시작했습니다. 병합은 직접 하세요.';
  await this.options.notifyOwner(notice);
 }
 async close(){await Promise.allSettled([...this.working]);}
}
