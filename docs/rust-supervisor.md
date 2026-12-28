# Rust supervisor와 Control 라우터

대상: `infra/host-tools/supervisor`(외부 crate 없음), `scripts/rust-supervisor.ts`(선택·실행), `scripts/supervisor-step.ts`(단발 작업). 배경은 [rust-go-plan.md](rust-go-plan.md) 1단계, 세대 전환은 [zero-downtime-update.md](zero-downtime-update.md)입니다.

## 실행 방식

LaunchAgent·systemd 유닛·`agentos up`의 명령은 그대로 `scripts/agent-os.ts up --foreground`입니다. 이 Node 프로세스가 설정을 읽고 `execve`로 Rust 프로그램이 됩니다. pid가 유지되어 서비스 관리자와 `supervisor-process.json`에는 한 프로세스로 보입니다.

- **상주 부분(Rust)**: 4310 라우터, 브리지·Control 시작과 재시작, 세대 전환·되돌리기·drain, 일시 정지, 잠금, 기록과 로그.
- **단발 부분(Node, 필요할 때만)**: `prepare`(DB 마이그레이션·Compose·게이트웨이), `settle`(서비스 관리자가 멈출 때의 정리), `reconcile`(릴리스 보존). 실행 시점에 설치된 릴리스(`<home>/current`)의 `supervisor-step.ts`를 씁니다. 실행 중인 supervisor가 시작된 릴리스 폴더는 보존 정리에서 제거하지 않습니다.
- 설치된 릴리스에 `supervisor-step.ts`가 없으면(0.1.54 이하) 같은 pid에서 그 릴리스의 TypeScript supervisor로 넘어갑니다.

무중단 업데이트 뒤에도 Rust supervisor와 그 라우터는 같은 프로세스에 있습니다. 열린 TCP 연결을 넘길 수 없으므로 자동으로 교체하지 않고 기존 프로세스를 유지합니다. 실제 버전과 보류 이유는 `agentos update status` 및 `agentos doctor`에 표시합니다. 독립 실행 TypeScript의 별도 라우터 및 교체 방식은 [무중단 업데이트 §9](zero-downtime-update.md#9-감독-프로세스-교체와-릴리스-보존)를 참고하세요.

파일과 형식은 TypeScript와 같습니다. `*-process.json`은 0.1.54의 엄격한 스키마 그대로이고, `supervisor-state.json`에만 `implementation`이 추가됩니다(옛 버전은 무시).

## 선택과 기본값

`AGENTOS_SUPERVISOR=rust|node`(서비스 환경, 비상용) → `agentos update --supervisor auto|rust|node` → `auto` 순입니다. 지금 `auto`는 모든 플랫폼에서 **TypeScript**입니다(`rustByDefault`가 비어 있음).

**권장**: 실제 Control로 며칠 써 본 뒤 Linux부터 `rustByDefault`에 넣고, macOS는 실제 Mac의 launchd에서 확인한 뒤 넣습니다. macOS 쪽은 타입 검사만 했습니다.

Rust 프로그램이 없거나, 소유자 전용이 아니거나, 10분 안에 세 번 시작하고도 서비스를 준비하지 못하면 TypeScript supervisor가 실행되고 이유를 `supervisor.log`에 남깁니다. 어느 쪽이 실행 중인지는 `agentos status`·`agentos doctor`·`agentos_status`에 표시됩니다.

## TypeScript와 다른 점

- **half-close**: 답이 오기 전에 요청 쪽만 닫은 클라이언트도 답을 받습니다. TypeScript 라우터는 이때 연결을 끊습니다. 답을 받은 뒤 닫은 클라이언트는 50 ms 동안 조용하면 정리합니다.
- **일시 정지 뒤 재개**: Control까지 내려간 상태였다면 준비 단계부터 다시 하므로 그 사이 바뀐 릴리스와 설정이 적용됩니다.
- **정지 신호와 전환이 겹칠 때**: 아직 승격 전인 새 세대는 포기하고 정리합니다.
- **`supervisor-state.json`**: 내용이 바뀔 때만 씁니다(TypeScript는 2초마다).
- **보존 정리 재시도**: 업데이트 잠금에 막히면 15초부터 최대 10분까지 간격을 늘립니다.

## 측정 (2026-12-25, vps, Linux x64 32코어, 부하 20~25)

| 항목 | TypeScript | Rust |
|---|---:|---:|
| 감독 프로세스 유휴 RSS(최대) | 286 MiB (307) | 2.6 MiB (2.6) |
| 유휴 CPU 60초(실행한 `ps` 등 포함) | 15.3% | 0.00% |
| 시작 로그까지 / 서비스 준비까지 | 1.36 s / 3.9 s | 1.41 s / 4.6 s |
| 라우터만: 연결 200개 RSS | 63.0 MiB | 2.3 MiB |
| 라우터만: 연결 200개, 초당 3,900개 메시지 CPU | 21.6% | 27.7% |
| 왕복 지연 p50 / p99 (직접 연결 53 / 102 µs) | 107 / 169 µs | 98 / 259 µs |
| 전송 받기 / 보내기 (직접 1,608 / 1,762 MiB/s) | 1,013 / 1,002 | 1,376 / 1,405 |
| 초당 새 연결 (직접 3,428) | 3,448 | 3,633 |

한 번씩 잰 값이고 서버가 바빴습니다. 시작 시간이 줄지 않는 것은 Node 실행기와 `prepare`가 그대로 있기 때문입니다. 연결이 많고 메시지가 잦으면 `poll`이 모든 연결을 훑어 CPU를 조금 더 씁니다. 다시 재기: `tests/perf/supervisor.ts`, `AGENTOS_SUPERVISOR_MEASURE=1`.

## 시험

```sh
pnpm host-bridge:build && pnpm supervisor:build
cargo build --release -p supervisor --features supervisor/diff   # infra/host-tools 에서, 차등 시험용 supervisor_diff
pnpm exec vitest run tests/integration/zero-downtime-{router,router-load,generations}.test.ts tests/integration/supervisor-process.test.ts
```

프로그램이 없으면 Rust 쪽 시험은 빠지고 TypeScript 쪽만 실행됩니다. `supervisor-process.test.ts`는 실제 `agent-os.ts`·브리지·DB 마이그레이션에 대역 Control을 붙입니다.
