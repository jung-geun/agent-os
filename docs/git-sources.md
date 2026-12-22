# Git 소스 — GitHub·GitLab 등 저장소 호스트 인증 등록

비공개 저장소, 회사·커뮤니티의 자체 호스팅 GitLab, Gitea 같은 Git 호스트의 인증을 **미리 등록**해 두면, 에이전트가 평소처럼
`git clone`·`git pull`·`git fetch`·`git push`(그리고 받은 브랜치의 `git merge` 뒤 push)를 할 때 AgentOS가 대신 인증합니다.
토큰과 SSH 개인 키는 **에이전트에게 한 번도 전달되지 않습니다**.

## 등록하는 곳

| 위치 | 방법 |
|---|---|
| 웹 | 설정 › 실행 › **Git 소스** — 종류 고르기 → 주소 → 토큰 또는 SSH 키 → 허용 저장소·보호 브랜치 → 연결 시험 |
| TUI | `agentos tui` 대화 화면에서 `/git` — 목록에서 고르거나 "새 Git 소스 등록"(토큰 입력은 점으로 표시) |
| CLI | `agentos git add gitlab-self --host https://gitlab.example.com --token-stdin < token.txt` · `agentos git list` · `test` · `token` · `key` · `host-keys` · `pin` · `set` · `rm` |

지원 종류: GitHub, GitHub Enterprise, GitLab(gitlab.com), 자체 호스팅 GitLab, Gitea·Forgejo, Bitbucket, 일반 Git 호스트(HTTPS).
CLI는 토큰을 명령줄 인수로 받지 않습니다(셸 기록·`ps`에 남기 때문). `--token-stdin`, `--token-ref keychain:서비스/계정|op://…|env:이름|file:/경로`,
또는 터미널에서 보이지 않게 입력합니다.

인증 방식:
- **토큰(HTTPS)** — 개인·프로젝트·그룹 액세스 토큰. 값은 비공개 폴더 `git-sources-secrets.json`(0600)에 저장하거나 비밀 참조로 둡니다.
  연결 시험은 호스트 API(GitHub/GitLab/Gitea)로 계정·권한(scope)·만료일을 확인하고, 저장소 주소를 주면 `git ls-remote`까지 해 봅니다.
- **SSH 키** — AgentOS가 ed25519 키를 새로 만들고 공개 키를 보여 줍니다(호스트에 배포 키·SSH 키로 등록). 기존 키 파일 경로도 쓸 수 있으나
  암호 걸린 키는 안 되고, 에이전트가 홈 폴더를 읽을 수 있는 실행이라면 새로 만든 키를 권장합니다. **호스트 키는 소유자가 지문을 확인해 고정**해야
  쓸 수 있습니다(`host-keys`로 읽고 제공자가 공개한 지문과 비교 → `pin`).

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

## 개발 컴퓨터(원격 샌드박스)

소스의 "개발 컴퓨터에서도 쓰기"를 켜면, 개발 컴퓨터에서 도는 `exec host`·샌드박스 셸 명령도 같은 인증을 씁니다. AgentOS는 공유 SSH 연결에
`ssh -O forward -R 127.0.0.1:0:127.0.0.1:<중계기 포트>` 역방향 포워드를 열고(그 컴퓨터의 루프백에만), 명령 앞에 같은 git 설정을 export합니다.
**토큰·키는 그 컴퓨터로 전송되지도 저장되지도 않습니다**(요청이 SSH 터널을 타고 이 컴퓨터의 중계기로 돌아옴). 그 컴퓨터의 sshd가 TCP 포워딩을
막으면(AllowTcpForwarding no) 인증 없이 실행됩니다.

## 감사 기록

중계기의 허용·거부·실패는 설정 화면의 "최근 사용"(메모리 100건)과 Control 이벤트 `git_sources.use`에 남고, 등록·변경·삭제는
`git_sources.saved`·`rotated`·`key`·`removed`. 어느 기록에도 토큰·키는 없습니다(테스트 `tests/integration/git-sources.test.ts`가 고정).

## 확인하지 못한 것·한계

- PR/MR 생성·병합 API 호출은 아직 없습니다(로컬 `git merge` 뒤 push는 됨).
- 개발 컴퓨터는 소스 허용 여부와 환경만 시험했습니다. 실제 `ssh -O forward`와 원격 호스트는 시험하지 않았습니다.
- 토큰은 아니지만 능력값은 명령이 도는 동안 프로세스 인수(git 하위 프로세스의 URL, 개발 컴퓨터로 보내는 ssh 명령)에 보입니다.
  그 사이 같은 컴퓨터의 다른 프로세스가 읽으면 같은 저장소 범위·보호 브랜치 규칙 안에서 쓸 수 있습니다.
- 명령에 `git`이라는 글자가 없으면(예: package.json 안의 git 의존성만 받는 `npm install`) 중계 설정이 붙지 않습니다.
