#!/usr/bin/env bash
# deploy-staging.sh — push this source tree to the staging (development) Mac and prove it runs there before the
# production Mac takes it. docs/staging.md has the whole picture; in short:
#
#   scripts/deploy-staging.sh [REMOTE] [SOURCE] [--tests "tests/integration/a.test.ts …"] [--no-rollback]
#                             [--remote-dir DIR] [--base DIR|none] [--health-timeout SEC] [--min-free-gb N]
#
#   --tests full  runs every candidate-ci check in the deployed tree (scripts/candidate-suite.sh; needs Google Chrome there; long)
#
#   REMOTE  ssh alias of the staging Mac (default dev-mac)          SOURCE  source tree (default: this script's checkout; or --source DIR)
#
# Without deploying (no ssh, nothing changed; used by scripts/promote.sh so both compute the hash with this same code):
#   --hash-only      print {"sourceHash":…,"filledFromBase":[…],"source":…} for SOURCE (+ --base fills) and exit
#   --export DIR     also write exactly the tree that a deploy would send into the empty or new DIR (refused if SOURCE
#                    changes while it is being written)
#
# What it does, in one ssh session (the tar stream is stdin, the remote half below is the command):
#   disk    refuse when the staging disk has less than --min-free-gb (default 20) GiB free; nothing is changed
#   receive unpack the tree into <dir>.new-<id>        (node_modules, dist, target, .build, .git, … are never sent)
#   install pnpm install --frozen-lockfile only when pnpm-lock.yaml differs from the running tree; otherwise the running
#           tree's node_modules is cloned (APFS clone, no extra space)
#   build   web build (always); Rust helpers (host-bridge, host-pty, metrics) and the VZ runners only when their sources
#           (infra/host-tools, infra/vz, scripts/build-*.ts) changed; otherwise the built .build/ binaries are cloned
#   stop    agent-os down with the running (old) code — refuses on active work, nothing is swapped then
#   swap    <dir> → <dir>.prev (the one kept previous version), <dir>.new-<id> → <dir>
#   start   launchctl kickstart -k the LaunchAgent (new supervisor code) and agent-os up
#   health  wait for 200 from http://127.0.0.1:4310/health/ready (default at most 180 s)
#   tests   optional: pnpm exec vitest run <files> in the deployed tree
# Any failure after the swap puts <dir>.prev back (the broken tree is kept as <dir>.failed), restarts and re-checks health,
# unless --no-rollback. The last line on stdout is one JSON object (keep it: scripts/promote.sh push --staging-result needs it);
# progress goes to stderr. Exit 0 only when ok.
#
# Never touches the machine it runs on except for reading SOURCE (and --base). No secrets are sent or printed.
# DEPLOY_STAGING_LOCAL=1 runs the remote half with a local bash instead of ssh (tests/integration/deploy-staging.test.ts);
# then STAGING_* variables (see the remote half) may replace pnpm, the service stop/start and the health URL.
set -euo pipefail

usage(){ sed -n '2,39p' "$0" | sed 's/^# \{0,1\}//'; }

script_dir="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
remote="dev-mac"; source_dir="$(cd -P "$script_dir/.." && pwd)"; tests=""; rollback=1
remote_dir="code/agent-os-dev"; base_dir="$HOME/code/agent-os"; health_timeout=180; min_free_gb=20
positional=(); source_opt=""; only=""; export_dir=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tests) tests="${2:?--tests needs a value}"; shift 2;;
    --no-rollback) rollback=0; shift;;
    --remote-dir) remote_dir="${2:?}"; shift 2;;
    --base) base_dir="${2:?}"; shift 2;;
    --health-timeout) health_timeout="${2:?}"; shift 2;;
    --min-free-gb) min_free_gb="${2:?}"; shift 2;;
    --source) source_opt="${2:?--source needs a directory}"; shift 2;;
    --hash-only) only=hash; shift;;
    --export) only=export; export_dir="${2:?--export needs a directory}"; shift 2;;
    -h|--help) usage; exit 0;;
    --*) echo "deploy-staging: unknown option $1" >&2; exit 2;;
    *) positional+=("$1"); shift;;
  esac
done
[ "${#positional[@]}" -ge 1 ] && remote="${positional[0]}"
[ "${#positional[@]}" -ge 2 ] && source_dir="$(cd -P "${positional[1]}" && pwd)"
[ "${#positional[@]}" -gt 2 ] && { echo "deploy-staging: too many arguments" >&2; exit 2; }
[ -n "$source_opt" ] && source_dir="$(cd -P "$source_opt" && pwd)"
case "$health_timeout$min_free_gb" in *[!0-9]*) echo "deploy-staging: --health-timeout/--min-free-gb must be integers" >&2; exit 2;; esac
[ -f "$source_dir/package.json" ] && [ -f "$source_dir/pnpm-lock.yaml" ] || { echo "deploy-staging: $source_dir is not an AgentOS source tree" >&2; exit 2; }
local_mode=0; [ -z "$only" ] && [ "${DEPLOY_STAGING_LOCAL:-}" = 1 ] && local_mode=1 && remote="local"
if [ $local_mode = 1 ]; then
  # Local mode runs on THIS machine: never let it reach the real LaunchAgent, the real port or a home-relative directory.
  case "$remote_dir" in /*) ;; *) echo "deploy-staging: DEPLOY_STAGING_LOCAL=1 needs an absolute --remote-dir" >&2; exit 2;; esac
  for required in STAGING_SERVICE_STOP STAGING_SERVICE_START STAGING_HEALTH_URL STAGING_PNPM; do
    [ -n "${!required:-}" ] || { echo "deploy-staging: DEPLOY_STAGING_LOCAL=1 needs $required (the local mode never touches real services)" >&2; exit 2; }
  done
fi

log(){ printf '[deploy-staging %s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
json_str(){ local s="${1-}"; s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="$(printf '%s' "$s" | tr '\n\r\t' '   ' | tr -d '\000-\037')"; printf '"%s"' "$s"; }

# Never sent: dependencies, build output, VCS, local state. Same list for the tar and for the source hash.
excludes=(node_modules dist target .git .build .qa .private .verification .DS_Store '*.tsbuildinfo' .agentos-candidate.json '.probe-tmp-*' .env '.env.*' '.agentos')
# Files a working copy may lack but the lockfile/build (vendor, cargo config) or the repository (.gitignore, .dockerignore: without
# them a promoted tree would delete them from the dev branch) needs; taken from --base only when SOURCE has none of them.
fill_candidates=(vendor infra/host-tools/.cargo/config.toml .gitignore .dockerignore)
fills=()
if [ "$base_dir" != none ] && [ -d "$base_dir" ]; then
  for item in "${fill_candidates[@]}"; do [ ! -e "$source_dir/$item" ] && [ -e "$base_dir/$item" ] && fills+=("$item"); done
fi

find_prune=(); for pattern in "${excludes[@]}"; do find_prune+=(-name "$pattern" -o); done; unset 'find_prune[${#find_prune[@]}-1]'
list_hashes(){ # <dir> [paths…] → "sha256  ./path" lines, sorted, excluded names pruned
  local dir="$1"; shift; local start=(.); [ $# -gt 0 ] && start=("$@")
  (cd "$dir" && find "${start[@]}" \( "${find_prune[@]}" \) -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256)
}
started=$SECONDS
target=" → $remote:$remote_dir"; [ -n "$only" ] && target=" (--$only, no deploy)"
log "source $source_dir$target${fills[*]:+ (from base $base_dir: ${fills[*]})}"
compute_hash(){ { list_hashes "$source_dir"; [ "${#fills[@]}" -gt 0 ] && list_hashes "$base_dir" "${fills[@]}"; true; } | shasum -a 256 | cut -c1-64; }
source_hash="$(compute_hash)"

tar_excludes=(); for pattern in "${excludes[@]}"; do tar_excludes+=(--exclude "$pattern"); done
make_tar(){
  local parts=(-C "$source_dir" .); [ "${#fills[@]}" -gt 0 ] && parts+=(-C "$base_dir" "${fills[@]}")
  COPYFILE_DISABLE=1 tar -cf - "${tar_excludes[@]}" "${parts[@]}" | gzip -1
}

if [ -n "$only" ]; then
  fills_json=""; for item in ${fills[@]+"${fills[@]}"}; do fills_json+="${fills_json:+,}$(json_str "$item")"; done
  if [ "$only" = export ]; then
    if [ -e "$export_dir" ] && [ -n "$(ls -A "$export_dir" 2>/dev/null)" ]; then echo "deploy-staging: --export $export_dir is not empty" >&2; exit 2; fi
    mkdir -p "$export_dir"
    make_tar | tar -xzf - -C "$export_dir"
    # The tree must be the one that was hashed: a file changed meanwhile makes the export worthless.
    [ "$(compute_hash)" = "$source_hash" ] || { echo "deploy-staging: $source_dir changed while it was exported; try again" >&2; exit 3; }
    log "exported to $export_dir"
  fi
  printf '{"sourceHash":%s,"filledFromBase":[%s],"source":%s}\n' "$(json_str "$source_hash")" "$fills_json" "$(json_str "$source_dir")"
  exit 0
fi
deploy_id="$(date +%Y%m%d%H%M%S)-$$"
log "source hash ${source_hash:0:12}, deploy id $deploy_id"
read -r -d '' REMOTE_SCRIPT <<'REMOTE' || true
set -uo pipefail
exec 3>&1 1>&2
emit(){ printf '@@%s=%s\n' "$1" "$2" >&3; }
log(){ printf '[staging %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
DIR="$1"; ID="$2"; SRC_HASH="$3"; TESTS="$4"; ROLLBACK="$5"; TIMEOUT="$6"; MIN_FREE="$7"
case "$DIR" in /*) ;; *) DIR="$HOME/$DIR";; esac
NEW="$DIR.new-$ID"; PREV="$DIR.prev"; FAILED="$DIR.failed"; LOCK="$DIR.deploy-lock"
AOS_HOME="${STAGING_AGENTOS_HOME:-$HOME/Library/Application Support/AgentOS}"
NODE_BIN="${STAGING_NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then for d in "$AOS_HOME"/runtime/node/node-v24.*/bin; do [ -x "$d/node" ] && NODE_BIN="$d"; done; fi
export PATH="${NODE_BIN:+$NODE_BIN:}/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
export COREPACK_HOME="${COREPACK_HOME:-$AOS_HOME/runtime/corepack}" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Same as the staging LaunchAgent: no OpenShell sandbox gateway (docs/staging.md).
export AGENT_OS_SANDBOX_GATEWAY="${STAGING_SANDBOX_GATEWAY:-off}"
PNPM="${STAGING_PNPM:-corepack pnpm}"; LABEL="${STAGING_LAUNCHD_LABEL:-ai.agent-os.control}"
HEALTH_URL="${STAGING_HEALTH_URL:-http://127.0.0.1:4310/health/ready}"
failed_stage=""; error=""; swapped=0

clone(){ # clone a directory tree (APFS clonefile on macOS) — same file modes, symlinks kept
  mkdir -p "$(dirname "$2")"
  if [ "$(uname)" = Darwin ]; then cp -cRp "$1" "$2"; else cp -a --reflink=auto "$1" "$2"; fi
}
tree_hash(){ # <root> <paths…>: hash of the files under the paths (missing paths count as empty)
  local root="$1"; shift; local p existing=()
  for p in "$@"; do [ -e "$root/$p" ] && existing+=("$p"); done
  [ "${#existing[@]}" -eq 0 ] && { echo none; return; }
  (cd "$root" && find "${existing[@]}" \( -name target -o -name node_modules -o -name .DS_Store \) -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256 | cut -c1-64)
}
RUST_INPUTS=(infra/disk-scan scripts/build-disk-scan.sh infra/host-tools scripts/build-cargo.ts scripts/build-host-bridge.ts scripts/build-host-pty.ts scripts/build-job-runner.ts scripts/build-supervisor.ts scripts/build-metrics.ts)
RUST_OUTPUTS=(.build/disk-scan .build/host-bridge .build/host-pty .build/job-runner .build/supervisor .build/metrics)
VZ_INPUTS=(infra/vz scripts/build-vz.ts); VZ_OUTPUTS=(.build/vz)
aos(){ (cd "$DIR" && node --import "$DIR/node_modules/tsx/dist/loader.mjs" "$DIR/scripts/agent-os.ts" "$@" </dev/null); }
agent_loaded(){ launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; }
agent_pid(){ launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | awk '$1=="pid" && $2=="=" {print $3; exit}'; }
local_guard(){ [ "${DEPLOY_STAGING_LOCAL:-}" = 1 ] && { echo "refused: local mode never uses launchctl/agent-os"; return 0; }; return 1; }
service_stop(){
  if [ -n "${STAGING_SERVICE_STOP:-}" ]; then (cd "$DIR" 2>/dev/null || cd "$(dirname "$DIR")"; eval "$STAGING_SERVICE_STOP"); return; fi
  local_guard && return 1
  [ -d "$DIR" ] || return 0
  if ! agent_loaded; then log "LaunchAgent $LABEL is not loaded; nothing to stop"; return 0; fi
  aos down >/dev/null
}
service_start(){
  if [ -n "${STAGING_SERVICE_START:-}" ]; then (cd "$DIR" 2>/dev/null || cd "$(dirname "$DIR")"; eval "$STAGING_SERVICE_START"); return; fi
  local_guard && return 1
  agent_loaded || { echo "LaunchAgent $LABEL is not loaded (install it once: docs/staging.md)"; return 1; }
  local old; old="$(agent_pid)"
  # New supervisor code: launchd restarts it; it stays paused (the operator 'down' above) until 'up'.
  launchctl kickstart -k "gui/$(id -u)/$LABEL" || return 1
  local record="$AOS_HOME/private/supervisor-process.json" pid="" i
  for i in $(seq 1 120); do
    pid="$(agent_pid)"
    if [ -n "$pid" ] && [ "$pid" != "$old" ] && grep -q "\"pid\":$pid[,}]" "$record" 2>/dev/null; then break; fi
    pid=""; sleep 0.5
  done
  [ -n "$pid" ] || { echo "new supervisor did not register within 60 s"; return 1; }
  aos up >/dev/null
}
health_wait(){ # → sets health=ready|failed, health_code
  local deadline=$((SECONDS + TIMEOUT)); health_code=000
  while [ $SECONDS -lt $deadline ]; do
    health_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
    [ "$health_code" = 200 ] && { health=ready; return 0; }
    sleep 1
  done
  health=failed; echo "no 200 from $HEALTH_URL within ${TIMEOUT} s (last HTTP code $health_code)"; return 1
}
STAGE_LOG="$(mktemp -t deploy-staging-stage.XXXXXX)"; trap 'rm -f "$STAGE_LOG"' EXIT
stage(){ # stage NAME command… — runs in this shell (stages set variables), times it, records the first failure
  local name="$1"; shift; local t=$SECONDS rc
  log "▶ $name"
  "$@" >"$STAGE_LOG" 2>&1; rc=$?
  tail -n 40 "$STAGE_LOG"
  # The names of failed tests are above the last lines of a long run.
  if [ $rc -ne 0 ]; then grep -aE "FAIL |[[:space:]]×[[:space:]]" "$STAGE_LOG" | sort -u | head -n 60 || true; fi
  emit "stage_$name" "$((SECONDS - t))"
  if [ $rc -ne 0 ]; then failed_stage="$name"; error="$(grep -v '^[[:space:]]*$' "$STAGE_LOG" | tail -n 3 | tr '\n' ' ' | cut -c1-400)"; [ -n "$error" ] || error="exit $rc"; log "✗ $name failed (exit $rc)"; fi
  return $rc
}

# One deploy at a time.
if ! mkdir "$LOCK" 2>/dev/null; then
  other="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then cat >/dev/null; emit failedStage lock; emit error "another deploy (pid $other) is running"; exit 1; fi
  rm -rf "$LOCK"; mkdir "$LOCK"
fi
echo $$ > "$LOCK/pid"; trap 'rm -rf "$LOCK"; rm -f "$STAGE_LOG"' EXIT
for stale in "$DIR".new-*; do [ -d "$stale" ] && [ "$stale" != "$NEW" ] && rm -rf "$stale"; done

previous_hash="$( [ -f "$DIR/.staging-deploy.json" ] && sed -n 's/.*"sourceHash":"\([0-9a-f]*\)".*/\1/p' "$DIR/.staging-deploy.json" || true)"
emit previousHash "${previous_hash:-unknown}"

check_disk(){
  local free; free="$(df -k "$(dirname "$DIR")" | awk 'NR==2 {print int($4/1048576)}')"; emit freeGb "$free"
  [ "$free" -ge "$MIN_FREE" ] || { echo "only ${free} GiB free on the staging disk (minimum ${MIN_FREE})"; return 1; }
}
receive(){ mkdir -p "$NEW" && tar -xzf - -C "$NEW"; }
install_deps(){
  if [ -d "$DIR/node_modules" ] && [ -f "$DIR/pnpm-lock.yaml" ] && cmp -s "$DIR/pnpm-lock.yaml" "$NEW/pnpm-lock.yaml"; then
    emit install cloned; clone "$DIR/node_modules" "$NEW/node_modules"
    local nested; while IFS= read -r nested; do clone "$DIR/$nested" "$NEW/$nested"; done < <(cd "$DIR" && find apps packages -mindepth 2 -maxdepth 2 -name node_modules -type d 2>/dev/null)
  else
    emit install ran; (cd "$NEW" && $PNPM install --frozen-lockfile)
  fi
}
helpers_group(){ # NAME "inputs" "outputs" scripts…
  local name="$1" inputs=($2) outputs=($3); shift 3; local o have=1
  for o in "${outputs[@]}"; do [ -e "$DIR/$o" ] || have=0; done
  if [ $have = 1 ] && [ "$(tree_hash "$DIR" "${inputs[@]}")" = "$(tree_hash "$NEW" "${inputs[@]}")" ]; then
    emit "helpers_$name" cloned; for o in "${outputs[@]}"; do clone "$DIR/$o" "$NEW/$o"; done; return 0
  fi
  emit "helpers_$name" rebuilt
  # Incremental Rust build: start from the running tree's cargo target directory.
  [ "$name" = rust ] && [ -d "$DIR/infra/host-tools/target" ] && [ ! -e "$NEW/infra/host-tools/target" ] && clone "$DIR/infra/host-tools/target" "$NEW/infra/host-tools/target"
  local s; for s in "$@"; do (cd "$NEW" && $PNPM run "$s") || return 1; done
}
build(){
  (cd "$NEW" && $PNPM run build:web) || return 1
  helpers_group rust "${RUST_INPUTS[*]}" "${RUST_OUTPUTS[*]}" host-bridge:build host-pty:build job-runner:build supervisor:build metrics:build disk-scan:build || return 1
  helpers_group vz "${VZ_INPUTS[*]}" "${VZ_OUTPUTS[*]}" vz:build || return 1
}
swap(){
  if [ -d "$DIR" ]; then rm -rf "$PREV"; mv "$DIR" "$PREV"; fi
  mv "$NEW" "$DIR" && swapped=1
  printf '{"sourceHash":"%s","deployId":"%s","deployedAt":"%s"}\n' "$SRC_HASH" "$ID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DIR/.staging-deploy.json"
}
# "full": every candidate-ci check (scripts/candidate-suite.sh), otherwise a list of vitest files.
run_tests(){ (cd "$DIR" && if [ "$TESTS" = full ]; then CANDIDATE_PNPM="$PNPM" bash scripts/candidate-suite.sh full; else $PNPM exec vitest run $TESTS; fi); }

health=not_checked; health_code=""; tests_state=not_run; rolled_back=0
if stage disk check_disk && stage receive receive && stage install install_deps && stage build build; then
  if ! stage stop service_stop; then
    log "stop refused; resuming the running version"; [ -z "${STAGING_SERVICE_STOP:-}" ] && [ "${DEPLOY_STAGING_LOCAL:-}" != 1 ] && agent_loaded && aos up >/dev/null 2>&1
    rm -rf "$NEW"
  elif stage swap swap && stage start service_start && stage health health_wait; then
    if [ -n "$TESTS" ]; then if stage tests run_tests; then tests_state=passed; else tests_state=failed; fi; fi
  fi
else
  [ "$failed_stage" = receive ] || cat >/dev/null  # drain the stream when we stopped before reading it
  rm -rf "$NEW"
fi
[ "$failed_stage" = start ] && [ "$health" = not_checked ] && health=failed
emit health "$health"; emit healthCode "$health_code"; emit tests "$tests_state"

if [ -n "$failed_stage" ] && [ $swapped = 1 ]; then
  if [ "$ROLLBACK" = 1 ] && [ -d "$PREV" ]; then
    log "rolling back to the previous version"
    rm -rf "$FAILED"; mv "$DIR" "$FAILED"; mv "$PREV" "$DIR"
    # The restored (known good) code stops whatever the failed version left running, then starts again.
    service_stop >/dev/null 2>&1 || log "stop during rollback failed; restarting anyway"
    rb_health=failed
    if service_start; then health_wait && rb_health=ready; fi
    rolled_back=1; emit rollbackHealth "$rb_health"
  elif [ "$ROLLBACK" = 1 ]; then log "no rollback: there is no previous version ($PREV)"
  else log "no rollback: disabled by --no-rollback"
  fi
fi
emit rolledBack "$rolled_back"; emit failedStage "$failed_stage"; emit error "$error"
[ -z "$failed_stage" ]
REMOTE

remote_args=("$remote_dir" "$deploy_id" "$source_hash" "$tests" "$rollback" "$health_timeout" "$min_free_gb")
output_file="$(mktemp -t deploy-staging.XXXXXX)"; trap 'rm -f "$output_file"' EXIT
set +e
if [ $local_mode = 1 ]; then
  make_tar | bash -c "$REMOTE_SCRIPT" deploy-staging "${remote_args[@]}" > "$output_file"
else
  remote_command="bash -c $(printf '%q' "$REMOTE_SCRIPT") deploy-staging$(printf ' %q' "${remote_args[@]}")"
  make_tar | ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 "$remote" "$remote_command" > "$output_file"
fi
status=$?
set -e

value(){ sed -n "s/^@@$1=//p" "$output_file" | tail -n 1; }
stages=""; while IFS='=' read -r key seconds; do key="${key#@@stage_}"; stages+="${stages:+,}\"$key\":${seconds:-0}"; done < <(grep '^@@stage_' "$output_file" || true)
failed="$(value failedStage)"; err="$(value error)"
if [ $status -ne 0 ] && [ -z "$failed" ]; then failed="transport"; [ -n "$err" ] || err="remote exited $status before reporting (ssh $remote)"; fi
ok=false; [ $status -eq 0 ] && [ -z "$failed" ] && ok=true
num(){ case "$1" in ''|*[!0-9]*) printf null;; *) printf '%d' "$((10#$1))";; esac; }
fills_json=""; for item in ${fills[@]+"${fills[@]}"}; do fills_json+="${fills_json:+,}$(json_str "$item")"; done
rb="$(value rollbackHealth)"
printf '{"ok":%s,"remote":%s,"dir":%s,"at":%s,"sourceHash":%s,"previousHash":%s,"filledFromBase":[%s],"durationSec":%s,"stages":{%s},"install":%s,"helpers":{"rust":%s,"vz":%s},"health":%s,"healthCode":%s,"tests":%s,"testSpec":%s,"failedStage":%s,"error":%s,"rolledBack":%s,"rollbackHealth":%s,"freeGb":%s}\n' \
  "$ok" "$(json_str "$remote")" "$(json_str "$remote_dir")" "$(json_str "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" "$(json_str "$source_hash")" "$(json_str "$(value previousHash)")" "$fills_json" \
  "$((SECONDS - started))" "$stages" "$(json_str "$(value install)")" "$(json_str "$(value helpers_rust)")" "$(json_str "$(value helpers_vz)")" \
  "$(json_str "$(value health)")" "$(num "$(value healthCode)")" "$(json_str "$(value tests)")" "$(json_str "$tests")" \
  "$( [ -n "$failed" ] && json_str "$failed" || printf null)" "$( [ -n "$err" ] && json_str "$err" || printf null)" \
  "$( [ "$(value rolledBack)" = 1 ] && printf true || printf false)" "$( [ -n "$rb" ] && json_str "$rb" || printf null)" "$(num "$(value freeGb)")"
[ "$ok" = true ]
