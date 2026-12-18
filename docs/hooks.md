# 수명주기 훅 (lifecycle hooks)

에이전트가 도구를 부르기 전후, 메시지를 받을 때, 일을 끝내려 할 때 등에 **소유자가 정한 셸 명령**을 실행합니다.
Claude Code `settings.json`의 `hooks` 형식을 그대로 읽으므로, Claude Code(또는 Codex `hooks.json`)용으로 만든 훅 스크립트를 대부분 그대로 쓸 수 있습니다.

- 구현: `apps/control/src/lifecycle-hooks.ts` (엔진), `native-agent.ts`(연결): `runAgent`의 `beforeToolCall`(PreToolUse → `guardCall`), `afterToolCall`(PostToolUse), `finishTurn`(Stop·SubagentStop, PostToolUse 중지), 첫 `agent.prompt` 직전(SessionStart·UserPromptSubmit), `compact`·`compactCommand`(PreCompact), `confirmTaint`·`showAsk`(Notification), `/clear`(SessionEnd), `/hooks`
- 화면: 웹 설정 → **훅** (`/agent-settings/hooks`: 목록, 전역 훅 추가·삭제, 프로젝트 파일 승인·취소, 하나/전체 끄기, 최근 실행), 채팅 `/hooks` (관리자만, 읽기 전용)
- HTTP: `GET /api/agent-hooks`, `PUT /api/agent-hooks/trust`, `PUT /api/agent-hooks/state`, `PUT /api/agent-hooks/hooks/:id`(끄기·켜기), `POST /api/agent-hooks/hooks`(전역 훅 추가), `DELETE /api/agent-hooks/hooks/:id`(전역 훅 삭제) — 소유자 세션 전용(에이전트 키·위임 주체 거부, `agent-route-policy.ts` `deny`)
- 인바운드 웹훅(`/api/hooks/in/...`, `docs/hooks-webhooks.md`)과는 다른 기능입니다.

## 1. 설정 파일

| 출처 | 위치 | 실행 조건 |
|---|---|---|
| 전역 | `<AgentOS 홈>/hooks.json` | AgentOS를 실행하는 사용자 소유의 일반 파일(심볼릭 링크 불가), 권한 `600`(그룹·기타 권한 없음). 승인 없이 적용. 웹 설정에서 추가·삭제하면 이 파일을 `600`으로 고쳐 씁니다(다른 키는 그대로) |
| 프로젝트 | 작업 폴더의 `.claude/settings.json`, `.agents/settings.json`, `.agents/hooks.json` | **소유자가 이 파일 내용을 승인한 뒤에만** 실행. 내용(sha256)이 바뀌면 다시 "승인 대기". 소유자·관리자만의 실행에서만 적용 |

"작업 폴더"는 실행의 작업 폴더입니다: 보통 에이전트 작업 공간(`native-workspace`), 격리 worktree에서 일하는 하위 에이전트는 그 worktree. 설정 화면은 작업 공간과 실행이 쓴 적 있는 폴더(이번 AgentOS 실행 동안)의 프로젝트 파일을 보여 줍니다.

형식은 Claude Code와 같습니다(최상위의 다른 키는 무시합니다).

```json
{
  "hooks": {
    "PreToolUse": [
      {"matcher": "Bash|exec", "hooks": [{"type": "command", "command": "~/.agentos-hooks/guard.sh", "timeout": 10}]}
    ],
    "PostToolUse": [
      {"matcher": "Write|Edit", "hooks": [{"type": "command", "command": "~/.agentos-hooks/format.sh"}]}
    ],
    "Stop": [
      {"hooks": [{"type": "command", "command": "~/.agentos-hooks/tests-pass.sh", "timeout": 300}]}
    ]
  }
}
```

- `matcher`: 도구 이름 정규식(전체 일치). 비우거나 `*`면 모두. AgentOS 도구 이름(`exec`, `write_file`…)과 Claude Code 이름(`Bash`, `Write`…) 둘 다에 맞춰 봅니다 — 아래 별칭표.
- `timeout`: 초 단위, 기본 60초, 최대 600초. 넘으면 프로세스 그룹 전체를 끝냅니다(경고로 기록, 막지 않음).
- `type`은 `command`만 지원합니다. `http`·`prompt`·`agent`·`mcp_tool`은 "지원하지 않아 건너뜀"으로 표시합니다.
- 같은 이벤트에 맞는 훅은 **동시에** 실행하고, 완전히 같은 명령은 한 번만 실행합니다(Claude Code와 같음).

### 도구 이름 별칭

| AgentOS | matcher에 쓸 수 있는 Claude Code 이름 |
|---|---|
| `exec` | `Bash` |
| `write_file` | `Write` |
| `edit_file` | `Edit`, `MultiEdit` |
| `read_file` | `Read` |
| `list_dir` | `LS`, `Glob` |
| `web_fetch` / `web_search` | `WebFetch` / `WebSearch` |
| `todo_write` | `TodoWrite` |
| `spawn_agent` | `Task`, `Agent` |
| `ask_user` | `AskUserQuestion` |
| MCP 도구 | `mcp__<서버>__<도구>` (AgentOS 이름 그대로) |

입력의 `tool_name`은 항상 AgentOS 이름입니다(Codex의 별칭 방식과 같음). 파일 도구의 `tool_input`에는 Claude Code 스크립트가 읽는 `file_path`(절대 경로)를 덧붙입니다.

## 2. 이벤트와 입력

모든 이벤트의 공통 입력(JSON, stdin):

```json
{
  "session_id": "<대화 id>",
  "transcript_path": "<AgentOS 홈>/native-agent/sessions/<대화 id>.json",
  "cwd": "<작업 폴더>",
  "permission_mode": "default | auto | acceptEdits | plan | bypassPermissions",
  "agentos_permission_mode": "manual | auto | edits | plan | full",
  "hook_event_name": "PreToolUse"
}
```

`transcript_path`는 AgentOS의 대화 기록 파일(JSON, 메시지 배열)입니다. Claude Code의 JSONL과 형식이 다릅니다.

| 이벤트 | 언제 | 추가 입력 | matcher 대상 | 할 수 있는 일 |
|---|---|---|---|---|
| `PreToolUse` | 도구 호출 직전(인수 검증 뒤, 역할 정책·권한 모드 판정 **전**) | `tool_name`, `tool_input`, `tool_use_id` | 도구 이름 | 거부(종료 2·`deny`·`decision:"block"`·`continue:false`), 확인 카드(`ask`), 입력 수정(`updatedInput`: 도구 스키마로 다시 검사, 틀리면 실행 안 함), 맥락(`additionalContext`) |
| `PostToolUse` | 도구 실행 직후 | `tool_name`, `tool_input`, `tool_response`(`content`, `is_error`, `exit_code`), `tool_use_id` | 도구 이름 | 모델에 피드백(종료 2·`decision:"block"`+`reason`), 맥락, `continue:false` |
| `UserPromptSubmit` | 대화 메시지가 모델에 가기 직전(주 대화의 실행을 시작한 메시지만) | `prompt` | — | 막기(종료 2·`decision:"block"`·`continue:false`: 모델을 부르지 않고 이유를 답으로 표시, 메시지는 대화 맥락에 들어가지 않음), 맥락(stdout 평문 또는 `additionalContext`, 메시지 뒤에 붙음) |
| `Stop` / `SubagentStop` | 주 에이전트(`Stop`)·하위 에이전트(`SubagentStop`, 그 하위 에이전트의 실행 기준)가 최종 답을 내고 끝내려 할 때. 할 일 목록·백그라운드 작업 알림이 먼저 | `stop_hook_active`, `last_assistant_message` | — | 계속하게 하기(종료 2·`decision:"block"`+`reason` → 그 이유로 이어서 작업) |
| `SessionStart` | 새 대화의 첫 실행(`startup`), AgentOS 재시작 뒤 그 대화의 첫 실행(`resume`) | `source` | `source` | 맥락(stdout 평문 또는 `additionalContext`), `continue:false`로 시작 막기 |
| `SessionEnd` | `/clear` 직전 | `reason`(`clear`) | `reason` | 기록·정리(결과는 무시) |
| `PreCompact` | 대화 요약(압축) 직전: 자동 압축, 작업 중 `/compact`, 쉬는 대화의 `/compact` | `trigger`(`manual`/`auto`), `custom_instructions`(`/compact` 뒤의 글) | `trigger` | 기록(결과는 무시, 압축을 막지 않음) |
| `Notification` | 확인 카드(`permission_prompt`)나 질문(`elicitation_dialog`)이 뜰 때 | `message`, `title`, `notification_type` | `notification_type` | 알림 보내기(결과는 무시, 기다리지 않음) |

## 3. 출력 규칙 (Claude Code와 같음)

| 종료 코드 | 의미 |
|---|---|
| `0` | 진행. stdout이 `{`로 시작하는 JSON이면 아래 필드를 읽음. 평문 stdout은 `UserPromptSubmit`·`SessionStart`에서만 맥락으로 덧붙임 |
| `2` | 차단. **stderr**가 이유: PreToolUse는 호출 거부(모델이 이유를 읽음), PostToolUse는 모델에 피드백, UserPromptSubmit은 메시지 차단(요청자에게 표시), Stop은 이어서 작업. 그 외 이벤트는 기록만 |
| 그 밖 / 시간 초과 / 실행 실패 | 경고로 기록만 하고 진행 |

stdout JSON 필드:

| 필드 | 적용 |
|---|---|
| `continue: false`, `stopReason` | PreToolUse: 호출 거부. PostToolUse: 이번 도구 묶음 뒤 실행 종료. UserPromptSubmit/SessionStart: 메시지 차단. Stop: 그대로 끝냄 |
| `decision: "block"`, `reason` | PreToolUse 거부 / PostToolUse 피드백 / UserPromptSubmit 차단 / Stop 계속 |
| `decision: "approve"` (옛 형식) | PreToolUse `allow`와 같음 |
| `hookSpecificOutput.permissionDecision` | `allow` / `deny` / `ask` (+ `permissionDecisionReason`). 여러 훅이면 deny > ask > allow |
| `hookSpecificOutput.updatedInput` (또는 최상위 `updatedInput`) | 도구 입력을 고침(얕은 병합: 준 키만 바뀜, `file_path`는 `path`로) |
| `hookSpecificOutput.additionalContext` | 모델이 읽는 맥락(최대 1만 자). PreToolUse·PostToolUse 맥락과 PostToolUse 피드백은 도구 결과 뒤(결과의 데이터 경계 밖)에 `[AgentOS] 소유자의 훅이 이 도구 호출에 덧붙인 말:`로 붙음. UserPromptSubmit·SessionStart 맥락은 메시지 뒤에 붙음 |
| `systemMessage` | 실행 기록에 경고로 남김 |

## 4. 보안 설계

1. **넓히지 못함**: 훅의 `allow`는 "반대하지 않음"일 뿐입니다. PreToolUse 뒤에도 역할 정책, 권한 모드(plan 등), 외부 내용 오염(taint) 규칙, 소유자의 거부·허용 규칙, 확인 카드가 모두 그대로 판정합니다(`guardCall`). `updatedInput`으로 바뀐 입력도 도구 스키마 검사와 이 판정을 다시 받습니다. `deny`·`ask`는 좁히기만 합니다 — `ask`는 전체 권한(full) 모드에서도, 소유자의 허용 규칙·읽기 전용 명령 자동 허용이 있어도 확인 카드를 띄우며(카드에 "항상 허용" 규칙 제안은 없음), 카드에서 승인된 호출은 비밀값 전송 카드를 다시 묻지 않습니다. 훅이 없을 때 전체 권한·자동 모드가 카드를 생략하는 기존 규칙은 그대로입니다.
2. **프로젝트 훅 승인(trust)**: 저장소에 들어 있는 `.claude/settings.json`·`.agents/settings.json`·`.agents/hooks.json`은 남(또는 외부 내용에 속은 에이전트)이 쓴 것일 수 있으므로, 소유자가 웹 설정에서 내용을 보고 승인하기 전에는 실행하지 않습니다. 승인은 파일 경로+sha256으로 `private/agent-hooks.json`(권한 600, 에이전트가 읽거나 쓸 수 없는 보호 영역)에 기록되고, 내용이 한 글자라도 바뀌면 다시 승인을 기다립니다(Claude Code의 신뢰 확인·Codex의 해시 기반 trust와 같은 방식). 승인 API는 소유자 세션 전용입니다.
3. **전역 파일 보호**: `<홈>/hooks.json`은 소유자 소유·권한 600·일반 파일일 때만 읽고, 에이전트의 파일 도구와 샌드박스 exec에는 보호 경로(`protectedRoots`)로 막아 둡니다. 전역 파일이 에이전트 작업 폴더 안에 있으면(에이전트가 고칠 수 있으므로) 쓰지 않습니다.
4. **게스트·멤버·자동화**: 실행의 실효 역할(`runRole`: 실행을 시작한 사람과 끼워 넣은 메시지를 보낸 모든 사람 중 가장 낮은 역할, 이벤트마다 다시 읽음)이 소유자·관리자가 아니면 — 게스트·멤버의 말이 섞였거나 자동화·웹훅(`system`)이 시작한 실행 — 프로젝트 훅을 쓰지 않습니다. 저장소에 든 훅 파일은 소유자가 승인했어도 "소유자가 직접 시킨 일"에만 돌게 하려는 것입니다. 전역 훅은 소유자 정책이므로 모든 실행에 적용합니다(게스트의 입력이 stdin으로 전역 훅에 전달될 수 있으니 훅 스크립트는 입력을 데이터로만 다루세요). `/compact`·`/clear`에서는 명령을 보낸 사람 기준입니다.
5. **최소 환경**: 훅은 `/bin/sh -c`로 작업 폴더에서 실행되며 환경 변수는 `PATH, HOME, USER, LOGNAME, SHELL, LANG, TMPDIR, CLAUDE_PROJECT_DIR, AGENTOS_PROJECT_DIR, AGENTOS_HOOK_EVENT`뿐입니다. AgentOS 서비스의 키·토큰·DB 주소는 넘어가지 않습니다. 도구 입력 속 숨긴 비밀은 자리표시(⟪secret:…⟫) 그대로 전달됩니다.
6. **상한**: 시간 제한(기본 60초, 최대 600초, 프로세스 그룹 종료), stdout·stderr 각 64KB, 맥락 1만 자, 설정 파일 256KB. Stop 훅으로 이어가기는 실행당 최대 5번이며 `stop_hook_active`로 반복 중임을 알립니다. 턴·토큰 한도에 가까우면 Stop 훅을 부르지 않습니다.
7. **끄기**: 설정 화면에서 훅 하나 또는 모든 훅을 끌 수 있습니다(즉시 적용).

## 5. 실행 기록

- 도구 호출에 훅이 반응하면 채팅의 도구 줄 아래에 한 줄(`🪝 PreToolUse 훅 1개: 차단(2) — …`)이 붙고, `tool.result` 이벤트의 `hook` 필드에 저장됩니다.
- 설정 → 훅의 "최근 실행"에 최근 200건(이벤트, 도구, 명령, 종료 코드, 걸린 시간, 결과, 메시지)이 보입니다. 메모리에만 있어 AgentOS가 다시 시작하면 비워집니다.

## 6. 예시

### 위험한 명령 막기 (PreToolUse, `Bash`)

```sh
#!/bin/sh
# ~/.agentos-hooks/guard.sh — rm -rf /, 강제 push, 디스크 포맷을 막는다
input=$(cat)
cmd=$(printf '%s' "$input" | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["tool_input"].get("command",""))')
case "$cmd" in
  *"rm -rf /"*|*"git push --force"*|*"git push -f"*|*mkfs*|*"diskutil erase"*)
    echo "위험한 명령이라 훅이 막았습니다: $cmd" >&2
    exit 2;;
esac
exit 0
```

JSON으로 확인 카드를 띄우려면:

```sh
printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"배포 명령은 사람이 확인합니다"}}'
```

### 편집 후 포매터 실행 (PostToolUse, `Write|Edit`)

```sh
#!/bin/sh
# ~/.agentos-hooks/format.sh
file=$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["tool_input"].get("file_path",""))')
case "$file" in
  *.ts|*.tsx|*.js|*.json|*.md) npx --no-install prettier --write "$file" >/dev/null 2>&1 || echo "prettier 실패: $file" >&2;;
esac
exit 0
```

### 끝내기 전에 테스트 통과 확인 (Stop)

```sh
#!/bin/sh
# ~/.agentos-hooks/tests-pass.sh — 실패하면 에이전트를 돌려보낸다(두 번째부터는 그냥 끝냄)
input=$(cat)
case "$input" in *'"stop_hook_active":true'*) exit 0;; esac
if ! out=$(npm test --silent 2>&1); then
  printf '테스트가 실패합니다. 고친 뒤 끝내세요:\n%s\n' "$(printf '%s' "$out" | tail -n 30)" >&2
  exit 2
fi
exit 0
```

## 7. 호환 범위

Claude Code와 다른 점(요약):

- `tool_name`은 AgentOS 이름(`exec`, `write_file`…)이고 matcher는 별칭(`Bash`, `Write`…)도 받습니다. `transcript_path`는 Claude Code의 JSONL이 아니라 AgentOS 대화 기록 JSON입니다.
- `allow`/`approve`는 권한을 넓히지 않습니다(Claude Code는 권한 확인을 건너뜀).
- 프로젝트 훅은 폴더 신뢰가 아니라 **파일 내용 해시** 승인이고, 소유자·관리자만의 실행에서만 돕니다.
- `PreCompact`는 막을 수 없고(알림만), `SessionStart`는 `startup`·`resume`만, `SessionEnd`는 `/clear`만 있습니다.
- `Stop` 이어가기는 실행당 최대 5번이며 턴·토큰 한도에 가까우면 부르지 않습니다.
- 훅 유형은 `command`만, 모든 훅을 기다립니다(`async` 없음, Notification·`/clear` 외).


| 항목 | Claude Code | Codex | pi / OMP | AgentOS |
|---|---|---|---|---|
| 설정 형식 | `settings.json` `hooks` | `hooks.json`·`config.toml [hooks]` (같은 3단 구조) | pi: TS 확장 이벤트(`tool_call`, `input` 등), OMP: `.omp/hooks/pre|post` 스크립트 | CC 형식 그대로(`.claude/settings.json`, `.agents/settings.json`, `.agents/hooks.json`, `<홈>/hooks.json`) |
| PreToolUse·PostToolUse | ✅ | ✅ | `tool_call`·`tool_result` | ✅ (allow는 넓히지 않음) |
| UserPromptSubmit | ✅ | ✅ | `input` | ✅ (주 대화 메시지만; 작업 중 끼워 넣은 메시지는 미적용) |
| Stop·SubagentStop | ✅ | ✅ | `finishTurn` 계열 | ✅ (이어가기 최대 5번) |
| SessionStart·SessionEnd | ✅ (`startup/resume/clear/compact`) | ✅ (+`fork`) | `session_*` | 🟡 `startup`·`resume`만, SessionEnd는 `/clear`만 |
| PreCompact | ✅ (막기 가능) | ✅ + PostCompact | `session_before_compact` | 🟡 알림만(막지 않음) |
| Notification | ✅ | — | — | ✅ (`permission_prompt`, `elicitation_dialog`) |
| PermissionRequest·SubagentStart·PostCompact·Interrupt·PreModelRequest | ✅ 일부 | ✅ | 일부 | ❌ |
| 훅 유형 | command·http·prompt·agent·mcp_tool | command·MCP | 코드 | command만 |
| 종료 코드 0/2/기타 | ✅ | ✅ | — | ✅ |
| `permissionDecision`·`updatedInput`·`additionalContext`·`continue`·`stopReason`·`systemMessage` | ✅ | ✅ | 반환값 | ✅ (`suppressOutput`은 무시) |
| 프로젝트 훅 신뢰 | 작업 폴더 신뢰 확인 | 해시 기반 trust, `/hooks`에서 검토 | — | 파일 내용 sha256 승인, 바뀌면 재승인 |
| 비동기(`async`) 훅·`statusMessage` | ✅ | ✅ | — | ❌ (모두 기다림; Notification·SessionEnd만 기다리지 않음) |
| 플러그인 번들 훅 | ✅ | ✅ | ✅ | ❌ (다음 단계) |
