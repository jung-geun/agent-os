# 파일 탐색기 · 디스크 탐색기

소유자 전용 데스크톱 앱 두 개. 디스크 사용량을 폴더 단위로 보고(mole `mo analyze`의 "분석" 화면 구조), Finder처럼 폴더를 둘러본다.
삭제는 **휴지통으로 옮기기만** 한다(영구 삭제 없음).

| 앱 | id · 경로 | 파일 |
|---|---|---|
| 디스크 탐색기 | `disk-explorer` · `/disk` | `apps/web/src/disk-explorer.tsx` |
| 파일 탐색기 | `file-explorer` · `/files` | `apps/web/src/file-explorer.tsx` |
| 공통(API·크기 표기·아이콘·메뉴·휴지통 확인창·앱 간 폴더 넘기기) | | `apps/web/src/fs-explorer-shared.tsx`, `fs-explorer.css` |
| 트리맵 배치 | | `apps/web/src/treemap-layout.ts` (squarified) |
| 서버 | | `apps/control/src/disk-explorer.ts`(목록·미리보기·휴지통·보호 규칙), `disk-scan.ts`·`disk-scan-worker.ts`(크기 계산), `disk-explorer-routes.ts` |
| 계약 | | `packages/contracts/src/disk-explorer.ts` |

## 화면

**디스크 탐색기** (mole 분석 화면 구조)
- 위: 경로 브레드크럼(`전체 디스크 › Users › owner`), 요약 줄(`파일 합계 ≥ 312GB + 1개 계산 중 · 파일 N개 · 사용됨 1.2TB / 2TB · 12.4초`)과 진행 막대. 도구 막대: 상위 폴더, 볼륨 선택, 홈, 중지, 다시 계산.
- 왼쪽: 원형 요약(항목별 몫을 고리로) + `N개 항목 · ≥ 크기`, 탭 `현재 폴더 | 큰 파일`, 항목 목록(아이콘·이름·`계산 중 · 397GB` 또는 `84GB · 7%`·몫 막대·`…` 메뉴·`›`), 아래 "우클릭(또는 …)으로 Finder·파일 탐색기·휴지통 이동".
- 오른쪽: squarified 트리맵. 크기에 비례한 둥근 칸, 가운데 아이콘·이름·크기(모노스페이스), 작은 항목은 `N개 항목 ≥ 크기` 묶음 칸. 색은 종류별 차분한 흙빛 팔레트(폴더·캐시·문서·미디어·앱·코드·압축·시스템). 계산 중인 칸은 옅은 빛이 천천히 지나간다(동작 줄이기 설정이면 없음).
- 항목·칸 클릭 = 들어가기, Backspace·브레드크럼 = 위로, 우클릭·`…` = 열기 / Finder에서 보기 / 파일 탐색기에서 열기 / 휴지통으로 이동…
- 배경은 다크에서 짙은 갈색, 라이트에서 따뜻한 미색(`--dx-*` 토큰, `fs-explorer.css`).
- 넓은 창: 목록은 자기 열 안에서 스크롤, 트리맵이 남은 높이를 채움. 좁은 창(≤760px, 모바일): 한 열, 목록 위주 + 낮은 트리맵.

**파일 탐색기** (Finder 목록 보기)
- 사이드바: 즐겨찾기(홈·데스크톱·문서·다운로드·응용 프로그램·AgentOS 작업 공간), 위치(볼륨과 남은 용량).
- 경로 막대, 이름 찾기, 숨김 파일 보기/가리기, `폴더 크기 계산`(디스크 스캔 재사용 → 크기 열에 폴더 크기, 계산 중이면 `≥`), 디스크 탐색기로.
- 표: 이름·수정일·크기·종류, 열 머리로 정렬, 두 번 클릭으로 열기, 우클릭 메뉴(열기·Finder에서 보기·디스크 탐색기에서 보기·휴지통으로 이동…).
- 미리보기 패널: 텍스트 앞부분(64KB), 이미지(25MB까지, `/api/fs/raw`), 문서(PDF·DOCX·HWP 등 — read_document와 같은 `native-documents.ts`의 본문 4000자), 폴더 항목 수.
- 앱 사이 이동(디스크 탐색기 ↔ 파일 탐색기)은 데스크톱이 창 경로의 쿼리를 버리므로 모듈 안 넘기기(`handOff`)로 폴더를 전한다.

## API (모두 소유자 전용 — `agent-route-policy` deny)

| 경로 | 내용 |
|---|---|
| `GET /api/fs/places` | 홈, 즐겨찾기, 볼륨 목록(`/`, `/Volumes/*`; statfs 전체·사용·여유) |
| `GET /api/fs/list?path=&hidden=1&sort=name\|size\|modified\|kind&order=` | 폴더 항목(이름·종류·크기·수정 시각·숨김·심링크 대상·보호·마운트), 5000개 상한 |
| `GET /api/fs/preview?path=` | `text` / `image`(raw URL) / `document` / `folder` / `none` |
| `GET /api/fs/raw?path=` | 이미지 원본(이미지 형식만, `content-security-policy: sandbox`) |
| `POST /api/fs/scan {path, force?}` | 스캔 시작 → `{id, reused}`; 끝난 스캔이 그 폴더(또는 그 트리 안)를 덮으면 재사용 |
| `GET /api/fs/scan/:id?path=&big=` | 그 폴더의 항목별 현재 크기·완료 여부, 전체 진행, 큰 파일, 읽지 못한 폴더 |
| `DELETE /api/fs/scan/:id` | 스캔 중지 |
| `POST /api/fs/trash {path}` | 휴지통으로(아래 보호 규칙) |
| `POST /api/fs/reveal {path}` | Finder에서 보기(macOS) |

읽기는 소유자 세션, 바꾸는 요청은 CSRF 토큰까지 필요. 에이전트 키·위임된 소유자 토큰·에이전트 실행 안의 요청은 403(에이전트는 `exec`로 파일을 다룬다).
응답은 `cache-control: no-store`. 새 이벤트 타입은 없다.

## 크기 계산(스캔)

- `DiskScan`이 worker_threads 몇 개(기본 `min(6, max(2, 코어−2))`, 최대 8)로 폴더를 걷는다. 각 스레드는 동기 `readdirSync`(이름) + 항목마다 `lstatSync`.
- 위쪽 4단계는 폴더마다 따로 읽어 **트리를 남긴다**("list" 작업): 그 안 폴더는 새 스캔 없이 바로 열린다. 더 깊은 폴더는 한 스레드가 통째로 걷는다("walk").
- 크기 = 할당 크기(blocks×512, `du`와 같음). 걷는 동안 계속 커지고(`≥`), 아래가 다 끝나면 `done`.
- **같은 장치만**(다른 st_dev는 마운트로 표시만), **심링크 따라가지 않음**(lstat), **하드링크 한 번**(nlink>1이면 dev:inode로 중복 제외), **권한 없는 폴더는 건너뛰고 개수·경로 표시**.
- 상한: 15분, 3천만 항목(`limited`), 동시에 2개(새 스캔이 가장 오래된 것을 멈춤). 끝난 결과는 메모리에 10분, 12개까지.
- 큰 파일: 1MB 넘는 파일 중 상위 200개(보호 경로 안은 제외).
- AgentOS 보호 경로(`private/`)는 크기에 포함하되 안을 나열하지도, 큰 파일로 이름을 내지도 않는다.

### 측정 (개발 서버, macOS 27 · 8코어 · 홈 폴더, 같은 캐시 상태에서 연달아)

홈 폴더 147 GiB · 파일 189만 개 · 폴더 24만 개(항목 213만), `scripts/disk-scan-bench.ts ~ 1,2,4,6,8`:

| 방법 | 시간 | 합계 | du 대비 |
|---|---|---|---|
| `du -sk` | 54.4초 | 147.23 GiB | — |
| DiskScan 1스레드 | 58.5초 | 147.23 GiB | 0.00% |
| DiskScan 2스레드 | 31.5초 | 147.37 GiB | +0.10% |
| DiskScan 4스레드 | 18.6초 | 147.37 GiB | +0.10% |
| **DiskScan 6스레드 (8코어의 기본값)** | **16.6초** | 147.37 GiB | +0.10% |
| DiskScan 8스레드 | 17.7초 | 147.37 GiB | +0.10% |
| async `opendir`+`lstat` (동시 64, libuv 스레드 풀) | 22.8초 | 147.37 GiB | +0.10% |

(+0.10%는 du가 돈 뒤 홈에서 늘어난 140MB — 같은 순간의 1스레드는 du와 바이트까지 같다.)
판단: 한 스레드의 동기 readdir+lstat는 du와 비슷하고, 디스크 I/O를 여러 스레드로 겹치면 약 3.3배 빨라진다. 6스레드 이후는 더 빨라지지 않는다.
async fs는 libuv 스레드 풀(기본 4)을 서버의 다른 파일 작업과 나눠 쓰고 더 느려서 쓰지 않았다. `du -sk` 하위 프로세스 병렬은 폴더별 진행(“계산 중 ≥”)과 하드링크 중복 제외를 프로세스 사이에서 할 수 없어 쓰지 않았다.

실제 라우트로(`scripts/disk-explorer-live.ts ~`, Fastify + `/api/fs/scan` 폴링, 웹과 같은 0.9초 간격): 첫 항목 1.0초, 끝 17.2초 / 19.0초(두 번), `du -sk` 56.0초 / 56.3초.
합계 차이 0.00% / −0.15%(두 번째는 스캔과 du 사이에 홈이 바뀜), 큰 폴더 8개(Library 71.27 GiB 등)는 두 번 모두 du와 0.00%.

`scripts/disk-scan-bench.ts <폴더> [스레드…]`(du·DiskScan·async 비교), `scripts/disk-explorer-live.ts [폴더]`(실제 라우트로 스캔하고 `du -sk`와 폴더별 비교).

### 기본 Rust 스캐너 (1단계 PR 2)

v0.1.60부터 저장한 값이 없으면 `impl.diskScan=rust`다. 설정 → AgentOS 설정 → 디스크 탐색기에서 **소유자만** `ts` 또는 `rust`를 저장할 수 있다. 저장한 `ts`는 업데이트 뒤에도 그대로다. 다음 **새** 스캔부터 재시작 없이 적용된다. 캐시된 결과를 쓰지 않으려면 다시 계산을 누른다. 무중단 업데이트 중 두 세대가 같은 `impl-disk-scan` 파일과 `ts`/`rust` 문자열을 읽는다. 값이 없으면 이전 세대만 종전 기본값인 TS를 쓰며, 새 세대가 기본값을 저장하지 않는다.

- `infra/disk-scan`은 외부 crate 없는 일회성 프로세스다. `--root`, `--threads`(1~8), `--max-items`, `--max-seconds`, `--depth`를 받고, stdin EOF 또는 SIGTERM으로 멈춘다. 새 서비스·소켓·공개 이벤트는 없다.
- stdout의 NDJSON은 `listed`(폴더 한 층), `progress`(걸은 하위 트리의 증분), `walked`(그 작업 완료), `end`(종료 상태) 순의 작업 메시지다. 여러 폴더의 증분은 서로 섞일 수 있다. 루트 자체의 할당량은 Control에서 더한다. 두 구현은 같은 집계·정렬·캐시·`FsScanResponse`를 쓴다. 별도의 Rust용 공개 트리 스키마는 없다.
- macOS는 `getattrlistbulk`로 메타데이터를 묶어 읽고, 지원하지 않는 속성은 `symlink_metadata`로 확인한다. Linux는 열린 디렉터리를 기준으로 탐색한다. `du`처럼 할당량을 세고, 마운트는 표시만 한다(macOS `/`의 데이터 볼륨 예외는 TS와 같다). 하드링크 파일의 할당량은 장치·inode당 한 번이고 파일 이름은 각각 표시된다. 여러 폴더에 걸친 링크의 할당량은 먼저 집계한 폴더에 귀속된다.
- 루트 검증·권한·휴지통은 계속 서버 책임이다. 보호 폴더는 용량만 세며 자식 이름·큰 파일·권한 오류의 경로를 노출하지 않는다. 서버는 시간·동시 실행 수·취소를 계속 강제하고, Rust도 항목·시간 상한을 검사한다.
- 바이너리는 실행 중인 코드와 같은 설치 루트의 `.build/disk-scan/agentos-diskscan`을 쓴다. 누락·실행 권한/시작 실패·잘린/잘못된 JSON·비정상 종료·무응답(통상 10초) 때 자식을 닫고 **부분 결과를 폐기한 뒤** 같은 ID·상한·전체 마감 시간 안에서 TS 워커를 한 번 시작한다. 마감이 이미 지났다면 시간을 늘리지 않고 `limited`로 끝낸다. 스캐너가 정상으로 반환한 시간/항목 상한과 사용자 취소는 실패가 아니다.
- 설정의 상태와 `agentos doctor`가 마지막 Rust 실패 사유를 표시한다(해당 Control 세대에서 다음 Rust 성공까지). Control 로그에는 세대당 첫 실패만 남기며 이유에 스캔 경로·파일명을 넣지 않는다.

**로컬 빌드**: 저장소에서 `scripts/build-disk-scan.sh` (`cargo build --release --offline --locked`), 단위 시험은 `cd infra/disk-scan && cargo test --offline --locked`. macOS arm64 배포 하한은 host-bridge와 같은 14.0. 바이너리를 빌드한 뒤 `tests/integration/disk-scan-rust.test.ts`를 실행해야 네이티브 차등 시험이 활성화된다. 바이너리 없는 설치도 폴백 시험은 돈다.

**Linux 크로스 빌드**: Rust 표준 라이브러리 타깃과 링커를 준비하고 `scripts/build-disk-scan.sh aarch64-unknown-linux-musl` 또는 `scripts/build-disk-scan.sh x86_64-unknown-linux-musl`. `.build/disk-scan/<target>/agentos-diskscan`에 써서 현재 머신 바이너리를 덮지 않는다. 개발 서버(macOS arm64)에서는 두 musl 타깃과 툴체인 내 `rust-lld`를 각각 `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER`·`CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER`로 지정해 링크했다. Linux 컨테이너에서 하드링크·심링크 스모크까지 확인했다(arm64 네이티브, x64 에뮬레이션). x64 실기기 성능은 측정하지 않았다.

**릴리스**: darwin-arm64, linux-arm64, linux-x64의 번들 및 플랫폼 npm 패키지에 `bin/agentos-diskscan`을 필수로 넣는다. 해시 검증을 거쳐 `setup`이 `.build/disk-scan/`으로 복사하고, 릴리스 CI는 임시 홈에 설치해 실제 바이너리를 실행한다. Docker 이미지는 같은 Linux 플랫폼 패키지를 쓰며, bootc OS 이미지는 빌드 때 이 경로에 넣고 서비스 사용자로 실행 권한을 검사한다. Linux 소스 설치와 스테이징 빌드도 소스 헬퍼를 빌드한다. 바이너리가 없는 기존 설치에서는 TS로 스캔할 수 있다. 종전 릴리스 빌드는 스캐너를 컴파일하거나 플랫폼 패키지에 넣지 않았으므로, 별도로 빌드하지 않은 설치에서 `rust`를 골라도 TS로 대체됐다.

#### v0.1.60 배포 검증: neo 실측 (macOS arm64, Node 24.22.1)

고정된 임시 트리 두 개(파일당 4 KiB)를 각각 `scripts/disk-scan-bench.ts <폴더> 6 --no-du --no-async --details [--rust]`로 스캔했다. 매번 새 Node 프로세스, 구현당 3회, TS→Rust / Rust→TS / TS→Rust 순서. 시간은 `DiskScan` 생성부터 완료까지, Node RSS는 벤치 내 50 ms 표본 및 종료 시점 중 시험별 최댓값이다. 표의 Node RSS는 세 번 중 최대(십진 MB), Rust 자식 RSS는 같은 트리·스레드·깊이의 별도 실행에서 `/usr/bin/time -l`로 측정했다. 부모와 자식의 기록 시점이 다르므로 두 피크를 동시 피크로 합산하지 않았다.

| 트리 | 방법 | 시간 중앙값 (3회 범위) | Node 피크 RSS | Rust 자식 피크 RSS | 할당 바이트 / 파일 / 폴더 / 항목 |
|---|---|---:|---:|---:|---|
| 작은 트리 | TS | 73 ms (69–139) | 284.84 MB | — | 65,536 / 16 / 14 / 30 |
| 작은 트리 | Rust | 10 ms (9–215) | 84.30 MB | 2.03 MB | 65,536 / 16 / 14 / 30 |
| 큰 트리 | TS | 117 ms (115–122) | 204.72 MB | — | 196,608,000 / 48,000 / 592 / 48,592 |
| 큰 트리 | Rust | 31 ms (28–35) | 88.77 MB | 2.31 MB | 196,608,000 / 48,000 / 592 / 48,592 |

두 구현과 `du -sk`의 할당량은 일치했다(64 KiB, 192,000 KiB). 두 트리 모두 권한 거부·마운트 수는 0. 큰 트리의 Rust 중앙값은 3.8배 빨랐고, Rust 사용 시 Node의 RSS 증가는 최대 7.08 MB였다. 작은 트리 첫 실행에서는 **Rust 215 ms / TS 139 ms**로 오히려 느렸다(원인 미분리). 짧은 실행의 RSS 표본은 순간 피크를 놓칠 수 있고, 홈 규모의 Control RSS 목표는 아래 과거 측정에서 달성하지 못했으므로 이 고정 트리 숫자를 일반화하지 않는다.

#### 이전 개발 서버 실측 (macOS arm64, Node 24.22.1, 같은 홈)

`du -sk "$HOME"` → `scripts/disk-scan-bench.ts "$HOME" 6 --no-du --no-async --details` → `… 6,1,2,3,4,5,7,8 --rust --no-du --no-async --details` 순서. 홈은 과거 측정과 달리 이때 약 136 GiB·200만 항목이었다. 스캔 시간은 Control의 `DiskScan` 생성부터 `finished`까지다.

| 방법 | 시간 | 할당량 | du 대비 | 프로세스 RSS |
|---|---:|---:|---:|---|
| du -sk | 52.82 s | 146,273,824,768 B | 기준 | 16.89 MB |
| TS 6 | 19.36 s | 146,282,278,912 B | +0.006% | Node+워커 369.72 MB |
| Rust 6 | 9.14 s (**2.12배**) | 146,413,727,744 B | +0.096% | 스캐너 **4.57 MB**, 호출 Node 112.20 MB |

RSS는 십진 MB. TS 워커는 별도 프로세스가 아니다. Node는 실행 중 50 ms 간격 RSS 최댓값, Rust 자식은 같은 인자·stdin 파이프를 사용한 별도 실행에서 `/usr/bin/time -l`의 최대 RSS(4,571,136 B)다. 상위 폴더 8개 이름·순위는 일치했다. 호출 Node 기준 RSS 증가는 TS +270.86 MB → Rust **+30.75 MB**: 스캐너 ≤30 MB 목표는 통과했지만, 계획의 **Control 증가 ≤10 MB는 이 벤치에서 달성하지 못했다**. 현재는 상위 트리와 열어볼 캐시를 여전히 Node가 보관한다.

| Rust 스레드 | 시간 (s) | 홈 합계 (B) |
|---:|---:|---:|
| 1 | 37.09 | 146,429,267,968 |
| 2 | 18.63 | 146,566,144,000 |
| 3 | 13.80 | 146,566,463,488 |
| 4 | 10.61 | 146,566,500,352 |
| 5 | 8.32 | 146,566,631,424 |
| 6 | 9.14 | 146,413,727,744 |
| 7 | 7.45 | 146,566,635,520 |
| 8 | 8.03 | 146,565,087,232 |

실행 사이 홈이 변했다(항목 2,003,523~2,003,566): ±0.5% 이내이지만 같은 시점의 홈 전체를 바이트 단위로 비교한 것은 아니다. 별도로 같은 홈의 변하지 않은 하위 폴더는 **1~8 모두 10,027,716,608 B·171,009 항목**이었다. 가짜 고정 트리에서도 1~8 합계가 같고 TS와 하위 트리·권한 오류·큰 파일·심링크/하드링크가 일치했다.

## 안전 규칙

- 경로는 절대 경로만. 기본은 홈, 소유자는 `/`부터 볼 수 있다.
- **AgentOS 보호 경로**(`config.privateDir`, 실제 경로 포함): 목록에는 `보호` 표시로 보이지만 들어가기·미리보기·원본·스캔·휴지통 모두 403. 심링크로 우회해도(경로를 realpath로 풀어 확인) 거부.
- **휴지통 거부**: 보호 경로와 그 안, AgentOS 설치(`current`·`releases`·`runtime`)와 그것을 담은 폴더, AgentOS 작업 공간과 그것을 담은 폴더, 시스템 트리(`/System`·`/usr`·`/bin`·`/sbin`·`/etc`…)와 시스템 폴더(`/`·`/Library`·`/Applications`·`/Users`·`/Volumes`·`/opt/homebrew`…), 홈과 그것을 담은 폴더, 홈의 기본 폴더(데스크톱·문서·다운로드·라이브러리·사진…), 볼륨 마운트 지점.
- 심링크는 링크 자체만 옮긴다(대상은 그대로). 링크를 거친 경로(`link/파일`)는 실제 위치로 풀어 같은 규칙으로 검사.
- 휴지통 이동: macOS `/usr/bin/trash`(있으면) → 없으면 Finder(AppleScript `delete`), Linux는 freedesktop 휴지통. 웹은 확인창(위치·크기·"되돌릴 수 있음")을 거친 뒤에만 요청한다.

## 테스트

- `tests/integration/disk-explorer.test.ts` — 가짜 트리: `du -sk`와 1% 안, 심링크 미추적, 하드링크 한 번, 권한 없는 폴더, 마운트 경계(hdiutil 디스크 이미지), 취소·항목·시간 상한, 1~8 스레드 같은 합, 휴지통 보호 경로 거부, 목록·정렬·미리보기, 라우트(소유자·CSRF·정책 deny), squarified 면적 비례·겹침 없음·묶음 칸.
- `tests/integration/disk-explorer-browser.test.ts` — 가짜 API(`disk-explorer-ui-fixtures.ts`)로 들어가기·브레드크럼·Backspace·큰 파일 탭·트리맵 칸 클릭·휴지통 확인·파일 탐색기 정렬·미리보기·420px.
- UI 감사(`ui-window-audit-fixtures.ts`): `file-explorer`, `file-explorer-preview`, `file-explorer-sizes`, `disk-explorer`, `disk-explorer-big`, `disk-explorer-menu`, `disk-explorer-trash`.
