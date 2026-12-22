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

## 실패와 복구

| 단계 | 결과 | 복구 |
|---|---|---|
| 작업 저장 실패(이전 버전 Control 등) | 경고 후 계속. 그 세대의 작업은 예전처럼 "중단"으로 남음 | 대화에서 "이어서 진행" / `/resume` |
| 정지 실패, 서비스가 아직 실행 중 | 저장한 작업을 바로 이어서 실행(`cancelDrain`), 승인 재개 | 원인 해결 후 다시 `agentos restart` |
| 정지 실패, Control은 멈춤 | `failed` 기록 | `agentos status` → `agentos up` (저장한 작업은 시작 때 이어짐) |
| 시작 실패 | `failed` 기록 | `agentos logs supervisor --errors`, `agentos logs control` → `agentos up` |

웹·채팅에서 시작한 재시작은 Control이 띄운 분리된 `agentos restart` 프로세스가 진행하며 로그는 `private/restart.log`입니다.
10분 안에 끝나지 않은 재시작이 있으면 웹·채팅의 새 요청은 거절됩니다.
