# Rust 전환과 유휴·대기 부하 점검 (이슈 #64)

2026-12-30 소스 점검. 기준: 작업본 `55e8e503`, PR은 `dev`에 필요한 커밋만 적용한다. 이전 승인·목표는 [Rust·Go 전환 계획](rust-go-plan.md) §5, supervisor의 선택과 실측은 [Rust supervisor](rust-supervisor.md), 스캐너 결과는 [디스크 탐색기](disk-explorer.md) 참조. 소스상 기본값과 실제 배포 경로는 구분했으며, 특정 운영 설치의 실행 파일이나 설정은 확인하지 않았다.

## 구현·빌드·배포·기본 실행

| 영역 | 현재 구현 | 빌드·배포 | 기본 사용 / 남은 부분 |
|---|---|---|---|
| 호스트 브리지 | `infra/host-tools/host-bridge` Rust. 기존 TS 브리지도 소스에 있음 | npm 세 플랫폼·컨테이너 빌드; `nativeBinaries`에서 필수 | `scripts/services.ts`가 Rust 바이너리 실행; 빠지면 기동 불가. 브라우저·SSH 등 안전 경계는 유지 |
| supervisor·L4 라우터 | Rust supervisor와 TS 감독/라우터 병존. prepare·settle·reconcile은 Rust에서도 단발 Node | npm 세 플랫폼·컨테이너에 Rust 포함(선택 항목) | `rustByDefault=[]`라 auto는 TS. 명시적 rust 선택·실패 시 TS fallback. 운영 장기 시험과 Linux/macOS 단계적 기본 전환 남음 |
| 디스크 스캔 | Rust `infra/disk-scan`, TS 워커 fallback; 결과 집계·캐시는 Control TS | npm 세 플랫폼·컨테이너에 포함; 소스 Linux 설치는 선택 빌드 | 새 스캔 기본 Rust, 저장한 `ts` 유지, 실행·응답 실패 시 해당 스캔만 TS fallback. Control RSS 목표 미달은 기존 문서 참조 |
| 명령·PTY | Rust `job-runner`, `host-pty`; 명령 관리와 durable journal은 TS, Node job runner 대체 경로 존재 | npm 세 플랫폼·컨테이너 포함, 런타임 선택 항목 | job-runner 실행 가능하면 우선, 없거나 시작 실패 시 Node; PTY는 해당 기능에서 사용. 워커 전체의 Rust 전환은 아님 |
| 센서·캐시 정리 | macOS 일회성 `host-sensors`·`cache-cleanup` Rust; 수집·정책 TS | macOS npm에 선택 도구 포함; Linux는 별도 Rust 센서 미빌드 | macOS에서 해당 기능에 사용, Linux는 TS가 `/proc`·`/sys` 읽음. 독립 Rust metricsd와 이력 API는 미구현 |
| 실행 격리 | Linux `native-exec-sandbox`, `native-auth-exec` Rust; 권한·정책·제어는 TS | `native-exec-sandbox`는 Linux 호스트 npm 플랫폼 패키지에서 선택 바이너리이며 AgentOS 컨테이너 이미지에도 빌드된다. `native-auth-exec`는 별도 에이전트 샌드박스 이미지(`infra/agent.Dockerfile`, arm64)에 빌드되며 호스트 npm 바이너리가 아니다 | 기능·플랫폼·설정에 따라 사용. 전체 Control의 Rust화가 아님 |
| 스케줄·에이전트·파일 감시·음성 | Control/runner, cron·hook, 파일 감시, 모델/MCP, 음성 파이프라인 대부분 TS | Node 패키지에 포함 | Rust cron·센티널·파일 감시·음성 파이프라인은 계획 단계. Go CLI도 일부 구현이며 전체 TS CLI 대체 아님 |

근거: `scripts/build-npm-package.ts`, `infra/docker/agentos/Containerfile`, `infra/agent.Dockerfile`, `packages/contracts/src/npm-package.ts`, `scripts/services.ts`, `scripts/rust-supervisor.ts`, `apps/control/src/disk-scan-setting.ts`, `scripts/build-metrics.ts`, `apps/control/src/native-job-process.ts`.

## 대기 감사

전체 트리의 TS/TSX/Rust/셸에서 `setInterval`, `setTimeout`, `while`, `sleep` 등을 검색한 후보는 856줄(데이터 처리 루프·테스트·일회 타임아웃 포함)이다. 모두 CPU 스핀은 아니다. 특히 파일/프로세스의 외부 상태 확인에는 유실 복구·안전 종료 시한이 있으므로 무작정 간격을 늘리지 않았다.

| 위치·조건 | 기존 동작 | 이번 처리 / 후속 |
|---|---|---|
| Rust 브리지 메인, 항상 | SIGTERM/SIGINT 확인 50ms | 비차단 self-socket에 signal-safe `write`, 메인은 읽기 이벤트 대기 |
| Rust 브리지 acceptor, 항상 | nonblocking accept 실패마다 20ms | listener와 종료 소켓을 `poll(-1)`; 복구 실패·정상 종료 모두 깨움. 예상 밖 오류는 100ms 제한 |
| `host-bridge/browser.rs` 동작 중 | 취소 감시 10ms/작업 | 미변경. CDP 준비 전후 취소·종료 경합을 보장하는 조건변수/알림으로 전환하고 실제 브라우저 작업 부하 측정 필요 |
| `supervisor/router.rs` 종료 대기 | `wait_closed` 5ms, 종료 시에만 | 미변경. 완료 조건변수와 timeout 경쟁 시험 후 전환; 평상시 라우터는 `poll` 이벤트 대기 |
| `host-bridge/proc.rs`, `host-pty` | 자식/프로세스 그룹 종료 확인 50ms | 미변경. 프로세스 정체성·그룹 생존과 SIGKILL 시한을 보장하는 OS별 이벤트/상한 backoff 검토 |
| `native-durable-jobs.ts` 재시작 뒤 입양 작업 | 종료 파일/PID를 500ms 확인, 취소·release는 별도 깨움 | 미변경. 파일 알림은 누락·원자적 rename 복구와 PID 재사용 방지용 느린 fallback 필요 |
| `packages/runner/src/daemon.ts`, `worker.ts` | 활성 runner 이벤트/flush 100ms | 미변경. 전달·재전송·backpressure 보존하는 알림+복구 주기로 바꾸기 전 활성 작업 실측 및 중복/유실 시험 필요 |
| `scheduler.ts` 완료 대기, `native-async.ts` | DB LISTEN 또는 도착/abort promise와 timeout | 이미 이벤트 기반. timeout은 안전망 |
| `agents.ts`, ontology·routine·durable sweep | 1~15초 주기 복구·lease·재조정 | 미변경. 단순 대기가 아니라 장애 복구·리스이므로 무작정 제거 금지 |
| `scripts/services.ts`, supervisor 세대 전환 | 시작/중단·준비 확인 100~500ms, 기한 있음 | 미변경. PID identity·health·롤백 경합 검증 후 backoff |
| `infra/desktop/xfce-session.sh` | 시작 중 ibus 준비 확인 100ms, 최대 30회 | 미변경. 상주 루프 아님; 준비 이벤트 대체가 가능한지 별도 확인 |
| `scripts/agentos-cli/logs.ts`, 웹 화면 | 로그/화면 표시용 1~3초 폴링 | 미변경. 파일 rename·보이지 않는 탭·연결 유실 fallback 고려 |

## 전후 실측

VPS Linux x86_64, Docker `rust:bookworm`, debug 동일 빌드, 10초 단일 표본, 시작 후 0.5초 안정화. `/proc/<pid>/stat` CPU ticks (`CLK_TCK=100`)와 각 스레드 `voluntary_ctxt_switches` 차이. 이는 **깨움 횟수 자체가 아니라 문맥 전환 대리 지표**다. 작업 중 부하와 스케줄러에 영향을 받고 0틱은 CPU가 정확히 0이라는 뜻이 아니다. 입력 대기는 UDS에 연결 후 요청을 보내지 않은 합성 상황이지 모델/실제 에이전트 작업 측정이 아니다.

| 10초 | 이전 CPU | 이후 CPU | 이전 자발적 전환(메인/acceptor/입력) | 이후 |
|---|---:|---:|---:|---:|
| 연결 없는 유휴 | 1틱 ≈ 0.1% | 0틱 미만 해상도 | 200 / 499 | 0 / 0 |
| 열린 연결 입력 대기 | 2틱 ≈ 0.2% | 0틱 미만 해상도 | 200 / 498 / 0 | 0 / 0 / 0 |

재현: 변경 전후 바이너리를 각각 빌드하여 `python3 tests/perf/tarsus-bridge-waits.py /절대경로/host-bridge`와 `--waiting`을 실행한다. 임시 홈만 사용하고 SIGTERM 종료를 확인한다. 전후 각각 한 번 측정했으며 실제 Control 전체, 에이전트 실행, macOS wakeup·지연·처리량 및 장시간 신호 경합은 미측정이다.

## 남은 전환 순서와 안전 조건

1. 브리지의 10ms 취소 감시 및 입양 작업 감시를 먼저 실제 작업으로 프로파일링하고 알림 유실·재시작·취소·시간 상한 시험을 마련한다. 기존 Rust에 있는 코드를 다시 이식하지 않는다.
2. supervisor를 실제 운영 환경에서 며칠 검증하고 소유자 승인하에 Linux부터 선택적으로 기본화한다. 장수 프로세스 교체에는 계획된 재시작이 필요할 수 있다.
3. `rust-go-plan.md`의 공유 계약·Rust metricsd, cron/hook, 센티널·감시를 독립 PR로 진행하고 각 RSS/CPU·정확성 목표를 재측정한다. Go CLI, 음성, Control 코어는 그 이후다.

이번에는 새로운 TS→Rust 이식을 하지 않았다. 측정된 병목이 이미 Rust의 불필요한 깨움이었기 때문이다. 전체 시스템 CPU 개선이나 macOS 실제 효과를 주장하지 않는다.
