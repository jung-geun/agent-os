# 웹훅 수신 (OpenClaw 호환)

외부 서비스가 AgentOS에 HTTP로 일을 시키는 입구. OpenClaw의 `hooks.*`(https://docs.openclaw.ai/gateway/config-hooks, https://docs.openclaw.ai/automation/cron-jobs/webhooks)와 같은 경로·인증·필드를 받아, OpenClaw 클라이언트·연동(Gmail push, GitHub 전달기 등)을 그대로 붙일 수 있다.
같은 이름의 기존 기능과 구분: 자동화의 webhook 트리거(`POST /api/hooks/in/<id>`, 자동화마다 비밀·HMAC)는 **하나의 자동화**를 시작한다. 이 문서의 `/hooks/*`는 전용 토큰 하나로 쓰는 **공용 입구**로, 에이전트 실행(`/hooks/agent`)·알림(`/hooks/wake`)·소유자가 만든 매핑을 받는다. 둘은 합치지 않았다(인증 모델과 URL 계약이 다르다). 특정 이벤트로 자동화 하나를 돌리고 싶으면 자동화 webhook 트리거, OpenClaw 호환이 필요하면 `/hooks`. 에이전트가 만든 자동화 웹훅은 [자동화 승인](automation-approvals.md)에서 검토합니다.

## 켜기

1. 설정 → **웹훅**에서 "웹훅 수신 켜기"(확인 필요) — 또는 설정 `hooks.enabled`(웹·CLI·채팅 모두, `confirm`).
2. "토큰 만들기": 토큰(`aoh_…`)은 **그때 한 번만** 보이고 소유자 비공개 저장소에는 솔트 SHA-256만 남는다. 다시 만들면 이전 토큰은 즉시 무효.
3. 호출:

```bash
curl -i http://127.0.0.1:4310/hooks/agent \
  -H 'Authorization: Bearer aoh_…' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: webhook-smoke-001' \
  --data '{"message":"Summarize this test event: the sample import completed.","name":"Webhook smoke test","agentId":"main","deliver":false}'
# → 200 {"ok":true,"runId":"…"}

curl -i http://127.0.0.1:4310/hooks/wake -H 'x-openclaw-token: aoh_…' -H 'Content-Type: application/json' \
  --data '{"text":"The sample import completed","mode":"now"}'
# → 200 {"ok":true,"mode":"now","eventOutcome":"queued"}
```

## 보안

- 기본 꺼짐(모든 요청 404). 켜도 토큰 없이는 401. 인증 실패는 클라이언트당 분당 20회를 넘으면 429(`Retry-After`), 루프백도 예외 없음.
- 토큰은 헤더로만(`Authorization: Bearer` 우선, 없으면 `x-openclaw-token`, `x-agentos-token`도 받음). 쿼리 `?token=`은 OpenClaw처럼 **400으로 거절**(URL 로그에 비밀이 남지 않게).
- 본문 1 MiB(초과 413), 분당 `hooks.perMinute`(기본 60, 초과 429).
- **네트워크 범위는 API 토큰과 같은 스위치**(설정 → API 토큰 → 접속 허용 범위): 이 Mac은 항상, tailnet은 기본 허용, LAN·공개 프록시 등은 소유자가 켜야(꺼져 있으면 403 `network_not_allowed`).
- **페이로드는 신뢰할 수 없는 입력**이다. 에이전트에는 JSON-이스케이프된 `<external_data>` 블록(닫는 태그 위조 불가)으로만 들어가고, 소유자가 쓴 지시는 블록 밖에 둔다. 실행은 자동화 요청자(`automation`, `untrusted` 표식)로 시작:
  - `hooks.toolAccess=chat`(기본): run policy상 **guest** — 도구 없음, 대화만. 프롬프트 인젝션이 와도 부를 도구가 없다.
  - `hooks.toolAccess=system`: 자동화 권한 — 파일·명령·네트워크 도구는 가능, **설정 변경(agentos_settings set)·automation_save·업그레이드·원격 에이전트/VM은 항상 불가**. 켜려면 확인.
- 결과 전달: 기본은 소유자(Discord DM/채널, 자동화와 같은 경로). `channel`+`to`로 지정하려면 `hooks.deliveryTargets`에 `discord:<id>`/`telegram:<id>`/`slack:<id>`로 미리 올려 둔 대상만(아니면 400 `delivery_target_not_allowed`).
- `sessionKey`로 기존 대화 이어가기는 `hooks.allowRequestSessionKey`(기본 꺼짐)와 `hooks.allowedSessionKeyPrefixes`를 통과해야 한다.

## OpenClaw 호환표

| 항목 | 상태 | 비고 |
|---|---|---|
| `POST /hooks/wake` `{text, mode, agentId, sessionKey}` | 지원 | `mode:"now"`(기본): 에이전트가 읽고 소유자에게 정리해 알림. `"next-heartbeat"`/`"next_heartbeat"`: AgentOS에는 heartbeat 턴이 없어 **실행 없이 소유자에게 알림만**. 응답 `{ok,mode,eventOutcome:"queued"|"coalesced"}`(60초 안 같은 text는 coalesced). `sessionKey`는 `now`에서만 |
| `POST /hooks/agent` `message,name,agentId,sessionKey,sessionMode,idempotencyKey,waitForCompletion,wakeMode,deliver,channel,to,accountId,model,thinking,timeoutSeconds` | 대부분 지원 | 아래 표 |
| `POST /hooks/<name>` + 매핑 | 지원(템플릿) | `match.path`(=`path`), `match.source`, `action`, `wakeMode`, `name`, `sessionKey`, `sessionMode`, `messageTemplate`, `textTemplate`, `forEach`(200개 상한), `deliver`, `channel`, `to`, `timeoutSeconds`. AgentOS 추가: `filter`(조건), `instruction`(데이터 블록 밖 지시) |
| 템플릿 `{{payload.x}}` `{{x}}` `{{a[0].b}}` `{{headers.x-y}}` `{{query.k}}` `{{path}}` `{{now}}` | 지원 | 없는 값은 빈 문자열, 객체는 JSON |
| `transform.module`(JS/TS 변환), `allowUnsafeExternalContent` | **미지원** | 외부 코드 실행·래핑 해제는 안 함 |
| `presets: ["gmail"]`, Gmail PubSub 감시(`hooks.gmail`) | **미지원** | 대신 `forEach:"messages"` 매핑으로 같은 형태의 payload를 받을 수 있음 |
| `hooks.path` 변경 | **미지원** | 경로는 `/hooks` 고정 |
| `hooks.allowedAgentIds`, 다중 에이전트 | 해당 없음 | AgentOS의 에이전트는 `main` 하나(`agentId`는 생략/`main`/`default`만, 그 외 400) |
| 인증 | 지원 | Bearer 우선·`x-openclaw-token`, 쿼리 토큰 400, 실패 429 |
| 응답 코드 | 지원 | 200 / 204(매핑 결과 없음) / 400 / 401 / 403(네트워크) / 404(꺼짐·없는 경로) / 405 `Allow: POST` / 413 / 429 / 503(같은 대화 이전 실행 대기 15초 초과, 에이전트 없음) |
| 408(본문 읽기 시간 초과), 409 | 부분 | 서버 기본 타임아웃에 맡김 / 해당 상황 없음 |
| `Idempotency-Key`, `X-OpenClaw-Idempotency-Key`, `idempotencyKey` | 지원 | 같은 경로·키는 5분 안에 같은 응답(재실행 없음), 재시작하면 사라짐. 매핑 fan-out의 항목별 자동 키는 없음 |
| `waitForCompletion` | 지원 | `completion:{status,replyDisposition,delivered,deliveryAttempted,deliveryError?,deliverySuppressionReason?}` — 모델 출력은 담지 않음 |
| `deliver`(기본 true) / `channel`+`to` | 지원(제한) | 소유자 또는 허용 목록 대상만. `channel:"last"`는 직접 호출 400. 일부만 지정하면 400 |
| `accountId` | 받기만 | channel+to가 있어야 하며 무시(채널 계정은 하나) |
| `model`, `thinking` | **받기만, 무시** | 대화 모델은 AgentOS 설정을 따름 |
| `timeoutSeconds` | 일부 | 결과 대기·전달 시한(최대 3600초)으로만 쓰며 실행을 끊지는 않음 |
| `sessionMode:"persistent"` | 지원 | 키 필요. AgentOS 차이: `sessionKey`가 허용되고 `sessionMode`를 생략하면 그 키의 대화를 **이어 간다**(OpenClaw는 persistent 명시 필요). `isolated`를 명시하면 항상 새 대화 |

## 매핑 예 (Gmail 푸시 형태)

설정 `hooks.mappings` (JSON) 또는 설정 앱의 매핑 폼:

```json
[{"id":"gmail","path":"gmail","source":"gmail","action":"agent","forEach":"messages",
  "name":"Gmail {{messages[0].from}}","instruction":"메일을 한 줄로 요약해 알려라.",
  "messageTemplate":"From: {{messages[0].from}}\nSubject: {{messages[0].subject}}\n{{messages[0].snippet}}",
  "deliver":true}]
```

`curl … /hooks/gmail -d '{"source":"gmail","messages":[{"from":"a@x","subject":"Hi","snippet":"…"}]}'` → `{"ok":true,"runId":"…"}`; 여러 건이면 `{ok,runId,runIds,dispatched}`; 필터 불일치·빈 배열은 `204`.

## 설정 행

`hooks.enabled`, `hooks.allowRequestSessionKey`, `hooks.allowedSessionKeyPrefixes`, `hooks.deliveryTargets`, `hooks.toolAccess`, `hooks.perMinute`, `hooks.mappings` (모두 소유자 전용, 위험한 방향은 `confirm`). 토큰은 설정 행이 아니다(`hooks.token`: 웹에서만).

구현: `apps/control/src/hooks-gateway.ts`(수신·인증·매핑·실행), `hooks-routes.ts`(소유자 관리 API `/api/hooks-gateway*`), `hooks-setting-rows.ts`, 웹 `apps/web/src/webhooks-settings.tsx`, 테스트 `tests/integration/hooks-gateway.test.ts`.
