#!/usr/bin/env bash
# Build on the target machine, or pass a Rust target with an installed std + linker.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/infra/disk-scan"
cargo=${CARGO:-"$HOME/.cargo/bin/cargo"}
if [[ ! -x "$cargo" && $(uname -s) == Linux ]]; then cargo=/usr/bin/cargo; fi
target_dir=${CARGO_TARGET_DIR:-"$root/.build/disk-scan-target"}
args=(); subdir=; output="$root/.build/disk-scan"
if [[ $# -eq 1 ]]; then args=(--target "$1"); subdir="$1/"; output="$output/$1"; elif [[ $# -ne 0 ]]; then exit 2; fi
"$cargo" build --release --offline --locked --target-dir "$target_dir" ${args[@]+"${args[@]}"}
mkdir -p "$output"
tmp=$(mktemp "$output/.agentos-diskscan.XXXXXX")
trap 'rm -f "$tmp"' EXIT
install -m 700 "$target_dir/${subdir}release/agentos-diskscan" "$tmp"
mv -f "$tmp" "$output/agentos-diskscan"
