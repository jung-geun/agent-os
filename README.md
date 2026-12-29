**한국어** | [English](README.en.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md)

# Agent OS

macOS Apple Silicon에서 **Pi 코어 기반 AgentOS 에이전트**(코딩·작업 하위 에이전트 포함), 소유자 Docker 관리, 격리된 Pi 작업과 지식을 운영하는 1인 셀프호스팅 작업실이다. 호스트 OpenClaw/Hermes 연결은 선택 사항이다.

📖 전체 문서: **https://jung-geun.github.io/agent-os/**

## 개발·검증 환경

이 시스템은 **기본형 M1 Mac mini(8GB 메모리)** 에서 개발하고, 테스트하고, 운영한다. 이 시스템 자체가 하나의 검증 시스템이다. 만든 기능을 가장 작은 Apple Silicon 사양에서 직접 쓰면서 메모리와 CPU를 적게 쓰는지, 업데이트와 복구가 되는지를 확인한다. 성능 수치를 보장한다는 뜻은 아니다.

## 요구 사항

- Apple Silicon macOS 14+ (또는 Linux arm64/x64 — Linux 네이티브 에디션)
- Docker Engine 28+ (Linux ARM64)
- 소스 설치만: Command Line Tools, Node **24.22.1 이상 25 미만**, pnpm 12.16.1 (바로 설치는 Node를 스스로 받는다)
- 지식 원본으로 쓸 별도 Obsidian vault의 절대 경로

## 설치

### 바로 설치 (권장, 저장소 clone 없이)

GitHub 릴리스에 올라간 미리 빌드한 번들(의존성 포함)을 받아 설치한다. 빌드 도구·pnpm·npm 레지스트리가 필요 없고 sudo를 쓰지 않는다.

```sh
curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh
```

특정 버전·설정까지 한 번에: `curl -fsSL …/install.sh | sh -s -- --version 1.2.3 --vault "$HOME/agentos-vault"`

릴리스를 다른 저장소(예: 공개 릴리스 전용 저장소)에서 받으려면 `AGENTOS_RELEASE_REPO=owner/name`, 미러·사내 서버의 폴더면
`AGENTOS_RELEASE_BASE_URL=https://…/agentos`(자산과 `SHA256SUMS`가 있는 곳)를 준다. 옵션 전체: `sh install.sh --help`.

| | |
|---|---|
| 지원 플랫폼 | macOS Apple Silicon(`darwin-arm64`, macOS 14+), Linux `arm64`·`x64`(glibc: Debian 12+, Ubuntu 22.04+, Fedora 등; Alpine/musl 제외) |
| 하는 일 | 플랫폼 감지 → 릴리스 번들 `agentos-<버전>-<플랫폼>.tar.gz`와 `SHA256SUMS` 받기 → 체크섬 확인 → Node 24.22.1+가 없으면 nodejs.org 공식 tarball(체크섬 확인) → 풀고 `agentos setup` → `agentos` 명령 |
| 설치 위치 | 홈: macOS `~/Library/Application Support/AgentOS`, Linux `~/.local/share/agentos` (`AGENT_OS_HOME`/`--home`로 변경). 코드 `<홈>/releases/<버전>/`, 활성 버전 `<홈>/current`, Node `<홈>/runtime/node/`, 명령 `~/.local/bin/agentos` (`--bin-dir`) |
| 이미 설치돼 있으면 | 새 버전만 `<홈>/releases/`에 추가하고 지금 버전은 그대로 둔다. 전환은 `agentos update --version <버전>`(서비스 정지 → 전환 → 헬스 확인, 실패 시 되돌림) 또는 `install.sh --update` |
| 크기 | 번들 약 370 MB(풀면 약 1.4 GB: 대부분 Claude Agent SDK·OpenClaw 의존성) |

설치가 끝나면 안내대로:

```sh
agentos setup --vault "$HOME/agentos-vault"   # 설정 (볼트 = 지식 원본으로 쓸 폴더; Docker 필요)
agentos up                                   # 시작 → 웹 콘솔 http://127.0.0.1:4310 에서 소유자 등록
agentos service install                      # (선택) 로그인 시 자동 시작
agentos doctor                               # 점검
agentos connect                              # 첫 모델 계정 연결 (구독·API 키·로컬 비교부터 안내)
```

**모델 계정 연결**: 에이전트는 연결한 AI 모델 계정으로 일한다. 웹의 **AI 프로바이더** 화면(또는 `agentos connect`)이 연결 방식 고르기 → 프로바이더 → 할 일·링크 → 연결 시험 → 기본 모델 지정까지 단계별로 안내한다. 프로바이더별 절차와 자주 나는 오류(`insufficient_quota`, 로그인 만료, 모델 없음 등)는 [docs/model-connections.md](docs/model-connections.md).

**외부 에이전트(MCP)**: Claude Code·Codex 같은 다른 에이전트가 MCP로 이 AgentOS에 작업을 맡기고 결과를 바로·나중에 확인한다(`agentos mcp`, 설정 → 외부 에이전트(MCP)) — [docs/mcp-server.md](docs/mcp-server.md).

**업데이트**: 설치 명령을 다시 실행해 새 버전을 받고 `agentos update --version <버전>`(또는 `install.sh --update`). 받아 둔 번들 파일로는
`agentos update --bundle agentos-<버전>-<플랫폼>.tar.gz`. 되돌리기 `agentos update --rollback`.

**제거**:

```sh
agentos down; agentos service uninstall                 # 실행 중·자동 시작 등록했다면
rm ~/.local/bin/agentos
rm -rf "<홈>/releases" "<홈>/current" "<홈>/runtime/node" "<홈>/update"   # 코드만. 데이터까지 지우려면 <홈> 전체 (되돌릴 수 없음)
```

### 소스에서 설치 (개발용)

```sh
git clone https://github.com/jung-geun/agent-os.git
cd agent-os
pnpm install --frozen-lockfile
pnpm build
pnpm metrics:build
pnpm images:build
pnpm agent-os setup --vault "/absolute/path/to/vault"
pnpm agent-os up
```

`up`이 끝나면 웹 콘솔을 연다. 최초 소유자는 이 맥의 loopback(또는 SSH 로컬 터널)에서 `private/bootstrap-secret`으로 호스트 소유권을 증명한 뒤 아이디(3–30자)·비밀번호(12–128자)를 만든다. 자세한 절차는 [시작하기](https://jung-geun.github.io/agent-os/getting-started/)를 본다.

터미널 도구 `agentos`를 쓰려면 한 번 설치한다.

```sh
pnpm agent-os install-cli   # ~/.local/bin/agentos 링크 생성
```

## 터미널 도구 `agentos`

| 명령 | 설명 |
|---|---|
| `agentos` | 전체 화면 TUI (홈·점검·채팅·설정·로그) |
| `agentos doctor` / `agentos doctor --fix` | 문제 점검 / 안전한 수정 자동 적용 |
| `agentos status` | 서비스·에이전트·Discord·업그레이드 상태 |
| `agentos logs --follow` | 로그 따라 보기 |
| `agentos chat "메시지"` | 메시지를 보내고 답 출력 |
| `agentos settings` | 설정 목록·조회·변경 |
| `agentos up` / `down` | 서비스 시작·중지 |
| `agentos restart [--graceful] [--no-resume]` | 전체 강제 재시작: 진행 중 작업을 기다리지 않고 기록한 뒤 다시 올려 하위 에이전트까지 자동으로 이어서 실행 (`--graceful` 끝나길 기다림, [docs/restart.md](docs/restart.md)) |
| `agentos connect` / `agentos connect --check` | 모델 계정 연결 안내 / 모든 연결 진단(상태·고치는 법), [docs/model-connections.md](docs/model-connections.md) |
| `agentos upgrade status` | 업그레이드 기록 확인 |

## 자주 쓰는 운영 명령

| 명령 | 설명 |
|---|---|
| `pnpm agent-os up` | 서비스 시작 |
| `pnpm agent-os down` | 서비스 중지 (작업 중이면 `--stop-active`) |
| `pnpm agent-os status` | 상태 확인 |
| `pnpm agent-os doctor` | 읽기 전용 점검 |
| `pnpm agent-os upgrade status` | 업그레이드 기록 |
| `pnpm agent-os install-service` | 로그인 시 자동 시작(LaunchAgent) 등록 |

## 업데이트

바로 설치(릴리스 번들)는 위 "바로 설치"의 **업데이트**를 본다. 소스 설치는 소스를 갱신한 뒤 `pnpm install --frozen-lockfile && pnpm build` 를 실행하고, `pnpm agent-os down` → `pnpm agent-os up` 으로 재시작한다(웹 자산 해시가 바뀌므로 재시작이 필요하다). 에이전트가 자기 자신을 업그레이드하는 흐름은 문서의 [자체 업그레이드](https://jung-geun.github.io/agent-os/self-upgrade/)를 본다.

## 문서

| 페이지 | 내용 |
|---|---|
| [시작하기](https://jung-geun.github.io/agent-os/getting-started/) | 전체 설치, 소유자 등록, 계정 재설정 |
| [운영 명령](https://jung-geun.github.io/agent-os/operations/) | `pnpm agent-os` 전체 레퍼런스 |
| [터미널 도구](https://jung-geun.github.io/agent-os/terminal-cli/) | `agentos` TUI·doctor·chat·settings·인증 |
| [구조](https://jung-geun.github.io/agent-os/architecture/) | 현재 구조, 공유 데스크탑 |
| [에이전트 채팅·모델](https://jung-geun.github.io/agent-os/agent-chat-models/) | 채팅, 모델 연결, Pi 실행 |
| [호스트 에이전트](https://jung-geun.github.io/agent-os/host-agents/) | OpenClaw/Hermes 설치·연결·MCP |
| [에이전트의 컴퓨터](https://jung-geun.github.io/agent-os/agent-computer/) | VM/컨테이너 컴퓨터, 브라우저 |
| [Docker 콘솔](https://jung-geun.github.io/agent-os/docker-console/) | 소유자 Docker 관리 |
| [예약 루틴](https://jung-geun.github.io/agent-os/routines/) | 반복 실행 |
| [Agent Vault·지식](https://jung-geun.github.io/agent-os/agent-vault/) | 지식·메모리, 작업환경 삭제 |
| [시스템 리소스](https://jung-geun.github.io/agent-os/system-resources/) | 리소스·메모리·디스크 정리 |
| [백업·복구](https://jung-geun.github.io/agent-os/backup-restore/) | 백업과 복원 |
| [자체 업그레이드](https://jung-geun.github.io/agent-os/self-upgrade/) | `agentos_upgrade` 흐름 |
| [검증·배포](https://jung-geun.github.io/agent-os/verification-release/) | 테스트, CI 릴리스 게이트 |
| [모바일·앱 설치](https://jung-geun.github.io/agent-os/mobile/) | 홈 화면에 추가 |

설치 방법과 운영 원칙은 [DEPLOYMENT.md](DEPLOYMENT.md)에 있다.

## 라이선스

[MIT](LICENSE). 함께 배포되는 외부 라이브러리와 상표는 각자의 라이선스와 권리를 따릅니다.
