#!/bin/sh
set -eu
python3 - <<'PY'
from gi.repository import Gio
settings = Gio.Settings.new('org.freedesktop.ibus.general')
if settings.get_user_value('preload-engines') is None:
    settings.set_strv('preload-engines', ['hangul', 'xkb:us::eng'])
    if settings.get_user_value('engines-order') is None:
        settings.set_strv('engines-order', ['hangul', 'xkb:us::eng'])
    Gio.Settings.sync()
PY
ibus-daemon --daemonize --replace --xim
attempt=0
until ibus engine hangul >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 30 ]; then
        echo 'ibus_hangul_start_failed' >&2
        exit 1
    fi
    sleep 0.1
done
/opt/agent-os/chromium about:blank &
exec xfce4-session
