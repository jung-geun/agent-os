# Agent Vault: AgentOS가 관리하는 스킬 번들

Agent Vault는 모든 에이전트의 기본 기억·지식 저장소이고, 실체는 외부 스킬 저장소
[`jung-geun/agent-vault`](https://github.com/jung-geun/agent-vault)(패키지 `agent-vault-skill`)입니다. AgentOS는 그
MCP 서버(`bin/vault-mcp.mjs`)를 Control의 자식 프로세스로 띄워 도구를 부릅니다(`apps/control/src/native-memory.ts`).
그래프와 외부 vault 가져오기는 [agent-vault-graph-and-import.md](agent-vault-graph-and-import.md)를 보세요.

## 번들 위치

Control은 시작할 때(정확히는 Agent Vault 플러그인이 켜질 때) 다음 순서로 번들을 찾습니다.

1. `AGENTOS_VAULT_BUNDLE` (개발·테스트용)
2. `<AgentOS 홈>/tools/agent-vault` — **AgentOS가 관리하는 위치**
3. `~/.agents/skills/agent-vault` (스킬 설치 도구로 설치한 사본)

vault 데이터는 번들과 따로 `<홈>/native-agent/vault`(HOME은 `native-agent/vault-home`)에 있어 번들을 바꿔도 그대로입니다.

## 작업 기록(저널)

메인 대화 실행이 끝나면 Vault에 **요청·결과·남은 일** 세 줄만 남깁니다. 자동 안내, 붙여 넣은 도구 결과와
출력 블록은 빼며, 새 소식 없이 끝난 시스템 깨우기는 기록하지 않습니다. 대화 원문은 대화 이력에서 볼 수 있습니다.

**Agent Vault › 작업 기록(저널)**에서 자동 기록의 **미처리·완료·무시·폐기** 분류와 일일 점검 결과(최근 250건까지)를
확인할 수 있습니다. 구형 자동 깨우기 잡음은 기본 목록과 자동 회상에서 제외되며 **보관만**에서 원본을 열 수 있습니다.
보관은 AgentOS의 논리적 분류이므로 Vault 원본이나 `memory:` 참조는 바뀌지 않습니다. 소유자 작성 기록과 가져온 기록은 정리하지 않습니다.
이 점검은 상태 탭의 선택 기능인 ‘기억 정리’와 별개입니다.

## 설치·업데이트 (`apps/control/src/agent-vault-updater.ts`)

스킬 자체의 `vault-cli update`는 OMP·Universal 전역/로컬 설치만 찾기 때문에 AgentOS 폴더에서는
"No Agent Vault bundle is installed for the global scope"로 거절합니다. 그래서 AgentOS가 같은 원칙(이름·버전 확인,
새 서버를 임시 vault에서 먼저 띄워 보기)으로 직접 관리합니다. 번들이 없을 때의 첫 설치도 같은 경로입니다.

1. **받기**: `codeload.github.com/<repo>/tar.gz/refs/tags/<tag>` (20 MiB·2분 상한). 공식 체크섬이 없어서 GitHub API로 태그가
   가리키는 커밋을 읽고, `git archive`가 아카이브 pax 머리글에 남긴 `comment=<커밋>`과 같아야 합니다. sha256·크기·커밋은
   `tools/agent-vault/.agentos-managed.json`과 작업 기록에 남습니다. 로컬 `--archive 파일`·`--from 폴더`도 됩니다.
2. **검사**: 풀기 전에 tar 목록을 읽어 최상위 폴더 하나, 일반 파일·폴더만, 절대 경로·`..` 없음, 4000개·100 MiB 이하.
   `tools/` 안의 임시 폴더에 풀고(같은 파일 시스템이라 교체가 rename) `package.json` 이름 `agent-vault-skill`·버전,
   `bin/vault-mcp.mjs`·`bin/vault-cli.mjs`를 확인합니다. 런타임 의존성이 생기면 AgentOS 런타임 npm으로
   `install --omit=dev --ignore-scripts`(5분 상한) — 1.5.0까지는 의존성이 없습니다.
3. **시험**: 새 번들의 MCP 서버를 임시 vault·HOME으로 띄워 `initialize`(보고 버전 일치), `project_create`, `project_list`.
4. **교체**: 살아 있는 vault 클라이언트를 멈춥니다(새 호출은 기다리고, 진행 중 호출은 최대 60초 끝날 때까지 기다림 — 못 끝나면
   아무것도 바꾸지 않음). 기존 폴더 → `tools/agent-vault.backup-<버전>`, 새 폴더 → `tools/agent-vault`, 클라이언트 재개.
   다음 호출이 새 번들로 MCP 서버를 다시 띄웁니다.
5. **확인**: 그 클라이언트로 `project_list`가 성공하고 새 버전을 보고해야 합니다. 아니면 이전 폴더를 되돌립니다(`rolled-back`).
6. 이전 번들은 최근 **2개**만 남깁니다. **되돌리기**는 가장 최근 백업을 같은 방식으로 교체합니다.

번들 교체와 "임베딩 다시 만들기"는 서로 기다립니다(동시에 하지 않음). Control 재시작으로 끊긴 작업은 "실패"로 기록됩니다.

### 버전 확인과 자동 업데이트

- 최신 릴리스(`/releases/latest`)는 하루 한 번만 묻고 결과를 `private/agent-vault-update.json`에 캐시합니다. 실패는 기록만 합니다.
- 설정 `agentVault.autoUpdate`(소유자 전용): `notify`(기본, 새 버전마다 한 번 소유자에게 알림) · `apply`(확인·시험 후 자동 설치,
  실패하면 이전 번들 유지하고 알림) · `off`. 번들이 아예 없으면 자동으로 설치하지 않습니다. 세대 모드에서는 리더만 확인합니다.
- 에이전트용 도구는 없습니다. 에이전트는 `agentos_settings`로 이 설정을 바꾸자고 제안할 수만 있습니다(소유자 전용 설정).

### 어디서 누르나

- **웹**: Agent Vault 앱 › 상태 탭 › **Agent Vault 업데이트** — 설치/사용 중/최신 버전, "지금 확인", "<버전>(으)로 업데이트"
  (없으면 "최신 버전 설치", 손으로 복사한 번들이면 "검증된 릴리스로 다시 설치"), "되돌리기", 자동 업데이트 선택, 진행 단계.
- **터미널**: `agentos vault status [--check] [--json]`, `agentos vault update [--tag v1.5.0] [--from 폴더|--archive 파일]
  [--reinstall] [--allow-downgrade]`, `agentos vault rollback`. Control이 응답하면 Control을 통해(클라이언트를 멈추고 교체),
  응답하지 않거나 Agent Vault 플러그인이 꺼져 있으면 파일을 직접 바꿉니다(다음 시작 때 사용).
- HTTP(모두 에이전트 `deny`): `GET /api/agent-vault/update`, `POST …/update/check|apply|rollback`, `PUT …/update/settings`,
  CLI 전용 `GET /api/cli/agent-vault`, `POST /api/cli/agent-vault/update|rollback`.

번들이 없던 상태에서 Control이 켜져 있을 때 설치하면, 플러그인이 vault 없이 시작했으므로 Agent Vault 플러그인을 껐다
켜거나 Control을 다시 시작해야 연결됩니다(상태에 표시).

## 1.4 / 1.5 연동 (`apps/control/src/agent-vault-maintenance.ts`)

1.3.1 → 1.5.0 사이 MCP 도구 이름·인자·출력 중 AgentOS가 쓰는 것은 바뀌지 않았습니다. 바뀐 것은 `tidy`에 `wiki`·`project`
인자 추가(1.4.0), `diagnose`에 `vectors`·`wiki` 점검 추가, 내부 검색 방식뿐입니다.

- **임베딩 상태**: 상태 탭에 `stats.embedding`(설정 auto/off/http, 감지된 엔드포인트·모델, 벡터가 있는 활성 기억 비율 —
  기본 프로젝트+전역)과 `diagnose`의 저장 벡터 요약. 점검 목록에 스킬이 제안한 조치(`fix`)도 보입니다.
- **임베딩 다시 만들기**(소유자, 백그라운드, 진행 표시): 전역과 모든 프로젝트에 `vault-cli memory embed --limit 5000`을
  MCP와 같은 vault·HOME으로 실행합니다. 1.4.0부터 `auto` 검색은 범위 안 **모든** 활성 지식에 벡터가 있어야 임베딩 순위를
  쓰고 아니면 최근 500개 문자 유사도로 찾기 때문에, 1.3.x에서 올린 뒤 한 번 실행하는 것이 좋습니다. 1.5.0에서 auto가 다른
  모델을 고르면 이전 벡터는 쓰이지 않으니 다시 만들고, 정리는 `vault-cli memory vectors --prune --model <이전 모델>`.
  임베딩 서버(Ollama·LM Studio·Core AI)가 없으면 이유를 보여 주고 실패합니다.
- **위키 점검**: MCP `tidy`의 `wiki`(보고만, 노트는 안 고침)를 소유자가 실행하고 마지막 결과를 점검 영역에 보여 줍니다.
- **Neural Engine 임베딩 서버**(1.5.0 `integrations/coreai-embed`, macOS 27+ Apple silicon, `127.0.0.1:11435`): AgentOS는
  설치하지 않고, 해당 Mac이면 안내만 합니다(`install.sh` 경로, Hugging Face `google/embeddinggemma-2` 권한 필요). 쓰는 중이면
  전력은 작업 관리자 GPU 탭의 Neural Engine 그래프(0.1.26)에서 볼 수 있다고 알려 줍니다.
- HTTP(에이전트 `deny`): `GET /api/agent-vault/embed`, `POST …/embed/run`, `GET /api/agent-vault/wiki-lint`, `POST …/wiki-lint/run`.

## 테스트

- `tests/integration/agent-vault-updater.test.ts`: 이 컴퓨터에 설치된 더 오래된 번들의 **복사본**(없으면 v1.3.1 아카이브)을
  임시 홈에서 실제 v1.5.0 아카이브로 업데이트(사용 중 검색 보호, 데이터 유지, 재연결), 손상 아카이브·다른 커밋·시작 안 되는
  번들 거절, 재연결 실패 시 되돌림, 백업 2개, 되돌리기, 새 설치, 하루 1회 확인 캐시, 클라이언트 멈춤/재개.
  아카이브는 한 번 받아 `$AGENTOS_TEST_CACHE`(기본 `<tmp>/agentos-test-cache`)에 캐시하고, 네트워크도 캐시도 없으면 건너뜁니다
  (`AGENTOS_VAULT_ARCHIVE_1_5_0=<파일>`로 지정 가능).
- `tests/integration/agent-vault-maintenance.test.ts`: 임베딩 작업·위키 점검·Neural Engine 안내·설정 행(대역 클라이언트).
- 기존 스위트를 특정 번들로: `AGENTOS_VAULT_BUNDLE=<풀어 둔 1.5.0 폴더> vitest run tests/integration/agent-vault-*.test.ts …`.
