# agentos-fast — 로컬 설치 요약

`agentos-fast`는 기존 [`agentos`](../README.md#터미널-도구-agentos) 옆에 두는 읽기 전용 Go CLI다. Node나 데몬이 필요 없는 **클라이언트**이며, 실행 중인 로컬 Control이 데이터를 제공한다. TUI·채팅·설정·업데이트 실행은 계속 `agentos`를 쓴다. [전환 계획](rust-go-plan.md)의 사람용 입구에 해당한다.

```sh
agentos-fast status
agentos-fast disk ~/Downloads --top 5
agentos-fast metrics --json
agentos-fast --home /path/to/agentos status --json
```

| 명령 | 읽는 값 |
|---|---|
| `status` | Control health, supervisor·host-bridge의 프로세스 기록과 실제 시작 시각·명령, 버전·마지막 업데이트 결과·알려진 최신 버전, 에이전트·모델·기억 저장소·Discord, 열린 질문·확인 카드·실행 중 작업 수. 설치/모델 연결을 다시 점검하거나 업데이트를 조회하러 인터넷에 나가지 않는다. 상세 진단·업그레이드 제안 이력은 `agentos status`/`doctor`. |
| `disk [경로] [--top N]` | 볼륨별 사용/전체 용량, 선택한 경로(기본: 사용자의 홈)의 **직계 하위 폴더**를 할당 바이트 내림차순으로 표시한다. N은 기본 10, 범위 1~50. 막대는 가장 큰 항목이 아니라 선택한 폴더 전체 대비 비율(직속 파일도 분모에 포함)이다. `partial:true`/‘부분 집계’는 상한에 닿았거나 읽지 못한 항목이 있어 크기와 순위가 잠정값이라는 뜻이다. |
| `metrics` | 같은 Control 지표 샘플의 CPU 사용률, 메모리·디스크 사용/전체, 초당 네트워크 수신·송신. 첫 샘플/센서 미지원은 `null`/‘측정값 없음’이며 0과 구분한다. |

세 명령 모두 `--json`이면 표·색 없이 한 개의 JSON 객체를 stdout에 쓴다. `--help`로 사용법을 본다. 터미널에서만 제목을 강조하며 `NO_COLOR`로 끈다(Windows는 무색). 종료 코드: **0** 성공, **1** 접속·권한·응답/출력 오류, **2** 잘못된 사용법. 오류는 stderr 한 줄이며 서버 오류 본문을 출력하지 않는다.

## 접속과 안전장치

- `--home` → `AGENT_OS_HOME` → Node CLI와 같은 기본 경로: Linux는 절대 경로 `$XDG_DATA_HOME/agentos` 또는 `~/.local/share/agentos`, 그 밖에는 `~/Library/Application Support/AgentOS`.
- `<홈>/private/config.json`의 `controlPort`(생략 시 4310)와 `private/cli-owner-token`을 읽는다. `publicUrl`·환경 프록시·리다이렉트는 사용하지 않는다. health에는 토큰을 보내지 않고, 인증된 GET은 `127.0.0.1`의 `/api/cli/`로만 보낸다. 401이면 파일에서 토큰이 바뀐 경우에만 1회 재시도한다. 파일 내용, 헤더, 원격 오류 본문은 표시하지 않는다.
- POSIX에서는 소유자가 다르거나 `private`/파일에 그룹·기타 권한이 있으면 경고하고 접속하지 않는다(디렉터리 0700, 파일 0600 권장). 심볼릭 링크·특수 파일을 거부한다. Windows에서는 현재 사용자 소유 여부와 DACL을 검사한다(현재 사용자·SYSTEM·Administrators 외 허용 ACE 또는 해석하지 못하는 ACE는 거부).
- 웹 `/api/fs/*`와 `/api/system/metrics`는 웹 세션용이다. 이 CLI용 Control은 **별도의 GET** `/api/cli/status`, `/api/cli/disk`, `/api/cli/metrics`로 같은 서비스의 필요한 필드만 투영한다. 기존 CLI와 같은 루프백·토큰·브라우저/프록시 배제 검사, 에이전트 라우트 정책 `deny`를 사용한다. 이전 Control에 이 경로가 없으면 404로 종료한다. 다른 인증 수단으로 재시도하지 않는다.
- 디스크는 기존 탐색기의 보호 경로 검사와 `DiskScan`의 할당 크기 계산을 쓴다. 요청당 두 스레드, 5초/25만 항목 상한, Control당 CLI 조회 한 건. **웹의 스캔 작업을 시작·취소하지 않고**, 연결이 닫히면 해당 조회 계산만 멈춘다. 파일 본문·프로세스 명령행·질문 내용은 응답에 포함하지 않는다.

## 빌드와 릴리스 제안

```sh
(cd infra/agentos-go && go test ./...)
scripts/build-agentos-go.sh
.build/agentos-go/darwin-arm64/agentos-fast status
```

Go 1.24 이상, 표준 라이브러리만 사용한다. 빌드 호스트의 로컬 Go로 `CGO_ENABLED=0`, 외부 모듈/툴체인 다운로드 없이 darwin-arm64·linux-amd64(x64)·linux-arm64·windows-amd64를 만들고 바이트 수를 출력한다. 결과는 `.build/agentos-go/<OS-ARCH>/agentos-fast[.exe]`. Linux는 정적 ELF이며 macOS/Windows는 단일 실행 파일로 배포하되 OS 시스템 라이브러리는 사용한다.

**제안만:** 릴리스 만들 때 대상 플랫폼의 바이너리 하나를 기존 `agentos`와 별도 이름으로 번들 `bin/`에 포함하고, 다른 네이티브 도구와 같은 방식으로 매니페스트의 크기·해시를 검증한다. CI·설치기·PATH·기존 `agentos` 링크는 이번 버전에서 바꾸지 않는다.

### 개발 서버 검증 (macOS arm64)

Go 1.26.1로 만든 단일 실행 파일 크기:

| darwin-arm64 | linux-amd64 | linux-arm64 | windows-amd64 |
|---:|---:|---:|---:|
| 5,951,874 B | 6,320,290 B | 5,832,866 B | 6,367,232 B |

재현: Node 24.22.1과 이 사본의 `tsx`, 빌드한 `agentos-fast`, 기존 네이티브 헬퍼(`.build/host-bridge`, `.build/metrics`)를 준비하고 `bash infra/agentos-go/testdata/smoke.sh`를 실행한다. 스크립트는 새 비공개 홈과 네 개의 임시 포트를 고른다. Docker·게이트웨이·supervisor 없이 실제 Control과 host-bridge만 실행하며, 끝나면 둘을 종료하고 홈을 삭제한다. 플랫폼별 실행 검증 범위는 macOS arm64이고 나머지 세 플랫폼은 크로스 빌드만 확인했다.

**`status` 끝까지 걸린 시간** (macOS 27.3 arm64, 메모리 8 GiB, Control 0.1.44, 설치 소스 사본):

| 같은 로컬 Control | 중앙값 (50회) | p95 | 최대 RSS (`/usr/bin/time -l`) |
|---|---:|---:|---:|
| `scripts/bin/agentos status` (Node+tsx) | 736.09 ms | 958.54 ms | 314,834,944 B |
| `agentos-fast status` | **26.77 ms** | **39.80 ms** | **10,780,672 B** |

각각 한 번 예열한 뒤 새 프로세스 시작 직전부터 stdout 수집·종료까지 쟀다(각 50회 성공, 두 명령 순서를 번갈아 바꿈, p95는 정렬한 48번째). 읽기 한도는 그대로 두고 비교 쌍 사이 대기 2.5초는 시간에서 제외했다. RSS는 같은 명령을 각각 한 번 더 실행해 얻은 값이며 Control의 RSS가 아니다. 이 조건에서 중앙값은 약 27.5배 빨랐고 p95도 50 ms 이하였다. Go 쪽은 전체 TUI용 개요가 아닌 제한된 상태 요약을 조회하므로, 수치가 언어 런타임 차이만을 나타내지는 않는다.
