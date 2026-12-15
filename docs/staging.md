# 스테이징(개발) Mac: dev-mac

운영 Mac(owner Mac mini)은 **배포 서비스**, `dev-mac`는 **개발(스테이징) 서비스**입니다. 바뀐 소스는 먼저 dev-mac에 배포해 실제로 뜨는지
(`/health/ready`, 선택 테스트) 확인하고, 통과한 **바로 그 트리**만 `scripts/promote.sh push`로 dev 브랜치에, 안정되면 `promote.sh tag`로 태그를 올립니다.
운영은 그 태그를 보고 스스로 갱신합니다 — 전체 흐름·롤백·운영 전환 순서는 [release.md](release.md) A부. dev-mac의 AgentOS는 데이터·소유자·모델 연결이
운영과 완전히 따로입니다.

## dev-mac에 설치된 것

| 무엇 | 어디 |
|---|---|
| Node 24.22.1 (공식 tarball, SHA-256 `89c68259…` = 운영과 같은 파일) | `~/Library/Application Support/AgentOS/runtime/node/node-v24.22.1-darwin-arm64/` |
| pnpm 12.16.1 (corepack, `COREPACK_HOME`) | `~/Library/Application Support/AgentOS/runtime/corepack/` |
| Rust (rustup 사용자 설치, stable, PATH는 건드리지 않음) | `~/.cargo`, `~/.rustup` |
| 소스 (git 아님, 배포 스크립트가 통째로 교체) | `~/code/agent-os-dev` (직전 판 `~/code/agent-os-dev.prev`) |
| 데이터 홈 (기본 위치) | `~/Library/Application Support/AgentOS` (`private/`, `vault/`) |
| 서비스 | `~/Library/LaunchAgents/ai.agent-os.control.plist` — Control `127.0.0.1:4310` |
| 터미널 도구 | `~/.local/bin/agentos` → `~/code/agent-os-dev/scripts/bin/agentos` |

LaunchAgent는 운영과 같은 형식(`node --import tsx/loader scripts/agent-os.ts up --foreground --home …`)이고 다른 점은 두 가지입니다.

- `EnvironmentVariables.AGENT_OS_SANDBOX_GATEWAY=off` — OpenShell 샌드박스 게이트웨이를 띄우지 않습니다(Main 샌드박스 실행·옛 Docker 런타임 꺼짐).
  dev-mac의 Docker Desktop(다른 저장소의 GitHub 러너도 씀)에 컨테이너를 만들지 않기 위해서입니다.
- `PATH`에 `/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin` — **macOS에서는 Docker CLI가 반드시 있어야** 합니다.
  `scripts/services.ts`의 `dockerEngineAvailable()`이 darwin에서 늘 true라서 감독 프로세스가 `docker compose config`를 돌리고, CLI가 없으면
  `spawn docker ENOENT`로 Control이 뜨지 않습니다(2026-12-15 dev-mac에서 확인). 이미지도 컨테이너도 만들지 않고 compose 파일 확인만 합니다.

Discord·Telegram·Slack 토큰, 모델 연결, API 키는 넣지 않았습니다(운영 봇과 충돌하지 않게). 필요하면 소유자가 dev-mac 웹 콘솔에서 따로 넣습니다.

## 처음 설치 (다시 만들 때)

dev-mac에서, sudo 없이:

```sh
R="$HOME/Library/Application Support/AgentOS/runtime/node"; mkdir -p "$R"; cd "$R"
curl -fsSLO https://nodejs.org/dist/v24.22.1/node-v24.22.1-darwin-arm64.tar.gz
curl -fsSL https://nodejs.org/dist/v24.22.1/SHASUMS256.txt | grep ' node-v24.22.1-darwin-arm64.tar.gz$' | shasum -a 256 -c -
tar xzf node-v24.22.1-darwin-arm64.tar.gz
curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal
```

소스는 이 Mac에서 `scripts/deploy-staging.sh`가 보냅니다. 서비스가 아직 없으면 그 배포는 `start` 단계에서 멈추므로, 첫 번째만 dev-mac에서 손으로:

```sh
export PATH="$HOME/Library/Application Support/AgentOS/runtime/node/node-v24.22.1-darwin-arm64/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export AGENT_OS_SANDBOX_GATEWAY=off; cd ~/code/agent-os-dev
node --import ./node_modules/tsx/dist/loader.mjs scripts/agent-os.ts setup --vault "$HOME/Library/Application Support/AgentOS/vault" </dev/null
node --import ./node_modules/tsx/dist/loader.mjs scripts/agent-os.ts install-cli
# LaunchAgent: 운영 plist와 같은 내용 + 위 두 가지 차이로 ~/Library/LaunchAgents/ai.agent-os.control.plist 작성 후
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.agent-os.control.plist
```

(`agent-os install-service`는 PATH만 넣고 `AGENT_OS_SANDBOX_GATEWAY`를 넣지 않아 plist를 직접 썼습니다.)

## 배포: `scripts/deploy-staging.sh`

이 Mac에서:

```sh
scripts/deploy-staging.sh                       # dev-mac로, 이 작업 사본을
scripts/deploy-staging.sh dev-mac /path/to/tree --tests "tests/integration/a.test.ts tests/integration/b.test.ts"
scripts/deploy-staging.sh --no-rollback         # 실패해도 그대로 두고 dev-mac에서 살펴볼 때
W="$HOME/Library/Application Support/AgentOS/native-workspace/agentos-next"         # 작업 사본 (git 아님)
scripts/deploy-staging.sh dev-mac "$W" --tests "…" | tail -n 1 > /tmp/dev-mac-result.json   # promote.sh push에 넘길 결과 남기기
scripts/deploy-staging.sh --hash-only --source "$W"                                  # 배포 없이 해시만 (promote가 같은 코드를 씀)
```

| 옵션 | 기본 | 뜻 |
|---|---|---|
| `REMOTE` | `dev-mac` | ssh 별칭 (`BatchMode`, 키 인증) |
| `SOURCE` / `--source DIR` | 스크립트가 있는 소스 트리 | 보낼 트리 |
| `--tests "…"` | 없음 | 배포 뒤 dev-mac에서 `pnpm exec vitest run …` |
| `--no-rollback` | 끔 | 실패해도 직전 판으로 되돌리지 않음 |
| `--remote-dir` | `code/agent-os-dev` | 원격 HOME 기준 상대 또는 절대 경로 |
| `--base DIR\|none` | `~/code/agent-os` | SOURCE에 `vendor/`, `infra/host-tools/.cargo/config.toml`, `.gitignore`, `.dockerignore`가 없을 때만 여기서 채움 (작업 사본에는 없음). `.gitignore`·`.dockerignore`는 빌드에 필요 없지만 promote된 트리가 dev에서 그 파일을 지우지 않게 2026-12-15에 추가 — 그래서 같은 작업 사본이라도 이 날 전후의 `sourceHash`는 다릅니다 |
| `--hash-only` | — | 배포하지 않고 `{"sourceHash","filledFromBase","source"}`만 출력 (ssh 없음) |
| `--export DIR` | — | 배포하지 않고 보낼 트리 그대로를 비어 있는 DIR에 풀고 해시 출력. 푸는 동안 SOURCE가 바뀌면 거부(코드 3). `promote.sh push`가 씀 |
| `--health-timeout` | 180 | `/health/ready` 200을 기다리는 최대 초 |
| `--min-free-gb` | 20 | dev-mac 디스크 여유가 이보다 적으면 아무것도 바꾸지 않고 멈춤 |

단계(ssh 한 번, tar가 표준 입력): `disk` → `receive`(`<dir>.new-<id>`에 풀기; node_modules·dist·target·.build·.git 등은 보내지 않음) →
`install`(pnpm-lock.yaml이 같으면 돌던 판의 node_modules를 APFS 복제, 다르면 `pnpm install --frozen-lockfile`) → `build`(웹 빌드는 늘;
Rust 도우미(host-bridge·host-pty·metrics)와 VZ 실행기는 원본(`infra/host-tools`, `infra/vz`, `scripts/build-*.ts`)이 바뀐 때만 다시, 아니면 `.build/` 복제) →
`stop`(돌던 판의 코드로 `agent-os down`; 진행 중 작업이 있으면 거부하고 아무것도 안 바꿈) → `swap`(`<dir>`→`<dir>.prev`, 새 폴더→`<dir>`) →
`start`(`launchctl kickstart -k`로 새 감독 코드, 그다음 `agent-os up`) → `health` → `tests`(선택).
`swap` 뒤 실패는 `<dir>.prev`를 되돌려 놓고(실패한 판은 `<dir>.failed`) 다시 띄워 헬스를 확인합니다. 동시에 둘은 못 돌립니다(`<dir>.deploy-lock`).

stdout 마지막 줄은 JSON 한 줄입니다(진행 로그는 stderr):

```json
{"ok":true,"remote":"dev-mac","dir":"code/agent-os-dev","at":"2026-12-15T01:02:03Z","sourceHash":"7c2e…","previousHash":"unknown","filledFromBase":["vendor","infra/host-tools/.cargo/config.toml"],
 "durationSec":50,"stages":{"disk":0,"receive":0,"install":20,"build":2,"stop":3,"swap":0,"start":8,"health":0,"tests":16},
 "install":"cloned","helpers":{"rust":"cloned","vz":"cloned"},"health":"ready","healthCode":200,"tests":"passed","testSpec":"tests/integration/…",
 "failedStage":null,"error":null,"rolledBack":false,"rollbackHealth":null,"freeGb":56}
```

`sourceHash`는 보낸 파일들(채운 것 포함)의 SHA-256 목록의 해시이고 dev-mac의 `<dir>/.staging-deploy.json`에 남습니다. 종료 코드는 `ok`일 때만 0.
`at`(끝난 시각, UTC)과 `testSpec`(`--tests` 값)은 2026-12-15에 추가했고 `promote.sh push`가 dev 커밋의 `Neo-Verified-*` 기록에 씁니다.

## dev-mac 다음: `scripts/promote.sh`

```sh
scripts/promote.sh push --source "$W" --staging-result /tmp/dev-mac-result.json [--dry-run] [--allow-deletions]
scripts/promote.sh tag v0.1.1 [--dry-run]
```

`push`는 결과 JSON이 `ok:true`이고 그 `sourceHash`가 지금 작업 사본의 해시(같은 `--base`)와 같을 때만 그 트리를 `sync-dev-branch.sh`로 dev에 올립니다.
다르면 "dev-mac에서 검증한 트리가 아닙니다"로 거부하니 **배포 뒤 작업 사본을 고쳤으면 다시 배포**하세요. 검사 목록·태그 규칙은 [release.md](release.md) A2–A4.

테스트: `tests/integration/deploy-staging.test.ts`가 `DEPLOY_STAGING_LOCAL=1`(ssh 대신 로컬 bash, 가짜 pnpm·서비스·헬스 서버)로 교체·복제·롤백·
`--no-rollback`·디스크 부족·`--base` 채우기·JSON을 확인합니다. 로컬 모드는 `STAGING_SERVICE_STOP/START`, `STAGING_HEALTH_URL`, `STAGING_PNPM`과
절대 경로 `--remote-dir`이 없으면 거부합니다(이 Mac의 실제 LaunchAgent·4310에 닿지 않게).

## 첫 소유자 등록 (소유자가 직접)

dev-mac의 Control은 요청 Host가 정확히 `127.0.0.1:4310`이어야 API를 받습니다(`auth.ts`의 boundary). 이 Mac은 4310을 운영이 쓰므로
`ssh -L 14310:127.0.0.1:4310 dev-mac`로는 화면(HTML·자산)만 열리고 API는 `403 Unexpected request host`입니다. 방법:

1. **터미널(권장):** `ssh -t dev-mac '~/.local/bin/agentos owner bootstrap'` — 아이디·이름·비밀번호를 묻고 `private/bootstrap-secret`으로 확인합니다.
2. **브라우저:** 4310이 비어 있는 다른 기기에서 `ssh -L 4310:127.0.0.1:4310 dev-mac` 후 `http://127.0.0.1:4310`, 또는 화면 공유로 dev-mac의 브라우저에서.
   로그인도 같은 이유로 이 두 방법 중 하나로 합니다.

## 운영 업그레이드 전에 dev-mac를 거치게 하기

2026-12-15 소유자 결정으로 **운영은 태그 릴리스로만** 갱신하고, 태그는 dev-mac 검증 기록(`Neo-Verified-Source`)이 있는 dev 커밋에만 붙입니다
([release.md](release.md) A부). 그래서 예전에 적어 둔 설계(에이전트 제안마다 `staging` 상태를 두고 승인 전에 dev-mac를 돌리는 방식)는 만들지 않았습니다.
운영에 직접 제안·적용하는 `agentos_upgrade propose`는 긴급 수정용으로만 남습니다(release.md A7). 운영의 릴리스 감시가 태그의 dev-mac 기록을 검사하게
하는 것은 선택 사항으로 남겨 두었습니다(release.md A3).

주의: dev-mac DB는 비어 있어 마이그레이션은 "빈 DB에 적용됨"까지만 검증됩니다. 마이그레이션이 든 릴리스는 운영에서 자동 적용되지 않고 "직접 설치 필요"가 됩니다.
