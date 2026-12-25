## Reproduce the lookup component (not end-to-end latency)

From the repo root, Node 24: `node scripts/perf/native-event-lookups.mjs packages/db/migrations/0068_native_event_lookups.sql`. It creates a fresh in-memory SQLite DB, 300,000 events spread deterministically across 30 sessions, and times 100 warm, prepared lookups before and after applying the migration to the same data. It checks unchanged results and the selected indexes. No real home, account or network required.

On shared 32-vCPU VPS, Node 24.22.1, load averages 16.56/17.39/17.71 (1/5/15 min), ms (p50/p95/p99):

| SQL component, apps/control/src/native-agent.ts at fa4edf0 | Before | After |
|---|---|---|
| steer key miss, line 1951 (event-table side of join) | 3.7465/5.0188/5.4737 | .0016/.0017/.0042 |
| resume redirect miss, line 694 | 21.1017/21.7884/21.8739 | .0013/.0014/.0039 |
| latest origin for one session, list subquery line 1475 | .0805/.0874/.0897 | .0032/.0060/.0094 |

The old resume plan was `SCAN native_events`; steer and origin only sought by session, then filtered history. SQLite executes synchronously in Control. This attributes SQL work, not the owner's full 325–810 ms stalls. Migration builds require a one-time table read and space for indexes and journal; consider free space before a production update. No change to event writes, ordering, permissions or redaction logic.

## TUI: 400 completed turns, formatted English and Korean text

`AGENTOS_TUI_BENCH=1 pnpm exec vitest run tests/integration/agentos-tui-controls.test.ts --maxWorkers=2 -t 'measures first history'`. Measures first history frame then 25 real key handlers through composed screen rows, not network fetch, process startup, or terminal display hardware. Before: first 77.10 ms; key p50/p95/max 69.94/79.04/82.33 ms (load 18.06/17.77/17.69). After: first 82.49 ms; key 0.95/1.03/1.11 ms (load 16.80/17.27/17.51). First frame did **not** improve. `tui-agent.ts:644` rewrapped the whole transcript, including Markdown, on every key. Reuse rows only until a session update, layout/aside change, or the working run clock's next second.

## Native Control route workload (loopback; synthetic owner and provider)

`for n in 1 10 30 60; do node --import tsx tests/perf/native-control.ts "$n"; done`. For CPU stacks use `node --cpu-prof --cpu-prof-dir="$TMPDIR" --import tsx tests/perf/native-control.ts 60`. Use an isolated checkout and short writable TMPDIR. Each process migrates a disposable fixture DB, seeds 300k events, starts the native Control service and real Fastify routes only on loopback (not the supervisor or a full production installation), drives the web and terminal history reducers over separate SSE connections, and samples an in-process LiveView with a fake Discord transport. No external provider/channel calls. Reported edits are coalesced at a synthetic 100 ms gap; no Discord network latency. Peak live differs from offered: the main-run cap is 32. Percentiles are nearest rank; stop/message have only one sample at n=1. SQL time is accumulated get/all/run time, excluding transaction exec, queuing, decoding and seed. RSS/processes sampled after request waves (not lifetime maxima); `ps` load from unrelated users excluded from process counts.

Follow-tail layout now skips older complete turns that cannot contribute a visible row; scroll-back still lays out the complete transcript. After this change: first frame **6.73 ms**, key p50/p95/max **0.95/1.02/1.04 ms** (load 18.84/20.22/20.16). The controls suite including burst wheel input and holding position across new output passed (32/32 with the timing case enabled).

## A message during a parallel tool step

`AGENTOS_STEER_BENCH=1 pnpm exec vitest run tests/integration/native-hitl.test.ts -t 'times owner input' --maxWorkers=2` uses the real foreground exec handoff and holds a sibling write behind a file lock, then independently gates the provider. Times below are ms since calling `submit` (not network transit); the provider marker opens the fake token gate. It emits a safe prefix, then withholds the terminal event for 400 ms. Single shared-VPS traces, load 17.08/17.41/18.20 before, 17.23/17.43/18.20 after:

| Stage | Before | After |
|---|---:|---:|
| Receipt / steer journal / accepted | 0 / 8 / 15 | 0 / 8 / 15 |
| Foreground exec result (800 ms handoff grace) | 858 | 858 |
| Last sibling result / next provider request | 1058 / 1068 | 1050 / 1061 |
| Provider token / first visible safe prefix | 1229 / 1545 | 1221 / 1237 |

`native-agent.ts`, text-delta subscriber: submit the first post-steer chunk to the **existing** output guard immediately, then resume normal batching. For the short reply the guard legitimately holds its whole suffix: 415 → 416 ms from token to visible. No shortened guard window, cancelled provider request, premature tool result, or replay of an in-flight call. A message arriving mid-request is still read at the next request boundary. Completion checks the entire concatenated delta stream.

For **60 simultaneously running agents** (not just 60 offered conversations), run `node --import tsx tests/perf/native-control.ts 60 --pairs`. This uses 30 main sessions, each spawning a native task child; both continue streaming and reading files. The probe asserts a peak of 60 DB rows in `running`. On the shared VPS (load 17.39/17.46/18.20) it reached 60; loop p99 76 ms, health p99 139 ms, web/TUI event delivery p99 52/52 ms, 417 MiB sampled Control RSS. All percentiles and counts: [mixed run](perf-evidence/pairs-60.json). Compare like with like: this is not the 60-main burst in the paired baseline.
