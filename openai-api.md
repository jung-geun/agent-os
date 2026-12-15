---
title: OpenAI 호환 API (/v1)
nav_order: 11
---

# OpenAI 호환 API: `/v1/chat/completions`, `/v1/models`
{: .no_toc }

IDE 플러그인, CI, 스크립트처럼 OpenAI SDK 형식을 쓰는 도구가 AgentOS를 호출할 수 있다. 인증은 범위를 지정해 발급한 API 토큰 하나뿐이다.
{: .fs-5 }

1. TOC
{:toc}

## 무엇을 제공하나

| 엔드포인트 | 설명 |
|---|---|
| `POST /v1/chat/completions` | 채팅 완성. 스트리밍(`stream: true`, `stream_options.include_usage`)을 지원한다. |
| `GET /v1/models` | 이 토큰으로 쓸 수 있는 모델 목록 |

사용할 수 있는 `model`은 두 종류다.

- **`agentos` / `agentos-agent`**: 소유자의 AgentOS 에이전트를 도구와 함께 실행하고 **최종 답만** 돌려준다. 에이전트가 설정된 모델로 일하며, 대화는 에이전트 채팅 목록에도 `API · <토큰 이름>` 제목으로 남는다. 스트리밍을 켜도 중간 과정은 흘려보내지 않고 에이전트가 끝나면 최종 답이 온다.
- **원본 모델 ID**: API 키로 연결한 모델(`GET /v1/models`에 나온 id)을 직접 호출한다.

## 구독 모델이 안 되는 이유

Claude Max, ChatGPT/Codex 같은 **구독 로그인(OAuth·기기 코드·설정 토큰)** 으로 연결된 모델은 목록에 나오지 않고 호출하면 403이 난다. 구독을 API 프록시로 열어 두면 해당 공급자의 이용약관에 어긋나기 때문이다. 키 없는 로컬 엔드포인트와 기타 사용자 지정 방식도 제공하지 않는다. 직접 호출 가능한 것은 인증 방식이 API 키인 연결뿐이다. 반면 `agentos` 모델은 에이전트 기능이어서 구독 모델로 일하는 에이전트도 호출할 수 있다(최종 답만 반환).

## 토큰 발급

제어판 → **API 토큰**(`/agent-settings/api-tokens`)에서 소유자가 발급한다.

- 형식: `aos_api_<12자 id>_<43자 비밀>`. 비밀은 발급할 때 한 번만 보여 주며, 저장소에는 솔트가 붙은 SHA-256 해시만 있다. 에이전트의 도구에는 보이지 않는다.
- **범위(scope)**
  - `agent`: `agentos` 모델만(에이전트 실행)
  - `models`: API 키 모델 직접 호출만
  - `both`: 둘 다
- 만료: 1~3650일 또는 만료 없음. 토큰별 분당 요청 한도(1~600, 기본 60).
- 토큰은 최대 50개까지 활성 상태로 둘 수 있고, 새어 나갔다면 바로 폐기한다. 마지막 사용 시각과 사용 경로(local/tailnet/external)가 목록에 보인다.

{: .important }
> `agent` 범위 토큰은 이 컴퓨터에서 에이전트(명령 실행·파일 수정 가능)를 실행할 수 있는 열쇠다. 필요한 범위만, 만료를 두고 발급한다.

## 네트워크 범위

요청이 어디서 왔는지에 따라 허용 여부가 다르다. 제어판 → API 토큰의 "접속 허용 범위"에서 소유자가 바꾼다.

| 구분 | 판별 | 기본값 |
|---|---|---|
| `local` | 이 Mac에서 프록시 없이 직접 접속(127.0.0.1) | 항상 허용 |
| `tailnet` | Tailscale Serve를 거친 tailnet 주소(100.64.0.0/10, fd7a:115c:a1e0::/48) | 허용 |
| `external` | 그 밖의 모든 곳(LAN 프록시, 공개 도메인 Caddy, Cloudflare Tunnel, Tailscale Funnel). 전달 헤더를 해석할 수 없는 경우도 포함 | **거부** |

`external`을 켜면 공개 주소로 API가 열리므로 토큰 범위와 만료, 분당 한도를 보수적으로 둔다. 공개 Caddy는 본문을 1 MB로 제한하므로 큰 이미지 요청은 그 경로로 못 보낼 수 있다.

## 사용 예

토큰은 환경 변수에 두고 코드에 적지 않는다. 아래 `aos_api_EXAMPLE…`는 가짜 값이다.

```sh
export AGENTOS_API_KEY="aos_api_EXAMPLEAAAAA_EXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLE"
BASE="http://127.0.0.1:4310/v1"   # 웹 콘솔 주소 + /v1

# 모델 목록
curl "$BASE/models" -H "Authorization: Bearer $AGENTOS_API_KEY"

# 에이전트에게 작업 시키기
curl "$BASE/chat/completions" \
  -H "Authorization: Bearer $AGENTOS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"agentos","messages":[{"role":"user","content":"작업 공간의 README를 요약해 줘"}]}'
```

Python (OpenAI SDK):

```python
# pip install openai
import os
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4310/v1", api_key=os.environ["AGENTOS_API_KEY"])
reply = client.chat.completions.create(
    model="agentos",  # 또는 GET /v1/models 의 API 키 모델 id
    messages=[{"role": "user", "content": "테스트가 왜 실패하는지 확인해 줘"}],
)
print(reply.choices[0].message.content)
```

같은 대화를 이어 가려면 응답 헤더 `X-AgentOS-Session` 값을 다음 요청의 같은 이름 헤더로 보낸다. 이 토큰이 만든 대화만 이어 갈 수 있고(아니면 404), 이전 요청이 아직 실행 중이면 409다.

```sh
curl -i "$BASE/chat/completions" -H "Authorization: Bearer $AGENTOS_API_KEY" \
  -H "Content-Type: application/json" -H "X-AgentOS-Session: <대화 ID>" \
  -d '{"model":"agentos","messages":[{"role":"user","content":"이어서 테스트도 추가해 줘"}]}'
```

## 제한과 오류

- tools / function calling, `n`≠1, `response_format`(text 외)은 지원하지 않는다(400). 이미지는 `data:image/…;base64,…` 형식만 받는다(외부 URL은 가져오지 않음).
- 본문 최대 12 MiB, 토큰당 동시 실행 2개, 전체 동시 실행 6개, 토큰별 분당 요청 한도. 넘으면 429와 `Retry-After`를 받는다.
- 오류는 OpenAI 형식 `{"error":{"message","type","param","code"}}`로 온다. 쿠키·소유자 세션·에이전트 자격으로는 이 경로를 쓸 수 없다.

## 사용량 기록

- 원본 모델 호출은 토큰·소요 시간이 사용량 기록(`model.usage`, 출처 `api:<토큰 id>`)으로 남아, "API 직접 호출 사용량 (자동 기록)"이라는 기록용 대화에 쌓인다. 사용량 통계와 [관측성](observability.md) 지표에도 반영된다.
- `agentos` 호출은 에이전트 실행 한 번이 요청 한 건으로 세어지고, 에이전트 자신의 모델 사용량 기록이 남는다.
- 제어판 → API 토큰의 토큰 목록에서 최근 7일간 토큰별 요청 수·토큰 수를 볼 수 있다.
