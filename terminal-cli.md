---
title: 터미널 도구 agentos
nav_order: 4
---

# 터미널 도구 `agentos`
{: .no_toc }

1. TOC
{:toc}

문제가 생겼을 때 터미널에서 점검·복구하고, 간단한 대화와 설정 변경을 하는 도구다. `pnpm agent-os install-cli`로 설치하거나 `scripts/bin/agentos`를 직접 실행한다(링크를 따라가 설치 폴더를 찾고 그 폴더의 tsx와 `<home>/runtime/node`의 고정 Node로 실행).

## 사용법

```text
agentos                         TUI 홈 화면 (터미널에서만)
agentos doctor [--fix] [--json]
agentos chat [메시지] [--session ID|--new] [--json]
agentos settings [get KEY | set KEY VALUE [--confirm] [--reason 이유]]
agentos status [--json]
agentos logs [control|host-bridge|supervisor|launchd] [--follow] [--lines N] [--errors]
agentos up | down [--stop-active] | restart
agentos upgrade status [--json]
```

공통 옵션: `--home PATH`(AgentOS 홈, 기본 `AGENT_OS_HOME` 또는 `~/Library/Application Support/AgentOS`), `--help`, `--version`. `NO_COLOR=1`이면 색을 쓰지 않는다. 터미널이 아니면 일반 텍스트, `--json`이면 JSON으로 출력한다.

## TUI

`agentos`는 전체 화면 TUI(홈·점검·채팅·설정·로그)를 연다.

- Tab/1~5로 화면 전환, ↑↓ Enter, Esc 홈, `?` 도움말, `q`/Ctrl+C 끝내기(터미널은 항상 원래대로 돌아감)
- 80×24에서 동작하며 색은 강조로만 쓰고 `NO_COLOR`를 따른다.

## doctor

`agentos doctor [--fix] [--json]`은 아래 항목을 ✅/⚠️/❌/ℹ️로 보여 준다.

- Node·설정·private 권한(0700/0600)·디스크
- DB(`PRAGMA quick_check`, 읽기 전용)
- supervisor/Control/host-bridge/gateway·`/api/health`
- LaunchAgent, 중단된 업그레이드와 남은 잠금
- Discord/모델 연결, Agent Vault, Chrome/agent-browser, ssh-agent, `agentos` 링크
- control.log 최근 오류

고칠 수 있는 항목은 터미널에서 설명을 보고 확인한 뒤 고친다(서비스 시작/재시작, `upgrade recover`, 권한, pid가 죽은 기록·잠금 정리, 링크 재설치, 로그 열기).

- 작업을 끊거나 설치 파일을 되돌리는 고치기는 화면에 보이는 단어(`재시작`, `복구`)를 입력해야 하고, 사용자 데이터는 지우지 않는다.
- `--fix`는 안전한 고치기만 자동 적용하고 나머지는 목록으로 보여 준다.
- 서비스가 다른 설치에서 시작된 홈이면 서비스·업그레이드 고치기를 하지 않는다.

## chat

`agentos chat [메시지] [--session ID|--new]`: 메시지가 있으면 보내고 답을 출력한다(기본은 가장 최근 웹 콘솔 대화). 메시지가 없으면 채팅 화면이다.

채팅 화면이 지원하는 것:

- 실시간 이벤트: 텍스트, 도구 줄, 하위 에이전트, 할 일, 생각(Ctrl+T)
- ask_user 질문 선택
- Enter 보내기, Ctrl+J/Shift+Enter 줄바꿈
- `/new` `/resume` `/stop`, Ctrl+O 대화 고르기

## settings

`agentos settings [get KEY | set KEY VALUE [--confirm]]`는 에이전트의 `agentos_settings`와 같은 목록·검증·감사 기록을 쓴다. 비밀 값은 설정됨/없음만 보이며, 잠금 위험이 있는 변경은 확인을 받는다.

## status · logs · 서비스 제어

- `agentos status`
- `agentos logs [control|host-bridge|supervisor|launchd] [--follow] [--errors]`
- `agentos up | down | restart`
- `agentos upgrade status`

## 인증 모델

Control은 시작할 때마다 새 무작위 토큰을 `<home>/private/cli-owner-token`(0600, 0700 폴더)에 쓴다. `/api/cli/*`는 이 토큰을 **직접 루프백 연결에서만** 받는다.

| 상황 | 결과 |
|---|---|
| 프록시 헤더(`X-Forwarded-*`, `Forwarded`)나 브라우저 헤더(`Origin`, `Sec-Fetch-*`)가 있음, 또는 Host가 루프백 주소가 아님 | 403 |
| 토큰이 없거나 틀림 | 401 |
| 에이전트 자격 증명 | 경로 정책(`deny`)으로 403 |

- 공개 Caddy 설정도 `/api/cli/*`를 404로 막는다.
- 이 파일을 읽을 수 있는 OS 계정은 이미 DB와 다른 비밀 파일도 읽을 수 있으므로 토큰이 새 권한을 주지 않으며, 에이전트는 private 폴더를 읽지 못한다.
- 설정 변경은 "설치 소유자 (agentos CLI)"로 감사 기록에 남는다.
