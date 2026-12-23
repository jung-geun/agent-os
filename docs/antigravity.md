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
- AgentOS 도구 호출·이미지 입력·온도·최대 토큰 설정은 **지원하지 않습니다**(도구 없는 텍스트 답).
- CLI가 `-low`·`-medium`·`-high`·`-xhigh` 별칭을 광고하는 모델은 하나로 표시되고, 광고된 추론 강도만 선택할 수 있습니다. 요청에는 해당 CLI 별칭을 그대로 전달합니다. 예전에 저장한 별칭은 CLI가 여전히 제공하는 한 작동하며, `자동`은 그 별칭의 강도를 유지합니다.
- 스트리밍은 CLI가 내보내는 만큼만 부분 표시됩니다.
- Gemini는 자동 선택에서 기본 제외이므로 직접 고르거나 설정 › 모델 등급에서 켜야 합니다.
- OAuth 토큰을 AgentOS가 직접 쓰는 방식은 만들지 않았습니다(약관상 금지, 토큰 보관 보안 규칙 위반).

## Neon 오케스트레이터
`agy models`에 `gemini-pro-orchestrator-neon`이 있으면 두 가지로 쓸 수 있습니다. 목록에 없으면 "모델 목록 갱신"을 누르세요.
- **계획만 받기** (`/neon <목표>`, 모델 선택 창의 "계획"): `agy`는 계획 글만 쓰고 실행은 AgentOS가 확인 카드와 함께 합니다. 이때는 `--output-format json`으로 부르고, `agy --help`에 있을 때만 `--mode plan --sandbox`를 붙입니다. 시간 제한은 120초(형식 고침 60초)입니다.
- **작업을 통째로 맡기기** (`spawn_agent`의 `engine:"antigravity"` + `model`): `agy`가 자기 도구로 합니다. **AgentOS의 확인 카드와 권한 모드가 그 안에는 적용되지 않습니다.** 모델은 호출에서, 또는 CLI 에이전트 설정의 "작업을 통째로 맡길 때 쓸 모델"에서 고르며 기본값은 CLI의 기본 모델입니다.

보내는 내용·실패할 때의 동작: [orchestrators.md](orchestrators.md)의 "Neon이 계획하고 AgentOS가 실행".

## 격리
답변마다 빈 임시 폴더(`agentos-agy-*`, 끝나면 삭제)에서 셸·표준입력 없이 실행, 10분·4MB 제한, 최소 환경 변수(`GEMINI_API_KEY`·`GOOGLE_API_KEY` 제거 — 키가 있으면 구독 대신 종량제로 바뀝니다), `--dangerously-skip-permissions` 는 쓰지 않아 승인이 필요한 CLI 도구(파일 수정·명령 실행)는 동작하지 않습니다. 저장하는 것은 연결 이름·모델 목록·마지막 한도 줄뿐(0600, `private/antigravity-gemini.json`).

## 관련 코드
`apps/control/src/antigravity-gemini.ts`(실행·번역), `antigravity-model-connections.ts`(연결·라우트 `/api/model-cli/antigravity`), `packages/contracts/src/antigravity-gemini.ts`, `apps/web/src/antigravity-gemini-connect.tsx`. 별도 기능인 “CLI 실행 에이전트”(spawn_agent engine)는 `docs/settings-everywhere.md` 참고.
