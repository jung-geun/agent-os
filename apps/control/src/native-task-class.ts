import type {NativeEffort,NativeTier} from '@agent-os/contracts/native-agent';
import {tierOrder} from './native-model-router.ts';
import {rungAt,rungEffort,rungIndex,stagesPerTier,type Rung} from './native-model-escalation.ts';

/*
 * Automatic start rung of a child agent from the TASK (2026-12-20, owner request: "태스크의 중요도와 난이도에 따라 자동으로
 * 서브에이전트들의 모델을 상세하게 선택하게 해"). spawn_agent without `model` and `tier` (or with `tier: "auto"`) asks this module:
 *
 *   difficulty  trivial < simple < moderate < hard < expert   how much thinking and work the task takes
 *   importance  low < normal < high < critical                what a wrong result costs: operations, what cannot be undone,
 *                                                             security, releases
 *
 * Two steps:
 *   1. rules (`classifyByRules`): keywords in the task text (Korean and English), its length, the role (coding / task), the
 *      scope (several paths, "all", "whole"), the number of attachments and the defined agent's name give both scales and whether
 *      the rules are sure of them;
 *   2. only when they are not sure (no signal at all in a task of middle length, or signals that contradict each other),
 *      `classifyTask` asks the cheapest model once for a JSON answer (5 s at most). A reply that is not valid, an error or a
 *      time-out leaves the rules' answer; the model can raise the importance the rules found, never lower it.
 *
 * `startRung` reads the table `startTable` (difficulty × importance → tier and stage; docs/model-tiers.md): the ladder then goes on as
 * before (effort first, then the next tier on failure). A rung learned for the kind of task (native-model-escalation.ts) is merged by
 * taking the higher one.
 */

export const difficulties=['trivial','simple','moderate','hard','expert'] as const;
export const importances=['low','normal','high','critical'] as const;
export type Difficulty=typeof difficulties[number];
export type Importance=typeof importances[number];

export interface TaskInput {
 task:string;role:'coding'|'task';
 /** A defined sub-agent's name (spawn_agent `agent`). */
 agent?:string|undefined;
 cwd?:string|undefined;
 /** Attachments (files, pictures) the task brings; the call has none today, so 0. */
 attachments?:number|undefined;
}
export interface TaskClass {
 difficulty:Difficulty;importance:Importance;
 /** Where the answer comes from: the rules alone, or the cheapest model's judgement merged into them. */
 source:'rules'|'model';
 /** The signals the rules saw ("길이 짧음", "릴리스", "여러 경로"), for the reply and the tests. */
 signals:string[];
}
export interface RuleClass extends TaskClass {
 /** The rules need no model: they saw decisive signals and none that contradict. */
 sure:boolean;
}

/** Difficulty × importance → the start rung (tier and stage 0 start / 1 high / 2 the model's highest effort). */
export const startTable:Record<Difficulty,Record<Importance,{tier:NativeTier;stage:number}>>={
 // Owner, 2026-12-21: "대부분의 태스크는 사소하고 낮은 등급으로 처리할 수 있고, 개발도 보통(moderate)의 normal로 충분해. 거기서 힘들면
 // hard의 normal이나 moderate의 high로 올라가게." So everything starts on light or standard: hard work first asks standard for more
 // effort, heavy only when it is hard and important, and frontier is never an automatic start rung.
 trivial:{low:{tier:'light',stage:0},normal:{tier:'light',stage:0},high:{tier:'light',stage:0},critical:{tier:'light',stage:1}},
 simple:{low:{tier:'light',stage:0},normal:{tier:'light',stage:0},high:{tier:'light',stage:1},critical:{tier:'standard',stage:0}},
 moderate:{low:{tier:'standard',stage:0},normal:{tier:'standard',stage:0},high:{tier:'standard',stage:1},critical:{tier:'standard',stage:2}},
 hard:{low:{tier:'standard',stage:0},normal:{tier:'standard',stage:1},high:{tier:'standard',stage:2},critical:{tier:'heavy',stage:0}},
 expert:{low:{tier:'standard',stage:1},normal:{tier:'standard',stage:2},high:{tier:'heavy',stage:2},critical:{tier:'heavy',stage:2}},
};
export const startRung=(cls:Pick<TaskClass,'difficulty'|'importance'>):Rung=>{
 const rung=startTable[cls.difficulty][cls.importance];
 return rung.tier==='frontier'?{tier:'heavy',stage:2}:{...rung};
};

// ---- the rules ----
const has=(pattern:RegExp,text:string)=>pattern.test(text);
const trivialWords=/(?:오타|typo|한 줄|한줄|목록(?:만)?|나열|존재(?:하는지)?|확인만|있는지|읽기만|읽어서 알려|이름만 바꿔|rename (?:the )?(?:file|variable)|list (?:the )?files|check (?:whether|if)|print |status of|버전만|몇 개인지|how many)/i;
const hardWords=/(?:리팩터|리팩토링|refactor|마이그레이션|migrat|아키텍처|architecture|재설계|redesign|동시성|concurren|race condition|경합|데드락|deadlock|성능 최적화|performance (?:tuning|optim)|프로토콜|protocol|암호|crypto|트랜잭션|transaction|통합 테스트 작성|end[- ]to[- ]end|e2e|새 기능|설계|여러 모듈|모듈 전체|call ?graph|호환성|backward compat|디버그|디버깅|원인(?:을)? (?:찾|분석)|root cause|왜 .*(?:실패|느려|깨)|flaky)/i;
const expertWords=/(?:보안 감사|security audit|취약점|vulnerab|zero[- ]downtime|무중단|처음부터|from scratch|전면 (?:재작성|개편)|rewrite|컴파일러|compiler|분산 (?:합의|락)|consensus|형식 증명|formal(?:ly)? verif|암호화 프로토콜|데이터 (?:손실|유실) 없이|without data loss|스키마 마이그레이션|schema migration|대규모|large[- ]scale)/i;
const criticalWords=/(?:릴리스|릴리즈|release|배포|deploy|프로덕션|production|운영(?:\s|중|환경|서버|DB|데이터)|롤백|rollback|force[- ]push|rm -rf|drop (?:table|database)|데이터 삭제|삭제해|되돌리기 어려|돌이킬 수 없|irreversible|결제|billing|보안|security|credential|토큰 (?:교체|폐기)|서비스 재시작|restart (?:the )?service|npm publish)/i;
const highWords=/(?:비밀번호|api[- ]?key|자격 ?증명|인증|auth(?:entication|orization)?|권한|permission|사용자 데이터|user data|개인정보|privacy|공개|public|중요|긴급|urgent|critical|반드시|must not|깨지(?:면|지)|regression|회귀|무중단|호환|마이그레이션|migrat|\bDB\b|database|스키마|schema|CHANGELOG|버전 올|version bump)/i;
const lowWords=/(?:초안|draft|임시|실험|experiment|brainstorm|아이디어|메모|조사만|just (?:look|explor)|탐색|살펴(?:봐|보)|요약|summar|read[- ]only|읽기 전용|정리해|비교(?:해|표)|참고용|FYI)/i;
const sweepWords=/(?:모든 파일|전체 (?:코드|파일|모듈|프로젝트)|여러 (?:파일|모듈|패키지)|across (?:the )?(?:code ?base|repo|all)|all (?:files|modules|packages|tests)|whole (?:repo|code ?base|project)|every (?:file|module)|코드베이스 전체)/i;
const pathMention=/(?:[\w.-]+\/)+[\w.-]+\.\w{1,6}|[\w-]+\.(?:ts|tsx|js|py|rs|go|java|md|json|sql|css)\b/g;

const clampIndex=(value:number,size:number)=>Math.max(0,Math.min(size-1,value));

/** Both scales from the task by rules, and whether they are sure (`classifyTask` asks a model only when they are not). */
export function classifyByRules(input:TaskInput):RuleClass{
 const text=input.task.trim(),length=text.length,signals:string[]=[];
 // A coding task starts at moderate (2); a single hint no longer lifts it: it takes two together (below) to reach hard, and a decisive
 // word plus a long task to reach expert.
 let score=input.role==='coding'?2:1;
 if(input.role==='coding')signals.push('코딩');
 if(length<100){score-=1;signals.push('짧음');}
 else if(length>2500){score+=2;signals.push('매우 김');}
 else if(length>800){score+=1;signals.push('김');}
 // "목록"·"list" in a task that builds something ("모델 목록을 읽어 주세요") is not a trivial lookup.
 const builds=/(?:추가|구현|만들|작성|개발|연결해|적용|바꿔|고쳐|수정|통합|implement|add |build|create|write |fix |integrate)/i.test(text);
 const trivial=has(trivialWords,text)&&!(input.role==='coding'&&builds&&length>=60),hard=has(hardWords,text),expert=has(expertWords,text),sweep=has(sweepWords,text);
 const paths=new Set(text.match(pathMention)??[]).size;
 if(trivial&&length<400){score-=1;signals.push('단순 요청');}
 const widespread=(sweep||paths>=3)&&input.role==='coding',manyFiles=(input.attachments??0)>=3;
 // Hints: a hard word, a wide scope, many attachments. One alone changes nothing; two or more lift the task by one.
 const hints=[hard,widespread,manyFiles,expert].filter(Boolean).length;
 if(hard)signals.push('난이도 키워드');
 if(expert)signals.push('고난도 키워드');
 if(widespread)signals.push(sweep?'넓은 범위':'여러 경로');
 if(manyFiles)signals.push('첨부 많음');
 if(hints>=2){score+=1;signals.push('신호 겹침');}
 // A decisive word (security audit, zero-downtime, from scratch, compiler …) is a hard task by itself; the rest of the hints need company.
 if(expert)score=Math.max(score,3);
 const agent=(input.agent??'').toLowerCase();
 if(/review|audit|security|리뷰|감사|보안/.test(agent)){score=Math.max(score,2);signals.push('정의 '+agent);}
 // Expert needs a decisive word and a long task (or a very long one): other signals alone stop at moderate/hard.
 if(score>=4&&!(expert&&length>800)&&length<=2500)score=3;
 if(score>=3&&hints<2&&!expert&&length<=800)score=2;
 // A coding task that is not plainly trivial (a typo, a lookup) is at least moderate: a short prompt for a real change ("add Ollama")
 // still touches several files, and a start on Haiku there only costs a failed attempt.
 if(input.role==='coding'&&!(trivial&&length<400))score=Math.max(score,2);
 const difficulty=difficulties[clampIndex(score,difficulties.length)]!;

 let importance:Importance='normal';
 const critical=has(criticalWords,text),high=has(highWords,text),low=has(lowWords,text);
 if(critical){importance='critical';signals.push('운영·릴리스·보안·되돌리기 어려움');}
 else if(high){importance='high';signals.push('중요 키워드');}
 else if(low&&!(input.role==='coding'&&(hard||expert))){importance='low';signals.push('가벼운 조사·초안');}
 if(/security|보안/.test(agent)&&importance!=='critical'){importance='high';}

 // Sure: a decisive signal and none against it. Unsure: nothing to go by in a task of middle length, or opposite signals.
 const keyword=trivial||hard||expert||critical||high||low||sweep||paths>=3;
 const conflict=trivial&&(hard||expert)||low&&(critical||high)||low&&(hard||expert)&&input.role==='coding';
 const extreme=length<60||length>2500;
 const sure=!conflict&&(keyword||extreme);
 return {difficulty,importance,source:'rules',signals,sure};
}

// ---- the model's judgement ----
export const classifySystem=[
 'You grade a task for an AI agent team to choose how strong a model it needs. Reply with ONE line of JSON only:',
 '{"difficulty":"trivial|simple|moderate|hard|expert","importance":"low|normal|high|critical"}',
 'difficulty: trivial = one lookup or one-line change; simple = a small well-defined change; moderate = a normal feature or bug in a few files;',
 'hard = multi-file design, refactor, concurrency or a bug with an unknown cause; expert = security, protocols, data migrations, rewrites.',
 'importance: critical = production, releases, security or anything hard to undo; high = user-facing or data-affecting; normal = ordinary work; low = exploration, drafts, summaries.',
].join('\n');
export const classifyLimits={what:'작업 난이도·중요도 판정',timeoutMs:5000,output:120,thinkingOutput:600};

/** The JSON a model replied with, or null when it is not one of the two scales. */
export function parseClass(text:string):{difficulty:Difficulty;importance:Importance}|null{
 const body=/\{[^{}]*\}/.exec(text)?.[0];
 if(!body)return null;
 try{
  const value=JSON.parse(body) as Record<string,unknown>;
  const difficulty=difficulties.find(item=>item===value.difficulty),importance=importances.find(item=>item===value.importance);
  return difficulty&&importance?{difficulty,importance}:null;
 }catch{return null;}
}
export type SideAsk=(system:string,content:string)=>Promise<string>;
/**
 * Rules first; the cheapest model once when they are not sure. `ask` is the side-request path (NativeTitles.sideText); without it or
 * on any failure the rules' answer stands. The model's importance never goes below the rules'.
 */
export async function classifyTask(input:TaskInput,ask?:SideAsk):Promise<TaskClass&{asked:boolean}>{
 const rules=classifyByRules(input),{sure:_sure,...base}=rules;
 if(rules.sure||!ask)return {...base,asked:false};
 const reply=await ask(classifySystem,'role: '+input.role+(input.agent?'\nagent: '+input.agent:'')+'\n\ntask:\n'+input.task.slice(0,3000)).catch(()=>'');
 const judged=parseClass(reply);
 if(!judged)return {...base,asked:true};
 const importance=importances[Math.max(importances.indexOf(judged.importance),importances.indexOf(rules.importance))]!;
 return {difficulty:judged.difficulty,importance,source:'model',signals:[...rules.signals,'판정 모델'],asked:true};
}

// ---- the reply ----
/** "난이도 moderate · 중요도 high" */
export const classLine=(cls:Pick<TaskClass,'difficulty'|'importance'>)=>'난이도 '+cls.difficulty+' · 중요도 '+cls.importance;
/** "자동: 난이도 moderate · 중요도 high → sonnet·high" (the model word and effort the child starts on). */
export const autoLine=(cls:Pick<TaskClass,'difficulty'|'importance'>,started:string,extra?:string)=>'자동: '+classLine(cls)+' → '+started+(extra?' ('+extra+')':'');
/** The effort a rung starts at on a model that supports `allowed` (the ladder's, native-model-escalation `rungEffort`). */
export const startEffort=(rung:Rung,allowed:readonly NativeEffort[])=>rungEffort(rung,allowed);

/** The tier distance between what was asked and what the task seems to need (positive: asked is higher). */
export const tierGap=(asked:NativeTier,needed:NativeTier)=>tierOrder.indexOf(asked)-tierOrder.indexOf(needed);
/**
 * The advice for an explicit model or tier two or more steps above what the task seems to need ("이 작업은 simple/normal로 판정됨 —
 * haiku부터 시작을 권장(지정 유지)"); '' when it fits. `recommend` is the short model word of the recommended start ("haiku").
 */
export function adviceFor(cls:Pick<TaskClass,'difficulty'|'importance'>,asked:NativeTier,recommend:string,kept:boolean):string{
 const needed=startRung(cls).tier;
 if(tierGap(asked,needed)<2)return '';
 return '이 작업은 '+cls.difficulty+'/'+cls.importance+'로 판정됨 — '+recommend+'부터 시작을 권장'+(kept?'(지정 유지)':'(판정 사용)');
}
export {rungAt,rungIndex,stagesPerTier};
