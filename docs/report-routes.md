# 보고 경로 (report route)

자동화와 프로젝트(태스크 오케스트레이터)가 결과를 **어디로 보고할지** 정한다. 기본은 지금처럼 관리자 DM이고, 경로를 정하면
그 자동화·프로젝트의 보고는 그 곳으로만 간다(DM으로 가지 않음). 계약: `packages/contracts/src/report-route.ts`.

## 값

| 값 | 뜻 |
|---|---|
| (없음) | 프로젝트에 속하면 프로젝트 경로, 아니면 관리자 DM (기본) |
| `dm` | 관리자 DM (프로젝트에 경로가 있어도 DM) |
| `discord:<서버 ID>/<채널 ID>` | Discord 서버의 텍스트 채널 |
| `discord:<서버 ID>/<채널 ID>/<스레드 ID>` | 그 채널의 스레드, 또는 포럼의 게시물(포럼은 게시물 ID가 꼭 필요) |
| `telegram:<채팅 ID>` | 봇이 허용된 Telegram 채팅(결과 줄만) |
| `slack:<채널 ID>` | 봇이 허용된 Slack 채널(결과 줄만) |

ID는 Discord 개발자 모드에서 서버·채널을 우클릭 → "ID 복사"로 얻는다.

## 무엇이 그 곳으로 가나 (강제 범위)

- 자동화의 결과 줄(`✅/⚠️ 자동화 "…": 성공/실패`, notify 설정대로), `notify` 액션의 메시지.
- **에이전트·스킬 액션의 실행 자체**(Discord 경로만): 진행 표시, 중간 응답, 최종 답, 실행 중 질문과 끝날 때의 질문 카드.
  실행은 자동화 전용 대화에서 돌고, 채널에는 "⚙️ 자동화 "…" 실행 — 결과를 이 채널로 보고합니다."로 시작한다.
- 프로젝트 경로: 그 프로젝트에 속한 자동화(자기 경로가 없는 것)의 기본값, 그리고 프로젝트 비용 알림.
- 예외: `notify.target='origin'`(Discord 메시지 훅)은 지금처럼 메시지가 온 채널로 간다.

보고 내용은 채널의 다른 메시지와 같이 비밀값을 가린다(알려진 비밀값·비밀처럼 보이는 문자열, 봇 토큰).

## 확인과 실패 시 대체

- **저장할 때** Discord에 묻는다: 봇이 그 서버에 있는지(`GET /guilds/<id>`), 채널을 볼 수 있는지, 채널이 그 서버에 속하는지,
  글을 쓸 수 있는 종류인지(텍스트·공지·포럼+게시물), 스레드면 그 채널의 스레드인지. 아니면 저장을 거절하고 이유를 알린다.
  Telegram·Slack은 그 봇의 허용 채팅·채널(Telegram은 관리자 본인 채팅도)만 받는다. 이름은 확인한 때의 것("#채널 (서버)")을 보관한다.
- **실행할 때** 보낼 수 없으면(봇이 서버에서 나감, 권한 없음 403, 채널 삭제 404, 연결 끊김) 같은 내용을 관리자 DM으로 보내고
  `⚠️ 보고 경로 실패 (#채널 (서버)): 이유 — 관리자 DM으로 대신 보냅니다.`를 덧붙인다. 에이전트 실행을 채널에 보여 줄 수 없으면
  바로 DM으로 알리고, 끝나면 결과(답 앞부분)를 notify 설정과 관계없이 DM으로 보낸다. 조용히 사라지지 않는다.

## 권한

- 경로 지정은 소유자(웹·CLI 로그인)와 관리자만: `automation_save`의 `report`·`project`, `project update reportRoute`는
  관리자가 시작했고 비관리자 메시지가 섞이지 않은 실행에서만 받는다(`automation-tools.ts` `routeRefusal`).
  `id`와 `report`/`project`만 준 `automation_save`는 소유자가 만든(OpenClaw에서 옮겨 온 것 포함) 자동화에도 적용된다
  (`AutomationService.setReport`: 보고 필드만 바꿈). 다른 필드를 함께 바꾸면 기존 규칙대로 에이전트가 만든 자동화만 바뀐다.
- 보고 전용: 그 채널 사람들은 아무 실행 권한도 얻지 않는다. 그 채널에 올라온 질문 카드는 **관리자만** 답할 수 있고
  (다른 사람이 누르면 "이 질문은 자동화 보고용이라 관리자만 답할 수 있습니다."), 답은 그 채널의 대화가 아니라 자동화 대화로 간다.
  채널에 친 일반 메시지는 그 카드에 답하지 않는다.

## 지정하는 곳

- 웹 자동화 앱: 편집 화면 "보고 경로" 칸(비우면 기본). 목록 상세에 "보고: #채널 (서버)".
- 웹 프로젝트 앱: 프로젝트 "비용·점검" 상세의 "보고 경로"(저장 / DM으로 되돌리기).
- 채팅(웹·Discord·Telegram·Slack·CLI 대화): 에이전트에게 요청 → `automation_save {id, report:"discord:<서버>/<채널>"}`,
  `project update {project, reportRoute}`. `automation_list`가 보고 경로를 함께 보여 준다.
- HTTP(소유자): `POST /api/automations`·`PATCH /api/automations/:id`의 `report`(null: 기본으로), `projectId`;
  `POST /api/projects/:id/report-route {route}`(null: DM). 에이전트 경로 정책은 deny.

## 저장

- 자동화: `automation-report-routes.json`(자동화 id → `report`, `reportLabel`, `projectId`). `automations.json`의 형식은 그대로라
  이전 버전으로 되돌려도 자동화는 남는다(경로만 사라짐).
- 프로젝트: `projects.report_route`, `report_route_label`(마이그레이션 `0045_project_report_route.sql`, 확장형).

## Strict content forwarding (v0.1.52)

In the Automation editor select **콘텐츠 전달 목적지**, or pass `forwardTo` to `automation_save` from the console owner's run. `session:<uuid>` names an existing active owner console session; `message {action:"targets"}` lists the exact configured non-DM connector grants. `sessions_list` provides owner-console metadata only, not message previews. Connector send grants come from the owner-managed `agent.messageTargets`, not from the automation or project. Slack thread and Telegram topic grants use `slack:<channel>/<thread_ts>` and `telegram:<group>/<topic_id>`; Discord uses the existing guild/channel/thread syntax. The grant must name the whole destination, not a parent or alias. `message {action:"reply",target,text}` explicitly posts to the selected destination/thread with the same send ACL and confirmation as `send`. Owner runs may also use `message` with `session:<uuid>` to leave inert content in another owner session.

- **Output:** strict forwarding overrides the origin and the inherited/legacy report route for this automation. It forwards only the redacted final text, including failure output, via the named destination. A session report is an inert inbox item in the owner console (reopen the session to refresh); it is not an instruction, a run, or input to the next model call. Connectors receive one bounded message. The legacy `report` and project defaults, including their legacy fallback, apply only when strict forwarding and source scoping are absent. Removing `forwardTo` restores legacy behavior unless a source grant remains.
- **Source:** the direct owner can optionally grant one exact channel context (`contextSource`, e.g. `discord:<channelId>`, `slack:<channelId>[:<thread_ts>]`, or `telegram:<groupId>[:<topicId>]`). This is for agent/skill runs only. The run must call `chat_history` with `action:"read"` and that exact `channel`. At most ten recent human text messages are returned as untrusted data, without attachments, bots, cursors or author metadata. A connector's own read ACL still applies, and the grant is not available to other runs or children. If there is a source grant without `forwardTo`, output stays local rather than taking a legacy route.
- **Approval:** forwarding never carries a live view or approval card and never changes the approval resolver. The source run uses its existing approval flow. Executable `sessions_send` remains a separate owner-only action (no tainted or relayed run may use it to launch another owner run).
- **Delivery:** the host rechecks the current selection, session or connector ACL at delivery. History distinguishes execution status from `pending`, `delivered`, or `undelivered`. No DM, origin or other fallback is attempted. A durable claim prevents automatic duplicate sends per scheduled occurrence or run ID, even across a restart; ambiguous transport outcomes are not retried. The status tracks confirmed delivery, so an undelivered item may have reached a connector if its acknowledgement was lost. No backfill is performed.
- **Rollback:** scoped configurations use a sidecar. Their entries are stored disabled in the legacy scheduler file because older binaries cannot enforce the new scopes; unscoped configurations keep their previous stored shape and behavior. Do not re-enable a scoped entry in an older binary.
