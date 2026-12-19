#!/usr/bin/env bash
# Screenshot bundle to look at the web console with one's own eyes (dark mode first): every app window of the UI audit at two window
# widths and the whole desktop shell, per theme, with contact sheets and a list of light boxes (tests/integration/ui-shots.test.ts).
#
#   scripts/ui-shots.sh <out dir> [schemes, default dark,light]
#
# Env: UI_SHOTS_WIDTHS (window and screen widths, default 420,1200), UI_SHOTS_PARTS (the window list in parts, run one after another,
# default 4), UI_AUDIT_ONLY / UI_AUDIT_SKIP (window ids), UI_SHOTS_COMPARE=<before dir>:<after dir> (pixel comparison of two bundles'
# folders, e.g. <before>/windows-light:<after>/windows-light). Uses installed Chrome, else Playwright's Chromium (UI_AUDIT_CHROMIUM=1).
# Result: <out>/windows-<scheme>/<window>-<width>.png (+ report.md: the audit's findings), <out>/shell-<scheme>/<width>-<scene>.png,
# sheet-NN.png and bright.md in each folder. Takes about 15–25 minutes for both themes on the dev server.
set -uo pipefail
out="${1:?out dir}"; schemes="${2:-dark,light}"
cd "$(dirname "$0")/.."
N="${NODE:-$(ls -d ~/Library/Application\ Support/AgentOS/runtime/node/*/bin/node 2>/dev/null | head -1)}"; [ -x "$N" ] || N=$(command -v node)
# 420 first: the audit prepares each window at its first width (the chat's side panel views are opened at 420).
widths="${UI_SHOTS_WIDTHS:-420,1200}"; parts="${UI_SHOTS_PARTS:-4}"
mkdir -p "$out"
export AGENTOS_METRICS_COLLECTOR=off UI_AUDIT_CHROMIUM=1
run_scheme(){
 local scheme=$1 part
 for part in $(seq 1 "$parts"); do
  UI_AUDIT_SCHEME=$scheme UI_AUDIT_SHOTS=1 UI_AUDIT_WIDTHS=$widths UI_AUDIT_MOBILE_WIDTHS= UI_AUDIT_PART=$part/$parts \
   UI_AUDIT_DIR="$out/windows-$scheme" "$N" node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/integration/ui-window-audit.test.ts \
   > "$out/windows-$scheme-part$part.log" 2>&1
  local rc=$?
  # Each part rewrites report.md/json: keep each part's. (Exit 1 = the audit found something: see the part's report.md.)
  for file in report.md report.json; do [ -f "$out/windows-$scheme/$file" ] && mv "$out/windows-$scheme/$file" "$out/windows-$scheme/part$part-$file"; done
  echo "$scheme part $part/$parts exit $rc $(date +%H:%M:%S)" >> "$out/progress.txt"
 done
}
pids=(); delay=0
for scheme in ${schemes//,/ }; do (sleep $delay; run_scheme "$scheme") & pids+=($!); delay=$((delay+30)); done
wait "${pids[@]}"
sheets=""; for scheme in ${schemes//,/ }; do sheets+="${sheets:+,}$out/windows-$scheme"; done
UI_SHOTS=1 UI_SHOTS_DIR="$out" UI_SHOTS_SCHEMES="$schemes" UI_SHOTS_WIDTHS="$widths" UI_SHOTS_SHEETS="$sheets" \
 "$N" node_modules/vitest/vitest.mjs run --maxWorkers=1 tests/integration/ui-shots.test.ts > "$out/shell.log" 2>&1
echo "shell+sheets exit $? $(date +%H:%M:%S)" >> "$out/progress.txt"
echo ALLDONE >> "$out/progress.txt"
