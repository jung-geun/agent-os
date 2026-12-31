import {z} from 'zod';

export const pipelineKinds=['assigned','commit','pr.opened','pr.updated','pr.reopened','pr.conflict','pr.resolved','pr.review_requested','pr.ready','pr.approved','pr.merged','pr.closed','pr.ci','decision'] as const;
export type PipelineKind=(typeof pipelineKinds)[number];
export type PipelineActor={kind:'human';role:'owner'|'manager'|'member'|'unknown';channel:string|null;name?:string|null}|{kind:'agent';runId:string|null;model:string|null;name?:string}|{kind:'rule';name:string}|{kind:'unknown';name?:string|null;channel?:string};
export type PipelineRepo={host:string;repository:string;provider:'github'|'gitlab'};
export type PipelineDetails={
 title?:string;agent?:string;model?:string|null;provider?:PipelineRepo['provider'];
 result?:'success'|'failure'|'cancelled'|'skipped'|'pending';checkKind?:'check'|'status'|'pipeline';
 clock?:'observed';pointSha?:string;actor?:PipelineActor;question?:string;options?:string[];answer?:string;
};
export type PipelineEvent=PipelineDetails&{
 id:string;kind:PipelineKind;at:string;observedAt:string;sessionId:string|null;runId:string|null;
 repo:string|null;request:number|null;sha:string|null;
};
export type PipelineLane={id:string;sessionId:string|null;title:string|null;agent:string|null;model:string|null;repos:string[];requests:{repo:string;number:number;url:string}[];events:PipelineEvent[]};
export type PipelineView={since:string;until:string;lanes:PipelineLane[];truncated:boolean};
const date=z.iso.datetime({offset:true}).transform(value=>new Date(value).toISOString());
export const PipelineQuery=z.object({since:date.optional(),until:date.optional(),repo:z.string().trim().min(1).max(350).optional(),pr:z.coerce.number().int().positive().optional(),agent:z.string().trim().min(1).max(120).optional()}).strict();
export const pipelineLabels:Record<PipelineKind,string>={assigned:'작업 배정',commit:'커밋','pr.opened':'PR 열림','pr.updated':'PR 업데이트','pr.reopened':'PR 다시 열림','pr.conflict':'충돌 확인','pr.resolved':'충돌 해소 확인','pr.review_requested':'리뷰 요청','pr.ready':'리뷰 준비','pr.approved':'리뷰 승인','pr.merged':'병합','pr.closed':'PR 닫힘','pr.ci':'CI 결과',decision:'결정'};
export const pipelineResults={success:'통과',failure:'실패',cancelled:'취소',skipped:'건너뜀',pending:'대기'} as const;

/** All PR links are rebuilt from structural identifiers; never use remote html_url or any URL in a title. */
export function pipelineRequestUrl(key:string,provider:PipelineRepo['provider'],number:number):string|null{
 const split=/^(https?:\/\/[^/]+)\/([A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)+)$/.exec(key);
 if(!split||!Number.isSafeInteger(number)||number<1||split[2]!.split('/').some(part=>part==='.'||part==='..'))return null;
 try{
  const url=new URL(split[1]!);
  if(url.origin!==split[1]||url.username||url.password)return null;
  url.pathname='/'+split[2]+(provider==='github'?'/pull/':'/-/merge_requests/')+number;
  return url.href;
 }catch{return null;}
}

export const PipelineEventId=z.string().regex(/^[a-f0-9]{64}$/);
export const PipelineForkConfirmation=z.object({confirm:z.literal(true),token:z.uuid()}).strict();
const gitPoint=z.object({repo:z.string(),sha:z.string(),source:z.enum(['event','last-recorded'])});
export const PipelineForkPreview=z.object({eventId:PipelineEventId,at:z.string(),notRestored:z.array(z.string()),
 point:z.discriminatedUnion('ready',[
  z.object({ready:z.literal(false),reason:z.string()}),
  z.object({ready:z.literal(true),sessionId:z.string(),runs:z.number().int(),git:gitPoint.nullable(),gitReason:z.string().nullable(),token:z.uuid()}),
 ])});
export type PipelineForkPreview=z.infer<typeof PipelineForkPreview>;
export const PipelineForkResult=z.object({sessionId:z.string(),runs:z.number().int(),messages:z.number().int(),
 git:z.object({branch:z.string(),path:z.string(),sha:z.string()}).nullable(),gitWarning:z.string().nullable(),gitFailed:z.boolean()});
export type PipelineForkResult=z.infer<typeof PipelineForkResult>;

export function pipelineActorLabel(actor:PipelineActor|undefined){
 if(!actor||actor.kind==='unknown')return ['알 수 없음',actor?.name,actor?.channel].filter(Boolean).join(' · ');
 if(actor.kind==='human')return ['사용자',actor.name,({owner:'소유자',manager:'관리자',member:'멤버',unknown:'역할 알 수 없음'})[actor.role],actor.channel].filter(Boolean).join(' · ');
 if(actor.kind==='agent')return ['에이전트',actor.name??actor.runId?.slice(0,8),actor.model??'모델 알 수 없음'].filter(Boolean).join(' · ');
 return '자동 규칙 · '+actor.name;
}
export function pipelineChoice(event:PipelineEvent):string|null{
 return event.answer||({decision:'선택 내용 알 수 없음','pr.approved':'PR 리뷰 승인','pr.closed':'병합 없이 PR 닫기','pr.merged':'PR 병합'} as Partial<Record<PipelineKind,string>>)[event.kind]||null;
}
