import {z} from 'zod';

const count=z.number().int().nonnegative();
const label=z.string().trim().min(1).max(256);
const counts={input:count.optional(),output:count.optional(),cacheRead:count.optional(),cacheWrite:count.optional(),reasoning:count.optional(),total:count.optional()};
export const ReplyTokens=z.object(counts);
export type ReplyTokens=z.infer<typeof ReplyTokens>;
/** Optional telemetry explicitly reported by a remote agent or a vendor CLI. No configured-model fallback. */
export const ReportedReply=z.object({model:label.optional(),effort:label.optional(),tokens:ReplyTokens.optional(),durationMs:count.optional()});
export type ReportedReply=z.infer<typeof ReportedReply>;
export const ModelReply=z.object({provider:label,model:label,name:label,requestedModel:label.optional(),connectionId:label.optional(),connectionLabel:label.optional(),effort:label.optional(),tokens:ReplyTokens.optional(),durationMs:count.optional(),turn:count.optional(),stopReason:label.optional()});
export type ModelReply=z.infer<typeof ModelReply>;
export const ReplyPurpose=z.enum(['title','compaction','auto-mode']);
export const replyPurposeLabels={title:'제목',compaction:'요약','auto-mode':'자동 모드 분류'} as const;
export const ModelReplySummary=ModelReply.pick({provider:true,model:true,name:true,tokens:true}).extend({turns:count,purpose:ReplyPurpose.optional()});
export type ModelReplySummary=z.infer<typeof ModelReplySummary>;

/** Only additive, allowlisted metadata; never stores a request, provider payload, prompt or credentials. */
export function replyAttribution(request:Omit<ModelReply,'requestedModel'|'tokens'|'durationMs'|'stopReason'>,message:unknown,durationMs?:number):ModelReply{
 const data=z.object({responseModel:label.optional().catch(undefined),usage:z.object({input:count.optional().catch(undefined),output:count.optional().catch(undefined),cacheRead:count.optional().catch(undefined),cacheWrite:count.optional().catch(undefined),reasoningTokens:count.optional().catch(undefined),totalTokens:count.optional().catch(undefined)}).optional().catch(undefined),stopReason:label.optional().catch(undefined)}).safeParse(message);
 const report=data.success?data.data:undefined,u=report?.usage;
 const tokens=u?ReplyTokens.parse({input:u.input,output:u.output,cacheRead:u.cacheRead,cacheWrite:u.cacheWrite,reasoning:u.reasoningTokens,total:u.totalTokens}):undefined;
 // The provider catalog can contain unbounded display names. Attribution must not fail an otherwise usable reply.
 const clean=(value:string|undefined)=>value?.trim().slice(0,256)||undefined;
 const route={provider:clean(request.provider)??'unknown',model:clean(request.model)??'unknown',name:clean(request.name)??clean(request.model)??'unknown',connectionId:clean(request.connectionId),connectionLabel:clean(request.connectionLabel),effort:clean(request.effort),turn:request.turn};
 const differs=report?.responseModel&&report.responseModel!==route.model;
 return ModelReply.parse({...route,...differs?{requestedModel:route.model,model:report.responseModel,name:report.responseModel}:{},tokens,durationMs:durationMs!=null?Math.max(0,durationMs):undefined,stopReason:report?.stopReason});
}

/** Strip account addresses from attribution (including folded/legacy connection metadata) before public delivery. */
export function withoutAccountEmail(text:string):string{
 // Scan each local-part candidate once; retrying its suffixes is quadratic on long ordinary words.
 return text.replace(/[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+(@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)?/gu,(candidate,domain)=>domain?'[계정 주소 숨김]':candidate);
}
export function redactReplyAccounts(payload:Record<string,unknown>):Record<string,unknown>{
 const scrub=(value:unknown):unknown=>typeof value==='string'?withoutAccountEmail(value):Array.isArray(value)?value.map(scrub):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,scrub(item)])):value;
 return scrub(payload) as Record<string,unknown>;
}

export function sumModelReplies(replies:Iterable<{reply:ModelReply;purpose?:z.infer<typeof ReplyPurpose>|undefined}>):ModelReplySummary[]{
 const sums=new Map<string,ModelReplySummary>();
 for(const {reply,purpose} of replies){
  if(reply.stopReason==='error'||reply.stopReason==='aborted')continue;
  const key=JSON.stringify([purpose??null,reply.provider,reply.model]);
  const sum=sums.get(key)??{provider:reply.provider,model:reply.model,name:reply.name,turns:0,purpose};
  sum.turns++;
  if(reply.tokens){
   sum.tokens??={};
   for(const unit of Object.keys(counts) as (keyof typeof counts)[]){const n=reply.tokens[unit];if(n!==undefined)sum.tokens[unit]=(sum.tokens[unit]??0)+n;}
  }
  sums.set(key,sum);
 }
 return [...sums.values()];
}

export const ExternalToolSource=z.enum(['a2a','neon','mcp']);
export const externalToolLabels={a2a:'외부 A2A 에이전트',neon:'Neon',mcp:'외부 도구'} as const;
export function externalToolSource(name:string):z.infer<typeof ExternalToolSource>|undefined{
 return name==='a2a_send'?'a2a':name==='neon_plan'?'neon':name.startsWith('mcp__')||name==='mcp_resources'?'mcp':undefined;
}
export const ExternalToolReply=z.object({source:ExternalToolSource,sourceName:label.optional(),reply:ModelReply.optional(),reportedReply:ReportedReply.optional()});
export type ExternalToolReply=z.infer<typeof ExternalToolReply>;
export function externalToolReply(payload:Record<string,unknown>):ExternalToolReply|undefined{
 const source=externalToolSource(String(payload.name??''));
 if(!source)return;
 return {source,sourceName:source==='a2a'?label.safeParse(payload.externalName).data:undefined,
  reply:source==='neon'?ModelReply.safeParse(payload.reply).data:undefined,
  reportedReply:source==='a2a'?ReportedReply.safeParse(payload.reportedReply).data:undefined};
}

/** Exact reported counts for text surfaces; don't synthesize a split from a single total. */
export function replyTokenText(tokens:ReplyTokens|undefined):string{
 if(!tokens)return '';
 const labels={input:'입력',output:'출력',cacheRead:'캐시 읽기',cacheWrite:'캐시 쓰기',reasoning:'추론',total:'합계'} as const;
 return (Object.keys(labels) as (keyof typeof labels)[]).flatMap(unit=>typeof tokens[unit]==='number'?[`${labels[unit]} ${tokens[unit]}`]:[]).join(' · ');
}
export function externalToolHeading(meta:ExternalToolReply,state:'running'|'done'|'failed',durationMs?:number|null):string{
 const report=meta.reply??meta.reportedReply,ms=report?.durationMs??durationMs;
 const states={running:'실행 중',done:'완료',failed:'실패'};
 return [externalToolLabels[meta.source],meta.sourceName,states[state],...meta.source==='mcp'?[]:[meta.reply?.name??meta.reportedReply?.model??(state==='running'?null:'모델 정보 없음'),report?.effort,meta.reply?.connectionLabel,replyTokenText(report?.tokens)],typeof ms==='number'?`${ms}ms`:null].filter(Boolean).join(' · ');
}

const ExternalModelSource=z.enum(['neon','advisor','a2a','cli']);
export const externalModelLabels={...externalToolLabels,advisor:'조언 모델',cli:'CLI 에이전트'} as const;
export const ExternalModelSummary=z.object({source:ExternalModelSource,model:label,name:label,answers:count,tokens:ReplyTokens.optional()});
export type ExternalModelSummary=z.infer<typeof ExternalModelSummary>;

/** Remote reply counts are not model turns. Only credit explicitly reported model identities and counts. */
export function sumExternalReplies(events:Iterable<{type:string;payload:Record<string,unknown>}>):ExternalModelSummary[]{
 const rows=new Map<string,ExternalModelSummary>();
 for(const {type,payload} of events){
  let source:z.infer<typeof ExternalModelSource>,reply:ModelReply|undefined,remote:ReportedReply|undefined,legacy:string|undefined;
  if(type==='tool.result'){
   if(payload.isError===true||payload.externalFailed===true)continue;
   const meta=externalToolReply(payload);
   if(!meta||meta.source==='mcp')continue;
   ({source,reply,reportedReply:remote}=meta);
  }else if(type==='run.advice'){
   source=payload.source==='neon'?'neon':'advisor';reply=ModelReply.safeParse(payload.reply).data;
   legacy=label.safeParse(payload.model).data;
  }else if(type==='message.final'){
   source='cli';remote=ReportedReply.safeParse(payload.reportedReply).data;
  }else continue;
  if(reply?.stopReason==='error'||reply?.stopReason==='aborted')continue;
  const model=reply?.model??remote?.model??legacy;
  if(!model)continue;
  const key=JSON.stringify([source,model]),row=rows.get(key)??{source,model,name:reply?.name??model,answers:0};
  const tokens=reply?.tokens??remote?.tokens;
  row.answers++;
  if(tokens){row.tokens??={};for(const unit of Object.keys(counts) as (keyof ReplyTokens)[]){const n=tokens[unit];if(typeof n==='number')row.tokens[unit]=(row.tokens[unit]??0)+n;}}
  rows.set(key,row);
 }
 return [...rows.values()];
}
