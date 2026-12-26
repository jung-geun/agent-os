#!/usr/bin/env bash
# Run on neo in the synced worktree (or on a development machine with dependencies and Chrome).
# CHAT_LOAD_PAGED=history=1 optionally measures the opt-in endpoint as well.
set -euo pipefail
cd "$(dirname "$0")/../.."
export CHAT_LOAD_BENCH="${1:?measurement label (e.g. before)}"
node node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/integration/chat-load-bench.test.ts tests/integration/chat-load-browser.test.ts -t 'measures opening|shows the newest message'
