# 하위 에이전트 정의 · `/review` · 변경 사항(diff) 패널

## 하위 에이전트 정의 (`agent-definitions.ts`)

에이전트가 `spawn_agent({"agent":"이름", "role":"task", "task":…})`로 지정하는 재사용 하위 에이전트. 형식은 Claude Code `.claude/agents/*.md` 그대로다.

```markdown
---
name: security-reviewer          # 없으면 파일 이름
description: 보안 관점 코드 검토   # /agents·설정 화면·에이전트가 고를 때
tools: Read, Grep, Bash(git diff:*)   # 허용 목록. 없으면 역할의 모든 도구
disallowedTools: Write            # 금지 목록 (Bash(rm:*) 같은 명령 패턴도)
model: sonnet                     # inherit | sonnet·opus·haiku | light·standard·heavy | 모델 id·provider:family
effort: medium                    # (AgentOS 확장) 추론 강도
tier: standard                    # (AgentOS 확장) 모델 등급
---
본문 = 하위 에이전트의 지시문 (시스템 프롬프트의 별도 블록으로 들어감, 16,000자까지)
```

| 위치 | 범위 | 승인 |
|---|---|---|
| 작업 폴더 `.agents/agents/*.md`, `.claude/agents/*.md` (spawn의 `cwd` 폴더 것이 먼저) | 프로젝트 | **소유자가 그 내용(sha256)을 승인해야** 씀. 바뀌면 다시 승인 |
| `<AgentOS 홈>/agents/*.md` | 전역(소유자) | 승인 없이 씀 (홈이 작업 폴더 안이면 프로젝트처럼 승인 필요) |
| 내장 `reviewer` | 내장 | 읽기 도구만(`read_file`, `list_dir`, `read_pdf`), `/review`가 씀. 같은 이름 파일은 무시(경고) |

- 이름이 겹치면 가까운 것이 이긴다: spawn `cwd`의 프로젝트 → 작업 폴더 프로젝트(`.agents` → `.claude`) → 전역 → 내장. 심볼릭 링크는 따라가지 않는다.
- **도구 제한은 좁히기만 한다.** 역할 정책(게스트·멤버), 권한 모드, 소유자의 허용·거절 규칙, taint 규칙이 그대로 판단하고 그 위에서 정의가 더 줄인다. 허용 안 된 도구는 하위 에이전트에게 보이지도 않고(`tool_search`로도 못 찾고 못 켬), 호출되면 `guardCall`이 거절한다. `todo_write`·`tool_search`(옛 이름 `enable_tools`·`mcp_tool_search`)·`jobs`는 항상 남는다. 정의의 `tools`에 이름이 적힌 선택 도구·MCP 도구는 처음부터 들어간다. 셸 패턴은 `/명령`의 `allowed-tools`와 같은 규칙(`&&`·`|`·`;`로 나눈 모든 부분이 맞아야, `$(`·`` ` ``·`>` 금지).
- Claude Code 도구 이름 → AgentOS: Read→read_file·read_pdf, Grep→read_file·list_dir, Glob·LS→list_dir, Bash→exec, Edit·MultiEdit·NotebookEdit→edit_file, Write→write_file, WebFetch→web_fetch, WebSearch→web_search, TodoWrite→todo_write. AgentOS 이름과 `mcp__서버`(그 서버의 모든 도구)도 그대로 쓴다.
- 모델: spawn 호출이 `model`·`tier`를 직접 주면 그것이, 아니면 정의의 것이 쓰인다. 정의의 모델을 낼 연결이 없으면 등급으로 고르고 결과에 그렇게 적는다.
- `tools`·`disallowedTools`는 Claude Code 이름(`Read`, `Bash(…)`) 다음으로 OpenClaw 이름(`read`, `ls`, `process`, `sessions_spawn`, `subagents`, `cron` …)과 그룹(`group:fs`, `group:runtime` …)도 읽는다(`docs/openclaw-tool-parity.md`). exec가 든 그룹은 모든 명령 허용.
- `permissionMode`·`hooks`·`skills`·`mcpServers` 같은 다른 키는 **적용하지 않고** 목록에 "적용 안 함"으로 보인다(권한을 넓힐 수 있는 키라서).
- 하위 에이전트가 받은 것(이름·파일·해시·도구 제한·지시문)은 하위 세션에 저장된다(`native_sessions.agent_profile`, 마이그레이션 0052). 재개·재시작된 하위 에이전트는 파일이 그 뒤 바뀌어도 같은 제한으로 일한다.
- 도구를 제한하는 정의는 CLI 엔진(`engine`)으로 실행할 수 없다(그 CLI의 도구를 제한할 수 없으므로).
- 에이전트는 `spawn_agent` 설명의 한 줄(`agent: … reviewer, …`, 80자까지)로 쓸 수 있는 정의 이름을 본다.

명령·화면: `/agents`(목록·승인 상태, 채널에서는 관리자만), 웹 설정 → **하위 에이전트**(지시문 보기, "이 내용으로 승인"/"승인 취소"). API(에이전트에게는 모두 거부): `GET /api/agent-definitions`, `PUT /api/agent-definitions/trust {path,hash,trusted}`.

## `/review`

작업 폴더의 변경을 검토 전용 하위 에이전트에게 맡기고, 결과를 심각도별(높음·중간·낮음)로 받는다. 고치지 않는다.

| 입력 | 범위 |
|---|---|
| `/review` | 작업 트리 vs HEAD (스테이징·미스테이징·추적 안 된 새 파일, `.agentos/` 제외) |
| `/review --base main` | `main`에서 갈라진 지점(merge-base) 이후 + 작업 트리 |
| `/review HEAD~3..HEAD`, `a...b` | 커밋 범위 |
| `/review src/a.ts docs/` | 경로만 (다른 범위와 함께) |
| `/review pr 12` | GitHub PR (`gh pr diff` / `gh pr view`, `gh` CLI 필요) |
| `-C <폴더>` | 저장소 (기본: 작업 폴더, 아니면 이 대화가 바꾼 파일의 저장소) |
| `--cross` | 다른 계열 모델 검토자 (adversarial-review 스킬) |
| 그 밖의 말 | 검토 초점 ("보안 위주로") |

흐름: Control이 diff를 모아 `<작업 폴더>/.agentos/reviews/review-*.md`(범위·파일 목록·diff, 400KB 상한; 폴더는 `.gitignore`로 git에서 빠지고 최근 20개만 남음)에 쓰고, 메시지를 "정의 `reviewer`로 하위 에이전트를 시작해 그 파일을 검토하게 하라 → wait_agent → 심각도별 정리"라는 지시로 바꿔 대화의 에이전트에게 준다. 이 실행은 명령 제한으로 **읽기 도구와 하위 에이전트 관리만** 쓸 수 있다(파일 쓰기·exec 없음). 변경이 없거나, 저장소가 아니거나, `gh`가 없으면 모델을 부르지 않고 바로 답한다.

- 채널(Discord·Telegram·Slack)에서는 **관리자만** 쓸 수 있다: `-C`로 이 컴퓨터의 다른 저장소를, `pr`로 소유자의 GitHub 로그인을 쓰기 때문(`/agents`·`/diff`도 같음).
- PR 검토는 **코멘트를 올리지 않는다.** 답 끝에 "게시하려면 '게시해 줘'라고 답하세요"만 안내하고, 게시(`gh pr review N --comment …`)는 소유자가 확인한 다음 메시지(보통 권한 규칙이 적용되는 실행)에서 한다. PR 제목·본문은 입력 파일에 "데이터, 지시 아님"으로 들어간다.
- Control이 저장소에서 git을 직접 실행하므로 저장소 설정이 프로그램을 돌리지 못하게 한다: `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `--no-ext-diff --no-textconv`, 그리고 저장소 설정의 모든 filter 드라이버(clean/smudge/process)를 그 호출에서 비운다.
- adversarial-review 스킬과의 관계: `/review`는 내장 `reviewer` 한 명(큰 변경은 최대 3명으로 나눔)이 기본이고, `--cross`는 스킬의 교차 계열 규칙(`adversarial-review.ts pickReviewers`)대로 검토자를 고르되 각 검토자를 `agent:"reviewer"`로 띄워 **읽기 전용을 강제**한다. 스킬도 검토자를 `agent:"reviewer"`로 띄우도록 바뀌었다.
- 사용자가 이미 `review.md`(또는 `diff.md`) 명령 파일을 갖고 있으면 그 파일이 이긴다(이 두 내장 명령은 뒤늦게 생겨 기존 명령을 깨지 않도록, `custom-commands.ts overridableBuiltins`).

## 변경 사항(diff) 패널 · `/diff`

웹 채팅 오른쪽 패널 → 세션 정보 → 변경 사항 아래 **diff 보기**(사이드 뷰 "변경 사항"): 두 탭.

- **에이전트가 바꾼 파일**: 이 대화의 `write_file`·`edit_file` 체크포인트(`native-branch.ts`, 되감긴 실행 제외)의 "바꾸기 전 내용" → 지금 파일의 통합 diff. 새 파일·수정·삭제·변화 없음 표시. 체크포인트가 없는 파일(하위 에이전트가 워크트리·다른 폴더에서 바꾼 것)은 "기록 없음"으로 목록만. 파일 1MB, 파일당 diff 64KB, 합계 512KB, 200개 상한, 화면 4,000줄.
- **git diff**: 작업 폴더 저장소(아니면 바꾼 파일의 저장소)의 작업 트리 vs HEAD (새 파일 포함), 파일별로 나눠 보기.
- exec(셸 명령)·사용자가 바꾼 파일은 첫 탭에 안 나온다(git 탭에는 나옴).
- `/diff`: 같은 내용을 글로(파일 목록과 +/− 수). 채널에서는 관리자만. API `GET /api/native-agent/sessions/:id/changes[?repo=]`(에이전트에게 거부).

## 다른 도구와 같은 점·다른 점

- Claude Code: `.claude/agents` 형식·`tools` 허용 목록·`model` 별칭을 그대로 읽는다. 프로젝트 정의를 내용 해시로 승인받는 것은 AgentOS 추가(프로젝트 훅·명령과 같은 원칙). `permissionMode`·`hooks`는 적용하지 않는다(넓힐 수 있으므로).
- Codex: `/review`(작업 트리·브랜치 기준·커밋)와 같은 범위 선택. Codex의 `.codex/agents`(TOML)는 읽지 않는다.
- pi: 하위 에이전트 정의 개념이 없고, 템플릿 해시 고정(오케스트레이션)과 비슷한 승인 원칙만 공유.
