# AgentOS를 MCP 서버로 연결하기 (외부 에이전트가 작업 맡기기)

Claude Code, Codex, 그 밖의 MCP 클라이언트를 쓰는 에이전트 시스템이 **MCP(Model Context Protocol)** 로 이 AgentOS에
코딩·조사·파일 작업 같은 일을 맡기고, 결과를 **바로** 또는 **나중에** 확인할 수 있습니다. A2A를 지원하지 않는
클라이언트를 위한 기능입니다(A2A 계획은 맨 아래).

- 구현: `apps/control/src/mcp-agent.ts`, 계약 `packages/contracts/src/mcp-agent.ts`
- 웹 설정: **설정 → 외부 에이전트(MCP)**, CLI: `agentos mcp`
- 주소: `http://127.0.0.1:<Control 포트>/mcp/agent` (Streamable HTTP, 2025-06-18 시대 클라이언트와 2026-07-28 클라이언트 모두)
- 기존 `/mcp`(외부 지식 MCP, OAuth grant)와는 별개의 엔드포인트입니다.

## 할 수 있는 일

| 도구 | 범위 | 하는 일 |
|---|---|---|
| `agentos_tasks_list` | 읽기 | 태스크(대화) 목록: 상태(`running`·`queued`·`waiting_for_answer`·`succeeded`·`failed`·`cancelled`·`idle`), 제목, 마지막 활동, 마지막 답 미리보기. 기본은 이 클라이언트가 만든 것만, `scope:"all"`은 신뢰 클라이언트만 |
| `agentos_task_create` | 작업 | 새 태스크 + 지시문. `cwd`, `model`(이름·등급), `effort`, `mode`(허용된 권한 모드 안), `outputSchema`(구조화 출력), `idempotencyKey`, `wait`/`timeoutSec` |
| `agentos_task_send` | 작업 | 기존 태스크에 지시 추가. `delivery:"followUp"`(기본, 지금 실행이 끝난 뒤) 또는 `"steer"`(진행 중인 실행에 끼어들기) — AgentOS 메시지 큐를 그대로 씀 |
| `agentos_task_status` | 읽기 | 즉시 상태: 실행 상태, 할 일 목록, 마지막 도구, 턴·토큰, 바뀐 파일, 최종 답·구조화 출력, 기다리는 질문, 이벤트 커서 |
| `agentos_task_result` | 읽기 | 실행 결과. `wait:true`면 끝나거나 질문이 올 때까지 기다림 |
| `agentos_task_events` | 읽기 | 커서(`after`) 이후 진행 이벤트(폴링용). 응답의 `nextCursor`를 다음 `after`로 |
| `agentos_task_cancel` | 작업 | 태스크의 진행 중·대기 실행 취소(또는 `runId` 하나만) |
| `agentos_questions_list` | 읽기 | 이 클라이언트의 태스크가 기다리는 질문·확인 카드 |
| `agentos_task_answer` | 작업 | 질문에 답(`answer`, 설문은 `values`). 확인 카드는 `approve`·`refuse`·`abort` — **신뢰 클라이언트만** |
| `agentos_projects_list` | 읽기 | AgentOS 프로젝트(오케스트레이터) 목록 |

그 밖에:

- **리소스** `agentos://task/<taskId>`: 태스크 상태·최종 답(JSON). `resources/list`로 이 클라이언트의 태스크가 나옵니다.
- **프롬프트** `agentos_delegate_coding`(코딩 작업 맡기고 확인하는 순서), `agentos_check_tasks`(맡긴 태스크 요약).
- **진행 통지**: `wait:true` 호출에 클라이언트가 `progressToken`을 주면 `notifications/progress`로 진행(도구 시작, 질문 대기, 실행 종료)을 보냅니다.
- **리소스 갱신 통지**: 태스크가 끝나거나 질문을 하면 `notifications/resources/updated`(2026-07-28 `subscriptions/listen`)를 냅니다.
  2025 시대 클라이언트는 상태 없는(stateless) 연결이라 구독이 없으므로 `agentos_task_status`/`agentos_task_events`로 폴링하세요.

## 켜는 법

기본은 **꺼짐**이고, 꺼져 있으면 `/mcp/agent`는 모든 요청에 404를 돌려줍니다.

- 웹: **설정 → 외부 에이전트(MCP)** → "외부 에이전트(MCP) 연결 허용"
- CLI: `agentos mcp enable` (끄기 `agentos mcp disable`, 상태 `agentos mcp status`)

## 토큰 발급

토큰은 소유자만 발급합니다(웹 설정 또는 이 Mac의 `agentos` CLI). 토큰 값은 **발급할 때 한 번만** 보여 주고, 저장은
솔트를 넣은 SHA-256 해시만 합니다(`<home>/private/mcp-clients.json`, 에이전트 도구가 읽을 수 없는 보호 폴더).

```sh
agentos mcp token create "my-coding-agent"                       # 작업 범위(agent), 일반 신뢰, 90일
agentos mcp token create "dashboard" --read                     # 읽기 전용(agent:read): 목록·상태·결과만
agentos mcp token create "ci-agent" --root /Users/me/src/app --mode acceptEdits --days 30
agentos mcp token create "my-own-agent" --trusted --no-expiry   # 신뢰(아래 보안 모델 참고)
agentos mcp token list
agentos mcp token revoke <ID>                                    # 즉시 401
```

토큰마다 정하는 것:

| 항목 | 의미 | 기본 |
|---|---|---|
| 범위 | `agent`(태스크 만들기·보내기·취소·답하기 + 읽기) / `agent:read`(읽기만) | `agent` |
| 신뢰 수준 | `standard`(일반) / `trusted`(신뢰) | `standard` |
| 허용 작업 폴더 | `cwd`로 지정할 수 있는 폴더(하위 포함). 지정하면 `cwd`가 필수 | 제한 없음 |
| 허용 권한 모드 | 태스크가 쓸 수 있는 모드. 첫 번째가 기본. `full`(전체 권한)은 절대 불가 | 일반: `acceptEdits`·`manual`·`plan` / 신뢰: `auto` 추가 |
| 만료 | 일 수 또는 없음 | 90일 |
| 분당 요청 | 이 토큰의 HTTP 요청 한도(넘으면 429 + `retry-after`) | 60 |
| 동시 태스크 | 이 클라이언트가 동시에 돌릴 수 있는 실행 수(넘으면 `too_many_tasks`) | 2 (전체 8) |

## 연결 예시

`agentos mcp connect [--token 토큰]`이 아래 예시를 이 컴퓨터의 실제 주소로 출력합니다(웹 설정의 "연결 방법"도 같음).

**Claude Code**

```sh
claude mcp add --transport http agentos http://127.0.0.1:<포트>/mcp/agent --header "Authorization: Bearer <AOS_MCP_TOKEN>"
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.agentos]
url = "http://127.0.0.1:<포트>/mcp/agent"
bearer_token_env_var = "AGENTOS_MCP_TOKEN"
# 셸에서: export AGENTOS_MCP_TOKEN=<AOS_MCP_TOKEN>
```

**일반 MCP 클라이언트** (JSON 설정, Streamable HTTP)

```json
{
  "mcpServers": {
    "agentos": {
      "type": "http",
      "url": "http://127.0.0.1:<포트>/mcp/agent",
      "headers": { "Authorization": "Bearer <AOS_MCP_TOKEN>" }
    }
  }
}
```

인증은 `Authorization: Bearer <토큰>` 헤더 하나입니다. 토큰이 없거나 틀리거나 폐기·만료되면 401(`WWW-Authenticate: Bearer`),
읽기 전용 토큰으로 작업 도구를 부르면 403(`insufficient_scope`)입니다.

## 즉시 확인 / 나중 확인

**즉시(동기)** — 끝날 때까지 기다려 최종 답을 받습니다. `timeoutSec`(기본 120, 최대 600)이 지나면 실패가 아니라
`done:false`와 `runId`를 돌려주므로 그다음은 나중 확인으로 이어 갑니다.

```json
{"name":"agentos_task_create","arguments":{"instruction":"tests 폴더의 깨진 테스트를 고쳐 줘","cwd":"/Users/me/src/app","wait":true,"timeoutSec":300}}
→ {"taskId":"…","state":"succeeded","done":true,"answer":"…","progress":{"todos":[…],"lastTool":{…},"changedFiles":["src/a.ts"]},"run":{"runId":"…","turns":7,"tokens":51234}}
```

**나중(비동기)** — 바로 `taskId`·`runId`를 받고, 원할 때 확인합니다.

```text
agentos_task_create {instruction, cwd}                → {taskId, run:{runId}, state:"queued", done:false}
agentos_task_status {taskId}                          → 진행 상황(할 일·마지막 도구·턴·토큰), 기다리는 질문
agentos_task_events {taskId, after:0}                 → {events:[…], nextCursor:42}
agentos_task_events {taskId, after:42}                → 새 이벤트만
agentos_task_result {taskId, runId, wait:true}        → 최종 답(구조화 출력이면 output)
```

**질문이 오면** 상태가 `waiting_for_answer`가 되고 `questions`에 질문이 나옵니다(`canAnswer`가 이 클라이언트가 답할 수
있는지 알려 줌). `agentos_task_answer {taskId, askId, answer}`로 답하고 `agentos_task_result`로 이어서 기다립니다.

**구조화 출력**: `outputSchema`(JSON Schema)를 주면 최종 답을 그 스키마로 검증해 `output`에 넣습니다(`agentos exec --output-schema`와 같은 규칙).

## 보안 모델

외부 에이전트가 보낸 지시는 **신뢰할 수 없는 입력**이며 **소유자 권한을 자동으로 얻지 않습니다.**

- **요청자 종류**: 태스크의 실행은 요청자 `{kind:'mcp', clientId, name, trust}`로 기록됩니다. 실행 정책(run-policy.ts `roleOf`)에서
  살아 있는 토큰은 `system` 역할(자동화와 같은 급, 관리자 아님), 폐기·만료·알 수 없는 토큰은 `guest`입니다. 신뢰는 기록 당시가
  아니라 **지금** 토큰 상태로 판단하므로, 폐기하면 진행 중인 실행도 다음 도구 호출부터 손님 권한으로 떨어집니다.
- **표시(taint)**: 지시문 앞에 `[외부 에이전트 지시 · 🔌 MCP: <이름> …]` 표시가 붙어 에이전트가 신뢰할 수 없는 지시로 다룹니다.
  태스크 제목은 `🔌 MCP: <클라이언트 이름> · …`(자동 제목이 붙어도 접두는 유지)이고, 웹 대화 목록에는 플러그 모양 심볼이 붙습니다. 제목을 보여 주는 곳(질문함, Discord로 가는 알림·확인 카드)에도 이 접두가 그대로 보입니다.
- **확인 카드**: 위험 작업(명령 실행, 작업 폴더 밖 쓰기 등)은 권한 모드 규칙대로 확인 카드를 띄웁니다. **일반** 클라이언트는
  확인 카드에 답할 수 없고(`owner_approval_required`), 소유자가 웹·Discord에서 승인해야 합니다. **신뢰** 클라이언트는 자기
  태스크의 카드를 `approve`/`refuse`/`abort`로 직접 답할 수 있습니다. 일반 질문(ask_user)은 두 수준 모두 답할 수 있습니다.
- **전체 권한(full)**: 어떤 클라이언트도 고를 수 없습니다. 대화가 전체 권한이어도 MCP 요청이 섞인 실행에는 적용되지 않습니다(자동 모드로 판단).
- **소유자 전용 도구**: AgentOS 설정 변경, 업데이트, 원격 VM 등 관리 도구는 `system`/`guest` 실행에 보이지 않으므로 신뢰 클라이언트도 쓸 수 없습니다.
- **비밀값 가림**: 답, 진행 요약, 이벤트, 진행 통지는 API와 같은 출력 가드(`safety.apiGuard`, 비밀 형식·알려진 비밀값 가림)를 거칩니다.
- **격리**: 클라이언트는 자기가 만든 태스크만 보고 다룹니다(다른 클라이언트의 태스크는 404). `scope:"all"` 목록 읽기만 신뢰 클라이언트에 허용됩니다.
- **네트워크**: Control은 127.0.0.1에서만 듣습니다. tailnet(Tailscale Serve)·외부 프록시(Cloudflare 등)를 거친 요청은
  **설정 → API 토큰의 접속 허용 범위**를 그대로 따릅니다(기본: tailnet 허용, 외부 거부). 원격 주소는 원격 접속 설정의 origin을 쓰세요.
- **한도**: 클라이언트당 분당 요청(429), 클라이언트당·전체 동시 태스크, 요청 본문 1 MiB.
- **감사**: 모든 MCP 호출(인증 실패 포함)을 클라이언트·도구·태스크·결과와 함께 감사 이벤트 `mcp_agent.call`로 남기고, 웹 설정과
  `agentos mcp status`의 "최근 요청"에 보여 줍니다. 토큰 발급·변경·폐기·켜고 끄기도 감사됩니다.
- **에이전트 자신**: `/mcp/agent`와 소유자 경로(`/api/mcp-agent/*`, `/api/cli/mcp/*`)는 에이전트 자격 증명에 `deny`입니다
  (agent-route-policy.ts) — AgentOS의 에이전트가 자기에게 MCP로 일을 시켜 권한을 우회할 수 없습니다.

## 하지 않는 것 / 알려진 한계

- 태스크를 프로젝트에 바로 배정(`project assign`)하거나 프로젝트 TODO를 쓰는 MCP 도구는 아직 없습니다(목록 읽기만).
- 끝났을 때 웹훅 URL을 부르는 기능은 없습니다. 폴링(`agentos_task_events`) 또는 리소스 갱신 통지를 쓰세요.
- 2025 시대(stateless) 연결에서는 서버가 먼저 보내는 알림이 없으므로 진행 통지는 `wait:true` 호출 안에서만 옵니다.

## A2A 계획

이번에는 MCP를 먼저 만들었습니다. A2A는 같은 내부 서비스(`McpAgentTasks` — 태스크 만들기·상태·결과·취소·답하기) 위에
얇은 어댑터로 얹을 계획입니다.

- 에이전트 카드 `/.well-known/agent.json`: 이름, 설명, `skills`(코딩·조사·파일 작업), 인증(`bearer`, 같은 MCP 클라이언트 토큰)
- JSON-RPC `tasks/send`(= `agentos_task_create`/`agentos_task_send`), `tasks/get`(= `agentos_task_status`),
  `tasks/cancel`(= `agentos_task_cancel`), `tasks/sendSubscribe`(SSE, = 태스크 이벤트 구독)
- A2A 상태 매핑: `queued`→`submitted`, `running`→`working`, `waiting_for_answer`→`input-required`, `succeeded`→`completed`,
  `failed`→`failed`, `cancelled`→`canceled`
- 보안 모델(요청자 `mcp`, 신뢰 수준, 확인 카드, 감사)은 MCP와 같게. 경로는 agent-route-policy.ts에 `deny`로 분류.
