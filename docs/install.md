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
  `~/.local/bin/agentos` 링크), `--provider openai|anthropic --key-file FILE`.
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

```sh
agentos update --check            # 새 버전이 있는지만
agentos update                    # 받아서 적용 (터미널이면 확인을 묻습니다; 스크립트에서는 --yes)
agentos update status             # 현재·이전 버전, 채널, 마지막 확인과 결과, 서비스 정의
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
11. 성공하면 오래된 릴리스를 지웁니다(현재·이전 포함 최근 3개 유지, `--keep N`).

서비스가 꺼져 있으면 5·8·9단계 없이 링크만 바꾸고 "다음 `agentos up`부터 적용"이라고 알려 줍니다.

### 채널

| 채널 | npm dist-tag | 용도 |
|---|---|---|
| `stable` (기본) | `latest` | 검증된 릴리스 |
| `beta` | `beta` | 먼저 써 보기 |

`agentos update --channel beta`(바꾸고 저장) 또는 설정 `update.channel`(웹 콘솔·에이전트 `agentos_settings`, 관리자). 한 번만 다른 버전: `--version X`.

### 자동 업데이트

설정 `update.auto` (기본 `check`):

| 값 | 동작 |
|---|---|
| `off` | 확인하지 않음 |
| `check` | Control이 하루 한 번 레지스트리를 확인하고, 새 버전이 있으면 한 번 알림(자동화 이벤트 `release.available` → 훅·채널), 결과는 `<홈>/update/check.json` |
| `download` | 위 + tarball을 받아 무결성 검사까지(적용 안 함). `agentos update`가 받아 둔 것을 씁니다 |

**적용은 언제나 소유자가 `agentos update`로 합니다.** 적용은 Control 자신을 멈추고 다시 시작하는 일이라 Control이 하지 않습니다(OpenClaw도 자동 적용은
기본 꺼짐). 환경변수 `AGENTOS_DISABLE_UPDATES=1`은 `agentos update` 자체를 막습니다.

### 되돌리기

```sh
agentos update --rollback         # 바로 전 릴리스로 (서비스 정지 → current 교체 → 시작 → 헬스)
agentos update --version 1.2.3    # 보관되지 않은 옛 버전은 다시 받아서
```

`--rollback`은 DB를 되돌리지 않습니다. 새 버전이 DB를 마이그레이션한 뒤 옛 버전이 그 DB를 못 읽으면, 서비스를 멈추고
`private/update-backups/<시각>-<버전>/`의 스냅샷을 `private/`로 복사하세요(자동 롤백은 이것을 스스로 합니다).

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
