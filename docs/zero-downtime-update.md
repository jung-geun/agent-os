# 완전 무중단 업데이트 (blue-green Control, "세대")

소유자 요구: "omp나 다른 코딩 에이전트들처럼 실행중에 백그라운드에서 업데이트하고 사용자가 새로운 태스크를 시킬 때 새 버전에서 동작하게 해."
선택: **B. 완전 무중단(구조 변경)** — 새 버전 Control을 나란히 띄워 새 작업은 새 버전에서, 기존 작업은 끝날 때까지 이전 버전에서.

이 문서는 설계 전체와 단계 계획, 그리고 이번 작업에서 실제로 구현한 범위·멈춘 지점을 적는다. 행 번호는 이 문서를 쓴 시점의 작업 사본 기준이다.
`docs/live-upgrade.md` 의 "2단계 — Control 무중단 교체(fd 인계)" 설계를 대체한다(그 설계는 진행 중 실행을 drain 으로 **멈추고** 새 Control 에서
이어가는 방식이라 "기존 작업은 이전 버전에서 끝까지"라는 이번 요구와 다르다).

---

## 0. 현재 구조 (코드 근거)

| 무엇 | 근거 |
|---|---|
| supervisor 가 Control·host-bridge 를 띄우고 2초마다 살핌. Control 기록은 `private/control-process.json` **하나** | `scripts/services.ts:90` startService, `:249` superviseOwned, `:263-277` 루프 |
| Control 은 `config.controlPort`(기본 4310)에 직접 listen | `apps/control/src/main.ts:441` |
| supervisor 가 Control 을 띄우기 전 4310 이 비어 있는지 확인 | `scripts/services.ts:165` (`assertPortAvailable`) |
| supervisor 가 넘기는 `AGENT_OS_CONTROL_URL=http://127.0.0.1:<controlPort>` (host-bridge·CLI 가 Control 을 부르는 주소) | `scripts/services.ts:96` |
| 번들 `agentos update`: 받기 → 검사 → **down(옛 코드) → DB 스냅샷 → current 링크 전환 → up(새 코드) → /health/ready** → 실패 시 되돌림 | `scripts/agentos-cli/update.ts:201-359` |
| `update.auto=apply`(`--auto`)는 진행 중 `native_runs` 가 있으면 아무것도 안 바꾸고 미룸(exit 3) | `update.ts:273-279`, 호출: `apps/control/src/package-update.ts:93` |
| 수동 업데이트도 down 의 quiesce 가 진행 중 작업이 있으면 실패 → "작업이 끝난 뒤 다시" | `update.ts:329`, `scripts/services.ts:105-110` |
| 소스 설치 업그레이드: drain(실행을 안전 지점에서 멈추고 체크포인트) → 재시작 → 이어가기 | `apps/control/src/upgrade.ts:79-99`(restartHooks), `main.ts:302-315`, `native-agent.ts:1538`(drainForRestart), `:1572`(resumeAfterRestart) |
| 릴리스 루트: `<홈>/releases/<버전>/lib/node_modules/<이름>`, 서비스는 `<홈>/current` 로 부름 | `scripts/install-root.ts:13` |
| Control 이 자기 코드를 찾는 경로는 `import.meta.url`(실제 경로) — current 전환 뒤에도 옛 프로세스는 옛 릴리스 파일을 읽음 | `main.ts:267` (liveRoot), `packages/providers/src/index.ts:247`(워커 fork) |

### 공유 상태 (두 세대가 공존하면 문제가 되는 곳)

| 상태 | 현재 동작 | 공존 시 문제 |
|---|---|---|
| SQLite `private/agent-os.db` (WAL) | 프로세스 하나가 씀 | WAL 은 여러 프로세스 쓰기를 직렬화하므로 **정합성은 유지**. 다만 아래 "프로세스 안" 가정들이 깨짐 |
| `native-agent.ts:509-531` start() | `queued/running` 인 **모든** native_runs 를 `restart_interrupted` 로 정리 | 새 세대가 뜨는 순간 **옛 세대의 진행 중 실행을 interrupted 로 덮어씀** (치명적) |
| `native-agent.ts:1740-1754` startQueued(pump) | DB 의 queued main run 을 꺼내 실행 | 두 세대가 같은 대기열을 꺼냄 → 한 대화에서 두 실행이 동시에 돌 수 있음 |
| `native-agent.ts:803` subscribe / `:1494` completion | **프로세스 안** 리스너·waiter. SSE 는 DB 재생 + 메모리 구독(`native-agent-routes.ts:82-120`) | 다른 세대가 쓴 이벤트는 실시간으로 안 옴 (DB 재생은 됨) |
| `native-agent.ts:437` questions, `:1024-1060` steer | ask_user 질문·도구 확인 질문은 **메모리**, 답은 같은 대화 메시지로 들어옴(`:1062` questions.match) | 다른 세대에 온 답은 질문을 못 찾음 |
| `packages/db/src/sqlite.ts:194,261,354` `sql.listen` | 프로세스 안 알림 | `scheduler.ts:75` 등 다른 세대가 쓴 이벤트를 못 들음 |
| `operator.ts:39` quiesce | DB `settings.admission={accepting:false}` 기록 → `scheduler.ts:10` assertAdmission 이 읽음 | 옛 세대를 quiesce 하면 **새 세대 입장도 닫힘** |
| Discord 게이트웨이 `discord-channel.ts:599-700` | 연결 1개, READY 때 `#catchUp`(놓친 메시지 REST 로 읽기, `:686`), 본 메시지 기록 `#seen`(close 때 flush, `:479`) | 두 연결이면 모든 메시지를 두 번 받음 → 두 번 답함 |
| Telegram `telegram-channel.ts:210` | long polling getUpdates, offset 메모리 | 두 폴러면 Telegram 이 409 Conflict, 혹은 같은 update 를 나눠 받음 |
| Slack Socket Mode `slack-channel.ts:24-26` | 연결마다 envelope 하나씩(ack) | 두 연결이면 Slack 이 이벤트를 **아무 쪽에나** 보냄 |
| 자동화·피드·메트릭·루틴·릴리스 감시 | `automation.ts:159-174` setInterval, `feeds.ts:74`, `metrics-history.ts:180`, `main.ts:411-412` routines.recover, `plugins/agent-update/server.ts:29` | 두 세대가 같은 일을 두 번 실행 |
| 호스트 효과기 시작 시 정리 | `main.ts:260` browserSandbox.initialize("clean state 확인"), `:434` compute.start/reconcile, `:252` RetiredMainFence, `:436-437` operator.quiesce/resume | 새 세대 시작이 **옛 세대가 쓰는 브라우저/샌드박스를 정리**할 수 있음 |
| 프로세스 안 자원 | 터미널 PTY(`main.ts:247`), 에이전트 터미널(`:345`), 공유 데스크톱 SSE, 음성 라이브, MCP stdio 서버(`:320`), 플러그인 서버(`:292`) | 세대마다 따로. WS/SSE 는 연결된 세대에 묶임 |
| host-bridge (Rust, 유닉스 소켓) | Control 과 별개 프로세스, 토큰 인증 | 두 세대가 함께 써도 됨(요청 단위). 콜백 URL 은 4310(라우터) |
| 비공개 파일 `private/*` | PrivateStore 원자 쓰기 | 설정 파일은 마지막 쓰기 승. 같은 파일을 두 세대가 **동시에** 고치는 곳(예: tool rules 캐시)은 lost update 가능 |

---

## 1. 트래픽 전환 — 라우터 + 세대

### 결정
- supervisor 안에 **L4(TCP) 라우터**를 둔다. 라우터가 `127.0.0.1:<controlPort>`(4310)를 소유하고, 새 **연결**을 활성 세대의 내부 포트로
  이어 준다(`net` 소켓 양방향 pipe). 구현: `scripts/control-router.ts`.
- 세대 = Control 프로세스 하나 + 그 릴리스 루트 + 내부 포트(`127.0.0.1`, controlPort+1…+16 중 빈 곳) + 세대 id.
- **연결 단위 고정(affinity)**: 이미 열린 연결(진행 중 HTTP, keep-alive, SSE, WebSocket)은 처음 붙은 세대에 남는다. 새 연결만 새 세대로.
- drain 중 세대는 모든 응답에 `Connection: close` 를 붙이고 idle keep-alive 연결을 닫는다(`server.closeIdleConnections()`). 브라우저의 다음
  요청은 새 연결 → 라우터 → 활성 세대. 그래서 "새 요청은 새 세대"가 HTTP keep-alive 와 상관없이 성립한다.
- 세대 승격: 새 세대를 내부 포트에서 띄움 → `/health/ready` 200 + 세대 상태 `standby` 확인 → 라우터 대상 교체(원자적 변수 교체) → 옛 세대 drain.

### 대안과 버린 이유
| 대안 | 버린 이유 |
|---|---|
| fd 인계(supervisor 가 listen 소켓을 두 Control 에 공유, `docs/live-upgrade.md` 2단계) | 두 프로세스가 같은 소켓에서 accept 하는 동안 **어느 쪽이 받을지 커널이 정함** → "새 요청은 새 세대"를 보장 못 함. 옛 세대가 `server.close()` 해야 비로소 끊김. 또 Control 진입부(listen)와 IPC 를 바꿔야 함 |
| `SO_REUSEPORT` | macOS 의 Node 는 지원 안 함(Node 문서 지원 플랫폼 목록) |
| L7(HTTP) 프록시 | 요청마다 라우팅 가능하지만 `X-Forwarded-*` 처리·WebSocket upgrade·SSE 버퍼링·`operator.ts:56` 의 "forwarded 헤더 있으면 거부" 규칙과 충돌. 요청별 라우팅은 Control 안 전달(§2)로 해결 |
| launchd `Sockets` 키 / systemd socket activation | 플랫폼마다 다르고 결국 소켓 공유(fd 인계와 같은 문제) |

### 대가(위험)
- supervisor 가 데이터 경로가 된다: supervisor 가 죽으면 4310 이 launchd/systemd 가 다시 띄울 때까지(수 초) 닫히고 열린 연결이 끊긴다.
  지금은 supervisor 가 죽어도 Control 은 계속 응답한다. 완화(2단계): 라우터를 supervisor 와 별도의 아주 작은 프로세스로 분리.
- Control 이 보는 원격 주소는 항상 `127.0.0.1`(라우터). 네이티브 설치는 Control 이 원래 `127.0.0.1` 에만 listen 하므로(`config.ts:59`) 차이가
  없다. **Docker 이미지 에디션(`AGENT_OS_LISTEN_HOST`)은 실제 클라이언트 IP 가 사라지므로 세대 모드 제외**(조건 불충족 → 기존 경로).

### 진행 중 실행의 스트림(SSE/WS)은 누가 응답하나
- 웹 채팅 SSE(`native-agent-routes.ts:82-125`)는 **DB 재생(`eventsAfter`) + 메모리 구독**이다. 저널(`native_events`)이 DB 에 있으므로
  **어느 세대든 스트림을 낼 수 있다**. 새 세대는 다른 세대 소유 실행의 이벤트를 DB 에서 짧은 주기(250ms)로 꼬리 읽기(foreign tail)해 자기
  메모리 리스너에 흘린다. → 연결이 새 세대로 옮겨져도(옛 세대 종료 후 재연결 `?after=<seq>`) 끊김 없이 이어진다. `completion()` 도 같은
  꼬리 읽기로 다른 세대 실행의 끝을 안다(채널 응답 이관에 필요, §3).
- 터미널 PTY·에이전트 터미널·공유 데스크톱·음성 라이브 WebSocket 은 **프로세스 안 자원**이라 연결된 세대에 남는다. 옛 세대가 끝날 때 그
  연결은 닫히고, 클라이언트 재연결은 새 세대로 간다(터미널은 지금 재시작 때와 같이 `lost`). 1단계는 이것을 "옛 세대 종료 조건"으로 다룬다:
  열린 터미널/음성 세션도 drain 대상으로 세고, 최대 drain 시간에서 끊는다.

---

## 2. 실행 소유권

### 결정
- `native_runs.owner_generation text NULL` (마이그레이션 0042, 확장형). NULL = 세대 모드 이전 실행(= "주인 없음").
- 세대 등록부 `control_generations(id, version, root, port, pid, state, started_at, heartbeat_at, promoted_at, drain_started_at, ended_at)`.
  state: `starting | standby | active | draining | retired | failed`. 살아 있음 = heartbeat 30초 이내 + state ∈ {starting, standby, active, draining}.
- 규칙(`apps/control/src/control-generation.ts`, `native-agent.ts`):
  1. 실행을 만든 세대가 주인. 하위 에이전트(child)는 부모 실행의 세대를 물려받는다(진행 중 작업의 일부이므로).
  2. **drain 중 세대가 새로 만드는 main 실행**(예: 대기 중 메시지, 프로젝트 wake)은 **활성 세대 소유로 queued** 로만 둔다 → 활성 세대가 꺼냄.
  3. start() 의 고아 정리는 `owner_generation` 이 **나, NULL, 또는 죽은 세대**인 것만. 살아 있는 다른 세대의 실행은 건드리지 않는다.
  4. pump 는 `owner_generation` 이 나(또는 내가 활성일 때 NULL)인 queued 만 꺼내고, **같은 대화에 다른 세대의 running main 실행이 있으면
     건너뛴다**(대화당 실행 하나 규칙을 세대 사이에도 유지). 그런 실행이 있는 동안은 2초 주기로 다시 살핀다.
  5. 다른 세대가 죽은 것으로 판정되면(heartbeat 끊김) 그 세대의 queued 는 활성 세대로 넘기고 running 은 interrupted 로 정리(지금의 재시작과 같은 결과).
- **전달(forward)**: 내부 API `/api/generation/*` (loopback + `private/generation-token` Bearer, forwarded 헤더 거부, `agent-route-policy.ts` deny)
  - 취소: `POST /api/native-agent/runs/:id/cancel` 이 다른 살아 있는 세대 소유면 → 그 세대의 `/api/generation/cancel`.
  - 같은 대화 새 메시지·ask_user 답·도구 확인 답(모두 `submit` → `steer`, `native-agent.ts:970,1062`): 그 대화의 running main 실행이 다른
    세대 소유면 → 그 세대의 `/api/generation/steer`(**steer 만** 시도, 대기열에 넣지 않음). 받아들여지면 그 결과를 돌려주고, 아니면(그 사이
    끝남) 내 세대에서 평소대로 대기열에 넣는다.
  - 도구 승인 카드 중 DB 기반인 것(`/api/approvals/:id/resolve`, host approvals)은 이미 DB 를 통해 전달된다. 메모리 기반(MCP 승인
    `mcp-approvals.ts`, 셸 승인)은 2단계에서 같은 방식으로 전달(1단계는 그 카드가 옛 세대 종료 시 만료).

### 같은 대화에 새 메시지 — 정책
- **결정: 이전 세대 실행 중이면 그 실행으로 steer(이전 세대에 전달)**. 지금(단일 세대)의 동작과 같고, ask_user 답·도구 확인 답이 같은
  경로(메시지)로 오기 때문에 대기열 정책을 쓰면 질문이 영원히 답을 못 받는다.
- 대안(대기열에 넣고 이전 실행이 끝난 뒤 새 세대에서 시작)은 "새 지시는 새 버전에서"에 더 가깝지만 위 이유로 버림. steer 가 거절되는
  경우(steer 한도, 역할 규칙 `routeIncoming`)는 지금처럼 별도 실행으로 대기 → 새 세대가 이전 실행이 끝난 뒤 시작(규칙 4).

---

## 3. 단일 리더 자원

### 결정
- DB 임대 `control_leases(name PRIMARY KEY, holder, epoch, expires_at)`; 리더 임대 이름 `leader`, 15초 만료·5초 갱신, 잡을 때마다 `epoch+1`(펜싱).
- **리더 전용 서비스**(`LeaderGate` 에 등록, 임대를 잡으면 start, 놓으면 stop):
  Discord·Telegram·Slack 채널, Discord 승인 카드(`main.ts:384`), 자동화(`main.ts:317`), 피드, 메트릭 기록(`:398`), 루틴(`:411-412`),
  스킬 워크숍(`:341`), 프로젝트 wake·프로젝트 Discord(`:349,352`), 훅 게이트웨이(`:382`), 릴리스/패키지 업데이트 감시(플러그인), 원격 계획 실행기.
- 세대 시작 시 **리더가 아니면** 호스트 효과기 정리(`main.ts:252,260,434,436-437`)를 하지 않는다(§5).

### 이관 절차 (promote)
1. 새 세대 `standby`: HTTP·DB 읽기·자기 실행만. 리더 서비스 없음.
2. 라우터를 새 세대로 → 새 연결은 새 세대.
3. 옛 세대 `draining`: 리더 서비스 stop(채널 close: Discord 게이트웨이 닫고 `#seen` flush(`discord-channel.ts:479`), Telegram 폴링 중단,
   Slack 소켓 닫기) → 임대 해제.
4. 새 세대가 임대 획득(1초 폴링) → 리더 서비스 start.
5. **진행 중 채널 실행의 답은 새 리더가 보낸다**: 새 리더는 임대를 잡을 때 "다른 세대가 소유한, 채널 대화의 running main 실행"을
   `onResumed` 로 알린다(`native-agent.ts:1645`). Discord/Telegram/Slack 은 이미 재시작 뒤 이어진 실행을 따라가 답을 올리는 경로가 있다
   (`discord-channel.ts:446,2024`, `telegram-channel.ts:225`, `slack-channel.ts:279`). 새 세대의 `completion()` 은 foreign tail 로
   그 실행의 끝을 안다. 옛 세대의 채널 서비스는 3단계에서 닫히므로 같은 답을 두 번 보내지 않는다.

### 유실·중복 방지
- **중복**: (1) 게이트웨이는 임대 보유자 하나만 연다(옛 세대가 닫은 **뒤** 새 세대가 연다 — 3→4 순서). (2) 방어선: 채널 메시지마다
  플랫폼 id 기반 idempotency 키(`discord-channel.ts:1490,1707,1846` 등)와 `native_runs_idempotency` 유일 인덱스(`0034_native_agent.sql:35`),
  steer 의 키 검사(`native-agent.ts:1025-1029`) → 같은 메시지가 두 세대에 닿아도 실행은 하나.
- **유실**: Discord — 새 세션 READY 때 `#catchUp` 이 놓친 메시지를 REST 로 읽고 `#seen` 으로 이미 처리한 것을 거름(`discord-channel.ts:686`).
  Telegram — getUpdates 는 확인(offset) 전 update 를 서버가 보관하므로 새 폴러가 받음(중복은 idempotency 키가 막음).
  Slack Socket Mode — ack 안 된 envelope 은 Slack 이 재전송. **남는 구멍**: 공백(보통 1~3초) 사이 Discord **버튼 클릭(interaction)** 은
  재생되지 않아 "상호작용 실패"가 보일 수 있다 → 2단계: Discord RESUME 인계(옛 세대가 `session_id/seq/resume_gateway_url` 을 비공개 파일로
  넘기고 새 세대가 op 6 RESUME).

---

## 4. DB 마이그레이션 호환

- 두 세대가 같은 DB 를 쓰므로 새 세대가 적용한 마이그레이션 위에서 **옛 코드가 계속** 돌아야 한다.
- 마이그레이션 파일 첫 주석 줄에 표식: `-- aos:compat expand` (옛 코드와 공존 가능) 또는 `-- aos:compat breaking`.
- 검사기 `apps/control/src/migration-compat.ts`:
  - 표식이 `expand` 여도 SQL 을 훑어 **파괴적 문장**이 있으면 breaking 으로 판정: `DROP TABLE/COLUMN/INDEX/VIEW/TRIGGER`, `ALTER TABLE … RENAME`,
    `ALTER TABLE … DROP`, `ADD COLUMN … NOT NULL` (DEFAULT 없이), 기존 테이블에 `CREATE UNIQUE INDEX`(제약 강화), 트리거 생성,
    테이블 재작성 패턴(`CREATE TABLE x_new` + `INSERT INTO x_new SELECT` + `DROP`), `UPDATE`/`DELETE`(데이터 재작성).
  - 표식이 없으면 breaking(보수적). 0001~0041 은 표식 이전 파일이라 검사 대상 아님(이미 적용됨).
  - `CREATE TABLE`, `CREATE INDEX`(유일 아님), `ADD COLUMN`(NULL 허용 또는 DEFAULT 있음), 새 테이블에 대한 `CREATE UNIQUE INDEX` 는 expand.
- 업데이트 때: 새 릴리스에만 있는 마이그레이션 중 하나라도 breaking 이면 → **기존 방식(drain 후 재시작)으로 자동 대체**, 이유 표시.
- 테스트: 0042 이후 모든 파일에 표식이 있고, 표식과 검사 결과가 일치하는지(`tests/integration/zero-downtime-migrations.test.ts`).
- 세대가 공존하는 동안 쓰는 조회(특히 위치로 해석하는 결과)는 `SELECT *` 대신 필요한 컬럼을 명시한다.
  준비된 쿼리를 가진 옛 연결에서 새 연결이 `ADD COLUMN` 을 적용한 뒤에도 기존 조회를 다시 실행해 확인한다.
- 옛 세대가 모르는 새 컬럼: 옛 코드는 `INSERT` 에 컬럼을 안 넣으므로 NULL/DEFAULT. 새 코드는 NULL 을 견뎌야 한다(규칙으로 문서화, 검토 항목).

---

## 5. host-bridge·플러그인·작업 폴더·파일 잠금·메모리·종료·롤백

- **host-bridge**: 별도 프로세스, 요청 단위 인증 → 공유 가능. 콜백 URL 은 4310(라우터) → 활성 세대로 감. host operation 은 DB(`host_operations`)
  기반이라 어느 세대가 받아도 기록은 이어진다. 1단계에선 확인 필요 목록에 둠(§8 Q3).
- **호스트 효과기**(브라우저 샌드박스, compute/샌드박스 reconcile, RetiredMainFence, VZ, shell screen, real Chrome, 시스템 메모리 정리):
  시작 시 "깨끗한 상태 확인"이 **다른 세대가 쓰는 자원을 정리할 수 있다**. 결정: 이 정리는 **리더가 처음 될 때만**, 그리고 다른 살아 있는
  세대가 없을 때만 한다. 공존 중 새 세대의 해당 기능은 옛 세대가 끝날 때까지 "준비 중"으로 둔다. (각 서비스별 확인은 §8 Q2 — 1단계 구현을
  멈춘 지점.)
- **operator admission**: `operator.ts:39` 가 DB 에 admission=false 를 쓰므로 drain 에 operator.quiesce 를 쓰지 않는다. drain 은 세대 상태
  (`draining`)와 native agent 의 admission 만 바꾼다.
- **플러그인**: 세대마다 PluginHost 가 따로 뜬다. 리더 전용 플러그인 서비스(릴리스 감시 등)는 LeaderGate 로. 플러그인 데이터 폴더
  (`<홈>/plugin-data`) 동시 쓰기는 플러그인 책임 — 1단계는 "공존 중 플러그인 설치/제거 금지".
- **작업 폴더·worktree**: 실행이 쓰는 폴더는 실행 소유 세대만 쓴다(실행 단위). git worktree 잠금은 git 자체 잠금.
  워크트리 기록(`native-agent/worktrees.json`)은 두 세대가 함께 쓴다: 바뀔 때마다 다시 읽고, 이전 버전이 덮어쓴 것은 `rev`로 되살린다.
- **파일 잠금**: `supervisor.lock`(proper-lockfile)은 supervisor 하나. Control 은 lock 을 잡지 않음. PrivateStore 는 원자 rename.
- **메모리 상한**: 두 Control 동시 상주. 시작 전 여유 메모리 검사: `os.freemem()+reclaimable` 이 현재 Control RSS × 1.2 + 256MB 이상이어야
  세대 모드(아니면 기존 경로, 이유 표시). 개발 서버(8GB)도 같은 규칙.
- **이전 세대 종료 조건**: 소유 실행 0개(running+queued) + 열린 터미널/음성 0 + 유예 30초 → 종료(SIGTERM, 정상 close).
  **최대 drain 시간**(기본 30분, `AGENTOS_GENERATION_MAX_DRAIN_MS`) 초과 → 남은 실행에 기존 `drainForRestart` 를 적용해 체크포인트를 남기고,
  활성 세대가 `adopt-resume` 으로 받아 `resumeAfterRestart` 로 이어간다(재시작 이어가기와 같은 결과) → 옛 세대 종료.
- **롤백**: 새 세대가 헬스(`/health/ready`·세대 상태) 실패 또는 제한 시간 안에 standby 가 안 됨 → 새 세대만 종료, 라우터·리더·current 링크
  그대로(옛 세대가 계속 활성) → `rolledBack[버전]++`. 승격 뒤 30초 안에 새 세대가 죽으면 옛 세대를 다시 active 로(아직 draining 이고
  살아 있을 때만; 리더 임대를 다시 잡음) → 롤백. 옛 세대가 이미 끝났으면 기존 재시작 경로로 이전 버전을 띄움.
- **current 링크**: 승격이 성공한 뒤에 바꾼다. 옛 세대는 실제 경로로 코드를 읽으므로(`main.ts:267`) 링크 전환에 영향 없음. 옛 릴리스 폴더는
  draining 세대가 살아 있는 동안 정리(prune)에서 보호.

---

## 6. 소스 설치·개발 서버·Linux

- **소스 설치**(`~/code/agent-os`, 개발 서버의 `~/code/agent-os-dev`): 업그레이드가 **작업 트리 파일을 제자리에서** 바꾼다(`scripts/upgrade.ts`,
  journal/rollback). 두 세대가 서로 다른 코드를 동시에 돌리려면 트리가 둘 필요 → 1단계는 **기존 경로 유지**(라이브 분류 + drain/resume,
  `docs/live-upgrade.md`). 2단계 후보: 소스 업그레이드가 `<홈>/generations/<id>` 에 APFS 복제(`cp -c`)로 섀도 트리를 만들고 그 트리로 세대 시작
  (live-upgrade 의 verify 단계가 이미 섀도 트리를 만듦).
- **개발 서버**: `scripts/deploy-staging.sh` 로 소스 배포 → 위와 같음. 번들 설치로 바꾸면 세대 모드 대상.
- **Linux(systemd)**: 유닛 `KillMode=process`(`scripts/services.ts:344`) — supervisor 만 신호를 받고 Control 세대들은 남음(지금과 같음).
  라우터는 supervisor 안이라 같은 코드. `TimeoutStopSec=200` 안에 down 이 모든 세대를 닫아야 함(down 은 세대 전부를 quiesce).
- **Docker 이미지 에디션**: 제외(§1, 이미지 교체로 업데이트).

---

## 7. 단계 계획

### 1단계 (최소 동작)
1. 라우터(L4) + 세대 기동/헬스/승격 + 롤백.
2. drain(Connection: close, 소유 실행 끝날 때까지) + 종료 조건 + 최대 drain 시간 → 재시작 이어가기.
3. 실행 소유권(0042) + start/pump 규칙 + foreign tail + 취소/steer 전달.
4. 리더 이관(채널·스케줄러) + 진행 중 채널 실행 답 이관.
5. 확장형 마이그레이션만 허용(검사기 + 테스트), 아니면 기존 경로.
6. `agentos update`/`--auto` 가 작업 중에도 무중단 경로 사용(조건 불충족 시 기존 동작 + 이유). `agentos status`·TUI 상태 화면에 세대 표시.

### 2단계
Discord RESUME 인계, 메모리 기반 승인(MCP·셸) 전달, 라우터 별도 프로세스, 소스 설치 섀도 트리 세대, 터미널/음성 세션 이관,
공존 중 플러그인 설치 허용, 웹 상태 화면(업데이트 창)에 세대 표시.

### 이번 작업에서 구현한 것 / 멈춘 지점
구현(테스트 포함):

| 부분 | 파일 |
|---|---|
| 마이그레이션 0042(확장형 표식): `control_generations`, `control_leases`, `native_runs.owner_generation` | `packages/db/migrations/0042_control_generations.sql` |
| 마이그레이션 호환 검사기 | `apps/control/src/migration-compat.ts` |
| 세대 등록부·heartbeat, 리더 임대(해제해도 epoch 유지 → 다음 보유자 epoch 증가), LeaderGate, 세대 간 클라이언트, 내부 API `/api/generation/*`(drain 중 `Connection: close`) | `apps/control/src/control-generation.ts` |
| native agent 세대 인식: 모든 실행 INSERT 에 소유 세대, start() 고아 정리 제한, pump 의 소유·대화 배타 규칙, 2초 주기(죽은 세대 실행 인수 + 재pump), foreign tail(250ms, SSE/구독/completion/질문 카드), 취소·steer(=ask 답) 전달, drain 시 새 main 실행은 활성 세대 소유, 대기열 인계, 최대 drain 시 suspend/adopt, 리더 획득 시 채널 실행 따라가기 | `apps/control/src/native-agent.ts`, `native-resume.ts` |
| L4 라우터(연결 단위 고정) | `scripts/control-router.ts` |
| 세대 전환(기동→헬스→승격→감시→롤백, drain 감시→은퇴/최대 drain 대체), supervisor 요청/응답 파일 규약 | `scripts/control-generations.ts` |
| 무중단 조건 판단·세대 상태 읽기 | `scripts/agentos-cli/zero-downtime.ts` |
| `agentos update`(번들·레지스트리·`--auto`): 조건 충족 시 무중단 경로, 아니면 이유 표시 후 기존 경로(`--auto`+작업 중이면 미룸) | `scripts/agentos-cli/update.ts` |
| `agentos status`·TUI 상태 화면·`agentos update status` 에 세대(활성/drain 중, 버전, 남은 실행 수)와 무중단 가능 여부 | `status.ts`, `views.ts`, `update.ts` |

**1단계에서 멈췄던 지점**(운영 배선: supervisor·`main.ts`)은 소유자 결정(§8, 2026-12-17, 모두 추천대로) 뒤 2단계로 구현했다(아래).

### 2단계 — 운영 배선 (구현 상태)

| 부분 | 무엇 | 파일 |
|---|---|---|
| 채널 재시작 가능(Q9) | Discord/Telegram/Slack `close()` 뒤 `start()` 가 다시 연결. 다시 시작할 때 설정·공유 파일(`#seen` 은 병합, 실패 기록)을 다시 읽고, 리스너·페어링은 한 번만 등록. `startStopped` 옵션: 리더가 아닌 세대는 연결하지 않고, 그동안의 설정 저장은 저장만 | `discord-channel.ts`, `telegram-channel.ts`, `slack-channel.ts`, `chat-retry.ts` (reload) |
| 리더 전용 일 | 채널은 `LeaderGate` 서비스(임대를 잡으면 start, 놓으면 close). 자동화 cron·모니터·업그레이드 감시, 피드, 패키지/릴리스 감시, 기억 정리(dream), 활동 수집, 메트릭 기록은 tick 마다 `isLeaderProcess()` 확인(타이머는 그대로, 일은 리더만). 리더가 되면 `automations.takeOver()`(자동화·cron 위치를 다시 읽고 이전 리더가 확인한 분부터 셈 → 같은 cron 두 번 실행 없음) + `followForeignChannelRuns()` | `control-generation.ts` (`leadership`), `automation.ts`, `feeds` 플러그인, `package-update.ts`, `upgrade-releases.ts`, `agent-vault-dream.ts`, `activity.ts`, `metrics-history.ts`, `main.ts` |
| 시작 정리의 세대 범위(Q2) | 다른 세대가 살아 있을 때 뜬 세대는 호스트 효과기(브라우저 샌드박스·real Chrome·AgentOS 화면·VZ/Linux 컴퓨터·옛 Docker 에이전트·루틴·compute·source-dev 복구)를 **정리하지도, 쓰지도 않는다**: 해당 라우트는 503 "새 버전 준비 중", 네이티브 browser 도구도 같은 안내. 혼자 남고 리더가 되면(2초 주기 확인) 건너뛴 정리를 하고 연다(`openHostEffectors`). 그 세대의 종료는 자기가 연 적 없는 효과기를 멈추지 않는다. operator: effector 참가자는 소유할 때만 pause/resume, 설치 전체의 `admission` 행은 혼자일 때(또는 명시 maintenance 요청)만 씀 → 옛 세대 종료가 새 세대 입장을 닫지 않음 | `control-generation.ts` (`EffectorFence`), `operator.ts`, `main.ts` |
| `main.ts` 세대 모드 | `AGENTOS_GENERATION_ID/PORT/ROLE` → `ControlGeneration`(등록·heartbeat·리더 임대), 내부 포트에 listen, `/api/generation/*`, drain 시 `Connection: close`. 마지막 preClose 에서 임대 반납·retired 기록. 활성 세대는 heartbeat 끊긴 세대 행을 failed 로 정리. CLI 토큰은 세대마다 회전하지만 옛 세대도 파일의 새 토큰을 받음 | `main.ts`, `control-generation.ts`, `cli-routes.ts` |
| supervisor 세대 모드(Q1·Q7) | 번들 설치만 기본으로 켜짐. 라우터(supervisor 안)가 `controlPort` 를 맡고 세대는 controlPort+1…+16. 업데이트 요청 → 새 세대 standby 시작 → `/health/ready`+standby → 라우터 전환·승격 → 옛 세대 drain → 30초 감시(죽으면 되돌림) → 옛 세대는 소유 실행 0 + 30초 유예 뒤 SIGTERM, 최대 drain(기본 30분) 넘으면 suspend→새 세대가 이어감. supervisor 재시작 시 `private/generations.json` 의 세대를 **그대로 인수**(Control 재시작 없음), 활성 세대가 죽으면 drain 중 세대를 다시 활성화하거나 새로 띄움. `down` 은 drain 중 세대도 quiesce·정지, `status` 에 세대 표시 | `scripts/generation-supervisor.ts`, `scripts/services.ts` |
| `agentos update` | 무중단 조건(아래) 충족 시 supervisor 에 전환 요청 → 승격되면 `current` 전환. 이전 업데이트의 세대가 아직 마무리 중이면 기존 방식으로 넘어가지 않고 미룸(exit 3). 메모리: 가용(macOS vm_stat free+inactive+speculative+purgeable, Linux MemAvailable) 1GB 미만이면 기존 방식(Q10). `--zero-downtime auto|off`, `--max-drain 분`(Q4) | `scripts/agentos-cli/update.ts`, `zero-downtime.ts` |

테스트: `channel-restart.test.ts`(채널 재시작), `zero-downtime-control.test.ts`(실제 `createControl` 두 세대: 공존 중 효과기 정리·정지 없음, 준비 중 503, 승격/drain 으로 채널 이동, 옛 세대 종료 뒤 정리·열기, 세대 모드 밖은 그대로), `zero-downtime-supervisor.test.ts`(모드 판정, 펜스·operator, cron 인계 중복 없음), 기존 `zero-downtime-*`.

#### 개발 서버 실측 (2026-12-17, 임시 홈 `/private/tmp/zd2t`, 라우터 14390, 번들 레이아웃 0.1.90~0.1.93, Gemini 호환 가짜 모델)
| 시나리오 | 결과 |
|---|---|
| 세대 모드 `up` | 4.9초 (라우터 → 세대 14391) |
| 150초 실행 중 0.1.90→0.1.91 | `agentos update` 36.4초(새 세대 헬스 ~0.6–4초 + 감시 30초). 승격 시각→라우터의 첫 새 세대 응답 0.17초. 600ms 간격 새 연결 폴링 **실패 0**. 새 요청은 0.1.91 소유, 같은 대화 새 메시지는 옛 세대 실행으로 steer(Q5), 긴 실행은 0.1.90 에서 끝까지 succeeded, 그 뒤 30초 유예로 은퇴 |
| drain 중 다시 업데이트 | exit 3 "미뤘습니다", `current` 그대로 |
| 롤백: 시작 즉시 죽는 릴리스(0.1.92) | 헬스 단계에서 4초 만에 되돌림, 폴링 실패 0, `current` 그대로, `rolledBack[0.1.92]=1` |
| 롤백: 승격 뒤 20초에 죽는 릴리스(0.1.93) | 감시 단계에서 0.1.91 재활성, 폴링 실패 0, 진행 중 실행 유지 |
| supervisor `kill -9`(Q1) | 4310 접속 불가 29.6초(대부분 `supervisor.lock` stale 대기 ~25초) — 재시작 뒤 활성·drain 세대 pid 그대로 인수, drain 감시 이어짐 |
| `down` | 5.4초, 세대·bridge 프로세스 0 |

### 운영 안내

- **적용 순서(운영 Mac, 번들 0.1.12)**: 이 버전을 담은 릴리스를 만든다 → 첫 업데이트는 옛 supervisor(세대 모드 없음)라 **기존 방식**(정지 → 전환 → 시작, 진행 중 작업이 없을 때)으로 한 번 간다 → LaunchAgent supervisor 가 새 릴리스로 다시 뜨면서 세대 모드가 켜진다(`private/supervisor.log`: `zero-downtime generation mode: on`) → 그다음 업데이트부터 무중단. 소스 설치(`~/code/agent-os`, 개발 서버 `~/code/agent-os-dev`)는 바뀌지 않는다(`generation mode: off (소스 설치…)`, Control 이 4310 에 직접 listen).
- **확인**: `agentos update status`(무중단 가능 여부·이유, 세대 목록), `agentos status`(세대 표시), `<홈>/private/generations.json`(활성·drain 중 세대 pid/포트), `<홈>/private/supervisor.log`(`switch requested` / `switch to X done in N ms` / `rolled back at …` / `retired`), `lsof -iTCP:4310` 은 supervisor(node agent-os.ts) 가 listen.
- **롤백**: 새 세대가 헬스·감시 단계에서 실패하면 자동으로 이전 세대가 계속(이전 버전 그대로). 승격 뒤 문제가 보이면 `agentos update rollback`(설정 › 업데이트·TUI `/update rollback`과 같음): 업데이트와 같은 길이라 보관된 릴리스가 먼저 스스로 검사하고, 조건이 되면 무중단 전환, 아니면 정지 → 이전 릴리스 → 시작·헬스(drain 중 세대가 있으면 그 작업이 끝난 뒤).
- **화면에서 시작한 적용·되돌리기**(설정 › 업데이트, TUI): `agentos update apply|rollback --version X --yes --when-idle`. `--when-idle`은 `--auto`와 같은 보호 — 무중단 경로를 못 쓰고 `native_runs`에 진행 중 작업이 있으면 정지하지 않고 미룸(exit 3, 이유는 state.json `last`). `--auto`와 달리 소유자의 명시적 선택이라 되돌려진 버전도 고를 수 있습니다.
- **끄기**: `agentos update --zero-downtime off` 후 `agentos down && agentos up`(진행 중 작업이 없을 때) — supervisor 가 라우터를 내려놓고 Control 을 4310 에 직접 띄운다. **비상**(설정을 쓸 수 없을 때): `agentos down`(작업 중이면 `--stop-active`) → LaunchAgent `EnvironmentVariables` 에 `AGENTOS_ZERO_DOWNTIME=off` → `launchctl kickstart -k gui/$UID/ai.agent-os.control` → `agentos up`. (순서를 바꿔 down 전에 supervisor 를 끄기 모드로 재시작하면, 세대 Control 은 살아 있지만 4310 을 맡는 라우터가 없어 `down`·`up` 전까지 접속이 끊긴다.) 다시 켜기: `--zero-downtime auto`.
- **최대 drain**: `agentos update --max-drain 분`(기본 30, 다음 업데이트 요청부터 적용) 또는 supervisor 환경 `AGENTOS_GENERATION_MAX_DRAIN_MS`.

### TUI 시작과 독립 복구

- TUI 시작 자동 적용(`update.onTui`, 기본 켜짐)은 소유자의 터미널에서 일반 업데이트를 부릅니다. 버전을 고르는 동안만 2초 연결 제한을 쓰고, 설치와 헬스 확인에는 기존 대기 시간을 씁니다. 업데이트가 끝나면 TUI만 다시 실행합니다. Control 세대 전환과 감독 프로세스 처리 방식은 그대로입니다.
- 무중단 전환을 쓸 수 없고 작업이 진행 중이면 멈추지 않고 미룹니다. 새 버전의 헬스 확인 실패는 기존 롤백 경로로 처리합니다. 두 번 되돌린 버전은 자동으로 재시도하지 않지만 이후 버전에는 적용하지 않습니다.
- 설치 실행기의 [독립 복구](install.md#시작하지-못할-때-복구)는 무중단 전환을 약속하지 않습니다. CLI나 서비스가 깨져 일반 업데이트를 못 할 때만 사용하며, 일반 업데이트의 PID 잠금을 공유합니다. 릴리스를 검증한 뒤에만 서비스와 링크를 바꾸고, 진행 중인 작업이나 DB 쓰기를 안전하게 멈출 수 없으면 중단합니다. 정상으로 확인되기 전에는 복구 코드도 교체하지 않습니다.

### 남은 위험·확인 못 한 것
- supervisor 가 죽으면 4310 이 launchd 재시작 + `supervisor.lock` stale 판정(최대 ~30초)까지 닫힌다(Q1 감수, 실측 29.6초). 2단계 후보: 라우터 별도 프로세스, 잠금 stale 단축.
- supervisor 자신은 무중단 업데이트로 바뀌지 않는다(옛 릴리스 코드로 계속 돈다). supervisor/라우터 수정은 다음 서비스 재시작(로그아웃·재부팅·`launchctl kickstart`)에 반영.
- 승격 뒤 감시(30초)가 지난 다음 새 세대가 죽으면 supervisor 는 drain 중 옛 세대를 다시 활성화하지만 `current` 링크는 새 버전을 가리킨 채다 → 다음 supervisor 재시작이 새(망가진) 버전을 띄울 수 있다. 그때는 `agentos update --rollback`.
- 이벤트 트리거 자동화(`run.finished` 등)는 프로세스 안 이벤트라, drain 중 옛 세대에서 끝난 실행의 이벤트는 새 리더의 자동화에 닿지 않는다(R5). 공존 중 새 세대에서 브라우저·컴퓨터·VM 기능은 "준비 중"(최대 drain 시간까지).
- 실측은 개발 서버의 **번들 레이아웃 흉내**(소스 사본 + dev node_modules 복제 + 직접 만든 manifest/bundle.json)였다. `scripts/build-release-bundle.ts` 로 만든 진짜 번들·Discord/Telegram/Slack 실계정 이관·Linux(systemd)·운영 Mac 에서는 실행하지 않았다.
- Q3(host-bridge·runner 콜백이 옛 세대 작업일 때)·Q8(메모리 기반 승인 카드)은 1단계 그대로(조사·감수).

---

## 8. 위험·미해결 질문

**소유자 결정(2026-12-17, 모두 추천대로)**: Q1 라우터는 supervisor 안(죽으면 수 초 접속 불가 감수) · Q2 공존 중 새 세대 효과기는 "준비 중" · Q4 최대 drain 30분(설정) · Q5 같은 대화 새 메시지는 옛 세대 실행으로 steer · Q6 이관 1~3초 Discord 버튼 유실 감수 · Q7 운영은 번들 설치(0.1.12), 소스 설치·개발 서버는 그대로 · Q9 채널 재시작 가능화 진행 · Q10 가용 메모리 1GB 미만이면 기존 방식. 구현은 §7 "2단계 — 운영 배선".

| # | 질문 / 위험 | 소유자 결정 필요 |
|---|---|---|
| Q1 | supervisor 가 4310 의 데이터 경로가 됨: supervisor 크래시 = 수 초 접속 불가 + 열린 연결 끊김. 1단계에서 감수할지, 처음부터 라우터를 별도 프로세스로 할지 | **예** |
| Q2 | 호스트 효과기(브라우저 샌드박스·compute reconcile·VZ·shell screen·real Chrome·RetiredMainFence)를 공존 중 어떻게: "옛 세대 종료까지 새 세대에서 준비 중" 이 받아들일 만한지(그 사이 새 작업이 브라우저/컴퓨터 도구를 못 씀) | **예** |
| Q3 | host-bridge 콜백·runner 콜백이 활성 세대로 가는데, 옛 세대 소유 작업의 콜백이면 전달이 필요한지(서비스별 확인 필요) | 아니오(조사 과제) |
| Q4 | 최대 drain 시간 기본값(30분 제안). 긴 코딩 작업은 몇 시간 — 길게 잡으면 두 Control 이 오래 상주(메모리) | **예** |
| Q5 | 같은 대화 새 메시지 정책: steer(제안, 현재 동작 유지) vs 대기열(새 버전에서 시작) | **예**(제안대로면 확인만) |
| Q6 | 공백 중 Discord 버튼 클릭 유실을 1단계에서 감수할지(RESUME 인계는 2단계) | **예** |
| Q7 | 소스 설치(운영 `~/code/agent-os` 가 소스 설치라면)는 1단계 대상이 아님 — 운영이 번들 설치인지 확인 필요(`agentos update status` 의 설치 방식) | **예**(확인) |
| Q8 | 메모리 기반 승인(MCP·셸) 카드는 옛 세대 종료 시 만료 — 감수 여부 | 예 |
| Q9 | 채널 서비스(Discord/Telegram/Slack)를 재시작 가능하게(pause/resume) 바꾸는 작업을 진행할지 — 운영 배선의 선행 조건 | **예**(진행 승인) |
| Q10 | 메모리 조건: 전체 6GB 미만이면 여유 1GB(`AGENTOS_GENERATION_MIN_FREE_MB`) 필요. 개발 서버(8GB)는 통과. 기준이 적절한지 | 예 |
| R3 | foreign tail 은 250ms 폴링 — 다른 세대 실행의 스트림이 최대 ~250ms 늦게 보임. 공존 구간에만 해당 | — |
| R4 | 다른 세대가 하위 에이전트를 둔 실행의 진행 표시(하위 세션 SSE)는 tail 로 오지만, 하위 에이전트 포럼 게시물(Discord) 갱신은 옛 세대의 Discord 가 닫힌 뒤 멈춤(최종 답은 새 리더가 올림) | — |
| R1 | 공존 중 같은 PrivateStore 파일을 두 세대가 고치면 마지막 쓰기 승(설정 화면 저장은 활성 세대로만 가므로 보통 문제 없음) | — |
| R2 | 새 코드는 옛 코드가 남긴 NULL 컬럼을 견뎌야 함 — 검사기는 SQL 만 봄, 코드 규칙은 리뷰로 | — |

## 9. 감독 프로세스 교체와 릴리스 보존

새 버전의 `agentos up`이 세대 모드에서 **독립 실행 TypeScript supervisor**를 시작할 때, 별도 라우터 부모가 TCP 연결과 `supervisor.lock`을 소유합니다. 부모는 서비스 복구를 직접 하지 않고 감독 자식을 하나씩만 실행합니다. 새 릴리스가 `current`이고 업데이트가 성공으로 기록됐으며, 활성 세대가 건강하고 이전 세대가 모두 종료된 뒤 교체합니다. 부모는 업데이트 잠금 아래 조건을 다시 확인하고 이전 자식의 종료를 기다린 다음 새 릴리스의 자식을 실행합니다. 열린 TCP 연결과 Control·host-bridge PID는 그대로입니다.

새 자식은 활성 세대를 읽고 기존 라우터 대상과 헬스를 확인하는 것부터 시작합니다. 부모가 인수를 승인할 때까지 서비스 복구를 시작하지 않습니다. 인수 전에 종료하거나 시간 안에 응답하지 않으면 라우터와 감독 임대를 그대로 유지하고 이전 릴리스에서 자식을 다시 시작합니다. 이 경우 `current`나 활성 Control을 되돌리지 않습니다. 라우터 부모 자체가 죽으면 연결을 유지할 수 없습니다. 독립 실행 모드에 그 부모를 다시 시작하는 외부 서비스 관리자는 없습니다.

- **교체 보류:** 인프로세스 라우터를 사용하는 기존 supervisor, LaunchAgent, systemd, 포그라운드 및 Rust supervisor에는 열린 리스너와 연결을 안전하게 넘길 방법이 없습니다. 종료 신호를 보내거나 로그인 서비스를 재시작하지 않습니다. 이미 실행 중인 이전 릴리스에 새 인계 코드를 소급 적용할 수 없으므로, 독립 실행 설치도 새 방식으로 시작하려면 작업을 마친 뒤 한 번 정상적으로 내리고 올려야 합니다. 컨테이너는 여전히 이미지 교체로 갱신합니다.
- **확인:** `agentos update status`와 `agentos doctor`에서 실행 중인 supervisor의 실제 릴리스, 교체 상태와 보류·복구 이유를 볼 수 있습니다. 서비스 정의와 달리 로드된 관리자/재시작 정책은 해당 PID가 일치할 때만 표시합니다. `agentos restart`는 이 인계와 별개의 명시적인 재시작입니다.
- **Host bridge:** 기존 Unix 소켓의 리스너, 연결 및 진행 중인 요청에는 인계 프로토콜이 없습니다. 사용 중인 브리지는 그대로 두며, 새 설치 경로에서 다음 정상 시작 또는 실제 장애 복구 시 새 브리지를 씁니다.
- **보존:** `current`를 다시 해석하는 것은 실행 중인 코드의 경로 확인이 아닙니다. 세대의 실제 경로와 프로세스 기록, OS의 PID별 실제 실행 경로, 열린 파일 및 명령줄을 확인합니다. 실제 경로를 확인하지 못하면 삭제나 같은 버전 덮어쓰기를 보류합니다. 사용 중인 보관 릴리스로 되돌릴 때는 릴리스 파일을 바꾸지 않습니다. 별도 라우터도 자신의 릴리스를 쓰는 동안 해당 릴리스가 보존됩니다.

---

## 근거 (외부)
- SQLite WAL 동시성(다중 프로세스 읽기, 쓰기 직렬화): https://www.sqlite.org/wal.html
- Node `server.closeIdleConnections()`: https://nodejs.org/api/http.html#servercloseidleconnections
- Node `net.Server.listen` reusePort 지원 플랫폼: https://nodejs.org/api/net.html#serverlistenoptions-callback
- Discord Gateway Resume: https://discord.com/developers/docs/events/gateway#resuming
- Telegram getUpdates offset: https://core.telegram.org/bots/api#getupdates
- Slack Socket Mode 재전송: https://docs.slack.dev/apis/events-api/using-socket-mode
