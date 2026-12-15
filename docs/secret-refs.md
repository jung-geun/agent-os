# 비밀값 참조 (SecretRef)

API 키 같은 비밀값을 AgentOS에 그대로 저장하는 대신 **어디에서 읽을지(참조)** 만 저장할 수 있습니다.
값은 실제로 필요할 때(모델 요청, 웹 검색, MCP 서버 시작) AgentOS Control 프로세스가 읽고, 메모리에 **60초** 동안만 보관합니다.
읽은 값은 로그·오류 메시지·API 응답 어디에도 나오지 않습니다. 화면에는 `설정됨 · 참조: keychain` 처럼 참조 **종류** 만 보입니다.

구현: `apps/control/src/secret-ref.ts` · 입력 컴포넌트: `apps/web/src/secret-input.tsx`

## 형식

값이 아래 접두사 중 하나로 **시작할 때만** 참조로 취급합니다. 그 밖의 값은 지금까지처럼 비밀값 그 자체입니다(기존 저장값은 그대로 동작).

| 형식 | 읽는 곳 | 조건 |
| --- | --- | --- |
| `env:NAME` | Control 프로세스의 환경 변수 `NAME` | 이름은 `[A-Za-z_][A-Za-z0-9_]*`. 비어 있으면 실패 |
| `file:/abs/path` | 파일 내용 (끝 줄바꿈 제거) | 홈 폴더 안의 **정규화된 절대 경로**, 내 계정 소유, 권한 `600`(그룹·기타 권한 없음), 1MB 미만, 일반 파일. **심볼릭 링크 불가**(경로 중간 폴더 포함 — 실제 경로를 쓰세요). AgentOS 비공개 폴더(`~/Library/Application Support/AgentOS/private`) 안은 불가 |
| `keychain:service/account` | macOS 키체인 "일반 암호" | `security find-generic-password -s service -a account -w` 를 셸 없이 실행. 서비스 이름에는 `/` 를 쓸 수 있고 계정에는 쓸 수 없습니다(마지막 `/` 로 나눔). 시간 제한 20초 |
| `op://vault/item/field` | 1Password CLI | `op read --no-newline <참조>`. `op` 가 설치되어 있을 때만(PATH, `/opt/homebrew/bin`, `/usr/local/bin`). 시간 제한 15초. `op://vault/item/section/field` 도 가능 |

### 예

```sh
# 키체인에 저장 (프롬프트에서 키를 붙여넣기)
security add-generic-password -s agentos-openai -a "$USER" -w
# → 입력칸: keychain:agentos-openai/<내 계정 이름>

# 파일에 저장
mkdir -p ~/.secrets && umask 077 && pbpaste > ~/.secrets/brave-key && chmod 600 ~/.secrets/brave-key
# → 입력칸: file:/Users/<나>/.secrets/brave-key

# 1Password
# → 입력칸: op://Private/OpenAI/credential
```

`env:` 는 Control 서비스(launchd)의 환경 변수입니다. 터미널에서 `export` 한 변수는 서비스에 보이지 않습니다.

## 어디에 쓸 수 있나

- **모델 연결 API 키** (제어판 → AI 프로바이더 → API 키, 고급 설정의 환경 변수 값, `configured-credential` 의 `apiKey`).
  키는 프로바이더 작업 프로세스(worker)가 요청에 쓸 때 Control 에 해석을 요청하고, 연결 파일에는 참조만 남습니다.
  worker 는 그 연결이 가진 참조만 해석을 요청할 수 있습니다. 연결할 때 참조가 해석되지 않으면 연결이 실패하고 이유가 표시됩니다.
  1Password 참조를 모델 연결에 쓸 때는 vault/item 이름에 영문·숫자를 쓰세요(공급자 플러그인이 입력값의 비ASCII 문자를 지웁니다). ID 를 써도 됩니다.
- **웹 검색 키** (제어판 → 웹 검색: Brave, Tavily, Perplexity). 답변형 검색이 모델 연결의 키를 빌려 쓸 때도 같은 방식으로 해석합니다.
  저장할 때 참조 **형식** 만 확인하고, 해석은 검색할 때 합니다. 실패하면 "Brave API 키 참조 해석 실패: …" 처럼 이유만 나옵니다.
- **MCP 서버** 의 환경 변수 값과 HTTP 헤더 값 (서버를 시작·연결할 때 해석). 헤더 값 전체가 참조여야 합니다
  (`Authorization: Bearer …` 가 필요하면 `Bearer …` 전체를 파일·키체인에 저장하세요).

원격 접속 등 다른 비밀값은 아직 참조를 지원하지 않습니다.

## 참조 확인

입력칸의 **참조 확인** 버튼은 `POST /api/secrets/resolve-test` `{ref}` 를 호출해 참조를 한 번(캐시 없이) 읽어 보고
`{ok, kind, error?}` 만 돌려줍니다. 값은 돌려주지 않습니다. 웹 콘솔 소유자만(CSRF 토큰 필요) 쓸 수 있고, 에이전트는 쓸 수 없습니다.

## 오류 메시지

모든 실패는 `참조 해석 실패: <짧은 이유>` 형식입니다. 예:

- `env 변수 없음` — Control 프로세스에 그 환경 변수가 없거나 비어 있음
- `file 없음` / `file 권한은 0600 이어야 함 (chmod 600)` / `file 심볼릭 링크는 쓸 수 없음` / `file 경로에 심볼릭 링크가 있음` / `file 은 홈 폴더 안에 있어야 함` / `AgentOS 비공개 폴더의 file 은 쓸 수 없음` / `file 이 1MB 이상`
- `keychain 항목 없음` / `keychain 을 읽지 못함 (접근 거부 또는 잠김)` / `keychain 응답 시간 초과` — 키체인이 접근 허용 창을 띄웠다면 "항상 허용"을 누르고 다시 시도
- `1Password CLI(op)가 설치되어 있지 않음` / `1Password 항목을 읽지 못함 (항목 없음 또는 op 로그인 필요)` / `1Password 응답 시간 초과`

## 캐시

해석한 값은 참조 문자열별로 60초 동안 메모리에만 보관합니다. 키체인·파일의 값을 바꾸면 최대 60초 뒤에 반영됩니다.
실패는 캐시하지 않습니다.
