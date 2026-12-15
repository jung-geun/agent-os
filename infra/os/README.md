# infra/os — AgentOS를 Linux OS로

전체 계획: [docs/agentos-os-roadmap.md](../../docs/agentos-os-roadmap.md). (`docs/` 는 업그레이드 plan이 옮기지 않는 경로라, 이 폴더의 README들이 설치본에도 남는 요약이다.)

| 폴더 | 로드맵 단계 | 내용 |
|---|---|---|
| [`session/`](session/README.md) | 3단계 Linux 데스크톱 세션 | systemd 사용자 유닛 `agentos.service`, Wayland 세션 "AgentOS"(cage 키오스크)·"AgentOS (창 모드)"(labwc), Chromium/Firefox 키오스크 런처, 부팅 화면, greetd+tuigreet 설정, `install.sh` |
| [`image/`](image/README.md) | 4단계 OS 에디션(4a·4b) | **AgentOS OS 에디션**: Fedora bootc 45 이미지에 AgentOS 본체(`/usr/lib/agentos/app`), 시스템 서비스 `agentos.service`(사용자 `agentos`, 데이터 `/var/lib/agentos`), greetd→cage→Chromium 키오스크. 빌드 `scripts/build-os-image.ts`(image/disk/push/registry), VM 부팅·`bootc upgrade`/`rollback` 검증됨 |
| [`vm/`](vm/README.md) | 3a 이식·부팅 검증 | 이 Mac의 Linux VM(Virtualization.framework): `scripts/linux-vm.ts` create/start/provision/sync/agentos, OS 에디션 디스크용 `create --os-image`·`os-check`, 실행기 `infra/vz/vz-linux-runner.swift` |
| `verify.sh`, `verify-session-inside.sh` | 검증 | Docker만으로 하는 검증: `session`(Debian 컨테이너), `image`(본체 포함 빌드+lint+검사+컨테이너 안 systemd로 agentos.service ready), `boot`, `clean` |

```sh
infra/os/verify.sh all      # 세션 검사 + 이미지 빌드/검사/기동 후 정리 (이 Mac에서 약 10분, 내려받기 ~2 GB)
```

**현재 상태 (2026-12-13)**: AgentOS는 Linux에서 네이티브로 돈다(로드맵 3a). 데스크톱 Linux에는 `scripts/install-linux.sh`(사용자 유닛), 전용 기기에는 OS 에디션 이미지(`image/`)를 쓴다. OS 에디션은 이 Mac의 VM에서 실제로 부팅해 `agentos.service` ready(`/api/health` platform linux, edition os), 키오스크 Chromium의 첫 설정 화면, `bootc switch`·`bootc upgrade`·`bootc rollback` 을 확인했다(자세한 수치는 [image/README.md](image/README.md)).

```sh
T="node --import ./node_modules/tsx/dist/loader.mjs"
$T scripts/build-os-image.ts image && $T scripts/build-os-image.ts disk          # 이미지 → raw 디스크
$T scripts/linux-vm.ts create --name os --os-image --image <disk.raw> && $T scripts/linux-vm.ts start --name os --gui && $T scripts/linux-vm.ts os-check --name os
```
