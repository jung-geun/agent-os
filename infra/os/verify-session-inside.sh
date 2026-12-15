#!/usr/bin/env bash
# Runs inside a throwaway Debian container (started by infra/os/verify.sh session); /src is infra/os, read-only.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
ok() { echo "   ok: $*"; }

apt-get update -qq
echo "-- package availability (simulated install of the whole session stack)"
apt-get install -s -qq cage labwc greetd tuigreet chromium firefox-esr foot fonts-noto-cjk >/tmp/sim.txt
grep -E "^Inst (cage|labwc|greetd|tuigreet|chromium|firefox-esr|foot|fonts-noto-cjk) " /tmp/sim.txt | sed "s/^/   /"

echo "-- installing check tools + greetd/tuigreet/cage/labwc (no browser)"
apt-get install -y -qq --no-install-recommends systemd desktop-file-utils shellcheck libxml2-utils python3 \
  greetd tuigreet cage labwc >/dev/null

echo "-- install.sh --with-greetd"
sh /src/session/install.sh --with-greetd

echo "-- shell syntax + shellcheck"
for f in agentos-session agentos-browser agentos-service agentos-env; do bash -n "/usr/libexec/agentos/$f"; done
sh -n /src/session/install.sh
(cd /src/session && shellcheck -x -s bash agentos-session agentos-browser agentos-service agentos-env && shellcheck -s sh install.sh)
(cd /src && shellcheck -x verify.sh verify-session-inside.sh image/build.sh)
ok "shellcheck clean"

echo "-- systemd-analyze verify"
mkdir -p /run/user/0 && export XDG_RUNTIME_DIR=/run/user/0
systemd-analyze verify /usr/lib/systemd/user/agentos.service; ok "systemd-analyze verify agentos.service (no warnings above)"
systemd-analyze --version | head -1 | sed "s/^/   /"

echo "-- desktop-file-validate"
for f in /usr/share/wayland-sessions/agentos.desktop /usr/share/wayland-sessions/agentos-labwc.desktop; do
  desktop-file-validate "$f"; ok "desktop-file-validate $(basename "$f")"
done
grep -h "^Exec=" /usr/share/wayland-sessions/agentos*.desktop | sed "s/^/   /"

echo "-- greetd config (TOML) and greeter account"
python3 - <<'EOF'
import tomllib, pwd
c = tomllib.load(open("/etc/greetd/config.toml", "rb"))
user = c["default_session"]["user"]
pwd.getpwnam(user)
print("   ok: config.toml parses; greeter user", user, "exists")
print("   command:", c["default_session"]["command"])
EOF
help="$(tuigreet --help 2>&1)"
for flag in --time --remember --remember-session --asterisks --greeting --sessions; do
  grep -q -- "$flag" <<<"$help" || { echo "tuigreet lacks $flag"; exit 1; }
done
ok "tuigreet supports every flag the config uses"

echo "-- compositor flags"
cage_help="$(cage -h 2>&1 || true)"; labwc_help="$(labwc --help 2>&1)"
grep -E "^ *-[ds][[:space:]]" <<<"$cage_help" | sed "s/^/   cage /"
[ "$(grep -cE '^ *-[ds][[:space:]]' <<<"$cage_help")" = 2 ]; ok "cage has -d and -s"
grep -E -- "--config-dir|--session" <<<"$labwc_help" | sed "s/^/   labwc /"
[ "$(grep -cE -- '--config-dir|--session' <<<"$labwc_help")" = 2 ]; ok "labwc has -C and -S"
xmllint --noout /usr/share/agentos/labwc/rc.xml && ok "labwc rc.xml well-formed"

echo "-- launcher behaviour (stub browser, no display)"
useradd -m tester
cat >/usr/local/bin/chromium <<'EOF'
#!/bin/sh
printf '%s\n' "$@" > "$HOME/args.txt"
exit "${STUB_EXIT:-0}"
EOF
chmod 755 /usr/local/bin/chromium
cat >/home/tester/check.sh <<'EOF'
set -uo pipefail
mkdir -p ~/.config/agentos
printf '%s\n' '# user override' 'AGENTOS_URL="https://mac.example.ts.net"' 'AGENTOS_MODE=remote' 'NOT_AGENTOS=ignored' 'AGENTOS_X=$(touch /tmp/pwned)' > ~/.config/agentos/session.env
/usr/libexec/agentos/agentos-browser || exit 1
grep -qx -- --kiosk ~/args.txt && grep -qx -- --ozone-platform=wayland ~/args.txt || exit 1
boot=$(tail -n1 ~/args.txt); echo "   boot URL: $boot"
[ "$boot" = "file:///usr/share/agentos/boot.html?target=https%3A%2F%2Fmac.example.ts.net%2F&wait=180&mode=remote" ] || exit 1
[ ! -e /tmp/pwned ] || { echo "session.env executed code"; exit 1; }
echo "   ok: user session.env parsed (quotes, unknown keys ignored, no code run), kiosk flags, boot URL encoded; window close ends session"
start=$(date +%s)
if STUB_EXIT=3 AGENTOS_BROWSER_RESTARTS=2 /usr/libexec/agentos/agentos-browser; then exit 1; fi
echo "   ok: crash loop gives up after 3 crashes in $(( $(date +%s) - start ))s"
AGENTOS_URL=http://override.example:1/ /usr/libexec/agentos/agentos-browser
grep -qx "file:///usr/share/agentos/boot.html?target=http%3A%2F%2Foverride.example%3A1%2F&wait=180&mode=remote" ~/args.txt || exit 1
echo "   ok: environment beats session.env"
AGENTOS_MODE=local AGENTOS_APP_DIR=/nonexistent /usr/libexec/agentos/agentos-service; code=$?
[ "$code" = 78 ] || exit 1; echo "   ok: agentos-service without a checkout exits 78 (unit does not restart)"
AGENTOS_MODE=remote /usr/libexec/agentos/agentos-service || exit 1; echo "   ok: agentos-service in remote mode exits 0"
AGENTOS_MODE=bogus /usr/libexec/agentos/agentos-session cage; code=$?
[ "$code" = 78 ] || exit 1; echo "   ok: invalid AGENTOS_MODE refused (78)"
cat ~/.local/state/agentos/session.log 2>/dev/null | head -2 | sed 's/^/   session.log: /' || true
EOF
chown tester /home/tester/check.sh
su tester -s /bin/bash -c "bash /home/tester/check.sh 2>&1" | grep -v "^agentos-browser: \|^agentos-service: " 
[ "${PIPESTATUS[0]}" = 0 ]
echo "== session check passed"
