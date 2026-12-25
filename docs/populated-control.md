# Control with a populated journal: what costs CPU and what can retain 1 GiB

**Finding (2026-12-25).** A 400k-event journal, two connected channels, two streams and a 15 s scrape did **not** reproduce the owner's 11–12% of a core with two runs. This Linux workload used 1.41% before and 1.40% after. It did identify unnecessary status-bar work and a separate, reproducible GiB-scale retention path in the request redactor. The strongest remaining eight-run stack is synchronous SQLite, much of it time inside durable writes, not computation that translating JS to Rust would remove.

## Reproduction

Use a disposable Linux checkout, not an installed home. To compare, use the same final `tests/perf` files in two separate source trees: production code from `1797b84` and from `5ca8c91` (or the final branch). Sync to a private directory on the test computer. Example, from its checkout root:

```bash
set -eu
umask 022
export PATH="$HOME/agentos-work/.agentos-0152-node/node-v24.22.1-linux-x64/bin:$PATH"
export TMPDIR=$(mktemp -d /tmp/pc.XXXXXX)
unset AGENT_OS_TEST_HOME
pnpm install --frozen-lockfile --package-import-method=clone-or-copy
uptime
bash tests/perf/populated-control.sh "$TMPDIR/matrix" 2 8 0
node --expose-gc --import tsx tests/perf/redaction-retention.ts 160
```

One process per cell, serial, eight-CPU affinity, `nice 10`; the retention probe needs at least ~1.2 GiB free when run on the old code. Do not run this on a resource-constrained production host. The fixture creates its own migrated SQLite file and private store and asserts the event count. The 600 completed single-run sessions contain deltas, tool results and model usage. The active sessions start with 24 saved synthetic history messages (~176 KiB text per session); each model produces one delta every 200 ms and calls `todo_write` every 32 deltas. The first two conversations enter through real channel services connected to **loopback Discord and Slack fakes**; the other six use console sessions. At zero runs both channels remain connected. A session-tail SSE and the dashboard inbox SSE stay open. A simulated tab polls the real sessions route (3 s active / 8 s idle); one status-bar refresh and two authenticated `/metrics` requests occur in 30 s. The export's existing 15 s cache is active. Model, OS sampler and quota sources are not live services; the dashboard usage index is caught up before measurement. This is not the full Control boot/service graph. Fake transports and the scripted provider (which saves requests for assertions) share the process.

The script emits whole-process `CPU.*.cpuprofile` (`node --cpu-prof`, includes imports/seed/teardown), a **separate 30 s** inspector CPU profile and 32 KiB-interval allocation profile per cell, then repeats with profiling off for process CPU/RSS/counters. Do not infer CPU utilisation from the profiled process. Shared Ryzen 5950X, Linux x86-64, Node 24.22.1, 32 logical CPUs; 1-minute loads 20.4–23.5 at the ends of count windows. One observation per cell, not a distribution. SQL-template logging was added during the baseline (no baseline two-run SQL breakdown); the workload was unchanged. A timer-wrapper type fix did not change the cadence.

[Saved evidence](perf-evidence/populated-control/): `before-*` = neither fix, `after-*` = status-bar-only intermediate, `final-*` = both. The two `*-profiles.tar.gz` archives contain the actual CLI and window profiles, not just screenshots. Extract with `tar xzf` in a temporary directory; `node tests/perf/control-profile.mjs "$TMPDIR/final/profile" 8` after extracting there re-ranks the stacks. `*.sql.json` has prepared SQL templates, execution counts and elapsed milliseconds (no bound values).

## Same workload, counters without the profilers

| Active | CPU % of one core, before → final | Statement calls / 10 s | JS timer fires / 10 s | Window peak RSS MiB | Lifetime max RSS MiB | Sampled allocations MiB/30 s¹ |
|---:|---:|---:|---:|---:|---:|---:|
| 0 | 0.397 → 0.269 | 47.7 → 44.7 | 13.7 → 13.7 | 387 → 388 | 402 → 401 | 12.2 → 9.4 |
| 2 | 1.410 → 1.397 | 91.3 → 88.3 | 76.7 → 77.7 | 400 → 417 | 401 → 417 | 55.8 → 53.2 |
| 8 | 3.224 → 2.995 | 268.0 → 265.0 | 215.3 → 216.0 | 417 → 401 | 424 → 408 | 137.8 → 135.2 |

¹ From separate allocation runs, includes collected objects and harness work; not live heap. Peak sampled once per second; lifetime max is Linux `ru_maxrss` including setup. The counter covers `get/all/run` (including writes), not DB `exec/COMMIT`; timers are fired callbacks installed via global `setTimeout/setInterval`, not libuv, imported timers, promises or number of timer handles. Rates are 30 s totals divided by three. Two-run traffic: 296 → 296 deltas, 8 → 8 tools, 13,517 → 13,517 SSE bytes. Eight: 1,172 → 1,179 deltas, 32 → 32 tools. Idle: 65 SSE bytes both times. The nine fewer statements per status-bar refresh repeat in every cell. Do **not** interpret the active CPU fluctuations as a proven speedup (intermediate eight-run CPU 3.36%); ordinary two-run RSS did not improve.

## Ranked feature stacks

Self / inclusive **% of non-idle V8 samples**, before → final. Rows ordered by final eight-run self share. Inclusive counts a feature once per stack; columns overlap. Unknown/native `(program)` is left in V8/Node rather than assigned to a product feature. These are stack residency samples: time inside a native operation can include waiting, and an async SQL frame need not have a requesting route on its stack. Use process CPU above for actual core consumption. Each `*-profile.json` also gives absolute counts, self/inclusive µs from `timeDeltas`, and allocation bytes per feature. Only 116 → 68 non-idle samples at idle, 422 → 545 at two, 988 → 858 at eight; small ranks are noisy.

| Feature | 0 runs | 2 runs | 8 runs |
|---|---:|---:|---:|
| SQLite + DB facade | 10.3/11.2 → 14.7/16.2 | 16.8/17.3 → 11.9/12.5 | 37.4/38.2 → 40.0/40.8 |
| V8 / Node incl. unattributed | 55.2/69.0 → 39.7/51.5 | 38.6/57.6 → 63.5/74.7 | 26.2/41.9 → 24.2/35.5 |
| Schema validation / contracts | 14.7/18.1 → 14.7/17.6 | 16.4/26.1 → 10.1/15.0 | 14.3/26.1 → 13.9/23.9 |
| Other Control | 1.7/10.3 → 8.8/22.1 | 10.9/18.7 → 5.7/11.2 | 8.3/14.8 → 10.0/15.6 |
| Native agent | 6.0/13.8 → 7.4/22.1 | 5.0/21.1 → 2.9/11.6 | 4.6/18.6 → 4.1/21.3 |
| Garbage collector | 0/0 → 2.9/2.9 | 0.9/0.9 → 0.2/0.2 | 1.7/1.7 → 2.7/2.7 |
| Redaction | 0/0 → 0/0 | 1.7/7.3 → 0.9/4.8 | 2.2/8.2 → 1.4/7.6 |
| Model protocol | 0/0 → 0/0 | 1.4/12.3 → 0.4/8.1 | 0.8/14.9 → 1.3/13.5 |
| Other dependencies | 1.7/2.6 → 5.9/8.8 | 2.6/3.1 → 1.8/2.0 | 0.8/1.3 → 0.9/1.7 |
| Discord/Slack/chat views | 0/0.9 → 0/0 | 1.9/8.3 → 0.9/5.5 | 1.2/4.4 → 0.7/3.5 |
| Fixture | 0.9/18.1 → 2.9/29.4 | 0.5/20.1 → 0.9/14.1 | 0.8/30.8 → 0.6/30.8 |
| Metrics / usage stats | 9.5/19.0 → 2.9/2.9 | 3.3/7.1 → 0.6/2.8 | 1.4/5.6 → 0.2/3.4 |
| Web / dashboard | 0/3.4 → 0/4.4 | 0/0.7 → 0.2/0.7 | 0.2/1.0 → 0/0.1 |
| Inspector | 0/1.7 → 0/1.5 | 0/0.7 → 0/0.2 | 0/0.2 → 0/0.1 |

Time-weighted view of the **final** window (`timeDeltas`, milliseconds self / inclusive, ordered by eight-run self time). These are sampled elapsed stack times, **not** CPU milliseconds. In particular one delayed sample can be longer than many JS samples; inspector start/stop is visible even though setup is not the workload.

| Stack | Idle | Two | Eight |
|---|---:|---:|---:|
| SQLite/facade | 10.6 / 11.7 | 369.8 / 371.7 | 2687.1 / 2693.7 |
| V8/Node | 217.3 / 228.4 | 584.1 / 692.4 | 454.6 / 566.3 |
| validation | 12.9 / 15.1 | 52.8 / 79.4 | 94.4 / 190.6 |
| other Control | 9.0 / 18.2 | 32.3 / 60.7 | 72.8 / 115.4 |
| GC | 1.7 / 1.7 | 1.0 / 1.0 | 28.8 / 28.8 |
| native agent | 4.2 / 20.1 | 15.3 / 60.1 | 28.6 / 154.3 |
| redaction | 0.0 / 0.0 | 5.3 / 30.1 | 14.4 / 69.0 |
| other dependency | 4.4 / 6.5 | 12.6 / 13.7 | 12.2 / 19.3 |
| model protocol | 0.0 / 0.0 | 2.1 / 44.4 | 12.0 / 121.9 |
| fixture | 2.1 / 210.3 | 4.4 / 471.2 | 6.1 / 1821.6 |
| messengers | 0.0 / 0.0 | 2.8 / 25.0 | 2.6 / 20.0 |
| metrics | 3.8 / 3.8 | 2.1 / 14.9 | 1.9 / 30.3 |
| inspector | 0.0 / 193.3 | 0.0 / 215.1 | 0.0 / 246.0 |
| web/dashboard | 0.0 / 3.2 | 1.1 / 3.5 | 0.0 / 1.1 |

**Idle:** the old status bar requested three *full* statistics answers including account/model groups, recent requests and failed-run queries. `NativeUsageStats.statusbarTokens` now seeks the last week in the existing time-ordered records, computes just three totals and the sparkline, and preserves local-day boundaries. The deterministic projection test compares the old and new answers across offsets and bounds a warmed refresh to exactly one high-water query. Idle allocation in `native-stats`/metrics fell from 1.2 to 0.4 MiB. Reconcile's ~15 journal high-water checks and ~15 foreign-run checks per 30 s cost under 1 ms **combined** in the final idle cell; removing these changes cross-generation recovery semantics for little observed gain. The four sidebar reads together cost 3.5 ms. No evidence of a full journal rescan on every scrape. Base and extra metrics families do ask for usage twice on a fresh collection; at this share, changing snapshot/failure semantics or adding a longer-lived cache is not warranted.

**Active:** at two runs, 40 journal `INSERT … RETURNING` calls took 161 of 177 ms inside prepared statements; at eight, 484 took 1,426 of 1,506 ms (before: 1,217 of 1,239 ms). These are **elapsed**, not on-CPU ms; transaction exec is additional. SQLite already runs native code, WAL + FULL sync. Do not relax those settings, delay approvals, or acknowledge a row before commit. Validation accounts for ~26 MiB sampled allocation at eight; the `wireJson` request round-trip and `saveTranscript` account for 27 and 20 top-leaf samples respectively out of 858. Distinguish the former from actually summarising a conversation. The comparable messenger figure is <1 MiB allocation, 0.7% self. These profiles don't support a messenger rewrite or a new exporter process to solve this Control load.

## A reproduced >1 GiB RSS path, not an attribution of the Mac's peak

`SecretVault.request` used to hash a JSON encoding of each message and retain the masked value. The entry-count limit did not bound bytes: an image block could stay reachable via its cached message after a run ended. `redaction-retention.ts` sends **one** 6 MiB base64 block in each of 160 distinct conversation scopes, releases the caller's references, forces GC every ten scopes and at the end, and checks that the returned image is unchanged. No DB, network, disk or provider. In MiB:

| After GC, unless indicated | Before | Final |
|---|---:|---:|
| Lifetime peak RSS | 1,121.0 | 172.4 |
| End RSS | 1,091.1 | 94.6 |
| End V8 external memory | 963.7 | 3.7 |
| End JS heap used | 12.2 | 12.2 |

The fix skips cache hashing **and retention** for image messages and uses one 32 MiB **estimated payload charge for all conversations together** (longest unused dropped first) for other cached messages; a first version with 512 KiB per conversation made a 1.6-million-character transcript cost 109 instead of 16 ms CPU per request, because every message missed (not a hard bound on RSS). It does not skip either redaction pass or change the durable placeholder mapping. Deterministic tests exercise an image which forbids serialization, a later-discovered secret, and eviction of large text while preserving output. This probe shows why looking at `heapUsed` alone misses the peak; it does **not** imply the owner had images, this many scopes, or this exact retention chain.

## What remains unmeasured

M1 CPU speed/power states, APFS commit latency, macOS `phys_footprint`/compressed pages versus Linux RSS, host sampling, real channel reconnects/edits, project metrics, full Control timers, provider output rate and 24 h cache/allocator behaviour are not reproduced. Next discriminator, only on a separately authorised Mac reproduction: align Control CPU/footprint, heap/external memory and per-feature stack samples with scrape, run/tool/turn and channel activity; include quiescent intervals before and after the runs. No need to export message text or the owner's DB. See [native-helper decision](rust-go-plan.md#populated-control-2026-12-25) for what is and isn't worth moving.

## Regression checks

On the VPS checkout, after `pnpm install --frozen-lockfile --package-import-method=clone-or-copy`:

```bash
pnpm exec vitest run tests/integration/{llm-redaction,native-statusbar,native-stats,native-event-batch,channel-restart}.test.ts --maxWorkers=2
pnpm exec tsc --noEmit
```

Five files, **39/39 passed** (12 redaction, 11 status bar, 11 statistics, 1 event batching, 4 channel restart); typecheck exited 0. These are focused suites, not a full release check. The query bound and cache assertions are counts/identity checks, not timing thresholds. No changes to the supervisor, router, job runner, build scripts, approval ordering or recovery writes.

With the explicit first/last historical-message assertions enabled before profiling, both active count cells passed again (two: 1.31% CPU, 296 deltas / 8 tools; eight: 2.97% CPU, 1,178 deltas / 32 tools). Final `tsc --noEmit` passed. These verification runs do not replace the paired observations above.
