---
title: 에이전트 채팅·모델 연결
nav_order: 6
---

# 에이전트 채팅·모델 연결
{: .no_toc }

1. TOC
{:toc}

## 에이전트 채팅 (`/task-console`)

Slack·Discord 같은 스레드 채팅이다. 소유자가 지시를 보내면 스레드가 만들어지고 **AgentOS 에이전트**가 그 안에서 이 컴퓨터의 명령을 실행하고 파일을 고친다.

### 화면 구성

- **왼쪽**: 스레드 목록(작업 중·완료·실패 표시)
- **가운데**: 대화. 작업 내역은 접고 펼 수 있고 답변은 Markdown으로 표시한다.
- **오른쪽**: `coding`·`task` 하위 에이전트 스레드와 브라우저 화면

진행은 실시간으로 보고 취소할 수 있다. 같은 에이전트에 Discord로도 말할 수 있다(허용한 사용자 ID만). 모델은 중앙 모델 연결(구독 로그인 포함)을 쓴다.

### 도달 범위

도달 범위는 실행 환경이 정한다.

| 실행 환경 | 범위 |
|---|---|
| 베어메탈·VM | 호스트 전체 |
| 컨테이너 | 작업 폴더만 |

소유자는 범위를 좁힐 수만 있고 컨테이너를 넓힐 수 없다. 어느 경우에도 AgentOS 비공개 상태 폴더는 파일 도구로 읽거나 쓸 수 없다. 단, 호스트 범위의 `exec`는 같은 사용자 권한의 셸이라 이 폴더를 막지 못한다.

AgentOS 자신을 개발·업그레이드하는 방법은 [자체 업그레이드](self-upgrade.md)를 본다.

## 모델 연결 (`/model-connections`)

Claude 구독(브라우저 OAuth 로그인 또는 `setup-token`)·ChatGPT/Codex 구독 로그인과 API 키를 연결하는 별도 앱이다.

- Claude는 Max·Ultra·Team을 나누지 않고 한 항목으로 로그인한다.
- 요금제는 로그인한 계정이 알려 주는 값(Anthropic 프로필)만 연결에 표시한다(제어판 `연결 → 모델 연결`과 같은 화면).
- AgentOS 에이전트와 Pi 서브 에이전트가 쓰는 모델은 여기서 연결한다.

## Pi·모델

Pi agent/session/sandbox 수명은 별도다. immutable profile hash와 선택한 연결·모델을 세션에 고정한다. 현재 owner grant·위임 scope·실행 epoch를 매번 재검사한다. central provider-only worker가 승인된 모델 요청만 처리하며 전체 자격 파일이나 다른 공급자 키를 sandbox에 복제하지 않는다.

### 공급자 카탈로그

공급자 카탈로그/인증/전송은 고정된 OpenClaw/@openclaw/ai 공식 SDK를 사용하지만 **관리 OpenClaw daemon을 띄운다는 뜻이 아니다**.

- `/agent-settings/providers`와 `/agent-settings/subscriptions`에서 소유자가 연결·모델을 선택한다.
- OAuth/API 키/AWS/Google/명시적 로컬 origin을 구분하며 전부 OpenAI-compatible으로 취급하지 않는다.
- OpenClaw auth-profiles 또는 Pi auth의 선택한 provider/profile만 명시 가져온다. 임의 경로·명령·환경변수 참조·Keychain/native-only 로그인을 실행/수집하지 않는다.
- 연결 해제는 진행 모델 호출도 취소하며 구독 실패를 API 과금으로 자동 전환하지 않는다.
- 구성 저장·모델 목록 조회·실제 추론 성공은 다르다.

### 실행 큐

- 한 agent의 run은 session과 별개로 FIFO/single-flight다.
- 슬롯/wait graph/lease는 PostgreSQL transaction으로 관리한다.
- 취소된 run-owned 프로세스와 host 효과가 정산되기 전에는 예약을 해제하지 않는다.
- 연결 유실의 불명확한 모델 요청·도구 효과를 자동 재실행하지 않는다.
- token admission은 달러 과금 상한 보장이 아니다. 숨겨진 reasoning은 저장하지 않는다.

### 샌드박스 격리

- work/library named volume만 부착하며 host home/vault/raw Docker socket bind를 금지한다.
- outbound 기본 거부와 Landlock/seccomp를 유지한다.
- sandbox Docker CLI는 인증된 tenant proxy로만 소유 객체를 다루며 privileged·host bind/network·port publish·device/capability 상승을 거부한다.
- 이 Linux 격리가 호스트 설치 에이전트에 적용된다고 주장하지 않는다.

지식·메모리는 [Agent Vault](agent-vault.md)를 본다.
