# 구독 한도 제어: 먼저 쓰기 · 5시간 창 미리 열기

같은 프로바이더에 구독 계정이 여러 개일 때 소유자가 쓰는 두 기능입니다. 서로 독립적이고, 둘 다 처음에는 꺼져 있습니다.

| | 먼저 쓰기 | 5시간 창 미리 열기 |
|---|---|---|
| 하는 일 | 고른 계정 하나를 초기화 시각과 관계없이 먼저 씀 | 5시간 한도가 초기화되면 짧은 요청 하나로 다음 창을 바로 시작 |
| 단위 | 프로바이더마다 한 계정 | 계정마다 켜고 끔 |
| 요청을 스스로 보내나 | 아니요 | 예 (창마다 한 번) |
| 대상 | 구독 로그인 | Claude 로그인, ChatGPT 로그인(확인되지 않음) |

API 키(쓴 만큼 과금)는 두 기능 모두 대상이 아닙니다.

## 쓰는 법

- 터미널: `agentos quota`, TUI에서는 `/quota …`(같은 명령)
  - `agentos quota first <계정> [5h|7d|on|"2026-12-31 18:00"]`, 끄기는 `… off`
  - `agentos quota open <계정> on [--yes] | off`, `agentos quota hours 08:00-23:00 | off`, `agentos quota log`
  - 계정은 연결 id나 이메일·라벨의 일부로 지정합니다.
- 설정: `models.accountFirst`, `models.windowOpen`, `models.windowOpenHours`
- 상태 보기: 채팅·CLI·TUI의 `/usages`에 `⭐ 먼저 쓰는 중 …`, `⏱ 5시간 창 미리 열기: …` 줄이 나옵니다.
- 웹 화면(구독 한도 팝오버, AI 프로바이더)은 아직 없습니다. 아래 API를 쓰면 됩니다.

바꿀 수 있는 사람은 **소유자뿐**입니다. 에이전트는 설정 도구로도, API로도 바꿀 수 없습니다(소유자가 시킨 작업이어도 같음). 메신저 관리자도 에이전트를 거쳐야 하므로 바꿀 수 없습니다. 모든 변경은 이벤트 기록(`quota_control.*`)에 남습니다.

## 먼저 쓰기

- 새 작업, 새 하위 에이전트, 제목·요약·목표 평가 같은 작은 요청이 고른 계정으로 갑니다. 플랜 크기, 초기화 임박, 수동 가중치(0 포함), "마지막에 쓰기", 분산 방식(`models.balancer`), 대화가 마지막으로 쓴 계정보다 앞섭니다.
- 앞서지 못하는 것: 그 실행에 계정을 정확히 지정한 경우(고정 모델, 계정을 지정한 자동화).
- 기간: 이번 5시간 창 초기화까지, 이번 주간 초기화까지, 날짜·시각까지, 끌 때까지. 초기화까지로 고르면 고른 순간의 초기화 시각이 저장됩니다.
- 그 계정이 소진·대기·연결 문제·로그아웃이면 다른 구독이 대신합니다. 다시 쓸 수 있으면 다음 작업부터 돌아옵니다. 대기 중에는 이유, 복구 시각, 대신 쓰는 계정을 보여 줍니다.
- API 키로 넘어가는 규칙은 바뀌지 않습니다. 모든 구독이 막혔을 때의 동작은 이 기능이 없을 때와 같습니다.

### 대화 중간에 바꾸면 (모델의 추론 블록)

최신 Claude 모델의 추론 블록은 그것을 만든 계정만 읽을 수 있습니다.

1. **진행 중인 작업은 옮기지 않습니다.** 도구 호출 사이의 추론이 그대로 유지됩니다.
2. **다음 작업부터 옮깁니다.** AgentOS는 작업이 끝나면 추론 블록을 대화 기록에 저장하지 않습니다. 그래서 옮겨도 그대로 있을 때보다 더 잃는 것은 없습니다. 프로바이더의 프롬프트 캐시만 새로 쌓입니다.
3. **작업 도중 그 계정의 한도가 끝나면** 기존 전환 규칙대로 다른 계정이 이어받습니다. 그때까지의 추론은 빼고, 진행 중이던 도구 호출은 글로 풀어서 넘깁니다.

## 5시간 창 미리 열기

첫 사용 때 시작하는 5시간 창은 늦게 쓰기 시작하면 다음 초기화도 늦어집니다. 켜 두면 초기화 직후에 창을 시작해 다음 초기화를 앞당깁니다. 한도가 늘어나지는 않습니다.

### 어느 프로바이더가 되나 (2026-12-24 확인)

| 프로바이더 | 창이 시작하는 때 | 지원 |
|---|---|---|
| Claude | 공식 도움말: "The period starts when you send your first message, and your limit resets in full five hours later." ([출처](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work)) | 됨 |
| ChatGPT(Codex) | 공식 문서에서 찾지 못함. 첫 사용 때 시작한다는 사용자 보고만 있음([openai/codex#28246](https://github.com/openai/codex/issues/28246)). 같은 보고에 따르면 **주간 창도 첫 사용 때 시작**하므로 주간 초기화 시각도 앞당겨질 수 있음 | 확인되지 않음으로 표시하고 제공 |
| ChatGPT Pro | 지금은 5시간 한도가 없음([요금 문서](https://learn.chatgpt.com/docs/pricing)) | 창이 보고되지 않으면 보내지 않음 |
| Antigravity | 5시간마다 채워진다고만 나오고 시작 시점은 없음 | 안 됨. `agy`는 자체 도구와 파일 접근을 끄고 실행할 수 없음 |
| Claude setup-token | Claude와 같음 | 안 됨. 한도를 읽는 데도 모델 요청이 필요해 이미 열린 창인지 확인할 수 없음 |

### 창 하나에서 일어나는 일

1. 알고 있는 초기화 시각이 지나고 5~50초를 더 기다립니다(창마다 정해진 값). 점검은 20초마다입니다.
2. 시간대 설정이 있고 지금이 그 밖이면 시간대가 시작될 때까지 기다립니다.
3. 한도를 다시 읽습니다. 이때 모델 요청으로 읽는 방법은 쓰지 않습니다. 이미 창이 열려 있으면 보내지 않습니다. 주간 한도를 다 썼으면 주간 초기화까지 기다립니다.
4. 데이터베이스에 "이 창의 N번째 시도"를 먼저 적습니다. 적은 프로세스만 보냅니다.
5. 가장 싼 모델로 요청 하나를 보냅니다. 도구 없음, 대화 기록 없음, 고정 문장 하나, 출력 최대 16토큰입니다(추론을 끌 수 없는 모델은 가장 낮은 강도로 256토큰).
6. 한도를 다시 읽어 창이 열렸는지 확인하고 결과와 토큰을 기록합니다. 사용량 통계에는 `5시간 창 미리 열기`라는 별도 항목으로 나옵니다.

ChatGPT는 창이 없을 때도 "0%, 다섯 시간 뒤 초기화"로 답할 수 있습니다. 그래서 1분 간격으로 두 번 읽어 초기화 시각이 밀리는지 보고, 보낸 뒤 4분이 지나면 한 번 더 확인합니다.

### 멈추는 조건

- 실패: 창 하나에 최대 3번(2분, 10분 간격, 한도 읽기 실패 포함). 그 뒤에는 5시간 뒤로 넘깁니다. 한도 오류면 바로 넘깁니다.
- 성공한 요청은 창마다 한 번뿐입니다. 창이 열린 것을 확인하지 못해도 같은 창에 다시 보내지 않습니다.
- 로그인 거절, 프로바이더의 거부, 두 번 연속 창 시작을 확인하지 못함: 그 계정을 멈추고 소유자에게 한 번 알립니다. 다시 켜야 이어집니다.
- 로그아웃 상태: 아무것도 하지 않고, 로그인하면 이어집니다.

### 재시작과 무중단 업데이트

리더 세대만 일합니다. 두 프로세스가 동시에 리더라고 여겨도 4의 기록 때문에 창마다 하나만 보냅니다. 보내다가 죽은 시도는 4분 뒤 실패로 보고, 한도를 다시 읽은 다음에만 이어 갑니다.

### 약관에 관한 주의

- Anthropic [소비자 약관](https://www.anthropic.com/legal/consumer-terms)은 API 키를 쓰거나 Anthropic이 명시적으로 허용한 경우가 아니면 봇·스크립트 등 자동화된 방식의 접속을 금지합니다. Claude Code [법률 문서](https://code.claude.com/docs/en/legal-and-compliance)는 구독 로그인이 "ordinary use"를 위한 것이라고 적습니다.
- OpenAI [이용 약관](https://openai.com/policies/row-terms-of-use/)은 "circumvent any rate limits or restrictions"를 금지합니다. 이 기능은 한도를 늘리지 않지만 초기화 시각을 앞당깁니다.
- 이런 요청이 위 조항에 해당하는지 공급자가 직접 밝힌 문서는 찾지 못했습니다. 그래서 기본으로 꺼져 있고, 켤 때 이 내용을 보여 주고 동의를 받습니다. 판단은 소유자의 몫입니다.

## API

소유자만 쓸 수 있습니다. 에이전트 요청은 거절됩니다(`agent-route-policy.ts` deny). 모든 응답은 전체 상태(`QuotaControlOverview`, `packages/contracts/src/quota-control.ts`)입니다. CLI는 같은 경로를 `/api/cli/quota-control`로 씁니다.

| 요청 | 본문 |
|---|---|
| `GET /api/quota-control` | |
| `POST /api/quota-control/first` | `{connectionId, duration: "fiveHour"\|"sevenDay"\|"until"\|"manual", until?}` (`until`은 `duration: "until"`일 때만, 오프셋 있는 ISO) |
| `POST /api/quota-control/first/clear` | `{family}` (프로바이더 id, 예: `anthropic`) |
| `POST /api/quota-control/open/:connectionId` | `{enabled, confirm?}`. 켤 때 `confirm: true`가 없으면 409 `confirmation_required`와 보여 줄 문구(`details.risk`) |
| `POST /api/quota-control/active-hours` | `{hours: {from: "08:00", to: "23:00"} \| null}` |

응답의 주요 필드: `first[]`(상태 `active`/`waiting`, 이유, 복구 시각, `standIn`), `accounts[]`(`canFirst`, 두 한도 창, `open`: 지원 여부와 이유, 켜짐, 멈춤, 다음 시각, 최근 결과), `activeHours`, `timeZone`, `history[]`(최근 100개). 표시 문구는 `firstStateText`, `openStateText`, `openOutcomeLabels`, `openCaution`, `firstNote`를 그대로 씁니다.

## 코드와 저장 파일

- `apps/control/src/account-first.ts`, `native-account-balancer.ts`: 먼저 쓰기의 저장과 적용
- `apps/control/src/window-opener.ts`: 미리 열기의 판단·요청·확인
- `apps/control/src/quota-control.ts`, `quota-control-routes.ts`: 서비스, 설정 행, API
- `scripts/agentos-cli/quota.ts`: CLI와 TUI
- 비공개 저장소: `native-account-first.json`, `native-window-open.json`(켠 계정·시간대), `native-window-open-state.json`(상태·최근 기록). 시도 기록은 데이터베이스 `settings`의 `quota.window-open.*`(2주 뒤 삭제)
- 테스트: `tests/integration/window-opener.test.ts`, `quota-control.test.ts`. 가짜 공급자와 가짜 시계만 씁니다. **실제 계정으로는 확인하지 않았습니다.**
