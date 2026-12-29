import {z} from 'zod';

/*
 * The owner's two controls over subscription quota (docs/quota-control.md), as Control, the web console, the CLI and the TUI see them:
 *  - 먼저 쓰기: one chosen sign-in per provider takes new work first, however near or far its reset is.
 *  - 5시간 창 미리 열기: per account, off by default: one tiny request right after the 5-hour window reset starts the next window.
 * Everything is read loosely (an answer of a newer or older generation must never fail a screen); what the owner sends is strict.
 */

/** How long 먼저 쓰기 lasts: until the account's 5-hour or weekly window resets, until a time, or until it is turned off. */
export const firstDurations=['fiveHour','sevenDay','until','manual'] as const;
export const FirstDuration=z.enum(firstDurations);
export type FirstDuration=z.infer<typeof FirstDuration>;
export const firstDurationLabels:Record<FirstDuration,string>={fiveHour:'이번 5시간 창까지',sevenDay:'이번 주간 한도까지',until:'날짜·시각까지',manual:'끌 때까지'};
export const FirstChange=z.object({connectionId:z.uuid(),duration:FirstDuration,until:z.iso.datetime({offset:true}).optional()}).strict()
 .refine(value=>(value.duration==='until')===(value.until!==undefined),{message:'날짜·시각을 고를 때만 until을 함께 보냅니다.',path:['until']});
export type FirstChange=z.infer<typeof FirstChange>;
/** What the terminal and the settings row take for the duration: 5h, 7d, on, or a date and time. Null when it is none of them. */
export function firstDurationOf(input:string):Pick<FirstChange,'duration'|'until'>|null{
 const text=input.trim(),word=text.toLowerCase();
 if(['5h','fivehour','5시간'].includes(word))return {duration:'fiveHour'};
 if(['7d','week','weekly','sevenday','주간'].includes(word))return {duration:'sevenDay'};
 if(['on','manual','켜기'].includes(word))return {duration:'manual'};
 const at=/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)?Date.parse(text.replace(' ','T')):NaN;
 return Number.isFinite(at)?{duration:'until',until:new Date(at).toISOString()}:null;
}

const text=(max:number)=>z.string().max(max);
const iso=text(40).nullable().catch(null);
/** `active`: it takes new work now. `waiting`: it cannot serve now (`reason`), so other sign-ins stand in until it can again. */
export const FirstView=z.looseObject({family:text(100),connectionId:text(100),label:text(200),duration:FirstDuration.catch('manual'),until:iso,setAt:iso,
 state:z.enum(['active','waiting']).catch('waiting'),reason:text(300).nullable().catch(null),recoverAt:iso,
 /** While waiting: the account that takes most new runs instead. */
 standIn:z.looseObject({connectionId:text(100),label:text(200)}).nullable().catch(null)});
export type FirstView=z.infer<typeof FirstView>;

/**
 * Whether a 5-hour window can be opened early on an account:
 *  documented   the provider's own help says the window starts at the first message.
 *  observed     only users report it; AgentOS checks each time and stops when it is not confirmed.
 *  unsupported  the switch is not offered (`note` says why).
 */
export const OpenSupport=z.enum(['documented','observed','unsupported']);
export type OpenSupport=z.infer<typeof OpenSupport>;
export const openSupportLabels:Record<OpenSupport,string>={documented:'공식 문서로 확인됨',observed:'공식 문서에 없음 · 사용자 보고만 있음',unsupported:'지원하지 않음'};

/** What one attempt (or decision not to send) ended as. */
export const openOutcomes=['opened','already','unconfirmed','retrying','failed','weekly','paused'] as const;
export type OpenOutcome=typeof openOutcomes[number];
export const openOutcomeLabels:Record<string,string>={opened:'열림',already:'이미 열려 있음 (보내지 않음)',unconfirmed:'보냈지만 창 시작을 확인하지 못함',retrying:'실패 · 다시 시도 예정',failed:'실패 (이번 창은 건너뜀)',weekly:'주간 한도 소진 (보내지 않음)',paused:'멈춤'};
export const OpenRecord=z.looseObject({at:text(40),connectionId:text(100),label:text(200),outcome:text(40),model:text(256).nullable().catch(null),
 input:z.number().catch(0),output:z.number().catch(0),resetsAt:iso,detail:text(400).nullable().catch(null)});
export type OpenRecord=z.infer<typeof OpenRecord>;
export const OpenView=z.looseObject({support:OpenSupport.catch('unsupported'),note:text(400),enabled:z.boolean().catch(false),
 /** Stopped by itself (a refused sign-in, a refusal, windows never confirmed) until the owner starts it again. */
 paused:z.looseObject({at:text(40),code:text(60),reason:text(400)}).nullable().catch(null),
 /** When the next request may go out; null while unknown (no reset time read yet) or off. */
 nextAt:iso,waiting:text(200).nullable().catch(null),last:OpenRecord.nullable().catch(null)});
export type OpenView=z.infer<typeof OpenView>;

const Window=z.looseObject({usedPercent:z.number().catch(0),resetsAt:iso});
export const QuotaControlAccount=z.looseObject({connectionId:text(100),label:text(200),family:text(100),provider:text(200),
 /** Only a sign-in can be chosen (never a pay-per-use key), and only where a provider has more than one is it useful. */
 canFirst:z.boolean().catch(false),fiveHour:Window.nullable().catch(null),sevenDay:Window.nullable().catch(null),open:OpenView});
export type QuotaControlAccount=z.infer<typeof QuotaControlAccount>;

const clock=/^([01]\d|2[0-3]):[0-5]\d$/;
/** Hours of the day in which windows may be opened (`from` 22:00 `to` 06:00 runs over midnight). */
export const ActiveHours=z.object({from:z.string().regex(clock),to:z.string().regex(clock)}).strict().refine(value=>value.from!==value.to,'시작과 끝이 같을 수 없습니다.');
export type ActiveHours=z.infer<typeof ActiveHours>;

export const QuotaControlOverview=z.looseObject({first:z.array(FirstView).max(50).catch([]),accounts:z.array(QuotaControlAccount).max(100),
 activeHours:ActiveHours.nullable().catch(null),timeZone:text(80).catch(''),history:z.array(OpenRecord).max(100).catch([])});
export type QuotaControlOverview=z.infer<typeof QuotaControlOverview>;

/** Turning 미리 열기 on needs `confirm: true` (the caution below was shown). */
export const OpenChange=z.object({enabled:z.boolean(),confirm:z.literal(true).optional()}).strict();
export const openCaution='켜 두면 5시간 창이 초기화될 때마다 AgentOS가 이 구독으로 아주 짧은 요청을 스스로 한 번 보냅니다. '
 +'한도가 늘지는 않고 창이 시작하는 시각만 앞당겨지며, 보낸 만큼 주간 한도를 조금 씁니다. '
 +'Anthropic 소비자 약관은 API 키를 쓰거나 따로 허용한 경우가 아니면 자동화된 접속을 금지하고, OpenAI 약관은 사용 제한을 우회하는 것을 금지합니다. '
 +'이런 요청이 여기에 해당하는지 공급자가 밝힌 문서는 찾지 못했으니, 계정이 제한될 가능성을 알고 켜세요.';
export const firstNote='5시간 한도에 걸려도 설정한 종료 시각까지 먼저 쓰기는 켜져 있습니다. 다른 구독을 쓰다가 초기화되면 다음 메시지·새 하위 에이전트부터 돌아옵니다. 진행 중인 작업은 지금 계정으로 끝까지 하고, 다음 메시지·새 하위 에이전트부터 옮깁니다. 대화 내용은 그대로 이어집니다. 그 계정의 한도가 작업 도중에 끝나면 다른 계정이 이어받으며, 그때까지의 모델 추론은 넘어가지 않습니다.';

/** "12. 24. 오후 3:10": a time as every surface shows it. */
export const quotaTime=(value:string|number,timeZone='Asia/Seoul')=>new Date(value).toLocaleString('ko-KR',{timeZone,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
export const fiveHourFirstWait='5시간 한도 초기화 대기';
export const firstWaitText=(first:Pick<FirstView,'reason'|'recoverAt'>)=>{
 const reason=first.reason??'지금 쓸 수 없음';
 if(!first.recoverAt)return reason;
 const time=new Date(first.recoverAt).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
 return reason+' · '+(reason===fiveHourFirstWait?time+'에 다시 사용':quotaTime(first.recoverAt)+' 이후 다시 사용');
};
export const firstUntilText=(first:Pick<FirstView,'until'|'duration'>)=>first.until?quotaTime(first.until)+'까지':'끌 때까지';
/** One line: "먼저 쓰는 중 · …까지" or why another account stands in. */
export function firstStateText(first:Pick<FirstView,'state'|'reason'|'recoverAt'|'until'|'duration'>&Partial<Pick<FirstView,'standIn'>>):string{
 return first.state==='active'?'먼저 쓰는 중 · '+firstUntilText(first)
  :'먼저 쓰기 대기 · '+(first.reason??'지금 쓸 수 없음')+(first.standIn?' · 지금은 '+first.standIn.label+' 사용':'')+(first.recoverAt?' · '+quotaTime(first.recoverAt)+' 이후 다시 사용':' · 쓸 수 있게 되면 다시 사용')+' · '+firstUntilText(first);
}
export function openStateText(open:OpenView):string{
 if(open.support==='unsupported')return open.note;
 if(!open.enabled)return '꺼짐';
 if(open.paused)return '멈춤 · '+open.paused.reason;
 return '켜짐 · '+(open.waiting??(open.nextAt?'다음 '+quotaTime(open.nextAt)+' 이후':'초기화 시각을 기다리는 중'));
}
