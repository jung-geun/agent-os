# 네이티브 에이전트의 고정 프롬프트 (시스템 프롬프트 + 도구 정의)

매 모델 요청에 붙는 고정 부분은 Pi 하네스처럼 작게 유지한다: 짧은 시스템 프롬프트, 적은 기본 도구, 자세한 내용은 필요할 때 읽는다.
코드로 강제되는 규칙(run-policy, output-guard, taint, 승인 카드, 관리자 확인)은 프롬프트에서 길게 되풀이하지 않는다.

- 조립: `apps/control/src/native-prompt.ts` (기본 프롬프트 `basePrompt`, `memoryGuide`, `slimSchema`, 선택 도구 목록 `optionalTools`,
  `enable_tools`, 설정 `agent.eagerTools`), `native-agent.ts` `runAgent`.
- 도구 스키마는 모델에 보낼 때 검증용 잡음(`$schema`, zod `~standard`, 문자열 길이, uuid 정규식, 거대한 정수 한계)을 뺀다. 입력 검증은 각 도구의 zod가 한다.
- 선택 도구(browser, read_pdf, session_search, chat_history, rename_conversation, resume_agent, worktree, automation_*, agentos_settings,
  agentos_upgrade, agentos_update, terminal, remote_vm, remote_agent, activity)는 실행 시작 때 빠져 있고, `enable_tools`가 이름+한 줄로 알려 준다.
  에이전트가 `enable_tools {names}`를 부르면 다음 모델 요청부터 그 도구가 들어간다(Pi의 tool change 시스템 메시지). 역할·권한 모드·소유자가 끈
  도구는 애초에 제공되지 않으므로 불러올 수도 없고, 호출은 언제나 guardCall이 다시 판정한다.
  - 예외: task 하위 에이전트는 browser, 채팅 채널 대화는 chat_history로 시작한다.
  - 항상 넣을 도구: `agentos_settings set agent.eagerTools ["browser", …]` (관리자).
- 메모리 회상: 요청과 관련된 Vault 기록 최대 3개, 한 줄 200자, 합 700자.
- 스킬: 이름 + 80자 한 줄만, 본문은 `skill_read`.
- 도구 없는 guest 대화: 기계·메모리 정보 없이 짧은 대화용 프롬프트만.

## 예산

`tests/integration/native-prompt-size.test.ts`가 main.ts처럼 설치한 에이전트의 실제 요청을 역할별(main, coding, task, 채널 관리자·일반·guest,
자동화)로 재고 Pi 기본(read/bash/edit/write)과 비교한다. 역할별 상한, 도구 설명 길이(기본 도구 900자, 선택 도구 1300자), 파라미터 2000자를 넘으면
실패한다. `PROMPT_SIZE_REPORT=<파일>`로 표를 Markdown으로 남긴다. 상한은 일부러만 올린다.
