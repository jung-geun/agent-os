---
title: 백업·복구
nav_order: 21
---

# 백업·복구

```sh
pnpm exec tsx scripts/backup.ts create --to /absolute/new-backup-directory
pnpm exec tsx scripts/backup.ts restore --from /absolute/backup \
  --home /fresh/qa-home --vault /fresh/qa-vault --docker-context explicit-qa-context
```

## 예약 백업·외부 보관

수동 명령 대신 매일 자동으로 백업하고 외부 디스크·iCloud Drive 폴더로 검증 복사하려면 [자동화](automation.md#예약-백업과-외부-보관)의 내장 `예약 백업`을 켠다(기본 꺼짐).

## 백업 범위

백업은 vault·PostgreSQL·설정/credential·artifact·Pi volumes·전용 gateway SQLite와 정산된 desktop/voice 상태를 보존한다.

- credential이 있으므로 0700 경로로 보호한다.
- 새 host-only 설치에는 내장 Main 디렉터리가 필요하지 않는다.
- 기존 퇴역 native state/workspace는 완전한 쌍일 때만 보존하고 일부만 존재하면 거부한다. pending native checkpoint나 불명확한 물리 정산을 생략하지 않는다.
- 등록된 VZ 디스크나 Linux 컴퓨터가 있으면 portable 백업을 거부한다. → [에이전트의 컴퓨터](agent-computer.md#백업-제한)
- 호스트 런타임 코드와 그 에이전트 데이터(`host-agents/`)는 포함하지 않는다. → [호스트 에이전트](host-agents.md)

## 역사적 형식

reader는 역사적 v1/v2/v3를 지원한다. 퇴역 Main state·selected package·native schema guard와 작성된 이력은 **비활성 역사 자료**로 복원하며 구 CLI 실행·경로 rebind·runtime 재등록·채널 활성화를 하지 않는다. owner-private archive marker는 전체 복원 성공 뒤 config SHA-256과 backup UUID로 기록하고 source PID/clean-stop receipt를 자신의 권한으로 채택하지 않는다.

## 복원

- restore는 fresh home/vault와 명시 엔진을 요구하고 기존 volume을 덮어쓰지 않는다.
- desktop은 새 generation/epoch의 stopped/paused, 기기는 revoke, 불명확 capture는 uncertain이며 효과를 재생하지 않는다.
- 새 실측 전에는 compute 시작을 허용하지 않는다.
- 원본 volumes가 있는 공유 엔진에서 복원 Control/OpenShell을 무작정 기동하지 않는다.
- 외부 호스트 agent의 자체 저장소와 Keychain은 해당 시스템의 별도 백업 대상이다.

{: .warning }
> 백업과 업그레이드는 Docker 이미지 `agent-os-agent:0.1.0`·`agent-os-mem0:0.1.0`을 쓴다. 실행 중인 컨테이너가 없어도 지우면 안 된다(`docker image prune -a` 주의). 지워졌다면 `pnpm images:build`로 다시 만든다. 백업은 없는 이미지 이름을 알려 준다.
