# exec 격리 백엔드 (agent.execSandbox)

대화 위치가 **로컬일 때** `exec`가 어떤 격리 안에서 도는지 고르는 설정과 그 보안 정책. 원격 컴퓨터를 대화의 실행 위치로 선택하는 [샌드박스 세션](sandboxes.md)은 별도다. 파일 도구(read_file, write_file, edit_file,
list_dir, read_pdf)는 바뀌지 않는다: 언제나 호스트에서 `resolveNativePath`의 경로 정책(작업공간 제한, 보호 경로 거부)으로 동작한다.

코드: `apps/control/src/native-exec-sandbox.ts`(선택·설정·상태), `native-exec-docker.ts`(Docker, 마운트 정책),
`native-exec-lightvm.ts`(Apple container, Linux Kata/gVisor), 연결부는 `native-agent-tools.ts`의 `execCommand`.

## 백엔드

| 값 | 무엇 | 언제 쓰나 |
|---|---|---|
| `os` | 기존 OS 샌드박스: macOS `sandbox-exec`, Linux Landlock 헬퍼 | 이 설정이 생기기 전 동작 그대로 |
| `docker` | 명령마다 새 Docker 컨테이너 (`docker run --rm`) | Docker Desktop, OrbStack, colima, Rancher Desktop, Linux Docker Engine |
| `lightvm` | 명령마다 커널이 따로인 경량 VM | macOS: Apple `container`(macOS 26+), Linux: Docker + Kata 또는 gVisor(runsc) |
| `auto` (기본) | OS 샌드박스가 되면 그것 → 아니면 docker → 아니면 lightvm → 다 안 되면 exec 꺼짐(오류에 설치 안내) | |

- `docker`/`lightvm`을 명시했는데 그 백엔드를 쓸 수 없으면 **다른 것으로 넘어가지 않고 exec를 끈다**(fail closed).
- `auto`에서 아무것도 없으면 기존 규칙 그대로: 작업공간 제한 모드는 exec 꺼짐, macOS 기계 전체 모드도 꺼짐, Linux 기계 전체 모드는
  (원래 그랬듯) 격리 없이 실행.
- 테스트가 `NativeToolContext.execIsolation`을 직접 주면 그 값이 최종이다(폴백 없음).

## 설정

| 키 | 값 | 기본 |
|---|---|---|
| `agent.execSandbox` | `auto` \| `os` \| `docker` \| `lightvm` | `auto` |
| `agent.execSandboxImage` | 컨테이너 이미지 참조(`/bin/bash` 필요) | `node:24-bookworm-slim` |
| `agent.execSandboxNetwork` | `none` \| `bridge` | `bridge` |

- agentos_settings(관리자) 또는 `agentos settings`로 바꾼다. private store의 `exec-sandbox.json`에 저장되고 **다음 명령부터** 적용된다
  (Control 재시작 불필요). `os`/`docker`/`lightvm`으로 바꾸는 것은 그 백엔드가 없으면 exec가 꺼지므로 확인(confirm)이 필요하다.
- Control 환경변수가 설정보다 우선한다: `AGENTOS_EXEC_SANDBOX`, `AGENTOS_EXEC_SANDBOX_IMAGE`, `AGENTOS_EXEC_SANDBOX_NETWORK`
  (운영자·테스트용, 잘못된 값은 무시). 이름이 비슷한 `AGENT_OS_EXEC_SANDBOX`는 Linux Landlock 헬퍼의 **경로**다.
- 기본 이미지가 `node:24-bookworm-slim`인 이유: Docker 공식 이미지, Debian 기반이라 bash·coreutils가 있고 AgentOS 프로젝트 작업에
  필요한 node/npm/corepack(pnpm)이 들어 있으며 AgentOS가 쓰는 Node와 같은 메이저(24), 약 80 MB. `debian:stable-slim`은 더 작지만
  언어 런타임이 없다. git·python·컴파일러가 필요하면 그런 이미지를 `agent.execSandboxImage`로 지정한다(digest 고정 `name@sha256:…` 가능).

## 상태 확인

- `agentos doctor`의 "도구 › exec 격리": Control이 답하면 Control 기준(`/api/cli/overview`의 `execSandbox`), 아니면 이 터미널에서 감지.
  예: `exec 격리: Docker 컨테이너 — 설정 auto (기본값) · 이미지 node:24-bookworm-slim · 네트워크 bridge`.
- exec 결과 끝줄에 컨테이너에서 돌았으면 `[exit code 0; ran in docker node:24-bookworm-slim]`, details에 `sandbox`, `container`.
- exec 도구 설명(모델이 보는 안내)에 현재 격리 한 문장이 들어간다(컨테이너면 "새 Linux 컨테이너, 같은 절대경로, macOS 프로그램 없음").

## Docker 백엔드 보안 정책

명령 하나마다 컨테이너 하나. 재사용하지 않는다.

```
docker --host unix://<socket> run --rm --name agentos-exec-<id> --label ai.agent-os.exec=1 --pull never --init
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=512m --cap-drop ALL --security-opt no-new-privileges
  --pids-limit 512 --memory 2g --memory-swap 2g --cpus min(2, 데몬 CPU) --user <uid>:<gid>
  --network bridge|none --log-driver none --hostname agentos-exec
  --mount type=bind,source=<abs>,target=<abs>[,readonly] ...  --mount type=tmpfs,target=<보호 경로>,tmpfs-mode=0500 ...
  -w <cwd 그대로> -e HOME=… -e PATH=… -e LANG=C.UTF-8 -e TERM=dumb -e TMPDIR=/tmp
  --entrypoint /bin/bash <image> -c <command>
```

- **경로가 호스트와 같다**: 마운트는 `-v /abs:/abs`와 같은 형태, `-w`도 호스트 cwd 그대로. cwd가 마운트 밖이면 거부(명확한 오류).
- **환경변수**: 컨테이너에는 위 5개만 들어간다(`-e NAME=value`만 쓰고 `-e NAME` 형태는 쓰지 않음). docker CLI 자체도 PATH·HOME·LANG만
  가진 최소 환경으로 실행한다. Control의 비밀 환경변수가 컨테이너로 갈 길이 없다.
- **로그**: `--log-driver none` — 명령 출력이 Docker 데몬 로그에 남지 않는다(출력은 attach 스트림으로만 받는다).
- **이미지**: 처음 쓸 때 한 번 `docker pull`(명령 시간 제한 밖, 10분 상한), 실행은 `--pull never`.
- **시간 초과·취소**: CLI 프로세스 그룹에 SIGTERM(3초 뒤 SIGKILL) + `docker rm -f <name>`. CLI가 끝난 뒤 한 번 더, 5초 뒤에 또 한 번
  `rm -f`(데몬이 처리 중이던 create/start까지 잡음). Control이 죽어서 남은 컨테이너는 다음 시작 후 첫 실행 때 20분 넘은 것을 지운다.
- **데몬 찾기**: `resolveLocalDockerEndpoint`(DOCKER_HOST/현재 docker context, 로컬 Unix 소켓만 — AgentOS Docker 콘솔과 같은 규칙)
  → 실패하면 Docker Desktop `~/.docker/run/docker.sock`, OrbStack `~/.orbstack/run/docker.sock`, colima `~/.colima/default/docker.sock`,
  Rancher `~/.rd/docker.sock`, rootless `$XDG_RUNTIME_DIR/docker.sock`, `/var/run/docker.sock`. 소켓은 이 사용자 소유(`ownedSocket`)이거나
  root 소유 시스템 소켓이어야 한다. docker CLI는 PATH 외에 `/usr/local/bin`, `/opt/homebrew/bin`, Docker.app, OrbStack 위치도 찾는다
  (launchd로 뜬 Control의 PATH에는 `/usr/local/bin`이 없을 수 있음).

### 마운트 정책

**작업공간 제한 모드(workspace scope)**: 작업공간만 rw. 호스트의 나머지는 컨테이너에 없다. 보호 경로가 작업공간과 겹치면(안에 있거나
작업공간을 포함하면) exec 거부.

**기계 전체 모드(host scope)**: 컨테이너로는 "기계 전체"를 줄 수 없으므로 홈 폴더 + 작업공간을 같은 경로로 마운트한다. bind mount는
더하기만 되고 구멍을 낼 수 없어서 보호 경로가 홈 아래에 있는지에 따라 다르다.

| 경우 | 홈 | 보호 경로 | 작업공간 |
|---|---|---|---|
| 보호 경로가 모두 홈 밖 | **rw** | 마운트 안 됨(안 보임) | rw (홈 안이면 홈에 포함) |
| 보호 경로가 홈 안 (기본 설치: `~/Library/Application Support/AgentOS/private`) | **ro** | 빈 tmpfs(0500)로 가림 | rw (별도 마운트) |
| 보호 경로가 작업공간과 겹침, 또는 홈이 보호 경로 안 | — | — | **exec 거부** |

- 홈을 ro로 하는 이유: 홈이 rw면 명령이 보호 폴더의 **조상 폴더 이름을 바꿀** 수 있고(`mv ~/Library/…/AgentOS ~/x`), 그러면 다음 컨테이너는
  옮겨진 `~/x/private`를 가리지 않고 마운트한다. ro면 이름 변경 자체가 안 된다(EROFS). 작업공간(rw)은 보호 경로와 겹치지 않으므로 그 안의
  이름 변경은 보호 경로에 닿지 않고, 마운트 경계를 넘는 rename은 EXDEV로 실패한다.
- ro 홈 모드에서는 컨테이너 엔진 폴더(`~/.docker`, `~/.colima`, `~/.orbstack`, `~/.lima`, `~/.rd`, Docker Desktop 컨테이너 폴더)도 tmpfs로
  가린다: OrbStack처럼 bind mount 안의 Unix 소켓을 이어 주는 엔진에서 호스트 Docker 소켓에 닿으면 보호 경로를 마운트하는 새 컨테이너를 띄울 수
  있기 때문이다.
- 결과적으로 기계 전체 모드 + docker는 sandbox-exec보다 좁다: 홈·작업공간 밖(/etc, /Applications, 다른 볼륨)은 보이지 않고, 기본 설치에서는
  홈이 읽기 전용이라 홈의 다른 저장소에서 `git commit` 같은 쓰기는 exec로 할 수 없다(파일 쓰기는 write_file/edit_file로 가능).
- 홈 rw 모드(보호 경로가 홈 밖)는 기계 전체 모드 sandbox-exec와 같은 수준의 신뢰다: 명령이 `~/.zshrc` 등을 고칠 수 있다.

### 그 밖의 한계와 주의

- 컨테이너는 Linux다: macOS 바이너리(Homebrew, Xcode 도구)는 없고, 작업공간의 `node_modules`에 있는 macOS용 네이티브 모듈(esbuild 등)은
  컨테이너에서 실행되지 않는다. 필요하면 컨테이너 안에서 다시 설치하거나 그런 도구가 든 이미지를 지정한다.
- 네트워크 `bridge`에서는 Docker Desktop의 `host.docker.internal`로 호스트의 로컬 서비스(Control 포함)에 닿을 수 있다. OS 샌드박스의
  작업공간 모드도 네트워크를 허용하므로 같은 수준이며, 막으려면 `agent.execSandboxNetwork=none`.
- macOS Docker Desktop에서는 컨테이너가 Docker의 Linux VM 안에서 돌므로 호스트 커널과는 VM 경계로 분리된다. Linux Docker Engine에서는
  컨테이너가 호스트 커널을 공유한다(더 강한 격리는 lightvm = Kata/gVisor).
- `--rm` 컨테이너가 끝난 직후 잠깐 동안 Docker Desktop이 bind mount를 놓지 않아, 그 사이 macOS에서 마운트됐던 폴더 삭제가 EACCES로 실패할 수 있다
  (테스트는 재시도한다).
- 명령당 시작 비용은 이 Mac(Docker Desktop)에서 약 0.3~0.5초.

### warm 모드(미구현, 설계만)

세션마다 컨테이너 하나를 띄워 두고 `docker exec`로 명령을 넣는 방식은 명령당 ~0.3초를 아끼지만 다음 이유로 기본에서 뺐고 구현하지 않았다.
`docker exec` CLI를 죽여도 컨테이너 안의 프로세스는 죽지 않아 취소·시간 초과에 별도 pid 추적과 `docker exec kill`이 필요하고, 한 명령이
남긴 백그라운드 프로세스·/tmp 파일이 다음 명령에 남으며, 지금 `NativeToolContext`에는 세션 식별자가 없다(native-agent.ts 수정 필요).
도입한다면: 세션 id 라벨, 유휴 5분 후 제거, 명령마다 `setsid`로 새 프로세스 그룹 + pid 파일, 취소 시 `docker exec <c> kill -KILL -<pgid>`.

## lightvm 백엔드

- **macOS — Apple container** (https://github.com/apple/container, 플래그: https://github.com/apple/container/blob/main/docs/command-reference.md).
  컨테이너마다 경량 VM. `container system status`가 성공할 때만 사용. Docker와 같은 마운트 정책(`--mount type=bind,…,readonly`, 가림은
  `--tmpfs <path>`), `--read-only --tmpfs /tmp --cap-drop ALL --uid/--gid --cpus --memory --init`. 네트워크 없음 모드가 없어서
  `agent.execSandboxNetwork=none`이면 거부한다. 취소·시간 초과 시 `container delete --force`. **이 개발 Mac에는 설치돼 있지 않아 실행 경로는
  실기 검증하지 못했다**(감지·안내만 확인).
  설치: macOS 26 이상에서 https://github.com/apple/container/releases 의 서명된 pkg → `container system start`.
- **macOS — Lima**: `limactl`을 감지해 상태에 표시만 한다. Lima 인스턴스는 모든 명령이 공유하는 오래 사는 VM이고, 기본 템플릿이 홈 전체(보호
  경로 포함)를 마운트하며, `limactl shell`(ssh)로 띄운 명령은 ssh를 끊어도 확실히 죽지 않는다. 안전한 사용법은 Lima를 Docker 호스트로 쓰는
  것(colima 또는 `limactl start template:docker` 후 docker context) — 그러면 docker 백엔드가 그 VM 안에서 명령마다 컨테이너를 만든다.
  (https://lima-vm.io/docs/reference/limactl_shell/, https://lima-vm.io/docs/reference/limactl_create/)
- **Linux — Docker + Kata/gVisor**: `docker info`의 Runtimes에 `kata*`(마이크로 VM, https://katacontainers.io/docs/) 또는 `runsc`(gVisor
  사용자 공간 커널, https://gvisor.dev/docs/user_guide/quick_start/docker/)가 있으면 docker 백엔드에 `--runtime <이름>`을 더한다. Kata를 먼저 고른다.
  Firecracker/krunvm 직접 구동은 이미지·커널·네트워크를 따로 관리해야 해서 보류.

## 테스트

- `tests/integration/native-exec-sandbox.test.ts`: 설정 우선순위·검증, auto/os/명시 백엔드 선택, 마운트 계획 단위 테스트, 그리고 실제 Docker로:
  보호 경로·작업공간 밖이 안 보임, 작업공간 밖·루트 쓰기 불가, uid 유지, CapEff 0, 환경변수 누수 없음, 종료 코드 전달, 시간 초과 후 컨테이너
  제거, 취소(실행 중·생성 중) 후 컨테이너 제거, 큰 출력 잘림, host scope ro 홈 + 가림 + rename 불가, network none, auto에서 Docker 선택.
  Docker 데몬이 없으면 Docker 부분은 skip.
- 기존 `tests/integration/native-agent.test.ts`는 OS 샌드박스가 없는 환경에서 `auto`(기본)나 `AGENTOS_EXEC_SANDBOX=docker`로 Docker를 써서 통과한다.
  `AGENTOS_EXEC_SANDBOX=os`로 두면 예전처럼 그 환경에서 exec 테스트가 실패한다(테스트 의미는 그대로).
