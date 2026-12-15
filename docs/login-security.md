# 로그인 보안 (`auth.mode`)

웹 콘솔 소유자 로그인 방식. 코드: `apps/control/src/login-security.ts`(흐름·저장), `login-totp.ts`(TOTP·백업 코드),
`webauthn.ts`(패스키 검증), `auth.ts`(라우팅·세션 게이트), `apps/web/src/sign-in.tsx`(로그인 화면), `login-security.tsx`(설정),
`scripts/agentos-cli/auth-recovery.ts`(로컬 복구). DB: `packages/db/migrations/0037_login_security.sql`.

## 모드

| 모드 | 로그인 | 켜는 조건 |
|---|---|---|
| `password` (기본) | 아이디·비밀번호 (Better Auth `/api/auth/sign-in/*` 그대로) | 항상. 업그레이드 후에도 이 모드, 기존 세션 유지 |
| `password+2fa` | 비밀번호 → OTP / 패스키 / 백업 코드 | 확인된 OTP 앱 또는 확인된 패스키 1개 이상 |
| `passkey-only` | 패스키만 (사용자 확인 UV 필수) | UV로 확인된 패스키 1개 이상, https 도메인 또는 localhost |
| `token` | `aos_login_` + 256비트 base64url 토큰 하나 (OpenClaw gateway token 방식) | 항상 (전환 시 토큰을 한 번 보여 줌) |
| `token+2fa` | 토큰 → 2차 인증 | `password+2fa`와 같음 |

모드·수단 변경은 **다시 확인**(현재 모드의 수단 전부: 비밀번호/토큰 + 2차 인증, 또는 패스키) 후 5분 안에만 가능합니다.
모드를 바꾸면 신뢰 기기가 모두 해제되고, 기본으로 다른 기기 세션이 모두 끝납니다. 마지막 2차 인증 수단(또는 passkey-only의 마지막
UV 패스키)은 지울 수 없습니다. OTP는 등록 때 실제 코드로, 패스키는 등록 직후 실제 로그인 서명으로 한 번 확인되어야 로그인 수단이 됩니다.

## 흐름

- `GET /api/auth/login/options` → `{mode, firstStep, passkeySupported}` (세션 불필요).
- 1단계: `POST /api/auth/login/password` 또는 `/api/auth/login/token`. 2차 인증이 필요하면 세션 대신 **pending 쿠키**
  (`agentos_login_pending`, HttpOnly, SameSite=Strict, Path=/api/auth/login, 5분)만 받습니다. 이 쿠키는 어떤 API에서도 세션이 아닙니다.
- 2단계: `POST /api/auth/login/second-factor` `{totp|backupCode|passkey, trustDevice?}` (패스키는 먼저 `/api/auth/login/passkey/options`).
  5번 틀리면 pending이 지워져 처음부터 다시 합니다.
- `passkey-only`: `/api/auth/login/passkey/options` → `/api/auth/login/passkey`.
- 성공하면 그때 Better Auth 세션 쿠키가 발급됩니다. MCP OAuth 로그인이었다면 응답의 `redirect`(`/api/auth/oauth2/authorize?…`)로 이어집니다.
- "이 기기 30일 신뢰": `agentos_trusted_device` 쿠키(서버에는 SHA-256만)로 2차 인증만 건너뜁니다. 비밀번호·토큰은 계속 필요합니다.
- 엄격한 모드에서는 Better Auth의 `/api/auth/sign-in/*`가 403이고, `databaseHooks.session.create`가 이 흐름 밖에서 만들어지는 세션을
  모두 거부합니다(이미 로그인한 소유자의 비밀번호 변경은 허용).

## 로그인 토큰 URL 전달

서버는 URL 쿼리의 토큰을 **절대 읽지 않습니다**(프록시·접근 로그·Referer에 남음). 로그인 화면은 `/sign-in#token=aos_login_…`만
받아 즉시 주소창에서 지우고 POST로 보냅니다(fragment는 서버로 전송되지 않음). `?token=`이 있으면 쓰지 않고 지운 뒤 경고합니다.
근거: https://docs.openclaw.ai/web/urls.md ("Prefer #token= because fragments do not enter HTTP request logs"),
https://docs.openclaw.ai/web/control-ui.md (`gateway.auth.mode` token/password).

## 저장과 비밀값

DB(인증 자료의 기존 관례: `auth_account.password`, `auth_session`, `agent_principals.token_hash`와 같은 곳, 사용자 삭제 시 CASCADE,
세션 삭제와 같은 트랜잭션)에 저장하고, 비밀값은 평문으로 두지 않습니다.

- TOTP 비밀키: AES-256-GCM(사용자 id를 AAD) 암호문. 키는 `<home>/private/login-secrets-key`(0600, DB 밖)에서 HKDF로 파생.
  DB 사본만으로는 OTP 비밀키를 알 수 없습니다.
- 백업 코드 10개: 같은 키에서 파생한 HMAC-SHA256 해시, 1회용(`used_at`).
- 로그인 토큰: salt + SHA-256 해시, 비교는 고정 길이 다이제스트의 `timingSafeEqual`(토큰이 없거나 형식이 틀려도 같은 경로).
  재발급하면 행이 바뀌어 이전 토큰은 즉시 무효.
- 패스키: 공개키(SPKI DER)와 서명 카운터만.
- 감사: 이벤트 로그 `auth.*`(성공·실패·모드 변경·복구, 비밀값 없음)와 화면용 최근 100건(`private/login-security-audit.json`).

`login-secrets-key`를 잃으면 OTP·백업 코드는 쓸 수 없게 됩니다 → 패스키 또는 아래 로컬 복구.

## 시도 제한

실패(비밀번호·토큰·OTP·백업 코드·패스키·다시 확인)는 IP별 15분에 10번, 계정 전체 15분에 30번이면 15분 잠금(429 + Retry-After).
계정 잠금은 이 Mac의 직접 연결(loopback, 프록시 헤더 없음)에는 적용하지 않아, 프록시가 `X-Forwarded-For`를 붙이는 한(공개 HAProxy·Tailscale Serve)
원격 공격자가 Mac 사용자를 잠글 수 없습니다. 전달 헤더 없이 loopback으로 들어오는 터널이 있다면 그 요청은 이 Mac과 같은 IP 칸을 쓰므로
최악의 경우 15분 잠금이 생길 수 있고, 그때도 아래 로컬 복구(`agentos auth …`)는 제한 없이 동작하고 모든 잠금을 풉니다.
카운터는 메모리(재시작 시 초기화)이며, 일반 요청 한도(`request-limits.ts`, 쓰기 120/분/IP)도 함께 적용됩니다.

## 원격 접속 정책

- 원격 접속이 열려 있으면(공개 주소 `publicUrl`, Tailscale/Cloudflare 신원 자동 로그인) `password` 모드는 설정 화면에서 경고합니다.
  강한 모드에서 `password`로 되돌릴 때는 위험 확인(`acknowledgeRemoteRisk`)이 필요합니다. 기존 설치를 깨지 않도록 거부하지는 않습니다.
- Tailscale/Cloudflare Access 신원 자동 로그인(`remote-access.ts`)은 `password` 모드에서만 동작합니다. 그 밖의 모드에서는 신원이 맞아도
  세션을 만들지 않고 로그인 화면(2차 인증 포함)을 거치게 합니다(감사 `remote_access.ignored`).

## 잠겼을 때 (이 Mac에서만)

```
agentos auth status [--json]   # 현재 모드와 수단 (복구 증명은 소모하지 않음)
agentos auth reset [--all]     # 비밀번호 로그인으로 되돌림, 모든 세션 종료 (--all: OTP·패스키·백업 코드·토큰 삭제)
agentos auth token             # 새 로그인 토큰(한 번 표시), 토큰 모드가 아니면 토큰 모드로 전환, 모든 세션 종료
agent-os reset-password        # 비밀번호를 잊었을 때 (기존)
```

`private/recovery-secret`(0600)을 읽어, lsof로 확인한 실행 중 Control의 loopback 소켓으로만 `/api/owner/recover-login`에 보냅니다.
서버도 직접 loopback·로컬 Origin·프록시 헤더 없음만 받습니다. reset/token은 증명을 소모(교체)합니다. Control이 꺼져 있으면 먼저 `agentos up`.

## 에이전트

모든 경로가 `/api/auth/*`, `/api/owner/*` 아래라 에이전트 자격은 `agent-route-policy.ts`에서 이미 거부됩니다(읽기 포함).
`agentos_settings` 카탈로그에는 넣지 않았습니다(에이전트가 읽거나 바꿀 수 없음).
