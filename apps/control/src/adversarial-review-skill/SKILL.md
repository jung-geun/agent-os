---
name: adversarial-review
description: Cross-family adversarial review of a finished code change - pick reviewers from other model families (Claude/GPT/Gemini), run them read-only in parallel, let the author fix or rebut with evidence, at most 2 rounds, then summarise.
---

# Adversarial cross-review

A model reviews its own family's work too gently. After a meaningful change, models of **other families** attack it, the author answers, and the result is summarised. Reviewers only propose; they never edit code.

## When

- A coding child (or you) finished a meaningful change: new feature, behaviour change, security-relevant or multi-file edit.
- Before proposing an upgrade or promoting/merging work. Skip trivial edits (typos, comments, docs-only).

## 1. Author family

Use the model that wrote the change (the child's model from `wait_agent`/`list_agents`, else yours).

| Family | Model ids / providers |
|---|---|
| anthropic | `claude-*`, `haiku`/`sonnet`/`opus`, provider `anthropic` |
| openai | `gpt-*`, `codex-*`, `o1`/`o3`/`o4-*`, providers `openai`, `openai-codex` |
| google | `gemini-*`, providers `google`, `google-gemini-cli` |
| other | everything else (never preferred as reviewer) |

## 2. Pick reviewers (up to 2)

Candidates = models of every connected account (subscription and API key); see `/usages` for accounts, quota and the models list. Rules, in order:

1. One reviewer per **other** family, strongest available model of it (author anthropic -> Gemini + GPT/Codex; openai -> Gemini + Claude; google -> Claude + GPT).
2. Prefer accounts with quota left; accounts with exhausted quota go last (skip them if any other exists).
3. Only one other family connected: one cross reviewer + a second model of the *author's* family (not the author's exact model).
4. No other family: two different models of the author's family and label the report **"교차 리뷰 불가"**.
5. Never use the author's exact model as reviewer unless nothing else exists.

The same rules are implemented and tested in `apps/control/src/adversarial-review.ts` (`modelFamily`, `pickReviewers`).

## 3. Collect inputs

In the project directory: the diff (`git diff <base>` or a file-by-file comparison for non-git copies), the list of changed files, the original requirements, and the test/typecheck output with the commands used. Store them in one file, e.g. `/tmp/review-input-<id>.md`, so reviewers read the same facts. `/review --cross [scope]` does this step for you: it writes the diff and file list to `<work folder>/.agentos/reviews/review-*.md` and names that file (add the requirements and test output to the task text).

Cost limits: reviewers get tier `standard` and effort `medium` (use `heavy`/`high` only for security- or data-critical changes). If the diff exceeds ~1500 changed lines or ~15 files, split by file group and start one reviewer per group and family (still max 2 families); each gets only its files plus the requirements.

## 4. Start reviewers in parallel

One `spawn_agent` per reviewer in the same response: `agent` "reviewer" (the built-in read-only reviewer definition: read tools only, enforced, so a reviewer cannot edit), `role` "task" with `cwd` = the project, `model` = the picked model, `effort` medium, and the prompt below as `task`. Then `wait_agent` for all.

### Reviewer prompt template

```
You are an adversarial code reviewer. Another model ({author_family}) wrote this change; find what is wrong with it.
DO NOT modify, create or delete any project file, do not run formatters or git commands that change state. Propose only.
Project: {cwd}. Inputs: {input_file} (requirements, diff, changed files, test results).
Hunt for: bugs and edge cases, security problems (injection, path traversal, secrets, permissions), regressions of existing behaviour,
missing or weak tests, violations of the project's design rules/forbidden paths, and overstated claims in the author's report
(says "tested/works" without evidence). Read the real files, run read-only checks (tests, tsc) when useful.
Output a list, most severe first. Each finding:
- severity: high | medium | low
- where: path:line
- claim: what is wrong
- evidence: what you saw or ran (command + output). Mark "CONFIRMED" if you verified it, "SUSPECTED" if it is a guess.
- suggestion: reproduction steps or a concrete fix (text or small diff, not applied)
End with: "no findings" lines for areas you checked and found sound, and one verdict: BLOCK (any high) | CHANGES | OK.
Do not pad: no style nitpicks unless they hide a bug.
```

## 5. Author answer loop (max 2 rounds)

1. Merge the findings of both reviewers (dedupe by location + claim; note who raised what).
2. Give them to the **author's family** (the original child via `spawn_agent` with that model, or yourself): for each finding either **fix** (then re-run tests/tsc), **rebut** with evidence (code, test output; "SUSPECTED" findings may be rebutted by checking), or **defer** with a reason (only medium/low).
3. Round 2: send the changed diff plus the rebuttals to the same reviewers (or fresh ones) to judge only the unresolved and new high/medium findings.
4. Stop when there is no unresolved **high** finding or after round 2. A high still unresolved after round 2 is reported as open: do not upgrade/promote; ask the owner.

A reviewer cannot be "outvoted": a CONFIRMED high needs a fix or a verified rebuttal (a test or output proving it wrong), not an opinion.

## 6. Final summary (Korean unless told otherwise)

Report: author model/family, reviewers (model, family, account), whether cross review was possible, rounds run, then per reviewer the findings with outcome **반영 / 반박 / 보류**, unresolved highs, final test/tsc results. Do not claim reviewers verified what they only suspected.
