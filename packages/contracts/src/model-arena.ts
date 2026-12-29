import {z} from 'zod';

export const arenaSource='https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset';
export const arenaLicense='https://creativecommons.org/licenses/by/4.0/';
export const arenaKinds=['light','code','design','web','writing'] as const;
export const arenaKind=z.enum(arenaKinds);
export type ArenaKind=z.infer<typeof arenaKind>;
export const arenaKindLabel:Record<ArenaKind,string>={light:'가벼운 작업',code:'일반 코딩',design:'어려운 코딩·설계',web:'웹 UI',writing:'도구 없는 글쓰기·사실 확인'};
export const arenaEfforts=['minimal','low','medium','high','xhigh','max'] as const;
export const arenaEffort=z.enum(arenaEfforts);
export const arenaModel=z.object({id:z.string().min(1).max(256),effort:arenaEffort.nullable()});
export type ArenaModel=z.infer<typeof arenaModel>;
export const arenaKey=(model:ArenaModel)=>JSON.stringify([model.id,model.effort]);
export const arenaRevision=z.object({sha:z.string().regex(/^[a-f0-9]{40,64}$/),lastModified:z.iso.datetime({offset:true})});
export const arenaMetric=z.object({name:z.string(),score:z.number(),lower:z.number(),upper:z.number(),samples:z.number().int().nonnegative()});
export const arenaCandidate=arenaModel.extend({cost:z.number().nonnegative().nullable(),metrics:z.array(arenaMetric).min(1),frontier:z.boolean(),fusion:z.object({arenaPercentile:z.number(),localRuns:z.number().int().nonnegative(),localSuccessRate:z.number().nullable(),localWeight:z.number(),score:z.number()}).optional()});
export const arenaRule=z.object({requirements:z.array(z.object({name:z.string(),min:z.number()})),order:z.array(arenaCandidate),approvalOnly:z.array(arenaCandidate),maxOnly:z.array(arenaCandidate),pin:arenaCandidate.nullable()});
export const arenaTable=z.object({revision:arenaRevision,rules:z.record(arenaKind,arenaRule)});
export const arenaProposal=z.object({id:z.uuid(),table:arenaTable,changed:z.array(arenaKind),reasons:z.partialRecord(arenaKind,z.enum(['first','score','cost']))});
export const arenaEdits=z.partialRecord(arenaKind,z.object({order:z.array(arenaModel).max(512),pin:arenaModel.nullable()}).strict());
export const arenaDecision=z.discriminatedUnion('decision',[
 z.object({decision:z.literal('approve'),edits:arenaEdits.optional()}).strict(),z.object({decision:z.literal('refuse')}).strict(),
]);
export type ArenaTable=z.infer<typeof arenaTable>;
export type ArenaRule=z.infer<typeof arenaRule>;
export type ArenaCandidate=z.infer<typeof arenaCandidate>;
export type ArenaProposal=z.infer<typeof arenaProposal>;
export type ArenaEdits=z.infer<typeof arenaEdits>;
export type ArenaDecision=z.infer<typeof arenaDecision>;
export interface ArenaLocalStat {kind:ArenaKind;id:string;effort:string|null;runs:number;successRate:number}
export interface ArenaCell {kind:ArenaKind;wouldPick:ArenaModel|null;actual:{id:string;effort:string|null};count:number;result:{successRate:number;meanTokens:number|null;meanDurationMs:number|null}|null}
export interface ArenaSettingsView {
 enabled:boolean;latest:z.infer<typeof arenaRevision>|null;checkedAt:string|null;successAt:string|null;lastError:string|null;fused:ArenaTable|null;
 approved:ArenaTable|null;proposal:ArenaProposal|null;
 unmapped:{name:string;reason:'unknown'|'ambiguous'|'effort'}[];
 cells:ArenaCell[];
}
