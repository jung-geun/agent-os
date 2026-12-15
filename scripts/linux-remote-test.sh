#!/usr/bin/env bash
# Tests the Linux edition on a real remote Linux server (x86_64 or aarch64; Fedora, Ubuntu, Debian) over SSH.
#
#   scripts/linux-remote-test.sh --host HOST [--user USER] [--key FILE] [--port N] [--ssh-config FILE]
#                                [--home REMOTE_PATH] [--dest REMOTE_PATH] [--vault REMOTE_PATH]
#                                [--vendor DIR] [--check-only] [--no-install-packages] [--service]
#                                [--skip-sync] [--keep-running] [--cleanup] [--out DIR]
#
# Steps (each is reported PASS/FAIL/SKIP in the summary, the exit code is 0 only when none failed):
#   1 ssh       connect, read the architecture and /etc/os-release (Fedora/Ubuntu/Debian family), sudo mode, installed tools
#   2 packages  missing base packages (git curl rsync python3 gcc/make xz tar): installed with `sudo -n` when that works without a
#               password, otherwise the exact command is printed and the run stops (exit 3). Node 24 needs no sudo: the official tarball
#               is unpacked into ~/.local/share/agentos-node when the server has no Node 24.22.1+.
#   3 sync      rsync this tree to DEST (node_modules, .build, target, .git and built dist are excluded, vendor/ is included;
#               a missing vendor/ is taken from --vendor / $AGENTOS_VENDOR_DIR / ~/code/agent-os/vendor)
#   4 install   DEST/scripts/install-linux.sh --home HOME --vault VAULT (--no-service unless --service)
#   4b ports    ports AgentOS wants (control, mem0, gateway; 4310/18888/17671) that another process already holds on the server are
#               moved to free ones in this test home's private config (e.g. a second AgentOS on the same machine)
#   5 up        agent-os up --home HOME (on failure the server's private/*.log tails are saved to remote-logs.log)
#   6 ready     GET http://127.0.0.1:<controlPort>/health/ready on the server until it answers 200 (up to 3 min)
#   7 doctor    agentos doctor --home HOME (its JSON is kept in the log; problems are shown, not failed)
#   8 down      agent-os down --home HOME (skipped with --keep-running)
# --check-only stops after step 2 without changing anything on the server. --cleanup deletes HOME and VAULT on the server at the end.
# Defaults: HOME=~/.local/share/agentos-remote-test  DEST=~/agentos-remote-src  VAULT=~/agentos-remote-vault (remote paths, ~ is the
# remote user's home). Logs of every step: --out (default /tmp/linux-remote-test/<host>-<time>/).
#   OpenStack VM:  scripts/linux-remote-test.sh --host 203.0.113.7 --user ubuntu --key ~/.ssh/my-openstack-key.pem
#   Local VM dev:  scripts/linux-remote-test.sh --host agentos-vm-dev --ssh-config "$HOME/Library/Application Support/AgentOS/vm/linux/dev/ssh/config"
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST=""; USER_=""; KEY=""; PORT=""; SSH_CONFIG=""; RHOME=""; DEST=""; VAULT=""; VENDOR="${AGENTOS_VENDOR_DIR:-$HOME/code/agent-os/vendor}"
CHECK_ONLY=0; INSTALL_PKGS=1; SERVICE=0; SKIP_SYNC=0; KEEP=0; CLEANUP=0; OUT=""; NODE_VERSION="${NODE_VERSION:-24.22.1}"
die() { echo "linux-remote-test: $*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --host) [ $# -ge 2 ] || die "--host needs a value"; HOST="$2"; shift 2 ;;
    --user) [ $# -ge 2 ] || die "--user needs a value"; USER_="$2"; shift 2 ;;
    --key) [ $# -ge 2 ] || die "--key needs a value"; KEY="$2"; shift 2 ;;
    --port) [ $# -ge 2 ] || die "--port needs a value"; PORT="$2"; shift 2 ;;
    --ssh-config) [ $# -ge 2 ] || die "--ssh-config needs a value"; SSH_CONFIG="$2"; shift 2 ;;
    --home) [ $# -ge 2 ] || die "--home needs a value"; RHOME="$2"; shift 2 ;;
    --dest) [ $# -ge 2 ] || die "--dest needs a value"; DEST="$2"; shift 2 ;;
    --vault) [ $# -ge 2 ] || die "--vault needs a value"; VAULT="$2"; shift 2 ;;
    --vendor) [ $# -ge 2 ] || die "--vendor needs a value"; VENDOR="$2"; shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out needs a value"; OUT="$2"; shift 2 ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --no-install-packages) INSTALL_PKGS=0; shift ;;
    --service) SERVICE=1; shift ;;
    --skip-sync) SKIP_SYNC=1; shift ;;
    --keep-running) KEEP=1; shift ;;
    --cleanup) CLEANUP=1; shift ;;
    -h|--help) sed -n 2,30p "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[ -n "$HOST" ] || die "--host is required (see --help)"
[ -z "$KEY" ] || [ -f "$KEY" ] || die "key file not found: $KEY"
[ -z "$SSH_CONFIG" ] || [ -f "$SSH_CONFIG" ] || die "ssh config not found: $SSH_CONFIG"
for path in "$RHOME" "$DEST" "$VAULT"; do case "$path" in ""|/*|"~"|"~/"*|'$HOME'|'$HOME/'*) ;; *) die "remote paths must be absolute or start with ~/ (got $path)" ;; esac; done
RHOME="${RHOME:-~/.local/share/agentos-remote-test}"; DEST="${DEST:-~/agentos-remote-src}"; VAULT="${VAULT:-~/agentos-remote-vault}"
OUT="${OUT:-/tmp/linux-remote-test/${HOST//[^A-Za-z0-9._-]/_}-$(date +%Y%m%d-%H%M%S)}"; mkdir -p "$OUT"

SSH_ARGS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
[ -z "$SSH_CONFIG" ] || SSH_ARGS=(-F "$SSH_CONFIG" "${SSH_ARGS[@]}")
[ -z "$KEY" ] || SSH_ARGS+=(-i "$KEY" -o IdentitiesOnly=yes)
[ -z "$PORT" ] || SSH_ARGS+=(-p "$PORT")
# An unknown host key is recorded on first contact (accept-new) but a changed one is refused. A config file may set its own policy.
[ -n "$SSH_CONFIG" ] || SSH_ARGS+=(-o StrictHostKeyChecking=accept-new)
TARGET="${USER_:+$USER_@}$HOST"
rsh() { ssh "${SSH_ARGS[@]}" "$TARGET" "$@"; }

declare -a STEPS=() RESULTS=()
FAILED=0
record() { STEPS+=("$1"); RESULTS+=("$2"); [ "${2%%:*}" != FAIL ] || FAILED=1; printf '%-9s %s\n' "$1" "$2"; }
summary() {
  echo; echo "== summary ($TARGET, logs in $OUT)"
  local i; for i in "${!STEPS[@]}"; do printf '  %-9s %s\n' "${STEPS[$i]}" "${RESULTS[$i]}"; done
  if [ "$FAILED" = 0 ]; then echo "RESULT: ok"; else echo "RESULT: FAILED"; fi
}
finish() { summary; exit "${1:-$FAILED}"; }

# Remote shell prelude: the paths with ~ expanded on the server and the Node found or installed in step 2.
prelude() {
  printf 'expand() { case "$1" in "~") echo "$HOME" ;; "~/"*) echo "$HOME/${1#\\~/}" ;; *) echo "$1" ;; esac; }\n'
  printf 'RHOME=$(expand %q); DEST=$(expand %q); VAULT=$(expand %q); NODE_VERSION=%q\n' "$RHOME" "$DEST" "$VAULT" "$NODE_VERSION"
  printf 'NODE_DIR="$HOME/.local/share/agentos-node/v$NODE_VERSION"; [ -x "$NODE_DIR/bin/node" ] && export PATH="$NODE_DIR/bin:$PATH"\n'
}
run_remote() { # name, script body (stdin of bash -s on the server); output to $OUT/<name>.log
  local name="$1" body="$2"
  { prelude; printf '%s\n' "$body"; } | rsh bash -s > "$OUT/$name.log" 2>&1
}

# ---- 1. ssh + facts -------------------------------------------------------------------------
PROBE='
echo "arch=$(uname -m)"; echo "kernel=$(uname -s)"
if [ -r /etc/os-release ]; then . /etc/os-release; echo "os_id=${ID:-?}"; echo "os_like=${ID_LIKE:-}"; echo "os_name=${PRETTY_NAME:-?}"; else echo "os_id=?"; fi
echo "user=$(id -un)"; echo "uid=$(id -u)"
if [ "$(id -u)" = 0 ]; then echo "sudo=root"; elif ! command -v sudo >/dev/null 2>&1; then echo "sudo=none"; elif sudo -n true >/dev/null 2>&1; then echo "sudo=nopass"; else echo "sudo=password"; fi
for c in git curl rsync python3 cc make xz tar corepack; do command -v $c >/dev/null 2>&1 || echo "missing=$c"; done
if command -v node >/dev/null 2>&1; then echo "node=$(node -p process.versions.node 2>/dev/null)"; else echo "node="; fi
if [ -x "$HOME/.local/share/agentos-node/v$NODE_VERSION/bin/node" ]; then echo "node_private=$NODE_VERSION"; fi
{ [ -x "$HOME/.cargo/bin/cargo" ] || [ -x /usr/bin/cargo ]; } && echo "cargo=yes" || echo "cargo=no"
systemctl --user show-environment >/dev/null 2>&1 && echo "systemd_user=yes" || echo "systemd_user=no"
echo "mem_mb=$(awk "/MemTotal/ {print int(\$2/1024)}" /proc/meminfo 2>/dev/null)"; echo "disk_free_mb=$(df -Pm "$HOME" 2>/dev/null | awk "NR==2 {print \$4}")"
'
echo "== 1 ssh: $TARGET"
if ! { prelude; printf '%s\n' "$PROBE"; } | rsh bash -s > "$OUT/probe.log" 2>&1; then
  tail -n 5 "$OUT/probe.log"; record ssh "FAIL: cannot run commands over ssh (see $OUT/probe.log)"; finish 1
fi
fact() { sed -n "s/^$1=//p" "$OUT/probe.log" | head -n 1; }
ARCH=$(fact arch); KERNEL=$(fact kernel); OS_ID=$(fact os_id); OS_LIKE=$(fact os_like); OS_NAME=$(fact os_name); SUDO=$(fact sudo)
NODE_FOUND=$(fact node); NODE_PRIV=$(fact node_private); CARGO=$(fact cargo); SYSTEMD=$(fact systemd_user)
MISSING=$(sed -n 's/^missing=//p' "$OUT/probe.log" | tr '\n' ' ')
if [ "$KERNEL" != Linux ]; then record ssh "FAIL: the server is not Linux ($KERNEL)"; finish 1; fi
case " $OS_ID $OS_LIKE " in *" ubuntu "*|*" debian "*) FAMILY=apt ;; *" fedora "*|*" rhel "*|*" centos "*) FAMILY=dnf ;; *) FAMILY=unknown ;; esac
case "$ARCH" in x86_64|aarch64) ;; *) record ssh "FAIL: unsupported architecture $ARCH"; finish 1 ;; esac
[ "$(fact uid)" != 0 ] || { record ssh "FAIL: connected as root; AgentOS installs per user (use a normal account, e.g. --user ubuntu)"; finish 1; }
record ssh "PASS: $OS_NAME, $ARCH, user $(fact user), sudo=$SUDO, node=${NODE_FOUND:-none}${NODE_PRIV:+ (private $NODE_PRIV)}, cargo=$CARGO, systemd-user=$SYSTEMD, mem $(fact mem_mb) MB, disk free $(fact disk_free_mb) MB"
[ "$(fact mem_mb)" -ge 1800 ] 2>/dev/null || echo "note: less than 2 GB RAM; the web build or pnpm install may be killed"

# ---- 2. packages + node -----------------------------------------------------------------------
echo "== 2 packages"
need=()
for c in $MISSING; do
  case "$FAMILY:$c" in
    apt:git) need+=(git) ;; apt:curl) need+=(curl ca-certificates) ;; apt:rsync) need+=(rsync) ;; apt:python3) need+=(python3) ;;
    apt:cc|apt:make) need+=(build-essential) ;; apt:xz) need+=(xz-utils) ;; apt:tar) need+=(tar) ;;
    dnf:git) need+=(git) ;; dnf:curl) need+=(curl ca-certificates) ;; dnf:rsync) need+=(rsync) ;; dnf:python3) need+=(python3) ;;
    dnf:cc) need+=(gcc gcc-c++) ;; dnf:make) need+=(make) ;; dnf:xz) need+=(xz) ;; dnf:tar) need+=(tar) ;;
  esac
done
# corepack ships with Node (the private tarball has it); only a distro Node without corepack would need npm, which install-linux.sh explains.
if [ "$CARGO" != yes ]; then
  case "$FAMILY" in apt|dnf) echo "note: no cargo on the server: the Rust helpers (exec sandbox, host terminal) are skipped (optional: sudo $([ "$FAMILY" = apt ] && echo 'apt-get install -y cargo' || echo 'dnf install -y cargo'))" ;; esac
fi
if [ ${#need[@]} -gt 0 ]; then
  UNIQ=$(printf '%s\n' "${need[@]}" | sort -u | tr '\n' ' ')
  case "$FAMILY" in
    apt) CMD="sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y $UNIQ" ;;
    dnf) CMD="sudo dnf install -y $UNIQ" ;;
    *) CMD="" ;;
  esac
  if [ -z "$CMD" ]; then
    record packages "FAIL: unknown distribution ($OS_ID); install by hand: git curl rsync python3 a C compiler make xz tar"; finish 3
  fi
  if [ "$SUDO" = password ] || [ "$SUDO" = none ] || [ "$INSTALL_PKGS" = 0 ]; then
    echo "Missing on the server: $MISSING"
    echo "Run this on the server (sudo needs a password or is not allowed for non-interactive use here), then run this script again:"
    echo "  $CMD"
    record packages "STOP: missing ${UNIQ}— install them first (command above)"; finish 3
  fi
  [ "$CHECK_ONLY" = 0 ] || { echo "would run: $CMD"; record packages "CHECK: missing ${UNIQ}— would install with: $CMD"; }
  if [ "$CHECK_ONLY" = 0 ]; then
    if run_remote packages "set -e; $CMD"; then record packages "PASS: installed ${UNIQ}"; else tail -n 15 "$OUT/packages.log"; record packages "FAIL: $CMD (see $OUT/packages.log)"; finish 1; fi
  fi
else
  record packages "PASS: base packages present"
fi
NODE_OK=0
case "$NODE_FOUND" in 24.*) IFS=. read -r _ mi pa <<<"$NODE_FOUND"; if [ "$mi" -gt 22 ] || { [ "$mi" -eq 22 ] && [ "$pa" -ge 1 ]; }; then NODE_OK=1; fi ;; esac
if [ -n "$NODE_PRIV" ]; then NODE_OK=1; fi
if [ "$NODE_OK" = 1 ]; then
  record node "PASS: ${NODE_PRIV:-$NODE_FOUND}"
elif [ "$CHECK_ONLY" = 1 ]; then
  record node "CHECK: Node ${NODE_FOUND:-none}; would unpack the official $NODE_VERSION tarball into ~/.local/share/agentos-node"
else
  if run_remote node '
set -eu
case "$(uname -m)" in aarch64) na=arm64 ;; x86_64) na=x64 ;; *) echo unsupported; exit 1 ;; esac
base=https://nodejs.org/dist/v$NODE_VERSION; f=node-v$NODE_VERSION-linux-$na.tar.xz; tmp=$(mktemp -d)
curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"; curl -fsSL "$base/$f" -o "$tmp/$f"
(cd "$tmp" && grep " $f\$" SHASUMS256.txt | sha256sum -c -)
mkdir -p "$NODE_DIR"; tar -xJf "$tmp/$f" -C "$NODE_DIR" --strip-components=1; rm -rf "$tmp"
"$NODE_DIR/bin/node" --version'; then record node "PASS: installed Node $NODE_VERSION in ~/.local/share/agentos-node (checksum verified)"
  else tail -n 10 "$OUT/node.log"; record node "FAIL: could not install Node (see $OUT/node.log); install Node 24.22.1+ by hand"; finish 1; fi
fi
[ "$CHECK_ONLY" = 0 ] || finish 0

# ---- 3. sync ------------------------------------------------------------------------------------
echo "== 3 sync -> $DEST"
if [ "$SKIP_SYNC" = 1 ]; then record sync "SKIP: --skip-sync"
else
  RSYNC_RSH="ssh"; for a in "${SSH_ARGS[@]}"; do RSYNC_RSH="$RSYNC_RSH \"$a\""; done   # rsync -e understands double quotes (paths with spaces)
  EXCLUDES=(--exclude node_modules --exclude .build --exclude target --exclude .git --exclude '/apps/*/dist' --exclude '/.probe-tmp-*' --exclude '/.agentos-candidate.json' --exclude .DS_Store)
  command -v rsync >/dev/null 2>&1 || { record sync "FAIL: rsync is not installed on this machine"; finish 1; }
  run_remote mkdest 'mkdir -p "$DEST"' || { record sync "FAIL: cannot create $DEST (see $OUT/mkdest.log)"; finish 1; }
  rsync -a --delete --stats -e "$RSYNC_RSH" "${EXCLUDES[@]}" "$ROOT/" "$TARGET:$DEST/" >> "$OUT/sync.log" 2>&1; sync_rc=$?
  if [ "$sync_rc" = 0 ] && [ ! -d "$ROOT/vendor" ] && [ -d "$VENDOR" ]; then
    rsync -a -e "$RSYNC_RSH" "$VENDOR/" "$TARGET:$DEST/vendor/" >> "$OUT/sync.log" 2>&1; sync_rc=$?
  fi
  if [ "$sync_rc" = 0 ]; then record sync "PASS: $(sed -n 's/^Number of regular files transferred: //p;s/^Total transferred file size: //p' "$OUT/sync.log" | tr '\n' ' ')"; else tail -n 10 "$OUT/sync.log"; record sync "FAIL: rsync exit $sync_rc (see $OUT/sync.log)"; finish 1; fi
fi

# ---- 4. install -----------------------------------------------------------------------------------
echo "== 4 install (install-linux.sh, takes minutes)"
SVC_FLAG=$([ "$SERVICE" = 1 ] || echo --no-service)
if run_remote install "set -e; cd \"\$DEST\"; scripts/install-linux.sh --home \"\$RHOME\" --vault \"\$VAULT\" $SVC_FLAG"; then
  record install "PASS: install-linux.sh $SVC_FLAG (log $OUT/install.log)"
else tail -n 25 "$OUT/install.log"; record install "FAIL: install-linux.sh (see $OUT/install.log)"; finish 1; fi
grep -E "agentos-install: (cargo not found|no systemd|.*failed)" "$OUT/install.log" | head -n 5 || true

# ---- 4b. ports --------------------------------------------------------------------------------------
echo "== 4b ports"
if run_remote ports '
set -e; cd "$DEST"
cfg="$RHOME/private/config.json"
# A leftover instance of this test home (an earlier failed run) is stopped first: its ports would count as occupied and config needs it stopped.
node --import "$DEST/node_modules/tsx/dist/loader.mjs" "$DEST/scripts/agent-os.ts" down --home "$RHOME" --stop-active </dev/null >/dev/null 2>&1 || true
patch=$(umask 077; mktemp)
node -e "
const net=require(\"net\"),fs=require(\"fs\");
const cfg=JSON.parse(fs.readFileSync(process.argv[1],\"utf8\"));
const free=port=>new Promise(r=>{const s=net.createServer();s.once(\"error\",()=>r(false));s.listen(port,\"127.0.0.1\",()=>s.close(()=>r(true)));});
const any=()=>new Promise(r=>{const s=net.createServer();s.listen(0,\"127.0.0.1\",()=>{const p=s.address().port;s.close(()=>r(p));});});
(async()=>{const patch={},moved=[];
for(const key of [\"controlPort\",\"mem0Port\",\"gatewayPort\"]){if(!await free(cfg[key])){patch[key]=await any();moved.push(key+\" \"+cfg[key]+\" -> \"+patch[key]);}}
if(!await free(cfg.mainGatewayPort))console.log(\"warning: mainGatewayPort \"+cfg.mainGatewayPort+\" is occupied and cannot be changed; up may fail\");
fs.writeFileSync(process.argv[2],JSON.stringify(patch));console.log(moved.length?\"moved: \"+moved.join(\", \"):\"default ports are free\");})();
" "$cfg" "$patch"
if [ "$(cat "$patch")" != "{}" ]; then node --import "$DEST/node_modules/tsx/dist/loader.mjs" "$DEST/scripts/agent-os.ts" config --home "$RHOME" --config-file "$patch" >/dev/null; fi
rm -f "$patch"'; then record ports "PASS: $(grep -E '^(moved|default|warning)' "$OUT/ports.log" | tr '\n' ' ')"; else tail -n 10 "$OUT/ports.log"; record ports "FAIL: port check (see $OUT/ports.log)"; finish 1; fi

# ---- 5-8. up / ready / doctor / down -------------------------------------------------------------
AOS='node --import "$DEST/node_modules/tsx/dist/loader.mjs" "$DEST/scripts/agent-os.ts"'
AGENTOS='node --import "$DEST/node_modules/tsx/dist/loader.mjs" "$DEST/scripts/agentos.ts"'
echo "== 5 up (umask 077 like the systemd unit: UMask=0077)"
if run_remote up "set -e; umask 077; cd \"\$DEST\"; $AOS up --home \"\$RHOME\""; then record up "PASS: agent-os up"; else
  tail -n 15 "$OUT/up.log"; record up "FAIL: agent-os up (see $OUT/up.log)"
  run_remote remote-logs 'for f in "$RHOME"/private/*.log; do echo "=== $f"; tail -n 30 "$f"; done' || true; echo "server logs: $OUT/remote-logs.log"; finish 1; fi
echo "== 6 ready"
if run_remote ready '
cd "$DEST"
port=$(node -p "JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).controlPort" "$RHOME/private/config.json")
echo "controlPort=$port"
for i in $(seq 1 90); do
  code=$(curl -s -o /tmp/agentos-ready.$$ -w "%{http_code}" "http://127.0.0.1:$port/health/ready" 2>/dev/null || true)
  if [ "$code" = 200 ]; then echo "ready after ~$((i*2))s: $(cat /tmp/agentos-ready.$$)"; rm -f /tmp/agentos-ready.$$; exit 0; fi
  sleep 2
done
echo "not ready after 180s (last HTTP $code)"; exit 1'; then record ready "PASS: $(tail -n 1 "$OUT/ready.log")"; else tail -n 5 "$OUT/ready.log"; record ready "FAIL: /health/ready did not answer 200 (see $OUT/ready.log)"; fi
echo "== 7 doctor"
# doctor exits non-zero while it lists problems (no model, no Docker, no Chrome … on a bare server are normal): shown as WARN, not FAIL,
# unless it did not run at all.
run_remote doctor "cd \"\$DEST\"; $AGENTOS doctor --home \"\$RHOME\""; doctor_rc=$?
doctor_sum=$(grep -E "정상 [0-9]+" "$OUT/doctor.log" | head -n 1)
if [ -n "$doctor_sum" ]; then
  [ "$doctor_rc" = 0 ] && record doctor "PASS: $doctor_sum" || record doctor "WARN: $doctor_sum (details: $OUT/doctor.log)"
else tail -n 15 "$OUT/doctor.log"; record doctor "FAIL: doctor did not produce a report (see $OUT/doctor.log)"; fi
if [ "$KEEP" = 1 ]; then record down "SKIP: --keep-running (AgentOS is still running on the server)"
else
  echo "== 8 down"
  if run_remote down "cd \"\$DEST\"; $AOS down --home \"\$RHOME\" --stop-active < /dev/null"; then
    run_remote status "cd \"\$DEST\"; $AOS status --home \"\$RHOME\" || true"
    record down "PASS: agent-os down"
  else tail -n 10 "$OUT/down.log"; record down "FAIL: agent-os down (see $OUT/down.log)"; fi
fi
if [ "$CLEANUP" = 1 ]; then
  run_remote cleanup 'rm -rf "$RHOME" "$VAULT"' && record cleanup "PASS: removed $RHOME and $VAULT" || record cleanup "FAIL: could not remove (see $OUT/cleanup.log)"
fi
finish
