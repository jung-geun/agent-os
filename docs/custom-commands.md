# 사용자 정의 슬래시 명령 · 프롬프트 템플릿 · `/skill:이름`

자주 쓰는 지시를 Markdown 파일로 두고 `/이름 [인자]`로 부릅니다. Claude Code(`.claude/commands`), Codex(`.codex/prompts`), pi(프롬프트 템플릿)가 읽는 **같은 파일을 그대로** 읽습니다. 구현: `apps/control/src/custom-commands.ts`.

## 찾는 곳

| 범위 | 폴더 | 형식 |
|---|---|---|
| 프로젝트 (작업 폴더) | `.agents/commands/` | AgentOS (Claude 형식과 같음) |
| 프로젝트 | `.claude/commands/` | Claude Code |
| 프로젝트 | `.codex/prompts/` | Codex (`/prompts:이름`으로도 호출) |
| 전역 | `<home>/commands/` (AgentOS 홈) | Claude 형식 |

- 같은 이름이면 위 순서로 먼저 찾은 파일이 이깁니다(프로젝트가 전역보다 우선, 경고에 어느 쪽을 썼는지 나옵니다).
- 하위 폴더는 이름공간입니다: `.claude/commands/frontend/component.md` → `/frontend:component`.
- 파일 이름은 영문·숫자·`_`·`.`·`-`만, 64KB 이하, 폴더 깊이 4단계, 최대 300개. 심볼릭 링크는 따라가지 않습니다.
- **내장 명령과 이름이 겹치면 내장이 이깁니다**(`/model.md`는 무시, 경고가 Library "명령" 목록에 표시). 예외: 나중에 생긴 내장 `/review`·`/diff`는 같은 이름의 내 명령 파일(`review.md`·`diff.md`)이 있으면 그 파일이 이깁니다(기존 명령이 깨지지 않게; docs/subagents.md).
- 파일을 고치면 다음 입력부터 바로 반영됩니다(캐시 없음).

## 파일 형식과 호환표

```markdown
---
description: 스테이지된 변경을 검토합니다
argument-hint: [집중할 부분]
allowed-tools: Read, Bash(git diff:*), Bash(git status)
model: sonnet
---
스테이지된 변경을 검토하세요. 특히 ${1:-정확성과 보안}에 집중하세요.
```

| 기능 | Claude Code | Codex | pi | AgentOS |
|---|---|---|---|---|
| 위치 | `.claude/commands`, `~/.claude/commands` | `~/.codex/prompts`, `.codex/prompts` | `~/.pi/agent/prompts`, `.pi/prompts` | 위 표. (홈의 `~/.claude`·`~/.codex`·`~/.pi`는 **읽지 않음**: 전역은 `<home>/commands`에 복사/링크) |
| frontmatter `description` | O | O | O (없으면 첫 줄) | O (없으면 첫 줄) |
| `argument-hint` | O | O | O | O (자동완성에 표시) |
| `allowed-tools` | O | – | – | O — **도구 제한으로만** 씀(아래) |
| `model` | O | – | – | 읽기만 함, **적용 안 함**(대화의 모델 유지) |
| `$ARGUMENTS`, `$1`…`$9` | O | O | O | O (`$ARGUMENTS[N]`도) |
| `$@`, `${@:N}`, `${@:N:L}`, `${1:-기본값}` | – | – | O | O |
| 이름 있는 `$FILE` (`FILE=값` 인자) | – | O | – | O (값이 주어졌을 때만) |
| `$$` (글자 `$`) | – | O | – | O |
| 인자 큰따옴표/작은따옴표 묶기 | O | O | O | O |
| 본문에 `$…`가 하나도 없고 인자가 있으면 | `ARGUMENTS: …` 덧붙임 | – | – | 덧붙임 |
| `` !`명령` ``, ` ```! ` 블록 | O (먼저 실행해 출력 삽입) | – | – | O, 단 **모델이 exec로 실행**(아래) |
| `@파일` | O | – | – | O, 작업 폴더 안 파일만(아래) |
| 하위 폴더 이름공간 | `/폴더:이름` | – | – | `/폴더:이름` |
| `/skill:이름 [인자]` | – (스킬은 `/이름`) | – | O | O |
| 플러그인·패키지 명령 | O | – | O | 미지원 |

## `!명령` — 실행 권한 규칙을 그대로

Claude Code는 모델 호출 전에 `!`명령을 셸로 실행해 출력을 본문에 넣습니다. AgentOS는 **명령을 직접 실행하지 않습니다.** 본문의 그 자리는 `⟦명령 1 출력⟧`로 바꾸고, 아래에 "이 명령을 exec 도구로 그대로 실행해 출력을 쓰세요" 목록을 붙여 모델에게 넘깁니다. 그래서 실행은 평소 exec 호출과 똑같이 판단됩니다: 권한 모드(수동·편집 허용·계획), 출처 규칙(untrusted taint), 소유자의 항상 허용/거절 규칙, 확인 카드, 샌드박스.

- **프로젝트 폴더의 파일**(`.agents/.claude/.codex`)이 요구한 명령은 외부 저장소에서 받은 파일일 수 있으므로, 모델이 **정확히 그 명령**을 exec로 호출하면 권한 모드가 auto여도 **확인 카드**가 뜨며, 전체 권한에서는 실행하지 않고 사유를 반환합니다("프로젝트 파일(…)의 명령 템플릿이 요구한 명령입니다"). 저장된 "항상 허용" 규칙도 이 카드는 건너뛰지 못합니다. 전역 `<home>/commands`의 파일은 소유자가 둔 것으로 보고 평소 규칙만 적용합니다.
- 인자가 `!` 명령 안에 들어갈 때 셸 특수문자(`; | & $ \` < >` 등)가 있으면 작은따옴표로 감싸 명령 주입을 막습니다.
- 한 명령에 `!`는 10개까지.

## `allowed-tools` — 좁히기만

- 파일에 `allowed-tools`가 있으면 그 명령으로 시작한 실행에서 **읽기 도구(read_file, list_dir, web_*, 메모리 등)는 그대로, 그 밖의 도구는 이름이 있는 것만** 모델에게 보이고 호출도 다시 검사합니다. 없으면 제한 없음(평소 권한).
- 이름 대응: `Bash`→exec, `Write`→write_file, `Edit`/`MultiEdit`→edit_file, `Task`/`Agent`→하위 에이전트 도구, `Read`·`Grep`·`Glob`·`WebFetch`·`WebSearch`→읽기 도구(항상 가능), `mcp__서버`/`mcp__서버__도구`→MCP 도구, 그 밖에는 AgentOS 도구 이름 그대로.
- `Bash(git diff:*)`: 명령 앞부분이 일치하는 것만, `Bash(git status)`: 정확히 일치. `&&`·`;`·`|`로 이은 명령은 조각마다 일치해야 하고 `$(…)`·`` ` ``·`>`는 거절합니다.
- 권한을 **넓히지 않습니다**: 여기에 적었다고 확인 카드·권한 모드·규칙이 사라지지 않습니다. 적용 범위는 그 명령으로 시작한 실행 하나(대기열에서 다른 실행에 합쳐진 경우와 AgentOS 재시작 뒤 이어하기에서는 적용되지 않음).

## `@파일`

본문의 `@경로`(앞이 공백이나 줄 처음)는 파일 내용을 "첨부 파일" 블록으로 붙입니다. **작업 폴더 밖**(심볼릭 링크로 나가는 것 포함), 비밀·자격 증명 파일(`.env`, `.ssh` …), 바이너리, 디렉터리는 넣지 않고 경고를 붙입니다. 파일당 20KB, 총 60KB, 8개까지. 인자에 적은 `@경로`는 읽지 않습니다(인자로 파일을 끌어들일 수 없음).

## `/skill:이름 [요청]`

승인된 스킬(스킬 워크숍)과 내장 스킬을 명시적으로 부릅니다. 에이전트에게 "`skill_read({"name":"이름"})`로 지시를 읽고 이 요청에 따르라"는 메시지가 갑니다(pi와 같은 방식, 인자는 사용자 요청으로 덧붙음). 없는 스킬이면 목록과 함께 거절합니다.

## 쓰는 곳

- **웹**: 입력창에서 `/`를 누르면 내장 명령 아래에 "내 명령"·"스킬"이 설명과 인자 힌트와 함께 나옵니다(`GET /api/native-agent/commands`, 소유자 전용).
- **Library 앱 → 명령 탭**: 같은 목록을 읽기 전용으로, 파일 위치·범위·형식과 경고(이름 충돌 등)와 함께 보여 줍니다.
- **Discord**: 슬래시 명령 등록은 전역 100개 상한, 이름은 소문자·숫자·`-`·`_` 1~32자라 `/폴더:이름`·`/skill:이름`을 그대로 등록할 수 없고 명령이 자주 바뀝니다. 그래서 **`/run 이름 [인자]` 하나**만 등록합니다(예: `/run review src/a.ts`, `/run skill:pdf-tools 표만 뽑아줘`). 채널에 `/review src/a.ts`처럼 글로 써도 같습니다.
- **Telegram · Slack · CLI(`agentos chat`, TUI)**: `/이름 인자`를 그냥 입력하면 됩니다(내장 명령이 아니면 에이전트로 가고 거기서 확장).
- 확장된 내용이 그 실행의 프롬프트로 기록되고 모델이 읽습니다. 게스트의 메시지와 "말하는 도중" 보류 실행은 확장하지 않습니다.

## 예시

**1. `.claude/commands/review.md` — 변경 검토 (읽기 + git 일부만)**

```markdown
---
description: 스테이지된 변경 검토
argument-hint: [집중할 부분]
allowed-tools: Read, Bash(git diff:*), Bash(git status)
---
`git diff --staged`로 스테이지된 변경을 보고, 특히 ${1:-정확성과 보안}에 집중해 검토하세요.
현재 상태: !`git status --short`
파일을 수정하지 마세요.
```
`/review 동시성` → `git diff…`·`git status`만 실행 가능, 파일 쓰기 도구는 보이지 않음. `!` 명령은 프로젝트 파일 출신이라 확인 카드가 뜸.

**2. `<home>/commands/frontend/component.md` — 이름공간 + 인자**

```markdown
---
description: React 컴포넌트 만들기
argument-hint: <이름> [props…]
---
`src/components/$1.tsx`에 React 컴포넌트 `$1`을 만드세요. props: ${@:2}.
스타일은 @src/styles/README.md 의 규칙을 따르세요.
```
`/frontend:component Button label onClick` → `$1`=Button, `${@:2}`=`label onClick`, README는 작업 폴더 안이면 본문에 첨부됨.

**3. `.codex/prompts/release-notes.md` — Codex 프롬프트 그대로**

```markdown
---
description: 변경 내역으로 릴리스 노트 작성
argument-hint: FROM=<태그> TO=<태그>
---
$FROM 부터 $TO 까지의 커밋을 요약해 릴리스 노트를 한국어로 작성하세요.
```
`/release-notes FROM=v1.2 TO=v1.3` (또는 `/prompts:release-notes …`).

## 알려진 한계

- `model:`은 읽기만 하고 모델을 바꾸지 않습니다. 플러그인/패키지가 싣는 명령, 홈의 `~/.claude/commands` 등은 읽지 않습니다.
- `allowed-tools`는 실행 중 메모리에만 있어 AgentOS 재시작 뒤 이어하기·실행 합쳐짐에서는 적용되지 않습니다(그때는 평소 권한).
- 실행 도중 `/이름`을 보내 현재 실행에 끼워 넣는(steer) 경우도 확장은 되지만 그 실행의 도구 제한은 바뀌지 않습니다.
