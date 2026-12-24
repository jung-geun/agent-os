#!/usr/bin/env bash
# candidate-suite.sh — the candidate-ci checks, run by the GitHub workflow (one step each) and, whole, on the staging Mac.
#
#   scripts/candidate-suite.sh full [--dry-run]     every check of every lane, one after another, in a clean copy of this tree
#   scripts/candidate-suite.sh typecheck | build
#   scripts/candidate-suite.sh verify LANE          the tests of one lane (all test files except the window audit)
#   scripts/candidate-suite.sh audit SCHEME LANE DIR     LANE's share of the desktop windows, light or dark; report in DIR
#   scripts/candidate-suite.sh compare SCHEME PREFIX DIR compares all windows from the reports PREFIX-1 … PREFIX-5; report in DIR
#
# "full" is what finds a GitHub-only failure before anything is pushed: GitHub's lanes (same files together), CI=true, no
# built .build/ helpers, and Google Chrome is required (without it the browser tests skip themselves and would "pass").
# It goes on after a failed step and lists all of them at the end. It takes about as long as all five lanes together.
set -euo pipefail
LANES=5 # = macOS jobs GitHub runs at once; .github matrix lane: [1..5] (tests/unit/candidate-ci.test.ts holds them together)
AUDIT=tests/integration/ui-window-audit.test.ts
CHROME="${CANDIDATE_CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
here="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; root="$(cd -P "$here/.." && pwd)"
dry=0
# Tools run through pnpm, as the workflow always did (PATH with node_modules/.bin). A cloned tree is never "repaired" by an install.
pnpm="${CANDIDATE_PNPM:-pnpm}"; command -v ${pnpm%% *} >/dev/null 2>&1 || pnpm="corepack pnpm"
export pnpm_config_verify_deps_before_run=false

die(){ echo "candidate-suite: $*" >&2; exit 2; }
run(){ if [ "$dry" = 1 ]; then echo "$*"; else env "$@"; fi; } # env: leading NAME=value words, then the command
need_chrome(){ [ "$dry" = 1 ] || [ -x "$CHROME" ] || die "Google Chrome is missing ($CHROME): browser tests and the window audit would be skipped, not checked"; }
lane_ok(){ case "$1" in [1-9]) [ "$1" -le $LANES ];; *) return 1;; esac || die "LANE must be 1..$LANES"; }
scheme_ok(){ case "$1" in light|dark) ;; *) die "SCHEME must be light or dark";; esac; }

typecheck(){ run $pnpm run typecheck; }
build(){ run $pnpm run build:web; }
# Among thousands of timing-bound tests a loaded runner fails one now and then. At most 3 failed files run once more, alone: a defect fails
# twice and still fails the lane; what passes the second time is listed as unstable, to be fixed, not hidden.
verify(){
  lane_ok "$1"; need_chrome
  local report files annotate=()
  if [ "$dry" = 1 ]; then run $pnpm exec vitest run "--shard=$1/$LANES" --exclude "$AUDIT"; return; fi
  report="$(mktemp -d)/report.json"
  [ -z "${GITHUB_ACTIONS:-}" ] || annotate=(--reporter=github-actions)
  run $pnpm exec vitest run "--shard=$1/$LANES" --exclude "$AUDIT" --reporter=default ${annotate[@]+"${annotate[@]}"} --reporter=json "--outputFile.json=$report" && return 0
  files="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")),p=require("path");console.log(r.testResults.filter(f=>f.status!=="passed").map(f=>p.relative(process.cwd(),f.name)).join("\n"))' "$report")" || return 1
  [ -n "$files" ] && [ "$(wc -l <<<"$files")" -le 3 ] || return 1
  echo "candidate-suite: once more, alone: $(tr '\n' ' ' <<<"$files")" >&2
  # shellcheck disable=SC2086
  run $pnpm exec vitest run $files --maxWorkers=1 || return 1
  echo "candidate-suite: UNSTABLE (failed, then passed alone): $(tr '\n' ' ' <<<"$files")" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::warning::Unstable tests (failed once, passed alone): $(tr '\n' ' ' <<<"$files")"
}
audit(){
  scheme_ok "$1"; lane_ok "$2"; need_chrome
  run "UI_AUDIT_DIR=$3" UI_AUDIT_SHOTS=0 "UI_AUDIT_SCHEME=$1" "UI_AUDIT_PART=$2/$LANES" UI_AUDIT_COLLECT=1 $pnpm exec vitest run "$AUDIT" || return # "full" runs steps where set -e is off
  [ "$dry" = 1 ] || [ -s "$3/report.json" ] || die "the audit wrote no report in $3"
}
compare(){
  scheme_ok "$1"
  local parts="$2-1" lane
  for ((lane=2; lane<=LANES; lane++)); do parts="$parts,$2-$lane"; done
  run "UI_AUDIT_DIR=$3" "UI_AUDIT_SCHEME=$1" "UI_AUDIT_MERGE=$parts" $pnpm exec vitest run "$AUDIT" || return
  [ "$dry" = 1 ] || [ -s "$3/report.json" ] || die "the comparison wrote no report in $3"
}

full_here(){ # <reports dir>
  local failed=() lane scheme out="$1"
  step(){ echo "candidate-suite: ▶ $*" >&2; ( "$@" ) || { failed+=("$*"); echo "candidate-suite: ✗ $*" >&2; }; }
  step typecheck
  step build
  for ((lane=1; lane<=LANES; lane++)); do
    step verify $lane
    for scheme in light dark; do step audit $scheme $lane "$out/$scheme-$lane"; done
  done
  for scheme in light dark; do step compare $scheme "$out/$scheme" "$out/compare-$scheme"; done
  if [ ${#failed[@]} -gt 0 ]; then printf 'candidate-suite: FAILED: %s\n' "${failed[@]}" >&2; return 1; fi
  echo "candidate-suite: all checks passed" >&2
}

# The workflow runs Node 24.22.1 and AgentOS refuses an older one; a login shell may find another first. Takes the AgentOS runtime's.
node_ok(){ "$1" -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(a===24&&(b>22||b===22&&c>=1)?0:1)' >/dev/null 2>&1; }
need_node(){
  local bin
  node_ok node && return
  for bin in "$HOME/Library/Application Support/AgentOS/runtime/node"/*/bin; do
    node_ok "$bin/node" && { export PATH="$bin:$PATH"; pnpm="corepack pnpm"; return; }
  done
  die "full needs Node 24.22.1 or later of the 24 line (as on GitHub), found $(node -v 2>/dev/null || echo none)"
}

full(){
  if [ "${1:-}" = --dry-run ]; then dry=1; full_here /reports; return; fi
  need_node
  need_chrome
  # A copy linked to another checkout's node_modules would test that checkout's workspace packages.
  [ -d "$root/node_modules" ] && [ ! -L "$root/node_modules" ] || die "full needs a real node_modules directory in $root"
  local work status=0
  work="$(mktemp -d "$HOME/agentos-suite.XXXXXX")"
  trap "rm -rf '$work'" EXIT
  # Like a fresh checkout: sources only, no .build helpers or web build. node_modules is cloned (APFS), links kept as links.
  mkdir "$work/tree" "$work/reports"
  (cd "$root" && COPYFILE_DISABLE=1 tar -cf - --exclude node_modules --exclude .build --exclude dist --exclude target --exclude .git --exclude .agentos .) | tar -xf - -C "$work/tree"
  local modules
  while IFS= read -r modules; do cp -cRP "$root/$modules" "$work/tree/$modules"; done < <(cd "$root" && find node_modules apps/*/node_modules packages/*/node_modules -maxdepth 0 2>/dev/null)
  (cd "$work/tree" && CI=true bash scripts/candidate-suite.sh full-here "$work/reports") || status=$?
  # Keep the audit reports of a failed run: they say which window is wrong.
  if [ $status != 0 ]; then rm -rf "$HOME/agentos-suite-reports"; mv "$work/reports" "$HOME/agentos-suite-reports"; echo "candidate-suite: audit reports: $HOME/agentos-suite-reports" >&2; fi
  return $status
}

cmd="${1:-}"; [ $# -gt 0 ] && shift
cd "$root"
case "$cmd" in
  typecheck) typecheck;; build) build;;
  verify) [ $# = 1 ] || die "verify LANE"; verify "$@";;
  audit) [ $# = 3 ] || die "audit SCHEME LANE DIR"; audit "$@";;
  compare) [ $# = 3 ] || die "compare SCHEME PREFIX DIR"; compare "$@";;
  full) full "$@";;
  full-here) full_here "$@";;
  *) die "usage: full [--dry-run] | typecheck | build | verify LANE | audit SCHEME LANE DIR | compare SCHEME PREFIX DIR";;
esac
