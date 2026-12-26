# Long conversation benchmark (AgentOS 0.1.57)

Disposable SQLite and transcript fixture on neo, Node 24.22.1 and headless Google Chrome. The conversation has 2,000 main turns, 24 child sessions and 58,382 journal events (plus four unrelated conversations). The transcript is 14,340.8 KiB, with 2,400 messages including tool results up to 30,000 characters. No external provider is used.

| Measurement | Before (`db84311`) | After (`c843efd`) |
| --- | ---: | ---: |
| Web's initial detail HTTP request, including serialization and body read | 84 ms | 16 ms |
| Detail response body, uncompressed | 1,219.4 KiB | 478.4 KiB |
| Parse + fold in the web model, excluding React | 5 ms | 3 ms |
| Desktop Chrome: response body read → first rendered frame | 270 ms | 210 ms |
| 390 px Chrome: response body read → first rendered frame | 257 ms | 184 ms |
| Desktop Chrome: initial detail request → first rendered frame | 533 ms | 380 ms |
| 390 px Chrome: initial detail request → first rendered frame | 499 ms | 344 ms |
| `loadTranscript`, warm same-process start | 63.5 ms | 5.1 ms |
| Durable message acceptance (`run.queued`) → first model request | 204.3 ms | 147.2 ms |
| `saveTranscript` (including file sync and atomic rename) | 61.0 ms | 70.6 ms |

Times are the script's middle samples (four for HTTP and run measurements, three for Chrome); parse + fold is the second of three samples. Chrome measurements use the actual chat in warmed Vite dev mode. The first render contains 30 versus 13 turns in this fixture. The legacy endpoint is still available: its response bytes were unchanged, and its same-run control measured 97 ms. Its variance is one reason not to read small timing differences as exact. `saveTranscript` did not improve; total accepted-to-model time and warm loading did. The benchmark deliberately opens context first, so it measures warm same-process starts; a restored file or a cold service still reads and validates the file normally.

## Reproduce on neo

Run the baseline command against the baseline checkout and the second against the development checkout (one job at a time). `neo-run.sh`'s `exec` uses a login shell, so select Node 24.22.1 explicitly inside it.

```bash
bash "$neo_run" "$before_tree" exec 'export PATH="$HOME/Library/Application Support/AgentOS/runtime/node/node-v24.22.1-darwin-arm64/bin:$PATH"; bash tests/perf/long-chat.sh before'
bash "$neo_run" "$after_tree" exec 'export PATH="$HOME/Library/Application Support/AgentOS/runtime/node/node-v24.22.1-darwin-arm64/bin:$PATH" CHAT_LOAD_PAGED=history=1; bash tests/perf/long-chat.sh final'
```

The benchmark prints the tables and writes reports under neo's `/tmp/chat-load-bench-*`. Use `neo-run.sh <tree> test` for ordinary verification:

```text
tests/integration/chat-history-pages.test.ts
tests/integration/chat-load-browser.test.ts
tests/integration/native-transcript-cache.test.ts
tests/integration/task-console-model.test.ts
tests/integration/chat-load.test.ts
tests/integration/chat-history.test.ts
tests/integration/native-agent-context.test.ts
tests/integration/native-agent-resume.test.ts
tests/integration/native-agent-routes.test.ts
tests/integration/zero-downtime-migrations.test.ts
tests/integration/native-agent-compaction.test.ts
tests/integration/native-agent-model-switch.test.ts
```

Verification: 12 suites passed (97 tests passed; benchmark-only test skipped). The separate benchmark run passed both selected tests. `tsc --noEmit` and the web build passed. The browser tests use real Chrome at 1680 px and 390 px (reading position remains within one CSS pixel) with a controlled EventSource for the delayed-page and reconnect race. The route suites also exercise real SSE. The warm/cold comparison checks model message JSON with only the newly generated user timestamp normalized, plus the `long` cache retention option. No live provider-cache hit, physical power-loss recovery or complete release suite was tested.

The page target is 30 chronological turns and 512 KiB. A single oversized turn or mandatory active turns can exceed the byte target rather than lose steps or split a turn. The opt-in query uses `history=1` with an opaque `before` cursor. The default legacy shape has no cursor field.
