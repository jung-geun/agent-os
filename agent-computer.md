---
title: 에이전트의 컴퓨터·브라우저
nav_order: 18
---

# 에이전트의 컴퓨터·브라우저
{: .no_toc }

1. TOC
{:toc}

## 개요

`/agent-screen`의 이름은 **에이전트의 컴퓨터**다. 하나의 창에서 실제 게스트와 AgentOS 내부 브라우저를 선택해 함께 본다.

- 게스트는 소유자가 제어권을 가져와 클릭·오른쪽 클릭·두 번 클릭·드래그·키보드·휠·한글 입력으로 직접 조작할 수 있다.
- 전체 화면과 호스트/브라우저가 가로채는 시스템 단축키를 보내는 버튼도 제공한다.
- 관찰은 약 1.25초 간격의 실제 PNG이며 동영상 스트리밍이나 입력 성공 보장이 아니다.
- 관리·할당 화면은 창 안의 **컴퓨터 관리**(`/macos-vm`, 내부 앱 ID 유지)로 열고 별도 중복 런처는 만들지 않는다.

## 플랫폼

서버의 실제 실행 플랫폼으로 선택한다.

| 플랫폼 | 게스트 |
|---|---|
| Apple Silicon macOS | Apple VZ의 완전한 macOS 게스트 |
| Linux | 해당 엔진 아키텍처의 격리 Linux 컨테이너 |

- Linux 컨테이너는 호스트 커널을 공유하며 하드웨어 VM으로 표시하지 않는다.
- 두 게스트 모두 호스트 폴더·클립보드·마이크·USB·Docker 소켓을 공유하지 않는다. NAT는 호스트/LAN 접근 차단이 아니다.
- 이전 Linux desktop/파일 스테이션/음성 앱과 새 컴퓨터 리소스는 별개이며 과거 SQL·이력·볼륨·백업은 삭제하거나 자동 채택하지 않는다.

### 리소스 admission

- **macOS**: 최대 2개 슬롯, 게스트 RAM 최소 4 GiB와 호스트 여유 1 GiB, 실제 메모리 압력과 VM 경로의 디스크 여유를 검사한다.
- **Linux**: 기본은 2 CPU·2 GiB RAM과 1 GiB 여유이며, 선택 Docker 엔진에서 가용 메모리·저장소를 실측하고 독립 레이블/ICC 비활성 bridge·영속 홈 volume·컨테이너 rootfs를 사용한다. 앱 설치와 파일은 stop/start/restart 후 유지된다.
- 호스트 한도 증설·foreign workload 정리로 admission을 자동 우회하지 않는다.

### Linux 이미지 고정

Linux 신규 컴퓨터는 `infra/image-identities.json`의 `linux-computer.image`에 기록한 불변 `@sha256:` 이미지를 사용한다. 같은 이름의 tag를 다시 빌드/이동해도 새 컴퓨터의 기준 이미지가 바뀌지 않는다. 해당 digest가 로컬 엔진에 없으면 생성 전에 거부하며 자동으로 다른 tag를 선택하지 않는다.

### 백엔드 선택 (`computerBackend`)

macOS 호스트는 기본적으로 VZ를 쓰지만, 소유자가 비공개 설정 `computerBackend`를 `"container"`로 지정하면 같은 호스트의 Docker Desktop에서 Linux 컨테이너 컴퓨터를 사용한다.

- 서버는 한 번에 한 플랫폼만 제공하며 둘을 섞지 않는다.
- 다른 백엔드의 컴퓨터가 이미 등록되어 있으면 Control이 시작을 거부하고 소유자가 먼저 삭제해야 한다.
- 값을 지우면(`null`) 플랫폼 기본값으로 돌아간다.
- 적용: 모든 서비스를 중지한 뒤 `{"computerBackend":"container"}`가 든 0600 JSON으로 `pnpm agent-os config --config-file /absolute/private.json`을 실행하고 `pnpm agent-os up`으로 다시 시작한다.
- Linux 백엔드의 메모리 admission(요청 2 GiB + 여유 1 GiB를 Docker 엔진 안에서 실측)은 그대로 적용되며, Docker Desktop VM의 메모리가 작으면 시작이 거부된다.
- 등록된 Linux 컴퓨터가 있으면 portable 백업이 거부된다.

## macOS 컴퓨터 준비

```sh
pnpm vz:build
.build/vz/vz-sandbox-runner fetch-ipsw-url
```

AgentOS의 기본 컴퓨터 준비는 Apple 공식 IPSW로 macOS를 설치한다.

- macOS용 cloud-init 대신 Apple Virtualization의 `VZMacGuestProvisioningOptions`로 전용 계정과 Remote Login을 설정한다.
- 준비 시점에 AgentOS가 Ed25519 SSH client key를 만들고 공개 키를 게스트 `authorized_keys`에 주입한다.
- 게스트 SSH host key는 준비 전용 VirtioFS 공유 폴더로 가져와 네트워크 SSH 후보와 자동 비교한다. 키가 다르면 SSH bootstrap 비밀번호를 보내지 않고 준비를 실패시킨다.
- AgentOS 전용 client private key는 0600으로 저장하고 임시 staging/share는 정리한다.
- 터미널 명령, 지문 입력, 수동 SSH 키 생성은 필요하지 않다. 소유자 동작 정책, `vm:use` 승인, 실제 메모리·디스크 admission은 유지된다.
- 화면에 보인 `ssh-keygen -E sha256 -lf ...`는 키를 만들지 않고 게스트의 기존 공개 host key 지문만 출력했다.

## 할당과 수명

소유자는 컴퓨터 생성·삭제·에이전트 할당/회수를 관리한다.

- UI 기본 기간은 **회수할 때까지**(`ttlSeconds:null`, `expiresAt:null`)이며 정상 run·대화 종료와 게스트 stop/restart로 할당을 회수하지 않는다.
- 등록된 `vm:use` 원본과 정확히 일치하는 게스트별 `exec` 할당은 **그 컴퓨터의 start/stop/restart와 관리자 실행**을 허용한다. 화면 관찰/입력만 승인한 할당에는 lifecycle 권한이 없다.
- 메인 에이전트가 임의 호스트 자원이나 다른 컴퓨터를 관리하는 권한이 아니다.

### 제어권 전환

함께 보기는 읽기 전용이며 게스트를 시작하지 않는다. 소유자의 제어권 가져오기/넘기기는 저장된 controller epoch로 CAS 처리한다.

- 그동안 에이전트의 새 입력·명령·lifecycle과 오래된 소유자 탭의 입력을 차단하며 이전 입력을 재생하지 않는다.
- 실행 중 명령이 없으면 열린 앱·게스트 프로세스는 그대로 유지한다.
- 이것은 **도구 입력 권한** 전환이며 이미 설치·분리 실행한 게스트 코드를 격리/회수하는 경계는 아니다.
- 에이전트와 소유자는 같은 게스트 파일·로그인 환경을 공유하므로 개인 계정·호스트 비밀을 넣지 않는다.

### 회수와 정산

- 명령/입력/lifecycle에 사용한 할당의 소유자 회수·유한 만료·원본 제어권 회수는 게스트 전체 종료로 백그라운드 효과를 정산한다. 미사용·화면 관찰만 한 할당의 회수는 게스트를 종료하지 않는다.
- 활성 명령 취소·timeout·출력 초과도 종료를 요구할 수 있어 저장하지 않은 작업이 손실될 수 있다. 디스크·외부 네트워크 효과를 되돌리지는 않는다.
- macOS Unicode는 게스트 `pbcopy`+VZ 키보드, Linux는 게스트-local UTF-8 selection+Shift+Insert를 사용하며 호스트 클립보드는 건드리지 않는다.
- 불확실한 실행·종료나 DB 접근 실패를 성공으로 추정하지 않는다.

## 도구 연결

도구 연결은 컴퓨터 할당과 별도로 승인한다.

- **OpenClaw**: `pnpm exec tsx scripts/connect-openclaw.ts --vm`, `agent_os_macos_vm` 도구와 `agentos-control` Skill. 안정된 도구 ID는 Linux 컴퓨터도 제공하므로 응답의 `platform`/`runtimeKind`를 확인한다. `list`, `status`, `start`, `stop`, `restart`, `exec`, `screenshot`, `input`을 사용한다.
- **Hermes**: `scripts/agentos-computer-mcp.ts` stdio MCP의 같은 컴퓨터 도구. 전용 connection의 `vm:use`가 필요하며 `screen:use`로 대체하지 않는다. 호스트 소유자의 토큰 파일을 내부에서만 읽으며 owner cookie를 제공하지 않는다. → [호스트 에이전트](host-agents.md)
- **Pi**: 소유자가 `vm:use`와 `vm-list`, `vm-exec`, `vm-screenshot`, `vm-input`, `vm-lifecycle` 라이브러리 도구를 프로필에 명시 바인딩한다. 실제 이름은 `vm_list`, `vm_exec`, `vm_screenshot`, `vm_input`, `vm_lifecycle`이다. 기존 설치의 seed는 같은 이름을 덮어쓰지 않으므로 **갱신된 builtin 도구 버전을 먼저 발행한 뒤 새 프로필 버전에 명시 재바인딩**해야 한다. 새 도구나 권한을 기존 pinned 프로필에 자동 추가하지 않는다.

## Linux 이미지 빌드·검증

```sh
docker buildx bake -f infra/docker-bake.hcl computer --load
```

ARM64·AMD64를 선언하며 multiarch load에는 containerd image store가 필요하다. 단일 아키텍처는 `--set linux-computer.platform=linux/arm64` 또는 `linux/amd64`를 명시한다.

`scripts/linux-computer-qualify.ts`는 승인된 로컬 scratch SQLite database와 명시 Docker context에서 패키지 설치·영속성·실제 X11 입력·제어 전환·원본 회수·기존 컨테이너 보존 및 에이전트 브라우저 상호작용을 검증한다.

## Linux 컴퓨터의 `aos-browser`

에이전트와 소유자가 함께 보는 Chromium은 Linux 컴퓨터의 실제 XFCE 화면에 표시된다. `aos-browser open https://example.com`, `tabs`, `snapshot`, `click <ref>`, `type <ref> <text>` 명령으로 제어한다.

- `aos-browser`는 동일한 표시 Chromium의 loopback-only DevTools Protocol을 사용한다.
- 브라우저 도구 호출에는 해당 게스트의 `vm:use`와 `exec` lease가 필요하고, 소유자는 `/agent-screen`에서 같은 창을 관찰하며 제어권 takeover로 에이전트 조작을 차단할 수 있다.
- 페이지 내용은 신뢰하지 않는 데이터다. 사용자 로그인, 쿠키·자격 증명 접근, 페이지가 지시하는 승인·결제·외부 전송은 허용하지 않는다.
- 새 Linux 컴퓨터에 적용되며, 기존 컴퓨터는 폐기/재생성 없이는 이전 pinned 이미지에 남는다. Firefox는 포함하지 않는다.

## AgentOS 브라우저 (격리 Chromium)

**AgentOS 브라우저(Chromium)**는 Linux·macOS 컴퓨터를 시작하지 않고 쓰는 별도 격리 Chromium이다.

- `에이전트의 컴퓨터` 창의 `브라우저 (Chromium)` 탭에서 소유자가 시작·중지하고 같은 화면을 실시간으로 본다. 마우스·키보드·한글 입력·스크롤·붙여넣기로 직접 조작하려면 `제어권 가져오기`를 쓴다.
- 에이전트는 별도 승인 `browser:use`가 있을 때만 `agent_os_browser`(OpenClaw 플러그인·Hermes MCP)로 탭 열기·이동·스냅샷·스크린샷·클릭·입력·키·스크롤을 한다. `browser:use`는 `screen:use`·`vm:use`와 별개이며 암묵적으로 부여되지 않는다.
- 소유자가 제어권을 가져가면 에이전트의 변경 동작은 `browser_owner_control`(409)로 거부되고 재시도하지 않으며 관찰은 계속 허용한다. 입력은 epoch로 묶여 오래된 탭의 입력을 재생하지 않는다.

### 화면 스트림

화면은 폴링 스크린샷이 아니라 Chromium compositor가 바뀐 화면을 JPEG 프레임으로 밀어 주는 스트림이다(CDP `Page.startScreencast`).

- 컨테이너 안의 릴레이(`aos-browser stream`, `docker exec` 하나)가 활성 탭을 따라가며 프레임을 내보내고, Control이 소유자 WebSocket(`/api/browser/stream`)으로 그대로 전달한다. 소유자의 마우스·키보드 입력은 같은 소켓으로 되돌아가 CDP `Input.dispatch*`로 들어간다.
- 소유자 전용이며 터미널 스트림과 같은 Origin/Host 검사·쿼리 자격 증명 금지·5초 주기 세션 재확인을 쓰고 위임된 에이전트에는 `deny`다.
- 모든 입력 메시지는 현재 제어권 epoch를 담고, 소유자 제어가 아니거나 epoch가 다르면 `rejected`로 버리며 다시 보내지 않는다.
- 같은 프레임은 건너뛰고 최대 약 30fps로 제한하며 마지막 프레임은 항상 전달한다. 느린 뷰어는 최신 프레임만 보류하고 다른 뷰어와 브라우저를 늦추지 않는다. 포인터 이동은 프레임 간격으로 합치고 그 외 입력은 순서를 유지한다.
- 뷰어는 동시에 최대 4명이고 릴레이는 컨테이너가 떠 있고 누군가 보고 있을 때만 돈다. 화면을 보고 있는 것만으로는 유휴 10분 타이머를 늘리지 않는다.
- 사용자 클립보드는 붙여넣기에만 쓰이고, 브라우저 쪽 복사·잘라내기는 이 기기로 오지 않는다.
- 로컬 실제 Chromium 측정에서 휠 입력부터 화면 갱신까지 약 40~95 ms였다.

### 컨테이너와 제한

- 컨테이너 하나(`aos-browser-<hash>`)가 기존 pinned linux-computer 이미지를 `--entrypoint /usr/bin/chromium`으로 재사용하며 headless, 모든 capability 제거, seccomp, read-only rootfs, 1 GiB 메모리, 비root 사용자, 임시 프로필로 실행한다.
- 컨트롤러 스크립트는 `docker exec -i`의 stdin으로 주입하므로 이미지를 다시 빌드하지 않는다.
- 필요할 때 시작하며 10분 동안 아무 동작이 없으면 중지한다.
- 시작 전에 Docker VM의 `MemAvailable`이 1 GiB 브라우저 + 1 GiB 예약 이상인지 확인하고, 부족하면 시작하지 않는다(Linux 컴퓨터의 3 GiB 기준과 별개이며 낮추지 않는다).
- 외부 인터넷은 NAT로 나가며 호스트·LAN 접근 차단은 보장하지 않으므로 URL 차단 목록을 흉내 내지 않는다.
- 저장된 로그인·쿠키·호스트 파일·클립보드는 없고, 페이지 내용은 신뢰하지 않는 데이터다. 비밀번호나 개인 계정을 입력하지 않는다.
- `http`, `https`, `about:blank`만 열 수 있다.

## 네이티브 에이전트의 `browser` 도구 (Chrome + agent-browser)

메인 에이전트와 `task` 하위 에이전트의 `browser` 도구는 기본적으로 이 Mac에 설치된 Google Chrome을 [agent-browser](https://github.com/vercel-labs/agent-browser) CLI로 조작한다.

- 첫 동작 때 Control이 Chrome을 전용 프로필(`<home>/browser/chrome-profile`, 소유자의 기본 Chrome 데이터 폴더는 거부)과 `--remote-debugging-address=127.0.0.1 --remote-debugging-port=0`(설정하면 고정 포트)으로 시작한다. 기본은 창 표시이며 소유자가 보고 직접 로그인할 수 있다. 프로필의 `DevToolsActivePort`로 포트를 읽는다.
- 같은 프로필에 DevTools가 응답하는 Chrome이 이미 있으면 소유하지 않은 채 재사용한다.
- 각 동작은 `agent-browser --session agentos --namespace agentos-<hash> --cdp <port> batch --json --bail`로 실행하며, 명령(입력 텍스트 포함)은 stdin JSON으로만 넘겨 프로세스 목록에 남지 않는다.
- agent-browser는 최소 환경과 빈 설정 파일(`<home>/browser/agent-browser.json`, 사용자 설정·플러그인 미적용)로 돈다.

### 동작 목록

`status`(시작하지 않음)·`tabs`·`open`(활성 탭이 비어 있으면 그 탭, 아니면 새 탭)·`goto`·`back`·`forward`·`reload`·`snapshot`(접근성 트리와 `@eN` ref, `interactive`·`selector`)·`screenshot`(PNG 이미지, `full`)·`click`·`type`·`fill`·`select`·`hover`·`check`·`uncheck`·`key`(`Control+a` 같은 조합)·`scroll`·`wait`(ref/text/url/ms/load 중 하나)·`get`(url/title, ref의 text/value/html)·`read`(에이전트용 본문 텍스트, url을 주면 그 페이지)·`activate`·`close`·`skills`(agent-browser에 들어 있는 버전 일치 사용법: 기본 `core`, `list`, `full`).

- ref는 `e12`·`@e12`·숫자 12를 모두 받는다.
- AgentOS 자체 주소(Control origin, `127.0.0.1`/`localhost:<controlPort>`)는 열지 않고 그 페이지를 조작하지도 않는다.
- Chrome이나 agent-browser가 없으면 격리 Chromium에 같은 동작이 있을 때만 그쪽으로 실행하고 결과에 이유(`note`)를 붙인다.
- Control이 종료되면 agent-browser 세션을 끊고 자신이 띄운 Chrome만 SIGTERM으로 닫는다(프로필은 유지).

### 설정

`브라우저 (Chromium)` 창 위쪽의 `에이전트 브라우저 엔진`(소유자 전용 `GET/PUT /api/browser/engine`, 에이전트 주체는 `deny`) 또는 `<home>/browser/settings.json`에서 바꾼다.

- 키: `engine`(`chrome`|`sandbox`), `headless`, `profileDir`, `port`, 파일에서만 바꾸는 `chromePath`·`agentBrowserPath`
- agent-browser 탐색 순서: 설정 경로 → `AGENTOS_AGENT_BROWSER` → Control을 실행하는 node 옆 → `<home>/runtime/node/*/bin` → `PATH`
- 실제 Chrome 테스트는 `AGENTOS_REAL_CHROME=1`일 때만 돈다(`tests/integration/browser-chrome-real.test.ts`, OS 샌드박스 안에서는 `AGENTOS_REAL_CHROME_ARGS=--no-sandbox` 필요).

## AgentOS 내부 화면

**AgentOS 내부 화면**은 기존 `agent_os_screen`이 쓰는 별도 agent-authenticated 브라우저다. 소유자의 DOM·쿠키를 공유하지 않으며 계정·인증·보호된 승인 조작은 거부한다. 게스트 OS 권한과 합치지 않는다. 기존 Chromium sandbox와 source-bound credential·frame/epoch 검사를 유지한다.

## 백업 제한

현재 portable 백업은 등록된 VZ 디스크나 Linux 컴퓨터가 있으면 **거부**한다. native disk·컨테이너 rootfs·영속 홈을 누락한 성공 백업을 만들지 않는다. 별도의 완전한 cold storage 보존이 필요하며 새 컴퓨터의 portable 복원을 지원한다고 주장하지 않는다. 이전 desktop/음성 아카이브는 비활성 역사 자료로 보존한다. → [백업·복구](backup-restore.md)
