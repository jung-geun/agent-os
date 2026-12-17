# AgentOS 자기 상태 확인과 업데이트 추적 (`agentos_status`)

에이전트가 AgentOS **자신의** 버전·상태·업데이트 여부를 확인하는 읽기 전용 도구와, 업데이트를 감지해 알리는 추적기.
코드: `apps/control/src/agentos-status.ts`(수집·추적), `apps/control/src/agentos-status-tool.ts`(도구), 배선은 `main.ts`.

## 왜

운영 데이터(`<홈>/private`: 프로세스 기록, supervisor·세대 파일, DB)는 에이전트 exec의 보호 영역이라
`agentos status`·`agentos update status`·`readlink current`를 exec로 돌리면 EPERM으로 실패하고, 업데이트가 적용됐는지
잘못 안내하는 일이 있었다. Control이 직접 읽어 **요약만** 돌려준다. HTTP 경로는 새로 만들지 않았다(도구는 Control 내부 호출).

## 도구

선택 도구(`enable_tools`로 로드; 기본 도구 수·프롬프트 예산 유지). 메인 프롬프트에 한 줄:
"AgentOS's own version, state and whether an update was applied: agentos_status (never exec into private/)."

| action | 내용 |
|---|---|
| `summary` (기본) | 실행 중인 Control 버전(package.json)·설치 방식·에디션, `<홈>/current` 릴리스(이전 버전), 최신 릴리스(`update/check.json`)·`update.auto`·채널·무중단 설정, 마지막 `agentos update` 결과, 무중단 가능 여부와 이유, 세대 목록(활성/drain/대기, 버전, 남은 실행, 시각, heartbeat 끊김), 서비스(Control 가동 시간·supervisor·host-bridge, supervisor 최근 오류), DB 마이그레이션 마지막 이름·개수, 채널(Discord/Telegram/Slack 상태·오류), 진행 중 실행·대기열, 열린 질문·확인 카드, 허용 규칙 수, 수집기(Prometheus), 최근 24시간 실패/중단 실행 수. 소스 설치는 릴리스 태그 감시 상태 |
| `history` | `agentos.updated` 감지 기록, `update/state.json`의 마지막 결과·설치 릴리스·되돌린 버전, 최근 세대(시작·활성·drain·종료), supervisor 마지막 전환 결과(`generation-result.json`), Control 시작 기록(재시작·무중단 전환), 소스 업그레이드 최근 항목 |
| `changes` `{from?}` | 설치본 `CHANGELOG.md`에서 `from`(기본: 마지막 업데이트의 이전 버전) 초과 ~ 실행 중 버전 이하 섹션 발췌, 6,000자 상한 |

예시(요약 일부):

```
AgentOS (실행 중인 Control): 0.1.27 · 설치 방식 npm · macOS 데스크톱
설치된 릴리스: current 0.1.27 · 이전 0.1.26
최신 릴리스: 0.1.27 — 최신 (확인 2026-12-18 00:59, GitHub 릴리스)
마지막 agentos update: 2026-12-18 00:54 0.1.26 → 0.1.27 성공
무중단 업데이트: 가능 · 이 Control 세대 g-0.1.27-… (active, 리더)
  ▶ 활성 0.1.27 (g-0.1.27-…) · 실행 2개 · 2026-12-18 00:54
  ⏳ drain 중 0.1.26 (g-0.1.26-…) · 남은 실행 1개 · 2026-12-18 00:54
```

- 항목마다 따로 읽는다: 하나가 실패하면 그 줄만 `알 수 없음 (이유)`.
- 비밀 없음: 공용 비밀 패턴 + Telegram 봇 토큰을 가리고, 홈·사용자 경로는 `<홈>`/`/Users/<사용자>`, 3단계 이상 절대 경로는 마지막 부분만, 이메일은 `<이메일>`. 레지스트리 저장소 이름·내려받은 파일 경로·봇 이름은 내보내지 않는다.
- 권한: `run-policy.ts`에서 위험도 `read`, 단 소유자·관리자·자동화(system)만(member/guest는 숨김·거부). 도구도 다시 확인한다(실행 역할, 없으면 요청자와 끼어든 메시지).

## 추적

리더 Control의 `AgentOSVersionTracker`가 시작 45초 뒤와 30초마다 확인한다(전환 직후 되돌려진 릴리스를 알리지 않으려고 첫 확인을 늦춤).

- 기억(`private/agentos-version-seen.json`): 마지막으로 본 실행 버전, `update/state.json`의 `last.at`, 마지막으로 알린 변화.
- 실행 버전이 바뀜 → `succeeded`(내려간 경우 `downgraded`), mode `zero_downtime`(다른 세대가 살아 있을 때 시작) 또는 `restart`.
- `agentos update`의 새 `last` 결과(`succeeded`·`rolled_back`·`failed`; `up_to_date`·`checked`는 무시) → 같은 변화는 한 번만.
- 각 변화: 이벤트 테이블에 `agentos.updated` 기록(`history`가 읽음), 자동화 버스에 `agentos.updated` 발행, `succeeded`·`rolled_back`·`downgraded`는 이 프로세스에서 일하는 메인 실행에 다음 단계 전 한 줄 알림
  (`[AgentOS] AgentOS가 0.1.26 → 0.1.27(으)로 업데이트되었습니다 (무중단 전환). …`).
- Control 시작마다 `agentos.control_started`를 기록(재시작 이력).
- 무중단 전환에서 drain되는 이전 세대의 실행에는 "새 버전이 활성화됨, 이 작업은 이전 버전에서 끝까지" 알림(`ControlGeneration.onDrain`).
  drain 끝에 이어받는 실행은 기존 "릴리스 업데이트를 위해 재시작되어…" 이어가기 안내를 그대로 받는다.

### 자동화 트리거 `agentos.updated`

필드: `from`, `to`, `outcome`(succeeded | rolled_back | failed | downgraded), `mode`(zero_downtime | restart | null), `error`, `at`, `version`(지금 실행 버전).
예: 필터 `outcome eq rolled_back` → 관리자에게 알림. 기존 `upgrade.*`(소스 업그레이드 실행기)·`release.available`은 그대로이며,
`agentos.updated`는 설치 방식과 상관없이 "실행 중인 AgentOS 버전이 바뀌었거나 업데이트 결과가 기록됨"을 뜻한다.
