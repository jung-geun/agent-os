# AgentOS Rust·Go 전환 계획

작성 2026-12-20 · 대상: 작업 사본 `agentos-next` · 근거: [philosophy.md](philosophy.md) 6절, [agentos-os-roadmap.md](agentos-os-roadmap.md), [editions.md](editions.md), [zero-downtime-update.md](zero-downtime-update.md), [release.md](release.md)

> 소유자 요청: "소스는 rust 와 go 를 기반으로 개발이 되어야함. 이는 시스템에서 가볍게 동작하고 반응성과 메모리 효율성을 높이기 위함임. 웹 프레임워크를 위해 지금은 ts 를 사용하였지만 외부 라이브러리를 사용하여 동작하지 않는다면 기능적으로 모두 가벼운 go, rust 기반으로 전환해야함. 내부 백그라운드 프로세스와 시스템들은 rust 로 작업해야함."

표기: **[실측]** = 이번에 직접 잰 값(명령·원시값은 부록 A·B), **[추정]** = 근거를 적은 계산·외삽, **[코드]** = 저장소를 읽어 확인한 사실.

---

## 0. 한 장 요약

**권장안**
1. **교살자 패턴으로 모듈 단위로 바꾼다.** 한 번에 갈아엎지 않는다. 이미 성공한 선례가 있다. 호스트 브리지는 TS에서 Rust로 옮겼고(`infra/host-tools/host-bridge`, 6,546줄, crate 0개), 유닉스 소켓 위 HTTP+JSON과 차등 시험 바이너리(`diff_core`, `diff_ssh`)를 쓴다. 같은 틀을 그대로 넓힌다.
2. **언어 배치**
   - **Rust**: 내부 백그라운드 프로세스와 시스템 전부. supervisor·라우터, 지표 수집기, 디스크 스캐너, cron·hook 엔진, 파일 감시, 센티널, 음성 파이프라인, 호스트 도구.
   - **Go**: 사람용 CLI·TUI(1단계부터), Control 코어의 HTTP 게이트웨이(3단계).
   - **TypeScript 유지**: 웹 UI(React)와 외부 SDK에 묶인 부분. 에이전트 루프 `pi-agent-core`·`pi-ai`, openclaw 프로바이더, MCP SDK, Playwright, better-auth가 여기에 든다.
3. **경계는 하나로 통일한다.** 유닉스 소켓 위 HTTP/1.1+JSON에 Bearer 토큰을 붙이고, 스트림은 SSE로 보낸다. 호스트 브리지와 같은 방식이다. 스키마의 단일 출처는 zod(`packages/contracts`)이고, `z.toJSONSchema`로 뽑아 Rust·Go 타입을 만든다. `z.toJSONSchema`는 이미 3곳에서 쓰고 있다.

**첫 단계(1단계, PR 3개)**: ① Rust supervisor·L4 라우터, ② Rust 디스크 스캐너, ③ Rust 지표 수집기(Prometheus+node_exporter 대체, Prometheus는 선택 사항으로 남김). 사람용 입구로 Go `agentos` CLI의 `status`·`disk`·`metrics` 하위 명령을 함께 만든다.

**예상 이득 (숫자)**

| 항목 | 지금 | 전환 후 목표 | 근거 |
|---|---|---|---|
| supervisor 상주 메모리 | 이 Mac 운영 footprint **110.9 MB**(peak 315.9 MB) [실측], neo RSS **82~279 MB** [실측] | **≤ 5 MB** | Rust 미니 서버 유휴 RSS 2.0 MB, host-bridge 1.15 MB [실측] |
| 지표 수집기 | Prometheus **84.7 MB** + node_exporter **15.9 MB** = **100.6 MB** [실측] | **≤ 15 MB** | 같은 근거. SQLite 시계열 저장소는 이미 있음(`metrics-history-store.ts`) [추정] |
| 1단계 합계 | ≈ 211 MB | ≈ 20 MB | **약 190 MB 감소** [추정] |
| Control | 운영 footprint **746 MB** [실측], neo 새로 띄우면 452~480 MB, 시작(health) 2.5~2.8 s(캐시 있음)·14 s(첫 실행) [실측] | 3단계: Go 코어 ≤ 40 MB·시작 ≤ 200 ms, 그 뒤에 TS 에이전트 워커 | Go 미니 서버 16 MB·시작 10.6 ms [실측], 워커 크기는 [추정] |
| CLI 시작 | `node+tsx` 바닥값 54 ms, contracts만 불러도 113 ms [실측] | Go ≤ 15 ms | Go 서버 시작 10.6 ms, Rust 7 ms [실측] |

---

## 1. 현황 지도

### 1.1 언어·규모 [코드, 실측: `wc -l`, 시험 파일 제외]

| 위치 | 파일 | 줄 | KB | 비고 |
|---|---:|---:|---:|---|
| `apps/control/src` | 420 | 92,801 | 7,279 | Control 본체(Fastify) |
| `apps/web/src` | 257 | 31,206 | 2,911 | React 웹 데스크톱(+CSS 6,883줄) |
| `apps/host-bridge/src` | 7 | 437 | 54 | TS 쪽 클라이언트·스키마(데몬은 Rust) |
| `packages/contracts/src` | 79 | 10,312 | 750 | zod 계약(단일 출처 후보) |
| `packages/db/src` | 5 | 1,326 | 89 | `node:sqlite` 래퍼·마이그레이션 |
| `packages/knowledge/src` | 3 | 915 | 143 | vault 색인(chokidar, remark) |
| `packages/providers/src` | 18 | 2,564 | 203 | openclaw 프로바이더 워커(fork) |
| `packages/runner/src` | 22 | 1,379 | 153 | 격리 실행 러너 |
| `packages/runtime/src` | 13 | 1,178 | 103 | openshell SDK |
| `packages/sdk/src` | 1 | 206 | 10 | |
| `scripts/` (agentos-cli 포함) | 81 | 13,081 | 1,057 | CLI·TUI·빌드·supervisor |
| `tests/` | — | 89,184 | 7,233 | vitest |
| **Rust** (`infra/**`) | — | 9,721 | — | host-tools 4종, native-exec-sandbox, native-auth-exec, input-reset |
| **Swift** | — | 4,361 | — | `apps/desktop-mac`, `infra/vz` |

코드는 한 줄이 긴 밀집 스타일이다(Control 평균 79 B/줄). 그래서 줄 수만 보면 실제 기능 양이 작게 보인다.

### 1.2 외부 npm 의존성과 묶인 모듈 [코드]

의존성은 루트 `package.json` 하나에 모여 있다. `@openclaw/*` 프로바이더 약 40개를 빼면 주요 의존성은 다음과 같다.

| 라이브러리 | 묶인 곳(파일 수) | 대표 모듈 | 묶임 성격 |
|---|---|---|---|
| zod 4 | control 201, contracts 96, web 16, scripts 18 | 거의 모든 계약·라우트 | **대체 가능**: 스키마 → JSON Schema → Rust/Go 타입 |
| fastify (+static·websocket·rate-limit) | control 93 | 모든 `*-routes.ts`, `main.ts` | **대체 가능**: Go `net/http`, Rust HTTP |
| typebox | control 26 | 에이전트 도구 파라미터 | 대체 가능(JSON Schema) |
| `@earendil-works/pi-agent-core`·`pi-ai`·`pi-coding-agent` | control 42·8, runner 4 | `native-agent.ts`, `native-*.ts`, 도구 정의 | **SDK 묶임**: 에이전트 루프·LLM 스트림. 다만 42파일 중 대부분은 `type {AgentTool}`처럼 타입만 import(25+11파일) |
| `@modelcontextprotocol/*` | control 11, runner 1, scripts 1 | `mcp*.ts`, `mcp-builtin/*` | SDK 묶임 |
| openclaw·`@openclaw/*` | providers 4, control 3 | `providers/worker.ts`, `external-agents*.ts` | SDK 묶임 |
| `@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk` | runner 2, scripts 1 | 네이티브 인증·하위 실행 | SDK 묶임 |
| playwright | control 1 | `native-export.ts`(PDF 내보내기) | SDK 묶임 |
| better-auth (+mcp·oauth-provider·cimd), drizzle-orm | control 3, db 1 | `auth.ts`, `oauth.ts`, `db/schema.ts` | 묶임(인증 표준 구현). 장기적으로는 Go로 대체 가능 |
| `@nvidia/openshell-sdk`, `@bufbuild/protobuf` | runtime 4 | 샌드박스 게이트웨이 클라이언트 | SDK 묶임(게이트웨이 자체는 Rust 바이너리) |
| ws | control 5, runner 3 | 브라우저 CDP, Slack, 러너 | 대체 가능 |
| yaml, json5, proper-lockfile, chokidar, remark-parse·unified | 소수 | 라이브러리·설정·잠금·vault 감시·Markdown 파싱 | 대체 가능 |
| react, react-dom, react-router, @tanstack/react-query, @xterm/* | web 177·135·34 | 웹 UI 전체 | **TS 유지**(웹 프레임워크) |
| SQLite | `node:sqlite` 내장(외부 드라이버 없음) 10파일 | `packages/db`, `metrics-history-store.ts`, `backup.ts` | 묶임 없음 |
| Markdown 렌더(웹) | 의존성 없음(자체 구현), TUI는 `tui-markdown.ts` | | 묶임 없음 |

### 1.3 "외부 라이브러리 없이 되는 코드"와 "묶인 코드"의 비율 [실측: import 분석 스크립트, 부록 A.3]

각 파일을 그 파일의 import 기준으로 셋 중 하나로 나눴다. 하나라도 SDK를 import하면 SDK 묶임이다.
- 없음: `node:*`와 내부 패키지만 import
- 대체 가능: zod·fastify·typebox·yaml·ws 등
- SDK 묶임: pi·MCP·openclaw·Claude·Codex·Playwright·better-auth·openshell·React 계열

| 영역 | 줄 | 없음 | 대체 가능 | SDK 묶임 |
|---|---:|---:|---:|---:|
| `apps/control/src` | 92,801 | 27,416 (30%) | 47,596 (51%) | 17,789 (19%) |
| `packages/contracts·db·knowledge` | 12,178 | 2,301 (19%) | 9,648 (79%) | 229 (2%) |
| `packages/providers·runner·runtime·sdk` | 5,381 | 1,429 (27%) | 2,202 (41%) | 1,750 (33%) |
| `scripts/` | 13,081 | 9,099 (70%) | 3,814 (29%) | 168 (1%) |
| `apps/host-bridge/src` | 437 | 279 | 61 | 97 |
| **합계(웹 제외)** | **123,878** | **40,524 (33%)** | **63,321 (51%)** | **20,033 (16%)** |
| `apps/web/src` | 31,206 | 6,439 (21%) | 728 (2%) | 24,039 (77%) |

**결론**
- 웹을 뺀 TS의 **약 84%(10.4만 줄)는 원리상 Rust·Go로 옮길 수 있다.**
- SDK 묶임 16% 가운데 상당수는 타입 import뿐이다. 실제 런타임 의존은 에이전트 루프(`native-agent.ts`·`native-agent-tools.ts`·`chat-history.ts` 등 pi-ai 사용 8파일), MCP 11파일, openclaw·providers, Playwright 1파일, better-auth 2파일로 더 좁다.
- 웹은 77%가 React에 묶여 있어 TS로 남는다.

### 1.4 이미 있는 Rust와 그 빌드 방식 [코드]

| 크레이트 | 줄 | 역할 | 빌드 |
|---|---:|---|---|
| `infra/host-tools/host-bridge` | 6,546 | 호스트 브리지 데몬(xcode·applescript·ssh·CDP 브라우저). UDS HTTP, Bearer | `scripts/build-host-bridge.ts` → `.build/host-bridge/` |
| `infra/host-tools/host-sensors` | 1,180 | 센서 | 같은 workspace |
| `infra/host-tools/cache-cleanup` | 443 | 캐시 정리 | 〃 |
| `infra/host-tools/host-pty` | 428 | PTY | `build-host-pty.ts` |
| `infra/native-exec-sandbox` | 303 | Linux Landlock exec 헬퍼 | `build-exec-sandbox.ts` |
| `infra/native-auth-exec` | 62 | 인증 실행 | |
| `infra/desktop/input-reset` | 185 | 데스크톱 입력 초기화 | |

공통 방침과 빌드 방식:
- **서드파티 crate 0개.** `infra/host-tools/Cargo.toml` 주석: "No third-party crates on purpose".
- 빌드는 `cargo build --release --locked --offline`이다. release 프로필은 `opt-level="s"`, LTO, `panic=abort`, strip이다.
- cargo는 `~/.cargo/bin/cargo`를 쓰고, Linux에서는 `/usr/bin/cargo(-1.NN)` 중 1.78 이상을 쓴다(`scripts/build-cargo.ts`).
- 운영 Mac에는 Rust가 없다. 바이너리는 릴리스 매니페스트의 해시로 검사해 받는다.

crate 0개 방침에는 비용이 있다. host-bridge 6,546줄 가운데 **`schema.rs` 1,939 + `json.rs` 567 + `ws.rs` 329 + `http.rs` 237 + `sha256.rs` 130 = 3,202줄(49%)**은 serde·zod·HTTP·WebSocket·SHA-256을 직접 구현한 기반 코드다. 새 데몬마다 이 비용을 다시 낼지는 6장 질문 1이다.

### 1.5 프로세스 구조와 릴리스 [코드]

- **supervisor**(`scripts/agent-os.ts up --foreground` → `generation-supervisor.ts`·`control-router.ts`·`control-generations.ts`, 약 955줄)
  - 하는 일: `127.0.0.1:<controlPort>`를 L4 라우터로 소유하고, Control "세대"를 내부 포트(+1…+16)에 띄운다. `agentos update`의 전환 요청(`private/generation-request.json`)을 받아 새 세대를 띄우고 헬스를 확인한 뒤 승격·드레인·은퇴시킨다.
  - 함께 관리하는 자식: host-bridge, openshell-gateway, esbuild 서비스.
  - 이 Mac의 supervisor는 0.1.30 코드로 12-18부터 계속 돌고 있다. Control만 0.1.44로 바뀌었다 [실측: `vmmap`]. 즉 **supervisor는 업데이트에도 살아남는 장수 프로세스**다. Rust로 바꾸는 순간에만 한 번 계획 재시작이 필요하다.
- **Control**: Fastify, 하나의 Node 프로세스. 디스크 스캔은 `worker_threads`로 돈다(`disk-scan.ts`).
- **프로바이더 워커**: 실행마다 `fork(worker.ts, --import tsx)`로 띄운다(`packages/providers/src/index.ts:278`). 운영 Mac에서 워커 2개가 **각 375.6 MB**였다 [실측].
- **지표**: Prometheus 3.13.7과 node_exporter 1.13.1 공식 Go 바이너리를 Control 리더가 내려받아 관리한다(`prometheus-runtime.ts`, `prometheus-service.ts`). 예전 SQLite 기록 저장소(`metrics-history-store.ts`)는 은퇴 상태다.
- **릴리스 번들**(`scripts/build-release-bundle.ts`):
  - `agentos-<ver>-<platform>.tar.gz` = npm 전역 prefix 구조. 메인 패키지와 **플랫폼 패키지 `<name>-<platform>`(네이티브 헬퍼)**로 이뤄지고, `agentos setup`이 헬퍼를 `.build/`로 복사한다.
  - 플랫폼은 `darwin-arm64`·`linux-arm64`·`linux-x64`다. Node는 번들 밖에 있다(install.sh가 받는다).
  - 번들은 약 370 MB, 풀면 약 1.4 GB이고 대부분 SDK 의존성이다(README).
  - **새 Rust·Go 바이너리도 이 플랫폼 패키지에 실으면 설치·업데이트·롤백 경로가 그대로 쓰인다.**

---

## 2. 런타임 비용 측정

측정 장소는 **neo**(Apple M1, 8 GB, macOS 27.3)다. 일회용 홈 `~/agentos-jobs/rustgo-plan/home`, 포트 4393을 썼고, 수집기와 샌드박스 게이트웨이는 껐다. 끝난 뒤 프로세스 0개와 폴더 삭제를 확인했다.

**주의**: 측정 중 neo의 load average가 4~15였다. Spotlight `mds_stores`가 CPU 250%를 쓰고 있었다. 시작 시간과 처리량에는 잡음이 있고, 메모리는 영향이 적다.

### 2.1 현재 AgentOS (neo) [실측]

| 측정 | 결과 |
|---|---|
| Control 단독, 첫 실행(tsx 캐시 없음) | `/api/health` 14,090 ms, `/health/ready` 14,168 ms |
| Control 단독, 2·3회차 | health **2,758 / 2,484 ms**, ready 2,794 / 2,520 ms |
| Control RSS (ready 직후) | 207 MB(1회차), **485 / 487 MB** |
| Control RSS (유휴 60초 뒤) | 103 / 171 / 487 MB (GC 시점에 따라 크게 흔들림) |
| Control footprint (`footprint`) | **480 / 452 / 454 MB** |
| Control 유휴 CPU (60초 평균) | 0.43 / 0.37 / 0.32 % |
| 스택(`up --foreground`) ready | **3,729 / 3,643 ms** |
| supervisor RSS | **81.8 MB / 279.2 MB** |
| supervisor 유휴 CPU | **0.93 / 0.78 %** (Control보다 높다: 라우터·감시 폴링) |
| host-bridge(Rust) RSS·CPU | **1.2 / 2.6 MB**, 0.20 / 0.17 % |
| 스택 3프로세스 합 | 205 MB / 744 MB |

### 2.2 이 Mac 운영 설치 (읽기만, `vmmap --summary`) [실측]

`ps`와 `top`은 막혀 있어 `pgrep`와 `vmmap`의 physical footprint로 쟀다.

| 프로세스 | 언어 | footprint | peak |
|---|---|---:|---:|
| Control (0.1.44, 업데이트 직후 약 15분) | Node+tsx | **746.1 MB** | 779.2 MB |
| supervisor (0.1.30, 2일째) | Node+tsx | **110.9 MB** | 315.9 MB |
| 프로바이더 워커 ×2 | Node+tsx | **375.6 MB ×2** | |
| vault-mcp | Node | 52.1 MB | 125.3 MB |
| esbuild 서비스 ×2 (tsx 부속) | Go | 17.7 / 12.8 MB | |
| Prometheus | Go | **84.7 MB** | |
| node_exporter | Go | **15.9 MB** | |
| openshell-gateway | Rust | 38.8 MB | 54.2 MB |
| host-bridge | Rust | **1.15 MB** | |

**AgentOS 자체 상주 합**(워커 제외): 746+111+85+16+39+18+13+1 ≈ **1.03 GB**. 실행 중에는 워커 2개를 더해 약 **1.78 GB**다.

### 2.3 같은 일을 하는 미니 서버 3종 (neo) [실측]

세 서버는 같은 일을 한다.
- `GET /health`
- `GET /runs/:id`: SQLite 1행 조회 → JSON
- `GET /events`: SSE, 1초마다 이벤트
- DB: 5,000행 WAL 파일

| | Rust | Go | Node 24 (비교 바닥값) |
|---|---|---|---|
| 구현 | std만 + 시스템 libsqlite3 FFI, **crate 0개**, 연결당 스레드 | `net/http` + `modernc.org/sqlite`(순수 Go, cgo 없음), go1.26.1 | `node:http` + `node:sqlite`, 외부 패키지 없음 |
| 바이너리 | **320,624 B** | 9,495,842 B | node 122,545,856 B |
| 시작→첫 응답 (5회, ms) | **8.0, 7.0, 6.9, 7.1, 7.0** | 26.6, 10.8, 10.3, 10.6, 10.6 | 52.8, 50.9, 52.3, 49.4, 51.0 |
| 유휴 RSS | **2.0 MB** | 16.1 MB | 62.6 MB |
| 유휴 CPU (30초) | 0.0 % | 0.0 % | 0.0 % |
| 처리량, keep-alive (`ab -k -c16 -n50000`) | 74,141 rps | **77,282 rps** | 48,730 rps |
| 처리량, 연결마다 새로 (`ab -c8 -n5000`) | **37,248 rps** | 32,884 rps | 27,415 rps |
| 부하 뒤 RSS | **2.4 MB** | 25.5 MB | 96.0 MB |
| SSE 100연결 RSS | **4.9 MB** (스레드 102) | 25.6 MB (스레드 11) | 97.1 MB |
| 실패 요청 | 0 | 0 | 0 |

중단 전 1차 실행도 같은 경향이었다(Rust 74,288 rps·2.0 MB, Go 80,056 rps·16.0 MB).

**크로스 빌드** [실측]
- Go(`CGO_ENABLED=0`): 한 Mac에서 linux-amd64(9.8 MB), linux-arm64(9.2 MB), windows-amd64 .exe(10.1 MB)가 모두 바로 나왔다.
- Rust: neo에 설치된 타깃이 `aarch64-apple-darwin` 하나뿐이다. Linux 크로스 빌드는 **측정 못 함**이다. 지금 Linux용 Rust 헬퍼는 대상 Linux에서 시스템 cargo로 빌드한다(`build-cargo.ts`, `install-linux.sh`).

**시작 바닥값** [실측, 5회]

| 명령 | ms |
|---|---|
| `node -e 0` | 28 |
| `node --import tsx -e 0` | 54 |
| tsx로 `packages/contracts` import만 | **113** |
| Rust 바이너리 실행·종료 | 2~5 |

### 2.4 해석

- 메모리:
  - Rust 상주 데몬은 **1~5 MB**대다(host-bridge 1.15 MB, 미니 서버 2.0 MB).
  - Go는 런타임·GC 바닥이 **약 16 MB**이고, 부하 뒤 25 MB로 커진 채 남는다.
  - Node는 아무것도 안 해도 **63 MB**이고, AgentOS 코드를 싣으면 450~750 MB다.
- 처리량: Go와 Rust가 비슷하고 Node의 1.5배 정도다. 지금 AgentOS의 병목은 처리량이 아니라 **상주 메모리와 시작 시간**이다.
- 시작:
  - Control이 health까지 2.5 s가 걸리는 것은 대부분 tsx 변환과 모듈 로딩이다. `contracts`만 불러도 113 ms다.
  - 첫 실행은 14 s다.
  - Go·Rust는 10 ms 안팎이다.
- 따라서 이득이 가장 큰 곳은 **늘 떠 있는 작은 프로세스**다. supervisor·수집기가 Node(80~280 MB)나 Prometheus(85 MB)에서 Rust(≤5 MB)로 가면 프로세스마다 수십~수백 MB가 준다.

---

## 3. 전환 후보 분류

### 3.1 언어 선택 기준

| 기준 | Rust | Go | 이 프로젝트에서의 의미 |
|---|---|---|---|
| 유휴 메모리 | 1~5 MB [실측] | 16~25 MB [실측] | 상주 데몬이 여러 개면 Rust 차이가 누적된다(데몬 6개면 약 100 MB 차) |
| GC | 없음(지연 예측 가능) | 있음(짧은 정지, 힙이 부풀었다 남음) | 음성 RTP·PTY·라우터처럼 지연에 민감하면 Rust |
| 바이너리 크기 | 0.3~1 MB(crate 없이) | 9~10 MB | OS 이미지 10개 모듈이면 Go 약 100 MB 대 Rust 약 10 MB [추정] |
| 크로스 컴파일 | 타깃·링커 준비 필요(미측정) | 한 줄, Windows 포함 [실측] | 3플랫폼+Windows 릴리스를 한 호스트에서 만들기는 Go가 쉽다 |
| 정적 바이너리 | musl 타깃으로 가능. glibc·macOS는 시스템 libsqlite3 링크 [실측: `otool -L`] | `CGO_ENABLED=0`이면 libc 독립 | OS 이미지(bootc)는 둘 다 문제없다 |
| OS API (PTY·Landlock·FSEvents·inotify·센서) | 이미 이 저장소에 있음 | syscall 패키지로 가능 | 시스템 계층은 Rust 선례를 잇는다 |
| 생산성·라이브러리 | 컴파일 느림, crate 0개 방침이면 기반 코드를 직접 써야 함(host-bridge 49%) | 표준 라이브러리에 HTTP·TLS·JSON 포함, 빌드 빠름 | 프로토콜이 많은 네트워크 서비스·CLI는 Go가 빠르다 |
| 소유자 지시 | "내부 백그라운드 프로세스와 시스템은 rust" | 네트워크·웹 대체 | 지시를 그대로 따른다 |

**배치 원칙**
- 사람 없이 상주하는 것, OS를 만지는 것, 지연에 민감한 것은 **Rust**.
- 사람이 직접 실행하는 것(CLI·TUI)과 웹·HTTP 표면이 큰 것(Control 코어 게이트웨이)은 **Go**.
- 외부 SDK가 없으면 동작하지 않는 것은 **TS 유지**.

### 3.2 모듈별 표

난이도: 하 = 1~2 PR, 중 = 3~5 PR, 상 = 그 이상. 이득은 [추정]이다.

| 모듈 (지금 위치, 줄) | 권장 | 난이도 | 이득 | 위험 | 선행 조건 |
|---|---|---|---|---|---|
| **supervisor·L4 라우터·세대 전환** (`scripts/generation-supervisor.ts`·`control-router.ts`·`control-generations.ts`·`services.ts` 일부, 약 955) | **Rust** | 중 | 상주 메모리 111 MB→≤5 MB, CPU 0.8~0.9%→~0, 프록시 지연 감소 | 무중단 업데이트의 심장. 버그가 나면 전체가 멈춘다. 교체 시 한 번 재시작 필요 | 세대 파일(`generations.json`·`generation-request.json`) 스키마 고정, 차등 시험 |
| **지표 수집기** (Prometheus·node_exporter 관리 `prometheus-*.ts`, 메트릭 1,670) | **Rust** | 중 | 100.6 MB→≤15 MB, 내려받기 2종 제거 | 웹 그래프가 PromQL에 의존(`task-manager-promql.ts`) → 새 범위 질의 API와 웹 수정 필요 | 질의 API 계약, 은퇴한 SQLite 스키마(`metrics-history-store.ts`) 재사용 |
| **디스크 스캔 워커** (`disk-scan*.ts`·`disk-explorer.ts`, 654) | **Rust** | 하 | 스캔 중 Control 힙 증가 제거, 속도 향상(미측정, `scripts/disk-scan-bench.ts`로 잴 것) | 휴지통·보호 규칙은 Control에 남겨야 함 | NDJSON 진행 이벤트 계약 |
| **호스트 도구** (host-bridge·pty·sensors·cleanup) | Rust(이미 완료) | — | — | crate 0개 유지비 | Linux 포팅(로드맵 3a) |
| **자동화 스케줄러·hook 엔진** (`automation*.ts`·`agent-routines.ts`·`hooks*.ts`, 2,069) | **Rust** 데몬(cron 계산·트리거·깨움) | 중 | Control 밖에서 시간을 지키므로 Control 재시작·업데이트 중에도 놓치지 않음, 철학 4절의 hook 깨움 | 액션(프롬프트 실행·스킬)은 Control 호출로 남아 경계가 생김 | 깨움 API(Control의 hook 수신), 시간대 처리 |
| **알림 디스패처** (`notify:` 액션, 채널별 전송) | Rust(큐·재시도) + 채널 어댑터 | 중 | 실패 재시도를 Control에서 분리 | 채널 SDK 의존 | 채널 계약 |
| **센티널·감시** (헬스 폴링, `housekeeping*.ts`, `system-memory-cleanup.ts`) | **Rust** | 하~중 | 상주 감시 비용 감소, Control이 죽어도 감시 유지 | 중복 감시 | supervisor Rust화(같은 프로세스에 둘 수 있음) |
| **파일 감시** (`packages/knowledge` chokidar, 915) | **Rust**(FSEvents·inotify) | 중 | chokidar 대체, 큰 vault에서 메모리 감소 | 플랫폼별 이벤트 차이 | 색인 갱신 이벤트 계약 |
| **RSS·IMAP 감시** (`feed*.ts`·`imap-watch.ts`, 593) | Rust 또는 Go | 중 | 상주 폴링 분리 | IMAP·TLS는 crate 0개 방침과 충돌 | 질문 1(crate 정책) |
| **음성 파이프라인** (Discord DAVE·RTP·Opus `discord-dave-*`·`discord-voice*`, 3,068 / `native-voice*`, 1,458) | **Rust** | 상 | 실시간 암복호·RTP에 GC 정지 없음, CPU 감소 | DAVE(MLS) 암호를 다시 구현해야 함. 검증 비용이 큼 | 차등 시험 벡터, 음성 경계(RTP 프레임 소켓) |
| **CLI·TUI** (`scripts/agentos-cli/*`, 약 13,000 중 다수) | **Go** | 중 | 시작 113 ms 이상→≤15 ms, Windows 바이너리 쉬움 | TS CLI와 기능 차이가 나는 기간이 생김 | Control `/api/cli/*` 계약 |
| **업데이트·설치기** (`update.ts` 513, `zero-downtime.ts` 89, `package-update.ts` 194, `install.sh`) | Go(설치기·업데이트 CLI) | 중 | Node 없이 설치·복구 가능 | npm 레지스트리 경로 유지 필요 | 번들 형식 `agentos-bundle/1` |
| **채널 텍스트 어댑터** (Discord·Telegram·Slack, 9,885+3,167) | Go(2~3단계) | 상 | 상주 WS 연결을 가벼운 프로세스로 | 기능이 넓고 승인 카드 등 UI 결합 | 채널 계약 |
| **Control 코어** (HTTP·인증 세션·정적 웹·SSE·DB 소유·비에이전트 라우트, 약 5만 줄 중 "대체 가능" 51%) | **Go** 게이트웨이 | 상 | 746 MB→코어 ≤40 MB + TS 워커, 시작 2.5 s→≤200 ms | 표면이 매우 넓음. 인증(better-auth)·WebAuthn 이식 | 1·2단계 경계와 계약 시험 기반 |
| **백업** (`backup*.ts`) | Rust 또는 Go | 하 | Node 없이 `VACUUM INTO`와 압축 | | DB 접근 규칙(4.3) |

### 3.3 TypeScript에 남기는 것 (명시)

| 남길 것 | 이유 |
|---|---|
| `apps/web` 전체(React, xterm.js) | 웹 프레임워크. 77%가 React에 묶임 |
| 에이전트 루프: `native-agent.ts`, pi-ai를 쓰는 8파일, `pi-coding-agent` | `@earendil-works/pi-*` SDK가 루프·LLM 스트림·컴팩션을 맡는다 |
| 프로바이더 워커 `packages/providers` | openclaw와 `@openclaw/*` 약 40개 프로바이더 |
| MCP 서버·클라이언트 (`mcp*.ts`, `packages/runner/src/worker.ts`) | MCP 공식 SDK. Go·Rust 대체 SDK의 성숙도는 웹을 보지 않아 **확인 못 함** |
| Claude Agent SDK·Codex SDK 사용부 (`packages/runner`) | SDK 전용 |
| `native-export.ts`(Playwright PDF) | 브라우저 자동화 |
| 인증 `auth.ts`·`oauth.ts`(better-auth) | 3단계 전까지. 이후 Go 이식을 재평가 |
| `packages/runtime`(openshell SDK) | 게이트웨이 클라이언트 |

**TS 안에서의 별도 개선(전환과 무관, 제안만)**: 프로바이더 워커는 실행마다 tsx로 fork해 각 375 MB다. 미리 빌드한 JS로 띄우거나 워커를 재사용하면 크게 줄 가능성이 있다 [추정, 미측정]. 언어 전환보다 먼저 얻을 수 있는 큰 이득이라 따로 조사할 것을 권한다.

---

## 4. 전환 전략 (교살자 패턴)

### 4.1 원칙

1. 한 번에 한 모듈만 바꾼다. 새 구현은 **같은 계약**을 지키는 별도 프로세스다.
2. 모듈마다 `impl.<module>=ts|rust|go` 설정을 둔다(`agentos settings`). 기본값은 다음 순서로 옮긴다.
   - 1릴리스: `ts`, 새 구현은 실험 선택
   - 2릴리스: `rust`, TS는 대체 수단으로 남김
   - 3릴리스: TS 코드 삭제
3. 대체 수단은 자동이다. 새 바이너리가 없거나 헬스가 실패하면 TS로 돌아가고, doctor에 경고를 띄운다. 단, supervisor는 예외다(4.6 롤백).
4. 사람용 입구를 함께 만든다(철학 1절). 모듈마다 CLI 하위 명령과 TUI 화면 한 칸을 둔다.

### 4.2 프로세스 경계

| 용도 | 방식 | 근거 |
|---|---|---|
| 요청·응답 | **유닉스 소켓 위 HTTP/1.1 + JSON**, HTTP 인증 헤더의 Bearer 토큰(소유자 전용 토큰 파일), 소켓은 0700 디렉터리 안에 둔다 | host-bridge가 이미 이렇게 동작한다(`apps/host-bridge/src/protocol.ts` `BridgeClient.rpc`, `infra/host-tools/host-bridge/src/http.rs`). TS·Rust·Go 모두 표준 라이브러리로 붙는다 |
| 진행·이벤트 스트림 | 같은 소켓의 **SSE**(`text/event-stream`) | 웹이 이미 SSE를 쓴다. 미니 서버로 100연결도 Rust 4.9 MB [실측] |
| 대량·단방향 결과(스캔) | 자식 프로세스 stdout **NDJSON** | `diff_core`가 이미 stdin·stdout NDJSON 형식 |
| 원격(OS 이미지의 다른 노드) | 같은 HTTP+JSON을 TCP+TLS로 | 나중 일 |
| gRPC·Protobuf | **쓰지 않는다**(보류) | 의존성과 바이너리 크기가 늘어난다. `@bufbuild/protobuf`는 openshell 전용으로만 남긴다 |

Windows는 유닉스 소켓(AF_UNIX, Windows 10 이상)이나 named pipe를 쓴다. 경계 계층을 한 곳에 모아 두면 바꾸기 쉽다.

### 4.3 공유 스키마 단일 출처

```
packages/contracts (zod 4, 단일 출처)
   └─ scripts/contracts-export.ts (신규)  z.toJSONSchema(..., {io:'input'|'output'})
        └─ contracts/schema/<module>/*.schema.json   (생성물, 커밋해 차이를 리뷰)
              ├─ Rust: 생성기 → infra/<crate>/src/contract_gen.rs (구조체 + 검증 함수)
              ├─ Go:   생성기 → go/internal/contract/*_gen.go
              └─ 시험: 같은 JSON 예제 묶음(fixtures)을 TS zod·Rust·Go 검증기에 모두 통과/거부시킨다
```

- `z.toJSONSchema`는 이미 3곳에서 쓰므로(`apps/host-bridge/src/registry.ts:34`, `native-worktree-tool.ts:75`, `chat-history.ts:188`) 새 기술이 아니다.
- host-bridge의 `schema.rs`(1,939줄)는 zod를 손으로 옮긴 것이다. 생성기로 바꾸면 같은 일을 자동으로 한다.
- 생성기 도구를 고르는 일은 웹 조사 없이는 확정하지 않는다. crate 0개 방침이 유지되면 Rust 생성기는 **저장소 안 TS 스크립트**가 Rust 코드를 직접 쓰는 방식으로 한다. 외부 도구가 필요 없다.
- zod의 `refine`·`transform`처럼 JSON Schema로 표현되지 않는 규칙은 계약 경계에서 쓰지 않는다. 쓰면 내보내기 단계에서 실패시킨다.

### 4.4 DB(SQLite) 접근 규칙

현황 [코드]
- Control DB는 WAL이고, `synchronous=FULL`, `busy_timeout` 설정이 있다(`packages/db/src/sqlite.ts:221`).
- `node:sqlite`를 직접 여는 곳이 10파일이다. CLI의 `doctor.ts`·`update.ts`와 `backup.ts`의 `VACUUM INTO`도 여기에 든다.
- 지표 DB는 따로 있다(`<home>/metrics/metrics.sqlite`).

| 규칙 | 내용 |
|---|---|
| R1 한 파일, 한 쓰기 소유자 | Control DB(`agentos.sqlite`)에 쓰는 것은 Control(3단계 뒤에는 Go 코어) 하나뿐이다 |
| R2 데몬은 자기 DB를 가진다 | Rust 데몬은 자기 파일만 쓴다: 수집기 `metrics.sqlite`, 스케줄러 `automation-state.sqlite`(지금의 `automation-cron-state.json` 대체). 다른 모듈 데이터는 **API로** 묻는다 |
| R3 읽기 전용 다중 접근 허용 | 백업(`VACUUM INTO`)·doctor·업데이트 전 스냅숏은 WAL 읽기 연결로 연다(`mode=ro`, `busy_timeout`). 쓰기 금지 |
| R4 마이그레이션 소유 | 스키마 버전은 쓰기 소유자만 올린다(`PRAGMA user_version` 또는 마이그레이션 표). 두 세대 공존 규칙은 [zero-downtime-update.md](zero-downtime-update.md) 4절을 그대로 따른다 |
| R5 SQLite 라이브러리 | Rust는 시스템 libsqlite3 FFI(macOS 기본 탑재, 미니 서버 [실측])나 번들 빌드 중 하나(질문 1). Go는 순수 Go 드라이버(cgo 없음, [실측]) |

### 4.5 배포: 무중단 업데이트·릴리스 번들·플랫폼·OS 이미지

| 항목 | 방안 |
|---|---|
| 번들 위치 | 새 바이너리는 **플랫폼 패키지 `<name>-<platform>`**에 싣는다. 지금 host-bridge·pty·exec-sandbox와 같다. `agentos setup`·`update`가 `.build/<tool>/`로 옮기고 매니페스트 SHA-256으로 검사한다 |
| 빌드 | Rust: 지금처럼 `--locked --offline`, 플랫폼별 러너(macOS arm64, Linux arm64·x64)에서 빌드한다. 크로스 빌드는 1단계 PR에서 시도하고 잰다(현재 타깃 미설치). Go: 한 호스트에서 `GOOS/GOARCH` 교차 빌드, `CGO_ENABLED=0`, `-trimpath`, 버전 고정 [실측: 4타깃 성공] |
| 무중단 업데이트 | Control 세대 전환은 그대로 쓴다. Rust·Go 데몬은 **세대와 함께 바뀌는 것**(스캐너: 호출마다 새 실행이라 자연 교체)과 **장수하는 것**으로 나눈다. 장수하는 것(supervisor·수집기·스케줄러)은 SIGTERM으로 상태 저장 → 새 바이너리 실행 → 소켓 인계. 소켓 경로는 버전마다 따로 두고 활성 링크로 바꾼다 |
| supervisor 교체 | supervisor는 업데이트에도 살아남는 프로세스다([실측]: 0.1.30이 0.1.44 Control을 관리 중). 처음 Rust supervisor로 바꿀 때 **한 번 계획 재시작**이 필요하다. 이후에는 `exec()`로 자기 교체(포트 fd 상속)를 해서 무중단을 유지한다 |
| Windows | Go 바이너리부터 낸다(교차 빌드 [실측]). Rust는 Windows 타깃을 따로 준비해야 한다. 서비스 등록은 지금 LaunchAgent·systemd만 있어서 Windows 서비스는 별도 작업이다 |
| AgentOS OS (bootc) | `infra/os/image/Containerfile`에 바이너리를 `/usr/libexec/agentos/`로 넣고 systemd 시스템 유닛으로 직접 띄운다. Node 없이 뜨는 부분(supervisor·수집기·스케줄러·센티널)이 늘수록 부팅 직후 첫 응답이 빨라지고 이미지에서 Node 의존이 준다 [추정] |
| 크기 | Rust 데몬은 각 0.3~1 MB, Go CLI는 약 10 MB [실측 기준]. 번들 370 MB에 비하면 무시해도 되는 크기다 |

### 4.6 시험 전략

| 층 | 방법 | 선례 |
|---|---|---|
| 스키마 | 같은 fixtures를 zod·Rust·Go 검증기에 넣어 통과·거부 결과가 같은지 본다 | `diff_core`의 `validate` 명령 |
| **차등(differential) 시험** | 같은 입력(NDJSON)을 TS 구현과 Rust 구현에 넣고 출력 JSON을 정규화해 비교한다. vitest가 두 프로세스를 띄워 비교한다 | `infra/host-tools/host-bridge/src/bin/diff_core.rs`·`diff_ssh.rs`(feature `diff`, 배포 제외) |
| 계약(HTTP) 시험 | 기존 vitest 라우트 시험에 `AGENTOS_IMPL_<MODULE>=ts|rust` 행렬을 붙여 두 구현이 같은 상태 코드·본문을 내는지 본다 | |
| 성능 회귀 | 모듈마다 완료 기준 숫자(5장)를 CI에서 잰다: 유휴 RSS, 시작 ms. neo에서 정기 측정한다(이 문서 부록 스크립트 재사용) | |
| 장애 주입 | 데몬 kill·소켓 삭제·DB 잠금 상태에서 TS 대체 수단이 작동하는지 본다 | |

### 4.7 롤백

- **모듈 단위**: `agentos settings set impl.<module> ts`로 바꾼다. 재시작이 필요 없게 설계한다. supervisor는 예외로 다음 시작부터 적용된다.
- **릴리스 단위**: 기존 `agentos update --rollback`. TS 구현을 2릴리스 동안 지우지 않으므로 롤백한 버전에도 같은 모듈이 있다.
- **supervisor**: Rust supervisor가 3회 연속 헬스에 실패하면 `services.ts`가 TS supervisor로 다시 띄운다. LaunchAgent·systemd 유닛은 실행 파일만 바꾼다.

---

## 5. 단계별 로드맵 (PR 단위)

### 1단계 — 이득 크고 위험 낮은 것 3개 (+ Go CLI 입구)

| PR | 내용 | 완료 기준 (숫자) | 사람용 입구 |
|---|---|---|---|
| 1-0 | `contracts-export.ts`(zod → JSON Schema), Rust 공용 crate `infra/agentos-core-rs`(UDS HTTP·JSON·SSE, host-bridge의 `http.rs`·`json.rs`를 꺼내 공유), Go 모듈 뼈대 `go/` | 생성 스키마 차이가 CI에서 0. 공용 crate를 host-bridge가 다시 써도 기존 시험 통과 | — |
| 1-1 | **Rust supervisor**(`agentos-supervisor`): L4 라우터, 세대 전환, host-bridge·gateway 자식 관리, 같은 `private/*.json` 파일 | 유휴 RSS **≤ 5 MB**(지금 82~279 MB), 유휴 CPU **≤ 0.1 %**(지금 0.8~0.9 %), 포트 열기 **≤ 20 ms**, 세대 전환 시 요청 실패 0(기존 무중단 시험 통과), 차등 시험 통과 | `agentos supervisor status`(세대·포트·자식), TUI 홈에 세대 표시 |
| 1-2 | **Rust 디스크 스캐너**(`agentos-diskscan`): `worker_threads` 대체, NDJSON 진행 | `scripts/disk-scan-bench.ts` 기준 **TS 대비 1.5배 이상 빠름**, 스캐너 RSS **≤ 30 MB**, 스캔 중 Control RSS 증가 **≤ 10 MB**, 결과 차등 일치 | `agentos disk scan <경로> [--top N]` |
| 1-3 | **Rust 지표 수집기**(`agentos-metricsd`): OS 지표와 Control `/metrics` 샘플링 → SQLite(은퇴 스키마 재사용) + 범위 질의 API. 웹 작업 관리자를 새 API로 옮김. Prometheus는 선택 사항으로 유지 | 수집기 RSS **≤ 15 MB**(지금 100.6 MB), 유휴 CPU **≤ 0.3 %**, 7일 기록 그래프 동작, 디스크 상한 지킴 | `agentos metrics top`·`agentos metrics history --range 1h` |
| 1-4 | **Go CLI 첫 판**(`agentos` Go 바이너리): `status`·`doctor` 읽기 부분·`supervisor`·`disk`·`metrics`. 나머지 명령은 TS CLI로 넘김(execve) | `agentos status` 끝까지 **≤ 50 ms**(지금 Node+tsx 바닥 113 ms 이상), linux-x64·arm64·darwin-arm64·windows 바이너리 생성 | CLI 자체 |

진행: **1-2 배포 전환 완료(v0.1.60, 2026-12-27 소유자 승인)**. `agentos-diskscan`을 세 릴리스 플랫폼과 컨테이너에 포함하고 새 스캔의 기본값을 `rust`로 바꿨다. 저장한 `ts`는 유지하며, Rust 실패 시 해당 스캔만 TS로 대체하고 설정·`doctor`에 이유를 표시한다. 성능 기준은 입력에 따라 다르고 Control RSS 증가 ≤10 MB 목표는 별도로 남아 있다. [실측·차등 시험](disk-explorer.md#기본-rust-스캐너-1단계-pr-2).

1단계가 끝나면 상주 메모리가 약 **190 MB 줄어든다**[추정: 111→5, 100.6→15]. 첫 경계·계약 시험 기반도 이때 생긴다.

### 2단계 — 백그라운드 시스템 나머지

| PR | 내용 | 완료 기준 | 사람용 입구 |
|---|---|---|---|
| 2-1 | Rust **스케줄러·hook 엔진**(`agentos-cron`): cron 계산·트리거·깨움, Control에는 실행 요청만 | 데몬 RSS ≤ 5 MB. Control 재시작 중 예약 놓침 0(재시작 중 예약 시험). 기존 `automation*.test` 통과 | `agentos cron list/next/run` |
| 2-2 | Rust **센티널**(supervisor에 넣거나 별도): 헬스·디스크·메모리 감시, housekeeping 트리거 | Control이 죽어도 30 s 안에 알림 | `agentos watch` TUI |
| 2-3 | Rust **파일 감시**(vault·작업공간): chokidar 대체 | 1만 파일 vault에서 감시 RSS ≤ 10 MB, 변경→색인 이벤트 ≤ 1 s | `agentos vault watch --status` |
| 2-4 | Rust 알림 큐(재시도·중복 제거) + RSS·IMAP 감시 | 실패 재시도 기록, 상주 ≤ 10 MB | `agentos notify test` |
| 2-5 | Go CLI·TUI 완성(`scripts/agentos-cli` 대체), Go 설치기·업데이트(`update.ts` 이식, Node 없이 복구) | TS CLI 삭제 가능. `agentos` 시작 ≤ 15 ms | 전체 TUI |
| 2-6 | Rust **음성 파이프라인**(RTP·Opus·DAVE), TS는 신호만 | DAVE 시험 벡터 차등 일치, 통화 중 CPU 50% 감소 [목표] | `agentos voice status` |

### 3단계 — Control 코어

| PR | 내용 | 완료 기준 | 사람용 입구 |
|---|---|---|---|
| 3-1 | Go **코어 게이트웨이**를 Control 앞에 둔다: 정적 웹, 세션 검사, SSE·WS 팬아웃, 요청 제한. 나머지는 TS Control로 프록시 | 웹 첫 화면 TTFB 감소, 코어 RSS ≤ 40 MB | — |
| 3-2…n | "대체 가능" 라우트를 도메인별로 Go로 옮긴다(설정·파일·디스크·작업 관리자·백업·업데이트·원격 VM·채널 텍스트). 한 PR에 한 도메인, 계약 시험 행렬 | 옮긴 라우트 계약 시험 100% 일치 | 각 도메인 CLI |
| 3-x | DB 쓰기 소유를 Go 코어로 옮긴다(R1). TS는 API 클라이언트가 된다 | DB를 쓰는 프로세스 1개 | `agentos db status` |
| 3-y | TS는 **에이전트 워커**(pi 루프·MCP·providers·Playwright)로 축소, 필요할 때 띄우기 | Control 전체 시작 **≤ 200 ms**(지금 2.5 s), 유휴 상주 합 ≤ 300 MB(지금 1.03 GB) [목표·추정] | — |

---

## 6. 결정이 필요한 것 (소유자 질문)

1. **Rust 서드파티 crate 정책**: 지금은 0개 방침이라 host-bridge 코드의 49%가 직접 구현한 기반 코드다.
   - **추천**: 호스트 권한 도구(host-bridge 등)는 지금처럼 유지한다. 새 데몬에는 **소수 허용 목록**(예: JSON 직렬화, SQLite 번들 빌드, TLS)을 `cargo vendor`로 저장소에 넣고 `--offline --locked`를 유지한다.
2. **Go 도입 범위**:
   - **추천**: Go는 CLI·TUI·설치기와 3단계 코어 게이트웨이에만 쓰고, 나머지는 모두 Rust로 한다.
   - 대안: Rust 단일 언어. 툴체인은 하나로 줄지만 CLI·HTTP 표면 작업이 느려진다.
3. **Prometheus 대체 여부**:
   - **추천**: Rust 수집기를 기본으로 하고 Prometheus는 고급 선택 사항으로 둔다. 100.6 MB가 15 MB 이하로 줄지만, 웹 작업 관리자의 PromQL 질의를 새 API로 고쳐야 한다.
   - 대안: Prometheus 유지(이득 0, 작업 0).
4. **에이전트 루프(pi-agent-core·openclaw·MCP)는 TS 유지**로 확정할지:
   - **추천**: 3단계까지는 TS에 둔다. 그 뒤 SDK 대체 가능성을 다시 본다. (소유자 2026-12-20: "추천 그대로" — 다만 TS 유지는 런타임이 더 효율적이어서가 아니라 SDK·프로바이더 형식에 묶인 이전 비용 때문이므로 **잠정**이다. 워커 경량화를 측정한 뒤에도 워커가 상주 메모리의 큰 몫이면 3단계 전에 Rust 에이전트 루프를 다시 결정한다.)
   - 함께 할 일: 이와 별개로 **프로바이더 워커(각 375 MB) 경량화**를 먼저 조사한다. 언어를 바꾸지 않고 얻는 가장 큰 이득이다.
5. **Windows 시점**:
   - **추천**: 2단계 Go CLI·설치기와 함께 시작한다. Go 교차 빌드는 이미 된다.
   - Rust 데몬과 Windows 서비스 등록은 3단계 이후로 미룬다.

---

## 부록 A. 측정 방법

### A.1 neo 시험 환경

- 위치: `~/agentos-jobs/rustgo-plan/`
  - `src/`: 이 저장소 복사본. `node_modules`는 `~/code/agent-os-dev/node_modules`로 링크했고, lockfile md5가 같음을 확인했다.
  - `home/`: 일회용 홈. `tools/init.ts`가 `initializeConfig` + DB migrate를 하고 포트를 controlPort 4393, mem0 18899, gateway 17693, mainGateway 18799로 정하며 수집기를 끈다.
- 환경: `AGENTOS_METRICS_COLLECTOR=off`, `AGENT_OS_SANDBOX_GATEWAY=off`. 게이트웨이를 켜면 일회용 홈에 openshell TLS가 없어 시작이 실패한다(첫 시도에서 확인).
- Node: neo AgentOS 런타임 `node-v24.22.1-darwin-arm64`.
- 정리:
  - 끝난 뒤 `ps`에서 `rustgo-plan`·`mini-*`·`server.mjs` 프로세스 0개, 포트 4393·18601~18603 LISTEN 0개를 확인했다.
  - `rm -rf ~/agentos-jobs/rustgo-plan`으로 지웠다. 원본 `~/code/agent-os-dev/node_modules`가 그대로인지도 확인했다.

### A.2 스크립트 요지

`tools/measure-control.sh`(3회):
```bash
node --import $J/src/node_modules/tsx/dist/loader.mjs apps/control/src/main.ts --agent-os-home $AGENT_OS_HOME &
# 50 ms 간격 curl로 /api/health, /health/ready 의 200 시각 → health_ms, ready_ms
# ps -o rss= (ready 직후, +65 s), ps -o time= 차이/60 s → 유휴 CPU, footprint <pid> → Footprint
```

`tools/measure-stack.sh`(2회):
```bash
node --import …/tsx/dist/loader.mjs scripts/agent-os.ts up --foreground --home $AGENT_OS_HOME &
# ready 후 5 s → supervisor·Control·host-bridge 각 RSS, 60 s CPU, kill -TERM supervisor → 남은 프로세스 수
```

`tools/bench.sh`:
```bash
# 시작 시간: python3 Popen → /health 200까지 perf_counter, 5회(마지막 것 유지)
# 5 s 뒤 RSS, 30 s CPU, ab -q -k -c 16 -n 50000 /runs/1234, ab -q -c 8 -n 5000 /runs/4321,
# curl -sN /events ×100 → 4 s 뒤 RSS, ps -M 스레드 수
```

미니 서버 소스(삭제 전 확인한 내용):
- **Rust** `mini-rs`(약 70줄)
  - `[dependencies]`가 비어 있다. `#[link(name="sqlite3")]`로 `sqlite3_open_v2/prepare_v2/bind_int64/step/column_*`를 FFI로 부른다.
  - 준비된 문장 하나를 `Mutex`로 공유한다.
  - `TcpListener` 연결마다 64 KB 스택 스레드를 쓰고, keep-alive를 처리하며, SSE는 1초 `sleep` 루프다.
  - release 프로필은 host-tools와 같다(`opt-level="s"`, LTO, `panic=abort`, strip).
- **Go** `mini-go`
  - `net/http` 핸들러 3개, `database/sql` + `modernc.org/sqlite`(`mode=ro`, `SetMaxOpenConns(4)`, 준비된 문장)를 쓴다.
  - `json.NewEncoder`로 응답하고, SSE는 `time.Ticker` + `http.Flusher`로 보낸다.
- **Node** `server.mjs`
  - `http.createServer` + `DatabaseSync(readOnly)` + `prepare`로 만들고, SSE는 `setInterval`로 보낸다.
- DB: `runs(id,title,status,created)` 5,000행, WAL.

### A.3 코드 지도 스크립트 (이 Mac, 읽기만)

- 줄 수: `find <dir> \( -name '*.ts' -o -name '*.tsx' -o -name '*.mts' -o -name '*.mjs' \) -not -path '*/node_modules/*' -not -name '*.test.*' | xargs cat | wc -l`
- 묶임 분석(`/tmp/rgp-imports.mjs`, `/tmp/rgp-class.mjs`, 끝난 뒤 삭제)
  - 각 파일의 `from '…'`·`import('…')` 지정자를 패키지 이름으로 바꾸고, 루트 `package.json` dependencies에 있는 것만 센다.
  - 하나라도 SDK 목록(정규식 `@earendil-works/|@modelcontextprotocol/|openclaw|@openclaw/|@anthropic-ai/|@openai/|playwright|better-auth|@better-auth/|@nvidia/|@bufbuild/|react|react-dom|react-router|@tanstack/|@xterm/|@telnyx/|drizzle-orm`)에 들면 "SDK 묶임"이다.
  - 그 밖의 외부 import가 있으면 "대체 가능", 없으면 "없음"이다.
  - 파일 단위 분류라 한 파일 안의 일부만 묶여 있어도 파일 전체를 센다. 그래서 묶임 비율은 **과대 추정 쪽**이다.

### A.4 이 Mac 운영 설치 (읽기만)

```bash
pgrep -lf "AgentOS/(releases|current)"; pgrep -P 57134 -l
vmmap --summary <pid> | grep -E "Parent Process|Launch Time|Physical footprint"
# ps, top: "Operation not permitted" (막힘) → RSS 대신 physical footprint
```

## 부록 B. 원시 숫자

```
# neo Control 단독
run=1 health_ms=14090 ready_ms=14168 rss_at_ready_kb=207600 rss_idle60_kb=103184 tree_rss_kb=114496 children=1 idle_cpu_60s=0.43% Footprint: 480 MB
run=2 health_ms=2758 ready_ms=2794 rss_at_ready_kb=484880 rss_idle60_kb=170576 tree_rss_kb=170576 children=0 idle_cpu_60s=0.37% Footprint: 452 MB
run=3 health_ms=2484 ready_ms=2520 rss_at_ready_kb=486560 rss_idle60_kb=487264 tree_rss_kb=487264 children=0 idle_cpu_60s=0.32% Footprint: 454 MB

# neo 스택
run=1 ready_ms=3729 supervisor_rss_kb=81840 control_rss_kb=122272 bridge_rss_kb=1200 cpu60%: sup=0.93 control=0.47 bridge=0.2   (3 procs 205312 KB; after stop 0)
run=2 ready_ms=3643 supervisor_rss_kb=279200 control_rss_kb=462640 bridge_rss_kb=2592 cpu60%: sup=0.78 control=0.38 bridge=0.17  (3 procs 744448 KB; after stop 0)

# neo 미니 서버 (2차, 완주)
rust start_ms:[8.0 7.0 6.9 7.1 7.0] idle_rss_kb=2016 idle_cpu_30s=0.0% | keepalive: Failed 0; 74141.30 rps; 99% 1 ms | nokeepalive: Failed 0; 37247.83 rps | rss_after_load_kb=2400 rss_100sse_kb=4864 threads=102
go   start_ms:[26.6 10.8 10.3 10.6 10.6] idle_rss_kb=16128 idle_cpu_30s=0.0% | keepalive: Failed 0; 77282.26 rps; 99% 1 ms | nokeepalive: Failed 0; 32884.14 rps | rss_after_load_kb=25504 rss_100sse_kb=25552 threads=11
node start_ms:[52.8 50.9 52.3 49.4 51.0] idle_rss_kb=62608 idle_cpu_30s=0.0% | keepalive: Failed 0; 48729.81 rps; 99% 1 ms | nokeepalive: Failed 0; 27415.14 rps | rss_after_load_kb=95984 rss_100sse_kb=97120 threads=8
sizes: rust=320624 go=9495842 node_binary=122545856
go cross: linux-amd64 9826466 B (ELF), linux-arm64 9240738 B (ELF), windows .exe 10072064 B (PE32+)
rustup target list --installed: aarch64-apple-darwin
otool -L mini-rs: /usr/lib/libsqlite3.dylib, /usr/lib/libSystem.B.dylib
# 1차(업그레이드 재시작으로 Go 도중 중단): rust 74288 rps idle 2016 KB / go 80056 rps idle 15952 KB

# neo 시작 바닥값 (ms, 5회)
node -e 0: [28,28,28,29,28]   node+tsx -e 0: [59,55,53,53,54]   node+tsx import contracts: [118,112,113,113,114]   mini-rs: [5,3,3,2,2]

# 이 Mac 운영 (vmmap physical footprint, 2026-12-20 21:2x)
Control 17995 (0.1.44, 21:07 시작)    746.1M (peak 779.2M)
supervisor 57134 (0.1.30, 12-18 시작) 110.9M (peak 315.9M)
provider worker 43712 / 43762         375.6M / 375.5M
vault-mcp 27735                       52.1M (peak 125.3M)
esbuild 17998 / 57135                 17.7M / 12.8M
prometheus 57398 84.7M · node_exporter 57397 15.9M · openshell-gateway 57184 38.8M (peak 54.2M) · host-bridge 57197 1.15M
```

## 부록 C. 못 한 것·불확실한 것

- Rust 크로스 컴파일(Linux·Windows): neo에 타깃이 없어 **측정 못 함**. 큰 설치는 하지 않았다.
- 디스크 스캐너 TS와 Rust의 속도 비교: Rust 시제품을 만들지 않아 **측정 못 함**. 1-2 PR 완료 기준으로 남긴다.
- Control 처리량(`ab`), 실제 실행 중(에이전트 작업 중) 메모리: 재지 않았다. 유휴 값만 있다.
- neo 부하(load 4~15, Spotlight 색인) 때문에 시작 시간과 처리량은 ±수십 %의 잡음이 있을 수 있다.
- Go·Rust용 MCP SDK, JSON Schema 코드 생성기, better-auth 대체 라이브러리의 성숙도: 웹 문서 읽기 금지로 **확인 못 함**.
- 운영 Mac은 `ps`·`top`이 막혀 RSS 대신 physical footprint로 쟀다. neo 수치와 단위가 조금 다르다(footprint는 압축·공유 페이지 처리가 다르다).

## Populated Control 2026-12-25

[40만 이벤트·600개 세션의 실험과 원시 프로필](populated-control.md). **이 워크로드만으로 새 Rust/Go 프로세스를 추가하지 않는다.** 아래 비율은 8개 실행에서 유휴 표본을 뺀 V8 self 표본의 비율이다. 시스템 전체 CPU나 macOS 실측값이 아니다. 2개 실행에서는 수정 후 Control과 하네스를 합해 한 코어의 1.40%였다.

| 후보 | 남은 비용과 경계 | 기대 이득·결정 |
|---|---|---|
| 모델 요청의 JSON 정규화·검증 | `wireJson` 27/858 (3.1%), 스키마 검증 전체 13.9% (2개 실행 10.1%; 모두 모델 요청인 것은 아님). 검토한다면 이미 전송할 요청 바이트를 **한 번만** 만들어, 로컬 소켓에서 길이·버전·요청 ID + 바이트 → 검증 결과/구조화 오류를 받는 방식. 프로세스가 바뀌어도 권한 검사·마스킹 위치를 그대로 유지한다. | 정규화 단계만 2배 빨라진다고 가정해도 IPC 전 절약은 표본의 ~1.6%. 검증 전체를 2배로 해도 상한 ~7%이며 실제로 옮길 수 있는 부분은 더 작다. 기존 JS 객체를 JSON으로 만들고 왕복 후 **다시** 파싱해야 하면 손해일 수 있다. 먼저 TS에서 경계 중복을 줄일 수 있는지 확인한다. |
| 대화 기록 직렬화 | `saveTranscript` 20/858 (2.3%; 2개 실행의 상위 리프는 3표본). 전체 메시지 배열을 매번 보내지 않는 조건: `sessionId, expectedRevision, sanitizedMessageDelta` → `durableRevision` 또는 충돌. 기존 복구·동시성·원자 교체 의미를 보존해야 한다. | 해당 self 작업을 반으로 줄여도 IPC 전 ~1.2% 표본. `fsync` 대기는 남는다. 전체 대화 복사, 상주 메모리, 충돌 재시도까지 포함한 이득이 입증되지 않았다. 별도 프로세스보다 TS 증분 기록의 정확성·복구 비용을 먼저 비교한다. |
| 저널 쓰기 | SQLite/facade self 40.0%, inclusive 40.8% (2개 실행 11.9/12.5%). 8개 실행에서 `INSERT … RETURNING` 484회·1,426 ms는 **경과 시간**이다. 이미 네이티브 SQLite/WAL/FULL이다. | Rust로 같은 SQL을 실행해도 커밋 비용을 없앨 수 없다. 가정상 `appendBatch(events)` → 커밋 뒤 `seq[]` 구조라 해도 메시지당 복사와 왕복이 늘어난다. CPU 이득을 40%로 예측하면 안 된다. 승인 출처·재시작 일관성을 양보하는 배치는 금지한다. |

판정 기준: 같은 입력과 결과로 Node와 후보의 **부모+자식 CPU, 두 프로세스의 상주 메모리, IPC 바이트, p95 응답·커밋 지연**을 함께 잰다. 표본상 후보가 커지고 왕복을 포함한 순이득이 확인될 때만 구현한다. 이 결정은 별도로 검토하는 supervisor/라우터 또는 독립 수집기의 메모리 절감 판단과 다르다.
