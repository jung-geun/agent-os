# 초기화권 (reset passes)

구독(Claude, ChatGPT)이 주는 **한도 초기화권**을 AgentOS가 확인하고, 소유자가 고른 방식대로 대신 사용합니다. 초기화권은 한도가 저절로 초기화되기 전에 5시간 한도나 주간 한도를 바로 다시 채워 주는 것으로, 개수가 적고 사용기한이 있습니다.

- 코드: `packages/providers/src/reset-passes.ts`(응답 읽기·조회·사용 호출), `packages/contracts/src/reset-passes.ts`(모드·표시 문구), `apps/control/src/reset-passes.ts`(모드·판단·알림·감사), `reset-pass-routes.ts`(소유자 API), 실행 연결 `native-failover.ts`의 `recover`·`native-agent.ts`의 `nextAttempt`, 웹 `apps/web/src/reset-passes.tsx`(설정 › AI 프로바이더의 "초기화권" 줄).
- 테스트: `tests/integration/reset-passes.test.ts`(가짜 프로바이더 서버·시간 주입), `reset-passes-run.test.ts`(실행이 이어지는지), `reset-passes-browser.test.ts`(화면).

## 어디서 보나

- **설정 › AI 프로바이더**: 구독 계정 행의 **상세**에 "초기화권" 줄 — 개수와 가장 빠른 만료("2장 (가장 빠른 만료 3일 뒤)"), 초기화권별 종류(5시간 한도 / 주간 한도 / 전체)와 사용기한, 계정 모드, "지금 사용" 버튼. 계정 표 아래 "초기화권" 구역에서 기본 모드와 만료 임박 기준(시간), 최근 사용·변경 기록을 봅니다.
- **`/usages`**: 초기화권이 있는 계정 아래에 `초기화권 2장 (가장 빠른 만료 3일 뒤)` 한 줄. **`/status`**: 이 대화가 쓰는 계정에 초기화권이 있으면 구독 한도 줄 다음에 같은 줄.
- 조회는 한도 조회와 함께 일어납니다(계정 표의 "새로고침", `/usages`, 15분마다 도는 점검이 1시간 넘은 기록을 다시 읽음). 프로바이더가 알려 주지 않으면 그 사실을 그대로 표시합니다.

| 표시 | 뜻 |
|---|---|
| N장 (가장 빠른 만료 …) | 프로바이더가 답했고 쓸 수 있는 초기화권이 있음 |
| 없음 | 프로바이더가 답했지만 초기화권이 없거나, 이 계정에는 초기화권 정보를 주지 않음 |
| 조회 권한 없음 | 로그인에 `user:profile` 권한이 없음(Claude setup-token). 구독 로그인으로 다시 연결하면 보임 |
| 지원하지 않습니다 | API 키 연결이거나, 프로바이더에 조회 주소가 없음 |
| 대상이 아닙니다 | 프로바이더가 이 계정은 초기화권 대상이 아니라고 답함(사유 표시) |
| 알 수 없음 | 응답을 읽지 못함(네트워크, 토큰 만료, 낯선 응답 형식). 추측하지 않음 |

## 모드

기본값은 `agent.resetPassMode`, 계정(구독 연결)별 덮어쓰기는 `agent.resetPassAccounts`(화면에서는 계정 상세의 "모드"). 둘 다 소유자만 바꿀 수 있습니다.

| 모드 | 동작 |
|---|---|
| `auto-on-exhausted` 한도 소진 시 자동 사용 | 그 계정이 한도를 다 쓴 것으로 판정되고(5시간·주간 한도 중 하나가 98% 이상이고 아직 초기화 전, 프로바이더가 계정을 거절함, 또는 프로바이더가 "한도에 닿음"이라고 답함) **같은 프로바이더의 다른 구독 계정으로 넘길 수 없을 때** 그 한도를 채우는 초기화권 1장을 쓰고 실행을 이어 갑니다. |
| `before-expiry` 만료 임박 시 자동 사용 | 초기화권 만료가 `agent.resetPassExpiryMinutes`(기본 **30분**) 안으로 다가오면 남은 한도와 관계없이 씁니다. 프로바이더가 "지금은 쓸 수 없다"고 하면(Claude는 한도에 닿았을 때만 쓸 수 있는 초기화권이 있음) 쓰지 않고 알리기만 합니다. 한도 소진만으로는 쓰지 않습니다. |
| `notify-only` 알림만 (기본) | 쓰지 않습니다. 초기화권이 생기면 한 번, 만료가 임박하면 한 번 알립니다. |
| `ignore` 무시 | 쓰지 않고 알리지도 않습니다. 화면에만 표시합니다. |

**계정 전환과 초기화권의 순서**: 다른 구독 계정 → 초기화권 → API 키. 다른 구독의 한도는 돈이 들지 않고 저절로 다시 차지만 초기화권은 몇 장뿐이라, 넘길 구독이 있으면 계정 분산(docs/account-load-balancing.md)이 먼저 그 계정으로 옮깁니다. 넘길 구독이 없으면 사용한 만큼 과금되는 API 키로 넘어가기 전에 초기화권을 씁니다. 초기화되면 그 실행이 같은 계정에서 대화 기록을 그대로 이어 계속합니다(이미 실행한 도구를 다시 실행하지 않음; 타임라인에는 "초기화권 사용"이 붙은 재시도 한 줄). 한 실행이 초기화권을 묻는 것은 세 번까지입니다. 실행 중이 아닐 때 닳은 계정은 15분마다 도는 점검이 같은 규칙으로 처리합니다.

**어느 초기화권을 쓰나**: 프로바이더가 "지금 쓸 수 있다"고 한 것 가운데, 프로바이더가 다음 차례로 지목한 것 → 닳은 한도만 채우는 가장 작은 것(5시간 한도가 닳았으면 5시간 초기화권, 주간 한도가 닳았으면 주간·전체) → 만료가 가장 빠른 것 순서입니다.

## 알림

기존 소유자 알림 경로(자동화의 알림 채널: Discord 채널, 없으면 허용된 사용자의 DM)로 보내고, 웹에서는 설정 › AI 프로바이더 › 초기화권의 "최근 알림"에 같은 내용을 남깁니다(Discord가 연결돼 있지 않아도 남음; 웹 알림 센터의 새 이벤트 종류는 만들지 않았습니다). `ignore`가 아닌 모든 모드에서:

- 초기화권이 생겼을 때 한 번: `🎟 Claude owner@example.com: 초기화권 2장 (가장 빠른 만료 3일 뒤) — 모드: 알림만. …` (같은 초기화권 묶음은 다시 알리지 않고, 새 초기화권이 생기면 다시 한 번)
- 만료 임박 한 번: `⏰ … 5시간 한도 초기화권이 8시간 뒤 만료됩니다 …`
- 자동 사용 결과마다 한 번: `✅ … 초기화권을 자동으로 사용했습니다 (한도 소진) …` 또는 `⚠️ … 자동 사용이 되지 않았습니다 … 자동으로 다시 시도하지 않습니다.`
- 기본 모드가 자동인데 그 뒤에 연결된 계정에 초기화권이 있으면 한 번: "이 계정은 알림만 합니다. 직접 고르세요."

Discord로 보내다 실패한 알림은 다음 점검(15분 뒤)에 다시 시도합니다("최근 알림"에는 한 번만 남음). 화면의 "지금 사용"은 결과를 화면에 보여 주므로 따로 알리지 않습니다.

## 안전장치

- **소유자가 켠 계정에만 자동 사용.** 자동 모드는 계정에 직접 고른 경우, 또는 기본값을 자동 모드로 정한 **그 시점에 이미 연결돼 있던** 계정에만 적용됩니다. 나중에 연결한 계정은 기본값이 자동이어도 알림만 하며, 계정 상세에서 직접 켜야 합니다. 화면에서 자동 모드를 고르면 확인 창이 뜹니다. 설정 행은 소유자 전용이라 에이전트나 관리자가 바꿀 수 없습니다.
- **사용 직전 재확인.** 쓰기 직전에 한도와 초기화권을 다시 읽고(2분 안의 기록), 그 기록으로 판단을 다시 합니다. 그 사이 한도가 저절로 초기화됐거나 초기화권이 없어졌거나 모드가 바뀌었으면 아무것도 보내지 않습니다. 요청 한도 초과(429) 같은 일시 오류는 "한도 소진"이 아니므로 이 단계에서 걸러집니다.
- **같은 초기화권은 한 번만.** 요청을 보내기 전에 "계정 · 초기화권 · 남은 횟수 · 만료"를 키로 시도를 기록하고, 프로바이더의 중복 방지 id(Claude `request_id`, ChatGPT `redeem_request_id`)도 같은 키에서 만듭니다. 결과를 확인하지 못한 시도와 이미 쓴 초기화권은 자동으로 다시 쓰지 않고, 프로바이더가 쓰지 않고 거절한 경우에도 6시간 동안 다시 묻지 않습니다. 같은 계정의 요청은 한 번에 하나만 처리합니다.
- **실패하면 다시 시도하지 않음.** 프로바이더 호출은 한 번이고 어디에서도 재시도하지 않습니다. 실패는 알리고 기록합니다(실제로 쓰였는지 확인하지 못한 경우는 그렇게 적음).
- **횟수 제한.** 계정마다 자동 시도는 10분에 한 번, 자동 사용은 하루 3번까지.
- **수동 사용은 확인 뒤에만.** "지금 사용"은 확인 창을 거치고, API도 `confirm: true`가 없으면 거절합니다. 프로바이더가 지금은 쓸 수 없다고 한 초기화권은 버튼이 꺼져 있습니다.
- **감사 기록.** 모든 사용 시도(자동·수동, 결과, 요청 id)와 모드 변경을 비공개 상태의 `native-reset-pass-state.json`에 최신 200건 남기고, 화면의 "최근 사용·변경 기록"에 보여 줍니다. 설정 행으로 바꾼 값은 설정 감사(`agentos_settings.set`)에도 남습니다. 새 이벤트 종류는 만들지 않았습니다.
- **에이전트는 쓸 수 없음.** `GET /api/reset-passes`, `POST /api/reset-passes/settings`, `POST /api/reset-passes/:id/mode`, `POST /api/reset-passes/:id/use`는 실제 소유자만 쓰며 에이전트 요청은 거절됩니다(agent-route-policy deny). 에이전트 도구도 없습니다.
- 무중단 업데이트 중 두 세대가 함께 떠 있을 때 주기 점검은 리더 세대만 합니다.

## 설정

| 키 | 값 | 설명 |
|---|---|---|
| `agent.resetPassMode` | `auto-on-exhausted` \| `before-expiry` \| `notify-only`(기본) \| `ignore` | 기본 모드 |
| `agent.resetPassExpiryMinutes` | 1 ~ 20160 (기본 30) | "만료 임박"으로 보는 시간(분). 이 안으로 들어오면 알리거나(알림 모드) 자동으로 씁니다(만료 임박 모드) |
| `agent.resetPassExpiryHours` | 1 ~ 336 | 같은 값을 시간 단위로 보고 바꾸는 옛 설정(호환). 30분은 "1"로 보입니다 |
| `agent.resetPassAccounts` | `{"<연결 id>": "<모드>" \| null}` | 계정별 모드. `null`이면 기본값을 따름 |

저장: 비공개 상태의 `native-reset-pass.json`. 파일이 없거나 깨졌거나 모르는 값이면 `notify-only` · 만료 30분 전으로 읽습니다. 분 단위 설정이 없는 옛 파일은 시간 값을 이어받되, 옛 기본값(24시간)은 30분으로 읽습니다.

## 조사한 API

공개 문서가 아니라 각 서비스의 공식 클라이언트(이 컴퓨터에 설치된 Claude Code와 Codex CLI)에서 찾았습니다. **실제 계정으로는 호출해 보지 못했습니다**(아래 "확인한 것과 못 한 것").

### Claude ("limit resets", Claude Code `/limit-reset`)

출처: Claude Code 2.1.322의 JS 원문(내부 이름 `cedar_ember`). 2.1.346은 바이트코드라 문자열만 확인했습니다(같은 필드 이름과 `/reset_rate_limits` 경로 조각이 있음).

- **조회** `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` — 헤더는 사용량 조회와 같음(`Authorization: Bearer`, `anthropic-beta: oauth-2025-04-20`). scope `user:profile` 필요(없으면 Claude Code도 묻지 않음).
  응답의 `cedar_ember`: `{eligible, ineligible_reason?, at_limit?, exhausted?, grants?, next_grant_id?, weekly_resets_at?, cooldown_until?}`
  `grants[]`: `{id, label, resets_total, resets_left, starts_at, ends_at(사용기한), clears(채우는 한도: five_hour, seven_day, seven_day_opus …), paused, usable_now, use_requires_limit(없으면 true), percent_used, blocking, type(session | weekly | full), gives_back_weekly, unavailable_reason(cooldown, blocked_five_hour, blocked_seven_day, cannot_clear, needs_limit, unavailable …)}`
- **사용** `POST https://api.anthropic.com/api/organizations/{조직 UUID}/reset_rate_limits` 본문 `{program: "cedar_ember", grant_id, request_id}` (`grant_id`는 `[a-z0-9_-]{1,40}`, `request_id`는 `[A-Za-z0-9_-]{1,64}`)
  응답 `{result: reset | already_used | not_limited | cooldown | ineligible | unavailable, reason?, resets_left?, cleared?, weekly_resets_at?, cooldown_until?}`; HTTP 429는 요청 과다, 401·403은 로그인 문제.
- 조직 UUID는 모델 목록 응답의 `anthropic-organization-id` 헤더(연결의 계정 확인 때 기록)에서 얻습니다.
- 같은 주소에 `{program: "juniper_tide"}`를 보내는 "5시간 한도 주 1회 초기화"(저장되는 초기화권이 아니라 실험 대상 계정에 한도 벽에서 제안되는 것)도 있으나, 사용기한이 있는 초기화권이 아니어서 다루지 않습니다.

### ChatGPT / Codex ("usage limit resets", Codex CLI `/usage` → Redeem reset)

출처: Codex CLI 0.167.0 바이너리의 문자열(`backend-client/src/client/rate_limit_resets.rs`, app-server의 `account_processor/rate_limit_resets.rs`).

- **조회** `GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits` — 헤더는 사용량 조회와 같음(`Authorization: Bearer`, `ChatGPT-Account-Id`).
  응답 `{available_count, credits: [{…, reset_type, granted_at, expires_at, …}]}`(구조체 필드 7개 가운데 이 셋의 이름을 확인; id·상태 필드는 `id`/`credit_id`, `status`(available | redeeming | redeemed)로 읽음).
  사용량 응답(`GET …/wham/usage`)에도 `rate_limit_reset_credits: {available_count}`가 있어, 목록을 못 읽으면 개수만 표시합니다(Codex CLI와 같은 대체).
- **사용** `POST https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume` 본문 `{redeem_request_id, credit_id}`
  결과 `reset | nothing_to_reset | no_credit | already_redeemed`(+ `windows_reset`). 결과 필드 이름은 확인하지 못해 `outcome`·`result`·`status`·`type` 순으로 읽습니다.
- ChatGPT는 한도가 일정 비율 아래로 남았을 때만 쓸 수 있다고 알려져 있는데, 그 조건은 목록에 나오지 않습니다. `before-expiry`는 한 번 요청해 보고, 서비스가 `nothing_to_reset`으로 거절하면 알리기만 합니다(초기화권은 쓰이지 않음).

### 방어적 읽기

필드가 없거나 형식이 다르면 그 초기화권(또는 그 줄)만 빼고, 응답 전체를 못 읽으면 "알 수 없음"으로 표시합니다. 사용 호출의 답을 못 읽으면 "실제로 쓰였는지 확인하지 못함"으로 기록하고 자동으로는 다시 쓰지 않습니다.

## 확인한 것과 못 한 것

- 확인: 위 주소·본문·응답 필드는 공식 클라이언트 코드/문자열에 있는 그대로입니다. 판단·알림·중복 방지·실패 처리는 같은 주소와 본문으로 답하는 가짜 서버로 시험했습니다.
- 못 함: **실제 구독 계정으로는 조회도 사용도 호출하지 않았습니다.** 조회(GET)는 이 설치의 로그인 정보가 보호 영역에 있어 개발 작업에서 읽을 수 없었고(이 컴퓨터의 Claude Code 로그인은 만료 상태, Codex CLI는 API 키 방식이고, 개발 서버에도 살아 있는 구독 로그인이 없음; 만료된 토큰을 갱신하면 그 CLI의 로그인이 바뀌므로 갱신하지 않음), 사용(POST)은 실제 초기화권을 쓰게 되므로 하지 않았습니다. 그래서 실제 응답이 조사한 형식과 다를 수 있습니다 — 그 경우 화면에 "없음" 또는 "알 수 없음"으로 나오고 아무것도 쓰지 않습니다. 설정 › AI 프로바이더에서 "새로고침"을 눌러 초기화권 줄이 맞게 나오는지 먼저 확인한 뒤 자동 모드를 켜세요.
- Claude Code 2.1.346에서 사용 주소가 바뀌었는지(`/api/oauth/organizations/…`)는 확인하지 못했습니다. 바뀌었다면 사용 호출이 404로 거절되고(초기화권은 쓰이지 않음) 알림이 갑니다.
