# 외부 에이전트 연결: MCP와 A2A

Claude Code, Codex, 그 밖의 MCP 클라이언트를 쓰는 에이전트 시스템이 **MCP(Model Context Protocol)** 로 이 AgentOS에
코딩·조사·파일 작업 같은 일을 맡기고, 결과를 **바로** 또는 **나중에** 확인할 수 있습니다. MCP를 쓰는
클라이언트는 MCP로, A2A를 쓰는 클라이언트는 아래 [A2A](#a2a)로 연결합니다. 두 연결은 스위치·접속 범위·토큰이 서로 다르고, API 토큰(`/v1`)과도 별개입니다.

- 구현: `apps/control/src/mcp-agent.ts`, 계약 `packages/contracts/src/mcp-agent.ts`
- 웹 설정: **설정 → 외부 에이전트 연결**, CLI: `agentos mcp`, `agentos a2a`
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

- 웹: **설정 → 외부 에이전트 연결** → "MCP 연결 허용"
- CLI: `agentos mcp enable` (끄기 `agentos mcp disable`, 상태 `agentos mcp status`)

## 접속 범위: MCP, A2A, API는 서로 별개

| 설정 | 값 | 기본 | 바꾸는 곳 |
|---|---|---|---|
| MCP 접속 범위 (`mcp.scope`) | `local` 이 Mac만 · `tailnet` + tailnet · `public` + 공개 주소 | `local` | 설정 → 외부 에이전트 연결 → MCP 접속 범위, `agentos mcp scope` |
| A2A 접속 범위 (`a2a.scope`) | 같음 | `local` | 설정 → 외부 에이전트 연결 → A2A 접속 범위, `agentos a2a scope` |
| API 접속 범위 | tailnet / 외부 | tailnet만 | 설정 → API 토큰 |

- 하나를 바꿔도 다른 것은 바뀌지 않습니다. 소유자만 바꿀 수 있고, `public`은 한 번 더 확인합니다(CLI는 `--yes`).
- 응답: 꺼짐 404, 범위 밖 403(설정 이름을 알려 줌), 토큰 없음·틀림 401, 한도 초과 429.
- MCP의 401은 `WWW-Authenticate`에 RFC 9728 메타데이터 주소(`/.well-known/oauth-protected-resource/mcp/agent`)를 넣습니다. 이 주소도 MCP의 스위치와 범위를 따릅니다.
- 화면과 `agentos mcp status`는 지금 어디서 연결할 수 있는지와 그곳에서 쓸 정확한 주소(공개 주소 포함)를 보여 줍니다.
- 저장: `<home>/private/external-agent-access.json`. 파일이 손상되면 두 연결을 모두 닫습니다.

**업데이트할 때 한 번만**: 이 설정이 없던 버전에서 MCP를 켜 두었다면, 그때까지 연결되던 곳(API 토큰의 접속 범위)을 MCP 접속 범위로 한 번 옮겨
적고 화면에 알립니다. 그 뒤로는 API 설정을 다시 읽지 않습니다. MCP가 꺼져 있었다면 `local`로 시작합니다. A2A는 언제나 꺼짐·`local`로 시작합니다.

**이전 버전으로 되돌리면**: 이전 버전은 이 파일을 모르고 `mcp-clients.json`의 `enabled`와 API 범위를 봅니다. 그래서 API 범위가 MCP 범위보다 넓으면
그 `enabled`를 꺼짐으로 적어 둡니다. 이전 버전에서 MCP가 꺼질 수는 있어도 여기서 정한 것보다 더 열리지는 않습니다. A2A 토큰은 이전 버전이 읽지 않는
별도 파일(`a2a-clients.json`)에 있습니다.

### MCP만 여는 순서

1. 설정 → 외부 에이전트 연결 → **MCP 연결 허용**을 켭니다. (`agentos mcp enable`)
2. **MCP 접속 범위**에서 tailnet 또는 공개 주소를 고릅니다. (`agentos mcp scope tailnet`, `agentos mcp scope public --yes`)
3. **MCP 토큰 발급**에서 토큰을 만들어 한 번만 보이는 값을 복사합니다. (`agentos mcp token create 이름`)
4. 화면에서 "열림"인 줄의 주소와 토큰을 클라이언트에 넣습니다.
5. **MCP 연결 시험**으로 확인합니다. (`agentos mcp test --via tailnet`)

## 연결 시험

`agentos mcp test`, `agentos a2a test`, 화면의 "연결 시험"은 클라이언트와 같은 길로 접속해 켜짐 → 접속 범위 → 토큰 → 초기화 → 도구 목록 순서로
확인하고 멈춘 곳과 이유를 말합니다. 토큰을 주지 않으면 시험하는 동안만 메모리에 있는 읽기 전용 토큰을 씁니다. `--via tailnet|public`은 이 Mac에서
그 주소로 나갔다 들어오므로 프록시까지 확인하지만, 다른 기기의 네트워크까지 확인하지는 않습니다.

## 토큰 발급

MCP 토큰(`aos_mcp_…`)은 MCP에서만, A2A 토큰(`aos_a2a_…`)은 A2A에서만 통합니다. API 토큰은 두 곳 모두에서 401입니다.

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
| 허용 권한 모드 | 태스크가 쓸 수 있는 모드. 첫 번째가 기본. `full`(전체 권한)은 절대 불가. `dontAsk`(허용된 도구만)는 직접 골라야 함 | 일반: `acceptEdits`·`manual`·`plan` / 신뢰: `auto` 추가 |
| 만료 | 일 수 또는 없음 | 90일 |
| 분당 요청 | 이 토큰의 HTTP 요청 한도(넘으면 429 + `retry-after`) | 60 |
| 동시 태스크 | 이 클라이언트가 동시에 돌릴 수 있는 실행 수(넘으면 `too_many_tasks`) | 2 (전체 8) |

## 연결 예시

**설정 → 외부 에이전트(MCP) → 연결 방법**에 URL과 클라이언트별 복사 버튼이 있습니다. 같은 Mac에서는 루프백 주소를,
다른 컴퓨터에서는 해당 클라이언트가 도달할 수 있는 **실행 중인 HTTPS 주소**를 쓰세요. `127.0.0.1`은 항상 클라이언트 자신의 컴퓨터입니다.
Tailscale Serve를 쓰면 원격 접속 설정에서 이 Mac의 HTTPS 주소를 확인하세요. 공개 도메인은 설정 → 원격 접속의 실행 중인 공개 주소와
일치해야 합니다. 프록시는 올바른 `Host`, `Authorization` 및 신뢰할 수 있는 네트워크 분류용 forwarding 헤더를 Control에 전달해야 합니다.
경로는 `/mcp/agent`입니다. `/mcp`는 별도의 지식 MCP(OAuth)이며 이 토큰을 받지 않습니다.

```sh
agentos mcp connect                                  # 서버 Mac의 루프백 주소
agentos mcp connect --remote                         # 실행 중인 공개 주소
agentos mcp connect --url https://agentos.example.com # 주소를 직접 지정 (origin이면 /mcp/agent 추가)
```

연결 예시에는 실제 토큰을 넣지 않습니다. 발급 직후 한 번 보이는 값을 복사해 클라이언트의 비밀 저장소 또는 실행 환경에 넣으세요.
예를 들어 bash/zsh에서는 명령 기록에 토큰을 남기지 않고 입력할 수 있습니다.

```sh
read -rs AGENTOS_MCP_TOKEN
export AGENTOS_MCP_TOKEN
```

**Codex** — [공식 Streamable HTTP 설정](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)에 따라 `~/.codex/config.toml`에 추가합니다.
`bearer_token_env_var`는 **변수 이름만** 받습니다. `NAME=값`, `$NAME`, 실제 토큰을 넣지 마세요. 변수를 설정한 환경에서 Codex를 다시 시작하고 `/mcp`를 확인하세요. 이 토큰에는 별도의 OAuth 로그인이 필요하지 않습니다.

```toml
[mcp_servers.agentos]
url = "https://agentos.example.com/mcp/agent"
bearer_token_env_var = "AGENTOS_MCP_TOKEN"
```

**Claude Code** — [공식 MCP 문서](https://code.claude.com/docs/en/mcp)의 Streamable HTTP 설정을 프로젝트 `.mcp.json`에 병합합니다.
Claude Code는 아래 헤더의 환경 변수를 실행 시 확장합니다. 토큰 값이 아닌 참조만 저장하고, 같은 환경에서 Claude Code를 열어 `/mcp`로 확인하세요.

```json
{
  "mcpServers": {
    "agentos": {
      "type": "http",
      "url": "https://agentos.example.com/mcp/agent",
      "headers": { "Authorization": "Bearer ${AGENTOS_MCP_TOKEN}" }
    }
  }
}
```

**일반 MCP 클라이언트** — 전송 방식은 Streamable HTTP, URL은 위와 같습니다. 클라이언트의 비밀 헤더 설정에서
`Authorization: Bearer <AOS_MCP_TOKEN>`을 지정하세요. JSON 스키마와 환경 변수 치환 지원 여부는 제품마다 다릅니다.

## 선택 사항: 태스크 MCP OAuth

정적 Bearer 토큰 설정은 그대로 사용할 수 있습니다. OAuth는 **기본 꺼짐**이고, 다음 중 하나로 켭니다. 재시작은 필요 없습니다.

- **설정 → 외부 에이전트 연결 → MCP → OAuth 로그인**의 스위치(설정 → AgentOS 설정의 `mcp.taskOAuth`도 같은 값). 같은 화면에 클라이언트별 연결 방법이 나옵니다.
- CLI: `agentos settings set mcp.taskOAuth true` (끄기는 `false`)
- 환경 변수 `AGENTOS_MCP_AGENT_OAUTH=1`을 **Control 프로세스**에 주면 저장된 값과 무관하게 켜지며, 설정에서는 끌 수 없습니다.

켜는 것은 권한을 넓히는 변경이라 확인이 필요합니다. 채팅·에이전트에게 켜 달라고 하면 소유자의 승인 카드가 있어야 적용됩니다.
끄면 OAuth 주소가 모두 404가 되고, 승인 대기 중이던 요청과 코드는 버려지며, 이미 발급한 OAuth 토큰도 401을 받습니다. 만료(1시간) 전에
다시 켜면 그 토큰은 다시 동작하므로, 완전히 끊으려면 클라이언트 목록에서 폐기하세요. MCP 연결 스위치는 따로 켜야 합니다.

OAuth 자체는 네트워크 범위를 열지 않습니다. 접속 주소로는 Control의 기본 origin(로컬 루프백 HTTP 또는
설정된 HTTPS origin)의 `/mcp/agent`만 사용하세요. 다른 주소 별칭에서는 정적 토큰을 사용하세요.
프록시를 사용한다면 경로를 재작성하지 말고 `/mcp/agent/oauth/*`,
`/.well-known/oauth-protected-resource/mcp/agent`(과 그 아래 `/oauth`), `/.well-known/oauth-authorization-server/mcp/agent/oauth`도
같은 Control로 전달하세요. HTTPS를 종료하는 신뢰된 프록시는 `X-Forwarded-Proto: https`를 자체 설정해야 합니다. 프록시의 액세스 로그·추적에서 OAuth 쿼리, 요청 본문, `Authorization`/쿠키,
응답 본문과 `Location`을 수집하지 마세요.

- 기본 범위는 `agent:read`(자기 태스크만 읽기)입니다. `agent`는 작업도 할 수 있지만, 소유자가 동의 화면에서 기존 절대 작업
  디렉터리를 직접 승인해야 하고 각 작업 생성 시 `cwd`를 지정해야 합니다. 디렉터리 제한은 작업 위치 제한이며 별도 샌드박스는
  아닙니다. OAuth 클라이언트는 항상 표준 신뢰이며, 소유자 전용 권한·자동 모드·확인 카드 승인 권한을 얻지 못합니다.
- `/mcp` 지식 OAuth 및 다른 외부 에이전트 연결과 발급자/대상/토큰을 공유하지 않습니다. OAuth의 액세스 토큰은 한 시간 후 만료되며
  리프레시 토큰은 없습니다. 다시 연결하려면 다시 승인해야 하며 새 승인은 새 태스크 클라이언트입니다(이전 태스크는 소유자가 확인).
  즉시 폐기하려면 기존 외부 MCP 클라이언트 목록에서 해당 `OAuth · task-…` 항목을 폐기하거나 클라이언트의 서버 폐기 기능을 쓰세요.
  OAuth 옵션을 끄거나 MCP를 끄면 이 연결로 요청할 수 없습니다.
- MCP의 RFC 9728/8414 탐색, RFC 8707 `resource`, 인증 코드 + S256 PKCE, RFC 7591 동적 등록, RFC 7009 폐기를 사용합니다.
  공개 네이티브 클라이언트(`none`)와 포트가 명시된 루프백 HTTP 콜백만 등록할 수 있습니다. 숫자 루프백은 호스트·경로를 고정하고
  콜백 포트 변경을 허용합니다. `localhost`는 등록된 URI와 정확히 일치해야 합니다. 외부 콜백, CIMD 가져오기, 클라이언트 비밀 및
  클라이언트 자격 증명 플로우는 지원하지 않습니다. 첫 토큰 발급 전 등록은 IP당 8개까지 유지합니다. 10분 내에 연결을 끝내지 않거나
  등록 공간이 차면 오래된 미완료 등록이 사라질 수 있습니다. 첫 발급을 마친 등록은 최대 24시간 동안 유지되며, Control 재시작 시 사라집니다.
  만료 후 클라이언트가 기존 등록을 계속 쓰면 로컬 MCP OAuth 등록을 지우고 새로 등록하세요. 소유자 로그인 전 동의 페이지가 열리면 같은 브라우저의 새 탭에서
  로그인하고 원래 페이지를 새로고침하세요.

**검증한 클라이언트** (2026-12-30, Linux의 격리한 임시 AgentOS, TLS를 종단하는 HAProxy 뒤의 HTTPS 공개 origin·자체 CA):

| 클라이언트 | 확인한 것 | 클라이언트 로그아웃 |
| --- | --- | --- |
| Codex CLI 0.180.0 | 등록·동의·`agentos_tasks_list` 호출, `agent` 승인(작업 폴더 지정) 시 쓰기 도구 노출 | `codex mcp logout`은 로컬 자격 증명만 지웁니다. 서버 토큰은 남습니다. |
| Claude Code 2.1.358 | 등록·동의·`agentos_tasks_list` 호출 | `claude mcp logout`이 서버 토큰도 폐기합니다. |
| MCP Inspector CLI 2.21.0 | 등록·동의·도구 목록·`agentos_tasks_list` 호출 | 확인하지 않음 |

세 클라이언트 모두 설정 끄기와 화면의 **폐기** 뒤에는 도구를 쓸 수 없었습니다. Codex와 Claude Code는 실제 CLI가 도구를 호출했고, 모델만 정해진 응답을 주는
시험 서버였습니다. 실제 공개 도메인(Cloudflare 경유), **oh-my-pi**, Claude Desktop·웹 커넥터는 **미검증**입니다. 연결이 안 되면 위 정적 토큰
방식을 사용하세요. 로그아웃으로 서버 토큰이 남으면 1시간 뒤 만료되며, 바로 끊으려면 토큰 목록에서 폐기하세요. 아래 `.invalid` 주소는 운영 주소가
아닌 예시입니다.

- 주소는 AgentOS의 공개 origin(설정 → 원격 접속) 그대로 쓰세요. 다른 도메인이 리디렉션해 주더라도 OAuth는 `resource`가 정확히 같아야 합니다.
- OAuth가 꺼져 있으면 `/.well-known/oauth-protected-resource/mcp/agent`에는 정적 토큰용 설명만 있고 `authorization_servers`가 없습니다.
  이때 로그인을 시도하면 일부 클라이언트(Codex)는 루트의 지식 MCP OAuth를 찾아가 `issuer mismatch`로 실패합니다. OAuth를 켜세요.
- MCP Inspector CLI는 로그인에 TTY가 필요합니다. 키체인이 없는 환경에서 토큰을 다음 명령에도 쓰려면 `MCP_INSPECTOR_SECRET_STORE=file`을 지정하세요.
- 이 MCP는 **태스크를 맡기는 도구**(`agentos_*`)만 제공합니다. AgentOS의 개별 도구를 직접 부르는 방식은 [설계 문서](mcp-direct-tools.md)를 보세요(미구현).

**Codex CLI** — [공식 MCP 설정](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)과
[설정 키](https://learn.chatgpt.com/codex/config-reference)를 참고해 `~/.codex/config.toml`에 추가하세요.
`bearer_token_env_var`는 OAuth 설정에서 빼세요. 예시는 읽기 전용이며 작업이 필요하면 `scopes = ["agent", "agent:read"]`로 요청하세요.

```toml
[mcp_servers.agentos_tasks]
url = "https://agentos.example.invalid/mcp/agent"
scopes = ["agent:read"]
```

```sh
codex mcp login agentos_tasks
```

**Claude Code** — [공식 MCP OAuth 안내](https://code.claude.com/docs/en/mcp#authenticate-with-remote-mcp-servers)에 따라
Bearer 헤더 없이 서버를 추가하고 로그인하세요. 기본 챌린지는 읽기 전용입니다. 설치 버전에서 작업 범위를 요청할 수 없으면 작업용
정적 토큰을 사용하세요. 대화형 세션의 `/mcp`에서도 로그인할 수 있습니다.

```sh
claude mcp add --transport http agentos-tasks https://agentos.example.invalid/mcp/agent
claude mcp login agentos-tasks
```

**oh-my-pi (`omp`, can1357)** — [공식 OMP MCP 설정](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md)에 따라
`~/.omp/agent/mcp.json`(또는 프로젝트 `.omp/mcp.json`)에 병합하고 OMP의 대화형 세션에서 `/mcp reauth agentos-tasks`를 실행하세요.
작업이 필요하면 `oauth.scope`에 `agent agent:read`를 요청하세요. 정적 토큰으로 전환할 때는 `oauth`를 제거하고 저장된 OAuth 인증을
`/mcp unauth agentos-tasks`로 지운 뒤 `headers`에 `"Authorization": "Bearer ${AGENTOS_MCP_TOKEN}"` 참조만 넣으세요.

```json
{
  "mcpServers": {
    "agentos-tasks": {
      "type": "http",
      "url": "https://agentos.example.invalid/mcp/agent",
      "oauth": { "scope": "agent:read" }
    }
  }
}
```

## 연결 확인 및 HTTP 오류

설정 화면의 확인 버튼은 **현재 브라우저 주소**에서 검사합니다. 외부 컴퓨터에서 실패하면 **그 컴퓨터**에서 실행하세요. 아래 명령은
초기화만 하며 태스크를 만들지 않습니다. `--env`를 생략하면 토큰 없이 도달 여부만 확인하고, `--json`으로 코드·상태·안내를 받을 수 있습니다.

```sh
agentos mcp check --url https://agentos.example.com/mcp/agent --env AGENTOS_MCP_TOKEN
```

| 결과 | 의미 |
|---|---|
| `connected` | AgentOS가 MCP 초기화에 응답했습니다. |
| `network_not_allowed` (403) | AgentOS에서 tailnet 또는 외부 접속을 거부했습니다. 설정 → 외부 에이전트 연결 → MCP 접속 범위를 확인하세요. **외부는 기본 꺼짐**입니다. |
| `host_not_allowed` / `origin_not_allowed` (403) | 실행 중인 주소와 프록시 설정을 확인하세요. 네이티브 클라이언트는 `Origin`이 없어도 됩니다. User-Agent는 AgentOS의 허용 조건이 아닙니다. |
| `missing_token` / `invalid_token` / `expired_token` / `revoked_token` (401) | 도달했지만 인증되지 않았습니다. `WWW-Authenticate: Bearer`를 확인하고 MCP 클라이언트 토큰을 쓰세요. |
| `insufficient_scope` (403) | 읽기 전용 토큰으로 작업 도구를 요청했습니다. 연결 자체의 실패는 아닙니다. |
| `wrong_path` / `mcp_disabled` / `not_found` | `/mcp/agent`인지, 이 경로가 Control로 전달되는지, 기능이 켜졌는지 확인하세요. |
| `possible_cloudflare_block` / `unidentified_403` | AgentOS MCP 표시(`X-AgentOS-MCP: agent`)가 없는 403입니다. `CF-Ray` 등은 Cloudflare 경유의 단서이지 차단 규칙의 증거는 아닙니다. 구버전도 이 표시가 없습니다. |

**Cloudflare 1010** — “browser signature” 메시지는 [오류 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/)과 일치할 수 있습니다. 검사와 실제 클라이언트의 User-Agent가 다를 수 있으므로 실패 요청의 Ray ID와 시각으로 Cloudflare Security Events에서 원인을 확인하세요. 사이트 관리자가 **Browser Integrity Check** 차단을 확인했다면 [Cloudflare 안내](https://developers.cloudflare.com/waf/tools/browser-integrity-check/)에 따라 해당 호스트와 정확한 경로만 매칭하는 규칙(`http.host eq "agentos.example.com" and http.request.uri.path eq "/mcp/agent"`)에서 **Browser Integrity Check만** 예외로 설정할 수 있습니다. 전체 도메인의 보호, Access/WAF 또는 AgentOS 토큰 인증을 끄지 마세요. AgentOS는 이 규칙을 변경하지 않습니다.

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
  이 연결의 **접속 범위**(아래)를 따릅니다. 범위를 열어도 토큰은 계속 필요합니다.
- **한도**: 클라이언트당 분당 요청(429), 클라이언트당·전체 동시 태스크, 요청 본문 1 MiB.
- **감사**: 모든 MCP 호출(인증 실패 포함)을 클라이언트·도구·태스크·결과와 함께 감사 이벤트 `mcp_agent.call`로 남기고, 웹 설정과
  `agentos mcp status`의 "최근 요청"에 보여 줍니다. 토큰 발급·변경·폐기·켜고 끄기도 감사됩니다.
- **에이전트 자신**: `/mcp/agent`와 소유자 경로(`/api/mcp-agent/*`, `/api/cli/mcp/*`)는 에이전트 자격 증명에 `deny`입니다
  (agent-route-policy.ts) — AgentOS의 에이전트가 자기에게 MCP로 일을 시켜 권한을 우회할 수 없습니다.

## 하지 않는 것 / 알려진 한계

- 태스크를 프로젝트에 바로 배정(`project assign`)하거나 프로젝트 TODO를 쓰는 MCP 도구는 아직 없습니다(목록 읽기만).
- 끝났을 때 웹훅 URL을 부르는 기능은 없습니다. 폴링(`agentos_task_events`) 또는 리소스 갱신 통지를 쓰세요.
- 2025 시대(stateless) 연결에서는 서버가 먼저 보내는 알림이 없으므로 진행 통지는 `wait:true` 호출 안에서만 옵니다.

## A2A

이 절은 AgentOS가 작업을 **받는** 설정입니다. 대화에서 원격 에이전트에 **보내려면** [A2A 발신 설정](model-replies.md#대화에서-외부-a2a-에이전트에-묻기)을 참고하세요.

[Agent2Agent 프로토콜](https://a2a-protocol.org/latest/specification/) **1.0**, JSON-RPC/HTTP + SSE. 구현은 `apps/control/src/a2a-agent.ts`이고 태스크 만들기·상태·답하기·
취소·한도·확인 카드는 MCP와 같은 `McpAgentTasks`가 처리합니다. 켜기 `agentos a2a enable`, 토큰 `agentos a2a token create 이름`.

- 에이전트 카드: `GET /.well-known/agent-card.json` (토큰 없이 읽지만 A2A가 켜져 있고 접속 범위 안일 때만). 경로·프로젝트·모델·계정·버전은 넣지 않습니다.
- 작업 주소: `POST /a2a`, 헤더 `A2A-Version: 1.0`과 Bearer 토큰.

| 메서드 | 하는 일 |
|---|---|
| `SendMessage` | 새 태스크, 이어 가기, 질문에 답하기. 끝나거나 질문이 올 때까지 기다립니다(`configuration.returnImmediately:true`면 바로) |
| `SendStreamingMessage`, `SubscribeToTask` | 같은 일을 SSE로. 태스크 → 상태·아티팩트 변화 순서. 끝나거나 새 질문이 오면 닫힙니다 |
| `GetTask`, `ListTasks`, `CancelTask` | 조회, 목록(필터·페이지), 취소 |

- **contextId는 AgentOS 대화, taskId는 그 안의 작업 하나**입니다. 일하는 중인 태스크에 `taskId`로 보내면 후속 지시, 질문을 기다리는 태스크면 답입니다.
  끝난 태스크에는 보낼 수 없습니다(`-32004`). `contextId`만 넣으면 같은 대화에서 새 태스크로 이어집니다.
- 상태: `queued`→`SUBMITTED`, `running`→`WORKING`, 답 대기→`INPUT_REQUIRED`, `succeeded`→`COMPLETED`, `failed`·`interrupted`→`FAILED`, `cancelled`→`CANCELED`.
- 답은 아티팩트 `answer`(text), 구조화 출력은 `output`(data)입니다.
- AgentOS 선택값은 `metadata.agentos`에: `cwd`, `model`, `effort`, `mode`, `outputSchema`, `title`(첫 메시지만), `delivery`(`followUp`·`steer`), `askId`, `values`.
- 확인 카드는 `INPUT_REQUIRED`와 `canAnswer:false`로 보입니다. 표준 클라이언트가 답하면 `OWNER_APPROVAL_REQUIRED`이고, 소유자가 승인하면 `SubscribeToTask`로 이어 볼 수 있습니다.

```sh
curl -s http://127.0.0.1:<포트>/.well-known/agent-card.json
agentos a2a connect    # 실제 주소로 만든 첫 요청
```

**지원하지 않는 것**: 푸시 알림(부르는 쪽이 준 주소로 요청을 보내면 내부망에 닿을 수 있어 뺐고, `-32003`으로 거절), 파일 파트(`raw`·`url`, `-32005`), gRPC·REST 바인딩,
확장 카드, 카드 서명, A2A 0.3, `history`(늘 생략), 답변의 글자 단위 스트리밍. 실행은 끝나고 답만 기다리는 태스크는 취소할 수 없습니다(`-32002`).

## 나가는 MCP 연결이 실패할 때

AgentOS가 접속하는 원격 MCP 서버(도구·스킬 → MCP 서버)의 오류는 이유와 호스트만 보여 줍니다: 이름을 찾을 수 없음, 연결 거부, 시간 초과, TLS, 네트워크 끊김,
HTTP 상태, 로그인 필요, MCP가 아님. 주소의 경로·쿼리, 헤더, 서버가 보낸 본문은 넣지 않습니다. 끊긴 서버는 2초에서 5분까지 간격을 늘리며 스스로 다시 연결합니다
(로그인이 필요한 경우 제외). 서버가 세션을 잊었으면 같은 호출 안에서 새 세션으로 한 번 다시 보냅니다. "다시 시도"나 "연결 시험"이 성공하면 기다리지 않고 바로 씁니다.
