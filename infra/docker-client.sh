#!/bin/sh
# OpenShell exec's sanitized environment need not inherit image ENV.
export DOCKER_HOST=unix:///sandbox/work/state/docker.sock
export DOCKER_BUILDKIT=0
exec /usr/local/libexec/agent-os/docker "$@"
