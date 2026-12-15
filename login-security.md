---
title: 로그인 보안 (2차 인증·패스키·토큰)
nav_order: 34
---

# 로그인 보안
{: .no_toc }

제어판 → **로그인 보안**(`/agent-settings/login-security`)에서 로그인 방식(`auth.mode`)을 고른다.
{: .fs-5 }

| 모드 | 로그인 방법 |
|---|---|
| `password` (기본) | 비밀번호 |
| `password+2fa` | 비밀번호 + OTP 앱·패스키·백업 코드 중 하나 |
| `passkey-only` | 패스키만 (사용자 확인까지 거친 패스키가 1개 이상 있어야 켤 수 있음) |
| `token` | `aos_login_…` 긴 랜덤 토큰 하나 (OpenClaw 방식) |
| `token+2fa` | 토큰 + 2차 인증 |

- 2차 인증 전에는 5분짜리 임시 상태라 API를 쓸 수 없다. "이 기기 30일 신뢰"는 2차 인증만 건너뛴다.
- 로그인 토큰은 해시만 저장하고 발급할 때 한 번만 보여 준다. 링크로 넘길 때는 `/sign-in#token=…`(주소 조각)만 쓴다. `?token=`은 로그에 남아 읽지 않는다.
- 모드나 수단을 바꿀 때는 현재 수단으로 다시 확인한다. 마지막 2차 인증 수단은 지울 수 없다.
- 실패가 많으면 IP별·계정별로 15분 잠긴다. 모든 로그인 성공·실패·변경이 기록된다.
- **복구**: 이 Mac에서 `agentos auth status`, `agentos auth reset [--all]`, `agentos auth token`. Control이 실행 중이어야 하고 원격에서는 쓸 수 없다.

{: .warning }
> 패스키는 `127.0.0.1` 주소에서 등록할 수 없다(브라우저 제한). `localhost`나 https 주소에서 등록한다.
