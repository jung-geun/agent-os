#!/usr/bin/env bash
# Runs scripts/install-linux.sh (dependencies, web build, Rust helpers, doctor) inside a clean Docker container of another distribution
# or architecture, to check the installer there without a real server.
# Usage: scripts/linux-install-check.sh [--distro fedora|ubuntu|debian] [--platform linux/amd64|linux/arm64] [--memory 3g] [--out DIR]
#                                       [--vendor DIR] [--keep] [--no-cargo] [--timeout-min 40]
#   fedora → fedora:latest, ubuntu → ubuntu:24.04, debian → debian:12. Node comes from the official tarball (checksum verified) in the
#   image's build, as the installer's message suggests. --no-cargo leaves cargo out to check the "skipping the Rust helpers" path: the
#   installer then stops (exit 1) with the Rust install command, because Control does not start without the host bridge.
#   Only one container, removed at the end; the image agentos-install-check:<distro>-<arch> is kept for re-runs.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DISTRO=ubuntu; PLATFORM=""; MEM=3g; OUT=""; KEEP=0; CARGO=1; TMO=40; VENDOR="${AGENTOS_VENDOR_DIR:-$HOME/code/agent-os/vendor}"
while [ $# -gt 0 ]; do
  case "$1" in
    --distro) DISTRO="$2"; shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --memory) MEM="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --vendor) VENDOR="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --no-cargo) CARGO=0; shift ;;
    --timeout-min) TMO="$2"; shift 2 ;;
    -h|--help) sed -n 2,10p "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$DISTRO" in
  fedora) BASE=fedora:latest; PKGS='dnf -y install --setopt=install_weak_deps=False git gcc gcc-c++ make python3 tar xz gzip findutils which procps-ng ca-certificates curl'"$([ $CARGO = 1 ] && echo ' cargo rust')"' && dnf clean all' ;;
  # Ubuntu 24.04's plain cargo is 1.75 (cannot read Cargo.lock v4); a versioned cargo-1.NN works (the remote installer's preflight installs the newest one).
  ubuntu) BASE=ubuntu:24.04; PKGS='apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git curl ca-certificates xz-utils build-essential python3'"$([ $CARGO = 1 ] && echo ' cargo-1.85')"' && rm -rf /var/lib/apt/lists/*' ;;
  debian) BASE=debian:12; PKGS='apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git curl ca-certificates xz-utils build-essential python3'"$([ $CARGO = 1 ] && echo ' cargo')"' && rm -rf /var/lib/apt/lists/*' ;;
  *) echo "unknown distro $DISTRO" >&2; exit 2 ;;
esac
ARCH_TAG="${PLATFORM:+${PLATFORM#linux/}}"; ARCH_TAG="${ARCH_TAG:-native}"
IMAGE="agentos-install-check:$DISTRO-$ARCH_TAG$([ $CARGO = 1 ] || echo -nocargo)"
NAME="agentos-install-check-$(date +%s)-$$"
OUT="${OUT:-/tmp/linux-install-check/$DISTRO-$ARCH_TAG-$(date +%Y%m%d-%H%M%S)}"; mkdir -p "$OUT"
cleanup() {
  if [ "$KEEP" = 1 ]; then echo "kept container $NAME"; return; fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if [ -n "$(docker ps -aq --filter "name=^${NAME}\$")" ]; then echo "WARNING: container $NAME still exists" >&2; else echo "container $NAME removed"; fi
}
trap cleanup EXIT
NODE_VERSION="${NODE_VERSION:-24.22.1}"
PNPM_VERSION="$(sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' "$ROOT/package.json")"
BUILD="$OUT/image"; mkdir -p "$BUILD"
cat > "$BUILD/Dockerfile" <<DOCKER
FROM $BASE
ARG NODE_VERSION=$NODE_VERSION
ARG PNPM_VERSION=${PNPM_VERSION:-latest}
RUN set -eux; $PKGS
RUN set -eux; \\
    case "\$(uname -m)" in aarch64|arm64) na=arm64 ;; x86_64|amd64) na=x64 ;; *) echo "unsupported arch"; exit 1 ;; esac; \\
    base=https://nodejs.org/dist/v\${NODE_VERSION}; f=node-v\${NODE_VERSION}-linux-\$na.tar.xz; \\
    curl -fsSL "\$base/SHASUMS256.txt" -o /tmp/SHASUMS256.txt; curl -fsSL "\$base/\$f" -o "/tmp/\$f"; \\
    (cd /tmp && grep " \$f\\\$" SHASUMS256.txt | sha256sum -c -); \\
    tar -xJf "/tmp/\$f" -C /usr/local --strip-components=1; rm -f /tmp/node-v* /tmp/SHASUMS256.txt; \\
    node --version; corepack enable; corepack prepare "pnpm@\${PNPM_VERSION}" --activate || npm i -g "pnpm@\${PNPM_VERSION}"
RUN useradd -m -u 1500 tester && mkdir -p /work /out && chown tester /work /out
USER tester
ENV HOME=/home/tester CI=1
RUN corepack prepare "pnpm@\${PNPM_VERSION}" --activate || true
WORKDIR /work
DOCKER
echo "== image $IMAGE ($BASE ${PLATFORM:-native})"
docker build ${PLATFORM:+--platform "$PLATFORM"} -t "$IMAGE" "$BUILD" > "$OUT/build.log" 2>&1 || { tail -n 30 "$OUT/build.log"; echo "image build failed ($OUT/build.log)"; exit 1; }

cat > "$OUT/inner.sh" <<'INNER'
#!/usr/bin/env bash
cd /work
echo "uname: $(uname -m); $(. /etc/os-release; echo "$PRETTY_NAME"); node $(node -v); cargo: $(command -v cargo || echo none)"
scripts/install-linux.sh --no-service --home /tmp/agentos-home 2>&1
echo "install-linux.sh exit $?"
ls -l .build/*/ 2>&1 | head -20
for f in .build/native-exec-sandbox/native-exec-sandbox .build/host-pty/host-pty .build/job-runner/job-runner .build/host-bridge/host-bridge; do [ -x "$f" ] && echo "$f: $(file "$f" 2>/dev/null | cut -d, -f1-2 || true)"; done
INNER
echo "== run $NAME (memory $MEM, limit ${TMO} min) -> $OUT"
docker create --name "$NAME" ${PLATFORM:+--platform "$PLATFORM"} --memory "$MEM" --memory-swap "$MEM" -v "$OUT:/out" "$IMAGE" bash /out/inner.sh >/dev/null
tar -C "$ROOT" --uid 1500 --gid 1500 --exclude=node_modules --exclude=.build --exclude='apps/*/dist' --exclude=.git --exclude=target -cf - . | docker cp - "$NAME:/work"
if [ ! -d "$ROOT/vendor" ] && [ -d "$VENDOR" ]; then docker cp "$VENDOR" "$NAME:/work/vendor"; fi
# files copied in belong to the unprivileged user of the image (the web build writes into the tree)
set +e
# macOS has no timeout(1): a watchdog kills the container when the time is up.
( sleep "$((TMO * 60))"; echo "TIMEOUT after $TMO min" >> "$OUT/timeout"; docker kill "$NAME" >/dev/null 2>&1 ) & WATCH=$!
docker start -a "$NAME" 2>&1 | tee "$OUT/install.log" | tail -n 60
kill "$WATCH" 2>/dev/null; wait "$WATCH" 2>/dev/null
set -e
[ -f "$OUT/timeout" ] && cat "$OUT/timeout"
if grep -q "^install-linux.sh exit 0" "$OUT/install.log"; then echo "SUMMARY: $DISTRO/$ARCH_TAG install-linux.sh ok (log $OUT/install.log)"; exit 0; fi
echo "SUMMARY: $DISTRO/$ARCH_TAG install-linux.sh FAILED or incomplete (log $OUT/install.log)"; exit 1
