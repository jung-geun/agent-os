#!/usr/bin/env bash
# Run on the build host; no package installation, network dependency or change to CI.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
go=${GO:-$(command -v go || true)}
if [[ -z $go && -x /opt/homebrew/bin/go ]]; then go=/opt/homebrew/bin/go; fi
[[ -x $go ]] || { echo 'Go 1.24 이상이 필요합니다.' >&2; exit 1; }
out=${AGENTOS_GO_OUT:-$root/.build/agentos-go}
mkdir -p "$out"; out=$(cd "$out" && pwd)
cd "$root/infra/agentos-go"
export CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off GOWORK=off
failed=0
for target in darwin-arm64 linux-amd64 linux-arm64 windows-amd64; do
  os=${target%-*}; arch=${target#*-}; name=agentos-fast
  [[ $os != windows ]] || name+=.exe
  mkdir -p "$out/$target"; dest="$out/$target/$name"
  if GOOS=$os GOARCH=$arch "$go" build -mod=readonly -trimpath -buildvcs=false -ldflags='-s -w' -o "$dest" .; then
    printf '%s: %d bytes\n' "$target/$name" "$(wc -c < "$dest")"
  else failed=1; fi
done
exit "$failed"
