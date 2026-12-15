---
title: 구조
nav_order: 5
---

# 구조
{: .no_toc }

1. TOC
{:toc}

## 현재 구조

메인 역할은 Control 프로세스 안에서 도는 **AgentOS 에이전트**(Pi agent core)가 맡는다([에이전트 채팅](agent-chat-models.md) 참조). 과거의 내장 OpenClaw Main은 다시 쓰지 않는다.

- 호스트 OpenClaw/Hermes 연결은 선택 사항이며 에이전트 채팅은 쓰지 않는다.
- 기존 설치는 프로세스·저장소를 자동 채택하거나 합치지 않고 연결한다. 로컬 연결이 없는 경우에만 소유자가 새 관리 설치를 명시 선택할 수 있다.
- Control 준비와 작업 접수는 Main identity나 외부 연결 개수에 의존하지 않는다.

### 앱 목록

| 앱 | 경로 | 설명 |
|---|---|---|
| 에이전트 관리 | `/external-agents` | 호스트·원격 연결·세션·도구 권한을 한 앱에서 관리한다. 이전 `/openclaw`·`/workspace` 링크는 이 앱으로 이동한다. → [호스트 에이전트](host-agents.md) |
| Docker | `/docker` | 선택된 실제 엔진 전체를 소유자가 관측·제어한다. 격리 에이전트의 Docker proxy는 별도의 제한된 권한 경계다. → [Docker 콘솔](docker-console.md) |
| 서브 에이전트 | `/agents` | AgentOS가 관리하는 Pi/OpenShell 작업환경이다. 호스트 에이전트의 계정·세션·파일 권한을 자동 상속하지 않는다. |
| 에이전트의 컴퓨터 | `/agent-screen` | macOS VZ 또는 Linux 게스트의 실제 실행 환경을 메인 에이전트와 함께 보고 직접 제어한다. AgentOS 내부 브라우저도 별도 탭으로 보며 소유자 DOM·쿠키를 공유하지 않는다. → [에이전트의 컴퓨터](agent-computer.md) |
| 에이전트 채팅 | `/task-console` | Slack·Discord 같은 스레드 채팅. → [에이전트 채팅·모델 연결](agent-chat-models.md) |
| 모델 연결 | `/model-connections` | 구독 로그인과 API 키 연결 앱. → [에이전트 채팅·모델 연결](agent-chat-models.md) |
| 컴퓨터 관리 | `/macos-vm` | 컴퓨터 준비·생성·삭제·에이전트별 할당/회수. 컴퓨터 창에서 열며 별도 중복 런처는 노출하지 않는다. |

### 퇴역한 구성

과거의 내장 Main 실행·설치/갱신·host↔sandbox 이전 API와 UI, 전용 bridge는 제거했다.

- 기존 데이터·PKI·대화·체크포인트·백업은 삭제하지 않는다.
- 역사적 `main_*` DB 이름과 백업 필드는 이력/호환 reader용이며 새로운 관리 런타임을 뜻하지 않는다.
- 새 설치는 `main_agents` 행 없이 소유자 등록·독립 컴퓨터·정상 Control readiness를 유지한다.

## 공유 데스크탑

모든 인증된 브라우저/기기가 **하나의 서버 소유 데스크탑**을 본다(Figma형). 다음 상태를 서버 문서(`settings` 키 `shared-desktop`, 신규 migration 없음)가 소유한다.

- 열린 창, route, 위치/크기, 최대화/최소화
- 앞뒤 순서/활성 창, 바탕화면 보기
- 앱별 스크롤, Dock 고정, 테마

동기화는 `GET /api/shared-desktop`(+SSE `/events`, `POST /operations`, `POST /presence`)로 한다. 모든 클라이언트가 같은 1600×900 논리 캔버스를 화면 크기에 맞게 축소/확대해 보여 작은 뷰포트가 공유 좌표를 덮어쓰지 않는다.

### 동시 편집

- 변경은 전체 snapshot PUT이 아니라 앱 단위의 절대 연산(open/patch/close/focus/show-desktop/pin/theme)을 최신 문서에 트랜잭션(advisory lock)으로 적용한다.
- 서로 다른 앱의 동시 편집은 모두 유지되고, 늦게 도착한 이동/스크롤은 닫힌 창을 되살리지 않으며, operationId 재시도는 한 번만 적용된다.
- 다른 클라이언트가 닫은 창도 이 브라우저의 닫기 guard(진행 중 업로드 등)를 끝낸 뒤에만 사라지고, 실패하면 창을 유지하고 공유 문서를 복원한다.

### 무엇이 동기화되는가

- 동기화되는 것은 presentation뿐이다. 비밀·입력 초안·인증/승인 대화상자·미디어 권한은 문서에 들어가지 않고, 리소스 내용은 기존 API가 제공한다.
- 피어 커서/접속 수는 서버가 검증한 임시 상태(TTL)이며 영속하지 않는다.
- 에이전트 화면(screen) principal은 소유자 전용 앱/테마 편집이 거부되고 redaction된 문서만 받는다. 도구 목적 에이전트 credential은 403.
- 기존 localStorage 레이아웃은 서버에 문서가 없을 때 한 번만 seed하고, 서버가 수락하거나 이미 문서가 있을 때만 삭제한다. 오프라인/연결 중 상태는 UI에 그대로 표시한다.

### 카메라(확대·이동)

확대·축소와 배경 이동은 각 브라우저의 로컬 카메라다. 배경 드래그·휠, Space/가운데 버튼 드래그, 터치 제스처와 키보드로 이동하고 `전체 보기`로 공유 캔버스 전체를 다시 맞춘다. 다른 사용자의 창 좌표를 변경하지 않는다.
