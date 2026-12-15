---
title: 홈
nav_order: 1
permalink: /
---

# AgentOS 문서

macOS Apple Silicon에서 **Pi 코어 기반 AgentOS 에이전트**(코딩·작업 하위 에이전트 포함), 소유자 Docker 관리, 격리된 Pi 작업과 지식을 운영하는 1인 셀프호스팅 작업실이다. 호스트 OpenClaw/Hermes 연결은 선택 사항이다. Discord·Telegram·Slack 채널, OpenAI 호환 API, Prometheus 지표, 자동화, 여러 구독 계정 분산 같은 기능을 갖췄다.

소스: [github.com/jung-geun/agent-os](https://github.com/jung-geun/agent-os)

## 빠르게 시작

1. [시작하기](getting-started.md)에서 요구 사항을 확인하고 설치한다.
2. 최초 소유자를 만들고 웹 콘솔에 로그인한다.
3. `pnpm agent-os install-cli`로 터미널 도구 [`agentos`](terminal-cli.md)를 설치한다.

## 문서 목차

| 주제 | 내용 |
|---|---|
| [시작하기](getting-started.md) | 요구 사항, 전체 설치, 소유자 등록, 계정 재설정 |
| [운영 명령](operations.md) | `pnpm agent-os` 명령 레퍼런스 |
| [터미널 도구 agentos](terminal-cli.md) | TUI, doctor, chat, settings, logs, 인증 모델 |
| [구조](architecture.md) | 현재 구조, 앱 목록, 공유 데스크탑 |
| [에이전트 채팅·모델 연결](agent-chat-models.md) | 채팅, 모델 연결, Pi 세션·샌드박스 |
| [여러 구독 계정 분산](model-account-balancing.md) | 계정별 가중치 로드밸런싱, 429 대응, `models.balancer` |
| [에이전트 기능](agent-features.md) | 하위 에이전트 tier, 워크트리 격리, MCP 서버·승인, read_pdf, 도구 출력 압축, 반복 감지, 대시보드·브라우저 알림, trajectory 내보내기, 상태표시줄 |
| [CLI 에이전트 엔진](cli-agents.md) | Google Antigravity·Meta Muse Code 설치와 `spawn_agent engine` |
| [채팅 채널](channels.md) | Discord·Telegram·Slack 연결, 질문 폼, 슬래시 명령, 페어링 코드, 봇 루프 방지, Slack 앱 매니페스트 |
| [OpenAI 호환 API](openai-api.md) | `/v1/chat/completions`, API 토큰 발급·범위, 네트워크 허용, curl·Python 예시 |
| [관측성](observability.md) | Prometheus `/metrics` 지표 목록·인증, OTLP 내보내기 |
| [비밀값 참조 (SecretRef)](secret-refs.md) | `env:` `file:` `keychain:` `op://`로 API 키를 저장하지 않고 읽기 |
| [자동화](automation.md) | 크론, 이벤트 훅, 웹훅, 메일(IMAP) 트리거, 예약 백업·외부 보관 |
| [예약 루틴](routines.md) | OpenClaw·Hermes 호스트 에이전트 반복 실행 |
| [Agent Vault·지식·메모리](agent-vault.md) | 압축 가져오기, 그래프, 기억 정리(dreaming), active_recall, 스킬 워크숍 |
| [호스트 에이전트](host-agents.md) | OpenClaw/Hermes 설치·관리·연결, 등급, MCP |
| [에이전트의 컴퓨터·브라우저](agent-computer.md) | macOS VZ·Linux 컴퓨터, Chromium, Chrome 브라우저 도구 |
| [Docker 콘솔](docker-console.md) | 소유자 Docker 관리 화면과 API |
| [시스템 리소스·정리](system-resources.md) | 리소스 위젯, 메모리 예산, 디스크 정리 |
| [백업·복구](backup-restore.md) | 백업 생성과 복원, 예약 백업 |
| [자체 업그레이드](self-upgrade.md) | 에이전트가 AgentOS를 개발·업그레이드하는 흐름 |
| [검증·배포·릴리스 게이트](verification-release.md) | 테스트, CI, 배포 확인 |
| [모바일·앱 설치](mobile.md) | 홈 화면에 추가 |

배포·TLS·원격 운영의 역사 기록은 저장소의 [DEPLOYMENT.md](https://github.com/jung-geun/agent-os/blob/main/DEPLOYMENT.md)에 있다.
