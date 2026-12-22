/**
 * Account kinds of the AI provider screen: how an owner's account reaches a provider, what each way can do, and which ways the
 * provider's terms rule out.
 *
 * 구조 참고: OmniRoute (MIT) — https://github.com/diegosouzapw/OmniRoute
 * (docs/getting-started/PROVIDERS-GUIDE.md: Free / API Key / OAuth / Web Cookie 계정 종류와 Qoder의 전송 방식별 기능 표,
 * FREE-TIERS-GUIDE.md: `tos: avoid` 공급자는 자동 라우팅에서 제외). 용어·구성·흐름만 참고했고 코드는 가져오지 않았습니다.
 */
import {apiKeyRouteFor,subscriptionKinds,subscriptionPlans} from './subscription-plans.ts';

/** OmniRoute terms: OAuth → 구독 로그인, API Key → API 키, CLI process → CLI 실행, Local → 로컬, Free (no auth) → 무료, Web Cookie → 웹 쿠키. */
export type AccountKindId='subscription'|'api_key'|'cli'|'local'|'free'|'web_cookie';
export type CapabilityId='tools'|'streaming'|'images'|'webSearch'|'quota';
/** `na`: the kind is not offered at all, so the question does not arise. */
export type Support='yes'|'partial'|'no'|'na';
export interface Capability {support:Support;note:string}
export type Capabilities=Record<CapabilityId,Capability>;
/** live: connectable now. placeholder: the slot exists, the connection does not yet. unsupported: deliberately never built. */
export type KindAvailability='live'|'placeholder'|'unsupported';
export interface AccountKind {
 id:AccountKindId;
 /** Tab label on the screen. */
 label:string;
 /** The same kind in OmniRoute's words, for owners who know that tool. */
 omniRouteTerm:string;
 summary:string;
 billing:string;
 availability:KindAvailability;
 /** Why a kind that is not live is not, shown wherever the kind is listed. */
 reason?:string;
 capabilities:Capabilities;
 /** Limits that do not fit the capability columns, e.g. a CLI's buffered output and timeout. */
 limits?:string;
}

export const capabilityOrder:readonly CapabilityId[]=['tools','streaming','images','webSearch','quota'];
export const capabilityLabels:Record<CapabilityId,string>={tools:'도구 호출',streaming:'스트리밍',images:'이미지',webSearch:'웹 검색',quota:'남은 한도 조회'};
export const supportLabels:Record<Support,string>={yes:'지원',partial:'일부',no:'안 됨',na:'해당 없음'};
export const availabilityLabels:Record<KindAvailability,string>={live:'사용 가능',placeholder:'준비 중',unsupported:'지원 안 함'};

const notOffered=(note:string):Capabilities=>({tools:{support:'na',note},streaming:{support:'na',note},images:{support:'na',note},webSearch:{support:'na',note},quota:{support:'na',note}});
const webCookieReason='지원 안 함: 약관 위험 — 브라우저의 로그인 쿠키를 꺼내 다른 프로그램이 쓰는 방식은 공급자 약관 위반 위험이 크고 계정 정지로 이어질 수 있어 AgentOS는 구현하지 않습니다.';

export const accountKinds:readonly AccountKind[]=[
 {id:'subscription',label:'구독 로그인',omniRouteTerm:'OAuth',availability:'live',
  summary:'구독 계정으로 공급자 공식 로그인을 거쳐 연결합니다. API 요금이 아니라 그 계정 요금제의 한도를 씁니다.',
  billing:'구독 한도',
  capabilities:{
   tools:{support:'yes',note:'에이전트 도구를 그대로 넘깁니다.'},
   streaming:{support:'yes',note:'답이 만들어지는 대로 바로 표시됩니다.'},
   images:{support:'partial',note:'이미지 입력을 받는 모델만 됩니다.'},
   webSearch:{support:'yes',note:'AgentOS 웹 검색 도구(도구 호출)로 찾습니다.'},
   quota:{support:'partial',note:'Claude·ChatGPT 구독만 5시간·7일 한도를 읽습니다.'},
  }},
 {id:'api_key',label:'API 키',omniRouteTerm:'API Key',availability:'live',
  summary:'공급자 콘솔에서 만든 API 키로 연결합니다. 쓴 만큼 과금됩니다.',
  billing:'사용량 과금',
  capabilities:{
   tools:{support:'yes',note:'에이전트 도구를 그대로 넘깁니다.'},
   streaming:{support:'yes',note:'답이 만들어지는 대로 바로 표시됩니다.'},
   images:{support:'partial',note:'이미지 입력을 받는 모델만 됩니다.'},
   webSearch:{support:'yes',note:'AgentOS 웹 검색 도구(도구 호출)로 찾습니다.'},
   quota:{support:'no',note:'잔액과 한도는 공급자 콘솔에서 확인하세요.'},
  }},
 {id:'cli',label:'CLI 실행',omniRouteTerm:'CLI process',availability:'placeholder',
  reason:'준비 중: 이 Mac에 설치된 공급자 CLI를 실행해 연결하는 기능은 별도로 만들고 있습니다.',
  summary:'공급자가 구독을 자기 CLI 안에서만 허용할 때, 이 Mac에 설치된 그 CLI를 실행해 답을 받습니다.',
  billing:'CLI에 로그인한 구독',
  limits:'CLI가 끝까지 답한 뒤 한 번에 표시되고, 오래 걸리면 시간 제한으로 멈춥니다. 대화 전체를 한 번의 프롬프트로 넘깁니다.',
  capabilities:{
   tools:{support:'no',note:'AgentOS 도구를 넘기지 못합니다. CLI 자체 도구만 씁니다.'},
   streaming:{support:'partial',note:'버퍼링: CLI가 끝난 뒤 답 전체를 한 번에 받습니다.'},
   images:{support:'no',note:'텍스트 대화만 넘깁니다.'},
   webSearch:{support:'partial',note:'CLI에 내장된 검색만 됩니다. AgentOS 웹 검색 도구는 못 씁니다.'},
   quota:{support:'no',note:'CLI가 남은 한도를 알려 주지 않습니다.'},
  }},
 {id:'local',label:'로컬',omniRouteTerm:'Local (OpenAI-compatible)',availability:'live',
  summary:'이 Mac이나 내 네트워크에서 도는 모델 서버(Ollama, LM Studio, vLLM 등)에 주소로 연결합니다. 인증이 없습니다.',
  billing:'무료 (내 컴퓨터 자원)',
  capabilities:{
   tools:{support:'partial',note:'도구 호출을 지원하는 모델만 됩니다.'},
   streaming:{support:'yes',note:'답이 만들어지는 대로 바로 표시됩니다.'},
   images:{support:'partial',note:'비전 모델만 됩니다.'},
   webSearch:{support:'partial',note:'도구 호출을 지원하는 모델에서 AgentOS 웹 검색 도구로 찾습니다.'},
   quota:{support:'na',note:'공급자 한도가 없습니다. 속도는 내 컴퓨터 자원에 달렸습니다.'},
  }},
 {id:'free',label:'무료 (인증 없음)',omniRouteTerm:'Free (no auth)',availability:'unsupported',
  reason:'지원 안 함: AgentOS 카탈로그에는 인증 없이 쓰는 원격 무료 공급자가 없습니다. 무료로 쓰려면 로컬 모델을 연결하세요.',
  summary:'계정 없이 쓰는 원격 무료 공급자입니다.',billing:'없음',
  capabilities:notOffered('AgentOS에는 이 계정 종류가 없습니다.')},
 {id:'web_cookie',label:'웹 쿠키',omniRouteTerm:'Web Cookie',availability:'unsupported',reason:webCookieReason,
  summary:'브라우저에 로그인된 웹 세션 쿠키로 공급자 웹사이트를 대신 씁니다.',billing:'웹 구독',
  capabilities:notOffered('약관 위험 때문에 구현하지 않습니다.')},
];
export const accountKind=(id:AccountKindId):AccountKind=>accountKinds.find(kind=>kind.id===id)!;

/** Engines of the CLI 실행 kind. The connect component for them is built separately (apps/web/src/cli-agent-connect.tsx, task 8-A). */
export type CliEngineId='antigravity'|'muse-code';
export const cliEngines:Record<CliEngineId,{label:string;connectLabel:string;providerId:string}>={
 antigravity:{label:'Antigravity CLI',connectLabel:'Antigravity CLI로 연결',providerId:'google'},
 'muse-code':{label:'Muse Code CLI',connectLabel:'Muse Code CLI로 연결',providerId:'meta'},
};

/** Local model servers the catalog connects through an explicit endpoint without authentication, with each server's usual address. */
export const localEndpointPresets:Record<string,{baseUrl:string;hint:string}>={
 ollama:{baseUrl:'http://127.0.0.1:11434',hint:'Ollama는 /v1 없는 기본 주소를 씁니다. /v1 주소로 연결하면 도구 호출이 깨집니다.'},
 lmstudio:{baseUrl:'http://127.0.0.1:1234/v1',hint:'LM Studio의 Developer 탭에서 서버를 켠 주소입니다.'},
 vllm:{baseUrl:'http://127.0.0.1:8000/v1',hint:'vllm serve 가 여는 OpenAI 호환 주소입니다.'},
 sglang:{baseUrl:'http://127.0.0.1:30000/v1',hint:'SGLang 서버의 OpenAI 호환 주소입니다.'},
 'llama-cpp':{baseUrl:'http://127.0.0.1:8080/v1',hint:'이미 실행 중인 llama-server 주소입니다. AgentOS가 모델을 설치하거나 서버를 띄우지는 않습니다.'},
 litellm:{baseUrl:'http://127.0.0.1:4000',hint:'인증 없이 연 LiteLLM 프록시 주소입니다. 키가 필요하면 API 키 탭을 쓰세요.'},
};
export const localProviderIds=Object.keys(localEndpointPresets);

/** How a provider is named in the picker. */
export const providerTitles:Record<string,string>={anthropic:'Claude (Anthropic)',openai:'ChatGPT · OpenAI',google:'Gemini (Google)','antigravity-cli':'Gemini (Antigravity CLI)',meta:'Meta Muse',ollama:'Ollama',lmstudio:'LM Studio',
 // Catalog entries that share one label.
 'google-vertex':'Google Vertex AI','minimax-portal':'MiniMax (구독 로그인)','byteplus-plan':'BytePlus (요금제)','volcengine-plan':'Volcengine (요금제)'};
/** Shown first in the picker, in this order. */
export const featuredProviderIds:readonly string[]=['anthropic','openai','google','meta','ollama','lmstudio'];

export type OptionState='available'|'placeholder'|'tos_blocked'|'unsupported';
export interface CatalogMethod {id:string;label:string;kind?:string}
export interface CatalogProviderLike {id:string;label:string;authMethods:readonly CatalogMethod[]}
export interface ProviderAccountOption {
 kind:AccountKindId;
 state:OptionState;
 /** OmniRoute's ToS flag: `avoid` means using this way would break the provider's terms. */
 tos:'ok'|'avoid';
 reason?:string;
 /** Catalog sign-in methods this option starts. */
 methods:readonly CatalogMethod[];
 cliEngine?:CliEngineId;
 capabilities:Capabilities;
}

/** Subscription sign-ins the provider's terms forbid a third-party app to use, with the reason shown instead of a login button. */
const blockedSubscriptions:Record<string,string>={
 google:'약관 위험: Antigravity OAuth 토큰 직접 사용 — Antigravity 약관은 Antigravity가 발급한 로그인 토큰을 다른 프로그램에서 쓰는 것을 금지합니다(위반 시 이용 정지). Gemini CLI의 Google 계정 로그인도 종료됐습니다.',
 meta:'약관 위험: Muse Code 키 직접 사용 — Meta는 Muse Code 구독과 그 구독 키를 Muse Code CLI 안에서만 쓰도록 합니다.',
};
/** Providers whose website OmniRoute-style tools reach with a browser cookie; listed so the owner sees why AgentOS does not. */
const webCookieProviders:readonly string[]=['anthropic','openai','google','meta'];
const cliByProvider:Record<string,CliEngineId>={google:'antigravity',meta:'muse-code'};

/** Capabilities of one kind for one provider: quota reading exists only where AgentOS has a quota source for that provider. */
export function kindCapabilities(kind:AccountKindId,providerId:string):Capabilities{
 const base=accountKind(kind).capabilities;
 if(kind!=='subscription')return base;
 const readable=['anthropic','openai'].includes(providerId);
 return {...base,quota:readable?{support:'yes',note:providerId==='anthropic'?'Claude 구독의 5시간·7일 한도를 읽습니다.':'ChatGPT 구독의 5시간·7일 한도를 읽습니다.'}:{support:'no',note:'이 공급자는 남은 한도를 조회할 경로가 없습니다.'}};
}

/**
 * Sign-in methods that need more than one key or a login: cloud credentials, a service account, an explicit endpoint with its API
 * family. The provider runtime (packages/providers/src/index.ts `connect`, worker.ts) takes exactly these ids without a sign-in step
 * of the provider, and only the advanced form can fill them in.
 */
export const advancedMethodIds:readonly string[]=['aws-credentials','service-account','configured-credential','no-auth'];

/** The account kinds a provider offers on the add screen, in tab order, including the ones shown disabled with their reason. */
export function providerAccountOptions(provider:CatalogProviderLike):ProviderAccountOption[]{
 const options:ProviderAccountOption[]=[],id=provider.id;
 const option=(kind:AccountKindId,state:OptionState,extra:Partial<ProviderAccountOption>={})=>options.push({kind,state,tos:'ok',methods:[],capabilities:kindCapabilities(kind,id),...extra});
 const subscriptionMethods=provider.authMethods.filter(method=>subscriptionKinds.includes(method.kind??''));
 const plan=subscriptionPlans.find(item=>item.providerId===id);
 if(blockedSubscriptions[id])option('subscription','tos_blocked',{tos:'avoid',reason:blockedSubscriptions[id]});
 else if(plan||subscriptionMethods.length)option('subscription','available',{methods:subscriptionMethods});
 const keyMethods=provider.authMethods.filter(method=>method.kind==='api_key'&&!advancedMethodIds.includes(method.id));
 if(keyMethods.length)option('api_key','available',{methods:keyMethods});
 else if(apiKeyRouteFor(id))option('api_key','unsupported',{reason:'카탈로그에 이 공급자의 API 키 연결 방식이 없습니다.'});
 const engine=cliByProvider[id];
 if(engine)option('cli','placeholder',{cliEngine:engine,reason:accountKind('cli').reason});
 const noAuth=provider.authMethods.filter(method=>method.id==='no-auth');
 if(localProviderIds.includes(id)&&noAuth.length)option('local','available',{methods:noAuth});
 if(webCookieProviders.includes(id))option('web_cookie','unsupported',{tos:'avoid',reason:webCookieReason});
 return options;
}
/** Whether a connection of this option may be picked by automatic routing: never for a kind the provider's terms rule out. */
export const autoRoutingAllowed=(option:Pick<ProviderAccountOption,'tos'|'state'>)=>option.tos!=='avoid'&&option.state==='available';
/** The first option that can be used right away, else the first one at all. */
export const defaultOption=(options:readonly ProviderAccountOption[])=>options.find(item=>item.state==='available')??options.find(item=>item.state==='placeholder');
/** A provider is listed in the picker when at least one of its kinds can be used or is being built. */
export const providerListed=(provider:CatalogProviderLike)=>providerAccountOptions(provider).some(item=>item.state==='available'||item.state==='placeholder');
/** Whether an option can be started (or its CLI panel opened) from the add flow. */
export const optionUsable=(option:Pick<ProviderAccountOption,'state'>)=>option.state==='available'||option.state==='placeholder';
/** Whether a provider offers `kind` in the add flow. */
export const offersKind=(provider:CatalogProviderLike,kind:AccountKindId)=>providerAccountOptions(provider).some(option=>option.kind===kind&&optionUsable(option));
/**
 * How the owner can connect a catalog provider: `flow` (the add flow has a kind for it), `advanced` (only through the advanced form),
 * or null when AgentOS has no way to connect it. The answer comes from the catalog's own sign-in methods: a provider that is not a
 * chat model source, has no method, or has only a method the runtime refuses (Apple Foundation Models' `local` setup returns no
 * credential, which worker.ts rejects) is null, and is not shown on the screen.
 */
export function connectRoute(provider:CatalogProviderLike&{chat:boolean}):'flow'|'advanced'|null{
 if(!provider.chat)return null;
 if(providerListed(provider))return 'flow';
 return provider.authMethods.some(method=>advancedMethodIds.includes(method.id))?'advanced':null;
}
export const providerTitle=(provider:{id:string;label:string})=>providerTitles[provider.id]??provider.label;
