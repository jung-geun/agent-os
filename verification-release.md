---
title: 검증·배포·릴리스 게이트
nav_order: 23
---

# 검증·배포·릴리스 게이트
{: .no_toc }

1. TOC
{:toc}

## 배포 후 확인

웹 자산(`apps/web/dist`)은 Control 시작 시점에 파일 목록을 등록한다. 새 `pnpm build`로 해시가 바뀐 자산은 Control을 정상 idle `pnpm agent-os down`→`up`으로 재시작하기 전까지 index.html로 응답되어 빈 화면이 된다. 배포 뒤에는 실제 `/assets/*`의 Content-Type이 `application/javascript`·`text/css`인지 확인한다.

## 검증 명령

```sh
pnpm build
pnpm test:contracts
pnpm test:integration
```

## 릴리스 게이트 (CI)

`main`에는 PR로만 들어가고, 두 검사가 모두 통과해야 병합된다(`.github/workflows/ci.yml`, 브랜치 보호에서 `hosted`·`mac`을 필수로 지정).

- **`hosted`**(GitHub 호스팅 Linux): 설치(`--frozen-lockfile`)·`pnpm typecheck`·`pnpm build:web`·`pnpm test:hosted`. 이 맥의 호스트 기능(Docker 엔진, macOS 바이너리, VZ, 빌드된 네이티브 도구)이 필요한 테스트 파일은 `vitest.hosted.config.ts`의 `macOnlyTests`에서 뺀다.
- **`mac`**(셀프 호스트 Mac mini, 라벨 `self-hosted, macOS, ARM64, agent-os`): 같은 검사 + 전체 `pnpm test` + `pnpm images:build`·`pnpm images:smoke`. 포크 PR에서는 돌지 않는다. 러너에는 Node 24.22.1, corepack, Docker(`desktop-linux`), Rust(`~/.cargo/bin/cargo`, `cache-cleanup` 오프라인 빌드용)가 필요하다.
- **로컬 `pre-push` hook**: `git config core.hooksPath .githooks`로 켜면 푸시 전에 타입 검사·웹 빌드·호스팅 묶음 테스트를 돌린다(`AOS_PREPUSH_FULL=1`이면 전체). 커밋하지 않은 변경이 있으면 거부한다. 최종 보증은 CI와 브랜치 보호다.

## 라이브 검증 증거

현재 source의 Main 없는 실제 Control/Better Auth/OpenShell gateway, 독립 OpenClaw 연결, 실제 Docker inventory/CPU/RAM/로그/확인된 start/restart/stop와 390px UI 검증은 `.qa/host-docker-live-result.json`과 관련 `.qa/docker-host-*` 캡처를 따른다.

- 소유자가 아닌 토큰·CSRF 누락·잘못된 이름/시작 시각·보호된 DB에 대한 거부를 별도로 확인한다.
- 모델 추론·물리 mic·외부 채널 발송·whole-host restore 성공을 의미하지 않는다.

## 과거 기록

과거 내장 Main·voice·desktop·복구 실험은 [DEPLOYMENT.md](https://github.com/jung-geun/agent-os/blob/main/DEPLOYMENT.md)와 기존 `.qa` 증거에 보존한다. 이 과거 증거를 현재 지원 API나 이번 릴리스의 운영 반영 성공으로 해석하지 않는다.
