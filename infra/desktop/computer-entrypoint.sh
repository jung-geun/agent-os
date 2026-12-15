#!/bin/sh
set -eu
umask 077
/usr/bin/install -d -m 0755 /run/agent-os
/usr/bin/install -d -m 0700 -o 1000 -g 1000 /run/agent-os/xauth
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
xauth -f /run/agent-os/xauth/Xauthority add :99 . "$cookie"
chown 1000:1000 /run/agent-os/xauth/Xauthority
chmod 0400 /run/agent-os/xauth/Xauthority
unset cookie
exec /usr/sbin/runuser -u agent -- /usr/bin/python3 /opt/agent-os/gui.py
