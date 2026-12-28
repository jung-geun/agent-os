# MCP 커넥터 카탈로그

설정 › 도구·스킬 › **MCP 서버**는 Notion의 "연결" 설정처럼 생겼습니다(2026-12-19 소유자 요청: "설정을 진행할때 팝업으로 … 연결되는 목록을 확인할 수 있게").
커넥터가 만드는 것은 **일반 MCP 서버**입니다. 관리 탭의 서버 목록에 같이 나타나고, 편집·끄기·삭제·도구별 정책도 같습니다
(어느 커넥터로 만들었는지는 Control 비공개 저장소 `mcp-connectors.json`에 서버 ID별로만 적어 둡니다).

- 찾아보기 탭 아래의 **GitHub MCP 레지스트리**(원격 서버 카탈로그)는 [mcp-registry.md](mcp-registry.md)에 따로 적었습니다.
- 구현: `apps/control/src/mcp-connectors.ts`, 카탈로그 정의 `packages/contracts/src/mcp-connectors.ts`
- 화면: `apps/web/src/mcp-connectors.tsx`(탭·검색·필터·카드·연결됨 목록·"+ 연결 추가하기"), `mcp-connector-modal.tsx`(팝업들),
  `mcp-connector-meta.ts`(카드 묶기·할 수 있는 것·상태), `mcp-connector-icons.tsx`(단순 SVG 아이콘), `mcp-server-parts.tsx`(서버 폼·관리),
  `ui-modal.tsx`(일반 모달: 앱 창 안 가운데, 좁은 창·휴대폰은 전체 화면 시트, Esc·×·배경 클릭, 포커스 가둠, 입력 중 닫기 확인), `connections.css`
- Google OAuth 미리 등록 클라이언트: `apps/control/src/mcp-oauth.ts`(`setPreset`)
- 테스트: `tests/integration/mcp-connectors.test.ts`, `mcp-servers-browser.test.ts`(실제 경로로 Google Workspace(gog) 연결 흐름),
  `mcp-connections-browser.test.ts`(가짜 API로 탭·검색·필터·모달·단계·연결됨·추가 메뉴), UI 감사 `tools-skills-mcp-*`

## 화면

- **탭** "연결 찾아보기 | 연결됨 (N) | 관리", 검색(이름·설명·연결 방식), 필터(카테고리: 생산성·클라우드·인프라·스마트홈·직접 추가 /
  연결 방식: OAuth 로그인·토큰·로컬 명령·내장), 오른쪽 **+ 연결 추가하기**(원격 MCP 서버(URL) · 로컬 명령(stdio) · 설정 파일에서 가져오기).
- **찾아보기**: 카테고리별 2열 카드(아이콘, 이름 + 출처, 한 줄 설명, "연결"/"관리"). 연결된 서비스는 아이콘에 초록 체크.
- **카드 → 팝업**: 왼쪽 = 서비스, "N개 유형 중 M개 연결됨", **연결 방식(유형) 목록**(카탈로그 variant). 오른쪽 = 서버가 없는 유형은 개요
  (설명, 할 수 있는 것, 준비물 상태) → "연결"이 아래 단계를 팝업 안에서 진행. 서버가 있는 유형은 연결 상태·도구와 정책·로그인/로그아웃·
  연결 시험·편집·연결 끊기(확인 한 번 더).
- **연결됨**: 모든 서버(카탈로그로 만든 것, 직접 추가, 가져옴) 한 줄씩: 상태(연결됨/로그인 필요/오류/꺼짐/시험 전), 아이콘, 서비스 이름 + 출처,
  연결 방식, 도구 수, 마지막 연결 시험, "관리"(같은 팝업). 같은 서비스의 서버가 둘 이상이면 "Google Workspace 2"처럼 번호.
  가져온 서버는 라벨("Claude Code · …"/"Codex · …", `importOne`)로 알아봅니다. 서버 API는 바꾸지 않았습니다.
- **관리**: 승인 대기, 프로젝트 `.mcp.json`, 서버 카드(편집·연결 테스트·켜기/끄기·도구별 정책), 다른 도구에서 가져오기, Google OAuth 클라이언트.

### 이름 (소유자 2026-12-19: "notion을 ntn으로 한다고 ntn이라는 명칭으로 부르지 않는 것처럼")

카드·연결됨 목록·팝업 제목은 **서비스 이름**만 씁니다. 그 서비스에 닿는 도구는 연결 방식(유형) 이름에만 나옵니다.

| 카탈로그 id (바꾸지 않음) | 보이는 이름 | 연결 방식 |
|---|---|---|
| `gog` | Google Workspace | gog CLI — 이 Mac에 로그인한 계정 · Google 캘린더 · 공식 원격 서버 (Google) |
| `google-calendar` | (카드 없음, `partOf: 'gog'`) | Google Workspace 팝업의 유형. 예전 "gog로 (간단)"은 `hidden` — 그것으로 만든 서버가 있을 때만 보임 |
| `afterglow` | Afterglow | Afterglow MCP — OAuth 로그인 · Afterglow MCP — 개인 액세스 토큰 |

Afterglow는 OpenStack을 관리하는 타사 커넥터이며 OpenStack 공식 MCP가 아닙니다. 기존 연결의 저장 라벨은 마이그레이션하지 않습니다.

저장된 서버 이름(`gog`, `notion`, `afterglow`, `apple-home`)과 도구 이름(`mcp__gog__…`)은 그대로입니다. 새로 만드는 서버의 라벨은
"<서비스> · <유형>"(예: "Google Workspace · gog CLI — 이 Mac에 로그인한 계정")이고, 이미 있는 서버의 라벨은 저장된 그대로입니다.

## 연결 단계

1. **방식 고르기** — 팝업 왼쪽 유형 목록에서 고릅니다(권장 표시). 아래 단계는 모두 팝업 안에서 진행합니다.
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
| Google Workspace | gog CLI (권장) | `gog mcp --account <계정> --no-input --wrap-untrusted --allow-tool=<서비스> …` | gog에 로그인한 계정 | gog 설치, `gog auth add <이메일>` |
| Google Workspace › Google 캘린더 | gog로 (숨김, 예전 서버만) | gog 서버에서 `--allow-tool=calendar`, 읽기 전용 | gog 계정 | 위와 같음. 도구는 일정 읽기(`calendar_events`) |
| | Google 공식 원격 | `https://calendarmcp.googleapis.com/mcp/v1` | Google OAuth (`calendar.readonly`, 쓰기 허용 시 `calendar`) | Google OAuth 클라이언트, Calendar API 사용 설정 |
| Google Cloud | gcloud MCP (권장) | `npx -y @google-cloud/gcloud-mcp` | 이 컴퓨터의 gcloud 로그인 | Google Cloud CLI 설치 + `gcloud auth login` |
| | BigQuery (원격) | `https://bigquery.googleapis.com/mcp` | Google OAuth (`bigquery`) | Google OAuth 클라이언트, BigQuery API |
| | Compute Engine (원격) | `https://compute.googleapis.com/mcp` | Google OAuth (`compute`) | Google OAuth 클라이언트, Compute Engine API |
| Google Home | 공식 원격 | `https://home.googleapis.com/mcp` | Google OAuth (`home.platform.v2`) | Google OAuth 클라이언트, Home API. Google Home Developers 조기 접근이 필요할 수 있음 |
| Afterglow | Afterglow MCP — OAuth (권장) | `<Afterglow 주소>/api/v1/mcp` | OAuth(동적 등록 시도) | Afterglow에서 MCP 서비스 켜기(`service_mcp_enabled`) |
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
4. MCP 서버 › **관리** 탭 › **Google OAuth 클라이언트**(또는 Google 원격 유형의 연결 단계 안)에 클라이언트 ID와 보안 비밀번호를 넣습니다.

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

## 신규 공급자 조사 (2026-12-24)

공급자 문서와 인증 없는 HTTP 요청을 대조했습니다. 원격 OAuth 후보는 `initialize`의 401, RFC 9728 보호 자원 문서와 RFC 8414 인가 서버 문서를 확인했습니다. `registration_endpoint`가 있어도 임의의 클라이언트를 받아 준다는 뜻은 아닙니다. 실서비스 등록·로그인·도구 실행은 하지 않았습니다.

| 공급자·공식 문서 | 주소·전송 | 등록 및 범위 | 제한·선택 |
|---|---|---|---|
| [Figma 원격](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) / [데스크톱](https://developers.figma.com/docs/figma-mcp-server/local-server-installation/) | `https://mcp.figma.com/mcp` / `http://127.0.0.1:3845/mcp` · HTTP | [원격 메타데이터](https://api.figma.com/.well-known/oauth-authorization-server)에 등록 URI와 `mcp:connect`가 있지만 승인 목록에 있는 클라이언트만 가능. 데스크톱은 별도 OAuth 없음 | AgentOS는 원격 연결을 제공하지 않음. 같은 컴퓨터의 Figma 앱, 유료 플랜의 Dev/Full 좌석, Dev Mode 필요. 캔버스 쓰기 불가 |
| [Sentry](https://mcp.sentry.dev/) | `https://mcp.sentry.dev/mcp` · HTTP | [동적 등록](https://mcp.sentry.dev/.well-known/oauth-authorization-server); `org:read`, `project:write`, `team:write`, `event:write`, `alerts:write`, `dashboard:read`, `dashboard:write`, `saved_query:read`, `saved_query:write` | 오류·성능을 읽고 이슈·프로젝트 관리 가능. 기존 계정 권한 적용 |
| [Supabase](https://supabase.com/docs/guides/ai-tools/mcp) | `https://mcp.supabase.com/mcp?read_only=true&project_ref=…` · HTTP | [동적 등록](https://api.supabase.com/.well-known/oauth-authorization-server), 기밀 클라이언트 방식. 읽기 전용 자원이 광고하는 `organizations:read`, `projects:read`, `database:read`, `analytics:read`, `secrets:read`, `edge_functions:read`, `environment:read`, `storage:read`만 요청 | 개발 프로젝트 한 개로 제한, 읽기 전용. 동의 화면에서 같은 조직을 선택 |
| [Linear](https://linear.app/docs/mcp) | `https://mcp.linear.app/mcp/readonly` · HTTP | [동적 등록](https://mcp.linear.app/.well-known/oauth-authorization-server); `read`만 요청 (메타데이터의 `write` 제외) | 이슈·프로젝트·댓글 읽기. 로그인 시 팀 제한 가능 |
| [Cloudflare](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/) | `https://mcp.cloudflare.com/mcp` · HTTP | [동적 등록](https://mcp.cloudflare.com/.well-known/oauth-authorization-server); 자원 광고 범위 `user:read account:read`, 동의 화면에서 API 권한 선택 | DNS·Workers·R2 등 계정 API; 코드 실행형 도구 포함, 이 커넥터의 도구는 자동 허용하지 않음 |
| [Stripe](https://docs.stripe.com/mcp) | `https://mcp.stripe.com/` · HTTP | [동적 등록](https://access.stripe.com/.well-known/oauth-authorization-server/mcp); `mcp` | 공개 미리보기, 계정/샌드박스별 권한, 14일 로그인; 결제 변경 도구가 있어 자동 허용하지 않음 |
| [Vercel](https://vercel.com/docs/agent-resources/vercel-mcp) | `https://mcp.vercel.com/` · HTTP | [인가 서버](https://vercel.com/.well-known/oauth-authorization-server)에 등록 URI가 있지만 공식 정책은 승인된 앱 또는 공개 HTTPS CIMD 요구; `openid` | 이 작업에서는 CIMD 게시 또는 앱 심사를 하지 않아 제외 |
| [GitHub](https://github.com/github/github-mcp-server) | `https://api.githubcopilot.com/mcp/` · HTTP | [인가 서버](https://github.com/.well-known/oauth-authorization-server/login/oauth)에 동적 등록 없음. 자원은 `repo`, `read:org`, `read:user`, `user:email`, `read:packages`, `write:packages`, `read:project`, `project`, `gist`, `notifications` 광고 | AgentOS의 호환 OAuth 앱 확인 없이 원격 OAuth 카드 제외; 공식 PAT 방식은 별도 |
| [Atlassian Rovo](https://support.atlassian.com/rovo/kb/fix-oauth-consent-block-for-atlassian-rovo-mcp-server-in-atlassian-cloud/) | `https://mcp.atlassian.com/v1/mcp` · HTTP | 401이나 보호 자원 헤더 없음, 해당 경로의 보호 자원 문서도 확인되지 않음 | Cloud 전용, 관리자가 콜백 URI를 승인해야 함. 등록·범위를 이 조사 방식으로 확정할 수 없어 제외 |
| [Google Workspace](https://developers.google.com/workspace/guides/configure-mcp-servers) | 각 제품의 `/mcp/v1self` (People은 `/mcp/v1`) · HTTP | [Google 인가 서버](https://accounts.google.com/.well-known/openid-configuration)에 동적 등록 없음. 웹 클라이언트 및 **AI 기반 에이전트** 설정 필요 | Google은 일부 인증 없는 JSON-RPC 요청에 HTTP 200을 반환; 제품별 보호 자원 문서를 별도 확인. 개인 모드 또는 관리자가 허용한 프로젝트 이용 |
| [Google Ads](https://developers.google.com/google-ads/api/docs/developer-toolkit/mcp-server) | `google-ads-mcp==0.0.7` · pipx/stdio | ADC (`adwords`, `cloud-platform`); 원격 클라이언트 등록 불필요 | Python 3.11+, 프로덕션 계정은 API 액세스 수준 필요. 개발자 토큰 2026-09-09 종료 |
| [AdSense Management API v2](https://developers.google.com/adsense/management) | `https://adsense.googleapis.com/v2` · REST, AgentOS 내장 MCP | 소유자 Google 웹 OAuth 클라이언트, `adsense.readonly` | 공식 MCP는 확인되지 않아 공식 API만 사용, 커뮤니티 프로세스 실행 안 함 |

Google Analytics와 Search Console은 다음 후보입니다.

### Google Workspace 제품과 범위 (2026-12-24)

호스트 뒤에 `/mcp/v1self`를 붙입니다(People만 `/mcp/v1`). 읽기 및 쓰기 범위에 공통 접두사 `https://www.googleapis.com/auth/`를 붙입니다. 쓰기를 고르면 해당 행의 읽기 범위는 유지하면서 쓰기 범위만 추가합니다. [Google 설정 및 범위 참조](https://developers.google.com/workspace/guides/configure-mcp-servers)

| 제품 | 호스트 | 기본 읽기 | 쓰기 선택 시 추가 |
|---|---|---|---|
| Gmail | `gmailmcp.googleapis.com` | `gmail.readonly` | `gmail.compose`, `gmail.modify` |
| Drive | `drivemcp.googleapis.com` | `drive.readonly` | `drive.file` |
| Docs | `docsmcp.googleapis.com` | `documents.readonly`, `drive.readonly` | `documents`, `drive.file` |
| Sheets | `sheetsmcp.googleapis.com` | `spreadsheets.readonly`, `drive.readonly` | `spreadsheets`, `drive.file` |
| Slides | `slidesmcp.googleapis.com` | `presentations.readonly`, `drive.readonly` | `presentations`, `drive.file` |
| Calendar | `calendarmcp.googleapis.com` | `calendar.calendarlist.readonly`, `calendar.events.readonly`, `calendar.events.freebusy` | `calendar.events` |
| Chat | `chatmcp.googleapis.com` | `chat.spaces.readonly`, `chat.memberships.readonly`, `chat.messages.readonly` | `chat.messages.create`, `chat.users.readstate`, `chat.users.spacesettings`, `chat.memberships`, `chat.messages.reactions.create`, `chat.spaces.create` |
| Tasks | `tasksmcp.googleapis.com` | `tasks.readonly` | `tasks` |
| People | `people.googleapis.com` | `directory.readonly`, `userinfo.profile`, `contacts.readonly` | 없음 |

### 새 연결 설정

- **Google Workspace**: 연결 카드의 **Workspace 제품 선택**에서 여러 제품을 한 번에 저장하세요. [Google 개인용 빠른 설정](https://developers.google.com/workspace/guides/configure-mcp-servers#quick-setup)에서 웹 OAuth 클라이언트의 **AI 기반 에이전트에 이 클라이언트 사용**을 켜고, 화면의 승인된 리디렉션 URI(`<AgentOS 주소>/api/mcp/oauth/callback`)를 그대로 넣으세요. 제품마다 로그인합니다. 쓰기는 필요한 제품에서만 선택하세요(변경 도구는 승인 필요). Chat 쓰기는 Cloud 프로젝트의 Chat 앱 구성도 필요합니다. 기존 gog·Calendar 서버는 그대로 관리합니다.
- **Google Ads**: Control이 실행되는 컴퓨터에 Python 3.11+, pipx, gcloud를 설치하고 Cloud 프로젝트에서 Google Ads API를 켭니다. `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/adwords,https://www.googleapis.com/auth/cloud-platform --client-id-file=PATH_TO_CLIENT_SECRET_JSON`을 실행합니다. 프로젝트 ID를 입력하고, 기본 위치가 아니면 출력된 ADC 파일 **경로**만 입력하세요. 관리자 계정을 통해 연결한다면 10자리 고객 ID도 넣으세요. ADC는 파일 존재·읽기 권한만 확인합니다. 수정 도구는 패키지의 읽기 전용 설정으로 끄며, Ads의 세 가지 읽기 도구 외에는 AgentOS에서도 자동 승인할 수 없습니다.
- **AdSense**: 소유자 Google 클라이언트 프로젝트에서 AdSense Management API를 켜고 조회 권한이 있는 계정으로 로그인하세요. Control 내부의 메모리 MCP 전송을 사용해 별도 포트·프로세스·토큰 전달 경로를 만들지 않습니다. 기존 로그인 흐름·저장소를 쓰고 Google 인가 및 토큰 URL을 고정합니다. Control이 토큰을 갱신해 공식 REST URL에만 헤더로 보냅니다. 401은 한 번 갱신하고, 403은 접근 권한 안내만 표시합니다.
- **CLI**: `agentos mcp connectors list [검색어]`는 상태와 복사할 콜백 주소를 보여 줍니다. `info ID`에서 설명·필드를 읽고 `check ID 방식`, `add ID 방식`, `workspace gmail drive:write people`, `login 서버UUID`, `test 서버UUID`를 사용하세요. Google 클라이언트는 웹에서 설정하거나 `agentos mcp connectors google-client < client.json`으로 Google 웹 클라이언트 JSON을 읽혀 한 번 설정합니다(ADC 파일 아님, 비밀값은 명령 인자에 넣지 않음). 로그인 URL은 소유자 세션이 열린 브라우저에서 사용하세요.

See [Google Colab](mcp-colab.md) for the separately scoped inbound connector, its manual user OAuth/ADC setup, and its single-use approvals.
