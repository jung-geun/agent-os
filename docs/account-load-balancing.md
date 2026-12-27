# 여러 구독 계정에 걸친 가중치 기반 로드밸런싱

> 처음 연결하는 분은 [모델 계정 연결하기](model-connections.md)부터 보세요. 이 문서는 연결이 여러 개일 때 실행을 나누는 규칙입니다.

코드: `apps/control/src/native-account-balancer.ts` (선택·가중치·설정), `native-failover.ts` (실행 중 429 처리),
`native-agent.ts` `route()` (실행 시작 시 선택), `native-model-overview.ts` (`/usages` 분배 비율).
테스트: `tests/integration/native-account-balancer.test.ts`.

## 왜 바꿨나 (2026-12-12 사고)

메인 실행이 claude-opus-5-5로 2시간 20분, 34턴, 토큰 9.3M을 쓴 뒤
`Anthropic 사용량·속도 제한(429, rate_limit_error) — 4021초 뒤 … [provider_rate_limited · rate limited (retry after 4021s)]`로 실패했다.
같은 시각 하위 에이전트 3개도 429(retry after 4060s, 4027s)를 받았다. 세 Retry-After가 모두 같은 시각(≈02:00)을 가리킨다.
메인과 하위 에이전트 넷이 **한 계정의 5시간 창**에 몰려 있었다는 뜻이다.

옛 코드의 문제:

1. `rankAccounts`는 결정적 정렬(7일 창이 먼저 끝나는 계정 → 5시간 사용률 → 대화의 연결)이라 모든 실행이 같은 계정으로 갔다.
   동시에 도는 실행 수도, 플랜 크기(Max 20x와 Team 5x)도 고려하지 않았다.
2. 429 뒤 쉬는 시간(cooling)은 Retry-After와 상관없이 15분 고정이었다(4021초짜리 제한인데 15분 뒤 다시 시도해 또 실패).
3. 실행 중 429가 나도 다른 계정이 "cooling 아님"이 아니면(이미 다른 실행이 그 계정을 식혀 두었으면) failover 체인의
   "같은 프로바이더의 다른 모델"로 넘어갔다. 한도는 계정 단위라서 같은 계정에서 또 429가 나므로 시도만 낭비된다.
4. 메인 실행은 한 턴이라도 진행했으면 `nextAttempt`로는 계정을 바꾸지 않는다. 그래서 failover가 포기하면 그대로 실패한다.
5. 실패 메시지에 "다른 계정이 없음"인지 "모든 계정이 소진됨(언제 풀림)"인지가 나오지 않았다.

## 가중치

    w = manual × plan × headroom × urgency × health × load      (사용할 수 없는 계정은 0)

| 요소 | 값 | 이유 |
|---|---|---|
| manual | 소유자 지정 0~10(기본 1). 0이면 다른 계정이 있는 동안 쓰지 않음 | 소유자가 직접 조절 |
| plan | 라벨·플랜의 `NNx`(Max 20x→20, Team 5x→5). 배수 없는 Max·Enterprise→5, Pro/Plus/Team→1, ChatGPT Pro→6. 모르면 같은 프로바이더 계정 중 아는 값의 평균(하나도 모르면 1) | 남은 비율 × 플랜 크기 ≈ 남은 절대 한도 |
| headroom | 살아 있는 창(5h, 7d, 모델별 창)의 남은 비율로 `0.8·min + 0.2·평균`. 사용량을 모르면 0.5 | 가장 빡빡한 창이 실제 429를 결정함 |
| urgency | `1 + (가장 긴 창의 경과 비율) × (그 창의 남은 비율)`, 1~2 | 곧 리셋되는 창에 남은 한도는 리셋 때 사라지므로 먼저 씀(옛 규칙의 장점은 유지) |
| health | `max(0.2, 1/(1+0.5·최근 10분 비쿼터 오류))` × `clamp((가장 빠른 첫 토큰 시간+2초)/(이 계정의 값+2초), 0.5, 1)` | 오류가 잦거나 느린 계정은 덜 씀. 2초 여유로 ms 단위 차이는 무시 |
| load | `1/(1+이 계정에서 지금 도는 실행 수)` | 메인과 하위 에이전트가 한 계정에 몰리지 않게 |

- 0이 되는 경우: 살아 있는 창 하나라도 98% 이상 사용(`exhaustedAt`), 프로바이더가 계정을 거부함, 429 뒤 cooling 중, 수동 가중치 0.
- 모든 계정이 0이면: 가장 빨리 풀리는 계정(cooling 끝 또는 소진된 창의 리셋 시각. 모르면 뒤로, 수동 0은 맨 뒤)을 고르고
  대화에 `⚠️ 계정 N개가 모두 한도 소진·대기 중이라 가장 빨리 풀리는 X(으)로 시도합니다 · 복구 예정 …`을 알린다(`run.failover` 공지).

## 선택: smooth weighted round-robin (SWRR, nginx 방식)

가중 무작위 대신 SWRR을 골랐다.

- **결정적이다.** 테스트로 정확한 순서를 검증할 수 있다(5:1:1 → `a a b a c a a`, 20x:5x → 1000번 중 800:200).
- **한 주기 안에 비율에 도달한다.** 무작위는 적은 횟수에서 크게 치우칠 수 있다.
- **동시에 고르는 실행이 겹치지 않는다.** 한 응답에서 spawn_agent를 여러 번 부르면 실행들이 거의 동시에 계정을 고른다.
  무작위로 뽑으면 같은 계정에 겹칠 수 있지만, SWRR은 고를 때마다 상태가 바뀌어 자연스럽게 나뉜다.
- 가중치는 고를 때마다 다시 계산한다(남은 한도가 줄면 비율도 따라 바뀜). 막힌 계정은 쌓아 둔 몫을 0으로 초기화해서
  돌아왔을 때 한꺼번에 몰리지 않게 한다.

## sticky와 분산

| 시점 | 동작 | 근거 |
|---|---|---|
| 새 실행(메인)·새 하위 에이전트 시작 | LB로 고름 | 실행 단위로 나누면 부하가 고르게 퍼지고, 새 하위 에이전트는 빈 대화 기록으로 시작하므로 잃을 캐시가 없음 |
| 한 실행 안의 다음 턴, 일시 오류 뒤 재시도 | 같은 계정 유지(hard sticky) | 프롬프트 캐시는 계정별이다. 실행 중에 계정을 바꾸면 매 턴 전체 입력을 새로 내야 해서(캐시 쓰기) 비용과 한도 소모가 커짐 |
| 같은 대화의 다음 실행, 이어 하는 하위 에이전트 | 지난 실행의 계정을 유지. 단 그 계정이 쓸 수 있고 가중치가 최고 계정의 50% 이상일 때만(soft affinity) | 긴 대화 기록은 직전 계정에 캐시돼 있을 수 있음. 그 계정이 많이 나빠지면 분산을 우선함 |
| 실행 중 429·쿼터 오류 | 같은 실행 안에서 다른 계정으로 바로 넘어가 대화 기록을 그대로 이어감 | 쿼터는 계정 단위라서 다른 계정은 성공함. 같은 모델이라 기록을 이식할 필요도 없음 |

load 요소 때문에 메인이 쓰는 계정은 그만큼 가벼워진다. 그래서 하위 에이전트들은 다른 계정으로 퍼진다
(동등한 계정 2개에 메인 1 + 하위 3 → 2:2, 테스트 있음).

## 429 처리

> 0.1.59부터 429의 종류(순간 제한, 모델 한도, 계정 한도, 팀 한도, 지출 한도, 과부하, 원인 미상)를 나눠 다르게 처리합니다. 규칙은 [rate-limits.md](rate-limits.md)에 있습니다. 아래에서 그 문서와 다른 내용은 그 문서가 우선합니다.

1. `quotaFailure`가 실제 코드(`provider_rate_limited`, `provider_billing`, worker 분류 `rate_limited`/`quota_exceeded`)와
   실행 오류 텍스트 `[provider_rate_limited · …]`를 인식한다. failover의 `classifyFailure`는 원래부터 quota로 분류했다.
2. Retry-After가 있으면 그 시간만큼 정확히 쉰다. 없으면 종류에 따라 다르다(순간 제한은 몇 초, 원인 미상은 30초부터).
   15분은 한도를 다 썼다고 했는데 초기화 시각을 모를 때만 쓴다. 이미 더 길게 쉬는 중이면 줄이지 않는다.
3. 실행 중간 턴에서 429가 나면 `NativeFailover.recover`가 계정을 식히고, 쓸 수 있는 다른 계정이 있으면 `run.binding`을
   그 계정으로 정하고 같은 실행을 이어간다(`run.retry` change:`account`, `connectionLabel`/`fromConnectionLabel`).
   계정 전환은 `maxRecoveries`(10)에 세지 않고 실행당 10번까지 따로 센다. 서킷 브레이커도 올리지 않는다(모델 고장이 아님).
4. 다른 계정이 없으면 failover 체인으로 간다. 이때 **그 모델을 서빙할 수 있는 계정이 하나라도 남은 모델만** 시도한다
   (같은 프로바이더의 다른 모델은 같은 소진 계정을 쓰므로 건너뜀).
5. 그것도 없으면 실패한다. 메시지 끝에 `— 이 프로바이더에 전환할 다른 계정이 없습니다 (가장 빠른 복구 …)` 또는
   `— 이 프로바이더의 계정 N개가 모두 한도 소진·대기 중입니다 (가장 빠른 복구 … KST)`를 붙인다.
6. 하위 에이전트의 `nextAttempt`도 쿼터 실패에는 다른 계정이 있을 때만 다시 시도한다. 추론 강도를 올리거나 상위 모델로
   올려도 같은 소진 계정에 걸리기 때문이다.

## 설정 (agentos_settings)

- `models.balancer`: `weighted`(기본) | `priority`(옛 방식: 한도 기간이 먼저 끝나는 계정 하나에 몰아 씀. 수동 0은 제외)
- `models.accountWeights`: `{"<연결 id 또는 라벨·이메일 일부>": 0~10 | null}`. 지정한 계정만 바뀌고, null은 기본 1로 되돌린다.
  읽으면 로그인된 계정마다 `{connectionId,label,weight}`가 나온다.
- 저장 위치는 private store의 `native-account-balancer.json`이다(웹 검색·음성 설정과 같은 방식). 관리자가 바꾸고 감사 기록에 남는다.

## 표시

- `/usages`(텍스트): 계정이 여럿이면 각 계정에 `· 분배 62% (w 31.9)`, 수동 0이면 `· 사용 안 함 (가중치 0)`을 붙인다.
  각주에서 분배 %의 뜻을 설명한다. 응답 데이터에 `weight`, `share`, `manualWeight`, `balancer`를 추가했다.
  `preferred`는 분배가 가장 큰 계정으로 계속 채운다(상단 상태표시줄 호환).
- 웹 `/usages` 패널(`agent-chat-usages.tsx`): "다음 실행" 태그 자리에 "분배 N%" 태그를 보여 주고, 툴팁에 가중치를 넣었다.
  share가 없는 옛 서버 응답이면 예전처럼 "다음 실행"을 보여 준다.
- 아직 없는 것: 웹에서 수동 가중치를 바꾸는 UI(지금은 agentos_settings·CLI로만 바꿀 수 있음), 상단 상태표시줄의 분배 표시
  (다른 작업 영역이라 건드리지 않음).

## Quota-aware automatic routing

Automatic model selection prefers eligible signed-in accounts in both balancing modes. A paid fallback requires both the existing API permission (the child API policy or a configured main fallback) and live evidence that the applicable sign-ins are exhausted. Missing or failed readings, generic rate-limit cooldowns, and weight zero do not establish exhaustion. Explicit API selections and exact account pins remain separate routes.

Claude family-specific windows apply only to that family. When eligible Fable accounts are exhausted, the router can continue on subscribed Opus; shared windows still apply to both. If the provider cannot serve the run (including an API key without credits), failover can continue on a configured compatible alternate with the completed transcript. A CLI connection is not an implicit substitute.
