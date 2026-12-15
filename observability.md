---
title: 관측성 (/metrics·OTLP)
nav_order: 12
---

# 관측성: Prometheus `/metrics`와 OTLP 내보내기
{: .no_toc }

실행 수, 모델 요청·토큰, 도구 호출, 구독 한도 사용률, 호스트 자원 지표를 Prometheus 텍스트 형식으로 가져가거나 OTLP/HTTP로 외부 수집기에 푸시할 수 있다. 설정 화면은 제어판 → **관측성**(`/agent-settings/metrics`)이다.
{: .fs-5 }

1. TOC
{:toc}

## `GET /metrics` (Prometheus)

항상 켜져 있고 응답은 `text/plain; version=0.0.4`다. 지표는 Control이 이미 갖고 있는 값에서 만들어 15초 동안 공유(캐시)하므로 스크래핑이 잦아도 부담이 적다.

### 인증

세 가지 중 하나가 필요하다.

1. **스크래핑 토큰**: `Authorization: Bearer aos_metrics_…`. 관측성 화면에서 발급(한 번만 표시)하고 폐기할 수 있다. 원격 수집기(Prometheus 등)는 이 방식을 쓴다.
2. **소유자 로그인 세션**: 브라우저 쿠키.
3. **이 Mac의 직접 루프백 접속**: 프록시 전달 헤더가 없는 127.0.0.1 요청만 인정한다. 공개 프록시를 거친 요청은 루프백으로 인정하지 않는다.

그 밖에는 401이다. 에이전트 자격으로는 지표 설정 경로를 쓸 수 없다.

```yaml
# prometheus.yml 예시 (토큰은 가짜)
scrape_configs:
  - job_name: agentos
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials: aos_metrics_EXAMPLEEXAMPLEEXAMPLE
    static_configs:
      - targets: ["agentos.example.ts.net:443"]
    scheme: https
```

### 지표 목록

| 지표 | 종류 | 라벨 | 설명 |
|---|---|---|---|
| `agentos_build_info` | gauge | `version` | 항상 1 |
| `agentos_runs_total` | counter | `state`, `role`, `channel` | 기록된 에이전트 실행 수 |
| `agentos_runs_active` | gauge | – | 대기·실행 중인 실행 수 |
| `agentos_tool_calls_total` | counter | `tool`, `outcome`(ok/error) | 끝난 도구 호출(Control 시작 후) |
| `agentos_model_requests_total` | counter | `provider`, `model`, `outcome`(ok/error/aborted) | 모델 요청 수 |
| `agentos_model_tokens_total` | counter | `provider`, `model`, `kind`(input/output/cache_read/cache_write) | 토큰 수 |
| `agentos_model_request_duration_seconds` | histogram | `provider`, `model` | 모델 요청 시간 |
| `agentos_quota_used_ratio` | gauge | `provider`, `account_label`, `window` | 구독 한도 창의 사용 비율(0~1). `account_label`은 연결 id의 해시 |
| `agentos_cpu_usage_ratio` | gauge | – | 호스트 CPU 사용률(0~1) |
| `agentos_load_average` | gauge | `window`(1m/5m/15m) | 호스트 로드 평균 |
| `agentos_memory_total_bytes`, `agentos_memory_available_bytes` | gauge | – | 호스트 메모리 |
| `agentos_disk_total_bytes`, `agentos_disk_free_bytes` | gauge | – | AgentOS 홈이 있는 디스크 |
| `agentos_process_resident_memory_bytes`, `agentos_process_uptime_seconds` | gauge | – | Control 프로세스 |
| `agentos_metrics_source_up` | gauge | `source` | 데이터 원본이 응답했으면 1 |

라벨에는 상태·역할·채널·도구 이름·공급자와 모델 id·한도 창 이름처럼 개수가 정해진 비밀 아닌 단어만 들어간다. 프롬프트, 토큰, 이메일, 파일 경로는 넣지 않는다.

## OTLP 푸시

같은 지표를 60초마다 OTLP/HTTP(JSON 인코딩)로 보낸다. `POST <주소>/v1/metrics`이며 주소에 경로가 없으면 `/v1/metrics`가 붙는다.

- **켜기**: 관측성 화면의 "수신 주소"에 `http://127.0.0.1:4318` 같은 주소를 넣는다. 설정 키는 `metrics.otlp.endpoint`(소유자만 변경 가능, `null`이면 끔, 기본 꺼짐). 푸시는 이 값과 무관하게 항상 켜져 있는 `/metrics`와 별개다.
- **인증 헤더**(API 키 등)는 보안상 웹 화면에서만 넣을 수 있고 저장 후에는 이름만 보인다.
- 전송 시간 제한 10초, 리다이렉트는 따르지 않는다. 마지막 푸시의 성공·실패와 HTTP 상태가 화면에 보인다.
- 보안: 외부 주소를 지정하면 실행 수, 모델·도구 이름, 토큰 수, 쿼터 사용률이 그곳으로 전송된다(프롬프트·비밀은 포함되지 않음). 신뢰하는 수집기만 지정한다.
