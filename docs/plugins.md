# AgentOS 플러그인 시스템 설계 (앱 = 내장 앱 + 플러그인 앱)

> 상태: **설계 문서** (2026-12-14). 이 문서의 API·경로·스키마는 아직 구현되지 않았습니다. 현재 구조 설명은 모두
> 작업 사본(agentos-next)의 `파일:행` 근거를 달았습니다. 함께 읽을 문서: [settings-everywhere.md](settings-everywhere.md),
> [guest-safety.md](guest-safety.md), 스킬 `apps/control/src/plugin-dev-skill/SKILL.md`, [live-upgrade.md](live-upgrade.md), [editions.md](editions.md).

## 0. 소유자 요청 (2026-12-14) 과 이 문서가 답하는 것

1. 앱을 플러그인으로: 기본 앱은 시스템 내장, 그 밖의 기능은 플러그인으로 추가되어 **앱으로 보이고 동작**. 첫 대상은 Agent Vault, Docker("docker desktop").
2. 플러그인을 만드는 스킬과, 그 스킬로 앱용 플러그인을 만드는 설계 → §9, 스킬 파일.
3. agent update(npm 업데이트)·agent upgrade(자기 개발 업그레이드)도 플러그인. 개발용 기능은 **개발 환경에서만** → §7.
4. 모든 설정·기능을 웹·TUI·채팅에서 → [settings-everywhere.md](settings-everywhere.md). 플러그인 설정이 자동으로 세 곳에 나오는 부분은 §5.4.
5. guest 제한·프롬프트 인젝션·유출 방지 → [guest-safety.md](guest-safety.md). 플러그인 도구가 그 정책을 자동으로 따르는 부분은 §5.3.

---

## 1. 목표 / 비목표

**목표**

- 하나의 **플러그인 매니페스트**(`plugin.json`, 형식 `agentos-plugin/1`)가 서버 라우트, 웹 앱 창, 에이전트 도구, 설정 행, 스킬을 선언하고, 코어가 그것을 읽어 **같은 방식으로** 붙인다. 지금처럼 기능 하나를 붙일 때 main.ts·agent-route-policy.ts·web-desktop-apps.ts·control-panel-items.tsx·agentos-settings.ts를 각각 손으로 고치는 일을 없앤다.
- 플러그인 오류가 Control을 죽이지 않는다(활성화 실패·라우트 예외·도구 예외·타이머 예외 격리).
- 플러그인은 **선언한 권한만** 쓴다. 기본은 deny. 비밀값은 자기 네임스페이스만.
- 기존 데이터·설정·URL·API 경로·저장된 창(공유 데스크톱 문서)이 **그대로** 동작한다(이동이 아니라 경계 재정의).
- 개발용 기능(자기 업그레이드)은 개발 환경에서만 켜지고, 일반 설치(npm/container/os)에는 들어가지 않거나 비활성.
- 소스 자체 업그레이드 제약(편집 가능 경로, 파일당 64KB diff, package.json·lockfile 불가)을 지키면서 단계적으로 옮길 수 있다.

**비목표 (1차 버전)**

- 서드파티 플러그인 마켓플레이스·원격 설치. 형식·검증·설치 경로는 설계하지만 **1차 구현은 first-party(저장소에 들어 있는) 플러그인만** 로드한다(§3.3 결정).
- 런타임에 원격 JS를 웹 콘솔 origin에서 동적 import (보안상 채택하지 않음, §4.2).
- 새 pnpm 워크스페이스 패키지 추가(=package.json·lockfile 변경, 업그레이드로 불가).
- Library 마켓플레이스의 "plugin"(Claude Code/Codex 확장 묶음: `packages/contracts/src/library-marketplace.ts:5-6,12`)과 통합. 이름이 같아 혼동되므로 이 문서의 것은 **앱 플러그인(AgentOS plugin)**, 그것은 **에이전트 확장 묶음**이라 부른다.

## 2. 용어

| 용어 | 뜻 |
|---|---|
| **코어** | Control(`apps/control/src`) 중 플러그인 없이도 반드시 있어야 하는 부분: 인증, 에이전트 실행(native-agent), 채널(Discord/Telegram/Slack), 설정 카탈로그, 정책 게이트, 샌드박스 런타임, 재시작 조율(drain/resume). |
| **내장 앱 (built-in app)** | 코어에 속한 앱 창. 끌 수 없다: 에이전트 채팅, 제어판, AI 프로바이더, 도구·스킬, 자동화, 리소스 모니터 등 (`apps/web/src/web-desktop-apps.ts:4-25`). |
| **플러그인** | 매니페스트 하나로 묶인 기능 단위. 앱 창 0개 이상 + 서버 진입점 + 도구 + 설정 + 스킬. |
| **플러그인 앱** | 플러그인이 선언한 앱 창. 런처·Dock·검색·공유 데스크톱에 내장 앱과 **똑같이** 보인다(그룹·아이콘·크기). |
| **first-party 플러그인** | 저장소 안(`apps/control/src/plugins/<id>/`, `apps/web/src/plugins/<id>/`)에 있고 릴리스와 함께 버전이 매겨지는 플러그인. 코어와 같은 프로세스에서 돈다. publisher `agentos`. |
| **third-party 플러그인** | `<home>/plugins/<id>/<version>/`에 설치되는 외부 플러그인. 별도 프로세스·sandbox iframe에서만 돈다(Phase 6). |
| **dev 플러그인** | `dev:true`인 first-party 플러그인. 개발 환경(§7.1)에서만 로드. |

## 3. 지금 구조 (조사 결과)

### 3.1 웹: 앱 등록이 다섯 곳에 흩어져 있다

| 무엇 | 어디 | 비고 |
|---|---|---|
| 앱 목록(제목·경로·아이콘·색·그룹·창 크기·런처 여부·요약) | `apps/web/src/web-desktop-apps.ts:4-25` | `webApplications` 배열 |
| 경로 → 앱 판별 | `apps/web/src/web-desktop-apps.ts:27-46` | `/vault`·`/knowledge`·`/memory` → agent-vault(38행), `/docker` → docker(40행) |
| 앱 id 타입(닫힌 union) | `apps/web/src/web-desktop-context.tsx:3` | `WebAppId` |
| 아이콘 SVG | `apps/web/src/desktop-icons.tsx` (예: agent-vault 12행) | |
| 라우트 → 컴포넌트 | `apps/web/src/app-routes.tsx:26-51` | `/docker` 37행, `/vault` 47행, 옛 경로 리다이렉트 48행 |
| 제어판 타일 | `apps/web/src/control-panel-items.tsx:44-63` | "단일 레지스트리"(43행 주석), 링크 전용 상세 `source-dev` 75-77행 |
| 공유 데스크톱 앱 enum·경로 허용 목록 | `packages/contracts/src/shared-desktop.ts:45-62`(enum), `:99`·`:125-142`(경로→앱), `:162-194`(`safeSharedPath`) | 저장된 창 문서 검증(238행)에 쓰임. 모르는 앱/경로는 거부 |
| 업그레이드 창 | `apps/web/src/notification-center.tsx:30` (lazy `agent-upgrade.tsx`), `agent-chat-panel.tsx:13` | 런처 앱이 아니라 알림 센터·채팅 패널에서 열림 |

### 3.2 서버: 서비스 생성·라우트 등록이 main.ts 한 함수에 있다

- `createControl()` 한 함수(`apps/control/src/main.ts:130-370`)가 모든 서비스를 만들고 `register*Routes`를 부른다. 예: Docker `:175-176`, Agent Vault `:198-203`, source-dev `:220-221`, 업그레이드 `:236-243`(237 `UpgradeService`, 241 `ReleaseWatcher`), npm 업데이트 `:245`, 업그레이드 승인 Discord 카드 `:247`, 네이티브 에이전트 `:248`(옵션 `upgrade:` 로 `agentos_upgrade` 연결), 설정 도구 `:289`, 설정 라우트 `:312`, Vault 정리(dream) `:300-301`.
- **라우트 정책 게이트**: 모든 HTTP 경로는 `apps/control/src/agent-route-policy.ts:3-503`의 명시 목록(`allow`/`deny`/`owner-approval`)에 있어야 하고, `onRoute` 훅이 목록에 없는 라우트를 **시작 시 예외**로 막는다(`apps/control/src/agent-principal.ts:98`, "Unclassified agent route"). 에이전트 자격 요청은 `:79-80`에서 정책을 적용한다. 현재 행 수: allow 77, deny 388, owner-approval 8 (grep 집계). 인벤토리 테스트 `tests/integration/agent-route-inventory.test.ts:25-36`.
- Agent Vault 라우트 `agent-route-policy.ts:8-34`(모두 deny), Docker `:60-70`·`:310-311`, source-dev `:117-123`, 업그레이드 `:359-365`, Vault 정리 `:475-477`.
- Fastify는 `ready` 이후 라우트를 추가·삭제할 수 없다(캡슐화·등록 모델: https://fastify.dev/docs/latest/Reference/Encapsulation/). → 플러그인 활성/비활성은 "라우트 등록/해제"가 아니라 **게이트**로 구현해야 한다(§5.1).

### 3.3 에이전트 도구: `runTools` 체인 패턴이 이미 있다

- 런마다 도구 목록은 `NativeAgentService.toolDefinitions`(`apps/control/src/native-agent.ts:558-568`)가 builtin(파일·exec·browser·`agentos_upgrade`(565행, `options.upgrade`가 있고 main일 때))·memory·extra(`runTools`)로 모은다. 소유자가 끈 도구는 `disabledTools()`로 빠진다(559행, `agent-tools.ts:26,43,56` 보호 목록).
- 기능별 설치 함수가 `agent.runTools`를 감싸 도구를 덧붙인다: `installRemoteVm`(`remote-vm-tool.ts:102-105`), `installActivity`(`activity-tool.ts:42`), `installAgentTerminals`(`agent-terminals-tool.ts:135`), `installRemoteAgents`(`remote-agents-tool.ts:117`), `installChatHistory`(`chat-history.ts:235`), `installSkillWorkshop`(`skill-workshop.ts:440`). `installAgentOSSettings`는 체인을 **교체**한다(`agentos-settings-tool.ts:62`) — 그래서 순서가 중요하고 주석으로만 지켜진다(`remote-vm-tool.ts:101`, `main.ts:290`).
- 요청자 권한 검사는 도구마다 따로 구현: `agentos-settings.ts:166-179`, `activity-tool.ts:33-35`, `remote-vm-tool.ts:38-45`, `remote-agents-tool.ts:54-59`, `chat-history.ts:128-135`. → 플러그인 도구는 매니페스트의 위험 등급으로 **코어가 일괄 강제**하게 바꾼다(§5.3, guest-safety.md).

### 3.4 설정 카탈로그

- `AgentOSSettings`(`apps/control/src/agentos-settings.ts:161-491`)의 `Setting` 행(`:86-105`: key, group, description, values, `who:'manager'|'owner'`, `read/parse/permit/risk/defer/check/write/settle`)이 웹(`agentos-settings-routes.ts:48-49`, 제어판 "AgentOS 설정" `control-panel-items.tsx:47`), TUI·CLI(`cli-routes.ts:142-147`, `scripts/agentos-cli/tui-screens.ts:144-170`), 채팅 도구(`agentos-settings-tool.ts:29-47`)에 **같은 정의로** 나온다.
- 기능 모듈이 `*SettingRows()`를 내보내고 카탈로그가 펼친다(`agentos-settings.ts:236-241`, `:279-288`). 예: `packageUpdateSettingRows`(`package-update.ts:26-45`), `dreamSettingRows`(`agent-vault-dream.ts:243-250`). → 플러그인 설정도 이 패턴의 일반화로 충분하다.

### 3.5 스킬

- 에이전트가 읽는 스킬은 스킬 워크숍 레지스트리의 **승인된** 것뿐(`skill-workshop.ts:364-366` `approved()`, `:368-388` `skill_read`). 소유자 추가 스킬은 `skill-import.ts:16-21`.
- 저장소 내장 스킬 선례: `apps/control/src/source-dev-skill/SKILL.md` + `agentos-source.mjs`, Library 시드(`apps/control/src/library.ts:95,115`)로 등록되는 옛 샌드박스 흐름용.

### 3.6 설치 방식과 배포 범위

- `installMethod`: `source`/`npm`/`container` 판별 `apps/control/src/edition.ts:66-75`(env → container env → 설치 루트 `manifest.json` 형식 `agentos-package/1` → 기본 source). OS 에디션은 `selfUpgrade:'image'`(`edition.ts:107-113`). npm·container에서 소스 업그레이드 거부 `edition.ts:120-123`.
- 소스 설치는 **개발용**이라고 문서화됨: `docs/install.md:4`, `:141-144`.
- npm 패키지에 들어가는 파일: `apps/control/src`, `apps/host-bridge/src`, `packages/*`, `scripts`(dev 전용 제외), `infra`(dev 전용 제외), 루트 일부, 미리 빌드한 `apps/web/dist` (`scripts/build-npm-package.ts:39,45,47,74-82`). 숨김 파일·`node_modules` 제외(`:66`).
  → **새 최상위 폴더(예: `plugins/`)나 `apps/plugins/`는 npm 패키지에 들어가지 않는다.** first-party 플러그인 코드는 `apps/control/src/plugins/` 와 `apps/web/src/plugins/` 아래에 둬야 한다.
- `PrivateStore`는 평평한 이름 공간(`apps/control/src/config.ts:24-31`, 이름 규칙 `^[a-z0-9][a-z0-9_.-]{0,100}$` 27행).

### 3.7 업그레이드 제약 (설계 전체에 반영)

- 편집 가능: `apps/ packages/ scripts/ tests/ infra/` + `README.md CHANGELOG.md DEPLOYMENT.md` (`packages/contracts/src/source-dev.ts:13-15`, 검사 `:42`). `package.json tsconfig.json pnpm-lock.yaml pnpm-workspace.yaml vitest.config.ts`는 비교 대상이며 변경 거부(`upgrade-core.ts:16`). 기존 마이그레이션 수정 불가(`source-dev.ts:48`).
- 파일당 diff 64KB 초과 거부(`apps/control/src/upgrade-core.ts:145`), 한 번에 200파일·8MB·파일당 2MB(`packages/contracts/src/upgrade.ts:11`).
- 새 HTTP 경로는 `agent-route-policy.ts`에 등록(없으면 시작 실패), 웹이 GET하는 경로는 `tests/integration/ui-window-audit-fixtures.ts`에 픽스처 필요(없으면 `unmocked`로 기록: `ui-window-audit.test.ts:197`).
- 파일 크기 참고: `docker-host.ts` 53.8KB, `source-dev.ts` 54.2KB, `agent-vault-graph.ts` 45.1KB, `native-agent.ts` 235KB. **큰 파일을 옮기면(삭제+생성) diff가 64KB에 근접**하므로, 1~5단계는 파일을 **옮기지 않고** 플러그인 진입점이 기존 모듈을 그 자리에서 import한다(§8 결정 D6).

---

## 4. 플러그인 패키지 형식

### 4.1 매니페스트 `plugin.json` (`agentos-plugin/1`)

zod 스키마는 `packages/contracts/src/plugin.ts`(신규)에 둔다. 참고한 선례: VS Code 확장 매니페스트의 `engines`·`main`·`browser`·`contributes`(https://code.visualstudio.com/api/references/extension-manifest), Obsidian `manifest.json`의 `id`·`version`·`minAppVersion`(https://docs.obsidian.md/Reference/Manifest), Grafana의 서명 필수 로딩(https://grafana.com/developers/plugin-tools/publish-a-plugin/sign-a-plugin), Backstage의 프런트·백엔드 플러그인 분리(https://backstage.io/docs/plugins/).

```jsonc
{
  "format": "agentos-plugin/1",            // 첫 키 (edition.ts:73 의 manifest 판별처럼 앞부분만 읽어도 판별)
  "id": "agent-vault",                     // ^[a-z][a-z0-9-]{1,39}$, 전역 유일. 내장 앱 id와 겹치면 안 됨(예외: 아래 legacy.appIds)
  "name": "Agent Vault",
  "version": "1.4.0",                      // semver
  "publisher": "agentos",                  // "agentos" = first-party. 그 외는 third-party
  "description": "에이전트의 기억과 지식 저장소",
  "engines": { "agentos": ">=0.9.0 <2" },  // 코어 버전 범위(semver range). 맞지 않으면 로드하지 않음
  "dev": false,                            // true면 개발 환경에서만 로드(§7)
  "installMethods": ["source","npm","container","os"],   // 로드할 설치 방식 (없으면 전부)
  "editions": ["macos","linux","os"],      // 선택

  "capabilities": [                        // §6. 선언하지 않은 것은 못 씀
    "routes",
    "agent.tools",
    "agent.memory-provider",
    "settings.own",
    "secrets.own",
    "fs.data",
    "fs.read:home/tools/agent-vault",
    "process.spawn:node",
    "events.publish:vault.*"
  ],

  "server": { "entry": "./server.ts" },    // first-party: 같은 프로세스에서 import. third-party: 워커 프로세스(§5.6)
  "web":    { "entry": "./web.tsx" },      // first-party: 빌드에 포함(§4.2). third-party: "ui": "./ui/index.html" (iframe)

  "apps": [{                               // 앱 창(0개 이상)
    "id": "agent-vault",                   // 플러그인 앱 id. 이관 앱은 기존 id 유지, 새 플러그인은 "plugin.<plugin id>[.<name>]" (§5.2)
    "title": "Agent Vault",
    "icon": "./icons/vault.svg",           // 32x32 viewBox SVG(desktop-icons.tsx와 같음), currentColor만(외부 참조 금지)
    "tone": "violet",
    "group": "자료",                        // 런처 그룹: 작업 | 시스템 | 자료 | 플러그인
    "path": "/vault",                      // 새 플러그인은 /apps/<id>[/...] 만 허용. first-party 이관 앱은 legacy 경로 유지
    "aliases": ["/knowledge","/memory"],
    "width": 1040, "height": 760,
    "launcher": true,
    "summary": "에이전트의 기억과 지식을 담는 저장소입니다."
  }],
  "controlPanel": [{                       // 제어판 타일(선택)
    "id": "vault-dream", "title": "기억 정리", "group": "저장소·지식", "path": "/agent-settings/plugins/agent-vault/dream"
  }],

  "routes": [                              // 서버 라우트 선언. 정책은 여기서 자동 생성(기본 deny)
    { "method": "GET",  "path": "/status",           "agent": "deny" },
    { "method": "POST", "path": "/uploads/:id/apply", "agent": "deny", "bodyLimit": 1048576 }
  ],
  "legacyRoutes": [                        // first-party 이관 전용: 기존 정확한 경로를 그대로 유지(§5.1)
    { "method": "GET", "path": "/api/agent-vault/status", "agent": "deny" }
  ],

  "tools": [                               // 에이전트 도구 선언(실행 코드는 server entry가 제공)
    { "name": "memory_search",   "roles": ["main","coding","task"], "risk": "read" },
    { "name": "memory_remember", "roles": ["main","coding","task"], "risk": "write-own" },
    { "name": "vault_read",      "roles": ["main","coding","task"], "risk": "read" }
  ],

  "settings": [                            // 설정 스키마 → agentos_settings 카탈로그 행 (§5.4)
    { "key": "dream.enabled", "type": "boolean", "default": true, "who": "manager", "level": "normal",
      "description": "매일 기억 정리(중복·교정 사슬·자동 링크)를 실행합니다." },
    { "key": "dream.hour", "type": "integer", "min": 0, "max": 23, "default": 4, "who": "manager", "level": "normal" }
  ],
  "secrets": [ { "key": "apiKey", "label": "외부 임베딩 API 키" } ],   // 값은 플러그인 네임스페이스에만, 표시는 설정됨/없음

  "skills": ["./skills/agent-vault-usage"],   // 폴더마다 SKILL.md
  "data": {                                   // 데이터 위치
    "dir": "plugin-data/agent-vault",         // 기본 <home>/plugin-data/<id>
    "legacy": ["native-agent/vault", "native-agent/vault-home", "native-agent/vault-backups"]  // 이관 전 경로(first-party만)
  },
  "legacy": { "appIds": ["agent-vault"], "settingKeys": ["dream.enabled","dream.hour"] },

  "integrity": {                              // §4.4
    "files": { "server.ts": "sha256-…", "web.tsx": "sha256-…", "icons/vault.svg": "sha256-…" },
    "signature": null                          // third-party: ed25519 서명(선택→필수는 소유자 결정)
  }
}
```

규칙:
- 경로·키는 플러그인 안 상대값. 서버가 `/api/plugins/<id>` 접두사를, 설정이 `plugins.<id>.` 접두사를 붙인다(켜기 행 `plugins.<id>.enabled`와 같은 그룹이므로 상대 키 `enabled`는 예약). first-party 이관 플러그인만 `legacyRoutes`·`legacy.settingKeys`로 **기존 이름을 그대로** 쓸 수 있다(호환).
- `apps[].path`는 새 플러그인은 `/apps/<plugin id>` 아래만. 로그인·OAuth류 경로는 금지(`shared-desktop.ts:172`와 같은 규칙).
- 매니페스트 최대 64KB, 앱 8개, 라우트 64개, 도구 16개, 설정 64개, 스킬 8개(초안 한도).

### 4.2 웹 진입점: 로딩 방식 비교와 1차 결정

| 방식 | 장점 | 단점 | 판단 |
|---|---|---|---|
| **A. 빌드 시 포함** (`apps/web/src/plugins/<id>/web.tsx`를 정적 레지스트리에서 `lazy(import())`) | 타입 검사·vite 번들·코드 분할 그대로. 라이브 웹 업그레이드(`docs/live-upgrade.md:13,28-37`: 별도 사본에서 vite build → dist 링크 원자 교체)와 npm 패키지의 미리 빌드한 dist(`build-npm-package.ts:21`)와 맞음. 같은 React·react-query·디자인 컴포넌트 공유 | 설치형(서드파티)에는 못 씀(재빌드 필요) | **1차 채택 (first-party 전용)** |
| B. 원격 ESM 동적 import (같은 origin에서 `<home>/plugins/<id>/web.js` 서빙) | 재빌드 없이 추가 | 플러그인 JS가 콘솔과 **같은 origin**에서 돌아 소유자 세션 쿠키로 모든 `/api/*` 호출·CSRF 토큰 읽기 가능 = 사실상 소유자 권한. 메인 콘솔에 CSP 없음(CSP는 개별 응답에만: `native-voice-routes.ts:55`, `native-agent-routes.ts:51`). React 인스턴스·버전 충돌. 라이브 업그레이드의 해시 매니페스트 밖 | **채택 안 함** |
| C. sandbox iframe (`<iframe sandbox="allow-scripts">`, `allow-same-origin` 없이 → opaque origin, 쿠키 미전송) + postMessage 브리지 | 서드파티 격리: API는 브리지만 통하고 브리지가 매니페스트 권한·`/api/plugins/<id>/*`만 중계. iframe 문서에 엄격 CSP(`default-src 'self'; connect-src 'none'`) | 창 크기·테마·포커스 동기화 구현 필요, UX가 내장 앱보다 약간 떨어짐 | **Phase 6 (서드파티)** |

결정: **1차는 A만.** first-party 플러그인의 웹 코드는 빌드에 들어가고, 플러그인이 비활성이면 그 앱은 런처·Dock·검색·라우트에서 숨고(직접 URL은 "플러그인이 꺼져 있습니다" 안내), 코드 청크는 로드되지 않는다(lazy).

### 4.3 디렉터리 구조

first-party (저장소 안, 업그레이드 편집 가능 경로이며 npm 패키지에 포함됨):

```
apps/control/src/plugins/
  registry.ts                 # first-party 플러그인 목록(정적 import 맵) — 통합 단계에서만 수정
  <id>/
    plugin.json               # 매니페스트
    server.ts                 # export default definePlugin({activate(ctx){…}, deactivate?()})
    skills/<name>/SKILL.md    # 선택
apps/web/src/plugins/
  registry.ts                 # id → lazy(() => import('./<id>/web.tsx'))
  <id>/
    web.tsx                   # export const apps = {'<app id>': Component}, controlPanel = {...}
    icons.tsx                 # 아이콘(또는 매니페스트 SVG를 빌드 때 인라인)
tests/integration/plugin-<id>.test.ts
```

third-party (설치형, Phase 6):

```
<home>/plugins/
  <id>/
    current -> 1.2.0          # 심볼릭 링크(원자 교체, 이전 버전은 되돌리기용으로 1개 보존)
    1.2.0/
      plugin.json
      server/index.mjs        # 번들된 ESM(빌드 산출물). 워커 프로세스로 실행
      ui/index.html, ui/*.js  # iframe UI
      skills/…
<home>/plugin-data/<id>/      # 플러그인 데이터(비밀 아님). 제거 시 남김(--purge로만 삭제)
<home>/private/plugin.<id>.*  # 플러그인 비밀(PrivateStore, 이름 접두사로 격리)
<home>/private/plugins.json   # 설치·활성 상태(아래)
```

### 4.4 무결성·서명

- `integrity.files`: 플러그인 폴더의 모든 파일 경로 → `sha256-<hex>`. 로드 전에 다시 계산해 하나라도 다르거나 목록에 없는 파일이 있으면 로드 거부(`plugin_integrity`). 심볼릭 링크·숨김 파일·`node_modules` 금지(`build-npm-package.ts:66`과 같은 규칙).
- 매니페스트 해시 = 매니페스트(정규화 JSON, `integrity` 제외)의 sha256. 소유자 승인 카드에 앞 12자를 보여 주고 승인 시 그 값을 함께 보낸다(업그레이드의 `confirm` 12자와 같은 방식: `upgrade-core.ts:118,152`).
- first-party: 릴리스 전체의 무결성(npm `manifest.json`·`agentos package verify`)이 이미 보장하므로 `integrity.files`는 테스트에서만 검증(빌드 스크립트가 생성).
- third-party: `signature`(ed25519, publisher 공개키)를 선택 → 소유자가 "서명 필수"를 켜면 필수(Grafana 기본값과 같은 정책). 공개키 신뢰 목록은 `<home>/private/plugin-publishers.json`(owner 전용 설정).

### 4.5 설치·활성 상태 저장

`<home>/private/plugins.json` (PrivateStore `plugins.json`, 0600):

```json
{
  "format": "agentos-plugins-state/1",
  "plugins": {
    "agent-vault": { "enabled": true,  "source": "first-party", "version": "builtin", "changedAt": "…", "changedBy": "owner" },
    "docker":      { "enabled": false, "source": "first-party", "version": "builtin", "changedAt": "…", "changedBy": "discord:123 (관리자)" },
    "weather":     { "enabled": true,  "source": "third-party", "version": "1.2.0", "manifestHash": "…", "approvedAt": "…", "approvedCapabilities": ["routes","net.outbound:api.weather.example"] }
  }
}
```

- 파일이 없거나 항목이 없으면 first-party는 매니페스트의 `defaultEnabled`(기본 true; dev 플러그인은 §7 규칙)로, third-party는 **비활성**.
- 변경은 모두 감사 기록(`agentos-settings-audit.json`과 같은 경로: 설정 키 `plugins.<id>.enabled`로 바뀌므로 자동, §5.4).

---

## 5. 로딩 방식

### 5.1 서버

1. **발견**: `apps/control/src/plugins/registry.ts`의 정적 목록(first-party) + `<home>/plugins/*/current/plugin.json`(third-party, Phase 6).
2. **검증**: zod 스키마, `engines.agentos`, `installMethods`/`editions`, `dev` 게이트(§7.1), 무결성, 라우트·도구·설정 이름 충돌(코어 및 다른 플러그인과), 권한이 승인된 것의 부분집합인지(third-party).
3. **정책 등록**: 매니페스트 `routes`를 `/api/plugins/<id>` + path로 바꿔 `agentRoutePolicy()`가 조회하는 두 번째 표(`pluginRoutePolicies`)에 넣는다. 선언에 `agent`가 없으면 `deny`. third-party는 `allow`/`owner-approval`을 쓸 수 없다(항상 deny: 에이전트는 플러그인 **도구**로만 플러그인 기능을 쓴다). first-party의 `allow`는 인벤토리 테스트의 허용 목록에 이름을 올려야 통과(`agent-route-inventory.test.ts:25-29`와 같은 방식).
   - 구현: `agent-route-policy.ts:504-507`의 `agentRoutePolicy()`가 고정 표에서 못 찾으면 `pluginRoutePolicy(method,path)`를 본다(통합 단계 1줄 변경). `onRoute` 검사(`agent-principal.ts:98`)는 그대로 → 선언하지 않은 라우트를 등록하면 지금처럼 **시작 실패**가 아니라, 플러그인 로더가 등록 **전에** 선언 대조로 거부해 그 플러그인만 `failed`.
4. **라우트 등록**: `app.register(async scope=>{…},{prefix:'/api/plugins/'+id})` Fastify 캡슐화 컨텍스트. 스코프에 훅 두 개:
   - `onRequest` 게이트: 플러그인 상태가 `enabled`·`active`가 아니면 `404 plugin_disabled`(비활성은 재시작 없이 즉시). 소유자 인증·CSRF는 컨텍스트의 `ctx.owner(request,{mutation})` 헬퍼로 기존 패턴(`docker-host-routes.ts:14-19`)을 재사용.
   - `onError`: 예외를 플러그인 id와 함께 기록하고 `500 plugin_error`로 응답(Control 전체 오류 처리기로 새지 않음).
   - first-party 이관 플러그인의 `legacyRoutes`는 **기존 정확한 경로**로 등록(접두사 없이)하고, 정책은 이미 고정 표에 있는 행을 그대로 쓴다(표에서 지우지 않음). 즉 이관 전후 URL·정책·픽스처가 같다.
5. **활성화**: `await withTimeout(plugin.activate(ctx),10_000)`. 실패하면 상태 `failed`(이유 보관), 등록된 라우트는 게이트가 503 `plugin_failed`로 응답, 도구·설정 행·앱은 숨김. Control은 계속 뜬다.
6. **Fastify `ready` 이후**에는 라우트를 추가할 수 없으므로: 새로 설치했거나 꺼진 상태로 시작한 플러그인을 켜면 **다음 Control 시작에 적용**(설정의 "예약 적용"과 같은 표시: `agentos-settings.ts:98-104` `defer/settle`). 시작할 때 꺼져 있던 플러그인도 라우트만은 **등록해 두고 게이트로 닫는** 방식을 택하면(권장) 켜기가 재시작 없이 된다. 단, `activate`를 안 부른 플러그인의 라우트 핸들러는 서비스가 없으므로 게이트가 막는다. → 결정: **설치된 모든 first-party 플러그인의 라우트는 항상 등록, 활성 여부는 게이트**. third-party 신규 설치만 재시작 필요.

**PluginContext (server entry가 받는 것, 설계)**

```ts
interface PluginContext {
  id:string; manifest:PluginManifest; version:string;
  log:{info(o:object,m:string):void;warn(...):void;error(...):void};      // 플러그인 id 태그
  routes:FastifyInstance;                 // /api/plugins/<id> 스코프 (first-party 이관: ctx.legacyRoutes)
  owner(request,opts?:{mutation?:boolean}):Promise<Principal>;  // 소유자 확인(에이전트 자격·위임 거부)
  store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};  // PrivateStore 'plugin.<id>.<name>'만
  dataDir:string;                         // <home>/plugin-data/<id> (first-party 이관: legacy 경로도 허용)
  settings:{read(key:string):Promise<unknown>;onChange(key:string,fn:(v:unknown)=>void):void};  // 자기 키만
  agent:{
    addTools(factory:(run:PluginRunContext)=>AgentTool[]):void;   // 선언된 도구 이름만 허용
    addGuide(fn:(role:NativeRole)=>string):void;                   // 시스템 프롬프트 추가 문장(길이 제한 1KB)
    provideMemory?(memory:NativeMemory):void;                      // capability agent.memory-provider
  };
  events:{publish(name:string,payload:object):Promise<void>;subscribe(name:string,fn:(p:object)=>void):void};
  audit(type:string,payload:Record<string,unknown>):Promise<void>;  // 'plugin.<id>.' 접두사 자동
  timers:{every(ms:number,fn:()=>Promise<void>):void};              // 예외 격리·종료 시 자동 해제
  services:PluginServices;   // capability에 따라 주입되는 코어 서비스 파사드(아래)
  onClose(fn:()=>Promise<void>):void;
}
```

`PluginServices`는 capability별로만 채워진다: `docker` → `DockerProxyService`/엔드포인트 레지스트리 파사드, `restart` → 재시작 조율(drain) 요청, `agent.sessions.read` → 세션 읽기, `models.light` → 소형 모델 호출 등. first-party 이관은 기존 서비스 인스턴스를 그대로 넘긴다(동작 동일).

### 5.2 웹

- `GET /api/plugins` (owner, agent `deny`)가 `{items:[{id,name,version,source,enabled,state,error,apps,controlPanel,settingsKeys}]}`를 돌려준다(웹 픽스처 필요).
- 웹은 내장 앱 목록(`webApplications`)과 `apps/web/src/plugins/registry.ts`(빌드에 포함된 first-party 웹 진입점)를 합치고, `/api/plugins`의 `enabled && state==='active'`인 것만 런처·Dock·검색에 보인다.
- 앱 id: 이관 앱은 기존 id(`agent-vault`, `docker`) 그대로(저장된 창·공유 데스크톱 문서 호환: `shared-desktop.ts:45-62`). 새 플러그인 앱은 `plugin.<id>` 형태. `WebAppId`(`web-desktop-context.tsx:3`)와 `SharedDesktopApp`(`shared-desktop.ts:45`)을 **닫힌 union + `plugin.${string}` 패턴**으로 넓히고, `safeSharedPath`는 `/apps/<id>` 접두사를 플러그인 앱으로 판별(통합 단계).
- 라우트: `app-routes.tsx`에 `<Route path="/apps/:plugin/*">` 하나와, 이관 앱의 기존 경로(`/vault`, `/docker`, 별칭)를 레지스트리에서 생성.
- 제어판: `control-panel-items.tsx`에 플러그인 타일을 합치고, 새 상세 "플러그인"(`/agent-settings/plugins`)에서 목록·켜기/끄기·상태·오류·권한·버전·데이터 위치를 보여 준다.
- 웹 진입점 계약(first-party):

```tsx
// apps/web/src/plugins/<id>/web.tsx
export const apps:Record<string,ComponentType> = {'agent-vault': AgentVaultPage};
export const controlPanel:Record<string,ComponentType> = {'vault-dream': DreamSettings};
export const icons:Record<string,ReactNode> = {'agent-vault': <svg…/>};
```

### 5.3 에이전트 도구 등록

- `ctx.agent.addTools(factory)`는 코어의 **단일 체인**에 붙는다(지금의 `runTools` 감싸기를 대체하는 `ToolRegistry`; 통합 단계에서 `installAgentOSSettings`의 교체(`agentos-settings-tool.ts:62`)도 등록 방식으로 바꿔 순서 의존을 없앤다).
- 매 런마다: 플러그인이 활성이고, 도구 이름이 매니페스트에 선언돼 있고, `roles`에 런의 역할이 있고, 소유자가 끄지 않았고(`disabledTools`), **런의 권한 등급이 도구의 `risk`를 허용할 때만**(guest-safety.md §3) 도구가 들어간다. 실행 직전에도 다시 검사(`beforeToolCall`, `native-agent.ts:2235`).
- `risk` 등급: `read`(읽기 전용, 외부 효과 없음) · `write-own`(플러그인 자기 데이터만 씀) · `write`(파일·외부 상태 변경) · `exec`(명령 실행) · `network`(외부 송신) · `admin`(설정·권한·업그레이드·결제 발생). guest·member 기본 정책이 이 등급으로 결정된다.
- 도구 예외는 도구 오류 결과로 바뀌어 런이 계속된다(지금 pi-agent-core 동작과 같음). 도구 출력은 기존 출력 압축·저장(`native-agent.ts:2229-2233`)과 출력 가드(guest-safety.md §5)를 그대로 거친다.
- 도구 이름 충돌 금지(코어 도구, 다른 플러그인). 새 플러그인 도구는 `<id>_` 접두사 권장, 이관 도구(`memory_search` 등)는 예외로 기존 이름 유지.

### 5.4 설정 행 등록

- 매니페스트 `settings[]` → 카탈로그 행으로 자동 변환: key `plugins.<id>.<key>`(이관은 `legacy.settingKeys`로 기존 키 유지, 예 `dream.enabled`), group `플러그인 · <name>`, `who`, `values`(타입에서 생성), `parse`(타입·범위), `risk`(level이 `confirm`/`approval`이면), 저장은 `plugin.<id>.settings.json`(PrivateStore).
- 플러그인 자체의 켜기/끄기도 카탈로그 행: `plugins.<id>.enabled` (who `owner`, level `confirm`: "끄면 앱·도구가 사라집니다"). → 웹 "AgentOS 설정", TUI 설정 화면, `agentos_settings` 도구에 **자동으로** 나온다(settings-everywhere.md의 요구 4 충족).
- 플러그인 비밀은 `secrets[]` → 카탈로그 비밀 목록(설정됨/없음만, `agentos-settings.ts:306-315`와 같은 표시). 값 입력은 웹(소유자)·CLI(`agentos settings secret set` — 표준입력/파일, 인수 금지)만.

### 5.5 수명 주기

| 단계 | first-party | third-party (Phase 6) | 재시작 |
|---|---|---|---|
| 설치 | 릴리스에 포함(항상 설치됨) | 소유자가 웹/TUI/채팅(관리자 요청 → **소유자 승인 카드**)에서 tarball·URL 지정 → 다운로드 → 무결성·서명·권한 검사 → 카드(권한 목록·매니페스트 해시 12자) 승인 → `<home>/plugins/<id>/<ver>/` 풀기 | 필요(라우트 등록) |
| 활성 | `plugins.<id>.enabled=true` → `activate` | 같음 | 불필요(게이트) / third-party 첫 활성만 필요 |
| 비활성 | `deactivate` 호출 → 타이머·이벤트 해제, 게이트 닫힘, 도구·앱·설정 행 숨김. 데이터·설정 값 보존 | 같음 + 워커 종료 | 불필요 |
| 업데이트 | 코어 업데이트(npm `agentos update`/소스 업그레이드)와 함께 | 새 버전 폴더에 풀기 → 새 권한이 늘면 다시 승인 → `current` 링크 원자 교체 → 이전 버전 1개 보존(되돌리기) | 필요 |
| 제거 | 불가(비활성만) | 비활성 → 폴더 삭제(확인 필요). 데이터·비밀은 `--purge`(confirm)일 때만 | 필요 |
| 실패 | `failed` + 이유. 10분 안에 3번 실패하면 자동 비활성 + 소유자 알림(자동화 알림 경로 `agentos-settings.ts:65-67` 재사용) | 같음 + 워커 재시작 백오프 | — |

### 5.6 실패 격리의 한계와 프로세스 분리

- 같은 프로세스(first-party)에서는 예외·거부된 promise·타임아웃은 잡을 수 있지만 **무한 루프·메모리 폭주·전역 객체 오염**은 못 막는다. 그래서 같은 프로세스 실행은 저장소 리뷰·테스트를 거친 first-party에만 허용한다.
- third-party 서버 코드는 별도 Node 프로세스(워커)로 돌리고 Control과는 JSON-RPC(stdin/stdout)로만 통신한다. Control은 선언된 라우트를 프록시하고(본문 크기 제한·타임아웃), 도구 호출을 중계하고, `ctx.*` API를 RPC로 제공한다. 프로세스는 최소 환경 변수, 작업 디렉터리 `plugin-data/<id>`, macOS에선 기존 exec 샌드박스(`native-exec-sandbox.ts`) 프로필, 가능하면 Node 권한 모델(https://nodejs.org/api/permissions.html — 버전별 안정성은 구현 때 확인)로 파일·자식 프로세스·네트워크를 제한한다.

---

## 6. 권한·격리

### 6.1 capability 목록 (초안)

| capability | 뜻 | first-party | third-party |
|---|---|---|---|
| `routes` | `/api/plugins/<id>/*` 라우트 | 리뷰 | 승인 |
| `agent.tools` | 에이전트 도구 등록(각 도구 `risk` 선언) | 리뷰 | 승인, `admin`·`exec` 위험 도구 금지 |
| `agent.memory-provider` | 에이전트 기억 공급자(코어에 1개만) | Agent Vault만 | 금지 |
| `settings.own` | 자기 설정 키 | 기본 | 기본 |
| `settings.read:<glob>` | 코어 설정 읽기(값 노출 주의) | 리뷰 | 승인, 비밀 키 불가 |
| `secrets.own` | 자기 비밀(`plugin.<id>.*`) | 기본 | 승인 |
| `fs.data` | `<home>/plugin-data/<id>` 읽기·쓰기 | 기본 | 기본 |
| `fs.read:<root>` / `fs.write:<root>` | 그 밖 경로(`home/…`, `workspace/…`). `<home>/private`는 **어떤 경우에도 불가**(`native-agent-tools.ts:54-60` protectedRoots와 같은 규칙) | 리뷰 | 승인 |
| `net.outbound:<host>` | 외부 HTTPS | 리뷰 | 승인(호스트 단위) |
| `docker` | 호스트 Docker 엔진 | Docker 플러그인 | 승인(위험 표시) |
| `host-bridge:<tool>` | macOS 호스트 브리지 도구 | 리뷰 | 소유자 승인 카드 |
| `process.spawn:<program>` | 자식 프로세스 | 리뷰 | 승인 |
| `events.publish:<pattern>` / `events.subscribe:<pattern>` | 자동화 이벤트 | 리뷰 | 승인 |
| `restart` | Control 재시작 요청(drain) | update/upgrade 플러그인만 | 금지 |
| `dev` | 개발 환경 전용 기능 | agent-upgrade만 | 금지 |

### 6.2 원칙

- 선언한 것만: first-party는 리뷰 + 테스트(`tests/integration/plugin-capabilities.test.ts`: 서버 엔트리가 import하는 코어 모듈이 capability와 맞는지 정적 검사)로, third-party는 워커 프로세스 경계로 **강제**.
- 소유자 승인 후 설치: third-party 설치·권한 확대 업데이트는 소유자 승인 카드(웹 알림 센터 + Discord 카드, 업그레이드 승인 `discord-approvals.ts` 재사용)만으로. Discord 관리자도 **요청**은 할 수 있지만 승인은 소유자만(설치는 코드 실행이므로 `who:'owner'`).
- 비밀: 플러그인은 PrivateStore를 직접 못 받고 `ctx.store`(이름 앞에 `plugin.<id>.`를 강제)만 받는다. 모델 자격 증명·채널 토큰·소유자 비밀번호는 어떤 capability로도 못 읽는다.
- 감사: 플러그인의 상태 변경·라우트 변경 요청·도구 호출은 기존 이벤트 저널(`appendEvent`)에 `plugin.<id>.*` 유형으로.

---

## 7. 개발용 기능 분리 (agent upgrade = dev 전용, agent update = 일반용)

### 7.1 "개발 환경" 판별

다음을 **모두** 만족할 때만 개발 환경:

1. `currentInstallMethod()==='source'` (`edition.ts:66-77`). npm·container는 항상 아님. OS 에디션(`selfUpgrade:'image'`, `edition.ts:107-113`)도 아님.
2. 개발자 표식: 설치 루트의 `.agentos-dev` 파일(숨김 파일 → npm 패키지 수집에서 자동 제외 `build-npm-package.ts:66`, 업그레이드 트리 스캔에서도 숨김 항목 제외 `upgrade-core.ts:30`) **또는** 환경 변수 `AGENTOS_DEV=1`.
3. 설정 `dev.enabled`(owner 전용, 기본: 표식이 있으면 true). 소유자가 끄면 개발 기능을 숨길 수 있다(데모·일상 사용).

판별 결과는 `GET /api/plugins`와 `agentos edition --json`에 `devMode:{active,reasons}`로 보인다.

### 7.2 어느 것이 어디로

| 기능 | 지금 위치 | 플러그인 | 개발 환경 아닐 때 |
|---|---|---|---|
| `agentos_upgrade` 도구 (prepare/sync/plan/propose) | `native-agent-tools.ts:375-390`, 연결 `native-agent.ts:175-176,565`, `main.ts:248` | **agent-upgrade (dev)** | 도구 없음 |
| 업그레이드 시스템 프롬프트 안내 | `native-agent.ts:222` `upgradeGuide` | agent-upgrade `addGuide` | 문장 없음 |
| 업그레이드 서비스·라우트 `/api/upgrade*` | `upgrade.ts`(27KB), `upgrade-core.ts`, `upgrade-live.ts`, `upgrade-classify.ts`, 라우트 `upgrade.ts:338-355`, 정책 `agent-route-policy.ts:359-365` | 서비스는 코어. 라우트: 상태·상세·되돌리기·릴리스(`GET /api/upgrade`, `GET /:id`, `POST /:id/revert`, `PUT /releases`, `POST /releases/check`)는 **agent-update**(legacyRoutes), 제안 승인·거절(`POST /:id/approve\|reject`)은 agent-upgrade | 상태·되돌리기·릴리스는 그대로(소스 설치), 승인·거절은 게이트 404 |
| 릴리스 태그 자동 적용 (소스 설치) | `upgrade-releases.ts`, 설정 `upgrade.autoRelease`(`agentos-settings.ts`) | **agent-update** (`plugins/agent-update/releases.ts`, 서비스 `host-bridge:release-update`). 2026-12-15 변경: 운영(소스 git 체크아웃, `.agentos-dev` 없음)이 태그로만 갱신되므로 개발 모드와 분리 ([release.md](release.md) A5) | **그대로 동작** |
| 업그레이드 실행기 | `scripts/upgrade.ts` | agent-upgrade 소속(파일은 그대로) | npm 패키지에서 제외 후보(§7.3) |
| 업그레이드 승인 Discord 카드 | `discord-approvals.ts`, `main.ts:247` | agent-upgrade가 코어의 "승인 카드" API에 등록 | 없음 |
| 업그레이드 창 UI | `apps/web/src/agent-upgrade.tsx`, `upgrade-progress*.ts(x)`, `agent-upgrade-status.ts` | agent-upgrade 웹 | 업데이트 플러그인의 패널로 대체 |
| 소스 패치 검토(옛 source-dev) | `source-dev.ts`(54KB), 라우트 `:551-557`, 정책 `agent-route-policy.ts:117-123`, 웹 `source-dev.tsx`, 제어판 링크 상세 `control-panel-items.tsx:76`, 스킬 `source-dev-skill/`, Library 시드 `library.ts:95,115` | agent-upgrade (dev) | 없음 |
| **재시작 조율** (drain → 재시작 → 이어서 실행) | `native-agent.ts:62-67` 등 | **코어에 남김** — npm 업데이트도 재시작하므로 | 그대로 |
| 자식 에이전트 worktree | `native-worktree-tool.ts` | **코어에 남김** — AgentOS 자기 개발이 아니라 일반 git 작업 격리(spawn_agent) | 그대로 |
| npm 업데이트 감시·설정 | `package-update.ts`(watcher, `update.channel`/`update.auto` 행 26-45), `package-registry.ts`, `main.ts:245` | **agent-update** (installMethods: source·npm·container·os — npm 감시는 npm에서만, 태그 감시는 source에서만) | source: npm 감시는 쉬고 태그 감시가 대신 |
| `agentos update` 적용(정지→교체→시작) | `scripts/agentos-cli/update.ts`(31.7KB), `scripts/agentos.ts:60-65` | **CLI 코어에 남김** — Control 밖에서, 교체 대상이 되는 릴리스 자체를 바꾸므로 플러그인 수명 주기에 넣을 수 없다. agent-update 플러그인은 상태·알림·채팅 도구·웹 패널만 | 그대로 |
| container/OS 업데이트 안내 | `edition.ts:115-118` 메시지, `bootcStatus` | agent-update가 installMethod별로 안내(이미지 교체·bootc) | — |

agent-update가 추가로 제공할 것: 채팅 도구 `agentos_update`(`status`, `check` = 읽기, `download` = 내려받아 검증까지; **적용은 하지 않음** — 적용은 소유자 CLI. 원격 적용이 필요하면 "적용 예약 요청 → 소유자 승인 카드 → 로컬 CLI가 다음 유휴 시점에 실행" 흐름을 Phase 3b에서 별도 설계), 웹 패널(현재 버전·채널·새 버전·되돌리기 안내), TUI 상태(`agentos update status`는 이미 있음).

### 7.3 일반 설치에서 dev 플러그인 코드를 아예 빼기

- `apps/control/src/plugins/agent-upgrade/`·`apps/web/src/plugins/agent-upgrade/`를 npm 패키지 수집에서 제외(`build-npm-package.ts`의 `devOnlyScripts`(39행)와 같은 `devOnlyPlugins` 목록). 웹 빌드는 npm 패키지용 빌드에서 `AGENTOS_DEV_PLUGINS=0`이면 레지스트리에서 dev 플러그인 import를 빼도록 vite `define` 사용(빌드 설정 파일 `apps/web/vite.config.ts`는 편집 가능 경로).
- 단, 기존 모듈(`upgrade*.ts`, `source-dev.ts`)은 코어 파일들이 아직 import하므로(예: `upgrade-core.ts:11`이 `source-dev.ts`의 `unifiedDiff`를 씀) **Phase 5 완료 전에는 제외하지 않는다**. 제외는 의존 정리 후 Phase 5c.
- 런타임 이중 안전장치: 패키지에 실수로 들어가도 §7.1 판별이 거짓이면 로드하지 않는다.

---

## 8. 1차 전환 대상: 경계·순서·호환

공통 결정 **D6: 파일을 옮기지 않는다.** 플러그인 진입점(`apps/control/src/plugins/<id>/server.ts`)이 기존 모듈을 상대 경로로 import해 서비스를 만들고 라우트·도구·설정을 등록한다. main.ts에서는 해당 생성 코드를 지우고 플러그인 레지스트리 호출 한 줄로 바꾼다. 데이터 경로·API 경로·설정 키·앱 id·창 경로는 **모두 유지**. 물리적 이동(폴더 정리)은 선택 사항으로 Phase 7에 파일당 64KB diff를 확인하며 한다.

### 8.1 Docker ("docker desktop") — 가장 작고 독립적, 첫 번째

| 구분 | 파일 |
|---|---|
| 플러그인으로 | 호스트 Docker 콘솔: `docker-host.ts`(53.8KB), `docker-host-routes.ts`, `docker-endpoints.ts`, `docker-engine.ts`, `docker-transport.ts`; 소유자 콘솔 `docker-routes.ts`(`/api/docker`, `/api/docker/action`); 웹 `docker.tsx`, `docker-host*.tsx`, `docker-query.ts`, `docker.css`; 앱 항목 `web-desktop-apps.ts:20`, 라우트 `app-routes.tsx:37`; 정책 `agent-route-policy.ts:60-70,310-311` (legacyRoutes로 유지) |
| 코어에 남김 | `DockerProxyService`(`docker-proxy.ts`): 샌드박스 에이전트 런타임이 씀(`main.ts:175`, `AgentService`에 전달 `main.ts:219`). exec 격리 `native-exec-docker.ts`, Linux 컴퓨터 `linux-computer-service.ts`, 런타임 `packages/runtime/src/docker-context.ts` |
| capability | `routes`, `docker`, `fs.data`, `process.spawn:docker`(엔진 CLI) |
| 데이터 | 엔드포인트 레지스트리 `config.privateDir` 아래(`main.ts:176` `new DockerEndpointRegistry(config.privateDir,…)`) — 경로 유지, 플러그인 store 파사드가 legacy 이름 허용 |
| 확인 필요 | 엔드포인트 선택이 런타임 Docker 컨텍스트에도 영향을 주는지(`docker-endpoints.ts` ↔ `packages/runtime`) — 영향이 있으면 "선택" 동작은 코어 서비스로 남기고 플러그인은 UI만 |
| 비활성 시 | Docker 앱·`/api/docker/host*` 게이트 404. 에이전트 샌드박스는 영향 없음 |
| 검증 | 기존 `tests/integration/docker-host.test.ts`, `docker-endpoints.test.ts`, `docker-host-prune.test.ts`, `docker-desktop.test.ts`, `docker-proxy.test.ts` 그대로 통과 + 플러그인 끄면 404·앱 숨김 테스트 + ui-window-audit Docker 창 동일 |

### 8.2 Agent update (npm) — 두 번째

| 구분 | 파일 |
|---|---|
| 플러그인으로 | `package-update.ts`(watcher·설정 행), 웹 업그레이드 창의 npm 부분(새 `apps/web/src/plugins/agent-update/panel.tsx`), 채팅 도구 `agentos_update`(신규, 읽기·내려받기만) |
| 코어에 남김 | `package-registry.ts`(CLI도 씀 `scripts/agentos-cli/update.ts:8`), `scripts/agentos-cli/update.ts`·`package-*.ts`, `packages/contracts/src/npm-package.ts`, 재시작 조율 |
| 설정 호환 | `update.channel`, `update.auto` 키·파일(`updateSettingsFile`) 그대로(legacy.settingKeys) — CLI가 같은 파일을 읽음(`package-update.ts:15`) |
| installMethods | `["npm","container","os"]` (container·os는 안내만) |
| 검증 | `tests/integration/agentos-update.test.ts`, `npm-package.test.ts` 통과 + source 설치에서 플러그인 비활성·설정 행 숨김(지금은 source에서도 행이 보임: `package-update.ts:26-45`, risk만 npm일 때) |

### 8.3 Agent Vault — 세 번째(가장 큼, 여러 번에 나눔)

| 구분 | 파일 |
|---|---|
| 플러그인으로 | 서비스 `agent-vault-service.ts`(30.5KB), `agent-vault-graph.ts`, `-linker.ts`, `-recall.ts`, `-import.ts`, `-archive.ts`, `-upload*.ts`, `agent-vault-dream.ts`(+ `dream.*` 설정), `AgentVault` 클래스 구현부(`native-memory.ts`의 MCP 클라이언트 부분), `agent-vault-tools.ts`; 웹 `agent-vault*.tsx/ts`(13개); 앱 `web-desktop-apps.ts:17`, 경로 `:38`, 라우트 `app-routes.tsx:47-48`; 정책 `agent-route-policy.ts:8-34,475-477` |
| 코어에 남김 | **`NativeMemory` 인터페이스**(`native-memory.ts:22-30`)와 메모리 도구 껍데기(`memoryTools`, `native-agent-tools.ts:392-430`) — 공급자가 없으면 도구를 빼거나 옛 저장소(Mem0/knowledge) 폴백(`main.ts` 주석 "fallback without the bundle"). 활동 저널(`main.ts:298` `agentVault.record`)·마이그레이션(`main.ts:307`)·세션 회상은 **코어 `memory` 파사드**를 통해 접근(직접 `AgentVault` 참조 제거) |
| 새 확장점 | `ctx.agent.provideMemory(memory)` — 코어에 1개. 두 번째 공급자는 거부 |
| 외부 번들 | Vault 번들은 지금도 외부(`<home>/tools/agent-vault`, `~/.agents/skills/agent-vault`, `AGENTOS_VAULT_BUNDLE`: `main.ts:198`, 판별 `native-memory.ts:38-44`) — capability `fs.read:home/tools/agent-vault`, `process.spawn:node` |
| 데이터 | `<home>/native-agent/vault`, `vault-home`, `vault-backups`, 업로드 스테이징 `private/tmp/agent-vault-uploads`(`main.ts:199-200`) **그대로** (`data.legacy`) |
| 순서 | 4a 메모리 파사드 도입(코어, 동작 불변) → 4b 플러그인 진입점이 서비스·라우트·도구 등록(main.ts에서 해당 줄 제거) → 4c dream 이동 → 4d 웹 레지스트리로 앱 전환 |
| 비활성 시 | 앱 숨김, 라우트 404, 메모리 도구는 폴백(있으면) 또는 없음. 기록된 데이터는 남음 |
| 검증 | `agent-vault-*.test.ts` 13개, `vault-upload-limits.test.ts` 통과 + 비활성 시 런 도구 목록에서 memory_* 빠짐 + 활성 전환 후 같은 vault 데이터 검색 |

### 8.4 Agent upgrade (자기 개발, dev 전용) — 마지막

§7.2 표 그대로. 순서: 5a dev 판별(`dev-mode.ts`) + 플러그인 진입점이 `UpgradeService`·`ReleaseWatcher`·`SourceDevService`·Discord 승인을 등록, `agentos_upgrade`를 `addTools`로 → 5b 웹(업그레이드 창·source-dev 상세)을 플러그인 웹으로, update 패널과 분리 → 5c npm 패키지 제외 목록·의존 정리(`upgrade-core.ts:11` → `unifiedDiff`를 코어 유틸로).
주의: 업그레이드 플러그인 자체를 업그레이드로 바꾸는 순환. 업그레이드 경로(`upgrade-live.ts`, 실행기 `scripts/upgrade.ts`)는 Control 재시작 뒤에도 같은 파일에서 돌므로 이관 후에도 동작은 같다. Phase 5 각 단계는 반드시 **실제 업그레이드 한 번을 끝까지 돌려** 검증한다(준비 → 제안 → 승인 → 재시작 → 되돌리기).

---

## 9. 플러그인을 만드는 스킬

- 파일: `apps/control/src/plugin-dev-skill/SKILL.md` (+ `templates/`). 에이전트가 따라 할 절차: 요구 정리 → 매니페스트 → 서버 진입점 → 웹 진입점 → 도구·설정·권한 → 로컬 테스트 → 패키징 → 설치 요청.
- 등록(구현 후): 스킬 워크숍 레지스트리에 "내장 스킬" 출처로 승인 상태로 넣어 `skill_read`로 읽히게(`skill-workshop.ts:364-388`이 승인 목록만 노출). dev 플러그인과 마찬가지로 **first-party 플러그인을 저장소에 추가하는 절차는 개발 환경에서만** 의미가 있으므로(업그레이드 제안이 필요), 일반 설치에서는 third-party 패키징 절차만 안내한다.
- 플러그인 안의 `skills/`도 같은 방식으로 등록: first-party = 자동 승인, third-party = 소유자 승인 대기(워크숍의 draft 상태 재사용).

---

## 10. 마이그레이션 단계와 검증

각 단계는 **소스 업그레이드 한 번 이상**(파일당 diff ≤64KB, ≤200파일)으로 나눈다. 단계마다 `pnpm tsc`(전체 `tsc --noEmit`), 해당 vitest, `agent-route-inventory.test.ts`, `agent-route-coverage.test.ts`, `ui-window-audit.test.ts`(창 시각 회귀)를 돌린다.

| Phase | 내용 | 업그레이드 묶음 | 검증 |
|---|---|---|---|
| 0 | 이 문서들 + 스킬 문서 | 문서만 | — |
| 1a | 계약 `packages/contracts/src/plugin.ts` + 테스트 | 1 | 스키마 단위 테스트(유효/무효 매니페스트 30개) |
| 1b | 플러그인 호스트(코어, 아직 아무 데도 연결 안 함): 로더·게이트·정책 표·store 파사드·도구 레지스트리·설정 행 변환 | 1 | 가짜 플러그인 3개(정상·activate 예외·무한 대기)로 격리 테스트 |
| 1c | 웹 플러그인 레지스트리·제어판 "플러그인" 페이지(아직 빈 목록) | 1 | 브라우저 테스트·ui-window-audit 픽스처 `/api/plugins` |
| 1d | **통합 1**: main.ts에 호스트 연결, `agentRoutePolicy`에 플러그인 표 조회, `GET /api/plugins`·`PUT /api/plugins/:id`(owner) 정책 행, `plugins.<id>.enabled` 카탈로그 행, `WebAppId`/`SharedDesktopApp` 확장 | 1 (공유 파일만) | 기존 전체 테스트 + 빈 레지스트리로 동작 불변 |
| 2 | Docker 플러그인 | 2 (서버 / 웹+통합) | §8.1 |
| 3 | agent-update 플러그인 (+3b 원격 적용 예약은 별도 설계) | 2 | §8.2 |
| 4a–d | Agent Vault | 4 | §8.3 |
| 5a–c | agent-upgrade (dev) | 3 | §8.4 + 실제 업그레이드 왕복 |
| 6 | third-party: 설치·승인 카드·워커 프로세스·iframe UI·서명 | 4+ | 악성 플러그인 픽스처(경로 탈출, 미선언 라우트, 비밀 읽기 시도, 무한 루프) |
| 7 | (선택) 이관 파일을 `plugins/<id>/` 아래로 물리 이동 | 파일 크기별 | 파일당 diff 확인 |

롤백: 각 Phase는 업그레이드 되돌리기(`/api/upgrade/:id/revert`)로 원복 가능. 데이터 경로를 바꾸지 않으므로 데이터 마이그레이션·되돌리기 문제는 없다.

---

## 11. 구현 계획 (병렬 작업 단위)

원칙: 단위마다 **서로 다른 파일**만 만든다/고친다. 공유 파일(`apps/control/src/main.ts`, `agent-route-policy.ts`, `apps/web/src/web-desktop-apps.ts`, `agentos-settings.ts`, `native-agent.ts`, 그리고 `web-desktop-context.tsx`, `app-routes.tsx`, `control-panel-items.tsx`, `packages/contracts/src/shared-desktop.ts`, `agentos-settings-tool.ts`, `scripts/agentos-cli/args.ts`, `scripts/agentos.ts`, `tests/integration/ui-window-audit-fixtures.ts`)은 **마지막 통합 단계 I1~I4에서만** 고친다. 각 단위는 새 파일만으로 `tsc`가 통과해야 한다(아직 아무도 import하지 않아도 됨).

| 단위 | 만드는/고치는 파일 | 건드리지 않는 파일 | 완료 조건 | 테스트 |
|---|---|---|---|---|
| **W1 계약** | `packages/contracts/src/plugin.ts`(매니페스트·상태·capability·risk·RPC 메시지 zod), `packages/contracts/src/plugin.test.ts` | 그 외 전부 | 매니페스트 예시(§4.1) 파싱, 경로·키 규칙·한도 검증 | vitest 단위 |
| **W2 서버 호스트** | `apps/control/src/plugin-host.ts`(발견·검증·활성·게이트·실패 카운트), `plugin-context.ts`(PluginContext·store 파사드·timers), `plugin-policy.ts`(`pluginRoutePolicy()`), `plugin-tools.ts`(ToolRegistry·risk 필터), `plugin-settings.ts`(매니페스트 → Setting 행), `plugin-routes.ts`(`registerPluginRoutes`: GET/PUT `/api/plugins…`), `apps/control/src/plugins/registry.ts`(빈 목록) | 공유 파일 전부 | 가짜 플러그인으로 activate 예외·타임아웃·라우트 예외·비활성 게이트·미선언 라우트 거부가 Control을 죽이지 않음 | `tests/integration/plugin-host.test.ts`(Fastify inject) |
| **W3 웹 셸** | `apps/web/src/plugins/registry.ts`, `apps/web/src/plugin-apps.ts`(내장+플러그인 병합·경로 판별), `apps/web/src/plugins-settings.tsx`+`.css`(제어판 상세), `apps/web/src/plugin-frame.tsx`(Phase 6용 iframe 셸, 비활성 플래그) | `web-desktop-apps.ts`, `app-routes.tsx`, `control-panel-items.tsx`, `web-desktop-context.tsx` | 레지스트리 병합 함수가 순수 함수로 테스트됨 | `tests/integration/plugin-apps.test.ts`, 브라우저 엔트리 |
| **W4 dev 판별** | `apps/control/src/dev-mode.ts`(`detectDevMode(probe)`), `scripts/agentos-cli/plugins.ts`(CLI `agentos plugins list/enable/disable` 구현부) | `edition.ts`(읽기만), `args.ts` | source+표식/env+설정 조합 표 테스트 | `tests/integration/dev-mode.test.ts` |
| **W5 Docker 플러그인** | `apps/control/src/plugins/docker/{plugin.json,server.ts}`, `apps/web/src/plugins/docker/web.tsx` | `docker-*.ts`(import만), main.ts | 진입점이 기존 서비스로 legacyRoutes 등록, 호스트 테스트 하네스에서 통과 | `tests/integration/plugin-docker.test.ts` |
| **W6 agent-update 플러그인** | `apps/control/src/plugins/agent-update/{plugin.json,server.ts,tool.ts}`, `apps/web/src/plugins/agent-update/{web.tsx,panel.tsx}` | `package-update.ts`(import만), `scripts/agentos-cli/update.ts` | `agentos_update` status/check/download, installMethod별 안내 | `tests/integration/plugin-agent-update.test.ts` |
| **W7 Vault 메모리 파사드** | `apps/control/src/memory-facade.ts`(공급자 0/1개, 폴백, record/search 위임) | `native-memory.ts`(타입 import만) | 공급자 없음/있음/교체 거부 | `tests/integration/memory-facade.test.ts` |
| **W8 Agent Vault 플러그인** | `apps/control/src/plugins/agent-vault/{plugin.json,server.ts}`, `apps/web/src/plugins/agent-vault/web.tsx` | `agent-vault-*.ts`(import만) | 진입점이 서비스·라우트·dream·도구·provideMemory 등록 | `tests/integration/plugin-agent-vault.test.ts` |
| **W9 agent-upgrade 플러그인** | `apps/control/src/plugins/agent-upgrade/{plugin.json,server.ts}`, `apps/web/src/plugins/agent-upgrade/web.tsx` | `upgrade*.ts`, `source-dev.ts`(import만) | dev 아님 → 로드 안 함, dev → 도구·라우트 등록 | `tests/integration/plugin-agent-upgrade.test.ts` |
| **W10 guest 안전** | guest-safety.md §8의 파일(`run-policy.ts`, `output-guard.ts`, `taint.ts`, 샘플 세트) | `native-agent.ts`, 채널 파일 | 정책 함수·가드 단위 통과 | guest-safety.md §7 |
| **W11 설정 빈칸 채우기** | settings-everywhere.md §5의 `*-setting-rows.ts` 신규 파일들 | `agentos-settings.ts` | 각 행 파일의 read/parse/write 테스트 | 행별 단위 |
| **W12 스킬** | `apps/control/src/plugin-dev-skill/**`(이번에 작성), 템플릿 | `library.ts`, `skill-workshop.ts` | 템플릿 매니페스트가 W1 스키마로 통과 | `plugin.test.ts`에 템플릿 검사 추가 |
| **I1 통합: 코어 연결** | `main.ts`(호스트 생성·`registerPluginRoutes`·레지스트리 활성), `agent-route-policy.ts`(플러그인 표 조회 + `/api/plugins` 행), `agentos-settings.ts`(플러그인 행·`plugins.<id>.enabled`·`dev.enabled`), `agentos-settings-tool.ts`(설치 → 등록식), `native-agent.ts`(ToolRegistry·risk 강제·memory 파사드) | — | 빈 레지스트리로 기존 전체 테스트 통과 | 전체 vitest, route inventory |
| **I2 통합: 웹** | `web-desktop-context.tsx`, `web-desktop-apps.ts`, `app-routes.tsx`, `control-panel-items.tsx`, `shared-desktop.ts`, `ui-window-audit-fixtures.ts` | — | 플러그인 앱이 런처·Dock·공유 데스크톱에 보임, 기존 창 동일 | ui-window-audit, shared-desktop 테스트 |
| **I3 통합: 이관** | main.ts에서 Docker → agent-update → Vault → upgrade 생성 코드를 레지스트리 항목으로 하나씩 교체(각각 별도 업그레이드) | — | §8 각 검증 | §8 |
| **I4 통합: CLI/TUI·패키지** | `scripts/agentos-cli/args.ts`, `scripts/agentos.ts`, `tui-screens.ts`(플러그인 화면), `scripts/build-npm-package.ts`(devOnlyPlugins), `apps/web/vite.config.ts` | — | `agentos plugins …` 동작, npm 패키지에 dev 플러그인 없음 | `agentos-cli.test.ts`, `npm-package.test.ts` |

병렬 가능: W1 → (W2, W3, W4, W7, W10, W11, W12 동시) → (W5, W6, W8, W9 동시; W2·W3·W7 결과 필요) → I1 → I2 → I3(플러그인별 순차) → I4.
