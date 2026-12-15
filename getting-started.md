---
title: 시작하기
nav_order: 2
---

# 시작하기
{: .no_toc }

1. TOC
{:toc}

## 요구 사항

- Apple Silicon macOS 14+ 와 Command Line Tools
- Node **24.22.1 이상 25 미만**
- pnpm 12.16.1
- Docker Engine 28+ · Linux ARM64
- 별도 Obsidian vault의 절대 경로

## 설치

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm metrics:build
pnpm images:build
pnpm images:smoke
pnpm agent-os doctor
pnpm agent-os setup --vault "/absolute/test-vault"
pnpm agent-os up
pnpm agent-os status
```

저장소를 처음 받는 경우에는 앞에 `git clone https://github.com/jung-geun/agent-os.git`과 `cd agent-os`를 실행한다.

| 단계 | 설명 |
|---|---|
| `pnpm build` | 타입 검사와 웹 번들 빌드 |
| `pnpm metrics:build` | 호스트 native helper 빌드 |
| `pnpm images:build` / `images:smoke` | 이미지 빌드와 스모크 테스트 |
| `pnpm agent-os doctor` | 읽기 전용 점검 |
| `pnpm agent-os setup --vault …` | 설정 초기화 |
| `pnpm agent-os up` | 서비스 시작 |

### 알아 둘 점

- `metrics:build`는 각 Control 호스트에서 실행한다. native helper가 없거나 센서를 읽지 못하면 GPU/RAM 상세/네트워크/전력은 null·측정 불가이며 가짜 0으로 대신하지 않는다.
- OpenShell gateway는 Pi 격리를 위한 별도 구성요소이며 OpenClaw/Hermes 프로세스가 아니다.

## 최초 소유자 등록

최초 소유자는 직접 loopback 또는 SSH 로컬 터널에서 `private/bootstrap-secret`으로 호스트 소유권을 증명한 뒤 원하는 아이디/비밀번호를 만든다.

- 공개 HTTPS에서 선착순 등록을 허용하지 않는다.
- 아이디는 3–30자, 비밀번호는 12–128자이며 등록 뒤 signup을 닫는다.
- 기존 소유자·로그인·전역 agent 데이터는 초기화하지 않는다.

## 소유자 계정 변경

대화형 OS 소유자 터미널의 `pnpm agent-os setup-owner`는 아이디/비밀번호 변경 후 기존 로그인/OAuth 승인을 폐기하며 데이터는 보존한다. 비밀번호만 바꾸려면 `reset-password`를 사용한다. 암호를 대화에 제공하지 않는다.

두 명령 모두 대화형 설치 소유자 터미널, `RESET` 확인, 숨김 비밀번호 입력, 실행 중인 Control이 필요하며 모든 소유자 세션/OAuth 승인을 폐기한다.

## 터미널 도구 설치

```sh
pnpm agent-os install-cli
```

자세한 사용법은 [터미널 도구 agentos](terminal-cli.md)를 본다.

## 다음 단계

- 일상 운영: [운영 명령](operations.md)
- 배포 이력·TLS·원격 운영: [DEPLOYMENT.md](https://github.com/jung-geun/agent-os/blob/main/DEPLOYMENT.md). 로컬 구현/검증과 Mac mini 운영 반영은 별개다.
