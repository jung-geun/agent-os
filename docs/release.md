# AgentOS 릴리스


### GitHub CI와 neo를 병렬로 검증하기

후보 소스를 확정한 뒤 같은 사본에 대해 아래 두 명령을 별도 작업으로 동시에 시작한다. 두 결과의 `sourceHash`를 대조한다. 중간에 사본이 바뀌면 새 후보로 검증한다.

```sh
bash scripts/promote.sh ci --source "$W" --base none --remote origin
bash scripts/deploy-staging.sh neo "$W" --base none --tests "<릴리스 검증 테스트 목록>"
```

`ci`는 공개 검사 후 `ci/*` 브랜치만 push한다. `candidate-ci` 워크플로가 macOS 레인 5개(레인마다 기능 테스트 1/5과 밝은·어두운 Chrome UI 감사 각 1/5, 레인 1은 타입 검사 포함)와 전체 창 비교를 실행하며, 배포·릴리스나 이미지 게시를 하지 않는다. 검사 명령은 `scripts/candidate-suite.sh` 한 곳에 있다. 기능 테스트는 `tests/ci-timings.json`의 파일별 실측 시간으로 나눈다(목록에 없는 새 파일도 반드시 한 레인에 들어간다. 시간표가 낡으면 균형만 나빠진다). 두 검증이 모두 통과하면 기존 `promote.sh push` 및 `promote.sh tag`로 승격한다. 확인 전에는 릴리스 태그를 붙이지 않는다.

#### push 전에 GitHub와 같은 전체 검사 돌리기

GitHub에서만 드러나는 실패는 후보를 다시 만들게 한다. 전체 검사는 GitHub 레인을 같은 파일 묶음으로 차례로 실행하고, `CI=true`, `.build/` 없는 깨끗한 사본을 쓴다. 실패한 단계가 있어도 끝까지 돌고 마지막에 모두 알려 준다. neo에 Google Chrome이 있어야 한다(없으면 브라우저 테스트가 조용히 건너뛰어지므로 실패 처리한다). 다섯 레인을 직렬로 돌리므로 GitHub 실측 기준 약 2.5시간 분량이며(neo에서의 시간은 미측정), 그동안 neo에서 다른 무거운 작업은 돌리지 않는다.

```sh
# 배포 없이, 작업 사본만 neo로 복사해 실행
neo-run.sh "$W" exec 'bash scripts/candidate-suite.sh full'
# 릴리스 검증: neo 배포 + 전체 검사가 통과한 뒤에만 ci/* 브랜치를 push
python3 scripts/release-flow.py verify --state "$STATE" --tests full --wait 780
```

`--tests full`은 `deploy-staging.sh`에도 그대로 쓸 수 있다. 감사 보고서는 실패했을 때 neo의 `~/agentos-suite-reports`에 남는다. 한 단계만 다시 돌리려면 `candidate-suite.sh verify 3`, `audit dark 3 /tmp/audit`처럼 실행한다.

#### 한 명령으로 검증하고 이어서 게시하기

Python 3, GitHub CLI(`gh`) 및 기존 Git·neo SSH 접근이 필요하다. 새 후보마다 소스 트리 **밖**의 고유한 상태 폴더를 지정한다.

```sh
STATE=../notes/release-0147-run1
python3 scripts/release-flow.py verify --state "$STATE" --tests 'tests/integration/promote.test.ts' --wait 780
python3 scripts/release-flow.py status --state "$STATE"
# 게시 권한이 있는 소유자만 실행한다. 운영 Mac을 직접 업데이트하지는 않는다.
python3 scripts/release-flow.py publish --state "$STATE" --tag v0.1.47 --wait 780
# 태그가 이미 올라갔고 설치 파일 빌드만 남았을 때
python3 scripts/release-flow.py check-assets --state "$STATE" --wait 780
```

`verify`는 후보 브랜치 CI와 neo 배포를 병렬 시작하고(`--tests full`이면 neo가 먼저) 결과를 상태 폴더에 남긴다. 예시 테스트 목록은 실제 릴리스 대상에 맞게 바꾼다. GitHub 대기 한도를 넘기면 같은 `verify` 명령을 실행하되 `--tests`를 생략해도 된다. 이미 기록된 성공 단계는 다시 실행하지 않는다. `status`는 한 번 확인하고, 검증이 끝나지 않았거나 실패하면 0이 아닌 코드로 종료한다. 소스를 수정했으면 새 상태 폴더로 다시 검증한다.

`publish`는 같은 소스의 neo 빌드·헬스·테스트와 정확한 후보 커밋의 GitHub CI 성공을 모두 요구한다. 승격한 Git 트리도 CI 커밋과 비교한 뒤 명시한 태그만 올린다. 게시 완료는 해당 태그의 빌드 성공 및 설치 파일 3종, `install.sh`, `SHA256SUMS`가 공개 목록에 있는지로 판정한다(파일 내용 재검증은 하지 않음). 강제 승격 옵션은 없다. 로컬 중단이 원격 push 직후, 결과 기록 전에 발생했다면 중복 실행하기 전에 원격 브랜치나 태그부터 확인한다.

이 문서는 두 부분입니다. **A. 소스 배포 흐름** — 작업 사본 → 스테이징 Mac(dev-mac) → `dev` 브랜치 → 태그 → 운영 Mac(소스 체크아웃)이 태그로 스스로 갱신.
**B. npm 패키지** — 패키지를 만드는 법, 버전·dist-tag, 게시 절차.
**C. GitHub 릴리스 번들** — 태그마다 플랫폼별 자기완결 압축 파일을 GitHub Release 자산으로 올리고, `scripts/install.sh`가 clone 없이 설치.

# A. 소스 배포 흐름 (dev-mac → dev → 태그 → 운영)

소유자 결정(2026-12-15, Agent Vault memory:6449): *dev-mac에 먼저 배포해 임시 테스트와 안정성 테스트를 한다. dev-mac에서 정상 동작하면 그것을 GitHub에
올리고, 안정적인 버전이 되면 태그 기반 업데이트로 운영 Mac을 갱신한다.* 운영(owner Mac mini, `~/code/agent-os`, origin
`git@github.com:jung-geun/agent-os.git`)은 **태그 릴리스로만** 갱신합니다.

```
작업 사본 수정 ──► deploy-staging.sh (dev-mac 배포·헬스·테스트, 결과 JSON)
                     │ ok:true + sourceHash
                     ▼
               promote.sh push   ── 그 트리 그대로 dev 브랜치 커밋 (Neo-Verified-* 기록)  ── GitHub Actions: dev 이미지
                     │ (dev-mac에서 한동안 돌려 안정성 확인)
                     ▼
               promote.sh tag vX.Y.Z ── main fast-forward + 주석 태그 (CHANGELOG 섹션 + dev-mac 기록)
                     │
                     ▼
               운영: 6시간마다 태그 확인 → 알림(버전마다 한 번) → 소유자가 설정 › 업데이트에서 적용
                     (upgrade.autoRelease를 켠 설치만 자동 적용; 어느 쪽이든 업그레이드 실행기: 백업·검사·재시작·실패 시 복구)
```

## A1. 명령 예

```sh
cd ~/code/agent-os                                  # 스크립트는 어느 체크아웃의 것을 써도 됩니다(작업 사본의 scripts/도 같음)
W="$HOME/Library/Application Support/AgentOS/native-workspace/agentos-next"

# 1) dev-mac 배포·테스트. 마지막 stdout 줄(JSON)을 파일로 남깁니다(진행 로그는 stderr).
"$W/scripts/deploy-staging.sh" dev-mac "$W" --tests "tests/integration/upgrade-releases.test.ts tests/integration/promote.test.ts" \
  | tail -n 1 > /tmp/dev-mac-result.json

# 2) dev-mac에서 검증한 그 트리를 dev로 (먼저 --dry-run으로 지워질 파일·커밋 메시지 확인)
"$W/scripts/promote.sh" push --source "$W" --staging-result /tmp/dev-mac-result.json --dry-run
"$W/scripts/promote.sh" push --source "$W" --staging-result /tmp/dev-mac-result.json

# 3) 안정되면: (버전·CHANGELOG를 올린 트리가 1)·2)를 거쳐 dev에 있어야 함) main + 태그
"$W/scripts/promote.sh" tag v0.2.0 --dry-run
"$W/scripts/promote.sh" tag v0.2.0
```

## A2. 각 단계가 확인하는 것

| 단계 | 확인 | 실패하면 |
|---|---|---|
| `deploy-staging.sh` | 디스크·설치·빌드·교체·`/health/ready`·선택 테스트 ([staging.md](staging.md)) | dev-mac를 직전 판으로 되돌리고 `ok:false` |
| `promote.sh push` | 결과 JSON이 `ok:true`이고 그 `sourceHash` = **지금** 작업 사본의 해시(deploy-staging.sh `--export`가 같은 코드로 계산·추출, `--base` 채움 포함). 추출 중 파일이 바뀌면 거부 | `dev-mac에서 검증한 트리가 아닙니다` (코드 2), 아무것도 안 올림 |
| 〃 | dev에서 지워질 파일 목록. `apps/ packages/ scripts/ tests/ infra/ docs/` 밖(루트 파일, `vendor/` …)이 지워지면 거부 — 작업 사본에 그 파일이 없을 뿐인 경우가 대부분 | `--allow-deletions`로만 진행 |
| 〃 | `sync-dev-branch.sh`의 비밀값 검사, 강제 push 없음, `infra/github/workflows` → `.github/workflows` | 코드 2(비밀값)·3(dev 갈라짐)·4(git) |
| 〃 | `sync-dev-branch.sh`의 공개 금지 패턴 검사: `AGENTOS_PUBLISH_DENY`(기본 `~/.config/agentos/publish-deny.txt`, 한 줄에 확장 정규식 하나, 비공개 파일)의 패턴이 push할 트리 **전체**에서 하나라도 걸리면 파일 이름만 보여 주고 거부(패턴·값은 출력하지 않음). 파일이 없으면 경고만 | 코드 2 |
| `promote.sh tag` | 안정 태그 형식(`vX.Y.Z`), 원격에 없는 태그이고 가장 새 안정 태그보다 큼, 그 커밋의 `package.json` `"version"` = X.Y.Z, `CHANGELOG.md`에 내용 있는 X.Y.Z 섹션, 커밋에 `Neo-Verified-Source` 기록, `main`이 그 커밋의 조상(fast-forward) | 코드 2, 아무것도 안 올림. `--allow-unverified`만 기록 검사를 건너뜀 |
| 〃 | push는 `--atomic`(main과 태그를 함께 또는 둘 다 아님), 강제 없음, 끝나고 원격 태그가 그 커밋을 가리키는지 확인 | 코드 4 |

`main` push가 막혀 있으면(보호 브랜치) `dev` → `main` PR을 **merge commit**으로 병합한 뒤 같은 `tag` 명령을 다시 실행합니다. `main`이 그 커밋을 포함하고
파일 내용이 똑같을 때만 `main`은 두고 태그만 올립니다. squash·rebase 병합은 커밋이 달라져 거부됩니다.

`main`이 dev의 조상이 아니면(누가 main에 따로 커밋) **여기서 merge 하지 않습니다** — merge 결과는 dev-mac가 돌려 본 적 없는 트리이기 때문입니다.
main의 변경을 작업 사본에 반영 → dev-mac 배포 → push → tag 순서로 다시 합니다. 두 스크립트 모두 git 작업을 임시 폴더에서 해서 운영 체크아웃의
브랜치·인덱스·파일을 건드리지 않습니다(`--repo`는 원격 이름 `origin`을 URL로 바꾸는 데만 씀).

## A3. dev-mac 검증 기록 규칙 (태그 메시지·커밋)

`promote.sh push`의 dev 커밋 메시지 끝에는 git trailer로 기록이 붙고, `promote.sh tag`는 이것을 태그 메시지에 옮깁니다:

```
AgentOS v0.2.0

<CHANGELOG.md의 0.2.0 섹션 본문>

Neo-Verified-Source: <deploy-staging sourceHash, 64자>
Neo-Verified-At: 2026-12-15T01:02:03Z
Neo-Remote: dev-mac
Neo-Health: ready
Neo-Tests: passed (tests/integration/…)
Dev-Commit: <태그가 가리키는 커밋>
```

- 태그는 `Neo-Verified-Source`가 있는 커밋(=`promote.sh push`가 만든 커밋)에만 붙입니다. 같은 트리가 이미 dev에 있으면 push는 기록만 담은 빈 커밋을 만듭니다.
- `sourceHash`는 dev-mac에 보낸 파일 전체(작업 사본 + `--base` 채움)의 해시이고, 커밋에는 그중 `.gitignore`가 빼는 것을 뺀 파일이 들어갑니다.
  dev-mac의 `~/code/agent-os-dev/.staging-deploy.json`에도 같은 해시가 남아 대조할 수 있습니다.
- 운영의 릴리스 감시는 지금 이 기록을 **검사하지 않습니다**(선택 사항으로 남김). 요약은 CHANGELOG 섹션을 쓰고, 없으면 태그 메시지를 씁니다.

## A4. 버전 올리기 (별도 절차, 스크립트는 package.json을 고치지 않음)

1. 작업 사본에서 루트 `package.json`의 `"version"`을 X.Y.Z로 바꾸고 `python3 scripts/changelog-collect.py X.Y.Z`를 실행합니다. `changes/`의 조각 파일과 `## Unreleased` 내용이 `CHANGELOG.md`의 `## [X.Y.Z] - YYYY-MM-DD` 섹션으로 모입니다([조각 작성법](../changes/README.md)).
   (version만 바뀐 package.json은 운영 릴리스 적용이 허용합니다. 의존성·스크립트가 바뀌면 그 릴리스는 "직접 설치 필요"가 됩니다.)
2. dev-mac 배포 → `promote.sh push` → `promote.sh tag vX.Y.Z`.
   에이전트의 `agentos_upgrade plan`은 package.json 변경을 거부하므로 버전은 소유자(또는 소유자가 시킨 작업 사본 편집)가 올립니다.
3. 태그는 운영의 설치 버전(package.json version과 마지막으로 적용된 릴리스 중 큰 것)보다 **커야** 적용됩니다. 지금 운영은 0.1.0이므로 첫 태그는 v0.1.1 이상.

## A5. 운영 쪽: 태그 업데이트 (개발 모드와 무관)

운영은 git 체크아웃(소스 설치)입니다. 태그 감시·적용은 **agent-update 플러그인**이 맡고 개발 모드(`.agentos-dev`)와 상관없이 돕니다
(`apps/control/src/plugins/agent-update/releases.ts`). 개발 전용 agent-upgrade 플러그인에는 에이전트 제안(agentos_upgrade, 제안 승인·거절)과
source-dev만 남습니다. 적용은 코어 `UpgradeService`의 분리 실행기(백업 → 중지 → 적용 → 타입 검사 → 빌드 → 시작 → 헬스, 실패 시 자동 복구)입니다.

| 설정 | 기본 | 뜻 |
|---|---|---|
| 확인 주기 | 6시간 (Control 시작 2분 뒤 첫 확인) | 환경 변수 `AGENTOS_RELEASE_INTERVAL_HOURS`(0.25~168), 원격은 체크아웃의 `origin`(또는 `AGENTOS_RELEASE_REMOTE`) |
| `upgrade.autoRelease` | **새 설치는 false = 확인만**(설치할 때 저장), 값이 없는 기존 설치는 true = 자동 적용 | false면 새 태그를 상태·알림 센터·`release.available` 이벤트로 **태그마다 한 번** 알리고 적용하지 않음. 소유자가 설정 › 업데이트에서 "적용"하면(`POST /api/plugins/agent-update/apply` → `applyNow`) 같은 계획·거절 규칙·실행기로 한 번 적용. true면 자동 적용. 설정 › 업데이트 "자동 업데이트" 스위치, `agentos_settings`, `PUT /api/upgrade/releases` |
| 내려받기 단계 | 없음 | 소스 설치에는 "내려받기만" 단계가 없습니다(적용할 때 태그를 가져옴). npm 설치의 `update.auto`(off/check/download/apply, [install.md §3](install.md#3-업데이트))와 다릅니다 |

새로 설치한 AgentOS만 꺼진 채로 시작합니다(소유자 요청: 자동 업데이트 기본 꺼짐). 기존 설치는 저장된 값이 있으면 그 값, 없으면 예전처럼 자동 적용이라 업데이트로 동작이 바뀌지 않습니다. 자동으로 적용하지 **않는** 릴리스("직접 설치 필요"로 기록, 아무것도 안 바꿈): 의존성·스크립트가 바뀐 package.json,
lockfile·workspace, 새 DB 마이그레이션, 관리 트리(`apps/ packages/ scripts/ tests/ infra/`와 루트 문서·설정 파일) 밖의 파일 변경.
`docs/`는 실행에 쓰이지 않아 예외입니다 — docs만 바뀌어도 자동 적용되며 운영의 docs 사본은 갱신되지 않습니다.
승인 대기 중인 에이전트 제안과 같은 파일을 바꾸는 릴리스, 다른 업그레이드가 진행 중일 때는 다음 확인으로 미룹니다.

상태 보기: 웹 업그레이드 창(알림 종), 설정 앱 **업데이트** 패널(`/api/plugins/agent-update/status`), 채팅 도구 `agentos_update`(상태만 — 자동 적용이
켜져 있으면 확인이 곧 적용이라 도구는 확인을 시작하지 않음), `agentos status`.

## A6. 되돌리기 (롤백)

- **자동 복구**: 적용 중 타입 검사·빌드·시작·헬스 중 하나라도 실패하면 실행기가 백업으로 되돌리고 `rolled_back`으로 기록합니다. 그 태그는 다시 시도하지 않습니다.
- **운영을 이전 태그로**: 업그레이드 창에서 가장 최근에 성공한 릴리스의 **되돌리기**(확인 코드 입력) = `POST /api/upgrade/:id/revert`
  = `UpgradeService.revert`. 실행기가 그 릴리스 직전 파일로 되돌리고 재시작합니다. 가장 최근 성공 1건만, 그리고 운영이 그 버전 그대로일 때만
  되돌릴 수 있습니다. 되돌린 태그(`reverted`)는 다시 자동 적용하지 않고, **더 새 태그**가 나오면 그것을 적용합니다. 이 라우트는 agent-update 플러그인에 있어
  개발 모드가 꺼진 운영에서도 됩니다(플러그인을 끄면 사라짐).
- **고친 판 내기**: 태그는 옮기거나 지우지 않습니다(감시는 앞으로만 갑니다). 문제를 고친 트리를 dev-mac → push → `vX.Y.(Z+1)`로 냅니다.
- 중단된 적용: `pnpm agent-os upgrade recover <id>`(저장해 둔 파일 복원).

## A7. 긴급 수정 (운영에 직접 제안)

`agentos_upgrade` prepare → plan → propose(소유자 승인 → 운영에 바로 적용)는 **긴급 수정용으로만** 남깁니다. 이 도구는 개발 모드에서만 있으므로,
`.agentos-dev`를 지운 운영에서는 소유자가 `agentos dev enable`(또는 `touch ~/code/agent-os/.agentos-dev`) 후 Control을 다시 시작해야 쓸 수 있고,
끝나면 `agentos dev disable`로 끕니다. 같은 변경은 반드시 작업 사본에도 넣어 위 흐름(dev-mac → push → tag)으로 올려야 합니다 — 그러지 않으면 다음 태그가
그 파일을 태그의 내용으로 덮습니다. 긴급하지 않으면 패치 버전 태그(dev-mac를 거친 vX.Y.(Z+1))가 더 안전합니다.

## A8. 운영 전환 순서 (언제 `.agentos-dev`를 지우나)

지금 운영(`~/code/agent-os`, 2026-12-15 기준)은 플러그인 구조 이전 코드라 태그 감시가 코어에 있고, `.agentos-dev`가 있습니다.

1. 이 변경이 든 작업 사본을 dev-mac에 배포·테스트(`deploy-staging.sh … --tests "…"`) → `promote.sh push`. dev-mac에서 며칠 써 봅니다.
2. 작업 사본에서 버전을 올리고(A4, 예: 0.1.1) CHANGELOG 섹션 작성 → dev-mac 배포 → push → `promote.sh tag v0.1.1`.
   운영에 lockfile·package.json(버전 외)·마이그레이션 차이가 있으면 "직접 설치 필요"로 멈춥니다(2026-12-15 비교: 셋 다 같음).
   `vitest.hosted.config.ts`처럼 운영 저장소에만 있는 루트 파일은 push가 지우려 하면 거부하므로, 남길지 정해 작업 사본에 넣거나 `--allow-deletions`.
3. 운영의 **지금 코드**(코어 감시)가 6시간 안에 태그를 알립니다(`upgrade.autoRelease`가 켜져 있으면 적용). 꺼져 있으면 설정 › 업데이트에서 적용하고, `succeeded`를 확인합니다.
4. 새 코드로 돈 뒤 확인: 설정 앱 업데이트 패널에 릴리스 상태, `agentos settings`에 `upgrade.autoRelease`, `agentos status`의 releases.
5. 그다음 **`.agentos-dev`를 지웁니다**: `agentos dev disable`(= `~/code/agent-os/.agentos-dev` 삭제) → Control 재시작(개발 모드는 시작할 때 정해짐).
   확인: agent-upgrade 플러그인 `blocked`, `agentos_upgrade` 없음, 업데이트 패널·업그레이드 창·`upgrade.autoRelease`는 그대로.
   이 순서를 지키는 이유: 3) 전에 지우면 옛 코드에서도 감시는 코어라 돌지만, 새 코드가 적용된 것을 확인한 뒤 지워야 "태그로 갱신되는 운영"이 실제로 검증됩니다.
6. 이후 운영은 태그로만 갱신합니다. 개발(에이전트의 agentos_upgrade 포함)은 dev-mac와 작업 사본에서 합니다.

테스트: `tests/integration/promote.test.ts`(로컬 bare 저장소: 해시 불일치·ok:false 거부, dry-run, push 내용·기록·멱등, 루트 파일 삭제 가드,
tag의 fast-forward·주석·CHANGELOG·package.json·검증 기록·fast-forward 불가 거부), `tests/integration/plugin-agent-update.test.ts`(개발 모드가 꺼진
소스 설치에서 태그 감시·확인만/자동·되돌리기 라우트), `tests/integration/plugin-integration.test.ts`(실제 Control, 개발 모드 끔/켬).

# B. npm 패키지 만들기와 게시

macOS 네이티브·Linux 네이티브 에디션의 배포 단위는 npm 패키지입니다([install.md](install.md)). 이 부분은 패키지를 만드는 법, 버전·태그 규칙,
게시 절차(소유자가 할 일)를 정합니다. **이 저장소의 도구는 게시하지 않습니다** — 게시는 소유자가 이름·계정을 정한 뒤 합니다.

## 1. 패키지 구성

| 패키지 | 내용 | 설치 |
|---|---|---|
| `@agentos-ai/agentos` (메인) | 실행 소스(.ts) + tsx 로더, 미리 빌드한 웹 콘솔, `bin/agentos.mjs`, `manifest.json`, `vendor/openshell-sdk` | `npm i -g` |
| `@agentos-ai/agentos-darwin-arm64` | host-bridge, host-pty, host-sensors, cache-cleanup, agentos-diskscan, vz-sandbox-runner, vz-linux-runner (VZ는 ad-hoc 서명 + virtualization entitlement) | 메인의 optionalDependencies (`os`/`cpu`로 해당 기계만) |
| `@agentos-ai/agentos-linux-arm64` | host-bridge, host-pty, native-exec-sandbox, agentos-diskscan (glibc, rust:1-bookworm=Debian 12에서 빌드) | 〃 |
| `@agentos-ai/agentos-linux-x64` | 〃 (x86_64) | 〃 |

이름은 `packages/contracts/src/npm-package.ts`의 `PACKAGE_NAME` 상수 하나입니다. 플랫폼 패키지 이름은 `<PACKAGE_NAME>-<os>-<arch>`.

설계 결정:

- **소스(.ts) + tsx 로더로 실행** — 지금 LaunchAgent/systemd가 `node --import tsx/dist/loader.mjs scripts/agent-os.ts`로 돌리는 방식 그대로입니다.
  미리 컴파일하려면 `.ts` 확장자 import, 설치 루트 기준 경로(`apps/control/src/main.ts`, `.build/…`), 동적 import를 모두 바꿔야 해서 위험합니다.
  번들(esbuild)은 크기 문제가 커지면 다음 단계로 둡니다.
- **package.json은 빌드가 만듭니다** (`dist/npm/<이름>/package.json`). 저장소의 package.json·lockfile은 바꾸지 않습니다(자체 업그레이드가 못 바꾸는 파일).
  의존성은 루트 `dependencies` 중 **패키지에 들어간 파일이 import하거나 이름으로 부르는 것**만, **pnpm-lock.yaml이 해석한 정확한 버전**으로 적습니다.
  pnpm이 함께 고른 **필수 peer**도 같은 버전으로 적습니다(npm은 다른 버전을 호이스팅함 — 예: better-call 1.4.9 대신 1.4.4). tsx는 로더라서 항상 넣습니다.
  웹 전용(react, xterm…)과 개발 도구(vite, vitest, typescript), 외부 CLI(`@openai/codex`)는 넣지 않습니다.
- **워크스페이스 패키지(`@agent-os/*`)와 vendored OpenShell SDK**는 npm 의존성이 아닙니다. `packages/*`, `vendor/openshell-sdk`로 들어가고
  설치기(`bin/agentos.mjs`, `agentos setup`/`update`)가 `node_modules/@agent-os/*`, `node_modules/@nvidia/openshell-sdk` 링크를 만듭니다
  (`@agent-os` 스코프는 npm에서 다른 사람 소유 — 레지스트리에서 받으면 의존성 혼동 위험). bundleDependencies는 SDK의 의존성을 빈 폴더로 남겨서 쓰지 않습니다.
  SDK tarball은 lockfile의 integrity와 맞는지 확인한 뒤 넣습니다.
- **서비스는 `<홈>/current` 경로로 실행**합니다(서비스 정의·프로세스 기록이 버전과 무관). Node는 진입 파일에 실제 경로(`releases/<버전>/…`)를
  주기 때문에 진입 파일의 `import.meta.url===pathToFileURL(process.argv[1])` 검사가 어긋나 아무 말 없이 끝납니다 — 그래서 current 아래 진입 파일은
  `node --preserve-symlinks-main`으로 시작합니다(`scripts/install-root.ts`의 `entryNodeFlags`; 소스 체크아웃은 플래그 없음, 서비스 정의도 그대로).
- **설치 스크립트 없음**: `scripts`에는 게시 막이 `prepublishOnly`(→ `bin/publish-guard.mjs`, `AGENTOS_PUBLISH=1` 없으면 실패)만 있습니다.
- **manifest.json**: 모든 파일의 sha256, package.json의 sha256, 버전, 빌드 시각, 소스 해시(넣은 소스의 (경로, 해시) 목록의 sha256), 플랫폼 목록.
  `"format"`이 첫 키입니다(설치 방식 판별이 파일 앞부분만 읽음). 빌드는 `npm pack`이 실제로 넣은 파일과 manifest 목록이 같은지 확인합니다
  (npm 자체 제외 규칙 — 예: `*.orig` — 때문에 어긋나면 빌드 실패).
- 빼는 것: `tests/`, `docs/`, `*.test.ts`, `apps/web/src`(빌드 결과만), `apps/desktop-mac`, 빌드·테스트 스크립트(`scripts/build-*`, `images-smoke`,
  `linux-test*`, `install-linux.sh` …), 네이티브 소스(`infra/host-tools`, `infra/native-exec-sandbox`, `infra/vz`), OS 이미지(`infra/os`), `.build`·
  숨김 파일·`node_modules`·`target`, 편집기 찌꺼기. 비밀로 보이는 파일(`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, `secrets.*`)이 있으면 빌드가 멈춥니다.

크기(0.1.0-test, 2026-12-13): 메인 tarball 3.1 MB(파일 약 595개, 풀면 11 MB), darwin-arm64 0.9 MB, linux-arm64 0.5 MB. 설치하면 의존성 포함
약 1.4 GB(openclaw·@openclaw/* 약 680 MB, @anthropic-ai/claude-agent-sdk 약 330 MB가 대부분).

## 2. 빌드

```sh
pnpm exec tsx scripts/build-npm-package.ts --version 1.2.3 --platforms darwin-arm64,linux-arm64,linux-x64 --pack
# → dist/npm/agentos/, dist/npm/agentos-<platform>/, dist/npm/*.tgz  (dist/는 자체 업그레이드 대상이 아님)
```

| 옵션 | 뜻 |
|---|---|
| `--version X` | 패키지 버전 (기본: 루트 package.json의 version) |
| `--platforms a,b` | 만들 플랫폼 패키지 (기본: 이 Mac이면 darwin-arm64). 메인의 optionalDependencies에는 만든 것만 들어감 |
| `--pack` | `npm pack`으로 tarball까지, manifest와 비교 |
| `--name @scope/name` | 이름을 한 번만 바꿔 빌드 |
| `--skip-web` | 웹을 새로 빌드하지 않고 `apps/web/dist`를 그대로 |
| `--skip-native` | 플랫폼 패키지 없이 |
| `--root DIR` | 다른 소스 트리에서 빌드 (예: 태그를 풀어 둔 폴더) |
| `--out DIR` | 출력 폴더 (기본 `dist/npm`) |
| `--native-dir PLATFORM=DIR` | 다른 곳에서 이미 빌드한 네이티브 도우미 폴더를 씀(여러 번 가능). Docker 이미지 빌드가 자기 rust 단계의 결과를 넘길 때 씁니다 |

네이티브 빌드: darwin-arm64는 이 Mac에서 `~/.cargo/bin/cargo`(MACOSX_DEPLOYMENT_TARGET=14.0) + `xcrun swiftc` + `codesign`. linux-*는 Docker
`rust:1-bookworm` 컨테이너(`--platform linux/arm64|linux/amd64`; `rust:1`은 이제 Debian 13·glibc 2.41이라 쓰지 않음)에서 cargo(크레이트 없음, `--offline --locked`). linux-x64는 Apple Silicon에서 qemu 에뮬레이션이라
느립니다 — CI의 x86_64 러너에서 만드는 것을 권합니다. 웹은 임시 폴더에 새로 빌드합니다(작업 사본의 `apps/web/dist`는 건드리지 않음).

## 3. 버전과 dist-tag

- 버전은 npm semver: `MAJOR.MINOR.PATCH`(안정), `MAJOR.MINOR.PATCH-beta.N`(베타), 시험용 `-test.N`. 소스 태그 `vX.Y.Z`(A부, `promote.sh tag`)와 같은 숫자를 씁니다.
- 메인과 플랫폼 패키지는 **항상 같은 버전**으로 함께 게시합니다(메인이 플랫폼 패키지를 정확한 버전으로 가리킴). 플랫폼 패키지를 먼저 게시합니다.
- dist-tag: `latest` = stable 채널, `beta` = beta 채널. 베타는 `npm publish --tag beta`, 안정으로 올릴 때 `npm dist-tag add @agentos-ai/agentos@X latest`.
  (`npm publish`는 태그를 안 주면 `latest`를 옮기므로 베타는 꼭 `--tag beta`.) 사고가 난 버전은 `npm dist-tag add …@<이전> latest`로 되돌리고
  `npm deprecate`로 표시합니다(unpublish 대신 — 72시간 제한과 의존 문제).
- 데이터베이스 마이그레이션이 있는 릴리스는 CHANGELOG에 적습니다. `agentos update`는 전환 직전에 DB 스냅샷을 만들고, 자동 롤백 때 복원합니다.

## 4. 게시 절차 — 소유자가 할 일

1. **이름 정하기** (2026-12-13 레지스트리 확인 결과):
   - `agentos` — 이미 있음(다른 사람, 0.0.0 자리 차지용). 못 씀.
   - `agent-os` — 비어 있지만 npm은 기존 `agentos`와 구두점만 다른 이름을 막습니다(typo-squatting 규칙) → 거의 확실히 거부.
   - `@agentos-ai/agentos` — `@agentos-ai` 스코프(조직)가 아직 없음 → npm에서 조직 `agentos-ai`를 만들면 사용 가능(공개 패키지는 무료). **기본값**.
   - `@jung-geun/agentos` — 사용자 스코프 `jung-geun`이 있음(`agent-vault-skill`의 게시자) → 그 계정이면 바로 게시 가능.
   - `@agentos/*`, `@agent-os/*` — 스코프가 다른 사람 것. 못 씀.
   정한 이름을 `PACKAGE_NAME`에 넣습니다(한 곳).
2. **계정**: npm 계정 2FA(게시 시 OTP), 조직 생성(스코프를 쓰면). 최초 게시는 `--access public`(publishConfig에 들어 있음).
3. **CI 게시(권장, provenance)**: GitHub Actions에서 태그 `vX.Y.Z` 푸시 시
   - x86_64 러너: linux-x64 빌드, arm64 러너: linux-arm64, macOS arm64 러너: darwin-arm64 + 메인(웹 빌드 포함)
   - `npm publish --provenance --access public`(OIDC `id-token: write` 권한, npm의 trusted publishing 설정), 환경 `AGENTOS_PUBLISH=1`
   - 플랫폼 패키지 3개 → 메인 순서. 베타는 `--tag beta`.
   provenance(SLSA)는 CI의 OIDC로만 만들 수 있어 로컬 게시에는 붙지 않습니다. 사용자는 `npm audit signatures`로 확인합니다.
4. **손으로 게시(임시)**: `cd dist/npm/agentos-darwin-arm64 && AGENTOS_PUBLISH=1 npm publish --access public` … 마지막에 메인. tarball을 게시할 때는
   npm이 `prepublishOnly`를 돌리지 않으므로 막이 없습니다 — 폴더에서 게시하세요.
5. 게시 후 확인: 깨끗한 사용자/VM에서 `npm i -g <이름> --ignore-scripts && agentos setup && agentos up && agentos doctor`, 이전 버전에서
   `agentos update --check`/`agentos update`.

## 5. 로컬 검증 (게시 없이)

```sh
docker run -d --name aos-verdaccio -p 127.0.0.1:4873:4873 verdaccio/verdaccio:6     # 임시 레지스트리
# 사용자 토큰: curl -X PUT …/-/user/org.couchdb.user:test → .npmrc (_authToken)
AGENTOS_PUBLISH=1 npm publish dist/npm/*.tgz --registry http://127.0.0.1:4873/ --tag next
npm dist-tag add @agentos-ai/agentos@X latest --registry http://127.0.0.1:4873/
npm i -g --prefix /tmp/p @agentos-ai/agentos --registry http://127.0.0.1:4873/ --ignore-scripts
AGENT_OS_HOME=/tmp/h /tmp/p/bin/agentos setup --port 4410 --registry http://127.0.0.1:4873/
AGENT_OS_HOME=/tmp/h /tmp/p/bin/agentos update --yes
docker rm -f aos-verdaccio && docker rmi verdaccio/verdaccio:6                       # 끝나면 지우기
```

테스트: `tests/integration/npm-package.test.ts`(파일 목록·의존성·manifest·플랫폼 패키지·링크·설치 방식),
`tests/integration/agentos-update.test.ts`(가짜 레지스트리로 확인·적용·자동 롤백·--rollback·채널·status·무결성 거부, migrate dry-run, Control 확인·설정).

# C. GitHub 릴리스 번들 (clone 없이 설치)

README "바로 설치"가 쓰는 배포 단위입니다. npm 레지스트리에 게시하지 않아도 원격 서버에 한 줄로 설치됩니다.

## C1. 자산

태그 `vX.Y.Z`(또는 `vX.Y.Z-beta.N`, 그러면 pre-release)를 push하면 워크플로 `release-binaries`(원본 `infra/github/workflows/release-binaries.yml`,
`sync-dev-branch.sh`가 `.github/workflows/`로 복사)가 그 태그의 GitHub Release에 다음을 올립니다(릴리스가 없으면 만듦):

| 자산 | 만드는 곳 |
|---|---|
| `agentos-<버전>-darwin-arm64.tar.gz` | `macos-15` (arm64) 러너: cargo(host-bridge, host-pty, host-sensors, cache-cleanup, agentos-diskscan) + swiftc·ad-hoc codesign(VZ 실행기) |
| `agentos-<버전>-linux-x64.tar.gz` | `ubuntu-24.04`: 네이티브 도우미는 `rust:1-bookworm` 컨테이너(glibc 2.36) |
| `agentos-<버전>-linux-arm64.tar.gz` | `ubuntu-24.04-arm`: 〃 (에뮬레이션 없음) |
| `SHA256SUMS` | 위 세 파일과 `install.sh`의 sha256 (`sha256sum` 형식) |
| `install.sh` | 태그의 `scripts/install.sh` — `…/releases/latest/download/install.sh`가 늘 최신 설치기 |

각 러너는 번들을 만든 뒤 **자기 번들을 `install.sh`로 임시 홈에 설치해** `agentos --version`·`agentos package verify`가 통과해야 업로드합니다.
이미 있는 태그로 다시 만들기: Actions → release-binaries → Run workflow, `tag: vX.Y.Z`(같은 이름의 자산은 `--clobber`로 바꿈).
워크플로는 `contents: write`(게시 작업만)와 기본 `GITHUB_TOKEN`만 씁니다.

## C2. 번들 구성

`scripts/build-release-bundle.ts`가 `build-npm-package.ts`로 메인 + 해당 플랫폼 패키지를 `npm pack`한 뒤, **그 플랫폼에서**
`npm install -g --prefix <번들> <메인.tgz> <플랫폼.tgz> --ignore-scripts --omit=dev`(= `agentos update`가 하는 설치와 같음)를 합니다.
결과는 npm 전역 prefix 모양이라 `<홈>/releases/<버전>/`에 그대로 풀립니다.

```
agentos-<버전>-<플랫폼>/
  bundle.json                                format agentos-bundle/1, name, version, platform, Node 범위, 빌드 시각, 소스 해시
  bin/agentos -> ../lib/node_modules/@agentos-ai/agentos/bin/agentos.mjs
  lib/node_modules/@agentos-ai/agentos/      npm 패키지 + node_modules (manifest.json 그대로)
  lib/node_modules/@agentos-ai/agentos-<플랫폼>/   네이티브 도우미 (agentos setup이 .build/로 복사)
```

- 플랫폼별 바이너리가 있는 의존성(`@anthropic-ai/claude-agent-sdk-<플랫폼>`, `@esbuild/*`, `@trycua/cua-driver-darwin-arm64` …)은 설치한
  플랫폼 것만 들어갑니다. 그래서 플랫폼마다 그 러너(또는 `--npm-docker auto`: 그 아키텍처의 `node:24.22.1-bookworm` 컨테이너)에서 설치합니다.
- 메인 패키지가 optional로 부르는 플랫폼 패키지는 레지스트리에서 찾지 않게 스코프 레지스트리를 닫힌 주소로 둡니다(Docker 이미지와 같은 방식).
- 빌드는 manifest 검사, tsx 로더·플랫폼 패키지 존재, **모든 심볼릭 링크가 상대 경로이고 번들 안을 가리키는지**(옮겨 풀 수 있는지)를 확인합니다.
- Node 런타임은 넣지 않습니다. `install.sh`가 PATH나 `<홈>/runtime/node`에서 24.22.1+를 찾고, 없으면 nodejs.org 공식 `.tar.gz`를 `SHASUMS256.txt`로 확인해 받습니다.
- 크기(0.1.1-bundle, 2026-12-15, darwin-arm64): **압축 373 MB, 풀면 1.43 GB**(node_modules 1.42 GB). 큰 것: Claude Agent SDK의 darwin-arm64
  바이너리 296 MB, `openclaw` 293 MB, `@trycua/cua-driver-darwin-arm64` 54 MB, `@openclaw/discord` 49 MB. 실행 코드가 import하는 의존성이라
  빼면 기능이 빠집니다 — 줄이려면 (1) 무거운 의존성을 처음 쓸 때 받는 선택 구성요소로 나누거나 (2) `.tar.xz`(대상에 xz 필요) 압축을 검토.

```sh
pnpm exec tsx scripts/build-release-bundle.ts --version 1.2.3 --platform darwin-arm64            # 이 Mac
pnpm exec tsx scripts/build-release-bundle.ts --version 1.2.3 --platform linux-arm64             # 이 Mac의 Docker로 (arm64 네이티브)
# → dist/release/agentos-1.2.3-<플랫폼>.tar.gz, .sha256, SHA256SUMS (dist/release/.work 는 중간 산출물)
```

옵션: `--out DIR`, `--skip-web`, `--native-dir DIR`(이미 빌드한 네이티브 도우미), `--npm-docker auto|always|never`, `--keep-work`.
linux-x64를 Apple Silicon에서 만들면 qemu 에뮬레이션이라 매우 느립니다 — CI에 맡기세요.

## C3. 설치기 `scripts/install.sh`

POSIX sh(`shellcheck -s sh` 통과). 플랫폼 감지(Rosetta 셸은 arm64로, musl·Intel Mac 거부) → root 거부 → Node 확보 → 릴리스 확인 →
`SHA256SUMS` → (이미 `<홈>/releases/<버전>/bundle.json`이 있으면 받지 않음) 번들 받기·체크섬 확인 → `<버전>.staging-<pid>`에 풀고 `bundle.json`
확인 후 이름 바꾸기 → 그 릴리스의 `agentos setup --no-configure`(manifest·링크·네이티브 도우미·`current`) 또는 `--vault`면 전체 `agentos setup` →
`~/.local/bin/agentos`(작은 실행기: `<홈>/current`를 홈의 Node로; 다른 파일이 이미 있으면 바꾸지 않음) → 다음 할 일 안내.
설치 스크립트가 실행하는 자식 프로세스는 `curl … | sh`의 표준입력(스크립트 본문)을 읽지 않습니다.

릴리스를 받는 곳 (스크립트를 고치지 않고 바꿈):

| 경우 | 동작 |
|---|---|
| 공개 저장소 (기본 `jung-geun/agent-os`, `AGENTOS_RELEASE_REPO`/`--repo`) | `github.com/<repo>/releases/latest`가 가리키는 태그 → `…/releases/download/v<버전>/<자산>` (API 호출 없음) |
| 인증이 필요한 저장소(포크 등) + `GH_TOKEN`/`GITHUB_TOKEN` | API `releases/latest`(또는 `releases/tags/v<버전>`) → 자산 id → `releases/assets/<id>`를 `Accept: application/octet-stream`으로. 토큰은 curl 설정(표준입력)으로만 넘김 — 명령줄·출력에 없음, 저장소 호스트로 리디렉션될 때 curl이 Authorization을 넘기지 않음 |
| 인증 필요 + 토큰 없음 + `gh` 로그인 | 공개 주소가 실패하면 `gh auth token`으로 위와 같이 |
| 미러·사내 서버·로컬 폴더 (`AGENTOS_RELEASE_BASE_URL`/`--base-url`, `http(s)://`·`file://`) | `<URL>/SHA256SUMS`에서 이 플랫폼 번들의 버전을 읽고(여럿이면 `--version` 필요) `<URL>/<자산>` |

환경 변수: `AGENTOS_VERSION`, `AGENT_OS_HOME`, `AGENTOS_BIN_DIR`, `AGENTOS_RELEASE_REPO`, `AGENTOS_RELEASE_BASE_URL`, `GH_TOKEN`/`GITHUB_TOKEN`,
`AGENTOS_GITHUB_API`·`AGENTOS_GITHUB_URL`·`AGENTOS_NODE_MIRROR`(다른 끝점; 시험·미러용).

## C4. 업데이트

번들 설치는 npm 설치와 같은 `<홈>/releases` + `current` 구조라 `agentos update`의 전환·헬스 확인·자동 되돌림을 그대로 씁니다.

- `install.sh`를 다시 실행 → 새 버전을 `<홈>/releases/<버전>`에 추가(지금 버전은 그대로) → `agentos update --version <버전>`: 이미 받아 둔
  릴리스면 받지 않고 그 자리에서 manifest·네이티브 도우미·자체 검사(`package verify`) 후 전환. `install.sh --update`는 이것까지 합니다.
- `agentos update --bundle FILE`: 받아 둔 번들 파일(`agentos-<버전>-<플랫폼>.tar.gz`, 이름·`bundle.json`·플랫폼 확인)로 — npm 없이 풀어서 같은 절차.
- `agentos update`(인수 없음)는 npm 레지스트리를 봅니다. 패키지가 게시되지 않았으면 번들 설치에서는 "install.sh를 다시 실행" 안내로 끝납니다.
  Control의 하루 한 번 확인(`update.auto=check`)도 레지스트리 기준이라 번들 설치에서는 새 릴리스를 알리지 못합니다(아직 GitHub 릴리스 확인 없음).

테스트: `tests/integration/install-script.test.ts`(가짜 GitHub 웹·API·nodejs.org: 플랫폼 감지, root·Intel 거부, 번들·Node 체크섬 불일치 거부,
토큰 헤더·자산 id·octet-stream·출력에 토큰 없음, 이미 받은 버전 재사용·새 버전 추가·`--update`, `file://` 폴더, `--vault`,
남의 `agentos` 파일 보존). 실제 시험: dev-mac(macOS arm64)에서 임시 HOME/홈으로 `curl … | sh`(임시 HTTP 서버) → `agentos --version`,
`package verify`, `setup --vault`(다른 포트), `doctor`, 새 버전 추가 → `update --version`, `--rollback`, `update --bundle`.

