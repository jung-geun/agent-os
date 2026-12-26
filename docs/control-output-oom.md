# Control v0.1.57 out-of-memory: masking that masked its own placeholders

## Cause found in the code

Hidden secrets are shown as a placeholder made of the word `secret`, a kind (`password`, `token`, …) and a number. The vault of a
conversation, and the masks of a background job, replaced each known value with `text.split(value).join(placeholder)`, one value after the
other over the whole text, placeholders included. The vault can hold values that are themselves a part of that syntax: an example such as
a database URL whose password is the word "password" puts that word there. Then every placeholder in the text gets placeholders inside it,
those are hit by the next value, and the next pass over the same text starts from the longer one. Growth is geometric in values and passes.

A finished background job is masked several times (job record, detached result, event payload), and those run after an `await`
on the closed child: close → await → `String.split` with a string separator.

`replaceValues` (`secret-patterns.ts`) now skips placeholders already in the text and never searches the labels it puts in. The vault, the
background-job masks and both job runners (`native-job-runner.mjs`, Rust `job-runner`) follow the same rule. Longest value first, as before.

## Measurements (neo, Node 24.14, synthetic text)

`node --max-old-space-size=2048 --import tsx tests/perf/mask-growth.ts 9`: 16 KB of Korean source-like lines with placeholders, four such
values in the vault.

| | before | after |
|---|---|---|
| pass 1 | 43,758 characters, 6 ms | 17,018 characters, 6 ms |
| pass 4 | 1,088,334 characters, 126 ms | 17,018 characters |
| pass 9 | 166,400,910 characters, 28,970 ms | 17,018 characters, 4 ms |

With the job masks between the passes and a 1 GB heap the old code died of heap exhaustion in
`Runtime_StringSplit <- StringPrototypeSplit` after 24 s, from the same 16 KB.

## Found on the way

Output below 128 Ki characters is folded on Control's own thread. A run of carriage returns, digits or backspaces took quadratic time there:
120 Ki carriage returns 24.7 s. That stalls Control but does not fill the heap. The three patterns are linear now.

A synchronous masking or folding step of 3 s or more emits the process warning `AGENTOS_SLOW_OUTPUT` with a fixed step name and the time,
never any content (`slow-step.ts`).

## Not proven

The crash report has no JavaScript frame names, and neither the vault nor the text of that moment was read. That this growth is what filled
the heap on 2026-12-27 is an inference from the stack, the two-minute stall and the placeholders in the output at the time.

Other string splits after a child's close were read but not shown to fail: worktree git output (64 MiB limit), Antigravity stdout (4 MiB),
`lsof` helpers (4–16 MiB). Their memory use is a multiple of a bounded input; it does not compound.
