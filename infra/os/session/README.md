# AgentOS Linux 데스크톱 세션

일반 Linux(Debian 13, Fedora 45 등)에 설치해 로그인 화면에서 **"AgentOS"** 를 고르면 AgentOS 웹 데스크톱이 전체 화면으로 뜨는 세션이다. 로드맵: [docs/agentos-os-roadmap.md](../../../docs/agentos-os-roadmap.md) 3단계.

```
greetd + tuigreet ──▶ /usr/share/wayland-sessions/agentos.desktop
                        └─ agentos-session cage|labwc
                             ├─ systemctl --user start agentos.service   (local 모드)
                             │     └─ agentos-service → node … scripts/agent-os.ts up --foreground --home …
                             └─ cage -d -s -- agentos-browser  /  labwc -C … -S agentos-browser
                                   └─ chromium --kiosk --ozone-platform=wayland file:///usr/share/agentos/boot.html?target=…
                                         └─ Control(127.0.0.1:4310)이 응답하면 웹 데스크톱으로 이동
```

## 파일

| 파일 | 설치 위치 | 역할 |
|---|---|---|
| `agentos.service` | `/usr/lib/systemd/user/` | AgentOS 감독 프로세스를 systemd **사용자** 유닛으로 실행 (macOS LaunchAgent와 같은 명령) |
| `agentos-service` | `/usr/libexec/agentos/` | 유닛의 ExecStart. 소스·node_modules·Node 24.22.1+·setup 여부를 확인하고 `up --foreground` 실행 |
| `agentos-session` | `/usr/libexec/agentos/` | Wayland 세션 진입점. 서비스 시작 후 cage 또는 labwc 실행 |
| `agentos-browser` | `/usr/libexec/agentos/` | 키오스크 브라우저(Chromium 우선, Firefox 대체). 창을 닫으면 세션 종료, 충돌하면 재시작(60초에 5회 넘으면 종료) |
| `agentos-env` | `/usr/libexec/agentos/` | 설정 파일 파서(코드 실행 없음, `AGENTOS_*`/`AGENT_OS_*` 키만) |
| `session.env` | `/usr/share/agentos/` | 기본 설정. `/etc/agentos/session.env`, `~/.config/agentos/session.env` 순으로 덮어씀(환경 변수가 최우선) |
| `boot.html` | `/usr/share/agentos/` | 부팅 화면: Control 응답을 기다렸다가 웹 데스크톱으로 이동, 실패 시 복구 안내 |
| `agentos.desktop`, `agentos-labwc.desktop` | `/usr/share/wayland-sessions/` | 로그인 매니저가 보여 주는 세션 2개: "AgentOS"(cage, 전체 화면 하나) / "AgentOS (창 모드)"(labwc, 터미널 등 Linux 창 함께) |
| `labwc/` | `/usr/share/agentos/labwc/` | 창 모드의 labwc 설정(Super+Enter = foot 터미널) |
| `greetd-config.toml` | `/etc/greetd/config.toml` (`--with-greetd`) | tuigreet로 세션을 고르는 greetd 설정. 자동 로그인 예시 포함 |
| `install.sh` | — | 위 파일 설치(`--prefix`, `--destdir`, `--with-greetd`) |

## 설치 (Debian 13 / Ubuntu 24.04+ / Fedora 45)

```sh
# 1) 세션 구성 요소
sudo apt install greetd tuigreet cage labwc chromium foot fonts-noto-cjk        # Debian/Ubuntu
sudo dnf install greetd tuigreet cage labwc chromium foot google-noto-sans-cjk-fonts  # Fedora
# 2) 세션 파일
sudo infra/os/session/install.sh --with-greetd
sudo systemctl disable gdm sddm lightdm 2>/dev/null; sudo systemctl enable greetd
# 3) (local 모드) AgentOS 설치 — Linux 호스트 포팅(로드맵 3a) 이후에만 실제로 동작한다
git clone https://github.com/jung-geun/agent-os.git ~/.local/share/agentos-app
cd ~/.local/share/agentos-app && pnpm install --frozen-lockfile && pnpm build
pnpm agent-os setup --home ~/.local/share/agentos --vault /absolute/vault
systemctl --user enable agentos.service
```

### 원격(thin client) 모드 — 지금 바로 쓸 수 있는 방법

AgentOS 본체는 아직 macOS 전용이다(`scripts/doctor.ts` 가 darwin/arm64만 허용, 호스트 브리지·PTY·센서가 `#![cfg(target_os = "macos")]`, sandbox gateway 자산이 `aarch64-apple-darwin` 하나). 그 전까지 Linux 기기는 Mac의 AgentOS를 여는 전용 단말로 쓴다.

```sh
mkdir -p ~/.config/agentos
cat > ~/.config/agentos/session.env <<'EOF'
AGENTOS_MODE=remote
AGENTOS_URL=https://<mac>.<tailnet>.ts.net/
EOF
```

Mac 쪽은 제어판 → 원격 접속(Tailscale Serve 또는 Cloudflare)으로 공개 주소를 열어 둔다.

## 운영

| 할 일 | 명령 |
|---|---|
| 서비스 상태·로그 | `systemctl --user status agentos` · `journalctl --user -u agentos -n 100` · `~/.local/state/agentos/session.log` |
| 로그인 없이 상시 실행 | `sudo loginctl enable-linger $USER` |
| 유지보수 중지 / 재개 | `pnpm agent-os down` (감독 프로세스는 대기) / `pnpm agent-os up` |
| 세션 끝내기 | AgentOS 창 닫기(Alt+F4) → 로그인 화면 |
| 복구 콘솔 | Ctrl+Alt+F2 (cage `-s`) |

`systemctl --user stop agentos` 는 감독 프로세스에만 SIGTERM을 보낸다(`KillMode=process`). 감독 프로세스는 진행 중 작업이 없을 때만 Control·브리지·게이트웨이를 내리고, 작업이 남아 있으면 강제로 죽이지 않는다 — `scripts/services.ts` 의 macOS 동작과 같다.

## 검증

`infra/os/verify.sh session` (Docker만 있으면 Mac에서도 실행): Debian 컨테이너에 설치 후 `systemd-analyze verify`, `desktop-file-validate`, `shellcheck`, greetd TOML·greeter 계정, tuigreet/cage/labwc 옵션 존재, 가짜 브라우저로 런처 동작(설정 우선순위, 코드 미실행, URL 인코딩, 충돌 재시작 한도, 종료 코드 78)을 확인한다. 정적 검사는 `tests/integration/os-session.test.ts`.
