import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeTier} from '@agent-os/contracts/native-agent';
import {tierEntry,tierKey,type TierProvider} from './model-tiers.ts';

/*
 * Which models an AUTOMATIC choice may pick (2026-12-20, owner request: "모델은 현재 기준으로 OPENAI gpt 6.3 astra · 6.2 sol · 6.1
 * terra · 6 luna / CLAUDE fable 5.2 · opus 5.5 · sonnet 5.5 · haiku 5.5 순으로 이 모델들만 사용하게 해. … gpt 5.5 pro 같은 예전
 * 모델이면서 비싸기만한 모델들은 사용할 필요가 아얘 없어. 단 사용자가 직접 임의로 지정한다면 그건 쓰게 하는게 맞지만 … 필요하다면
 * omp 의 모델 등급별 설정처럼 ui 에서 조정할 수 있게 해").
 *
 * The slots are model FAMILIES per provider and tier, not versions: a family's newest version the connection offers is the slot's
 * model, so Sonnet 5.6 takes the place of Sonnet 5.5 by itself, and an older version only stands in while no newer one is offered
 * (model-tiers `latestGeneration`). Something that is not exactly such a family — gpt-5.5-pro, gpt-6.3-astra-mini, a preview, a
 * Gemini model of a provider with no slots — is never picked by tier, spawn, escalation, failover stand-ins, /goal or the
 * classifier; only a model the owner or the main agent names themselves (spawn_agent `model`, /model, a definition) is used.
 *
 * The cause of the gpt-5.5-pro pick (c6ff866b, 2026-12-20): the tier table lists no OpenAI heavy model and `gpt-5.5-pro` was not in
 * the table, so the name rule (`(^|[-_ ])pro($|[-_ ])` → heavy, native-model-router `tierPatterns`) gave it heavy and
 * `rankTierModels` put a model the table does not know first when it is newer than every listed model OF THAT TIER — and there was
 * none, so it won. The table's pick order only protects listed models; an unknown model had no gate at all.
 *
 * Default slots (owner's order; Terra sits between Sol and Luna by price: Sol $2/$10 like Sonnet 5.5, Terra $1/$5, Luna $0.1/$0.5
 * — closer to Sol, so it is the second model of OpenAI's standard slot; OpenAI has no heavy slot: a heavy request filled from
 * Astra only when no other provider offers a heavy model, because Astra costs twice Opus):
 *   frontier  Claude Fable · OpenAI Astra
 *   heavy     Claude Opus
 *   standard  Claude Sonnet · OpenAI Sol, Terra
 *   light     Claude Haiku · OpenAI Luna
 * Gemini and Meta have no slots (off by default); `agent.modelTiers` adds them or changes any slot.
 */

export type AutoSlots=Partial<Record<TierProvider,Partial<Record<NativeTier,string[]>>>>;
export const defaultAutoSlots:AutoSlots={
 anthropic:{frontier:['fable'],heavy:['opus'],standard:['sonnet'],light:['haiku']},
 openai:{frontier:['astra'],standard:['sol','terra'],light:['luna']},
};
const tiers=['light','standard','heavy','frontier'] as const;
let active:AutoSlots=defaultAutoSlots;
/** The slots in force (the default, or the owner's `agent.modelTiers` once read). */
export const autoSlots=():AutoSlots=>active;
/** Puts the owner's slots in force (undefined: the default). */
export function useAutoSlots(next?:AutoSlots):void{active=next&&Object.keys(next).length?next:defaultAutoSlots;}

const prefixWords=new Set(['claude','anthropic','gpt','openai','chatgpt','gemini']);
/** Models no tier picks (not chat models): speech, images, embeddings, restricted cyber models, deprecated Argon, Meta's Contributor variants. */
export const untiered=/contributor|gemini-4-argon|(^|[-_ ])(tts|live|image|images|embedding|transcribe|realtime|audio|whisper|banana|imagen|veo|lyria|genie|omni|decision|robotics|cyber|deep-research|computer-use|orchestrator)($|[-_ ])/i;

/** The provider a model id belongs to by its name, or null. */
export function providerOfModel(id:string):TierProvider|null{
 const listed=tierEntry({id});
 if(listed)return listed.provider;
 const text=tierKey(id);
 if(/^(claude|anthropic)/.test(text))return 'anthropic';
 if(/^(gpt|chatgpt|codex|o\d)/.test(text))return 'openai';
 if(/^gemini/.test(text))return 'google';
 return null;
}
/** A model id without provider prefix, versions and dates: "gpt-6.3-astra" → "astra", "gemini-3.5-flash-lite" → "flash-lite", "gpt-5.5-pro" → "pro". */
export function modelFamily(id:string):string{
 const words=tierKey(id).split(/[-_.\s]+/).filter(word=>word&&!/^v?\d+[a-z]?$/.test(word));
 if(words.length&&prefixWords.has(words[0]!))words.shift();
 return words.join('-');
}
/** Whether the provider of the model has slots (otherwise the allowlist does not manage it: Gemini by default). */
export function autoManaged(model:{id:string}):boolean{
 const provider=providerOfModel(model.id);
 return !!provider&&!!active[provider];
}
/**
 * The tier a model has in the automatic slots, or null when it is in none (not a family of the provider's slots, a suffixed variant,
 * deprecated, not a chat model, or a provider without slots).
 */
export function autoTierOf(model:{id:string;name?:string|undefined}):NativeTier|null{
 const listed=tierEntry(model);
 if(listed&&listed.tier===null)return null;
 if(!listed&&(untiered.test(model.id)||untiered.test(model.id+' '+(model.name??''))))return null;
 const provider=listed?.provider??providerOfModel(model.id);
 const slots=provider?active[provider]:undefined;
 if(!slots)return null;
 const family=listed?.family??modelFamily(model.id),id=model.id.trim().toLowerCase(),key=tierKey(model.id);
 for(const tier of tiers)if(slots[tier]?.some(entry=>{const text=entry.trim().toLowerCase();return text===family||text===id||text===key;}))return tier;
 return null;
}
/** Whether an automatic path may pick the model: any model of a provider the slots do not manage stays as the caller had it. */
export const autoEligible=(model:{id:string;name?:string|undefined}):boolean=>!autoManaged(model)||autoTierOf(model)!==null;

// ---- the setting row (agentos_settings: agent.modelTiers) ----
export const modelTiersFile='model-tier-slots.json';
const entry=z.string().trim().min(1).max(120);
const Tiers=z.object({light:z.array(entry).max(8).optional(),standard:z.array(entry).max(8).optional(),heavy:z.array(entry).max(8).optional(),frontier:z.array(entry).max(8).optional()}).strict();
export const AutoSlotsSetting=z.object({anthropic:Tiers.optional(),openai:Tiers.optional(),google:Tiers.optional()}).strict();
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
/** The owner's slots from the private store; the default when none. Also puts them in force. */
export async function readAutoSlots(store:Pick<Store,'get'>|undefined):Promise<AutoSlots>{
 let value:AutoSlots=defaultAutoSlots;
 try{const text=await store?.get(modelTiersFile);if(text){const parsed=AutoSlotsSetting.parse(JSON.parse(text));if(Object.keys(parsed).length)value=parsed as AutoSlots;}}catch{value=defaultAutoSlots;}
 useAutoSlots(value);
 return value;
}
const invalid=(message:string)=>new AppError('invalid_input',message,422);
const format='"auto" | {"anthropic":{"light":["haiku"],"standard":["sonnet"],"heavy":["opus"],"frontier":["fable"]},"openai":{"light":["luna"],"standard":["sol","terra"],"frontier":["astra"]},"google":{"standard":["hydrogen"]}} — 칸: 계열 이름(자동 승계) 또는 모델 id';
const isDefault=(value:AutoSlots)=>JSON.stringify(value)===JSON.stringify(defaultAutoSlots);
const tierSettingValue=(value:AutoSlots)=>isDefault(value)?'auto':value;
export function modelTierSettingRows(store:Store){
 return [{
  key:'agent.modelTiers',group:'에이전트',
  description:'모델 등급표(omp의 등급별 모델 설정처럼): 자동 선택(하위 에이전트·점진적 상향·대체 모델·/goal)이 쓰는 모델의 등급 × 프로바이더 칸. 기본(auto): Claude Fable 5.2·Opus 5.5·Sonnet 5.5·Haiku 5.5, OpenAI GPT-6.3 Astra·6.2 Sol·6.1 Terra·6 Luna. 칸에는 계열 이름(opus, sonnet, sol …)을 적으면 같은 계열의 더 새 버전이 자동으로 그 자리를 잇고, 모델 id를 적으면 그 모델만 씁니다. gpt-5.5-pro 같은 목록 밖 모델과 Gemini는 자동 경로에서 쓰지 않습니다(직접 지정하면 쓰입니다). Gemini를 쓰려면 "google"에 칸을 추가하세요. 프로바이더를 통째로 빼려면 그 키를 빼면 됩니다(JSON 전체를 바꿉니다). docs/model-tiers.md.',
  values:format,
  who:'manager' as const,
  defaultValue:()=>tierSettingValue(defaultAutoSlots),
  read:async()=>tierSettingValue(await readAutoSlots(store)),
  parse:(input:unknown)=>{
   let raw=input;
   if(typeof raw==='string'){
    const word=raw.trim().toLowerCase();
    if(['auto','자동','default','기본','null',''].includes(word))return defaultAutoSlots;
    try{raw=JSON.parse(raw);}catch{throw invalid('형식: '+format);}
   }
   if(raw===null)return defaultAutoSlots;
   const parsed=AutoSlotsSetting.safeParse(raw);
   if(!parsed.success)throw invalid('형식: '+format+' — '+parsed.error.issues.map(issue=>issue.path.join('.')+': '+issue.message).join('; '));
   return parsed.data as AutoSlots;
  },
  write:async(value:unknown)=>{const item=value as AutoSlots;await store.set(modelTiersFile,JSON.stringify(isDefault(item)?{}:item));useAutoSlots(isDefault(item)?undefined:item);},
 }];
}
