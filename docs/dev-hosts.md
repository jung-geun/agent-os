# 개발 컴퓨터 (dev hosts)

로컬 네트워크에 연결한 Mac mini나 SSH로 접속하는 서버를 에이전트가 **개발 환경**으로 쓰게 합니다. 이 컴퓨터가 작거나 바쁠 때, 무거운 빌드·테스트·Docker 작업을 큰 개발 서버로 보내고 결과를 가져옵니다.

- 코드: `apps/control/src/dev-hosts.ts`(등록부·탐지·ssh/rsync 인자), `dev-hosts-tool.ts`(도구·프롬프트·배선), `dev-hosts-routes.ts`(소유자 API), 웹 `apps/web/src/dev-hosts.tsx`(설정 › 실행 › 개발 컴퓨터).
- 테스트: `tests/integration/dev-hosts.test.ts`.

## 켜기 (소유자)

1. **후보**: 이 컴퓨터 사용자의 `~/.ssh/config`에 있는 구체적인 `Host` 별칭입니다(와일드카드·부정 패턴 제외, `Include` 따라감, 키 파일로 보이는 것은 읽지 않음). 점프 호스트(`ProxyJump`/`ProxyCommand`) 경유이거나 `node12`·`storage3`처럼 인프라 이름인 별칭은 "인프라로 보이는 별칭"으로 접혀 있습니다. 모두 기본으로 꺼져 있습니다.
2. **연결 시험**: `ssh -G`로 실제 사용자·주소·포트를 확인하고(접속하지 않음), 호스트 키를 `~/.ssh/known_hosts`와 새 `ssh-keyscan` 결과로 비교합니다. 알려진 키면 그 키로 접속해 OS·버전·아키텍처·코어·메모리·홈 여유 공간·부하와 도구(bash, git, node, python3, docker, rsync, 로그인 셸 PATH 기준)를 탐지합니다.
3. **켜기**: 확인한 지문(known_hosts와 같은 키, 또는 처음 보는 서버라면 소유자가 서버 콘솔에서 직접 확인한 지문)을 AgentOS 비공개 상태에 **고정**하고 다시 탐지한 뒤 켭니다. known_hosts와 지금 키가 다르면 켜지 않습니다.
4. **작업 루트**: 기본은 그 컴퓨터 사용자의 홈 아래 `~/agentos-work`(macOS `/Users/<사용자>/agentos-work`, Linux `/home/<사용자>/agentos-work`)입니다. 처음 쓸 때 만들어집니다. 화면에서 바꿀 수 있습니다(`~/…` 또는 절대 경로, 공백·`..` 불가).

저장: 비공개 상태의 `dev-hosts.json`과 `dev-hosts-known/<별칭>.known_hosts`(고정 키). 에이전트는 둘 다 읽거나 바꿀 수 없습니다. API(`GET /api/dev-hosts`, `POST /api/dev-hosts/:alias/probe`, `POST /api/dev-hosts/:alias`, `DELETE /api/dev-hosts/:alias`)는 실제 소유자만 쓰며 에이전트 요청은 거절됩니다(agent-route-policy deny).

## 에이전트가 쓰는 방법

- 프롬프트에는 한 줄만 들어갑니다: `Development computers: N connected — see dev_hosts; run heavy builds and tests on the bigger one (exec host, dev_sync).` 목록·주소·이름은 넣지 않습니다. 켜진 컴퓨터가 없으면 이 줄도, exec의 `host` 인자도 없습니다(프롬프트 캐시 그대로).
- **`exec`의 `host`**: `host:"<별칭>"`이면 그 컴퓨터에서 `bash -c <명령>`을 실행합니다. `cwd`는 작업 루트 기준(기본 = 작업 루트), `~/…`·절대 경로도 됩니다. 시간 제한·출력 상한·압축·`background:true`는 로컬 exec와 같습니다. `host:"local"`은 이 컴퓨터입니다.
- **`dev_hosts`**(선택 도구, tool_search로 불러옴): 켜진 컴퓨터의 OS·크기·도구·부하·여유 메모리·작업 루트와 이 컴퓨터. 60초보다 오래된 상태는 다시 확인합니다(`refresh:true`면 바로).
- **`dev_sync`**(선택 도구): rsync로 작업 사본을 주고받습니다. `push`: 로컬 폴더 → `<작업 루트>/<remote>`(기본 이름 = 로컬 폴더 이름), `node_modules`·`dist`·`.git`(`includeGit`로 포함)과 키 파일(`.ssh/`, `id_*`, `*.pem`, `*.p12`, `*.ppk` …)은 빼고, 지운 파일도 따라 지웁니다(`delete:false`로 끔; 제외한 파일은 원격에서 지우지 않음). `pull`: 결과를 가져오며(`dist` 포함) 로컬 파일은 지우지 않습니다. 홈 디렉터리 전체나 `~/.ssh`·`~/.gnupg`·`~/.aws` 같은 비밀 폴더는 동기화하지 않습니다. 원격 경로는 작업 루트 안이어야 합니다.
- **`spawn_agent`의 `host`**: 하위 에이전트의 exec가 그 컴퓨터에서 기본으로 실행됩니다(하위 프롬프트의 `Development computer: <별칭>` 줄). 파일 도구는 이 컴퓨터에서 동작하므로 `dev_sync`로 주고받습니다. CLI 엔진 하위 에이전트에는 쓸 수 없습니다.

## 연결 방식

- 시스템 `/usr/bin/ssh`를 셸 없이 인자 배열로 실행하고, 사용자의 `~/.ssh/config`(User·Port·HostName·IdentityFile·ProxyJump)와 ssh-agent를 그대로 씁니다. AgentOS는 키 파일을 읽지 않고, 비밀번호·암호문을 묻지 않습니다.
- 추가 옵션: `BatchMode=yes`, `ConnectTimeout=10`, `StrictHostKeyChecking=yes`, 고정 키 파일(`UserKnownHostsFile`, `HostKeyAlias=agentos-dev-<별칭>`, 키 종류로 `HostKeyAlgorithms` 제한), `ControlPath=none`(다른 곳에서 연 멀티플렉스 세션을 타지 않음), 포워딩·로컬 명령·TTY 끔.
- 명령은 고정된 래퍼의 한 인자로 따옴표 처리되어 원격 셸이 재해석하지 않습니다. 래퍼는 작업 루트를 만들고 `cwd`로 이동해 로그인 셸의 PATH로 `bash -c`를 실행합니다. 명령은 자기 프로세스 그룹에서 돌고, AgentOS가 열어 둔 stdin이 닫히면(시간 초과·취소로 ssh가 끝나면) 원격의 그 그룹 전체를 멈춥니다.
- rsync는 시스템 `/usr/bin/rsync`(macOS는 openrsync)를 `-e "ssh <같은 옵션>"`으로 씁니다. 원격에도 rsync가 있어야 합니다.

## 안전

- **역할**: 소유자·관리자의 실행만 씁니다. 게스트·일반 사용자·자동화 실행에는 `dev_hosts`·`dev_sync`가 보이지 않고, `exec host`는 호출 검사(guardCall)와 도구 자체에서 두 번 거절됩니다.
- **같은 규칙**: 원격 명령도 로컬 명령과 똑같이 도구 거부 규칙, 확인 카드, 권한 모드(계획 모드에서는 숨김, 수동·편집 수락은 확인), 외부 내용 뒤 위험 확인, 감사 기록(`native_agent.exec`에 `host`)을 거칩니다. 카드 요약에는 `[별칭] 명령`으로 보입니다.
- **작업 루트 밖 쓰기**: `cwd`가 작업 루트 밖이거나, 쓰기성 명령(rm·mv·cp·tee·리다이렉션·git clone·패키지 설치·sudo …)이 작업 루트 밖 경로(`/tmp`·`/var/tmp`·`/dev` 제외)를 가리키면 확인 카드를 띄우며, 허용 규칙으로 건너뛸 수 없습니다(전체 권한 모드는 다른 카드처럼 묻지 않음). 원격 컴퓨터에는 샌드박스가 없으므로 이것은 **휴리스틱**입니다. 중요한 데이터가 있는 계정이면 개발 전용 사용자로 연결하세요.
- **호스트 키 변경**: 고정 키와 다르면 ssh가 접속을 거부하고, AgentOS는 그 컴퓨터를 즉시 끄고(`멈춤`) 소유자 알림 경로(Discord 등)로 알립니다. 자동으로 다시 고정하지 않습니다. 서버 재설치가 확실하면 연결 시험으로 새 지문을 확인하고 다시 켭니다.
- **비밀**: 탐지는 키 파일을 열지 않고, `dev_sync`는 키 파일과 비밀 폴더를 옮기지 않습니다. 원격 명령이 비밀 경로를 읽는 것은 로컬 exec와 같은 비밀 읽기 규칙(이후 외부 송신 확인)을 따릅니다.
- 무중단 업데이트: 새 이벤트 종류·DB 칼럼이 없습니다. 옛 세대는 `dev-hosts.json`을 읽지 않을 뿐입니다.

## 한계

- 점프 호스트 경유 별칭은 최종 호스트 키만 고정합니다(점프 호스트는 사용자의 known_hosts를 따름). 키 스캔을 직접 못 해 known_hosts에 있는 키만 고정할 수 있습니다.
- 원격 로그인 셸이 POSIX 계열(bash·zsh·sh)이어야 합니다(fish 등은 지원하지 않음).
- `resume_agent`로 이어 가는 하위 에이전트는 이어 쓰는 메시지에 `Development computer:` 줄이 없으면 기본 호스트를 잃습니다(명시적 `host`는 계속 쓸 수 있음).
