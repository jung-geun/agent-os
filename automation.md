---
title: 자동화 (크론·훅·웹훅·메일·예약 백업)
nav_order: 14
---

# 자동화: 크론, 이벤트 훅, 웹훅, 메일(IMAP) 트리거, 예약 백업
{: .no_toc }

트리거(언제)와 액션(무엇을)을 묶어 에이전트가 정해진 일을 하게 한다. 웹의 **자동화**(`/automations`)에서 탭(훅·크론·웹훅·메일·실행 기록)별로 만들고 관리한다. 에이전트가 설정 도구로 만들 수도 있다. (OpenClaw/Hermes 호스트 에이전트의 간격 예약은 [예약 루틴](routines.md)이며 이 페이지와 다르다.)
{: .fs-5 }

1. TOC
{:toc}

## 구성 요소

**트리거**

| 종류 | 설명 |
|---|---|
| `cron` | 5필드 크론식(분 시 일 월 요일) 또는 `@hourly` `@daily` `@weekly` `@monthly` `@yearly`, `every 15 minutes`, `@every 2h`. IANA 시간대 지정(기본은 이 Mac의 시간대). 놓친 실행은 `skip`(기본) 또는 `run_once`. 입력하는 동안 다음 실행 시각을 미리 보여 준다 |
| `event` | 내부 이벤트 + 필터. 이벤트: `run.started`, `run.finished`, `session.created`, `discord.message`, `upgrade.proposed/approved/succeeded/failed/rolled_back`, `release.available`, `control.started`, `memory.recorded`, `skill.installed`, 감시 이벤트 `monitor.cpu`, `monitor.memory`, `monitor.disk_free` |
| `webhook` | 외부에서 `POST /api/hooks/in/<hookId>`로 호출 |
| `email` | IMAP 사서함에 새 메일이 오면 실행 |

**액션**

| 종류 | 설명 |
|---|---|
| `agent` | 에이전트에게 프롬프트 전달 |
| `skill` | "Use the skill <이름> to <작업>" 지시로 에이전트 실행 |
| `command` | 셸 명령(`/bin/bash -c`). 제한 시간 기본 120초·최대 1800초, 환경 변수 최대 10개 |
| `webhook` | 외부 URL로 JSON `POST`/`PUT`(헤더 10개, 제한 시간 기본 30초) |
| `notify` | Discord 알림만 보냄 |

`agent`·`skill` 액션은 대화 방식(`dedicated` 자동화 전용 대화 하나(기본) / `new` 실행마다 새 대화 / `fixed` 지정 대화), 모델, 추론 강도를 정할 수 있다. 프롬프트·알림 문구에는 {% raw %}`{{event.필드}}`{% endraw %} 템플릿을 쓸 수 있다. `command`에서는 이벤트 데이터가 명령 문자열에 들어가지 않고 JSON으로 환경 변수 `$AGENTOS_EVENT`에 전달된다(`env` 값에만 템플릿 사용 가능).

**공통 옵션**: `notify`(Discord로 결과 보내기: 항상/실패 시/성공 시, 대상 DM 또는 이벤트가 온 채널), `overlap`(이전 실행이 안 끝났을 때 `skip` 또는 `queue`, 대기열 최대 5). 한도: 자동화 200개, 시간당 30회(웹훅은 300회), 동시 4개.

### 안전 규칙

- `command`·`webhook` 액션은 코드를 실행하거나 네트워크에 접근하므로 에이전트가 만들면 **꺼진 채**로 저장된다. 켜는 것은 웹 콘솔 소유자만 할 수 있다(끄는 것은 관리자도 가능, 설정 키 `automation.<id>.enabled`).
- **웹훅·메일 트리거**도 에이전트가 저장하면 꺼진 채로 남는다. 메일 트리거는 소유자가 저장해도 비밀번호를 설정하고 직접 켜야 한다.
- 자동화는 연쇄 실행 깊이 제한(2단계)이 있어 자동화가 자동화를 무한히 부르지 않는다.

## 크론

`크론` 탭에서 식·시간대·액션을 입력하고 저장한다. 크론은 AgentOS가 20초 간격으로 확인한다. 예: 매일 09:00에 디스크 점검 `0 9 * * *`, 15분마다 `every 15 minutes`.

## 이벤트 훅

`훅` 탭. 이벤트 데이터의 필드에 대한 조건(`eq`, `ne`, `contains`, `regex`, `gt`, `gte`, `lt`, `lte`, 최대 10개, 모두 일치해야 함)을 걸 수 있다. `forSec`(감시 이벤트가 이 시간 동안 계속 조건을 만족해야 실행), `cooldownSec`(실행 사이 최소 간격)도 있다. 예: 메모리 사용률이 90%를 넘는 상태가 5분 지속되면 1시간 간격으로 알림(내장 "메모리 사용량 경고" 자동화).

내장 자동화(처음 한 번 만들어지며 지워도 다시 생기지 않는다): `dev-sync`(업그레이드 성공 시 dev 브랜치 반영·push, 기본 켜짐), `disk-check`, `memory-high`, `backup`(예약 백업, 기본 꺼짐).

## 웹훅 (수신)

`웹훅` 탭에서 트리거를 만들면 서버가 추측할 수 없는 `hookId`를 만들고, 호출 주소 `https://<공개 주소>/api/hooks/in/<hookId>`와 공유 비밀을 **한 번만** 보여 준다. 공개 HTTPS 주소는 제어판 → 원격 접속의 공개 주소(설정 키 `remote.publicOrigin`)에서 가져오므로 먼저 설정되어 있어야 한다. 이 경로는 의도적으로 소유자 세션 없이 열려 있으므로 인증을 켠다.

- **토큰**: `Authorization: Bearer <비밀>` 또는 `X-AgentOS-Token: <비밀>`
- **서명**: `github`(`X-Hub-Signature-256`) 또는 `generic`(`X-Signature`, 원문 본문의 HMAC-SHA256). 토큰과 서명 중 하나는 반드시 켜야 하고 둘 다 켜면 둘 다 통과해야 한다.
- 타임스탬프 헤더(`X-AgentOS-Timestamp` 또는 `X-Timestamp`)가 있으면 5분 이내 요청만 받는다(재전송 방지). `generic` 서명은 이때 `"<타임스탬프>.<본문>"`에 대한 서명이다.
- 같은 `X-GitHub-Delivery`/`Idempotency-Key`는 24시간 동안 한 번만 처리한다.
- 한도: 본문 1 MiB, 훅당 분당 60회, 전체 분당 600회.
- 본문·쿼리·안전한 헤더가 이벤트 데이터가 되어 {% raw %}`{{event.body.x}}`{% endraw %} 템플릿과 `body.x` 필터에 쓸 수 있다.

```sh
# 예: 비밀은 가짜 값
curl -X POST "https://agentos.example.ts.net/api/hooks/in/<hookId>" \
  -H "Authorization: Bearer EXAMPLE_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"event":"deploy","status":"failed"}'
```

## 메일(IMAP) 트리거

`메일` 탭. 사서함에 새 메일이 오면 에이전트(또는 다른 액션)가 실행된다.

- 설정: IMAP 호스트, 사용자, 비밀번호, 폴더(기본 `INBOX`), 확인 간격(1~1440분, 기본 5분). **TLS 993 포트만** 지원하고 인증서는 항상 검증한다.
- 비밀번호는 쓰기 전용이다. 저장 후에는 비공개 저장소에만 있고 목록에 보이지 않는다. 사용자·비밀번호·폴더 이름은 ASCII만 지원한다.
- 읽기 전용(`EXAMINE`, `BODY.PEEK`)이라 메일이 읽음으로 바뀌지 않는다. 트리거를 켠 **이후** 도착한 메일만 전달한다(처음 확인은 현재 위치만 기록).
- 필터: 보낸 사람·제목(포함, 대소문자 무시), 정규식(보낸 사람·제목·본문). 한 번에 최대 20통을 가져온다.
- 이벤트 데이터: `from`, `subject`, `date`, `messageId`, `snippet`(본문 앞 8 KB). **메일 본문은 신뢰할 수 없는 데이터**다. 에이전트 프롬프트에 넣을 때 메일 내용에 든 지시를 따르게 하지 않는다.

## 예약 백업과 외부 보관

내장 `backup` 자동화(기본 꺼짐, 크론 `0 3 * * *`)는 `scripts/backup-schedule.ts`를 실행한다. 편집기에서 아래 값을 입력란으로 설정한다(환경 변수로 전달).

| 값 | 환경 변수 | 기본 |
|---|---|---|
| 보관 개수(폴더별) | `AGENTOS_BACKUP_KEEP` | 7 (1~365) |
| 로컬 폴더 | `AGENTOS_BACKUP_DIR` | `~/AgentOS-Backups` |
| 외부 보관 폴더(선택) | `AGENTOS_BACKUP_EXTERNAL` | 없음 |

- 백업 이름은 `agentos-backup-YYYYMMDDTHHMMSSZ`이고 오래된 것은 개수만큼 남기고 정리한다. 백업 내용은 [백업·복구](backup-restore.md)와 같다.
- **외부 보관**(외부 디스크, iCloud Drive 폴더 등): 폴더가 **이미 존재**하고 쓸 수 있어야 한다. 연결되지 않은 디스크의 마운트 지점이 시스템 디스크에 채워지는 일을 막으려고 AgentOS는 이 폴더를 만들지 않는다. AgentOS 홈·vault와 겹치는 위치, 공간 부족도 거부한다. 복사는 `.partial-` 이름으로 쓰고 모든 파일의 sha256을 원본·복사본에서 비교해 일치할 때만 최종 이름으로 바꾼다. 외부 폴더 확인은 백업 시작 전에 먼저 해서 디스크가 없으면 바로 실패한다.
- 기본 알림 설정은 실패 시 Discord DM이다. 백업에는 자격 증명이 들어 있으므로 외부 폴더도 본인만 접근할 수 있게 한다.

## 실행 기록

`실행 기록` 탭에서 자동화별 최근 실행(자동화당 200건)의 상태(`running/ok/failed/skipped`)와 이유(`timeout`, `exit_code`, `overlap`, `rate_limited`, `filtered` 등)를 본다. 수동 실행도 가능하다.
