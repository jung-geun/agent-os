import {z} from 'zod';

/**
 * Model failover of the native agent (apps/control/src/native-failover.ts). When the model a run uses keeps failing with
 * transient errors (a provider error, 5xx, overloaded, a timeout or a broken connection), the run is retried on the same model,
 * then moves on to the next model of its fallback chain, keeping its transcript.
 *
 * The chain is part of the agent's config (`NativeConfig.fallbacks`): absent means automatic (the same provider's next best
 * model, then the other signed-in providers' model of the same tier), an empty list turns failover off (only retries on the
 * same model), and a list names the models in order. Sub-agents use the chain of their tier: each named model stands for its
 * provider, whose model of the child's tier is used.
 */
export const maxFallbacks=3;
export const NativeFallback=z.object({connectionId:z.uuid(),model:z.string().min(1).max(256)}).strict();
export type NativeFallback=z.infer<typeof NativeFallback>;
export const NativeFallbacks=z.array(NativeFallback).max(maxFallbacks);
export type NativeFallbacks=z.infer<typeof NativeFallbacks>;

/** What a failure is to failover: retried and then moved on (`transient`, `quota`), compacted first (`context`), or left alone. */
export const NativeFailureKind=z.enum(['transient','quota','context','fatal','budget','unknown']);
export type NativeFailureKind=z.infer<typeof NativeFailureKind>;

/** One model of a chain as the web settings preview shows it. */
export const NativeChainModel=z.object({connectionId:z.string(),model:z.string(),name:z.string(),provider:z.string(),/** Skipped for now: it failed too often in the last minutes (circuit breaker). */open:z.boolean()}).strict();
export type NativeChainModel=z.infer<typeof NativeChainModel>;
/** `GET /api/native-agent/fallbacks`: the default model's chain as runs would use it now. */
export const NativeFailoverChain=z.object({mode:z.enum(['auto','off','custom']),model:NativeChainModel.nullable(),chain:z.array(NativeChainModel).max(maxFallbacks)}).strict();
export type NativeFailoverChain=z.infer<typeof NativeFailoverChain>;

/** "Claude Opus 5.5" → "Opus 5.5": the family is what the owner recognises in a one-line notice. */
export const shortModelName=(name:string)=>name.replace(/^claude[\s-]+/i,'').trim()||name;
const digitBatchim:Record<string,boolean>={'0':true,'1':false,'2':false,'3':true,'4':false,'5':false,'6':true,'7':false,'8':false,'9':false};
/** "Sol로", "Neon으로", "GPT-6으로": the particle 로/으로 as the name is read aloud. */
export function towards(word:string):string{
 const last=word.trim().at(-1)??'';
 const code=last.charCodeAt(0);
 let batchim=false;
 if(code>=0xac00&&code<=0xd7a3){const final=(code-0xac00)%28;batchim=final!==0&&final!==8;}
 else if(last in digitBatchim)batchim=digitBatchim[last]!;
 else batchim=/[mn]$/i.test(word.trim())||/ng$/i.test(word.trim());
 return word+(batchim?'으로':'로');
}
/**
 * The notice a model switch shows in the conversation and in Discord: "⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환". `connection`: the
 * connection (or its model) is broken — a refused key, settings that do not parse, a model it does not offer — so another answers:
 * "⚠️ Opus 5.5 연결에 문제가 있어 Gemini 4 Neon으로 대신 답합니다".
 */
export function failoverLine(from:string,to:string,kind:'transient'|'quota'|'burst'|'circuit'|'connection'):string{
 const a=shortModelName(from),b=towards(shortModelName(to));
 return kind==='burst'?'⚠️ '+a+' 순간 요청 제한이 이어져 '+b+' 전환':kind==='quota'?'⚠️ '+a+' 사용량 한도로 '+b+' 전환':kind==='circuit'?'⚠️ '+a+' 최근 오류가 잦아 '+b+' 전환':kind==='connection'?'⚠️ '+a+' 연결에 문제가 있어 '+b+' 대신 답합니다':'⚠️ '+a+' 오류로 '+b+' 전환';
}
