# AgentOS GitHub Action

원격 AgentOS의 에이전트로 **PR diff를 검토**하거나 **지시를 실행**하고, 답을 PR 댓글로 남기는 composite 액션입니다
(Claude Code GitHub Actions, Codex GitHub Action에 해당). 러너에는 아무것도 설치하지 않고 Node(러너 기본 제공)로
`run.mjs` 하나를 돌려 `POST /v1/agentos/exec`(API 토큰)를 부릅니다. 자세한 동작은 `docs/exec.md`.

## 준비

1. AgentOS 웹 → 설정 → **API 토큰**: 범위 `agent` 토큰을 만들고(필요하면 허용 모델·분당 한도·만료), 저장소 비밀값
   `AGENTOS_API_TOKEN`에 넣습니다.
2. 러너가 AgentOS `/v1`에 닿아야 합니다. GitHub 호스트 러너는 인터넷에 있으므로 설정 → API 토큰 → 네트워크에서
   "외부 허용"을 켜고 공개 주소(Caddy·Cloudflare Tunnel·Tailscale Funnel)를 쓰거나, tailnet에 붙은 self-hosted 러너를 씁니다.
   주소는 비밀값 또는 변수 `AGENTOS_URL`에 둡니다.
3. 토큰은 그 토큰이 만든 대화만 이어갈 수 있고, 전체 권한(`full`)을 켤 수 없습니다. 확인 카드가 필요한 작업은 `blocked`로
   끝납니다(기다리지 않음). PR 리뷰는 diff를 지시에 담아 보내므로 도구 없이 끝나는 것이 보통입니다.

## 예: PR마다 리뷰 댓글

```yaml
# .github/workflows/agentos-review.yml
name: AgentOS review
on:
  pull_request:
    types: [opened, synchronize, ready_for_review]
permissions:
  contents: read
  pull-requests: write
jobs:
  review:
    if: ${{ !github.event.pull_request.draft }}
    runs-on: ubuntu-latest
    steps:
      - uses: <owner>/<agentos-repo>/.github/actions/agentos@main
        with:
          agentos-url: ${{ secrets.AGENTOS_URL }}
          agentos-token: ${{ secrets.AGENTOS_API_TOKEN }}
          task: review
          prompt: 보안 문제를 특히 꼼꼼히 봐 주세요.
          permission-mode: plan
          max-turns: '10'
```

같은 PR에서 다시 돌면 새 댓글 대신 이전 댓글(`<!-- agentos-action -->` 표식)을 고칩니다.

## 예: 지시 실행 + 구조화 출력

```yaml
      - id: triage
        uses: <owner>/<agentos-repo>/.github/actions/agentos@main
        with:
          agentos-url: ${{ secrets.AGENTOS_URL }}
          agentos-token: ${{ secrets.AGENTOS_API_TOKEN }}
          task: run
          prompt: 오늘 열린 이슈 제목을 보고 긴급도를 분류해 주세요.
          output-schema: .github/agentos/triage.schema.json
          comment: 'false'
      - env:
          TRIAGE: ${{ steps.triage.outputs.output }}
        run: echo "$TRIAGE" | jq .   # 출력은 env로 넘깁니다 (run: 안에 ${{ }}를 직접 넣지 않기)
```

## 입력·출력

| 입력 | 기본 | 뜻 |
|---|---|---|
| `agentos-url`, `agentos-token` | (필수) | AgentOS 주소와 API 토큰 |
| `task` | `auto` | `review`(PR diff 검토) · `run`(지시 그대로) · `auto`(PR 이벤트면 review) |
| `prompt` | | run의 지시, review의 추가 지시 |
| `model`, `effort`, `permission-mode`, `max-turns` | `max-turns: 30` | `agentos exec`의 같은 이름 플래그 |
| `output-schema` | | 작업공간 안 JSON 스키마 파일 경로 |
| `session-id` | | 이 토큰이 만든 대화 이어가기 |
| `comment` | `true` | PR 댓글 남기기(고치기) |
| `max-diff-chars` | `24000` | 리뷰에 보낼 diff 최대 길이(넘으면 자르고 댓글에 표시) |
| `fail-on-error` | `true` | 실행이 성공하지 않으면 스텝 실패(종료 코드 = 결과의 exitCode) |
| `github-token` | `github.token` | PR 읽기·댓글 쓰기 |

출력: `status`, `result`(최종 답), `output`(스키마 JSON), `session-id`, `exit-code`, `comment-url`.

## 검증

이 저장소의 `tests/integration/native-exec.test.ts`가 `action.yml`의 구조(composite, 각 스텝의 shell, 입력 참조, 출력이
가리키는 스텝, `run:`에 `${{ }}`를 넣지 않음)를 검사하고, `run.mjs`를 가짜 GitHub API와 실제 AgentOS 라우트에 대고
끝까지 실행합니다. 실제 GitHub 러너에서의 실행은 이 저장소에서 확인하지 않았습니다.
