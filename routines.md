---
title: 예약 루틴
nav_order: 15
---

# 예약 루틴 (OpenClaw·Hermes 호스트 에이전트)

> AgentOS 자체 에이전트의 크론·웹훅·메일 트리거·예약 백업은 [자동화](automation.md)를 본다. 이 페이지는 호스트에 설치한 OpenClaw/Hermes 연결을 간격으로 실행하는 루틴이다.

`/agents`의 **루틴 관리**(`/agents/routines`)에서 소유자가 기존 standalone OpenClaw/Hermes 제어 연결, 정확한 Pi 템플릿 해시, 작업과 반복 간격을 검토해 예약한다.

- 연결에는 `agent:spawn`이 별도로 승인되어 있어야 한다.
- 템플릿이 모델을 고정하지 않으면 검증된 중앙 모델 연결과 모델을 선택한다.
- 호스트 에이전트 메시지나 권한을 자동 생성하지 않는다.

## 간격과 한도

- 간격은 UTC 기준 경과 시간 **300초–30일**이다. 저장 또는 재개 뒤 한 간격을 기다리며, 이벤트/Webhook trigger는 아직 제공하지 않는다. 예약 표본은 15초마다 확인한다.
- missed interval은 가장 최근 한 회로 합친다. 이전 자식 run이 queued/running/waiting이면 다음 회차를 건너뛴다.
- 최대 50개 active routine, 소유자 전체 실제 run spawn 최대 100회/rolling hour다. 실패한 실제 spawn도 한도에 포함하고, 한도 거부 자체는 포함하지 않는다.

## 권한

자식 권한은 핀된 template와 main-agent delegation ceiling의 교집합이다. `vm:use`는 template와 원본 연결이 모두 허용할 때만 전달한다. 템플릿·유효 권한을 확인하고 명시 저장해야 반복 실행된다.

## 일시중지·삭제·재시작

- pause/delete는 미래 회차만 막는다. 이미 accepted된 child run은 취소하지 않는다. 실행 이력에서 기존 `/tasks/:id`를 열고 필요하면 명시 취소한다.
- 재시작은 committed spawn receipt를 재사용해 동일 자식을 다시 만들지 않는다.
