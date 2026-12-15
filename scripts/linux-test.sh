#!/usr/bin/env bash
# Linux test lane: build image, copy working tree into a container, install, tsc, vitest.
# Usage: scripts/linux-test.sh [--files <path…>] [--keep] [--memory 3g] [--out DIR] [--vendor DIR] [--no-tsc] [--tsc-only] [--platform linux/amd64]
#   tsc is the native (Go) TypeScript 7: NODE_OPTIONS heap flags do not apply to it. It runs --singleThreaded --checkers 1 with
#   GOMEMLIMIT (80% of --memory) so it fits a 3g container. At the end the failed tests and tsc errors are listed;
#   the exit code is 0 only when install, tsc and vitest all passed. The container is always removed (unless --keep).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="agentos-linux-test-$(date +%s)-$$"
MEM=3g; KEEP=0; TSC=1; VITEST=1; PLATFORM=""; FILES=(); OUT=""; VENDOR="${AGENTOS_VENDOR_DIR:-$HOME/code/agent-os/vendor}"
while [ $# -gt 0 ]; do
  case "$1" in
    --files) shift; while [ $# -gt 0 ] && [[ "$1" != --* ]]; do FILES+=("$1"); shift; done ;;
    --keep) KEEP=1; shift ;;
    --memory) MEM="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --vendor) VENDOR="$2"; shift 2 ;;
    --no-tsc) TSC=0; shift ;;
    --tsc-only) VITEST=0; shift ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    -h|--help) sed -n 2,6p "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
mem_mb() { case "$1" in *[gG]) echo $(( ${1%[gG]} * 1024 )) ;; *[mM]) echo "${1%[mM]}" ;; *) echo 2048 ;; esac; }
MEM_MB="$(mem_mb "$MEM")"
GOLIMIT_MB=$(( MEM_MB * 8 / 10 ))
if [ -n "$PLATFORM" ]; then IMAGE="agentos-linux-test:${PLATFORM//\//-}"; else IMAGE="agentos-linux-test:latest"; fi
OUT="${OUT:-/tmp/linux-tests/$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT"
cleanup() {
  if [ "$KEEP" = 1 ]; then echo "kept container $NAME"; return; fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  if [ -n "$(docker ps -aq --filter "name=^${NAME}\$")" ]; then echo "WARNING: container $NAME still exists" >&2; else echo "container $NAME removed"; fi
}
trap cleanup EXIT
PNPM_VERSION="$(sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' "$ROOT/package.json")"
echo "== build image $IMAGE (pnpm ${PNPM_VERSION:-latest})"
docker build ${PLATFORM:+--platform "$PLATFORM"} -t "$IMAGE" --build-arg "PNPM_VERSION=${PNPM_VERSION:-latest}" ${NODE_VERSION:+--build-arg "NODE_VERSION=$NODE_VERSION"} \
  -f "$ROOT/scripts/linux-test.Containerfile" "$ROOT/scripts" 2>&1 | tee "$OUT/build.log" | tail -n 5

cat > "$OUT/inner.sh" <<'INNER'
#!/usr/bin/env bash
set -uo pipefail
cd /work
echo "== install"; pnpm install --frozen-lockfile --package-import-method=clone-or-copy > /out/install.log 2>&1; ic=$?; echo "install exit $ic"; tail -n 5 /out/install.log
echo $ic > /out/install.exit
[ $ic -eq 0 ] || exit 10
if [ "${RUN_TSC:-1}" = 1 ]; then
  echo "== tsc"
  GOMEMLIMIT="${GOMEMLIMIT_MB}MiB" GOGC=50 node node_modules/typescript/bin/tsc --noEmit --singleThreaded --checkers 1 > /out/tsc.log 2>&1; echo $? > /out/tsc.exit; echo "tsc exit $(cat /out/tsc.exit)"
fi
if [ "${RUN_VITEST:-1}" = 1 ]; then
  echo "== vitest"
  node node_modules/vitest/vitest.mjs run --reporter=default --reporter=json --outputFile.json=/out/vitest.json "$@" > /out/vitest.log 2>&1
  echo $? > /out/vitest.exit; echo "vitest exit $(cat /out/vitest.exit)"; tail -n 15 /out/vitest.log
fi
INNER
chmod +x "$OUT/inner.sh"

echo "== run container $NAME (memory $MEM, GOMEMLIMIT ${GOLIMIT_MB}MiB) -> $OUT"
docker create --name "$NAME" ${PLATFORM:+--platform "$PLATFORM"} -e "RUN_TSC=$TSC" -e "RUN_VITEST=$VITEST" -e "GOMEMLIMIT_MB=$GOLIMIT_MB" \
  --memory "$MEM" --memory-swap "$MEM" -v "$OUT:/out" "$IMAGE" \
  bash -c 'bash /out/inner.sh "$@"' _ "${FILES[@]+"${FILES[@]}"}" >/dev/null
# copy working tree in (without node_modules, .build, dist, .git, target)
tar -C "$ROOT" --uid 1000 --gid 1000 --exclude=node_modules --exclude=.build --exclude='apps/*/dist' --exclude=.git --exclude=target -cf - . \
  | docker cp - "$NAME:/work"
# vendor/ (file: dependency tarballs) may be absent from the working copy: borrow it, never write to the source tree
if [ ! -d "$ROOT/vendor" ] && [ -d "$VENDOR" ]; then
  echo "== vendor/ missing in tree; using $VENDOR"
  docker cp "$VENDOR" "$NAME:/work/vendor"
fi
docker start -a "$NAME" && rc=0 || rc=$?
echo "container exit $rc; results in $OUT"

# Summary: failed tests and tsc errors.
fail=0
[ "$(cat "$OUT/install.exit" 2>/dev/null || echo 1)" = 0 ] || { echo "SUMMARY: install FAILED (see $OUT/install.log)"; fail=1; }
if [ "$TSC" = 1 ] && [ -f "$OUT/tsc.exit" ]; then
  if [ "$(cat "$OUT/tsc.exit")" = 0 ]; then echo "SUMMARY: tsc ok"; else echo "SUMMARY: tsc FAILED ($(grep -c 'error TS' "$OUT/tsc.log" || true) errors; $OUT/tsc.log)"; grep 'error TS' "$OUT/tsc.log" | head -n 20 || true; fail=1; fi
elif [ "$TSC" = 1 ]; then echo "SUMMARY: tsc did not finish (killed? try --memory 4g)"; fail=1; fi
if [ "$VITEST" = 1 ]; then
  if [ -f "$OUT/vitest.json" ]; then
    node -e '
      const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const bad=[];
      for(const f of r.testResults)for(const a of f.assertionResults)if(a.status==="failed")bad.push(f.name.replace(/^\/work\//,"")+" › "+a.fullName);
      for(const f of r.testResults)if(f.status==="failed"&&!f.assertionResults.some(a=>a.status==="failed"))bad.push(f.name.replace(/^\/work\//,"")+" › (suite failed: "+String(f.message||"").slice(0,120)+")");
      console.log("SUMMARY: vitest "+r.numPassedTests+" passed, "+r.numFailedTests+" failed, "+(r.numPendingTests||0)+" skipped"+(bad.length?"":" — all ok"));
      for(const b of bad)console.log("  FAIL "+b);
      process.exit(bad.length?1:0);' "$OUT/vitest.json" || fail=1
  else echo "SUMMARY: vitest produced no result (see $OUT/vitest.log)"; fail=1; fi
fi
[ "$rc" = 0 ] || fail=1
exit $fail
