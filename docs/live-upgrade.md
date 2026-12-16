# 라이브 업그레이드 (재시작 없는 반영)

업그레이드가 실행 중인 AgentOS에 닿는 방식을 바뀐 파일마다 가장 가볍게 고른다. 1단계(구현됨)는 Control을 다시 시작하지 않아도 되는 변경을
재시작 없이 반영하고, 2단계(이 문서의 설계, 미구현)는 Control 자체를 끊김 없이 교체한다.

## 1단계 — 구현됨

### 반영 방식 분류 (`apps/control/src/upgrade-classify.ts`)

| 방식 | 대상 | 하는 일 | 예상 중단 |
|---|---|---|---|
| `none` | README/CHANGELOG/DEPLOYMENT, `tests/**` | 파일만 씀(코드가 있으면 별도 사본에서 tsc) | 없음 |
| `web` | `apps/web/**` (dist 제외) | 별도 사본에서 tsc + vite build → 파일 적용 → 제공 번들 링크 원자 교체 → 확인 | 없음(열린 화면은 새로고침 안내) |
| `worker` | 요청마다 fork 되는 프로바이더 워커만 불러오는 코드 | 별도 사본에서 tsc → 파일 적용 | 없음(진행 중 요청은 옛 코드로 끝까지, 다음 요청부터 새 코드) |
| `restart` | 그 밖 전부 | 기존 전체 경로(drain → backup → stop → apply → verify → build → start → health) | 기록의 중앙값(없으면 60초) |

판단 근거는 import 그래프다. 장수 프로세스 진입점(`apps/control/src/main.ts`, `scripts/agent-os.ts`)에서 import/re-export/동적 import/
`new URL(…, import.meta.url)`/require 로 닿는 파일은 메모리에 올라가 있으므로 재시작 대상이다. 워커 진입점(`packages/providers/src/worker.ts`)
에서만 닿는 파일은 `worker`. 업그레이드 전·후 트리를 모두 보고(합집합) 판단한다. 다음은 항상 `restart`:
마이그레이션, 진입점이 없는 트리, 어느 그래프에도 없는 낯선 파일, `AGENTOS_LIVE_UPGRADE=off`.
`apps/web` 과 `packages/contracts` 가 섞이면 contracts 가 Control 그래프에 있으므로 `restart`.

### 실행 (`apps/control/src/upgrade-live.ts`, `scripts/upgrade.ts`)

- 제안할 때 분류해 `UpgradeProposal.reload {mode, reasons, downtimeSeconds}` 에 기록(승인 화면·알림·에이전트 도구 결과에 표시).
- 승인 후 라이브 방식이면 drain(에이전트 작업 정리)을 하지 않는다. 실행기는 **다시 분류해서 같을 때만** 실행한다(다르면 아무것도 바꾸지 않고 실패).
- 순서: recheck → backup(바뀔 파일만 가벼운 스냅샷) → verify(섀도 트리: live 소스 APFS 복제 + stage 덮어쓰기 + node_modules 링크,
  `@agent-os/*` 워크스페이스 링크는 섀도 패키지를 가리킴) → build(web: `apps/web/.web-builds/<시각>-<id>` 에 vite build, 파일 해시 매니페스트)
  → apply(기존 journal/rollback 그대로, web 이면 `apps/web/dist` 링크를 새 빌드로 원자 교체) → health(`/health/ready`, web 이면 `/` 의
  index.html 해시 = 빌드 해시, 엔트리 스크립트가 HTML 아닌 JS 로 오는지) → 열린 화면 알림(DB 이벤트 `upgrade.live_applied`).
- build 까지 실패: live 는 그대로(`failed`). apply 이후 실패: 링크를 이전 빌드로, 파일을 rollback 사본으로 되돌리고 health(`rolled_back`).
  전체 재시작 경로로 넘어가지 않는다. 되돌리기도 실패하면 `uncertain`.
- 되돌리기(revert)도 라이브: 파일 복원 + 이전 빌드(해시가 그대로일 때)로 링크 교체, 아니면 복원된 소스로 다시 빌드.
- 첫 라이브 웹 업그레이드 때 실제 폴더 `apps/web/dist` 는 `.web-builds/initial-<시각>` 으로 옮겨지고 dist 는 링크가 된다(이 한 번만 rename 두 번).
  빌드 폴더는 현재·이전 포함 최대 3개 보관. 새 빌드에는 이전 빌드의 `assets/*` 를 한 세대 함께 둬서 옛 탭의 지연 로딩 청크가 깨지지 않게 한다.
- Control 쪽: `@fastify/static {wildcard:false}` 는 시작할 때 있던 파일만 라우트로 등록하므로, `registerUpgradeRoutes` 가 onRequest 폴백
  (`serveSwappedWebFiles`)을 건다. dist 가 링크일 때만, GET/HEAD·라우트 없음·평범한 경로·번들 안의 일반 파일만 서빙.
- 웹: 라이브 업그레이드는 화면을 막는 오버레이를 띄우지 않고(업데이트 창에 진행 표시), 끝나면 Control 이 실제로 다른 번들을 줄 때
  "새 화면 버전 — 지금 새로고침/나중에" 배너. 자동 새로고침은 하지 않는다(입력 중인 내용 보호).

### 알려진 한계
- 워커 파일을 여러 개 쓰는 몇 ms 사이에 fork 된 워커는 옛/새 파일을 섞어 읽을 수 있다(그 요청 하나 실패 → 재시도/장애 전환). 섀도 검사 덕분에
  "깨진 코드가 보이는 시간"은 없다.
- 라이브 웹 교체에는 폴백 훅이 있는 Control 이 필요하다. 이 기능 자체는 Control 변경이라 처음 한 번은 전체 재시작으로 배포된다.
  훅이 없는 Control 에서는 health 의 엔트리 검사가 실패해 자동으로 되돌린다.
- Discord 승인 카드(`discord-approvals.ts`)에는 아직 반영 방식이 표시되지 않는다.

## 2단계 — Control 무중단 교체 (설계, 미구현)

> 대체됨: 소유자가 "기존 작업은 이전 버전에서 끝까지" 방식(B)을 골라 `docs/zero-downtime-update.md`(세대·라우터·실행 소유권)로 바뀌었다.
> 아래 fd 인계 설계는 기록으로 남긴다.

목표: Control 코드가 바뀌어도 리슨 소켓·웹 연결이 끊기지 않게 새 Control 로 넘긴다. 기능 플래그 `AGENTOS_CONTROL_HANDOFF=on` (기본 꺼짐).

### 왜 이번에 구현하지 않았나
- 리슨 소켓을 supervisor 가 소유해야 하고 Control 진입부(`main.ts` 의 `app.listen`)와 supervisor(`scripts/services.ts` startService/supervise)를
  함께 바꿔야 한다. `main.ts` 는 이번 작업의 수정 금지 대상이며, supervisor 는 실제 서비스 재시작 없이는 검증할 수 없다.
- 두 Control 이 공존하는 동안의 백그라운드 작업(automations, release watcher, routines, vault dream, skill workshop, Discord/Telegram/Slack
  연결) 이중 실행 방지가 모든 서비스에 걸친 변경이다.

### 구조
1. **소켓 소유**: supervisor 가 `net.createServer().listen({host:'127.0.0.1',port})` 로 소켓을 열고 Control 을 `spawn(..., {stdio:[…,'ipc']})` 로
   띄운 뒤 `child.send('listen', server)` 로 핸들을 넘긴다. Control 은 `process.on('message', (m, handle) => app.listen({fd? …}))` 대신
   Fastify 의 `serverFactory` 로 받은 핸들에 `server.listen(handle)` 한다. macOS 에서는 Node `reusePort`(SO_REUSEPORT)가 지원되지 않아
   (Node 문서의 지원 플랫폼 목록에 없음) fd 인계가 유일한 프록시 없는 방법이다. 대안: launchd `Sockets` 키(launch_activate_socket), 또는
   선택 기능인 HAProxy LAN ingress 앞단에서 업스트림 전환.
2. **역할 잠금**: DB 에 `control_leader(singleton, pid, epoch, heartbeat)` 행(또는 `proper-lockfile` 의 `control.lock`).
   새 Control 은 `standby` 로 시작: 라우트·정적 파일·DB 읽기는 하지만 백그라운드 작업·채널 연결·쓰기 스케줄러는 시작하지 않는다.
3. **교체 순서** (실행기가 진행, 각 단계는 UpgradeStep 으로 기록):
   1. 섀도 검사(tsc, vite build) → 파일 적용(지금과 같은 journal).
   2. 새 Control 을 standby 로 시작: 리슨 핸들은 받아 두기만 하고 아직 accept 하지 않는다(standby 가 요청을 처리하면 백그라운드 서비스 없이
      일을 받게 되므로). 준비 확인은 private 유닉스 소켓의 `/health/ready` 로.
   3. 옛 Control: `operator quiesce` → 에이전트 run 은 기존 `drainForRestart` 로 안전 지점 정지·기록, 채널 연결 정리.
      Discord 게이트웨이는 `session_id`·마지막 `seq`·`resume_gateway_url` 을 private 파일로 넘김. Telegram 은 마지막 `update_id` offset,
      Slack Socket Mode 는 새 연결을 먼저 열고 옛 연결을 닫음.
   4. 옛 Control 이 리더 잠금을 놓음 → 새 Control 이 잠금을 잡고 `leader` 로 승격: 공유 핸들로 accept 시작, 백그라운드 작업 시작,
      Discord Resume(op 6)로 놓친 이벤트 재수신, `resumeAfterRestart` 로 정리된 run 이어서 실행.
   5. 옛 Control: 곧바로 `server.close()`(새 연결 수락 중단, 리슨 핸들은 supervisor 가 계속 보유 — 둘이 함께 accept 하는 구간은 ms 단위이고
      그동안 옛 것은 quiesce 상태라 새 작업을 받지 않음) → 진행 중 HTTP 끝날 때까지 대기(최대 30초), SSE·WebSocket(터미널, 음성)은 닫음
      (클라이언트가 재연결) → 종료.
4. **SQLite**: WAL 은 동시 읽기 + 직렬 쓰기. 공존 구간에서 standby 는 쓰지 않으므로 경합이 없고, 승격 전 옛 Control 의 쓰기 정지가 잠금 인계로
   보장된다. 마이그레이션이 있는 업그레이드는 2단계 대상에서 제외(지금처럼 전체 재시작).
5. **롤백**: 새 Control 이 standby health 를 통과하지 못하면 옛 Control 은 아무것도 놓지 않은 상태 → 새 것만 종료하고 파일 복원. 승격 뒤
   실패하면 같은 절차를 반대로(옛 버전 파일로 standby 를 다시 띄워 인계). 지금(정지 후 시작)보다 실패 시 노출이 작다.

### 필요한 변경 목록
- `scripts/services.ts`: supervisor 가 리슨 소켓 소유, Control 을 ipc 로 띄우고 핸들 전달, `handoff(old,new)` 명령.
- `apps/control/src/main.ts`: 넘겨받은 핸들로 listen, `AGENTOS_CONTROL_ROLE=standby|leader`, 승격 메시지 처리. (부모 작업 필요)
- 새 `apps/control/src/control-leader.ts`: 리더 잠금·heartbeat·승격/강등 이벤트. 백그라운드 서비스들은 `leader` 이벤트에 맞춰 start/close.
- Discord/Telegram/Slack 채널: 상태 내보내기/가져오기(resume 정보). (`discord-*` 등은 각 담당 작업)
- 업그레이드: 분류에 `handoff` 모드 추가(마이그레이션·의존성·`scripts/services.ts` 변경은 제외), 실행기에 handoff 단계.

### 검증 방법
- 가짜 설치본 + 실제 Node 프로세스 두 개로 통합 테스트: 교체 중 1초마다 GET 을 계속 보내 실패 0건, 진행 중이던 긴 응답(SSE)이 끝까지 오는지.
- 리더 잠금: 공존 구간에 자동화 타이머가 한 번만 실행되는지(이벤트 수 세기).
- Discord: 모의 게이트웨이로 RESUME(op 6) 이 보내지고 놓친 이벤트가 재생되는지.
- 실패 주입: standby health 실패, 승격 직후 크래시 → 옛 버전으로 되돌아오고 요청 실패가 없는지.

## 근거
- @fastify/static `wildcard:false` 시작 시 glob: https://github.com/fastify/fastify-static#wildcard
- Fastify onRequest 훅: https://fastify.dev/docs/latest/Reference/Hooks/
- rename 원자성: https://pubs.opengroup.org/onlinepubs/9699919799/functions/rename.html
- Vite 빌드와 옛 청크(`vite:preloadError`): https://vite.dev/guide/build
- Node `server.listen` `reusePort`(지원 플랫폼 목록): https://nodejs.org/api/net.html#serverlistenoptions-callback
- Node 서버 핸들 전달: https://nodejs.org/api/child_process.html#example-sending-a-server-object
- ESM 모듈 캐시(무효화 불가): https://nodejs.org/api/esm.html#no-requirecache
- Discord Gateway Resume: https://discord.com/developers/docs/events/gateway#resuming
- SQLite WAL(작성자 하나): https://www.sqlite.org/wal.html
