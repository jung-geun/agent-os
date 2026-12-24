# 음성 통화

에이전트가 여러 사람이 있는 음성 통화에 참가자로 들어가 듣고 말한다. 지금 연결된 전송은 Discord 하나다. LiveKit, Teams, Zoom은 아래 인터페이스만 맞추면 붙일 수 있게 설계했고 아직 구현하지 않았다.

**기본은 꺼짐이다.** 설정 › 에이전트 › 기본 › **음성 통화**에서 소유자가 켠다. 끄면 `/voice join`은 이전과 똑같이 동작한다. 이전 방식은 허용된 사용자의 말을 동의 절차 없이 듣고, 시간·비용 한도와 통화 지표가 없다.

## 구조

```
전송(Discord · LiveKit · Teams · Zoom)
  └ VoiceTransport 어댑터      voice-transport.ts, discord-voice-transport.ts
      └ VoiceCallSession        voice-call-session.ts   발화 분리·순서·끼어들기·동의·한도·지표
          ├ PipelineEngine      voice-call-pipeline.ts  받아쓰기 → AgentOS 대화 → 음성
          └ RealtimeEngine      voice-call-realtime.ts  OpenAI Realtime(서버 WebSocket)
              └ AgentOS 대화    submitExternal / completion
```

`VoiceCalls`(voice-calls.ts)가 설정, 엔진 선택, 진행 중인 통화, 끝난 통화의 지표를 맡는다.

## 전송 인터페이스

`VoiceTransport`가 해야 할 일은 다음과 같다.

| 항목 | 뜻 |
|---|---|
| `kind`, `sessionId`, `place` | 전송 종류, 통화마다 다른 ID, 화면에 보일 장소 이름 |
| `join(events)` / `leave(reason)` | 들어가기(실패하면 사람이 읽을 이유로 거부) / 나가며 소켓을 모두 정리 |
| `participants()` | 지금 있는 사람. ID는 플랫폼이 인증한 변하지 않는 사용자 ID |
| `setReceiving(id, on)` | 이 사람의 소리를 받을지. 시작은 꺼짐 |
| `play(audio, {onStart})` | 파일이나 만들어지는 중인 PCM을 재생. `positionMs()`, `stop()`, `done`을 돌려준다 |
| `canPlay()` | 소리를 보낼 수 없으면 그 이유 |

전송이 알리는 사건은 `participantJoined`, `participantLeft`, `audio`, `state`(`connected`·`reconnecting`), `closed(reason, message)`다.

지켜야 할 규칙:

- 소리는 **참가자별로** 온다. 섞인 소리만 주는 전송은 쓸 수 없다. 누가 말했는지 알 수 없고 동의를 지킬 수 없다.
- 보낸 사람을 아직 모르는 소리는 추측하지 않고 버린다.
- `timestampMs`는 되감김을 푼 값이고 스트림 안에서 늘어난다. 늦거나 중복된 프레임은 와도 된다.
- 재생은 재연결 동안 멈췄다가 같은 자리에서 이어진다. 위치는 통화로 넘긴 소리만 센다.
- 종료 이유는 `hangup`, `removed`, `idle`, `minute-limit`, `cost-limit`, `transport-error`, `provider-error`, `shutdown` 중 하나다.

### Discord

음성 게이트웨이, DAVE, RTP는 기존 코드를 그대로 쓴다. 연결이 완전히 끊기면 같은 채널에 다시 들어가고(통화당 5번까지) 재생은 다음 패킷부터 잇는다. 강제 퇴장이나 권한 거부 같은 종료 코드에서는 다시 들어가지 않는다. 동의하지 않은 사람의 SSRC는 음성 서버에 0(받지 않음)으로 요청하고, 그래도 도착한 패킷은 내용을 읽지 않고 버린다.

### LiveKit에 필요한 것

- 서버 참가자로 들어갈 WebRTC 구현. LiveKit은 Discord처럼 직접 짤 수 있는 단순 UDP가 아니라 ICE·DTLS·SRTP가 필요하다. 공식 `@livekit/rtc-node`가 네이티브 바이너리를 포함하므로 의존성 추가 여부를 먼저 정해야 한다(라이선스와 크기 확인).
- 접속 토큰(JWT)을 만드는 API 키와 비밀, 서버 주소. 저장은 기존 비밀 저장소를 쓴다.
- 참가자 `identity`를 AgentOS 사용자와 잇는 허용 목록. `identity`는 토큰을 만든 쪽이 정하므로 **AgentOS가 발급한 토큰의 identity만** 믿는다.
- 참가자별 오디오 트랙 구독을 `setReceiving`에 연결하고, PCM 프레임을 `pcm16`으로 넘긴다. 이 경로는 Opus 도구가 필요 없다.
- 동의와 안내를 보여 줄 자리(방의 웹 화면이나 데이터 채널).

### Teams에 필요한 것

- Azure Bot 등록, 통화용 Graph 권한과 관리자 동의, 공개 HTTPS 콜백.
- 참가자별 소리(unmixed audio)를 받는 실시간 미디어 봇. 이 미디어 라이브러리는 Windows Server와 .NET 환경을 요구하므로 AgentOS 밖의 별도 프로세스가 되고, 그 프로세스와의 프로토콜이 이 인터페이스를 구현한다.
- 참가자의 AAD object ID를 AgentOS 사용자와 잇는 허용 목록. 익명·외부 참가자는 모르는 참가자로 다룬다.
- 녹음 상태 표시 같은 Teams 정책 확인.

### Zoom에 필요한 것

- Meeting SDK 앱(회의에 봇으로 참가) 또는 RTMS(실시간 미디어 스트림) 사용 승인. RTMS는 받기 전용일 수 있어 말하기는 SDK 쪽이 필요하다.
- 참가자별 raw audio 권한. 회의 호스트의 녹음 허용이 있어야 할 수 있다.
- 회의 안의 임시 ID가 아니라 로그인한 Zoom 사용자 ID. 로그인하지 않은 참가자는 모르는 참가자로 다룬다.

Teams와 Zoom 항목은 붙이기 전에 그때의 공식 문서로 다시 확인해야 한다.

## 엔진

통화마다 하나를 쓴다. 기본값은 설정에서, 한 통화만 바꿀 때는 `/voice join`의 `engine`에서 고른다. 고른 엔진을 쓸 수 없으면 통화를 시작하지 않는다. 다른 엔진이나 다른 연결로 **자동 전환하지 않는다.**

**기본(pipeline).** 말이 끝나면 바로 받아쓰기를 시작하고, 글을 AgentOS 대화로 보내고, 답을 음성으로 만든다. 12초 안에 끝난 답은 바로 읽는다. 더 걸리면 "확인하고 있습니다"라고 한 번만 말하고 통화를 이어 간다. 받아쓰기와 목소리는 설정 › 음성을 따른다. 음성 답변(`voice.tts`)이 꺼져 있으면 글로만 답한다.

**OpenAI Realtime.** 유료 API다. 다음이 모두 맞아야 시작한다.

1. 소유자가 `OpenAI Realtime 허용`을 켰다.
2. 소유자가 과금할 API 키 연결을 골랐다. 구독 로그인은 목록에 나오지 않는다.
3. 모델의 단가를 안다. 모르면 비용 한도를 지킬 수 없어 시작하지 않는다.

동작:

- `wss://api.openai.com/v1/realtime?model=…`에 서버가 접속하고, 양방향 모두 24kHz 모노 PCM16이다.
- 턴 감지를 끈다(`turn_detection: null`). 발화는 AgentOS가 화자별로 자르고, 화자 이름과 소리를 담은 항목 하나로 보낸다(`conversation.item.create`의 `input_audio`). 동시에 말해도 한 스트림에 섞이지 않는다. 대신 말이 끝난 뒤에 소리를 보내므로 스트리밍 입력보다 늦다.
- 끼어들면 재생을 먼저 멈추고 `response.cancel`(아직 만드는 중일 때)과 `conversation.item.truncate`를 보낸다. `audio_end_ms`는 실제로 통화에 보낸 밀리초다.
- 도구는 `start_work` 하나다. 일을 AgentOS에 맡기고 곧바로 "시작함"을 돌려준다. 일이 도는 동안 모델을 부르지 않는다.
- 소켓이 끊기면 최대 5번까지 새 세션을 연다. 제공자가 대화를 보관하지 않으므로 모델이 했던 말의 글만 새 세션에 넘긴다. 소리가 하나도 나오지 않은 턴은 같은 키로 한 번 더 보낸다. 일부라도 들린 답은 반복하지 않는다.
- 입력 받아쓰기는 별도 과금이라 요청하지 않는다. 그래서 텍스트 채널에는 답만 남고 화자의 말은 남지 않는다.

이벤트 이름은 2026-12-23에 공식 문서로 확인했다: [WebSockets](https://developers.openai.com/api/docs/guides/voice-websockets?api=realtime), [Realtime conversations](https://developers.openai.com/api/docs/guides/realtime-conversations), [Realtime costs](https://developers.openai.com/api/docs/guides/realtime-costs).

**Discord의 소리 변환.** Discord는 Opus, Realtime은 PCM이다. `ffmpeg`가 있으면 파이프로 바꿔 디스크를 쓰지 않고, 만들어지는 대로 보낸다. 없으면 macOS `afconvert`를 쓴다. 이때는 임시 파일을 잠깐 만들었다가 지우고, 답이 다 만들어진 뒤에야 말하기 시작한다.

## 신원과 동의

- 참가자 ID는 플랫폼의 허용 목록으로 AgentOS 사용자와 잇는다. Discord는 허용된 사용자 목록을 프레임마다 다시 확인한다. 목록에 없는 사람은 동의할 수 없고, 그 소리는 받아쓰지 않는다.
- 동의는 본인이 직접 한다. 안내 메시지의 버튼이나 `/voice consent`다. **그 통화에만** 유효하고 `/voice withdraw`나 버튼으로 거둔다. 관리자도, `/voice join`을 친 사람도 자동으로 동의한 것이 되지 않는다.
- 동의를 거두면 모으던 소리, 기다리던 발화, 진행 중인 받아쓰기와 답이 바로 멈춘다. Realtime 대화에서는 그 사람의 발화 항목을 지우도록 요청한다. 이미 맡긴 작업은 계속된다.
- 안내 메시지는 어느 외부 업체가 소리를 받는지 밝힌다. 받아쓰기가 `auto`이면 넘어갈 수 있는 업체를 모두 적는다.
- **목소리는 권한의 증거가 아니다.** 통화에서 온 말은 확인 카드, 승인, 에이전트의 질문, 체크포인트에 답하지 않고 `/` 명령으로도 읽지 않는다(`submitExternal`의 `spoken`). 화면에서 눌러야 한다.
- 일은 말한 사람의 권한으로 한다. Realtime은 모델이 요청문을 쓴다. 다른 참가자의 말도 들은 통화라면 그 요청을 외부 내용을 읽은 실행으로 다뤄, 위험한 단계는 확인 카드를 띄운다.
- 녹음하지 않는다. 소리는 메모리에만 있고 처리한 뒤 버린다. 음성 답변 파일도 재생하고 지운다. 텍스트 채널에 글로 남기는 것은 설정에서 끌 수 있다. AgentOS 대화에는 맡긴 요청이 평소처럼 남는다.

## 작업 결과

실행마다 결과를 한 번만 전달한다. 통화 중이면 짧게 말하고, 통화가 끝났으면 텍스트 채널에 쓴다. 텍스트 기록이 켜져 있으면 전체 글을 채널에 한 번 올린다. 완료 알림이 두 번 와도, 중간에 재연결해도 반복하지 않는다. 누군가 말하는 동안에는 결과를 말하지 않고 기다린다. 결과를 말하는 도중 끊으면 들은 것으로 본다.

이 기록은 메모리에 있다. **AgentOS가 재시작되면 진행 중이던 통화와 그 결과 전달은 사라진다.** 실행 자체와 답은 AgentOS 대화에 남는다.

## 한도와 지표

- 시간 한도는 1–55분(기본 15분)이고 두 엔진 모두에 적용된다. 끝나기 1분 전에 알린다.
- 비용 한도는 Realtime 통화에만 있다(기본 1달러). 응답이 끝날 때마다 보고된 토큰에 공개 단가를 곱해 더한다. 만드는 중이던 응답 하나만큼 한도를 넘을 수 있다. 실제 청구액이 아니라 **추정치**다. 맡긴 작업이 쓰는 모델 비용은 들어 있지 않다.
- 사용량이 오지 않은 응답이 있거나(답하는 중에 연결이 끊기거나 통화를 끝낸 경우 포함), 기본 엔진이 외부 음성 API를 쓰면 `알 수 없음`으로 표시한다. 아는 금액이 있으면 최소값으로 함께 보인다. 비용 한도는 아는 금액만 세므로, 모르는 비용은 시간 한도로만 막힌다.
- 통화별로 남기는 것: 말이 끝난 뒤 첫 소리까지 걸린 시간 p50·p95, 발화 수, 끼어들기, 재연결, 시간, 비용, 종료 이유. 최근 50통화만 남긴다. 대화 내용과 이름은 넣지 않는다.

소유자 전용 경로는 `GET /api/voice-calls`, `PUT /api/voice-calls/settings`, `POST /api/voice-calls/:id/end`다. 에이전트는 모두 거부된다. 통화를 시작하거나 남을 대신해 동의하는 경로는 없다.

## 처음 실제 Discord 통화를 할 때

1. Discord 봇에 음성 채널의 연결(Connect)·말하기(Speak) 권한을 준다.
2. AgentOS가 도는 컴퓨터에 `ffmpeg`가 있으면 좋다. macOS는 없어도 `afconvert`로 된다.
3. 설정 › 에이전트 › 기본에서 음성 인식과 음성 답변을 정하고, **새 음성 통화 기능**을 켠다.
4. 음성 채널에 들어가 텍스트 채널에서 `/voice join`을 쓴다. 관리자만 할 수 있다.
5. 안내 메시지에서 **이 통화에서 내 말 듣기에 동의**를 누르고 말한다.
6. `/voice status`로 상태를 보고 `/voice leave`로 끝낸다.

Realtime은 이 흐름을 먼저 확인한 뒤, 낮은 시간·비용 한도로 켜는 것이 좋다.

## 확인하지 못한 것

자동 시험은 가짜 전송, 가짜 Discord, 가짜 Realtime 서버로만 한다. 실제 Discord 통화, 실제 OpenAI 요청과 청구액, 실제 네트워크의 지연과 음질은 확인하지 않았다.
