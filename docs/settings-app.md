# 설정 앱 구조 (영역·탭)

> 소유자 요청(2026-12-20): "설정 페이지를 여러 탭으로 나눠서 가독성을 높이고 에이전트 설정(모델 및 프로바이더 설정)과 agent os 내부 설정을 분리해서 관리하게 해."

## 1. 두 영역

설정 창(`/agent-settings`) 사이드바 위에 **영역 탭** 두 개가 있습니다(`role="tablist"`, ←/→로 전환).

| 영역 | 소제목(section) | 대표 항목 |
|---|---|---|
| **에이전트** | 모델 · 에이전트 · 도구 | AI 프로바이더, 모델 등급, 에이전트, 서브 에이전트 정의, 서브 실행 한도, 도구·스킬·MCP 서버, 도구 허용 규칙, 웹 검색 |
| **AgentOS** | 시스템 · 계정·보안 · 표시 · 저장소·지식 · 연결 · 자동화 · 실행 환경 · 진단 | 업데이트(예전 "AgentOS 업그레이드" 포함), 플러그인, 고급 설정, 소유자 계정, 외형, vault, 원격 접속, 메신저 연결, 실행 훅, 개발 컴퓨터, 관측성 … |

- 항목 등록은 **한 곳**: `apps/web/src/control-panel-items.tsx`의 `controlPanelItems`. 항목마다 `group`(영역)과 `section`(영역 안 소제목)을 적고, 다른 영역에서도 찾을 만한 항목은 `alsoIn`으로 그 영역 목록 끝("다른 영역의 관련 항목")에 링크로도 나옵니다(메신저 연결, 실행 훅, 고급 설정, Git 소스, 서브 실행 한도).
- 새 항목을 추가할 때는 `controlPanelAreas[group].sections`에 있는 소제목 하나를 고르면 됩니다. 항목 `id`와 `path`는 그대로 두고 영역·소제목만 바꿉니다.
- 사이드바 검색은 **두 영역을 함께** 찾습니다: 항목 이름·요약, 아래 두 페이지의 탭, 개별 설정 키. 결과를 열면 그 항목의 영역으로 목록이 바뀝니다.
- 개요 화면(항목을 고르기 전)에는 두 영역이 각각 소제목별로 나옵니다.

## 2. 탭으로 나뉜 두 페이지

탭 정의는 데이터 하나(`apps/web/src/settings-tabs.ts`)이고, 페이지와 사이드바 검색이 같이 씁니다.

- **설정 › 에이전트** (`/agent-settings/agent`): 기본 · 모델·추론 · 장애 대비 · 권한·안전 · 컨텍스트·압축 · 도구 · 고급.
  행마다 설정 카탈로그(`PUT /api/agentos-settings/:key`)로 바로 저장합니다. 표(`agentLayout`)에 없는 새 키는 고급 › 그 밖의 설정에 자동으로 나와 빠지는 키가 없습니다. 모델 등급 키(`agent.modelTiers` 등)는 모델 등급 화면에서만 편집합니다. 기본 모델은 Gemini API와 Antigravity CLI를 따로 고르게 합니다(`selectorModelOptions`).
- **설정 › 고급 설정** (`/agent-settings/agentos-settings`): 카탈로그 전체를 에이전트 · 메신저 · 보안 · 자동화 · 연결 · 시스템 · 기타 · 비밀 값 탭으로. 검색은 탭을 가로지르고(탭마다 결과 수), 지금 탭에 결과가 없으면 결과가 있는 첫 탭을 엽니다.
- **기본값으로**는 서버가 기본값을 알려 준 변경 가능 행만 되돌립니다. 검색 중이면 현재 결과에 보이는 행만 대상으로 합니다. 일괄 확인과 별도로, 위험한 변경의 개별 확인·권한·검증은 일반 저장과 같습니다. 한 행을 거절해도 나머지 행은 계속 되돌립니다. 비밀, 사용자·허용 목록, 직접 쓴 지침, 계정·연결별 값(모델 역할, OTLP 주소 등), 설치 이력이나 다른 설정에 따라 달라지는 자동 업데이트(`update.auto`, `update.periodicCheck`), 분 단위 설정의 옛 별칭인 `agent.resetPassExpiryHours`, 연결할 때 켜는 스위치(`agent.enabled`, 메신저 `enabled`), 그리고 되돌리면 느슨해질 수 있는 보안 설정(`agent.restrictToWorkspace`, `agent.permissionMode`, `agent.execSandbox`, `agent.execSandboxNetwork`, `terminal.agents`, `safety.taintConfirm`, `safety.outputGuard`)에는 기본값을 보내지 않습니다. 일괄 되돌리기로 에이전트가 꺼지거나 제한이 풀리지 않게 하기 위해서입니다.
- 자동화의 한도 초기화 후 재시도는 [자동화 재시도](automation-quota-retry.md)를 참고하세요.

공통:
- 기본값과 다른 행에는 점, 탭에도 점(바뀐 개수)이 표시됩니다. `GET /api/agentos-settings`의 행에 선택 필드 `default`가 있을 때만 비교합니다. 도구 차단 목록(`agent.toolsDeny`)처럼 되돌리면 에이전트가 쓸 도구가 늘어나는 행은 일괄 확인 외에 개별 위험 확인도 거칩니다.
- 긴 설명은 첫 문장만 보이고 나머지는 "자세히" 아래에 있습니다.

## 3. 업데이트 (`/agent-settings/update`)

AgentOS › 시스템의 한 항목입니다. 화면은 agent-update 플러그인(`apps/web/src/plugins/agent-update/panel.tsx`)이 그리고 설치 방식에 따라 다릅니다.

- **패키지·릴리스 번들**: 진행 중인 업데이트([단계와 재연결](install.md#진행-상황)) · 상태 · 버전 골라 설치(변경 내용) · 자동 업데이트 · 이전 버전으로 되돌리기 · 설치 기록.
- **소스(git)**: 상태와 새 태그 적용 · 자동 적용 스위치 · 고급(에이전트의 업그레이드 제안 승인·기록·되돌리기, 예전 "AgentOS 업그레이드").
- **컨테이너·OS 이미지**: 업데이트 방법 안내만.

같은 설정 키(`update.*`, `upgrade.autoRelease`)는 고급 설정 › 시스템에도 있습니다. 동작과 기본값은 [install.md §3](install.md#3-업데이트).

## 4. 주소와 저장

- 탭은 창 안 주소의 조각으로 가리킵니다: `/agent-settings/agent#safety`, `/agent-settings/agentos-settings#messengers`. 조각이 설정 키면(`#agent.fast`) 그 키가 있는 탭을 열고 행을 표시합니다.
- 조각은 **저장하지 않습니다**. 저장된 창과 공유 데스크톱은 `/agent-settings/...` 경로만 남기므로(`packages/contracts/src/shared-desktop.ts` 허용 목록 그대로) 다시 열면 첫 탭에서 시작합니다. 없어진 항목의 경로는 `controlPanelRetiredPaths`로 새 화면에 이어집니다(`/agent-settings/upgrades` → `/agent-settings/update`).
- 탭을 바꾸면 기록을 대체(replace)하므로 ‹ ›는 탭이 아니라 설정 항목 사이를 오갑니다.

## 5. 테스트

- `tests/integration/control-panel-items.test.ts`, `settings-tabs.test.ts` — 등록 표, 영역·소제목, 키 → 탭 위치.
- `tests/integration/mac-settings-browser.test.ts` — 영역 탭, 검색, 딥링크, 420px·모바일 목록 → 상세.
- `tests/integration/agent-settings-app.test.ts`, `agentos-settings-browser.test.ts` — 두 탭 페이지의 저장·기본값으로·검색.
- UI 감사 창: `control-panel-area-agentos`, `control-panel-search`, `control-panel-agent-<탭>`, `control-panel-agentos-settings-<탭>`, `control-panel-agentos-settings-search`, `control-panel-update`, `control-panel-update-<상태>`.
