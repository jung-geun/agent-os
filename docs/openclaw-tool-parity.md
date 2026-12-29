# OpenClaw 기본 도구 대조와 선택 지원

OpenClaw(v2026.12.15)의 기본 도구 70개(`docs/gateway/config-tools/tool-policy.md`의 도구 그룹·프로필)를 AgentOS 도구와 하나씩 맞춰 보고,
모두 **선택적으로** 켜고 끌 수 있게 한 결과다. 코드: `apps/control/src/native-tools-openclaw/`
(`catalog.ts` 대조표·그룹·프로필·별칭, `policy.ts` 켜기/끄기 규칙·설정·라우트, `patch.ts`·`fs-tools.ts`·`run-tools.ts` 새 도구).
테스트: `tests/integration/openclaw-tools.test.ts`(이 문서의 표에 70개가 모두 있는지도 확인).

## 요약

| 판정 | 수 | 뜻 |
|---|---:|---|
| 같음 | 7 | 같은 이름의 AgentOS 도구가 있음 |
| 이름 다름 | 35 | AgentOS 도구(하나 또는 여럿)가 같은 일을 함. 그중 12개는 일부만(부분) |
| 새로 만듦 | 12 | OpenClaw 호환으로 새로 만든 도구 → AgentOS 도구 12개 |
| 안 만듦 | 16 | 일부러 만들지 않음(이유는 표) |

모델에 보이는 이름은 언제나 AgentOS 이름이다. OpenClaw 이름은 설정·서브 에이전트 정의에서만 별칭으로 읽힌다(도구 정의를 더 보내지 않으므로 프롬프트 크기 그대로).

## 하나의 규칙: 무엇이 실행에 보이나

새 실행(메인·하위 에이전트 모두)이 시작될 때 도구마다 아래를 차례로 본다(`policy.ts` `ruleHides`, `NativeAgentService.toolHidden`).

1. 도구·스킬 앱의 끄기(`tools.disabled`) — 지금까지처럼 모델에게 "소유자가 껐다"고 알린다.
2. `agent.toolsDeny`에 걸리면 꺼짐(항상 이김).
3. `agent.toolProfile`이 포함하거나 `agent.toolsAllow`에 걸리면 켜짐, 아니면 꺼짐.
4. 공급자가 필요한 도구(tts, image_generate)는 그 공급자가 없으면 꺼짐(도구·스킬 앱에 이유 표시).
5. 예외 하나: 소유자의 고정된 **메인** 대화에서 소유자가 직접 시작한 실행은 기본 프로필(`agentos`)에서도 `sessions_list`·`sessions_history`·`sessions_send`와 AgentOS 전용 `tasks_list`를 받는다(`catalog.ts` `ownerMainTools`, [voice-calls.md](voice-calls.md)). 다른 대화·채널·자동화·관리자·외부 클라이언트·하위 에이전트는 그대로 꺼져 있다. `agent.toolsDeny`, 도구·스킬 앱의 끄기, 소유자가 고른 더 좁은 프로필(`minimal`)은 메인에서도 이긴다. 보내기 전 확인 카드(`agent.messageConfirm`)도 그대로다.

켜진 도구가 선택 도구(`native-prompt.ts` `optionalTools`)면 처음엔 빠져 있고 `tool_search`로 찾아 불러온다(`agent.eagerTools`에 넣으면 처음부터).
꺼진 도구는 모델에 보이지 않고 `tool_search`로도 찾거나 불러올 수 없다. 그다음 역할 정책(run-policy)·권한 모드·서브 에이전트 정의의 제한이 지금처럼 더 좁힌다.
`ask_user`·`todo_write`와 실행에 필요한 도구(`tool_search`와 옛 이름 `enable_tools`·`mcp_tool_search`, `jobs`, `ask_wait`, `exit_plan_mode`)는 어느 프로필에서도 남는다.

### 설정 (설정 › 에이전트, `agentos_settings`, 도구·스킬 앱 › 도구 › "도구 프로필")

| 키 | 값 | 기본 |
|---|---|---|
| `agent.toolProfile` | `agentos` · `minimal` · `coding` · `messaging` · `full` | `agentos` |
| `agent.toolsAllow` | 이름 배열(OpenClaw `tools.alsoAllow`) | `[]` |
| `agent.toolsDeny` | 이름 배열(OpenClaw `tools.deny`, 이김) | `[]` |
| `agent.messageTargets` | `discord:<서버>/<채널>[/<스레드>]` · `telegram:<채팅>` · `slack:<채널>` 배열 (소유자만) | `[]` |
| `agent.messageConfirm` | message·sessions_send 전에 확인 카드 (소유자만) | `true` |

도구가 새로 켜지는 변경(프로필 넓히기, allow 추가, deny 빼기, 보낼 곳 추가, 확인 끄기)은 `confirm:true`가 필요하다(risk 문구).
웹: `GET/PUT /api/tools/profile`(소유자 전용, agent-route-policy `deny`). 예전 웹은 이 경로를 몰라도 그대로 동작한다(기존 `/api/tools` 응답은 그대로).

### 프로필 (OpenClaw 정의 → AgentOS)

| 프로필 | 포함 |
|---|---|
| `agentos` (기본) | 지금까지의 AgentOS 도구 전부. 새로 만든 12개는 꺼짐(메인 대화의 `sessions_*`만 예외) |
| `minimal` | `session_status`·`gateway` → `agentos_status`·`agentos_settings`·`agentos_update` + 실행에 필요한 도구 |
| `coding` | group:fs, group:runtime, group:web, group:sessions, group:github, group:memory, cron, gateway, 목표, progress_card, ask_user, 스킬, view_image, image_generate, theme, MCP(`bundle-mcp`) |
| `messaging` | message, 대화 도구(sessions_*), spawn/하위 에이전트, session_status, gateway, ask_user, theme, MCP |
| `full` | 전부(새 도구 포함) |

### 이름 (설정과 `.agents/agents/*.md` `tools:`/`disallowedTools:`)

- AgentOS 이름(`read_file`), OpenClaw 이름(`read`, `write`, `edit`, `ls`, `bash`, `exec`, `process`, `sessions_spawn`, `subagents`, `agents_wait`, `cron`, `automations`, `pdf`, `screen`, `memory_get` …, 아래 표의 대응),
  그룹(`group:runtime`, `group:fs`, `group:sessions`, `group:github`, `group:memory`, `group:web`, `group:ui`, `group:automation`, `group:messaging`, `group:nodes`, `group:agents`, `group:media`, `group:openclaw`, `group:plugins`),
  `bundle-mcp`(MCP 도구), `*` 패턴. 대소문자 무관.
- OpenClaw처럼 allow의 `write`는 `apply_patch`도 켠다.
- 서브 에이전트 정의에서는 Claude Code 이름(`Read`, `Bash(git:*)` …)이 먼저고, 그 다음 OpenClaw 이름을 본다. `group:runtime`처럼 exec가 든 그룹은 모든 명령을 허용한다(맨 `Bash`와 같음).
- AgentOS에만 있는 도구는 OpenClaw 그룹에 붙였다: `memory_remember`→memory, `chat_history`·`rename_conversation`·`worktree`·`project_todo`→sessions, `read_pdf`→media, `feeds`→web, `mcp_resources`→plugins.

## 새로 만든 도구

모두 기본 꺼짐. 켜는 법: 설정 `agent.toolsAllow`에 이름(예: `["apply_patch","view_image"]`, `group:media`)을 넣거나, 도구·스킬 앱 › 도구에서 스위치를 켜거나, `agent.toolProfile=full`.
켜면 선택 도구로 `tool_search`에서 찾을 수 있다. message·sessions_*·progress_card·theme·secrets·tts·image_generate는 메인 실행에만 있다(OpenClaw처럼 하위 에이전트는 부모에게 결과로 보고).

| 도구 | 하는 일 | 위험도(run-policy) | 누가 | 확인 카드 |
|---|---|---|---|---|
| `apply_patch` | `*** Begin Patch` 형식 또는 통합 diff. 여러 파일·hunk, 추가·삭제·이름 바꾸기. **작업 폴더 안만**, 보호 경로 거절, 모든 hunk를 먼저 맞춰 보고 하나라도 안 맞으면 아무것도 안 바꾸고 "파일: hunk N of M … not found" | write | 소유자·관리자·멤버(작업 폴더 안) | 권한 모드(manual/acceptEdits)와 외부 내용 뒤 안전 확인이 write처럼 |
| `view_image` | 로컬 PNG·JPEG·GIF·WebP(5 MB 이하, 파일 머리 바이트로 판별)를 이미지로 모델에 | read | 모두(게스트는 대화 전용이면 없음) | 없음 |
| `code_execution` | python·node·bash 조각을 `<작업 폴더>/.tmp/code-execution/<id>`에서 실행 후 폴더 삭제. exec와 같은 OS 격리(sandbox-exec/Landlock)·Docker/경량 VM 설정, 기본 30초·최대 120초. exec 거부 규칙의 명령이 코드에 있으면 거절. 비밀값 자리표시자는 실제 값으로 바꾸지 않음(코드가 밖으로 보낼 수 있어서) | exec | 소유자·관리자·자동화, 멤버는 격리 켜졌을 때만 | exec처럼 |
| `message` | `agent.messageTargets`에 있는 Discord 채널/스레드·Telegram 채팅·Slack 채널로 한 줄(보고 경로와 같은 전송·비밀값 가림) | network | 소유자·관리자 | **기본 확인**(`agent.messageConfirm`) + 외부 내용 뒤 안전 확인 |
| `tasks_list` | 소유자의 미완료 작업 검색(AgentOS 전용, 최대 12개) | read | 소유자 | 없음 |
| `sessions_list` | 소유자의 다른 웹 콘솔 대화 목록(채널·게스트·하위 대화 제외) | read | 소유자·관리자 | 없음 |
| `sessions_history` | 그 대화의 최근 요청·답 | read | 소유자·관리자 | 없음 |
| `sessions_send` | 다른 소유자 대화(또는 `newTitle`로 새 대화)에 메시지, `wait:true`면 답까지 기다림(OpenClaw `conversations_turn`) | admin | **소유자 본인 실행만** | **기본 확인** |
| `progress_card` | 단계 계획(최대 50)과 짧은 메모. 채팅의 진행 목록(todo_write 자리)에 최신 카드가 보임. 계획 모드에서도 씀 | read | 모두(메인) | 없음 |
| `theme` | 콘솔 테마 light·dark·system — 그 대화를 열어 둔 콘솔 창이 실시간 결과를 받아 `설정 › 외형 › 테마`와 같은 값으로 바꾸고, 같은 브라우저의 다른 창·탭도 따라감(테마는 브라우저별 값이라 서버에 저장하지 않음) | write-own | 소유자·관리자 | 없음 |
| `secrets` | `list`: 이 대화에서 받은 비밀값 이름과 자리표시자. `request`: 소유자에게 이름·이유를 묻고 **값이 아니라 참조**(keychain:/file:/op:///env:)를 답으로 받아 Control이 읽은 뒤 `⟪secret:…⟫` 자리표시자만 돌려줌(agent.redactLlm 필요). 참조가 아닌 답은 쓰지 않음 | write-own | 소유자·관리자 | 질문 카드 자체가 확인 |
| `tts` | 글(4000자)을 음성 파일로 `<작업 공간>/generated/`. 음성 답변 백엔드(voice.tts: OpenAI 키 또는 macOS say/Linux espeak·piper)가 있을 때만 보임 | network | 소유자·관리자·자동화 | 외부 내용 뒤(비밀 경로를 읽은 뒤)만 |
| `image_generate` | OpenAI API 키 연결(gpt-image-1)이 있을 때만 보임. PNG를 `<작업 공간>/generated/` | network | 소유자·관리자·자동화 | 같음 |

### 미디어 생성과 retired-media.ts

`apps/control/src/retired-media.ts`는 예전 **마이크 캡처·리눅스 데스크톱 컨테이너**의 정리 상태를 확인하는 울타리다(소유권이 불분명한 장치·컨테이너를 멈추거나 넘겨받지 않기 위함). 생성형 미디어를 정책으로 막은 것이 아니므로,
tts·image_generate는 기존 음성 백엔드와 모델 연결 키를 그대로 쓰는 도구로 만들었다(장치·컨테이너를 잡지 않음). music_generate·video_generate는 연결 공급자에 쓸 만한 API가 없어 만들지 않았다.

## 70개 대조표

| OpenClaw | 그룹 | 판정 | AgentOS | 설명 |
|---|---|---|---|---|
| `exec` | group:runtime | 같음 | `exec` | 셸 명령 실행. |
| `bash` | group:runtime | 이름 다름 | `exec` | OpenClaw에서도 exec의 별칭. |
| `process` | group:runtime | 이름 다름 | `jobs` | 백그라운드 작업 목록·대기·취소(background:true로 시작한 호출). |
| `code_execution` | group:runtime | 새로 만듦 | `code_execution` | Python/Node/bash 코드 조각을 임시 폴더에서 시간 제한으로 실행(exec와 같은 OS 격리·Docker/경량 VM 설정을 따름). |
| `secrets` | group:runtime | 새로 만듦 | `secrets` | 비밀값 요청: 소유자가 값 대신 SecretRef(keychain:/file:/op://)를 답하고, 에이전트는 ⟪secret:…⟫ 표식만 받음. |
| `ls` | group:fs | 이름 다름 | `list_dir` | 디렉터리 목록. |
| `read` | group:fs | 이름 다름 | `read_file` | 텍스트 파일 읽기(PDF는 read_pdf). |
| `write` | group:fs | 이름 다름 | `write_file` | 파일 만들기·덮어쓰기. OpenClaw처럼 allow에 write를 넣으면 apply_patch도 켜짐. |
| `edit` | group:fs | 이름 다름 | `edit_file` | 정확한 문자열 바꾸기. |
| `apply_patch` | group:fs | 새로 만듦 | `apply_patch` | 통합 diff(여러 파일·hunk) 적용, 작업 폴더 안만, 실패하면 어느 파일·hunk인지 알려 줌. |
| `presence` | group:sessions | 이름 다름 (부분) | `agentos_status` | 연결된 채널·서비스 상태로 대신(장치별 접속 표시는 없음). |
| `sessions` | group:sessions | 이름 다름 | `sessions_list`, `sessions_history`, `sessions_send` | 대화 목록·기록·보내기 세 도구로 나뉨. |
| `sessions_create` | group:sessions | 이름 다름 | `sessions_send` | sessions_send의 new(제목)로 새 콘솔 대화를 만들고 첫 메시지를 보냄. |
| `sessions_list` | group:sessions | 새로 만듦 | `sessions_list` | 소유자 콘솔 대화 목록(게스트·채널 대화 제외). |
| `sessions_history` | group:sessions | 새로 만듦 | `sessions_history` | 다른 소유자 대화의 최근 요청·답(채널 메시지 기록은 chat_history). |
| `sessions_search` | group:sessions | 이름 다름 | `session_search` | 지난 대화 검색. |
| `conversations_list` | group:sessions | 이름 다름 | `sessions_list` | sessions_list와 같음. |
| `conversations_send` | group:sessions | 이름 다름 | `sessions_send` | sessions_send와 같음. |
| `conversations_turn` | group:sessions | 이름 다름 | `sessions_send` | sessions_send wait:true — 보내고 그 대화의 답을 기다림. |
| `sessions_send` | group:sessions | 새로 만듦 | `sessions_send` | 다른 소유자 대화에 메시지 보내기(확인 카드 기본). |
| `sessions_spawn` | group:sessions | 이름 다름 | `spawn_agent` | 하위 에이전트 시작. |
| `session_project` | group:sessions | 이름 다름 | `project` | 프로젝트 목록·만들기·일 맡기기. |
| `agents_wait` | group:sessions | 이름 다름 | `wait_agent` | 하위 에이전트 기다리기. |
| `sessions_yield` | group:sessions | 이름 다름 (부분) | `wait_agent` | 턴을 양보하고 하위 결과를 기다리는 일은 wait_agent·ask_user wait:false·백그라운드 작업으로. |
| `subagents` | group:sessions | 이름 다름 | `spawn_agent`, `wait_agent`, `list_agents`, `cancel_agent`, `resume_agent` | 하위 에이전트 관리 도구 묶음. |
| `session_status` | group:sessions | 이름 다름 (부분) | `agentos_status` | AgentOS 상태 도구. 대화별 모델·토큰은 상태줄과 컨텍스트 패널이 보여 줌. |
| `suggest_task` | group:sessions | 안 만듦 | — | OpenClaw 운영자 화면이 받는 휘발성 제안 이벤트용. AgentOS는 project_todo(공유 TODO)와 자동화가 그 역할. |
| `dismiss_task` | group:sessions | 안 만듦 | — | suggest_task와 짝. 같은 이유. |
| `github_identity_status` | group:github | 안 만듦 | — | OpenClaw GitHub 작업공간·신원 모델 전용. AgentOS는 exec로 소유자가 로그인한 gh CLI를 씀(확인 카드·규칙 적용). |
| `github_publish` | group:github | 안 만듦 | — | 같은 이유. 푸시·PR은 exec(gh/git)와 worktree 병합으로, 외부 송신 확인을 거침. |
| `memory_search` | group:memory | 같음 | `memory_search` | Agent Vault 검색. |
| `memory_get` | group:memory | 이름 다름 | `vault_read` | 기억 항목 전체 읽기. |
| `personal_instructions` | group:memory | 이름 다름 (부분) | `agentos_settings` | 개인 지시는 설정 agent.userInstructions(agentos_settings). 기억 저장은 memory_remember. |
| `web_search` | group:web | 같음 | `web_search` | 웹 검색. |
| `web_fetch` | group:web | 같음 | `web_fetch` | 웹 페이지 읽기. |
| `x_search` | group:web | 안 만듦 | — | xAI(Grok) 전용 X 검색 API와 그 키가 필요. web_search(site:x.com)와 browser로 대신. |
| `browser` | group:ui | 같음 | `browser` | 실제 Chrome. |
| `screen` | group:ui | 이름 다름 (부분) | `screen_overlay` | 소유자가 보는 화면에 표시(동그라미·화살표·말풍선). 화면 녹화·캡처는 없음. |
| `theme` | group:ui | 새로 만듦 | `theme` | 콘솔 테마 라이트·다크·시스템(설정 › 외형 › 테마와 같은 값). |
| `dashboard` | group:ui | 안 만듦 | — | OpenClaw Control UI 대시보드 편집용. AgentOS 대시보드는 앱이 직접 그리고, 진행 표시는 progress_card. |
| `terminal` | group:ui | 같음 | `terminal` | 소유자가 볼 수 있는 터미널. |
| `portal` | group:ui | 안 만듦 | — | OpenClaw 포털(외부 공유 화면) 전용 기능. AgentOS에 대응 화면 없음. |
| `canvas` | group:ui | 안 만듦 | — | OpenClaw 노드 캔버스(HTML 화면 그리기). 임의 HTML을 콘솔에 띄우는 것은 보안상 두지 않음. |
| `show_widget` | group:ui | 안 만듦 | — | 임의 위젯(HTML/JS) 표시. 같은 이유로 두지 않고, 진행 상황은 progress_card로. |
| `automations` | group:automation | 이름 다름 | `automation_list`, `automation_save` | 자동화 목록·만들기·바꾸기. |
| `cron` | group:automation | 이름 다름 | `automation_list`, `automation_save` | OpenClaw에서도 automations의 별칭. |
| `gateway` | group:automation | 이름 다름 (부분) | `agentos_settings`, `agentos_status`, `agentos_update` | 설정·상태·업데이트. 재시작은 소유자 전용(도구 없음). |
| `plugins` | group:automation | 이름 다름 (부분) | `agentos_status`, `agentos_settings` | 플러그인 상태·설정 보기. 설치는 소유자가 콘솔에서. |
| `openclaw` | group:automation | 이름 다름 (부분) | `agentos_status`, `agentos_update`, `agentos_upgrade` | 자기 관리(버전·업데이트·작업 사본으로 고치기). |
| `message` | group:messaging | 새로 만듦 | `message` | 소유자가 허용한 Discord·Telegram·Slack 채널(agent.messageTargets)로 보내기, 확인 카드 기본. |
| `nodes` | group:nodes | 이름 다름 | `remote_agent`, `remote_vm` | 소유자의 SSH 서버 에이전트와 클라우드 VM. |
| `computer` | group:nodes | 이름 다름 (부분) | `browser`, `screen_overlay`, `activity` | 데스크톱 직접 조작 도구는 없음: 브라우저 조작, 화면 표시, 활동 요약까지. |
| `mobile_ui` | group:nodes | 안 만듦 | — | OpenClaw 모바일 노드 앱 조작 전용. AgentOS에 짝이 되는 모바일 노드가 없음. |
| `decision_evaluate` | group:agents | 안 만듦 | — | OpenClaw 구조화 결정 평가. AgentOS는 spawn_agent 검토 하위 에이전트와 adversarial-review 스킬로. |
| `agents_list` | group:agents | 이름 다름 (부분) | `list_agents` | 실행 중인 하위 에이전트 목록. 정의된 하위 에이전트는 spawn_agent 설명에 나옴. |
| `get_goal` | group:agents | 안 만듦 | — | 목표는 /goal 명령(대화별 목표 루프)으로 다룸. 에이전트 도구로 여는 것은 다음 작업. |
| `create_goal` | group:agents | 안 만듦 | — | 같은 이유(/goal). |
| `update_goal` | group:agents | 안 만듦 | — | 같은 이유(/goal). |
| `progress_card` | group:agents | 새로 만듦 | `progress_card` | 단계 계획 + 짧은 메모를 todo_write와 같은 자리(채팅의 진행 목록)에 표시. |
| `ask_user` | group:agents | 같음 | `ask_user` | 소유자에게 묻기. |
| `skill_workshop` | group:agents | 이름 다름 (부분) | `skill_read` | 스킬 만들기·승인은 도구·스킬 앱. 에이전트는 skill_read. |
| `skill_library` | group:agents | 이름 다름 | `skill_read` | 스킬 목록(이름 없이 skill_read). |
| `skills_search` | group:agents | 이름 다름 (부분) | `skill_read` | 스킬 목록에서 고르기. |
| `skills_read` | group:agents | 이름 다름 | `skill_read` | 스킬 읽기. |
| `view_image` | group:media | 새로 만듦 | `view_image` | 로컬 이미지 파일(PNG·JPEG·GIF·WebP, 5 MB 이하)을 모델에 보여 줌(이미지를 읽는 모델일 때). |
| `image_generate` | group:media | 새로 만듦 | `image_generate` | OpenAI API 키 연결이 있을 때만 보임: 이미지를 만들어 작업 폴더에 저장. |
| `music_generate` | group:media | 안 만듦 | — | AgentOS가 연결하는 공급자(OpenAI·Anthropic·Google 구독/키)에 쓸 만한 음악 생성 API가 없음. 공급자가 생기면 같은 틀로. |
| `video_generate` | group:media | 안 만듦 | — | 영상 생성은 몇 분 걸리는 유료 비동기 작업이고 연결 공급자별 API가 아직 고정되지 않음. 다음 작업. |
| `tts` | group:media | 새로 만듦 | `tts` | 음성 답변 백엔드(OpenAI 키 또는 macOS say/Linux espeak·piper)가 있을 때만 보임: 글을 음성 파일로. |
| `pdf` | group:media | 이름 다름 | `read_pdf` | PDF 텍스트 읽기. |

## 다음 작업

- `get_goal`/`create_goal`/`update_goal`: `/goal` 명령의 목표 루프(native-goals.ts)를 에이전트 도구로 여는 것.
- `secrets`: 값을 직접 받는 가림 입력 카드(지금은 참조로만). 질문 카드 화면은 다른 작업이 고치고 있어 이번에 건드리지 않음.
- `progress_card`의 메모(markdown)를 진행 목록 위에 따로 보여 주기(지금은 계획이 없을 때 한 줄로만).
- `video_generate`/`music_generate`: 연결 공급자가 안정된 생성 API를 내면 tts·image_generate와 같은 틀(공급자 있을 때만 보임).
- `x_search`: xAI 연결을 추가할 때.
- OpenClaw의 `byProvider`(모델별 도구 정책)·`toolsBySender`(보낸 사람별): AgentOS는 역할 정책(run-policy)과 채널 역할로 대신하고, 모델별 정책은 없음.
