# 모든 설정·기능을 웹·TUI·채팅 어디서나 (설계)

## #11 구현 상태 (채팅)

`agentos_settings list/get`은 현재 값, 입력 형식, 채팅 등급을 보여 줍니다. `set`의 승인 카드는 바뀌기 전후의 값과 요청자를 표시합니다. `history`의 적용 기록 ID로 `revert`를 요청할 수 있습니다. 현재 값이 기록과 달라졌으면 거부하고, 되돌리기도 원래 설정과 같은 승인 정책을 적용합니다. 소유자 전용 카드는 메신저 관리자나 전체 권한의 일괄 승인으로 통과할 수 없습니다. 요청과 승인 처리는 진행 중인 대화에 속하므로 중단·재시작 후에는 새로 요청해야 합니다.

웹/직접 클라이언트에 남는 항목:

- 계정 보안, 자격 증명, 토큰 발급·열람, 멤버 및 메신저 관리자 명단: 채팅에서 인증·소유권 경계를 변경할 수 없습니다.
- 브라우저/앱별 라이트·다크 모드: 서버에서 브라우저 로컬 값을 읽을 수 없습니다. 기존 `theme` 도구는 열린 콘솔에서 표시 모드만 바꿉니다. 공유 배경화면은 `ui.wallpaper`입니다.
- 자격 증명이 섞인 연결과 설치/등록·삭제 흐름(프로바이더, 원격 VM 계정, MCP 서버, 라이브러리·플러그인, 외부 에이전트): 전용 화면과 기존 승인 흐름을 사용합니다. 기존 자동화의 이름·활성화·cron 일정·중복 실행 정책은 채팅에서 편집할 수 있지만, 트리거 유형 및 실행 내용 교체는 전용 편집 흐름에 남습니다.
- 자동 정리, 모델 계정 우선 소진·선사용, 디스크 탐색기 구현 교체: 기존 소유자 직접 편집 제약을 유지합니다.

아래는 기존 설정 인벤토리와 후속 확장 계획입니다.

> 상태: **설계 문서** (2026-12-14). 현재 구조는 작업 사본(agentos-next) grep 결과의 `파일:행`을 근거로 했습니다.
> 관련: [plugins.md](plugins.md) §5.4(플러그인 설정 행), [guest-safety.md](guest-safety.md)(누가 바꿀 수 있나).

소유자 요청 4: "이 agent os 내에서 제공하는 설정이나 기능들은 하나도 빠짐없이 웹뿐만 아니라 TUI나 채팅을 통해 설정을 변경하고 agent 자체가 편집할 수 있어야 해. 설정 변경이 보안 문제라면 사용자(관리자)에게 별도 승인을 받아야만 처리."

## 1. 지금 구조 — 이미 "한 정의, 세 화면"인 부분과 아닌 부분

**이미 되어 있는 것: `agentos_settings` 카탈로그.** 설정 행 하나(`Setting`, `apps/control/src/agentos-settings.ts:86-105`)가 세 곳에 같은 정의로 나온다.

| 화면 | 경로 | 근거 |
|---|---|---|
| 웹 | 설정 → AgentOS › "고급 설정"(분류 탭, [settings-app.md](settings-app.md); 불리언=스위치, 고정 목록=선택, 범위=숫자, 그 밖 JSON) | `apps/web/src/control-panel-items.tsx:47`, `apps/web/src/agentos-settings-page.tsx:6-30`(`kindOf`), 라우트 `apps/control/src/agentos-settings-routes.ts:48-49` |
| TUI / CLI | `agentos tui settings`, `agentos settings list/get/set KEY VALUE [--confirm]` | `scripts/agentos-cli/tui-screens.ts:144-170`(편집·확인 모달 157-167행), `scripts/agentos-cli/args.ts:102-111`, 서버 `apps/control/src/cli-routes.ts:142-147` → `AgentOSSettings.ownerSet`(`agentos-settings.ts:387`) |
| 채팅(에이전트) | `agentos_settings` 도구 list/get/set/history | `apps/control/src/agentos-settings-tool.ts:29-47` → `AgentOSSettings.set`(`agentos-settings.ts:417`) |

권한·안전장치도 이미 있다: `who:'manager'|'owner'`(`:90`, 관리자 판정 `:166-179`), 잠금 위험 값은 `risk` → `confirm:true` 필요(`:97`, `:422-423`; 도구 설명은 "ask_user로 소유자 동의 후"), 요청 중인 런을 끊을 변경은 런이 끝난 뒤 예약 적용(`defer/settle` `:98-104`), 모든 변경 감사(`:79-84`), 비밀은 설정됨/없음만(`:306-315`).

**안 된 것:** 카탈로그 **밖**의 설정들. 각 앱·설정 페이지가 자기 라우트로 직접 저장하고(아래 §2.2), TUI·채팅 경로가 없다.

## 2. 인벤토리

표기: ✓ = 바꿀 수 있음, R = 읽기만, ✗ = 없음, △ = 일부. "채팅"은 에이전트 도구(주로 `agentos_settings`) 또는 채팅 명령(Discord `/effort` 등). TUI의 "채팅" 화면(소유자 대화)은 채팅 ✓ 항목을 모두 쓸 수 있으므로 TUI 칸은 **전용 화면/명령**만 셌다.
보안 등급(§3): N 일반 · C 확인 필요(`confirm`) · A 소유자 승인(카드) · S 비밀(편집 불가, 상태만) · O 소유자 전용(관리자 불가).

### 2.1 카탈로그 안 (웹 ✓ · TUI ✓ · 채팅 ✓)

| 키 | 정의 위치 | who | 현재 등급 | 제안 등급 |
|---|---|---|---|---|
| `agent.enabled` | `agentos-settings.ts:192-197` | manager | C(끄기) | C |
| `agent.defaultModel` | `:198-201` | manager | N | N |
| `agent.effort`, `agent.fast` | `:202-206` | manager | N | N |
| `agent.restrictToWorkspace` | `:207-211` | manager | C(켜기) | C, **끄기는 A** (작업 폴더 밖 접근 확대 = 보안 완화) |
| `agent.compactAt`, `agent.fallbacks` | `:212-234` | manager | N | N |
| `agent.toolOutputLimitKb` | `native-tool-output.ts:179` | manager | N | N |
| `agent.worktreePool` | `native-worktree-tool.ts`(`worktreePoolSettingRows`), 설정 › 정리 › 작업 폴더 | owner | N | N |
| `agent.execSandbox`, `…Image`, `…Network` | `native-exec-sandbox.ts:178-191` | manager | C(일부 값 `:183`) | `none`(격리 해제)·네트워크 허용은 **A** |
| `terminal.agents/viewer/autoOpen` | `agent-terminals-tool.ts:35-49` | manager | N | N |
| `discord.catchUp`, `slack.catchUp`, `telegram.keepHistory` | `chat-retry.ts:54-58` | manager | N | N |
| `discord.forumTags` | `discord-forum.ts:228` | manager | N | N |
| `discord.childThreadArchiveMinutes` | `discord-child-threads.ts` | manager | N | N |
| `update.channel`, `update.auto`(새 설치 off), `update.keepReleases`, `update.watchMinutes`, `update.periodicCheck` | `package-update.ts:31-44` | manager | C(beta) | C |
| `turns.turns`, `turns.unlimited` | `agentos-settings.ts:242-243` | manager | N | N(무제한은 C: 비용) |
| `discord.enabled` / `allowedUserIds` / `managerUserIds` / `allowedChannels` / `pairing` / `botProfile` | `:260-270` | manager (manager 목록은 owner) | C(끄기·본인 제외) | allowedUserIds **추가**는 A(새 사람에게 에이전트 접근), 제거 C, managerUserIds O+A |
| `telegram.*`, `slack.*` 같은 4종 | `:133-158`(`chatChannelSettings`), `:271-278` | 같음 | 같음 | 같음 |
| `models.balancer`, `models.accountWeights`, `models.accountOptions` | `native-account-balancer.ts:448-473` | manager | N | N |
| `models.accountFirst`, `models.windowOpen`, `models.windowOpenHours` | `quota-control.ts` | owner (설정 화면·CLI만, 에이전트 불가) | N | `windowOpen` 켜기 |
| `web.search.provider` | `web-search-routes.ts:55-61` | manager | N | N |
| `voice.stt`, `voice.tts`, `voice.name` | `native-voice.ts:143-147` | manager | N | N |
| `metrics.otlp.endpoint` | `metrics-export.ts:246-251` | owner | C | O+A (외부로 지표 송신) |
| `metrics.history.enabled`, `.intervalSec`, `.retention`, `.maxMB` | `metrics-history.ts` (`metricsHistorySettingRows`) | manager | N | O+A (이 Mac의 SQLite에만 기록, 보관 기간을 줄이면 오래된 기록 삭제) |
| `workshop.enabled/minToolCalls/dailyLimit/staleDays` | `skill-workshop.ts:424-437` | manager | N | N |
| `dream.enabled`, `dream.hour` | `agent-vault-dream.ts:243-250` | manager | N | N (Vault 플러그인으로 이동, 키 유지) |
| `activity.agentAccess`, `activity.vaultJournal` | `activity.ts:62-77` | owner | N | O |
| `remote.publicOrigin` | `remote-access-setting.ts:22-30` | owner | C | O+A |
| `remoteVm.<계정>.agentManage` | `remote-vm-settings.ts:40-60` | manager | C(켜기·한도 완화) | 켜기·완화 **A**(비용), 끄기 N |
| `automation.<id>.enabled` | `agentos-settings.ts:288-293` | manager(명령·웹훅 켜기는 owner `:291`) | permit | 명령·웹훅 켜기 O+A |
| `upgrade.autoRelease` | `:294-295` | manager | N | dev 플러그인으로(§plugins 7) |
| `browser.engine/headless/port` | `:296-301` | manager | N | N |
| 비밀: `discord.token`, `telegram.token`, `slack.botToken/appToken`, `models.credentials`, `owner.password` | `:309-314` | — | S | S |
| 비밀: `web.search.braveKey/tavilyKey/searxngUrl/perplexityKey` | `web-search-routes.ts:62-67` | — | S | S |

### 2.2 카탈로그 밖 (빈칸)

| 설정·기능 | 웹 | TUI | 채팅 | 근거(웹 라우트 / 화면) | 제안 등급 |
|---|---|---|---|---|---|
| AI 프로바이더 연결 추가·로그인·삭제 | ✓ | △ `agentos model add`(API 키 파일만) | ✗ | 설정 `control-panel-items.tsx:45`, `scripts/agentos-cli/model-connect.ts:6-15` | 추가=A(자격 증명), 삭제=C, 키 값=S |
| 서브 실행 한도(동시 run·sandbox·CPU·메모리) | ✓ | ✗ | ✗ | `PUT /api/settings/limits` `settings.ts:30`, `control-panel-items.tsx:46` | 늘리기 C(비용·자원), 줄이기 N |
| 실행 환경(플랫폼·데이터 루트·origin) | R | R(`agentos status/edition`) | ✗ | `control-panel-items.tsx:48` | 읽기 전용 → 카탈로그에 R 행 |
| MCP 서버 추가·수정·켜기·도구별 정책 | ✓ | ✗ | ✗(호출 승인만) | `mcp-servers.ts:167-170`, `control-panel-items.tsx:49` | 추가·명령 변경=A(코드 실행), 끄기 N, 정책 완화 A |
| 기본 도구 켜고 끄기 | ✓ | ✗ | ✗ | `PUT /api/tools/disabled` `agent-tools.ts:98` | 끄기 N, 켜기 C |
| 스킬 작성·업로드·폴더 가져오기·켜기 | ✓ | ✗ | R(`skill_read`) | `skill-import.ts:158-160` | 추가=C(프롬프트 주입 경로), 켜기 C |
| 스킬 워크숍 초안 승인 | ✓ | ✗ | ✗ | `skill-workshop.ts:447-453` | A |
| 웹 검색 API 키 | ✓ | ✗ | ✗(상태만) | `PUT /api/native-agent/web-search` `web-search-routes.ts:29` | S |
| 관측성 스크래핑 토큰 발급·폐기 | ✓ | ✗ | ✗ | `metrics-export.ts:300-302` | 발급 O+A(토큰 값은 웹에만 1회 표시) |
| API 토큰 발급·폐기·노출 범위·라우터 | ✓ | ✗ | ✗ | `api-tokens.ts:317-336` | O+A, 폐기는 C |
| 로그인 보안(OTP·패스키·세션) | ✓ | △ `agentos auth status/reset/token` (`args.ts:17`) | ✗ (의도: `login-security.ts:17`) | `/api/owner/*` | **O, 채팅 영구 금지**(계정 탈취 경로) |
| 소유자 비밀번호·다른 세션 종료 | ✓ | △ `agentos auth reset` | ✗ | `main.ts:356`, `control-panel-items.tsx:59` | O, 채팅 금지 |
| 원격 VM 클라우드 계정(연결·자격 증명) | ✓ | ✗ | △ VM 조작 `remote_vm`, `agentManage` 행 | `remote-vm-routes.ts:53-55` | 계정 추가=A+S |
| Obsidian vault 등록·재색인 | ✓ | ✗ | ✗ | `knowledge-routes.ts:59-60`, `control-panel-items.tsx:57` | 등록 C, 재색인 N |
| 외부 지식 MCP 클라이언트 권한 승인 | ✓ | ✗ | ✗ | `knowledge-routes.ts:76`, `control-panel-items.tsx:58` | A |
| 원격 접속(Tailscale·Cloudflare·명령·세션) | ✓ | ✗ | △ `remote.publicOrigin` | `remote-access.ts:473-480` | 노출 확대 A, 세션 폐기 N |
| macOS 호스트 도구·리소스·사전 승인 정책 | ✓ | ✗ | ✗ | `shell.ts:97`, `host.ts:88-90`, `control-panel-items.tsx:61` | 사전 승인 확대 A |
| 외형(배경화면) | ✓ | ✗ | ✗ | `control-panel-items.tsx:62` | N |
| Docker 엔드포인트 추가·선택·삭제·정리(prune) | ✓ | ✗ | ✗ | `docker-host-routes.ts:22-35` | 추가(SSH) A, prune C (Docker 플러그인으로) |
| 활동 수집 항목·제외 목록·보관 기간 | ✓ | ✗ | △ 2개 키 | `PUT /api/activity/settings` `activity-routes.ts:38` | 수집 켜기 O+C(개인정보), 나머지 N |
| 자동화 만들기·고치기·삭제 | ✓ | ✗ | ✓ `automation_save/list`(명령·웹훅은 꺼진 채 저장 `automation-tools.ts:10,42`) | `automation-routes.ts:22-25` | agent형 N, 명령·웹훅 켜기 O+A |
| 에이전트 루틴 | ✓ | ✗ | ✗ | `agent-routines.ts:208-213` | C |
| Discord·Telegram·Slack 봇 토큰 | ✓ | ✗ | ✗(상태만) | `discord-channel.ts:2328-2333`, `telegram-channel.ts:605-606`, `slack-routes.ts:42-43` | S |
| CLI 에이전트(Antigravity·Muse Code) 설정 | ✓ | ✗ | ✗ | `cli-agents.ts:500-511` | C |
| 실시간 음성 모드 | ✓ | ✗ | ✗ | `native-voice-live-routes.ts:32` | N |
| 대화별 모델·음성 | ✓ | ✓(TUI 채팅 `/model`, `chat-session.ts:89`) | ✓(`/model` 명령) | `native-agent-routes.ts:28`, `native-voice-routes.ts:29` | N(대화 단위) |
| 운영 일시정지(maintenance) | ✓ | △ `agentos down` | ✗ | `operator.ts:56` | C |
| 라이브러리 마켓플레이스 소스 | ✓ | ✗ | ✗ | `library-marketplace-routes.ts` | 추가 C |
| SSH 호스트·원격 에이전트 등록 | ✓ | ✗ | △ `remote_agent`(설치 등은 제안→승인 `remote-agents-tool.ts:13-15`) | `ssh-hosts.ts`, `remote-agents.ts:585` | A |
| 플러그인 켜기/끄기·설치 (신규) | (신규) | (신규) | (신규) | [plugins.md](plugins.md) §5.4 | 켜기 C, 끄기 C, 설치 A(owner) |
| `dev.enabled` (신규) | (신규) | (신규) | (신규) | [plugins.md](plugins.md) §7.1 | O |

## 3. 보안 등급

| 등급 | 뜻 | 웹 | TUI/CLI | 채팅(에이전트) |
|---|---|---|---|---|
| **N 일반** | 되돌리기 쉽고 접근·비용·노출을 넓히지 않음 | 바로 저장 | 바로 저장 | owner·manager 요청이면 바로 |
| **C 확인 필요** | 누군가를 잠그거나 작업을 멈추거나 비용이 조금 드는 변경 (지금의 `risk`) | 확인 대화상자(`agentos-settings-page.tsx`의 409 처리) | 확인 모달(`tui-screens.ts:164-166`) / `--confirm` | **요청자**에게 `ask_user`로 위험을 알리고 동의 → `confirm:true` (지금 그대로) |
| **A 소유자 승인 카드** | 보안 경계를 넓힘: 새 사람 허용, 코드 실행 추가(MCP·명령 자동화·플러그인), 외부 노출, 자격 증명 추가, 격리 해제, 비용 발생 | 소유자 세션이면 확인 대화상자로 충분(본인이 소유자) | 로컬 CLI는 소유자 본인(`cli-routes.ts:24-37`: private의 0600 토큰 + 루프백만) → `--confirm` | 에이전트는 **직접 못 바꾼다**. `agentos_settings set`이 "승인 요청"을 만들고 소유자에게 승인 카드(웹 알림 센터 + Discord DM)를 보낸다. 승인되면 Control이 적용하고 요청한 대화에 결과를 알린다. 관리자 요청이어도 마찬가지 |
| **O 소유자 전용** | 관리자(Discord 등)도 요청 불가 | 소유자만 | 소유자만 | 웹 콘솔 소유자의 런에서만(지금 `who:'owner'`) |
| **S 비밀** | 토큰·키·비밀번호 | 입력란(값은 다시 안 보임) | `agentos settings secret set KEY --file F`(인수 금지, 0600 파일·stdin) | **편집·표시 불가**, "설정됨/없음"만. 에이전트가 사용자에게 받은 비밀을 넣어야 하면 "웹/CLI에서 넣어 달라"고 안내 |

추가 규칙
- 등급은 **값에 따라** 달라질 수 있다(`risk(value,actor,current)`처럼 `level(value,actor,current)`): 예) `agent.restrictToWorkspace` true→false는 A, false→true는 C.
- 채팅 요청의 권한 판정은 [guest-safety.md](guest-safety.md) §3의 실행 권한(owner/manager/member/guest, 오염된 런은 최저)으로. member·guest는 등급과 무관하게 설정을 바꿀 수 없다(읽기는 정책에 따름).
- 승인 카드 재사용: 업그레이드 승인(`discord-approvals.ts`), 원격 에이전트 제안(`discord-remote-approvals.ts`), MCP 호출 승인(`mcp-approvals.ts`, `discord-mcp-approvals.ts`, `telegram-mcp-approvals.ts`), VM 호스트 키(`discord-vm-hostkeys.ts`)가 이미 같은 형태(카드 → 버튼 → 서버 검증 → 감사)를 쓴다. 공통 `SettingApprovals`(요청 id, key, old/new 표시, 매니페스트 해시처럼 **값 해시** 앞 12자, 만료 24시간)를 만들고 웹 알림 센터 카드와 Discord 카드를 둘 다 붙인다.

## 4. 단일 설정 레지스트리 설계

### 4.1 정의 하나 (`SettingDefinition`)

지금의 `Setting`(`agentos-settings.ts:86-105`)을 확장한다. 바뀌는 점: 화면용 타입 정보(지금 웹은 설명 문자열에서 추측 `agentos-settings-page.tsx:20-30`), 등급, 비밀, 읽기 전용.

```ts
interface SettingDefinition {
  key:string; group:string; title:string; description:string;
  type:{kind:'boolean'}|{kind:'enum';options:readonly string[]}|{kind:'integer'|'number';min:number;max:number;nullable?:boolean}
      |{kind:'string';pattern?:string;maxLength:number}|{kind:'json';schema:ZodType}|{kind:'secret'}|{kind:'readonly'};
  values:string;                         // 사람 말로 된 허용 값(지금처럼; 도구 설명에 씀)
  who:'manager'|'owner';
  level(value:unknown,actor:SettingsActor,current:unknown):'normal'|'confirm'|'approval'|null;   // 지금 risk의 일반화
  reason?(value:unknown,current:unknown):string;     // 확인·승인 카드에 보일 위험 설명
  read():Promise<unknown>; parse(input:unknown):unknown; permit?(…); check?(…); write(value:unknown):Promise<void>;
  defer?(…):boolean; settle?():Promise<void>;
  surfaces?:{web?:false;tui?:false;chat?:false};      // 기본 전부 true. 예외는 이유를 주석으로(로그인 보안의 chat:false)
  source:'core'|`plugin:${string}`;
}
```

- **웹 폼**: `type`으로 위젯 결정(추측 제거). 그룹·순서는 `group`. 기존 전용 페이지(모델 연결·MCP 등 복잡한 편집)는 그대로 두되, 그 페이지가 저장할 때도 **같은 정의의 `write`를 거치게** 해 감사·등급이 같아진다.
- **TUI 화면**: 같은 `type`으로 입력 방식(토글·목록 선택·숫자·JSON 편집기·비밀은 파일 경로 입력). `agentos settings` CLI도 같은 정의.
- **도구 행**: `agentos_settings list`는 `values`·등급 표시, `set`은 등급에 따라 바로/`confirm`/승인 요청.
- **복합 리소스**(목록형: MCP 서버, 자동화, 모델 연결, API 토큰, 스킬, 플러그인)는 키 하나가 아니라 **컬렉션 정의**로: `collection:'mcp.servers'`, 동작 `list|get|add|update|remove|enable|disable`, 항목별 스키마와 등급. 채팅 도구는 `agentos_settings`에 `action:'collection'`을 더하는 대신 별도 `agentos_resources` 도구 하나로(파라미터 평평하게: 제공자들이 최상위 속성만 유지 `agentos-settings-tool.ts:14`).

### 4.2 등록 경로

- 코어 모듈: 지금처럼 `*SettingRows()`를 내보내고 레지스트리가 모은다(`agentos-settings.ts:236-288` 패턴 유지).
- 플러그인: 매니페스트 `settings[]`·`secrets[]`에서 자동 생성([plugins.md](plugins.md) §5.4).
- 테스트 `tests/integration/settings-coverage.test.ts`(신규): **Control에 등록된 모든 PUT/PATCH/POST 소유자 라우트 중 "설정 변경" 표시가 붙은 것**이 레지스트리의 키나 컬렉션 하나에 매핑되는지 검사(라우트 정책 인벤토리처럼). 매핑 없는 새 설정 라우트를 추가하면 테스트 실패 → "하나도 빠짐없이"를 구조로 보장.

### 4.3 승인 흐름 (A 등급, 채팅)

1. 에이전트가 `agentos_settings set {key,value,reason}` 호출 → 레지스트리가 런 권한 확인(guest-safety §3) → 등급 `approval`.
2. `SettingApprovals.request()`: `{id,key,old,new,valueHash,requester,sessionId,expiresAt}` 저장(PrivateStore `setting-approvals.json`), 감사 `status:'pending'`.
3. 카드: 웹 알림 센터 + 소유자 Discord DM(요청이 Discord에서 왔으면 그 대화에도 "소유자 승인 대기" 표시). 카드는 old → new, 위험 설명, 요청자, 해시 12자.
4. 소유자 승인 → 서버가 **그때의 현재 값**이 요청 당시 old와 같은지 확인(다르면 무효, 재요청) → `write` → 감사 `applied` → 요청 대화에 결과.
5. 거절·만료 → 감사, 대화에 알림. 에이전트는 다른 방법으로 우회 시도 금지(도구 설명에 이미 있는 규칙).

## 5. 빠진 항목 채우기 — 작업 목록

각 항목은 새 파일 하나(`apps/control/src/settings-rows/<영역>.ts`)에 행·컬렉션을 정의하고, 통합 단계(I1)에서 카탈로그에 펼친다. 웹 전용 페이지는 저장 경로를 정의의 `write`로 바꾼다(같은 서비스 메서드를 부르므로 동작 동일).

| # | 영역 | 키/컬렉션 | 등급 | 비고 |
|---|---|---|---|---|
| S1 | 레지스트리 확장 | `SettingDefinition`(type·level·surfaces), `SettingApprovals` | — | `agentos-settings.ts`(I1), 새 `setting-approvals.ts` |
| S2 | 웹 폼 타입 기반 | `agentos-settings-page.tsx`가 `type` 사용 | — | 문자열 추측 제거 |
| S3 | TUI 비밀·컬렉션 화면 | `tui-screens.ts`, `scripts/agentos-cli/settings-collections.ts` | — | |
| S4 | 실행 한도 | `limits.maxRuns`, `limits.maxSandboxes`, CPU·메모리·위임 | 늘리기 C | `settings.ts:30`과 같은 서비스 |
| S5 | 도구 켜고 끄기 | `tools.disabled` | 켜기 C | `agent-tools.ts:98` |
| S6 | MCP 서버 | 컬렉션 `mcp.servers` | add A, policy 완화 A | `mcp-servers.ts:167-170` |
| S7 | 스킬 | 컬렉션 `skills`, 워크숍 승인 | add C, approve A | |
| S8 | 자동화 | 컬렉션 `automations`(도구는 이미 있음 → TUI만) | 명령·웹훅 켜기 O+A | |
| S9 | 모델 연결 | 컬렉션 `models.connections`(로그인 흐름은 웹/CLI만; 채팅은 목록·삭제·라벨) | add A(+S) | |
| S10 | 활동 | `activity.*` 나머지 | 수집 켜기 O+C | `activity-routes.ts:38` |
| S11 | 원격 접속 | `remote.*` 나머지(Tailscale serve 등) | 노출 A | |
| S12 | 호스트 사전 승인 | `host.approvalPolicy` | 확대 A | `shell.ts:97` |
| S13 | Docker(플러그인) | `plugin docker` 설정·컬렉션 `docker.endpoints` | add A | |
| S14 | 관측성·API 토큰 | 컬렉션 `apiTokens`, `metrics.token` | O+A, 값은 웹만 | 토큰 값을 채팅에 내지 않음 |
| S15 | 채널 비밀 | 비밀 설정 경로(CLI 파일 입력) | S | |
| S16 | 외형·실시간 음성·루틴·CLI 에이전트·마켓플레이스 소스·Vault 등록·지식 MCP 승인 | 각 행/컬렉션 | 위 표 | |
| S17 | 읽기 전용 상태 | `env.*`(플랫폼·홈·origin·에디션·installMethod) | R | |
| S18 | 커버리지 테스트 | `tests/integration/settings-coverage.test.ts` | — | §4.2 |

채팅 금지(의도적, `surfaces.chat:false`): 로그인 보안(OTP·패스키·세션), 소유자 비밀번호, 모든 비밀 값. 이유: 채팅 경로가 탈취되면(guest-safety의 인젝션) 계정 자체를 넘겨주게 되므로. 이 항목들은 채팅에서 "웹/CLI에서 하라"는 안내만.
