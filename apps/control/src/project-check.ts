import type {NativeAccepted,NativeRequester} from '@agent-os/contracts/native-agent';
import {projectLimits,type ProjectCheckOutcome} from '@agent-os/contracts/projects';
import type {Database} from '@agent-os/db';
import {isLeaderProcess} from './control-generation.ts';
import {readProjectSettings} from './project-setting-rows.ts';
import {ProjectUsageService} from './project-usage.ts';
import type {ProjectService} from './projects.ts';

/*
 * Periodic checks of projects (docs/orchestrators.md §3.3 "정기 점검", §4.2, §5.3; step O4) and the daily cost notice (step O3, D5).
 *
 * Every active project is checked on every `checkMinutes` (its own `check_minutes`, else projects.checkMinutes: 6 hours by default,
 * 0 off). A due check starts one orchestrator run with a short message ("[AgentOS] 계기: 정기 점검 …": look at the state, decide the
 * next step or report, end at once when there is nothing to do), unless it would be wasted:
 *  - skipped-busy: a run of the conversation is working or queued, or its workers still work (they wake it when they finish);
 *  - skipped-hourly: the conversation started projectLimits.runsPerHour runs within the hour (§5.3);
 *  - skipped-idle: nothing to look at — no run since the last check (other than checks), no open hand-over, the newest run did not
 *    fail. A project nobody touches costs nothing.
 * Paused and archived projects (and projects.enabled off) are never checked. The run works for requester
 * `{kind:'automation',id:'project-check:<slug>'}`: role system (it may delegate; it never changes settings, never reaches remote
 * hosts or upgrades, never counts as a manager) — no more than any automation, whatever the project's access.
 *
 * Restarts and zero-downtime updates: the schedule is `last_check_at` in the projects table, so nothing is kept in memory. Checks run
 * on the leader generation only (control-generation.ts isLeaderProcess); a check is taken with one compare-and-set UPDATE on
 * `last_check_at`, so two generations that both believe they lead for a moment take it once, and the run's idempotency key is made
 * from the previous `last_check_at`, so even a repeated submit is one run. After downtime a check that came due runs once (not once
 * per missed interval); a new project's first check is one interval after it was created.
 */

export interface ProjectCheckOptions {
 db:Database;
 projects:Pick<ProjectService,'checkMinutes'|'runsLastHour'|'cost'>&{options:{store:{get(name:string):Promise<string|undefined>}}};
 agent:{submit(sessionId:string,input:unknown,requester?:NativeRequester):Promise<NativeAccepted>;activeChildren(sessionId:string):number};
 /** Tells the owner (the automations' notice path) that a project passed projects.costAlertUsd today. */
 notifyOwner?(text:string):Promise<void>;
 /** A project's notice to its report route (else the DM; automation.ts notifyProject); preferred over notifyOwner when given. */
 notifyProject?(projectId:string,text:string):Promise<void>;
 /** Whether this process schedules (generation mode: the lease holder); default isLeaderProcess. */
 leader?():boolean;
 now?():number;
 /** How often due checks are looked for (default 60 s); tests call tick() themselves with timer false. */
 tickMs?:number;
 timer?:boolean;
 audit?(type:string,payload:Record<string,unknown>):Promise<void>;
 onError?(error:unknown):void;
}
export interface CheckResult {projectId:string;slug:string;outcome:ProjectCheckOutcome;runId?:string}

const isoText=(value:unknown)=>value===null||value===undefined?null:value instanceof Date?value.toISOString():String(value);
const localDay=(ms:number)=>{const d=new Date(ms);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');};
const interval=(minutes:number)=>minutes%1440===0?(minutes/1440)+'일':minutes%60===0?(minutes/60)+'시간':minutes+'분';
const usd=(value:number)=>'$'+(value<100?value.toFixed(2):Math.round(value).toLocaleString('en-US'));

/** The message a check starts with: short (a run with nothing to do should end in one reply), the facts that made it due. */
export function checkMessage(input:{minutes:number;openAssignments:number;lastRunState:string|null;activity:boolean;openTodos?:number}):string{
 const facts=[input.openAssignments?'열린 하달 '+input.openAssignments+'건':'',input.openTodos?'프로젝트 TODO '+input.openTodos+'건 열림(맡은 사람 없음·막힘, project_todo list)':'',input.lastRunState==='failed'||input.lastRunState==='interrupted'?'최근 실행이 '+(input.lastRunState==='failed'?'실패':'중단')+'했습니다':'',input.activity?'지난 점검 뒤 활동이 있었습니다':''].filter(Boolean);
 return '[AgentOS] 계기: 정기 점검 ('+interval(input.minutes)+'마다'+(facts.length?' · '+facts.join(' · '):'')+'). 프로젝트 상태, 열린 하달, 작업자 결과(list_agents), 실패한 실행·테스트를 확인하고 다음 할 일을 정하세요: 필요한 일은 작업자에게 맡기고, 상태가 바뀌었으면 project_report(status)로 남기세요. 할 일이 없으면 도구를 쓰지 말고 한 줄 상태로 바로 끝내세요.';
}

export class ProjectChecks {
 private timer:NodeJS.Timeout|undefined;
 private running:Promise<CheckResult[]>|undefined;
 private closed=false;
 constructor(private readonly options:ProjectCheckOptions){}
 private now(){return this.options.now?.()??Date.now();}
 private leader(){try{return (this.options.leader??isLeaderProcess)();}catch{return false;}}
 start(){
  if(this.options.timer===false||this.timer||this.closed)return;
  this.timer=setInterval(()=>{if(this.leader())void this.tick().catch(error=>this.options.onError?.(error));},this.options.tickMs??60_000);
  this.timer.unref();
 }
 close(){this.closed=true;if(this.timer)clearInterval(this.timer);this.timer=undefined;}
 /** One pass (one at a time): due checks, then cost notices. Does nothing on a generation that does not lead. */
 tick():Promise<CheckResult[]>{
  if(this.closed||!this.leader())return Promise.resolve([]);
  this.running??=this.step().finally(()=>{this.running=undefined;});
  return this.running;
 }
 private async step():Promise<CheckResult[]>{
  const settings=await readProjectSettings(this.options.projects.options.store);
  const results:CheckResult[]=[];
  if(!settings.enabled)return results;
  const rows=await this.options.db.sql`SELECT id,slug,name,state,session_id,check_minutes,last_check_at,cost_alert_day,created_at FROM projects WHERE state='active' ORDER BY updated_at DESC LIMIT ${projectLimits.listMax}`;
  for(const row of rows){
   if(this.closed||!this.leader())break;
   try{const result=await this.checkOne(row);if(result)results.push(result);}catch(error){this.options.onError?.(error);}
  }
  if(settings.costAlertUsd>0)for(const row of rows){
   if(this.closed||!this.leader())break;
   await this.costAlert(row,settings.costAlertUsd).catch(error=>this.options.onError?.(error));
  }
  return results;
 }
 /** Whether a project's check is due and, if so, what it does (taken once with a compare-and-set on last_check_at). */
 private async checkOne(row:Record<string,unknown>):Promise<CheckResult|null>{
  const minutes=this.options.projects.checkMinutes(row);
  if(minutes<=0)return null;
  const now=this.now(),previous=isoText(row.last_check_at),from=Date.parse(previous??isoText(row.created_at)??'');
  if(Number.isFinite(from)&&now<from+minutes*60_000)return null;
  const id=String(row.id),slug=String(row.slug),sessionId=String(row.session_id),db=this.options.db;
  const since=previous??isoText(row.created_at)??new Date(0).toISOString();
  // What the project's conversation is doing and what happened since the last check.
  const [busy]=await db.sql`SELECT 1 AS yes FROM native_runs WHERE session_id=${sessionId} AND role='main' AND state IN ('queued','running') LIMIT 1`;
  let outcome:ProjectCheckOutcome,facts={openAssignments:0,lastRunState:null as string|null,activity:false,openTodos:0};
  if(busy||this.options.agent.activeChildren(sessionId)>0)outcome='skipped-busy';
  else if(await this.options.projects.runsLastHour(sessionId,now)>=projectLimits.runsPerHour)outcome='skipped-hourly';
  else{
   const [open]=await db.sql`SELECT count(*) AS n FROM project_assignments WHERE project_id=${id} AND state IN ('queued','working')`;
   const [last]=await db.sql`SELECT state FROM native_runs WHERE session_id=${sessionId} AND role='main' AND (idempotency_key IS NULL OR idempotency_key NOT LIKE 'notice:%') ORDER BY created_at DESC,rowid DESC LIMIT 1`;
   const [moved]=await db.sql`SELECT 1 AS yes FROM native_runs WHERE session_id=${sessionId} AND role='main' AND created_at>${since} AND (idempotency_key IS NULL OR idempotency_key NOT LIKE 'project-check:%') LIMIT 1`;
   // Project TODOs nobody holds or that are blocked (project-todos.ts) are named in the message; they do not make a check due.
   const [todos]=await db.sql`SELECT count(*) AS n FROM project_todos WHERE project_id=${id} AND state IN ('open','blocked')`;
   facts={openAssignments:Number(open?.n??0),lastRunState:last?String(last.state):null,activity:!!moved,openTodos:Number(todos?.n??0)};
   outcome=facts.openAssignments>0||facts.lastRunState==='failed'||facts.lastRunState==='interrupted'||facts.activity?'started':'skipped-idle';
  }
  const at=new Date(now).toISOString();
  const taken=previous===null
   ?await db.sql`UPDATE projects SET last_check_at=${at},last_check_outcome=${outcome} WHERE id=${id} AND state='active' AND last_check_at IS NULL RETURNING id`
   :await db.sql`UPDATE projects SET last_check_at=${at},last_check_outcome=${outcome} WHERE id=${id} AND state='active' AND last_check_at=${previous} RETURNING id`;
  if(!taken.length)return null;// another generation took it (or the project was paused meanwhile)
  if(outcome!=='started'){
   await this.options.audit?.('project.check.skipped',{projectId:id,slug,outcome}).catch(()=>undefined);
   return {projectId:id,slug,outcome};
  }
  const requester:NativeRequester={kind:'automation',id:'project-check:'+slug};
  try{
   const accepted=await this.options.agent.submit(sessionId,{message:checkMessage({minutes,...facts}),idempotencyKey:'project-check:'+id+':'+(previous??'first')},requester);
   await this.options.audit?.('project.check.started',{projectId:id,slug,runId:accepted.runId}).catch(()=>undefined);
   return {projectId:id,slug,outcome,runId:accepted.runId};
  }catch(error){
   // The conversation's queue is full, the agent is off or does not take work now: told in the project's check status, tried next time.
   await db.sql`UPDATE projects SET last_check_outcome='failed' WHERE id=${id} AND last_check_at=${at}`;
   this.options.onError?.(error);
   return {projectId:id,slug,outcome:'failed'};
  }
 }
 /** Tells the owner once a day that a project's cost today passed projects.costAlertUsd. Nothing stops (D5). */
 private async costAlert(row:Record<string,unknown>,limit:number){
  const id=String(row.id),cost=await this.options.projects.cost(id);
  if(cost.todayUsd<limit)return;
  const day=localDay(this.now());
  if(isoText(row.cost_alert_day)===day)return;
  const taken=await this.options.db.sql`UPDATE projects SET cost_alert_day=${day} WHERE id=${id} AND (cost_alert_day IS NULL OR cost_alert_day<>${day}) RETURNING id`;
  if(!taken.length)return;
  const alert='💸 프로젝트 "'+String(row.name)+'"('+String(row.slug)+')의 오늘 비용이 '+usd(cost.todayUsd)+'로 알림 기준 '+usd(limit)+'을 넘었습니다. '+ProjectUsageService.line(cost)+'. 알림만 하며 실행은 멈추지 않습니다(설정 projects.costAlertUsd).';
  if(this.options.notifyProject)await this.options.notifyProject(id,alert);else await this.options.notifyOwner?.(alert);
  await this.options.audit?.('project.cost.alert',{projectId:id,slug:row.slug,todayUsd:cost.todayUsd,limit}).catch(()=>undefined);
 }
}
