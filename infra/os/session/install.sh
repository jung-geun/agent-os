#!/bin/sh
# Installs the AgentOS desktop session files. Used as is on a normal Linux machine (as root), by the OS image build
# (infra/os/image/Containerfile) and by the verification (infra/os/verify.sh).
#
#   sudo ./install.sh                         # into /usr
#   sudo ./install.sh --with-greetd           # also write /etc/greetd/config.toml (existing file is kept as .agentos-backup)
#   ./install.sh --destdir /tmp/stage         # staged install for packaging
#   ./install.sh --prefix /usr/local          # note: most login managers only list /usr/share/wayland-sessions
#
# Installed:
#   <prefix>/libexec/agentos/{agentos-session,agentos-browser,agentos-service,agentos-env}
#   <prefix>/lib/systemd/user/agentos.service
#   <prefix>/share/wayland-sessions/{agentos.desktop,agentos-labwc.desktop}
#   <prefix>/share/agentos/{session.env,boot.html,labwc/,greetd/config.toml}
set -eu

prefix=/usr
destdir=
with_greetd=0
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) prefix=$2; shift 2 ;;
    --destdir) destdir=$2; shift 2 ;;
    --with-greetd) with_greetd=1; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
case "$prefix" in /*) ;; *) echo "install.sh: --prefix must be absolute" >&2; exit 2 ;; esac

src=$(cd "$(dirname "$0")" && pwd)
libexec="$prefix/libexec"
D="$destdir"

# Copy with @LIBEXECDIR@ / @GREETER_USER@ substituted.
render() { # mode source target [greeter-user]
  install -d "$(dirname "$3")"
  sed -e "s|@LIBEXECDIR@|$libexec|g" -e "s|@GREETER_USER@|${4:-greeter}|g" "$2" > "$3.tmp.$$"
  chmod "$1" "$3.tmp.$$"
  mv -f "$3.tmp.$$" "$3"
}

for script in agentos-session agentos-browser agentos-service; do
  install -D -m 0755 "$src/$script" "$D$libexec/agentos/$script"
done
install -D -m 0644 "$src/agentos-env" "$D$libexec/agentos/agentos-env"
render 0644 "$src/agentos.service" "$D$prefix/lib/systemd/user/agentos.service"
render 0644 "$src/agentos.desktop" "$D$prefix/share/wayland-sessions/agentos.desktop"
render 0644 "$src/agentos-labwc.desktop" "$D$prefix/share/wayland-sessions/agentos-labwc.desktop"
install -D -m 0644 "$src/session.env" "$D$prefix/share/agentos/session.env"
install -D -m 0644 "$src/boot.html" "$D$prefix/share/agentos/boot.html"
install -D -m 0644 "$src/labwc/rc.xml" "$D$prefix/share/agentos/labwc/rc.xml"
install -D -m 0644 "$src/labwc/environment" "$D$prefix/share/agentos/labwc/environment"

# The greeter account differs per distribution (Fedora: greetd, Debian: _greetd); use the one that exists.
greeter=greeter
for candidate in greeter greetd _greetd; do
  if getent passwd "$candidate" >/dev/null 2>&1; then greeter=$candidate; break; fi
done
render 0644 "$src/greetd-config.toml" "$D$prefix/share/agentos/greetd/config.toml" "$greeter"

if [ "$with_greetd" = 1 ]; then
  target="$D/etc/greetd/config.toml"
  if [ -f "$target" ] && ! cmp -s "$target" "$D$prefix/share/agentos/greetd/config.toml"; then
    cp -p "$target" "$target.agentos-backup"
  fi
  install -D -m 0644 "$D$prefix/share/agentos/greetd/config.toml" "$target"
fi

[ "$prefix" = /usr ] || echo "install.sh: note: sessions are in $prefix/share/wayland-sessions; login managers usually list only /usr/share/wayland-sessions" >&2
echo "AgentOS session installed under ${D:-}$prefix (greeter user: $greeter, greetd config: $([ "$with_greetd" = 1 ] && echo written || echo not touched))"
