/**
 * Plain-language guide for model connections, shared by the web wizard (apps/web/src/provider-add-flow.tsx), the connection cards,
 * the run failure text in chats and Discord (apps/control/src/native-agent.ts → connectionFailureHint) and `agentos connect`
 * (scripts/agentos-cli/connect-guide.ts), so every place says the same thing in the same words. docs/model-connections.md is the long form.
 *
 * Nothing here changes how a connection works or which account the balancer picks: it only explains (kinds and their cost, what a
 * provider wants from the owner, what an error means for this connection and where it is fixed).
 */

/** How an account reaches a provider: its own subscription sign-in, a metered API key, a model server on this computer, or something else. */
export type ConnectionKindId='subscription'|'api'|'local'|'other';
export interface GuideLink {label:string;url:string}

export interface KindInfo {
 id:Exclude<ConnectionKindId,'other'>;
 label:string;
 /** One line: what it costs. */
 cost:string;
 /** One line: why to choose it. */
 good:string;
 /** One line: what to watch out for. */
 watch:string;
 /** Who it suits, in a few words. */
 forWhom:string;
 recommended?:boolean;
}
/** The three kinds a first-time owner chooses between, in the order shown (the recommended one first). */
export const connectionKinds:readonly KindInfo[]=[
 {id:'subscription',label:'구독 로그인',recommended:true,
  cost:'이미 내는 월 구독료 안에서 씁니다 (추가 요금 없음)',
  good:'Claude Pro/Max, ChatGPT Plus/Pro 같은 구독 계정으로 로그인만 하면 됩니다',
  watch:'5시간·7일 사용 한도가 있어 다 쓰면 초기화까지 기다리거나 다른 계정이 대신합니다',
  forWhom:'구독을 이미 쓰고 있다면 이것부터'},
 {id:'api',label:'API 키',
  cost:'쓴 만큼 과금 (토큰당 요금, 선불 충전이나 카드 결제 필요)',
  good:'한도가 크고, 구독이 없는 공급자(Gemini·OpenRouter 등)도 연결됩니다',
  watch:'구독과 결제가 별개입니다 — ChatGPT·Claude 구독이 있어도 API 크레딧은 따로 충전해야 합니다',
  forWhom:'구독이 없거나 한도가 모자랄 때'},
 {id:'local',label:'내 컴퓨터 (로컬)',
  cost:'무료 (이 컴퓨터의 CPU·GPU·메모리를 씁니다)',
  good:'대화가 밖으로 나가지 않습니다',
  watch:'Ollama·LM Studio를 먼저 설치하고 모델을 받아 둬야 하며, 큰 모델보다 느리고 약합니다',
  forWhom:'인터넷 없이·무료로 쓰고 싶을 때'},
];
export const kindInfo=(id:ConnectionKindId)=>connectionKinds.find(kind=>kind.id===id);
export const kindLabels:Record<ConnectionKindId,string>={subscription:'구독',api:'API 키',local:'로컬',other:'기타 인증'};

/**
 * The kind of a stored connection from its sign-in method: the catalog's method kind when known (oauth/device_code/token → subscription,
 * api_key → api), a known plan → subscription, `no-auth` → local, otherwise the method id's words.
 */
export function connectionKindOf(connection:{methodId:string;methodKind?:string|undefined;plan?:unknown}):ConnectionKindId{
 if(connection.plan)return 'subscription';
 const methodId=connection.methodId;
 if(methodId==='no-auth')return 'local';
 const kind=connection.methodKind??(methodId.startsWith('import-')?methodId.slice(7):undefined);
 if(kind==='api_key')return 'api';
 if(kind&&['oauth','device_code','token'].includes(kind))return 'subscription';
 if(kind)return 'other';
 if(/api[-_]?key/i.test(methodId))return 'api';
 if(/oauth|device|setup-token|login|token/i.test(methodId))return 'subscription';
 return 'other';
}

export interface ApiKeyGuide {
 /** Where the key is created. */
 keyUrl:string;
 /** Where credit is bought or the card is set up; absent when the key's provider bills elsewhere. */
 billingUrl?:string;
 /** Spending and rate limits of the API account. */
 limitsUrl?:string;
 /** What a key looks like (a masked example, never a real key). */
 shape:string;
 /** A key of this provider starts like this; a key that does not is probably another provider's. */
 prefix?:RegExp;
 /** Whether the API account needs credit or a card before the first call works. */
 billing:string;
 steps:readonly string[];
}
export interface ProviderGuide {
 providerId:string;
 name:string;
 subscription?:{plans:string;steps:readonly string[];usageUrl?:string;planUrl?:string};
 apiKey?:ApiKeyGuide;
 local?:{downloadUrl:string;address:string;steps:readonly string[]};
}

/** Step-by-step instructions per provider: what to do outside AgentOS, in the order the owner does it. */
export const providerGuides:Record<string,ProviderGuide>={
 openai:{providerId:'openai',name:'ChatGPT · OpenAI',
  subscription:{plans:'ChatGPT Plus · Pro · Business (Codex 사용권 포함)',usageUrl:'https://chatgpt.com/codex/settings/usage',planUrl:'https://chatgpt.com/#pricing',steps:[
   '"기기 코드로 로그인"을 누르면 아래에 OpenAI 주소와 8자리 정도의 코드가 나옵니다.',
   '그 주소를 아무 기기의 브라우저에서 열고, ChatGPT 구독 계정으로 로그인한 뒤 코드를 입력하고 승인합니다.',
   '이 화면으로 돌아오면 몇 초 안에 "공급자 구성 완료"로 바뀝니다. 바뀌지 않으면 "인증 취소" 후 다시 시작하세요(코드는 약 15분 동안 유효).',
  ]},
  apiKey:{keyUrl:'https://platform.openai.com/api-keys',billingUrl:'https://platform.openai.com/settings/organization/billing/overview',limitsUrl:'https://platform.openai.com/settings/organization/limits',
   shape:'sk-proj-…(약 160자)',prefix:/^sk-/,
   billing:'API는 ChatGPT 구독과 별개로 결제합니다. platform.openai.com의 Billing에서 크레딧을 먼저 충전해야 첫 호출이 됩니다(잔액 0이면 insufficient_quota).',
   steps:[
    'platform.openai.com에 로그인합니다(ChatGPT와 같은 계정이어도 결제는 따로입니다).',
    'Settings → Billing에서 결제 수단을 등록하고 크레딧을 충전합니다(최소 $5).',
    'API keys에서 "Create new secret key"를 눌러 키(sk-proj-…)를 복사합니다. 키는 이때 한 번만 보입니다.',
    '아래 API 키 칸에 붙여넣고 연결합니다.',
   ]}},
 anthropic:{providerId:'anthropic',name:'Claude (Anthropic)',
  subscription:{plans:'Claude Pro · Max 5x/20x · Team · Enterprise',usageUrl:'https://claude.ai/settings/usage',planUrl:'https://claude.ai/upgrade',steps:[
   '"Claude 계정으로 로그인"을 누르면 Anthropic 로그인 페이지 링크가 나옵니다. 링크를 엽니다.',
   '구독 계정으로 로그인하고 "Authorize(승인)"를 누르면 화면에 코드가 나옵니다.',
   '코드를 복사해 이 화면의 입력칸에 붙여넣고 "연결"을 누릅니다. 요금제(Max 20x 등)와 이메일이 연결에 붙습니다.',
  ]},
  apiKey:{keyUrl:'https://console.anthropic.com/settings/keys',billingUrl:'https://console.anthropic.com/settings/billing',limitsUrl:'https://console.anthropic.com/settings/limits',
   shape:'sk-ant-api03-…(약 108자)',prefix:/^sk-ant-api/,
   billing:'Claude 구독과 별개입니다. console.anthropic.com의 Billing에서 크레딧을 먼저 사야 합니다(잔액 0이면 "credit balance too low").',
   steps:[
    'console.anthropic.com에 로그인합니다(claude.ai 구독과 결제가 따로입니다).',
    'Settings → Billing에서 크레딧을 구매합니다.',
    'Settings → API keys에서 "Create Key"로 키(sk-ant-api03-…)를 만들고 복사합니다.',
    '아래 API 키 칸에 붙여넣고 연결합니다.',
   ]}},
 google:{providerId:'google',name:'Gemini (Google)',
  apiKey:{keyUrl:'https://aistudio.google.com/apikey',billingUrl:'https://console.cloud.google.com/billing',
   shape:'AIza…(39자)',prefix:/^AIza/,
   billing:'무료 등급 키는 결제 없이 되지만 모델·한도가 작습니다. Google AI Pro·Ultra 구독 크레딧이나 결제 계정을 키의 프로젝트에 연결하면 큰 모델이 열립니다.',
   steps:[
    'aistudio.google.com에 Google 계정으로 로그인합니다.',
    '"Get API key" → "Create API key"로 키(AIza…)를 만들고 복사합니다.',
    '(선택) 큰 모델이 필요하면 키의 프로젝트에 결제 계정이나 AI Pro·Ultra 월 크레딧을 연결합니다.',
    '아래 API 키 칸에 붙여넣고 연결합니다.',
   ]}},
 openrouter:{providerId:'openrouter',name:'OpenRouter',
  apiKey:{keyUrl:'https://openrouter.ai/settings/keys',billingUrl:'https://openrouter.ai/settings/credits',shape:'sk-or-v1-…(73자)',prefix:/^sk-or-/,
   billing:'선불 크레딧으로 여러 회사 모델을 씁니다. 크레딧이 0이면 무료(:free) 모델만 됩니다.',
   steps:['openrouter.ai에 로그인하고 Credits에서 충전합니다.','Keys에서 "Create Key"로 키(sk-or-v1-…)를 만듭니다.','아래 API 키 칸에 붙여넣고 연결합니다.']}},
 meta:{providerId:'meta',name:'Meta Muse',
  apiKey:{keyUrl:'https://dev.meta.ai/docs/authentication',shape:'LLM_…',prefix:/^LLM_/,
   billing:'토큰 단위 종량제입니다. dev.meta.ai에 결제 수단을 먼저 등록해야 합니다(팀 관리자만 가능). Muse Code 구독 키는 쓸 수 없습니다.',
   steps:['dev.meta.ai에 로그인하고 결제 수단을 등록합니다.','API keys 탭에서 "Create API key"로 키(LLM_…)를 복사합니다.','아래 API 키 칸에 붙여넣고 연결합니다.']}},
 xai:{providerId:'xai',name:'Grok (xAI)',apiKey:{keyUrl:'https://console.x.ai',shape:'xai-…',prefix:/^xai-/,billing:'console.x.ai에서 크레딧을 충전해야 합니다.',steps:['console.x.ai에 로그인해 크레딧을 충전합니다.','API Keys에서 키(xai-…)를 만듭니다.','아래 API 키 칸에 붙여넣습니다.']}},
 groq:{providerId:'groq',name:'Groq',apiKey:{keyUrl:'https://console.groq.com/keys',shape:'gsk_…',prefix:/^gsk_/,billing:'무료 등급으로 시작할 수 있고, 한도를 넘기면 결제 등급이 필요합니다.',steps:['console.groq.com에 로그인합니다.','API Keys에서 키(gsk_…)를 만듭니다.','아래 API 키 칸에 붙여넣습니다.']}},
 mistral:{providerId:'mistral',name:'Mistral',apiKey:{keyUrl:'https://console.mistral.ai/api-keys',shape:'영문·숫자 32자',billing:'워크스페이스에 요금제(무료 Experiment 또는 유료)를 먼저 골라야 키가 동작합니다.',steps:['console.mistral.ai에서 요금제를 고릅니다.','API Keys에서 키를 만듭니다.','아래 API 키 칸에 붙여넣습니다.']}},
 deepseek:{providerId:'deepseek',name:'DeepSeek',apiKey:{keyUrl:'https://platform.deepseek.com/api_keys',billingUrl:'https://platform.deepseek.com/top_up',shape:'sk-…(35자)',prefix:/^sk-/,billing:'선불 충전 후 씁니다(잔액 0이면 402 Insufficient Balance).',steps:['platform.deepseek.com에서 충전합니다.','API keys에서 키(sk-…)를 만듭니다.','아래 API 키 칸에 붙여넣습니다.']}},
 ollama:{providerId:'ollama',name:'Ollama',local:{downloadUrl:'https://ollama.com/download',address:'http://127.0.0.1:11434',steps:[
  'ollama.com/download에서 Ollama를 설치하고 실행합니다(메뉴 막대에 라마 아이콘).',
  '터미널에서 모델을 받습니다: `ollama pull qwen3:8b` (도구 호출이 되는 모델을 고르세요).',
  '아래 서버 주소를 그대로 두고 "로컬 서버 연결"을 누릅니다. /v1을 붙이지 마세요.',
 ]}},
 lmstudio:{providerId:'lmstudio',name:'LM Studio',local:{downloadUrl:'https://lmstudio.ai',address:'http://127.0.0.1:1234/v1',steps:[
  'lmstudio.ai에서 LM Studio를 설치하고, Discover 탭에서 모델을 받습니다.',
  'Developer 탭에서 모델을 불러오고 "Start Server"를 켭니다(기본 1234 포트).',
  '아래 서버 주소를 그대로 두고 "로컬 서버 연결"을 누릅니다.',
 ]}},
};
export const providerGuide=(providerId:string|undefined):ProviderGuide|undefined=>providerId?providerGuides[providerId]??(providerId==='openai-codex'?providerGuides.openai:undefined):undefined;

/**
 * A warning when a pasted API key does not look like this provider's (it still may be: the check never blocks). Never echoes the key.
 * Also catches the common mix-up of pasting a Claude subscription token (sk-ant-oat…) into the API key field.
 */
export function keyShapeWarning(providerId:string,key:string):string|null{
 const value=key.trim();
 if(!value)return null;
 if(/\s/.test(value))return '키 안에 공백이나 줄바꿈이 있습니다. 앞뒤를 지우고 키만 붙여넣으세요.';
 if(providerId==='anthropic'&&/^sk-ant-oat/.test(value))return '이것은 Claude 구독 토큰(setup-token)입니다. API 키가 아니라 "구독 로그인" 탭에서 쓰세요.';
 const guide=providerGuides[providerId]?.apiKey;
 if(!guide?.prefix||guide.prefix.test(value))return null;
 const other=Object.values(providerGuides).find(item=>item.providerId!==providerId&&item.apiKey?.prefix&&item.apiKey.prefix.source.length>4&&item.apiKey.prefix.test(value));
 return (other?other.name+' 키처럼 보입니다. ':'')+providerGuides[providerId]!.name+' 키는 보통 '+guide.shape+' 모양입니다. 맞는 곳에서 만든 키인지 확인하세요.';
}

/** Where connections are fixed, in every channel's words. */
export const fixPlaces={
 web:'AgentOS 웹 → AI 프로바이더',
 path:'/model-connections',
 cli:'agentos connect --check',
} as const;

/** What the connection list shows as its state badge. */
export type ConnectionBadge='ok'|'quota'|'auth'|'model'|'error'|'off'|'unknown';
export const badgeLabels:Record<ConnectionBadge,string>={ok:'정상',quota:'한도 소진',auth:'인증 필요',model:'모델 문제',error:'오류',off:'연결 해제됨',unknown:'확인 전'};
/** What a fix asks the owner to do; the connection card turns each into a button. */
export type FixAction='relogin'|'new_key'|'billing'|'add_subscription'|'refresh_models'|'wait'|'retry'|'check_server'|'test';

export interface ConnectionFix {
 /** The AgentOS code the fix is for (normalized: provider_billing, provider_auth …). */
 code:string;
 badge:ConnectionBadge;
 /** Short title: "크레딧·쿼터 부족". */
 title:string;
 /** Why, for this kind of connection. */
 cause:string;
 /** What to do, in order. */
 steps:readonly string[];
 links:readonly GuideLink[];
 actions:readonly FixAction[];
}
export interface FixContext {providerId?:string|undefined;kind?:ConnectionKindId|undefined;label?:string|undefined}

/** Codes of every layer (provider-errors.ts, error-category.ts, provider-health.ts, raw provider codes) folded onto one name. */
const aliases:Record<string,string>={
 insufficient_quota:'provider_billing',billing_error:'provider_billing',quota_exceeded:'provider_billing',credit_balance:'provider_billing',
 rate_limited:'provider_rate_limited',rate_limit_error:'provider_rate_limited',RESOURCE_EXHAUSTED:'provider_rate_limited',usage_limit_reached:'provider_rate_limited',
 auth_failed:'provider_auth',authentication_error:'provider_auth',permission_error:'provider_auth',invalid_api_key:'provider_auth',API_KEY_INVALID:'provider_auth',
 provider_reauthentication_required:'provider_auth',provider_credentials_required:'provider_auth',UNAUTHENTICATED:'provider_auth',
 not_found_error:'provider_not_found',model_not_found:'provider_not_found',model_unavailable:'provider_not_found',NOT_FOUND:'provider_not_found',
 network_error:'provider_network',network:'provider_network',ECONNREFUSED:'provider_network',timeout:'provider_timeout',
 overloaded:'provider_overloaded',overloaded_error:'provider_overloaded',provider_unavailable_transient:'provider_overloaded',api_error:'provider_server_error',
 provider_not_connected:'provider_not_configured',
};
export function normalizeFixCode(code:string|null|undefined):string{
 const value=(code??'').trim();
 return aliases[value]??(value||'provider_error');
}

const link=(label:string,url:string|undefined):GuideLink[]=>url?[{label,url}]:[];

/**
 * What an error means for this connection and how to fix it. The words depend on the kind: `insufficient_quota` on an API key is
 * "charge credit or connect the subscription instead", on a subscription it is "the plan's window is used up".
 */
export function connectionFix(code:string|null|undefined,context:FixContext={}):ConnectionFix{
 const key=normalizeFixCode(code),kind=context.kind??'other',guide=providerGuide(context.providerId),api=guide?.apiKey,sub=guide?.subscription;
 const name=guide?.name??(context.providerId||'공급자');
 const subscriptionExists=Boolean(sub);
 switch(key){
  case 'provider_billing':
   if(kind==='subscription')return {code:key,badge:'quota',title:'구독 한도 소진',
    cause:'이 연결은 구독 로그인입니다. 요금제의 5시간·7일 사용 한도를 다 썼습니다.',
    steps:['연결 카드의 남은 한도에서 초기화 시각을 확인하고 기다리세요.','같은 공급자의 다른 구독 계정을 연결해 두면 자동으로 넘어갑니다.','급하면 API 키 연결을 추가하세요. 구독이 모두 소진됐을 때만 대체로 쓰입니다.'],
    links:[...link('구독 사용량 보기',sub?.usageUrl)],actions:['wait','test']};
   return {code:key,badge:'quota',title:'크레딧·쿼터 부족',
    cause:(kind==='api'?'이 연결은 API 키(종량제)입니다. ':'')+name+' API 계정에 남은 크레딧이 없거나 월 사용 한도에 걸렸습니다.'+(subscriptionExists?' ChatGPT·Claude 구독이 있어도 API 크레딧은 따로 충전해야 합니다.':''),
    steps:[api?.billingUrl?'결제 페이지에서 크레딧을 충전하거나 결제 수단을 등록하세요.':'공급자 콘솔에서 결제·크레딧을 확인하세요.',...api?.limitsUrl?['월 사용 한도(Usage limits)가 낮게 잡혀 있지 않은지 확인하세요.']:[],
     ...subscriptionExists?['또는 구독 로그인 연결을 추가하세요. 구독이 있으면 API 키보다 먼저 쓰입니다.']:[],'충전한 뒤 "연결 시험"으로 다시 확인하세요.'],
    links:[...link('결제·크레딧 페이지',api?.billingUrl),...link('사용 한도 설정',api?.limitsUrl)],actions:subscriptionExists?['billing','add_subscription','test']:['billing','test']};
  case 'provider_rate_limited':
   return {code:key,badge:'quota',title:kind==='subscription'?'구독 사용 한도 도달':'요청 속도 제한',
    cause:kind==='subscription'?'이 구독 계정의 5시간 또는 7일 한도에 도달했습니다.':'짧은 시간에 요청이 몰려 분당 요청·토큰 한도(rate limit)에 걸렸습니다.',
    steps:kind==='subscription'?['초기화 시각까지 기다리면 다시 쓰입니다. 그 사이엔 다른 계정이 대신합니다.','계정을 하나 더 연결하면 번갈아 씁니다.']:['잠시 뒤 다시 시도하세요. AgentOS가 다른 계정으로 자동으로 넘깁니다.','자주 걸리면 공급자 콘솔에서 사용 등급(tier)을 올리세요.'],
    links:kind==='subscription'?link('구독 사용량 보기',sub?.usageUrl):link('사용 한도 설정',api?.limitsUrl),actions:['wait','test']};
  case 'provider_auth':
   if(kind==='subscription')return {code:key,badge:'auth',title:'다시 로그인 필요',
    cause:'이 구독 로그인이 만료됐거나 공급자가 거부했습니다(비밀번호 변경, 로그아웃, 다른 기기에서 같은 토큰을 갱신함 등).',
    steps:['연결 카드의 "다시 로그인"을 누르고 같은 계정으로 로그인하세요. 연결 id와 설정은 그대로 유지됩니다.','로그인 후 "연결 시험"으로 확인하세요.'],links:[],actions:['relogin','test']};
   return {code:key,badge:'auth',title:kind==='api'?'API 키 거부됨':'인증 실패',
    cause:kind==='api'?'API 키가 틀렸거나 삭제·만료됐거나, 이 모델·API에 쓸 권한이 없습니다.':'저장된 인증 정보를 공급자가 받아들이지 않았습니다.',
    steps:kind==='api'?['키 발급 페이지에서 키가 살아 있는지 확인하고, 없으면 새 키를 만드세요.','연결 카드의 "새 키로 교체"로 새 키를 붙여넣으세요.','키에 권한 제한(Restricted)이 있으면 Model 권한을 켜세요.']:['연결 카드의 "다시 연결"로 인증을 새로 하세요.'],
    links:link('API 키 페이지',api?.keyUrl),actions:kind==='api'?['new_key','test']:['relogin','test']};
  case 'provider_not_found':
   return {code:key,badge:'model',title:'모델을 쓸 수 없음',
    cause:'고른 모델이 이 계정에 없습니다. 요금제에 포함되지 않았거나 이름이 바뀌었거나 공급자가 내렸습니다.',
    steps:['연결 카드의 "모델 목록 갱신"을 누르면 이 계정이 지금 쓸 수 있는 모델 목록이 나옵니다.','에이전트 설정·채팅 모델 선택에서 목록에 있는 모델로 바꾸세요.'],links:[],actions:['refresh_models','test']};
  case 'runtime_identity_mismatch':
   return {code:key,badge:'model',title:'모델 정보 불일치',
    cause:'선택한 모델과 공급자가 실제로 답한 모델(이름·API 종류)이 달라 AgentOS가 응답을 멈췄습니다. 공급자가 모델을 바꿨거나 저장된 모델 정보가 오래됐을 때 생깁니다.',
    steps:['연결 카드의 "모델 목록 갱신"을 누르세요.','채팅·에이전트에서 모델을 다시 고르고 새 대화로 시작하세요.','계속되면 다른 모델로 바꾸고 이 오류 문구와 함께 알려 주세요.'],links:[],actions:['refresh_models']};
  case 'provider_network':
   if(kind==='local')return {code:key,badge:'error',title:'로컬 서버에 연결 안 됨',
    cause:'모델 서버(Ollama·LM Studio 등)가 꺼져 있거나 주소·포트가 다릅니다.',
    steps:['Ollama 앱이나 LM Studio의 서버(Start Server)가 켜져 있는지 확인하세요.','주소가 맞는지 확인하세요: Ollama http://127.0.0.1:11434 (/v1 없이), LM Studio http://127.0.0.1:1234/v1.','켠 뒤 "연결 시험"을 누르세요.'],
    links:link('설치 페이지',guide?.local?.downloadUrl),actions:['check_server','test']};
   return {code:key,badge:'error',title:'네트워크 문제',cause:'공급자 서버에 닿지 못했습니다(인터넷 끊김, 방화벽, 프록시).',steps:['인터넷 연결을 확인하고 잠시 뒤 다시 시도하세요.'],links:[],actions:['retry','test']};
  case 'provider_timeout':
   return {code:key,badge:'error',title:'응답 시간 초과',cause:kind==='local'?'로컬 모델이 너무 느리거나 처음 불러오는 중입니다.':'공급자가 오래 답하지 않았습니다.',steps:kind==='local'?['더 작은 모델을 쓰거나, 모델을 미리 한 번 실행해 메모리에 올려 두세요.']:['다시 시도하면 대개 됩니다.'],links:[],actions:['retry']};
  case 'provider_overloaded':case 'provider_server_error':
   return {code:key,badge:'error',title:'공급자 일시 장애',cause:name+' 쪽 서버가 바쁘거나 오류를 냈습니다. 이 연결의 설정 문제는 아닙니다.',steps:['잠시 뒤 다시 시도하세요. AgentOS가 다른 계정·모델로 자동으로 넘깁니다.'],links:[],actions:['retry']};
  case 'secret_ref_unresolved':
   return {code:key,badge:'auth',title:'키 참조를 읽지 못함',cause:'이 연결은 키 대신 키체인·파일·1Password 참조를 저장했는데, 지금 그 참조를 읽지 못했습니다.',steps:['참조한 키체인 항목·파일이 그대로 있는지 확인하세요.','안 되면 "새 키로 교체"로 키를 다시 붙여넣으세요.'],links:[],actions:['new_key','test']};
  case 'provider_not_configured':
   return {code:key,badge:'off',title:'연결이 끊겨 있음',cause:'이 연결은 해제됐거나 다시 연결하는 중입니다.',steps:['연결 카드의 "다시 연결"을 누르거나 새로 추가하세요.'],links:[],actions:['relogin']};
  case 'provider_invalid_request':case 'provider_request_too_large':
   return {code:key,badge:'error',title:'요청 거부',cause:'공급자가 이번 요청의 형식·크기를 받아들이지 않았습니다. 연결 문제는 아닙니다.',steps:['첨부를 줄이거나 /compact로 대화를 요약한 뒤 다시 보내세요.'],links:[],actions:['retry']};
  default:
   return {code:key,badge:'error',title:'연결 오류',cause:'공급자가 오류를 돌려줬습니다.',steps:['"연결 시험"으로 다시 확인하세요.','계속되면 '+fixPlaces.cli+'로 모든 연결을 점검하세요.'],links:[],actions:['test']};
 }
}

/** The badge of a connection from what is known about it now (status, account check, quarantine, last failure). */
export function connectionBadge(connection:{status:string;account?:{state?:string;usage?:{status?:string}}|undefined;health?:{code:string}|undefined;activity?:{lastOkAt?:string;lastFailure?:{at:string;code:string}}|undefined;verification?:string},kind:ConnectionKindId='other'):ConnectionBadge{
 if(connection.status!=='configured')return 'off';
 if(connection.account?.state==='rejected'||connection.account?.state==='expired')return 'auth';
 if(connection.health)return connectionFix(connection.health.code,{kind}).badge;
 const failure=connection.activity?.lastFailure,okAt=connection.activity?.lastOkAt;
 if(failure&&(!okAt||Date.parse(failure.at)>Date.parse(okAt))){const badge=connectionFix(failure.code,{kind}).badge;if(badge!=='error'||!['provider_overloaded','provider_server_error','provider_timeout','provider_invalid_request','provider_request_too_large'].includes(normalizeFixCode(failure.code)))return badge;}
 if(connection.account?.usage?.status==='rejected')return 'quota';
 if(okAt||connection.verification==='inference_succeeded'||connection.verification==='discovered'||connection.account?.state==='ok')return 'ok';
 return 'unknown';
}

/**
 * The line a failed run's message gets in chats and Discord: which connection, what kind, and where to fix it, e.g.
 * "연결: OpenAI API 키 (API 키) · 이 연결은 API 키(종량제)입니다 … · 고치는 곳: AgentOS 웹 → AI 프로바이더(/model-connections) 또는 `agentos connect --check`".
 * Only for errors the owner fixes on the connection (billing, auth, model, local server); transient ones need no hint.
 */
export function connectionFailureHint(code:string|null|undefined,context:FixContext):string|null{
 const key=normalizeFixCode(code);
 if(!['provider_billing','provider_rate_limited','provider_auth','provider_not_found','runtime_identity_mismatch','secret_ref_unresolved','provider_not_configured'].includes(key)&&!(key==='provider_network'&&context.kind==='local'))return null;
 const fix=connectionFix(key,context);
 const who=context.label?context.label+' ('+kindLabels[context.kind??'other']+')':kindLabels[context.kind??'other']+' 연결';
 const first=fix.steps[0]??'';
 const where=fix.links[0]?' · '+fix.links[0].label+': '+fix.links[0].url:'';
 return '연결: '+who+' · '+fix.title+' — '+fix.cause+' '+first+where+' · 고치는 곳: '+fixPlaces.web+'('+fixPlaces.path+') 또는 `'+fixPlaces.cli+'`';
}

/** The result of `POST /api/model-connections/:id/check` (a live model listing, then one tiny request). */
export interface ConnectionCheckResult {
 ok:boolean;
 /** Where it stopped: the model listing or the short test request. */
 stage:'models'|'inference'|'done';
 models:number;
 /** The model the short request used. */
 model?:string;
 ms?:number;
 code?:string;
 message?:string;
 /** What the provider reported about the plan's limits, when it does (Claude and ChatGPT subscriptions). */
 quota?:{fiveHourLeft?:number;sevenDayLeft?:number;resetsAt?:number};
 checkedAt:string;
}
/** The model a connection check asks one short question: the smallest text model by its name (haiku, mini, nano, flash-lite, flash …), else the cheapest, else the first. */
export function checkModelOrder<T extends {id:string;input?:readonly string[];cost?:{input:number;output:number}}>(models:readonly T[]):T[]{
 const text=models.filter(model=>!model.input||model.input.includes('text'));
 const pool=text.length?text:models;
 const rank=(id:string)=>{const order=[/haiku/i,/nano/i,/mini/i,/flash-?lite|lite/i,/flash/i,/small|ember|luna/i];const index=order.findIndex(pattern=>pattern.test(id));return index<0?order.length:index;};
 return [...pool].sort((a,b)=>rank(a.id)-rank(b.id)||((a.cost?.input??0)+(a.cost?.output??0))-((b.cost?.input??0)+(b.cost?.output??0)));
}
export const pickCheckModel=<T extends {id:string;input?:readonly string[];cost?:{input:number;output:number}}>(models:readonly T[]):T|undefined=>checkModelOrder(models)[0];
/** The check's result in one sentence: "연결됨 · 쓸 수 있는 모델 12개 · 짧은 질문 응답 0.8초 · 5시간 한도 63% 남음". */
export function checkSummary(result:ConnectionCheckResult):string{
 if(!result.ok)return (result.stage==='models'?'연결 실패 (모델 목록 단계)':'연결은 됐지만 실제 호출 실패')+(result.models?' · 모델 '+result.models+'개 확인':'')+(result.message?' — '+result.message:'');
 const parts=['연결됨','쓸 수 있는 모델 '+result.models+'개'];
 if(result.model)parts.push('짧은 질문 응답 '+(result.ms!==undefined?(result.ms/1000).toFixed(1)+'초':'성공')+' ('+result.model+')');
 if(result.quota?.fiveHourLeft!==undefined)parts.push('5시간 한도 '+Math.round(result.quota.fiveHourLeft)+'% 남음');
 if(result.quota?.sevenDayLeft!==undefined)parts.push('7일 한도 '+Math.round(result.quota.sevenDayLeft)+'% 남음');
 return parts.join(' · ');
}

/** How automatic model choice treats connections (native-account-balancer.ts, native-subagent-models.ts), for the wizard's last step. */
export const routingRules:readonly string[]=[
 '구독 먼저: 같은 공급자에 구독과 API 키가 함께 있으면, 구독 계정들 사이에서 먼저 나눠 씁니다(남은 한도·요금제 크기·초기화 시각을 보고 가중치로 분배).',
 'API 키는 대체: 모든 구독이 한도 소진·오류·쉬는 중일 때만 API 키가 일을 받고, 구독 한도가 초기화되면 바로 구독으로 돌아갑니다.',
 '하위 에이전트 자동 선택도 같은 규칙입니다: 구독이 있는 공급자들 중에서 먼저 고르고, 없을 때만 API 키 연결을 씁니다(설정 agent.subagentModels의 api: fallback).',
 '계정별 가중치(0–10, 0 = 다른 계정이 있으면 쓰지 않음)는 설정 models.accountWeights, "마지막에 쓰기"·구독 크기·종료일은 models.accountOptions, 분배 방식은 models.balancer에서 바꿉니다(채팅의 /usages에서 지금 비율 확인). 이 안내는 동작을 바꾸지 않습니다.',
];
