# 개인 비서 기능 — 현재 상태와 로드맵

작성 2026-12-20 · 대상 `agentos-next` 작업 사본(읽기 전용 조사, 코드 변경 없음, 웹 문서 열람 없음) · 기준 원칙 [philosophy.md](philosophy.md) §1·§3–6

## 요약 (10줄)

1. **엔진은 있다**: 크론·사건 훅·웹훅·IMAP 메일 트리거와 agent/skill/command/webhook/notify 동작을 가진 자동화 엔진(`C/automation.ts`), RSS 피드 플러그인(`C/feeds.ts`), Google Workspace(gog) MCP 커넥터가 이미 동작한다.
2. **"기본 제공"은 없다**: 비서용 기본 자동화는 0개(내장 4개는 dev-sync·디스크·메모리·백업, `C/automation.ts:99–115`). 설치 마법사에 비서 질문(QA)이 없다(`CLI/tui-setup.ts:44`).
3. **알림이 Discord DM에 묶여 있다**: 자동화·피드·훅의 기본 알림은 Discord 봇 DM뿐(`C/automation-setup.ts:20–27`, `C/main.ts:345,486`). Telegram·Slack은 보고 경로로만, 웹 알림 센터·macOS 알림에는 자동화 결과가 오지 않는다.
4. **캘린더 알림은 없다**: 일정 트리거가 없고, 캘린더는 gog/Google 공식 MCP로 "채팅에서 읽기"만 된다. Apple 캘린더·미리 알림·메시지·메일·연락처 전용 연동은 없다(단축어·등록된 AppleScript라는 일반 경로만 있다).
5. **Discord 음성은 쓸 만하다**: `/voice join`으로 참여, 화자별(SSRC) 발화 분리→STT→에이전트→TTS, 끼어들기, DAVE E2EE까지 구현(`C/discord-voice-call.ts`). 다만 **수동 참여만** 되고, 듣기 전용 모드·회의록·통화 종료 사건은 없다.
6. **Slack 허들·Google Meet·Teams는 코드가 없다**. 설치된 Slack SDK 타입에는 허들 상태 이벤트와 외부 통화 등록(`calls.add`)만 있고, 봇이 오디오로 참여하는 경로는 보이지 않는다. Meet·Teams는 추가 조사가 필요하다.
7. **무인 자동화가 쓰기에서 막힌다**: 웹·메일을 읽은 실행은 위험 도구 전에 확인을 받아야 하는데(`C/run-taint.ts`), 무인 실행에서는 확인해 줄 사람이 없다. 상태 파일·캘린더 쓰기가 실제로 이렇게 실패했다(Vault `memory:6537`).
8. **사람용 입구는 웹이 강하고 CLI·TUI가 약하다**: 자동화·피드·정리·Vault·음성은 웹 화면은 있지만 `agentos` CLI 명령이 없다. 메일·캘린더 앱도 없다.
9. **P0(작고 영향 큼)**: 알림 경로 일원화 → 자동화 CLI·레시피 → 비서 팩 v1(아침 브리핑·RSS 다이제스트·주간 조사) + 설치 QA → `feed.item`·통화 사건 → Discord 회의록 모드.
10. **원칙과 부딪히는 곳**: 새 상주 수집기(캘린더 폴러·회의 녹음기)를 TS로 만들면 Rust 원칙(§6)에 어긋나고, Discord 음성이 답을 동기로 기다리는 구조는 비블로킹 원칙(§4)과 긴장 관계다. 해당 항목은 각각 표시했다.

**경로 약어**: **C**=`apps/control/src` · **W**=`apps/web/src` · **K**=`packages/contracts/src` · **CLI**=`scripts/agentos-cli` · **D**=`apps/desktop-mac/Sources` · **HB**=`apps/host-bridge/src`. 상태 표기: ✅ 있음 · 🟡 일부(조립하면 됨/제한 큼) · ❌ 없음. 코드로 끝까지 확인하지 못한 판단은 "추정"이라고 적었다.

---

## 1. 기능 대조표

### 1.1 소유자가 말한 기능별

| # | 기능 | 상태 | 근거(파일·함수·화면) | 지금 사용자가 하는 방법 | 빠진 것 |
|---|---|---|---|---|---|
| 1 | 메일 확인 | 🟡 | gog MCP 커넥터 `K/mcp-connectors.ts:109–114`(Gmail, 기본 `--readonly --gmail-no-send`, `C/mcp-connectors.ts:76–87`); 화면 W `mcp-connectors.tsx` | 도구·스킬 › MCP 서버에서 Google Workspace(gog) 연결 → 채팅으로 "오늘 메일 요약해" | 메일 읽기 앱(사람용) 없음, 기본 연결 마법사 없음, IMAP 계정은 트리거로만 쓰고 읽기 도구는 없음 |
| 2 | 메일 모니터링 | 🟡 | `email` 트리거: `K/automation.ts:121–134`(IMAP 993, 1–1440분, from/subject/regex 필터), `C/imap-watch.ts`(BODY.PEEK, 읽음 표시 안 함), 프롬프트 격리 `C/automation.ts:146–150` `emailBlock` | 자동화 앱 › 새 메일 트리거(IMAP 앱 비밀번호 입력). 저장하면 **꺼진 채**(`ownerReviewedTriggers`, `K/automation.ts:180`)라 직접 켜야 함 | 에이전트 도구 `automation_save`는 email 트리거를 못 만듦(`C/automation-tools.ts:18`), Gmail OAuth(gog) 기반 트리거 없음, "중요도" 판정 레시피 없음 |
| 3 | 관련 자료 자동 조사 | 🟡 | cron + agent/skill 동작(`K/automation.ts:147–149`), 실행 역할 system(`C/run-policy.ts:29`) → `web_search`·`web_fetch`·하위 에이전트 사용 가능; 배경 모델 light 고정 `C/background-model.ts:51` | 채팅에서 "매주 월요일 9시에 X 조사해서 알려줘" → 에이전트가 `automation_save` | 주제 목록·결과 누적(Vault 노트) 레시피 없음, 웹을 읽은 뒤 쓰기 도구가 확인 대기로 막힘(`C/run-taint.ts`, `memory:6537`) |
| 4 | RSS 추적 | ✅ | 피드 플러그인 `C/feeds.ts`, `C/feed-parse.ts`, `C/plugins/feeds/{server,tool}.ts`, 화면 설정 › 피드(`W/plugins/feeds/panel.tsx`), 문서 [feeds.md](feeds.md) | 설정 › 피드에서 주소 추가(알림 또는 에이전트 요약) 또는 채팅에서 `feeds` 도구 | 묶음 다이제스트(하루 1회) 없음, `feed.item` 사건 미발행(문서가 확장 후보로만 언급), 요약 실행은 guest(도구 없음, `C/feeds.ts:221`) |
| 5 | 브라우저 주기 조사 | 🟡 | `browser` 도구(risk network, `C/run-policy.ts:68`)를 system 역할 자동화가 쓸 수 있음; 사람은 에이전트의 컴퓨터(`/agent-screen`)로 보기 | cron + agent 프롬프트("이 페이지 확인해서 바뀌면 알려줘") | 페이지 변화 비교용 상태 저장 없음, 로그인 필요한 사이트의 프로필 선택 규칙 없음, taint로 상태 쓰기 막힘 |
| 6 | 캘린더 알림 | 🟡 | Google 캘린더: gog 캘린더 변형 `K/mcp-connectors.ts:116–121`(읽기), Google 공식 원격 서버(OAuth 클라이언트 필요). 일정 트리거·사건 없음(`K/automation.ts:12–17`) | cron(예: 5분마다) + agent가 gog 캘린더를 읽고 알림 — 직접 조립, 중복 알림 방지 없음 | `calendar` 트리거(시작 N분 전), Apple 캘린더 연동, 일정→회의 참여 연결 |
| 7 | 메신저 알림 | 🟡 | 기본 알림 `notify` = Discord 봇 DM(허용 사용자 3명까지, `C/automation-setup.ts:20–27`); 보고 경로 Discord 채널·Telegram·Slack(`C/report-routes.ts`); `message` 도구는 소유자·관리자 실행만(`C/native-tools-openclaw/run-tools.ts:107–113`) | 자동화마다 "보고 경로" 지정, 피드·훅은 Discord DM 고정 | 소유자 기본 알림 채널 설정, 웹 알림 센터·macOS 알림·Telegram/Slack DM 기본 경로, 방해 금지 시간 |
| 8 | Apple 앱 소통 | 🟡 | 아래 1.2 표 | 단축어를 만들어 apple-home MCP로 실행, 또는 AppleScript를 호스트 도구로 등록 | 캘린더·미리 알림·메시지·메일·연락처 전용 도구 |
| 9 | Discord 통화 참여 | 🟡 | `C/discord-voice-call.ts`(`/voice join [채널]`·`/voice leave`, 관리자만, :34–41·:185–213), DAVE `C/discord-dave-*.ts` | Discord에서 관리자가 `/voice join` | 자동 참여(사용자 입장·일정 연동), 웹·CLI에서 참여시키기, 듣기 전용 모드 |
| 10 | Slack 허들 | ❌ | Slack 채널은 Socket Mode 텍스트만(`C/slack-channel.ts:21–29`). 이전 판단 "공식 봇 오디오 경로 없음"으로 보류(`memory:6392`, 미완료 감사 E행) | — | 오디오 참여 경로(추가 조사 필요, 4.3) |
| 11 | Google Meet | ❌ | 코드·의존성 없음(`meet.google` 검색 0건) | — | 참여 방식 자체(추가 조사 필요) |
| 12 | Microsoft Teams | ❌ | 코드·의존성 없음 | — | 참여 방식 자체(추가 조사 필요) |
| 13 | 음성으로 비서와 대화 | ✅ | 웹 통화형 음성 `W/voice-call.tsx`(파이프라인·OpenAI Realtime·Gemini Live), 서버 `C/native-voice-live.ts`(`speakAgentReply` 문장 단위 TTS :306), Discord 음성 채널, Discord·Telegram 음성 메시지 STT(`C/native-voice.ts`, `C/telegram-channel.ts:65–66`) | 채팅 입력창의 둥근 버튼, Discord `/voice on`·`/voice join` | macOS 앱의 음성 단축키(추정: `D/AgentOS/QuickChat.swift`는 텍스트), Slack 음성 |
| 14 | 통화 듣고 회의록·요약 | ❌ | Discord 음성은 허용 사용자 말만 듣고(나머지 SSRC 차단) **발화마다 에이전트에 대화 턴**으로 보냄(`C/discord-voice-call.ts:372–392`). 받아쓴 글이 텍스트 채널에 남는 정도 | 통화 뒤 텍스트 채널에서 "방금 대화 요약해" (우회, 추정) | 듣기 전용 기록, 전사 파일, 통화 종료 사건, 요약·액션 아이템·공유 파이프라인, 녹음 동의 |
| 15 | QA로 자동화 만들기(온보딩) | 🟡 | 채팅에서 `automation_save`로 만들 수 있음(`C/automation-tools.ts:106`); 설정 마법사 단계 = Control·AI 프로바이더·기본 모델·작업 폴더·권한·메신저·끝(`CLI/tui-setup.ts:44`); 웹 첫 화면은 소유자 계정 생성(`W/sign-in.tsx`) | 사용자가 무엇을 만들지 알고 직접 지시 | 첫 설치 질문지, 레시피(템플릿), 커넥터 준비 상태 점검 |
| 16 | 사람도 할 수 있는 별도 도구 | 🟡 | 2장 표 | 웹 앱 대부분 있음 | CLI·TUI 입구 부족, 메일·캘린더·통화 사람용 화면 없음 |

### 1.2 Apple 기본 앱 세부

| 앱 | 상태 | 근거 | 비고 |
|---|---|---|---|
| 단축어 | ✅ | 내장 MCP `C/mcp-builtin/apple-home-core.ts`(`list_shortcuts`·`run_shortcut`, `/usr/bin/shortcuts`, 폴더 제한 `AGENTOS_SHORTCUTS_FOLDER`), 커넥터 `K/mcp-connectors.ts:144–145` | 이름은 "Apple Home"이지만 **임의 단축어**를 실행할 수 있다. 미리 알림·메시지를 단축어로 감싸면 우회 가능 |
| AppleScript(일반) | 🟡 | 호스트 도구 `applescript_run`: 해시로 고정한 등록 스크립트만 실행(`HB/registry.ts:14,23`, `HB/daemon.ts:75`), 화면 설정 › macOS 호스트 도구 | 사람이 스크립트를 등록해야 한다. 에이전트 exec 샌드박스는 `osascript`를 막는다(`C/native-agent-tools.ts:182`) |
| 알림 센터 | 🟡 | Mac 셸 앱 `D/AgentOS/NotificationService.swift`(UNUserNotificationCenter, 10초 8건 제한) | 웹 대시보드 알림을 띄우는 용도. 자동화 결과는 연결돼 있지 않다 |
| 캘린더 | ❌ | EventKit 사용 코드 없음 | 소유자 규칙: "캘린더 작업은 기본 Apple Calendar"(`memory:6387`). OpenClaw 시절 swift 스크립트는 AgentOS 밖(`memory:6537`) |
| 미리 알림 | ❌ | 없음 | EventKit(같은 헬퍼로 가능, 추정) |
| 메시지(iMessage) | ❌ | 없음 | AppleScript 등록 또는 단축어 "메시지 보내기"로 우회. 보내기는 항상 소유자 승인 대상 |
| 메일.app | ❌ | 없음 | IMAP 트리거·gog로 대체 중 |
| 연락처 | ❌ | 없음 | 회의 참가자·메일 발신자 이름 풀이에 필요 |

---

## 2. 사람용 도구 병행 감사 (철학 §1)

기준: `C/run-policy.ts:60–73` `builtinToolRisk`의 내장 도구 전부 + 비서에 필요한 플러그인·MCP 도구. "입구"는 같은 일을 사람이 직접 하는 곳. CLI는 `CLI/args.ts:32–100` 사용법, TUI 화면은 chat·setup·home·doctor·settings·logs(`CLI/args.ts:36`), 웹 앱은 `W/web-desktop-apps.ts`, 설정 항목은 `W/control-panel-items.tsx:66–121`.

### 2.1 도구별 입구

| 도구 | 하는 일 | 웹 | CLI `agentos …` | TUI | 판정 |
|---|---|---|---|---|---|
| read_file · list_dir | 파일 읽기·목록 | 파일 탐색기 `/files` | — (OS 셸) | — | ✅ |
| write_file · edit_file · apply_patch | 파일 쓰기·편집 | 파일 탐색기(편집기 여부 미확인, 미완료 감사 B행) | — | — | 🟡 |
| read_pdf · read_document · view_image | 문서·이미지 읽기 | 파일 탐색기 미리보기(추정) | — | — | 🟡 |
| web_search · web_fetch | 웹 검색·가져오기 | 설정 › 웹 검색(백엔드만) | — | — | 대체(일반 브라우저) |
| browser | 에이전트 브라우저 조작 | 에이전트의 컴퓨터 `/agent-screen`(보기·제어권) | — | — | 🟡 |
| memory_search · vault_read · memory_remember | 기억 검색·읽기·저장 | Agent Vault `/vault` | `vault`는 번들 설치만 | — | 🟡 |
| session_search · chat_history · sessions_list · sessions_history | 대화 검색·기록 | 채팅 사이드바(전문 검색 화면은 확인 못 함) | `session list/export` | chat | 🟡 |
| sessions_send | 다른 대화로 보내기 | 그 대화를 열고 입력 | `chat --session` | chat | ✅ |
| skill_read | 스킬 읽기 | 도구·스킬 `/tools`, 라이브러리 › 스킬 워크숍 | — | — | 🟡 |
| activity | 활동 기록 조회 | 활동 `/activity` | — | — | 🟡 |
| todo_write · progress_card · exit_plan_mode · context_compact | 실행 내부 상태 | 채팅 태스크 패널·`/compact` | — | chat | 해당 없음 |
| ask_user · ask_wait | 질문·대기 | 질문함(`C/native-question-queue.ts`), 카드 | — | chat | ✅ |
| jobs | 백그라운드 작업 | 작업 관리자(에이전트 작업 일부) | — | — | 🟡 |
| tool_search · enable_tools · mcp_tool_search | 도구 불러오기 | 도구·스킬 앱 | — | — | 해당 없음 |
| screen_overlay | 화면 표시 | 화면 오버레이 `W/screen-overlay-layer.tsx` | — | — | 해당 없음 |
| spawn_agent · resume_agent · cancel_agent · wait_agent · list_agents | 하위 에이전트 | 채팅 하위 카드(보기·취소) | — | — | 🟡 |
| pane · terminal · exec · code_execution | 터미널·명령 | 터미널 앱 | `term list/attach/open` | — | ✅ |
| worktree | 작업 트리 | 채팅 저장소 패널 `W/agent-chat-repos.tsx`(진행 중) | — | — | 🟡 |
| housekeeping | 정리 점검 | 설정 › 정리 | — | — | 🟡 |
| automation_list · automation_save | 자동화 | 자동화 `/automations`(편집기·기록·웹훅) | — | — | 🟡 |
| agentos_status | 상태 | 메뉴바·작업 관리자 | `status` | home | ✅ |
| agentos_settings | 설정 | 설정 › 고급 설정 | `settings get/set/history` | settings | ✅ |
| agentos_upgrade | 업그레이드 | 설정 › 업그레이드 | `upgrade status`, `update` | — | ✅ |
| dev_hosts · sandbox · dev_sync | 개발 컴퓨터 | 설정 › 개발 컴퓨터 | — | — | 🟡 |
| rename_conversation | 대화 이름 | 채팅 | — (pin/archive만) | — | 🟡 |
| project · project_report · project_todo | 프로젝트 | 프로젝트 `/projects` | `project`, `project todo` | — | ✅ |
| remote_agent | 원격 에이전트 | 에이전트 `/external-agents` | — | — | 🟡 |
| remote_vm | 원격 VM | 설정 › 원격 VM | — | — | 🟡 |
| mcp_resources (+ `mcp__*`) | MCP 리소스·도구 | 도구·스킬 › MCP 서버 | `mcp`는 AgentOS를 MCP 서버로 노출하는 쪽만 | — | 🟡 |
| theme | 외형 | 설정 › 외형 | `settings set` | settings | ✅ |
| secrets | 비밀값 | 각 설정 화면의 비밀 입력란(통합 화면은 확인 못 함) | `settings`(설정됨/없음만) | — | 🟡 |
| message | 채널로 보내기 | — (메신저 앱 직접 사용) | — | — | ❌ |
| tts | 음성 답변 | 채팅 음성 | — | — | 🟡 |
| image_generate | 이미지 생성 | — | — | — | ❌ |
| feeds (플러그인) | RSS | 설정 › 피드 | — | — | 🟡 |
| `mcp__gog__*` Gmail·캘린더 | 메일·일정 읽기 | — (AgentOS 안 메일·캘린더 앱 없음) | — | — | ❌ |
| Discord `/voice join` (명령) | 통화 참여 | — | — | — | ❌ (Discord 안에서만) |

### 2.2 없는 입구 상위 15개와 만드는 순서

| 순서 | 만들 입구 | 대상 도구 | 크기 | 이유 |
|---|---|---|---|---|
| 1 | `agentos automation list/show/run/enable/disable/history`, `automation apply 레시피.json` | automation_* | 소 | 비서 팩의 사람용 입구. 웹 라우트(`C/automation-routes.ts`)를 그대로 부름 |
| 2 | TUI "자동화" 화면(목록·켜기·끄기·지금 실행) | automation_* | 소 | 설정 마법사 다음 화면으로 연결 |
| 3 | `agentos feeds list/add/rm/check` | feeds | 소 | 플러그인 라우트 재사용 |
| 4 | `agentos notify test [채널]` + 설정 › 알림(새 화면) | 알림 경로(4.1·P0-1) | 소 | 알림 경로 일원화와 같이 |
| 5 | `agentos voice join/leave/status --discord 채널` + 웹 "통화 참여" 버튼 | Discord 음성 | 소 | 지금은 Discord 슬래시 명령뿐 |
| 6 | 웹 "받은 메일 요약" 읽기 화면(gog 읽기 전용) | `mcp__gog` Gmail | 중 | OS 로드맵 2.1의 "메일(읽기 중심)"과 같은 일 |
| 7 | 웹 "오늘 일정" 위젯/캘린더 화면 | gog 캘린더·Apple 캘린더 | 중 | OS 로드맵 2.1 캘린더 항목과 공유 |
| 8 | `agentos memory search/show/remember` | memory_* · vault_read | 소 | Vault 앱만 있음 |
| 9 | `agentos session search 검색어` | session_search | 소 | |
| 10 | `agentos housekeeping check/list/apply` | housekeeping | 소 | |
| 11 | `agentos mcp servers list/test/enable/disable` | mcp_resources·MCP 도구 | 소 | 지금 `mcp`는 서버 노출 쪽 |
| 12 | `agentos skill list/read`, `skill workshop list/approve/reject` | skill_read | 소 | |
| 13 | `agentos dev-hosts list/test` | dev_hosts | 소 | |
| 14 | 웹 "보내기 상자"(허용 대상 `agent.messageTargets`에 소유자가 직접 보내기) | message | 소 | |
| 15 | 웹 이미지 생성 패널 | image_generate | 중 | 비서 기능과 거리가 멀어 마지막 |

---

## 3. 기본 제공 비서 팩 설계

### 3.1 첫 설치 QA (7문항 이내)

TUI 설정 마법사(`CLI/tui-setup.ts:44`)의 "메신저" 다음에 **"비서"** 단계를 넣고, 웹은 첫 로그인 뒤 바탕화면에 같은 질문 카드를 띄운다. 답 하나가 레시피 묶음 하나를 켜거나 끈다. 건너뛰면 아무것도 켜지 않는다.

| # | 질문 문구(안) | 선택지(기본값 굵게) | 결정되는 것 |
|---|---|---|---|
| Q1 | "비서가 알릴 곳을 고르세요." | **Discord DM**(연결 시) · Telegram · Slack · macOS 알림(Mac 앱) · 웹 알림만 | 소유자 기본 알림 채널(새 설정 `assistant.notify`) |
| Q2 | "메일을 연결할까요? 읽기만 합니다." | **Google(gog, 읽기 전용)** · IMAP(앱 비밀번호) · 건너뛰기 | 메일 커넥터, 레시피 A·B |
| Q3 | "아침 브리핑을 몇 시에 받을까요?" | **평일 08:30** · 매일 · 끄기 | 레시피 A cron |
| Q4 | "꼭 바로 알려야 할 메일은? (보낸 사람·단어)" | 자유 입력(쉼표) · **비우면 '중요 표시 메일'만** | 레시피 B 필터 |
| Q5 | "일정 알림을 받을 캘린더와 몇 분 전?" | **Apple 캘린더**(macOS) · Google 캘린더 · 끄기 / **10분** | 레시피 C |
| Q6 | "관심 주제와 RSS 주소를 적어 주세요." | 주제 3개까지, 피드 주소 여러 개 · 건너뛰기 | 레시피 D·E·F |
| Q7 | "통화에 비서가 들어가도 될까요?" | **부를 때만(/voice join)** · 허용한 채널에 내가 들어가면 참여 제안 · 끄기 | 레시피 G 참여 규칙 |

### 3.2 자동화 목록

| 레시피 | 트리거 | 동작 | 필요한 커넥터 | 기본 알림 | 위험·비용·소유자 승인 지점 | 크기 |
|---|---|---|---|---|---|---|
| A. 아침 브리핑(메일 요약 + 오늘 일정) | cron `30 8 * * 1-5` (`missed: run_once`) | agent: 지난 24시간 메일 요약, 오늘 일정, 어제 피드 요약 1단락 | gog(Gmail·캘린더 읽기) 또는 IMAP; Apple 캘린더는 P1 헬퍼 | Q1 채널 | 하루 1회 light 모델 비용. 메일 본문은 외부 데이터 → 쓰기 도구 없이 실행. 승인: 커넥터 연결 1회 | 소 |
| B. 중요 메일 모니터링 | Gmail: cron `*/10` + 새 메일만(상태 필요) / IMAP: `email` 트리거 | 규칙 필터 통과 메일만 agent로 1줄 요약해 알림 | gog 또는 IMAP | Q1 채널(즉시) | 메일 트리거는 꺼진 채 저장(`K/automation.ts:180`) → **소유자가 켬**. 프롬프트 주입 위험 → 답장·전달·삭제 금지 | 소(IMAP) / 중(Gmail 상태) |
| C. 일정 알림 | 새 `calendar` 트리거(시작 N분 전) — 그 전에는 cron `*/5` + 중복 방지 | notify: "10분 뒤 회의: 제목·링크·참석자" (회의 링크가 있으면 G 제안 버튼) | Apple 캘린더(EventKit 헬퍼) 또는 gog 캘린더 | Q1 채널 + macOS 알림 | 모델 호출 없음(notify 동작) → 비용 0. 일정 쓰기 없음 | 중 |
| D. RSS 다이제스트 | 피드(30분 확인) + cron `0 18 * * *` 묶음 | 하루치 새 글을 주제별로 묶어 요약 | 없음 | Q1 채널 | guest 요약(도구 없음)이라 안전. 비용 하루 1회 | 소 |
| E. 관심 주제 주간 조사 | cron `0 9 * * 1` | agent: 주제별 `web_search`·`web_fetch` → 새 소식 5개 → Vault 노트 `assistant/research/YYYY-WW.md` | 웹 검색 백엔드 | Q1 채널(요약 3줄 + 노트 링크) | 웹을 읽은 뒤 Vault 쓰기는 taint 확인 대상일 수 있음(추정) → 4.4의 "자동화 쓰기 범위" 필요. 주 1회 standard 모델 비용 | 소 |
| F. 브라우저 주기 점검 | cron(사용자 지정, 기본 `0 */6 * * *`) | browser로 지정 URL 스냅샷 → 이전과 비교 → 바뀐 부분만 알림 | 에이전트 브라우저(로그인 필요 시 소유자 Chrome 프로필) | Q1 채널 | 로그인 세션 사용은 **소유자 승인**(사이트별 허용 목록). 상태 저장 필요(새 기능) | 중 |
| G. 회의 참여·회의록 | `voice.call.started`(사용자 입장)·`calendar` 시작 사건 → 참여 제안; `voice.call.ended` → 요약 | 듣기 전용 전사 → 요약·액션 아이템 → Vault·메신저 | Discord(지금), 이후 4장 | 회의 채널의 텍스트 채널 + Q1 | **참여는 매번 또는 허용 목록 승인**, 참가자에게 기록 중 표시. STT 비용(분당) | 대 |

### 3.3 기존 엔진으로 되는 것 / 새로 만들 것

| 필요한 것 | 지금 | 새로 만들 것 | 크기 |
|---|---|---|---|
| 예약 실행 | ✅ cron(20초 tick, 놓친 실행 처리, `C/automation.ts:18–25`) | — | — |
| 메일 사건 | ✅ IMAP `email` 트리거 | Gmail(gog) 폴링 트리거 또는 레시피 B용 "새 항목만" 상태 | 중 |
| 일정 사건 | ❌ | `calendar` 트리거: 소스(Apple/Google), 시작 N분 전, 중복 방지 | 중 |
| 피드 사건 | 🟡 피드 자체 알림만 | `feed.item` 사건 발행(`C/automation-events.ts` `publish`) + 다이제스트 모드 | 소 |
| 통화 사건 | ❌ | `voice.call.started/ended`, `voice.transcript.ready` | 소(사건) / 대(회의록) |
| 알림 채널 | 🟡 Discord DM 고정 | `assistant.notify` 기본 채널 + Telegram/Slack DM + 웹 알림 센터 + macOS 알림 | 소~중 |
| 레시피(템플릿) | ❌ (자동화 편집기에 템플릿 없음, `W/automation-editor.tsx`) | `K/assistant-recipes.ts`: 레시피 id·질문·자동화 본문·필요 커넥터. 설치/제거·버전 | 중 |
| 에이전트 도구 | 🟡 email 트리거 없음 | `automation_save`에 `email`(꺼진 채 저장 규칙 유지)과 `recipe` 입력 | 소 |
| 자동화 상태 | ❌ | 자동화별 키-값 저장(엔진 관리, 크기 제한) — 도구 `automation_state get/set`(write-own) | 중 |
| 무인 쓰기 범위 | ❌ taint가 확인을 요구 | 소유자가 저장 때 승인하는 "이 자동화의 쓰기 허용 범위"(Vault 폴더·상태·특정 도구) | 중 |
| QA 마법사 | ❌ | TUI 단계 + 웹 카드 + 채팅 `/assistant setup`(같은 레시피 API) | 중 |

---

## 4. 통화 참여·회의록 설계

### 4.1 현재 Discord 음성 구조 (코드로 확인)

| 항목 | 내용 | 근거 |
|---|---|---|
| 참여 | 관리자가 `/voice join [채널]`(한국어 `참여`), `/voice leave`. 자동 참여 없음. 3분간 아무도 없으면 나감 | `C/discord-voice-call.ts:34–41,185–213,292` |
| 연결 | 메인 게이트웨이의 VOICE_STATE/SERVER_UPDATE → 음성 WebSocket·UDP, DAVE(MLS) E2EE, Stage는 버전 0 | `:123–143`, `C/discord-voice-gateway.ts`, `C/discord-dave-*.ts`, `memory:6392` |
| 듣기 | 허용 사용자만(나머지 SSRC는 읽기 전에 거부). 화자별 지터 버퍼 → 무음 900ms로 발화 자름(최소 400ms, 최대 30초) | `:42–60,331–352` |
| STT | 발화마다 Ogg Opus 파일 → `NativeVoice.transcribe`: OpenAI 전사(API 키) → Gemini(API 키) → 로컬 whisper CLI 순 | `:372–379`, `C/native-voice.ts:12–20` |
| 대화 | 받아쓴 말을 `/voice join`을 친 텍스트 채널의 대화에 `submitExternal`로 보내고 `completion`을 **기다림** | `:383–387` |
| TTS | OpenAI TTS(API 키) 또는 macOS `say`+`afconvert` → Opus → RTP. 사용자가 300ms 이상 말하면 끊음(끼어들기) | `:392–414,349`, `C/discord-voice-opus.ts` |
| 지연 | 무음 판정 0.9초 + 파일 STT + **에이전트 실행 전체** + 답 전체 TTS·인코딩 → 수 초 이상(추정, 실측 없음). 웹 파이프라인은 문장 단위 스트리밍이지만 Discord는 아님 | `C/native-voice-live.ts:34–36` 비교 |
| 큐 | 밀린 발화 3개 넘으면 건너뜀 | `:365` |
| 기록 | 텍스트 채널에 "🎤 사용자: 말" / "🔊 답"을 올림. 별도 전사 파일·녹음 없음 | `:381`, `:391` |
| 한계 | 회의록 모드 없음(모든 말이 에이전트 턴), 비허용 참가자 말은 빠짐, 통화 사건 없음, Slack/Telegram 음성 채널 없음, 웹·CLI에서 참여 못 시킴 | — |

### 4.2 대화 모드 3가지 (제안)

| 모드 | 동작 | 용도 |
|---|---|---|
| 대화(지금) | 발화마다 에이전트 턴, 음성 답 | 1:1 음성 비서 |
| **기록(새)** | 에이전트 턴 없이 화자별 전사만 쌓음. 종료 시 요약 | 회의록 |
| 호출(새) | 기록 모드 + 호출어("비서야")가 들어간 발화만 에이전트 턴 | 회의 중 질문 |

### 4.3 Slack 허들·Google Meet·Teams 확장

**공식 봇 오디오 API 확인 결과(코드·SDK만)**: 설치된 `@slack/types`에는 `user_huddle_changed`·`huddle_state`(상태 정보)만, `@slack/web-api`에는 `calls.add/end/info/update/participants.add`(외부 통화 서비스 **등록**용)만 있다(`node_modules/.pnpm/@openclaw+slack@…/@slack/{types,web-api}`). 봇이 허들 오디오를 받거나 보내는 메서드는 보이지 않는다 → **추가 조사 필요**. Google Meet·Microsoft Teams는 이 저장소에 SDK·코드가 없다 → **추가 조사 필요**(공식 미디어 봇·회의 API의 유무, 조직 관리자 동의 요건).

| 후보 접근 | 방법 | 장점 | 단점·위험 | 적용 |
|---|---|---|---|---|
| ① 플랫폼 공식 봇 | 공식 실시간 미디어 API가 있으면 사용 | 안정·약관 안전, 화자 정보 | 있는지 모름(추가 조사), 조직 승인·앱 등록 필요 | Teams·Meet 조사 1순위 |
| ② 브라우저 자동화로 링크 참여 | 에이전트의 컴퓨터(macOS VM/Linux 컴퓨터)의 Chromium이 회의 링크로 "게스트"로 입장, 가상 오디오 장치로 듣기·말하기 | 세 서비스 공통, 기존 `browser`·컴퓨터 기능 재사용, 사용자 계정 불필요(게스트 허용 시) | UI 변경에 깨짐, 로그인·로비 승인, 혼합 오디오라 화자 분리 필요, 약관 확인 필요, VM 오디오 장치 지원 미확인(추정) | Meet·Teams·Slack 허들(브라우저) PoC |
| ③ 소유자 기기의 가상 오디오 장치 | 소유자가 이미 참가한 회의 앱의 오디오를 가상 장치로 복제해 받아씀(말하기는 선택) | 서비스와 무관, 가장 빠름, 비서가 "참가자"로 보이지 않음 | 참가자 동의 고지를 사람이 해야 함, 소유자 Mac에 드라이버 설치·권한(마이크·화면 기록), 혼합 오디오 | 회의록 전용 1단계 |
| ④ 외부 회의 봇 서비스 | 상용 회의 봇 API에 위임 | 구현 적음, 화자 분리 포함 | 비용·외부 전송(개인정보 원칙 5장 위반 소지), 종속 | 소유자 결정 필요 |
| ⑤ 사후 처리 | 플랫폼 녹화·자막 파일을 가져와 요약 | 가장 안전·간단 | 실시간 아님, 녹화 권한 필요 | 모든 서비스 기본 대안 |

**추천 순서**: Discord 기록 모드(P0) → ③ 가상 오디오 기록(P1, 듣기 전용) → ⑤ 사후 처리(P1) → ① 조사 결과에 따라 ①/② PoC(P2).

### 4.4 회의록 파이프라인 (hook 기반)

```
voice.call.started ─▶ (참여 규칙 검사·참가자 고지) ─▶ 기록 모드 전사 버퍼(화자·시각·텍스트, 로컬 파일)
voice.call.ended   ─▶ 자동화 훅(event: voice.call.ended, 필터 channel·duration)
                     └▶ skill 동작 "meeting-minutes" (새 대화, light 시작·실패 시 상위가 올림)
                          1) 전사 정리 2) 화자별 요지 3) 결정 사항 4) 액션 아이템(담당·기한)
                     └▶ 산출: Vault 노트 meetings/YYYY-MM-DD-제목.md
                     └▶ 알림: 회의 텍스트 채널 + Q1 채널(요약 5줄 + 노트 링크)
                     └▶ 선택: 액션 아이템 → project_todo / 캘린더 후속 일정(쓰기 = 소유자 승인 카드)
```

| 단계 | 구현 | 근거·선행 |
|---|---|---|
| 전사 | Discord: 기존 발화 단위 STT를 기록 모드에서 재사용. 혼합 오디오(②③): 청크 STT | `C/native-voice.ts` |
| 화자 분리 | Discord는 SSRC→사용자로 이미 분리됨. 혼합 오디오는 추가 조사 필요(로컬 모델 후보, Rust 사이드카) | `:331–341` |
| 요약·액션 | 기존 skill 동작 + 새 내장 스킬 `meeting-minutes` | `K/automation.ts:149` |
| 공유 | 보고 경로(`C/report-routes.ts`), Vault(`memory_remember`/노트), 프로젝트 TODO | — |
| 깨우기 | 메인 에이전트는 기다리지 않음. 통화 종료 사건이 요약 작업을 시작하고 끝나면 알림 — 철학 §4와 일치 | [detached-waits.md](detached-waits.md) |

### 4.5 개인정보·녹음 동의·자동 참여 규칙

| 규칙 | 내용 |
|---|---|
| 기본 꺼짐 | 자동 참여·기록 모드 모두 기본 꺼짐(OS 로드맵 5장 "기본 꺼짐") |
| 사용자 선택 | 참여 방식: 부를 때만 / 허용 목록 채널에서 소유자가 들어오면 **참여 제안 카드**(수락해야 참여) / 일정의 회의 링크에 대해 시작 N분 전 제안 |
| 허용 목록 | 서버·채널·캘린더 단위. 목록 밖에서는 `/voice join`(관리자)만 |
| 참가자 알림 | 입장 즉시 텍스트 채널에 "🔴 AgentOS가 기록 중입니다 · 원하지 않으면 `/voice leave` 또는 말씀해 주세요" 게시, 새 참가자 입장 때 다시 게시. 음성으로도 한 번 고지(TTS 가능 시) |
| 거부권 | 참가자 누구든 `/voice optout` → 그 사람 SSRC 전사 중단(지금의 "허용 사용자만 듣기"를 사람별 제외로 확장) |
| 저장 | 원본 오디오는 저장하지 않음(기본). 전사는 로컬(0600), 보존 30일 기본, 요약만 Vault에 남김 |
| 외부 전송 | STT 백엔드가 클라우드면 설정 화면에 표시. 로컬 whisper 선택지 유지. 외부 회의 봇 서비스는 소유자 명시 승인 |
| 공유 범위 | 요약은 회의 텍스트 채널과 소유자에게만. 그룹 채널에 소유자의 사적 기억 인용 금지(`memory:6387`) |

---

## 5. 로드맵 (PR 단위)

표기: 크기 소(1–2일)·중(3–5일)·대(1–3주), 추정. "사람용 입구"는 같은 PR에서 함께 만든다(철학 §1). "원칙 충돌"은 philosophy.md 항목.

### P0 — 작고 영향 큼

| PR | 내용 | 크기 | 선행 | 사람용 입구 | 원칙 충돌 |
|---|---|---|---|---|---|
| P0-1 알림 경로 일원화 | `assistant.notify`(Discord DM·Telegram DM·Slack DM·웹 알림 센터·macOS 알림) — 자동화 `notify`, 피드, 훅 게이트웨이가 모두 이 경로 사용(`C/automation-setup.ts:20`, `C/main.ts:345,486`). 웹 알림 센터에 "자동화" 소스 추가 | 중 | — | 설정 › 알림(새), `agentos notify test` | — |
| P0-2 자동화 CLI·TUI | `agentos automation …`(2.2 #1), TUI 자동화 화면 | 소 | — | 본 PR 자체 | — |
| P0-3 도구 보강 | `automation_save`에 `email` 트리거(꺼진 채 저장 유지)·`recipe` 입력, `feed.item` 사건 발행, 피드 다이제스트 모드 | 소 | — | 자동화 앱 편집기의 레시피 선택 | — |
| P0-4 비서 레시피 v1 | `K/assistant-recipes.ts` + 레시피 A(아침 브리핑)·D(RSS 다이제스트)·E(주간 조사). 설치/제거 API | 중 | P0-1, P0-3 | 자동화 앱 "레시피" 탭, `agentos automation apply` | E는 웹 읽은 뒤 Vault 쓰기 — P1-3 전까지 알림만 |
| P0-5 설치 QA | TUI 설정 "비서" 단계 + 웹 첫 화면 카드 + 채팅 `/assistant setup` (3.1 Q1–Q7) | 중 | P0-4 | 본 PR 자체 | — |
| P0-6 통화 사건·기록 모드(Discord) | `voice.call.started/ended` 사건, 기록·호출 모드, 참가자 고지, 종료 훅 → `meeting-minutes` 스킬 | 중 | P0-1 | `agentos voice join/leave/status`, 웹 "통화 참여" 버튼 | Discord 대화 모드의 동기 `completion` 대기는 §4 긴장(아래 P1-6) |

### P1

| PR | 내용 | 크기 | 선행 | 사람용 입구 | 원칙 충돌 |
|---|---|---|---|---|---|
| P1-1 캘린더 트리거 | `calendar` 트리거(시작 N분 전, 중복 방지) — Google(gog/공식 MCP) 소스 먼저 | 중 | P0-1 | 자동화 편집기, 웹 "오늘 일정" 위젯 | 폴러가 TS 상주 루프면 §6 위반 → 아래 P1-2 헬퍼와 같은 Rust 프로세스 권장 |
| P1-2 Apple 앱 헬퍼 | EventKit(캘린더·미리 알림)·연락처 읽기, 메시지 보내기(승인 필수)를 하는 서명된 네이티브 헬퍼 + 내장 MCP 서버 | 대 | 권한(TCC) 안내 | 설정 › macOS 연동(새), 단축어 대안 안내 | 헬퍼 언어: EventKit은 Swift가 사실상 필수 — Rust 원칙과 충돌, 소유자 판단 필요(Swift 최소 셸 + Rust 본체 추천) |
| P1-3 자동화 상태·쓰기 범위 | 자동화별 키-값 상태, 저장 때 승인하는 쓰기 허용 범위(taint 예외) | 중 | — | 자동화 편집기 "허용 범위" 칸 | 보안 완화 — 범위 밖은 지금처럼 확인 |
| P1-4 레시피 B·C·F | 중요 메일(Gmail 상태 포함), 일정 알림, 브라우저 변화 감시 | 중 | P1-1, P1-3 | 레시피 탭 | — |
| P1-5 메일·캘린더 읽기 화면 | 웹 "받은 메일 요약", "일정" 앱(gog 읽기 전용, Apple은 P1-2 뒤) | 중 | P1-1 | 본 PR 자체 | OS 로드맵 1단계 메일·캘린더 항목과 통합 |
| P1-6 음성 비블로킹 | Discord 음성 턴을 문장 단위 스트리밍(`speakAgentReply`)으로, 긴 작업은 "백그라운드로 맡겼어요" 즉답 + 완료 시 음성 알림 | 중 | P0-6 | — | §4 해소 |
| P1-7 가상 오디오 기록(③)·사후 처리(⑤) | 소유자 Mac 회의 오디오 받아쓰기, 녹화·자막 파일 가져오기 → 같은 회의록 파이프라인 | 대 | P0-6 | 메뉴바 "회의 기록 시작/중지", `agentos meeting import 파일` | 오디오 캡처는 Rust 사이드카 권장(§6) |
| P1-8 사람용 CLI 묶음 | 2.2의 #3·#8–#13 | 소×6 | — | 본 PR 자체 | — |

### P2

| PR | 내용 | 크기 | 선행 | 사람용 입구 | 원칙 충돌 |
|---|---|---|---|---|---|
| P2-1 Meet·Teams·Slack 허들 조사·PoC | 4.3 ① 조사 → 가능하면 ①, 아니면 ② 브라우저 참여 PoC | 대 | P1-7 | 일정 카드의 "비서 참여" 버튼 | 외부 서비스·약관 확인 |
| P2-2 혼합 오디오 화자 분리 | 로컬 모델 사이드카(추가 조사) | 대 | P1-7 | — | Rust/Go 사이드카로 |
| P2-3 Rust 이전 | `C/imap-watch.ts`(의존성 없는 IMAP), `C/feed-parse.ts`, Discord RTP/Opus·지터 버퍼, 캘린더 폴러를 Rust 백그라운드 프로세스로 | 대 | `docs/rust-go-plan.md`(다음 릴리스 예정) | — | §6 이행 |
| P2-4 호출어·상시 음성 | Mac 앱 호출어, Telegram 음성 답 | 중 | P1-6 | Mac 앱 설정 | 상시 마이크 = 개인정보 원칙(옵트인·표시) |
| P2-5 나머지 사람용 입구 | 2.2 #14·#15 | 소~중 | — | — | — |

### 철학 원칙 대조

| 원칙 | 현재 맞는 점 | 부딪히는 점 |
|---|---|---|
| §1 사람용 도구 병행 | 웹 앱이 대부분의 에이전트 도구를 덮음 | CLI·TUI 입구 부족(2.2), 통화 참여는 Discord 명령뿐 |
| §3 비서 기본 제공 | 엔진·커넥터 존재 | 기본 레시피·QA 없음, 알림이 Discord DM 고정 |
| §4 비블로킹 | 자동화는 전용 대화에서 따로 돈다, 통화 종료→요약을 훅으로 설계 | Discord 음성이 `completion`을 기다림(`C/discord-voice-call.ts:387`) — 긴 작업이면 음성이 멈춤 |
| §5 낮은 effort | 자동화·피드는 light 모델 고정(`C/background-model.ts:51`), 자동화마다 effort 지정 가능 | 회의록 요약 품질이 낮으면 기본을 올리지 말고 실패 시 상위가 올리도록 레시피에 명시 |
| §6 Rust/Go | 의존성 없는 IMAP·피드 파서는 옮기기 쉬움 | 새 상주 수집기를 TS로 만들 위험, EventKit은 Swift 필요 |

---

## 6. 소유자에게 물을 질문

| # | 질문 | 추천안 |
|---|---|---|
| 1 | 비서의 **기본 알림 채널**은 어디로 할까요? | Discord DM 유지 + Mac 앱이 있으면 macOS 알림을 함께. 중요 메일·일정만 즉시, 나머지(브리핑·다이제스트)는 정해진 시각에 묶어서 |
| 2 | **캘린더 기준**은 Apple 캘린더(예전 규칙 `memory:6387`)인가요, Google 캘린더인가요? | Apple 캘린더 기준(iCloud·Google 계정이 모두 모이므로 한 곳에서 읽기). 단 EventKit 헬퍼(P1-2) 전까지는 gog Google 캘린더로 시작 |
| 3 | **통화 자동 참여** 기본값을 어떻게 할까요? | "부를 때만"을 기본, 허용한 Discord 채널에 소유자가 들어오면 **참여 제안 카드**(수락 시 기록 모드). 원본 오디오는 저장하지 않음 |
| 4 | **Meet·Teams**는 어느 방식까지 허용할까요? (브라우저로 게스트 참여 / 내 Mac 오디오 받아쓰기 / 외부 회의 봇 서비스) | 1단계 "내 Mac 오디오 받아쓰기 + 녹화 파일 사후 처리", 외부 회의 봇 서비스는 쓰지 않음. 공식 API 조사 후 브라우저 참여 PoC |
| 5 | 무인 자동화가 웹·메일을 읽은 뒤 **쓰기**(상태 파일·Vault 노트·캘린더)를 하려면 어떻게 할까요? | 자동화를 저장할 때 소유자가 쓰기 범위(특정 폴더·Vault 경로·도구)를 한 번 승인하면 그 범위 안에서는 확인 없이 쓰기. 메일 보내기·메시지 보내기·결제는 계속 매번 승인 |

---

## 7. 이 문서에서 하지 못한 것

- 실제 실행·테스트는 하지 않았다(읽기 전용 조사). 운영 Mac에서 어떤 커넥터·메신저가 연결돼 있는지 확인하지 않았다.
- `agentos-next`는 git 저장소가 아니어서 변경 이력 대신 파일 내용만 근거로 삼았다.
- Slack 허들·Google Meet·Teams 공식 API는 웹 검색 금지로 확인하지 못했다(4.3 "추가 조사 필요").
- 자동화 실행(system 역할)에서 MCP 도구가 승인 대기에 걸리는지는 일부만 확인했다. `C/mcp-approvals.ts`에 따르면 "승인 필요" 서버 호출은 최대 10분 소유자 결정을 기다린다. gog 읽기 도구의 기본 정책은 끝까지 추적하지 못했다(추정: 읽기 도구는 승인 없이 통과).
- 파일 탐색기의 편집·미리보기 범위와 채팅 전문 검색 화면은 확인하지 못해 🟡로 두었다.
- 진행 메모: `native-workspace/notes/assistant-roadmap-notes.md`.
