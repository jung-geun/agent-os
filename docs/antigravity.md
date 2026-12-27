# Gemini 구독을 Antigravity CLI로 쓰기

이 Mac(또는 서버)에 Antigravity CLI(`agy`)가 설치되어 있고 로그인되어 있으면, 그 Google 계정의 **Gemini 구독 모델**을 AgentOS의 모델 프로바이더로 연결할 수 있습니다. 설정 › AI 프로바이더 › Gemini (Google) › **CLI 실행** 탭의 “Gemini 구독 모델 (Antigravity CLI)” 패널에서 합니다.

## 쓰는 법
1. 터미널에서 `agy login` 으로 로그인합니다. AgentOS는 대신 로그인하지 않고, CLI의 토큰·설정 파일을 읽지 않습니다.
2. 패널에서 **다시 확인**: 설치 여부·버전(`agy --version`)·로그인 상태(`agy login --status`, 종료 코드 0이면 로그인됨)를 보여 줍니다. 로그인 안 됨이면 `agy models`·`usage`·`-p` 는 실행하지 않습니다(브라우저 로그인이 열려 기다리기 때문).
3. **연결 만들기**: `agy models` 가 알려 주는 Gemini 모델(`gemini-*`)을 목록에 넣습니다. CLI 기본 모델 항목(`gemini-antigravity-default`)이 항상 맨 앞에 있습니다. 목록을 못 읽으면 기본 모델만 남습니다.
4. **연결 시험**(짧은 답 한 번), **한도 조회**(`agy usage --json`, 못 읽으면 “조회 불가”), **연결 해제**(CLI 로그인은 건드리지 않음). 메뉴 막대 `구독 한도`·`/usages`·`/usage`·TUI `/status`는 마지막으로 저장된 한도 기록만 읽고 `agy`를 실행하지 않습니다. 기록이 1시간을 넘으면 `오래된 기록`으로 표시하고 요약 숫자에서 뺍니다. AI 프로바이더의 **새로고침**으로 다시 읽습니다.
5. 대화·에이전트의 모델 선택에서 **Gemini**를 열고 **Antigravity CLI**로 표시된 모델을 고릅니다. **Gemini API**는 별도 과금 연결이며, CLI 요청이 실패해도 자동으로 넘어가지 않습니다. 연결 카드는 같은 화면의 연결 목록에도 나오고, `agentos connect --check` 에서도 보입니다.

## 방식과 한계 (CLI 위임)
`agy` 는 자체 도구를 가진 에이전트로만 실행되고, 도구를 끄거나 도구 정의를 받는 옵션이 없습니다. 그래서 답변마다 `agy -p <프롬프트> --output-format stream-json [--model <id>]` 를 한 번 실행하고 그 글을 돌려받습니다.
- 대화에서는 도착하는 답변과 CLI 도구의 시작·완료, 짧은 입력·결과와 걸린 시간을 웹·터미널 대화·Discord 진행 상태로 보여 줍니다. 도구 앞의 말은 다른 모델과 같은 중간 메시지 설정(`agent.interimMessages`)을 따릅니다. 마지막 답변은 CLI가 최종 보고한 문장으로 확정합니다.
- 단계별 입력·캐시·출력·추론 토큰은 진행 중 집계하고 최종 사용량으로 교체합니다. agy는 추론 **본문**을 보내지 않아 토큰 수만 표시합니다. CLI가 `stream-json`을 지원하지 않는다고 명시적으로 거절하면 아직 작업을 시작하지 않은 경우에만 JSON으로 한 번 다시 실행합니다(실시간 CLI 단계는 없음).
- 이미지 입력·온도·최대 토큰 설정은 지원하지 않습니다. 메인 에이전트의 AgentOS 도구 호출은 아래와 같이 MCP로만 지원합니다.
- CLI가 `-low`·`-medium`·`-high`·`-xhigh` 별칭을 광고하는 모델은 하나로 표시되고, 광고된 추론 강도만 선택할 수 있습니다. 요청에는 해당 CLI 별칭을 그대로 전달합니다. 예전에 저장한 별칭은 CLI가 여전히 제공하는 한 작동하며, `자동`은 그 별칭의 강도를 유지합니다.
- 스트리밍은 CLI가 내보내는 만큼만 부분 표시됩니다.
- Gemini는 자동 선택에서 기본 제외이므로 직접 고르거나 설정 › 모델 등급에서 켜야 합니다.
- OAuth 토큰을 AgentOS가 직접 쓰는 방식은 만들지 않았습니다(약관상 금지, 토큰 보관 보안 규칙 위반).

## Gemini를 메인 에이전트로 쓰기
대화의 메인 모델이 Antigravity CLI면 `spawn_agent`로 Claude·GPT 등 다른 프로바이더의 하위 에이전트에 일을 맡기고, `wait_agent`로 결과를 받을 수 있습니다. `list_agents`, `cancel_agent`, `resume_agent`, `ask_user`, `todo_write`, `memory_search`도 현재 런의 정책에서 허용되는 경우 사용할 수 있습니다. AgentOS의 권한 모드, 확인 카드, 훅, 도구 기록과 결과 보호는 이 MCP 호출에도 그대로 적용됩니다. `wait_agent`는 한 번에 최대 20초만 기다립니다. CLI 답변의 10분 제한까지 약 2분이 남으면 대기를 줄이고, 그 구간에서는 기다리지 않고 상태를 돌려줍니다. 이때 도구 결과는 답변을 바로 마무리하라고 안내합니다. 분리 실행이 허용된 하위 에이전트는 계속 일하고, 끝나면 AgentOS가 대화를 깨워 결과를 확인하게 합니다. 재시도·모델 전환·후속 답변에는 최근 MCP 호출의 짧은 기록(마스킹한 인수와 결과, 하위 실행 ID)을 넘기므로, 이미 맡긴 일을 다시 시작할 필요가 없습니다.

도구는 답변 동안만 켜지는 `127.0.0.1` MCP 서버로 연결합니다. 임시 작업 폴더의 `.agents/mcp_config.json`(0600)에 그 답변에서만 쓸 인증 헤더를 쓰고, 답변이 끝나거나 취소되면 서버를 닫고 폴더를 지웁니다. 계획 모드·Neon 계획, 제목 생성, 하위 에이전트의 답변에는 이 MCP 서버를 붙이지 않습니다. 자동 하위 에이전트 선택에서도 agy는 계속 제외합니다.

**`agy` 자체 도구(명령 실행·파일 수정·브라우저 등)는 AgentOS 권한 모드나 확인 카드를 거치지 않습니다.** CLI 자체의 설정과 권한에 따릅니다. 대화에는 `Antigravity CLI`로 표시만 하며, 그 단계는 AgentOS 도구로 다시 실행하거나 다른 모델로 넘기지 않습니다. AgentOS MCP 호출은 기존 기록 한 번만 표시합니다. `agy`의 비대화형 모드는 상태를 바꾸는 MCP 도구에 권한을 요구합니다. AgentOS는 서버 `agentos`에서 그 답변에 제공한 도구 이름만 `--settings`로 허용합니다. 이 허용은 그 CLI 실행에만 적용되며, 사용자의 전역 설정이나 AgentOS의 권한·확인 카드는 바꾸지 않습니다. CLI가 호출을 거절하거나 `--settings`를 지원하지 않으면 한국어 오류를 표시합니다.

## Neon 오케스트레이터
`agy models`에 `gemini-pro-orchestrator-neon`이 있으면 두 가지로 쓸 수 있습니다. 목록에 없으면 "모델 목록 갱신"을 누르세요.
- **계획만 받기** (`/neon <목표>`, 모델 선택 창의 "계획"): `agy`는 계획 글만 쓰고 실행은 AgentOS가 확인 카드와 함께 합니다. 이때는 `--output-format json`으로 부르고, `agy --help`에 있을 때만 `--mode plan --sandbox`를 붙입니다. 시간 제한은 120초(형식 고침 60초)입니다.
- **작업을 통째로 맡기기** (`spawn_agent`의 `engine:"antigravity"` + `model`): `agy`가 자기 도구로 합니다. **AgentOS의 확인 카드와 권한 모드가 그 안에는 적용되지 않습니다.** 모델은 호출에서, 또는 CLI 에이전트 설정의 "작업을 통째로 맡길 때 쓸 모델"에서 고르며 기본값은 CLI의 기본 모델입니다.

보내는 내용·실패할 때의 동작: [orchestrators.md](orchestrators.md)의 "Neon이 계획하고 AgentOS가 실행".

## 격리
답변마다 별도의 임시 폴더(`agentos-agy-*`, 끝나면 삭제)에서 셸·표준입력 없이 실행, 10분·4MB 제한, 최소 환경 변수(`GEMINI_API_KEY`·`GOOGLE_API_KEY` 제거 — 키가 있으면 구독 대신 종량제로 바뀝니다), `--dangerously-skip-permissions` 는 쓰지 않습니다. 임시 폴더는 OS 샌드박스를 뜻하지 않습니다. 저장하는 것은 연결 이름·모델 목록·마지막 한도 줄뿐(0600, `private/antigravity-gemini.json`).

## 관찰 기록: `agy acp`의 권한 이벤트 (2026-12-24, `agy` 1.6.4)
그날 그 버전에서 본 것만 적습니다. 지금 버전의 동작이나 약관 해석, 권장 방법이 아닙니다. AgentOS는 `agy acp`가 아니라 위의 `agy -p`를 씁니다.

| 한 일 | 본 것 | 근거 |
|---|---|---|
| MCP 도구 호출(`call_mcp_tool`) | 실행 전에 `session/request_permission`(`allow_once`/`reject_once`)이 왔고, 허용하자 실행됨 | 프롬프트 3 |
| 셸 명령, `default` 모드 | `session/request_permission`이 왔고, 거절하자 실행되지 않은 채 답 없이 `end_turn`으로 끝남 | 프롬프트 1, 2 |
| 내장 `read_file` | 권한 요청 없이 실행됨. 작업 폴더와 `~/.gemini/antigravity-cli/mcp/…`를 읽음 | 프롬프트 1, 2 |
| `agy --settings`로 `read_file(*)`·`command(*)` 거부 규칙을 주고 `acp` 실행 | 경고 없이 적용되지 않음. 읽기는 실행되고 명령은 그대로 물어봄 | 프롬프트 2 |
| 작업 폴더 `.agents/hooks.json`의 `PreToolUse` | 내장 `read_file`을 실행 전에 막음 | 프롬프트 3 |

시험의 한계:
- 실제 프롬프트는 3번뿐입니다. macOS, 개인 Google 로그인, 모델 `gemini-4-carbon-low`, 프로젝트가 없는 임시 폴더에서만 했습니다.
- 조사 도중 CLI가 1.6.3에서 1.6.4로 스스로 올라갔습니다. 프롬프트마다 어느 버전이었는지는 기록하지 않았습니다.
- 권한 요청이 오지 않은 내장 도구로 확인한 것은 `read_file` 하나입니다. 다른 내장 도구는 시험하지 않았습니다.
- 취소(`session/cancel`)와, 훅이 실패하거나 시간을 넘겼을 때의 동작은 실제로 시험하지 않았습니다. 그날의 [훅 문서](https://antigravity.google/docs/hooks/)에는 훅이 실패하면 도구를 그대로 실행한다고 적혀 있었습니다.

## 관련 코드
`apps/control/src/antigravity-gemini.ts`(실행·번역), `antigravity-mcp.ts`와 `antigravity-run-tools.ts`(답변별 MCP와 기존 런 도구 연결), `antigravity-model-connections.ts`(연결·라우트 `/api/model-cli/antigravity`), `packages/contracts/src/antigravity-gemini.ts`, `apps/web/src/antigravity-gemini-connect.tsx`. 별도 기능인 “CLI 실행 에이전트”(spawn_agent engine)는 `docs/settings-everywhere.md` 참고.
