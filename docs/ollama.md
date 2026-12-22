# Ollama 연결 (Cloud · 로컬 서버)

AgentOS는 Ollama를 두 방식으로 연결한다. 둘 다 Ollama 고유 API(`/api/version`, `/api/tags`, `/api/show`, `/api/ps`, `/api/chat`)를 쓰며, 스트리밍은 기존 프로바이더 작업자(`packages/providers`, OpenClaw `ollama` 플러그인)가 맡는다.

| 방식 | 프로바이더 id | 주소 | 인증 |
|---|---|---|---|
| Ollama Cloud | `ollama-cloud` | `https://ollama.com` 고정 | API 키(Bearer) |
| 로컬/서버 | `ollama` | 기본 `http://127.0.0.1:11434`, LAN·원격 주소 가능 | 없음 (앞단 프록시가 있으면 Bearer 토큰, 선택) |

## 연결하기
**웹**: 설정 › AI 프로바이더 › *Ollama* › “Ollama 연결 추가”. 종류를 고르고(로컬은 주소, Cloud는 API 키) **연결 확인**으로 먼저 시험한다(저장 없음: 닿는지, 버전, 모델 수, 안 되면 이유와 고치는 방법). 되면 **연결**. 키·토큰은 한 번 보내고 다시 표시하지 않는다. 연결 카드에서 모델 목록(컨텍스트·도구 호출·비전·사고 지원, 비용 구분), 서버에서 사라진 모델, **새로고침**, 모델별 짧은 시험을 볼 수 있다.

**CLI** (Control 실행 중, 키는 0600 파일로만 받는다 — 인자·화면·로그에 나오지 않음):
```
agentos model ollama connect --cloud --key-file /abs/path/key
agentos model ollama connect --local --url 192.168.0.20        # 포트 생략 시 11434
agentos model ollama probe --local                              # 저장하지 않고 시험
agentos model ollama list [--refresh] [--json]
agentos model ollama refresh <연결 id>
```

## 주소 규칙
이 연결에 한해 루프백·사설(LAN, 100.64/10 포함)·공인 주소를 허용한다(다른 모든 외부 요청은 계속 막는다). 링크 로컬, 클라우드 메타데이터(169.254.169.254, `metadata.google.internal` 등), 미지정·멀티캐스트·예약 주소와 리다이렉트는 거부한다. 주소에 `user:pw@`, `?`, `#`는 못 넣는다. 호스트는 한 번 해석해 검사한 주소로 연결을 고정한다. 같은 주소의 로컬 연결은 하나만 둔다.

## 모델과 자동 선택
- Ollama 모델은 **자동 선택·대체 후보가 되지 않는다.** 소유자가 등급(light~frontier) 후보에 직접 넣거나(`agent.subagentModels`), 기본 모델로 지정할 때만 쓴다.
- 로컬 모델은 0원(이 서버의 자원), 클라우드 모델은 구독형이며 사용량을 AgentOS가 읽을 수 없어 “알 수 없음”으로 표시한다.
- 도구 호출을 지원하지 않는 모델은 경고가 붙는다(에이전트로 쓰면 대화만 가능). 로컬 모델의 컨텍스트는 최대 32,768로 제한한다.
- 연결당 스트림은 한 번에 하나(직렬). 처음 호출은 모델을 메모리에 올리느라 최대 5분 기다린다.
- 백그라운드 소형 작업에 로컬 Ollama 모델을 먼저 쓰는 선택은 기본 꺼짐(연결 카드에서 켠다). 실패하면 평소 소형 모델이 이어받는다.
- 목록은 5분 캐시, “새로고침”은 즉시 다시 읽는다.

## 보안
- API 쓰기 경로(`/api/model-connections/ollama*`, `/api/cli/ollama*`)는 소유자 전용이며 에이전트 경로 정책에서 `deny`다.
- 키·토큰은 연결의 개인 폴더(0600)에만 저장되고, 응답·오류·로그·CLI 출력에는 나오지 않는다(오류 문구는 고정 단어).

## 확인한 것 / 못 한 것
- 가짜 Ollama 서버(127.0.0.1)로 시험 → 연결 → 실제 프로바이더 작업자로 모델 목록 읽기 → 상태 조회까지 자동 테스트(`tests/integration/ollama-connections.test.ts`, `ollama-service.test.ts`).
- **실제 Ollama Cloud 키로는 호출해 보지 않았다.** 주소·경로는 번들 플러그인의 것을 따랐다. 실제 로컬 Ollama 서버 시험도 하지 않았다(가짜 서버 기준). 첫 사용 시 “연결 확인”으로 확인하길 권한다.
