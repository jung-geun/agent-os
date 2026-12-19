# Apple Home (단축어) MCP 서버

Apple은 HomeKit 공식 MCP 서버가 없어, AgentOS가 macOS 단축어(`/usr/bin/shortcuts`)로 홈 앱 동작을 실행하는 stdio 서버(`agentos-apple-home`)를 내장한다. 홈 앱 동작(조명·장면·기기)은 단축어 앱에서 '홈 제어' 동작으로 단축어를 만들어 두면 실행할 수 있다.

- 파일: `apps/control/src/mcp-builtin/apple-home.ts`(진입), `apple-home-core.ts`(로직, 실행기 주입 가능). 시작 명령은 `builtinMcpCommand('apple-home')`.
- 도구
  - `list_shortcuts` (읽기 전용): `shortcuts list` / `--folder-name` / `--folders`.
  - `run_shortcut`: `name`(정확히 일치) + 선택 `input`(임시 파일 → `--input-path`, 끝나면 삭제) + 선택 `timeoutSeconds`. 출력은 `--output-path`로 받아 텍스트로 반환.
- 환경 변수: `AGENTOS_SHORTCUTS_FOLDER`(이 폴더의 단축어만 보이고 실행), `AGENTOS_SHORTCUTS_TIMEOUT_MS`(기본 60000, 최대 300초).
- 보안·제한: execFile 인자 배열(셸 없음), 실행 전 목록에서 이름 정확 일치 확인, `-`로 시작하는 이름 거절, 입력·출력 64KB, 동시 실행 1개(실행 중이면 오류), 결과는 신뢰하지 않는 데이터라는 표시. macOS가 아니거나 `shortcuts`가 없으면 그 이유를 오류로 돌려준다.
- 실행 도구는 카탈로그에서 '승인 필요'가 기본이어야 한다.
