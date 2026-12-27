# 모델 계정 연결하기 (처음 쓰는 분용)

AgentOS의 에이전트는 **여기서 연결한 AI 모델 계정**으로 일합니다. 연결이 하나도 없으면 에이전트가 답하지 못합니다.
이 문서는 처음 연결하는 순서, 프로바이더별로 밖에서 할 일, 자주 나는 오류와 고치는 법을 정리합니다.

- 웹: **AgentOS 웹 → AI 프로바이더** (주소 `/model-connections`, 제어판의 "AI 프로바이더"와 같은 화면)
- 터미널: `agentos connect` (대화형 안내), `agentos connect --check` (모든 연결 진단)

화면과 터미널, 채팅·Discord의 오류 안내는 모두 같은 문구를 씁니다(`packages/contracts/src/model-connection-guide.ts`).

## 1. 무엇을 연결할까? — 세 가지 방식

| 방식 | 비용 | 좋은 점 | 주의할 점 | 이런 분께 |
|---|---|---|---|---|
| **구독 로그인** (추천) | 이미 내는 월 구독료 안에서 (추가 요금 없음) | Claude Pro/Max, ChatGPT Plus/Pro 계정으로 로그인만 하면 됨 | 5시간·7일 사용 한도가 있음. 다 쓰면 초기화까지 기다리거나 다른 계정이 대신함 | 구독을 이미 쓰고 있다면 이것부터 |
| **API 키** | 쓴 만큼 과금 (선불 충전·카드 필요) | 한도가 크고, 구독 로그인이 안 되는 공급자(Gemini·OpenRouter 등)도 연결됨 | **구독과 결제가 별개** — ChatGPT·Claude 구독이 있어도 API 크레딧은 따로 충전해야 함 | 구독이 없거나 한도가 모자랄 때 |
| **내 컴퓨터 (로컬)** | 무료 (이 컴퓨터의 CPU·GPU·메모리) | 대화가 밖으로 나가지 않음 | Ollama·LM Studio를 먼저 설치하고 모델을 받아 둬야 함. 큰 모델보다 느리고 약함 | 인터넷 없이·무료로 쓰고 싶을 때 |

> 가장 흔한 혼동: **ChatGPT Plus/Pro 구독 ≠ OpenAI API 크레딧**, **Claude Pro/Max 구독 ≠ Anthropic API 크레딧**.
> 구독이 있는데 API 키로 연결하면 `insufficient_quota`(크레딧 부족)가 납니다. 구독을 쓰려면 "구독 로그인"으로 연결하세요.

## 2. 연결 순서 (웹)

화면 위에는 **등록된 프로바이더**(연결된 계정이 하나라도 있는 곳), 아래에는 **프로바이더 추가**가 있습니다. 추가할 곳은 이름으로 찾아 고르며, AgentOS가 연결할 방법이 없는 프로바이더와 그 프로바이더에 없는 연결 종류는 나오지 않습니다. 등록된 곳에 계정을 더할 때는 계정 표 위의 **계정 추가**를 누릅니다.

연결이 하나도 없으면 다섯 단계 안내가 바로 열립니다. 위쪽 단계 표시에서 지금 어디인지 보입니다. 프로바이더를 먼저 골랐다면 ③부터 시작합니다.

1. **연결 방식** — 위 세 카드 중 하나를 고릅니다. 고른 방식에 맞는 프로바이더만 다음 목록에 나옵니다.
2. **프로바이더** — 자주 쓰는 곳은 버튼으로, 나머지는 검색으로 고릅니다.
3. **안내·로그인** — 그 프로바이더에서 밖에서 할 일이 번호 순서로 나오고, 발급·결제 페이지 링크가 붙습니다. 그 아래에서 로그인하거나 키를 붙여넣습니다.
4. **연결 시험** — 모델 목록을 묻고, **가장 작은 모델에 짧은 질문 하나**(몇 토큰)를 보내 실제로 답이 오는지 확인합니다.
   결과는 사람 말로 나옵니다: `연결됨 · 쓸 수 있는 모델 12개 · 짧은 질문 응답 0.8초 (모델) · 5시간 한도 63% 남음`.
   실패하면 원인과 해결 방법(아래 6장)이 그 자리에 나옵니다. "모델 목록만 확인"은 질문을 보내지 않습니다.
5. **다음 할 일** — 이름 정하기, **기본 모델로 지정**(에이전트가 꺼져 있으면 함께 켬), 자동 선택에서의 순서 설명.

## 3. 프로바이더별 절차

### ChatGPT · OpenAI

**구독 로그인 (ChatGPT Plus · Pro · Business)**

1. "기기 코드로 로그인 (권장)"을 누르면 OpenAI 주소와 코드가 나옵니다.
2. 그 주소를 아무 기기의 브라우저에서 열고 ChatGPT 구독 계정으로 로그인한 뒤 코드를 입력·승인합니다.
3. 이 화면으로 돌아오면 몇 초 안에 "공급자 구성 완료"로 바뀌고 연결 시험 단계로 넘어갑니다.
   바뀌지 않으면 "인증 취소" 후 다시 시작하세요(코드는 약 15분 유효).
   "브라우저로 로그인"은 AgentOS가 도는 Mac에서 이 화면을 열었을 때만 쓰세요.

사용량: https://chatgpt.com/codex/settings/usage

**API 키 (종량제)**

1. https://platform.openai.com 에 로그인합니다(ChatGPT와 같은 계정이어도 결제는 따로).
2. Settings → Billing(https://platform.openai.com/settings/organization/billing/overview)에서 결제 수단을 등록하고 크레딧을 충전합니다(최소 $5).
3. API keys(https://platform.openai.com/api-keys)에서 "Create new secret key" → 키(`sk-proj-…`, 약 160자)를 복사합니다. 키는 이때 한 번만 보입니다.
4. AgentOS의 API 키 칸에 붙여넣고 연결 → 연결 시험.

### Claude (Anthropic)

**구독 로그인 (Pro · Max 5x/20x · Team · Enterprise)**

1. "Claude 계정으로 로그인 (권장)"을 누르면 Anthropic 로그인 페이지 링크가 나옵니다.
2. 구독 계정으로 로그인하고 승인하면 화면에 코드가 나옵니다.
3. 코드를 복사해 입력칸에 붙여넣고 "연결". 요금제(Max 20x 등)와 이메일이 연결에 붙습니다.

같은 이메일의 개인 구독과 Team 구독도 조직이 다르면 별도 연결로 저장됩니다. 기존 OAuth 연결에 다시 로그인하려면 같은 Claude 계정과 조직을 선택하세요. 예전 OAuth 연결은 이전 Anthropic 응답에서 기록한 조직과 저장된 계정이 새 로그인과 모두 일치할 때만 같은 연결로 갱신합니다. 연결을 지정하지 않고 로그인해도 두 값이 정확히 일치하면 기존 연결을 사용하며, 고정 설정·선택 가중치·사용 한도 기록이 유지됩니다. 이메일이나 이름으로 조직을 추정하지 않습니다. 조직을 확인할 수 없는 이전 연결은 덮어쓰지 않으므로, 새 연결을 추가하고 에이전트 설정에서 사용할 연결을 선택하세요.

브라우저 로그인이 어려우면 접힌 "구독 토큰(setup-token)" 안내를 따르세요(요금제는 "플랜 확인 불가"로 표시됨).
사용량: https://claude.ai/settings/usage

**API 키**: https://console.anthropic.com 의 Billing에서 크레딧 구매 → Settings → API keys에서 키(`sk-ant-api…`) 생성 → 붙여넣기.
`sk-ant-oat…`로 시작하는 것은 API 키가 아니라 구독 토큰입니다(화면이 알려 줍니다).

### Gemini (Google)

Google 구독(AI Pro·Ultra) 계정 로그인은 약관상 다른 앱에서 쓸 수 없어 **API 키로만** 연결합니다.

1. https://aistudio.google.com/apikey 에서 "Create API key" → 키(`AIza…`, 39자) 복사.
2. (선택) 큰 모델이 필요하면 키의 프로젝트에 결제 계정이나 AI Pro·Ultra 월 크레딧을 연결합니다. 무료 키는 작은 모델·낮은 한도입니다.
3. 붙여넣고 연결 → 연결 시험.

### OpenRouter · Meta Muse · Grok · Groq · Mistral · DeepSeek

모두 API 키 방식입니다. 화면의 ③ 단계에 각자의 발급 주소·키 모양·결제 필요 여부가 나옵니다.

| 프로바이더 | 키 발급 | 키 모양 | 결제 |
|---|---|---|---|
| OpenRouter | https://openrouter.ai/settings/keys | `sk-or-v1-…` | 선불 크레딧(0이면 `:free` 모델만) |
| Meta Muse | https://dev.meta.ai/docs/authentication | `LLM_…` | 종량제, 결제 수단 먼저(팀 관리자) |
| Grok (xAI) | https://console.x.ai | `xai-…` | 크레딧 충전 |
| Groq | https://console.groq.com/keys | `gsk_…` | 무료 등급으로 시작 가능 |
| Mistral | https://console.mistral.ai/api-keys | 영문·숫자 32자 | 요금제 선택 필요 |
| DeepSeek | https://platform.deepseek.com/api_keys | `sk-…` | 선불 충전(0이면 402) |

### 로컬: Ollama · LM Studio

**Ollama**

1. https://ollama.com/download 에서 설치하고 실행합니다(메뉴 막대에 아이콘).
2. 터미널에서 모델을 받습니다: `ollama pull qwen3:8b` (도구 호출이 되는 모델).
3. 서버 주소 `http://127.0.0.1:11434` 그대로 "로컬 서버 연결". **`/v1`을 붙이지 마세요**(도구 호출이 깨집니다).

**LM Studio**

1. https://lmstudio.ai 에서 설치하고 Discover 탭에서 모델을 받습니다.
2. Developer 탭에서 모델을 불러오고 "Start Server"(기본 1234 포트).
3. 주소 `http://127.0.0.1:1234/v1` 그대로 "로컬 서버 연결".

vLLM·SGLang·llama.cpp·LiteLLM도 로컬 탭에 기본 주소가 채워져 있습니다. 그 밖의 OpenAI 호환 서버는 "고급: 클라우드·로컬 프로바이더"의 custom으로 연결합니다.

## 4. 터미널: `agentos connect`

```sh
agentos connect                    # 대화형: 연결 방식 → 프로바이더 → 할 일·링크 → (API 키면) 바로 연결 → 시험
agentos connect --provider openai  # 그 프로바이더의 안내만 (구독·API 키 모두)
agentos connect --check            # 모든 연결 진단 표 (실패가 있으면 종료 코드 1)
agentos connect --check --json     # 같은 내용을 JSON으로 (badge, check, fix 포함)
agentos connect --check --no-inference   # 모델 목록만 확인 (질문 안 보냄)
```

API 키는 명령줄 인수로 받지 않습니다(`ps`·셸 기록에 남기 때문). 키를 파일에 저장하고 `chmod 600` 한 뒤 그 경로를 입력하세요.
내부적으로 `agentos model add --provider ID --key-file FILE --default`를 실행합니다. 구독 로그인과 로컬 서버는 브라우저·서버 확인이
필요해 웹 화면 주소(`…/model-connections?provider=openai&mode=subscription`)를 알려 줍니다.

`--check` 출력 예:

```
이름                 종류                상태      결과
--------------------------------------------------------------------------------------------
내 OpenAI 키         API 키 · openai     한도 소진  연결은 됐지만 실제 호출 실패 · 모델 30개 확인 — …
Claude 구독          구독 · anthropic    정상      연결됨 · 쓸 수 있는 모델 5개 · 짧은 질문 응답 0.6초 · 5시간 한도 80% 남음

■ 내 OpenAI 키 — 크레딧·쿼터 부족 (provider_billing)
  원인: 이 연결은 API 키(종량제)입니다. OpenAI API 계정에 남은 크레딧이 없거나 … 구독이 있어도 API 크레딧은 따로 충전해야 합니다.
  1. 결제 페이지에서 크레딧을 충전하거나 결제 수단을 등록하세요.
  …
  결제·크레딧 페이지: https://platform.openai.com/settings/organization/billing/overview
```

## 5. 연결 목록의 상태 배지

| 배지 | 뜻 |
|---|---|
| 정상 | 최근 요청이나 연결 시험이 성공했습니다 |
| 한도 소진 | 크레딧·쿼터 부족(API 키) 또는 구독 5시간·7일 한도 도달 |
| 인증 필요 | 로그인 만료·키 거부. 카드의 "다시 로그인"/"새 키로 교체" |
| 모델 문제 | 고른 모델을 이 계정에서 쓸 수 없음. "모델 목록 갱신" |
| 오류 | 그 밖의 연결 문제 |
| 확인 전 | AgentOS가 켜진 뒤 아직 이 연결로 요청한 적이 없음. "연결 시험"을 누르세요 |
| 연결 해제됨 | 해제했거나 다시 연결하는 중 |

등록된 프로바이더를 고르면 계정이 표로 나옵니다: 계정, 종류·요금제, 상태, 남은 한도(기간마다 막대와 현지 초기화 시각), 토큰·비용, 마지막 확인, 작업. 다시 로그인·모델 목록·이름 바꾸기·연결 해제·초기화권·큰 그래프는 행의 **상세**에 있습니다. 읽지 못한 값은 0이 아니라 "알 수 없음"이나 "기록 없음"으로 표시합니다. 해제된 연결은 화면에 나오지 않고 세지도 않습니다(저장된 데이터는 그대로입니다).

표에는 **마지막 성공 / 마지막 실패 시각**(원인)이 함께 나옵니다. 이 기록은 메모리에만 있어 AgentOS를 다시 시작하면 "확인 전"부터 시작합니다.
문제가 있는 계정 아래에는 "해결 방법 보기"가 붙고, 열면 원인·해결 순서·링크·버튼("다시 로그인", "새 키로 교체", "구독 로그인 연결 추가", "모델 목록 갱신", "연결 시험")이 나옵니다.

## 6. 자주 나는 오류

| 오류 (코드) | 연결 종류 | 원인 | 해결 |
|---|---|---|---|
| `insufficient_quota`, `credit balance too low`, 402 (`provider_billing`) | API 키 | API 계정 크레딧 0 또는 월 사용 한도 | 결제 페이지에서 충전/결제 수단 등록 → 연결 시험. **구독이 있으면 구독 로그인 연결을 추가**(구독이 먼저 쓰임) |
| 같은 코드 | 구독 | 요금제의 5시간·7일 한도 소진 | 카드의 초기화 시각까지 대기, 다른 구독 계정 추가, 급하면 API 키 추가(대체로만 쓰임) |
| 429 rate limit (`provider_rate_limited`) | 모두 | 짧은 시간 요청 집중 / 구독 창 한도 | 종류에 따라 기다렸다 다시 보내거나 다른 계정으로 넘어감([rate-limits.md](rate-limits.md)). 자주 나면 등급(tier) 올리기 |
| 401·403, `invalid_api_key`, `API_KEY_INVALID` (`provider_auth`) | API 키 | 키가 틀림·삭제·만료, 권한 제한 | 발급 페이지에서 확인 → 카드의 "새 키로 교체" |
| OAuth token expired, 다시 로그인 필요 | 구독 | 로그인 만료·비밀번호 변경·다른 기기에서 같은 토큰 갱신 | 카드의 "다시 로그인"(연결 id·설정 유지) |
| `model_not_found`, 404 (`provider_not_found`) | 모두 | 요금제에 없는 모델·이름 변경 | "모델 목록 갱신" → 목록에 있는 모델로 다시 고르기 |
| `Host stream differs from the selected model specification` (`runtime_identity_mismatch`) | 모두 | 선택한 모델과 공급자가 실제로 답한 모델(이름·API 종류)이 다름 — 저장된 모델 정보가 오래됨 | 그 연결의 "모델 목록 갱신" → 채팅에서 모델 다시 고르기 → 새 대화. 오류 문구에 어떤 값이 달랐는지 나옵니다 |
| ECONNREFUSED (`provider_network`) | 로컬 | Ollama·LM Studio 서버가 꺼짐, 주소·포트 다름 | 서버 켜기, Ollama는 `/v1` 없이 → 연결 시험 |
| 키 참조를 읽지 못함 (`secret_ref_unresolved`) | API 키(참조) | 키체인·파일·1Password 항목이 없어짐 | 항목 확인, 안 되면 "새 키로 교체" |
| 과부하·서버 오류·시간 초과 | 모두 | 공급자 쪽 일시 장애 | 다시 시도. 자동으로 다른 계정·모델로 넘어감 |

### 채팅·Discord에서 실패했을 때

연결 문제로 실패한 실행의 메시지에는 둘째 줄에 **어느 연결(이름·종류)**인지와 **고치는 곳**이 붙습니다. 예:

```
에이전트 실행 실패: 모델 공급자 오류: OpenAI: 크레딧·쿼터가 부족합니다 (429 insufficient_quota) — 공급자 콘솔에서 결제·쿼터를 확인하세요. [provider_billing · …]
연결: 내 OpenAI 키 (API 키) · 크레딧·쿼터 부족 — 이 연결은 API 키(종량제)입니다. … · 결제·크레딧 페이지: https://… · 고치는 곳: AgentOS 웹 → AI 프로바이더(/model-connections) 또는 `agentos connect --check`
```

과부하·시간 초과처럼 잠깐 지나가는 오류에는 이 줄을 붙이지 않습니다.

## 7. 연결이 여러 개일 때 — 자동 선택 규칙

이 안내는 규칙을 **설명만** 합니다. 동작은 `apps/control/src/native-account-balancer.ts`, `native-subagent-models.ts`가 정하며 바꾸지 않았습니다
([계정 분배](account-load-balancing.md) 참고).

- **구독 먼저**: 같은 공급자에 구독과 API 키가 함께 있으면 구독 계정들 사이에서 먼저 나눠 씁니다(남은 한도·요금제 크기·초기화 시각을 보고 가중치로 분배).
- **API 키는 대체**: 모든 구독이 한도 소진·오류·쉬는 중일 때만 API 키가 일을 받고, 구독 한도가 초기화되면 바로 구독으로 돌아갑니다. 구독이 없는 공급자라면 API 키가 바로 쓰입니다.
- **하위 에이전트 자동 선택**도 같은 규칙입니다: 구독이 있는 공급자들 중에서 먼저 고르고, 없을 때만 API 키 연결을 씁니다(설정 `agent.subagentModels`의 `api: fallback`).
- 계정별 가중치(0–10, 0 = 다른 계정이 있으면 쓰지 않음)는 설정 `models.accountWeights`, "마지막에 쓰기"(`tier: last`)·구독 크기·종료일은 `models.accountOptions`, 분배 방식은 `models.balancer`. 지금 비율은 채팅의 `/usages`에서 봅니다.
- 로컬 연결은 API 키와 같은 대체 계층입니다. 직접 기본 모델로 고르면 항상 그 서버를 씁니다.

## 8. 연결 시험이 하는 일

`POST /api/model-connections/:id/check` (터미널: `POST /api/cli/model-connections/:id/check`)

1. 공급자에 모델 목록을 묻습니다(목록이 비면 여기서 실패 — 로컬이면 모델을 먼저 받으세요).
2. 가장 작은 텍스트 모델(haiku → nano → mini → flash-lite → flash → 가장 싼 것)에 "OK" 한 단어를 요청합니다(최대 32토큰, 추론 모델은 최소 강도).
   계정에 없는 모델이면 다음 후보로 넘어가 최대 3개까지 시도합니다. 90초 안에 답이 없으면 시간 초과.
3. Claude·ChatGPT 구독이면 5시간·7일 한도를 함께 읽습니다.

성공·실패는 연결 목록의 마지막 성공/실패에 기록됩니다. 크레딧 부족처럼 설정 문제가 아닌 실패는 연결을 잠시 제외(격리)하지 않습니다.

### API 연결의 사용량과 비용

계정 표는 최근 24시간과 7일, 메뉴바 한도 팝오버는 최근 24시간 동안 **이 AgentOS가 기록한** 요청을 연결 ID별로 집계해 토큰을 표시합니다. 추정 비용은 API 키 연결에만 나오고, 구독에는 금액을 쓰지 않습니다. 입력·출력·캐시 읽기·쓰기 내역은 행의 **상세**에 나옵니다. 가격을 모르는 요청은 비용에서 제외하며, 추정 비용을 실제 청구액이나 남은 크레딧으로 표시하지 않습니다. 개인·팀·프로젝트 범위에서 다른 앱이 사용한 양은 공급자의 공식 보고에서 확인해야 합니다.

공급자별 외부 보고 범위는 다릅니다. [OpenAI Usage·Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage)는 조직 또는 프로젝트, [Anthropic Usage·Cost](https://platform.claude.com/docs/en/manage-claude/usage-cost-api)는 조직 또는 워크스페이스 범위입니다. 일반 추론 키와는 별도 권한이 필요합니다. [Google Cloud Billing 내보내기](https://cloud.google.com/billing/docs/how-to/export-data-bigquery)는 결제 계정·프로젝트 비용과 적용 크레딧을 보고하지만, Gemini API 키별 사용량이나 남은 선불 잔액과 같지 않습니다. [Ollama Cloud 사용량](https://docs.ollama.com/api/cloud-usage)과 [잔액](https://docs.ollama.com/api/balance)은 계정 또는 팀 기준입니다. 지원하지 않거나 확인하지 못한 잔액은 0으로 표시하지 않습니다.

OpenAI 계정 표 아래의 **조직·프로젝트 사용량 보고**에서 소유자가 관리자 키의 SecretRef를 등록하고 수동으로 조회할 수 있습니다. 프로젝트 ID를 비우면 조직 전체이며, 선택하면 해당 프로젝트를 조회합니다. 토큰 보고는 Completions 집계에 한정됩니다. 설정·조회 계약과 제한은 [OpenAI 보고 API](openai-provider-billing.md)를 참고하세요. Anthropic에서는 별도 관리자 키 참조로 조직 전체 Messages 토큰과 공급자 보고 비용을 조회할 수 있습니다. 이 연동은 기존 Usage·Cost API를 사용하며 잔여 크레딧은 제공하지 않습니다. Ollama에서는 별도 Cloud API 키 참조로 Cloud 사용량과 기본 제공·구매 크레딧 잔액을 수동 조회합니다. 로컬 Ollama에는 적용하지 않습니다. Gemini 탭에서는 사전 설정한 BigQuery 결제 보고 뷰를 수동 조회해 통화별 비용과 적용 크레딧을 볼 수 있습니다. [소유자 설정 및 조회 범위](gemini-billing-export.md)를 참고하세요.

## ChatGPT에서 GPT-6.3 Astra 확인

- **확인됨**: 해당 로그인으로 조회한 Codex 목록에 모델이 있거나 실제 요청에 성공했습니다. 그 연결에서 직접 및 자동 선택이 가능합니다.
- **미확인**: 아직 어느 쪽인지 모릅니다. 고정된 플러그인은 Codex 목록을 클라이언트 버전 `0.160.0`으로 조회합니다. 모델이 안 나온다고 이 구독에 없다고 판단하지 않습니다.
- **거부됨**: 해당 로그인에서 실제 요청에 대해 ChatGPT가 모델 접근을 거부했습니다. 24시간 동안 기록하며 성공 또는 새 로그인으로 지웁니다. 한도·네트워크·로그인 오류로는 상태가 바뀌지 않습니다.

**AI 프로바이더 → ChatGPT 계정 → 상세 → 사용 가능한지 확인**에서 해당 로그인의 평소 Codex 경로로 짧은 요청을 한 건 보냅니다. **구독 한도를 조금 사용합니다.** 터미널은 `agentos model list`에서 연결 ID를 찾고 `agentos model check <연결ID>`를 실행합니다. TUI는 `/model-check <연결ID>`를 씁니다. 대화 모델 선택기 또는 `/model <연결ID>/gpt-6.3-astra`에서 미확인 모델을 직접 선택할 때도 같은 확인을 한 번 합니다. 확인된 경우에만 선택을 저장하며 백그라운드에서 확인하거나 자동 반복하지 않습니다. 다른 계정·API 키로 확인 요청을 넘기지 않습니다. API를 사용하려면 별도 과금 표시가 있는 API 연결을 직접 선택하세요.
