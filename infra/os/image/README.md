# AgentOS OS 에디션 이미지 (Fedora bootc)

AgentOS만을 위한 OS다. [bootc](https://bootc.dev/bootc/)는 **부팅 가능한 OCI(Docker) 이미지**를 OS로 배포하고, 업데이트를 원자적으로 적용·롤백한다. 이미지 안에 AgentOS 본체가 들어 있고, 부팅하면 시스템 서비스 `agentos.service` 가 돌고 화면에는 키오스크 Chromium이 웹 데스크톱(`http://127.0.0.1:4310`)을 띄운다. 왜 bootc인지는 [로드맵 4단계](../../../docs/agentos-os-roadmap.md#4단계-agentos-linux-배포판)를 본다.

## 구성

| 파일 | 이미지 안 위치 | 내용 |
|---|---|---|
| `Containerfile` | — | 2단계 빌드. **app-build**(`quay.io/fedora/fedora:45` + nodejs24·cargo·gcc): `pnpm install --frozen-lockfile` → `pnpm build:web` → host-bridge·exec 헬퍼(Rust) 빌드. **최종**(`quay.io/fedora/fedora-bootc:45`): 패키지 → 앱 복사 → 에디션 표식 → 시스템 파일 → 세션 → 서비스 활성화 → `bootc container lint`. 컴파일러·pnpm 저장소·cargo target은 최종 이미지에 없다 |
| `Containerfile.dockerignore` | — | 빌드 컨텍스트(체크아웃 루트)에서 `node_modules`·`.build`·`apps/*/dist`·Mac 앱·`.git` 제외 |
| `system/agentos.service` | `/usr/lib/systemd/system/` | **시스템** 서비스. `User=agentos`, `AGENT_OS_HOME=/var/lib/agentos`, `After=time-sync.target`, `Restart=always`(78=이미지 고장은 재시작 안 함), `KillMode=process`(supervisor가 Control을 직접 정리), NoNewPrivileges·ProtectSystem=full·PrivateTmp 등 |
| `system/agentos-os-service` | `/usr/libexec/agentos/` | ExecStart. 첫 부팅(설정 없음)이면 `agent-os setup --vault /var/lib/agentos/vault`(터미널 없이, 프로바이더 키 없이) → `agent-os up --foreground` |
| `system/chrony-wait-agentos.conf` | `chrony-wait.service.d/50-agentos.conf` | 부팅 때 chronyd의 시계 보정(step)이 끝난 뒤 AgentOS가 시작하도록. 최대 ~90초, 실패해도 unit 실패 없음(아래 "시계 step") |
| `system/agentos-os.sysusers` | `/usr/lib/sysusers.d/agentos-os.conf` | `agentos`(uid 940, docker 그룹)·`agentos-kiosk`(941). uid 고정: host-bridge 실행 파일 소유자가 실행 uid와 같아야 함 |
| `agentos-os-tmpfiles.conf` | `/usr/lib/tmpfiles.d/agentos-os.conf` | `/var/lib/agentos`(0700 agentos), 키오스크 홈, 패키지가 `/var`에 두던 항목 |
| `system/greetd-config.toml` | `/etc/greetd/config.toml` | `initial_session` = `agentos-kiosk` 자동 로그인 → `agentos-session auto`(cage, `AGENTOS_COMPOSITOR=labwc` 면 창 모드). 브라우저를 닫으면 tuigreet |
| `system/bootc-install.toml` | `/usr/lib/bootc/install/50-agentos.toml` | 루트 파일시스템 xfs (Fedora bootc엔 기본값이 없음) |
| `system/kargs.toml` | `/usr/lib/bootc/kargs.d/50-agentos.toml` | `console=hvc0 console=tty0` (VM 콘솔 로그 + 화면) |
| `bib-config.example.toml` | — | bootc-image-builder 설정 예(소유자 계정·SSH 키·루트 크기) |
| `build.sh` | — | Linux 빌드 호스트(rootful Podman)용 짧은 경로: `image` / `disk qcow2\|raw\|anaconda-iso` / `push` |

에디션 판별 계약(코드 쪽 `apps/control/src/edition*.ts`): `/usr/lib/agentos/edition` = `os`, `/usr/lib/agentos/image-version` = `<package 버전>-<UTC yyyymmdd.HHMM>`, `/usr/lib/os-release`(= `/etc/os-release` 링크)에 `VARIANT="AgentOS"`, `VARIANT_ID=agentos`, `IMAGE_ID=agentos-os`, `IMAGE_VERSION=…` ([os-release](https://www.freedesktop.org/software/systemd/man/latest/os-release.html): 이미지 내용은 `/usr/lib/os-release`).

파일시스템([bootc filesystem](https://bootc.dev/bootc/bootc-filesystem.7.html)): `/usr/lib/agentos/app`(앱, 읽기 전용, 업데이트로 교체) · `/var/lib/agentos`(AgentOS 데이터: 설정·DB·볼트·로그, 업데이트·롤백과 무관하게 유지) · `/etc` 3-way 병합.

## 빌드 (이 Mac: Docker Desktop, arm64)

```sh
T="node --import ./node_modules/tsx/dist/loader.mjs"
$T scripts/build-os-image.ts image                 # → localhost/agentos-os:dev + :<version>  (vendor: ~/code/agent-os/vendor, --vendor DIR)
$T scripts/build-os-image.ts disk                  # → ~/Library/Application Support/AgentOS/vm/os-image/<version>/disk.raw (bib, 30G, root SSH 키 새로 만듦)
$T scripts/build-os-image.ts disk --method bootc   # 대안: 이미지 자신의 bootc install to-disk --via-loopback (privileged 컨테이너)
$T scripts/build-os-image.ts push --as agentos-os:latest   # 로컬 레지스트리 agentos-os-registry(127.0.0.1:5050, VM에서는 192.168.64.1:5050)
$T scripts/build-os-image.ts check                 # Containerfile 필수 줄 검사
```

- `image`: Containerfile 검사 → 디스크 여유 20 GB 확인 → vendor tarball sha512를 `pnpm-lock.yaml` 과 대조 → `docker build --platform linux/arm64 --build-context vendor=… --build-arg IMAGE_VERSION=…` → dangling 이미지만 정리 → `<vm>/os-image/builds.json` 에 시간·크기 기록.
- `disk --method bib`: [bootc-image-builder](https://github.com/osbuild/bootc-image-builder)(`--privileged`, [문서](https://osbuild.org/docs/bootc/))는 이미지를 containers-storage에서 읽는데 Docker에는 그게 없어서, 레지스트리 → skopeo → containers-storage 볼륨으로 복사한 뒤 실행한다. Docker Desktop 안에서는 `--cgroupns=host` 가 있어야 한다(없으면 bib 안 podman이 `controller pids is not available` 로 실패). root SSH 키는 `[[customizations.user]] name="root"`. 결과의 0 블록은 구멍(sparse)으로 바꾼다.
- `disk --method bootc`: [`bootc install to-disk --via-loopback --generic-image`](https://bootc.dev/bootc/bootc-installation.7.html)를 이 이미지로 privileged 컨테이너에서 실행(소스는 레지스트리, `--root-ssh-authorized-keys`). **구현만 하고 이번에 실행하지는 않았다**(bib가 성공해서).
- 바이너리는 작업 사본에 두지 않는다: 이미지는 Docker, 디스크는 `~/Library/Application Support/AgentOS/vm/os-image/`.
- 메모리 8 GB Mac: Docker Desktop 한도 3.8 GiB에서 빌드됨(Node `--max-old-space-size=3072`). 무거운 단계는 한 번에 하나, VM은 빌드 중엔 멈춰 둔다.
- 다른 빌드 호스트: `infra/os/image/build.sh image` (Podman/Docker, 같은 컨텍스트) → `ENGINE=podman build.sh disk qcow2`.

### 실측 (2026-12-13, 이 Mac mini: Apple Silicon·메모리 8 GB, Docker Desktop 3.8 GiB/8 CPU)

| 항목 | 결과 |
|---|---|
| 이미지 빌드(캐시 없음) | 1차 8분52초, 이후 399 s · 430 s · 347 s. `bootc container lint` **14 통과, 경고 0** |
| 이미지 크기 | Docker 8.76 GB(압축 해제) / 레지스트리 2.41 GB(압축) |
| 디스크(bib, raw, xfs) | 7분31초. 30 GiB 논리 / 실사용 5.7 GiB(구멍 처리 후) |
| VM 첫 부팅 → SSH | 9초 |
| 부팅 → `/health/ready` | agentos.service 시작 9.7 s(그중 chrony-wait 7 s) + Control 약 6 s |
| 업데이트(`bootc upgrade`) | 레이어 15개 603 MB 내려받기·배포 80 s, 재부팅 후 적용 |
| VM 디스크 | 29 GiB 논리, 실사용 6.3 GiB (APFS 복제) |

## VM에서 부팅 (scripts/linux-vm.ts)

```sh
L="node --import ./node_modules/tsx/dist/loader.mjs scripts/linux-vm.ts"
$L create --name os --os-image --image ~/Library/Application\ Support/AgentOS/vm/os-image/<version>/disk.raw   # APFS 복제(cp -c), cloud-init 없음
$L start --name os [--gui]          # --gui: virtio-gpu 화면 창 → greetd → cage → Chromium 키오스크
$L os-check --name os               # edition·image-version·os-release·bootc status·agentos.service·/health/ready·/api/health·키오스크·실패 unit
$L ssh --name os -- bootc status    # root, 디스크를 만들 때의 키(<disk 폴더>/ssh/id_ed25519), 호스트 키는 첫 접속 때 고정
$L stop --name os
```

SSH 키 주입은 cloud-init이 아니라 디스크 만들 때 공식 방식으로 넣는다: bib의 `[[customizations.user]]`(root + key) 또는 `bootc install --root-ssh-authorized-keys`. 첫 설정(소유자 계정)은 웹 `/sign-in` 의 기존 흐름(키오스크 화면에 "첫 시작" 양식이 뜬다).

## 업데이트와 롤백 (검증함)

```sh
# Mac: 새 버전 빌드 → 레지스트리
$T scripts/build-os-image.ts image && $T scripts/build-os-image.ts push --as agentos-os:latest
# VM(처음 한 번): 개발용 레지스트리는 http라 insecure 등록, 그 레지스트리를 따라가게
printf '[[registry]]\nlocation = "192.168.64.1:5050"\ninsecure = true\n' > /etc/containers/registries.conf.d/50-agentos-dev-registry.conf
bootc switch 192.168.64.1:5050/agentos-os:latest
# 이후
bootc upgrade --check; bootc upgrade; systemctl reboot     # 다음 부팅에 적용(staged)
bootc rollback; systemctl reboot                           # 이전 배포로
```

| 동작 | 명령 | 설명 |
|---|---|---|
| 업데이트 | `bootc upgrade` | 받은 이미지를 **다음 부팅용으로 준비(staged)**. 실행 중 시스템은 안 바뀐다. 바뀐 레이어만 받는다 |
| 채널 바꾸기 | `bootc switch REF` | 다른 태그·레지스트리 |
| 되돌리기 | `bootc rollback` | 이전 배포를 다음 부팅 항목으로 ([bootc-rollback](https://bootc.dev/bootc/man/bootc-rollback.8.html)) |
| 상태 | `bootc status` | booted / staged / rollback |

- 기본 이미지의 `bootc-fetch-apply-updates.timer` 는 받아서 **자동 재부팅**하므로 끈다(일하는 중 재부팅 금지). 재부팅 시점은 소유자가 정한다.
- `/var/lib/agentos` 는 롤백해도 그대로다 — **DB 마이그레이션이 있는 AgentOS 버전은 OS 롤백만으로 되돌아가지 않는다**(로드맵의 2층 업데이트).
- 운영용 채널은 TLS 레지스트리(ghcr.io 등)·서명(cosign)으로. 위 insecure 설정은 이 Mac의 개발용 레지스트리에만 쓴다.

## 시계 step 과 agentos.service (실측으로 찾은 문제)

VM 재부팅 직후 chronyd가 시계를 1.2–1.4초 뒤로 step 하는데, AgentOS supervisor는 자기·Control·브리지 프로세스를 `ps -o lstart`(벽시계 기준 시작 시각)로 식별한다(`scripts/services.ts` `processIdentity`). 서비스 시작 3초 뒤 step이 일어나자 supervisor가 자기 기록을 남의 것으로 보고 **exit 0 으로 물러났고**(`Restart=on-failure` 라 재시작 없음), Control은 고아로 남았다. 이미지 쪽 대응: `After=/Wants=time-sync.target` + `chrony-wait.service` 활성(최대 ~90초, 오프라인이면 그냥 진행) + `Restart=always`. 대응 뒤 재부팅에서 step(-1.42 s)이 AgentOS 시작 전에 끝나고 정상 기동함을 확인했다. 근본 수정(시작 시각을 `/proc/<pid>/stat` 의 부팅 기준 starttime으로)은 `scripts/services.ts` 담당 작업이다.

## 검증

```sh
npx vitest run tests/integration/os-image.test.ts tests/integration/linux-vm.test.ts   # 인자·Containerfile 필수 줄·시스템 파일·VM 옵션
infra/os/verify.sh image     # 일회용 buildx 빌더로 빌드 → 이미지 검사 → 컨테이너 안 systemd로 agentos.service ready 확인 → 정리
```
