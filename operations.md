---
title: 운영 명령
nav_order: 3
---

# 운영 명령 (`pnpm agent-os`)
{: .no_toc }

1. TOC
{:toc}

```sh
pnpm agent-os <doctor|setup|setup-owner|reset-password|config|up|down|status|resume-supervision|install-service|uninstall-service|install-cli|uninstall-cli|upgrade> [--home PATH]
```

| 명령 | 설명 |
|---|---|
| `doctor` | 버전·설정·현재 서비스 포트·ARM64 image를 읽기 전용으로 점검한다. 퇴역 Main 포트를 새 서비스의 필수 조건으로 요구하지 않는다. |
| `setup --vault PATH` | 설정을 초기화한다. 옵션: `--config-file PRIVATE_JSON`, `--provider openai\|anthropic --key-file PRIVATE_FILE` |
| `setup-owner` / `reset-password` | 소유자 계정·비밀번호 변경. [시작하기](getting-started.md#소유자-계정-변경) 참조 |
| `config --config-file /absolute/private.json` | 중지된 설치에서 owner 0600 JSON으로 비밀이 아닌 설정을 변경한다. 퇴역 Main 실행 모드/한도/포트를 활성 설정으로 변경하지 않는다. |
| `up` | 소유 supervisor, PostgreSQL/migration, OpenShell mTLS gateway, host bridge/Control와 Pi 재조정을 수행한다. 외부 에이전트가 0개여도 Control을 준비할 수 있다. `--foreground`는 supervisor를 이 터미널에서 실행한다. |
| `resume-supervision` | 기존 소유 supervisor의 복구를 재개한다. 모호한 소유권/복원/미정산 media를 우회하지 않는다. |
| `down [--stop-active]` | AgentOS-owned Pi·desktop·host operation과 물리 capture/speech settlement를 확인한다. 호스트 OpenClaw/Hermes나 다른 Docker 프로젝트를 종료하지 않는다. 불명확한 역사적 런타임이 공유 의존성을 사용하면 그 의존성 종료를 거부한다. |
| `status` | 서비스 상태 |
| `upgrade status` / `upgrade recover ID` | [자체 업그레이드](self-upgrade.md) 기록 확인·복구 |
| `install-service` / `uninstall-service` | 명시 실행할 때만 AgentOS LaunchAgent를 등록/해제한다. 별도 에이전트의 LaunchAgent를 채택하지 않는다. `up`은 LaunchAgent를 설치하지 않는다. |
| `install-cli` / `uninstall-cli` | 터미널 도구 `agentos`를 `~/.local/bin/agentos` 링크로 설치/제거한다(다시 실행해도 같음, 다른 파일은 덮어쓰지 않음, PATH에 없으면 알려 줌). |

## 동작 원칙

- `down`은 활성 격리 작업이나 미정산 desktop/capture가 있으면 `--stop-active`가 필요하다. 대화형 터미널에서는 `STOP`을 입력해 확인할 수도 있다.
- AgentOS는 독립 설치된 OpenClaw/Hermes 호스트에 연결만 하며, 그 daemon을 시작·채택·업데이트·중지하지 않는다. 연결은 Control readiness에 필수가 아니다.
- 백업 명령은 `pnpm exec tsx scripts/backup.ts <create|restore> --help`를 본다([백업·복구](backup-restore.md)).

## 주요 pnpm 스크립트

| 스크립트 | 설명 |
|---|---|
| `pnpm build` | `tsc --noEmit` + 웹 번들 |
| `pnpm typecheck` / `pnpm build:web` | 타입 검사 / 웹 번들만 |
| `pnpm test` / `test:hosted` / `test:contracts` / `test:integration` | 테스트 묶음 |
| `pnpm images:build` / `images:smoke` | 이미지 빌드 / 스모크 |
| `pnpm metrics:build` | 호스트 metrics helper 빌드 |
| `pnpm vz:build` | VZ runner 빌드 |
| `pnpm host-pty:build` / `host-bridge:build` | 호스트 PTY / bridge 빌드 |
