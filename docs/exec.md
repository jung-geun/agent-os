# 비대화형 실행: `agentos exec`, 구조화 출력, SDK, GitHub Action

Claude Code의 `claude -p`(headless, `--output-format stream-json`, `--json-schema`, `--max-turns`, `--permission-mode`),
Codex의 `codex exec`(stdin, `--json` JSONL 이벤트, `--output-schema`, `exec resume`)에 해당하는 AgentOS 기능입니다.
지시 하나를 **사람 없이 끝까지** 실행하고, 최종 답만 내보냅니다.

| 진입점 | 인증 | 쓰는 곳 |
|---|---|---|
| `agentos exec "지시"` (= `agentos -p "지시"`) | 이 컴퓨터의 소유자 CLI 토큰 (`POST /api/cli/exec`, 루프백만) | 스크립트, cron, 이 Mac의 CI |
| `POST /v1/agentos/exec` | 소유자가 만든 API 토큰(범위 `agent`·`both`) | 원격 프로그램, SDK, GitHub Action |
| `packages/sdk` (`@agent-os/sdk`) | API 토큰 | TypeScript 프로그램 |
| `.github/actions/agentos` | API 토큰 (저장소 비밀값) | PR 리뷰·지시 실행 후 댓글 |

구현: `apps/control/src/native-exec.ts`(서버), `packages/contracts/src/native-exec.ts`(요청·이벤트·결과·스키마 검사),
`scripts/agentos-cli/exec.ts`(CLI).

## `agentos exec`

```sh
agentos exec "테스트를 돌리고 실패 원인을 세 줄로"
git diff | agentos exec "이 변경을 리뷰해"          # stdin은 <stdin>…</stdin>로 지시 뒤에 붙음
echo "지시 전체" | agentos exec                        # 지시가 없거나 '-'면 stdin이 지시
agentos exec --json "빌드해" | jq -c 'select(.type=="tool.start")'
agentos exec --output-schema review.schema.json "위험도를 매겨" | jq .risk
agentos exec --continue "방금 결과로 PR 설명을 써"   # 이 CLI의 마지막 exec 대화 이어가기
agentos exec --session <대화 ID> "이어서"
```

| 플래그 | 뜻 |
|---|---|
| `--model M` | 그 대화의 모델 (`/model`과 같은 이름 규칙: id, 이름 일부, `<provider>/<id>`, `default`) |
| `--effort E` | **이 실행만의** 추론 강도 (`auto`·`off`·`minimal`·`low`·`medium`·`high`·`xhigh`). 공용 `agent.effort`는 그대로 |
| `--mode` | 대화의 권한 모드 `auto`·`manual`·`acceptEdits`·`plan`·`dontAsk`·`full`. `dontAsk`는 허용 규칙과 읽기 전용 호출만 실행하고 나머지는 카드 없이 거절하므로 CI에 맞음. `full`은 실행이 끝나면 원래 모드로 되돌림 |
| `--max-turns N` | 모델 응답 수 한도. N번째 응답 뒤 도구를 더 부르려 하면 멈춤 |
| `--cwd DIR` | 작업 폴더 (기본: 현재 폴더). 지시 앞에 `[작업 폴더]`로 알려 줌 |
| `--session ID` / `--continue` (`-c`) | 대화 이어가기 / 마지막 exec 대화. 없으면 새 대화 |
| `--json` | stdout에 JSON Lines 이벤트만 (마지막 줄 `result`) |
| `--output-schema FILE` | 최종 답을 그 JSON 스키마에 맞게 (아래) |
| `--quiet` (`-q`) | stderr 진행 표시 끄기 (실패 이유는 그래도 stderr) |
| `--no-stdin` | 파이프가 있어도 stdin을 읽지 않음 |

출력: 기본은 진행(도구 호출 등)을 stderr에, **최종 답만 stdout**에 씁니다(스키마가 있으면 검증된 JSON 한 줄).

종료 코드: `0` 성공 · `1` 실패·취소·중단 (Ctrl+C는 `130`) · `2` 잘못된 사용(플래그, 스키마 파일, 빈 지시) ·
`3` **확인이 필요해 멈춤** · `4` 턴 한도 · `5` 출력 스키마를 끝내 못 맞춤.

### 확인 카드와 비대화형

비대화형에서는 확인 카드에 답할 사람이 없으므로 **기다리지 않고 멈춥니다**(`status: "blocked"`, 종료 코드 3).
`blocked` 이벤트와 결과에 카드의 질문, stderr에 이유(허용 규칙을 더하거나 `--mode full`)와 이어가는 명령이 나옵니다.
답을 기다리는 `ask_user` 질문도 같습니다(지시 앞에 "사용자가 자리에 없으니 묻지 말고 진행하라"는 한 줄을 붙여 줄임).

- 허용 규칙: `agentos permissions add 'exec(npm test:*)'` 등으로 자주 쓰는 명령을 미리 허용.
- `--mode full`: 그 실행 동안 확인이 필요한 호출도 바로 승인하고 기록합니다. 루트·홈·작업 폴더를 통째로 지우는 명령은 카드가 필요하므로 `blocked`로 끝날 수 있습니다. 끝나면 원래 모드로 돌아갑니다.
- API 토큰으로는 `full`을 켤 수 없습니다(403). 원격에서 카드가 필요한 일은 소유자가 이 컴퓨터에서 실행합니다.

Claude Code `-p`는 보여 줄 수 없는 권한 요청을 거절하고, Codex `exec`는 승인 정책 "never"로 돌아갑니다. AgentOS는
그 사이: 카드가 뜨는 순간 실행을 취소하고 이유를 돌려줍니다(카드를 거절한 채 계속하면 반쯤 된 작업이 남기 쉬움).

## 구조화 출력 (`outputSchema`)

`--output-schema FILE` / `outputSchema`(REST·SDK): 최종 답이 JSON 스키마에 맞는 JSON 값 하나여야 합니다.

1. 지시 끝에 스키마와 "JSON만 쓰라"는 형식 지시를 붙입니다(작업 중 도구는 평소처럼).
2. 실행이 끝나면 서버가 답에서 JSON을 찾고(전체, ```json 블록, 가장 바깥 `{…}`/`[…]`) 스키마로 검증합니다.
3. 안 맞으면 **같은 대화에 한 번** 오류 목록(`경로: 이유`)과 함께 다시 요청합니다(`retry` 이벤트). 그래도 안 맞으면
   `schema_failed`(종료 코드 5)와 `errors`.

스키마는 64KB 이하, zod `fromJSONSchema`가 다루는 범위(type, properties, required, additionalProperties, items, enum,
const, anyOf/oneOf/allOf, min/max, pattern, `$defs`+`$ref` 등)입니다. 못 쓰는 스키마는 실행 전에 422/400으로 거절합니다.

공급자의 structured output(응답 형식 강제)은 에이전트 실행에 쓰지 않습니다. 그 기능은 모든 모델 응답에 걸려 도구를
부르는 중간 응답까지 막고, 공급자마다 지원이 달라서입니다. Claude Agent SDK의 structured outputs도 검증 후 재시도
방식입니다.

## REST: `POST /v1/agentos/exec` (API 토큰), `POST /api/cli/exec` (CLI 토큰)

요청 본문(`ExecRequest`):

```json
{"prompt":"지시","model":"…","effort":"high","mode":"plan","maxTurns":20,"cwd":"/abs/path",
 "outputSchema":{…},"sessionId":"…","continue":false,"title":"…","stream":true}
```

- `stream: false`(기본): 끝난 뒤 결과 JSON 하나(`ExecResult`).
- `stream: true`: `application/x-ndjson`. 이벤트 한 줄씩, 15초마다 빈 줄(연결 유지), 마지막 줄 `result`.
- 실행 전 오류(형식, 스키마, 권한, 없는 대화, 바쁜 대화 409)는 보통 HTTP 오류. `/v1`은 OpenAI 오류 형식.
- 연결을 끊으면 서버가 실행을 취소합니다.

이벤트(`ExecEvent`, `--json` 줄과 같음):

| type | 필드 |
|---|---|
| `started` | `sessionId`, `runId`, `mode`, `model`, `continued` |
| `text` | `runId`, `text`, `final`(최종 답이면 true, 도구 전 중간 말이면 false) |
| `tool.start` / `tool.end` | `runId`(하위 에이전트 포함), `toolCallId`, `name`, `brief` / `ok`, `summary`, `durationMs` |
| `turn` | `runId`, `turns`, `tokens` |
| `retry` | `reason: "output_schema"`, 새 `runId`, `errors` |
| `blocked` | `reason`(`confirmation_required`·`question`), `question` |
| `result` | `ok`, `status`, `exitCode`, `sessionId`, `runId`, `text`, `output?`, `errors?`, `turns`, `tokens`, `error` |
| `error` | `code`, `message` (스트림 도중 서버 오류) |

`status`: `succeeded` · `failed` · `cancelled` · `interrupted` · `blocked` · `max_turns` · `schema_failed`.

### API 토큰의 범위

`/v1/chat/completions`의 `model: "agentos"`와 같은 규칙입니다: 범위 `agent`·`both`만, 그 토큰이 만든 대화만 이어감
(`continue`는 그 토큰의 마지막 exec 대화), 실행자는 `automation`(`api-token:<id>`), 나가는 글은 비밀값 가리개를 거침.
추가로 `full` 모드 금지, `model`은 토큰의 허용 모델 목록 안에서만. 네트워크 노출(이 Mac/tailnet/외부)·분당 한도·동시 실행
한도도 같습니다. 로컬 CLI 경로(`/api/cli/exec`)는 다른 `/api/cli/*`처럼 루프백 + CLI 토큰 + 브라우저·프록시 헤더 없음.

## SDK와 GitHub Action

- SDK: `packages/sdk/README.md` (`exec`, `stream`, `session`, 구조화 출력, `AgentOSError`)
- Action: `.github/actions/agentos/README.md` (PR diff 리뷰 → 댓글 하나를 만들고 다음 실행에서 고침, `run`으로 지시 실행, 출력)

## 알려진 한계

- `--effort`는 메모리에만 있어, 실행이 대기 중일 때 Control이 다시 시작되면 공용 설정으로 돌아갑니다.
- `--model`은 대화의 모델을 바꿉니다(`/model`과 같음). 일회성이 아니라 그 대화의 다음 실행에도 남습니다.
- `--cwd`는 에이전트에게 알려 주는 작업 폴더입니다(지시 앞 한 줄). 파일 도구의 작업공간 제한·샌드박스는 그대로입니다.
- 지시+stdin+스키마는 합쳐 32,000자까지입니다. 긴 입력은 파일로 두고 경로를 알려 주세요.
