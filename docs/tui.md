# AgentOS TUI (`agentos`, `agentos tui`)

터미널만으로 에이전트와 대화하고 설정하는 모드. 평소에는 웹 콘솔과 메신저로 쓰지만, **설치 직후·초기 설정 때**는 웹 콘솔 없이
`agentos` 한 줄로 Control을 띄우고, AI 프로바이더를 연결하고, 에이전트와 대화할 수 있다. 화면 구조와 키는 소유자가 주로 쓰던
두 터미널 코딩 에이전트 — **oh-my-pi(omp)** 와 **Claude Code** — 를 따른다.

## 1. 조사: omp와 Claude Code의 TUI

### 1.1 omp (소스: `can1357/oh-my-pi`, `packages/tui` + `packages/coding-agent/src/ui`)

| 영역 | omp 소스 | 구조 |
|---|---|---|
| 렌더러 | `packages/tui/src/surface.ts`, `term/render.ts`, `term/transcript-document.ts` | 화면을 **main(대화 기록) · dock(입력창·상태 줄 등 살아 있는 부분) · layer(오버레이·선택기)** 세 영역으로 선언. 터미널 백엔드는 이전 프레임과 비교해 **바뀐 노드/줄만 다시 그림**(차등 렌더, 청크 단위 비교). 끝난 기록은 터미널 스크롤백으로 내려보냄 |
| 너비·텍스트 | `text/width.ts`, `text/ansi.ts`, `text/markdown/`, `text/highlight.ts` | 동아시아 문자 2칸, ANSI 보존 자르기, 마크다운·코드 하이라이트 |
| 입력기 | `ui/composer/` (`composer.tsx`, `autocomplete.ts`, `completion-popup.tsx`, `queue-shorthand.ts`, `vim.ts`) | 여러 줄 편집, `/`·`@` 자동완성 팝업, 대기열 축약(작업 중 보내기), vim 모드 |
| dock | `ui/dock/` (`working.tsx`, `todo.tsx`, `subagents.tsx`, `queue.tsx`, `status.tsx`, `model-cycle.tsx`) | 입력창 위: 작업 중 표시(스피너·시간), 할 일, 하위 에이전트, 대기열. 아래: 상태 줄 |
| 도구 렌더러 | `ui/tools/contract.ts` | 도구마다 **presenter**: 호출 인자·결과 → `ToolView`(머리 한 줄의 사실 + 본문). `expanded`(Ctrl+O)일 때만 본문, `isPartial`(스트리밍), `elapsedMs`, `cancelled` 상태 |
| 상태 줄 | `ui/status/segments.ts` | 세그먼트(모델·생각 수준·컨텍스트·비용·폴더·git…)를 프리셋/사용자 설정으로 조합, 좁으면 덜 중요한 것부터 생략 |
| 설정 마법사 | `ui/setup/wizard.tsx`, `setup/scenes/` (`sign-in`, `model`, `theme`, `choice`, `composer`, `updates`) | 브랜드 → **단계 띠** → 제목 → 키 힌트. Esc = 이 단계 건너뛰기, Ctrl+C = 마법사 나가기 |
| 키 | `config/keybindings/app-keybindings.ts` | Esc 중단 · Ctrl+C 지우기/취소 · Ctrl+D 끝내기 · Shift+Tab 생각 수준 순환 · Ctrl+T 생각 보기 · Ctrl+P 모델 순환 · Ctrl+O 도구 펼치기 · Alt+H 질문 창 숨기기 · Ctrl+Enter 도구 승인 · PgUp/PgDn 기록 스크롤 · Alt+↑ 대기 메시지 꺼내기 |
| 테마 | `packages/tui/src/theme/`, `ui/theme/accent-hue.ts` | 의미 기반 스타일 이름(omp.tool.* 등), 강조색 하나, 어두운/밝은 터미널 모두 |

### 1.2 Claude Code (소스 없음 — 대조 문서 `parity-claude-code-codex.md`와 공개 동작 기준)

- 입력창: `>` 프롬프트, 여러 줄(`\`+Enter, Shift+Enter), ↑↓ 이전 입력, `/` 명령 자동완성, `@` 파일 언급, `!` 셸, `#` 메모리.
- 대화: 사용자 줄, 어시스턴트 마크다운, 도구 호출은 `● Read(file)` 한 줄 + `⎿` 결과 요약(접힘), Ctrl+O 자세히 보기, 같은 도구 반복은 "Read 3 files"처럼 묶음.
- 작업 중: `✻ Thinking… (12s · esc to interrupt)` 스피너 줄, 할 일 목록(Ctrl+T), 하위 에이전트(Task) 줄.
- 권한 프롬프트: 도구·인자를 보여 주는 상자 + `1. Yes / 2. Yes, don't ask again / 3. No, and tell Claude…` 번호 선택.
- 키: Esc 중단, Esc 두 번 되감기/입력 지우기, **Shift+Tab 권한 모드 순환(기본 → 편집 자동 수락 → 계획)**, Ctrl+C 두 번 종료, Ctrl+R 기록.
- 상태 줄(모델·폴더 등, 사용자 정의), `/resume` 대화 고르기, `/model`, `/compact`, `/clear`, `/status`, `/cost`.

### 1.3 AgentOS TUI가 따르는 것

| 기능 | omp | Claude Code | AgentOS TUI (`scripts/agentos-cli/`) |
|---|---|---|---|
| 화면 구성 | main · dock · layer | 기록 위, 입력창 아래 | 기록(위) · dock(작업 줄/카드 · 입력창 · 완성 목록 · 상태 줄 · 힌트) · 대화상자(layer) — `tui-agent.ts` |
| 차등 렌더 | 바뀐 노드만 | (Ink) | 바뀐 **줄만** 다시 씀 + 동기화 출력(DEC 2026) — `tui-terminal.ts` `frameDiff` |
| 한글 너비 | `width.ts` | ✓ | `text.ts` `textWidth`/`charWidth` (한글·이모지 2칸), ANSI 보존 자르기 `fitLine` |
| 마크다운 | `text/markdown` | ✓ | `tui-markdown.ts`: 제목·굵게·`코드`·코드 블록 틀(언어 표시, 다시 줄바꿈 안 함, 닫히지 않은 블록도 스트리밍 중 표시)·목록·인용·표 |
| 도구 호출 접기 | presenter head/body, Ctrl+O | `●` 한 줄 + `⎿` | `● 이름 인자 · 시간 → 결과` 한 줄, Ctrl+O 펼치면 `⎿` 입력·결과, 같은 도구 3번 이상 `×N` 묶음, 실패는 2줄 자동 펼침 — `tui-transcript.ts` |
| 생각 | Ctrl+T | (verbose) | Ctrl+T 생각 보기 토글 (`┊` 줄), 숨기면 `∴ 생각 중…` |
| 하위 에이전트 | dock/subagents | Task 줄 | `● ⎇ 하위 에이전트 role · 상태 — 지시` + `⎿ 요약 · 지금: 도구` |
| 질문(ask_user) | ask 대화 | — | dock 카드: 선택지 ↑↓·숫자·Space(여러 개)·Enter, 직접 입력도 됨 |
| 확인 카드 | Ctrl+Enter 승인 | 1/2/3 번호 | 🛡 카드: y 한 번 허용 · n 거절 · 숫자/↑↓ · 이유를 적으면 거절+전달 · 중단 |
| 입력창 | composer | `>` | `›` 여러 줄(Shift+Enter·Ctrl+J·Alt+Enter·줄 끝 `\`), 붙여넣기(bracketed paste), ↑↓ 히스토리 |
| `/` 완성 | completion popup | ✓ | TUI 자체 명령 + Control의 `nativeCommands` 전부(서버에 새 명령이 생기면 자동으로 보임) — `tui-slash.ts` |
| `@` 파일 | ✓ | ✓ | 작업 폴더 기준 경로 완성(폴더 먼저, node_modules·.git 제외, `..`·절대경로 거부) |
| 작업 중 Esc | 중단 | 중단 | Esc = 완성 목록 닫기 → 카드에 적던 답 지우기 → 실행 중단 → (작업 없을 때) 두 번 입력 지우기. 멈춘 작업은 **F5**나 `/continue`로 이어서 |
| Shift+Tab | 생각 수준 순환 | 권한 모드 순환 | 추론 강도 순환(omp와 같음). 모델 등급은 **Ctrl+P**, 권한 모드 순환은 **Ctrl+Y**(자동 → 수동 → 편집 수락 → 계획; 전체 권한은 `/mode full`, 허용된 도구만은 `/mode allowed`로만) |
| Ctrl+C | 지우기/취소 | 두 번 종료 | 입력 지우기, 빈 입력에서 2초 안에 두 번 = 끝내기 (Ctrl+D도) |
| 상태 줄 | segments | ✓ | 입력창 위 상태 막대와 아래 정보 줄(아래 "입력창 주변" 절), 좁으면 항목별로 줄임 |
| 대화 목록·재개 | /resume | /resume | `/resume`(멈춘 작업 이어서 + 대화 목록), `/sessions`, Ctrl+R, `/new` |
| 설정 마법사 | setup scenes | (로그인) | `tui-setup.ts`: Control → AI 프로바이더 → 기본 모델 → 작업 폴더·권한 → 메신저 → 끝(웹 콘솔 주소) |
| 테마 | 의미 기반, 강조색 | 절제된 색 | 환경에 따라 트루컬러/256색/기본색. 전경색 + 상태 글자, `NO_COLOR`면 글자/포인터만 |

## 2. 실행

```
agentos                 # 터미널이면 에이전트 TUI (대화 화면)
agentos tui [chat|setup|settings|status|models]
agentos doctor          # 설치 전체 점검을 출력. 터미널이면 고칠 항목을 번호로 골라 확인 후 실행
agentos logs            # 전체 화면 로그 뷰어 (q/Esc 끝내기). --follow/--lines/--errors나 파이프면 그대로 출력
agentos chat            # 메시지 없이 터미널에서: 같은 TUI의 대화 화면 (--session ID 그 대화, --continue 마지막 대화)
agentos exec "지시"     # 비대화형 (파이프 입력·CI). agentos -p "지시" 와 같음
```

터미널이 아니면 TUI는 열리지 않고 `agentos exec`/`-p`로 안내한다(`args.ts`). 예전 화면 이름(`agentos tui home|doctor|logs`)은 어디로 갔는지 알려 준다.

### TUI를 열 때 자동 업데이트

릴리스 번들·npm 패키지 설치에서 `agentos`(터미널에서) 또는 `agentos tui`를 실행하면 설치에 쓰는 출처에서 새 버전을 확인합니다.
확인은 최대 2초 동안 기다립니다. 인터넷이 끊겼거나 출처 응답이 늦으면 한 줄을 알리고 지금 버전으로 엽니다.
더 새 버전이 있으면 묻지 않고 진행 상황을 보여 주며 `agentos update`와 같은 검증·무중단 전환·헬스 확인을 거칩니다.
성공하면 요청한 화면을 새 버전으로 한 번 다시 엽니다. 무중단 전환을 못 쓰고 진행 중인 작업이 있거나,
Control을 일부러 멈췄거나 아직 설정하지 않았으면 이유를 알리고 적용을 미룹니다. 두 번 되돌린 버전은 건너뛰고, 더 새 버전은 시도합니다.

기본 켜짐입니다. 웹 **설정 › 업데이트 › TUI를 열 때 자동 업데이트** 또는 `agentos settings set update.onTui false`로 끕니다.
`update.auto`는 Control이 주기적으로 하는 확인·내려받기·적용만 정합니다. 소스·컨테이너에서는 TUI를 열어도 릴리스를 바꾸지 않습니다.
실행기나 Control이 고장 난 경우는 별도의 [복구](install.md#시작하지-못할-때-복구)를 사용합니다.

### 연결과 나가기

TUI는 Control에서 도는 대화에 붙는 화면이다. **열면 새 대화로 시작한다.** 작업 중이던 대화에 저절로 붙지 않고, 백그라운드에서 도는 대화가 있으면 개수를 알려 준다. `/resume`(Ctrl+R)에서 골라 붙거나 `agentos chat --session ID`, `agentos chat --continue`(마지막 대화)로 연다. 한 시간 넘게 쓰지 않은 빈 대화가 있으면 새로 만들지 않고 그것을 쓴다.

`/detach`, `Ctrl+D`, `Ctrl+C` 두 번은 모두 화면만 닫는다. 진행 중인 작업은 백그라운드에서 계속되고, 터미널에 다시 연결하는 명령이 남는다. 작업을 멈추는 것은 `Esc`나 `/stop`이다.

### 화면

**TUI가 곧 대화다.** 홈 화면과 탭은 없다. 맨 위 한 줄은 **AgentOS 버전 · 대화 제목 · Control 상태**이고 나머지는 모두 대화에 쓴다. 다른 화면은 명령이나 키로 대화 자리에 열리고 `Esc`(또는 `q`)로 돌아온다.

| 여는 법 | 본문과 동작 |
|---|---|
| `/tasks` | [소유자 작업 목록](task-pipeline.md): `s` 상태, `/` 검색, `PgUp`/`PgDn` 페이지, `Enter` 대화 |
| `← ←` (빈 입력에서 0.5초 안에 두 번) 또는 `/workers` | 모든 대화의 하위 에이전트와 백그라운드 작업. 진행 중이 먼저, 다음이 최근 24시간에 끝난 것이고 각각 지금 대화의 것이 앞에 온다. 열려 있는 동안 2초마다 갱신. `↑↓` 고르기, `Enter` 에이전트의 세션 열기(읽기 전용, `Esc`로 원래 대화) 또는 작업의 정보, `x` 진행 중인 에이전트나 백그라운드 작업 멈추기(확인 후), `r` 새로고침, `Esc`/`→` 닫기. 실행 중인 작업 아래에는 기다리는 이유나 마지막 출력 한 줄이 나오고, `Enter`로 출력 끝부분(최대 12줄)을 본다. 터미널과 작업 그래프는 여기서 멈추지 못한다. |
| `/settings` | 구역별 키·요약 값·확인/소유자 배지. 설명과 허용 값은 목록 아래에 고정된다. `/` 키 검색(Enter 유지, Esc 해제), `Space` 토글, `←→` 열거형 값 전환, `Enter` 원문 인라인 편집(Enter 저장/Esc 취소), `r` 다시 읽기. 위험한 값은 여전히 Control이 확인을 요구한다. 비밀 값은 상태만 표시한다. |
| `/status` · `/models` | 상태 화면 · 모델 등급 화면 |
| `/doctor` | 화면이 아니라 `agentos doctor`와 같은 점검 결과를 대화 옆에 보여 준다. |
| `agentos logs` (TUI 밖) | 로그 뷰어. 시각은 흐리게, 레벨은 색과 글자로. `←→` 서비스, `/` 전체 → 경고 이상 → 오류, `f` 따라가기, `↑↓`/`PgUp`/`PgDn`/휠 스크롤, `End` 최신, `e` 오류 요약, `q`/`Esc` 끝내기. 대화의 `/logs`는 이 명령을 안내만 한다. |

### 마우스와 글자 선택

휠은 한 칸에 3줄씩 대화를 스크롤하고 대화상자와 목록에서도 같다(목록은 3칸). 위로 올려 두면 새 출력이 와도 화면이 움직이지 않고 맨 아래 줄에 남은 줄 수가 나온다. `End`(빈 입력)·`Esc`(작업이 없을 때)·끝까지 내리기로 다시 따라간다.

이를 위해 터미널의 마우스 보고(SGR, `?1000h ?1006h`)를 켜므로 그냥 끌면 글자가 선택되지 않는다. **macOS 터미널(Terminal.app·iTerm2)은 Option, 그 밖의 터미널은 대개 Shift를 누르고 끌면** 선택된다. `/mouse`(또는 `/mouse off`)로 이 세션 동안 보고를 끄고 켤 수 있다. 휠이 아닌 마우스 이벤트는 버린다. 종료·오류·SIGINT/SIGTERM/SIGHUP 어느 경우에도 보고를 끈다(`tui-terminal.ts`; SIGKILL은 막을 수 없으니 그때는 `reset`).

**색과 접근성.** 정상은 초록, 주의 노랑, 문제 빨강, 참고 파랑, 보조 정보 회색이다. `COLORTERM=truecolor`/`24bit`, `TERM=*256color` 순서로 감지하고 그 외에는 기본 전경색을 사용한다. 배경색은 칠하지 않으며 `COLORFGBG`의 밝은 배경에서는 더 어두운 전경색을 쓴다. `NO_COLOR`가 있으면 색 없이, `AGENTOS_TUI_ASCII=1`이면 UI 기호를 `>`, `*`, `-`, `|` 등으로 그린다. 한국어와 대화·코드 본문은 그대로다.

### 2.1 대화·마법사 예시 (0.1.43 당시 neo 캡처, 100×30)

```
✻ AgentOS · TUI 시험 · 46256536

⎿ 이 대화의 모델을 gpt-fixture · OpenAI(으)로 바꿨습니다. 다음 메시지부터 적용됩니다. …

› 이 폴더를 살펴보고 한 줄로 답해 줘
● 폴더 보기 . · 0.0s → (empty)
● 안녕하세요! TUI 실제 시험 답입니다.
  • 작업 폴더를 한 번 살펴봤습니다
  ╭─ sh ───────────────────────────────────
  │ agentos tui
  ╰────────────────────────────────────────
────────────────────────────────────────────────────────────────────────────────────────────────────
› 메시지를 입력하세요 · / 명령 · @ 파일
────────────────────────────────────────────────────────────────────────────────────────────────────
 🧠 GPT-6.2 Astra (⚠ gpt-fixture 대신) · effort medium · 모드 수동 · 턴 3 ·… · native-workspace · ●
권한 모드: 수동 — 편집과 대부분의 명령 전에 확인
```

설정 마법사:

```
✻ AgentOS 설정 마법사
✓1 Control ─ ✓2 AI 프로바이더 ─  3 기본 모델  ─  4 작업 폴더·권한 ─  5 메신저 ─  6 끝

기본 모델
  가짜 모델 (시험)의 모델 19개 · 에이전트가 기본으로 쓸 모델을 고르세요.

▶ 1. gpt-fixture
  2. gpt-daybreak-blue-latest
  …
↑↓ 고르기 · Enter 선택 · 숫자 바로 고르기 · Esc 이 단계 건너뛰기 · Ctrl+C 마법사 나가기
```

전체 캡처(마법사 6단계, `/mo` 완성 목록, Ctrl+O 펼침, Shift+Tab, Ctrl+C)는 `notes/tui-pty/capture.txt`.

### 2.2 키

| 키 | 동작 |
|---|---|
| Enter | 보내기 (완성 목록이 열려 있으면 고르기; 인자가 필요 없는 명령은 바로 실행) |
| Shift+Enter · Ctrl+J · Alt+Enter(작업 없을 때) · 줄 끝 `\`+Enter | 줄바꿈 |
| ↑ / ↓ | 완성 목록 이동 → 카드 선택지 → 여러 줄 안 이동 → 이전 입력 히스토리 |
| Tab | 완성 목록에서 고르기 |
| ← ← (빈 입력, 0.5초 안) | 작업·에이전트 목록. 입력이 있으면 커서만 움직인다 |
| Esc | 완성 목록 닫기 → 카드에 적던 답 지우기 → 실행 중단 → (두 번) 입력 지우기 → 스크롤 맨 아래로 |
| F5 | 이 대화의 멈춘·실패한·취소한 작업 이어서 진행 (이어 갈 것이 없으면 알림) |
| Shift+Tab | 추론 강도: 자동 → 이 대화의 모델이 지원하는 강도 순서. 설정은 `/effort`와 같은 하나라 **모든 대화 공통**이고 다음 작업부터 적용 |
| Ctrl+P | 모델 등급 light → standard → heavy → frontier. **이 대화만**, 다음 턴부터. 쓸 수 없는 등급은 건너뛴다 |
| 마우스 휠 | 3줄 스크롤 (`/mouse`로 끄기) |
| Ctrl+Y | 권한 모드: 자동 → 수동 → 편집 수락 → 계획 (`/mode`로도; 전체 권한은 `/mode full`, 허용된 도구만은 `/mode allowed`). macOS에서 Ctrl+Y는 DSUSP 문자지만 원시 모드에서는 그대로 전달된다 |
| Ctrl+O / Ctrl+T | 도구 호출 펼치기·접기 / 생각 보기 |
| Ctrl+R | 대화 목록 |
| PgUp / PgDn, Ctrl+↑↓ | 기록 스크롤 |
| Alt+Enter (작업 중) | 기본과 다른 방식으로 보내기 (지금 끼어들기 ↔ 끝난 뒤) |
| y / n / 1-9 / Space | 확인 카드 허용·거절 / 선택지 바로 고르기 / 여러 개 표시 |
| ? (빈 입력) | 단축키·명령 도움말 |
| Ctrl+C | 입력 지우기, 빈 입력에서 두 번 = 끝내기 (진행 중인 작업은 Control에서 계속) · Ctrl+D (빈 입력) 끝내기 · Ctrl+L 다시 그리기 |

### 2.3 슬래시 명령

TUI 자체: `/new [제목]` `/resume [세션 id|메모]` `/sessions` `/stop` `/status` `/models` `/tasks` `/workers` `/setup` `/doctor` `/settings` `/logs`(안내만) `/mouse`
`/thinking` `/expand` `/web` `/quota`(먼저 쓰기·5시간 창 미리 열기, [quota-control.md](quota-control.md)) `/git`(Git 소스 로그인·등록·시험·삭제, [git-sources.md](git-sources.md)) `/remote`(다른 AgentOS 서버 보기·복제·열기, [remote.md](remote.md)) `/help` `/exit`, `/update [rollback [버전]]`(설정 › 업데이트와 같은 선택: 새 릴리스와 변경 내용, 보관된
릴리스로 되돌리기 → 확인 → `agentos update apply|rollback --version X --yes --when-idle`, 한 번에 하나, 결과는 `agentos update status`; 진행 중인 업데이트가 있으면 그 단계를 알려 주고, 시작한 업데이트는 단계마다 한 줄과 결과를 표시). 나머지는 Control의 채팅 명령(`nativeCommands`) 그대로: `/model` `/effort` `/mode`
`/compact` `/btw` `/goal` `/review` `/usage` `/fork` `/rewind` `/queue` … — 설정·조회 명령은 곁가지 답(⎿)으로, 나머지는 대화로 간다.

`/neon <목표>`는 Neon 오케스트레이터(Antigravity CLI)에게 계획 하나를 받아 곁가지 답으로 보여 준다. 아무것도 실행하지 않으며 `/neon run`으로 실행, `/neon edit <번호> <할 일>`로 고치기,
`/neon discard`로 버린다. 24초 안에 끝나지 않으면 만드는 중이라고 답하고 계속 만든다: `/neon status`로 확인, `/neon cancel`로 취소. `/neon on|off|status`는 이 대화의 모델이 큰 작업에서 Neon에게 계획을 물어도
되는지 정한다(기본 꺼짐). 보내는 내용은 `/neon status`에 나온다. 자세한 규칙은 [orchestrators.md](orchestrators.md).

## 3. 설정 마법사

Control이 응답하지 않거나, 연결된 모델이 없거나 기본 모델이 없으면 `agentos`가 마법사를 먼저 연다(`/setup`으로 언제든).

1. **Control** — 응답 여부. 꺼져 있으면 "Control 시작" = `agentos up`(`scripts/services.ts up`). `up`은 대화에 필요 없는
   서비스(Docker 없는 gateway 등)까지 기다리므로, 마법사는 **Control이 응답하는 즉시** 다음 단계로 간다(`up`은 뒤에서 계속;
   TUI를 끝내면 기다리지 않고 종료). Control보다 먼저 실패하면 그 오류를 그대로 보여 준다(예: Node 버전, host-bridge 없음).
2. **AI 프로바이더** — 기존 연결 고르기, **API 키 입력**(화면엔 •만, 어디에도 기록 안 함; `agentos model add`와 같은 저장
   방식 `connectKey` → provider worker `importCredential`), 구독 로그인(OAuth)은 브라우저가 필요하므로 웹 콘솔 주소를 보여 줌.
3. **기본 모델** — 연결의 모델 목록에서 골라 `agent.defaultModel`, 그리고 `agent.enabled=true`(웹 설정과 같은 동작).
4. **작업 폴더·권한** — 작업 폴더(`<홈>/native-workspace`) 안내, `agent.permissionMode` 선택.
5. **메신저(선택)** — Discord 상태. 봇 토큰은 비밀값이라 웹 콘솔 설정 → 메신저에서.
6. **끝** — 웹 콘솔 주소(`http://127.0.0.1:<controlPort>/`), "대화 시작".

설정 변경은 모두 소유자 CLI 설정 경로(`PUT /api/cli/settings/:key`, 감사 기록 남음)를 쓴다.

## 4. 데이터: 기존 API만, 웹과 같은 세션

- 로컬 소유자 인증: 기존 CLI와 같다(`client.ts` `ControlClient.forHome` — Control이 시작할 때 쓰는 CLI 토큰, 루프백만).
- 대화: `/api/cli/sessions`(목록·만들기), `/api/cli/sessions/:id`(스냅샷), `/api/cli/sessions/:id/events`(SSE, 끊기면 마지막
  seq부터 재연결), `/messages`, `/api/cli/runs/:id/cancel`, `/api/cli/side`(곁가지 명령), `/resume`, `/queue`. 웹 콘솔과 **같은
  세션**이라 TUI에서 한 대화가 웹 채팅 목록에 그대로 보이고 반대도 같다.
- 작업·에이전트 목록: `GET /api/cli/tasks?session=<id>`(`apps/control/src/cli-task-routes.ts`). 하위 세션의 최신 실행과 `run.job`
  이벤트에서 만들며 최근 24시간, 최대 200개. 지시문·답은 읽지 않고 제목은 비밀값을 가린다. 실행 중인 작업에는 기다리는 이유와 비밀값을 가린
  출력 끝부분이 붙는다(`session-activity.ts`). 에이전트는 못 쓴다(deny). 멈추기는 `/api/cli/runs/:id/cancel`(에이전트)과
  `/api/cli/sessions/:id/background/stop`(작업). 에이전트가 만든 작업 중인 터미널도 작업(`terminal:<주소>`)으로 나온다. 여기서 멈출 수는
  없고 `hc attach tN`으로 붙는다.
- 추론 강도: 곁가지 `/model`이 주는 지원 강도에서 다음 것을 골라 `/effort <강도>`. 모델 등급: `GET /api/cli/model-tiers`를 읽고
  `/model <연결 id>/<모델 id>`로 바꾼 뒤 세션을 다시 읽어 확인한다(404면 이전 버전 안내).
- 질문 답하기: `POST /api/cli/questions/answer`(`apps/control/src/cli-question-routes.ts`) — 웹 카드와 **같은 질문 대기열**
  (`native-question-queue.ts`)에 같은 본문으로 답한다. 새 이벤트 타입 없음(대기열이 원래 내는 `run.question` answered를 모든
  화면이 읽음). 에이전트는 못 씀(`agent-route-policy.ts`: deny). 이 경로가 없는 옛 Control이면 질문은 채팅 답으로 대신한다.

## 5. 렌더러 결정

- **Ink 같은 새 큰 의존성은 넣지 않았다.** `@earendil-works/pi-tui`(omp의 차등 렌더 TUI 라이브러리)는 `node_modules/.pnpm`에
  `pi-coding-agent`의 **간접 의존성**으로만 있다(1.0/1.4/1.10). 직접 쓰려면 package.json·lockfile을 바꿔야 하고(이 작업에서
  설치 금지), 버전이 pi-coding-agent에 묶여 있으며, 이미 테스트된 CLI 셸(`tui-app.ts`)을 그 컴포넌트 모델로 바꿔야 한다.
- 대신 기존 작은 렌더러를 omp와 같은 방식으로 쓴다: 대체 화면 버퍼, 원시 키 입력 + bracketed paste, **프레임 줄 단위 차등
  갱신**(`frameDiff`: 바뀐 줄만 `CSI row;1H … CSI K`), **동기화 출력**(`CSI ?2026h/l`, 깜빡임 없음), 리사이즈 시 전체 다시 그리기,
  어떤 종료(오류·SIGTERM·SIGHUP 포함)에도 터미널 복원. 너비는 `text.ts`(한글·이모지 2칸, ANSI 무시)로 계산.
- 차이: omp는 끝난 기록을 터미널 스크롤백으로 내려보내지만 AgentOS TUI는 대체 화면 안에서 휠·PgUp/PgDn으로 스크롤한다(웹 콘솔이
  기록의 본거지라 단순함을 택함).

## 6. 시험

- 조작 키·휠·터미널 모드 복원·작업 목록: `tests/integration/agentos-tui-controls.test.ts`, 서버 경로: `tests/integration/cli-task-routes.test.ts`.
- 단위·통합(`tests/integration/agentos-tui.test.ts`, 9개): 너비·줄바꿈·한글·코드 블록·차등 갱신, 키 파싱(Shift/Alt+Enter·Shift+Tab)·
  여러 줄 편집·슬래시/`@` 완성·모드 순환, 가짜 Control(SSE 이벤트 재생)로 대화 한 턴(메시지·도구 줄 접힘/펼침·확인 카드 y·질문
  카드 선택·마크다운·컨텍스트 %·Esc 중단·Ctrl+Y·↑ 히스토리·Ctrl+C 두 번), 설정 마법사 전체 흐름과 자동 열림.
- 디자인 회귀: `tests/integration/agentos-tui-design.test.ts` — 한글/결합 문자/ZWJ/국기, 팔레트, 60·200열, 구역 접기와 필터, 검색·인라인 편집·ASCII. 100×30 및 60×20의 화면별 변경 전후 PTY 캡처: 저장소 밖 작업 노트 `notes/tui-pty/design-d7bdce35/`.
- 0.1.43 실제 시험(neo, `notes/tui-pty/`): 일회용 홈 + 별도 포트(4391) + 가짜 OpenAI Responses 서버, `agentos tui`를 python pty(100×30)
  로 실행. 마법사의 "Control 시작"이 실제 `agentos up`으로 Control을 띄우고(14초), 기존 연결·기본 모델·권한·메신저·끝을 거쳐
  대화 → `/mo` 완성 → `/model gpt-fixture` 곁가지 답 → 한 턴(도구 호출 접힌 한 줄 → 답) → Ctrl+O → Shift+Tab → Ctrl+C 두 번 종료,
  대체 화면·커서 복원 확인.

## 7. 남은 것

- 확인 카드의 "항상 허용"(범위 선택)은 웹 카드에서. TUI는 한 번 허용·거절·중단.
- 이미지 붙여넣기, 외부 편집기(Ctrl+G), vim 모드, 테마 선택, 스크롤백으로 내보내기는 없음.
- 실제 시험의 모델은 픽스처 연결이라 서버가 다른 카탈로그 모델로 대체했다(상태 줄에 "⚠ gpt-fixture 대신"으로 표시됨). 실제
  프로바이더 키로 한 턴은 시험하지 않았다.

## 입력창 주변 (상태 막대·정보 줄)

`scripts/agentos-cli/tui-composer.ts`가 입력창 위아래 두 줄을 그린다.

```
 ◈ Claude Max 20x · 5h 63% (3h 27m) · 7d 92% (1d 12h) · ▦ ██░░░░ 37.9%/1M · ◷ 1m 12s · 턴 4 · 토큰 38.4k
─────────────────────────────────────────────
❯ 입력
─────────────────────────────────────────────
 ⠶ 2d 20h · ◑ Opus 5.5 medium · ⎇ dev *2 ?1 ↑1 · 📁 ~/code/afterglow · 모드 자동 · ● 연결됨
```

- 값은 이벤트 스트림과 Control의 `GET /api/cli/composer-status`에서 온다. 이 경로는 로컬 CLI 토큰으로만 읽히고 에이전트는 쓸 수 없다. 경로가 없는 이전 Control(404)에서는 스트림에서 아는 값(모델·effort·컨텍스트·턴·토큰·작업 폴더·권한 모드·연결)만 보이고 프로바이더·quota·git·세션 나이는 빠진다.
- 대체 모델(`⚠ X 대신`), 다음 턴 모델, 샌드박스 연결 상태는 정보 줄에 표시한다.
- 갱신: 입력 중이 아닐 때 5초마다, 턴이 끝나거나 대화·모드가 바뀔 때 즉시.
- 좁은 터미널은 정해진 순서로 항목을 줄이거나 뺀다. 색은 강조뿐이라 `NO_COLOR`에서도 같은 글이고, `AGENTOS_TUI_ASCII=1`은 기호를 ASCII로 바꾼다.


### 대시보드 사용량

`agentos tui status`에서 `u`를 누르면 [대시보드 사용량](agent-dashboard.md)으로 전환됩니다. `←`/`→`로 24시간·7일·30일, `Tab`으로 모델·프로바이더·도구를 선택합니다. 터미널 명령은 `agentos usage [24h|7d|30d] [--json]`입니다.

## 원격 TUI (읽기 전용)

`agentos tui --remote https://control.example.invalid`로 멤버에게 공유된 프로젝트와 대화만 읽습니다. 로컬 TUI의 대화 입력, 도구 실행, 설정 화면은 열리지 않습니다. 기기 토큰 발급·폐기와 TLS 조건은 [협업 문서](collaboration.md#원격-tui-연결과-철회)를 참고하세요.
