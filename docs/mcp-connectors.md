# MCP 커넥터 카탈로그

설정 › 도구·스킬 › **MCP 서버** 맨 위의 "커넥터"에서 자주 쓰는 서비스를 몇 번 눌러 MCP 서버로 연결합니다.
커넥터가 만드는 것은 **일반 MCP 서버**입니다. 아래 서버 목록에 같이 나타나고, 편집·끄기·삭제·도구별 정책도 같은 화면에서 합니다
(어느 커넥터로 만들었는지는 Control 비공개 저장소 `mcp-connectors.json`에 서버 ID별로만 적어 둡니다).

- 구현: `apps/control/src/mcp-connectors.ts`, 카탈로그 정의 `packages/contracts/src/mcp-connectors.ts`, 화면 `apps/web/src/mcp-connectors.tsx`
- Google OAuth 미리 등록 클라이언트: `apps/control/src/mcp-oauth.ts`(`setPreset`)
- 테스트: `tests/integration/mcp-connectors.test.ts`, `tests/integration/mcp-servers-browser.test.ts`(gog 연결 흐름), UI 감사 `tools-skills-mcp-connector-*`

## 연결 단계

1. **방식 고르기** — 커넥터마다 연결 방식이 하나 이상 있습니다(권장 표시).
2. **입력·필요 조건 확인** — 서버 이름과 필요한 값(계정, 주소, 토큰)을 넣고 "필요 조건 확인". Control이 명령 존재·버전(gog, gcloud, npx),
   gog 계정 목록(`gog auth list`), Google OAuth 클라이언트, 서버 주소 응답을 확인하고 모자란 것과 할 일을 보여 줍니다.
   gog는 `gog mcp … --list-tools`로 노출될 도구를 미리 보여 줍니다.
3. **저장** — 일반 MCP 서버로 저장됩니다. 서버 기본값은 **승인 필요**입니다.
4. **로그인** (OAuth 방식만) — "로그인"이 새 창에서 서비스 로그인 화면을 엽니다. 토큰은 비공개 저장소(`mcp-oauth.json`)에만 저장됩니다.
5. **연결 시험** — 도구 목록을 받고, 서버가 도구에 `readOnlyHint: true`(그리고 `destructiveHint`가 아님)라고 표시한 도구만 **허용**,
   나머지(쓰기·삭제·표시 없음)는 **승인 필요**로 도구별 정책을 정합니다. 소유자가 이미 정한 도구 정책은 바꾸지 않습니다.

## 항목별 준비물과 연결 방법

| 커넥터 | 방식 | 연결 | 인증 | 준비물 |
|---|---|---|---|---|
| Notion | 공식 원격 서버 (권장) | `https://mcp.notion.com/mcp` (Streamable HTTP) | OAuth(동적 클라이언트 등록) | Notion 계정. 로그인 창에서 워크스페이스·페이지 선택 |
| | 통합 토큰 | `npx -y @notionhq/notion-mcp-server` (AgentOS에 들어 있는 Node의 npx) | 환경 변수 `NOTION_TOKEN` | Notion 내부 통합 토큰, 쓸 페이지에 통합 연결 |
| gog (Google Workspace) | 로컬 | `gog mcp --account <계정> --no-input --wrap-untrusted --allow-tool=<서비스> …` | gog에 로그인한 계정 | gog 설치, `gog auth add <이메일>` |
| Google 캘린더 | gog로 (권장) | gog 서버에서 `--allow-tool=calendar`, 읽기 전용 | gog 계정 | 위와 같음. 도구는 일정 읽기(`calendar_events`) |
| | Google 공식 원격 | `https://calendarmcp.googleapis.com/mcp/v1` | Google OAuth (`calendar.readonly`, 쓰기 허용 시 `calendar`) | Google OAuth 클라이언트, Calendar API 사용 설정 |
| Google Cloud | gcloud MCP (권장) | `npx -y @google-cloud/gcloud-mcp` | 이 컴퓨터의 gcloud 로그인 | Google Cloud CLI 설치 + `gcloud auth login` |
| | BigQuery (원격) | `https://bigquery.googleapis.com/mcp` | Google OAuth (`bigquery`) | Google OAuth 클라이언트, BigQuery API |
| | Compute Engine (원격) | `https://compute.googleapis.com/mcp` | Google OAuth (`compute`) | Google OAuth 클라이언트, Compute Engine API |
| Google Home | 공식 원격 | `https://home.googleapis.com/mcp` | Google OAuth (`home.platform.v2`) | Google OAuth 클라이언트, Home API. Google Home Developers 조기 접근이 필요할 수 있음 |
| OpenStack (Afterglow) | OAuth (권장) | `<Afterglow 주소>/api/v1/mcp` | OAuth(동적 등록 시도) | Afterglow에서 MCP 서비스 켜기(`service_mcp_enabled`) |
| | 개인 액세스 토큰 | 같은 주소 | 헤더 `Authorization: Bearer <토큰>` | Afterglow에서 만든 개인 액세스 토큰 |
| Apple Home | AgentOS 내장 (macOS만) | `apps/control/src/mcp-builtin/apple-home.ts`(stdio, AgentOS의 Node) | 없음 | 홈 동작을 단축어로 만들어 두기 |

- Google 원격 서버의 주소와 스코프는 각 서버의 보호 자원 메타데이터(`/.well-known/oauth-protected-resource/<경로>`, 2026-12-19 확인)에서 가져왔습니다.
  캘린더 서버는 스코프를 여러 개 알리지만 커넥터는 필요한 것만 요청합니다.
- gog의 기본은 **읽기 전용**입니다: 쓰기를 켜지 않으면 `--readonly --gmail-no-send`로 gog가 변경 요청 자체를 막습니다.
  "쓰기 도구도 허용"은 `--allow-write`, "Gmail 보내기 허용"은 쓰기를 켠 경우에만 `--allow-gmail-send`(아니면 `--gmail-no-send`).
  가져온 메일·문서 내용은 `--wrap-untrusted`로 "신뢰하지 않는 데이터" 표식을 붙입니다. gog 명령은 PATH, `/opt/homebrew/bin`, `/usr/local/bin`,
  `~/.local/bin`에서 찾고 찾은 절대 경로를 저장합니다.
- gcloud는 PATH와 Homebrew·설치 프로그램 기본 위치(`~/google-cloud-sdk/bin` 등)에서 찾습니다. 없으면 "필요 조건 없음"으로 표시하고 설치 안내
  (https://cloud.google.com/sdk/docs/install)를 보여 줍니다. 저장하는 서버의 PATH에 npx와 gcloud 폴더를 넣습니다.
- Afterglow 주소 확인: `initialize`를 한 번 보내 **401·403은 정상**(로그인·토큰 필요), **404는 Afterglow에서 MCP 서비스가 꺼졌거나 주소가 틀림**으로 안내합니다.
  주소만 넣으면 `/api/v1/mcp`를 붙입니다.
- Apple Home은 macOS에서만 카드가 보입니다. 서버 명령은 `mcp-builtin/index.ts`의 `builtinMcpCommand('apple-home')`가 정합니다.

## Google OAuth 클라이언트 (Google 원격 서버 공통)

Google의 인가 서버(accounts.google.com)는 동적 클라이언트 등록을 지원하지 않습니다. 그래서 소유자가 만든 OAuth 클라이언트를 한 번 넣으면
Google 캘린더(공식)·BigQuery·Compute Engine·Google Home 서버가 같이 씁니다(서버마다 자기 스코프만 요청).

1. Google Cloud 콘솔 › API 및 서비스 › 사용자 인증 정보 › **OAuth 클라이언트 ID 만들기**, 유형 **웹 애플리케이션**.
2. **승인된 리디렉션 URI**: 화면에 보이는 주소(복사 버튼) — `<AgentOS를 여는 주소>/api/mcp/oauth/callback`. 여러 주소로 연다면 각각 넣습니다.
3. 같은 프로젝트에서 쓸 API를 사용 설정합니다: Google Calendar API, BigQuery API, Compute Engine API, Home API(해당하는 것만).
   OAuth 동의 화면이 "테스트" 상태면 본인 계정을 테스트 사용자로 추가합니다.
4. MCP 서버 › 커넥터 › **Google OAuth 클라이언트**에 클라이언트 ID와 보안 비밀번호를 넣습니다.

동작: Google 서버의 로그인은 이 클라이언트를 MCP SDK의 `clientInformation`(미리 등록된 클라이언트)으로 주고 PKCE + `access_type=offline`,
`prompt=consent`로 갱신 토큰을 받습니다. 토큰 교환은 `client_secret_basic`. 다른 OAuth 서버(Notion, Afterglow 등)는 예전처럼 동적 등록을 씁니다.
클라이언트를 바꾸면 그 클라이언트로 받은 토큰은 버리고 "로그인 필요"가 됩니다. 클라이언트를 지우면 Google 서버 로그인이 "먼저 클라이언트를 넣으라"는
안내로 거절됩니다.

## 보안

- 토큰·클라이언트 보안 비밀번호·개인 액세스 토큰은 Control 비공개 저장소(0600, 에이전트 파일 도구·exec 밖)에만 저장됩니다:
  서버 설정 `mcp-servers.json`, OAuth 토큰 `mcp-oauth.json`, Google 클라이언트 `mcp-google-oauth.json`.
  API 응답은 "설정됨"만 알립니다(Google 클라이언트는 ID도 돌려주지 않음). 로그·감사 이벤트에도 값을 넣지 않습니다.
- Notion 토큰 칸에는 값 대신 `file:`·`env:`·`keychain:`·`op://` 참조를 넣을 수 있습니다(서버를 시작할 때만 읽음). Afterglow 토큰은 헤더에
  `Bearer `를 붙여 보내므로 참조가 아니라 값을 넣어야 합니다.
- 카탈로그로 만든 서버의 기본은 **승인 필요**이고, 연결 시험 뒤 읽기 전용으로 표시된 도구만 자동 허용됩니다.
- 모든 경로는 소유자 전용입니다(`agent-route-policy` `deny`, 위임 소유자·에이전트 실행 요청 거절):
  `GET /api/mcp-connectors`, `POST /api/mcp-connectors/:id/check`, `POST /api/mcp-connectors/:id/connect`,
  `POST /api/mcp-connectors/servers/:id/finish`, `PUT|DELETE /api/mcp-connectors/google-client`. OAuth 시작·콜백은 기존 MCP 서버 경로를 씁니다.
- gog·gcloud 확인 명령은 에이전트 비밀이 없는 최소 환경으로 실행합니다.

## 확인하지 못한 것 (2026-12-19)

- 실제 계정으로 Notion·Google·Afterglow 로그인 끝까지(가짜 인가 서버로만 시험).
- Google Home MCP의 조기 접근 필요 여부, Calendar MCP를 위해 콘솔에서 따로 켜야 하는 API 이름.
- `@google-cloud/gcloud-mcp` 실행(개발 Mac에 gcloud 없음).
- Apple Home 내장 서버 자체(다른 작업에서 구현 중).
