# 모델 등급표·평가표 (Claude · OpenAI · Gemini)

확인 날짜: **2026-12-18** (4단 사다리·이전 세대 배제·점진적 상향: 2026-12-19, 가격·성능 수치는 그대로). 코드의 등급표는 `apps/control/src/model-tiers.ts`(이 문서와 같은 내용)이고, 하위 에이전트 모델 선택(`spawn_agent`의 `tier`, `agent.subagentModels`), 메인 모델의 등급 매핑(`orchestrator.mainTier`·`orchestrator.tier`), 실패 재시도의 "한 등급 위 모델", 제목·요약용 소형 모델(`light`)이 모두 이 표를 씁니다. 표에 없는 새 모델은 이름 규칙(Haiku/Luna/Flash-Lite → light, Sonnet/Sol/Terra/Hydrogen/Flash → standard, Opus/Carbon/Neon/Pro → heavy, Fable/Mythos/Astra → frontier)으로 등급을 정하고, 같은 등급의 표에 있는 모델보다 버전이 새로우면 먼저 고릅니다.

## 고비용 모델: 기본 꺼짐 (2026-12-26)

- 설정 › 모델 등급의 `frontier`에서 전체 또는 제공사·계열별로 켭니다. `agent.subagentModels.top`을 비우거나 `"blocked"`로 두면 꺼집니다. 기존 `"allow"`는 전체 허용을 유지합니다. 예: `{"top":["openai","fable"]}`. 선택 항목은 `anthropic`, `openai`, `fable`, `mythos`, `astra`입니다. 선택 허용 목록은 같은 설정의 구버전 호환 보조 파일에 저장합니다. 채팅 관리자는 `/settings frontier openai,fable`처럼 직접 바꿀 수 있습니다(`off`: 끄기, `allow`: 모두 켜기).
- 꺼진 모델은 하위 작업, 자동 상향, 오류 대체, 오케스트레이터, 목표 판정·조언자가 고르지 않습니다. OpenAI의 heavy 대용은 Sol(high)입니다. heavy까지 실패하면 승인 후 고비용 모델을 쓸 수 있다고 알립니다.
- `spawn_agent`가 꺼진 `model` 또는 `tier: "frontier"`를 요청하면 연결·과금 종류, 등급표의 입력·출력 단가(USD/MTok), 작업 제목, 이유(`modelReason`)를 카드로 보여 줍니다. 소유자·관리자의 **한 번 허용**은 같은 하위 작업과 그 재시도에만 적용됩니다. 거절·시간 초과·승인할 사람 없음이면 시작하지 않고 heavy로 계속하라고 알립니다. 전체 권한은 카드 없이 바로 승인하고 기록하며, 허용된 도구만은 바로 거절합니다.
- 사람이 `/model`이나 모델 칩에서 그 대화의 모델을 직접 고르면 그대로 사용합니다. 메인 에이전트가 하위 모델을 지정하는 것은 이 예외가 아닙니다.

## 4단 사다리와 점진적 상향 (2026-12-19)

소유자 방침: "같은 계열은 최신 세대만, 기본은 낮은 등급부터, 실패하면 effort를 먼저 올리고 그다음 등급을 올린다(haiku < sonnet < opus < fable)".

| 등급 | Claude | OpenAI | Gemini | 시작 effort |
|---|---|---|---|---|
| light | Haiku 5.5 | GPT-6 Luna | 3.5 Flash-Lite | low |
| standard | Sonnet 5.5 | GPT-6.2 Sol · 6.1 Terra | Helium · 4 Hydrogen | medium |
| heavy | Opus 5.5 | Sol (high, heavy 대용) | 4 Carbon · 4 Neon | medium |
| frontier | Fable 5.2 · Mythos 5.2 | Astra (각 연결이 제공하는 최신 세대) | (없음 — 사다리가 heavy에서 끝남) | medium |

- **이전 세대 배제**: 같은 프로바이더·같은 계열(표의 family: opus, sonnet, astra, flash-lite …)에서 새 버전을 같은 과금 종류(구독/API 키) 연결이 내주면 옛 버전은 자동 선택 후보에서 빠집니다. 옛 버전의 입력+출력 단가 합이 새 버전보다 **20% 이상 낮을 때만** 남깁니다. 가격이 같거나 표에 없으면 최신만. 지금 표에서는 모든 이전 세대가 같은 가격이거나 더 비싸서 빠집니다(예: GPT-6.2 Astra = 6.3과 같은 $8/$40 → 6.3만; Haiku 4.5 $1/$5 → Haiku 5.5만). 표에 없는 새 모델은 기존 규칙(표의 최신보다 버전이 높으면 먼저)을 따르고, 소유자·메인 에이전트가 정확히 지정한 모델(`/model`, `spawn_agent` `model`, 정의 파일 `model`)은 그대로 씁니다. 다른 계열(예: Gemini 3.8 Flash와 4 Hydrogen)은 같은 계열로 보지 않습니다.
- **시작 등급**: 하위 에이전트는 `model`·`tier`가 없으면 작업의 난이도·중요도로 시작 등급을 고르고(아래 "작업의 난이도·중요도"), `tier`는 시작 등급입니다. 대화에서 `/model`로 고른 모델은 바꾸지 않습니다. 자동 기본값과 오케스트레이터는 고비용 차단을 따릅니다.
- **실패 시 상향**(실행 오류·시간 한도·도구/턴 한도, 하위가 최종 답을 `FAILED:`로 시작해 스스로 실패를 보고한 경우): ① 같은 모델에서 effort를 high로(이미 high 이상이면 한 단계씩) 모델 최대(xhigh)까지 → ② 같은 프로바이더의 다음 등급 모델(그 등급 시작 effort) → ③ 다시 effort … 최대 `maxAttempts`회(기본 6, 첫 시도 포함). 정확히 지정한 모델은 effort만 올립니다. 쿼터·요청 한도는 상향하지 않고 계정 밸런서가 다른 계정으로 옮깁니다(예전과 같음).
- **학습**: 작업 종류(역할 · 정의 이름 · 지정한 tier)마다 마지막 성공이 필요했던 단계(등급×effort 단계)를 개인 저장소 `model-escalation-learned.json`에 기억해 다음엔 그 단계부터 시작합니다. 그 단계에서 **5회 연속 성공**하거나 **7일**이 지나면 다음 하나는 **한 단계 낮춰 시험**(디로드)하고, 성공하면 기록이 내려가고 실패하면 다시 올라갑니다.
- **표시**: `run.retry` 이벤트의 선택 필드 `ladder`("haiku·low → effort high → sonnet·medium")가 채팅 하위 카드·재시도 줄, `list_agents`(`ladder …`), Discord 하위 스레드와 부모의 하위 줄(🪜)에 보입니다. `spawn_agent` 응답에 시작 단계(학습·디로드 여부)와 시도 횟수가 붙습니다.
- **등급별 시작 effort** `agent.modelTierEfforts`: `"auto"`(light low, 나머지 medium) 또는 `{"light":"medium","heavy":"high"}`(low/medium/high). 설정 › 모델 등급 표의 "시작 effort" 열.
- **설정** `agent.modelEscalation`: `"progressive"`(기본, 위 규칙) · `"fixed"`(예전: 기본 standard, effort 한 번 → 한 등급 위, heavy·frontier는 한 등급으로 봄, 3회, 학습 없음) · `{"mode":"progressive","maxAttempts":1~12,"learn":true,"deloadDays":7,"deloadAfter":5}`.
- 모델 오류 대체(`agent.fallbacks`, native-failover)는 상향이 아니라 장애 대응이라 예전 3등급 기준(heavy = heavy + 허용한 frontier)을 그대로 씁니다.

`gpt-6.3-astra`는 **이 ChatGPT 연결에서** 확인된 경우에만 그 구독의 자동 선택 후보에 들어갑니다. 계정의 Codex 목록에 있거나 직접 보낸 요청에 성공하면 확인됩니다. 목록에 없으면 미확인일 뿐 구독에서 못 쓴다는 뜻은 아닙니다. 실제 모델 접근 거부만 그 연결에 24시간 저장합니다. 요청 성공 또는 새 로그인은 거부 기록을 지우고, 한도·네트워크·로그인 오류는 접근 상태를 바꾸지 않습니다. 미확인 상태를 자동으로 시험하지 않으며, 구독으로 선택한 Astra는 API 키로 자동 전환하지 않습니다. [사용 가능 여부 확인 방법](model-connections.md#chatgpt에서-gpt-63-astra-확인)

## 자동 선택 허용 목록과 작업 난이도·중요도 (2026-12-20)

### 어떤 모델을 자동으로 고르는가 (`model-allowlist.ts`, 설정 `agent.modelTiers`)
소유자 지시: "OpenAI GPT-6.3 Astra · 6.2 Sol · 6.1 Terra · 6 Luna, Claude Fable 5.2 · Opus 5.5 · Sonnet 5.5 · Haiku 5.5만 쓰고, 더 새 모델이 나오면 그 자리에 바뀌기만 하면 된다. gpt-5.5-pro 같은 예전·고가 모델은 자동으로는 쓸 필요가 없다. 직접 지정하면 쓴다."

| 등급 | Claude | OpenAI | Gemini |
|---|---|---|---|
| frontier | Fable | Astra | (칸 없음) |
| heavy | Opus | Sol (high, heavy 대용) | (칸 없음) |
| standard | Sonnet | Sol, Terra(Sol이 없을 때) | (칸 없음) |
| light | Haiku | Luna | (칸 없음) |

- 칸은 **계열 이름**입니다(버전 없음): 같은 계열의 더 새 버전이 카탈로그에 나타나면 그 버전이 자동으로 자리를 잇습니다(Sonnet 5.6, GPT-6.4 Astra). 계열 이름이 정확히 같아야 합니다: `gpt-5.5-pro`(pro), `gpt-6.3-astra-mini`, `…-preview`, `claude-opus-5-5-fast`, `gpt-5.4-nano`는 자동 선택에서 빠지고, Gemini는 칸이 없어 기본으로 빠집니다.
- 이 목록은 **모든 자동 경로**가 씁니다: 하위 에이전트 자동 선택, 점진적 상향의 다음 등급, 오류 대체 모델(failover), /goal 판정, 제목·요약용 소형 모델(light-model·native-titles). `spawn_agent`의 `model`, `/model`, 정의 파일의 model, `agent.subagentModels`의 등급별 목록은 자동 선택 허용 목록과 별개입니다. 다만 `/model`로 직접 고른 대화를 제외하면 고비용 차단은 그대로 적용합니다.
- **원인(gpt-5.5-pro가 heavy로 골라진 일)**: 표에 OpenAI heavy가 없는데 `gpt-5.5-pro`는 표에도 없어서 이름 규칙(`pro` → heavy)이 heavy로 분류했고, "표에 없는 새 모델은 같은 등급의 표 모델보다 버전이 높으면 먼저"라는 규칙이 이를 OpenAI의 유일한 heavy 후보로 올렸습니다. 이름 규칙에는 표 밖 모델을 거르는 관문이 없었습니다. 이제 자동 경로는 이름 규칙이 아니라 위 칸만 봅니다.
- **조정**: 설정 › 모델 등급의 표(아래 "설정 화면"), 또는 설정 `agent.modelTiers`(omp의 등급별 모델 설정처럼). `"auto"`(기본) 또는 `{"anthropic":{"light":["haiku"],…},"openai":{…},"google":{"standard":["hydrogen"],"heavy":["carbon"]}}`. 칸에는 계열 이름(자동 승계) 또는 모델 id(그 모델만)를 적고, Gemini를 쓰려면 `google`에 칸을 추가합니다. 프로바이더 키를 빼면 그 프로바이더는 자동 선택에서 빠집니다.

### 설정 화면: 설정 › 모델 등급 (2026-12-20)
설정 앱의 "모델" 묶음에 **모델 등급** 항목이 있습니다(`/agent-settings/model-tiers`, 소유자 전용; 설정 › 에이전트에서도 링크). omp의 모델 등급별 설정처럼 표 하나로 고칩니다.

- **표**: 행은 등급(light · standard · heavy · frontier)과 역할(메인 대화 기본 · 하위 에이전트 기본 · 백그라운드 자동화 · 제목·곁가지 소형 모델), 열은 **연결된 계정이 모델을 내주는 프로바이더**(Claude · OpenAI; Gemini는 계정이 연결돼 있으면 "기본 제외 — 추가" 스위치와 함께 열로 나옵니다)와 "시작 effort · 설정".
- **등급 칸**: 드롭다운 — **자동 — 최신 승계 (현재: sonnet-5-5)**(기본: 계열 이름으로 저장되어 새 버전이 나오면 그 자리를 이음), **사용 안 함**, 또는 그 프로바이더의 연결된 모델 하나(그 모델만, 자동 승계 없음). 허용 목록 밖 모델을 고르면 **"자동 선택 목록 밖(직접 지정)"** 경고 배지가 붙고 그대로 쓰입니다. 칸 아래에 지금 실제로 선택되는 모델(구독/API 구분, 구독과 API 키가 다른 버전을 내면 둘 다), 등급표의 가격(입력/출력 $/MTok)·컨텍스트·기본 effort가 보입니다.
- **시작 effort**(등급 행마다 low/medium/high)와 행·전체 **기본값으로 되돌리기**.
- **역할 행**: 메인 대화 기본 모델과 effort(`agent.defaultModel`, `agent.effort`), 하위 에이전트의 프로바이더 분산·API 키 사용(`agent.subagentModels`의 mode·api; 등급별 후보 목록이 있으면 "표보다 먼저 쓰인다"는 안내와 지우기 버튼), 백그라운드 자동화(`agent.backgroundModel`), 제목·곁가지 소형 모델(읽기 전용: 기본 모델 프로바이더의 light 칸을 따름).
- 자동 제목과 RSS 요약은 독립 백그라운드 요청이며, 로컬 Ollama 소형 작업 모델을 켰다면 그 모델, 아니면 기본 프로바이더의 `light` 모델만 호출한다. 실패하거나 해당 모델을 쓸 수 없으면 기존 제목 또는 피드 목록 알림을 유지한다. 대화 모델로 대체하지 않는다. 대화의 다음 요청을 준비하는 문맥 압축 정책은 별도다.
- **점진 상향 사다리 미리보기**: 프로바이더마다 한 줄(`light haiku·low → effort high → effort xhigh → standard sonnet·medium → … → frontier fable·medium → …`; 최대 시도 수를 넘는 단계는 흐리게), 상향 방식(progressive/fixed)·최대 시도 수·학습 켜기(`agent.modelEscalation`), 그리고 아래 난이도·중요도 → 시작 등급 표(읽기 전용).
- **지금 상태**(접이식): 지금 선택되는 모델과 그 모델을 내는 계정(구독/API), 자동 선택에서 제외된 모델과 이유(예: `gpt-5.5-pro — 이전 세대·표 밖 (pro 계열)`, `claude-haiku-4-5 — 이전 세대 — 같은 계열의 claude-haiku-5-5가 대신함`, `gemini-4-carbon — Gemini는 기본 제외`).
- **저장**: 칸을 바꾸면 바로 저장합니다(화면에 먼저 반영하고, 서버가 거절하면 되돌리고 그 칸에 오류를 표시). 새 API는 없고 기존 설정 API(`PUT /api/agentos-settings/<키>`)에 기존 모양 그대로 보냅니다: `agent.modelTiers`는 `"auto"` 또는 전체 객체(자동 = 기본 계열 이름, 모델 고정 = `["모델 id"]`, 사용 안 함 = 그 등급 키 없음, Gemini 추가 = `"google":{"heavy":["carbon","neon"],"standard":["hydrogen"],"light":["flash-lite"]}`), `agent.modelEscalation`은 `"progressive"`/`"fixed"` 또는 객체, `agent.backgroundModel`은 `light`/`default`. **새로 시작하는 실행부터 적용**되고 실행 중인 작업은 시작할 때의 모델을 그대로 씁니다.
- **새 설정 `agent.modelTierEfforts`**: 등급별 시작 effort. `"auto"`(기본: light low, 나머지 medium) 또는 `{"light":"low|medium|high",…}`. progressive 사다리의 각 등급 첫 단계가 씁니다(모델이 그 강도를 지원하지 않으면 가장 가까운 강도; fixed 모드와 직접 지정한 effort에는 쓰이지 않음). `agent.modelEscalation`과 다른 파일(`model-tier-efforts.json`)에 저장해 이전 버전이 읽어도 깨지지 않습니다.
- 화면이 보여 주는 "지금 선택되는 모델"·제외 이유·사다리는 서버가 계산합니다(`apps/control/src/model-tier-view.ts`: 설정 목록 응답의 `agent.modelTiers` 항목에 붙는 읽기 전용 선택 필드 `detail`). 선택 규칙은 `model-allowlist.ts`·`model-tiers.ts`·`native-model-escalation.ts`의 함수를 그대로 부르므로 화면과 실제 선택이 어긋나지 않습니다.

### 작업의 난이도·중요도로 시작 등급 고르기 (`native-task-class.ts`)
`spawn_agent`에 `model`·`tier`를 주지 않거나 `tier:"auto"`면 작업 설명으로 **난이도**(trivial < simple < moderate < hard < expert)와 **중요도**(low < normal < high < critical: 운영 영향·되돌리기 어려움·보안·릴리스)를 판정해 시작 (등급, effort 단계)를 고릅니다. 단계: 0 = 등급의 시작 effort, 1 = high, 2 = 모델의 최대(xhigh). 실패하면 기존 사다리대로 effort → 다음 등급으로 오릅니다.

| 난이도 \ 중요도 | low | normal | high | critical |
|---|---|---|---|---|
| trivial | light·0 | light·0 | light·0 | light·1 |
| simple | light·0 | light·0 | light·1 | standard·0 |
| moderate | standard·0 | standard·0 | standard·1 | heavy·0 |
| hard | standard·1 | heavy·0 | heavy·1 | heavy·2 |
| expert | standard·1 | standard·2 | heavy·2 | heavy·2 |

- **판정**: (a) 규칙 — 키워드(리팩터·마이그레이션·보안·릴리스·운영·배포·롤백·결제·force-push·오타·목록 …, 한글·영어), 길이, 역할(coding은 한 단계 위에서 시작), 범위(여러 경로·"모든 파일"), 정의 에이전트 이름(review·audit·security). expert는 결정적인 단어나 매우 긴 작업에서만 나옵니다. (b) 규칙이 확신하지 못할 때(신호가 하나도 없는 보통 길이의 작업, 서로 충돌하는 신호)만 가장 싼 모델에 구조화 JSON 한 번(5초 제한, `NativeTitles.sideText` 경로). 오류·시간 초과·잘못된 JSON이면 규칙 결과를 그대로 쓰고, 모델은 중요도를 규칙보다 낮추지 못합니다.
- **학습과 합침**: 학습 기록은 (역할·정의·난이도) 종류마다 있고, 학습한 단계가 판정한 시작 단계보다 높으면 그것을, 아니면 판정을 씁니다(더 높은 쪽). 디로드(한 단계 낮춰 시험)는 그대로입니다.
- **지정한 model·tier**: `agent.modelEscalation.respectExplicit`(기본 true)이면 지정을 유지하고, 판정한 등급보다 **두 단계 이상** 높게 지정했으면 응답에 "이 작업은 simple/normal로 판정됨 — haiku부터 시작을 권장(지정 유지)"을 덧붙입니다. false면 지정을 무시하고 판정을 쓰며 "자동: … (지정 X 대신 판정 사용)"이라고 알립니다.
- **표시**: `spawn_agent` 응답, `list_agents`, `run.started`의 선택 필드 `auto`("자동: 난이도 moderate · 중요도 high → sonnet·high"), 채팅 하위 카드의 모델 줄.

### 메인 대화의 모델과 메신저 (2026-12-20)
기본 모델(`agent.defaultModel`)을 바꾸면 **대화가 따로 모델을 고르지 않은 모든 대화**(웹·Discord·텔레그램 …)의 다음 메시지부터 새 기본 모델로 실행됩니다. 이전에는 `orchestrator.mainTier`의 기본값이 heavy여서 그런 대화가 기본 모델이 아니라 그 프로바이더의 heavy 모델(Opus)로 실행되었고, 기본을 Sonnet으로 바꿔도 메신저에는 반영되지 않았습니다(웹 입력창 칩은 그 대화의 지정 모델이라 그대로 반영). 이제 `mainTier`의 기본은 `default`이며, 소유자가 직접 `heavy`를 고른 경우에만 heavy 모델로 실행하고(옛 설정 파일의 heavy는 직접 고른 것이 아니라 옛 기본값이므로 default로 읽음), `/model`이 "이 대화의 모델: X — 이 대화만 (기본 Y)", "… — 기본 모델을 따름", "… — 메인 대화 등급 heavy (기본 Y)"로 어느 경우인지 보여 줍니다. 입력창 칩·`/model`로 고른 모델은 그 대화만 바꿉니다. 프로젝트 오케스트레이터 대화는 `orchestrator.tier`(기본 heavy)를 그대로 따릅니다.

## 구독 먼저, API 키는 대체

하위 에이전트 모델을 자동으로 고를 때(등급 지정·기본):

1. **구독 층**: 구독(OAuth·가져온 로그인, 플랜이나 쿼터 창이 있는 계정) 연결이 있는 모든 프로바이더가 그 구독 연결이 내주는 해당 등급 최선 모델을 후보로 냅니다. 이 안에서만 분산(지금 일하는 하위가 적은 프로바이더 우선 + 등급별 번갈아 고르기)합니다.
2. **API 층**: 구독 후보가 하나도 쓸 수 없을 때(없음·한도 소진·요청 한도 대기·오류 격리·가중치 0·구독 만료)만 API 키 연결 후보를 씁니다. `spawn_agent` 응답과 `list_agents`에 `API 대체 — 구독 후보 쿼터 소진 (Claude 한도 소진, Codex 한도 소진) → API`처럼 이유가 붙습니다. 구독이면 `구독`.

같은 프로바이더 안의 계정 선택은 계정 밸런서(`native-account-balancer.ts`)가 그대로 합니다: 구독 계정 가중치 LB → 구독이 모두 막히면 그 프로바이더의 API 키. 메인 에이전트가 `model`을 정확히 지정하면 그 모델을 내는 구독 연결을 먼저, 쓸 수 없거나 없으면 API 키를 씁니다.

설정 `agent.subagentModels`의 `api`: `"fallback"`(기본, 위 규칙) · `"mix"`(API 키도 일반 후보, 구독 다음 순서; 소유자의 등급별 목록이 있으면 그 순서) · `"never"`(하위 에이전트에 API 키를 쓰지 않음; 구독 후보가 없으면 메인 모델을 그대로 씀).

## 등급 기준

- **light**: 소형·저가(고빈도, 간단한 작업). **standard**: 일상 작업용 중형. **heavy**: 대형(Opus급). **frontier**: 최상위 가격대(Fable급, Opus의 약 두 배).
- 등급은 각 사가 그 모델을 무엇에 쓰라고 하는지, 어느 모델과 비교하는지, 가격, 공식 벤치마크로 정했습니다.
- **성능 점수(0~100)**: 상대 추정치입니다. 프로바이더가 Artificial Analysis Intelligence Index(v5.0 / v5.0.2)를 공개한 모델은 그 값 + 30, 나머지는 공식 비교표(Terminal-Bench 4.x, GDPval-AA, FrontierCode, OSWorld 2.1, HLE 등)에서 지수가 있는 모델 옆에 놓았습니다. 벤치마크 수치 자체가 아닙니다.
- **상대 비용**: 출력 $/MTok ÷ 10 (Claude Sonnet 5.5·GPT-6.2 Sol = 1.0). 구독은 토큰당 요금이 없지만 쿼터를 대략 같은 비율로 씁니다.
- **등급 안 순서 = 자동 선택 순서**: 성능 대비 비용. 예) Claude Fable 5.2는 두 배 가격이라 2026-12-19부터 heavy 위 frontier 등급, Gemini heavy는 Carbon이 Neon보다 먼저(Google이 어려운 작업에 올려 보내라는 모델).
- 이전 이름 규칙에서 바뀐 것: **GPT Sol heavy → standard**(OpenAI의 "일상 작업" 모델, Sonnet과 같은 가격), **GPT Astra 새로 heavy**, **Gemini 4 Neon standard → heavy**, **Gemini 4 Hydrogen light → standard**(Google이 Sonnet 5.5·GPT-6.1 Terra와 비교), Claude Fable·Mythos와 GPT Astra는 2026-12-19부터 frontier(Fable과 Astra는 같은 $8/$40). 음성·이미지·임베딩·Live·TTS 모델과 폐지된 모델(Gemini 4 Argon 등)은 등급으로 고르지 않습니다.
- "—"는 공식 문서에서 확인하지 못한 값입니다(추측하지 않음).

## Claude (Anthropic)

| 모델 | 등급 | 점수 | 성능 근거(공식) | 가격 입력/출력 $/MTok | 컨텍스트 | 기본 effort | 확인 | 출처 |
|---|---|---|---|---|---|---|---|---|
| claude-opus-5-5 | heavy ① | 89 | AA Index v5.0.2 59.1; Terminal-Bench 4.0 66.4%, GDPval-AA 1846, OSWorld 2.1 81.8% | 4 / 20 | 1M | medium | 2026-12-18 | [overview](https://platform.claude.com/docs/en/models/overview), [발표](https://www.anthropic.com/claude-opus-5-5) |
| claude-fable-5-2 | frontier ① | 95 | AA Index v5.0.2 64.8; Terminal-Bench 4.1 65.8% (OpenAI 비교표) | 8 / 40 | 1M | high | 2026-12-18 | [overview](https://platform.claude.com/docs/en/models/overview), [OpenAI 비교표](https://openai.com/index/introducing-gpt-6-3-astra/) |
| claude-mythos-5-2 | frontier ② | 95 | Fable 5.2와 같은 능력(검증 조직 전용) | 8 / 40 | 1M | — | 2026-12-18 | [choosing a model](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model) |
| claude-sonnet-5-5 | standard ① | 85 | Terminal-Bench 4.0 70.6%, GDPval-AA 1844, OSWorld 2.1 80.1%, HLE(도구) 64.5% | 2 / 10 | 1M | high | 2026-12-18 | [발표](https://www.anthropic.com/claude-sonnet-5-5) |
| claude-haiku-5-5 | light ① | 72 | GDPval-AA 1620, Terminal-Bench 4.0 39.2%, FrontierCode 1.1 46.4%, OSWorld 2.1 72.4% | 0.10~ / 0.50~ | 1M | medium | 2026-12-18 | [발표](https://www.anthropic.com/claude-haiku-5-5) |
| 이전 세대 | | | Opus 5(84)·Opus 4.8~4(78~64) heavy, Fable 5.1(86)·5 frontier, Sonnet 5(70)·4.6~4 standard, Haiku 4.5(45) light | overview 표 | | | 2026-12-18 | [overview](https://platform.claude.com/docs/en/models/overview) |

## OpenAI (API 키 · ChatGPT/Codex 구독)

| 모델 | 등급 | 점수 | 성능 근거(공식) | 가격 입력/출력 $/MTok | 컨텍스트 | 기본 effort | 확인 | 출처 |
|---|---|---|---|---|---|---|---|---|
| gpt-6.3-astra | frontier ① | 94 | AA Index v5.0.2 64.0; Terminal-Bench 4.1 67.3%, Vals Index 71.7% | 8 / 40 | 1.05M (Codex 기본 272K) | — (low~max) | 2026-12-18 | [models](https://developers.openai.com/api/docs/models), [발표](https://openai.com/index/introducing-gpt-6-3-astra/) |
| gpt-6.2-sol | standard ① | 82 | 6.2 수치 없음; GPT-6 Sol이 Sonnet 5.5 비교표에서 FrontierCode 49.3%, GDPval-AA 1487 | 2 / 10 | 1.05M (Codex 기본 500K) | medium(권장) | 2026-12-18 | [model selection](https://developers.openai.com/api/docs/guides/model-selection) |
| gpt-6.1-terra | standard ② | 78 | Hydrogen 카드 비교: AutomationBench-AA 60.2%, OSWorld 2.1 74.2%, HLE-Diamond 47.3% | 1 / 5 | 1.05M | medium(권장) | 2026-12-18 | [models](https://developers.openai.com/api/docs/models), [Hydrogen 카드](https://deepmind.google/models/model-cards/gemini-4-hydrogen/) |
| gpt-6-luna | light ① | 62 | GDPval-AA 1437, Terminal-Bench 4.0 16.4%, FrontierCode 1.1 42.4% (Haiku 5.5 비교표) | 0.1 / 0.5 | 1.05M | high(Codex 권장) | 2026-12-18 | [models](https://developers.openai.com/api/docs/models), [Codex models](https://learn.chatgpt.com/docs/models) |
| 이전 세대 | | | 6.2 Astra(88)·6 Astra(87) frontier; 6.1 Sol(78)·6 Sol(76)·5.6 Sol(68, Codex 2026-12-02 퇴역)·5.6 Terra standard; 5.6 Luna·5.4 mini/nano light | — | | | 2026-12-18 | [Codex models](https://learn.chatgpt.com/docs/models) |

## Gemini (Google)

| 모델 | 등급 | 점수 | 성능 근거(공식) | 가격 입력/출력 $/MTok | 컨텍스트 | 기본 thinking | 확인 | 출처 |
|---|---|---|---|---|---|---|---|---|
| gemini-4-carbon | heavy ① | 90 | AA Index v5.0 59; Terminal-Bench 4.0(AA) 65.2%, FrontierSWE 2 61.2%, OSWorld 2.1 81.5% | 4 / 20 | 1M | medium | 2026-12-18 | [choosing](https://aistudio.google.com/docs/choosing-a-model), [모델 카드](https://deepmind.google/models/model-cards/gemini-4-carbon/) |
| gemini-4-neon | heavy ② | 91 | AA Index v5.0.2 61.5; Terminal-Bench 4.1 61.2% (OpenAI 비교표) | 3 / 15 | 1M | high | 2026-12-18 | [choosing](https://aistudio.google.com/docs/choosing-a-model), [OpenAI 비교표](https://openai.com/index/introducing-gpt-6-3-astra/) |
| gemini-helium | standard ① | 85 | Google 안내: 기본 사고 수준에서 4 Hydrogen의 최고 지능 점수와 같고 출력 토큰 40% 이상 적음(공식 이름에 세대 번호가 없음) | 1.5 / 7.5 | 1M | high | 2026-12-26 | [Gemini Helium](https://aistudio.google.com/docs/models/gemini-helium) |
| gemini-4-hydrogen | standard ② | 84 | Terminal-Bench 4.1 57.0%, AutomationBench-AA 76.1%, OSWorld 2.1 77.6%, HLE-Diamond 58.8% (Sonnet 5.5·Terra 비교) | 1.5 / 7.5 | 1M | high | 2026-12-18 | [모델 카드](https://deepmind.google/models/model-cards/gemini-4-hydrogen/) |
| gemini-3.5-flash-lite | light ① | 55 | 공식 수치 없음(가장 빠르고 싼 범용 모델) | 0.30 / 2.50 | 1M 입력 / 64K 출력 | minimal | 2026-12-18 | [choosing](https://aistudio.google.com/docs/choosing-a-model) |
| 이전 세대 | | | 3.1 Pro(70) heavy(→4 Neon 권장); 3.8/3.6/3 Flash standard(→4 Hydrogen 권장); 3.1/2.5 Flash-Lite light; 4 Argon·2.5 Pro·2.5 Flash 폐지(등급 없음) | — | | | 2026-12-18 | [models](https://aistudio.google.com/docs/models) |

Gemini 4 Neon 모델 카드는 내려받은 페이지가 깨져 읽지 못했습니다. Neon 수치는 OpenAI 발표의 비교표에서 가져왔습니다.

## 작업 종류 → 추천 등급·모델

| 작업 | 등급 | 자동 선택 후보(구독이 있을 때 이 순서로 분산) | 메모 |
|---|---|---|---|
| 간단한 수정, 파일 검색·정리, 요약, 추출·분류, 대량 반복 (그리고 tier를 정하지 않은 모든 작업의 시작) | light (기본) | Claude Haiku 5.5 · GPT-6 Luna · Gemini 3.5 Flash-Lite | effort low → 실패 시 high → xhigh → standard |
| 조사, 코드 리뷰, 문서 작성, 범위가 정해진 버그 수정·기능 추가 | standard | Claude Sonnet 5.5 · GPT-6.2 Sol · Gemini 4 Hydrogen | effort medium. 화면·차트 해석은 GPT-6.1 Terra(`openai:terra`) |
| 어려운 코딩, 설계, 여러 서비스에 걸친 디버깅, 위험한 변경, 긴 자율 작업 | heavy | Claude Opus 5.5 · GPT-6.2 Sol(high) · Gemini 4 Carbon | effort medium부터 |
| heavy로도 막히는 가장 어려운 작업 | frontier | Claude Fable 5.2 · GPT-6.3 Astra | effort medium부터. Gemini는 frontier 없음 |

## 갱신 방법

새 모델이 나오면 각 사 공식 문서(Anthropic [models overview](https://platform.claude.com/docs/en/models/overview), OpenAI [models](https://developers.openai.com/api/docs/models), Google [models](https://aistudio.google.com/docs/models)·[choosing a model](https://aistudio.google.com/docs/choosing-a-model))와 발표·모델 카드의 공식 수치만 보고 `model-tiers.ts`의 표와 이 문서를 같이 고칩니다. 표에 없는 동안에도 이름 규칙으로 등급이 정해지고, 같은 등급의 표에 있는 모델보다 버전이 새로우면 먼저 골라집니다.

### 소유자 TUI의 등급별 고정 순서

`/models`에서 주 모델이나 대체 모델을 지정하면 `agent.subagentModels`의 해당 등급에 정확한 모델 ID, 프로바이더, 연결 ID, 결제 유형을 저장합니다. 예시의 연결 ID와 모델 ID는 자리표시자입니다.

```json
{
  "mode": "spread",
  "api": "fallback",
  "ordered": ["light"],
  "light": [
    {"connectionId":"<연결 ID>","provider":"anthropic","model":"<모델 ID>","billing":"subscription"}
  ]
}
```

고정 등급은 주 모델부터 순서대로 시도하고, 앞 후보가 현재 한도를 소진했거나 해당 모델을 제공하지 않는 등 사용할 수 없으면 다음 후보를 씁니다. 실행 중 모델 요청 실패로 옮길 때도 이 등급에 지정한 대체만 사용합니다. 모두 사용할 수 없으면 실패를 보고하며, 같은 이름의 다른 계정이나 유료 API 키로 몰래 바꾸지 않습니다. API 키는 소유자가 직접 목록에 넣을 수 있지만 `api: "never"`는 계속 적용됩니다. 도구를 쓸 수 없는 Antigravity CLI(agy)는 목록에서 확인할 수 있지만 고정 후보로 저장할 수 없습니다.

`a`는 선택한 등급의 고정 목록과 `ordered` 표시만 지워 자동 선택으로 되돌립니다. 다른 등급과 시작 effort는 유지됩니다. `ordered`나 고정 항목이 없는 기존 설정은 기존 전역 모드와 결제 우선순위를 그대로 사용합니다. 시작 effort는 `agent.modelTierEfforts`의 기존 범위(`low`, `medium`, `high`)를 따릅니다.
