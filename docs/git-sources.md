# Git 소스 — GitHub·GitLab 등 저장소 호스트 인증 등록

비공개 저장소, 회사·커뮤니티의 자체 호스팅 GitLab, Gitea 같은 Git 호스트의 인증을 **미리 등록**해 두면, 에이전트가 평소처럼
`git clone`·`git pull`·`git fetch`·`git push`(그리고 받은 브랜치의 `git merge` 뒤 push)를 할 때 AgentOS가 대신 인증합니다.
토큰과 SSH 개인 키는 **에이전트에게 한 번도 전달되지 않습니다**.

## 등록하는 곳

| 위치 | 방법 |
|---|---|
| 웹 | 설정 › 실행 › **Git 소스** — GitHub·GitLab은 [로그인](#로그인--gh-auth-login처럼), 그 밖은 "Gitea·Bitbucket·기타 직접 입력" |
| TUI | `agentos tui` 대화 화면에서 `/git` — 목록에서 고르거나 "GitHub·GitLab 로그인" 또는 "새 Git 소스 등록"(토큰 입력은 점으로 표시) |
| CLI | `agentos git login` · `agentos git add gitlab-self --host https://gitlab.example.com --token-stdin < token.txt` · `agentos git list` · `test` · `token` · `key` · `host-keys` · `pin` · `set` · `rm` |

지원 종류: GitHub, GitHub Enterprise, GitLab(gitlab.com), 자체 호스팅 GitLab, Gitea·Forgejo, Bitbucket, 일반 Git 호스트(HTTPS).
CLI는 토큰을 명령줄 인수로 받지 않습니다(셸 기록·`ps`에 남기 때문). `--token-stdin`, `--token-ref keychain:서비스/계정|op://…|env:이름|file:/경로`,
또는 터미널에서 보이지 않게 입력합니다.

인증 방식:
- **토큰(HTTPS)** — 개인·프로젝트·그룹 액세스 토큰. 값은 비공개 폴더 `git-sources-secrets.json`(0600)에 저장하거나 비밀 참조로 둡니다.
  연결 시험은 호스트 API(GitHub/GitLab/Gitea)로 계정·권한(scope)·만료일을 확인하고, 저장소 주소를 주면 `git ls-remote`까지 해 봅니다.
- **SSH 키** — AgentOS가 ed25519 키를 새로 만들고 공개 키를 보여 줍니다(호스트에 배포 키·SSH 키로 등록). 기존 키 파일 경로도 쓸 수 있으나
  암호 걸린 키는 안 되고, 에이전트가 홈 폴더를 읽을 수 있는 실행이라면 새로 만든 키를 권장합니다. **호스트 키는 소유자가 지문을 확인해 고정**해야
  쓸 수 있습니다(`host-keys`로 읽고 제공자가 공개한 지문과 비교 → `pin`).

## 로그인 — `gh auth login`처럼

GitHub.com, GitHub Enterprise, GitLab.com, 자체 호스팅 GitLab은 토큰을 직접 만들지 않고 로그인으로 등록합니다. 웹(설정 › 실행 ›
Git 소스 › **Git 소스 추가**), TUI(`/git` › **GitHub·GitLab 로그인**), CLI(`agentos git login`)가 같은 순서로 묻습니다.

1. **서비스** — 자체 호스팅은 주소도 넣습니다(사설 CA 파일은 선택).
2. **로그인 방법**
   - **웹 브라우저**: 화면의 일회용 코드를 호스트의 로그인 페이지에 입력합니다(OAuth 2.0 기기 인증, RFC 8628). 호스트가 정한 간격으로만
     확인하고 `slow_down`이면 5초씩 늦춥니다. 코드가 만료되거나 취소하면 아무것도 저장하지 않습니다.
   - **토큰 붙여넣기**: 값 또는 비밀 참조.
   - **gh/glab에서 가져오기**: 이 방법으로 시작을 누를 때만 이 컴퓨터의 `gh auth token`이나 `glab auth git-credential get`을 한 번 실행합니다.
     터미널의 질문에서 고르면 무엇을 읽고 어디에 두는지 한 번 더 확인합니다. 그 CLI의 로그인은 그대로 두고, 갱신 토큰은 가져오지 않습니다.
3. **프로토콜** — SSH는 토큰을 공개 키 등록에만 쓰고 저장하지 않습니다. HTTPS는 토큰을 비공개 폴더에 저장합니다.
4. **SSH 키** — AgentOS 키를 새로 만들기(권장), `~/.ssh/*.pub` 중 고르기, 건너뛰기(새 키만 만들고 공개 키는 직접 등록).
   목록은 `.pub` 파일만 읽습니다. 짝이 되는 개인 키는 파일이 있는지만 보고 열거나 복사하지 않으며, 쓸 때 그 경로를 `ssh`에 넘깁니다.
5. 그다음은 자동입니다: **공개 키 등록 → 호스트 키 고정 → 연결 시험**. 이미 계정에 있는 키면 다시 올리지 않고 완료로 봅니다. 저장한 뒤의
   단계가 실패해도 소스는 남고, 카드의 **공개 키 올리기**·**호스트 키 확인·고정**·**연결 시험**으로 그 단계만 다시 합니다.

```sh
agentos git login                                          # 하나씩 묻기
agentos git login github --web --ssh --new-key             # 브라우저 코드, 새 SSH 키
agentos git login gitlab-self --host https://gitlab.example.com --token-stdin --ssh --key ~/.ssh/id_ed25519.pub < token.txt
agentos git login github --import --https                  # gh의 로그인 가져오기
agentos git login --source github                          # 등록한 소스에 다시 로그인
```

### 처음 한 번: OAuth 앱 등록

브라우저 로그인에는 소유자가 등록한 OAuth 앱의 **클라이언트 ID**가 호스트마다 하나 필요합니다. AgentOS에는 내장된 ID가 없고 gh·glab의 ID도 쓰지
않습니다. 등록 전이면 화면과 CLI가 아래 순서를 보여 줍니다. ID는 비밀이 아니며, Client secret은 만들거나 넣지 않습니다.

- **GitHub**: Settings › Developer settings › OAuth apps › New OAuth App → 이름, Homepage URL·callback URL에 `http://127.0.0.1` →
  **Enable Device Flow** 켜기 → Client ID를 AgentOS에 넣기. Enterprise는 그 서버의 같은 메뉴입니다.
- **GitLab**(17.3 이상): 프로필 편집 › Access › Applications › Add new application → Redirect URI `http://127.0.0.1` → **Confidential 끄기** →
  Scopes `api`, `read_user`, `read_repository`, `write_repository` → Application ID를 AgentOS에 넣기.

요청하는 권한은 고른 것에 필요한 만큼입니다.

| | SSH (공개 키 등록) | HTTPS (git 작업) |
|---|---|---|
| GitHub | `write:public_key` | `repo`, `workflow` |
| GitLab | `api` | `read_user`, `read_repository`, `write_repository` |

`write:public_key`는 키를 보고 올릴 수만 있고 지울 수는 없습니다. fine-grained 토큰을 붙여넣을 때는 계정 권한 **Git SSH keys**(쓰기)가 필요합니다. GitLab에는 키
등록만 되는 더 좁은 권한이 없습니다. gh에서 가져온 토큰에 키 등록 권한이 없으면 `gh auth refresh --scopes write:public_key`를 안내합니다.

GitLab의 브라우저 로그인 토큰은 짧게 유지되므로(보통 2시간) HTTPS에서는 만료 5분 전부터 쓸 때 갱신합니다. 갱신이 거절되면 카드에서 다시
로그인합니다. glab에서 가져온 토큰은 갱신할 수 없어 만료 시각을 알려 줍니다.

### 호스트 키 고정

호스트 키를 아직 고정하지 않았거나, 연결 시험에서 **고정한 키와 다르다**고 나온 SSH 소스는 카드에 이유와 함께 **호스트 키 확인·고정** 버튼이
나옵니다(CLI는 `agentos git pin ID`, TUI는 `/git`에서 소스를 고르거나 연결 시험 뒤 바로).

| 호스트 | 비교하는 공식 출처 | 결과 |
|---|---|---|
| github.com | `https://api.github.com/meta`의 `ssh_keys`(TLS, 매번 읽음) | 같으면 바로 고정 |
| gitlab.com | [GitLab 문서의 SSH host keys fingerprints](https://docs.gitlab.com/user/gitlab_com/#ssh-host-keys-fingerprints)(코드에 고정, 2026-12-24 확인) | 같으면 바로 고정 |
| 그 밖 | 없음 | 지문을 보여 주고, 소유자가 고른 것만 고정 |

전에 고정한 키를 호스트가 계속 내놓으면(이 컴퓨터의 고정 파일만 없어진 경우) 그 키를 다시 고정합니다. 다른 키를 내놓으면 새 지문과 전에 고정한
지문을 함께 보여 주고, 소유자가 고르기 전에는 바꾸지 않습니다. 그동안 git 요청은 계속 거절됩니다.

공식 지문과 **다르면** 고정하지 않고 경고합니다. 공식 출처를 읽지 못하면 그 밖의 호스트처럼 소유자가 비교해 고릅니다. gitlab.com이 키를 바꾸면
이 목록을 새로 배포하기 전까지 "다름"으로 나옵니다. 새 지문을 직접 확인했다면 `agentos git pin ID SHA256:…`으로 고정할 수 있습니다.

### 안전

- 로그인·키 올리기·CLI 토큰 읽기는 소유자가 시작할 때만 합니다. `/api/git-logins*`는 실제 소유자만, `/api/cli/git-logins*`는 CLI 토큰·루프백만
  쓰며 둘 다 에이전트 경로 정책 `deny`입니다.
- 기기 코드(device code)·토큰·갱신 토큰은 Control 안에만 있습니다. 응답과 기록에는 일회용 코드(소유자 화면)와 단계 결과만 나옵니다.
- 요청 주소는 등록한 호스트로만 만들고 리다이렉트를 따르지 않습니다. 호스트가 다른 사이트의 로그인 주소를 보내면 무시하고 원래 호스트의
  로그인 페이지를 보여 줍니다. `http://`는 허용을 켠 자체 호스팅만 됩니다.
- 진행 중인 로그인은 메모리에만 있어 AgentOS가 다시 시작하면 끝납니다(저장 전이면 남는 것이 없음).
- 저장 파일 `git-sources-oauth.json`(0600)에는 클라이언트 ID와 갱신 토큰이 있고, 에이전트가 읽을 수 없는 비공개 폴더에 있습니다.

공식 문서: [GitHub device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow) ·
[GitHub SSH 키 API](https://docs.github.com/en/rest/users/keys) · [GitHub meta API](https://docs.github.com/en/rest/meta/meta) ·
[GitLab device authorization grant](https://docs.gitlab.com/api/oauth2/#device-authorization-grant-flow) ·
[GitLab SSH 키 API](https://docs.gitlab.com/api/user_keys/) · [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)

## 동작 — 비밀은 Control 밖으로 나가지 않는다

Control 안의 **git 중계기**(`apps/control/src/git-relay.ts`)가 이 컴퓨터의 루프백(127.0.0.1)에서 두 포트를 엽니다.

1. 에이전트의 `exec` 명령에 `git`이 들어 있으면 그 명령 하나만을 위한 **능력값(capability, 무작위 18바이트)**을 발급하고, 명령의 환경에
   `GIT_CONFIG_COUNT`로 git 설정을 더합니다: `url.http://127.0.0.1:<포트>/<능력값>/<소스>/.insteadOf=https://호스트/`
   (토큰 방식은 같은 호스트의 `git@호스트:` 주소도 포함), SSH 방식은 `GIT_SSH_COMMAND`가 작은 bash 래퍼로 중계기에 연결합니다.
   `GIT_TERMINAL_PROMPT=0`. 명령이 끝나면 능력값은 즉시 폐기됩니다.
2. 중계기는 능력값·저장소 허용 범위·(push면) 브랜치 규칙을 확인한 뒤 **등록된 호스트로만** 요청을 보내며 그때 인증 헤더를 붙입니다.
   SSH는 중계기가 등록 키와 고정한 호스트 키로 진짜 `ssh`를 실행하고 `git-upload-pack|git-receive-pack '<경로>'`만 허용합니다.
3. 명령 출력에서 중계 주소는 원래 주소로 되돌리고 능력값은 `[relay]`, 혹시 섞인 토큰은 `[secret]`으로 가립니다. 거부·실패는 출력 끝에
   `[AgentOS git] push org/app: 보호 브랜치 push 거부: main …` 같은 줄로 알려 줍니다.

**credential helper·GIT_ASKPASS 대신 중계기를 쓴 이유**: helper나 askpass가 git에게 토큰을 돌려주는 순간, 같은 권한으로 도는 명령도
`git credential fill`이나 직접 helper 호출, `http.proxy`를 자기 리스너로 돌리는 방법으로 토큰을 꺼낼 수 있습니다. 중계기 방식에서는
토큰·키가 exec 환경·파일·출력 어디에도 없고, 능력값이 새어도 그 명령이 도는 동안, 같은 규칙 안에서만 쓸 수 있습니다.

## 규칙

- **저장소 허용 범위**(`org`, `org/repo`, `group/sub`): 비우면 토큰이 닿는 전부. 밖의 저장소는 clone·fetch·push 모두 거부.
- **보호 브랜치**(기본 `main`, `master`, `release/*`): 에이전트의 push·삭제를 중계기가 push 명령(pkt-line)을 읽어 **호스트에 닿기 전에** 거부합니다.
  다른 브랜치에 push하고 PR/MR로 병합하세요. 비우면 보호 없음.
- **호스트·도메인 고정**: 등록한 origin으로만 보내고 리다이렉트는 따르지 않습니다. `http://`는 "암호화 없는 http 허용"을 켠 경우만.
  사설 CA는 CA 파일 경로로 지정합니다.
  API 주소는 등록한 호스트나 `api.<호스트>`만 되고, 토큰 소스의 호스트를 바꾸려면 새 토큰을 함께 넣어야 합니다. CA 파일을 읽지 못하면 보내지 않습니다.
- **누가 쓰나**: 소유자·관리자의 실행만, 그리고 다른 사람(게스트·멤버)의 메시지가 섞인 실행은 제외(프롬프트 주입 방지). 명령은 평소처럼
  권한 모드(자동·수동 확인 카드 등)를 거칩니다. Docker·경량 VM 격리 실행에는 적용되지 않습니다(컨테이너에서 루프백에 닿지 않음).
- **에이전트 도구** `git_sources`(읽기, 선택 도구): 등록 호스트·허용 저장소·보호 브랜치 목록만 — 토큰·키 경로 없음.
- **관리 API**: `/api/git-sources*`(웹, 실제 소유자만)와 `/api/cli/git-sources*`(CLI 토큰·루프백만). 둘 다 에이전트 경로 정책 `deny`.

## 저장소를 프로젝트로 열기

채팅 왼쪽 목록의 **프로젝트 › 저장소에서 시작하기**에서 등록한 호스트, 저장소, 브랜치를 고르면 저장소를 받아 프로젝트로 연결합니다.
코드는 `remote-git-workspace.ts`(받기·상태·push), `remote-git-provider.ts`(호스트 API), `remote-git-routes.ts`에 있습니다.

- **되는 소스**: GitHub, GitHub Enterprise, GitLab, 자체 호스팅 GitLab. 토큰 방식은 저장소 목록에서 고릅니다.
- **SSH 키 방식**: 호스트 API를 쓸 수 없어 목록 대신 **저장소 주소**를 넣습니다. `owner/repo`, 웹 주소, SSH 주소를 받으며 그 소스의 호스트와
  허용 범위 안이어야 합니다. 브랜치는 `git ls-remote`로 읽고, 고른 소스의 키로만 받습니다. `origin`은 SSH 주소입니다. PR/MR 만들기에는 토큰 방식 소스가 필요합니다.
- **창 안에서 연결**: 소스가 없거나, SSH 키뿐이거나, 로그인이 만료됐거나, 호스트가 토큰을 거부하면 같은 창에서 [로그인](#로그인--gh-auth-login처럼)을
  시작합니다. 끝나면 저장소 목록으로 돌아옵니다. 목록에는 토큰이 필요하므로 HTTPS가 먼저 골라져 있고, SSH 소스에서 시작하면 허용 저장소와 보호 브랜치를 이어받습니다.
- **최근 저장소와 검색**: 기존 프로젝트의 최근 저장소를 바로 열 수 있습니다. 검색어가 없으면 GitHub·GitLab에서 최근 업데이트된 저장소부터 표시합니다. 토큰의 계정이 속한 저장소 가운데 **저장소 허용 범위** 안의 것만 나옵니다. 계정이 속하지 않은 공개 저장소는 `owner/repo` 전체 이름으로
  찾습니다. 이때도 허용 범위 안이어야 합니다.
- **받기**: 고른 브랜치 하나의 최신 커밋만 받습니다(`--depth 1 --single-branch`). **전체 기록 받기**를 켜면 그 브랜치의 기록을 모두 받습니다.
  서브모듈과 LFS 파일은 받지 않습니다.
- **위치**: 에이전트 작업 폴더의 `repos/<호스트>/<저장소 경로>`. 받는 동안은 `repos/.partial-…`에 두고 다 받은 뒤 이름을 바꿉니다.
  취소하거나 실패하면 지웁니다. 받는 중에 AgentOS가 멈췄다면 다음에 시작할 때 지웁니다.
- **이미 받은 저장소**: `origin`이 같은 저장소인 프로젝트가 있으면 새로 받지 않고 그 프로젝트를 엽니다. 직접 받은 폴더와 SSH 주소도 알아봅니다.
  폴더의 브랜치는 바꾸지 않습니다. 그 자리에 다른 폴더가 있으면 지우지 않고 멈춥니다.
- 창을 닫아도 계속 받습니다. 다시 열면 진행 상황이 보입니다. 함께 받는 저장소는 3개까지입니다.

### 브랜치 상태와 PR 만들기

프로젝트 목록과 프로젝트 앱 카드에 브랜치와 커밋하지 않은 변경 파일 수가 나옵니다. 등록한 저장소면 **PR 만들기**(GitLab은 **MR 만들기**)도 나옵니다.

1. 보낼 브랜치를 고르고 받을 브랜치, 제목, 내용을 고칩니다. 커밋하지 않은 변경은 들어가지 않습니다.
2. 버튼을 누르면 브랜치를 올리고 PR/MR을 만듭니다. 같은 브랜치의 PR/MR이 열려 있으면 새 커밋만 더합니다.

- **보호 브랜치는 올리지 않습니다**: 소스의 보호 규칙, 호스트의 보호 표시, 저장소의 기본 브랜치를 각각 확인하고, 중계기가 한 번 더 막습니다.
- 병합과 강제 push는 없습니다. 호스트의 브랜치에 이 컴퓨터에 없는 커밋이 있으면 멈춥니다.
- 확인한 뒤 커밋이나 저장소 주소가 바뀌면 보내지 않고 다시 확인하게 합니다.
- PR/MR 만들기만 실패하면 브랜치는 올라간 상태입니다. 다시 누르면 PR/MR만 만듭니다.
- 토큰 권한: GitHub는 `repo`(세분화 토큰은 Contents와 Pull requests 쓰기), GitLab은 `api`가 필요합니다. 브라우저 로그인으로 받은 GitLab HTTPS 토큰에는 `api`가
  없어 목록과 MR이 거절될 수 있습니다. 그때는 `api` 권한의 토큰을 넣으세요.

### 안전

- 인증 경로는 하나입니다. clone과 push는 중계기를 거치고, API 요청은 같은 소스의 토큰을 Control 안에서 그때만 읽습니다. 받은 폴더의 `origin`은 토큰이 없는 원래 주소입니다. 받기와 push의 중계 능력값은 고른 소스 하나에만 통합니다.
- `/api/git-workspaces/*`와 `/api/projects/:id/git*`은 실제 소유자만 쓰고 변경에는 CSRF 확인이 붙습니다. 에이전트 경로 정책은 `deny`입니다.
- 에이전트가 고칠 수 있는 폴더이므로 그 git 설정을 믿지 않습니다. 상태를 읽을 때 훅·필터·fsmonitor를 끄고, push는 비공개 폴더의 빈 저장소에서 합니다.
- 감사 기록: `remote_git.clone`, `remote_git.request`, `remote_git.request_failed`와 중계기의 `git_sources.use`.

### 기존 프로젝트의 저장소 연결/변경

소유자 웹 콘솔에서 사이드바의 프로젝트 이름 아래 또는 프로젝트 앱의 카드에서 **저장소 연결/변경**을 누릅니다. 현재 작업 폴더, 원격 저장소 및 연결된 소스를 확인하고 다른 GitHub·GitLab 저장소나 Git 소스를 고를 수 있습니다.

- 다른 저장소는 서버 작업 공간의 `repos/project-…/` 아래 새 폴더에 받습니다. Git이 아닌 폴더에 파일이 있으면 기존 폴더를 그대로 보존한다는 확인 없이는 서버가 변경을 거절합니다. 기존 폴더의 파일을 복사하거나 지우거나 덮어쓰지 않습니다. 같은 HTTPS 저장소의 소스만 변경할 때는 기존 체크아웃과 브랜치를 유지합니다.
- 복제와 검사가 모두 성공한 뒤에만 기존 프로젝트의 기본 저장소와 작업 폴더를 바꿉니다. 본 대화·작업 대화의 기록과 메신저 연결은 유지됩니다. 새 대화와 로컬 기본 작업 경로를 쓰는 소유자·관리자 실행에 새 기본값을 적용합니다. 이미 연결된 작업 대화의 워크스페이스·워크트리와 명시적으로 설정한 실행 경로·원격 환경은 바꾸지 않습니다.
- 이미 진행 중인 작업이나 기존 브랜치·미커밋 변경을 새 저장소로 옮기지는 않습니다. 저장소를 받을 수 없거나 다른 설정 변경과 충돌하면 기존 프로젝트 설정을 유지합니다.

## 개발 컴퓨터(원격 샌드박스)

소스의 "개발 컴퓨터에서도 쓰기"를 켜면, 개발 컴퓨터에서 도는 `exec host`·샌드박스 셸 명령도 같은 인증을 씁니다. AgentOS는 공유 SSH 연결에
`ssh -O forward -R 127.0.0.1:0:127.0.0.1:<중계기 포트>` 역방향 포워드를 열고(그 컴퓨터의 루프백에만), 명령 앞에 같은 git 설정을 export합니다.
**토큰·키는 그 컴퓨터로 전송되지도 저장되지도 않습니다**(요청이 SSH 터널을 타고 이 컴퓨터의 중계기로 돌아옴). 그 컴퓨터의 sshd가 TCP 포워딩을
막으면(AllowTcpForwarding no) 인증 없이 실행됩니다.

## 감사 기록

중계기의 허용·거부·실패는 설정 화면의 "최근 사용"(메모리 100건)과 Control 이벤트 `git_sources.use`에 남고, 등록·변경·삭제는
`git_sources.saved`·`rotated`·`key`·`removed`. 어느 기록에도 토큰·키는 없습니다(테스트 `tests/integration/git-sources.test.ts`가 고정).

## 확인하지 못한 것·한계

- 저장소 열기와 PR/MR은 이 컴퓨터의 가짜 GitHub·GitLab으로만 시험했습니다. 실제 호스트에서는 시험하지 않았습니다.
- 아직 호스트에 없는 브랜치가 호스트의 와일드카드 보호 규칙에만 걸리는 경우는 미리 알 수 없습니다. 그때는 호스트가 push를 거절하는지에 달려 있습니다.
- 다른 저장소(포크)로 보내는 PR은 만들지 않습니다.
- 로그인은 이 컴퓨터의 가짜 GitHub·GitLab으로만 시험했습니다. 실제 계정 로그인·키 등록, 실제 GitHub Enterprise·자체 호스팅 GitLab은 시험하지 않았습니다.
- PR/MR 생성·병합 API 호출은 아직 없습니다(로컬 `git merge` 뒤 push는 됨).
- 개발 컴퓨터는 소스 허용 여부와 환경만 시험했습니다. 실제 `ssh -O forward`와 원격 호스트는 시험하지 않았습니다.
- 토큰은 아니지만 능력값은 명령이 도는 동안 프로세스 인수(git 하위 프로세스의 URL, 개발 컴퓨터로 보내는 ssh 명령)에 보입니다.
  그 사이 같은 컴퓨터의 다른 프로세스가 읽으면 같은 저장소 범위·보호 브랜치 규칙 안에서 쓸 수 있습니다.
- 명령에 `git`이라는 글자가 없으면(예: package.json 안의 git 의존성만 받는 `npm install`) 중계 설정이 붙지 않습니다.

## PR/MR·CI 원격 감시

관측한 PR 상태 변화와 작업·커밋을 함께 보려면 [개발 타임라인](dev-pipeline.md)을 여세요.

**설정 › Git 소스 › PR/MR·CI 원격 감시**에서 저장소별로 켜거나 끄고, 연결 여부, 열린 요청 수, 최근 확인과 다음 확인, 실패 사유를 볼 수 있습니다. 로컬 워크스페이스와 프로젝트 작업 폴더의 fetch remote 중 등록된 GitHub·GitLab(자체 호스팅 포함) 소스로 읽을 수 있는 저장소를 자동으로 감시합니다. 터미널에서는 `agentos git watch` 또는 `agentos git watch --json`으로 확인합니다.

- 기존 Git 소스의 API 인증과 저장소 허용 범위를 사용합니다. SSH 키만 있는 소스로는 REST 상태를 읽지 못합니다. GitHub는 PR·Checks·커밋 상태 읽기, GitLab은 MR·승인·파이프라인 읽기 권한이 필요합니다. 사용할 수 없는 승인·CI API 응답(403/404)은 해당 항목을 확인하지 못한 것으로 처리합니다.
- 정상일 때 저장소별로 약 2분 간격으로 확인합니다. ETag가 있으면 조건부 요청을 사용하고, 호출 한도에 걸리면 응답의 대기 시간을 적용합니다. 처음 발견하거나 다시 켠 저장소는 현재 상태부터 기록하고 기존 요청을 알리지 않습니다. 멈췄다가 재시작해도 이미 기록한 변화는 재전송하지 않습니다. 기록 직후 Control이 중단되면 그 알림은 누락될 수 있습니다.
- 최신 요청 30개, 열린 요청 최대 150개, 이미 추적 중인 열린 요청을 확인합니다. 확인 사이에 생겼다 사라진 상태와 오래된 종료 요청의 CI 이력은 완전하게 복원하지 않습니다. GitHub의 체크·커밋 상태, GitLab의 MR 현재 커밋에 대한 최신 파이프라인을 비교합니다.
- 자동화 이벤트: `git.remote.opened`, `git.remote.approved`, `git.remote.merged`, `git.remote.closed`, `git.remote.conflict`, `git.remote.ci`. `provider`, `host`, `repository`, `number`, `state`, `head`로 필터를 만들 수 있습니다. CI에는 `checkId`, `checkKind`, `result`(`pending`, `success`, `failure`, `cancelled`, `skipped`)도 있습니다.
- AgentOS의 프로젝트 화면에서 새로 만든 PR/MR이 충돌하거나 CI에 실패하거나 병합되면, 연결된 프로젝트 대화에 외부 데이터로 표시한 별도 실행을 대기열에 넣습니다. 일시 정지·보관·실행 한도에 걸린 프로젝트는 깨우지 않습니다. GitHub·GitLab 또는 `gh`·`glab`에서 직접 만든 요청은 대화 출처를 추측하지 않으며, 자동화 이벤트는 동일하게 발생합니다.
- 감시 코드는 저장소에 쓰거나 push·병합하지 않습니다. 제목·댓글·로그는 전달하지 않고, 원격에서 관측한 상태도 실행 권한을 부여하는 지시로 취급하지 않습니다.
