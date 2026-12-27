# LLM 라우터 (OpenAI·Anthropic 호환 API)

AgentOS 공개 주소(예: `https://agentos.example.com`)에서 **소유자가 발급한 API 토큰**을 가진 사용자가 OpenAI SDK나 Anthropic SDK로
AI 모델을 쓰게 하는 기능입니다. 요청은 소유자의 **API 키 연결**들에 나눠 보내집니다(로드 밸런싱·장애 전환).

> **구독 로그인은 절대 쓰지 않습니다.** Claude Max/Pro, ChatGPT/Codex 같은 구독 로그인(OAuth·setup token)은 라우터 후보가 아니고
> 목록에도 나오지 않으며, 그 모델을 지정하면 403입니다 — 개인 구독을 다른 사용자에게 API로 내주는 것은 공급자 이용약관 위반이기 때문입니다.

코드: `apps/control/src/llm-router.ts`(후보·가중치·장애 전환), `llm-wire.ts`(형식 변환), `openai-compat-routes.ts`(경로),
`api-tokens.ts`(토큰·한도·사용량·라우터 설정). 화면: 설정 → API 토큰.

## 경로

| 경로 | 형식 | 설명 |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI | 스트리밍(`stream:true`, `stream_options.include_usage`), tools/`tool_calls`/role `tool`, 이미지(base64 data URL). `model:"agentos"`는 소유자의 에이전트(범위 agent). |
| `POST /v1/messages` | Anthropic | 비스트리밍·SSE(`message_start` → `content_block_start/delta/stop` … → `message_delta` → `message_stop`), `system` 문자열/블록, text·image(base64)·`tool_use`·`tool_result`, `stop_sequences`, `temperature`. |
| `POST /v1/messages/count_tokens` | Anthropic | **근사값**(약 3.5자/토큰 + 이미지당 1,600, 도구 스키마 포함). 응답 헤더 `x-agentos-estimate: approximate`. 공급자에 묻지 않습니다. |
| `GET /v1/models` | 둘 다 | `anthropic-version` 또는 `x-api-key` 헤더가 있으면 Anthropic 형식(`{data:[{type:"model",id,display_name,created_at}],has_more,first_id,last_id}`), 아니면 OpenAI 형식. |

인증: `Authorization: Bearer aos_api_…` 또는 `x-api-key: aos_api_…`(둘 다 보내면 같아야 함). 오류 형식은 각 형식을 따릅니다:
OpenAI `{error:{message,type,param,code}}`, Anthropic `{type:"error",error:{type,message}}`.

범위 밖(이번 버전): `POST /v1/responses`(OpenAI Responses API), Anthropic 서버 도구(web_search 등)·`document` 블록·URL 이미지,
강제 tool choice(OpenAI `required`/특정 함수, Anthropic `any`/`tool` → 400), thinking 블록 반환(Anthropic `thinking`은 추론 강도로만
전달, 응답에는 넣지 않음), `top_p`·`top_k`·penalty·`seed`(받되 무시 — 호스트 스트림 옵션에 그 필드가 없음), `n>1`, JSON 모드.

## 모델 이름 → 후보

| 이름 | 후보 |
|---|---|
| `<연결 UUID>/<모델>` | 그 연결만 (분산 없음) |
| `<모델>` (예 `claude-sonnet-4-5`) | 그 모델 id를 내주는 **모든 API 키 연결**(여러 계정·공급자) |
| `<공급자>/<모델>` (예 `anthropic/claude-sonnet-4-5`) | 위와 같되 그 공급자 연결만 |
| 별칭 | 소유자 표(설정 → API 토큰 → LLM 라우터) 또는 기본 별칭 → 대상을 위 규칙으로 해석 |

기본 별칭: `auto` = `anthropic/*sonnet*,openai/gpt-*,google/gemini-*,*`, `claude-opus|sonnet|haiku` = `anthropic/*opus*` 등,
`gpt` = `openai/gpt-*`, `gemini` = `google/gemini-*`. 대상의 `*`는 패턴(맞는 것 중 **가장 최신** 모델, `compareModels` 순서),
쉼표는 대체 목록(앞에서부터 처음 맞는 것). 소유자가 같은 이름을 저장하면 기본값을 덮어씁니다.

## 고르는 법 (요청 단위, 스티키 없음)

```
w = 수동 × 플랜 × 남은한도 × 긴급도 × 건강 × 부하      (native-account-balancer.ts accountWeights)
```

API 키는 한도 창 정보가 없어 남은한도 0.5·긴급도 1로 같고, 실제로 갈리는 것은
- **수동 가중치** 0–10: 라우터 전용 설정 → 없으면 에이전트 계정 가중치(`models.accountWeights`) → 기본 1. 0이면 다른 후보가 있는 한 안 씀.
- **건강**: 라우터에서 최근 10분 오류(한도 오류 제외)와 첫 토큰 지연(EWMA).
- **부하**: 그 연결에서 진행 중인 라우터 요청 수.
- **차단**: 429 뒤 쿨링(종류별 규칙은 [rate-limits.md](rate-limits.md), 에이전트의 balancer와 **공유**. 순간 제한은 그 모델만 쉼), 연결 고장 격리(provider-health.ts).

열린 후보 사이에서 **부드러운 가중 라운드로빈**(nginx 방식)으로 고릅니다 — 결정적이라 가중치 2:1:1이면 정확히 50/25/25%.
모든 후보가 차단이면 가장 빨리 풀리는 후보를 시도합니다.

## 장애 전환

- 첫 출력 이벤트 **전**에 429·쿼터·과부하·5xx·타임아웃·네트워크 오류·키 거부·연결 미구성이면 다음 후보로(최대 3번 전환).
  429/쿼터면 그 연결을 쿨링으로 기록합니다. 400(잘못된 요청)·컨텍스트 초과·콘텐츠 정책은 전환 없이 바로 돌려줍니다.
- 출력이 시작된 **뒤**에는 전환하지 않습니다. 스트림은 오류 이벤트(OpenAI `data: {"error":…}`, Anthropic `event: error`)로 끝납니다.
- 모든 후보가 실패하면 마지막 오류: 429(`retry-after` = 가장 빨리 풀리는 후보), 529 과부하, 502 그 밖.
- 응답 헤더: `x-agentos-route: r-<해시 10자>`(연결 id의 해시 — 계정 이메일·키·라벨 노출 없음, 설정 앱의 "경로 ID"와 같음),
  전환이 있었으면 `x-agentos-failovers: <횟수>`.

## 형식 변환

두 형식 모두 중립 요청(`RouterRequest`)으로 읽은 뒤 호스트의 `ModelStreamRequest`(pi-ai Context: systemPrompt, user/assistant/
toolResult 메시지, tools)로 공급자 워커에 보냅니다. 워커가 공급자 고유 프로토콜로 말하고, 돌아온 pi-ai 이벤트를 호출자의 형식으로
씁니다. 그래서 **Anthropic 형식 요청을 OpenAI 연결로**, 그 반대로도 보낼 수 있습니다.

| OpenAI | 중립 | Anthropic |
|---|---|---|
| system/developer 메시지 | system | `system`(문자열·text 블록) |
| user text / `image_url`(data URL) | user parts | user text / image(base64 source) |
| assistant `content` + `tool_calls` | assistant text + toolCalls | assistant text / `tool_use` |
| role `tool` (`tool_call_id`) | tool result | user `tool_result`(`tool_use_id`) |
| `tools[].function` | tools {name,description,parameters} | `tools[]` {name,description,input_schema} |
| `max_(completion_)tokens`, `temperature`, `stop`, `reasoning_effort` | | `max_tokens`, `temperature`, `stop_sequences`, `thinking` |
| finish `stop`/`length`/`tool_calls` | | stop_reason `end_turn`/`max_tokens`/`tool_use`/`stop_sequence` |

정지 시퀀스는 라우터가 직접 적용합니다(출력을 첫 일치에서 자르고 공급자 요청을 멈춤; 스트림에서는 일치할 수 있는 꼬리를 잠깐 붙잡아 둠).

## 사용자 = 토큰

토큰마다(설정 → API 토큰 → 편집, `PATCH /api/api-tokens/:id`):
- **허용 모델**(없으면 전체): 요청 이름·해석된 모델 id·`<공급자>/<모델>` 중 하나가 맞으면 허용, `*` 패턴 가능. 목록(`/v1/models`)도 걸러짐.
- **분당 요청 한도**(기존), **일일 토큰 한도**(입력+출력, 한국 시간 자정 리셋, 넘으면 429 `daily_token_limit_exceeded`).
- **사용량**: 최근 7일(요청·토큰, 기존 사용량 기록)과 라우터 누적(입력/출력 토큰, 요청 수, 마지막 사용, 공급자별, 오늘) —
  `private/api-tokens.json`의 토큰 레코드 `counters`(메모리에 즉시, 파일에는 5초마다 모아서 기록).
- 동시 실행: 토큰당 2, 전체 6(기존).

저장 파일은 하위 호환입니다(새 필드 `allowedModels`·`dailyTokenLimit`·`counters`·`router`는 선택). 단, 새 필드가 들어간 파일을
라우터 이전 버전이 읽으면 strict 스키마라 실패합니다 — 다운그레이드할 때 주의.

## 공개 주소에서 쓰기

1. 설정 → 원격 접속에서 공개 주소(Caddy·Cloudflare Tunnel 등)를 준비합니다.
2. 설정 → API 토큰 → "그 밖의 프록시(LAN·공개 인터넷)에서 온 요청 허용"을 켭니다(소유자 확인 필요, 기본 꺼짐).
   tailnet(Tailscale Serve)은 기본 허용, 이 Mac(127.0.0.1)은 항상 허용.
3. 범위 `models`(또는 `both`), 만료·허용 모델·한도를 둔 토큰을 발급해 사용자에게 줍니다.

공개 경로 제약(확인한 것):
- `infra/Caddyfile`: `request_body { max_size 1MB }` — **요청 본문 1 MB 제한**. AgentOS 자체 한도는 12 MiB지만 Caddy를 거치면
  1 MB를 넘는 요청(큰 base64 이미지, 아주 긴 대화)은 Caddy가 413으로 막습니다. 필요하면 Caddyfile에서 `/v1/*`에 한해 늘리세요.
- Caddy `reverse_proxy … flush_interval -1`: SSE를 버퍼링 없이 흘려보냅니다. 같은 사이트의 `encode zstd gzip`이 SSE 응답을
  압축하면서 지연시키는지는 실제 공개 주소에서 확인하지 못했습니다 — 스트림이 끝에 몰려 오면 Caddyfile에서 `/v1/*`를 encode에서
  빼세요(`@sse path /v1/*` 등).
- `infra/haproxy-agent-os.cfg`(LAN): `timeout client/server 1h`, `maxconn 128` — 긴 스트림도 1시간까지.
- `/api/owner/bootstrap` 등 로컬 전용 경로는 Caddy가 404로 막고, `/v1/*`는 막지 않습니다.
- 서버는 15초마다 SSE 주석(`: keepalive`)을 보내 프록시 유휴 타임아웃을 피합니다.

## 사용 예

OpenAI SDK (Python):

```python
from openai import OpenAI
client = OpenAI(base_url="https://agentos.example.com/v1", api_key="aos_api_…")
r = client.chat.completions.create(model="claude-sonnet", messages=[{"role": "user", "content": "안녕"}])
print(r.choices[0].message.content)

# tools
r = client.chat.completions.create(
    model="gpt", messages=[{"role": "user", "content": "서울 날씨?"}],
    tools=[{"type": "function", "function": {"name": "get_weather", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}}}])
print(r.choices[0].message.tool_calls)
```

Anthropic SDK (Python) — `base_url`은 `/v1` 없이:

```python
from anthropic import Anthropic
client = Anthropic(base_url="https://agentos.example.com", api_key="aos_api_…")
m = client.messages.create(model="claude-sonnet", max_tokens=1024, messages=[{"role": "user", "content": "안녕"}])
print(m.content[0].text)

with client.messages.stream(model="auto", max_tokens=512, messages=[{"role": "user", "content": "스트림"}]) as s:
    for text in s.text_stream:
        print(text, end="")
```

Claude Code 같은 Anthropic 클라이언트: `ANTHROPIC_BASE_URL=https://agentos.example.com`, `ANTHROPIC_API_KEY=aos_api_…`
(서버 도구·강제 tool choice를 쓰는 클라이언트는 400을 받을 수 있습니다).

curl:

```bash
# OpenAI 형식
curl https://agentos.example.com/v1/chat/completions -H "Authorization: Bearer $AGENTOS_API_KEY" \
  -H "Content-Type: application/json" -d '{"model":"claude-sonnet","messages":[{"role":"user","content":"안녕"}]}' -i
# Anthropic 형식, 스트리밍
curl -N https://agentos.example.com/v1/messages -H "x-api-key: $AGENTOS_API_KEY" -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" -d '{"model":"gpt","max_tokens":256,"stream":true,"messages":[{"role":"user","content":"안녕"}]}'
# 모델 목록 (Anthropic 형식)
curl https://agentos.example.com/v1/models -H "x-api-key: $AGENTOS_API_KEY" -H "anthropic-version: 2023-06-01"
```

## 소유자 경로 (웹 세션만, 에이전트 자격 증명은 deny)

- `GET /api/api-tokens/router` — 후보 연결(경로 ID, 라벨, 공급자, 수동 가중치와 출처, 차단·복구 시각, 진행 중, 최근 오류),
  여러 연결이 내주는 모델의 현재 몫, 별칭(해석 결과), 제외된 구독·기타 연결 수.
- `PUT /api/api-tokens/router` — `{aliases?:{name:target|null}, weights?:{connectionId:0–10|null}}`.
- `PATCH /api/api-tokens/:id` — `{name?, rateLimitPerMinute?, allowedModels?: string[]|null, dailyTokenLimit?: number|null}`.
