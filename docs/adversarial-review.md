# 적대적 교차 리뷰

코딩 하위 에이전트(또는 메인)가 의미 있는 변경을 끝내면, **작성자와 다른 모델 계열**이 읽기 전용으로 공격하고 작성자가 수정·반박한다.
스킬: `apps/control/src/adversarial-review-skill/SKILL.md` · 선택 규칙 구현: `apps/control/src/adversarial-review.ts`.

```
작성 (Claude)
   │ diff + 요구사항 + 테스트 결과 → review-input.md
   ├────────────┬────────────┐
   ▼            ▼
 리뷰어 A (GPT/Codex)   리뷰어 B (Gemini)     ← spawn_agent 병렬, 읽기 전용
   └────────────┴────────────┘
   │ 지적: 심각도 · 파일:줄 · 근거(CONFIRMED/SUSPECTED) · 제안
   ▼
작성 계열이 수정 / 근거 있는 반박 / 보류      (라운드 1)
   ▼
리뷰어가 미해결 high·새 지적만 재판정            (라운드 2, 최대)
   ▼
최종 요약: 반영 / 반박 / 보류, 미해결 high → 업그레이드·promote 보류
```

## 리뷰어 선택

| 작성 | 리뷰어 |
|---|---|
| anthropic (Claude) | Gemini + GPT/Codex |
| openai (GPT/Codex) | Gemini + Claude |
| google (Gemini) | Claude + GPT/Codex |

다른 계열이 하나뿐이면 1개 + 작성자 계열의 다른 모델, 없으면 "교차 리뷰 불가"로 표시. 쿼터가 바닥난 계정은 뒤로.
기본 tier standard / effort medium, diff가 크면 파일 묶음으로 나눈다.

## 예시 출력

```
## 적대적 리뷰 결과 — 교차 리뷰 (2계열)
작성: claude-opus-5-5 (anthropic) · 리뷰어: gpt-5.2 (openai), gemini-3-pro (google) · 2라운드

GPT: high 1 · medium 2 · low 0
  [high]   apps/control/src/x.ts:88  경로 검증 누락(`..` 통과) — CONFIRMED (재현: `x('../a')`)  → 반영
  [medium] tests/x.test.ts          오류 경로 테스트 없음 — CONFIRMED                          → 반영
  [medium] apps/control/src/x.ts:140 재시도 시 중복 실행 가능 — SUSPECTED                      → 반박 (락으로 직렬화, 테스트 출력 첨부)
Gemini: high 0 · medium 1 · low 1
  [medium] docs 보고가 "전체 테스트 통과"라 했으나 새 테스트 2개 미실행 — CONFIRMED          → 반영
  [low]    변수명 …                                                                           → 보류

미해결 high: 0 · tsc 0 오류 · vitest 통과 → 진행 가능
```

## `/review`와의 관계

`/review`(docs/subagents.md)는 같은 일을 가볍게 하는 기본 흐름이다: Control이 diff를 `<작업 폴더>/.agentos/reviews/`에 모으고, 내장 하위 에이전트 정의 `reviewer`(읽기 도구만, 강제)가 검토해 심각도별로 보고한다. `/review --cross`는 이 스킬의 교차 계열 선택을 따르되 검토자마다 `agent:"reviewer"`를 줘서 읽기 전용을 강제한다. 수정·반박 라운드는 이 스킬의 몫이다.
