---
name: agentos-plugin-dev
description: AgentOS 앱 플러그인(agentos-plugin/1) 만들기 — 요구 정리, plugin.json 매니페스트, 서버·웹·도구·설정 진입점, 권한(capability) 선언, 로컬 테스트, 패키징, 설치 요청까지의 절차. 아직 구현 전인 API는 docs/plugins.md 설계 기준.
---

# AgentOS 플러그인 만들기

> **설계 단계 안내.** 플러그인 호스트(`plugin-host.ts`, `PluginContext`, `/api/plugins`, `agentos plugins …`, 매니페스트 스키마
> `packages/contracts/src/plugin.ts`)는 **아직 구현되지 않았습니다**(docs/plugins.md §11 구현 계획 W1~W4, I1~I4). 아래에서
> "(설계)"라고 표시한 것은 docs/plugins.md 기준의 계약입니다. 작업 전에 저장소에 그 파일들이 실제로 있는지 먼저 확인하고
> (`ls apps/control/src/plugin-host.ts packages/contracts/src/plugin.ts`), 없으면 그 사실을 요청자에게 말한 뒤 (a) 플러그인 호스트
> 구현부터 하거나 (b) 매니페스트·진입점 초안만 만들어 두고 테스트는 "호스트 구현 후"로 남기세요. 없는 API를 있는 것처럼 보고하지 마세요.

이 스킬은 "에이전트 확장 묶음"(Library 마켓플레이스의 Claude Code/Codex plugin)이 아니라 **AgentOS 앱 플러그인**(웹 앱 창 + 서버 라우트 +
에이전트 도구 + 설정 + 스킬을 묶은 것)을 만드는 절차입니다.

## 0. 먼저 정할 것 (요청자에게 확인)

1. **first-party인가 third-party인가.**
   - first-party: AgentOS 저장소 안(`apps/control/src/plugins/<id>/`, `apps/web/src/plugins/<id>/`)에 넣고 릴리스와 함께 배포.
     저장소를 바꾸므로 **개발 환경**(소스 설치 + `.agentos-dev` 표식, docs/plugins.md §7.1)에서 `agentos_upgrade`(prepare → 편집 → plan → propose)로만 반영되고, 소유자가 승인해야 합니다.
   - third-party: 저장소 밖 폴더에서 만들어 패키지(tgz)로 설치. 서버 코드는 별도 프로세스, 웹은 sandbox iframe(Phase 6 — 설계).
2. **앱 창이 필요한가**(런처에 보이는 화면), **에이전트 도구가 필요한가**, **설정이 필요한가**, **비밀(API 키)이 필요한가**.
3. **무엇에 접근하나** → capability 목록(§3). 필요 없는 권한은 넣지 않습니다.
4. 이름: 플러그인 id는 `^[a-z][a-z0-9-]{1,39}$`, 내장 앱 id(`apps/web/src/web-desktop-apps.ts`)·기존 플러그인과 겹치면 안 됩니다. 앱 id는 `plugin.<id>`, 도구 이름은 `<id>_` 접두사(하이픈은 밑줄로).

## 1. 뼈대 만들기

템플릿: 이 스킬 폴더의 `templates/`(`skill_read`가 돌려주는 경로 옆). 확장자 `.tmpl`은 저장소 `tsc`가 템플릿을 검사하지 않게 붙인 것이니 복사할 때 뗍니다.

first-party:
```
apps/control/src/plugins/<id>/plugin.json      ← templates/plugin.json
apps/control/src/plugins/<id>/icon.svg         ← templates/icon.svg
apps/control/src/plugins/<id>/server.ts        ← templates/server.ts.tmpl
apps/web/src/plugins/<id>/web.tsx              ← templates/web.tsx.tmpl   (앱 창이 있을 때)
tests/integration/plugin-<id>.test.ts          ← templates/plugin.test.ts.tmpl
```
third-party(설계): `<작업 폴더>/<id>/{plugin.json, server/index.mjs, ui/index.html, skills/…}`.

## 2. 매니페스트 `plugin.json` 쓰기

- 첫 키는 `"format":"agentos-plugin/1"`. 필수: `id`, `name`, `version`(semver), `publisher`(first-party는 `"agentos"`), `engines.agentos`(semver 범위), `capabilities`.
- `apps[]`: `id`, `title`, `icon`(32×32 viewBox SVG, `currentColor`만, 외부 참조 금지; 템플릿 `templates/icon.svg`), `group`(작업|시스템|자료|플러그인), `path`(**새 플러그인은 `/apps/<id>` 아래만**), `width`/`height`(다른 앱처럼 900~1300 × 700~820), `launcher`, `summary`(한국어 한 문장).
- `routes[]`: `method`, 플러그인 안 상대 `path`(`/status`), `agent`(생략 = `deny`). 실제 경로는 `/api/plugins/<id>/status`. **에이전트가 HTTP로 플러그인을 부르게 하지 말고 도구를 만드세요**(third-party는 `allow` 불가).
- `tools[]`: `name`, `roles`(main/coding/task), `risk`(`read`|`write-own`|`write`|`exec`|`network`|`admin`) — risk가 guest·member에게 도구를 줄지 정합니다(docs/guest-safety.md §3). 낮게 속이지 마세요: 외부로 보내면 `network`, 파일을 바꾸면 `write`.
- `settings[]`: `key`(플러그인 안 상대), `type`(boolean|enum|integer|number|string|json), 범위, `default`, `who`(manager|owner), `level`(normal|confirm|approval), `description`(한국어). 키는 `plugins.<id>.<key>`로 카탈로그에 붙어 웹·TUI·`agentos_settings`에 자동으로 나옵니다(docs/settings-everywhere.md).
- `secrets[]`: 키 이름과 라벨만. 값은 웹 입력·CLI 파일 입력으로만 들어가고, 화면·도구에는 "설정됨/없음"만 보입니다.
- `skills[]`: 플러그인과 함께 쓰는 SKILL.md 폴더.
- `dev`: 개발 환경 전용 기능이면 true. `installMethods`: 특정 설치 방식에서만 의미가 있으면(예: npm 업데이트 → `["npm"]`).
- 한도(설계): 매니페스트 64KB, 앱 8, 라우트 64, 도구 16, 설정 64, 스킬 8.

## 3. 권한(capability) 선언

필요한 것만, 가장 좁게.

| 필요 | capability |
|---|---|
| 라우트 | `routes` |
| 에이전트 도구 | `agent.tools` |
| 자기 설정·비밀 | `settings.own`, `secrets.own` |
| 자기 데이터 폴더 `<home>/plugin-data/<id>` | `fs.data` |
| 그 밖 경로 | `fs.read:<root>` / `fs.write:<root>` (예 `fs.read:home/Documents/notes`). `<home>/private`는 어떤 경우에도 불가 |
| 외부 HTTPS | `net.outbound:<host>` (호스트마다) |
| 자식 프로세스 | `process.spawn:<program>` |
| 호스트 Docker | `docker` |
| 자동화 이벤트 | `events.publish:<pattern>`, `events.subscribe:<pattern>` |

쓰면 안 되는 것(third-party 금지, first-party도 특정 플러그인만): `agent.memory-provider`, `restart`, `dev`, `host-bridge:*`(소유자 승인 카드 필요).
모델 자격 증명·채널 토큰·소유자 비밀번호는 어떤 capability로도 읽을 수 없습니다. 필요하면 소유자에게 플러그인 비밀로 따로 넣어 달라고 하세요.

## 4. 서버 진입점 (설계 API)

`server.ts`는 `definePlugin({activate(ctx){…}, deactivate(){…}})`를 기본 내보내기로 합니다. `ctx`(docs/plugins.md §5.1 `PluginContext`):

- `ctx.routes`: `/api/plugins/<id>` 스코프의 Fastify 인스턴스. 매니페스트에 선언한 메서드·경로만 등록(선언 밖이면 플러그인이 `failed`).
  모든 핸들러 첫 줄에서 `await ctx.owner(request,{mutation})`(GET은 `mutation:false`, 변경은 true = CSRF 확인). 입력은 zod로 검증하고 오류는 `new AppError(code,message,status)`.
- `ctx.store`: 비밀·작은 상태(`plugin.<id>.*` 이름만). `ctx.dataDir`: 큰 데이터.
- `ctx.settings.read(key)` / `onChange(key,fn)`: 자기 설정.
- `ctx.agent.addTools(run=>[…])`: 매니페스트에 선언한 이름만. 각 도구는 `executionMode`, zod 파라미터(**평평한 객체**: 프로바이더가 최상위 속성만 유지 — `agentos-settings-tool.ts:14` 주석과 같은 이유), 결과는 짧은 텍스트. 요청자 권한은 코어가 강제하지만, 위험한 동작은 도구 안에서도 `run.authority()`로 다시 확인하세요(`remote-vm-tool.ts:38-45` 패턴).
- `ctx.agent.addGuide(role=>…)`: 시스템 프롬프트에 붙일 한두 문장(영어 권장, 1KB 이하). 도구 설명과 같은 내용을 반복하지 마세요.
- `ctx.timers.every(ms,fn)`, `ctx.events`, `ctx.audit`, `ctx.onClose`.
- `activate`는 10초 안에 끝나야 합니다(긴 초기화는 타이머로 미룸). 예외를 던지면 그 플러그인만 `failed`가 되고 Control은 계속 돕니다 — 그래도 일부러 던지지 말고 상태를 `ctx.log`로 남기세요.
- 지켜야 할 저장소 규칙(first-party): TypeScript ESM, 상대 import에 `.ts` 확장자, 주변 파일과 같은 조밀한 스타일, 모든 사용자 문구는 한국어, 새 파일만 만들고 공유 파일(`main.ts`, `agent-route-policy.ts`, `web-desktop-apps.ts`, `agentos-settings.ts`, `native-agent.ts`)은 건드리지 않음 — 플러그인 레지스트리(`apps/control/src/plugins/registry.ts`, `apps/web/src/plugins/registry.ts`)에 한 줄 추가하는 것만 예외(설계).

## 5. 웹 진입점 (first-party, 설계)

`apps/web/src/plugins/<id>/web.tsx`:
```tsx
export const apps={'<app id>':MyPage};          // 매니페스트 apps[].id → 컴포넌트
export const controlPanel={'<tile id>':MySettings}; // 선택
export const icons={'<app id>':<svg viewBox="0 0 32 32">…</svg>};
```
- 데이터는 `api('/api/plugins/<id>/…')`(`apps/web/src/api.ts`)와 `@tanstack/react-query`로. 다른 앱의 CSS 클래스를 빌리지 말고 `<id>.css`를 만드세요.
- 웹이 GET하는 모든 경로는 창 감사 픽스처가 필요합니다: `tests/integration/ui-window-audit-fixtures.ts`(공유 파일 — 통합 단계에서 추가하도록 최종 보고에 적기).
- 창 크기에서 잘림·겹침이 없는지: 작은 폭(창 최소)과 기본 폭 두 가지로 확인.
- third-party(설계): `ui/index.html`을 sandbox iframe으로 띄우고 `window.parent.postMessage({type:'agentos.request',path,method,body})` 브리지로만 API를 부릅니다. 외부 스크립트·폰트 로드 금지(CSP).

## 6. 설정·비밀

- 설정은 매니페스트에만 선언하면 웹(제어판 → AgentOS 설정), TUI(`agentos settings`), 채팅(`agentos_settings`)에 자동으로 나옵니다. 화면을 따로 만들 필요가 없고, 만들더라도 저장은 같은 키로.
- 보안 등급: 접근·노출·비용을 넓히는 값은 `level:"approval"`(소유자 승인 카드), 누군가를 잠그거나 작업을 멈추는 값은 `"confirm"`. 값에 따라 다르면 서버에서 `level(value,current)` 함수로(설계).
- 비밀 값을 로그·도구 결과·오류 메시지·이벤트에 넣지 마세요.

## 7. 로컬 테스트

1. 매니페스트 검사(설계): `pnpm exec tsx scripts/agentos.ts plugins validate <경로>` 또는 `PluginManifest.parse()`를 부르는 테스트.
2. 타입 검사: 저장소 루트에서 `pnpm exec tsc --noEmit -p tsconfig.json`(전체, 몇 초).
3. 단위·통합 테스트: `pnpm exec vitest run tests/integration/plugin-<id>.test.ts` — 템플릿은 Fastify `inject`로 라우트를, 가짜 런 컨텍스트로 도구를 검사합니다. 꼭 넣을 것:
   - 소유자 아닌 요청·에이전트 자격 요청 → 403(`ctx.owner`).
   - 플러그인 비활성 → 404 `plugin_disabled`, 도구 목록에서 빠짐.
   - 도구 risk에 맞게 guest/member 런에서 빠지는지.
   - 잘못된 입력 → 422.
4. 정책 인벤토리: `pnpm exec vitest run tests/integration/agent-route-inventory.test.ts tests/integration/agent-route-coverage.test.ts`.
5. 웹: `pnpm exec vitest run tests/integration/ui-window-audit.test.ts`(창 감사; unmocked 경로가 없어야 함).
6. 돌리지 못한 테스트(DB·Docker·브라우저가 필요한 것)는 "돌리지 못함"이라고 보고하세요. 통과했다고 쓰지 마세요.

## 8. 패키징

- **first-party**: 따로 패키징하지 않습니다. `agentos_upgrade` `plan`으로 바뀐 파일 목록을 보고 `propose`로 소유자에게 제안합니다. 한 번의 제안은 파일당 diff 64KB 이하, 200파일 이하, `package.json`·lockfile·기존 마이그레이션 변경 불가(docs/plugins.md §3.7). 크면 나눠서 제안하세요(예: 서버 → 웹 → 레지스트리 연결).
- **third-party**(설계): 서버 코드를 단일 ESM으로 번들(`server/index.mjs`), `integrity.files`에 모든 파일의 sha256을 채움(설계 명령 `agentos plugins pack <폴더>`가 계산), 심볼릭 링크·숨김 파일·`node_modules`·비밀 파일(키·`.npmrc`·`.env`) 없음을 확인하고 `<id>-<version>.agentos-plugin.tgz`로 묶습니다. 선택: 게시자 ed25519 서명.

## 9. 설치 요청

- 에이전트는 플러그인을 **직접 설치·활성화하지 않습니다.** 설치는 코드 실행이므로 소유자 승인 대상입니다.
- first-party: 업그레이드 제안이 승인·적용되면 플러그인은 기본 활성(또는 매니페스트 기본값). 켜기/끄기는 `agentos_settings set plugins.<id>.enabled`(소유자 전용, 확인 필요 — 설계).
- third-party(설계): `agentos_plugins request_install {source, reason}` → 소유자에게 권한 목록·매니페스트 해시 12자가 적힌 승인 카드 → 승인 후 Control이 설치. 권한이 늘어나는 업데이트도 다시 승인.
- 최종 보고에 쓸 것: 만든/바꾼 파일과 이유, 선언한 capability와 각각 왜 필요한지, 도구별 risk, 설정·비밀 목록, 돌린 명령과 결과, 돌리지 못한 검증, 소유자가 할 일(승인, 비밀 입력, 통합 단계의 공유 파일 변경, 재시작 필요 여부).
