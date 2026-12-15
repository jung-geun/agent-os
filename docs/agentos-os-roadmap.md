# AgentOS를 실제 OS로 — 로드맵

작성 2026-12-13 · 대상: 작업 사본 `agentos-next` · 관련 파일: [`infra/os/`](../infra/os/README.md)

> 소유자 요청: "agent os 라는 이름에 맞게 macOS나 Linux에서 네이티브로 쓰는 데스크톱 UI/UX, 기본 앱·설정·브라우저·편의 기능, SNS 연동, 로컬 사용자 추적 같은 OS다운 기능을 갖추고, 최후에는 실제 Linux OS로 설치·관리·사용할 수 있게."

참고: `docs/` 는 업그레이드 plan이 옮기는 경로(apps/ packages/ scripts/ tests/ infra/, 루트 README·CHANGELOG·DEPLOYMENT) 밖이다. 설치본에 남아야 하는 요약은 `infra/os/README.md`·`infra/os/*/README.md` 에 있다.

## 0. 요약 — 추천 경로

1. **같은 웹 데스크톱을 모든 셸에서 재사용한다.** AgentOS의 UI 자산은 이미 웹 데스크톱(`apps/web`)이다. macOS 앱(2단계)과 Linux 세션(3단계)은 이것을 띄우는 얇은 셸이고, 기본 앱·설정·편의 기능은 한 번만(1단계, 웹) 만든다.
2. **Linux 셸 = Wayland 키오스크 컴포지터(cage) + Chromium 키오스크.** 새 GUI 툴킷 없이 지금 웹 데스크톱을 그대로 쓴다. 터미널 같은 네이티브 Linux 창이 필요하면 같은 세션을 labwc(스택 컴포지터)로 띄운다. → `infra/os/session/` 에 첫 단계 구현.
3. **배포판 = Fedora bootc(부팅 가능한 OCI 이미지).** AgentOS는 이미 Docker 이미지를 만들고 배포하는 프로젝트라, OS도 `Containerfile` 하나로 빌드하고 레지스트리에 올려 `bootc upgrade`/`bootc rollback` 으로 원자적 업데이트·롤백을 얻는 것이 가장 작은 비용이다. → `infra/os/image/` 에 첫 단계 구현, 이 Mac의 Docker에서 빌드·`bootc container lint`·systemd 기동까지 검증.
4. **가장 큰 선행 과제는 "AgentOS 본체의 Linux 포팅"(3a)** 이다. 지금 Control·호스트 브리지·sandbox gateway·doctor가 macOS/arm64 전용이라, Linux 세션과 이미지는 그 전까지 **원격(thin client) 모드**로 Mac의 AgentOS를 연다.

## 1. 현재 상태 점검 (2026-12-13, agentos-next)

### 1.1 웹 데스크톱 셸 (`apps/web`)

| 영역 | 현재 있는 것 | 근거 파일 |
|---|---|---|
| 창 관리 | 여러 창 열기·이동·크기 조절·최대화/최소화, 키보드(방향키) 이동·크기 조절, 창 상태 저장 | `web-desktop.tsx`, `web-desktop-geometry.ts`, `web-desktop-persistence.ts` |
| 바탕화면 | 앱 바로가기 아이콘, 리소스 위젯, 공유 데스크톱 문서·동시 접속 표시 | `desktop-resource-widget.tsx`, `shared-desktop*.ts(x)`, `use-shared-desktop.ts` |
| 런처·검색 | 앱 런처(Spotlight 비슷한 검색), Dock | `desktop-applications.tsx`, `web-desktop.tsx` |
| 메뉴바 | 상태(에이전트·메모리·업그레이드), 계정 메뉴 | `menubar*.tsx`, `desktop-account-menu.tsx`, `statusbar-agent*.tsx` |
| 알림 | 알림 센터(승인 요청 결정 포함), 알림→에이전트 훅 | `notification-center*.ts(x)`, `notification-agent*.ts` |
| 외형 | 라이트/다크 테마, 외형 설정 | `web-desktop-appearance.tsx` (`data-theme`) |
| 모바일 | 반응형 셸 | `responsive-shell.css` |
| 로그인 | 비밀번호 + TOTP + WebAuthn(패스키) | `sign-in.tsx`, `login-security.tsx`, `webauthn-client.ts` |

**앱 목록** (`web-desktop-apps.ts`, 15개 중 런처 표시 12개)

| 그룹 | 앱 (경로) | 런처 | 하는 일 |
|---|---|---|---|
| 작업 | 에이전트 채팅 (`/task-console`) | ✓ | 채팅으로 일 시키기, 명령·하위 에이전트 실시간 보기, 음성 |
| 작업 | 에이전트의 컴퓨터 (`/agent-screen`) | ✓ | 에이전트 가상 컴퓨터 화면 보기·제어권 가져오기 |
| 작업 | 호스트 연결 (`/external-agents`) | ✓ | OpenClaw·Hermes 등 호스트 에이전트 연결·권한 |
| 작업 | 서브 에이전트 (`/agents`) | — | 은퇴(경로만 유지) |
| 작업 | 작업 상세 (`/tasks`) | — | 개별 작업 흐름 |
| 시스템 | AI 프로바이더 (`/model-connections`) | ✓ | 구독 로그인·API 키·남은 한도 |
| 시스템 | 제어판 (`/agent-settings`) | ✓ | 아래 18개 항목 |
| 시스템 | 컴퓨터 관리 (`/macos-vm`) | — | 에이전트용 macOS VM |
| 시스템 | 리소스 모니터 (`/system/metrics`) | ✓ | CPU·메모리·디스크·네트워크 추이 |
| 시스템 | Docker (`/docker`) | ✓ | 컨테이너·이미지·볼륨 |
| 시스템 | 사용량 통계 (`/stats`) | ✓ | 모델·계정별 토큰·비용 |
| 시스템 | 자동화 (`/automations`) | ✓ | 크론·훅·웹훅으로 작업/명령 실행 |
| 시스템 | 도구·스킬 (`/tools`) | ✓ | MCP 서버·스킬·기본 도구 |
| 자료 | 라이브러리 (`/library`) | ✓ | 프롬프트·템플릿·스킬 발행/마켓플레이스 |
| 자료 | Agent Vault (`/vault`) | ✓ | 기억·지식·그래프·온톨로지 |

**제어판 항목** (`control-panel-items.tsx`, 18개): AI 프로바이더 · 서브 실행 한도 · 실행 환경 · MCP 서버 · 도구·스킬 · 웹 검색 · 관측성 · API 토큰 · 로그인 보안 · 에이전트 컴퓨터 · 원격 VM · Obsidian vault · 외부 지식 MCP · 소유자 계정 · 원격 접속 · macOS 호스트 도구 · 외형 · AgentOS 소스 개발.

### 1.2 서비스·외부 접근 (`apps/control`)

| 기능 | 현재 | 근거 |
|---|---|---|
| SNS 채널 | **Discord**(명령·승인·투표·표·프로필·음성 통화, DAVE E2EE 음성), **Telegram**, **Slack**, 채널 페어링·관리자 권한 | `discord-*.ts`, `telegram-*.ts`, `slack-*.ts`, `channel-pairing.ts` |
| 메일 | IMAP 감시(자동화 트리거) | `imap-watch.ts` |
| 원격 접속 | Tailscale Serve/Funnel, Cloudflare 터널 | `remote-access*.ts` |
| API | API 토큰, OpenAI 호환 API | `api-tokens.ts`, `openai-compat-routes.ts` |
| 원격 VM | AWS·GCP·OpenStack | `remote-vm-*.ts` |
| 샌드박스 | Docker 실행, light VM, macOS VZ 샌드박스, 네이티브 exec 샌드박스 | `native-exec-*.ts`, `vz-sandbox-*.ts`, [exec-sandbox.md](exec-sandbox.md) |
| 에이전트 컴퓨터 | macOS VM(VZ), Linux 컴퓨터(= Docker 컨테이너, 하드웨어 VM 아님), 에이전트 브라우저 | `computer-*.ts`, `linux-computer-service.ts`, `browser-*.ts` |
| 음성 | STT/TTS, 실시간 음성, Discord 음성 | `native-voice*.ts`, `discord-voice*.ts` |
| 자동화 | 크론·이벤트 훅·웹훅 | `automation*.ts`, `scheduler.ts` |
| Vault | Obsidian vault, 그래프, 온톨로지, 기억 정리(dream), 가져오기 | `agent-vault-*.ts`, `ontology-*.ts` |
| 업그레이드 | 섀도 빌드·라이브 업그레이드 | `upgrade-*.ts`, [live-upgrade.md](live-upgrade.md) |
| 호스트 | 호스트 브리지(PTY·센서), 터미널 | `apps/host-bridge`, `host-*.ts`, `terminals.ts` |

### 1.3 플랫폼 의존 (Linux로 가는 길의 장애물)

- `scripts/services.ts`: 서비스 등록은 macOS LaunchAgent(`up --foreground --home …`)뿐, Linux 유닛 없음.
- `scripts/doctor.ts`: darwin/arm64만 허용.
- `apps/host-bridge` 의 host-bridge·host-pty·host-sensors: `#![cfg(target_os = "macos")]`.
- openshell sandbox gateway 자산: `aarch64-apple-darwin` 하나.
- `infra/vz/vz-sandbox-runner.swift`: `VZMacOSBootLoader` 만 사용(Linux 게스트 부팅 경로 없음).

### 1.4 동시에 진행 중인 작업 (이 문서는 계획만 포함)

- **macOS 네이티브 셸 앱** `apps/desktop-mac` (Swift 패키지) — 다른 하위 에이전트가 구현 중. 2단계.
- **사용자 활동 추적** (`apps/control/src/activity*.ts`, `apps/web/src/activity*.tsx`) — 다른 하위 에이전트가 구현 중. 5장의 개인정보 원칙을 따라야 한다.

## 2. OS라면 있어야 할 것 vs 현재 — 격차 분석

표기: ✅ 있음 · 🟡 일부/에이전트용만 · ❌ 없음. "단계"는 3장의 어느 단계에서 메우는지.

### 2.1 기본 앱

| 앱 | 현재 | 격차와 방향 | 단계 |
|---|---|---|---|
| 파일 관리자 | 🟡 바탕화면 공유 문서·업로드/다운로드, Vault 브라우저 | 홈 폴더 탐색·미리보기·이동/복사/휴지통 앱. Control에 경로 허용 목록 기반 파일 API 필요 | 1 |
| 텍스트 편집기 | 🟡 Vault 마크다운 편집 | 일반 텍스트/코드 편집기(CodeMirror), 파일 관리자와 연동 | 1 |
| 메모 | 🟡 Vault 노트 | "빠른 메모" 앱 = Vault의 한 폴더(에이전트가 검색 가능) | 1 |
| 캘린더 / 할 일 | 🟡 자동화(크론), 에이전트 루틴 | 캘린더·할 일 앱, CalDAV/ICS 가져오기, 알림 센터 연동 | 1 |
| 메일 | 🟡 IMAP 감시(트리거만) | 읽기 중심 메일 앱(IMAP/SMTP), 에이전트 요약·초안. 보내기는 승인 필수 | 1(후반) |
| 사진·미디어 뷰어 | ❌ | 이미지·PDF·오디오·비디오 뷰어(브라우저 내장 재생기 활용) | 1 |
| 계산기 | ❌ | 작은 앱(단위·환율은 에이전트 도구로) | 1 |
| 시계·알림 | 🟡 알림 센터, 메뉴바 | 세계 시계·타이머·알람 → 알림 센터·SNS | 1 |
| 클립보드 기록 | ❌ | 웹은 브라우저 권한 한계. 네이티브 셸(2·3단계)에서 수집, **옵트인** | 2·3 |
| 스크린샷 | 🟡 에이전트 컴퓨터 화면 캡처 | 소유자 화면 캡처: macOS 앱(ScreenCaptureKit), Linux는 xdg-desktop-portal Screenshot | 2·3 |
| 앱 스토어 | 🟡 라이브러리(프롬프트·스킬 마켓플레이스) | "앱"=웹 데스크톱 앱 + 스킬 + MCP 서버를 같은 카탈로그로. Linux 앱은 Flatpak(Flathub) | 1·3 |
| 시스템 모니터 | ✅ 리소스 모니터, 위젯 | Linux 호스트 수집기(/proc, cgroup)만 추가 | 3a |
| 작업 관리자 | 🟡 서브 에이전트·작업 상세·Docker | 프로세스 목록·종료(호스트), 에이전트 작업과 한 화면 | 1·3a |
| 터미널 | 🟡 에이전트 터미널 보기, 호스트 PTY(macOS) | 소유자용 터미널 앱(xterm.js + 호스트 PTY). Linux PTY 포팅 | 1·3a |
| 브라우저 | 🟡 에이전트 브라우저(샌드박스) | 소유자용 브라우저 창: 웹 데스크톱 안 iframe은 대부분 사이트가 막음 → 2·3단계 셸이 네이티브 브라우저 창/탭을 연다(Linux: labwc 창 모드에서 Chromium 일반 창) | 2·3 |

### 2.2 설정

| 설정 | 현재 | 격차 | 단계 |
|---|---|---|---|
| 디스플레이 | 🟡 외형(테마) | 해상도·배율·다중 모니터: Linux는 wlr-output-management(`wlr-randr`)를 Control이 호출 | 3 |
| 사운드 | ❌ | 출력/입력 장치·볼륨: PipeWire(`wpctl`) | 3 |
| 네트워크 | 🟡 원격 접속(Tailscale/Cloudflare) | Wi-Fi·이더넷·VPN: NetworkManager D-Bus | 3·4 |
| 사용자 | 🟡 소유자 계정 1명, SNS 관리자 | 여러 사용자·손님, Linux 계정과 연결 | 4 |
| 보안 | ✅ 로그인 보안(TOTP·WebAuthn), API 토큰, 승인 정책 | 디스크 암호화(LUKS)·화면 잠금·방화벽 상태 | 3·4 |
| 업데이트 | ✅ AgentOS 업그레이드(섀도·라이브) | OS 업데이트(`bootc upgrade`)와 AgentOS 업데이트를 한 화면·한 승인으로 | 4 |
| 백업 | 🟡 업그레이드 전 백업 | 정기 백업(DB·vault·설정)·복원·외부 대상(S3/SFTP) | 1·4 |
| 날짜·언어·입력기 | ❌ | 시간대·로케일, 한글 입력기(fcitx5) | 3 |
| 전원 | ❌ | 절전·재시작·종료(logind) | 3 |

### 2.3 편의 기능

| 기능 | 현재 | 격차 | 단계 |
|---|---|---|---|
| 전역 검색/런처 | 🟡 앱 검색 | 파일·Vault·대화·설정·명령을 한 검색창에서, 에이전트에게 바로 묻기 | 1 |
| 알림 센터 | ✅ | 방해 금지, 앱별 설정, SNS로 넘기기 규칙 | 1 |
| 단축키 | 🟡 창 키보드 조작 | 전역 단축키 표·설정(런처 열기, 창 전환, 스크린샷). 키오스크 브라우저가 가로채는 키 정리 | 1·3 |
| 위젯 | 🟡 리소스 위젯 | 날씨·캘린더·할 일·에이전트 상태 위젯 | 1 |
| 다중 데스크톱 | ❌ | 작업 공간 전환(웹 데스크톱 상태에 workspace 차원 추가) | 1 |
| 테마/다크 모드 | ✅ | 시스템 설정 따라가기(`prefers-color-scheme`), 배경화면 | 1 |
| 접근성 | 🟡 ARIA·키보드 조작 | 글자 크기·고대비·스크린 리더 점검(Orca/VoiceOver) | 1 |
| 다국어 | ❌ (한국어 고정 문자열) | i18n 추출(한국어 기본, 영어) | 1 |

### 2.4 계정·권한, 패키지, 복구, 외부 접근, 활동 추적

| 영역 | 현재 | 격차 | 단계 |
|---|---|---|---|
| 계정·권한 | 🟡 소유자 1명, SNS 관리자, 에이전트 승인 정책 | Linux 사용자↔AgentOS 소유자 연결, 권한 상승(polkit) 승인 UI | 3·4 |
| 패키지 | 🟡 AgentOS 자체 업그레이드, 스킬/MCP 설치 | OS는 이미지 단위(bootc), 사용자 앱은 Flatpak, 개발 도구는 컨테이너(toolbox/distrobox) | 4 |
| 업데이트 | 🟡 AgentOS만 | OS·AgentOS 2층 업데이트(4단계) | 4 |
| 복구 | 🟡 업그레이드 롤백, TUI doctor | 부팅 실패 시 이전 배포로(`bootc rollback`), 복구 콘솔, 공장 초기화 | 3·4 |
| 외부 접근 | ✅ Discord/Telegram/Slack, Tailscale/Cloudflare, 반응형 웹 | 모바일 PWA(설치형·푸시 알림), Wake-on-LAN | 1 |
| 원격 | ✅ 원격 접속, 원격 VM | 원격 데스크톱(화면 공유)은 셸 단계에서 | 2·3 |
| 개인 활동 추적 | 🟡 다른 에이전트가 구현 중 | 5장 원칙. 수집기는 플랫폼별(macOS 앱, Linux 컴포지터/포털) | 1·2·3 |

## 3. 단계별 계획

| 단계 | 산출물 | 작업량(대략) | 상태 |
|---|---|---|---|
| 1 웹 데스크톱 보강 | 기본 앱·설정·편의 기능(웹) | 큼(앱당 2–5일, 전체 6–10주) | 계획 |
| 2 macOS 네이티브 셸 앱 | `apps/desktop-mac` | 중간 | **다른 에이전트 진행 중** |
| 3 Linux 데스크톱 세션 | 3a 본체 Linux 포팅 · 3b 세션(`infra/os/session`) | 3a 큼(3–5주) · 3b 작음 | **3b 첫 단계 완료** |
| 4 AgentOS Linux 배포판 | 4a OS 이미지 · 4b 앱 내장·2층 업데이트 · 4c 설치/하드웨어 | 4a 작음 · 4b 중간 · 4c 큼 | **4a 첫 단계 완료** |

### 1단계 웹 데스크톱 보강

- **산출물**: 2장 표의 단계 1 항목. 우선순위: 파일 관리자 → 텍스트 편집기·미디어 뷰어 → 전역 검색 → 캘린더/할 일·시계 → 다중 데스크톱 → 메일 → 다국어. 앱은 지금처럼 `web-desktop-apps.ts` 에 등록하고, 서버 기능은 Control 라우트로.
- **위험**: 파일 API는 곧 "웹에서 홈 폴더 접근"이다 — 허용 경로 목록, 소유자 세션 전용, 심볼릭 링크 탈출 방지, 큰 파일 스트리밍, 감사 로그 필요. 에이전트와 소유자가 같은 파일을 동시에 고치는 충돌.
- **검증**: 앱별 vitest + 기존 웹 통합 테스트, 키보드만으로 조작 점검, 모바일 폭 레이아웃.

### 2단계 macOS 네이티브 셸 앱 (진행 중, 이 문서는 범위만)

- **산출물**: 메뉴바 상주 앱이 웹 데스크톱을 창으로 띄우고, 웹이 못 하는 것(전역 단축키, 클립보드 기록, 스크린샷, 알림, 활동 수집, 로그인 시 시작)을 네이티브로 제공. 서비스는 기존 LaunchAgent.
- **위험**: 권한(손쉬운 사용·화면 기록) 요청이 늘어남, 서명·공증 배포.
- **검증**: Swift 테스트, 실제 Mac에서 수동 점검.
- **Linux와 공유할 것**: 셸↔웹 사이 브리지 API(`apps/web/src/native-bridge.ts`)를 플랫폼 공통 계약으로 두면 Linux 셸도 같은 기능 집합을 구현할 수 있다.

### 3단계 Linux 데스크톱 세션

**3a. AgentOS 본체 Linux 포팅 (선행 과제)**

| 할 일 | 내용 |
|---|---|
| 서비스 | `scripts/services.ts` 에 Linux 분기: `infra/os/session/agentos.service` 설치·`systemctl --user` 제어 |
| doctor | linux/arm64·x86_64 허용, 의존성 점검(Docker, Node 24.22.1+, Wayland 세션) |
| 호스트 브리지 | host-pty(openpty/forkpty), host-sensors(/proc, /sys, cgroup v2)의 Linux 구현 |
| sandbox gateway | `x86_64-unknown-linux-gnu`·`aarch64-unknown-linux-gnu` 자산 |
| VZ 기능 | Linux 호스트에서는 끄거나 KVM/QEMU로 대체(에이전트 macOS VM은 Linux에서 불가) |
| 검증 | Linux CI 러너에서 전체 테스트, Debian/Fedora 컨테이너 doctor |

**3b. 데스크톱 세션 (이번에 만든 첫 단계)** — 자세한 내용은 [`infra/os/session/README.md`](../infra/os/session/README.md).

```
greetd + tuigreet ──▶ /usr/share/wayland-sessions/agentos.desktop ("AgentOS")
                       /usr/share/wayland-sessions/agentos-labwc.desktop ("AgentOS (창 모드)")
                        └─ agentos-session cage|labwc
                             ├─ (local) systemctl --user start agentos.service → agentos-service → scripts/agent-os.ts up --foreground
                             └─ cage -d -s -- agentos-browser  /  labwc -C … -S agentos-browser
                                   └─ chromium --kiosk --ozone-platform=wayland boot.html → Control(127.0.0.1:4310) 웹 데스크톱
```

- **서비스는 systemd 사용자 유닛**: AgentOS는 사용자별 설치(0600 상태, 프로세스 기록을 사용자 uid로 확인)이고 macOS에서도 LaunchAgent(사용자 단위)라 시스템 유닛이 아니라 사용자 유닛으로 맞췄다. 같은 명령(`node --import tsx/loader.mjs scripts/agent-os.ts up --foreground --home …`)을 쓰고, `KillMode=process`(감독 프로세스가 직접 하위 프로세스를 정리, 진행 중 작업은 죽이지 않음), 설정 오류는 종료 코드 78로 재시작 안 함.
- **두 세션**: "AgentOS"(cage, 브라우저 하나를 전체 화면) / "AgentOS (창 모드)"(labwc, 터미널 foot 등 Linux 창도 함께, Super+Enter). 브라우저 창을 닫으면 로그인 화면으로, 브라우저가 죽으면 재시작(60초에 5회 넘으면 종료), Ctrl+Alt+F2 복구 콘솔.
- **두 모드**: `local`(이 기기에서 AgentOS 실행) / `remote`(thin client — Mac의 AgentOS를 Tailscale 주소로 연다). 3a 전에는 remote 모드가 현실적인 사용법이다.
- **부팅 화면** `boot.html`: Control이 응답할 때까지 기다렸다가 웹 데스크톱으로 이동, 시간이 지나면 진단 명령 안내. http(s) 대상만 따라간다.
- **위험**: 키오스크 브라우저가 시스템 단축키를 먹음, Chromium Wayland(ozone)·GPU 드라이버별 문제, 웹 데스크톱 로그인 쿠키가 브라우저 프로필에 남음(프로필은 0700). 사용자 유닛이라 로그아웃하면 서비스도 멈춤 → 상시 실행은 `loginctl enable-linger`.
- **다음 작업**: 셸↔웹 브리지(2단계 계약)를 Linux에서 구현하는 작은 데몬 — 스크린샷(xdg-desktop-portal), 클립보드(wl-clipboard), 출력·사운드·네트워크 설정(wlr-randr, wpctl, NetworkManager), 전원(logind).

**데스크톱 셸 기술 비교**

| 방식 | 장점 | 단점 | 판단 |
|---|---|---|---|
| **키오스크 컴포지터(cage/labwc) + Chromium 키오스크** | 지금 웹 데스크톱 그대로, 코드 거의 없음, Wayland 보안 모델, 컴포지터가 작아 이미지에 넣기 쉬움, ChromeOS·Ubuntu Frame과 같은 계열 | 네이티브 기능(클립보드·스크린샷·설정)은 별도 데몬 필요, 브라우저 업데이트 따라가기 | **추천(지금)** |
| Tauri / Electron 셸 | 네이티브 API를 JS에서 바로, macOS·Linux 같은 코드(Tauri) | 데스크톱 세션 자체(창 관리·로그인)는 여전히 컴포지터 필요, Electron은 무겁고 Tauri는 Linux에서 WebKitGTK(Chromium과 렌더링 차이) | 3b 다음에 브리지 데몬이 커지면 재검토 |
| 네이티브 GTK/Qt 셸(패널·런처 직접) | 가장 "OS 같은" 통합, 다중 창·트레이 | 웹 데스크톱과 이중 UI, 작업량 가장 큼 | 비추천 |

### 4단계 AgentOS Linux 배포판

- **4a (완료)**: bootc 이미지 [`infra/os/image/Containerfile`](../infra/os/image/README.md) — Fedora bootc 45 + 3b 세션 + greetd/tuigreet + cage/labwc/foot + Chromium + Noto CJK + PipeWire + moby-engine/docker-compose + Node 24 + Tailscale. 부팅 대상 graphical, greetd·docker·tailscaled 켬, `agentos.service` 전 사용자 활성, 자동 재부팅 업데이트 타이머 끔. AgentOS 앱은 아직 이미지에 넣지 않음(3a 전).
- **4b-1 OS 에디션 (2026-12-13 완료, VM 부팅 검증)**: 이미지에 AgentOS 본체를 넣었다 — app-build 단계(nodejs24·cargo)에서 `pnpm install --frozen-lockfile`·`pnpm build:web`·host-bridge·exec 헬퍼 빌드, 결과만 `/usr/lib/agentos/app`(읽기 전용). **시스템 서비스** `agentos.service`(사용자 `agentos` uid 940, `AGENT_OS_HOME=/var/lib/agentos`, 첫 부팅 `agent-os setup` 자동, 소유자 계정은 웹 `/sign-in` 첫 설정), greetd `initial_session` → `agentos-kiosk` → cage → Chromium 키오스크(labwc 선택). 에디션 표식 `/usr/lib/agentos/edition`=`os`·`image-version`·os-release `VARIANT_ID=agentos`. 빌드 `scripts/build-os-image.ts`(image → bootc-image-builder raw 디스크 → 로컬 레지스트리), 부팅 `scripts/linux-vm.ts create --os-image`/`os-check`. 결과·수치: [infra/os/image/README.md](../infra/os/image/README.md).
- **4b**: 3a 뒤 빌드 단계에서 `pnpm install --frozen-lockfile && pnpm build` 한 앱을 `/usr/lib/agentos/app` 에 넣고 첫 로그인 때 사용자 데이터로 시드. **2층 업데이트**:
  - OS 층: `bootc upgrade`(다음 부팅에 적용, 실패 시 `bootc rollback`). `/usr` 는 이미지, `/etc` 는 3-way 병합, `/var`·`/home` 은 유지.
  - AgentOS 층: 지금의 업그레이드(섀도 빌드·DB 마이그레이션·라이브 재적재)를 사용자 데이터 영역에서 그대로. OS 롤백은 AgentOS DB를 되돌리지 않으므로, 이미지에 든 AgentOS 버전이 사용자 데이터의 스키마보다 낮으면 실행을 거부하고 데이터 쪽 버전을 쓰게 한다.
  - AgentOS 업데이트 화면에서 "OS 업데이트 준비됨 → 재부팅 시점 선택"을 승인으로 처리(자동 재부팅 금지).
- **4c**: 설치 ISO(anaconda-iso)·디스크 이미지(qcow2/raw)·첫 부팅 설정(계정·Wi-Fi·AgentOS setup 마법사), 하드웨어(`HARDWARE=pc`: linux-firmware, Wi-Fi), 디스크 암호화(LUKS+TPM), 복구 미디어, 서명된 이미지(cosign) 와 채널(stable/beta).
- **위험**: 이미지 크기(4a 압축 전 5.83 GB, 4b-1 본체 포함 8.76 GB / 압축 2.41 GB), x86_64 빌드는 Apple Silicon에서 에뮬레이션이라 느림(CI 필요), 실기기 GPU·Wi-Fi 다양성, Fedora 릴리스 주기(약 6개월)마다 기반 이미지 올리기, bootc-image-builder는 rootful Podman 또는 privileged Docker(Docker Desktop에서는 `--cgroupns=host`) 필요.
- **검증**: Docker 빌드 + `bootc container lint` + 컨테이너 안 systemd 기동(완료, 6장) → VM 실제 부팅·업데이트·롤백(완료, 6.4) → 실기기 1종.

**배포판 방식 비교**

| 방식 | 빌드 | 업데이트·롤백 | AgentOS와의 궁합 | 판단 |
|---|---|---|---|---|
| **Fedora bootc** (OCI 이미지가 곧 OS) | `Containerfile` — 지금 Docker 빌드 체계·레지스트리·캐시 그대로 | `bootc upgrade`/`rollback` 원자적, 이전 배포가 부트 항목으로 남음, `bootc switch` 로 채널 | 최상: 이미 이미지 기반 업그레이드·Docker를 쓰는 프로젝트, 이 Mac의 Docker로 빌드 검증됨. Universal Blue(Bazzite 등)가 같은 방식의 데스크톱 배포판 선례 | **추천** |
| mkosi (systemd) | 선언형 설정으로 Debian/Fedora/Arch 이미지, UKI·dm-verity | 직접 구성: systemd-sysupdate A/B 파티션 | 유연·보안 강함(verity 서명)이나 업데이트 체계를 직접 조립해야 함, 빌드에 root·루프 장치 | 4c 이후 "봉인 이미지" 필요 시 재검토 |
| Debian live-build | live ISO + 설치기 | 일반 apt(원자적 아님), 롤백 없음 | 익숙하지만 "관리되는 OS" 요구(원자 업데이트·롤백)에 약함 | 비추천 |
| NixOS | 선언형 구성(flake) | 세대 단위 원자 전환·롤백 우수 | Nix 언어·생태계 학습 비용, Node/pnpm 빌드를 Nix로 포장해야 함, 기존 Docker 체계와 이중화 | 기술적으로 훌륭하나 비용 큼 |
| Ubuntu Core / Frame | snap 기반 키오스크 | snap 트랜잭션 | snap 패키징·스토어 종속 | 비추천 |

**추천 이유(bootc)**: (1) OS 빌드가 `Containerfile` 하나라 AgentOS 개발 흐름(Docker 빌드·레지스트리)과 같은 도구로 된다. (2) 업데이트가 원자적이고 이전 배포로 되돌리기가 기본 기능이다 — "실제 OS처럼 관리"의 핵심. (3) 같은 이미지로 VM 디스크·설치 ISO·클라우드 이미지를 만든다(bootc-image-builder). (4) 이 Mac에서 바로 빌드·검증이 됐다. 단점은 Fedora 기반 고정(Debian 계열 bootc는 아직 성숙하지 않음)과 이미지 크기.

## 4. 단계별 위험 요약

| 위험 | 영향 | 대응 |
|---|---|---|
| 본체가 macOS 전용 | Linux에서 local 모드 불가 | 3a를 4b보다 먼저. 그 전엔 remote 모드 |
| 에이전트 macOS VM(VZ)은 Linux에서 불가 | "에이전트의 컴퓨터" 일부 기능 축소 | Linux에서는 Linux 컴퓨터(Docker)·원격 VM으로 대체 |
| 웹에서 홈 폴더·클립보드 접근 | 보안 사고 범위 확대 | 소유자 세션 전용, 경로 허용 목록, 옵트인, 감사 로그 |
| OS 롤백과 앱 데이터 불일치 | 롤백 후 AgentOS 시작 실패 | 2층 업데이트(4b), 스키마 버전 확인 |
| 하드웨어 다양성 | 실기기 화면·Wi-Fi 실패 | 대상 하드웨어 1–2종으로 시작(소유자 결정) |

## 5. 개인정보 원칙 (활동 추적·SNS)

활동 추적(다른 에이전트가 구현 중)과 이후 클립보드·스크린샷·브라우저 기록 같은 모든 수집 기능에 적용한다.

1. **로컬 저장**: 수집 데이터는 이 기기의 AgentOS 데이터 영역(0600/0700)에만. 외부 서비스·모델 프로바이더로 원본을 보내지 않는다.
2. **기본 꺼짐**: 설치 직후 모든 수집기는 꺼져 있다.
3. **항목별 동의**: 앱 사용 시간, 창 제목, 브라우저 기록, 클립보드, 스크린샷 등 종류마다 따로 켜고 끈다. 켤 때 무엇을·얼마나·어디에 저장하는지 보여 준다. 앱/사이트 제외 목록, 일시 정지.
4. **보존 기한**: 종류별 보존 기간(예: 30일) 뒤 자동 삭제.
5. **삭제·내보내기**: 기간·종류별 삭제, 전체 삭제, JSON/CSV 내보내기.
6. **에이전트 접근 통제**: 에이전트는 소유자가 허용한 범위에서 요약 도구로만 읽는다(원본 대량 조회 금지).
7. **SNS로는 요약만, 소유자가 요청할 때**: Discord·Telegram·Slack으로 원본을 보내지 않고, 소유자(또는 소유자가 지정한 관리자)가 요청할 때 요약만 보낸다. 그룹 채널에는 보내지 않는다.
8. **표시**: 수집 중일 때 메뉴바에 표시.

## 6. 검증

### 6.1 이번에 실행한 검증 (2026-12-13, 이 Mac: Docker Desktop, arm64)

| 명령 | 결과 |
|---|---|
| `infra/os/verify.sh session` (debian:trixie 컨테이너) | **통과.** greetd 0.10.3·tuigreet 0.9.1·cage 0.2.0·labwc 0.8.3·chromium 156·firefox-esr 153·foot·fonts-noto-cjk 설치 가능 확인, `install.sh --with-greetd`(greeter `_greetd`), shellcheck 경고 0, `systemd-analyze verify agentos.service` 경고 0(systemd 257), `desktop-file-validate` 두 세션 통과, greetd TOML 파싱·tuigreet 옵션 존재, cage `-d -s`·labwc `-C -S` 존재, labwc rc.xml 정상, 가짜 브라우저로 런처 동작(설정 우선순위, 코드 미실행, URL 인코딩, 창 닫으면 세션 종료, 충돌 재시작 한도), `agentos-service` 체크아웃 없음→78·remote→0·잘못된 모드→78 |
| `infra/os/verify.sh image` (fedora-bootc:45, 일회용 buildx 빌더) | **통과.** 빌드 + `bootc container lint` 14 통과(1 건너뜀, 경고 0). 기본 대상 graphical, greetd·docker·tailscaled enabled, `agentos.service` 전역 사용자 enabled, 자동 업데이트 타이머 disabled, Node v24.22.3, cage 0.3.1·labwc 0.20.2·greetd 0.10.3·chromium 158·moby 29.10.1, 세션 2개 설치. 이미지 5.83 GB(압축 전) |
| 같은 명령의 `boot` 부분 (특권 컨테이너에서 systemd PID 1) | **통과.** docker·tailscaled·greetd active, tuigreet 실행 중, linger 사용자의 user manager active, `agentos.service` 설치 전 → 종료 78(재시작 안 함), remote 모드 → 정상 종료 0. 시스템 상태 degraded는 컨테이너에서 bootloader-update.service가 실패하는 것(예상) |
| `npx vitest run tests/integration/os-session.test.ts` | **7/7 통과** — 세션이 macOS LaunchAgent와 같은 명령을 쓰는지, 기본 Control 포트·Node 하한, 세션 파일·실행 권한, boot.html 스크립트, 이미지가 install.sh·lint를 쓰는지, `infra/os` 의 모든 파일이 업그레이드 plan 규칙(`sourcePatchPathProblem`)을 통과하는지 |

`verify.sh` 는 끝나면 만든 이미지·빌더를 지운다(기반 이미지는 남김).

### 6.2 하지 못한 것 (4a 당시 — 6.4에서 대부분 해결)

- **실제 부팅(커널·부트로더·DRM·VT)** (6.4에서 VM으로 확인): 컨테이너는 커널을 부팅하지 않으므로 cage/labwc가 실제 화면을 잡는지, Chromium이 GPU로 그리는지, greetd가 VT에서 로그인 후 세션을 띄우는지는 확인하지 못했다.
- **디스크/ISO 생성**: bootc-image-builder는 rootful Podman이 필요한데 이 Mac에는 Podman이 없다.
- **local 모드**: 3a 전이라 Linux에서 AgentOS 본체가 돌지 않는다.

### 6.3 부팅 검증 방법 (4a 당시 정리 — 2번 경로로 구현함)

AgentOS의 기존 VM 기능으로는 바로 할 수 없다:
- `infra/vz/vz-sandbox-runner.swift` 는 `VZMacOSBootLoader` 만 쓴다(macOS 게스트 전용).
- 제어판의 "Linux 컴퓨터"(`linux-computer-service.ts`)는 Docker 컨테이너이지 하드웨어 VM이 아니다.

가능한 경로(쉬운 순):

1. **AgentOS 원격 VM(OpenStack/AWS/GCP)**: `build.sh disk qcow2`(또는 `raw`) 결과를 OpenStack Glance에 올려 인스턴스로 부팅, 콘솔(noVNC)로 greetd·세션 확인. 이미 쓰는 기능이라 추가 코드가 없다. 단 디스크 이미지를 만들 Linux 빌드 호스트(또는 rootful Podman)가 필요하고 비용이 든다.
2. **VZ 러너에 Linux 게스트 추가**: Virtualization.framework는 macOS 13+에서 `VZEFIBootLoader`(UEFI)로 일반 Linux arm64 디스크를 부팅하고 `VZVirtioGraphicsDeviceConfiguration` 으로 화면을 준다. 러너에 EFI 부트 경로를 추가하면 이 Mac에서 `qcow2→raw` 변환한 arm64 디스크를 부팅해 볼 수 있다(코드 작업, 3a와 함께).
3. **소유자가 직접(가장 빠름)**: `brew install podman qemu` → `podman machine init --rootful` → `ENGINE=podman infra/os/image/build.sh disk qcow2` → `qemu-system-aarch64 -M virt -accel hvf -cpu host -m 4096 -bios edk2-aarch64-code.fd -device virtio-gpu-pci -drive file=disk.qcow2,if=virtio …` 또는 UTM에서 qcow2 열기.

부팅 확인 항목: greetd(tuigreet)에 "AgentOS"·"AgentOS (창 모드)"가 보임 → 로그인 → cage 전체 화면 Chromium → boot.html → remote 모드면 Mac AgentOS 로그인 화면, Ctrl+Alt+F2 콘솔, 창 닫으면 로그인 화면 복귀, `bootc status`·`bootc upgrade`·`bootc rollback` 한 번씩.

### 6.4 OS 에디션 실제 부팅·업데이트 검증 (2026-12-13, 이 Mac: Apple Silicon 8 GB, VZ VM 2 CPU/3 GiB)

| 단계 | 결과 |
|---|---|
| 이미지 빌드 `scripts/build-os-image.ts image` | 성공 3회(399 s·430 s·347 s, 첫 빌드 8분52초). `bootc container lint` 14 통과·경고 0. 8.76 GB(압축 2.41 GB) |
| 디스크 `disk --method bib` (bootc-image-builder, Docker Desktop privileged) | 성공(7분31초, `--cgroupns=host` 필요). raw 30 GiB 논리 / 5.7 GiB 실사용 |
| VM 첫 부팅(v1) | 9 s 만에 SSH. edition `os`, `bootc status` 정상, 하지만 **ready 실패**: `.build/`·`.build/host-bridge/` 가 0700 root — 뒤 레이어의 chmod가 ostree 배포에 반영되지 않음(Docker 컨테이너에선 정상) → 빌드 단계 레이어에서 chmod + 최종 단계에서 `setpriv` 로 agentos 접근을 빌드 때 검사 |
| `bootc switch 192.168.64.1:5050/agentos-os:latest` → 재부팅(v2) | **ready true**, `/api/health` `{"platform":"linux","arch":"arm64","edition":"os"}`, 실패 unit 없음 |
| `bootc rollback` → 재부팅 → v1, 다시 `rollback` → v2 | 두 방향 모두 image-version 바뀜 확인 |
| v2 재부팅 | **실패 발견**: chronyd가 서비스 시작 3 s 뒤 시계를 -1.18 s step → supervisor가 `ps lstart` 기반 식별 불일치로 exit 0 철수, Control 고아. 이미지 대응: `time-sync.target` 뒤 시작, `chrony-wait` 활성(≤90 s), `Restart=always` |
| v3 빌드 → push → VM `bootc upgrade` | 레이어 15개 603 MB, 80 s → 재부팅 → v3. agentos @9.7 s(chrony-wait 7 s 뒤), ready |
| `--gui` 키오스크 | greetd 자동 로그인 → cage(virtio-gpu 1280x800) → `chromium --kiosk --ozone-platform=wayland`. 화면 캡처(grim) OCR: "Agent OS · 이 Mac의 첫 시작 · 소유자 계정을 만들고… · 이름/아이디/비밀번호 · 호스트 확인용 bootstrap secret" |
| 일반 재부팅(v3) | 자동 시작, step(-1.42 s)이 시작 전에 끝남, NRestarts 0, ready |

남은 문제(코드 쪽): ① `scripts/services.ts` `processIdentity` 가 `ps -o lstart`(벽시계) 비교라 시계 step에 깨진다 — Linux는 `/proc/<pid>/stat` starttime 사용 권장. ② 첫 설정 화면 문구 "이 Mac의 첫 시작"이 OS 에디션에서도 나온다. ③ 키오스크만 있는 기기에서 "bootstrap secret"을 어디서 보는지 안내가 없다(지금은 콘솔에서 `/var/lib/agentos/private/bootstrap-secret`).

## 7. 소유자가 정해야 할 것

| 결정 | 선택지 | 추천 |
|---|---|---|
| 배포판 기반 | Fedora bootc / Debian(mkosi) / NixOS | Fedora bootc (위 비교) |
| 하드웨어 대상 | arm64 VM만 / x86_64 미니 PC / 특정 노트북 | 1차 VM(arm64·x86_64) → x86_64 미니 PC 1종 |
| 브라우저 엔진 | Chromium / Firefox | Chromium(웹 데스크톱 개발 기준, Wayland 키오스크 안정) — 세션은 Firefox도 지원 |
| 기본 세션 | cage 전체 화면 / labwc 창 모드 | cage 기본, 개발자는 labwc |
| Linux에서 local vs remote | Linux 기기에서 본체 실행 / Mac 본체에 붙는 단말 | 3a 끝날 때까지 remote, 이후 local |
| 이미지 배포처 | ghcr.io / 자체 레지스트리 | ghcr.io(공개 저장소면 무료), cosign 서명 |
| 3a 착수 시점 | 지금 / 1단계 이후 | 1단계와 병행(서비스·doctor부터) |
| 다중 사용자 | 소유자 1명 / 가족·팀 | 1명으로 시작 |

## 8. 다음 단계 (우선순위)

1. **3a 시작 — `scripts/services.ts`·`doctor.ts` Linux 분기**: 만든 `agentos.service` 를 설치·제어하고, Linux에서 doctor가 통과하게. Linux CI(arm64·x86_64) 추가.
2. ~~실제 부팅 1회~~ (완료, 6.4). 다음: OS 에디션 남은 문제 3개(6.4), TLS 레지스트리·cosign 서명 채널, 설치 ISO(anaconda-iso)와 실기기(x86_64, `HARDWARE=pc`) 1종.
3. **1단계 핵심 앱 3개**: 파일 관리자(Control 파일 API 포함) → 텍스트 편집기·미디어 뷰어 → 전역 검색.
4. **셸 브리지 계약 공통화**: macOS 앱(2단계)이 쓰는 `native-bridge` 기능 목록을 플랫폼 공통 계약으로 정리하고, Linux 브리지 데몬(스크린샷·클립보드·디스플레이·사운드·네트워크·전원) 설계.
5. **2층 업데이트 설계(4b)**: OS(`bootc`)와 AgentOS 업그레이드를 한 승인 흐름으로, 롤백 시 데이터 스키마 확인. 그 다음 첫 부팅 설정 마법사.

## 9. 참고 자료

- bootc 소개·상태: https://bootc.dev/bootc/
- bootc 파일시스템(`/usr`·`/etc`·`/var`): https://bootc.dev/bootc/bootc-filesystem.7.html
- bootc rollback: https://bootc.dev/bootc/man/bootc-rollback.8.html
- Fedora bootc 문서: https://docs.fedoraproject.org/en-US/bootc/
- bootc-image-builder: https://github.com/osbuild/bootc-image-builder
- Universal Blue(bootc 기반 데스크톱 배포판 선례): https://universal-blue.org/
- mkosi: https://github.com/systemd/mkosi · https://mkosi.systemd.io/
- systemd-sysupdate: https://www.freedesktop.org/software/systemd/man/latest/systemd-sysupdate.html
- Debian Live Manual(live-build): https://live-team.pages.debian.net/live-manual/
- NixOS 매뉴얼: https://nixos.org/manual/nixos/stable/
- cage(Wayland 키오스크): https://github.com/cage-kiosk/cage
- labwc: https://labwc.github.io/
- greetd: https://sr.ht/~kennylevinsen/greetd/ · tuigreet: https://github.com/apognu/tuigreet
- Desktop Entry 명세(wayland-sessions 파일 형식): https://specifications.freedesktop.org/desktop-entry-spec/latest/
- systemd 사용자 유닛·linger: https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html · https://www.freedesktop.org/software/systemd/man/latest/loginctl.html
- xdg-desktop-portal(스크린샷 등): https://flatpak.github.io/xdg-desktop-portal/
- Flathub: https://flathub.org/
- Tauri: https://v2.tauri.app/ · Electron: https://www.electronjs.org/
- Ubuntu Frame(키오스크 선례): https://mir-server.io/ubuntu-frame
- Apple Virtualization `VZEFIBootLoader`: https://developer.apple.com/documentation/virtualization/vzefibootloader
- Fedora bootc 기반 이미지(quay.io/fedora/fedora-bootc): https://docs.fedoraproject.org/en-US/bootc/getting-started/
- bootc 설치(to-disk, --via-loopback, --root-ssh-authorized-keys): https://bootc.dev/bootc/bootc-installation.7.html · https://bootc.dev/bootc/man/bootc-install-to-disk.8.html
- bootc 사용자·그룹(sysusers.d): https://bootc.dev/bootc/building/bootc-users-and-groups.7.html · 커널 인자(kargs.d): https://bootc.dev/bootc/building/bootc-kernel-arguments.7.html
- bootc switch/upgrade: https://bootc.dev/bootc/man/bootc-switch.8.html · https://bootc.dev/bootc/man/bootc-upgrade.8.html
- bootc-image-builder 사용법: https://osbuild.org/docs/bootc/
- os-release(VARIANT, VARIANT_ID, IMAGE_ID, IMAGE_VERSION): https://www.freedesktop.org/software/systemd/man/latest/os-release.html
- chronyc waitsync(chrony-wait): https://chrony-project.org/doc/4.6/chronyc.html
