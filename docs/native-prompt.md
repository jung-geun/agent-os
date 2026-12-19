# 네이티브 에이전트의 고정 프롬프트 (시스템 프롬프트 + 도구 정의)

매 모델 요청에 붙는 고정 부분은 Pi 하네스처럼 작게 유지한다: 짧은 시스템 프롬프트, 적은 기본 도구, 자세한 내용은 필요할 때 읽는다.
코드로 강제되는 규칙(run-policy, output-guard, taint, 승인 카드, 관리자 확인)은 프롬프트에서 길게 되풀이하지 않는다.

- 조립: `apps/control/src/native-prompt.ts` (기본 프롬프트 `basePrompt`, `memoryGuide`, `slimSchema`, 선택 도구 목록 `optionalTools`,
  `tool_search`(`OptionalTools`), 설정 `agent.eagerTools`), `native-agent.ts` `runAgent`.
- 도구 스키마는 모델에 보낼 때 검증용 잡음(`$schema`, zod `~standard`, 문자열 길이, uuid 정규식, 거대한 정수 한계)을 뺀다. 입력 검증은 각 도구의 zod가 한다.
- **목록을 보내지 않는다(2026-12-19).** 선택 도구(`optionalTools`: browser, read_pdf, session_search, automation_*, agentos_settings, terminal,
  remote_vm, OpenClaw 호환 도구 …), 연결된 MCP 서버의 도구, 스킬은 실행 시작 때 빠져 있고 이름조차 프롬프트에 없다. 도구 하나
  `tool_search {query?, names?, load?, limit?}`가 이름·설명·서비스 이름(라벨)의 단어로 찾고(한국어 단어는 영어 동의어로도; 기본 8개, 최대 20개),
  `names`(정확한 이름)나 `load:true`(최고 점수의 절반 이상인 결과)로 불러오면 다음 모델 요청부터 그 도구가 들어간다(Pi의 tool change 시스템 메시지).
  제공되는 도구를 불러오지 않고 이름으로 바로 불러도 불러와지고 "다시 부르라"는 안내가 붙는다. 스킬은 결과에만 나오고 본문은 `skill_read`.
  - 시스템 프롬프트에는 한 줄(`More tools, tools of connected services (MCP) and skills are not loaded or listed here; … find it with tool_search.`)과
    MCP 서비스 이름 한 줄(`Connected services (MCP; find their tools with tool_search): Notion, Apple Home, …`)만. 서비스 이름은 남긴다:
    이름이 없으면 모델은 "캘린더에 접근할 수 없다"고 답하고 찾아보지 않는다(이름 몇 개는 100자 안팎). 승인 표시는 도구 설명과 검색 결과에 있다.
    실행의 규칙이 그 서비스 도구를 모두 뺐으면 줄도 빠지고, 기다리는 도구가 없으면 "their tools are loaded"라고 쓴다.
  - 역할·권한 모드·도구 프로필·`toolsDeny`·도구·스킬 앱의 끄기·하위 에이전트 정의가 뺀 도구는 애초에 제공되지 않으므로 검색에도 안 나오고
    불러올 수도 없으며, 호출은 언제나 guardCall이 다시 판정한다.
  - 옛 이름 `enable_tools {names}`·`mcp_tool_search {query|names}`는 이전 대화·하위 에이전트 정의·스크립트를 위해 그대로 실행되지만, 요청에서는
    빠진다(`withoutHiddenTools`: Pi가 도구를 선언하는 시스템 메시지의 `toolsAdded`에서 뺌).
  - 처음부터 들어가는 것: `agentos_settings set agent.eagerTools ["browser", …]`(관리자), 메시지에 이름이 적힌 도구, task 하위 에이전트의 browser,
    채팅 채널 대화의 chat_history, MCP 서버별 **"항상 불러오기"**(기본 꺼짐; 설정 › MCP 서버 › 편집, `mcp-always-load.json`), 하위 에이전트 정의
    (`.agents/agents/*.md`)의 `tools`에 이름이 적힌 도구(`mcp__server` 접두 포함).
  - **같은 대화의 다음 실행**은 이전 실행이 부르거나 불러온 도구(최대 16개, 최근 것)로 시작한다(`carriedToolNames`, 대화 기록에서 읽음).
    기록에 남은 호출이 계속 부를 수 있는 도구여야 하고, 도구 목록이 이전 실행 끝과 같아야 프롬프트 캐시(도구 정의가 앞부분)가 다시 쓰인다.
    Claude Code가 불러온 도구를 그 참조가 대화에 남는 동안 유지하는 것과 같은 뜻이라, 압축으로 기록이 요약되면 같이 빠진다. 새 대화는 빈 채로 시작.
- 메모리 회상: 요청과 관련된 Vault 기록 최대 3개, 한 줄 200자, 합 700자.
- 도구 없는 guest 대화: 기계·메모리 정보 없이 짧은 대화용 프롬프트만.

## 예산

`tests/integration/native-prompt-size.test.ts`가 main.ts처럼 설치한 에이전트의 실제 요청을 역할별(main, coding, task, 채널 관리자·일반·guest,
자동화)로 재고 Pi 기본(read/bash/edit/write)과 비교한다. 역할별 상한, 도구 설명 길이(기본 도구 900자, 선택 도구 1300자), 파라미터 2000자를 넘으면
실패한다. `PROMPT_SIZE_REPORT=<파일>`로 표를 Markdown으로 남긴다. 상한은 일부러만 올린다.
