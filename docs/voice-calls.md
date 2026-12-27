# 음성 통화

## 웹: 메인에 전화하기

화면 위 통화 버튼이나 채팅의 통화 버튼을 누르면 소유자별로 한 번 만든 **메인** 대화가 열린다. 메인은 채팅 목록 위에 고정된다. 말하는 동안에도 입력창에서 글을 보낼 수 있다. 통화를 끝내거나 마이크를 끄는 것은 작업 중지와 별개다.

- 실시간 엔진의 시작 설정에 메인 대화의 최근 발화·응답과 이전 주제, 진행 중인 대화·작업, 미응답 질문의 짧은 목록을 넣는다. 상태가 달라졌을 수 있으므로 모르는 결과를 약속하거나 지어내지 않는다.
- 완료된 받아쓰기는 발화 원문을 `🎙️`로 표시해 메인에 보낸다. 모델의 도구 요청문으로 대체하지 않는다. 실시간 엔진에서 인사와 간단한 상태 질문은 통화 목소리가 답하고 그 문답이 채팅에 남는다. 감탄사와 짧은 맞장구는 새 에이전트 실행을 만들지 않는다.
- 작업 요청은 메인 에이전트가 맞는 곳에 넘긴다. **설정을 바꾸지 않아도 된다.** 기본 도구 프로필은 `sessions_list`·`sessions_history`·`sessions_send`를 숨기지만, 소유자의 메인 대화에서 소유자가 시작한 실행에만 켜 둔다. 다른 대화, 채널, 손님, 관리자, 자동화, 하위 에이전트에는 여전히 없다. 소유자가 `agent.toolsDeny`나 도구·스킬 앱에서 끄거나 `minimal` 프로필을 고르면 메인에서도 꺼진다.
  - 받을 대화가 하나면 `sessions_send`로 넘기고, 둘 이상이면 먼저 물으며, 없으면 하위 에이전트를 시작한다. 프로젝트 일은 `project`의 `assign`으로 넘긴다. 무엇을 고를지는 모델이 안내문을 보고 정한다.
  - 다른 대화로 보내기 전에는 기본으로 **확인 카드**가 뜨고 화면에서 **보내기**를 눌러야 한다(`agent.messageConfirm`, 소유자가 끌 수 있다). `project assign`과 하위 에이전트 시작에는 이 카드가 없다. 권한 모드·훅·감사는 그대로다.
  - 메인은 넘긴 일이 끝날 때까지 기다리지 않는다(기다려도 20초까지). 그래서 그동안 계속 이야기할 수 있다. 일이 끝나면 결과가 메인에 **한 번** 새 실행으로 돌아온다. 통화를 끊거나 Control이 다시 시작해도 같다(`voice-main-handoffs.json`에 대화·실행 ID만 둔다). 돌아온 글은 외부 내용으로 표시돼, 그 실행은 다른 대화로 다시 넘기지 못한다.
- 앱은 메인에 남은 답을 중복 없이 다음 쉬는 틈에 읽도록 보낸다. 글 입력은 실시간 모델에 맥락으로만 전달하고 실시간 모델이 별도로 답하지 않도록 한다. Gemini 기존 WebSocket에서는 `clientContent`의 `turnComplete:false`, GPT-Live에서는 `session.thinking.append`를 사용한다.
- 기존 권한, 도구 확인 카드, 감사는 그대로다. “승인해”라고 말해도 카드의 버튼을 누른 것으로 처리하지 않는다. 에이전트에는 통화 시작·오디오 읽기 API를 열지 않는다. 제공자 API 키는 서버에만 있다. 통화 오디오는 보관하지 않고, 채팅에는 받아쓴 글이 남는다.
- **API 키가 없을 때:** 일반 엔진이 이 컴퓨터의 Whisper로 받아쓰고 시스템 음성(macOS `say`, Linux `espeak-ng`·`piper`)으로 읽는다. 한동안 임시 파일 때문에 웹 통화에서 빼 두었지만 다시 쓴다. 빼면 키 없는 소유자의 통화가 말소리를 Google 서버로 보내는 브라우저 기능에만 기대게 되고, 파일은 안전하게 다룰 수 있기 때문이다.
  - 이 프로그램들은 파일만 읽고 쓸 수 있어서, 문장마다 새로 만든 폴더(0700) 안에 0600 파일을 둔다. 성공·실패·시간 초과·중단 모두 프로그램을 자식까지 끝낸 다음 폴더를 지운다(`withVoiceFolder`, `runTool`). Control이 강제로 죽어 남은 폴더는 다음 시작 때 지운다.
  - whisper.cpp는 `ffmpeg`와 모델 파일이 있을 때만 쓸 수 있는 것으로 센다. 웹 통화의 받아쓰기는 120초를 넘으면 멈추고 알린다.
  - Whisper도 없으면 브라우저 음성 인식으로 통화하고, 통화 화면에 무엇이 없는지와 Chrome이 말소리를 Google 서버로 보낸다는 것을 적는다. 브라우저에도 없으면(예: Firefox) 마이크를 켜지 않고, 없는 것·갖추는 방법·메인에 글로 보낼 수 있다는 것을 알린다.
  - 실시간 엔진(Gemini Live, GPT-Live, OpenAI Realtime)은 API 키가 있어야 한다. 구독 로그인으로는 되지 않는다.
- Gemini는 WebSocket의 `sessionResumption`과 `contextWindowCompression.slidingWindow`를 요청한다. `GoAway`나 연결 종료 시 받은 `newHandle`로 재개하고, 재개가 거절되면 같은 모델·목소리와 메인 대화 스냅숏으로 다시 연다. 모델을 처음에 대체해야 하면 화면에 표시한다. 일반 엔진은 통화 중 선택한 TTS 제공자·목소리를 고정한다. 합성이 실패하면 텍스트 답변은 남기고 화면에 표시한다.
- **통화 상세**에는 차례마다 엔진, 요청한 모델·목소리, 출력 오디오와 마이크의 샘플 속도, 누적 재연결 횟수, 첫 소리·메인 전달 시간을 표시한다. 앞 차례와 달라진 설정도 표시한다. 첫 소리는 엔진이 말이 끝났다고 판단한 때부터 브라우저의 재생 요청·예약 또는 제공자의 출력 신호까지의 추정값이다. 기기에서 실제로 들린 시간은 아니다. 메인 전달은 요청 접수까지이며 작업 완료 시간은 아니다. 모르는 값은 추정해서 채우지 않는다. 정상 종료 때 최근 20통화의 마지막 100차례까지 소유자별로 저장하고, 통화 설정의 **지난 통화 상세**에서 최근 5통화를 볼 수 있다. 진단 기록에 녹음·전사·답변은 넣지 않는다.

### 제공자 문서와 선택 (2026-12-27 확인)

- Google [Live API 기능](https://aistudio.google.com/docs/live-api/capabilities)과 [WebSocket API](https://aistudio.google.com/api-reference/live): PCM 입력은 16 kHz, 출력은 보통 24 kHz다. 기존 네이티브 오디오 모델은 언어를 자동 감지하므로 앱의 한국어 안내를 사용한다. 입력 받아쓰기와 다른 메시지의 순서는 보장되지 않는다. 받아쓰기가 끝났다는 `finished`는 SDK 형식에는 있지만 API 참조에는 없고, 우리와 같은 연결 방식에서 오지 않는다는 [신고](https://github.com/googleapis/js-genai/issues/1429)가 열려 있다. 그래서 앱은 `finished`가 오면 바로, 오지 않으면 말이 멎고 새 글자가 0.5초(모델이 아직 답하지 않았으면 1.5초) 동안 없을 때 요청을 확정한다. 더 늦게 온 글자는 버리지 않고 다음 말로 보낸다. 출력은 MIME 샘플 속도로 재생한다.
- Google [Live Interactions](https://aistudio.google.com/docs/live-api/live-interactions): `gemini-live-1`과 `gemini-live-duplex-1`의 WebRTC·WebSocket 경로. 이 앱은 아직 기존 `BidiGenerateContentConstrained` WebSocket을 쓴다. 옮길 때 필요한 것은 아래 [동시 양방향으로 옮기려면](#동시-양방향으로-옮기려면-gemini-live-duplex-1)에 정리했다.
- Google [세션 관리](https://aistudio.google.com/docs/live-api/session-management): 연결의 수명과 대화의 수명은 다르다. 재연결, 재개 토큰 및 슬라이딩 창 압축을 분리한다. [Thinking](https://aistudio.google.com/docs/live-api/thinking)과 [도구](https://aistudio.google.com/docs/live-api/tools): 모델·전송별 지원이 다르므로 확인되지 않은 thinking 설정이나 비동기 도구 필드에 의존하지 않는다. 메인 작업은 앱에서 비동기로 접수한다.
- OpenAI [라이브 프롬프팅](https://developers.openai.com/api/docs/guides/live-prompting): 짧은 음성 안내와 실제 도구 작업을 분리하고, 끼어들기는 진행 중인 작업을 취소하지 않는다. [ChatGPT dots](https://learn.chatgpt.com/docs/dots): 같은 에이전트에게 글과 전화로 연락하고, 진행 중인 곳에서 일을 잇거나 배경 에이전트에 맡긴다. 통화가 끝나도 일이 계속된다.

### 동시 양방향으로 옮기려면 (`gemini-live-duplex-1`)

지금 Gemini 통화는 번갈아 말하는 방식이고, 답하는 중에 끼어들 수 있다. `gemini-live-duplex-1`은 듣기와 말하기를 동시에 한다. **아직 구현하지 않았고 실제로 연결해 보지도 않았다.** 아래는 2026-12-27에 Google 문서를 읽은 내용이다: [Live Interactions](https://aistudio.google.com/docs/live-api/live-interactions), [Duplex 1 안내](https://aistudio.google.com/docs/live-api/duplex), [Duplex 1 모델](https://aistudio.google.com/docs/models/gemini-live-duplex-1), [Gemini Live 1 모델](https://aistudio.google.com/docs/models/gemini-live-1), [기존 임시 토큰](https://aistudio.google.com/docs/live-api/ephemeral-tokens), [지원 종료 일정](https://aistudio.google.com/docs/deprecations).

| 항목 | 문서에 적힌 것 | 지금 코드와 다른 점 |
|---|---|---|
| 프로토콜 | Live Interactions(`v1beta`)만. `BidiGenerateContent`는 지원하지 않는다. 서버가 `POST /v1beta/interactions`(`store:false`)로 만들고, 브라우저는 `POST /v1beta/interactions/{id}:webrtc`로 SDP를 교환한다. 사건은 `events` 데이터 채널로 온다. | 연결, 사건 해석, 재연결을 새로 써야 한다. 모델 이름만 바꿔서는 안 된다. |
| 전송 | 브라우저에는 WebRTC를 권한다. WebSocket(`/v1beta/interactions/live`)도 되지만 쉬는 동안에도 무음을 100–500 ms마다 보내야 한다. | 지금은 WebSocket. WebRTC 부분은 GPT-Live 엔진과 비슷하다. |
| 소리 | WebRTC는 Opus. WebSocket은 입력 16 kHz·출력 24 kHz, 16비트 모노 PCM. | WebSocket 형식은 같다. |
| 토큰 | `POST /v1beta/interactions/{id}/auth_tokens` → `auth_tokens/<16진수 64자>`. 그 통화에만 쓴다. 기본 30분, 최대 20시간. 만료 전에는 **여러 번** 쓸 수 있고 `DELETE`로 없앤다. | 지금은 `/v1alpha/auth_tokens`의 1회용 토큰이고 1분 안에 시작해야 한다. |
| 인증 | API 키 또는 위 토큰. 구독 로그인으로 된다는 말은 문서에 없다. | 같다(API 키 필요). |
| 모델 이름 | `gemini-live-duplex-1`, 번갈아 말하는 `gemini-live-1`. | 기본값은 `gemini-2.5-flash-native-audio-latest`. |
| 제공 상태 | 2026-12-16 공개, `v1beta`라 바뀔 수 있다. 무료 등급은 동시 1통화·하루 5요청, 유료 등급은 동시 10·25·50통화. | [공식 예제](https://github.com/google-gemini/gemini-live-api-examples/tree/main/gemini-live-ephemeral-tokens-webrtc)는 유료 키가 필요하다고 적어 문서와 다르다. 어느 쪽이 맞는지 확인하지 못했다. |
| 요금 | 유료 등급은 연결된 동안 분당 $0.09(조용한 시간 포함)에 생각 토큰이 더해진다. | 사용 시간을 재는 기능은 그대로 쓸 수 있다. |
| 언어 | 영어에 맞춰져 있고 다른 언어는 성능·일관성·음질이 다를 수 있다. 여러 언어에는 `gemini-live-1`을 권한다. | 한국어 통화 품질은 확인하지 못했다. |

**토큰 설계에 맞는가:** 맞는다. API 키는 서버에 두고, 모델·목소리·안내문은 서버가 통화를 만들 때 정한다. 토큰으로 연결한 브라우저는 이를 바꿀 수 없다(`interaction.update` 거부). 다만 토큰을 여러 번 쓸 수 있으므로 만료를 짧게 잡고, 통화가 끝나면 지우고, 통화 ID를 소유자에게 묶어야 한다. 문서상 `:webrtc`는 API 키도 받으므로, GPT-Live처럼 서버가 SDP를 대신 교환해 토큰을 브라우저에 주지 않는 방법도 가능해 보인다(시험하지 않음).

**가장 큰 걸림돌:** 통화 중에 글을 넣을 수 없다. 지금은 메인의 결과와 입력창에 쓴 글을 글로 넣어 같은 목소리가 읽게 한다. Duplex 1에서는 도구 결과(`function_result`)로만 돌려줄 수 있는데, 문서는 도구가 15–20초 안에 답해야 한다고 한다. 더 걸리면 같은 말을 되풀이하거나 결과를 지어낼 수 있다. 메인이 맡긴 일은 보통 더 오래 걸린다. 말소리 감지 민감도와 누르고 말하기에 쓰는 수동 감지도 지원하지 않는다.

**먼저 해 볼 만한 것:** `gemini-live-1`은 지금의 WebSocket에서도 동작하고, 70개 이상의 언어와 통화 중 글 넣기를 지원한다고 적혀 있다. 동시 양방향은 아니다. 우리 토큰 경로(`/v1alpha`)와 설정을 그대로 받는지는 확인하지 못했다. 지금 대체 모델로 쓰는 `gemini-2.5-flash-native-audio-preview-12-2025`는 빠르면 2027-03-31에 종료된다.

### 지연·목소리 조사와 재현

기존 코드에서 확정된 것은 (1) 제시된 맥락 부재: Gemini 시작 설정에 고정 안내만 들어갔고 전사는 노트였으며 `ask_agent`를 고를 때만 메인에 요청이 갔다, (2) 불필요한 직렬 대기: 도구 호출을 보내기 전에 전사 노트 저장을 기다렸다는 점이다. 제공자 VAD 무음은 감도에 따라 500·600·800 ms, 마이크 프레임은 2,048 표본(48 kHz에서 약 43 ms), PCM 재생 시작 여유는 30 ms다. 최초 토큰 발급 전 모델 조회와 제공자의 답변 생성도 각 단계에 비용이 있지만, 신고한 통화의 실제 지연 비율은 알 수 없다. 모델 조회에는 짧은 전체 시간 상한을 두었으며 재연결에서는 다시 조회하지 않는다.

Gemini Live 본 연결은 `clip()`의 OpenAI/Gemini/macOS TTS 선택을 사용하지 않는다. `clip()`의 매 문장 설정 조회와 OpenAI TTS 모델 대체는 일반 엔진의 목소리를 바꿀 수 있는 경로다. 이전 웹 화면에는 채팅의 음성 답변과 설정의 별도 플레이어도 있었지만 신고 시 두 플레이어가 실제로 겹쳤다는 증거는 없다. 기존 Gemini 코드는 끊기면 오류 표시만 했으므로 자동 재접속에서 목소리가 바뀐 사례를 입증하지 못했다. 새 통화의 모델 대체, 언어 자동 감지, 샘플 속도·기기 처리, 제공자의 발음·억양 변화 또한 실측하지 않았다.

**실제 마이크 확인:** Gemini Live로 메인 채팅에 이름 후보 두 개를 적고 다른 화면에서 전화한 뒤 “이름을 어떻게 바꾸는 게 좋을까?”라고 묻는다. 답이 문맥을 쓰고 채팅에 발화·응답이 한 번씩 남는지 확인한다. 말하는 도중 “잠깐, 다른 후보로” 끼어들고, 그동안 글로 조건을 보낸다. 진행 중인 작업의 결과가 쉼에 한 번만 나오는지, 동명이인 세션이면 되묻는지, 확인 카드에서 음성 “승인”만으로 실행되지 않는지 본다. 잠깐 네트워크를 끊었다 연결해 모델과 목소리, 최근 맥락이 이어지는지 보고 통화 상세에서 재연결 전후 차례의 모델·목소리·샘플 속도와 첫 소리 시간을 비교한다. 이 값만으로 목소리 변화나 지연의 원인을 확정할 수 없다. 마지막으로 일을 맡기고 끊은 뒤 메인 채팅에 결과가 오는지 본다. 실제 제공자는 자동 시험에서 호출하지 않는다.

## Discord 음성 채널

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
