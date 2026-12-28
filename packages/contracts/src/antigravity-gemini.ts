import {z} from 'zod';

/*
 * "Gemini (Antigravity CLI)": a model connection whose provider call is one headless run of the owner's own Antigravity CLI (`agy`).
 * Control: apps/control/src/antigravity-gemini.ts (probe, models, run, error translation) and antigravity-model-connections.ts
 * (the connection inside ModelConnectionService and its routes). Web: apps/web/src/antigravity-gemini-connect.tsx.
 * Terminal: the connection shows in `agentos connect` and `agentos connect --check` like any other. Owner doc: docs/antigravity.md.
 *
 * Mode: CLI 위임 (delegation). `agy` (checked on 1.6.1, `agy --help`) runs only as an agent with its own tools: it has no flag that
 * turns its tools off or takes tool definitions and returns tool calls, so AgentOS's model loop does not drive it. Main replies
 * can use a restricted set of native tools through a reply-local MCP server. The direct OAuth route is deliberately not built:
 * it would need AgentOS to hold the CLI's sign-in token, which the security rule forbids and the vendor's terms rule out
 * (apps/web/src/provider-account-kinds.ts `blockedSubscriptions.google`).
 *
 * AgentOS never signs in for the CLI and never reads or stores its token or credential files. The only login check is the CLI's own
 * `agy login --status` (exit 0 signed in, 1 otherwise); while it is not signed in no other `agy` command is run, because `agy models`
 * and `agy usage` would start a browser sign-in and wait for it.
 */

export const neonModelId='gemini-pro-orchestrator-neon';
/**
 * Google's orchestrator models (Neon, and the older one). They only answer in text through the CLI, so nothing automatic picks them: no tier,
 * no slot, no family word such as "neon" (that is gemini-4-neon). Their own name still does (neon-plans.ts, an explicit choice).
 */
export const isOrchestratorModel=(id:string)=>/(^|[-_ ./])orchestrator($|[-_ ])/i.test(id);

export const antigravityGemini={
 /** Provider id, sign-in method id and API name of the connection and its models. */
 providerId:'antigravity-cli',methodId:'cli-login',api:'antigravity-cli',
 label:'Gemini (Antigravity CLI)',
 /** The model that runs without `--model`: whatever the CLI itself is set to. Its id starts with "gemini" so the tier rules treat it as Gemini. */
 defaultModelId:'gemini-antigravity-default',defaultModelName:'Gemini (Antigravity CLI 기본 모델)',
 loginCommand:'agy login',loginHint:'터미널에서 agy login 을 실행해 Google 계정으로 로그인하세요. AgentOS는 대신 로그인하지 않고 CLI의 로그인 정보를 읽지 않습니다.',
 installCommand:'curl -fsSL https://antigravity.google/cli/install.sh | bash',
 /** One reply: at most this long, this much output and this much prompt. */
 runTimeoutMs:10*60_000,maxOutputBytes:4*1024*1024,maxPromptChars:180_000,maxSystemChars:24_000,
 probeTimeoutMs:20_000,
} as const;

/** Only these suffixes on Gemini chat model IDs encode an advertised CLI effort. */
export const AntigravityEffort=z.enum(['low','medium','high','xhigh']);
export type AntigravityEffort=z.infer<typeof AntigravityEffort>;
export const AntigravityEffortAliases=z.partialRecord(AntigravityEffort,z.string().min(1));
export type AntigravityEffortAliases=z.infer<typeof AntigravityEffortAliases>;
export function antigravityEffortVariant(id:string):{id:string;effort:AntigravityEffort}|null{
 const match=/^(gemini-.+)-(low|medium|high|xhigh)$/.exec(id);
 if(!match||/(?:^|[-_])(?:tts|live|image|images|embedding|audio|transcribe|realtime|banana|omni|decision|robotics|cyber|deep-research|computer-use)(?:$|[-_])/i.test(match[1]!))return null;
 return {id:match[1]!,effort:AntigravityEffort.parse(match[2])};
}

/** `ok`: `agy login --status` exited 0. `required`: it exited 1. `unknown`: it could not be asked (timeout, another exit code). */
export const AntigravityLogin=z.enum(['ok','required','unknown','not-installed']);
export type AntigravityLogin=z.infer<typeof AntigravityLogin>;
export const antigravityLoginLabels:Record<AntigravityLogin,string>={ok:'로그인됨',required:'로그인 필요',unknown:'확인 불가','not-installed':'설치 안 됨'};

export const AntigravityProbe=z.object({
 installed:z.boolean(),binaryPath:z.string().nullable(),version:z.string().nullable(),
 login:AntigravityLogin,detail:z.string().nullable(),checkedAt:z.string(),
});
export type AntigravityProbe=z.infer<typeof AntigravityProbe>;

export const AntigravityModelSource=z.enum(['cli','catalog','default']);
/** What the CLI said about the plan's quota, as short lines; `available:false` reads "조회 불가" with the reason. */
export const AntigravityUsage=z.object({available:z.boolean(),lines:z.array(z.string()).max(12),reason:z.string().optional(),checkedAt:z.string()});
export type AntigravityUsage=z.infer<typeof AntigravityUsage>;

/** One percentage of `agy usage`: percent left, and when the window resets (epoch ms) if the CLI said so. */
export interface AntigravityMeter {name:string;/** Percent left, 0–100. */left:number;resetsAt?:number}
/** "Gemini › Pro (5h): 71% 남음 · 초기화 2026-…Z" (readAgyUsage in apps/control/src/antigravity-gemini.ts) as a meter; null for any other line. */
export function antigravityMeter(line:string):AntigravityMeter|null{
 const match=/^(.{1,120}): (\d{1,3}(?:\.\d+)?)% 남음(?: · 초기화 (\d{4}-\d{2}-\d{2}T[\d:.]+Z))?$/.exec(line);
 if(!match||Number(match[2])>100)return null;
 const resetsAt=match[3]?Date.parse(match[3]):NaN;
 return {name:match[1]!,left:Number(match[2]),...Number.isFinite(resetsAt)?{resetsAt}:{}};
}
const quotaSpans:readonly {test:RegExp;label:string;seconds:number}[]=[
 {test:/week|seven|\b7 ?-?d/i,label:'7d',seconds:604_800},{test:/five|\b5 ?-?h/i,label:'5h',seconds:18_000},
 {test:/month|thirty|\b30 ?-?d/i,label:'30d',seconds:2_592_000},{test:/daily|\b(1 ?-?d|24 ?-?h)/i,label:'1d',seconds:86_400},
];
const quotaNoise=/\b(gemini|claude|gpt|and|models?|limits?|quota|remaining|left|standard|weekly|week|monthly|month|daily|days?|hour(?:ly)?|hours|five|seven|thirty|\d+ ?-?[hd])\b|한도|[›()+/·-]/gi;
const quotaVendors=[['Claude',/claude/i],['GPT',/gpt/i]] as const;
/** What a quota name of the CLI is about: its vendor group, its span, and the words neither of them explains. */
function readQuotaName(name:string){
 // The CLI's own window field (in the last parentheses) says more than the words of the bucket's name.
 const field=/\(([^()]*)\)$/.exec(name)?.[1]??'',span=quotaSpans.find(item=>item.test.test(field))??quotaSpans.find(item=>item.test.test(name));
 return {gemini:/gemini/i.test(name),vendors:quotaVendors.filter(([,test])=>test.test(name)).map(([label])=>label).join('·'),span,rest:name.replace(quotaNoise,' ').replace(/\s+/g,' ').trim().slice(0,18).trim()};
}
/** The key of a window of a quota group this connection's runs never use (ownWindows in stored-quota.ts leaves those out). */
export const antigravityOtherKey='agy-other-';
/**
 * The windows of a stored reading in the shape `/usages` uses (NativeUsageWindow), named as the other accounts name theirs: "Gemini Models ›
 * Weekly Limit Remaining (weekly)" is "7d", a quota of one Gemini model "5h Pro". AgentOS runs only Gemini through the CLI, so any
 * other group ("Claude·GPT 7d") keeps its name, carries `antigravityOtherKey` and comes last. Lines without a percentage are left out.
 */
export function antigravityWindows(usage:AntigravityUsage|undefined):{key:string;label:string;usedPercent:number;resetsAt:number|null;windowSeconds:number|null}[]{
 const rows=(usage?.available?usage.lines:[]).flatMap((line,index)=>{const meter=antigravityMeter(line);return meter?[{index,meter,...readQuotaName(meter.name)}]:[];});
 const named=rows.some(row=>row.gemini),used=new Map<string,number>();
 return rows.map(({index,meter,gemini,vendors,span,rest})=>{
  const other=named?!gemini:vendors!=='';
  const label=((other?[vendors,rest,span?.label]:[span?.label,rest]).filter(Boolean).join(' ')||'한도').slice(0,36),same=(used.get(label)??0)+1;used.set(label,same);
  return {key:(other?antigravityOtherKey:'agy-')+(index+1),label:same>1?label+' #'+same:label,usedPercent:Math.round((100-meter.left)*10)/10,resetsAt:meter.resetsAt===undefined?null:Math.round(meter.resetsAt/1000),windowSeconds:span?.seconds??null};
 }).sort((a,b)=>Number(a.key.startsWith(antigravityOtherKey))-Number(b.key.startsWith(antigravityOtherKey))||(a.windowSeconds??Infinity)-(b.windowSeconds??Infinity)||0).slice(0,12);
}

/** A single shared subscription bucket, displayed under both vendors but never used by AgentOS. */
export const antigravitySharedQuotaLabel='Antigravity 공유 한도';
export const antigravitySharedQuotaFamilies=[{key:'anthropic',name:'Claude'},{key:'openai',name:'OpenAI'}] as const;
export function antigravitySharedWindows(usage:AntigravityUsage|undefined){
 return antigravityWindows(usage).filter(window=>window.key.startsWith(antigravityOtherKey)&&window.label.startsWith('Claude·GPT '))
  .map(window=>({...window,label:window.label.slice('Claude·GPT '.length)}));
}

/** How old the stored reading may get before Control reads it again by itself: the cadence of the other subscriptions. */
export const antigravityUsageMaxAgeMs=10*60_000;
/** Whether the reading should be made again: none yet, too old (or from a clock far ahead), or a displayed window was reset since. */
export function antigravityUsageDue(usage:AntigravityUsage|undefined,now:number):boolean{
 const at=usage?Date.parse(usage.checkedAt):NaN;
 if(!Number.isFinite(at)||now-at>antigravityUsageMaxAgeMs||at-now>5*60_000)return true;
 return antigravityWindows(usage).some(window=>window.resetsAt!==null&&window.resetsAt*1000>at&&window.resetsAt*1000<=now);
}

export const AntigravityConnection=z.object({
 id:z.uuid(),label:z.string(),createdAt:z.string(),
 models:z.array(z.object({id:z.string(),name:z.string()})),
 /** `cli`: from `agy models`. `default`: only the CLI's own default. `catalog`: historical snapshots, no longer produced. */
 modelSource:AntigravityModelSource,
 usage:AntigravityUsage.optional(),
});
export type AntigravityConnection=z.infer<typeof AntigravityConnection>;

/** `GET /api/model-cli/antigravity` and the answer of `POST /api/model-cli/antigravity/connect`. */
export const AntigravityStatus=z.object({
 probe:AntigravityProbe,
 connection:AntigravityConnection.nullable(),
 mode:z.literal('cli-delegation'),
 /** Whether 연결 만들기 can work now, and the sentence shown when it cannot. */
 canConnect:z.boolean(),blocked:z.string().nullable(),
 login:z.object({command:z.string(),hint:z.string()}),install:z.object({command:z.string()}),
});
export type AntigravityStatus=z.infer<typeof AntigravityStatus>;
export const AntigravityConnectResult=z.object({created:z.boolean(),status:AntigravityStatus});
export type AntigravityConnectResult=z.infer<typeof AntigravityConnectResult>;

/** What a connection in CLI 위임 mode does and does not do: the table of the connect panel, the CLI and docs/antigravity.md. */
export const antigravityCapabilities:readonly {item:string;support:'yes'|'partial'|'no';note:string}[]=[
 {item:'텍스트 답변',support:'yes',note:'시스템 지시와 대화 내용을 하나의 프롬프트로 넘기고 CLI의 답을 받습니다.'},
 {item:'스트리밍',support:'partial',note:'CLI가 내보내는 글 조각을 받는 대로 표시합니다. CLI가 한 번에 내면 끝난 뒤 한 번에 나옵니다.'},
 {item:'모델 선택',support:'yes',note:'CLI가 알려 준 Gemini 모델(agy models) 또는 CLI 기본 모델.'},
 {item:'AgentOS 도구 호출',support:'partial',note:'메인 답변에서는 MCP로 하위 에이전트 등 제공된 도구만 호출할 수 있습니다. AgentOS의 권한 모드와 확인 카드를 따릅니다.'},
 {item:'CLI 자체 도구',support:'partial',note:'빈 임시 폴더에서 권한 확인을 건너뛰지 않고 실행하므로, 승인이 필요한 CLI 도구(파일 수정·명령 실행)는 쓰이지 않습니다.'},
 {item:'이미지 입력',support:'no',note:'텍스트만 넘깁니다. 이미지는 개수만 적고 뺍니다.'},
 {item:'effort(추론 강도)',support:'partial',note:'CLI가 모델 목록에 표시한 강도만 선택할 수 있습니다.'},
 {item:'온도·최대 토큰',support:'no',note:'CLI의 기본값을 씁니다.'},
 {item:'남은 한도 조회',support:'partial',note:'AgentOS를 쓰는 동안 agy usage 로 약 10분마다 읽어, 알려 주는 만큼 표시합니다. 읽지 못하면 "조회 불가".'},
 {item:'자동 선택',support:'no',note:'Gemini는 기본으로 자동 선택에서 빠져 있습니다. 직접 고르거나 설정 › 모델 등급에서 Gemini 칸을 켜야 쓰입니다.'},
];
