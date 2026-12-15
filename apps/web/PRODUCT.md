# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

React 19, Vite, React Router, TanStack Query, native accessible controls, xterm. Fastify 5와 동일 origin. 웹 데스크탑은 앱별 MemoryRouter와 공유 QueryClient로 실제 창을 실행하며 앱 전체를 iframe으로 감싸지 않는다. 에이전트의 컴퓨터는 실제 게스트 PNG 관찰·입력과 별도 AgentOS 브라우저를 같은 창에서 구분하고, 원본 호스트 계정·쿠키와 합치지 않는다.

## Users

자신의 macOS Apple Silicon 장비에서 여러 에이전트를 운영하는 소유자 1명. 외부 지식 클라이언트는 소유자가 개별 범위를 승인한다.

## Product Purpose

호스트 OpenClaw/Hermes 연결과 연결이 없는 호스트의 명시 신규 설치, 소유자 Docker 콘솔·격리 Pi 작업·지식·에이전트 전용 컴퓨터를 운영한다. 내부 관리 Main identity는 만들지 않는다. 연결 관리와 메인 에이전트가 직접 사용하는 게스트 자원은 별도 권한 경계이며, 기존 daemon을 탐색·연결하는 행위로 그 프로세스나 설정을 변경하지 않는다.

## Operating Context

macOS control plane, Linux ARM64 OpenShell sandbox, 별도 macOS host bridge. Obsidian Markdown 원본과 PostgreSQL 파생 인덱스. 실제 작업·긴 대화·로그·터미널을 반복해서 사용하는 운영 화면이다.

## Capabilities and Constraints

기본 언어 한국어. 도구명·프로토콜·ID는 원문. agent/session/sandbox 수명은 별도. 실패·취소·중단을 성공으로 표시하지 않는다. graph canvas, 장식 dashboard, 가짜 실행 결과를 만들지 않는다. Secret readback은 없다.

2026-11-06 확정: 중복 workspace/OpenClaw 콘솔·구 Linux desktop·파일 스테이션·음성 live UI는 퇴역하며 이력·볼륨은 보존한다. 후속 요청에 따라 `agent-screen` / `/agent-screen`은 **에이전트의 컴퓨터**로 통합한다. macOS 호스트는 Apple VZ macOS 게스트, Linux 호스트는 해당 아키텍처의 독립 Linux 컨테이너를 사용한다. 실제 backend의 `platform`/`runtimeKind`가 기준이며 브라우저 UA로 정하지 않는다. `macos-vm` / `/macos-vm` ID는 컴퓨터 관리 경로로 유지하지만 중복 런처는 숨긴다. 과거 Linux desktop/음성 배포 증거는 새 컴퓨터 구현이나 운영 반영 증거가 아니다.

## Product Principles

- 완료한 실제 실행과 미설정을 구분한다.
- 권한과 실행 위치를 작업 옆에서 확인한다.
- 원본과 이력·workspace를 자동 삭제하지 않는다.
- 일반적인 접근 가능한 웹 control을 사용한다.

## 확정된 웹 데스크탑 경험

사용자의 시각 방향은 **macOS 네이티브 감각의 멀티윈도우 웹 바탕화면**이다. 앱/폴더에서 여러 실제 앱 창을 쓰는 구조를 유지한다. 사이드바·장식 dashboard로 돌아가지 않으며 macOS/Linux를 에뮬레이션하거나 호스트 설치 에이전트 권한을 sandbox로 위장하지 않는다.

- `/`의 앱 메뉴·검색에서 호스트 연결·Docker·서브 에이전트·에이전트의 컴퓨터·제어판·라이브러리를 열고 floating Dock으로 실제 창을 전환한다. 같은 앱은 기존 창을 활성화한다. 모든 앱 타일 아래 고정 버튼은 없으며 **Dock 드래그앤드롭 또는 우클릭·Shift+F10/ContextMenu 옵션**으로 고정/해제한다. 드래그 뒤 클릭으로 앱을 열지 않으며 Dock 밖으로 끌어 제거하는 동작과 공유 pin 저장을 유지한다. 파일 스테이션·음성 진입점은 없다.
- 창 왼쪽 traffic light에 닫기·최소화·최대화/복원을 배치한다. 포커스/앞뒤 순서·이동·**네 변/네 모서리 8방향 pointer resize**와 반대편 edge 유지·키보드 조절을 제공한다. 우측 리소스 위젯은 넓은 화면에서 바탕화면 레이어에, 좁은/낮은 화면에서 compact 띠에 남는다.
- 바탕화면은 **모든 인증된 브라우저가 공유하는 하나의 서버 소유 데스크탑**이다(Figma형). 창·위치/크기·최대화/최소화·포커스·스크롤·Dock 고정·테마가 즉시 수렴하고 피어 커서와 접속 수가 보인다. 모든 기기가 1600×900 논리 캔버스를 화면에 맞춰 축소해 보여 작은 화면이 공유 좌표를 덮지 않는다. 연결 중/오프라인 상태를 숨기지 않으며, 다른 사람이 닫은 창도 이 화면의 닫기 guard가 끝난 뒤에만 닫는다. 비밀·인증/승인 창·입력 초안은 공유하지 않는다.
- 이 화면의 카메라는 각 브라우저에서 독립적으로 이동·확대·축소하며 `전체 보기`로 공유 캔버스를 복원한다. 카메라 이동은 공유 창 좌표를 수정하지 않는다. 시스템 위젯·메뉴·Dock은 고정 UI다.
- 호스트 연결의 정식 앱은 `external-agents` / `/external-agents` 하나다. `/openclaw`·`/workspace`는 그 경로로 이동하며 중복 창이나 Dock 항목을 만들지 않는다. 호스트 탭은 로컬 시스템 에이전트의 설치·업데이트·시작/중지·제거·마이그레이션과 승인된 AgentOS 도구 연결을 관리한다. 원격 탭은 외부 Hermes/OpenClaw의 세션·이력 조회와 메시지 전송만 지원하며 AgentOS 제어 권한은 부여하지 않는다. 공유/복원 경로는 검증된 `?tab=remote`와 지식 인용의 UUID 또는 `weak:` SHA-256 `?id=`만 보존한다. 임의 query·연결/세션 키·인증값은 저장하지 않는다.
- 기존 OpenClaw의 마지막 서버 인증·연결 결과와 점검 시각을 설치 관리 영역 위에 표시한다. 각 연결에서 도구 권한 승인, 호스트 플러그인/MCP 설정·로드 확인, 최근 인증 heartbeat/도구 요청을 분리한다. heartbeat는 현재 대화의 도구 목록이나 실행 성공을 뜻하지 않는다.
- `task-console` / `/task-console`은 소유자가 프롬프트를 보내고 진행 과정을 한 곳에서 보는 창이다. 대상은 연결된 OpenClaw 게이트웨이(세션 생성·이어가기)와 활성 Pi 서브 에이전트이며 Hermes는 세션 실시간 이벤트가 없어 제외한다. 진행 표시는 기록된 사실만 쓴다: OpenClaw는 Gateway 세션 이벤트와 그 연결의 `standalone.control_activity`(호출마다 한 줄, 늦게 온 시작 이벤트가 끝난 호출을 되살리지 않음)이고, OpenClaw 자체 도구는 AgentOS가 볼 수 없다고 명시한다. 전송이 불확실하면 자동 재전송 없이 같은 요청 키로만 명시적으로 다시 보낸다. 브라우저 도구 활동이 오면 실시간 브라우저 패널을 자동으로 연다. 이 앱은 소유자 전용이라 공유 데스크탑에서 에이전트 화면에는 자리표시자만 보인다.
- 로컬 호스트 연결이 있으면 탐색·추가 로컬 등록·새 호스트 설치/이전을 잠그며 서버도 동일하게 검사한다. 연결 목록 실패도 새 설치 허용이 아니다. 기존 관리 런타임의 업데이트·중지·제거와 읽기 전용 로그는 별개다. 과거 standalone 제어 기록은 이름을 정확히 확인해 제거하며 원본 토큰과 사용한 게스트 효과를 먼저 회수한다. 연결 기록 제거로 외부 daemon을 재시작·제거하지 않는다.
- `0016_shared_desktop_presentation.sql`은 저장된 workspace 창을 external-agents로 합치되 이미 존재하는 정식 창의 위치/크기/상태를 우선한다. linux-computer는 macos-vm으로 옮기고 files/voice 표시만 제거하며 창 순서·활성 창·스크롤·고정을 정식 ID/경로로 정리한다. 과거 SQL migration과 실행 데이터는 바꾸지 않는다.
- 시스템 상태는 실제 Control·호스트 연결·게스트 실행 결과를 표시한다. 연결/heartbeat를 모델 추론 성공으로 표시하지 않으며, 구 Main·퇴역 음성/desktop 상태를 새 게스트처럼 보여주지 않는다.
- 호스트 창 닫기는 관측 종료이지 외부 작업 취소/daemon 종료가 아니다. 컴퓨터 같이 보기도 게스트나 모델을 자동 시작하지 않는다. 소유자 설정·컴퓨터 관리 창은 owner-only이며 에이전트는 별도 승인된 컴퓨터 도구를 사용한다.
- 에이전트의 컴퓨터는 실제 게스트와 **AgentOS 내부 화면**을 탭으로 구분한다. 게스트는 PNG 관찰·마우스/키보드·드래그·스크롤·텍스트·전체 화면·시스템 키를 제공한다. 소유자 takeover/release는 controller epoch로 오래된 탭과 에이전트의 새 도구 입력을 차단하며 재생하지 않는다. idle 전환은 열린 앱·설치·파일을 유지하고 활성 명령 취소나 할당/원본 회수는 게스트 종료를 요구할 수 있다. 도구 권한 전환은 이미 실행한 게스트 코드의 격리 경계가 아니므로 개인 계정·호스트 비밀을 게스트에 넣지 않는다.
- `브라우저 (Chromium)` 탭은 컴퓨터를 시작하지 않고 쓰는 격리 Chromium의 실시간 화면이다. Chromium이 밀어 주는 JPEG 프레임을 캔버스에 그리고(최신 프레임만 디코딩), 상태·제어권·탭 목록은 소켓 이벤트와 3초 폴링으로 보강한다. `제어권 가져오기` 뒤에만 마우스(프레임당 한 번으로 합친 이동)·휠·키보드·한글 조합 완료 텍스트·붙여넣기가 소켓으로 즉시 전달되고, 주소 입력·뒤로/앞으로·새 탭·탭 전환은 단일 명령으로 간다. 중지는 확인 대화상자를 거치며 탭·임시 프로필이 사라진다. 에이전트가 제어 중일 때와 소유자가 제어 중일 때를 `에이전트 제어 허용`/`내가 제어 중`으로 구분한다.
- 메인 OpenClaw/Hermes는 `vm:use`와 정확한 guest/actor/`exec` 할당으로 자기 컴퓨터만 시작·종료·재시작하고 게스트 관리자 작업을 한다. 화면 관찰/입력만 승인된 할당에는 lifecycle 권한이 없다. 생성·삭제·할당·회수·takeover는 소유자 전용이다. 기본 할당은 회수할 때까지이며 정상 run 완료나 stop/restart로 지우지 않는다. 게스트 root는 호스트 권한이 아니며 Linux 컨테이너는 호스트 커널을 공유한다.
- AgentOS 내부 화면은 기존 `shell-screen`의 별도 agent-authenticated 브라우저와 실제 커서다. 소유자 DOM·쿠키를 공유하지 않으며 계정·인증·보호된 승인 조작을 거부한다. 기존 `screen:use`·frame/epoch·source-bound credential·resize/회수 경계를 유지하고 게스트 OS 권한과 합치지 않는다.
- 외부 OpenClaw/Hermes는 명시 주소/토큰 등록·연결과 실제 capability·상태·기존 세션/이력으로 표시한다. 원격 데이터는 신뢰하지 않고 자동 실행하지 않으며 연결 해제가 외부 시스템/작업 정지라고 주장하지 않는다. 전송은 명시 입력·지속 UUID로만 접수하며 불확실한 응답을 성공이나 자동 재전송으로 바꾸지 않는다.
- 에이전트가 AgentOS를 조작하는 반대 방향은 서버 접속과 별도 승인·heartbeat/요청45초 freshness·마지막 활동으로 표시한다. 작은 알림은 전달/적용/거절/불확실을 구분하며 최대3개다. 과거 알림·입력문·PNG·raw error를 재생하지 않고 heartbeat로 모델/채널 readiness를 주장하지 않는다.
- 외형은 블루 아워·그래파이트·미스트 세 배경 preset이며 앱 내부는 읽기 쉬운 밝은 표면을 유지한다. 테마는 공유 presentation의 일부이며 실제 VM이나 에이전트 설정을 바꾸지 않는다.
- Docker 기본 호스트 보기는 선택 엔진 전체의 프로젝트·상태·검색·CPU/RAM/PID·포트·safe inspect·bounded 로그와 명시 확인한 start/stop/restart다. 실제 owner+CSRF 전용이며 위임 principal을 거부하고 control-plane/OpenShell을 보호한다. tenant proxy와 권한을 합치지 않으며 임의 exec/passthrough/prune을 추가하지 않는다. VM/엔진 한도와 Mac 실사용량은 다르다.
- 컨테이너 화면은 Docker Desktop의 호스트 엔진과 **AgentOS 격리 객체** 범위를 구분한다. 호스트의 컨테이너·이미지·네트워크·볼륨 관측과 tenant-scoped 작업의 권한 경계를 유지하며 다른 컨테이너 시스템 선택은 제공하지 않는다.
- Docker 호스트 콘솔의 앱 내부 메뉴는 컨테이너·이미지·네트워크·볼륨·정리·시스템을 각각 보여준다. 현재 엔진과 최근 표본은 하단에 표시한다. 시스템에서 엔진 연결·할당 CPU/RAM·저장 공간을 확인하고, 등록이나 전환이 필요할 때만 엔진 관리를 펼친다.

이 절은 사용자 확정 방향과 현재 source의 동작 계약이다. 구현 존재·build/test와 실제 browser acceptance·원격 배포는 별개로 기록한다. browser 증거가 없는 동작이나 모델·마이크·whole-host 오프라인 성공을 시각적 완성도로 대신 주장하지 않는다.

## 이전 릴리스의 확인 범위 — 역사적 기록

새 macOS형 source의 `pnpm build`·contract **10/10**·integration **255/255(25 files)**와 packaged Swift build·VoiceCore **13/13**을 통과한 `index-BHQ38DQ-.js` / `index-CqygAFBC.css`를 canonical 배포했다. 실제 Mac mini owner의 metrics/ready/me 200·8 GiB/8코어·앱 0개/최대화에서도 여섯 metric·RAM 분류·구독/Apple 옵션·390×667 no overflow·JS 오류0은 [production 기록](../../.qa/system-widget-production-result.json)을 따른다. 두 Mac native 앱의 일치/서명/off 상태와 원본7세션·계정/config/CA·foreign5 container 보존은 [배포 기록](../../.qa/system-widget-deployment-result.json)에 남겼다. [로컬 browser 기록](../../.qa/system-widget-browser-result.json)의 8방향 resize·단일 polling·통제503/401과 [native UI 기록](../../.qa/system-widget-native-ui-result.json)의 picker/default-off/정상 quit는 production 범위와 구분한다. 자연스러운 hidden-tab 중지는 headless가 visible을 유지해 runtime proof가 없고, source 계약과 구분한다.

**역사적 기록 — 2026-11-02 리소스 모니터 증분(이전 릴리스):** build·contract 10/10·integration 230/230(24 files) 후 canonical 배포했다. 실제 Mac mini owner의 메트릭/ready 200·host 8 GiB/8코어·실제 압력·390px·JS 오류없음은 `.qa/system-metrics-production-result.json`에 기록했다. client clock skew는 서버 상대 시각+monotonic age로 처리한다. 당시 상세 창만의 polling 중지 계약은 새 상시 위젯 계약으로 대체됐다.

**역사적 기록 — 2026-11-01 DSM 기본 배포:** build·contract 10/10·integration 223/223의 immutable source와 실제 owner browser의 동일 asset·native `/help` 이력·390px 창/정지/mic-off·JS 오류없음을 확인했다. local 실제 Linux stream/File Station 및 통제된 close/auth fault injection은 원격 idle/off canary와 구분한다. `.qa/web-desktop-build-gate-result.json`, `.qa/desktop-voice-production-canary-result.json`, `.qa/desktop-voice-acceptance-result.json`은 이 이전 릴리스의 증거로 보존한다.

현재 원격 media 제약은 **web-backend-deployed-and-verified-full-media-rollout-resource-blocked**다. 실제 Docker/containerd 데이터 reserve가 5 GiB보다597,942,272 bytes 부족하다는 기존 측정과 현재 관측 host pressure 때문에 desktop은 unallocated/off, 세 desktop 이미지는 검증 tar로 보존하고 현재 미설치다. server speech는 needs-runtime, 새 native 앱/API paired cutover는 완료했지만 앱은 off·`localOfflineQualified:null`이다. 모델·Speech 권한 승인·실제 Apple transcript·물리 mic·offline qualification·저장 desktop 전체 복구가 준비된 것처럼 표시하지 않는다.

## 시스템 리소스 관측과 명시적 호스트 작업

우측 상단 **CPU·GPU·RAM·디스크·네트워크·전력**은 앱 창이 0개여도 항상 보이는 실제 호스트 위젯이다. 모바일은 상단 compact 배치이며 상세 `/system/metrics`와 단일 5초 polling stream을 공유한다. 상세 창 닫기·최소화·비활성·pause는 위젯 polling을 멈추지 않고 pause는 상세 표본만 고정한다. 문서 hidden·401에서는 중지하며 인증 오류를 자동 재시도하지 않는다. 소유자 전용 API는 `no-store`, sampler는 singleflight·5초 cache·2초 probe deadline이고 조회가 컴퓨터·모델·mic를 시작하지 않는다. reportedAt−sampledAt와 monotonic 경과시간으로 age를 계산하며 누락·오류·stale을 0이나 최신 정상 상태로 바꾸지 않는다.

상세 창은 호스트 CPU/GPU/메모리/네트워크 요약 뒤에 프로세스 표를 먼저 표시한다. CPU·메모리·디스크·네트워크 탭, 이름/PID/UID 검색, 열 정렬과 50개씩 추가 표시를 지원한다. libproc의 CPU 시간·스레드·유효 UID·RSS·디스크 카운터와 nettop의 관측 소켓별 바이트·패킷을 사용하며 CPU 프로세스 사용률은 논리 코어 하나가 100%다. 누적 카운터와 전송률은 분리하고 프로세스 네트워크를 물리 en* 합계나 전체 수명 합계로 표현하지 않는다. 프로세스 정보는 실제 owner에게만 표시하며 명령 인자·파일 경로·연결 주소는 수집하지 않는다.

RAM은 **단일 색상 계층 막대**로 표시한다: 앱·익명/Wired/압축(합=사용 중), 캐시/여유(합=가용 추정), 기타(전체−분류). 구간 합은 물리 메모리 전체와 같고 가용 추정을 별도 구간으로 다시 더하지 않는다. 가용은 macOS가 보장하는 즉시 할당량이 아니고 Free는 해제 누적량이 아니다. 불일치 표본은 막대를 그리지 않는다. 홈 파일시스템·Docker 데이터 공간·VM 예약·RSS·커널 압력을 분리한다. GPU는 실제 호스트 센서, network는 활성 물리 `en*` RX/TX 변화량(루프백·VM·VPN 제외), power는 **SMC PSTR 시스템 전력**(벽전력·CPU/GPU/ANE 추정 아님)이다. 첫 network 표본·counter reset·interface 변경·센서 누락은 null이다. Apple Silicon macOS 14+와 CLT에서 **`pnpm metrics:build`를 `up` 전** 실행해 `.build/metrics/host-sensors`를 준비한다. `pnpm build`만으로는 helper를 만들지 않으며 helper가 없으면 해당 값을 null로 남긴다. root·privileged daemon·IOReport fallback은 없다.

시스템 셸: 메뉴바의 모든 앱·Spotlight(⌘K/Ctrl+K)·실제 CPU/MEM·계정 메뉴(프로필·만료·설정·로그아웃), 하단 Dock의 고정+실행 중 앱. 앱/설정 실행만 하고 임의 URL·명령을 실행하지 않는다. 로그아웃은 close guard 확인 후 공식 sign-out이며 수락된 작업은 계속된다.

APFS 디스크 위젯의 사용 추정은 Foundation ImportantUsage 가용량(회수 포함)을 사용한다. 상세의 statfs 즉시 여유·추가 회수 가능 추정을 구분하고 실패는 null이다. 회수 포함 가용 추정은 즉시 할당 보장이 아니며 RAM purge와 APFS 디스크 정리를 혼동하지 않는다. 스냅샷·사용자 데이터·백업을 자동 삭제하지 않는다.

메모리 관리는 owner+CSRF·직접 확인 입력으로 `/bin/sync` 또는 고정 `sudo -n /usr/sbin/purge`만 실행한다. journal에 저장한 뒤202와 실행 요청 전송됨을 즉시 표시하고, 상세 창을 닫아도 데스크톱 observer가 결과를 나중에 위젯에 표시한다. 브라우저 재접속은 마지막 서버 결과를 읽으며 명령을 자동 재전송하지 않는다. 비대화형 권한이 없으면 승인 창을 기다리지 않고 failed로 끝나 다음 실행을 막지 않는다. 사용자가 기존 권한 정책 유지를 선택하여 sudoers·root daemon·웹 암호 수집을 추가하지 않는다. 실제 command timeout/signal은 uncertain으로 보존하며 정확한 ID의 owner 인지가 완료·중단 증명이 되지는 않는다. sync는 RAM 정리가 아니고 purge는 모든 앱/컨테이너를 느리게 할 수 있으며 RAM 확보를 보장하지 않는다. Linux drop_caches/엔진 제어는 없다. UI 지연 결과 검증은 통제된 purge 결과와 실제 sync를 구분하며 root purge는 자동 실행하지 않았다.

창의 열린 앱·위치/크기·최소화/최대화·앞뒤 순서·현재 화면·스크롤은 owner/origin별 localStorage snapshot v1로 새로고침 후 복원한다. 모바일 임시 fullscreen은 데스크톱 geometry를 덮어쓰지 않으며 지연 콘텐츠가 나타나기 전 scroll 0을 저장하지 않는다. 인증/비밀번호/입력 중 폼·메시지/마이크·컴퓨터 제어/종료 token은 저장하지 않는다. 복원은 새 UI identity와 현재 서버 read 상태만 사용하고 어떤 실행도 자동 재전송하지 않는다. 손상된 자료는 무시하고 브라우저 저장 실패는 알린다.

창 복원 포함 최종 build·contract10/10·integration344/344(26 files), 실제 browser의 두 창 이동/resize/scroll·reload/최소화/최대화/모바일 왕복/password 미저장을 확인했다. 운영의 현재 상태와 로컬 합성 실행 결과는 `.qa/system-memory-async-apfs-result.json`에서 분리한다.

최종 combined25와 target helper의 canonical 반영·기존 owner canary를 완료했다. 실제 두 창/scroll620 reload·390px 여섯metric/no-overflow/JS오류0과 원본 계정/7세션/config/CA/foreign5 보존을 확인했다. 구 버전에서 아직 저장되지 않은 창 정보는 첫 업데이트 reload에서 가져올 수 없고, 새 버전에서 배치한 뒤부터 저장·복원한다. 원격 mic/model/desktop은 활성화하지 않았다.

## 최초 소유자 등록과 리소스 그래프

새 설치에서는 소유자가 아이디와 비밀번호를 직접 만든다. 직접 loopback 또는 SSH 로컬 터널과 호스트 확인 secret이 필요하며 공개 HTTPS에서 선착순으로 소유권을 넘기지 않는다. 한 번 등록된 설치는 이후 새 브라우저에서도 로그인만 허용한다. 실제 username 인증과 기존 email 로그인을 함께 지원하고 계정/세션을 재생성하지 않는다. 최초 생성·중복 거부·canonical 로그인·설정 조회 오류에서 폼 숨김은 `.qa/owner-bootstrap-local-result.json`, 운영 배포 범위는 `.qa/owner-bootstrap-deploy-result.json`을 따른다.

CPU는 실제 유저·시스템 사용량을 분리한 누적 그래프이며 두 값의 합이 전체 사용률이다. RAM 그래프는 상태바와 같은 앱·익명/Wired/압축/캐시/여유/기타 여섯 영역으로 전체100%를 나눈다. CPU/GPU/RAM/네트워크는 최근6분 표본을 공유하고 누락 구간을0으로 보간하지 않는다. 디스크는 APFS 회수 포함 사용 추정의 원형 표시다. CPU/RAM 분해를 갖지 않은 이전 기록을 임의 분해하지 않는다.

## 구독 설정

음성 통화·기기 설정과 마이크 툴바는 제거되었다. 과거 배포 문단의 native 음성 증거는 현재 기능 계약이 아니다.

**구독 · 모델**(`/agent-settings/subscriptions`)과 공급자 설정은 Pi의 중앙 연결·모델 선택 및 지원 파일의 선택 profile 가져오기를 제공한다. 호스트 에이전트의 자체 인증과 합치지 않는다. 원본은 중앙에 두고 승인된 모델 요청만 위임하며 전체 자격 파일을 모든 sandbox에 복제하지 않는다. OpenClaw auth-profiles/Pi auth를 지원하고 native-only 로그인·임의 경로·명령 참조는 거부한다. 가져오기는 unverified이며 목록 조회/추론과 구분하고 해제/교체는 진행 모델 전송도 취소한다. 기존 native 세션은 역사 자료로 보존하며 Pi로 위장 재개하지 않는다.


## Accessibility & Inclusion

키보드 접근·focus·오류/빈 상태·좁은 viewport의 필수 controls와 terminal을 검증한다.
