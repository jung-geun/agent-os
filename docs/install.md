**한국어** | [English](install.en.md)

# AgentOS 설치와 업데이트 (npm 패키지 — macOS 네이티브 · Linux 네이티브)

macOS 네이티브와 Linux 네이티브 에디션([editions.md](editions.md))은 **npm 패키지**로 설치하고 `agentos update`로 업데이트합니다.
AgentOS OS(bootc 이미지)는 이미지로 업데이트하므로 이 문서와 관계없습니다. 소스 체크아웃 설치(개발용)는 맨 아래 "소스 설치"를 보세요.

> **npm에 게시되기 전에도** GitHub 릴리스 번들로 같은 구조(`<홈>/releases` + `current`)를 설치할 수 있습니다: README "바로 설치",
> [release.md](release.md) "C. GitHub 릴리스 번들" (`curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh`).
>
> 패키지 이름은 `@agentos-ai/agentos`(가칭)입니다. 아직 npm에 게시되지 않았습니다 — [release.md](release.md) "소유자가 할 일".
> 이름은 `packages/contracts/src/npm-package.ts`의 `PACKAGE_NAME` 하나로 바뀝니다.

## 1. 준비

- **Node 24.22.1 이상 24.x** (`node -v`). macOS: nodejs.org 설치본, nvm, Homebrew `node@24`. Linux: Fedora `sudo dnf install nodejs24`,
  Ubuntu/Debian NodeSource, 또는 nodejs.org의 linux-x64/linux-arm64 tarball.
- **sudo 없이** 쓰는 npm 전역 폴더. `npm config get prefix`가 `/usr/local`처럼 root 소유면 사용자 폴더로 바꿉니다:
  `npm config set prefix ~/.npm-global` 후 `export PATH="$HOME/.npm-global/bin:$PATH"`(셸 설정에 추가). nvm/fnm/volta는 이미 사용자 폴더입니다.
  (Claude Code와 같은 이유: sudo로 설치하면 업데이트도 sudo가 필요해지고, AgentOS는 사용자별 설치라 root를 거부합니다.)
- 지원 플랫폼: macOS Apple Silicon(darwin-arm64), Linux arm64, Linux x64. 다른 플랫폼은 설치는 되지만 네이티브 도우미가 없어 `agentos doctor`가 안내합니다.

## 2. 설치

```sh
npm install -g @agentos-ai/agentos --ignore-scripts   # 또는: npx @agentos-ai/agentos install
agentos setup --install-service                      # 첫 설치: 릴리스·current 링크·네이티브 도우미·설정·자동 시작
agentos doctor                                       # 확인
```

- 패키지는 **설치 스크립트(postinstall)를 쓰지 않습니다.** npm 12는 설치 스크립트를 기본으로 막고, 설치 스크립트는 설치하는 사람의
  권한으로 아무 코드나 돌리기 때문입니다(OpenClaw 문서의 npm 12 문제). `--ignore-scripts`는 의존성의 스크립트도 막습니다(지금의 pnpm
  설치도 openclaw 등의 빌드 스크립트를 막습니다). 첫 실행 작업은 `agentos setup`이 합니다.
- `agentos setup` 옵션: `--vault PATH`(기본 `<홈>/vault`), `--port N`(Control, 기본 4310), `--gateway-port N`, `--mem0-port N`(한 기계에 AgentOS를
  둘 돌릴 때), `--install-service`(로그인 시 자동 시작), `--registry URL`(사설 레지스트리), `--link-cli`(npx로 설치해 `agentos`가 PATH에 없을 때
  `~/.local/bin/agentos` 실행기), `--provider openai|anthropic --key-file FILE`.
- 설치 후 웹 콘솔(`http://127.0.0.1:4310`)에서 소유자를 등록하고 모델을 고릅니다.

### 설치되는 곳

데이터 홈은 소스 설치와 같습니다 — macOS `~/Library/Application Support/AgentOS`, Linux `$XDG_DATA_HOME/agentos`(기본 `~/.local/share/agentos`),
`AGENT_OS_HOME` 또는 `--home`으로 바꿀 수 있습니다.

```
<홈>/
  private/               설정·비밀·DB(agent-os.db)·로그 — 업데이트가 건드리지 않음 (update-backups/: 업데이트 직전 DB 스냅샷)
  vault/, library/, …     데이터 — 업데이트가 건드리지 않음
  releases/<버전>/        버전별 코드 (npm 전역 prefix 구조: lib/node_modules/@agentos-ai/agentos)
  current -> releases/<버전>/lib/node_modules/@agentos-ai/agentos
  rescue/                실행 파일이 망가져도 쓰는 복구 코드와 로그
  update/                state.json(현재·이전·마지막 결과), check.json(Control의 확인 결과), cache/(받은 tarball), update.lock
```

- **서비스(LaunchAgent `ai.agent-os.control` / systemd 사용자 유닛 `agentos.service`)는 `<홈>/current`만 가리킵니다.** 업데이트는 링크만
  바꾸고 서비스 정의는 그대로입니다(`scripts/install-root.ts`: 활성 릴리스는 자기 경로를 `<홈>/current`로 부름).
- `npm i -g`로 깔린 전역 패키지는 **부트스트랩일 뿐**입니다. `agentos` 명령은 `<홈>/current`가 있으면 그 릴리스로 넘깁니다. 그래서 전역
  패키지를 `npm i -g`로 바꿔도 돌고 있는 서비스는 깨지지 않습니다(npm은 제자리에서 지우고 쓰므로 실행 중 프로그램이 깨질 수 있음 — Claude Code 문서).
  새 버전 적용은 언제나 `agentos update`로 하세요.
- 네이티브 도우미(host-bridge, host-pty, macOS VZ 실행기·센서, Linux exec 샌드박스)는 플랫폼 패키지 `@agentos-ai/agentos-<os>-<arch>`
  (optionalDependencies, Claude Code·Codex 방식)에 들어 있고, `agentos setup`/`agentos update`가 `<릴리스>/.build/`에 소유자 전용(0700)으로
  복사합니다. 플랫폼 패키지 manifest의 해시와 다르면 복사하지 않습니다.

## 3. 업데이트

업데이트와 (예전의) "AgentOS 업그레이드"는 **설정 › 업데이트** 한 화면입니다: **새 버전 확인 → 변경 내용 보기 → 골라서 적용**, 그리고
**이전 버전으로 되돌리기**. 터미널·TUI(`/update`)도 같은 동작입니다(`/agent-settings/upgrades`는 이 화면으로 넘어갑니다).

```sh
agentos update check              # 새 버전이 있는지만 (= --check)
agentos update list [--json]      # 설치할 수 있는 릴리스와 변경 내용, 보관된 릴리스
agentos update                    # 채널 최신을 받아서 적용 (터미널이면 확인을 묻습니다; 스크립트에서는 --yes)
agentos update apply --version X  # 고른 버전으로 (내리기 포함; 보관된 릴리스면 내려받지 않음)
agentos update rollback           # 바로 전 릴리스로 되돌리기 (= --rollback; --version X 로 보관된 다른 버전)
agentos update status             # 현재·이전 버전, 채널, 자동 업데이트 설정, 마지막 확인과 결과, 서비스 정의
```

`agentos update`가 하는 일 (실패하면 그 자리에서 멈추고, 전환 뒤 실패면 자동으로 되돌립니다):

1. 레지스트리에서 채널의 dist-tag를 읽습니다(stable → `latest`, beta → `beta`). `--version X`로 특정 버전(내리기 포함).
2. tarball을 받아 레지스트리의 `integrity`(sha512)·`shasum`과 비교합니다. 다르면 버립니다.
3. `npm install -g --prefix <홈>/releases/<버전>.staging-… <tarball> --ignore-scripts --omit=dev`로 **돌고 있는 릴리스 옆에** 설치합니다.
4. `manifest.json`(모든 파일의 sha256, package.json 해시)을 검사하고, 워크스페이스 링크와 네이티브 도우미를 준비하고, **새 릴리스가 스스로**
   `agentos package verify`(의존성 로드, manifest, 설치 방식)를 돌립니다. 여기까지 서비스는 그대로입니다.
5. 서비스가 돌고 있으면 **지금 릴리스의** `agentos down`으로 멈춥니다(진행 중인 격리 작업이 있으면 거부 — 아무것도 바뀌지 않음).
6. DB 스냅샷: `private/agent-os.db`(+wal/shm)를 `private/update-backups/<시각>-<이전버전>/`에 복사(최근 3개).
7. `<홈>/current`를 새 릴리스로 원자 교체(새 링크를 만들어 rename).
8. LaunchAgent/systemd 유닛이 있으면 재시작(`launchctl kickstart -k` / `systemctl --user restart`), 새 릴리스의 `agentos up`.
9. `/health/ready`를 기다립니다(기본 180초, `--health-timeout`).
10. 실패하면: 새 버전 정지 → 새 버전이 DB를 바꿨으면 스냅샷 복원(바뀐 DB는 스냅샷 폴더의 `after-failed-update/`에 보관) → current를 이전
    릴리스로 → 이전 버전 시작·헬스 확인. 그 버전은 "되돌림" 횟수가 기록되고, 두 번 되돌려진 버전은 자동으로는 다시 고르지 않습니다(OpenClaw 방식).
11. 기본으로 현재와 마지막으로 정상 실행된 이전 릴리스만 남깁니다. 드레이닝 중인 세대가 쓰는 릴리스는 그 세대 종료 뒤 정리합니다.
    오래된 스테이징과 더 이상 필요 없는 다운로드도 `<홈>/releases`, `<홈>/update/cache` 안에서만 정리합니다.

서비스가 꺼져 있으면 5·8·9단계 없이 링크만 바꾸고 "다음 `agentos up`부터 적용"이라고 알려 줍니다. 새 버전은 실제로 준비 상태를 통과해야 정상 실행 기록에 들어갑니다.

### 진행 상황

`agentos update`는 단계마다 `<홈>/update/progress.json`(0600)을 고쳐 씁니다(`apps/control/src/update-progress.ts`). 자동 업데이트, 화면,
터미널 중 어디서 시작했든 같은 파일이고, Control이 재시작되거나 세대가 바뀌어도 이어집니다. 보여 주기만 하는 파일이라 업데이트의 검사·헬스 확인·되돌리기는
이 파일을 읽지 않고, 쓰지 못해도 업데이트는 계속됩니다.

| 단계 | 언제 |
|---|---|
| 확인 → 다운로드 → 무결성 검사 → 설치 · 파일 배치 → 새 버전 자체 검사 | 항상. 받아 둔 파일이나 보관된 릴리스를 쓰면 해당 단계는 "건너뜀" |
| 새 버전 시작 → 헬스 확인 → 전환(무중단) → 이전 작업 마무리 | 무중단 경로. 업데이터가 DB의 세대 상태를 보고 단계를 압니다. 마지막 단계는 이전 세대가 끝날 때까지 남은 작업 수를 보여 줍니다 |
| 서비스 재시작 → 새 버전 시작 → 헬스 확인 | 정지 → 전환 → 시작 경로 |
| 이전 버전으로 되돌리기 | 새 버전이 뜨지 않았을 때 |

- **퍼센트는 다운로드에만**, 그것도 서버가 크기를 알려 줄 때만 표시합니다. 다른 단계는 진행 중 표시와 걸린 시간만 있습니다.
- **화면**: `GET /api/plugins/agent-update/progress`(소유자 전용)를 읽습니다. 진행 중이거나 이전 세대가 작업을 마무리하는 동안 설치·되돌리기 버튼은
  꺼지고 옆에 이유가 나옵니다. 응답에는 경로·pid·인증 정보가 없습니다(이유 글의 경로는 `<홈>`, `<경로>`로 바뀜).
- **재시작**: 응답이 없으면 "다시 연결하는 중"을 표시하고 계속 물어봅니다. 응답한 Control의 버전이 바뀐 것을 확인하면 페이지를 **한 번** 새로 고칩니다.
  보내지 않은 입력이 있으면 새로 고치지 않고 묻는 막대를 띄웁니다. 설치는 끝났는데 1분 안에 새 버전이 응답하지 않으면 그 사실을 알립니다.
- **메뉴 막대**: 진행 중일 때와 끝난 뒤 10분 동안(또는 누를 때까지) 작은 표시가 있고, 누르면 설정 › 업데이트가 열립니다.
- **터미널**: `agentos update`가 단계 이름을 출력하고, `agentos update status [--json]`과 TUI `/update`가 진행 중인 단계를 보여 줍니다.
- **버전이 섞일 때**: 업데이트를 실행하는 쪽은 **지금 설치된(옛) 버전**입니다. 진행 기록이 없던 버전에서 올라오는 첫 업데이트는 단계 없이 "진행 중"과
  결과만 보입니다(업데이트 잠금과 `state.json`으로 판단).

### 채널

| 채널 | npm dist-tag | 용도 |
|---|---|---|
| `stable` (기본) | `latest` | 검증된 릴리스 |
| `beta` | `beta` | 먼저 써 보기 |

`agentos update --channel beta`(바꾸고 저장) 또는 설정 `update.channel`(웹 콘솔·에이전트 `agentos_settings`, 관리자). 한 번만 다른 버전: `--version X`.

### 주기적 자동 업데이트 (새로 설치하면 꺼짐)

설정 `update.auto` (설정 › 업데이트의 "자동 업데이트" 또는 `agentos settings set update.auto …`):

| 값 | 동작 |
|---|---|
| `off` | 저절로 받거나 적용하지 않습니다. `update.periodicCheck=true`면 주기적으로(npm 하루 한 번, 릴리스 번들 한 시간마다) 새 버전을 **확인만** 하고, 버전마다 한 번 알립니다(알림 센터, 자동화 이벤트 `release.available`). 결과는 `<홈>/update/check.json`. 그 값이 없으면 확인도 하지 않습니다("새 버전 확인"과 `agentos update`는 그대로) |
| `check` | 주기적으로 확인하고 버전마다 한 번 알리기만(= `off` + 주기 확인). 값이 저장돼 있지 않은 기존 설치의 동작 |
| `download` | 위 + tarball/번들을 받아 무결성 검사까지(적용 안 함). 적용할 때 받아 둔 것을 씁니다 |
| `apply` | 위 + `agentos update --auto`로 적용. 무중단 경로를 못 쓰고 에이전트 작업이 진행 중이면 미룹니다. 두 번 되돌려진 버전은 건너뜁니다 |

기본값은 설치에 따라 다르고, **기존 설치의 동작은 바뀌지 않습니다**:

| 설치 | 패키지·번들 (`update.auto`) | 소스(git) (`upgrade.autoRelease`) |
|---|---|---|
| 새 설치 | `off` + `periodicCheck=true`를 저장: 알리기만 | `false`를 저장: 알리기만 |
| 값이 저장된 기존 설치 | 저장된 값 그대로(`apply`는 계속 자동 적용) | 저장된 값 그대로 |
| 값이 없는 기존 설치 | `check`: 알리기만(예전과 같음) | `true`: 자동 적용(예전과 같음) |

새 설치인지는 설정을 처음 만들 때 판단합니다(`apps/control/src/config.ts` `initializeConfig`: `config.json`도 DB도 없을 때만 새 설치).
그때 두 값을 파일로 저장하고, 이미 있는 파일은 덮어쓰지 않습니다. 환경변수
`AGENTOS_DISABLE_UPDATES=1`은 `agentos update` 자체를 막습니다.

화면(설정 › 업데이트)과 TUI에서 고른 적용·되돌리기는 소유자가 터미널에 치는 `agentos update apply|rollback --version X --yes`와 같은
명령을 별도 프로세스로 실행하고, `--when-idle`을 붙입니다: 무중단 경로를 쓸 수 없는 설치에서 에이전트 작업이 진행 중이면 서비스를
멈추지 않고 미룹니다(이유는 화면의 "마지막 결과"에). 무중단 경로가 되면 진행 중 작업은 이전 버전에서 끝까지 마무리합니다.
채팅의 에이전트 도구(`agentos_update`)는 확인·내려받기만 하고 적용·되돌리기는 하지 않습니다.

### TUI를 열 때 자동 업데이트 (기본 켜짐)

`agentos` 또는 `agentos tui`로 TUI를 열면 더 새 버전을 짧게 확인하고, 있으면 일반 업데이트와 같은 방법으로 적용합니다.
확인 연결에 실패하거나 작업을 끊어야 하면 한 줄을 알리고 기존 TUI를 엽니다. 끄려면 `agentos settings set update.onTui false` 또는
웹 **설정 › 업데이트**의 스위치를 씁니다. 이 설정은 위의 `update.auto`와 독립입니다. 자세한 내용은 [TUI](tui.md#tui를-열-때-자동-업데이트)를 보세요.

### 되돌리기 (다운그레이드)

```sh
agentos update rollback                 # 바로 전 릴리스로 (= --rollback)
agentos update rollback --version 1.2.2 # 보관된 다른 릴리스로
agentos update apply --version 1.2.0    # 보관되지 않은 옛 버전은 다시 받아서
```

`update.keepReleases`가 없으면 기본 2개입니다(`--keep N` 또는 설정으로 2~10개). 파일에 저장된 값은 종전 기본값과 같은 `3`이어도 명시적 선택과 구별할 수 없으므로 바꾸지 않습니다.
실패하거나 되돌린 버전, 디스크에 받기만 한 버전은 마지막 정상 릴리스로 간주하지 않습니다. 정상 실행 기록이 없는 기존 설치는 다음 준비 완료부터 기록합니다.
되돌리기도 업데이트와
같은 길입니다: 보관된 릴리스가 **먼저 스스로 검사**(`package verify`)하고 → 무중단 전환(세대 모드) 또는 정지 → DB 스냅샷 → 전환 → 시작 →
헬스 확인, 실패하면 지금 버전으로 돌아옵니다. 업데이트 뒤 `update.watchMinutes`(기본 10분) 동안 화면 알림이 "문제가 있나요? 이전 버전으로
되돌리기"를 띄우고, 그 사이 실패한 실행이 있으면 함께 보여 줍니다(자동으로 되돌리지는 않습니다 — 헬스 확인 실패 때의 자동 되돌림은 위 10단계).
소유자가 되돌린 버전은 자동 업데이트가 다시 고르지 않습니다(직접 고르면 됩니다).

`agentos update list`와 설정 › 업데이트는 **로컬 보관**과 **다운로드 필요**를 구분합니다. `agentos update apply --version X`는 로컬에 없으면 정확한 버전을 받아 설치합니다: 번들 설치는 GitHub의 `vX` 릴리스와 `SHA256SUMS`, npm 설치는 레지스트리의 `X` tarball과 무결성 정보를 사용합니다. 번들 설치는 `install.sh --version X --update`로도 받을 수 있으며, 실제 전환은 같은 업데이트 명령에 맡깁니다.

다운로드한 버전도 전환 **전에** DB 호환성을 검사합니다. DB 마이그레이션은 되돌리지 않으므로 이미 적용한 미지원 마이그레이션이 확장형이 아니거나 확인할 수 없으면 거부합니다. 직접 다운그레이드가 막히면:

1. `agentos update list --limit 30`으로 현재 버전보다 바로 아래 중간 버전을 찾습니다.
2. `agentos update apply --version <중간버전>`으로 설치한 뒤 정상 동작을 확인합니다.
3. 목표 버전까지 반복합니다. 중간 단계도 같은 DB 검사를 통과해야 하며, 계속 막히면 중단하고 대상 버전과 호환되는 백업 복원을 검토하세요. 단계별로 내려도 호환되지 않는 DB를 안전하게 바꾸지는 못합니다.

터미널의 `--force`는 호환성 검사를 건너뛰므로 일반적인 다운그레이드 절차로 권장하지 않습니다. 스냅샷은 `private/update-backups/<시각>-<버전>/`에 있습니다(실패한 업데이트의 자동 롤백은 필요하면 이 스냅샷을 복원합니다).

## 4. 제거

```sh
agentos down
agentos service uninstall          # 자동 시작을 등록했다면
npm uninstall -g @agentos-ai/agentos
rm -rf "<홈>/releases" "<홈>/current" "<홈>/update"   # 코드만 지움. 데이터까지 지우려면 <홈> 전체 (되돌릴 수 없음)
```

## 5. 문제 해결

| 증상 | 확인·해결 |
|---|---|
| `아직 설치되지 않았습니다. 먼저 agentos setup` | 전역 패키지만 있고 `<홈>/current`가 없음 → `agentos setup` |
| `agentos doctor`: 패키지 무결성 불일치 | 릴리스 파일이 바뀜 → `agentos update --version <지금 버전>`으로 다시 받기 |
| 네이티브 도우미 없음 (host-bridge 필수) | npm이 플랫폼 패키지(optional)를 건너뜀(`--omit=optional`, 지원 안 하는 플랫폼, 레지스트리에 없음) → `npm i -g @agentos-ai/agentos-<os>-<arch>` 후 `agentos setup` |
| `다른 agentos update가 진행 중` | `<홈>/update/update.lock`의 pid가 살아 있음. 죽은 pid면 다음 실행이 알아서 가져감 |
| 업데이트가 "서비스 정지 실패"로 멈춤 | 진행 중인 격리 작업이 있음 → 끝난 뒤 다시. 아무것도 바뀌지 않았고 새 릴리스는 준비된 채 남음 |
| 업데이트 후 되돌려짐 | `agentos update status`의 마지막 결과, `<홈>/private/control.log`. 같은 버전이 두 번 되돌려지면 자동 제안에서 빠짐 |
| `npm install` 권한 오류 | 전역 prefix가 root 소유 → 1절 "sudo 없이" |
| 한 기계에 두 번째 AgentOS(시험) | `AGENT_OS_HOME=/private/tmp/x agentos setup --port 4410 --gateway-port 17771 --mem0-port 18988`. macOS에서 기존 AgentOS 옆이면 `AGENT_OS_SANDBOX_GATEWAY=off`로 샌드박스 gateway를 끄고 띄우세요 |
| Control이 `VZ storage must be a canonical private owner directory`로 바로 끝남 | 홈 경로에 심볼릭 링크가 있음(macOS의 `/tmp`는 `/private/tmp`로 가는 링크) → 실제 경로를 홈으로 쓰세요 |
| `agentos up`이 3분 뒤 "readiness timed out", `supervisor.log`가 비어 있음 | 0.1.0-test.2 이전 빌드의 버그(서비스 진입 파일이 `current` 링크 아래에서 아무 말 없이 끝남). 지금 빌드는 진입 파일을 `--preserve-symlinks-main`으로 실행합니다 → `agentos update` |

`agentos doctor`의 "설치" 묶음: 패키지 무결성(manifest), 활성 릴리스(current), 네이티브 도우미, 마지막 업데이트.

### 시작하지 못할 때 복구

설치 실행기(`~/.local/bin/agentos`, 또는 install.sh의 `--bin-dir`)는 `<홈>/rescue/rescue.mjs`를 사용할 수 있습니다.
이 파일은 `current`와 릴리스 폴더 밖에 있으므로 실제 CLI가 망가져도 `agentos rescue`를 실행할 수 있습니다.
`agentos`, `agentos tui`, `agentos up`, `agentos restart`는 실행 파일이 훼손되었거나 실제 서비스 시작 실패가 확인되면
자동으로 같은 복구를 시도합니다. 사용법 오류, 일반 명령 실패, 업데이트 진행 중, 아직 준비 중인 서비스 및 `agentos down` 뒤 TUI는 복구를 시작하지 않습니다.

복구는 정상 업데이트와 같은 출처와 잠금을 사용합니다. GitHub 번들은 `SHA256SUMS`, npm 패키지는 레지스트리 무결성 값으로 확인합니다.
파일을 받기 전에 필요한 여유 공간을 표시하며, 공간을 확보하려고 데이터나 보관한 릴리스를 지우지 않습니다.
더 새 버전을 우선 시도하고, 없으면 손상된 같은 버전만 다시 받습니다. 링크만 없어졌고 같은 버전 파일이 정상이면 링크를 다시 만들 수 있습니다.
새 버전이 시작되지 않으면 서비스를 안전하게 멈춘 뒤 기존 링크와 시작 전 DB를 복원합니다. 자동으로 예전 버전을 고르거나 DB 호환성 검사를 건너뛰지 않습니다.
보관 버전이 있다면 정상 CLI에서 `agentos update rollback --version <버전>`을 사용하세요. 실패한 버전은 간격을 두고 최대 두 번 시도합니다.

- 상태: `agentos update status`. 복구 로그: `<홈>/rescue/rescue.log`. 서비스 원인: `<홈>/private/supervisor.log`, `<홈>/private/control.log`.
- 실행기는 홈의 고정 Node를 우선 쓰고, 없으면 PATH의 호환 Node를 씁니다. 둘 다 없으면 Node **24.22.1 이상 24.x**를 PATH에 넣거나 설치 스크립트로 고정 Node를 다시 준비하세요. npm 복구에는 npm이, 번들에는 `tar`가 필요합니다.
- 새 설치는 복구 코드를 함께 준비합니다. 기존 설치는 새 버전이 정상으로 확인된 후 설치 프로그램의 표시가 있는 실행기만 바꿉니다. 일반 파일, 다른 소유자의 파일이나 심볼릭 링크를 덮지 않습니다. 표시가 없는 실행기나 이전 npm 전역 실행기를 쓰는 경우 `AGENT_OS_HOME="<홈>" node "<홈>/rescue/rescue.mjs" rescue`를 직접 실행할 수 있습니다.
- 복구 코드 자체가 없거나 깨졌거나, 올바른 릴리스 파일을 받을 수 없거나, 디스크에 쓸 수 없거나, DB 손상을 새 코드가 해결하지 못하면 스스로 복구할 수 없습니다. 실행 중인 서비스를 안전하게 멈출 수 없는 경우에도 강제 정지하지 않습니다.
- 복구 도중 시스템이나 실행기가 멈추면 `<홈>/rescue/interrupted.json`과 사본을 남깁니다. 다음 시작은 같은 잠금으로 이 기록을 처리합니다. 이 홈의 새 서비스가 이미 정상이면 새 버전을 확정하고, 아니면 쓰기 프로세스를 안전하게 멈춘 뒤 이전 릴리스와 `current` 링크를 복구하고 다시 시도합니다. 새 버전의 시작을 기록했고 스냅샷이 완성됐을 때만 DB를 복원하며, 교체한 DB는 `<홈>/rescue/attempt-*/failed-database/`에 남깁니다. 중단된 시도도 버전당 두 번 제한에 포함됩니다.
- `agentos update`가 중단된 복구를 알리면 `agentos rescue`를 실행하세요. 서비스가 계속 쓰고 있다면 작업이 끝난 뒤 `agentos down`으로 안전하게 정지하고 다시 실행하세요. `agentos down` 상태는 유지되며, 서비스를 다시 켜려면 `agentos up`을 실행하세요. 기록을 읽을 수 없으면 표시된 `interrupted.json`과 `attempt-*` 사본을 확인하세요. DB나 저널을 지우거나 덮어쓰지 마세요.
- 채팅 에이전트에는 적용·복구 권한을 추가하지 않았습니다. 소유자가 터미널이나 설치 실행기에서 시작합니다.

## 6. 소스 설치 (개발용)과 옮기기

소스 체크아웃(`pnpm install`, `pnpm agent-os setup`, `scripts/install-linux.sh`)은 지금처럼 `agentos_upgrade`(에이전트 제안 → 소유자 승인)와 릴리스
태그로 업데이트합니다. 설치 방식은 자동 판별됩니다(`agentos edition --json`의 `installMethod`, 설치 루트의 `manifest.json`). npm 설치에서
`agentos_upgrade`의 제안·승인·되돌리기·릴리스 자동 적용은 `409 package_install_update`로 거부되고 `agentos update`를 안내합니다(준비·계획은 됨).

### 소스 설치에서 npm 패키지로 옮기기

```sh
agentos migrate-to-package --dry-run     # 무엇이 바뀌는지만 (아무것도 바꾸지 않음)
```

바뀌는 것은 **코드 위치·서비스 정의·`agentos` 명령**뿐이고 데이터(홈, private/, vault)는 그대로입니다. 순서(이번 버전은 손으로):

1. 백업(`tsx scripts/backup.ts create`)과 체크아웃의 커밋/로컬 변경 기록
2. `npm i -g @agentos-ai/agentos --ignore-scripts`
3. 지금 설치로 서비스 정지(`<체크아웃>/scripts/bin/agentos down`) — 서비스 기록의 경로가 바뀌기 때문
4. `agentos setup` (이미 설정된 홈: 설정은 그대로, 릴리스·current·네이티브 도우미만)
5. 서비스 정의를 백업하고 지금 설치로 `uninstall-service` → `agentos service install`(새 경로 `<홈>/current/scripts/agent-os.ts`)
6. `agentos up` → `agentos doctor` → `agentos update status`

되돌리기: 체크아웃은 지우지 않으므로 `agentos down` 후 체크아웃에서 `pnpm agent-os install-service` / `scripts/bin/agentos up`. `current`·`releases/`를
지워도 데이터에는 영향이 없습니다.

### 설계 메모: npm 설치에서의 에이전트 자체 업그레이드 (아직 구현 안 함)

npm 설치에서도 `agentos_upgrade`를 쓰게 하려면 "로컬 릴리스"를 만듭니다: 승인된 제안을 현재 릴리스의 복사본(`releases/<버전>+local.N`, APFS/reflink 복제)에
적용 → 그 릴리스의 manifest를 다시 계산(`sourceHash`는 바뀐 소스 기준, `localOf: <버전>` 표시) → `agentos package verify` → 위 업데이트 4~11단계와
같은 전환·헬스·되돌림. 다음 `agentos update`는 `+local` 버전을 기준 버전과 같은 것으로 비교하고(semver 빌드 메타데이터는 순서에 영향 없음), 로컬
변경이 있다는 것을 알려 덮어쓸지 묻습니다. 이번에는 범위가 커서 거부 + 안내로 두었습니다.
