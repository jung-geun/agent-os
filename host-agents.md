---
title: 호스트 에이전트
nav_order: 17
---

# 호스트 에이전트 설치·관리·연결
{: .no_toc }

1. TOC
{:toc}

AgentOS만 설치된 호스트에서도 소유자가 **AgentOS에서 직접 OpenClaw 또는 Hermes Agent를 설치**하고, 업데이트·시작·중지·제거까지 관리한다(`/openclaw` → 호스트 에이전트 관리). 이미 실행 중인 OpenClaw Gateway의 `ws(s)` 소켓 주소 또는 Hermes API Server의 `http(s)` 주소와 전용 토큰을 명시 등록해 기존 에이전트를 연결할 수도 있다. 등록만으로 연결이나 추론을 시작하지 않는다.

로컬 호스트 연결이 이미 등록되어 있으면 기존 OpenClaw 탐색·추가 로컬 등록·호스트 신규 설치/이전은 비활성화한다.

- 서버도 같은 조건을 직렬화해 검사하므로 중복 설치를 UI로만 막지 않는다.
- 목록 조회 실패도 새 설치 허용으로 해석하지 않는다.
- 기존 관리 런타임의 업데이트·중지·제거는 별도다.
- 과거 standalone 제어 기록은 이름을 정확히 입력해 `DELETE /api/standalone-control/:id`로 제거할 수 있다. 먼저 토큰·사용한 게스트 할당 효과를 회수하며, 외부 daemon의 재시작·설정 변경·제거와는 다르다.

## AgentOS가 설치·관리하는 런타임

API: `/api/host-runtimes`. 소유자 + CSRF + 대상 이름 확인이 필요하다. 위임된 에이전트 principal은 중앙 route 정책(`agent-route-policy.ts`)과 서비스 모두에서 거부된다.

### OpenClaw

공식 `https://openclaw.ai/install.sh`를 비관리자 macOS 격리 홈과 전용 npm prefix에서 `--no-onboard --no-prompt`로 실행한다. 공식 스크립트의 기본 방식도 npm/Node다.

- 승인된 npm 아카이브의 SHA-512를 검증하고 다운로드한 스크립트의 SHA-256을 기록한다(스크립트 해시는 게시자 서명이 아니다).
- 기존 사용자 홈의 데이터와 서비스 변경, sudo·launchd 호출은 sandbox가 차단한다.

**기존 npm 설치 이전**: 원본 서비스와 자동 재시작을 관리자가 먼저 중지한 뒤 미리보기의 fingerprint를 확인한다.

- 기본 홈의 검증 가능한 단일 설치만 대상으로 한다.
- 원본 상태를 백업하고 동일 버전의 관리 복사본을 중지 상태로 준비한다.
- 복사본 Gateway는 별도 루프백 포트와 토큰을 쓰며 TLS는 꺼진다. 원본과 백업은 보존한다.
- macOS 관리자 승인은 개발 도구 설치와 Xcode 라이선스의 고정 동작에 한해 호스트의 OS 대화상자를 사용하며 비밀번호를 AgentOS에 전달하지 않는다.

### Hermes Agent

GitHub 안정 릴리스의 커밋 SHA를 확인하고 그 커밋의 공식 `install.sh`(sha256 기록)를 `--commit <sha> --non-interactive --skip-browser --skip-computer-use`로 실행한다.

- `HOME`/`HERMES_HOME`을 AgentOS 전용 디렉터리로 바꿔 사용자 홈·셸 rc·기존 `~/.hermes`를 건드리지 않는다.
- 업데이트는 공식 `hermes update`(업데이트 전 백업 포함)를 사용한다.

### 실행·복구 동작

- 설치되면 루프백(`127.0.0.1`)의 할당 포트에서 `127.0.0.1`만 바인딩하는 Gateway/API 서버를 새 프로세스 그룹으로 시작하고, 32바이트 무작위 토큰(0600 파일, 프로세스 환경으로만 전달)과 함께 **로컬 등급 연결로 자동 등록**한다.
- AgentOS를 재시작해도 정확한 pid+시작 시각+uid가 일치하는 프로세스만 다시 채택하며 불일치 PID를 주장하지 않는다.
- 의도가 running인 에이전트가 비정상 종료하면 10분에 최대 3회 자동 재시작 후 실패로 표시한다.
- **업데이트**: 새 릴리스를 기존 릴리스 옆에 준비·검증하고(OpenClaw), 실행 중이면 정상 종료한 뒤 에이전트 상태(`.openclaw`)를 체크포인트하고 교체·재시작한다. 교체나 시작이 실패하면 이전 릴리스와 상태로 복구한다. 중단된 설치/업데이트는 `uncertain`으로 남고 성공으로 추정하지 않는다.
- **중지/제거**: 정상 종료(SIGTERM, 최대 2분)를 기다리며 시간 안에 종료되지 않으면 성공을 주장하지 않는다. 강제 중지는 별도 확인이 필요하다. 제거는 코드·연결 등록·도구 권한·토큰을 지우되 에이전트 자신의 설정·세션·기억 데이터는 기본 보존하고, `delete-data`를 별도로 확인해야 삭제한다.
- 설치 전 디스크 여유(OpenClaw 3GiB/Hermes 6GiB)와 호스트 메모리 압박(critical 거부)을 확인한다.
- AgentOS 백업은 등록·권한 메타데이터(`private/host-runtime.json`, 토큰)를 포함하지만 설치된 런타임 코드와 그 에이전트 자신의 데이터(`host-agents/`)는 포함하지 않는다. 복원 뒤에는 상태가 검증되지 않으면 `uncertain`으로 표시되며 자동 재설치하지 않는다.

## 에이전트 등급 — 로컬 vs 외부

| 등급 | 기준 | AgentOS가 하는 일 | 에이전트가 AgentOS에 할 수 있는 일 |
|---|---|---|---|
| **로컬** | 이 호스트의 루프백(`127.0.0.1`/`::1`/`localhost`) 주소 | 운영·관리(설치·업데이트·시작/중지·세션·이력·메시지) | 소유자가 승인한 AgentOS 도구(`shell:read`/`shell:command`/`resources:read`/`screen:use`/`vm:use`)를 직접 사용. 게스트별 별도 할당 필요 |
| **외부** | 그 밖의 모든 주소 | 운영·관리만(세션·이력·메시지) | **AgentOS UI/API로는 부여 불가** — 제어 권한 부여 API가 403으로 거부(호스트에서 CLI로 직접 발급한 standalone 연결과 `agentos-computer-mcp --ssh-host` 구성은 연결 행·등급과 무관한 별도 호스트 소유자 경로이며 이 등급 정책이 강제하지 않는다) |

- 로컬 연결의 승인은 `PUT/DELETE /api/external-agents/:id/control`로 하며 능력 목록을 정확히 교체한다(Hermes는 `screen:use`·`vm:use`).
- 연결을 외부 주소로 옮기거나 등록을 제거하면 해당 승인과 토큰이 즉시 철회된다.
- AgentOS 관리 연결은 공식 OpenClaw 플러그인 또는 Hermes MCP 설정도 연결·해제하며, 직접 설치한 로컬 에이전트는 호스트에서 설정을 명시 적용한다.
- 어느 등급에서도 AgentOS 계정·인증·승인·임의 **호스트** 명령 권한을 주지 않는다. 승인된 게스트 안의 관리자 작업은 별도 권한이다.

## 기존 에이전트 연결

- `이미 실행 중인 OpenClaw 연결`은 기본 홈의 `~/.openclaw/openclaw.json`과 루프백 게이트웨이를 점검한 후 소유자가 명시적으로 연결한다.
  - 탐색은 인증 없이 WebSocket challenge만 확인하며, 연결 시 확인된 토큰은 호스트 내부에서만 읽는다.
  - 소스 프로세스·설정은 변경하거나 재시작하지 않는다.
  - 기본 홈의 인라인 토큰과 비암호화 루프백에 한정하며 별도 프로필·SecretRef·TLS는 수동 등록한다. 연결이 페어링 또는 권한 정책으로 거부될 수 있다.
- 명시 연결 뒤 실제 상태·지원 기능·기존 세션·대화 이력을 조회한다. 선택 서버의 자동 점검은 10초 간격이며 창을 닫으면 멈춘다.
- 연결 확인, 모델 준비, 실제 추론 성공을 구분한다. 외부 응답·대화는 신뢰되지 않는 데이터이며 명령/승인으로 실행하지 않는다.
- 메시지는 선택한 호스트·세션에 명시적으로 전송하고 접수와 완료를 구분한다. 유지보수/접수 중지 중에는 메시지도 차단된다. 불확실한 전송을 자동 재전송하지 않는다.
- 같은 세션 키가 다른 서버에 있을 수 있으므로 대화 링크는 `connection` UUID와 `session`을 함께 보존한다. 예전 session-only 링크는 보존하되 임의 호스트 대화로 자동 연결하지 않는다.
- Hermes CLI/TUI/메신저 세션은 **현재 AgentOS 어댑터 정책상** 읽기 전용이고 API-origin 세션만 입력을 허용한다. Hermes 전체 프로토콜의 제한이라는 뜻은 아니다.
- 연결 해제/등록 제거는 원격 프로세스·작업·데이터의 중지/삭제가 아니다. 직접 등록한 에이전트의 설치·업데이트·채널·모델 인증은 해당 프로그램에서 관리한다. AgentOS가 설치한 에이전트는 위 관리 화면에서만 주소·토큰을 바꾸거나 등록을 제거할 수 있다.

토큰은 호스트 owner-private 저장소에만 보관하고 다시 표시하지 않는다. 주소 변경은 토큰 재입력과 새 기기 identity를 요구한다. TLS 검증·DNS 고정·redirect 거부·metadata/link-local 차단을 유지하며 평문 LAN/loopback에는 명시 승인이 필요하다.

## 에이전트 → AgentOS 도구 접근

서버 접속과 **반대 방향의 별도 승인**이다. 서버 등록은 도구 접근을, 도구 등록은 서버 접속을 자동 허용하지 않는다.

### OpenClaw 플러그인

OpenClaw는 `packages/openclaw-agentos-control`의 `agent-os-standalone-control` 플러그인과 `agentos-control` 스킬을 사용한다. `agent_os_shell`, `agent_os_resources`, 명시 승인한 `agent_os_screen`을 제공한다. 임의 JavaScript·host 명령·계정/승인 권한은 제공하지 않는다.

```sh
pnpm exec tsx scripts/connect-openclaw.ts --label "Host OpenClaw"
# 실제 컴퓨터 권한을 별도로 승인할 때:
pnpm exec tsx scripts/connect-openclaw.ts --connection-id UUID --computer
```

공식 OpenClaw CLI로 link/no-enable 설치·public endpoint/tokenFile 설정·명시 enable/reload를 수행한다. 토큰은 owner 0600 파일에서 내부적으로 읽으며 config 예시·prompt·출력에 싣지 않는다. API는 정확한 direct-loopback Host만 허용하고 Origin/forwarded 요청을 거부한다. owner cookie를 재사용하지 않는다.

- `agent_os_shell`의 창 조작은 실제 owner desktop의 actor·SSE connection·command ID에 결박한 ACK `applied`를 요구한다.
- `agent_os_screen`은 소유자 화면이 아니라 별도 컴퓨터를 조작한다. `dispatched`는 입력 전달 확인이지 작업 성공이 아니다.
- heartbeat는 15초 간격이며 UI 온라인은 45초 이내 인증 응답을 뜻한다. 모델·채널 준비나 추론 성공 증거가 아니다.
- 활동 알림은 시작/전달/적용/거절/취소/불확실을 구분하며 최대 3개다. reconnect 과거 알림·입력문·PNG·raw error를 재생하지 않는다.
- 결제·외부 전송·삭제·운영 배포 등의 `risk`를 선언한 외부 입력은 403으로 거부한다. 외부 클라이언트가 owner 승인을 발급하지 않는다.

### Hermes MCP

Hermes 등 stdio MCP 클라이언트는 실제 `scripts/agentos-computer-mcp.ts`를 사용한다.

```sh
node --experimental-transform-types scripts/agentos-computer-mcp.ts \
  --home "$AGENT_OS_HOME" --connection-id "$CONNECTION_ID" --print-config
```

공개 `mcp_servers.agentos` 설정을 해당 profile에 넣고 공식 `hermes mcp test agentos`로 discovery를 확인한다.

- MCP는 `agent_os_screen`, `agent_os_macos_vm`, `agent_os_subagents`를 제공한다.
- 각 도구는 각각 `screen:use`, `vm:use`, `agent:spawn`의 별도 명시 승인이 필요하다.
- 서브 에이전트의 컴퓨터 권한은 연결의 `vm:use`와 템플릿 권한을 모두 통과해야 한다.
- 원격 연결은 generator의 `--ssh-host SSH_ALIAS --node-path /absolute/host/node`를 사용한다. SSH stdio/BatchMode만 사용하고 토큰을 config/prompt에 넣거나 debugging port를 열지 않는다.
- 참고: [Hermes MCP 설정](https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference)

퇴역한 Main 전용 `agent_os_spawn/list/send/wait/status/cancel` 도구와 현재 standalone control의 `agent_os_subagents`는 서로 다른 API다. standalone tool은 OpenClaw 플러그인과 Hermes MCP에서 명시적으로 부여한 `agent:spawn` 권한 아래 제공한다.
