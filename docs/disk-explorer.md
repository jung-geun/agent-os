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
