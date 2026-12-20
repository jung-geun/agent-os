#!/usr/bin/env bash
# macOS development host, from a built copy with Node/tsx and the usual native helpers.
set -euo pipefail
cd "$(dirname "$0")/../../.."
fast=.build/agentos-go/darwin-arm64/agentos-fast
[[ -x $fast && -x .build/host-bridge/host-bridge ]] || { echo '빌드와 host-bridge가 필요합니다.' >&2; exit 1; }
umask 077
tmp=$(mktemp -d /tmp/agentos-fast.XXXXXXXX)
FAST_SMOKE_ROOT=$(cd "$tmp" && pwd -P)
export FAST_SMOKE_ROOT AGENTOS_METRICS_COLLECTOR=off AGENT_OS_SANDBOX_GATEWAY=off
unset AGENT_OS_VAULT AGENT_OS_PUBLIC_URL AGENT_OS_LISTEN_HOST AGENTOS_GENERATION_ID
export AGENT_OS_HOME="$FAST_SMOKE_ROOT/home"
ports=$(python3 -c 'import socket; s=[socket.socket() for _ in range(4)]; [p.bind(("127.0.0.1",0)) for p in s]; print(*(p.getsockname()[1] for p in s))'); port=${ports%% *}
pid=
cleanup(){
 if [[ -n $pid ]]; then kill -TERM "$pid" 2>/dev/null || true; wait "$pid" || true; fi
 if [[ -e "$AGENT_OS_HOME/private/host-bridge-process.json" ]]; then node_modules/.bin/tsx infra/agentos-go/testdata/init.mts stop || return 1; fi
 if curl -fsS -m 2 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then echo '시험 포트가 아직 열려 있습니다.' >&2; return 1; fi
 rm -rf "$FAST_SMOKE_ROOT"; echo '시험 홈과 포트 정리 완료'
}
trap 'cleanup || exit 1' EXIT
node_modules/.bin/tsx infra/agentos-go/testdata/init.mts $ports
mkdir -p "$FAST_SMOKE_ROOT/sample/larger" "$FAST_SMOKE_ROOT/sample/smaller"
dd if=/dev/zero of="$FAST_SMOKE_ROOT/sample/larger/a" bs=16384 count=1 2>/dev/null
dd if=/dev/zero of="$FAST_SMOKE_ROOT/sample/smaller/b" bs=4096 count=1 2>/dev/null
node --import "$PWD/node_modules/tsx/dist/loader.mjs" apps/control/src/main.ts --agent-os-home "$AGENT_OS_HOME" >"$FAST_SMOKE_ROOT/control.log" 2>&1 & pid=$!
for ((i=0;i<120;i++)); do
 kill -0 "$pid" || { echo '시험 Control 기동 실패' >&2; exit 1; }
 if curl -fsS -m 2 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then break; fi
 sleep 0.5
done
"$fast" status; "$fast" metrics; "$fast" disk "$FAST_SMOKE_ROOT/sample"
python3 - "$fast" <<'PY'
import json, os, subprocess, sys, statistics, time
fast=sys.argv[1]; root=os.environ['FAST_SMOKE_ROOT']
def check(*cmd):return subprocess.check_output(cmd,stderr=subprocess.PIPE,timeout=30)
s=json.loads(check(fast,'status','--json')); assert s['control']=='정상' and s['supervisor']=='기록 없음' and '실행 중' in s['hostBridge']
m=json.loads(check(fast,'metrics','--json')); assert m['memory']['total']>0 and m['cores']>0
d=json.loads(check(fast,'disk',root+'/sample','--json')); assert d['volumes'][0]['total']>0 and not d['partial'] and d['folders'][0]['name']=='larger' and d['folders'][0]['bytes']>d['folders'][1]['bytes']>0
assert subprocess.run([fast,'disk',os.environ['AGENT_OS_HOME']+'/private'],capture_output=True).returncode==1
commands=['scripts/bin/agentos',fast]; timings={c:[] for c in commands}
for c in commands:check(c,'status')
for i in range(50):
 for c in commands[::1 if i%2==0 else -1]:
  start=time.perf_counter_ns();output=check(c,'status');timings[c].append((time.perf_counter_ns()-start)/1e6)
  assert '정상' in output.decode() and '가져오지 못' not in output.decode()
 # Four GETs per pair; respect Control's shared 120 reads/minute. Sleep OUTSIDE the timing.
 time.sleep(2.5)
for c in commands:
 values=sorted(timings[c]);print(c,'n=50 median_ms=%.2f p95_ms=%.2f'%(statistics.median(values), values[47]),flush=True)
PY
for c in scripts/bin/agentos "$fast"; do
 echo "$c RSS (bytes):"; /usr/bin/time -l "$c" status > /dev/null 2>"$FAST_SMOKE_ROOT/time"; grep 'maximum resident set size' "$FAST_SMOKE_ROOT/time"
done
