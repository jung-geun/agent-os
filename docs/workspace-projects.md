# 작업 폴더 프로젝트 (workspace project spine)

폴더·채팅 채널·대화를 **프로젝트**에 묶는 뼈대와 이를 쓰는 터미널·웹 채팅 목록. 파일 올리기와 git 전송의 계약은 §7에,
소유자의 웹 채팅 왼쪽 목록은 §8에 적는다.

| 무엇 | 어디 |
|---|---|
| 계약(스키마·어댑터 인터페이스) | `packages/contracts/src/workspace-projects.ts` |
| 서비스 | `apps/control/src/workspace-projects.ts` (`WorkspaceProjectService`) |
| 컴퓨터 ID·폴더 정규화 | `apps/control/src/workspace-host.ts` |
| CLI 경로 | `apps/control/src/cli-workspace-routes.ts` |
| 터미널 쪽 함수 | `scripts/agentos-cli/workspace-project.ts` (`startupWorkspace`) |
| 표 | `packages/db/migrations/0064_workspace_projects.sql` |
| 시험 | `tests/integration/workspace-projects.test.ts` |

## 1. 원칙

1. **프로젝트는 기존 `projects` 행이다.** 새 종류를 만들지 않는다. 새 폴더의 프로젝트도 `ProjectService.create`로 만들어서
   오케스트레이터 대화, 볼트 프로젝트, 할 일, 비용이 그대로 붙는다.
2. **프로젝트의 정체는 `projects.id`다. 대화가 아니다.** 프로젝트에는 오케스트레이터 대화 하나(`projects.session_id`)와 그 밖의
   대화 여럿(`project_sessions`)이 있다. 대화를 지워도 프로젝트는 남는다.
3. **첫 채널 연결에는 같은 이름을 확인한다.** 대소문자·공백·하이픈·밑줄을 무시한 이름으로 기존 프로젝트와 등록된 작업 폴더를 찾는다.
   후보가 하나이고 다른 채널이 쓰지 않을 때만 연결한다. 이후에는 채널 ID로 찾는다. 폴더 연결 자체는 여전히 (컴퓨터 ID, 경로)를 쓴다.
4. **기존 기록은 옮기지 않는다.** 마이그레이션은 표 네 개를 더할 뿐이고 `projects`, `native_sessions`, 실행 기록은 손대지 않는다.
   기존 콘솔 대화를 실제 프로젝트에 넣는 `adopt`도 `project_sessions`에 한 줄을 더할 뿐이다. 웹 목록 정리는 별도다(§8).
5. `native_sessions.project_id`는 **쓰지 않는다.** 이 열은 모든 세대의 코드에서 "오케스트레이터의 대화 나무"를 뜻한다(프롬프트,
   비용, 할 일). 그 뜻을 그대로 둔다.

## 2. 폴더 → 프로젝트

**작업 폴더(workspace)** = 컴퓨터 한 대의 폴더 하나. 키는 `(host_id, root)`이고 표에서 유일하다.

- `host_id`: `h-` + 32자리 16진수. 운영체제의 기기 ID(macOS `IOPlatformUUID`, Linux `/etc/machine-id`, Windows `MachineGuid`)를
  해시한 값이라 호스트 이름을 바꿔도 같다. 기기 ID를 못 읽으면 MAC 주소와 호스트 이름을 쓴다(이 경우 이름을 바꾸면 새 컴퓨터가
  된다). `AGENTOS_HOST_ID`(같은 형식)로 덮어쓸 수 있다: 이미지의 기기 ID를 물려받는 컨테이너, 그리고 시험용.
- `root`: 심볼릭 링크를 푼 경로. 폴더가 git 저장소 안이면 **주 저장소의 루트**다. 하위 폴더, 링크로 들어온 경로, `git worktree`로
  만든 연결 작업 폴더가 모두 같은 작업 폴더가 된다. 서브모듈은 자기 저장소다. 저장소가 아니면 폴더 자신이다.
  git은 실행하지 않고 `.git` 항목만 읽는다.

`resolve`(폴더를 받아 무엇인지 답함)의 결과는 넷 중 하나다.

| 상태 | 뜻 | 만들어지는 것 |
|---|---|---|
| `neutral` | 프로젝트가 아닌 자리: 홈(`home`), 파일 시스템 루트(`root`), AgentOS 비공개 폴더(`protected`), 프로젝트 기능 꺼짐(`disabled`), 에이전트가 쓸 수 없는 폴더(`restricted`) | 없음 |
| `bound` | 이 폴더의 프로젝트. `created`가 참이면 이번 호출이 만들었다. `sessions`는 **이 폴더에서 시작한** 이 프로젝트의 대화, 최근 순 | 처음 한 번만 프로젝트와 작업 폴더 |
| `ambiguous` | 이 폴더를 작업 폴더로 쓰는 기존 프로젝트가 여럿. 아무것도 고르지 않는다 | 없음 |
| `unbound` | 연결된 것이 없고 만들지도 않았다(`create:false`, 또는 다른 컴퓨터의 폴더) | 없음 |

순서:

1. 홈과 루트는 중립이다. 홈 폴더 자체가 저장소(dotfiles)여도 홈은 프로젝트가 아니고, 홈 아래 폴더는 "홈 저장소"가 아니라 자기
   폴더로 본다.
2. `(host_id, root)`에 연결된 프로젝트가 있으면 그것.
3. Control과 다른 컴퓨터의 폴더면 `unbound`. 아래 §2.1.
4. 작업 폴더(`work_dir`)가 이 루트로 풀리는 기존 프로젝트(보관된 것 제외)가 **하나**면 그것에 연결한다(기존 프로젝트 재사용).
   여럿이면 `ambiguous`.
5. 없고 `create`가 참이면 폴더 이름으로 프로젝트를 만든다.

**멱등**: 같은 폴더를 몇 번, 동시에 몇 군데서 물어도 프로젝트는 하나다. 한 프로세스 안에서는 키별로 줄을 세우고, 프로세스 사이는
`project_workspaces`의 claim 행으로 막는다(먼저 넣은 쪽이 만들고 나머지는 기다린다. 만들다 죽은 claim은 60초 뒤 넘겨받는다).

`link`는 소유자가 고른 프로젝트에 폴더를 연결한다(`ambiguous`와 원격 폴더용). 같은 연결을 다시 하면 그대로고, 이미 다른
프로젝트의 폴더면 409로 거절한다. 조용히 옮기지 않는다.

### 2.1 다른 컴퓨터의 터미널

클라이언트가 보낸 `hostId`가 Control의 것과 다르면 그 경로는 **글자일 뿐**이다. Control은 그 경로를 자기 파일 시스템에서 읽거나
만들지 않는다. 같은 경로가 Control에 우연히 있어도 다른 작업 폴더다(`onControl:false`).

- 자동으로 프로젝트를 만들지 않는다. 소유자가 `link`로 기존 프로젝트에 연결해야 `bound`가 된다.
- 그 작업 폴더에서 시작한 대화의 체크아웃은 `none`이다. 워크트리를 계획하지 않고, 올린 파일을 쓸 경로도 없다(`checkoutPath:null`).
- 홈·루트 판정은 클라이언트가 보낸 `home`과 경로 모양으로만 한다. 저장소 루트는 클라이언트가 찾아 보낸 `gitRoot`를 쓴다.

## 3. 대화

`project_sessions` 한 줄이 "이 대화는 이 프로젝트의 것"이다. 출처는 셋 중 하나다: 작업 폴더(`workspace`), 채널의 스레드(`origin`),
둘 다 아님(`project`).

| 동작 | 서비스 | 내용 |
|---|---|---|
| 목록 | `sessions(project, viewer, {workspaceId})` | 읽는 쪽이 볼 수 있는 대화, 최근 순, 최대 200개. 오케스트레이터 대화는 넣지 않는다 |
| 만들기 | `createSession(project, {workspaceId, title, harness, key})` | 보통의 콘솔 대화를 만들고 프로젝트 것으로 적는다. 같은 `key`로 다시 부르면 같은 대화(재시도) |
| 다시 열기 | `resume(sessionId, {harness, leaseSeconds}, viewer)` | 마지막 사용 시각과 하니스를 적고, 폴더 점유를 갱신한다 |
| 놓기 | `release(sessionId)` | 폴더 점유를 푼다(터미널이 대화를 떠날 때) |
| 넣기 | `adopt(project, sessionId)` | 어느 프로젝트에도 속하지 않은 기존 콘솔 대화를 기록째 프로젝트에 넣는다. 오케스트레이터 대화, 하위 대화, 다른 프로젝트의 대화는 거절 |

**마지막 하니스**: 대화마다 마지막으로 쓴 하니스 ID(`native`, `claude-code`, `codex` …)를 적는다. 프로젝트의 `lastHarness`와
`lastSessionId`는 읽는 쪽이 볼 수 있는 대화 가운데 가장 최근 것이다. 이 값은 알려 줄 뿐이고, 어느 대화에 붙을지는 고르지 않는다.

### 3.1 동시에 여는 대화의 격리

같은 작업 폴더에서 대화 둘이 같은 파일을 고치지 않도록, 대화마다 **체크아웃**을 정한다.

| 체크아웃 | 언제 |
|---|---|
| `root` | 폴더 루트를 쥔 다른 대화가 없을 때. 점유는 기본 600초(최대 3600초)이고 `resume`으로 갱신한다. 실행이 대기·진행 중이면 시간이 지나도 쥔 것으로 본다 |
| `worktree` | 다른 대화가 루트를 쥐고 있고 폴더가 git 저장소일 때. 경로 `<worktreeRoot>/<프로젝트 slug>/<대화 ID 앞 12자>`, 브랜치 `agentos/session-<같은 12자>`, 기준 `HEAD`. 한 번 받으면 그대로 유지한다 |
| `root` + `shared:true` | 다른 대화가 쥐고 있는데 저장소가 아닐 때. 격리할 수 없으므로 `heldBy`와 함께 알린다. 부르는 쪽이 경고해야 한다 |
| `none` | Control에 폴더가 없는 대화(채널 대화, 원격 작업 폴더) |

판정과 기록은 한 트랜잭션 안에서 하고 작업 폴더별로 줄을 세우므로, 동시에 셋을 만들면 하나가 루트, 둘이 워크트리를 받는다.
루트를 쥐었던 대화가 놓은 뒤 다른 대화가 쥔 사이에 돌아오면 워크트리로 옮기고 `moved:true`로 알린다.

워크트리를 실제로 만드는 일은 git 어댑터의 몫이다(§7.3). 어댑터가 없으면 상태가 `planned`로 남고, 실패하면 `failed`다.
**웹에서 시작한 네이티브 대화**에는 Control git 어댑터가 연결되어 있다(§8). 다른 대화는 운영에서 `planned`까지만 간다.

## 4. 채팅 채널(출처)

채널 하나의 정체는 ID 네 개다: `platform`(discord, slack), `connectorId`(메시지가 들어온 봇: Discord 애플리케이션 ID, Slack 앱 ID),
`teamId`(Discord 서버, Slack 워크스페이스), `channelId`. 각각 영숫자와 `._-` 1~40자.

```
stableKey = <platform>:<connector>:<team>:<channel>      예) slack:A0APP:T0ONE:C0GENERAL
```

- Slack 채널 ID는 워크스페이스 안에서만 유일하므로 `teamId`가 키에 들어간다. 봇이 둘이면 같은 채널도 출처가 둘이다.
- 이름과 표시 문구(`label`)는 보여 주기만 한다.
- 채널 하나는 한 번에 한 프로젝트만 섬긴다. 다른 프로젝트에 허용된 채널을 또 허용하면 409.

**허용은 지속된다.** `authorize`로 허용하면 `revoke`할 때까지 유지되고, 해제한 줄도 지우지 않는다. 다시 허용하면 같은 출처가
되살아나 그 스레드의 대화가 그대로 이어진다. 출처는 프로젝트 안의 **채널 묶음**(`project_channel_groups`, 기본 `default`)에 속한다.

**스레드와 대화**: `openThread(address, threadId)`는 (출처, 스레드)마다 대화 하나를 찾거나 만든다. 한 번 정해지면 바뀌지 않는다.
`threadId`가 빈 문자열이면 채널 자체다. 새로 만든 대화의 `external_ref`는 `origin:<stableKey>#<thread>`라서 다른 봇이나 다른
워크스페이스의 같은 ID와 겹치지 않는다.

### 4.1 공개 범위(출처별)

소유자(터미널·웹)는 모든 대화를 본다. 채널은 허용된 프로젝트의 대화만, 대화를 만든 출처의 `visibility`에 따라 본다.

| `visibility` | 그 출처에서 시작한 대화를 볼 수 있는 채널 |
|---|---|
| `origin` (기본) | 그 채널뿐 |
| `group` | 같은 묶음의 채널 |
| `project` | 프로젝트에 허용된 모든 채널 |

- 터미널(작업 폴더)에서 시작한 대화는 소유자의 것이다. 어떤 채널에도 보이지 않는다.
- 다른 프로젝트의 대화는 `project` 범위여도 보이지 않는다.
- 허용되지 않은(또는 해제된) 채널이 읽으면 403(`origin_not_authorized`). 볼 수 없는 대화를 `resume`하면 404이고, 있는지 없는지
  알려 주지 않는다.
- 채널의 `resume`은 체크아웃을 바꾸지 않는다.

### 4.2 기존 연결 넘겨받기

- **Discord**: 이전부터 프로젝트에 연결된 채널(`projects.discord_guild_id` + `discord_channel_id`)은 처음 조회될 때 한 번, ID로
  넘겨받는다(`legacy:true`, 범위 `origin`, 묶음 `default`). 처음 보여 준 봇의 것이 되고 다른 봇은 물려받지 않는다. 해제한 뒤에는
  다시 넘겨받지 않는다. 그 채널 자체의 대화는 전과 같이 프로젝트의 오케스트레이터 대화다(`orchestrator:true`).
- **연결기가 이미 가진 대화**: `openThread`에 연결기의 참조(`externalRef`)를 주면, 그 참조로 이미 있는 대화가 기록째 그 스레드의
  대화가 된다.
- **Slack**: `authorize`에 `adoptExisting:true`를 주면 그 채널에서 이미 하던 대화(`slack:<채널>[:<스레드>]`)를 기록째 넣는다.
  기본은 넣지 않는다. 다른 채널과 DM의 대화는 건드리지 않는다.

## 5. 터미널

`scripts/agentos-cli/workspace-project.ts`의 `startupWorkspace(client, options)`가 TUI가 시작할 때 부르는 함수다.

```ts
const here=await startupWorkspace(client);            // options: {cwd, home, env, create}
// {kind:'neutral', reason}                            홈, 루트, 없는 폴더 등: 프로젝트 없음
// {kind:'project', created, project, workspace, sessions}
// {kind:'ambiguous', root, candidates, location}      linkWorkspace(client, location, 프로젝트)로 정한다
// {kind:'unbound', root, remote, location}            다른 컴퓨터의 폴더: 연결 전
// {kind:'unavailable', reason:'old-control'|'error'}      경로가 없는 옛 Control, 또는 응답 실패
```

- **알려 줄 뿐이다.** 대화를 열거나 다시 잇거나 만들지 않는다. `sessions`는 **이 프로젝트의, 이 폴더에서 시작한** 대화뿐이다.
  다른 폴더에서 하던 작업이나 프로젝트 없는 최근 대화는 들어 있지 않다. 그러니 "마지막에 쓰던 아무 대화"에 붙을 수 없다.
- 홈·루트·없는 폴더는 Control에 묻지 않고 `neutral`로 답한다(무언가 만들어질 길이 없다).
- 옛 Control(404)과 실패는 "프로젝트 없음"과 구분해 `unavailable`으로 돌려준다. 부르는 쪽은 이전처럼 프로젝트 없이 시작하면 된다.

같은 파일에 `linkWorkspace`, `projectSessions`, `createProjectSession`, `resumeProjectSession`, `releaseProjectSession`,
`sessionLines`(목록 한 줄씩)가 있다. 명령은 둘이다.

```
agentos project here [--no-create] [--json]     지금 폴더의 프로젝트와 여기서 시작한 대화
agentos project sessions PROJECT [--json]       프로젝트의 대화 전체
```

**TUI 본체는 아직 이 함수를 부르지 않는다.** 시작할 때 어느 대화에 붙을지는 TUI 쪽 작업(`tui-agent.ts`)이 이 결과를 받아 정한다.

## 6. CLI 경로

소유자 CLI 토큰과 루프백만(`cli-routes.ts`의 `local`). 에이전트는 모두 거절(`agent-route-policy.ts`: `deny`). 본문과 응답은
계약 파일의 스키마다.

| 경로 | 본문 → 응답 |
|---|---|
| `GET /api/cli/workspace/host` | → `{hostId, hostLabel}` (Control의 컴퓨터) |
| `POST /api/cli/workspace/resolve` | `WorkspaceResolveRequest` → `WorkspaceResolution` |
| `POST /api/cli/workspace/link` | `WorkspaceLinkRequest` → `WorkspaceResolution` |
| `GET /api/cli/projects/:id/workspaces` | → `{items: ProjectWorkspace[]}` |
| `GET /api/cli/projects/:id/sessions[?workspace=]` | → `ProjectSessionList` |
| `POST /api/cli/projects/:id/sessions` | `ProjectSessionCreate` → `ProjectSessionOpened` (새로 만들면 201, 같은 `key`면 200) |
| `POST /api/cli/projects/:id/sessions/adopt` | `{sessionId, workspaceId?, harness?}` → `ProjectSessionOpened` |
| `POST /api/cli/project-sessions/:id/resume` | `ProjectSessionResume` → `ProjectSessionOpened` |
| `POST /api/cli/project-sessions/:id/release` | → `{released}` |
| `GET /api/cli/projects/:id/channels` | → `ProjectChannelGroupList` |
| `POST /api/cli/projects/:id/channels` | `OriginAuthorize` + `adoptExisting?` → `ProjectOrigin` (201) |
| `DELETE /api/cli/project-channels/:id` | → `ProjectOrigin` (해제됨) |

`:id`는 프로젝트 ID나 slug. 오류: 404 `not_found`·`workspace_not_found`(이 컴퓨터에 없는 폴더), 403 `origin_not_authorized`,
409 `conflict`·`workspace_busy`, 422 `invalid_input`.

채널 쪽 읽기(`lookupOrigin`, `openThread`, 채널 시점의 `sessions`·`resume`)는 HTTP 경로가 없다. 연결기가 서비스를 직접 부르는
자리이고, **Discord·Slack 연결기는 아직 부르지 않는다.**

## 7. 어댑터 계약

셋 다 인터페이스와 규칙만 있다. 구현은 이 작업의 범위가 아니다.

### 7.1 선택기(picker)

화면은 `WorkspacePickerSource`(`resolve`, `link`, `sessions`)만 쓴다. §6의 세 경로와 같다.

- 선택기는 정체를 스스로 정하지 않는다. 폴더 이름이나 프로젝트 이름으로 짝짓지 않고 `resolve`의 답을 그대로 보여 준다.
- 보기만 할 때는 `create:false`. 그러면 새 폴더는 `unbound`(`reason:'lookup'`)로 오고 아무것도 생기지 않는다.
- `ambiguous`면 `candidates`를 보여 주고 소유자가 고른 것을 `link`한다. 409는 "이미 다른 프로젝트의 폴더"다.
- `onControl:false`인 작업 폴더의 `root`는 다른 컴퓨터의 경로다. Control에서 열거나 탐색할 수 있는 것처럼 보여 주면 안 된다.
- 대화 목록의 `checkout`으로 "워크트리", "폴더 공유 중(`shared`)"을 표시한다.

### 7.2 올리기(upload)

`uploadScope(sessionId)` → `UploadScope {projectId, sessionId, workspaceId, originId, checkoutPath}`. 프로젝트 대화가 아니면 `null`.

- 뼈대는 파일이 **어디에 속하는지**만 말한다. 저장과 전송은 어댑터가 한다.
- `checkoutPath`가 `null`이면 Control에 그 대화의 폴더가 없다(원격 작업 폴더, 채널 대화, 아직 `ready`가 아닌 워크트리). 어댑터는
  자기 저장소에 두어야 하고, 클라이언트가 말한 경로에 써서는 안 된다.
- 경로가 있으면 그 대화의 체크아웃(루트 또는 `ready` 워크트리)이다. 다른 대화의 워크트리에 쓰지 않는다.
- 누가 올릴 수 있는지는 §4.1과 같은 규칙으로 어댑터가 확인한다. `originId`가 있는 대화의 파일은 그 출처의 범위를 넘지 않는다.

### 7.3 git

`WorkspaceGitAdapter.ensureWorktree(plan: WorktreePlan) → {path, branch}`.

- `plan`은 `{sessionId, workspaceId, root, path, branch, base}`이고 작업 폴더와 대화에서 정해진다. 누가 계획해도 같은 값이다
  (`worktreeBranch(sessionId)`).
- 데이터베이스 트랜잭션 **밖**에서 불린다.
- 멱등이어야 한다. 같은 계획을 다시 주면 같은 워크트리를 돌려준다.
- 루트의 작업 트리와 인덱스를 건드리면 안 된다.
- 성공하면 `ready`, 예외를 던지면 `failed`로 적힌다. `failed`는 자동으로 다시 시도하지 않는다.
- 원격 작업 폴더(`onControl:false`)에는 불리지 않는다. 원격 저장소의 전송·동기화는 이 계약에 없다.

## 8. 표와 호환

마이그레이션 `0064_workspace_projects.sql`은 `expand`(더하기만)다.

| 표 | 내용 |
|---|---|
| `project_workspaces` | `(host_id, root)` 유일. `project_id`는 만드는 동안만 비어 있다(`claim`) |
| `project_channel_groups` | 프로젝트별 채널 묶음, `(project_id, name)` 유일 |
| `project_origins` | 허용한 채널. 해제되지 않은 줄은 `stable_key`가 유일 |
| `project_sessions` | 대화 ↔ 프로젝트, 출처, 하니스, 체크아웃, 점유 시각. `(origin_id, thread_id)` 유일 |

옛 Control은 이 표들을 읽지 않는다. 옛 코드가 대화나 프로젝트를 지우면 `ON DELETE CASCADE`로 딸린 줄도 지워진다.

## 9. 아직 없는 것

- TUI 본체가 `startupWorkspace`를 부르는 것(§5).
- Discord·Slack 연결기가 `lookupOrigin`·`openThread`를 부르는 것(§6). 지금은 채널을 CLI 경로로 허용해도 메시지 흐름은 전과 같다.
- git 어댑터(§7.3), 올리기 어댑터(§7.2), 웹 선택기(§7.1).
- 워크트리 정리(대화를 지운 뒤 남는 워크트리와 브랜치).


## 8. 웹 채팅의 프로젝트 목록 (v0.1.58)

에이전트 채팅 왼쪽의 **프로젝트**에는 보관하지 않은 프로젝트(일시정지 포함)가 나온다. 안에는 오케스트레이터와 대화가 최근 순으로 나오고,
작업 중이거나 답을 기다리는 대화가 있으면 프로젝트에 점이 붙는다. 오케스트레이터는 폴더 아이콘과 이름표로 알아볼 수 있다.
최근 다섯 개 다음은 **더 보기**로 열고, 접기는 브라우저에 기억한다. 하위 에이전트는 부모 대화 아래에만 나온다.

웹 콘솔에서 **새 프로젝트**를 만들면 AgentOS가 작업 공간 아래 `projects/<프로젝트 ID>`에 빈 작업 폴더를 만든다.
기존 프로젝트의 폴더는 그대로이며, 만든 뒤 폴더를 올리는 방법은 [프로젝트에 폴더 올리기](project-import.md)를 참고한다.

### 표시 소속과 실행 소속은 별개

`project_sessions`는 작업 폴더·하니스·체크아웃과 채널의 `sessions`/`resume` 권한을 담는다. Discord나 자동화 대화를 이 표에
넣거나 옮기면 실제 실행 소속을 바꾸고 채널 권한 판단에도 영향을 줄 수 있다. 그래서 `adopt`의 범위를 넓히지 않는다.
소유자의 웹 목록에서만 쓰는 `project_sidebar_groups`를 따로 둔다(`0073_project_sidebar_groups.sql`, `-- aos:compat expand`).

- 오케스트레이터는 `projects.session_id`로 표시한다. 다른 대화는 표시 행이 없으면 `project_sessions`의 실제 프로젝트에 표시한다.
- **이 대화로 프로젝트 만들기…**는 새 프로젝트를 만들고 현재 대화를 그 아래에 표시한다. 보관된 대화·하위 대화·오케스트레이터에는 사용할 수 없다.
- **프로젝트로 옮기기**는 표시 프로젝트를 지정하고, **프로젝트에서 빼기**는 그 값을 `NULL`로 만들어 기존 실제 소속도 화면에서만 숨긴다.
  같은 변경은 반복해도 한 행이며, 하위 대화와 오케스트레이터는 옮기거나 뺄 수 없다.
- 이전 대화의 기록, 모델, 권한 모드, 폴더, 체크아웃, 하니스 및 채널 공개 범위는 그대로다. 이 표를 채널·게스트·실행 쪽에서는 읽지 않는다.
- 폴더 추천은 이름이 아니라 이미 기록된 Control 작업 폴더의 연결을 쓴다. 원래 폴더 기록이 없는 대화는 추천하지 않고, 어떤 대화도 자동으로 옮기지 않는다.
- 0.1.57은 새 표를 읽지 않고 기존 스키마를 그대로 쓴다. 대화를 지우면 표시 행도 삭제된다.

### 웹 경로

모두 실제 소유자만 부른다. 쓰기는 기존 소유자 origin·CSRF 검사도 통과해야 한다.

| 경로 | 동작 |
|---|---|
| `GET /api/native-agent/sessions?background=1&projects=1` | 기존 대화 목록에 `sidebar`(프로젝트·표시 소속·추천)를 더한다. 프로젝트별 요청 없이 묶인 대화와 최근 미분류 50개를 읽는다 |
| `POST /api/projects/sidebar/resolve` `{name,cwd}` | 이 Control 컴퓨터의 폴더를 기존 `resolve`에 넘긴다. 이름은 만들 때만 쓰고, 연결된 폴더는 같은 프로젝트를 쓴다 |
| `POST /api/projects/:id/sidebar/sessions` `{key}` | `createSession`으로 네이티브 대화를 하나 열고 `project_sessions`에 기록한다. 재시도는 같은 대화다 |
| `POST /api/projects/session/:sessionId` `{name}` | 관리형 폴더가 있는 프로젝트를 만들고 기존 대화의 표시 소속만 한 트랜잭션에서 변경한다 |
| `PUT /api/projects/sidebar/sessions/:sessionId` `{projectId}` | 표시만 옮긴다. `null`이면 미분류에 둔다 |

`+`로 연 작성창은 첫 메시지 전부터 프로젝트 이름을 표시한다. 네이티브 실행은 그 대화의 원래 체크아웃을 사용한다. 폴더가 여러
프로젝트에 걸쳐 있거나 이미 다른 프로젝트에 연결되어 있으면 기존 연결을 바꾸지 않고 고른 프로젝트의 작업 폴더를 사용한다.
Control이 쓸 수 없는 폴더나 만들지 못한 워크트리로는 실행하지 않는다. 0.1.57로 돌아가면 웹 목록과 이 네이티브 체크아웃 선택 기능은
없지만, 프로젝트·대화·기록은 남는다. 보관함은 기존 목록을 그대로 사용한다.


## 9. 메신저 채널을 프로젝트로 쓰기

### 처음 연결하기

1. Discord·Slack·Telegram의 기존 연결 설정에서 사용할 채널 또는 그룹을 허용합니다. 이 일이 사용자나 채널의 기존 허용 범위를 넓히지는 않습니다.
   Discord는 서버의 텍스트·공지 채널만, Slack은 허용 목록의 공개·비공개 채널만, Telegram은 허용 목록의 그룹·슈퍼그룹만 대상입니다.
   Discord 허용 목록이 비어 있으면 등록된 사용자의 멘션이나 명령을 실제로 받은 채널만 찾습니다. 개인 메시지와 게스트 대화는 대상이 아닙니다.
2. 웹의 **프로젝트 → 메신저 채널**을 엽니다. 신규 설치와 업그레이드 모두 처음에는 **채널 이전 미리보기**만 보입니다. 만들 프로젝트,
   다시 쓸 프로젝트, 연결할 기존 대화의 제목을 확인합니다. **프로젝트 아님**으로 할 일이나 crontab 같은 채널을 뺄 수 있습니다.
   확인 전에는 프로젝트나 대화 소속을 만들지 않습니다.
3. **확인하고 연결하기**를 누르면 본 목록을 적용합니다. 그 사이 채널·대화·작업 폴더 목록이 바뀌면 다시 미리보기를 확인해야 합니다.
   이후 발견한 채널은 자동 연결합니다. 이름을 정규화했을 때 기존 프로젝트나 폴더가 하나면 다시 쓰고, 여러 후보가 있거나 이미 다른 채널이
   쓰면 멈춥니다. 충돌이 표시된 채널에는 소유자가 기존 프로젝트를 선택할 수 있습니다.

채널과 프로젝트는 이름이 아니라 안정적인 채널 ID로 연결됩니다. **프로젝트** 앱과 에이전트 채팅 왼쪽의 **프로젝트**에는 Discord 분류,
Slack 작업 공간, Telegram 그룹의 묶음이 표시됩니다. Discord 분류가 이동하거나 이름이 바뀌면 묶음도 따라갑니다. 같은 이름의 분류라도
서버나 분류 ID가 다르면 별개의 묶음입니다. 프로젝트 이름을 직접 바꾸면 그 이름을 유지합니다.

채널에서 쓰던 대화·실행·메시지는 그 자리에 남습니다. 새 소속만 `project_sessions`에 적고 원래 채널 주소와 `native_sessions.project_id`는
바꾸지 않습니다. Telegram의 주제도 같은 그룹 프로젝트 아래에 표시됩니다. **프로젝트 아님**이나 채널 삭제는 새 연결과 채널 맥락 사용을
멈추지만 프로젝트와 기존 기록은 지우지 않습니다. **이번 이전 되돌리기**는 첫 승인 묶음의 자동 연결을 풀고, 아직 쓰지 않은 새 프로젝트만
보관합니다. 자동 연결을 관리하는 웹 경로는 실제 소유자만 호출할 수 있고 에이전트 위임으로는 호출할 수 없습니다.

### 실행 설정과 이어가기

- **프로젝트 → 프로젝트 카드 → 프로젝트 설정**에서 이름, 실행 환경, 작업 폴더, Git 저장소·브랜치, 하니스, 모델과 지침을 저장합니다.
  로컬 CLI의 `agentos project settings PROJECT [설정.json]`도 같은 데이터를 읽고 씁니다. 비운 값은 기존 설정을 따릅니다.
- 로컬은 기존 폴더·권한 검사를 사용합니다. **개발 컴퓨터 (명령만)**는 등록된 호스트로 명령을 보내고, **샌드박스 (명령과 파일)**는 등록된
  작업 루트 안에서 시작합니다. 원격 접속 권한을 새로 부여하지 않습니다. Git 저장소와 브랜치는 소유자에게 주는 실행 참조이며, 저장만으로
  체크아웃하거나 네트워크에 접속하지 않습니다.
- 웹 채팅의 프로젝트 **＋**에서 열면 기본 폴더·체크아웃과 선호 하니스를 사용합니다. 로컬에서 고른 CLI 하니스는 기존 승인 조건을 따르고,
  쓸 수 없는 경우 다른 하니스로 조용히 보내지 않습니다. 원격 실행과 메신저의 기본 하니스는 네이티브입니다. 메신저 채널을 연결했다고 해서
  채널 사용자가 소유자의 로컬 CLI를 쓸 수 있는 것은 아닙니다.
- 새 비공개 **소유자 콘솔** 대화는 결정, 열린 일, 최근 결과와 대화·실행·작업 트리의 짧은 참고 자료로 시작할 수 있습니다. 참고 자료는
  지시가 아니며 소유자의 CLI 하니스에도 같은 공개 범위를 적용합니다. 비공개 자료를 읽은 대화는 나중에 채널 대화로 전환할 수 없습니다.
- 공유 채널의 이어가기는 정확히 같은 채널(또는 주제)에서 같은 요청자가 시작한 실행의 상태와 ID만 읽습니다. 비공개 본문, 저장소, 요약,
  다른 요청자의 실행은 넣지 않습니다. 메신저에 **공유**를 명시한 프로젝트 지침은 이어가기 자료와 별도입니다.

### 업데이트 중 함께 읽기

`0077_messenger_projects.sql`과 `0078_project_run_defaults.sql`은 `-- aos:compat expand`입니다. 기존 프로젝트·대화의 열 의미와 ID는
바꾸지 않습니다. 이전 Control은 새 설정과 미리보기를 해석하지 않지만 같은 DB에서 기존 기록을 계속 읽고 쓸 수 있습니다.
`tests/integration/zero-downtime-migrations.test.ts`가 확장 전후 두 연결의 읽기·쓰기를, `tarsus-messenger-projects.test.ts`가 승인 전후와
채널별 모델 입력을, `tarsus-project-sidebar-browser.test.ts`가 키보드와 라이트·다크 레이아웃을 확인합니다.
