/** Provider auth methods that sign in with a subscription account instead of a metered API key. */
export const subscriptionKinds:readonly string[]=['oauth','device_code','token'];

interface CatalogProvider {id:string;authMethods:{id:string;label:string;kind?:string}[]}

export interface PlanLogin {
 methodId:string;
 label:string;
 /** Shown under the button: when this way of signing in is the right one. */
 hint:string;
 /** Name of the saved connection when it differs from the service label, e.g. when the plan cannot be read. */
 connectionName?:string;
}
export interface SubscriptionPlan {
 id:string;
 /** Service the owner signs in to; the plan itself is read from the account, never typed in. */
 label:string;
 providerId:string;
 summary:string;
 /** What the owner has to do outside AgentOS before or during the login. */
 steps:readonly string[];
 /** Catalog login methods of the provider. */
 logins:readonly PlanLogin[];
 /** AgentOS's own browser sign-in, which also reads the plan from the account. Offered whenever the provider exists. */
 browserSignIn?:{label:string;hint:string};
 /** A weaker way in that needs no browser round trip, shown collapsed. */
 fallback?:{summary:string;steps:readonly string[]};
}

export const planAccountNote='로그인은 계정 단위입니다. 그 계정이 가진 요금제의 한도가 그대로 적용됩니다. 요금제 이름은 로그인 결과가 알려 주는 값만 연결에 표시하고, 알 수 없으면 "플랜 확인 불가"로 둡니다.';

/**
 * Subscription services over the provider catalog. One entry per service: Max, Ultra, Team and the like are told apart by what the
 * account reports after sign-in, since they are all added the same way. A service the catalog no longer offers is reported instead of faked.
 */
export const subscriptionPlans:readonly SubscriptionPlan[]=[
 {
  id:'claude',label:'Claude 구독',providerId:'anthropic',
  summary:'Claude 구독 계정(Max · Team · Enterprise · Pro 등)으로 AgentOS 에이전트와 Pi 서브 에이전트를 실행합니다. Anthropic API 요금이 아니라 구독 한도를 씁니다.',
  steps:[
   '아래 로그인을 시작하면 Anthropic 공식 로그인 페이지로 가는 링크가 나옵니다. 구독 계정으로 로그인하고 승인하세요.',
   '승인 뒤 화면에 코드가 표시됩니다. 그 코드를 복사해 입력란에 붙여넣으세요. AgentOS를 실행 중인 Mac과 다른 기기의 브라우저에서도 됩니다.',
   'AgentOS가 계정의 요금제(Max 5x·20x, Team, Enterprise 등)를 Anthropic에서 조회해 연결 이름에 붙입니다.',
  ],
  logins:[{methodId:'setup-token',label:'구독 토큰(setup-token)으로 연결',hint:'요금제를 확인할 수 없는 연결이 만들어집니다.',connectionName:'Claude 구독 토큰 (플랜 확인 불가)'}],
  browserSignIn:{label:'Claude 계정으로 로그인 (권장)',hint:'요금제 등급, 이메일, 조직을 Anthropic에서 읽어 연결에 붙입니다.'},
  fallback:{
   summary:'브라우저 로그인이 어려울 때: 구독 토큰(setup-token)',
   steps:[
    'Claude 구독 계정이 로그인된 컴퓨터에서 터미널에 `claude setup-token`을 실행합니다.',
    '브라우저에서 계정을 승인하면 터미널에 긴 토큰이 출력됩니다.',
    '아래 버튼으로 시작하면 나오는 입력란에 그 토큰을 붙여넣습니다. 토큰은 중앙에만 저장되고 다시 표시되지 않습니다.',
    '이 토큰에는 요금제 정보가 없어서 AgentOS가 Max인지 Team인지 알 수 없습니다. 연결은 "플랜 확인 불가"로 표시됩니다.',
   ],
  },
 },
 {
  id:'chatgpt-codex',label:'ChatGPT · Codex 구독',providerId:'openai',
  summary:'ChatGPT 구독 계정의 Codex 사용권으로 Pi 서브 에이전트를 실행합니다. OpenAI API 키 요금이 아니라 ChatGPT 구독 한도를 씁니다.',
  steps:[
   'ChatGPT 구독 계정으로 로그인할 수 있는 브라우저가 필요합니다.',
   '기기 코드 방식은 AgentOS가 도는 Mac과 다른 기기의 브라우저에서도 됩니다. 화면에 나오는 공식 주소를 열고 코드를 입력하세요.',
   '브라우저 방식은 AgentOS를 실행 중인 Mac에서 이 화면을 열었을 때만 쓰세요. 다른 기기에서는 되돌아오는 주소가 맞지 않아 실패합니다.',
  ],
  logins:[
   {methodId:'device-code',label:'기기 코드로 로그인 (권장)',hint:'다른 기기에서 AgentOS를 열어도 동작합니다.'},
   {methodId:'oauth',label:'브라우저로 로그인',hint:'AgentOS를 실행 중인 Mac에서 이 화면을 연 경우에만 사용하세요.'},
  ],
 },
];

/**
 * A subscription whose own account sign-in a third-party app may not use, connected instead the way the provider allows outside
 * its own apps: an API key. Shown on the subscription tab so the owner learns why there is no login button and what to do.
 */
export interface ApiKeyRoute {
 id:string;
 label:string;
 providerId:string;
 /** Why the subscription account itself is not signed in here, by the provider's own rule. */
 why:string;
 summary:string;
 steps:readonly string[];
 /** Where the owner creates the key. */
 keyUrl:string;
 keyLabel:string;
 /** Name of the saved connection. */
 connectionName:string;
 /** Shown under the API key field. */
 keyHint:string;
 /** How the provider is listed in the API key form. */
 displayName:string;
}

export const apiKeyRoutes:readonly ApiKeyRoute[]=[
 {
  id:'gemini',label:'Gemini · Google AI Pro / Ultra',providerId:'google',displayName:'Gemini (Google AI Studio API 키)',
  why:'Antigravity 약관은 Antigravity가 발급한 로그인 토큰(OAuth)을 다른 프로그램에서 쓰는 것을 금지하고(위반 시 Antigravity 이용 정지), Gemini CLI의 Google 계정 로그인은 2026년 6월 18일에 종료됐습니다. 그래서 AgentOS는 구독 계정으로 로그인하지 않고 Gemini API 키로 연결합니다.',
  summary:'Google AI Pro·Ultra 구독에는 매월 Gemini API 크레딧(Pro $10, Ultra 5x $40, Ultra 20x $100)이 들어 있습니다. AI Studio에서 크레딧을 받아 유료 API 키의 결제 계정에 적용하면, AgentOS는 그 키로 Gemini 4 Carbon·Neon·Hydrogen과 Gemini 3.x를 씁니다. 무료 키는 Hydrogen과 Flash 계열만 쓸 수 있습니다.',
  steps:[
   '구독 중인 개인 Google 계정으로 Google AI Studio(aistudio.google.com)에 로그인합니다.',
   '왼쪽 메뉴의 `Claim monthly credits`로 이번 달 크레딧을 받고 결제 계정을 연결합니다(새 선불 결제 계정은 최소 $5 충전이 필요합니다).',
   'API 키 화면에서 그 프로젝트의 키를 만들거나 복사합니다.',
   '아래 버튼으로 API 키 탭을 열고 키를 붙여넣습니다. 키는 중앙에만 저장되고 다시 표시되지 않습니다.',
  ],
  keyUrl:'https://aistudio.google.com/apikey',keyLabel:'Google AI Studio API 키 페이지 열기',connectionName:'Gemini API 키',
  keyHint:'aistudio.google.com/apikey 에서 만든 키입니다. AI Pro·Ultra 크레딧은 이 키의 결제 계정에 적용됩니다. 사용한 만큼 크레딧(또는 결제 수단)에서 차감됩니다.',
 },
 {
  id:'meta-muse',label:'Meta Muse',providerId:'meta',displayName:'Meta Muse (Model API 키)',
  why:'Meta는 Muse Code 구독이 Muse Code CLI 안에서만 적용되고, 구독에 연결된 키도 "Muse Code 전용"이라고 밝힙니다. 그래서 AgentOS는 Muse Code 구독으로 로그인하지 않고 Meta Model API 키(사용량 과금)로 연결합니다.',
  summary:'Meta Model API 키로 Muse Wonder, Muse Spark, Muse Ember를 씁니다. 요금은 토큰 단위 종량제이며(예: Spark 1.3 입력 $1.25 / 출력 $4.25, 100만 토큰당) 구독 한도와는 별개입니다.',
  steps:[
   'dev.meta.ai에 Meta 계정으로 로그인하고 결제 수단을 등록합니다(팀 관리자만 가능).',
   'API keys 탭에서 `Create API key`를 누르고 키(LLM_로 시작)를 복사합니다. 키는 한 번만 표시됩니다.',
   '아래 버튼으로 API 키 탭을 열고 키를 붙여넣습니다.',
   '`-contributor`가 붙은 모델은 값이 싼 대신 Meta가 보낸 내용을 학습에 쓸 수 있습니다. 민감한 내용에는 쓰지 마세요. 서브 에이전트 자동 선택에서는 제외됩니다.',
  ],
  keyUrl:'https://dev.meta.ai/docs/authentication',keyLabel:'Meta Model API 키 만드는 방법 열기',connectionName:'Meta Muse API 키',
  keyHint:'dev.meta.ai의 API keys 탭에서 만든 키(LLM_…)입니다. Muse Code 구독 키는 쓸 수 없습니다. 토큰 사용량만큼 과금됩니다.',
 },
];
export const apiKeyRouteFor=(providerId:string)=>apiKeyRoutes.find(route=>route.providerId===providerId);
/** Why the API key route cannot be offered now, or null when its provider and an API key method are in the catalog. */
export function apiKeyRouteAvailability(route:ApiKeyRoute,catalog:readonly CatalogProvider[]|undefined):string|null{
 if(!catalog)return '공급자 목록을 불러오는 중입니다.';
 const provider=catalog.find(item=>item.id===route.providerId);
 if(!provider)return '이 공급자가 현재 카탈로그에 없습니다.';
 return provider.authMethods.some(method=>method.kind==='api_key')?null:'카탈로그에 이 공급자의 API 키 연결 방식이 없습니다.';
}

export interface PlanAvailability {
 /** Catalog logins offered right now, in the plan's preferred order. */
 logins:readonly PlanLogin[];
 /** AgentOS's own browser sign-in is offered. */
 browserSignIn:boolean;
 /** Why nothing can be started, or null when at least one login is available. */
 reason:string|null;
}

export function planAvailability(plan:SubscriptionPlan,catalog:readonly CatalogProvider[]|undefined):PlanAvailability{
 if(!catalog)return {logins:[],browserSignIn:false,reason:'공급자 목록을 불러오는 중입니다.'};
 const provider=catalog.find(item=>item.id===plan.providerId);
 if(!provider)return {logins:[],browserSignIn:false,reason:'이 공급자가 현재 카탈로그에 없습니다.'};
 const logins=plan.logins.filter(login=>provider.authMethods.some(method=>method.id===login.methodId&&subscriptionKinds.includes(method.kind??'')));
 const browserSignIn=Boolean(plan.browserSignIn);
 return logins.length||browserSignIn?{logins,browserSignIn,reason:null}:{logins:[],browserSignIn:false,reason:'카탈로그가 이 구독 로그인 방식을 더 이상 제공하지 않습니다. 모델 연결에서 공급자를 직접 선택하세요.'};
}

export interface QuotaWindow {usedPercent:number;resetsAt?:number;windowSeconds?:number}
export interface QuotaUsage {checkedAt:string;fiveHour?:QuotaWindow;sevenDay?:QuotaWindow;status?:string;plan?:string}
/** `5시간`, `7일`: the window length the provider reported, else the given default. */
export function windowName(window:QuotaWindow,fallback:string):string{
 if(!window.windowSeconds)return fallback;
 if(window.windowSeconds<3600)return `${Math.max(1,Math.round(window.windowSeconds/60))}분`;
 const hours=Math.round(window.windowSeconds/3600);
 return hours>=24&&hours%24===0?`${hours/24}일`:`${hours}시간`;
}
/** Time left until a quota window resets, in the largest two units. */
export function resetIn(resetsAtSeconds:number,nowMs:number):string{
 const minutes=Math.max(0,Math.floor((resetsAtSeconds*1000-nowMs)/60000));
 const days=Math.floor(minutes/1440),hours=Math.floor(minutes%1440/60);
 return days?`${days}일 ${hours}시간`:hours?`${hours}시간 ${minutes%60}분`:`${minutes}분`;
}
/** `5h 6% (4시간 1분 후 초기화) · 7d 21% (1일 14시간 후 초기화)`, from what the provider reported at the last reading. */
export function quotaLabel(usage:QuotaUsage|undefined,nowMs:number):string{
 if(!usage)return '';
 const part=(name:string,window?:QuotaWindow)=>window?`${name} ${window.usedPercent}%${window.resetsAt?window.resetsAt*1000<=nowMs?' (초기화 시각 지남)':` (${resetIn(window.resetsAt,nowMs)} 후 초기화)`:''}`:'';
 return [part('5h',usage.fiveHour),part('7d',usage.sevenDay),usage.status&&usage.status!=='allowed'?'상태 '+usage.status:''].filter(Boolean).join(' · ');
}

type Activity={lastOkAt?:string;lastFailure?:{at:string;code:string}};
/**
 * An API-key connection whose last request failed for lack of credit (OpenAI insufficient_quota, 402) and that has not worked
 * since: it needs payment, and Control leaves it out of automatic choices until a request on it works (native-model-router
 * `needsPayment`, the same rule).
 */
export function needsPayment(connection:object):boolean{
 const {methodId,activity}=connection as {methodId?:unknown;activity?:Activity};
 const failure=activity?.lastFailure,ok=activity?.lastOkAt;
 return typeof methodId==='string'&&/api[-_]?key|apikey|(^|[-_])key($|[-_])|token-api/.test(methodId.toLowerCase())&&!!failure
  &&['provider_billing','insufficient_quota','billing_error','credit_balance'].includes(failure.code)&&(!ok||Date.parse(failure.at)>Date.parse(ok));
}
export const paymentReason='결제 필요: 이 모델을 내는 API 키 연결의 크레딧이 없습니다';
/** Why a model of a provider group cannot run now (every connection offering it needs payment), else undefined. */
export function modelBlockedReason(group:{connections:readonly ({id:string}&object)[]},model:{connectionIds:readonly string[]}):string|undefined{
 const offering=group.connections.filter(item=>model.connectionIds.includes(item.id));
 return offering.length&&offering.every(needsPayment)?paymentReason:undefined;
}
