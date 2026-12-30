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
# Probe immediately, then back off to 400ms; keep the former 2.9s sleep budget.
ibus_ready() {
    for pause in 0.1 0.2 0.4 0.4 0.4 0.4 0.4 0.4 0.2; do
        ibus engine hangul >/dev/null 2>&1 && return 0
        sleep "$pause"
    done
    ibus engine hangul >/dev/null 2>&1
}
if ! ibus_ready; then
    echo 'ibus_hangul_start_failed' >&2
    exit 1
fi
/opt/agent-os/chromium about:blank &
exec xfce4-session
