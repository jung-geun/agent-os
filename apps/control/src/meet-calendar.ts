import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {MeetDraft,meetLink,type MeetCalendarView,type MeetConnection,type MeetCreateStatus,type MeetEvent} from '@agent-os/contracts/meet-calendar';
import type {McpApprovals} from './mcp-approvals.ts';
import type {CommandRunner} from './mcp-connectors.ts';
import {z} from 'zod';

const dict=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const timestamp=(value:unknown)=>{const data=dict(value),time=data.dateTime??data.date;return typeof time==='string'&&Number.isFinite(Date.parse(time))?time:null;};
export function parseMeetEvent(value:unknown):MeetEvent|null{
 const event=dict(value),conference=dict(event.conferenceData),start=timestamp(event.start),end=timestamp(event.end);
 if(event.status==='cancelled'||typeof event.id!=='string'||!event.id||!start||!end)return null;
 const entries=Array.isArray(conference.entryPoints)?conference.entryPoints:[];
 const link=meetLink(event.hangoutLink)??entries.flatMap(entry=>dict(entry).entryPointType==='video'?meetLink(dict(entry).uri)??[]:[])[0];
 return link?{id:event.id,title:typeof event.summary==='string'?event.summary.trim().slice(0,200)||'제목 없는 회의':'제목 없는 회의',start,end,link}:null;
}
export function parseMeetEvents(value:unknown,now:number):MeetCalendarView['items']{
 const row=dict(value),events=row.events??(Array.isArray(value)?value:[]);
 if(!Array.isArray(events))throw new Error('Calendar events format');
 return events.map(parseMeetEvent).filter((event):event is MeetEvent=>event!==null&&Date.parse(event.end)>now).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
}
const email=z.string().regex(/^[A-Za-z0-9._%+][A-Za-z0-9._%+-]{0,135}@[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/);
const accountRows=z.object({accounts:z.array(z.object({email,services:z.array(z.string()).optional(),scopes:z.array(z.string()).optional()})).nullable().optional()});
export interface MeetGogConnector {account:string;writable:boolean}
export interface MeetCalendarDeps {
 command:()=>Promise<string|null>;run:CommandRunner;connectors:()=>MeetGogConnector[];
 approvals:Pick<McpApprovals,'request'|'records'>;
 audit?:(type:string,payload:Record<string,unknown>)=>Promise<void>;
 now?:()=>number;
}
interface Job {owner:string;status:MeetCreateStatus;expires:number}
export const meetApprovalServer='Google Meet',meetApprovalTool='일정 만들기';
const server=meetApprovalServer,tool=meetApprovalTool;
const invalidConnection=()=>new AppError('conflict','Google 캘린더 쓰기 연결을 확인하세요.',409);
export class MeetCalendar {
 readonly #jobs=new Map<string,Job>();
 readonly #abort=new AbortController();
 constructor(private readonly deps:MeetCalendarDeps){}
 private now(){return this.deps.now?.()??Date.now();}
 private async resolve():Promise<{command:string|null;view:MeetConnection;account:string|null;writable:boolean}>{
  const configured=this.deps.connectors(),command=await this.deps.command();
  const choices=[...new Set(configured.map(item=>item.account).filter(account=>email.safeParse(account).success))];
  const preferred=choices.length===1?choices[0]!:null;
  const stop=(issue:MeetConnection['issue'],fix?:string,account=preferred,accounts?:string[])=>({command,account,writable:false,view:{account,issue,meetScope:false,...fix?{command:fix}:{},...accounts?{accounts}:{}}});
  if(!command)return stop('no_gog','brew install gogcli');
  if(choices.length>1)return stop('choose_account',undefined,null,choices);
  const result=await this.deps.run(command,['auth','list','--json','--no-input'],{timeoutMs:8_000});
  let list:z.infer<typeof accountRows>;
  try{if(result.code!==0)throw new Error();list=accountRows.parse(JSON.parse(result.stdout));}catch{return stop('unavailable','gog auth list');}
  const accounts=list.accounts??[],unique=[...new Set(accounts.map(item=>item.email))];
  if(!preferred&&unique.length>1)return stop('choose_account',undefined,null,unique);
  const account=preferred??unique[0]??null;
  const rows=accounts.filter(item=>item.email===account);
  if(!account||!rows.length)return stop('signed_out','gog auth add '+(account??'<이메일>')+' --services calendar',account);
  // Duplicate clients can have different grants; do not assume a grant that only one client reports.
  const has=(service:string,pattern:RegExp)=>rows.every(item=>item.services?.includes(service)||item.scopes?.some(scope=>pattern.test(scope)));
  if(!has('calendar',/\/auth\/calendar(?:\.events)?(?:\.readonly)?$/))return stop('no_calendar','gog auth add '+account+' --services calendar',account);
  const writable=configured.some(item=>item.account===account&&item.writable)&&rows.every(item=>!item.scopes?.length||item.scopes.some(scope=>/\/auth\/calendar(?:\.events)?$/.test(scope)));
  const view:MeetConnection={account,issue:writable?null:'read_only',meetScope:has('meet',/\/auth\/meetings\.space\.readonly$/)};
  return {command,view,account,writable};
 }
 async list():Promise<MeetCalendarView>{
  const {command,account,view}=await this.resolve(),now=this.now();
  if(!command||!account||(view.issue&&view.issue!=='read_only'))return {connection:view,items:[],more:false};
  const result=await this.deps.run(command,['calendar','events','primary','--from='+new Date(now).toISOString(),'--days=14','--max=250','--sort=start','--account='+account,'--json','--no-input'],{timeoutMs:20_000});
  try{
   if(result.code!==0){
    if(/invalid_grant|invalid_credentials|login required|not logged in|unauthenticated|no .*token/i.test(result.stderr))return {connection:{...view,issue:'signed_out',command:'gog auth add '+account+' --services calendar'},items:[],more:false};
    if(/insufficient.*scop|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(result.stderr))return {connection:{...view,issue:'no_calendar',command:'gog auth add '+account+' --services calendar'},items:[],more:false};
    throw new Error();
   }
   const payload:unknown=JSON.parse(result.stdout),items=parseMeetEvents(payload,now);
   return {connection:view,items:items.slice(0,50),more:!!dict(payload).nextPageToken||(Array.isArray(dict(payload).nextPageTokens)&&(dict(payload).nextPageTokens as unknown[]).length>0)||items.length>50};
  }catch{return {connection:{...view,issue:'unavailable',command:'gog auth list'},items:[],more:false};}
 }
 status(owner:string,id:string):MeetCreateStatus{
  const job=this.#jobs.get(id);
  if(!job||job.owner!==owner||job.expires<=this.now())throw new AppError('not_found','회의 요청을 찾을 수 없습니다.',404);
  if(job.status.state!=='waiting')return job.status;
  const approval=this.deps.approvals.records().find(item=>item.runId===id&&item.server===server&&item.tool===tool&&item.status==='pending');
  return {state:'waiting',...approval?{approvalId:approval.id}:{}};
 }
 async request(owner:string,input:unknown){
  const draft=MeetDraft.parse(input),account=await this.resolve();
  if(!account.writable||!account.account)throw invalidConnection();
  for(const [id,job] of this.#jobs)if(job.expires<=this.now())this.#jobs.delete(id);
  if(this.#jobs.size>=100)throw new AppError('conflict','회의 요청이 너무 많습니다. 잠시 뒤 다시 시도하세요.',409);
  const id=randomUUID(),job:Job={owner,status:{state:'waiting'},expires:this.now()+20*60_000};
  this.#jobs.set(id,job);
  void this.approvedCreate(draft,account.account,id,this.#abort.signal).then(status=>{job.status=status;},()=>{job.status={state:'failed',message:'일정을 만들지 못했습니다.'};});
  return {id};
 }
 async approvedCreate(input:unknown,expectedAccount?:string,id=randomUUID(),signal?:AbortSignal,stillOwner=()=>true):Promise<MeetCreateStatus>{
  const draft=MeetDraft.parse(input),before=await this.resolve(),account=before.account;
  if(!account||!before.writable||(expectedAccount&&expectedAccount!==account))throw invalidConnection();
  // Unique scope per request: even an "always for this session" decision cannot approve a later meeting.
  const decision=await this.deps.approvals.request({runId:id,sessionId:id,server,tool,args:{account,...draft},origin:{kind:'owner'},signal});
  if(!decision.approved||signal?.aborted||!stillOwner())return {state:'failed',message:'승인되지 않아 일정을 만들지 않았습니다.'};
  const after=await this.resolve();
  if(after.account!==account||!after.writable||!after.command||before.command!==after.command||signal?.aborted||!stillOwner())throw invalidConnection();
  const result=await this.deps.run(after.command,['calendar','create','primary','--summary='+draft.title,'--from='+draft.start,'--to='+draft.end,'--with-meet','--send-updates=none','--account='+account,'--json','--no-input'],{timeoutMs:25_000});
  if(result.code!==0)return {state:'failed',message:'생성을 확인하지 못했습니다. 다시 요청하기 전에 Google 캘린더를 확인하세요.'};
  await this.deps.audit?.('meet.calendar.created',{account,requestId:id}).catch(()=>undefined);
  let event:MeetEvent|null=null;
  try{const payload:unknown=JSON.parse(result.stdout);event=parseMeetEvent(dict(payload).event??payload);}catch{/* The write succeeded; never retry it just to obtain the link. */}
  return {state:'created',event};
 }
 /** Match one completed conference by interval, not by "most recent" (a room may be reused). */
 async participants(session:{link:string;startedAt:number;stoppedAt:number}):Promise<string[]>{
  const code=/^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/i.exec(session.link)?.[1];
  if(!code)return [];
  try{
   const {command,account,view}=await this.resolve();
   if(!view.meetScope||!account||!command)return [];
   const read=async(args:string[])=>{
    const result=await this.deps.run(command,['meet',...args,'--account='+account,'--json','--no-input'],{timeoutMs:12_000});
    return result.code===0?dict(JSON.parse(result.stdout)):{};
   };
   const history=await read(['history',code,'--max=20']);
   const matches=Array.isArray(history.conferences)?history.conferences.map(dict).filter(row=>typeof row.name==='string'&&/^conferenceRecords\/[A-Za-z0-9_-]+$/.test(row.name)&&typeof row.startTime==='string'&&typeof row.endTime==='string'&&Date.parse(row.startTime)<session.stoppedAt&&Date.parse(row.endTime)>session.startedAt):[];
   if(matches.length!==1||typeof matches[0]?.name!=='string')return [];
   const result=await read(['participants',code,'--conference='+matches[0].name,'--max=100']);
   const names=Array.isArray(result.participants)?result.participants.flatMap(row=>{
    const p=dict(row),name=dict(p.signedinUser).displayName??dict(p.anonymousUser).displayName??dict(p.phoneUser).displayName;
    return typeof name==='string'&&name.trim()?[name.trim().replace(/\s+/g,' ').slice(0,100)]:[];
   }):[];
   return [...new Set(names)].slice(0,100);
  }catch{return [];}
 }
 close(){this.#abort.abort();}
}
