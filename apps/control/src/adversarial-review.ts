/**
 * Adversarial cross-review helpers (pure): which model family wrote the change and which models should review it.
 * The skill (adversarial-review-skill/SKILL.md) states the same rules for the agent; this file is the tested reference.
 */
export type ModelFamily='anthropic'|'openai'|'google'|'other';
export interface ReviewCandidate {
 /** Model id as spawn_agent's `model` takes it. */
 id:string;
 /** Provider id of the connection (anthropic, openai-codex, openai, google, google-gemini-cli, ...). */
 providerId?:string|undefined;
 /** Connection (account) id, to tell two accounts of one provider apart. */
 connectionId?:string|undefined;
 /** Remaining subscription quota 0..1 when known; <=0 means used up. */
 quotaLeft?:number|undefined;
 /** False for a disconnected or failing connection. */
 available?:boolean|undefined;
}
export interface ReviewerPick {model:string;providerId?:string|undefined;connectionId?:string|undefined;family:ModelFamily}
export interface ReviewPlan {
 author:{model:string;family:ModelFamily};
 reviewers:ReviewerPick[];
 /** True when no reviewer of another family exists: the reviewers are of the author's family. */
 crossFamily:boolean;
 /** Reviewers of another family found (0..2). */
 crossCount:number;
 note:string;
}

const providerFamily:Record<string,ModelFamily>={
 anthropic:'anthropic','claude-code':'anthropic','claude-cli':'anthropic',
 openai:'openai','openai-codex':'openai','codex':'openai','azure-openai':'openai','github-copilot':'other',
 google:'google','google-gemini-cli':'google','google-antigravity':'google','gemini':'google','google-vertex':'google',
};

/** Family of a model id (`claude-opus-5-5`, `openai/gpt-5.2`, `gemini-2.5-pro`, `codex-mini`, `o3`) or, failing that, of a provider id. */
export function modelFamily(value:string|null|undefined):ModelFamily{
 const text=(value??'').trim().toLowerCase();
 if(!text)return 'other';
 const direct=providerFamily[text];
 if(direct)return direct;
 const slash=text.lastIndexOf('/');
 const prefix=slash>0?text.slice(0,slash):'';
 const name=slash>=0?text.slice(slash+1):text;
 if(/^(claude|haiku|sonnet|opus)(?![a-z])/.test(name)||/(^|[-_.])claude([-_.]|$)/.test(name))return 'anthropic';
 if(/^gemini|^gemma|(^|[-_.])gemini([-_.]|$)/.test(name))return 'google';
 if(/^(gpt|chatgpt|codex)(?![a-z])/.test(name)||/^o\d(?![a-z0-9.])/.test(name)||/^o\d+-(mini|pro|preview|high|low|medium)/.test(name)||/(^|[-_.])(gpt|codex)([-_.]|$)/.test(name))return 'openai';
 // A routed id such as "openrouter/anthropic/claude-x" is covered above; "anthropic/foo" names the family by its prefix.
 for(const part of prefix.split('/').reverse()){const family=providerFamily[part];if(family)return family;}
 return 'other';
}

const usable=(candidate:ReviewCandidate)=>candidate.available!==false;
const drained=(candidate:ReviewCandidate)=>candidate.quotaLeft!==undefined&&candidate.quotaLeft<=0;
const familyOfCandidate=(candidate:ReviewCandidate):ModelFamily=>{
 const byModel=modelFamily(candidate.id);
 return byModel!=='other'?byModel:modelFamily(candidate.providerId);
};
const pick=(candidate:ReviewCandidate):ReviewerPick=>({model:candidate.id,providerId:candidate.providerId,connectionId:candidate.connectionId,family:familyOfCandidate(candidate)});
/** More quota first, unknown quota in the middle, so a well-stocked account is used before a nearly empty one. */
const quotaRank=(candidate:ReviewCandidate)=>candidate.quotaLeft??0.5;

/**
 * Up to two reviewers for a change written by `authorModel`: models of other families first, one per family (so two
 * different families review), drained quota last. Subscription accounts and API keys are both candidates. When fewer
 * than two other families exist, the rest is filled with another model of the author's family and `crossFamily`
 * tells whether any real cross review is possible (`crossCount` 0 = not possible).
 */
export function pickReviewers(authorModel:string,available:readonly ReviewCandidate[],count=2):ReviewPlan{
 const authorFamily=modelFamily(authorModel);
 const pool=available.filter(usable);
 const byRank=(a:ReviewCandidate,b:ReviewCandidate)=>Number(drained(a))-Number(drained(b))||quotaRank(b)-quotaRank(a)||a.id.localeCompare(b.id);
 const others=pool.filter(c=>{const family=familyOfCandidate(c);return family!==authorFamily&&family!=='other';}).sort(byRank);
 const picks:ReviewCandidate[]=[];
 const seen=new Set<ModelFamily>();
 // Pass 1: the best candidate of each other family (a drained one only when its family has nothing else, after the fresh families).
 const perFamily=new Map<ModelFamily,ReviewCandidate>();
 for(const c of others){const f=familyOfCandidate(c);if(!perFamily.has(f))perFamily.set(f,c);}
 for(const c of [...perFamily.values()].sort(byRank)){if(picks.length<count){picks.push(c);seen.add(familyOfCandidate(c));}}
 // Pass 2: a second model of an already used other family, when there is room.
 for(const c of others){if(picks.length>=count)break;if(!picks.includes(c)&&!drained(c))picks.push(c);}
 const crossCount=picks.length;
 // Pass 3: same family, another model than the author's (drained last); "other" families only as a last resort.
 if(picks.length<count){
  const same=pool.filter(c=>!picks.includes(c)&&c.id!==authorModel).sort((a,b)=>Number(familyOfCandidate(a)!==authorFamily)-Number(familyOfCandidate(b)!==authorFamily)||byRank(a,b));
  for(const c of same){if(picks.length>=count)break;picks.push(c);}
 }
 const reviewers=picks.map(pick);
 const note=crossCount>=count?'교차 리뷰: 서로 다른 계열 '+crossCount+'개'
  :crossCount>0?'부분 교차 리뷰: 다른 계열 '+crossCount+'개, 나머지는 같은 계열'
  :'교차 리뷰 불가: 연결된 다른 계열 모델 없음'+(reviewers.length?' (같은 계열 다른 모델로 대체)':' (리뷰어 후보 없음)');
 return {author:{model:authorModel,family:authorFamily},reviewers,crossFamily:crossCount>0,crossCount,note};
}
