# AgentOS 다시 시작 (`agentos restart`)

진행 중인 작업이 있어도 AgentOS 전체(supervisor · Control의 모든 세대 · host-bridge · 게이트웨이 · Mem0)를 내렸다가 다시 올리고,
멈춘 작업은 재시작 뒤 **자동으로 이어서** 실행합니다.

```
agentos restart                 # 기다리지 않음: 몇 초 안에 작업을 멈춰 기록 → 전체 재시작 → 이어서 실행
agentos restart --graceful      # 새 작업은 받지 않고 진행 중 작업이 끝나길 기다림(--wait 초, 기본 300) → 남은 것만 기록
agentos restart --no-resume     # 이어서 실행하지 않음 (대기 메시지는 그대로 처리)
agentos restart --yes --json    # 확인 없이, 결과를 JSON으로
agentos restart --help
```

다른 진입점(모두 같은 과정):

| 어디서 | 누가 | 확인 |
|---|---|---|
| 터미널 `agentos restart` | 이 컴퓨터의 소유자 | 터미널이면 `[y/N]` (`--yes`로 생략) |
| 웹 **설정 → AgentOS › 고급 설정 → 시스템 탭 → AgentOS 다시 시작** | 웹 콘솔 소유자 (에이전트 자격 증명은 거부) | 진행 중 작업 수를 보여 주는 확인 대화상자 |
| 채팅 `/restart` (웹·Discord·Telegram·Slack) | 웹 콘솔 소유자, 채널 관리자 | `/restart`는 안내만, `/restart confirm`이 실행 (`no-resume`, `graceful` 덧붙임 가능) |

에이전트가 스스로 재시작하는 도구는 없습니다. 에이전트는 `agentos_status`에서 마지막 재시작(시각·사유·결과)을 볼 수만 있습니다.

## 동작 순서

1. **기록**: `private/last-restart.json`에 요청(사유·출처·방식)을 남깁니다.
2. **작업 저장**: 실행 중인 Control 세대마다(무중단 모드의 drain 중 세대 먼저, 활성 세대 마지막) `POST /api/operator/restart`
   (루프백 + maintenance token)를 부릅니다. 각 세대의 에이전트는
   `drainForRestart(kind 'restart')`로 실행 중인 메인 실행과 하위 에이전트를 멈추고(기본 3초 유예), 대기 중인 메시지와 함께
   `private/native-agent-resume.json`에 기록합니다(같은 재시작 id면 합침). 멈춘 실행은 "AgentOS 재시작으로 잠시 멈췄습니다(사유: restart)"로
   끝나고, Discord 등 진행 표시도 그 문구로 바뀝니다. `--graceful`이면 먼저 새 작업을 받지 않고 진행 중 작업이 끝나길 기다립니다.
   [백그라운드 작업](#백그라운드-작업)은 멈추지 않고 새 Control이 이어받습니다(`--no-resume`이면 함께 멈춥니다).
3. **정지**: `services.down`(사유 `restart`) — supervisor 일시 정지, 격리 실행 취소(기본; `--graceful`은 거절/STOP 확인),
   drain 중인 세대·Control·host-bridge·게이트웨이·Mem0 정지, 세대 기록 비움.
4. **서비스 관리자**: 이 홈의 LaunchAgent / systemd 사용자 유닛이 있으면 `launchctl kickstart -k` / `systemctl --user restart`로
   supervisor 프로세스도 새로 띄웁니다(`agentos update`와 같은 방식).
5. **시작**: `services.up` — supervisor → host-bridge → Control 준비까지 기다립니다.
6. **이어서 실행**(새 Control, `onReady` 뒤): 멈춘 메인 실행마다 같은 대화에 이어받기 실행을 대기열 맨 앞에 넣습니다
   ("[AgentOS] 강제 재시작(사유: …)으로 AgentOS가 다시 시작되어 … 이어서 끝내세요"). 끝나지 않은 하위 에이전트는 각자의 하위 세션에서
   이어서 실행되며 **이어받기 실행의 하위 에이전트로 붙어** `list_agents`/`wait_agent`로 받을 수 있습니다. 이어받기 실행에는
   "하위 에이전트 N개를 이어서 실행했습니다" 또는 실패 이유 한 줄이 붙습니다. 대기 중이던 메시지는 그 뒤에 처리됩니다.
   채널(Discord·Telegram·Slack)은 다시 연결되어 "🔄 AgentOS 재시작 후 이어서 진행 중입니다"로 이어받기 실행을 따라갑니다.
7. **결과**: 소요 시간과 저장·재개한 작업 수를 출력하고 `last-restart.json`을 `done`(또는 `failed`와 이유)으로 바꿉니다.

## 백그라운드 작업

`background:true`로 시작했거나 메시지·시간 예산 때문에 백그라운드로 넘어간 도구 호출(jobs)은 일을 시작하기 전에 DB에 기록한다
(`native_background_jobs`: 도구, 인자, 대화, 실행, 요청자, 프로세스, 상태, lease). 비밀값은 자리표시자로만 저장한다. 업데이트·재시작·
Control 종료·강제 종료(SIGKILL)·재부팅 뒤에는 다음 Control이 기록을 이어받는다(`apps/control/src/native-durable-jobs.ts`).

- **백그라운드 `exec`**는 별도 프로세스(`native-job-runner.mjs`) 아래에서 돌아 Control이 없어도 계속된다. 새 Control은 pid와 명령줄의
  작업 토큰이 모두 맞을 때만 그 프로세스를 다시 지켜보고, 결과를 같은 대화에 한 번 알린다. 재사용된 pid는 이어받지도 신호를 보내지도
  않는다. 명령의 시간 한도(최대 15분)는 Control이 없는 동안에도 지켜진다.
- **프로세스가 사라진 작업**(재부팅 등)은 `중단됨`으로 한 번 알리고, 남은 출력의 끝부분을 함께 준다. 어떻게 할지는 대화가 정한다.
- **컴퓨터를 정상 종료·재부팅**하면 모든 프로세스가 종료 신호를 받는다. 이렇게 끊긴 명령은 `실패`가 아니라 `중단됨`이다. Control은 신호를
  받는 즉시 작업을 내려놓고, runner는 자신이 보내지 않은 종료 신호로 명령이 끝났는지를 기록한다. 신호를 무시한 하위 프로세스가 아직 남아
  있으면 `onRestart:"rerun"`이어도 다시 실행하지 않고 알린다.
- **자동 다시 실행**은 `web_search`·`web_fetch`·`memory_search`·`wait_agent`와, `exec`에 `onRestart:"rerun"`을 준 호출(이 컴퓨터에서
  실행한 읽기 전용 고정 명령만)에 한한다. 작업 하나당 최대 3번이며 감사 로그(`native_agent.job_rerun`)에 남는다. 지금의 권한 모드에서 확인이 필요하거나,
  거부 규칙·PreToolUse 훅이 걸리거나, 처음에 확인 카드를 거쳤거나, 비밀값을 밖으로 보내거나 되살릴 수 없으면 다시 실행하지 않고
  알린다. 게스트·멤버의 실행은 다시 실행하지 않는다.
- 작업이 실제로 실패했을 때의 분류·재시도와 읽기 전용 진단은 [자동화 실패 복구](failure-recovery.md)를 참고한다.
- 그 밖의 도구(`browser`, `session_search`, `read_pdf`, `read_document`, `dev_sync`)는 `중단됨`으로 알린다. 전경에서 실행 중이던
  호출(작업이 아닌 것)은 예전처럼 실행과 함께 멈춘다. 작업으로 넘어갈 수 있던 전경 `exec`는 Control이 강제 종료돼도 runner가 멈춘다.
- 대화 `/stop`, 실행 중단, 보관·삭제, `agentos restart --no-resume`은 작업을 멈추고 알리지 않는다. 기록은 7일 뒤 지운다.
- 이 기록이 없는 이전 버전에서 시작한 작업은 이 버전으로 올리는 업데이트에서는 이어받지 못한다.
- **`agentos down`은 실행 중인 백그라운드 `exec`를 죽이지 않는다.** 명령은 자기 시간 한도까지 계속 돌고 결과는 다음 `agentos up`에
  전해진다. 멈추려면 내리기 전에 그 대화에서 `/stop`을 보낸다.
- 비용: 작업으로 넘어갈 수 있는 `exec`는 모두 runner를 거친다. 명령마다 Node 프로세스 하나(Mac mini에서 시작 약 36ms, Linux에서 상주
  메모리(RSS) 약 70MB)가 더 든다.
- 터미널(`terminal` 도구, herdr-core)은 이 기록과 무관하다. 자체 서버 프로세스에서 돈다.

| 종류 | 실행이 정상 종료 | 무중단 세대 교체 | `agentos restart` | Control SIGKILL | 재부팅 |
|---|---|---|---|---|---|
| `exec background:true`, 넘겨진 `exec` | 분리되어 계속(대상이 아니면 취소) | 계속 실행, 결과 전달 | 계속 실행, 결과 전달 | 계속 실행, 결과 전달 | 중단됨 알림(opt-in이면 다시 실행) |
| `host`(개발 컴퓨터) `exec` 작업 | 같음 | 계속(ssh 유지) | 계속(ssh 유지) | 계속(ssh 유지) | 중단됨 알림(다시 실행 안 함) |
| `web_search`·`web_fetch`·`memory_search` 작업 | 분리되어 계속 | 다시 실행 | 다시 실행 | 다시 실행 | 다시 실행 |
| `wait_agent` 작업 | 취소(하위가 직접 알림) | 다시 대기 | 다시 대기 | 다시 대기 | 다시 대기 |

## 실패와 복구

| 단계 | 결과 | 복구 |
|---|---|---|
| 작업 저장 실패(이전 버전 Control 등) | 경고 후 계속. 그 세대의 작업은 예전처럼 "중단"으로 남음 | 대화에서 "이어서 진행" / `/resume` |
| 정지 실패, 서비스가 아직 실행 중 | 저장한 작업을 바로 이어서 실행(`cancelDrain`), 승인 재개 | 원인 해결 후 다시 `agentos restart` |
| 정지 실패, Control은 멈춤 | `failed` 기록 | `agentos status` → `agentos up` (저장한 작업은 시작 때 이어짐) |
| 시작 실패 | `failed` 기록 | `agentos logs supervisor --errors`, `agentos logs control` → `agentos up` |

웹·채팅에서 시작한 재시작은 Control이 띄운 분리된 `agentos restart` 프로세스가 진행하며 로그는 `private/restart.log`입니다.
10분 안에 끝나지 않은 재시작이 있으면 웹·채팅의 새 요청은 거절됩니다.

### 무중단 업데이트와의 차이

`agentos restart`는 명시적인 정지·시작입니다. 자동 업데이트는 supervisor를 바꾸기 위해 이 명령을 실행하지 않습니다. 독립 실행 TypeScript 라우터가 이미 분리된 경우에만 연결을 유지한 채 감독 프로세스가 교체되며, 그 외에는 `agentos update status`와 `agentos doctor`에서 보류 이유를 알려 줍니다. 로그인 서비스의 명령과 작업 디렉터리는 설치 홈의 `current`를 사용하므로 이후 정상 시작은 그 시점의 릴리스를 실행합니다. [무중단 업데이트 §9](zero-downtime-update.md#9-감독-프로세스-교체와-릴리스-보존)

## 접수가 닫힌 채 멈췄을 때

- 다시 시작·업데이트 준비가 실패하거나 요청한 프로세스가 사라지면 접수를 스스로 다시 엽니다. 정비 표시는 그 프로세스가 살아 있는
  동안만 유효합니다(PID와 시작 시각을 함께 확인). `agentos down`처럼 의도한 정지는 `agentos up`까지 유지합니다.
- 웹 채팅은 멈춘 이유와 자동으로 다시 확인할 시각, **접수 다시 열기** 버튼을 보여 줍니다.
- 실패·중단·취소로 멈춘 대화는 **이어서 진행** 버튼(웹·Discord)이나 `/continue [메모]`(웹·터미널·채널)로 이어 갑니다. 정비가 끝났는데
  접수가 닫혀 있으면 소유자·관리자의 요청일 때 먼저 다시 열고, 정비가 진행 중이면 이유를 답합니다. 정상으로 끝난 대화에는 이어서 할 작업이 없다고 답합니다.
- `/resume`은 전과 같습니다. 채널에서 세션 id를 주면 이전 세션으로 바꾸고, `/continue`는 뒤의 글을 언제나 메모로 읽습니다.
