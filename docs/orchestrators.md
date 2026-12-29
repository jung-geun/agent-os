# 오케스트레이터와 에이전트 나누기 (메인 · 서브 · 태스크(프로젝트) 오케스트레이터)

> 허용한 Discord·Slack 텍스트 채널은 [작업 폴더 프로젝트 §9](workspace-projects.md#9-메신저-채널을-프로젝트로-쓰기)의 자동 연결을 사용합니다. 자동 연결은 오케스트레이터 대화로 기존 채널을 바꾸거나 작업 포럼을 만들지 않습니다. 아래의 수동 Discord 연결은 기존 접근 범위와 작업 포럼을 그대로 관리합니다.


> 상태: **설계 문서** (2026-12-15). **O1(최소 상주)·O2(깨우기·분리)·O5(Discord)·O3(비용 표시)·O4(정기 점검)는 구현됨** — §12, §13, §14, §15. O6 이후는 아직 설계입니다. 현재 구조 설명에는 작업 사본(agentos-next)의 `파일:행` 근거를 달았습니다.
> `native-agent.ts`는 조사 중에도 다른 작업으로 바뀌고 있어 행 번호가 ±몇 줄 밀릴 수 있습니다. 그래서 함수 이름도 함께 적었습니다.
> 함께 읽을 문서: [guest-safety.md](guest-safety.md)(실행 역할), [native-prompt.md](native-prompt.md)(프롬프트 예산),
> [settings-everywhere.md](settings-everywhere.md)(설정 등급), [discord-forum.md](discord-forum.md)(형제 게시물),
> [account-load-balancing.md](account-load-balancing.md), [adversarial-review.md](adversarial-review.md), [plugins.md](plugins.md) §11(구현 단위 형식),
> [live-upgrade.md](live-upgrade.md)(마이그레이션은 재시작 업그레이드).

## 0. 소유자 요청 (2026-12-15)

> "에이전트와 오케스트레이터를 나눠줘. 오케스트레이터의 목적은 AI 에이전트들을 관리하고 업무를 하달할 수 있는 에이전트야. 주로 대형 고급
> 모델들이 오케스트레이터를 담당해야 해. 메인 오케스트레이터들은 사용자와 직접 소통을 담당하고 서브 오케스트레이터나 서브 에이전트들을
> 관리하게 될 거야. 개별 태스크별로 상주하는 태스크 오케스트레이터들이 존재해야 해. 이 태스크 오케스트레이터는 메인 오케스트레이터를 통해
> 업무를 받거나 사용자에게 직접 업무를 받을 수 있어. 개별 프로젝트별로 이 태스크 오케스트레이터가 주축이 되어서 해당 프로젝트를 이끌고
> 개발해 나아가야 해."

이 문서가 답하는 것: 역할 정의(§2), 상주 모델(§3), 통신(§4), 권한·안전(§5), 도구·API·UI(§6), 기존 구조 매핑(§1·§7), 모델 배치(§8),
구현 단계(§9), 소유자가 정할 것(§10).

## 1. 지금 구조 (조사 결과)

### 1.1 역할과 실행 트리: 깊이 1, 메인만 위임

- 역할은 세 가지: `NativeRole=z.enum(['main','coding','task'])` (`packages/contracts/src/native-agent.ts:21`).
  DB도 같은 제약: `role IN ('main','coding','task')`, `CHECK((role='main') = (parent_run_id IS NULL))`, `idempotency_key`는 main만
  (`packages/db/migrations/0034_native_agent.sql:18,32-33`). 하위 세션은 `native_sessions.parent_session_id`(`0035_native_subsessions.sql:4`).
- 위임 도구(`spawn_agent`/`wait_agent`/`list_agents`/`cancel_agent`/`resume_agent`/`worktree`)는 **main에게만** 줍니다(0.1.60부터 `worktree`의 `create`·`list`·`release`는 하위에도 줍니다):
  `toolDefinitions`(`native-agent.ts:591-600`의 `role==='main'?[...this.childTools(...)…]`)와 런 도구 조립(`runAgent`, `native-agent.ts:≈2250`).
  자식 프롬프트에는 "You cannot start other agents"(`native-prompt.ts:38`). 즉 **지금 트리 깊이는 1**(메인 → 작업자)입니다.
- `spawn_agent` 입력: `role coding|task, task, cwd, tier, model, effort, engine, isolation`(`native-agent.ts:149` `SpawnInput`).
  자식은 하위 세션 하나 + 런 하나를 한 트랜잭션으로 만듭니다(`childTools` 안 `spawn_agent`, `native-agent.ts:≈2044-2048`).
- 한도: `nativeLimits={maxConcurrentMainRuns:4,maxChildrenPerRun:8,maxQueuedPerSession:5,maxActiveAgents:24}`(`native-agent.ts:73`),
  런 예산 `budgets.main{maxTurns:1000,maxTokens:4M,8h}`, `budgets.child{200,2M,90분}`(`native-agent.ts:72`).
- 대화당 메인 런은 한 번에 하나: `startQueued`가 바쁜 세션을 건너뜁니다(`native-agent.ts:1549-1559`), 대기열은 5개(`:889`).
  진행 중인 런에는 새 메시지가 **steer**로 들어가지만, 낮은 역할의 메시지는 높은 역할의 런에 섞이지 않고 따로 기다립니다(`steer`, `:927-950`, `:939`).
- 자식이 끝나면 부모에게 한 줄 알림이 steer로 들어갑니다(`native-agent.ts:1532`). 부모 런이 끝나면 일하던 자식은 멈춥니다(프롬프트 `orchestrate`, `native-prompt.ts:27`).
- 오래된 별개 구조: `orchestration.ts`(`OrchestrationService`, Docker 에이전트 시대의 `agent_spawn`·delegations, `max_tree_depth` 4·`max_root_children` 8,
  `0001_foundation.sql:414-415`). 네이티브 에이전트는 이것을 쓰지 않습니다. **이름 충돌을 피하려고** 새 모듈은 `projects*.ts`로 짓습니다.

### 1.2 모델 선택·계정 LB

- tier: `light|standard|heavy`(`contracts/native-agent.ts:395`), 모델 이름으로 tier 추정(`native-model-router.ts:39-47` `tierOf`),
  같은 프로바이더 안에서 tier별 모델 고르기(`:60` `pickTierModel`), tier별 기본 effort `light:low, standard:medium, heavy:high`(`:117`).
- 자식 모델: 부모 연결 기준으로 `tier ?? 'standard'`(`native-agent.ts:2130-2145` `childModel`). 실패한 자식은 effort를 올린 뒤 한 단계 위 tier로 재시도(`:1648-1651`).
- 메인 모델: 대화가 고른 모델(`native_sessions.connection_id/model`, `0036_native_session_model.sql`) 또는 `agent.defaultModel`(`agentos-settings.ts:213`).
- 계정 LB: 프로바이더 안의 구독 계정들에 가중치(manual×plan×headroom×urgency×health×load), 구독 먼저·API 키는 예비
  (`native-account-balancer.ts:6-40`). 같은 대화는 같은 계정에 약하게 붙음(soft affinity, `:299`, `pick` `:383-396`). 런 선택 지점 `native-agent.ts:1665`.

### 1.3 역할(누가 시켰나)과 권한

- 요청자: `owner | discord/telegram/slack{userId,manager,guest?} | automation{id,untrusted?}`(`contracts/native-agent.ts:119-126`).
  **"에이전트가 시킨 일"을 나타내는 요청자 종류는 없습니다.**
- 실행 역할: `owner > manager > system > member > guest`(`run-policy.ts:15`), `roleOf`(`:22`), 런의 실효 역할 = 시작·steer된 모든 요청자와
  부모 역할 중 최저(`effectiveRole`, `:47`). 위임 도구는 `subAgentTools`(`:65`)로 묶여 `policy.subAgents`가 막을 수 있음(`allowTool`, `:104`).
- 권한 모드(`native-permission-mode.ts`)는 정책 뒤에 카드·숨김만 더합니다. 웹 HTTP `/api/native-agent/*`는 진짜 소유자 세션만(`native-agent-routes.ts:17-24`),
  에이전트 자격으로는 모두 `deny`(`agent-route-policy.ts:322-351`).

### 1.4 채널·자동화·메모리·재시작

- Discord 포럼 보드: 게시물 하나 = 대화 하나, 하위 에이전트 = **같은 포럼의 형제 게시물**(`discord-forum.ts:7-16`), 게시물↔자식 매핑은
  `native-discord-boards.json`(`:100`), 태그 `에이전트/하위/워크트리/진행 중/완료/실패/답 대기`(`:171`). Telegram·Slack 대화는 세션 channel
  `'discord'` + `external_ref 'telegram:…'/'slack:…'`로 저장(`contracts/native-agent.ts:108`, `telegram-channel.ts:224`, `slack-channel.ts:278`).
- 자동화: cron·웹훅·메일·모니터 → 에이전트 프롬프트/스킬/명령/웹훅/알림(`automation.ts:15-22`). 에이전트 액션은 **고정 대화**(`sessionMode:'fixed'`+`sessionId`)로
  보낼 수 있음(`automation.ts:238`), 요청자는 `{kind:'automation'}`(`:618`). 웹훅·메일 트리거는 소유자 검토 대상(`contracts/automation.ts:176`),
  `untrusted` 자동화는 guest(`run-policy.ts:22-26`).
- Agent Vault: 에이전트 메모리는 **고정 project `agentos-agent`**(`native-memory.ts:34`, 호출 기본값 `:149-151`). 도구는 `project` 인수를 받지만 기본값이 하나뿐입니다(`native-agent-tools.ts:404`).
- 재시작 후 이어가기: 중단된 대화/하위 에이전트를 같은 세션에서 이어 실행, 부모가 끝났으면 결과를 대화에 steer 또는 "기록된 알림"으로 남김
  (`native-resume.ts:10-22`, `:245-265`).
- 프롬프트 경량화: 선택 도구는 `tool_search`로만 불러옴(`native-prompt.ts:77` `optionalTools`), 역할별 크기 상한 테스트
  `tests/integration/native-prompt-size.test.ts`([native-prompt.md](native-prompt.md) "예산").
- 비용: `model.usage` 이벤트마다 보고된 비용 또는 카탈로그 가격으로 API 환산 비용(`native-stats.ts:25-26,45-52`).
- 웹: '서브 에이전트' 앱(`/agents`, `web-desktop-apps.ts:7`), '에이전트 채팅'(`/task-console`, `:10`).

### 1.5 빈칸 (이 설계가 채울 것)

1. **상주하는 프로젝트 단위 엔티티가 없음**: 대화는 있지만 목표·범위·저장소·예산·일정·메모리 범위를 묶는 단위가 없다.
2. **에이전트→에이전트 업무 하달 경로가 없음**: 메인이 다른 대화(세션)에 일을 넣거나 결과를 돌려받을 도구가 없다(자식은 메인 런이 끝나면 멈춤).
3. **깊이 1 고정**: 서브 오케스트레이터(하위가 다시 작업자를 지휘)가 불가능.
4. **오케스트레이터용 모델 기본값이 없음**: 메인도 `agent.defaultModel` 하나.
5. **프로젝트별 예산·비용 상한이 없음**: 런 단위 토큰 한도뿐.

## 2. 역할 정의

"오케스트레이터"는 **위임 도구를 가진 장수(長壽) 에이전트**, "에이전트(작업자)"는 **한 번의 한정된 일을 끝내고 결과를 돌려주는 에이전트**입니다.

| 역할 | 누구와 말하나 | 수명 | 책임 | 할 수 있는 것 | 하지 않는 것(기준) | 기본 모델 |
|---|---|---|---|---|---|---|
| **메인 오케스트레이터** | 사용자(웹·Discord·Telegram·Slack 대화) | 대화 하나 = 인스턴스 하나(지금의 main 세션) | 요청을 이해·분해, 프로젝트로 보낼지 직접 처리할지 결정, 프로젝트 현황을 사용자에게 요약, 소유자 결정을 받아 전달 | 지금 main의 모든 도구 + `project`(목록·현황·하달·생성 제안) | 프로젝트 저장소를 직접 크게 고치지 않음: 그 프로젝트의 일은 태스크 오케스트레이터에게 하달 | 지금처럼 대화 모델/`agent.defaultModel` (heavy 권장, §10 D2) |
| **태스크(프로젝트) 오케스트레이터** | 사용자(프로젝트 화면·프로젝트 게시물) **와** 메인 | **상주**: 프로젝트가 보관될 때까지. 런은 깨어날 때만 | 프로젝트의 목표·백로그·결정 관리, 작업 분해·하달, 결과 검증(테스트·교차 리뷰), 진행 보고, 예산 안에서 운영 | 작업자/서브 오케스트레이터 spawn, 프로젝트 폴더 읽기·검증용 exec, 작은 편집, 프로젝트 메모리 쓰기, ask_user, 메인에 보고 | 큰 코드 변경을 직접 하지 않음(§2.1), 다른 프로젝트에 직접 하달하지 않음(메인을 거침), 설정 변경·원격·업그레이드 안 함 | **heavy** (`orchestrator.tier`) |
| **서브 오케스트레이터** | 자기 부모 오케스트레이터만 | 부모 런 안의 자식 한 번(작업자와 같은 수명) | 큰 하위 목표 하나(예: "백엔드 API 전체")를 쪼개 작업자 여러 개로 진행·통합 | 작업자 spawn(깊이 한도 안), 검증 | 사용자에게 직접 묻지 않음(부모에게 보고), 다시 서브 오케스트레이터를 만들지 않음 | heavy(부모가 tier로 낮출 수 있음) |
| **작업자: coding** | 부모만 | 한 번 | 코드 변경 + 빌드·테스트 + 변경 보고 | 지금의 coding 자식 그대로(워크트리 격리 포함) | 위임하지 않음 | 하달 시 tier(기본 standard) |
| **작업자: task** | 부모만 | 한 번 | 조사·문서·잡무 | 지금의 task 자식 그대로(browser 시작) | 위임하지 않음 | 하달 시 tier(기본 standard, 단순 반복은 light) |

### 2.1 "오케스트레이터는 직접 크게 쓰지 않는다" 기준 (제안)

프롬프트 문구만으로는 지켜지지 않으므로 **코드 판정**을 둡니다(설정 `orchestrator.handsOn`, 기본 `small`).

- `small`(기본): 태스크/서브 오케스트레이터 런 하나에서 `write_file`/`edit_file`로 바꾼 **파일 5개·추가+삭제 300줄**까지 허용(문서, 설정, 한 줄 수정, 머지 충돌 해결).
  넘으면 `beforeToolCall`이 막고 "coding 작업자에게 맡기세요(spawn_agent role coding)"라고 이유를 돌려줍니다. 셈은 런별(`ActiveRun`에 카운터).
- `none`: 쓰기 도구를 아예 주지 않음(가장 엄격, 검증용 exec·읽기는 유지).
- `free`: 제한 없음(지금 main과 같음).
- exec는 막지 않습니다(테스트·`git status`·빌드 검증이 오케스트레이터의 핵심 일). 메인 오케스트레이터에는 적용하지 않습니다(하위 호환, 사용자가 작은 일을 바로 시킴).

## 3. 태스크 오케스트레이터의 상주 모델

### 3.1 프로젝트 엔티티 (새 테이블 `projects`, 마이그레이션 `0040_projects.sql`)

| 필드 | 형식 | 뜻 |
|---|---|---|
| `id` | uuid | |
| `slug` | `^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$` | 사람·도구가 부르는 이름, Vault project 이름의 바탕 |
| `name` | 1–80자 | 표시 이름 |
| `charter` | Markdown ≤8 KB | 목표·범위·완료 기준·하지 말 것(태스크 오케스트레이터 프롬프트에 그대로 들어감) |
| `work_dir` | 절대 경로 | 작업 폴더/저장소. 작업 폴더 제한 모드면 workspace 안만 |
| `repo` | 선택 | git 원격(표시용), 기본 브랜치 |
| `vault_project` | 문자열 | Agent Vault project(기본 `proj-<slug>`), 프로젝트 런과 그 작업자의 memory 기본 범위 |
| `session_id` | uuid | **태스크 오케스트레이터의 대화**(native_sessions, 1:1) |
| `model` | `{connectionId,model}` 또는 null | null이면 `orchestrator.tier`(heavy)로 기본 연결에서 고름 |
| `worker_tier` | light/standard/heavy | 작업자 기본 tier(기본 standard) |
| `budget` | JSON | `{dailyUsd, monthlyUsd, apiKeyDailyUsd, maxTokensPerRun, maxWorkers}` (§5.3) |
| `schedule` | 자동화 id 목록 | 정기 점검(자동화 엔진의 cron, §3.3) |
| `channels` | JSON | 연결 채널: `{discord?:{forumId,postId}, telegram?, slack?}` (§6.5) |
| `access` | `owner\|managers\|members` | 이 프로젝트에 직접 말할 수 있는 사람(§5.5) |
| `state` | `proposed\|active\|paused\|archived` | `paused`에는 이유: `owner\|budget\|error` |
| `created_by` | 요청자 JSON | 누가 만들었나(소유자, 관리자, 메인의 제안) |
| `created_at/updated_at` | | |

`native_sessions`에 `project_id uuid NULL REFERENCES projects(id)`를 더합니다. **태스크 오케스트레이터의 런은 DB상 `role='main'`인 런**입니다.
`role` CHECK를 바꾸지 않아도 되고, 대기열·steer·ask_user·압축·재시작 이어가기·Discord 연결을 그대로 씁니다. "이 런은 오케스트레이터인가, 어떤 종류인가"는
세션의 `project_id`로 판정합니다(§7).

### 3.2 런 사이에 유지되는 것

| 무엇 | 어디에 | 비고 |
|---|---|---|
| 대화 기록 | 세션 transcript 파일(지금 main과 같음, `loadTranscript`/`saveTranscript`) | 길어지면 기존 자동 압축(`agent.compactAt`) |
| 프로젝트 상태 요약 | `projects.status_md`(≤4 KB) | 런이 끝날 때 오케스트레이터가 `project_report` 도구로 갱신. 메인·웹 목록이 이것을 읽음(긴 기록을 매번 읽지 않음) |
| 백로그(할 일) | `project_todos`(새 테이블, ≤200개, 상태·담당 런·우선순위) | 지금 `todo_write`는 런 단위. 프로젝트 백로그는 별도 도구 `project_backlog` |
| 결정 로그 | Vault `proj-<slug>`의 knowledge 노트(불변, 정정은 새 노트) | `memory_remember`가 프로젝트 범위를 기본값으로 씀 |
| 작업 기록 | Vault 자동 journal(지금처럼) + `project_events`(하달·보고·예산 사건) | |
| 작업자 결과 | 하위 세션(지금처럼) + 워크트리 레지스트리 | 런이 끝난 뒤 끝난 작업자는 §3.3 "하위 작업 완료"로 깨움 |

### 3.3 깨어나는 계기

모두 **프로젝트 세션에 메시지 하나를 넣는 것**(지금의 `submit`/`steer`)으로 통일합니다. 메시지 앞머리에 계기를 적습니다(`[AgentOS] 계기: …`).

| 계기 | 경로 | 실행 역할(요청자) |
|---|---|---|
| 사용자 메시지 | 웹 프로젝트 화면, 프로젝트 Discord 게시물 등 | 보낸 사람 그대로(owner/manager/member) |
| 메인의 하달 | `project assign`(§6.1) | **하달한 메인 런의 실효 역할을 물려받음**(아래 §5.2) |
| 정기 점검 | 자동화 cron, 액션 `agent` + `sessionMode:'fixed'` + 프로젝트 세션(`automation.ts:238` 재사용) | system |
| 웹훅·RSS·메일 이벤트 | 자동화 hook → 프로젝트 세션 | 소유자가 검토한 트리거는 system, `untrusted`는 guest(기존 규칙, 도구 없음). 바깥 본문은 데이터 경계 표시 안에 |
| 하위 작업 완료(런이 이미 끝난 뒤) | `native-resume.ts`의 "결과를 대화에 알림"(`:245-265`)을 확장: 프로젝트 세션이면 기록만 하지 않고 **런을 깨움**(대기열) | 그 작업자를 시킨 런의 역할 |
| 사용자 답(ask_user) | 기존 질문 카드·답 경로 | 답한 사람 |

정기 점검의 기본 프롬프트(설정 가능): "백로그·열린 작업자·실패한 테스트를 확인하고, 할 일이 없으면 바로 끝내라(한 줄 상태)". 할 일이 없을 때 토큰을 거의 쓰지 않게
"변경 없으면 종료" 규칙과 짧은 첫 메시지를 씁니다.

## 4. 통신

### 4.1 경로

```
사용자 ──(웹 대화/Discord DM·채널)──▶ 메인 오케스트레이터 (대화마다 하나)
   │                                       │ project assign/status          ▲ project_report(보고·질문·에스컬레이션)
   │                                       ▼                                │
   └──(웹 '프로젝트' 화면 / 프로젝트 게시물)──▶ 태스크 오케스트레이터 (프로젝트마다 하나, 상주) ──┘
                                            │ spawn_agent (role coding|task|orchestrator)
                                            ▼
                               서브 오케스트레이터 ──spawn──▶ 작업자(coding/task)
                                            │ wait_agent / 완료 알림
                                            ▲
```

| 방향 | 수단 | 형식 |
|---|---|---|
| 사용자 → 메인 | 지금 그대로 | |
| 사용자 → 태스크 | 웹 프로젝트 화면의 대화(프로젝트 세션), 프로젝트 Discord 게시물(§6.5) | 일반 메시지. `access`(§5.5)에 없는 사람은 거절 안내 |
| 메인 → 태스크 | `project {action:"assign", project, message, priority?, reply?}` | 프로젝트 세션에 메시지로 들어감: `[AgentOS] 메인 오케스트레이터(대화 "<제목>")의 하달 #<assignmentId>:` + 본문. `project_assignments` 행 생성 |
| 태스크 → 메인 | `project_report {kind:"progress"\|"done"\|"question"\|"escalation", assignmentId?, text}` | 하달한 메인 대화에 **기존 하위 에이전트 결과 알림과 같은 방식**으로: 그 대화에 런이 돌고 있으면 steer, 아니면 기록된 알림(`native-resume.ts` 패턴). `escalation`은 런이 없으면 메인 대화를 깨움 |
| 태스크 → 작업자 | 기존 `spawn_agent` | 작업자는 프로젝트 `work_dir`, `vault_project`, `worker_tier`를 기본값으로 받음 |
| 작업자 → 태스크 | 기존 `wait_agent`·완료 알림(`native-agent.ts:1532`) | 런이 끝난 뒤 끝나면 §3.3 "하위 작업 완료" |

하달(`project_assignments`): `{id, project_id, from_session, from_run, requester, message, state: queued|working|done|failed|cancelled, result_summary, created_at, finished_at}`.
메인은 `project {action:"status", assignmentId}`로 상태를 보고, `reply:"wait"`면 같은 런 안에서 기다릴 수 있음(최대 10분, 그 뒤에는 알림으로).
기본은 `reply:"notify"`(기다리지 않음): 메인 런이 끝나도 결과는 나중에 대화에 알림으로 옵니다(자식처럼 멈추지 않는 것이 핵심 차이).

### 4.2 큐·동시성

- **프로젝트당 오케스트레이터 런은 한 번에 하나**(지금 대화당 메인 런 하나와 같은 규칙, `startQueued`). 그 런이 돌고 있으면:
  - 같은 역할 이상의 사용자 메시지·하달은 **steer**(진행 중 런이 다음 단계에서 읽음).
  - 낮은 역할의 메시지(예: member 메시지가 owner 런에)는 따로 대기(`native-agent.ts:939` 규칙 그대로).
  - 정기 점검은 런이 돌고 있으면 **건너뜀**(이미 깨어 있음), 대기열에 쌓지 않음.
- 프로젝트 대기열 한도: 10(대화의 5보다 큼: 하달·이벤트가 몰림). 넘으면 하달은 `capacity_exceeded`, 이벤트는 합쳐서 한 메시지로("이벤트 N건").
- **실행 슬롯 분리**: 지금 `maxConcurrentMainRuns:4`를 대화와 프로젝트가 나눠 쓰면 cron에 깬 프로젝트들이 사용자 대화를 막습니다.
  `orchestrator.maxProjectRuns`(기본 2)를 따로 두고, 대화 슬롯 4는 그대로. 전역 `maxActiveAgents:24`는 공유하되 프로젝트당 작업자 상한 `budget.maxWorkers`(기본 4).
- 프로젝트 오케스트레이터 런이 끝나도 **작업자는 멈추지 않게**(메인 자식과 다른 점). 프로젝트 런은 끝날 때 열린 작업자를 "분리(detach)"하고, 작업자가 끝나면 §3.3으로 다시 깨웁니다.
  이렇게 하면 8시간짜리 런 하나를 붙잡고 기다리지 않아도 됩니다(토큰 절약). 구현은 `native-resume.ts`의 "부모 없이 혼자 도는 하위 에이전트" 경로 재사용.

### 4.3 사용자에게 묻기(ask_user)는 어느 층에서

- **메인**: 지금처럼(대화의 질문 카드).
- **태스크 오케스트레이터**: ask_user 가능. 질문은 **프로젝트의 채널**(웹 프로젝트 화면 알림 + 연결된 Discord 게시물)에 나갑니다. 연결 채널이 없으면 소유자 Discord DM(관리자 DM 규칙, `discord-cards.ts` 패턴).
  하달 받은 일이면 `project_report kind:"question"`으로 메인에도 알림(사용자가 메인 대화에서 답하면 메인이 `assign`으로 답을 전달).
- **서브 오케스트레이터·작업자**: ask_user 없음(지금처럼). 부모에게 최종 답으로 질문을 돌려줌.

## 5. 권한·안전

### 5.1 누가 만들고 지우나

| 동작 | 소유자(웹) | 관리자(채팅) | 메인 오케스트레이터(도구) | member | 태스크 오케스트레이터 |
|---|---|---|---|---|---|
| 프로젝트 생성 | 바로 | `confirm`(비용 안내 후) | **제안만**(`state:proposed` + 승인 카드, §10 D1) | ✗ | ✗(하위 프로젝트 없음) |
| charter·모델·tier 변경 | ✓ | ✓ | 제안 | ✗ | charter의 "현재 상태" 부분만(`project_report`) |
| 예산 올리기 | ✓ | 승인 카드(A 등급) | 제안 | ✗ | ✗ |
| 일시정지/재개 | ✓ | ✓ | 일시정지만 | ✗ | 자기 일시정지(`blocked` 보고와 함께) |
| 보관 | ✓ | `confirm` | 제안 | ✗ | ✗ |
| 영구 삭제 | 웹에서 slug 입력 후만 | ✗ | ✗ | ✗ | ✗ |

보관은 세션·기록·Vault 노트를 지우지 않습니다. 영구 삭제도 **작업 폴더와 Vault는 지우지 않고**(소유자 데이터) 프로젝트 행·자동화만 지웁니다.

### 5.2 실행 역할(run-policy)과의 관계

- 프로젝트 런의 실효 역할은 기존 규칙 그대로: 그 런을 시작·steer한 모든 요청자 중 최저(`effectiveRole`, `run-policy.ts:47`).
- **하달의 요청자**: 새 요청자 종류 `{kind:'orchestrator', sessionId, runId, on:<원래 요청자>}`를 더하고, `roleOf`는 `on`(하달한 메인 런의 시작 요청자, 그 런이 오염됐으면 최저 요청자)으로 판정합니다.
  즉 **member가 메인에게 시킨 일은 프로젝트에서도 member 권한**이고, 메인을 거쳐 권한이 올라가는 일은 없습니다. 설정 변경 권한(`wasManager`, `native-requester.ts:3-11`)은 orchestrator 요청자에게 주지 않습니다.
- 자동화 cron으로 깬 런은 system(위임 가능, 설정 변경·원격·업그레이드 불가).
- 작업 폴더 밖 쓰기·exec 등 기존 제한(member: 작업 폴더 안 쓰기, exec는 sandbox일 때만)이 그대로 적용됩니다. 프로젝트 `work_dir`가 작업 폴더 밖이면 member는 그 프로젝트에서 사실상 읽기·대화만 가능 → 이것을 프로젝트 화면에 표시.

### 5.3 예산 상한과 비용 폭주 방지

- 집계: 프로젝트 세션과 그 하위 세션(재귀 `parent_session_id`)의 `model.usage` 비용을 합산(`native-stats.ts` 가격 계산 재사용). 구독 계정은 **API 환산 비용**, API 키는 **실비용**으로 따로 셈.
- 기본값(제안, §10 D5): `apiKeyDailyUsd 10`(실비용 상한, 넘으면 **일시정지**), `dailyUsd 50`·`monthlyUsd 500`(API 환산, 넘으면 **경고 + 새 런은 light/standard만**), `maxTokensPerRun 2M`(지금 main 4M보다 작게), `maxWorkers 4`.
- 판정 지점: (1) 런 시작 전(이미 넘었으면 대기열에 두고 소유자 알림), (2) 매 모델 요청 전(지금 `hardTokens` 검사 자리, `runAgent`), (3) spawn 전(작업자 수·남은 예산).
- 일시정지 사유 `budget`은 소유자/관리자가 예산을 올리거나 다음 날(UTC가 아니라 `automation` 시간대 기준 자정)에 자동 해제.
- 깨어남 폭주 방지: 프로젝트당 시간당 런 12개, 하달 체인(메인→프로젝트→메인→프로젝트…) 깊이 2(자동화의 "체인 최대 2단계" 규칙과 같은 생각, `automation.ts:19-21`). 같은 하달 본문 해시가 10분 안에 반복되면 거절.

### 5.4 무한 위임 방지

| 한도 | 값(기본) | 근거 |
|---|---|---|
| 실행 트리 깊이 | 오케스트레이터 런 아래 **2**(서브 오케스트레이터 → 작업자). 메인 대화는 지금처럼 1 + (선택 시) 서브 오케스트레이터 1단계 | 작업자는 위임 도구가 없음(지금 구조) |
| 서브 오케스트레이터 수 | 런당 2 | |
| 런당 자식 | 8(지금 `maxChildrenPerRun`) | |
| 프로젝트당 동시 작업자 | `budget.maxWorkers` 4 | |
| 하달 | 메인 → 프로젝트만. 프로젝트 → 프로젝트 직접 하달 금지(메인에 `escalation`으로 요청) | 순환 방지 |
| 전역 | `maxActiveAgents` 24 | 지금 그대로 |

### 5.5 guest와 member

- guest: 태스크 오케스트레이터에 **말 걸 수 없음**(기본). 프로젝트 게시물이 guest를 받는 채널에 있더라도 guest 메시지는 지금처럼 자기 guest 세션으로 갈라짐(`submitExternal`의 `guestSessionKey`, `native-agent.ts:≈788`) → 프로젝트 세션에 섞이지 않음.
- member: `access:'members'`인 프로젝트에만. 그 메시지가 들어간 런은 member 권한(§5.2). 기본 `access`는 `managers`.

## 6. 도구·API·UI 설계

### 6.1 메인 오케스트레이터용 도구: `project` 하나 (선택 도구)

프롬프트 경량화 원칙([native-prompt.md](native-prompt.md))에 따라 **기본 도구에 넣지 않고** `optionalTools`에 한 줄로 추가, `tool_search`로 찾아 불러옵니다.
대신 프로젝트가 하나라도 있으면 메인 시스템 프롬프트에 **한 줄**만 넣습니다: `Projects: <slug>(<state>), … — hand their work to them with project assign.`(최대 10개, 120자 이내로 잘라냄).

```
project {action:"list"}                                   프로젝트 목록·상태·상태 요약 첫 줄·예산 사용률
project {action:"status", project, assignmentId?}         status_md, 열린 하달, 작업 트리 요약, 예산
project {action:"assign", project, message, priority?:"normal"|"high", reply?:"notify"|"wait"}
project {action:"propose", name, slug, charter, workDir, reason}     → state proposed + 승인 카드
project {action:"pause", project, reason}
```

파라미터는 최상위 평평한 속성(`agentos-settings-tool.ts:14`와 같은 이유). risk: `list/status`=read, `assign/pause`=write-own, `propose`=admin 취급(승인 카드 거침).

### 6.2 태스크 오케스트레이터용 도구

프로젝트 세션의 런에만 기본 제공(작게):

- `project_report {kind, text, assignmentId?, status?}`: 보고·질문·에스컬레이션 + `status_md` 갱신.
- `project_backlog {action:"list"|"add"|"update"|"done", …}`: 프로젝트 백로그(런 todo와 별개).
- 기존 `spawn_agent`에 `role:"orchestrator"`(서브 오케스트레이터) 추가(§9 O6), 기본값: `cwd=work_dir`, `tier=worker_tier`.
- `memory_*`의 기본 project = `vault_project`(코드에서 기본값만 바꿈).
- 기존 `ask_user`, `wait_agent`, `worktree`, `todo_write` 그대로.

태스크 오케스트레이터 시스템 프롬프트는 main 프롬프트 + 짧은 블록(≤1.2 KB): 프로젝트 이름·charter(별도 예산, ≤8 KB 잘라냄)·"위임 우선, 직접 수정은 작게(§2.1)"·"끝날 때 project_report로 상태를 남겨라"·"할 일이 없으면 바로 끝내라".
`native-prompt-size.test.ts`에 역할 `project`를 추가해 상한을 잽니다(charter 제외 부분).

### 6.3 HTTP 경로 (모두 소유자 세션 전용, `agent-route-policy.ts`에 `deny`로 등록)

| 메서드·경로 | 용도 |
|---|---|
| `GET /api/projects` | 목록(상태·예산 사용률·마지막 보고·열린 하달 수) |
| `POST /api/projects` | 생성 |
| `GET /api/projects/:id` | 상세(엔티티, status_md, 백로그, 하달, 예산) |
| `PATCH /api/projects/:id` | charter·모델·tier·예산·access·채널 |
| `POST /api/projects/:id/state` | `{state:"active"\|"paused"\|"archived"}` |
| `DELETE /api/projects/:id` | 영구 삭제(`confirmSlug` 필요) |
| `GET /api/projects/:id/tree` | 진행 중 작업 트리(오케스트레이터 런 → 서브 → 작업자, 워크트리) |
| `GET /api/projects/:id/usage` | 기간별 비용·토큰(API 환산/실비용 분리) |
| `POST /api/projects/proposals/:id/approve` · `/reject` | 메인이 제안한 생성 승인 |

프로젝트 대화 자체는 기존 `/api/native-agent/sessions/:id/*`(메시지·이벤트·재개)를 그대로 씁니다(세션 id = `projects.session_id`).
에이전트는 HTTP를 쓰지 않고 §6.1·§6.2 도구만 씁니다(지금 native-agent 경로와 같은 원칙, `native-agent-routes.ts:17-24`).

### 6.4 웹 '프로젝트' 앱

`web-desktop-apps.ts`에 `{id:'projects',title:'프로젝트',path:'/projects',group:'작업',launcher:true}`.

- **목록**: 카드마다 이름·상태 배지(활성/일시정지(이유)/제안됨/보관)·상태 요약 첫 줄·예산 막대(오늘/이번 달, API 환산과 실비용 구분)·열린 작업자 수·다음 점검 시각. "제안됨"은 승인/거절 버튼.
- **상세**: 왼쪽 대화(기존 `agent-chat-panel`을 프로젝트 세션에 묶어 재사용), 오른쪽 탭: 작업 트리(기존 하위 세션 표시·워크트리 카드 재사용), 백로그, 하달 목록(누가·언제·상태·결과), 결정(Vault `proj-<slug>` 노트 링크), 예산·사용량, 일정(자동화 편집기로 연결), 설정(charter·모델·access·채널).
- 기존 '에이전트 채팅'의 대화 목록에는 프로젝트 세션을 섞지 않고 "프로젝트" 묶음으로 따로(기존 대화 목록 하위 호환).

### 6.5 Discord(그리고 Telegram/Slack) 매핑 (추천: §10 D4)

- 설정 `orchestrator.discordBoard`: 프로젝트용 포럼 채널 id. 프로젝트 하나 = **그 포럼의 게시물 하나**(제목 = 프로젝트 이름, 태그 `프로젝트` + 상태 태그). 게시물 = 프로젝트 세션의 `external_ref`.
  - 지금은 세션 하나가 `channel`·`external_ref` 하나만 가지므로(`0034` CHECK), 프로젝트 세션은 **웹 세션(console)으로 만들고 Discord 게시물은 `projects.channels.discord`로 매핑**합니다. Discord 채널 모듈이 게시물 메시지를 받으면 "프로젝트 게시물인가"를 먼저 보고 그 프로젝트 세션으로 보냅니다(새 조회 하나, `discord-channel.ts`의 포럼 경로 옆).
  - 작업자는 지금처럼 **같은 포럼의 형제 게시물**(태그 `하위`), 서브 오케스트레이터 게시물은 태그 `서브`.
  - 메인 대화에서 하달하면 메인 대화에 "→ 프로젝트 <이름> 게시물에 하달했습니다(링크)" 한 줄.
- Discord 명령: `/project list`, `/project new`(관리자, 승인 카드), 게시물 안에서 `/stop`(지금 규칙)·`/pause`.
- Telegram/Slack: 1차에서는 **알림만**(보고·질문을 소유자 DM으로). 프로젝트별 Slack 채널 매핑은 O8.

### 6.6 설정 카탈로그 행 (웹·TUI·채팅에서 같은 정의, [settings-everywhere.md](settings-everywhere.md))

| 키 | 값 | 등급 | 기본 |
|---|---|---|---|
| `orchestrator.enabled` | bool | C(끄면 프로젝트 런 중단) | `true`(프로젝트가 없으면 아무 일도 안 함) |
| `orchestrator.tier` | `light\|standard\|heavy` | N | `heavy` |
| `orchestrator.mainTier` | `default\|heavy` | N | §10 D2 |
| `orchestrator.workerTier` | tier | N | `standard` |
| `orchestrator.handsOn` | `none\|small\|free` | N | `small` |
| `orchestrator.maxProjectRuns` | 1–8 | A(올리기) / N(내리기) | 2 |
| `orchestrator.defaultBudget` | JSON(§5.3) | A(올리기) / N(내리기) | §10 D5 |
| `orchestrator.createApproval` | `owner\|managers\|direct` | O(소유자 전용) | §10 D1 |
| `orchestrator.discordBoard` | 포럼 채널 id 또는 null | C | null |
| `orchestrator.reviewGate` | `off\|risky\|always` | N | `risky` (§8.2) |
| 컬렉션 `projects` | list/get/add/update/pause/archive | 항목별(§5.1) | — |

## 7. 기존 구조와의 매핑 (재사용 / 새로 필요 / 하위 호환)

| 새 개념 | 지금 있는 것 | 재사용 | 새로 필요 |
|---|---|---|---|
| 메인 오케스트레이터 | 대화(main 세션)와 그 런 | 전부 | `project` 선택 도구, 프롬프트 한 줄 |
| 태스크 오케스트레이터 | — | main 런 경로 전체(대기열·steer·ask_user·압축·이어가기·LB affinity) | `projects` 테이블, `native_sessions.project_id`, 프로젝트 프롬프트 블록, 실행 슬롯 분리 |
| 서브 오케스트레이터 | — (깊이 1) | `spawn_agent` 경로 | 역할 `orchestrator`(DB CHECK 변경 마이그레이션), 깊이 판정 |
| 작업자 | `spawn_agent` 자식(coding/task) | 전부(워크트리·CLI 엔진·재시도) | 프로젝트 기본값 전달(cwd·tier·vault project) |
| 하달·보고 | 자식 완료 알림, resume 알림 | `native-resume.ts`의 알림·깨우기 | `project_assignments`, 요청자 `orchestrator` |
| 프로젝트 일정 | 자동화 cron·hook, 고정 대화 모드 | 전부(`automation.ts:238`) | 프로젝트 화면에서 만들기, 프로젝트 보관 시 비활성 |
| 프로젝트 메모리 | Vault project 네임스페이스(`project_create` 등, `native-memory.ts:121`) | 전부 | 런별 기본 project(지금은 상수 `agentos-agent`) |
| 프로젝트 스레드 | Discord 포럼 보드·형제 게시물 | 전부 | 프로젝트 게시물 → 프로젝트 세션 라우팅 |
| 교차 리뷰 | `adversarial-review` 스킬 | 전부 | 리뷰 게이트 설정(§8.2) |
| 비용 | `model.usage` 이벤트·`native-stats.ts` | 가격 계산 | 프로젝트별 집계·상한 |

**하위 호환**

- 프로젝트가 없으면 동작은 지금과 같음: 메인 프롬프트에 줄이 추가되지 않고, `project` 도구는 `tool_search` 색인에만 들어감.
- 기존 대화·설정·하위 세션 그대로(새 컬럼은 NULL 허용). `role` 값 `main/coding/task`는 그대로, `orchestrator`는 O6에서만 추가.
- `agent.defaultModel`은 바뀌지 않음. `orchestrator.mainTier=default`면 메인 모델도 지금과 같음.
- 마이그레이션이 들어가는 단계는 **재시작 업그레이드**(라이브 업그레이드 분류상 `restart`, [live-upgrade.md](live-upgrade.md)). 단계 O1·O6에 해당.

## 8. 모델 배치

### 8.1 기본 등급과 계정 LB

- 태스크/서브 오케스트레이터: `orchestrator.tier=heavy` → 기본 연결의 프로바이더 안에서 `pickTierModel(…,'heavy')`, effort `high`(`tierEffort`). 프로젝트 `model`이 있으면 그것.
- 작업자: 오케스트레이터가 tier로 고름(지금 규칙), 기본 `orchestrator.workerTier`. **오케스트레이터 연결 기준**이 아니라 **프로젝트의 작업자 연결 기준**으로 고르게 해 계열을 나눌 수 있게 함(예: 오케스트레이터 Claude, coding 작업자 GPT/Codex).
- 계정 LB: 오케스트레이터 런은 길고 세션 affinity가 강해 한 구독에 오래 붙습니다. 그대로 두되(`load` 항이 분산), **API 키 계층으로 넘어갈 때**(구독 소진) 프로젝트 런은 시작을 미루고(대기열) 사용자 대화만 API 키를 쓰게 하는 옵션 `orchestrator.apiKeyFallback: false`(기본)를 둡니다. 사용자 앞 대화가 먼저입니다.
- 실패 시 tier 올리기(`nextTier`)는 오케스트레이터에는 적용 없음(이미 heavy), 계정 전환만.

### 8.2 교차 리뷰와 결합

- `orchestrator.reviewGate=risky`(기본): coding 작업자의 결과가 "여러 파일·보안 관련·동작 변경"이면 태스크 오케스트레이터가 머지 전에 `adversarial-review` 스킬을 따름(작성 계열과 다른 계열 리뷰어 2개, 읽기 전용, 최대 2라운드).
  판정은 프롬프트 규칙 + `worktree merge` 직전 검사: 리뷰 게이트가 켜져 있고 diff가 기준(파일 5개 또는 300줄)을 넘는데 이번 런에 리뷰 기록이 없으면 merge 도구가 "리뷰 먼저"로 거절(`always`는 항상).
- 리뷰어 작업자의 비용도 프로젝트 예산에 들어갑니다. 미해결 high가 있으면 `project_report kind:"escalation"`.

### 8.3 비용 표시

- 프로젝트 카드·상세: 오늘/이번 달 API 환산 비용과 실비용(API 키) 분리, 역할별(오케스트레이터/서브/작업자/리뷰어) 막대.
- 메인의 `project status`도 같은 숫자 한 줄. 사용량 통계 앱(`/stats`)에 "프로젝트" 차원 필터.

## 9. 구현 단계 (병렬 작업 단위)

원칙([plugins.md](plugins.md) §11과 같음): 단위마다 **서로 다른 파일**만 새로 만들고, 공유 파일(`native-agent.ts`, `native-prompt.ts`, `main.ts`, `agent-route-policy.ts`, `agentos-settings.ts`,
`run-policy.ts`, `discord-channel.ts`, `web-desktop-apps.ts`, `app-routes.tsx`, `contracts/native-agent.ts`)은 **통합 단계(I)에서만** 고칩니다. 각 W 단위는 새 파일만으로 `tsc`가 통과해야 합니다.

| 단계 | 단위 | 만드는/고치는 파일 | 완료 조건 | 테스트 | 병렬 |
|---|---|---|---|---|---|
| **O1 최소 상주** | W1 계약 | `packages/contracts/src/projects.ts`(Project·Assignment·Budget zod), `projects.test.ts` | slug·경로·예산 검증 | vitest 단위 | 먼저 |
| | W2 저장 | `packages/db/migrations/0040_projects.sql`(projects, project_assignments, `native_sessions.project_id`), `apps/control/src/projects.ts`(`ProjectService`: CRUD, 세션 생성, 상태) | 생성 시 세션 1:1, 보관·영구 삭제 규칙 | `tests/integration/projects.test.ts` | W1 뒤, W3·W4와 동시 |
| | W3 도구 | `apps/control/src/project-tools.ts`(`project` list/status/assign/propose/pause, `project_report`) | 하달 → 프로젝트 세션 메시지, 보고 → 메인 알림(가짜 호스트로) | `project-tools.test.ts` | 동시 |
| | W4 웹 목록 | `apps/web/src/projects.tsx`, `projects.css`, `projects-model.ts` | 목록·생성·상태 변경·대화 열기 | 웹 단위 + `ui-window-audit` 픽스처(통합 때) | 동시 |
| | I1 통합 | `native-agent.ts`(세션→프로젝트 조회: 프롬프트 블록·모델 tier·memory 기본 project·도구), `native-prompt.ts`(`optionalTools`에 `project`, 프로젝트 블록), `main.ts`, `projects-routes.ts`+`agent-route-policy.ts`, `web-desktop-apps.ts`·`app-routes.tsx`, `contracts/native-agent.ts`(요청자 `orchestrator`), `run-policy.ts`(`roleOf`·`builtinToolRisk`) | 웹에서 프로젝트 만들고 대화, 메인이 하달하고 알림 받음 | `native-prompt-size.test.ts`(project 역할 추가), `run-policy.test.ts`(하달 역할 상속), `native-agent-routes.test.ts` | 순차 |
| **O2 깨우기·분리** | W5 | `apps/control/src/project-wake.ts`(계기별 메시지, 대기열 10, 정기 점검 건너뛰기, 시간당 12) | 단위 판정 | 단위 | O1 뒤 |
| | I2 | `native-agent.ts`(프로젝트 슬롯 `maxProjectRuns`, 런 종료 시 작업자 분리), `native-resume.ts`(완료 시 프로젝트 깨움) | 오케스트레이터 런이 끝나도 작업자 계속, 끝나면 재기동 | `native-agent-resume.test.ts`, 새 `projects-wake.test.ts` | 순차 |
| **O3 예산** | W6 | `apps/control/src/project-budget.ts`(집계·판정·자정 해제), 설정 행 파일 `project-setting-rows.ts` | API 환산/실비용 분리 집계 | `project-budget.test.ts` | O2와 동시 |
| | I3 | `native-agent.ts`(런 시작·모델 요청·spawn 전 판정), `agentos-settings.ts`(행 등록), 웹 예산 막대 | 초과 시 일시정지·알림 | `native-agent-budget.test.ts` 확장 | 순차 |
| **O4 일정·이벤트** | W7 | `apps/web/src/project-schedule.tsx`(자동화 편집기 래퍼) | 프로젝트 화면에서 cron 생성 = 고정 대화 자동화 | 웹 단위 | O3와 동시 |
| | I4 | `automation.ts`(프로젝트 보관 시 비활성, untrusted 이벤트 합치기) | | `automation*.test.ts` | 순차 |
| **O5 Discord** | W8 | `apps/control/src/discord-projects.ts`(게시물↔프로젝트 매핑 파일 `native-discord-projects.json`, 태그, `/project` 명령, 생성 제안 카드 — `discord-cards.ts` 기반) | | `discord-projects.test.ts` | O3·O4와 동시 |
| | I5 | `discord-channel.ts`(프로젝트 게시물 라우팅), `discord-commands.ts` | 게시물 메시지 → 프로젝트 세션, 작업자 형제 게시물 | `discord-forum.test.ts` 확장 | 순차 |
| **O6 서브 오케스트레이터·handsOn** | W9 | `packages/db/migrations/0041_native_orchestrator_role.sql`(`native_runs` role CHECK에 `orchestrator`, SQLite 테이블 재작성) | 기존 행 보존 | 마이그레이션 테스트 | O5와 동시 |
| | I6 | `native-agent.ts`(`SpawnInput.role`에 `orchestrator`, 자식에게 위임 도구, 깊이·서브 수 한도, handsOn 카운터), `native-prompt.ts`(서브 프롬프트) | 깊이 2 초과 거절, 300줄 초과 편집 거절 | `native-agent-parallel.test.ts`·`native-agent-tools.test.ts` 확장, 프롬프트 크기 | 순차 |
| **O7 리뷰 게이트·모델 배치·트리 UI** | W10 | `apps/web/src/project-tree.tsx`, `project-usage.tsx` | | 웹 단위 | O6과 동시 |
| | I7 | `native-worktree-tool.ts`(merge 전 리뷰 게이트), `native-agent.ts`(작업자 연결 분리, `apiKeyFallback`) | | `native-agent-routing.test.ts` 확장 | 순차 |
| **O8 CLI·Telegram/Slack** | I8 | `scripts/agentos-cli/args.ts`(`agentos projects …`), `telegram-channel.ts`·`slack-channel.ts`(알림·선택적 채널 매핑) | | `agentos-cli.test.ts` | 마지막 |

병렬 가능: W1 → (W2, W3, W4 동시) → I1 → (W5, W6, W7, W8, W9 동시) → I2 → I3 → I4 → I5 → I6 → (W10) → I7 → I8.
**첫 업그레이드는 O1만**(프로젝트 엔티티 + 태스크 오케스트레이터 세션 + 메인의 `project assign` + 웹 목록). 마이그레이션이 있으므로 재시작 업그레이드입니다.

## 10. 소유자가 정할 것

| # | 결정 | 선택지 | 추천 |
|---|---|---|---|
| D1 | 태스크 오케스트레이터(프로젝트) 생성 승인 | (a) 소유자가 웹에서만 만듦 (b) 메인이 제안 → 소유자/Discord 관리자가 카드로 승인 (c) 메인·관리자가 기본 예산 안에서 바로 만듦 | **(b)** 대화 중 자연스럽게 생기되 비용이 드는 상주 엔티티는 사람이 승인 |
| D2 | 오케스트레이터 기본 모델 | (a) 메인 포함 모든 오케스트레이터 heavy (b) 태스크·서브만 heavy, 메인은 지금 기본 모델 유지 (c) 프로젝트마다 직접 지정 | **(b)** 메인의 일상 대화 비용·속도는 그대로, 프로젝트를 이끄는 쪽만 고급 모델 |
| D3 | 프로젝트당 동시 실행 | (a) 오케스트레이터 런 1 + 작업자 4 (b) 런 1 + 작업자 8 (c) 오케스트레이터 런 여러 개 병렬 | **(a)** 한 명의 리더가 일관되게 결정, 구독 한도 보호 |
| D4 | Discord 매핑 | (a) 전용 '프로젝트' 포럼: 게시물 1개 = 프로젝트, 작업자 = 형제 게시물 (b) 프로젝트마다 텍스트 채널 (c) 기존 에이전트 보드 포럼에 '프로젝트' 태그만 | **(a)** 지금 포럼 보드 구조 재사용, 채널이 늘지 않음 |
| D5 | 예산 기본값 | (a) API 키 실비용 일 $10 상한(초과 시 일시정지), 구독은 API 환산 일 $50·월 $500 경고만 (b) 모두 API 환산 일 $20 하드 상한 (c) 상한 없이 표시만 | **(a)** 실제 돈이 나가는 API 키만 강하게 막고 구독은 경고 |
| D6 | 메인 오케스트레이터를 여러 개 둘지 | (a) 지금처럼 대화마다 메인(설정 공유) (b) 이름 붙은 메인 여러 개(채널·성격별 모델·프롬프트) (c) 모든 채널을 메인 하나의 세션으로 통합 | **(a)** 하위 호환, 프로젝트 상태는 모든 메인이 같은 표에서 봄. (b)는 나중에 프로필로 |

기본값으로 정해 두고 묻지 않는 것(소유자가 설정으로 바꿀 수 있음): `orchestrator.handsOn=small`(§2.1), 실행 트리 깊이 2(§5.4), `reviewGate=risky`(§8.2),
`maxProjectRuns=2`(§4.2), 프로젝트 `access=managers`(§5.5), 구독 소진 시 프로젝트는 API 키로 넘어가지 않음(§8.1).

## 11. 소유자 결정 (2026-12-15)

| # | 결정 | 설계에 주는 영향 |
|---|---|---|
| D1 | 메인 오케스트레이터와 관리자가 **기본 예산 안에서 바로 생성** (승인 카드 없음) | `project propose` 대신 `project create`; 만든 사실은 소유자에게 알림으로만 |
| D2 | **메인 포함 모든 오케스트레이터 heavy** | 메인 대화의 기본 모델도 heavy 등급(소유자가 바꾼 모델이 있으면 그대로) |
| D3 | 프로젝트당 **오케스트레이터 런 1개 + 작업자 최대 8개** | `projects.maxWorkers` 기본 8 |
| D4 | Discord: **프로젝트마다 텍스트 채널**, 서브 에이전트(작업자)는 **포럼 게시물** | 프로젝트 채널 = 태스크 오케스트레이터 대화, 작업자 = 에이전트 보드 포럼의 게시물(프로젝트 태그), 채널에 🧵 링크 |
| D5 | 예산은 **상한 없이 비용 표시만** | 정지·경고 없음; 프로젝트 화면·Discord에 일·월 누계(API 환산) 표시 |
| D6 | 메인은 **지금처럼 대화마다 하나**, 설정 공유 | 메인 엔티티를 따로 만들지 않음 |

## 12. 구현 상태: O1 (2026-12-15)

§11 결정대로 O1만 구현했습니다. 설계 본문과 다른 점은 이 절이 기준입니다.

| 부분 | 파일 | 내용 |
|---|---|---|
| 계약 | `packages/contracts/src/projects.ts`, `native-agent.ts` | Project·Summary·Assignment·Create·도구 입력 zod. 요청자 `orchestrator{sessionId,runId,on}`(`on`은 사람·자동화 요청자만) |
| 저장 | `packages/db/migrations/0040_projects.sql` | `projects`, `project_assignments`, `native_sessions.project_id`. 상태 `active/paused/archived`(D1로 `proposed` 없음), `paused_reason` 필수 쌍 |
| 서비스 | `apps/control/src/projects.ts` | `ProjectService`: 생성(세션 1:1), 상태, 하달, 보고, 프롬프트 줄, 모델 등급, 작업자 한도, 비용 집계(표시만) |
| 도구 | `apps/control/src/project-tools.ts` | 메인: 선택 도구 `project`(list/status/create/assign/pause/resume). 프로젝트 대화: `project_report`. 하위 에이전트: 없음 |
| 에이전트 | `native-agent.ts` | 훅 `projects`(prompt/tier/workerLimit), `notifyConversation`, `activeChildren`, 런 시작 시 등급 모델 선택(`orchestratorModel`) |
| 설정 | `project-setting-rows.ts` | `projects.enabled`(true), `projects.maxWorkers`(8), `orchestrator.tier`(heavy), `orchestrator.mainTier`(heavy) — agentos_settings 카탈로그(웹·CLI·채팅) |
| HTTP | `projects-routes.ts` | `GET/POST /api/projects`, `GET /api/projects/:id`, `POST /api/projects/:id/state` (소유자 세션만, 에이전트 `deny`) |
| 웹 | `apps/web/src/projects.tsx` | 데스크톱 앱 '프로젝트'(`/projects`, 작업 그룹): 카드(이름·상태·상태 요약·최근 활동·하달/작업자·오늘/이번 달/누계 비용), 대화 열기, 일시정지·재개·보관, 생성 폼 |

O1에서 정한 것:
- 프로젝트 모델 = 프로젝트 세션의 자체 모델(`/model`, `native_sessions.connection_id/model`). 없으면 기본 모델의 프로바이더에서 `orchestrator.tier` 최신 모델, effort는 소유자가 auto면 등급 기본(heavy→high).
- D2 메인 heavy: 자체 모델이 없는 메인 대화는 기본 모델 프로바이더의 heavy 모델(`orchestrator.mainTier=default`로 끔). 대화가 고른 모델은 그대로.
- 하달 권한: 프로젝트 런의 요청자는 `orchestrator`(역할 = 하달한 런이 일하던 요청자 중 최저, 설정 변경 불가). 접근 `owner`/`managers`(기본: 소유자·관리자·자동화)/`members`, guest는 언제나 거절. 프로젝트→프로젝트 하달 금지. 같은 본문 10분 안 재하달 거절.
- 동시성: 프로젝트당 오케스트레이터 런 1(기존 대화당 메인 런 1 규칙 그대로; 같은 역할 이상은 steer, 낮은 역할은 대기열). 작업자는 프로젝트 대화의 하위 에이전트 동시 수 ≤ min(프로젝트 max_workers, `projects.maxWorkers`).
- 하달 결과: 하달 런이 끝나면 하달을 끝내고(또는 `project_report kind:done`) 메인 대화에 알림 — 메인 런이 돌고 있으면 steer, 아니면 기록된 알림 + 다음 런이 읽음. question/escalation은 메인 대화를 깨움.

O1에서 뺀 것(다음 단계): 실행 슬롯 분리 `maxProjectRuns`·런 종료 시 작업자 분리·완료 시 재기동(O2), 예산 판정(D5로 표시만, O3), 정기 점검 자동화(O4), Discord 프로젝트 텍스트 채널·작업자 포럼 게시물(D4, O5 — 데이터 모델 `channels`도 O5에서), 서브 오케스트레이터·handsOn(O6), 리뷰 게이트·작업자 연결 분리(O7), CLI·Telegram/Slack(O8), Vault `proj-<slug>` 기본 범위(값은 저장, 메모리 도구 기본값 변경은 후속), 백로그 `project_backlog`, 프로젝트 상세 화면(대화는 기존 에이전트 채팅으로 엶), `PATCH`·영구 삭제·트리·사용량 경로.

## 13. 구현 상태: O2 깨우기·분리 (2026-12-15)

§9 O2를 구현했습니다. 마이그레이션은 없습니다(상태는 기존 `native_runs`·`native_sessions.project_id`와 업그레이드 체크포인트 파일로 충분).

| 부분 | 파일 | 내용 |
|---|---|---|
| 깨우기 | `apps/control/src/project-wake.ts` (새 파일) | `ProjectWake`: 부모 런 없이 끝난 작업자 결과를 대화별로 모음(디바운스 기본 2초, `projectWakeMs`) → 메시지 하나(`[AgentOS] 계기: 작업자 N개가 끝났습니다…`, 결과 앞부분·runId·아직 일하는 수, 8 KB 상한, "지시가 아님" 표시). 프로젝트가 active면 진행 중 런에 steer, 없으면 새 런(대기열), 이미 대기 런이 있으면 기록만(그 런이 읽음). paused/archived는 기록만. 깨운 런의 요청자 = 작업자를 시킨 런들의 요청자 중 최저(`inherited`; 프로젝트 대화는 console이라 기록 없는 요청자는 소유자로 셈), 요청자를 읽지 못하면 깨우지 않고 기록만 |
| 슬롯 | `native-agent.ts` `startQueued` | 메인 런을 프로젝트 대화/일반 대화로 나눠 셈: 일반 `maxConcurrentMainRuns` 4 그대로, 프로젝트 `orchestrator.maxProjectRuns`(기본 2, 1~8). 전역 `maxActiveAgents` 24는 공유 |
| 분리 | `native-agent.ts` `execute` | 프로젝트 대화의 런이 끝나도 자식(작업자)을 멈추지 않음. 예외: 런이 취소됨(사용자 중지·일시정지), Control 종료, 업그레이드 중단(`upgrade_suspended`: 기존처럼 이어가기 런에 목록으로 알림) |
| 완료 알림 | `native-agent.ts` `noticeChildDone`→`workerDone` | 부모 런이 듣지 않는 작업자가 끝나면 `ProjectWake`로. 부모가 살아 있는데 취소·중단된 자식, 지금 `wait_agent`로 기다리는 런이 있는 작업자는 제외 |
| 이전 런의 작업자 | `childTools` | 프로젝트 오케스트레이터는 `wait_agent`/`cancel_agent`로 같은 대화의 모든 작업자에 접근, `list_agents`·4분 상태 요약에 이전 런의 작업 중인 작업자 포함. 체크포인트가 작업자를 기다리지 않음(`ask_user`는 실행 안에서 답을 기다리므로 작업자와 무관) |
| 작업자 한도(D3) | `spawn_agent`, `native-resume.ts` | 살아 있는 작업자 수(런 경계 무관)로 셈 — spawn과 하위 에이전트 이어가기(`workerRoom`) 모두 |
| 재시작 | `native-agent.ts` `drainForRestart`/`resumeAfterRestart`/`start`/`projectsReady` | 업그레이드: 모은 깨우기를 체크포인트 전에 보냄, 부모 없이 일하다 멈춘 작업자를 체크포인트 `workers`에 저장 → 재시작 뒤 같은 하위 세션에서 자동 이어가기(시킨 런의 요청자로) → 끝나면 깨움. 이어가지 못하면·프로젝트가 active가 아니면 "중단됨" 알림. 일반 재시작/크래시: `restart_interrupted`로 끝난 작업자 중 이어가지 않았고 그 뒤 오케스트레이터가 돈 적 없는 것(24시간 안)을 `installProjects`→`projectsReady` 때 "재시작으로 중단, resume_agent로 이어가세요"로 깨움(알림 자체가 대화의 런이라 다음 시작 때 반복 안 함) |
| 일시정지·보관 | `projects.ts` `setState` | 진행 런 취소 + 작업자도 취소(`cancelWorkers`, O1까지 런과 함께 멈추던 것과 같음). 깨우지 않고 결과는 기록만 |
| 이어가기 보고 | `native-resume.ts` | 부모 없이 이어서 실행한 하위 에이전트: 프로젝트 대화면 기존 "기록된 알림" 대신 깨우기 경로(`ownsReport`) |
| 프롬프트 | `projects.ts` `promptFor` | 프로젝트 블록에 한 문장: 작업자는 런이 끝나도 계속, 끝나면 결과와 함께 다시 시작되니 맡긴 뒤 기다리지 말고 끝내라 |
| 설정 | `project-setting-rows.ts` | `orchestrator.maxProjectRuns` 행(1~8, 2 초과는 확인 필요). `ProjectList.settings` 계약은 바꾸지 않음(웹 표시 없음) |

O2에서 뺀 것: 프로젝트 대기열 10·시간당 12 런·정기 점검 건너뛰기(W5의 나머지, O4 정기 점검과 함께), 하달 체인 깊이. 디바운스 창(2초) 안에 Control이 죽으면 그 결과는 깨우기에 실리지 않음(작업자 결과 자체는 하위 세션에 남음).

## 14. 구현 상태: O5 Discord 프로젝트 채널과 `<채널>-task` 작업 포럼 (2026-12-15)

§11 D4와 소유자 추가 요구("`agent os` 프로젝트 채널이 있으면 `{}-task` 포럼을 자동으로 만들어 거기서 스레드를 관리")대로 구현했습니다. §6.5의 "전용 프로젝트 포럼 게시물 = 프로젝트" 안은 쓰지 않습니다.

| 부분 | 파일 | 내용 |
|---|---|---|
| 저장 | `packages/db/migrations/0041_project_channels.sql` | `projects.discord_guild_id/channel_id/forum_id/forum_problem`(denied·unsupported·deleted), 채널 id 유일 |
| 계약 | `packages/contracts/src/projects.ts` | `Project.discord {guildId,channelId,forumId,forumProblem}`(null: 연결 안 됨), `discordChannel` 입력(`<채널 id>`·`new[:서버[:카테고리]]`·`none`), 도구 `update` |
| 프로젝트 측 | `apps/control/src/project-discord.ts` | `ProjectDiscordLinks`: 연결/해제(소유자·관리자), 접근 판정, 포럼 상태 저장, 채널 삭제 시 해제 |
| Discord 측 | `apps/control/src/discord-projects.ts` | 포럼 찾기/만들기(`findOrCreateTaskForum`), 새 비공개 채널(`createProjectChannel`), 안내 문구, `DiscordTaskForums`(연결·READY마다 확인, 삭제·이름 변경 추적) |
| 통합 | `discord-channel.ts`(`connectProjects`), `native-channel.ts`(`subscribe?`), `project-tools.ts`, `projects-routes.ts`(`POST /api/projects/:id/discord`), `main.ts`, `project-setting-rows.ts`(`projects.discordTaskForum`), 웹 `projects.tsx` | |

동작:
- **연결 = 세션 바인딩**: 프로젝트 대화 세션을 `channel='discord', external_ref=<채널 id>`로 옮깁니다(`/resume`이 세션을 채널에 묶는 것과 같은 규칙, 그 채널의 이전 대화는 `#archived:`로 분리되어 웹에 남음). 그래서 채널 메시지·답·중간 응답·질문 카드·재시작 이어가기·제목이 기존 Discord 경로 그대로 그 채널로 갑니다. 해제하면 `console`로 돌아갑니다. `native-agent.ts`는 바꾸지 않았습니다.
- **채널**: 허용 채널 목록과 상관없이 멘션 없이 대화(연결 자체가 소유자·관리자의 선택). 허용 사용자 + 프로젝트 `access`(관리자=manager, 그 외 허용 사용자=member) + 상태(일시정지·보관이면 거절)를 함께 봅니다. guest(`discord.guestAccess`)는 프로젝트 채널·게시물에서 무시합니다(다른 채널의 guest 규칙은 그대로). `/new`·`/sessions`·세션 바꾸는 `/resume`은 거절(`/resume <메모>` 이어가기는 허용).
- **포럼 `<채널 이름>-task`**: 같은 카테고리에서 이름으로 찾고(대소문자 무시), 없으면 `POST /guilds/{g}/channels type 15`로 만듭니다: 채널의 권한 덮어쓰기 복사(비공개 자물쇠 유지) + AgentOS 태그. 봇이 가진 권한 밖 비트가 있어 403이면 초대 권한 비트만 남겨 한 번 더(View Channel deny는 유지). 시점: 연결할 때, Discord 연결(READY)마다. 이미 있으면 확인만(중복 생성 없음).
- **작업자** = 포럼의 게시물(기존 보드 구조: 제목 `⚡/✅/❌/❓ 상태 · 제목`, 태그, 게시물 안 메시지로 steer, `/stop`·🛑). 프로젝트 채널 대화의 자식만 포럼으로 가고 다른 채널은 예전처럼 스레드.
- **하달** = 포럼 게시물 하나(`⚡ 진행 중 · 하달 #xxxxxxxx · <첫 줄>`, 첫 메시지에 하달 본문). 그 실행의 진행·답이 그 게시물에, 채널에는 `📥 하달 작업 → <#게시물>` 한 줄. Discord 메시지가 아닌 계기(웹, 작업자 결과로 깨움, 자동화)로 시작된 실행은 채널에서 따라갑니다(`run.queued`에 `origin`이 없으면). (2026-12-17부터: 하달이 아닌 이런 실행은 모든 SNS 대화에 공통인 채널 미러(`native-channel-mirror.ts`, `onOutside`)가 맡아 웹 메시지 줄 `🌐 웹에서 …`을 먼저 올린 뒤 따라갑니다. 프로젝트 채널은 `agent.channelMirror`를 꺼도 따라갑니다. 하달은 그대로 `#projectEvent`가 게시물로.)
- **사용자가 올린 게시물(설계 판단)**: 그 게시물을 **프로젝트 대화의 작업 스레드**로 받습니다. 게시물의 메시지는 `[AgentOS] 작업 포럼 게시물 "<제목>"(Discord <#id>)에 쓴 메시지입니다…` 머리말과 함께 프로젝트 대화로 가고, 그 실행의 진행·답·질문 카드는 그 게시물에, 작업자는 같은 포럼의 형제 게시물로. 이유: 오케스트레이터 하나가 프로젝트의 모든 결정을 일관되게 보고(D3), 게시물마다 별도 대화를 만들면 프로젝트 맥락·작업자 한도·하달 추적이 갈라지기 때문. 게시물 제목은 대화 제목으로 바꾸지 않고 상태 머리말만 붙입니다. 이미 다른 곳(채널·다른 게시물)에서 진행 중인 실행에 들어간 메시지는 "진행과 답은 <#…>에서 이어집니다"로 안내합니다.
- **채널 이름 변경**: 포럼이 아직 AgentOS가 준 이름(`<옛 이름>-task`)이면 `<새 이름>-task`로 따라 바꾸고, 사람이 바꾼 포럼 이름은 그대로 둡니다. 어느 쪽이든 저장된 포럼 id로 계속 동작합니다.
- **실패**: 403(채널 관리 없음)·400(커뮤니티 아닌 서버)·포럼 삭제(`CHANNEL_DELETE`)는 프로젝트 채널에 한 번만 안내(이유를 DB에 저장해 재시작 후에도 반복 안 함)하고 작업 게시물 없이 채널만으로 계속(작업자는 채널 스레드). 삭제된 포럼은 다음 재시작이나 재연결 때 다시 찾거나 만듭니다. 프로젝트 채널이 삭제되면 연결을 풀고 대화는 웹으로.
- **새 채널(`new`)**: 슬러그 이름의 비공개 텍스트 채널(@everyone 보기 거부, 봇과 접근 범위의 Discord 사용자 — `members`면 허용 사용자 전부, 아니면 관리자 — 허용). 봇이 여러 서버에 있으면 `new:<서버 id>`.
- Discord 권한: 초대 링크에 이미 있는 **채널 관리**(포럼·채널 생성, 포럼 이름 변경, 태그), 스레드 관리(게시물 이름), 메시지 보내기/스레드에서 보내기. 권한 덮어쓰기 복사에 역할 관리는 필요 없습니다(봇 권한 밖 비트는 빼고 다시 시도). 멘션 없이 대화하려면 Message Content Intent.

O5에서 뺀 것: Discord `/project` 슬래시 명령, 프로젝트 상태 태그·생성 카드(§6.5), Telegram/Slack 매핑(O8), 작업자가 오케스트레이터 실행보다 오래 살 때(O2) 그 작업자 게시물의 최종 상태 갱신은 O2 병합 후 확인 필요.

## 15. 구현 상태: O3 비용 표시 · O4 정기 점검 (2026-12-17)

§11 D5(상한 없이 비용 표시만)대로 §5.3의 "예산 판정"은 **표시와 선택적 알림만** 구현했습니다: 비용 때문에 실행을 멈추거나 거절하는 경로는 없습니다(`paused_reason='budget'`은 쓰지 않음). O2에서 남긴 W5(대기열 10·시간당 12·정기 점검 건너뛰기)도 여기서 넣었습니다.

| 부분 | 파일 | 내용 |
|---|---|---|
| 저장 | `packages/db/migrations/0043_project_checks_usage.sql` (`-- aos:compat expand`) | `projects.check_minutes`(NULL=전역, 0=끔, 30~10080) · `last_check_at` · `last_check_outcome` · `cost_alert_day`, 표 `project_usage_archive`(세션·UTC 날짜·연결·모델별 요청·토큰·비용, `archived_before`) |
| 계약 | `packages/contracts/src/projects.ts` | `ProjectCost`에 `apiKey{today,month,total}`·`todayTokens`·`monthTokens`·`requests`·`since`(모두 기본값: 옛 응답도 읽힘), `ProjectUsage`(모델별·대화별 줄), `ProjectCheck`, `ProjectCheckChange`, `ProjectSummary.check`, `ProjectDetail.usage`, `ProjectList.settings.checkMinutes/costAlertUsd`, 도구 `update checkMinutes`, `projectLimits.queueMax 10 / runsPerHour 12 / checkDefaultMinutes 360` |
| 집계 | `native-stats.ts` `sessionUsage`, `project-usage.ts` | 사용량 통계가 이미 메모리에 들고 있는 `model.usage` 기록(증분 읽기)을 프로젝트 세션+하위 세션으로 한 번에 합산 + 보관 표. 자체 쿼리는 프로젝트 세션 목록(색인 두 번)과 작은 보관 표뿐, 15초 캐시 |
| 보관 | `native-agent.ts` `start` | 30일 일지 정리 직전, 같은 트랜잭션에서 프로젝트 기록을 `project_usage_archive`로 합산(`archiveProjectUsage`). 두 세대가 동시에 시작해도 이중 계산 없음. 집계는 `archived_before` 이후 기록만 메모리에서 셈 |
| 점검 | `project-check.ts` `ProjectChecks` | 60초마다 리더 세대에서만(`isLeaderProcess`) 활성 프로젝트를 봄. 주기가 되면 `last_check_at` 비교-후-갱신(UPDATE … WHERE last_check_at=이전값)으로 한 번만 잡고, 실행 멱등 키는 `project-check:<id>:<이전값>` |
| 깨우기 상한 | `project-wake.ts` `limited`, `projects.ts` `runLimited`/`maxQueued`, `native-agent.ts` 대기열 | 프로젝트 대화 대기열 10(일반 대화 5 그대로). 지난 1시간 실행(기록 알림 제외) 12개 이상이면 작업자 결과는 기록만, 점검은 건너뜀, 하달은 `capacity_exceeded`(돌고 있는 실행에 steer되는 경우 제외). 사람이 직접 보낸 메시지는 막지 않음 |
| 표시 | `projects.ts`, `project-tools.ts`, `native-agent.ts` `/usage`, `metrics-history.ts`, 웹 `projects.tsx` | 아래 |
| 설정 | `project-setting-rows.ts` | `projects.checkMinutes`(0 또는 30~10080, 기본 360), `projects.costAlertUsd`(0~100000달러, 기본 0=끔) — agentos_settings 카탈로그(웹·CLI·채팅). 프로젝트별 주기: 웹 상세, `POST /api/projects/:id/check {minutes}`(소유자, 에이전트 `deny`), 도구 `project update {project, checkMinutes}`(소유자·관리자 요청만) |

**비용 계산**
- 범위: 프로젝트 대화(오케스트레이터) + 그 하위 세션(작업자). 창: 오늘·이번 달(서버 로컬 달력), 누계(보관 포함, `since`부터).
- 금액: 요청마다 기록된 `cost`(응답이 보고한 비용, 없으면 카탈로그 가격). 구독 연결(`account` 있음)은 **API 환산**, API 키 연결은 **실청구**로 보고 `apiKey`에 따로 합산. 지금 설정에 없는 연결은 API 키로 세지 않음.
- 토큰: input + output + cache write(cache read 제외 — O1 카드와 같은 기준).
- 모델별·대화별 내역은 최대 50줄(나머지는 "그 외 N개"), 대화별은 오케스트레이터가 맨 앞, 작업자는 첫 실행 역할(코딩/작업)로 표시.

**표시 위치**
- 웹 프로젝트 앱: 카드 "비용 (API 환산)" 줄(오늘·이번 달·누계, API 키 실청구가 있으면 이번 달 금액)과 "정기 점검" 줄(주기·다음 시각). "비용·점검" 버튼 → 상세: 기간별 표(전체/API 키/토큰), 모델별 표, 대화별 표, 점검 결과와 이 프로젝트의 주기 선택.
- `project status`: `프로젝트 비용(API 환산, 표시만): 오늘 … · 이번 달 … · 누계 … · 그중 API 키 실청구 … · 토큰 …` + 모델별·대화별 상위 3 + 정기 점검 줄. `project list`: 이번 달 API 키 금액.
- Discord 프로젝트 채널(과 웹 프로젝트 대화): `/usage` 답에 같은 프로젝트 비용 줄. Discord `/project` 명령은 아직 없음(O5에서 뺌).
- 메트릭 기록: `agentos_project_cost_usd{project,window=today|month|total}`, `agentos_project_api_key_cost_usd{project}`, `agentos_project_tokens_today{project}`, `agentos_project_workers_active{project}` — 라벨은 슬러그만(`safeLabel`), 이번 달 비용 상위 50개, 보관 프로젝트 제외.
- 알림: `projects.costAlertUsd`가 0보다 크면 프로젝트의 오늘 비용이 넘을 때 소유자에게 하루 한 번(자동화 알림 경로). `cost_alert_day`로 재시작·세대 전환 뒤에도 반복 없음.

**정기 점검**
- 기본 6시간(360분), 새 프로젝트의 첫 점검은 만든 지 한 주기 뒤. 일시정지·보관·`projects.enabled` 끔·주기 0이면 점검 없음.
- 주기가 되면 판정(모델 호출 없음): 실행이 돌거나 대기 중이거나 작업자가 일하면 `skipped-busy`(작업자가 끝나면 O2 깨우기가 함), 시간당 12개 넘으면 `skipped-hourly`, 지난 점검 뒤 (점검 실행 말고) 실행·알림이 없고 열린 하달이 없고 최근 실행이 실패·중단이 아니면 `skipped-idle`. 아니면 짧은 메시지 하나로 실행 시작(`[AgentOS] 계기: 정기 점검 (6시간마다 · …). … 할 일이 없으면 도구를 쓰지 말고 한 줄 상태로 바로 끝내세요.`). 결과는 `last_check_outcome`(웹 상세·도구 status에 표시).
- 실행 역할: 요청자 `{kind:'automation',id:'project-check:<slug>'}` → system(§5.2: 위임 가능, 설정 변경·원격·업그레이드 불가, `wasManager` 거짓). 프로젝트 접근이 owner여도 올라가지 않음.
- 재시작·무중단 업데이트: 일정은 DB(`last_check_at`)에만 있어 메모리 상태 없음. 리더 세대만 점검하고, 두 세대가 잠깐 둘 다 리더라고 믿어도 CAS로 한 번. 내려가 있던 동안 여러 주기가 지나도 점검은 한 번. 설계 §3.3의 "자동화 cron + 고정 대화"는 쓰지 않았습니다: 건너뛰기 판정·프로젝트 상태·리더 CAS를 자동화 엔진에 넣는 것보다 프로젝트 쪽 스케줄러 하나가 작고, 프로젝트를 보관하면 자동화를 따로 끌 필요도 없기 때문입니다(웹훅·RSS 같은 이벤트 계기는 지금처럼 자동화의 고정 대화로 프로젝트 대화에 보낼 수 있음).

O3·O4에서 뺀 것: 예산 상한·자동 일시정지(D5로 하지 않음), 역할별(서브/리뷰어) 막대(O6·O7 뒤), `/stats`의 프로젝트 필터, 하달 체인 깊이 2, 같은 이벤트 합치기(대기열이 가득 차면 `notifyConversation`이 기록만 함), 프로젝트 화면의 자동화 편집기 래퍼(W7). 알려진 한계: 30일 넘게 재시작 없이 돈 Control에서는 31일 지난 기록이 다음 재시작(보관) 때까지 누계에서 빠짐. 보관 행의 "이번 달" 판정은 UTC 날짜 기준(월말 하루 정도 오차 가능).


## 16. 프로젝트 TODO와 세션 TODO (2026-12-18)

소유자 요청: "TODO 기능을 프로젝트/세션 TODO로 나누어서 동작하게 해 줘. 프로젝트 TODO는 해당 프로젝트 하위에 소속된 모든 세션이 공유하는 TODO로
다른 에이전트가 발의하고 다른 에이전트가 처리하거나 사용자가 확인하기 위함. 세션 TODO는 기존의 할 일 태스크 목록과 동일."

- **세션 TODO** = 기존 `todo_write`(대화의 진행 목록. 메인 실행이 남긴 항목은 다음 실행으로 이어지고, 열린 항목이 있으면 종료 게이트가 이어서 일하게 한다: `native-work-ledger.ts`). 웹 표시 이름만 "세션 TODO"(TodoCard·TodoDock, 도구 이름 "세션 TODO 갱신"). Discord 진행 표시와 "Your todo list still has open items" 알림은 그대로.
- **프로젝트 TODO** = 프로젝트의 모든 대화(오케스트레이터 대화 `native_sessions.project_id`와 그 하위 세션)가 함께 쓰는 게시판. 마이그레이션 `0046_project_todos.sql`(`-- aos:compat expand`, 새 테이블 두 개뿐): `project_todos`(프로젝트 안 번호 `number` #1·#2…, title·detail, state open|claimed|in_progress|blocked|done|cancelled, priority low|normal|high, proposed_by·assignee `{kind:orchestrator|agent|owner, sessionId, runId, label}`, assignee_session, result, 시각들)와 `project_todo_events`(기록). 열린 항목 프로젝트당 500개 상한.
- **에이전트 도구 `project_todo`**(project-tools.ts, 서비스 project-todos.ts): 선택 도구(tool_search)로, 프로젝트 대화와 그 하위 에이전트에게만 제공(`NativeRunContext.mainSessionId`로 판단; 메시지가 이름을 부르면 처음부터 로드). 프롬프트 예산(native-prompt-size: project 19,050/20,000) 때문에 기본 도구로 넣지 않았다. 동작: list(open|mine|all|closed)·show·add(발의)·claim(원자적: 한 트랜잭션 + 조건부 UPDATE, 누가 가졌으면 거절)·update(state in_progress|blocked|open(놓기)|cancelled, 내용·우선순위)·done(결과 필수, 맡은 사람이 없으면 맡고 바로 완료)·comment. 소속은 매 호출 DB에서 실행 자신의 세션으로 판단(인자 아님). 맡은 항목은 그 대화·오케스트레이터·소유자만 바꾸고, 취소는 발의자·오케스트레이터. 위험도 `write-own`(plan 모드에서는 숨김).
- **알림**: 오케스트레이터 자신이 아닌 누군가의 발의·완료·막힘(그리고 소유자가 오케스트레이터에게 맡김)은 `notifyConversation`으로 오케스트레이터 대화에: 일하는 중이면 그 실행에 전달, 아니면 다음 실행이 읽도록 남김. 설정 `projects.todoWake`: `blocked`(기본, 막힘만 쉬는 오케스트레이터를 깨움) · `all` · `off`. 깨우기는 project-wake.ts와 같은 조건(활성 프로젝트, 대기 중 실행 없음, 시간당 실행 상한 아래, 요청자 확인). 작업자 실행은 requester가 없으므로 부모(오케스트레이터) 실행의 requester(가장 낮은 것)로 알린다 — 그렇지 않으면 낮은 역할로 판정되어 실행에 전달되지 않는다. 정기 점검 메시지에 맡은 사람 없는·막힌 TODO 수를 적는다(점검을 시작시키지는 않음).
- **웹**: 프로젝트 앱 사이드바 "프로젝트 TODO"(프로젝트 선택, 열린 일·막힘·끝난 일·전체, 추가, 완료/취소/다시 열기, 담당 변경: 없음·오케스트레이터·소유자·보드에 나온 작업자 대화, 의견, 기록), 카드마다 열린 TODO 수와 "TODO" 버튼. 채팅 사이드 패널 "태스크"는 프로젝트 대화(또는 그 하위 세션)일 때 "작업 / 세션 TODO / 프로젝트 TODO" 탭.
- **HTTP**(소유자 웹 전용, agent-route-policy `deny`): `GET|POST /api/projects/:id/todos`, `GET|POST /api/projects/:id/todos/:todo`, `GET /api/projects/session/:sessionId/todos`. **CLI**: `/api/cli/projects*` + `agentos project [list]`, `agentos project todo PROJECT [list|show N|add 제목|done N [결과]|cancel N|reopen N|assign N none|orchestrator|owner|<대화 ID>|comment N 내용]`.
- 테스트: `project-todos`(실제 실행 두 작업자 A 발의 → B list·claim·done → 오케스트레이터 알림, 동시 claim, 밖 세션 거부, 상한, todoWake, 웹 경로, 마이그레이션), `projects-web`, `agentos-cli-control`.

## Neon이 계획하고 AgentOS가 실행 (2026-12-23)

Antigravity CLI(`agy`)의 `gemini-pro-orchestrator-neon`("Orchestrator (Neon)")은 AgentOS 도구 루프로 움직일 수 없고 글만 돌려줍니다. 그래서 **계획만** 맡기고, 실행은 그 대화의 모델이 평소의 `spawn_agent`·권한 모드·확인 카드로 합니다. `gemini-4-neon-*`(일반 모델)·`gemini-pro-orchestrator`(Carbon)와는 다른 모델이며 서로 대신하지 않습니다.

**쓰는 법** (소유자·관리자만. 멤버·손님·자동화는 거절)

| 하려는 것 | 웹 | TUI | Discord 등 채널 |
| --- | --- | --- | --- |
| 계획 하나 받기 | 입력창에 `/neon <목표>` → 입력창 위 카드 | `/neon <목표>` | `/neon <목표>` |
| 실행·수정·버리기 | 카드의 버튼 | `/neon run` · `/neon edit <번호> <할 일>` · `/neon discard` | Discord는 버튼(실행·버리기), 어디서나 같은 명령 |
| 만드는 중 취소 | 카드의 취소 | `/neon cancel` | `/neon cancel` |
| 이 대화에서 켜기·끄기 | 모델 선택 창의 "계획: 현재 모델 / Neon 오케스트레이터" | `/neon on` · `off` · `status` | 같은 명령 |

- 스위치는 대화마다 따로이고 **기본은 꺼짐**입니다. 켜면 그것이 전송 동의이고, 소유자·관리자를 위해 도는 메인 실행에만 `neon_plan` 도구가 생깁니다(실행당 2번). 꺼져 있으면 도구 자체가 없습니다. 실행 중에 끄면 다음 호출부터 거절합니다.
- `/neon <목표>`는 스위치와 무관하게 그 한 번만 묻습니다.

**보내는 것**: 목표(2,000자까지), 배경(합계 1,800자까지), 고정된 계획 지시문. `/neon`의 배경은 이 대화에서 소유자·관리자가 최근에 보낸 메시지 최대 4개의 앞부분(각 450자)이고, `neon_plan`의 배경은 모델이 직접 쓴 짧은 설명입니다. 코드 블록·2,000자가 넘는 메시지·명령·AgentOS가 붙인 글·아티팩트를 인용한 질문·`/clear` 이전 메시지는 뺍니다. 비밀값은 되돌릴 수 없게 `[가림]`으로 바꾼 뒤 자릅니다. 에이전트의 답·도구 결과·파일·vault·전체 대화는 보내지 않습니다. 형식이 틀려 고쳐 달라고 할 때는 Neon 자신의 앞선 답(8,000자까지)도 함께 보냅니다. 가림은 알려진 비밀값과 비밀값 모양에만 듣습니다. 목표에 직접 쓴 다른 민감한 내용은 그대로 나갑니다.

**받는 것**: `nodes {id,title,task,role,dependsOn,check}` + `assumptions` + `risks` (`packages/contracts/src/neon-plan.ts`). 정해진 키만, 노드 1–20개, 항목별·전체 크기 제한, 눈에 보이지 않는 문자(제어·너비 0·방향 바꾸기·태그 문자)는 지우고, `validateTaskDag`로 순환·없는 의존·중복 id 거절. 틀리면 한 번만 고쳐 달라고 하고, 그래도 틀리면 실행할 수 없는 **초안 글**로 보여 줍니다. `id`·`dependsOn`은 `TaskDagNode`와 같아서 DAG 실행기가 생기면 노드를 그대로 넘길 수 있습니다.

**신뢰**: 계획은 다른 모델의 글입니다. 스스로 아무것도 시작하지 않고 권한도 주지 않습니다. "실행"은 승인한 계획을 작업자 결과와 같은 비신뢰 경계(`source=worker_result trust=untrusted`)에 넣어 일반 메시지로 보내므로, 그 실행은 외부 내용을 읽은 실행으로 취급됩니다. `neon_plan`의 결과도 비신뢰 도구 결과입니다. 다른 화면에서 고친 뒤의 옛 버튼은 거절하고, 두 번 눌러도 한 번만 보냅니다. 대화의 모델이 AgentOS 도구를 못 쓰는 Antigravity CLI 연결이면 실행을 거절합니다.

**실패**: 연결 없음·모델 없음·로그아웃·한도·시간 초과(첫 시도 120초, 고침 60초)는 이유를 보여 주고, `/neon`이면 그 대화의 모델에게 "계획만" 부탁하며(그 실행은 권한 모드와 상관없이 읽기 도구만 받습니다. 대기열이 가득 차 있으면 부탁하지 않습니다) `neon_plan`이면 모델이 직접 계획합니다. 유료 API·다른 계정·다른 모델로는 바꾸지 않습니다. 취소하면 CLI 프로세스를 끝내고 아무 메시지도 보내지 않습니다.

**실행 환경**: 빈 임시 폴더, API 키 없는 환경, `--output-format json`, 그리고 `agy --help`에 있을 때만 `--mode plan`과 `--sandbox`. 없는 버전은 두 옵션 없이 같은 격리로 실행합니다. `--dangerously-skip-permissions`는 쓰지 않습니다.

**사용량**: Antigravity 연결의 구독 사용량으로 기록하고 `/stats`의 출처에 "Neon 계획 (/neon)"으로 따로 보입니다. CLI가 합계만 알려 주면 합계만, 아무것도 알려 주지 않으면 "알 수 없음"입니다. 공개된 가격이 없어 비용은 0이 아니라 "가격 없음"으로 셉니다. 아직 실행이 없는 대화의 기록은 카드와 함께 두었다가 첫 실행에 붙입니다.

**빠지는 곳**: Neon은 모델 등급(소유자가 정한 자동 슬롯 포함), 하위 에이전트 자동 선택, 암묵적 대체에 들어가지 않습니다. `neon` 같은 계열 이름은 `gemini-4-neon`을 뜻하고, 오케스트레이터는 전체 이름을 적어야만 골라집니다(`isOrchestratorModel`).

**작업을 통째로 맡기기와의 차이**: `spawn_agent`의 `engine:"antigravity"`는 `agy`가 **자기 도구로** 작업을 끝까지 하는 방식입니다. 소유자가 요청할 때만 쓰며(모델은 소유자·관리자의 실행만 고를 수 있습니다), 모델은 호출의 `model`(예: `gemini-pro-orchestrator-neon`)이나 설정의 "작업을 통째로 맡길 때 쓸 모델"로 고릅니다. 기본값은 CLI의 기본 모델입니다. **그 CLI 안에서는 AgentOS의 확인 카드·권한 모드·도구 규칙이 적용되지 않습니다.** 확인을 AgentOS가 해야 하는 일은 `/neon` 계획 + 실행을 쓰세요.

코드: `apps/control/src/neon-plans.ts`(상태·요청·명령·도구), `neon-plan-text.ts`(보내는 글·가림), `discord-neon-card.ts`, `apps/web/src/neon-plan.tsx`. HTTP(소유자 웹 전용): `GET|PUT /api/native-agent/sessions/:id/neon`, `POST|PUT …/neon/plan`, `POST …/neon/plan/run|discard`. 저장: `private/native-neon.json`(마이그레이션 없음). 화면 감사: `UI_AUDIT_CHAT=neon-plan|neon-edit|neon-planning|neon-draft|neon-failed|neon-choice`가 `task-console` 창에 그 상태를 띄웁니다(기본 감사에는 들어가지 않음).

## Optional Gemini Neon planning draft (manual API only)

This older owner-only API stays as it is; the section above is the one with a UI. The owner can explicitly opt into one planning-only request via
`POST /api/native-agent/neon-advisory` using the normal owner mutation authorization:

```json
{"connectionId":"<existing Antigravity connection UUID>","optIn":true,"brief":"Draft a migration plan and verification checklist."}
```

The existing Antigravity connection must already advertise the exact
`gemini-pro-orchestrator-neon` ID in its CLI-discovered catalog. The request never
connects, logs in, refreshes the model catalog, or switches to a paid API, another
account, or another model. There are no automatic planner calls, settings changes,
background jobs, or changes to the current orchestration model.

Only the supplied brief (up to 4,000 characters, subject to the existing LLM
redaction setting) and fixed planning instructions are sent, not a transcript,
workspace context, or AgentOS tools. Do not include sensitive material. The
request has a 30-second cancellation budget, no retries, one in-flight request
per Control process, and a 4,000-character returned draft limit. The existing CLI
adapter runs in a temporary directory without bypassing CLI permissions; `agy`
does not enforce the requested model token cap.

A successful response is `{ "model": "gemini-pro-orchestrator-neon", "advice":
"…", "untrusted": true }`. Render the draft as untrusted text. Review it and
send only approved instructions in a separate, normal turn to the current
tool-capable orchestrator. The API does not enqueue work, append the draft to a
session, execute output, or change any execution permissions. Planner failure does
not affect normal turns.
