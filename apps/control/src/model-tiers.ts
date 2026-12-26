import type {NativeEffort,NativeTier} from '@agent-os/contracts/native-agent';
import {compareModels,compareVersions,modelVersion,versionOf} from '@agent-os/contracts/model-catalog';

/*
 * The model tier table (2026-12-18, owner request: "openai와 claude, gemini 모두 최신 모델들의 목록을 확인하고 등급과 성능을 확인해서
 * 평가표와 등급표를 갱신해"). docs/model-tiers.md is the readable version with every source; keep the two in step.
 *
 * Which tier a model is in used to come only from its name (native-model-router `tierOf` patterns). Now this table decides for
 * the models it lists; the name rule is the fallback for a model released after the table (it then gets the tier its family
 * word says). A model listed with tier null is never picked by tier (deprecated, rerouted by the provider, or not a chat model).
 *
 *   tier    light: small/cheap (Haiku, Luna, Flash-Lite) · standard: everyday (Sonnet, Sol, Terra, Hydrogen) ·
 *           heavy: the large models (Opus, Carbon, Neon) · frontier: the top price class (Fable, Mythos, Astra; $8/$40, about twice
 *           Opus). Four rungs in the owner's order haiku < sonnet < opus < fable (2026-12-19, owner request: "모델들은 기본적으로 낮은
 *           모델(haiku < sonnet < opus < fable 순)을 사용하고 … 점진적으로 올리면서"); Gemini has no frontier model, OpenAI no heavy
 *           one (a tier a provider lacks is filled from the next tier up where a candidate per provider is needed). Set by the
 *           provider's own positioning (what it says the model is for and which models it compares it with), its price and the
 *           benchmarks below.
 *   score   relative capability 0–100 across providers. Where the provider published the Artificial Analysis Intelligence Index
 *           (v5.0 / v5.0.2) the score is that index + 30; otherwise it is placed by the official comparison tables
 *           (Terminal-Bench 4.x, GDPval-AA, FrontierCode, OSWorld, HLE …) next to models that have it. An estimate, not a benchmark.
 *   cost    relative price: output $/MTok ÷ 10 (Claude Sonnet 5.5 and GPT-6.2 Sol = 1.0); subscriptions spend quota roughly the same way.
 *   order   the table order within a provider and tier is the pick order (capability for the price): the first listed model a
 *           connection offers is the one a tier picks. Gemini 4 Carbon comes before Neon (Google's escalation target for hard work).
 *   family  models of one family and provider are generations of one line: an older one is no automatic candidate while the same
 *           list offers a newer one, unless it is meaningfully cheaper (`latestGeneration`, 2026-12-19, owner request: "이전 모델들은
 *           굳이 사용하지 않게 해. 물론 가격의 차이가 있다면 더 낮은걸 쓰게 하는게 나을것 같지만").
 */

export type TierProvider='anthropic'|'openai'|'google';
export interface ModelTierEntry {
 id:string;provider:TierProvider;family:string;
 /** null: never picked by tier (deprecated, rerouted or restricted). */
 tier:NativeTier|null;
 score:number;
 /** $/MTok input and output on the provider's API, when its docs state them (undefined: not checked, never guessed). */
 price?:{input:number;output:number}|undefined;
 cost?:number|undefined;
 /** Context window in tokens, when the docs state it. */
 context?:number|undefined;
 /** The provider's default effort / thinking level (what the API uses when none is sent). */
 effort?:NativeEffort|undefined;
 /** Why the score and tier, with the official numbers. */
 basis:string;
 note?:string|undefined;
 /** Key of `tierSources`. */
 source:keyof typeof tierSources;
}

/** Where the numbers come from (checked 2026-12-18). */
export const tierSources={
 'claude-overview':'https://platform.claude.com/docs/en/models/overview',
 'claude-opus-5-5':'https://www.anthropic.com/claude-opus-5-5',
 'claude-sonnet-5-5':'https://www.anthropic.com/claude-sonnet-5-5',
 'claude-haiku-5-5':'https://www.anthropic.com/claude-haiku-5-5',
 'openai-models':'https://developers.openai.com/api/docs/models',
 'openai-astra':'https://openai.com/index/introducing-gpt-6-3-astra/',
 'openai-selection':'https://developers.openai.com/api/docs/guides/model-selection',
 'codex-models':'https://learn.chatgpt.com/docs/models',
 'gemini-models':'https://aistudio.google.com/docs/models',
 'gemini-choosing':'https://aistudio.google.com/docs/choosing-a-model',
 'gemini-carbon-card':'https://deepmind.google/models/model-cards/gemini-4-carbon/',
 'gemini-helium':'https://aistudio.google.com/docs/models/gemini-helium',
 'gemini-hydrogen-card':'https://deepmind.google/models/model-cards/gemini-4-hydrogen/',
} as const;
export const tiersCheckedAt='2026-12-18';

const M=1_000_000,K=1_000;
/** `_`: a value the official pages did not state, left out rather than guessed. */
const _=null;
const row=(id:string,provider:TierProvider,family:string,tier:NativeTier|null,score:number,input:number|null,output:number|null,context:number|null,effort:NativeEffort|undefined,source:keyof typeof tierSources,basis:string,note?:string):ModelTierEntry=>
 ({id,provider,family,tier,score,...input!==null&&output!==null?{price:{input,output},cost:Math.round(output/10*100)/100}:{},...context!==null?{context}:{},...effort?{effort}:{},basis,...note?{note}:{},source});

/** Within a provider and tier: pick order (see the top). */
export const modelTiers:readonly ModelTierEntry[]=[
 // ---- Anthropic Claude ----
 row('claude-opus-5-6','anthropic','opus','heavy',89,4,20,M,'medium','claude-overview','Claude 공식 가격·컨텍스트; 기존 등급 유지(새 벤치마크 점수 아님)'),
 row('claude-opus-5-5','anthropic','opus','heavy',89,4,20,M,'medium','claude-opus-5-5','AA Index v5.0.2 59.1; Terminal-Bench 4.0 66.4%, GDPval-AA 1846, OSWorld 2.1 81.8%','Anthropic 권장 시작 모델(대부분 작업). 적응형 사고 항상 켜짐'),
 row('claude-fable-5-2','anthropic','fable','frontier',95,8,40,M,'high','openai-astra','AA Index v5.0.2 64.8; Terminal-Bench 4.1 65.8% (OpenAI 발표 비교표)','공개 모델 중 최상위. Opus 5.5의 두 배 가격: frontier(사다리 맨 위)'),
 row('claude-mythos-5-2','anthropic','mythos','frontier',95,8,40,M,undefined,'claude-overview','Fable 5.2와 같은 능력(검증된 조직 전용)','검증 프로그램 조직만 사용 가능'),
 row('claude-opus-5','anthropic','opus','heavy',84,5,25,M,'high','claude-opus-5-5','Terminal-Bench 4.0 52.3%, GDPval-AA 1708 (Opus 5.5 발표 비교표)','이전 세대'),
 row('claude-fable-5-1','anthropic','fable','frontier',86,10,50,M,'high','gemini-carbon-card','AA Index v5.0 49 (Gemini 4 Carbon 카드); Terminal-Bench 4.0 55.8%','이전 세대'),
 row('claude-mythos-5-1','anthropic','mythos','frontier',86,10,50,M,undefined,'claude-overview','Fable 5.1과 같은 능력','이전 세대, 검증 조직 전용'),
 row('claude-fable-5','anthropic','fable','frontier',82,10,50,M,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-mythos-5','anthropic','mythos','frontier',82,10,50,M,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-opus-4-8','anthropic','opus','heavy',78,5,25,M,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-opus-4-7','anthropic','opus','heavy',76,5,25,M,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-opus-4-6','anthropic','opus','heavy',74,5,25,M,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-opus-4-5','anthropic','opus','heavy',72,5,25,200*K,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-opus-4-1','anthropic','opus','heavy',66,15,75,200*K,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-opus-4','anthropic','opus','heavy',64,15,75,200*K,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-sonnet-5-6','anthropic','sonnet','standard',85,2,10,M,'medium','claude-overview','Claude 공식 가격·컨텍스트; 기존 등급 유지(새 벤치마크 점수 아님)'),
 row('claude-sonnet-5-5','anthropic','sonnet','standard',85,2,10,M,'high','claude-sonnet-5-5','Terminal-Bench 4.0 70.6%, GDPval-AA 1844, OSWorld 2.1 80.1%, HLE(도구) 64.5%','잘 정의된 일상 작업·버그 수정'),
 row('claude-sonnet-5','anthropic','sonnet','standard',70,2,10,M,undefined,'claude-sonnet-5-5','Terminal-Bench 4.0 10.3%, GDPval-AA 1449','이전 세대'),
 row('claude-sonnet-4-6','anthropic','sonnet','standard',64,3,15,M,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-sonnet-4-5','anthropic','sonnet','standard',60,3,15,200*K,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-sonnet-4','anthropic','sonnet','standard',56,3,15,200*K,undefined,'claude-overview','이전 세대(수치 미확인)'),
 row('claude-haiku-5-5','anthropic','haiku','light',72,0.1,0.5,M,'medium','claude-haiku-5-5','GDPval-AA 1620, Terminal-Bench 4.0 39.2%, FrontierCode 1.1 46.4%, OSWorld 2.1 72.4%','고빈도·저비용, 코딩 하위 에이전트용'),
 row('claude-haiku-4-5','anthropic','haiku','light',45,1,5,200*K,undefined,'claude-haiku-5-5','GDPval-AA 735, Terminal-Bench 4.0 0.0%','이전 세대'),
 // ---- OpenAI (API and ChatGPT/Codex subscriptions) ----
 row('gpt-6.3-astra','openai','astra','frontier',94,8,40,1_050_000,undefined,'openai-astra','AA Index v5.0.2 64.0; Terminal-Bench 4.1 67.3%, Vals Index 71.7%','OpenAI 플래그십(Fable 5.2와 같은 가격: frontier; OpenAI에는 heavy가 없음). Codex 구독은 Plus 이상(기본 컨텍스트 272K)'),
 row('gpt-6.2-astra','openai','astra','frontier',88,8,40,_,undefined,'codex-models','이전 Astra(수치 미확인; 가격은 6.3 발표의 "6.2와 같음")','이전 세대'),
 row('gpt-6-astra','openai','astra','frontier',87,_,_,_,'low','gemini-carbon-card','AA Index v5.0 57 (Gemini 4 Carbon 카드); Terminal-Bench 4.0 57.9%','이전 세대'),
 row('gpt-6.2-sol','openai','sol','standard',82,2,10,1_050_000,'medium','openai-selection','공식 수치 없음 — GPT-6 Sol이 Sonnet 5.5 비교표에서 FrontierCode 49.3%, GDPval-AA 1487','"일상 작업" 기본 추천(API·Codex). 예전 규칙의 heavy에서 standard로'),
 row('gpt-6.1-terra','openai','terra','standard',78,1,5,1_050_000,'medium','gemini-hydrogen-card','Gemini 4 Hydrogen 카드 비교: AutomationBench-AA 60.2%, OSWorld 2.1 74.2%, HLE-Diamond 47.3%','시각 추론·컴퓨터 사용·좁은 버그 수정'),
 row('gpt-6.1-sol','openai','sol','standard',78,_,_,_,undefined,'codex-models','이전 Sol(수치 미확인)','이전 세대'),
 row('gpt-6-sol','openai','sol','standard',76,_,_,_,undefined,'claude-sonnet-5-5','FrontierCode 1.1 49.3%, GDPval-AA 1487 (Sonnet 5.5 발표 비교표)','이전 세대'),
 row('gpt-5.6-sol','openai','sol','standard',68,_,_,_,undefined,'claude-opus-5-5','Terminal-Bench 4.0 37.3%, GDPval-AA 1588 (Opus 5.5 발표 비교표)','Codex에서 2026-12-02 퇴역 → 6.2 Sol'),
 row('gpt-5.6-terra','openai','terra','standard',64,_,_,_,undefined,'codex-models','이전 Terra(수치 미확인)','Codex에서 2026-12-02 퇴역 → 6.1 Terra'),
 row('gpt-6-luna','openai','luna','light',62,0.1,0.5,1_050_000,'high','claude-haiku-5-5','GDPval-AA 1437, Terminal-Bench 4.0 16.4%, FrontierCode 1.1 42.4% (Haiku 5.5 발표 비교표)','고빈도·정형 작업. Codex 권장 effort high'),
 row('gpt-5.6-luna','openai','luna','light',55,_,_,_,undefined,'codex-models','이전 Luna(수치 미확인)','이전 세대'),
 row('gpt-5.4-mini','openai','mini','light',45,_,_,_,undefined,'openai-models','이전 세대(수치 미확인)'),
 row('gpt-5.4-nano','openai','nano','light',35,_,_,_,undefined,'openai-models','이전 세대(수치 미확인)'),
 // ---- Google Gemini (API keys, Gemini CLI / Google AI plans) ----
 row('gemini-4-carbon','google','carbon','heavy',90,4,20,1_048_576,'medium','gemini-carbon-card','AA Index v5.0 59; Terminal-Bench 4.0(AA) 65.2%, FrontierSWE 2 61.2%, OSWorld 2.1 81.5%','가장 깊은 추론. 무료 등급 없음, Google AI Ultra'),
 row('gemini-4-neon','google','neon','heavy',91,3,15,1_048_576,'high','openai-astra','AA Index v5.0.2 61.5; Terminal-Bench 4.1 61.2% (OpenAI 발표 비교표)','Carbon보다 빠르고 싸며 깊이는 조금 덜함. 예전 규칙의 standard에서 heavy로. Google AI Pro 이상'),
 row('gemini-3.1-pro-preview','google','pro','heavy',70,_,_,_,undefined,'gemini-choosing','이전 세대(수치 미확인); Google 권장 업그레이드 → 4 Neon','이전 세대'),
 // Google names it without a generation: `gemini-helium` in the API and in the Antigravity CLI.
 row('gemini-helium','google','helium','standard',85,1.5,7.5,1_048_576,'high','gemini-helium','Google 안내: 기본 사고 수준에서 4 Hydrogen의 최고 지능 점수와 같고 출력 토큰은 40% 이상 적음','코딩·문서·병렬 하위 에이전트용. 2026-12-26 확인'),
 row('gemini-4-hydrogen','google','hydrogen','standard',84,1.5,7.5,1_048_576,'high','gemini-hydrogen-card','Sonnet 5.5·GPT-6.1 Terra 비교: Terminal-Bench 4.1 57.0%, AutomationBench-AA 76.1%, OSWorld 2.1 77.6%, HLE-Diamond 58.8%','일상 코딩·병렬 하위 에이전트용. 예전 규칙의 light에서 standard로'),
 row('gemini-3.8-flash','google','flash','standard',66,_,_,_,undefined,'gemini-choosing','이전 세대(수치 미확인); 권장 업그레이드 → 4 Hydrogen','이전 세대'),
 row('gemini-3.6-flash','google','flash','standard',60,_,_,_,undefined,'gemini-choosing','이전 세대(수치 미확인)','이전 세대'),
 row('gemini-3-flash-preview','google','flash','standard',56,_,_,_,undefined,'gemini-choosing','이전 세대(수치 미확인)','이전 세대'),
 row('gemini-3.5-flash-lite','google','flash-lite','light',55,0.3,2.5,1_048_576,'minimal','gemini-choosing','공식 수치 없음(가장 빠르고 싼 범용 모델)','번역·요약·추출. 출력 64K'),
 row('gemini-3.1-flash-lite','google','flash-lite','light',48,_,_,_,undefined,'gemini-models','이전 세대(수치 미확인)','이전 세대'),
 row('gemini-2.5-flash-lite','google','flash-lite','light',40,_,_,_,undefined,'gemini-models','이전 세대(수치 미확인)','기존 사용자만'),
 row('gemini-4-argon','google','argon',null,80,_,_,_,undefined,'gemini-models','폐지됨: 2026-12-15부터 Carbon으로 자동 전환(Carbon 요금)','등급으로 고르지 않음'),
 row('gemini-2.5-pro','google','pro',null,50,_,_,_,undefined,'gemini-models','폐지됨: 3.8 Flash로 자동 전환','등급으로 고르지 않음'),
 row('gemini-2.5-flash','google','flash',null,45,_,_,_,undefined,'gemini-models','폐지됨: 3.5 Flash-Lite로 자동 전환','등급으로 고르지 않음'),
];

const byId=new Map(modelTiers.map(entry=>[entry.id,entry]));
/** The table id of a model id as providers report it: provider prefix (models/…, openai/…, anthropic.…), a date or -latest suffix dropped. */
export function tierKey(id:string):string{
 const text=id.trim().toLowerCase().replace(/^.*\//,'').replace(/^(?:global\.|us\.|eu\.|apac\.)?anthropic\./,'');
 return text.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/,'');
}
/** The table's entry for a model, or undefined when the table does not list it (the name rule then decides). */
export function tierEntry(model:{id:string}):ModelTierEntry|undefined{
 return byId.get(model.id.trim().toLowerCase())??byId.get(tierKey(model.id));
}
const position=new Map(modelTiers.map((entry,index)=>[entry.id,index]));

/** An older generation stays a candidate when its input+output price is at least this share below the newer one's. */
export const cheaperBy=0.2;
const priceSum=(entry:ModelTierEntry)=>entry.price?entry.price.input+entry.price.output:null;
/**
 * Whether the table's `newer` supersedes `older`: the same provider and family, a newer version, and `older` not meaningfully cheaper
 * (its input+output price `cheaperBy` or more below). A price the table does not state counts as the same price (newest only).
 */
export function supersedes(newer:ModelTierEntry,older:ModelTierEntry):boolean{
 if(newer.id===older.id||newer.provider!==older.provider||newer.family!==older.family||newer.tier===null)return false;
 if(compareVersions(versionOf(newer.id),versionOf(older.id))<=0)return false;
 const a=priceSum(newer),b=priceSum(older);
 return !(a!==null&&b!==null&&b<=a*(1-cheaperBy));
}
/**
 * `models` without the older generations of a family the same list also offers a newer one of (gpt-6.2-astra goes when
 * gpt-6.3-astra is there at the same price; claude-haiku-4-5 when claude-haiku-5-5 is, being dearer). Only models the table lists
 * are compared: a model it does not know is kept, and ranked by `rankTierModels` as before. Give it the models of one billing kind
 * (a subscription's own offer is not superseded by a model only an API key lists).
 */
export function latestGeneration<M extends {id:string}>(models:readonly M[]):M[]{
 const entries=models.map(model=>tierEntry(model));
 return models.filter((_model,index)=>{const own=entries[index];return !own||!entries.some(other=>!!other&&supersedes(other,own));});
}

/**
 * Models of one tier, in pick order: the table order for listed models (capability for the price, see the top); a model the
 * table does not know comes first when its version is newer than every listed one of the list (a release after the table),
 * else after them, in the catalog order.
 */
export function rankTierModels<M extends {id:string;name?:string|undefined}>(models:readonly M[]):M[]{
 const known=models.filter(model=>tierEntry(model)),unknown=models.filter(model=>!tierEntry(model));
 const newest=known.map(model=>modelVersion(model)).sort((a,b)=>compareVersions(b,a))[0];
 const isNew=(model:M)=>!newest||compareVersions(modelVersion(model),newest)>0;
 const at=(model:M)=>position.get(tierEntry(model)!.id)!;
 const listed=[...known].sort((a,b)=>at(a)-at(b));
 const fresh=unknown.filter(isNew).sort(compareModels),old=unknown.filter(model=>!isNew(model)).sort(compareModels);
 return [...fresh,...listed,...old];
}
