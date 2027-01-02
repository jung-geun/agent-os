# 수명주기 훅 (lifecycle hooks)

에이전트가 도구를 부르기 전후, 메시지를 받을 때, 일을 끝내려 할 때 등에 **소유자가 정한 셸 명령·HTTP 요청·MCP 도구·모델 판정**을 실행합니다.
Claude Code `settings.json`의 `hooks` 형식을 그대로 읽으므로, Claude Code(또는 Codex `hooks.json`)용으로 만든 훅 스크립트를 대부분 그대로 쓸 수 있습니다.

- 구현: `apps/control/src/lifecycle-hooks.ts`(출처·승인·실행·한 실행의 훅), `hook-config.ts`(파일 읽기), `hook-conditions.ts`(matcher·`if`), `hook-output.ts`(출력 해석), `hook-runners.ts`(명령), `hook-remote.ts`(HTTP·MCP 입력), `hook-judge.ts`(프롬프트·에이전트), 연결은 `native-agent.ts`
- 화면: 웹 설정 → **훅** (`/agent-settings/hooks`: 목록, 전역 훅 추가·삭제, 프로젝트 파일 승인·취소, 하나/전체 끄기, 최근 실행), 채팅 `/hooks` (관리자만, 읽기 전용)
- HTTP: `GET /api/agent-hooks`, `PUT /api/agent-hooks/trust`, `PUT /api/agent-hooks/state`, `PUT /api/agent-hooks/hooks/:id`(끄기·켜기), `POST /api/agent-hooks/hooks`(전역 훅 추가), `DELETE /api/agent-hooks/hooks/:id`(전역 훅 삭제) — 소유자 세션 전용(에이전트 키·위임 주체 거부, `agent-route-policy.ts` `deny`)
- 인바운드 웹훅(`/api/hooks/in/...`, `docs/hooks-webhooks.md`)과는 다른 기능입니다.

## 1. 설정 파일

| 출처 | 위치 | 실행 조건 |
|---|---|---|
| 전역 | `<AgentOS 홈>/hooks.json` | AgentOS를 실행하는 사용자 소유의 일반 파일(심볼릭 링크 불가), 권한 `600`(그룹·기타 권한 없음). 승인 없이 적용. 웹 설정에서 추가·삭제하면 이 파일을 `600`으로 고쳐 씁니다(다른 키는 그대로) |
| 프로젝트 | 작업 폴더의 `.claude/settings.json`, `.agents/settings.json`, `.agents/hooks.json` | **소유자가 이 파일 내용을 승인한 뒤에만** 실행. 내용(sha256)이 바뀌면 다시 "승인 대기". 소유자·관리자만의 실행에서만 적용 |

"작업 폴더"는 에이전트 작업 공간(`native-workspace`)입니다. 격리 worktree에서 일하는 하위 에이전트도 프로젝트 파일과 `CLAUDE_PROJECT_DIR`은 작업 공간의 것을 쓰고, 입력의 `cwd`만 그 worktree입니다. 설정 화면은 이번 AgentOS 실행 동안 쓴 폴더의 프로젝트 파일을 보여 줍니다.

형식은 Claude Code와 같습니다. 최상위에서는 `hooks`와 `disableAllHooks`를 읽고, 전역 파일에서만 `allowedHttpHookUrls`·`httpHookAllowedEnvVars`·`env`(HTTP 헤더 변수)도 읽습니다. 나머지 키는 무시합니다.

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

- `matcher`: 글자·숫자·`_`·`-`·공백·`,`·`|`만 있으면 정확한 이름 목록, 그 밖은 앵커 없는 정규식. 비우거나 `*`면 모두. AgentOS 도구 이름(`exec`…)과 Claude Code 이름(`Bash`…) 둘 다에 맞춰 봅니다.
- `timeout`: 초 단위. 기본값은 §7.2, 상한은 600초입니다. 넘으면 프로세스 그룹 전체를 끝냅니다(`onFailure: "block"`이 없으면 막지 않음).
- `type`: `command`, `http`, `mcp_tool`, `prompt`, `agent`. 공통 필드 `if`·`statusMessage`, 명령 필드 `args`·`async`·`asyncRewake`, 실패 처리 `onFailure`는 §7.2. 실행할 수 없는 항목은 "지원하지 않아 건너뜀"으로 이유와 함께 보입니다.
- 같은 이벤트에 맞는 훅은 **동시에** 실행하고, 완전히 같은 핸들러는 한 번만 실행합니다.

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
  "permission_mode": "default | auto | acceptEdits | plan | bypassPermissions | dontAsk",
  "agentos_permission_mode": "manual | auto | acceptEdits | plan | full | dontAsk",
  "hook_event_name": "PreToolUse"
}
```

`transcript_path`는 AgentOS의 대화 기록 파일(JSON, 메시지 배열)입니다. Claude Code의 JSONL과 형식이 다릅니다.

| 이벤트 | 언제 | 추가 입력 | matcher 대상 | 할 수 있는 일 |
|---|---|---|---|---|
| `PreToolUse` | 도구 호출 직전(인수 검증 뒤, 역할 정책·권한 모드 판정 **전**) | `tool_name`, `tool_input`, `tool_use_id` | 도구 이름 | 거부(종료 2·`deny`·`decision:"block"`·`continue:false`), 확인 카드(`ask`), 입력 수정(`updatedInput`: 도구 스키마로 다시 검사, 틀리면 실행 안 함), 맥락(`additionalContext`) |
| `PostToolUse` | 도구가 성공한 직후 | `tool_name`, `tool_input`, `tool_response`(`content`, `is_error`, `exit_code`), `tool_use_id`, `duration_ms` | 도구 이름 | 모델에 피드백(종료 2·`decision:"block"`+`reason`), 맥락, 결과 바꾸기(`updatedToolOutput`), `continue:false` |
| `PostToolUseFailure` | 도구 오류, 0이 아닌 종료 코드의 `exec` | `tool_name`, `tool_input`, `tool_use_id`, `error`, `is_interrupt`, `duration_ms` | 도구 이름 | 피드백, 맥락, `continue:false` |
| `PostToolBatch` | 한 응답의 도구 호출이 모두 끝난 뒤 | `tool_calls` | — | 실행 끝내기(차단), 맥락 |
| `PermissionRequest` | 확인 카드 직전 | `tool_name`, `tool_input`, `permission_suggestions` | 도구 이름 | `decision.behavior` `deny`(+`message`, `interrupt`) / `allow`(+`updatedInput`, §7.6의 카드만) |
| `PermissionDenied` | 자동 모드가 묻지 않고 거부한 뒤 | `tool_name`, `tool_input`, `tool_use_id`, `reason` | 도구 이름 | 기록 |
| `UserPromptExpansion` | 입력한 `/명령`이 펼쳐질 때 | `expansion_type`, `command_name`, `command_args`, `command_source`, `prompt` | 명령 이름 | 막기, 맥락 |
| `UserPromptSubmit` | 대화 메시지가 모델에 가기 직전(주 대화의 실행을 시작한 메시지만) | `prompt` | — | 막기(종료 2·`decision:"block"`·`continue:false`: 모델을 부르지 않고 이유를 답으로 표시, 메시지는 대화 맥락에 들어가지 않음), 맥락(stdout 평문 또는 `additionalContext`, 메시지 뒤에 붙음) |
| `Stop` / `SubagentStop` | 주 에이전트·하위 에이전트가 최종 답을 내고 끝내려 할 때 | `stop_hook_active`, `last_assistant_message`, 하위는 `agent_id`·`agent_type`·`agent_transcript_path` | `SubagentStop`: 에이전트 유형 | 계속하게 하기(종료 2·`decision:"block"`+`reason`·`additionalContext`) |
| `SubagentStart` | 하위 에이전트가 시작·재개될 때 | `agent_id`, `agent_type` | 에이전트 유형(정의 이름 또는 `task`·`coding`, 둘 다 `general-purpose`로도 맞음) | 맥락 |
| `StopFailure` / `Interrupt` | 주 실행이 실패로 끝남 / 취소됨 | `error`, `error_details`, `last_assistant_message` / `source`, `reason`, `via` | `error` / `source` | 기록 |
| `TaskCreated` / `TaskCompleted` | `todo_write`가 항목을 만들거나 완료로 바꿀 때 | `task_id`, `task_subject` | — | 막기(목록 전체가 저장되지 않음) |
| `WorktreeCreate` / `WorktreeRemove` | 에이전트의 격리 worktree를 만들기 직전 / 폴더를 돌려받거나 지우기 직전 | `name` / `worktree_path` | — | 0이 아닌 종료로 막기 |
| `PreModelSwitch` / `PostModelSwitch` | 사람이 대화의 모델을 바꾸기 전 / 뒤 | `from_model`, `to_model`, `requested_model`, `source` | 바꿀 모델 | 막기 / 다음 실행에 맥락 |
| `InstructionsLoaded` / `ConfigChange` | 지침 파일을 불러옴 / 훅 파일이 바뀜 | `file_path`, `memory_type`, `load_reason` / `source`, `file_path` | `load_reason` / `source` | 기록 |
| `SessionStart` | 새 대화(`startup`), AgentOS 재시작 뒤 첫 실행(`resume`), `/clear` 뒤(`clear`), 압축 뒤(`compact`) | `source` | `source` | 맥락(stdout 평문 또는 `additionalContext`), `continue:false`로 시작 막기(`compact` 제외) |
| `SessionEnd` | `/clear` 직전 | `reason`(`clear`) | `reason` | 기록·정리(결과는 무시) |
| `PreCompact` | 대화 요약(압축) 직전 | `trigger`(`manual`/`auto`), `custom_instructions` | `trigger` | 막기, stdout 평문은 요약 지침 |
| `PostCompact` | 압축 뒤 | `trigger`, `compact_summary` | `trigger` | 기록 |
| `Notification` | 확인 카드(`permission_prompt`)나 질문(`elicitation_dialog`)이 뜰 때 | `message`, `title`, `notification_type` | `notification_type` | 알림 보내기(결과는 무시, 기다리지 않음) |

## 3. 출력 규칙 (Claude Code와 같음)

| 종료 코드 | 의미 |
|---|---|
| `0` | 진행. stdout 전체가 JSON 객체 하나면 검증한 뒤 아래 필드를 읽음(형식이 틀리면 오류로 기록). 평문은 `UserPromptSubmit`·`UserPromptExpansion`·`SessionStart`·`PostModelSwitch`에서만 맥락, `PreCompact`에서는 요약 지침 |
| `2` | 차단. **stderr**(JSON이 막는 결정이면 그 이유)가 이유. 이벤트별 효과는 §2 |
| 그 밖 / 시간 초과 / 실행 실패 / 잘못된 출력 | 기록만 하고 진행. 유효한 JSON이 있으면 종료 코드를 무시하고 필드만 적용. `onFailure: "block"`이면 2와 같음 |

stdout JSON 필드:

| 필드 | 적용 |
|---|---|
| `continue: false`, `stopReason` | PreToolUse: 호출 거부. PostToolUse: 이번 도구 묶음 뒤 실행 종료. UserPromptSubmit/SessionStart: 메시지 차단. Stop: 그대로 끝냄 |
| `decision: "block"`, `reason` | PreToolUse 거부 / PostToolUse 피드백 / UserPromptSubmit 차단 / Stop 계속 |
| `decision: "approve"` (옛 형식) | PreToolUse `allow`와 같음 |
| `hookSpecificOutput.permissionDecision` | `allow` / `deny` / `ask` (+ `permissionDecisionReason`). 여러 훅이면 deny > ask > allow |
| `hookSpecificOutput.updatedInput` (또는 최상위 `updatedInput`) | 도구 입력을 고침(얕은 병합: 준 키만 바뀜, `file_path`는 `path`로) |
| `hookSpecificOutput.additionalContext` | 모델이 읽는 맥락. 훅마다 1만 자를 넘으면 파일로 저장하고 앞 2,000자와 경로를 줌. HTTP·MCP 훅의 맥락은 "지시가 아닌 데이터"로 표시하고, 그 실행을 외부 내용을 읽은 실행으로 다룸 |
| `systemMessage` | 대화에 🪝 한 줄로 보임(최대 2,000자) |

## 4. 보안 설계

1. **넓히지 못함**: 훅의 `allow`는 "반대하지 않음"일 뿐입니다. PreToolUse 뒤에도 역할 정책, 권한 모드(plan 등), 외부 내용 오염(taint) 규칙, 소유자의 거부·허용 규칙, 확인 카드가 모두 그대로 판정합니다(`guardCall`). `updatedInput`으로 바뀐 입력도 도구 스키마 검사와 이 판정을 다시 받습니다. `deny`·`ask`는 좁히기만 합니다 — `ask`는 소유자의 허용 규칙·읽기 전용 명령 자동 허용이 있어도 확인 카드를 띄우며(카드에 "항상 허용" 규칙 제안은 없음), 전체 권한(full)에서는 카드 없이 승인·기록하고 허용된 도구만(dontAsk)에서는 바로 거절합니다. 카드에서 승인된 호출은 비밀값 전송 카드를 다시 묻지 않습니다. PreToolUse·PermissionRequest의 거부는 모든 모드에서 지켜집니다. 훅이 없을 때 전체 권한·자동 모드가 카드를 생략하는 기존 규칙은 그대로입니다.
2. **프로젝트 훅 승인(trust)**: 저장소에 들어 있는 `.claude/settings.json`·`.agents/settings.json`·`.agents/hooks.json`은 남(또는 외부 내용에 속은 에이전트)이 쓴 것일 수 있으므로, 소유자가 웹 설정에서 내용을 보고 승인하기 전에는 실행하지 않습니다. 승인은 파일 경로+sha256으로 `private/agent-hooks.json`(권한 600, 에이전트가 읽거나 쓸 수 없는 보호 영역)에 기록되고, 내용이 한 글자라도 바뀌면 다시 승인을 기다립니다(Claude Code의 신뢰 확인·Codex의 해시 기반 trust와 같은 방식). 승인 API는 소유자 세션 전용입니다.
3. **전역 파일 보호**: `<홈>/hooks.json`은 소유자 소유·권한 600·일반 파일일 때만 읽고, 에이전트의 파일 도구와 샌드박스 exec에는 보호 경로(`protectedRoots`)로 막아 둡니다. 전역 파일이 에이전트 작업 폴더 안에 있으면(에이전트가 고칠 수 있으므로) 쓰지 않습니다.
4. **게스트·멤버·자동화**: 실행의 실효 역할(`runRole`: 실행을 시작한 사람과 끼워 넣은 메시지를 보낸 모든 사람 중 가장 낮은 역할, 이벤트마다 다시 읽음)이 소유자·관리자가 아니면 — 게스트·멤버의 말이 섞였거나 자동화·웹훅(`system`)이 시작한 실행 — 프로젝트 훅을 쓰지 않습니다. 저장소에 든 훅 파일은 소유자가 승인했어도 "소유자가 직접 시킨 일"에만 돌게 하려는 것입니다. 전역 훅은 소유자 정책이므로 모든 실행에 적용합니다(게스트의 입력이 stdin으로 전역 훅에 전달될 수 있으니 훅 스크립트는 입력을 데이터로만 다루세요). `/compact`·`/clear`에서는 명령을 보낸 사람 기준입니다.
5. **최소 환경**: 훅은 `/bin/sh -c`로 작업 폴더에서 실행되며 환경 변수는 `PATH, HOME, USER, LOGNAME, SHELL, LANG, TMPDIR, CLAUDE_PROJECT_DIR, AGENTOS_PROJECT_DIR, AGENTOS_HOOK_EVENT`뿐입니다. AgentOS 서비스의 키·토큰·DB 주소는 넘어가지 않습니다. 도구 입력 속 숨긴 비밀은 자리표시(⟪secret:…⟫) 그대로 전달됩니다.
6. **상한**: 시간 제한(§7.2, 최대 600초, 프로세스 그룹 종료), stdout·stderr·HTTP 응답 각 64KB, 설정 파일 256KB, 백그라운드 훅 대화당 4개·전체 16개, 깨우기 3번. Stop 훅으로 이어가기는 실행당 최대 5번이며 턴·토큰 한도에 가까우면 부르지 않습니다.
7. **끄기**: 설정 화면에서 훅 하나 또는 모든 훅을 끌 수 있습니다(즉시 적용).

## 5. 실행 기록

- 도구 호출에 훅이 반응하면 채팅의 도구 줄 아래에 한 줄(`🪝 PreToolUse 훅 1개: 차단(2) — …`)이 붙고, `tool.result` 이벤트의 `hook` 필드에 저장됩니다.
- 설정 → 훅과 `/hooks`에서 유형, 이벤트, 출처 파일, 최근 실행과 실패를 봅니다(최근 200건 보관). 알려진 비밀 값은 가립니다. 메모리에만 있어 AgentOS가 다시 시작하면 비워집니다.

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

### 끝난 것과 기다리는 것 구별하기

`Stop`과 `SubagentStop`의 입력에는 대화가 아직 기다리는 일이 들어갑니다. 테스트를 백그라운드로 돌려 두고 턴을 마친 것인지, 정말 끝난 것인지 훅이 구별할 수 있습니다.

```json
{"background_tasks":[{"id":"j-1a2b3c","type":"shell","status":"running","description":"exec \"npm test\"","command":"npm test"}],
 "session_crons":[{"id":"…","schedule":"0 9 * * 1-5","recurring":true,"prompt":"…"}]}
```

- `background_tasks`: 백그라운드 명령(`shell`), 모니터(`monitor`), 하위 에이전트(`subagent`). 없으면 빈 배열입니다.
- `session_crons`: 이 대화에서 실행을 시작하는 켜진 예약입니다.
- 긴 값은 1000자에서 자르고 `… [+N chars]`를 붙입니다. 비밀 값은 가립니다.
- 예: 기다리는 일이 있으면 막지 않기 → `jq -e '.background_tasks|length>0' >/dev/null && exit 0`

### 설정 화면에서 시험하기

설정 › 훅의 **시험**은 적용 중인 명령 훅을 지어낸 이벤트(`"hook_test":true`)로 한 번 실행하고, 종료 코드·출력·실제였다면 일어날 일을 보여 줍니다. 대화를 막거나 깨우지 않고 모델도 부르지 않습니다. 명령이 하는 일은 실제로 일어나므로 먼저 묻습니다. 20초가 지나면 멈춥니다. 깨우기와 모니터는 [background-work.md](background-work.md)에 있습니다.

## 7. Claude Code 훅 참조와의 대조표

> 🆕는 이번에 추가한 구현을 뜻하며 Claude Code와 모든 경우에 동일하다는 뜻은 아닙니다. neo에서 훅 통합 시험 4개 파일의 65건 중 처음에 63건이 통과했습니다. 실패한 2건(권한 훅이 바꾼 인수의 타입, worktree 제거 시험의 도구 등록)을 고친 뒤 영향받는 5건을 다시 실행해 모두 통과했습니다. 타입 검사와 웹 빌드도 통과했습니다.
>
> Chromium 창 감사: 훅 설정 3창과 일반 21창을 라이트·다크 각각 144상태로 검사해 디자인 발견 0건이었습니다. 실제 모델·공개 HTTPS 서버 호출, 실제 Discord·TUI 클라이언트, 구버전과의 동시 운영은 검증하지 않았습니다.

기준 문서: <https://code.claude.com/docs/ko/hooks.md> (2026-12-23에 전체를 읽음, 약 23만 자).

표시: ✅ 전부터 지원 · 🆕 v0.1.52에서 추가(테스트 있음) · 🔸 지원하지만 다르게 동작(차이를 적음) · ❌ 지원 안 함 · ➖ AgentOS에 해당하는 순간·기능이 없음

### 7.1 이벤트

| 이벤트 | 상태 | AgentOS에서 |
|---|---|---|
| `SessionStart` | 🔸 | `startup`·`resume`(AgentOS 재시작 뒤 첫 실행)은 전부터, `clear`·`compact`는 🆕. `fork`는 보내지 않습니다. `sessionTitle`·`initialUserMessage`·`watchPaths`·`reloadSkills`와 `CLAUDE_ENV_FILE`은 ❌ |
| `Setup` | ➖ | `--init`·`--maintenance`로 시작하는 CLI 모드가 없습니다 |
| `UserPromptSubmit` | 🔸 | 메인 대화의 실행이 시작될 때 부릅니다. 진행 중인 실행에 끼워 넣은 메시지에는 부르지 않습니다. `sessionTitle`·`attachments`는 ❌ |
| `UserPromptExpansion` | 🆕 | 사용자 정의 명령, `/skill:이름`, MCP 프롬프트가 펼쳐질 때. 차단·맥락 추가 |
| `PreSkillShellCommand` | ➖ | AgentOS는 `` !`명령` ``을 직접 실행하지 않고 에이전트의 `exec` 호출로 바꾸므로 `PreToolUse`가 그대로 적용됩니다 |
| `PreToolUse` | ✅🆕 | `if`·새 핸들러 유형 추가. `allow`는 "이의 없음"일 뿐 확인 카드를 없애지 않습니다. `defer`는 결정 없음으로 봅니다(문서의 대화형 세션과 같음) |
| `PermissionRequest` | 🔸 | 확인 카드를 띄우기 직전. `deny`는 거부, `interrupt`는 중지. `allow`는 **권한 모드만의 카드**에만 답이 됩니다(§7.6). 비밀 전송 카드와 작업 그래프 시작 카드에는 부르지 않습니다. 자동 모드 분류기보다 먼저 부르므로, 분류기가 허용해 카드가 뜨지 않는 호출에도 불립니다 |
| `PermissionDenied` | 🔸 | 자동 모드에서 AgentOS가 묻지 않고 거부한 호출(외부 내용을 읽은 실행의 위험 호출). 이 거부에는 `retry`가 효과가 없습니다. 자동 모드 분류기의 거부에는 **아직 연결되어 있지 않습니다**(`HookRun.permissionDenied`를 부르면 됨) |
| `PostToolUse` | 🔸 | 이제 성공한 호출에만 부릅니다(전에는 실패에도). `updatedToolOutput`·`updatedMCPToolOutput` 🆕(글로 바꿈). `classifierContext`는 ❌(분류기 없음) |
| `PostToolUseFailure` | 🆕 | 도구 오류와 0이 아닌 종료 코드의 `exec`. 실행 전에 거부된 호출에는 부르지 않습니다 |
| `PostToolBatch` | 🆕 | 한 응답의 도구 호출이 모두 끝난 뒤 한 번. 차단하면 다음 모델 요청 전에 끝납니다 |
| `Notification` | 🔸 | `permission_prompt`(바로, 6초를 기다리지 않음)·`elicitation_dialog`만 |
| `MessageDisplay` | ➖ | 답변은 웹·TUI·메신저가 각자 그립니다. 한곳에서 바꿀 화면이 없습니다 |
| `SubagentStart` | 🆕 | `spawn_agent` 하위 에이전트가 시작·재개될 때, 맥락 추가. 외부 CLI 하위 에이전트에는 부르지 않습니다 |
| `SubagentStop` | ✅🆕 | `agent_id`·`agent_type`·`agent_transcript_path`와 matcher 추가. `background_tasks`·`session_crons` 🆕 |
| `TaskCreated` / `TaskCompleted` | 🔸 | `todo_write`가 새 항목을 만들거나 완료로 바꿀 때. 차단하면 그 `todo_write` 전체가 저장되지 않습니다. `task_id`는 항목 글로 만든 값입니다 |
| `Stop` | 🔸 | 이어가기 상한 5번(문서는 8번), 턴·토큰 한도에 가까우면 부르지 않음. `additionalContext`로 이어가기 🆕. `background_tasks`·`session_crons` 🆕 |
| `StopFailure` | 🆕 | 메인 실행이 실패로 끝날 때 |
| `Interrupt` | 🆕 | 메인 실행이 취소될 때. `user`/`stop`과 `user`/`permission_denied`, 훅이 멈춘 때는 `system`/`permission_denied` |
| `TeammateIdle` | ➖ | 에이전트 팀이 없습니다 |
| `InstructionsLoaded` | 🔸 | 메인 대화의 `SessionStart`와 같은 때, 불러온 지침 파일마다. `session_start`·`include`만 |
| `ConfigChange` | 🔸 | 훅 설정 파일(전역·프로젝트)이 바뀐 것을 다음 이벤트에서 알아챘을 때. 기록용이며 차단은 효과가 없습니다(프로젝트 파일은 어차피 다시 승인해야 실행) |
| `CwdChanged` | ➖ | `exec`는 호출마다 작업 폴더에서 시작해 셸의 폴더가 이어지지 않습니다 |
| `DirectoryAdded` | ➖ | `/add-dir`이 없습니다 |
| `FileChanged` | ❌ | 대화가 끝없이 이어지는 상주 서비스라 감시를 언제 끝낼지 정해지지 않아 넣지 않았습니다. 파일 변경은 자동화를 쓰세요 |
| `WorktreeCreate` | 🔸 | 하위 에이전트의 격리 워크트리를 만들기 직전. 0이 아닌 종료는 만들기를 실패시킵니다. **출력한 경로로 바꾸는 기능은 없습니다**: 병합·정리가 AgentOS가 만든 워크트리에만 맞춰져 있습니다 |
| `WorktreeRemove` | 🔸 | 끝난 작업 폴더를 자동으로 돌려받기 직전과 `worktree` 도구로 지우기 직전. 0이 아닌 종료 뒤에도 폴더가 남아 있으면 지우지 않습니다 |
| `PreCompact` | ✅🆕 | 차단과 stdout 요약 지침 추가 |
| `PostCompact` | 🆕 | `compact_summary` 포함 |
| `PreModelSwitch` | 🔸 | 사람이 대화의 모델을 바꿀 때. 차단·시간 초과는 변경을 막고, `ask`는 거부로 봅니다(문서의 비대화형과 같음). 비용 필드(`context_tokens` 등)는 ❌ |
| `PostModelSwitch` | 🔸 | 위 변경 뒤. 맥락은 다음 실행에 붙습니다. `auto`·`resume` 원인은 보내지 않습니다 |
| `Elicitation` / `ElicitationResult` | ❌ | MCP 질문은 질문 카드로 사람이 답합니다. 훅이 대신 답하는 길은 만들지 않았습니다 |
| `SessionEnd` | 🔸 | `clear`만 |

### 7.2 핸들러 유형과 필드

| 항목 | 상태 | 비고 |
|---|---|---|
| `type: "command"` | ✅ | |
| `type: "http"` | 🆕🔸 | `url`·`headers`·`allowedEnvVars`·`onFailure`. 리디렉션 안 따름. 사설·메타데이터 주소와 `http://`는 소유자가 전역 파일에 그 URL을 적었을 때만 |
| `type: "mcp_tool"` | 🆕🔸 | `server`·`tool`·`input`(`${경로}` 치환)·`onFailure`. 소유자가 켠 서버만. "승인 필요"·"차단" 도구는 부르지 않습니다 |
| `type: "prompt"` | 🆕🔸 | `prompt`(`$ARGUMENTS`, `\$`)·`model`·`continueOnBlock`. 대화의 연결 안에서만 모델을 고릅니다 |
| `type: "agent"` | 🆕🔸 | 읽기 전용 도구(파일 읽기·목록·글 찾기)만, 최대 12턴(문서는 50턴). 명령은 실행하지 못합니다 |
| 핸들러 유형별 이벤트 | 🆕🔸 | `SessionStart`는 `command`·`mcp_tool`만. `prompt`·`agent`는 문서의 목록에서 `UserPromptExpansion`만 뺍니다(그 순간에는 사용량을 셀 실행이 아직 없음). 그 밖은 "지원 안 함"으로 보입니다 |
| `if` | 🆕 | 도구 이벤트에서만 평가, 다른 이벤트에서는 그 훅이 실행되지 않음 |
| `timeout` | 🔸 | 문서의 기본값(명령·HTTP·MCP 600초, 프롬프트 30초, 에이전트 60초, `UserPromptSubmit`·`Interrupt`·모델 전환 30초, `SessionEnd` 1.5초). **상한 600초**(`SessionEnd` 60초)를 넘는 값은 상한으로 줄입니다 |
| `statusMessage` | 🔸 | 훅이 1초 넘게 걸리면 대화에 한 줄로 보입니다(스피너 글을 바꾸지는 않음) |
| `once` | ➖ | 문서에서도 스킬 훅에만 적용되고 설정 파일에서는 무시됩니다 |
| `args`(exec 형식) | 🆕 | 셸 없이 실행, `${CLAUDE_PROJECT_DIR}` 치환 |
| `shell` | 🔸 | `bash`(macOS·Linux에서 `sh`)만. `powershell`은 "지원 안 함"으로 보입니다 |
| `async` / `asyncRewake` | 🆕🔸 | 대화당 4개·전체 16개, 최대 600초(문서는 `async`에 제한 없음). 깨우기는 사람의 메시지 사이에 3번까지 |
| `onFailure` | 🆕 | |
| 스킬·에이전트 frontmatter의 `hooks` | ❌ | 파일 승인 절차가 따로 필요합니다 |
| 플러그인 훅, `${CLAUDE_PLUGIN_ROOT}`, `${user_config.*}` | ❌ | 마켓플레이스는 훅이 든 구성요소를 실행하지 않습니다 |
| `allowManagedHooksOnly`, 관리형 설정 | ➖ | 조직 정책 계층이 없습니다. 전역 `hooks.json`이 소유자 정책입니다 |
| `.claude/settings.local.json` | ❌ | 프로젝트 파일은 `.claude/settings.json`, `.agents/settings.json`, `.agents/hooks.json` |

### 7.3 matcher와 `if`

| 규칙 | 상태 |
|---|---|
| 빈 값·`*`·생략은 모두 | ✅ |
| 글자·숫자·`_`·`-`·공백·`,`·`\|`만 있으면 정확한 이름 목록 | 🆕 |
| 그 밖은 앵커 없는 JavaScript 정규식 | 🆕 (전에는 전체 일치) |
| `StopFailure`는 더 좁은 정확 일치 집합 | 🆕 |
| Claude Code 도구 이름을 별칭으로 | ✅ AgentOS 이름(`exec`)과 별칭(`Bash`) 둘 다. `apply_patch`에는 별칭이 없으니 `apply_patch`를 직접 적으세요 |
| 모델 이벤트는 정식 이름으로 비교 | 🔸 `[1m]`, 날짜, 공급자 접두사만 떼고 비교합니다 |
| `if`의 Bash 하위 명령, `VAR=값` 제거, `$()`·백틱 안, 명령 이름보다 자세한 패턴과 `$VAR` | 🆕 문서의 표 5줄을 그대로 테스트 |
| 나눌 수 없는 Bash 명령은 훅 실행 | 🆕 |
| 경로 패턴(`*.ts`, `src/**`, `**/src/**`, `~/`, `//절대`) | 🆕 |
| `Bash` matcher가 Monitor에도 | ✅ 모니터는 `exec`의 `monitor` 옵션이라 `Bash` matcher와 `if`가 그대로 적용됩니다 |

### 7.4 종료 코드와 JSON

| 규칙 | 상태 |
|---|---|
| 0 / 2 / 그 밖 × 유효한 JSON / 잘못된 JSON / 일반 텍스트 표 | 🆕 (전에는 0에서만 JSON을 읽고 잘못된 JSON을 일반 텍스트로 봄) |
| 스키마 검증, `hookEventName` 불일치는 오류 | 🔸 `hookEventName`이 **없으면** 받아들입니다(문서는 필수). 이미 쓰던 거부 훅이 조용히 통과되지 않게 하려는 것입니다 |
| 여러 줄 JSON을 일반 텍스트·구문 오류로 가르는 규칙 | 🆕 |
| `Stop` 등에서 스크립트가 없을 때의 종료 2 | 🆕 |
| 이벤트별 종료 코드 2 | 🆕 |
| `continue: false`, `stopReason` | 🔸 `PreToolUse`에서는 문서와 달리 그 호출도 막습니다(더 엄격) |
| `systemMessage` | 🆕 대화에 한 줄로 보입니다 |
| `suppressOutput` | ➖ 문서에서도 효과 없음 |
| `terminalSequence` | ➖ 서버에는 터미널이 없습니다 |
| 문자열마다 1만 자, 넘으면 파일로 저장하고 앞 2,000자 | 🆕 |
| `updatedInput` | 🔸 문서는 입력 전체를 바꾸지만 AgentOS는 준 키만 바꿉니다(얕은 병합) |
| 같은 핸들러는 한 번만 | 🆕 (전에는 명령 글만 비교) |
| 병렬 실행, 프롬프트·에이전트는 한 번에 12개 | 🆕 |
| `disableAllHooks` | 🔸 전역 파일의 `true`는 모두 끔. 프로젝트 파일의 `true`는 승인된 뒤 **그 폴더의 프로젝트 훅만** 끄고, `false`가 전역을 이기지 못합니다 |
| 자식이 출력을 붙잡으면 최대 10초만 기다림 | 🆕 |
| HTTP 응답 처리표 | 🆕 |
| 공통 입력 필드 | 🔸 `session_id`·`transcript_path`(AgentOS 대화 JSON)·`cwd`·`permission_mode`·`hook_event_name` ✅, `prompt_id`·`model`·`effort`·`context_window`·`agent_id`·`agent_type` 🆕. `scratchpad_dir`·`mcp_server`는 ❌ |

### 7.5 프롬프트·에이전트 훅의 답

`{"ok":…,"reason":…,"impossible":…}`와 이벤트별 결과(`continueOnBlock` 포함)는 문서대로입니다 🆕. 답을 읽을 수 없으면 차단하지 않는 오류입니다.

### 7.6 문서보다 엄격하게 둔 것

1. **`allow`는 넓히지 않습니다.** `PreToolUse`의 `allow`는 카드를 없애지 않습니다. `PermissionRequest`의 `allow`는 소유자·관리자 실행에서, 권한 모드(수동·편집 수락)만의 카드일 때만 답이 됩니다. 역할 정책, 거부 규칙, 계획 모드, 외부 내용을 읽은 뒤의 확인, 비밀 카드, 개발 컴퓨터의 폴더 밖 작업, 관리 도구, 다른 훅의 `ask`는 그대로 남습니다.
2. **`updatedInput`은 도구 스키마로 검증하고 처음부터 다시 판정합니다.**
3. **`updatedPermissions`는 무시합니다.** 규칙을 만들거나 모드를 바꾸지 않습니다.
4. **프로젝트 파일은 소유자가 그 내용을 승인한 뒤에만 실행합니다.** 문서의 `-p`처럼 묻지 않고 실행하는 경우가 없습니다. v0.1.52 전에 승인한 파일이라도 새 유형·이벤트·필드가 들어 있으면 다시 승인을 받습니다.
5. **훅 프로세스에는 AgentOS의 환경 변수가 가지 않습니다.** 문서는 부모 환경을 물려줍니다. HTTP 헤더 변수는 전역 파일의 `env`에 적은 값만 씁니다.
6. **HTTP 훅**은 `https`와 공개 주소만, 소유자가 `allowedHttpHookUrls`에 와일드카드 없이 정확히 적은 URL만 예외입니다(경로·쿼리 포함).
7. **비동기 훅**은 개수·시간이 제한되고 `/clear`, 대화 삭제, AgentOS 종료와 함께 끝납니다.
8. **에이전트·게스트·멤버는 훅을 추가·승인·변경할 수 없습니다.**

### 7.7 업데이트 중 이전 버전

무중단 업데이트 동안 v0.1.51 이하가 같은 파일을 읽습니다. 모르는 이벤트와 유형은 "지원 안 함"으로 건너뜁니다. 다만 이전 버전은 `args`·`if`·`onFailure`를 모르므로 `command`를 셸로, 조건 없이 실행합니다. 이 필드를 쓰는 훅은 업데이트가 끝난 뒤에 넣으세요.
