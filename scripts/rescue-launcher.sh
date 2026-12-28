#!/bin/sh
# agentos-install-launcher: AgentOS owner launcher (independent rescue v1).
home=${AGENT_OS_HOME:-@AGENTOS_HOME@}
next=0
for arg do
  if [ "$next" = 1 ]; then home=$arg; next=0; continue; fi
  case $arg in --) break ;; --home) next=1 ;; --home=*) home=${arg#--home=} ;; esac
done
if [ "$next" = 1 ] || [ -z "$home" ]; then echo 'agentos: --home 뒤에 경로가 필요합니다.' >&2; exit 2; fi
case $home in /*) ;; *) home="$PWD/$home" ;; esac
node_ok() { "$1" -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(a===24&&(b>22||b===22&&c>=1)?0:1)' </dev/null >/dev/null 2>&1; }
node=''
for candidate in "$home"/runtime/node/node-v24*/bin/node; do [ -x "$candidate" ] && node_ok "$candidate" && node=$candidate; done
if [ -n "${AGENTOS_NODE_BIN:-}" ] && node_ok "$AGENTOS_NODE_BIN/node"; then node=$AGENTOS_NODE_BIN/node; fi
if [ -z "$node" ]; then candidate=$(command -v node) && node_ok "$candidate" && node=$candidate; fi
if [ -z "$node" ]; then
  echo 'agentos: 시작과 복구에 Node 24.22.1 이상, 25 미만이 필요합니다. 호환 Node를 PATH에 넣거나 install.sh로 고정 Node를 복구하세요.' >&2
  exit 127
fi
PATH="$(dirname "$node"):$PATH"; export PATH
AGENTOS_NODE_BIN=$(dirname "$node"); export AGENTOS_NODE_BIN
AGENT_OS_HOME=$home; export AGENT_OS_HOME
if [ -f "$home/rescue/rescue.mjs" ]; then exec "$node" "$home/rescue/rescue.mjs" "$@"; fi
if [ -f "$home/current/bin/agentos.mjs" ]; then exec "$node" "$home/current/bin/agentos.mjs" "$@"; fi
echo 'agentos: 실행 파일과 독립 복구 파일이 없습니다. install.sh로 이 홈의 설치를 복구하세요.' >&2
exit 127
