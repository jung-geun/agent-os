**한국어** | [English](editions.en.md)

# AgentOS 에디션

AgentOS는 세 에디션으로 나뉩니다. 소유자 결정(2026-12-13): "리눅스 기반으로 전환하는건 좋지만 macos 기반의 native, linux 기반의 native, fedora bootc 기반의 agent 만을 위한 os 로 이렇게 나누어서 진행되었으면 해."

| 에디션 | 코드 값 | 한 줄 요약 |
|---|---|---|
| **macOS 네이티브** | `macos` | Apple Silicon Mac에 설치하는 AgentOS. 지금의 주력 |
| **Linux 네이티브** | `linux` | 이미 쓰는 Linux 배포판(Fedora/Ubuntu/Debian 등, x86_64·arm64)에 설치하는 AgentOS |
| **AgentOS OS** | `os` | Fedora bootc 기반의 에이전트 전용 OS 이미지 |
| Docker 이미지 | `linux` + 설치 방식 `container` | Linux 네이티브를 npm 패키지째 컨테이너 이미지로 (`ghcr.io/jung-geun/agentos`, [infra/docker/agentos/README.md](../infra/docker/agentos/README.md)). 에디션이 아니라 Linux 네이티브의 설치 방식 |

세 에디션은 **같은 소스**(apps/control, apps/web, packages/*)를 씁니다. 다른 점은 설치·서비스·격리·업데이트 방식과 몇몇 기능의 유무이고, 이것은 코드에서 한 곳(`packages/contracts/src/edition.ts`의 능력 프로필)으로 모입니다.

AgentOS를 실제 OS로 만드는 단계별 계획은 [agentos-os-roadmap.md](agentos-os-roadmap.md)에 있습니다(이미지 담당 문서). 이 문서는 에디션의 경계와 계약을 정합니다.

## 1. 판별 계약

이미지 빌드(infra/os)와 Control이 함께 지키는 규칙입니다. 구현: `apps/control/src/edition.ts`.

1. 환경변수 `AGENTOS_EDITION`이 `macos`/`linux`/`os`이면 그 값 (개발·테스트용, 다른 값은 무시). Linux에서 `container`(Docker 이미지가 설정)이면 `linux`
   — 설치 방식이 `container`가 됩니다(아래).
2. `process.platform`이 `darwin`이면 `macos`.
3. `/usr/lib/agentos/edition` 파일의 내용(한 줄)이 `os`이면 `os`.
4. 그 밖은 `linux`.

OS 이미지는 다음을 둡니다.

- `/usr/lib/agentos/edition` — 내용 `os`
- `/etc/os-release` — `VARIANT_ID=agentos`
- `/usr/lib/agentos/image-version` — 이미지 버전 한 줄(선택, 있으면 보고에 씀)

`/run/ostree-booted`(bootc/ostree 부팅)는 **보고에만** 씁니다. bootc로 부팅한 일반 Fedora(Silverblue 등)는 표시 파일이 없으므로 Linux 네이티브입니다.

`editionInfo()`가 돌려주는 것: 에디션, 한국어 이름, 판별 근거(env/platform/marker/default), 플랫폼·아키텍처, bootc 부팅 여부, os-release(NAME, VERSION_ID, PRETTY_NAME, VARIANT_ID), OS 이미지 버전, 업데이트 방식(`source`/`image`), 설치 방식(`installMethod`: `source` 체크아웃 / `npm` 패키지 — 설치 루트의 `manifest.json`이 `"format": "agentos-package/1"`로 시작하면 npm, `AGENTOS_INSTALL_METHOD`로 덮어쓰기). 한 줄 표시는 `editionLabel()`:

- `macOS 네이티브 (arm64)`
- `Linux 네이티브 (Ubuntu 24.04.1 LTS, x64)`
- `AgentOS OS (Fedora bootc 45, 이미지 2026.12.1)`

## 2. 에디션별 목적·대상·설치·업데이트

### macOS 네이티브 (`macos`)
- **대상:** Apple Silicon Mac을 쓰는 소유자. 지금의 기준 플랫폼이며 모든 기능이 있습니다.
- **설치:** npm 패키지 `npm i -g @agentos-ai/agentos` → `agentos setup [--install-service]` (코드는 `<홈>/releases/<버전>` + `<홈>/current`, LaunchAgent는 current만 가리킴 — [install.md](install.md)). 개발용은 소스 체크아웃 + `pnpm install` + `pnpm agent-os setup` + `pnpm agent-os install-service`. Mac 앱(apps/desktop-mac)은 웹 데스크톱을 감싸는 셸입니다.
- **서비스:** LaunchAgent `ai.agent-os.control` → 감독 프로세스(supervisor)가 host-bridge, OpenShell 샌드박스 gateway, Control을 띄웁니다.
- **업데이트:** npm 설치는 `agentos update`(채널 stable=dist-tag latest / beta, 내려받기·무결성·manifest 검사 → 서비스 정지 → DB 스냅샷 → current 교체 → 시작 → `/health/ready` → 실패 시 자동 되돌림, `--rollback`). Control은 하루 한 번 확인만 하고 알림(`update.auto`: off|check|download|apply, 새 설치는 off + 주기 확인, 값이 없으면 check), 적용은 소유자. 소스 설치(운영)는 안정 릴리스 태그(vX.Y.Z)로 갱신: 6시간마다 확인, `upgrade.autoRelease`(기본 켜짐)면 실행기가 백업·적용·검사·재시작·실패 시 복구 — 개발 모드와 무관(agent-update 플러그인). 태그는 dev-mac 검증 → `promote.sh`로만 만듭니다([release.md](release.md) A부). 개발 모드의 `agentos_upgrade` 제안 → 소유자 승인 → 바로 적용은 긴급 수정용. npm 설치에서 `agentos_upgrade`의 제안·승인은 `409 package_install_update`("agentos update를 쓰세요")로 거부합니다.

### Linux 네이티브 (`linux`)
- **대상:** 이미 쓰는 Linux 배포판(Fedora/Ubuntu/Debian 등, x86_64·arm64)에 AgentOS를 더하고 싶은 소유자. 데스크톱이 있으면 터미널 창·Chromium을 쓰고, 없으면 헤드리스(웹 콘솔·Discord 등으로 사용).
- **설치:** npm 패키지 `npm i -g @agentos-ai/agentos` → `agentos setup --install-service` (systemd **사용자** 유닛 `agentos.service`가 `<홈>/current`를 실행, 홈은 `$XDG_DATA_HOME/agentos`). 소스에서는 `scripts/install-linux.sh`(사용자 계정, root 아님). 로그인 없이 돌리려면 `sudo loginctl enable-linger <user>`.
- **격리·비밀:** exec 격리는 Landlock, 외부 도구 비밀은 Secret Service(`secret-tool`). Docker는 선택(Linux 컴퓨터·이미지용).
- **업데이트:** macOS와 같음: npm 설치는 `agentos update`, 소스 설치는 소스 자체 업그레이드.

### AgentOS OS (`os`)
- **대상:** AgentOS만을 위한 전용 기기(미니 PC, VM). 단일 목적.
- **설치:** bootc 컨테이너 이미지를 디스크 이미지/설치 ISO로 만들어 설치(`bootc-image-builder`), 또는 기존 bootc 시스템에서 `sudo bootc switch <이미지>`.
- **구성:** 읽기 전용 `/usr`, AgentOS는 이미지에 포함된 systemd **시스템** 서비스 `agentos.service`(1단계 이미지는 아직 전역 사용자 유닛 — doctor가 둘 다 인식), 키오스크 세션(greetd + cage + Chromium → 웹 데스크톱), Docker 내장.
- **업데이트:** 이미지 단위. `sudo bootc upgrade`(다음 부팅에 적용) / `sudo bootc switch`(다른 이미지·채널) / `sudo bootc rollback`(이전 이미지로). **소스 자체 업그레이드는 하지 않습니다** — 아래 4절.

### Docker 이미지 (Linux 네이티브, 설치 방식 `container`)
- **판별:** `AGENTOS_EDITION=container`(이미지의 ENV) → 에디션 `linux`, `installMethod: 'container'`. 변수가 없어도 `/.dockerenv`가 있고 npm 패키지가
  AgentOS 릴리스 트리(`<홈>/releases/…`) 밖에서 그대로 실행되면 `container`(누군가 패키지로 직접 만든 이미지). 컨테이너 안의 소스 체크아웃은 `source`,
  컨테이너 안에서 `agentos setup`으로 설치한 npm 릴리스는 `npm` 그대로. `AGENTOS_INSTALL_METHOD`가 모두에 우선.
- **구성:** `infra/docker/agentos/Containerfile`(멀티스테이지: rust:1-bookworm 도우미 → 패키지 빌드 → node:24 bookworm-slim에 `npm i -g`), tini → 감독 프로세스
  포그라운드(host-bridge + Control), 사용자 `agentos`(uid 940), 데이터 `/data` 볼륨. Control은 컨테이너에서만 `AGENT_OS_LISTEN_HOST=0.0.0.0`으로 열리고,
  브라우저 주소 `AGENT_OS_ORIGIN`(http 루프백 이름만)을 받습니다. 첫 소유자 등록은 `docker exec -it agentos agentos owner bootstrap`(직접 루프백 조건은 그대로).
- **능력:** Linux 네이티브와 같고, 이미지에 없는 Docker·VM·Chromium 기능은 꺼진 채 시작합니다. 에이전트 범위는 작업 공간(컨테이너로 판별), exec는 Landlock.
- **업데이트:** 이미지 교체(`docker pull` 후 같은 `/data` 볼륨으로 다시 만들기). `agentos update`·`agentos_upgrade` 제안/승인·실행기·릴리스 자동 적용은
  `409 container_image_update`("이미지를 새 태그로 교체하세요")로 거부 — OS 에디션·npm 설치와 같은 `assertSourceInstall` 경로.
- **게시:** GitHub Actions `docker-publish`(원본 `infra/github/workflows/docker-publish.yml`, dev 미러가 `.github/workflows/`로 복사): dev → `edge`, main → `latest`,
  `vX.Y.Z` → `X.Y.Z`/`X.Y`, 모두 `sha-<짧은>`.

## 3. 지원 기능 비교

능력 프로필(`editionProfiles`, `packages/contracts/src/edition.ts`)과 같은 내용입니다. "에디션이 목표로 하는 것"이며, 이 기기에 실제로 설치되어 있는지는 `agentos doctor`가 봅니다.

| 능력 (키) | macOS 네이티브 | Linux 네이티브 | AgentOS OS |
|---|---|---|---|
| 로그인 시 자동 시작 LaunchAgent (`launchAgent`) | ✅ | — | — |
| systemd 사용자 유닛 (`systemdUser`) | — | ✅ | — |
| systemd 시스템 서비스 (`systemdSystem`) | — | — | ✅ |
| macOS VM 컴퓨터, VZ (`vzComputers`) | ✅ | — | — |
| Linux 컴퓨터, Docker (`dockerComputers`) | ✅ | ✅ | ✅ |
| Linux 테스트 VM 호스트 `agentos vm` (`linuxVmHost`) | ✅ | — | — |
| OpenShell 샌드박스 gateway (`sandboxGateway`) | ✅ | — | — |
| exec 격리 (`execIsolation`) | sandbox-exec | Landlock | Landlock |
| 비밀 저장소 (`keychain`) | macOS 키체인 | Secret Service | Secret Service |
| 업데이트 (`selfUpgrade`) | 소스 (npm 설치면 `agentos update`) | 소스 (npm 설치면 `agentos update`) | 이미지(bootc) |
| 릴리스 태그 자동 적용 (`releaseWatcher`) | ✅ | ✅ | — |
| 읽기 전용 시스템 (`readOnlySystem`) | — | — | ✅ |
| 데스크톱 (`desktopShell`) | Mac 앱 | 아무 데스크톱/헤드리스 | 키오스크 세션 |
| 브라우저 엔진 (`browser`) | Google Chrome | Chrome 또는 Chromium | Chromium |
| 시스템 음성 (`voice`) | macOS say | espeak-ng / piper | espeak-ng / piper |
| PDF (`pdf`) | PDFKit | poppler | poppler |
| Docker (`docker`) | 선택 | 선택 | 이미지에 포함 |

확인: `agentos edition` (또는 `--json`)이 이 표의 해당 열과 판별 근거, OS 에디션이면 bootc 상태를 보여 줍니다.

## 4. 에디션이 코드에 주는 영향 (지금 반영된 것)

| 곳 | macOS / Linux 네이티브 | AgentOS OS |
|---|---|---|
| `agentos_upgrade` / 업그레이드 창 (`apps/control/src/upgrade.ts`) | 그대로 | prepare·sync·plan은 됨. propose·승인·되돌리기·릴리스 자동 적용은 `409 edition_image_update`로 거부: "이 에디션은 이미지로 업데이트합니다: sudo bootc upgrade" |
| 업그레이드 상태 (`GET /api/upgrade`, agentos_upgrade status) | `edition: {edition, name, label, updateMethod:'source', hint, bootc:null}` | `updateMethod:'image'`, `bootc`: `bootc status --format json` 요약(읽기 전용, 1분 캐시) |
| 업그레이드 실행기 (`scripts/upgrade.ts` run/revert/recover) | 그대로 | 아무것도 바꾸지 않고 failed로 기록(마지막 안전장치) |
| 릴리스 감시 (`upgrade-releases.ts`) | 6시간마다 태그 확인 | 타이머 없음, 확인하면 `skipped` + bootc 안내 |
| `agent-os doctor` (`scripts/doctor.ts`) | 첫 항목 `edition`, 그다음 기존 점검 | 첫 항목 `edition`, systemd 사용자 매니저·linger 대신 `systemd-system`·`bootc`, linger는 not_applicable |
| `agentos doctor` (`scripts/agentos-cli/doctor.ts`) | 첫 줄 "에디션", Linux는 사용자 유닛, macOS는 LaunchAgent. Linux에서 샌드박스 gateway는 "해당 없음" | 시스템 서비스(`agentos.service`, 없으면 사용자 유닛으로 대체 확인), "이미지 (bootc)" 점검, gateway·업그레이드 기록은 "해당 없음" |
| `GET /api/cli/overview` (`cli-routes.ts`) | `edition` 필드 (EditionInfo + label) | 같음 |
| `agentos edition [--json]` | 에디션·판별·업데이트·능력 | + bootc 상태 |

아직 반영하지 않은 것(로드맵 참고): `/api/health`의 edition(main.ts 소유), 설정 화면·웹 데스크톱의 에디션 표시, `install-service`의 OS 에디션 거부, 컴퓨터 백엔드 선택(`computer-service.ts`)의 프로필 사용.

## 5. 코드 위치 — 어느 디렉터리가 어느 에디션 것인가

| 위치 | 에디션 | 내용 |
|---|---|---|
| `apps/control`, `apps/web`, `packages/*` | 공통 | Control(API·에이전트), 웹 데스크톱, 계약·DB·런타임 |
| `packages/contracts/src/edition.ts`, `apps/control/src/edition.ts` | 공통 | 에디션 타입·능력 프로필·판별·bootc 상태 |
| `scripts/agent-os.ts`, `scripts/agentos.ts`, `scripts/agentos-cli/` | 공통 | 서비스 관리 CLI, `agentos` 터미널 도구 |
| `apps/desktop-mac`, `scripts/desktop-mac-build.sh` | macos | Mac 앱 |
| `infra/vz`, `scripts/build-vz.ts` | macos | VZ 실행기(에이전트 컴퓨터·Linux VM) |
| `infra/openshell`, `packages/runtime` gateway | macos | OpenShell 샌드박스 gateway (Apple Silicon만 배포) |
| `apps/host-bridge` | macos (Linux 포팅 중) | 호스트 브리지 |
| `scripts/linux-vm.ts` (`agentos vm`) | macos | Mac에서 Linux 테스트 VM 띄우기 |
| `scripts/install-linux.sh` | linux | 사용자 계정 설치 스크립트, systemd 사용자 유닛 |
| `infra/native-exec-sandbox` (Landlock 도우미) | linux, os | exec 격리 |
| `infra/os/**`, `scripts/build-os-image*.ts` | os | bootc 이미지(Containerfile), 키오스크 세션, 디스크 이미지 빌드 |

## 6. 릴리스 산출물

| 에디션 | 산출물 |
|---|---|
| macOS 네이티브 | npm 패키지 `@agentos-ai/agentos` + 플랫폼 패키지 `-darwin-arm64` ([release.md](release.md)), 소스 태그(개발·소스 설치) + Mac 앱 |
| Linux 네이티브 | 같은 npm 패키지 + 플랫폼 패키지 `-linux-arm64`·`-linux-x64`, 소스 설치는 `scripts/install-linux.sh`와 소스 태그 |
| AgentOS OS | bootc 컨테이너 이미지(OCI, 레지스트리에 게시 → `bootc upgrade`가 받음)와 디스크 이미지(qcow2/raw/설치 ISO, bootc-image-builder) |
| Docker 이미지 (Linux 네이티브) | `ghcr.io/jung-geun/agentos` (linux/amd64·arm64), 같은 npm 패키지로 빌드 — `infra/docker/agentos` |

AgentOS OS 이미지는 같은 소스 태그를 이미지 안(`/usr`)에 넣어 만듭니다. 그래서 소스 변경은 "태그 → 이미지 빌드 → 게시 → 기기에서 bootc upgrade" 순서로 OS에 도착합니다.

## 7. 테스트 레인

| 에디션 | 레인 |
|---|---|
| macOS 네이티브 | 이 Mac에서 vitest(`tests/integration`, 관련 파일만 골라서), `tsc --noEmit` |
| Linux 네이티브 | `scripts/linux-test.sh`(Linux 컨테이너/VM에서 같은 vitest), `agentos vm`(Mac의 Fedora VM), `scripts/linux-remote-test.sh`(Linux 담당이 추가 중) |
| AgentOS OS | 이미지 빌드(`infra/os/image`, `bootc container lint`) → VM 부팅(`infra/os/vm`, `infra/os/verify.sh`) → 부팅한 기기에서 `agentos edition`·`agentos doctor` |
| 에디션 공통 계약 | `tests/integration/edition.test.ts` — 가짜 파일·환경변수로 세 에디션 판별, 능력 프로필, OS 에디션 업그레이드 거부, doctor 에디션 줄, `agentos edition` 출력 |

## 8. 로드맵

1. **지금(기반):** 에디션 판별·능력 프로필, OS 에디션의 소스 업그레이드 거부와 bootc 상태 표시, doctor·CLI 에디션 표시.
2. **표시:** `/api/health`·설정 화면·웹 데스크톱 "이 컴퓨터 정보"에 에디션과 업데이트 방식. 업그레이드 창에서 OS 에디션이면 bootc 상태와 안내만.
3. **Linux 네이티브 완성:** host-bridge·샌드박스 gateway 대체, 데스크톱 유무에 따른 기본값, 설치 스크립트의 배포판 범위 확대.
4. **AgentOS OS 2단계:** AgentOS를 이미지에 넣고(`/usr/lib/agentos`), 시스템 서비스로 전환, 데이터는 `/var/lib/agentos`. 표시 파일·image-version을 이미지 빌드가 씀.
5. **AgentOS OS 업데이트 연동:** 소유자 승인 아래 Control이 `bootc upgrade --check`/스테이징/재부팅 예약을 대신 실행(권한 분리된 도우미), 실패 시 `bootc rollback` 안내.
6. **프로필 사용 확대:** 플랫폼 분기(`process.platform`) 중 에디션이 의미 있는 곳을 능력 프로필 조회로 바꾸기(컴퓨터 백엔드, 브라우저 엔진 기본값, 음성).
