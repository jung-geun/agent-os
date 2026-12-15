---
title: 채팅 채널 (Discord·Telegram·Slack)
nav_order: 10
---

# 채팅 채널: Discord·Telegram·Slack 연결
{: .no_toc }

AgentOS 에이전트에게 Discord, Telegram, Slack으로 말을 걸 수 있다. 세 채널은 같은 대화 로직을 쓰므로 진행 표시, 질문 폼, 명령, 페어링, 봇 루프 방지가 거의 같다. 이 페이지는 각 채널을 켜는 방법과 쓰는 방법, 보안 주의를 정리한다.
{: .fs-5 }

1. TOC
{:toc}

## 공통 사항

- **켜는 곳**: 웹의 에이전트 채팅(`/task-console`) 설정 패널에 `Discord 연결`, `Telegram 연결`, `Slack 연결` 항목이 있다. 토큰은 저장 후에는 "설정됨"으로만 보이고 다시 표시되지 않는다.
- **허용 목록**: 허용한 사용자 ID만 에이전트와 대화할 수 있다. 허용 목록(최대 20명) 밖의 사람에게는 응답하지 않고, 누가 시도했는지(이름·위치만, 메시지 내용 없음)를 설정 화면의 "허용하지 않은 사용자"에 기록한다. 그 자리에서 바로 허용할 수 있다.
- **관리자**: 허용된 사용자 중 일부를 관리자로 지정하면 그 사람이 채팅으로 에이전트에게 설정 변경을 요청할 수 있다. 관리자 지정은 웹 콘솔 소유자만 바꾼다. 관리자가 아닌 사람의 메시지가 섞인 실행은 설정을 바꿀 수 없다.
- **같은 에이전트**: 채널마다 별도 에이전트가 있는 것이 아니라 웹 채팅과 같은 에이전트에 말하는 것이다. 모델과 도구, 기억도 같다.
- **허용 채널**: 서버(Discord)·그룹(Telegram)·채널(Slack)에서는 허용 채널 목록에 넣은 곳에서만 응답한다. 각 항목의 `requireMention`을 켜면 봇을 멘션하거나 봇의 답글에 이어 쓴 메시지에만 반응한다.

{: .warning }
> 허용한 사용자는 이 컴퓨터에서 에이전트에게 작업을 시킬 수 있다. 에이전트는 명령 실행과 파일 수정 도구를 쓰므로 허용 목록은 본인과 신뢰하는 사람으로 최소화한다.

### 진행 중 표시

세 채널 모두 에이전트가 일하는 동안 상태를 보여 준다.

| 채널 | 표시 방식 |
|---|---|
| Discord | 입력 중 표시, 요청 메시지에 상태 이모지 반응, 실행 한 건을 메시지 하나로 계속 고쳐 쓰는 실시간 보기(할 일 목록 ⏳🔥✅, 쓰는 중인 텍스트, 쓰고 있는 도구). 하위 에이전트는 서버에서는 스레드, DM에서는 같은 메시지 안에 표시한다. 에이전트가 작업 중간에 쓴 설명 텍스트는 중간 답변으로 올라간다. |
| Telegram | 진행 상황을 메시지 하나로 고쳐 쓴다(채팅당 초당 1회 정도 수정). 이모지 반응(👀 접수, ⚡ 작업 중, 👌 완료, 👎 실패 등). |
| Slack | 봇에는 입력 중 표시가 없어서 요청 메시지에 :eyes: → :hourglass: → :white_check_mark:/:x: 반응을 바꿔 붙이고 진행 메시지를 고쳐 쓴다. |

### 질문 폼 (`ask_user`)

에이전트가 작업 중에 사용자에게 물을 때 쓰는 도구다. 질문은 채널 안에서 버튼·입력창으로 나온다.

| 종류 | 설명 |
|---|---|
| `single` | 선택지 2~8개 중 하나 |
| `multi` | 하나 이상 체크 |
| `text` | 글로 답하기 |
| `poll` | 여러 사람이 투표(2~8개 선택지). `multiple`이면 복수 선택, `anonymous`이면 투표자 비공개 |
| `survey` | 여러 사람이 1~5개 질문에 답하는 설문(Discord 폼 입력창) |

**누가 답할 수 있나(`audience`)**:

- `requester`(single·multi·text의 기본): 이 작업을 시킨 사람만 답한다. 다른 사람이 누르면 그 사람에게만 "답할 수 없다"고 알린다.
- `private`: 요청자에게만 선택지가 보이는 질문. 서버 채널에는 요청자를 가리키는 카드가 올라오고, 버튼을 누르면 본인에게만 보이는 폼이 열린다.
- `everyone`(poll·survey의 기본): 허용된 모든 사용자.

투표·설문은 `durationMinutes` 뒤에 닫힌다(투표 기본 60분, 설문 기본 1440분, 최대 10080분). 요청자가 "마감"을 눌러 먼저 닫을 수도 있다. 열린 질문은 AgentOS를 재시작해도 유지되고, 닫힌 결과는 연결이 돌아오면 에이전트에게 전달된다. Telegram·Slack은 여러 명이 모으는 폼을 지원하지 않아 같은 질문을 단순한 버튼/글 형식으로 보여 준다.

### 명령

메시지로 보내는 명령은 채널 공통이다(`/help`로 목록을 본다).

| 명령 | 설명 |
|---|---|
| `/help` | 쓸 수 있는 명령 목록 |
| `/btw <질문>` | 진행 중인 작업과 대화 기록을 건드리지 않는 곁가지 질문 |
| `/model [모델\|default]` | 이 대화의 모델 보기·바꾸기 |
| `/effort [auto\|off\|minimal\|low\|medium\|high\|xhigh]` | 추론 강도 |
| `/fast [on\|off]` | 빠른 처리 모드 |
| `/usage`, `/usages` | 이 대화의 컨텍스트·남은 한도, 모든 계정의 구독 한도 |
| `/clear` | 대화 맥락 비우기(기록은 남음) |
| `/compact [지시\|log]` | 지금 컨텍스트 요약, `log`는 압축 기록 |
| `/new [제목]` | 이 채널에 새 세션을 열기 |
| `/sessions` | 이 채널의 최근 세션 |
| `/resume [메모\|세션 id]` | 멈춘 작업(중단·실패·취소) 이어서 진행, 세션 id를 주면 그 세션으로 되돌리기 |
| `/settings` | 설정 목록(읽기 전용) |
| `/stop` | 진행 중인 작업 멈추기 |

## Discord

### 준비

1. Discord 개발자 포털에서 애플리케이션과 봇을 만들고 봇 토큰을 복사한다.
2. 에이전트 채팅 설정의 `Discord 연결`에 토큰을 넣고, 허용할 사용자 ID를 적고 저장한다. 연결을 켜면 봇이 슬래시 명령을 등록한다.
3. Discord는 봇이 **같은 서버에 있는 사람**에게만 DM을 보내게 한다. 화면에 나오는 초대 링크로 본인 서버(혼자 쓰는 빈 서버도 가능)에 봇을 추가한다.
4. 서버 채널에서도 쓰려면 허용 채널 목록에 `{"guildId","channelId","requireMention"}`을 넣는다. 목록이 비어 있으면 서버에서는 봇을 멘션한 메시지에만 응답한다.

관련 설정 키(`agentos_settings`, 관리자가 채팅으로 요청하거나 웹 콘솔에서 변경): `discord.enabled`, `discord.allowedUserIds`, `discord.managerUserIds`(소유자만), `discord.allowedChannels`, `discord.pairing`(기본 켜짐), `discord.botProfile`(기본 켜짐: 봇의 아바타·배너·소개·상태를 AgentOS가 설정). 토큰(`discord.token`)은 설정 도구에서 값을 볼 수도 바꿀 수도 없다.

### Discord에서만 되는 것

- **슬래시 명령**: 위 명령이 Discord 슬래시 명령으로 등록된다. 한국어 이름이 따로 있는 것도 있다(`/btw`의 `질문` 등). `/voice on|off`는 이 대화의 답을 음성으로도 올린다(음성 설정은 `voice.stt`, `voice.tts`, `voice.name`).
- **`/resume` 선택 메뉴**: 값 없이 `/resume`을 쓰면 이전 세션 목록(최대 25개, 최신순)을 고르는 메뉴가 나온다. 세션을 고르면 이 채널이 그 세션으로 옮겨 가고, 마지막 실행이 실패·중단·취소였다면 "이어서 진행"과 "여기서 대화만 이어가기" 버튼이 나온다. 메뉴는 호출한 사람만 쓸 수 있다.
- **`/pairing`**: 관리자 전용. 아래 [페어링](#페어링-코드) 참고.
- **MCP 승인 버튼**: 승인이 필요한 MCP 도구 호출을 Discord·Telegram 버튼으로 승인하거나 거부할 수 있다(관리자만). → [에이전트 기능](agent-features.md#mcp-서버)

## Telegram

1. Telegram에서 `@BotFather`로 봇을 만들고 토큰을 받는다.
2. `Telegram 연결`에 토큰을 넣고 허용 사용자 ID(숫자)를 적고 저장한다. 공개 주소는 필요 없다(`getUpdates` 롱폴링).
3. 그룹에서 쓰려면 그룹을 허용 목록에 `{"chatId":"-100…","requireMention":true}`로 추가한다(그룹 ID는 `-`로 시작, 최대 50개). 그룹에서는 기본적으로 봇을 멘션하거나 봇의 메시지에 답장한 경우에만 응답한다.
4. 명령 메뉴에는 `help`, `new`, `resume`, `sessions`, `model`, `usage`, `settings`, `stop`이 올라간다. 다른 명령도 직접 입력하면 동작한다.

설정 키: `telegram.allowedChats`(그룹 목록). 사진은 `getFile`로 받아 에이전트에게 전달된다. 긴 답은 4096자 단위로 나뉜다.

## Slack

Socket Mode로 연결하므로 공개 주소가 필요 없다.

### 앱 만들기

1. api.slack.com/apps → **Create New App** → **From a manifest** → 워크스페이스를 고르고 아래 매니페스트를 붙여 넣는다.
2. **Basic Information → App-Level Tokens**에서 `connections:write` 권한의 토큰(`xapp-…`)을 만든다.
3. **Install App**으로 워크스페이스에 설치하고 Bot User OAuth Token(`xoxb-…`)을 복사한다.
4. `Slack 연결`에 봇 토큰과 앱 토큰을 넣고, 허용 사용자 ID(`U…` 또는 `W…`)를 적고 저장한 뒤 **연결 테스트**를 누른다.
5. 채널에서 쓰려면 채널에 봇을 초대(`/invite @AgentOS`)하고 채널 ID(`C…`)를 허용 채널에 추가한다. 스레드마다 세션이 따로 만들어진다.

### 앱 매니페스트

```json
{
  "display_information": { "name": "AgentOS" },
  "features": {
    "bot_user": { "display_name": "AgentOS", "always_online": true },
    "app_home": { "messages_tab_enabled": true, "messages_tab_read_only_enabled": false },
    "slash_commands": [
      { "command": "/agentos", "description": "AgentOS 명령 (new, resume, stop, help …)",
        "usage_hint": "new | resume | stop | help", "should_escape": false }
    ]
  },
  "oauth_config": {
    "scopes": {
      "bot": ["chat:write", "im:history", "app_mentions:read", "channels:history",
              "groups:history", "reactions:write", "files:read", "users:read", "commands"]
    }
  },
  "settings": {
    "event_subscriptions": { "bot_events": ["message.im", "app_mention", "message.channels", "message.groups"] },
    "interactivity": { "is_enabled": true },
    "socket_mode_enabled": true,
    "org_deploy_enabled": false,
    "token_rotation_enabled": false
  }
}
```

### 권한(scope)과 이벤트의 용도

| 권한 | 용도 |
|---|---|
| `chat:write` | 답과 진행 메시지 쓰기·고치기 |
| `im:history` | DM 읽기 |
| `app_mentions:read` | 채널에서 멘션 받기 |
| `channels:history`, `groups:history` | 공개·비공개 채널 메시지 읽기(스레드 이어 쓰기) |
| `reactions:write` | 상태 이모지 반응 |
| `files:read` | Slack에 올린 파일·사진을 에이전트에 전달 |
| `users:read` | 사용자 이름 확인 |
| `commands` | 슬래시 명령 `/agentos` |

### Slack에서 명령 쓰기

Slack은 `/`로 시작하는 메시지를 슬래시 명령으로 처리한다. 그래서 `/agentos new`, `/agentos resume`처럼 쓰거나, 메시지 앞에 공백을 두고 ` /new`처럼 쓴다. 명령 처리 결과는 요청한 사람에게만 보인다.

설정 키: `slack.allowedChannels`(`[{"channelId":"C…","requireMention":true}]`, 최대 50개). 토큰 `slack.botToken`, `slack.appToken`은 설정 도구에서 값이 노출되지 않는다.

## 페어링 코드

허용되지 않은 사람이 봇에게 **DM**을 보내면 6자리 페어링 코드(10분 유효)를 알려 준다(서버·채널에서는 코드를 발급하지 않는다). 그 사람이 소유자·관리자에게 코드를 전하면 승인할 수 있다.

- **Discord**: 관리자가 `/pairing list`로 대기 목록(승인·거절 버튼 포함)을 보거나 `/pairing approve <코드>`, `/pairing deny <코드>`로 처리한다.
- **Telegram·Slack**: 웹 콘솔의 해당 채널 설정에 있는 "페어링 승인 대기"에서 승인·거절하거나 코드를 직접 입력한다.
- 승인하면 그 사람이 해당 채널의 허용 사용자에 바로 추가된다(재연결 없음). 코드는 요청한 그 사용자·그 플랫폼에만 유효하다.
- 보안: 한 사용자에게는 살아 있는 코드가 하나만 있다(다시 보내도 같은 코드, 코드 폭탄 없음). 플랫폼당 대기 코드는 한도가 있어 넘으면 잠시 거절한다. 틀린 코드를 여러 번 입력하면 한동안 승인이 잠긴다(맞는 코드도). 코드 비교는 일정 시간에 이루어지고, 사람이 쓴 메시지 내용은 저장하지 않는다.
- Discord의 페어링 기능은 `discord.pairing`으로 끌 수 있다(기본 켜짐).

## 봇 루프 방지

- 다른 봇·웹훅이 보낸 메시지, 그리고 봇 자신의 메시지는 절대 응답하지 않는다(Discord `author.bot`/`webhook_id`, Telegram `is_bot`, Slack `bot_id`·봇 서브타입). 두 봇이 서로 계속 대답하는 상황을 막는다.
- 같은 대화에서 짧은 시간에 자동 응답이 너무 많아지면(기본 60초에 8건 초과) 그 대화를 잠시 멈추고 한 번만 안내한다. 사람이 빠르게 입력해도 걸릴 수 있으며 1분쯤 뒤에 이어서 보내면 된다.

## 보안 요약

- 토큰은 AgentOS 비공개 저장소에만 있고 API·로그·화면에 노출되지 않는다.
- 채널 설정 변경 경로(`/api/native-agent/discord|telegram|slack`)는 소유자 전용이며 에이전트 자격으로는 거부된다.
- 허용 목록·관리자·페어링을 통해서만 사람이 늘어난다. Discord 연결을 끄거나 허용 목록에서 관리자를 빼는 등 접근이 끊길 수 있는 변경은 설정 도구에서 확인 절차를 거친다.
