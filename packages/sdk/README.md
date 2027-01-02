# @agent-os/sdk

AgentOS 에이전트를 프로그램·스크립트·CI에서 돌리는 얇은 TypeScript 클라이언트입니다 (Claude Agent SDK의 `query()`,
Codex SDK의 `thread.run()`에 해당). 의존성이 없고 `fetch`만 씁니다 (Node 18 이상, Deno, Bun, 번들러).

서버 쪽은 `POST /v1/agentos/exec`(AgentOS의 비대화형 실행, `docs/exec.md`)이고, 이 컴퓨터의 터미널에서는 같은 기능을
`agentos exec "지시"`로 씁니다.

## 준비

1. AgentOS 웹 → 설정 → **API 토큰**에서 범위 `agent`(또는 `both`) 토큰을 만듭니다. 토큰은 한 번만 보입니다.
2. SDK를 돌릴 곳에서 AgentOS `/v1`에 닿아야 합니다. 이 Mac은 항상, tailnet(Tailscale)은 기본 허용, 그 밖(LAN·공개 프록시)은
   설정 → API 토큰 → 네트워크에서 켜야 합니다.
3. 토큰은 환경 변수(`AGENTOS_API_TOKEN`)나 CI 비밀값으로 넘기고 코드에 적지 마세요.

이 저장소 안에서는 `import {AgentOS} from '@agent-os/sdk'`(작업공간 패키지)로, 밖에서는 `src/index.ts` 한 파일을 복사하거나
`tsc`로 빌드해 씁니다 (아직 npm에 올리지 않았습니다).

## 사용

```ts
import {AgentOS} from '@agent-os/sdk';

const agentos = new AgentOS({baseUrl: process.env.AGENTOS_URL!, token: process.env.AGENTOS_API_TOKEN!});

// 1) 끝까지 실행하고 결과 받기
const result = await agentos.exec('README.md를 세 줄로 요약해', {maxTurns: 20});
if (!result.ok) console.error(result.status, result.error);   // failed · blocked · max_turns · schema_failed …
console.log(result.text);

// 2) 이벤트 스트림 (JSON Lines를 객체로)
const stream = agentos.stream('테스트를 돌리고 실패를 고쳐', {mode: 'acceptEdits'});
for await (const event of stream) {
  if (event.type === 'tool.start') console.log('⚙', event.brief);
  if (event.type === 'text' && event.final) console.log(event.text);
}
const done = await stream.result;

// 3) 대화(세션) 이어가기: 첫 호출이 대화를 만들고 다음 호출은 그 대화로 갑니다
const session = agentos.session();
await session.exec('이 저장소의 빌드 방법을 알아봐');
await session.exec('그 방법으로 빌드해 봐');
console.log(session.id);

// 4) 구조화 출력: 최종 답이 JSON 스키마에 맞아야 함 (서버가 검증, 한 번 다시 요청)
type Review = {summary: string; risk: number};
const review = await agentos.exec<Review>('이 변경의 위험도를 0~10으로 매겨', {
  outputSchema: {type: 'object', properties: {summary: {type: 'string'}, risk: {type: 'integer', minimum: 0, maximum: 10}},
    required: ['summary', 'risk'], additionalProperties: false},
  throwOnFailure: true,
});
console.log(review.output?.risk);
```

### 옵션 (`ExecOptions`)

| 옵션 | 뜻 |
|---|---|
| `model` | `/model`이 받는 이름 (`id`, 이름 일부, `<provider>/<id>`). 토큰에 허용 모델 목록이 있으면 그 안에서만 |
| `effort` | 이 실행만의 추론 강도 (`auto`·`low`·`medium`·`high`·`xhigh`…) — 공용 설정은 바꾸지 않음 |
| `mode` | 권한 모드 `auto`·`manual`·`acceptEdits`·`plan`·`dontAsk` (`full`은 API 토큰으로 불가) |
| `maxTurns` | 모델 응답 수 한도. 넘으면 `status: 'max_turns'` |
| `cwd` | AgentOS 기계의 작업 폴더(절대 경로) |
| `outputSchema` | 최종 답 JSON 스키마. 맞으면 `result.output`, 끝내 안 맞으면 `status: 'schema_failed'`와 `errors` |
| `sessionId` / `continue` | 이 토큰이 만든 대화 이어가기 / 이 토큰의 마지막 exec 대화 |
| `signal` | 중단하면 연결을 닫고 서버가 실행을 취소 |
| `onEvent`, `throwOnFailure` | `exec`에서 이벤트 받기, 실패한 실행을 예외로 |

### 결과와 오류

- `ExecResult`: `ok`, `status`(`succeeded`·`failed`·`cancelled`·`interrupted`·`blocked`·`max_turns`·`schema_failed`), `exitCode`
  (`agentos exec`의 종료 코드와 같음: 0·1·3·4·5), `sessionId`, `runId`, `text`, `output`, `errors`, `turns`, `tokens`, `error`.
- `blocked`: 확인 카드(또는 답을 기다리는 질문)가 필요해 멈춤. 비대화형에서는 누구도 답할 수 없어 기다리지 않습니다.
  허용 규칙을 더하거나, 소유자가 이 컴퓨터에서 `agentos exec --mode full`로 실행하세요.
- `AgentOSError`(`status`, `code`): 연결·인증(401)·범위(403)·잘못된 요청(400)·바쁜 대화(409) 같은 HTTP 오류.

## 예제

- `examples/review-diff.ts` — `git diff`를 받아 구조화된 검토 결과(JSON) 출력
- `examples/stream.ts` — 이벤트를 터미널에 보여 주며 실행

```sh
AGENTOS_URL=https://agentos.example.ts.net AGENTOS_API_TOKEN=… node --experimental-strip-types packages/sdk/examples/stream.ts "지시"
```
