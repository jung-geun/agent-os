---
title: 자체 업그레이드
nav_order: 22
---

# AgentOS를 AgentOS 안에서 개발하고 업그레이드하기
{: .no_toc }

1. TOC
{:toc}

에이전트 채팅의 에이전트에게 "AgentOS에 ○○ 기능을 추가해 줘"라고 요청하면 에이전트가 AgentOS 자신의 소스를 고칠 수 있다. 실행 중인 설치는 에이전트가 직접 건드리지 않고, 소유자가 승인한 뒤에만 바뀐다.

## 1. 개발용 복사본

에이전트의 `agentos_upgrade` 도구 `prepare`가 소스(`apps/ packages/ scripts/ tests/ infra/`와 루트 README·CHANGELOG·DEPLOYMENT, 빌드 설정)와 의존성을 에이전트 작업 폴더의 `agentos-next/`로 복사한다(APFS·reflink 파일 시스템에서는 의존성이 용량 없이 복제된다).

- 에이전트는 그 안에서 파일 도구와 `exec`로 수정하고 `node node_modules/typescript/bin/tsc --noEmit`, `node node_modules/vitest/vitest.mjs run <파일>`로 확인한다.
- `sync`는 그동안 실행 중인 소스에 생긴 변경을 가져오고, `plan`은 무엇이 바뀌고 무엇이 거부되는지 보여 준다.

## 2. 제안

`propose`가 변경을 동결한 사본(승인한 바이트가 이후에 바뀌지 않는다)과 소유자용 diff를 만든다. 정책은 소스 개발 기능과 같다.

- 거부: `package.json`·lockfile·워크스페이스 설정, Dockerfile·이미지 정의, 기존 마이그레이션 수정(새 마이그레이션은 다음 번호만), 허용 폴더 밖 파일
- 소유자가 변경 줄을 끝까지 읽을 수 없는 변경(바이너리, 64 KB를 넘는 diff)도 거부한다.
- 제안은 24시간 안에 승인하지 않으면 만료되고 새 제안이 이전 대기 제안을 대체한다.

## 3. 승인

에이전트 채팅 설정 패널의 `AgentOS 업그레이드`에서 소유자만 파일별 diff를 읽고 승인·거절한다(에이전트와 위임 주체는 이 API를 쓸 수 없다). 새 DB 마이그레이션이 있으면 "코드를 되돌려도 마이그레이션은 되돌아가지 않음"을 명시적으로 확인해야 한다.

## 4. 적용

별도 프로세스가 다음 단계를 실행하고 단계마다 기록한다.

| 순서 | 단계 | 내용 |
|---|---|---|
| 1 | `recheck` | 제안한 뒤 실행 중인 소스가 바뀌지 않았는지 |
| 2 | `backup` | `AgentOS Backups/pre-upgrade-…` |
| 3 | `stop` | 에이전트가 작업 중이면 시작하지 않음 |
| 4 | `apply` | 바꿀 파일을 먼저 `rollback/`에 저장하고 바이트 단위로 검증 |
| 5 | `verify` | `tsc --noEmit` |
| 6 | `build` | 웹 번들 |
| 7 | `start` | 서비스 시작 |
| 8 | `health` | `/health/ready` |

- 중지 전 단계가 실패하면 아무것도 바뀌지 않는다.
- 이후 단계가 실패하면 저장해 둔 파일을 되돌려 이전 버전을 다시 빌드·시작하고 정상임을 확인한다(`rolled_back`).
- 복구까지 실패하면 `uncertain`으로 두고 저장한 파일 위치를 알려 준다.

## 5. 되돌리기

가장 최근에 성공한 업그레이드는 그 뒤로 소스가 다시 바뀌지 않았을 때만 같은 방식으로 이전 버전으로 되돌릴 수 있다.

## 운영자 도구

운영자는 `pnpm agent-os upgrade status`로 기록을 보고, 실행기가 도중에 죽었다면 `pnpm agent-os upgrade recover <ID>`로 저장해 둔 파일을 되돌린 뒤 `pnpm build && pnpm agent-os up`을 실행한다. 기록은 `<home>/private/upgrades/<ID>/`(제안·단계·동결 사본·롤백 파일·`runner.log`)에 있다. `agentos upgrade status`와 `agentos doctor`도 같은 정보를 보여 준다([터미널 도구](terminal-cli.md)).

## 한계

- 의존성(`package.json`)과 이미지 변경은 이 경로로 적용하지 않고 수동으로 한다.
- 호스트 범위 에이전트는 여전히 `exec`로 실행 중인 소스를 직접 수정할 수 있으며, 이 기능은 그 대신 쓰도록 안내하는 안전한 길이지 강제하는 장치가 아니다.
- 설치 방법과 운영 원칙(개발 서버 검증 → dev → 태그 → 운영 자동 업데이트)은 [DEPLOYMENT.md](https://github.com/jung-geun/agent-os/blob/main/DEPLOYMENT.md)를 본다.
