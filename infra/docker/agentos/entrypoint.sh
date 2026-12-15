#!/bin/sh
# AgentOS container entrypoint (infra/docker/agentos/Containerfile). PID 1 is tini, which forwards SIGTERM here.
#
#   run (default)  first start: configure the /data volume (`agent-os setup`: private secrets, bootstrap secret, vault — no service is
#                  installed, nothing is asked); then the supervisor in the foreground (`agent-os up --foreground`): it starts the host
#                  bridge and Control, restarts them if they die, and on SIGTERM (docker stop) quiesces Control and stops both cleanly.
#   anything else  run that command instead, e.g. `docker run --rm -it -v agentos-data:/data <image> agentos doctor`.
#
# The first owner is created inside the container: docker exec -it <container> agentos owner bootstrap (README.md next to this file).
set -eu

home=${AGENT_OS_HOME:-/data}
root=${AGENTOS_ROOT:?AGENTOS_ROOT is not set}
loader="$root/node_modules/tsx/dist/loader.mjs"

if [ "${1:-run}" != run ]; then exec "$@"; fi

if [ "$(id -u)" = 0 ]; then
  echo "agentos: refusing to run as root; the image runs as user agentos (uid 940). Leave out --user, or use --user 940:940." >&2
  exit 1
fi
umask 077
if [ ! -w "$home" ]; then
  echo "agentos: $home is not writable by uid $(id -u). A bind mount must belong to uid 940: chown -R 940:940 <host folder>." >&2
  exit 1
fi
mkdir -p "${HOME:-$home/home}"

if [ ! -f "$home/private/config.json" ]; then
  vault=${AGENT_OS_VAULT:-$home/vault}
  mkdir -p "$vault"
  echo "agentos: first start — configuring $home"
  # stdin from /dev/null: setup never waits for a key prompt; model connections are made later in the web console.
  node --import "$loader" "$root/scripts/agent-os.ts" setup --home "$home" --vault "$vault" < /dev/null
  echo "agentos: configured. Create the owner account: docker exec -it <this container> agentos owner bootstrap"
fi

exec node --import "$loader" "$root/scripts/agent-os.ts" up --foreground --home "$home"
