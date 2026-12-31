import {randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {PipelineEventId,PipelineForkConfirmation,type PipelineEvent,type PipelineForkPreview,type PipelineForkResult} from '@agent-os/contracts/dev-pipeline';
import type {Database} from '@agent-os/db';
import {pipelineShaPattern,readPipelineEvent} from './dev-pipeline.ts';

const notRestored=[
 '이미 보낸 메시지·알림, 배포, 외부 서비스에 적용된 변경은 되돌리거나 다시 보내지 않습니다.',
 '기존 대화, Git 브랜치, 커밋 및 PR 병합·닫힘 상태는 그대로 둡니다.',
 '진행 중이던 실행·승인·도구 호출은 재개하지 않습니다. 완료된 모델 맥락만 남아 있는 만큼 복사합니다.',
 '커밋하지 않은 파일·설정은 복원하지 않으며, 원격으로 푸시하거나 가져오지 않습니다.',
];
type Target={repo:string;gitDir:string;sha:string};
export interface PipelineForkHost {
 timelinePoint(sessionId:string,at:string,runId:string|null):Promise<{anchor:string|null;turns:{id:string;state:string}[]}>;
 forkTimeline(sessionId:string,at:string,runId:string|null):Promise<{sessionId:string;runs:number;messages:number}>;
 timelineGitTarget(sessionId:string,repo:string,sha:string):Promise<Target|null>;
 openTimelineWorktree(target:Target,sessionId:string):Promise<NonNullable<PipelineForkResult['git']>>;
}
type Plan={sessionId:string;at:string;gitRepo:string|null;anchor:string|null;turns:{id:string;state:string}[];git:Target|null;gitSource:'event'|'last-recorded';gitReason:string|null};
const stale=()=>new AppError('pipeline_preview_required','미리보기가 없거나 만료·변경되었습니다. 다시 확인하세요.',409);
export class DevPipelineForks {
 private readonly tokens=new Map<string,{actor:string;id:string;plan:string;expires:number}>();
 constructor(private readonly db:Database,private readonly host:PipelineForkHost,private readonly onError?:(error:unknown)=>void){}
 private id(raw:string){const id=PipelineEventId.safeParse(raw);if(!id.success)throw new AppError('invalid_input','올바른 타임라인 이벤트 ID가 필요합니다.',422);return id.data;}
 private async plan(event:PipelineEvent):Promise<Plan>{
  const sessionId=event.sessionId;
  if(!sessionId)throw new AppError('invalid_point','원본 대화 연결이 없거나 여러 대화가 일치합니다.',409);
  let at=event.at;
  // Git commit times have one-second precision; enrollment can be milliseconds later in the same second.
  if(event.kind==='commit'){
   const [assigned]=await this.db.sql`SELECT at FROM dev_pipeline_events WHERE session_id=${sessionId} AND kind='assigned' ORDER BY at LIMIT 1`;
   if(typeof assigned?.at==='string'&&assigned.at.slice(0,19)===at.slice(0,19)&&assigned.at>at)at=assigned.at;
  }
  const {anchor,turns}=await this.host.timelinePoint(sessionId,at,event.runId);
  // A polled PR head is not necessarily the head when the transition took place. Use an exact event fact or an earlier local observation.
  const direct=event.kind==='commit'?event.sha:event.pointSha;
  const [prior,next]=direct?[]:await this.db.sql`SELECT DISTINCT repo,at,coalesce(sha,json_extract(details,'$.pointSha')) AS commit_id
   FROM dev_pipeline_events WHERE session_id=${sessionId} AND (kind='commit' OR kind='assigned' AND json_extract(details,'$.pointSha') IS NOT NULL)
   AND at<${at} AND observed_at<=${event.observedAt} AND (${event.repo} IS NULL OR repo=${event.repo}) ORDER BY at DESC,repo,commit_id LIMIT 2`;
  const ambiguous=!!(prior&&next&&prior.at===next.at&&(prior.repo!==next.repo||prior.commit_id!==next.commit_id));
  const repo=event.repo??(typeof prior?.repo==='string'?prior.repo:null),sha=direct??(typeof prior?.commit_id==='string'&&!ambiguous?prior.commit_id:null);
  const git=repo&&sha&&pipelineShaPattern.test(sha)?await this.host.timelineGitTarget(sessionId,repo,sha):null;
  const gitReason=git?null:ambiguous?'같은 시각의 커밋 기록이 여러 개라 한 커밋을 고를 수 없습니다. 대화만 분기합니다.':
   sha?'해당 커밋을 검증할 수 있는 로컬 저장소·객체가 없습니다. 대화만 분기합니다.':'이 시점의 커밋 기록이 없습니다. 대화만 분기합니다.';
  return {sessionId,at,gitRepo:repo,anchor,turns:turns.map(({id,state})=>({id,state})),git,gitSource:direct?'event':'last-recorded',gitReason};
 }
 async preview(raw:string,actor:string):Promise<PipelineForkPreview>{
  const event=await readPipelineEvent(this.db,this.id(raw)),response={eventId:event.id,at:event.at,notRestored};
  try{
   const plan=await this.plan(event),token=randomUUID(),now=Date.now();
   for(const [key,value] of this.tokens)if(value.expires<=now)this.tokens.delete(key);
   if(this.tokens.size>=256)this.tokens.delete(this.tokens.keys().next().value!);
   this.tokens.set(token,{actor,id:event.id,plan:JSON.stringify(plan),expires:now+5*60_000});
   return {...response,point:{ready:true,sessionId:plan.sessionId,runs:plan.turns.length,token,gitReason:plan.gitReason,
    git:plan.git?{repo:plan.gitRepo!,sha:plan.git.sha,source:plan.gitSource}:null}};
  }catch(error){
   if(error instanceof AppError&&error.status<500)return {...response,point:{ready:false,reason:error.message}};
   throw error;
  }
 }
 async execute(raw:string,body:unknown,actor:string):Promise<PipelineForkResult>{
  const id=this.id(raw),input=PipelineForkConfirmation.safeParse(body);
  if(!input.success)throw stale();
  const token=input.data.token,staged=this.tokens.get(token);
  if(!staged||staged.actor!==actor||staged.id!==id||staged.expires<=Date.now())throw stale();
  this.tokens.delete(token); // Single use, including parallel requests and failed attempts.
  const event=await readPipelineEvent(this.db,id),plan=await this.plan(event);
  if(JSON.stringify(plan)!==staged.plan)throw stale();
  const fork=await this.host.forkTimeline(plan.sessionId,plan.at,event.runId);
  let git:PipelineForkResult['git']=null,gitWarning=plan.gitReason,gitFailed=false;
  if(plan.git){
   try{git=await this.host.openTimelineWorktree(plan.git,fork.sessionId);}
   catch(error){this.onError?.(error);gitFailed=true;gitWarning='대화는 분기했지만 새 Git 워크트리를 만들지 못했습니다. 원본 기록은 그대로입니다.';}
  }
  return {...fork,git,gitWarning,gitFailed};
 }
}
