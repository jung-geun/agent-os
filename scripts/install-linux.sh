#!/usr/bin/env bash
# Installs AgentOS from this checkout on Linux (Fedora, Ubuntu 24.04, Debian 12; aarch64 or x86_64) as the current user. Safe to run again.
#
#   scripts/install-linux.sh [--home PATH] [--vault PATH] [--no-service] [--skip-build] [--skip-helpers]
#
#   1. checks Node 24.22.1+ (24.x) — install it first, e.g. Fedora: sudo dnf install nodejs24; Ubuntu/Debian: NodeSource
#      (curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs) or the official tarball
#      (nodejs.org/dist, linux-x64 or linux-arm64); or nvm/fnm/volta. The messages below name the commands of the detected distribution.
#   2. pnpm through corepack (the version pinned in package.json packageManager), then pnpm install --frozen-lockfile
#   3. builds the web console (pnpm build:web), then — when cargo 1.78+ is installed (~/.cargo/bin, /usr/bin/cargo or Ubuntu's
#      /usr/bin/cargo-1.NN) — the Rust helpers (exec sandbox, host PTY, host bridge; no crates, built for this machine's architecture).
#      The host bridge is required (Control does not start without it): without cargo the installer stops here with the install command.
#   4. with --vault and no configuration yet: pnpm agent-os setup --home HOME --vault VAULT
#   5. registers the supervisor as the systemd user unit ~/.config/systemd/user/agentos.service (pnpm agent-os install-service)
#      when the home is set up and a systemd user manager is reachable; tells how to keep it running without a login (linger)
#   6. runs agentos doctor (the result is shown; problems there do not fail the installation)
#
# HOME defaults to $AGENT_OS_HOME, else ${XDG_DATA_HOME:-~/.local/share}/agentos (apps/control/src/config.ts platformDataHome).
# Never run it as root: AgentOS is a per-user installation (owner-only 0600 state checked against the user's uid).
set -euo pipefail

say() { printf 'agentos-install: %s\n' "$*"; }

# Package manager of this distribution (from /etc/os-release): dnf (Fedora/RHEL family) or apt (Debian/Ubuntu family).
pkg_family() {
  local id="" like=""
  if [ -r /etc/os-release ]; then id=$(. /etc/os-release; echo "${ID:-}"); like=$(. /etc/os-release; echo "${ID_LIKE:-}"); fi
  case " $id $like " in
    *" debian "*|*" ubuntu "*) echo apt ;;
    *" fedora "*|*" rhel "*|*" centos "*) echo dnf ;;
    *) echo unknown ;;
  esac
}
node_install_hint() {
  case "$(pkg_family)" in
    apt) echo "Ubuntu/Debian: curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs   (or the official tarball from https://nodejs.org/dist/, linux-x64 / linux-arm64, put its bin first on PATH or set AGENTOS_NODE)" ;;
    dnf) echo "Fedora: sudo dnf install nodejs24 (then use node-24 or put it first on PATH)" ;;
    *) echo "install Node 24.22.1+ from https://nodejs.org/dist/ (linux-x64 or linux-arm64) or with nvm/fnm/volta" ;;
  esac
}
base_packages_hint() {
  case "$(pkg_family)" in
    apt) echo "sudo apt-get install -y git curl ca-certificates xz-utils build-essential python3   (optional: tmux poppler-utils ffmpeg chromium cargo)" ;;
    dnf) echo "sudo dnf install -y git curl ca-certificates xz gcc gcc-c++ make python3   (optional: tmux poppler-utils ffmpeg-free chromium cargo)" ;;
    *) echo "git, curl, a C/C++ toolchain, python3 (optional: tmux, poppler-utils, ffmpeg, chromium, cargo)" ;;
  esac
}
die() { printf 'agentos-install: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" = 0 ]; then
  die "do not run this as root (or with sudo): AgentOS installs per user. Run it as the account that will own AgentOS."
fi
if [ "$(uname -s)" != Linux ]; then
  die "this installer is for Linux; on macOS follow the README (LaunchAgent: pnpm agent-os install-service)."
fi

home="" vault="" service=1 build=1 helpers=1
while [ $# -gt 0 ]; do
  case "$1" in
    --home) [ $# -ge 2 ] || die "--home needs a path"; home=$2; shift 2 ;;
    --home=*) home=${1#--home=}; shift ;;
    --vault) [ $# -ge 2 ] || die "--vault needs a path"; vault=$2; shift 2 ;;
    --vault=*) vault=${1#--vault=}; shift ;;
    --no-service) service=0; shift ;;
    --skip-build) build=0; shift ;;
    --skip-helpers) helpers=0; shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

data_home=${XDG_DATA_HOME:-}
case "$data_home" in /*) ;; *) data_home="$HOME/.local/share" ;; esac
home=${home:-${AGENT_OS_HOME:-$data_home/agentos}}
case "$home" in /*) ;; *) die "--home must be an absolute path (got $home)" ;; esac
if [ -n "$vault" ]; then case "$vault" in /*) ;; *) die "--vault must be an absolute path (got $vault)" ;; esac; fi

root=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
[ -f "$root/scripts/agent-os.ts" ] && [ -f "$root/package.json" ] || die "run this from an AgentOS checkout ($root has no scripts/agent-os.ts)"
cd "$root"

# 1. Node: the same floor as requireSupportedNodeRuntime and infra/os/session/agentos-service.
node=${AGENTOS_NODE:-$(command -v node || true)}
if [ -z "$node" ] || [ ! -x "$node" ]; then
  die "node not found. Install Node 24.22.1+ — $(node_install_hint) — or set AGENTOS_NODE. Other tools: $(base_packages_hint)"
fi
version=$("$node" -p 'process.versions.node')
IFS=. read -r major minor patch <<<"$version"
if [ "$major" != 24 ] || [ "$minor" -lt 22 ] || { [ "$minor" -eq 22 ] && [ "$patch" -lt 1 ]; }; then
  die "AgentOS requires Node 24.22.1+ in the 24 line; $node is $version. $(node_install_hint)"
fi
say "node $version ($node)"
node_dir=$(dirname "$node")
export PATH="$node_dir:$PATH"

# 2. pnpm through corepack: no global install and no root needed.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
if [ -x "$node_dir/corepack" ] || command -v corepack >/dev/null 2>&1; then
  corepack=$( [ -x "$node_dir/corepack" ] && echo "$node_dir/corepack" || command -v corepack )
  pnpm() { "$corepack" pnpm "$@"; }
elif command -v pnpm >/dev/null 2>&1; then
  say "corepack not found; using pnpm from PATH ($(command -v pnpm))"
else
  die "neither corepack nor pnpm found (Fedora's nodejs24 and the official Node tarball ship corepack; NodeSource's nodejs may not: npm install --global corepack)"
fi
say "pnpm $(pnpm --version)"
# clone-or-copy, not pnpm's default hard links: OpenClaw refuses to load a provider plugin (Meta) whose files have several hard
# links. It reflinks where the filesystem can and copies otherwise (macOS clones already). Kept here, not in pnpm-workspace.yaml.
pnpm install --frozen-lockfile --package-import-method=clone-or-copy

# 3. The web console.
if [ "$build" = 1 ]; then pnpm build:web; else say "skipping the web build (--skip-build)"; fi

# 3b. Rust helpers (Landlock exec sandbox, host PTY, host bridge), built for this machine (aarch64 or x86_64). The exec sandbox and the
# host PTY are optional; the host bridge is not: the supervisor does not start Control without it (checked after this step).
# Cargo.lock is format 4, which needs cargo 1.78+ (Fedora's cargo is new enough; Ubuntu 24.04's plain apt cargo 1.75 and Debian 12's are
# not: Ubuntu's versioned cargo-1.NN packages (/usr/bin/cargo-1.85 …) or rustup). The choice matches scripts/build-cargo.ts:
# rustup's ~/.cargo/bin/cargo, else the newest of /usr/bin/cargo and /usr/bin/cargo-1.NN.
cargo_minor_of() { { "$1" --version 2>/dev/null || true; } | sed -n 's/^cargo 1\.\([0-9]*\)\..*/\1/p'; }
find_cargo() {
  if [ -x "$HOME/.cargo/bin/cargo" ]; then echo "$HOME/.cargo/bin/cargo"; return; fi
  local best="" best_minor=-1 candidate minor
  for candidate in /usr/bin/cargo /usr/bin/cargo-1.*; do
    [ -x "$candidate" ] || continue
    case "$candidate" in /usr/bin/cargo|/usr/bin/cargo-1.[0-9]*) ;; *) continue ;; esac
    minor=$(cargo_minor_of "$candidate"); minor=${minor:--1}
    if [ -z "$best" ] || [ "$minor" -gt "$best_minor" ]; then best=$candidate; best_minor=$minor; fi
  done
  echo "$best"
}
rust_install_hint() {
  local rustup='https://rustup.rs (curl --proto =https --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal)'
  case "$(pkg_family)" in
    dnf) echo "sudo dnf install -y cargo, or $rustup; then run this again" ;;
    apt)
      local pkg=""
      command -v apt-cache >/dev/null 2>&1 && pkg=$(apt-cache search --names-only '^cargo-1\.[0-9]+$' 2>/dev/null | awk '{print $1}' | awk -F. '$2 >= 78' | sort -t. -k2 -n | tail -n 1)
      if [ -n "$pkg" ]; then echo "sudo apt-get install -y $pkg (the versioned Rust toolchain of Ubuntu), or $rustup; then run this again"; else echo "$rustup; then run this again"; fi ;;
    *) echo "$rustup; then run this again" ;;
  esac
}
if [ "$helpers" = 1 ] && [ "$build" = 1 ]; then
  cargo_bin=$(find_cargo)
  rust_hint=$(rust_install_hint)
  if [ -z "$cargo_bin" ]; then
    say "cargo not found: skipping the Rust helpers (host bridge, agent exec sandbox, host terminal). Install Rust 1.78+: $rust_hint"
  else
    cargo_version=$("$cargo_bin" --version 2>/dev/null | sed -n 's/^cargo \([0-9]*\.[0-9]*\).*/\1/p')
    cargo_major=${cargo_version%%.*}; cargo_minor=${cargo_version#*.}
    if [ -z "$cargo_version" ] || [ "$cargo_major" -lt 1 ] || { [ "$cargo_major" -eq 1 ] && [ "${cargo_minor:-0}" -lt 78 ]; }; then
      say "cargo ${cargo_version:-?} ($cargo_bin) is older than 1.78 and cannot read Cargo.lock: skipping the Rust helpers. Install a current Rust: $rust_hint"
    else
      for helper in build-exec-sandbox build-host-pty build-job-runner build-supervisor build-host-bridge; do
        "$node" --import "$root/node_modules/tsx/dist/loader.mjs" "$root/scripts/$helper.ts" || say "$helper failed$([ "$helper" = build-host-bridge ] || echo ' (the helper is optional; continuing)')"
      done
      CARGO="$cargo_bin" bash "$root/scripts/build-disk-scan.sh" || say "build-disk-scan failed (the helper is optional; continuing)"
    fi
  fi
fi
# The host bridge is required: without .build/host-bridge/host-bridge the supervisor retries forever and Control never starts (the
# Ubuntu 24.04 remote install of 2026-12-13: no cargo, a registered service that stayed "active" with nothing listening on 4310).
# Stop here, before setup and the service, with the way to get it. --skip-helpers keeps an existing bridge and only warns.
if [ ! -x "$root/.build/host-bridge/host-bridge" ]; then
  if [ "$helpers" = 1 ] && [ "$build" = 1 ]; then
    die "the host bridge (.build/host-bridge/host-bridge) was not built, and AgentOS Control does not start without it. Install Rust 1.78+: ${rust_hint:-$(rust_install_hint)}"
  fi
  say "WARNING: no host bridge at $root/.build/host-bridge/host-bridge: AgentOS will not start until it is built (pnpm host-bridge:build; Rust 1.78+: $(rust_install_hint))"
fi

agent_os() { "$node" --import "$root/node_modules/tsx/dist/loader.mjs" "$root/scripts/agent-os.ts" "$@"; }

# 4. First setup (only when asked for with --vault; an existing configuration is never rewritten here).
configured=0
[ -f "$home/private/config.json" ] && configured=1
if [ "$configured" = 0 ] && [ -n "$vault" ]; then
  mkdir -p "$vault"
  agent_os setup --home "$home" --vault "$vault"
  configured=1
fi

# 5. The systemd user unit.
if [ "$service" = 0 ]; then
  say "not registering the systemd user unit (--no-service)"
elif [ "$configured" = 0 ]; then
  say "AgentOS is not set up in $home yet: run  $0 --vault /absolute/vault  (or pnpm agent-os setup --home \"$home\" --vault …) and run this again to register the service"
elif ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
  say "no systemd user manager is reachable (systemctl --user); the service was not registered. Start AgentOS by hand: pnpm agent-os up --home \"$home\""
else
  agent_os install-service --home "$home"
  say "a supervisor that is already running keeps the previous code until it is restarted: systemctl --user restart agentos.service (agentos update does this)"
  if [ ! -e "/var/lib/systemd/linger/$(id -un)" ]; then
    say "AgentOS stops when your last login session ends. To keep it running without a login: sudo loginctl enable-linger $(id -un)"
  fi
fi

# 6. What is still missing.
say "agentos doctor:"
"$node" --import "$root/node_modules/tsx/dist/loader.mjs" "$root/scripts/agentos.ts" doctor --home "$home" || say "doctor reported problems (above); the installation itself finished"
say "done. Home: $home"
