#!/usr/bin/env bash
# Verification of the AgentOS Linux session and OS image in containers (works on a Mac with Docker Desktop).
# It cannot boot anything: it checks syntax, installation, unit/desktop/toml/xml validity, package availability,
# compositor flags and the launcher logic, and builds the bootc image (including `bootc container lint`).
#
#   infra/os/verify.sh session    Debian container: install.sh, systemd-analyze verify, desktop-file-validate, shellcheck,
#                                 tuigreet/cage/labwc flags, launcher behaviour with a stub browser
#   infra/os/verify.sh image      build infra/os/image/Containerfile (AgentOS inside) on a throwaway buildx builder, inspect it
#   infra/os/verify.sh boot       systemd as PID 1 in a container from the built image (part of image)
#   infra/os/verify.sh all        both
#   infra/os/verify.sh clean      remove what the image check left (builder, images)
#
# Environment: DOCKER (default docker), DEBIAN_IMAGE (debian:trixie), FEDORA_VERSION (45), VENDOR_DIR (~/code/agent-os/vendor),
# KEEP=1 keeps the built image.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
docker="${DOCKER:-docker}"
debian="${DEBIAN_IMAGE:-debian:trixie}"
fedora_version="${FEDORA_VERSION:-45}"
image_tag="localhost/agentos-os:verify"
builder="aos-os-verify"

session() {
  echo "== session check in $debian"
  "$docker" run --rm --name aos-os-verify-session -v "$here:/src:ro" "$debian" bash /src/verify-session-inside.sh
}

image() {
  # The image contains AgentOS: the checkout root is the build context and the vendored tarballs a named context
  # (the same build scripts/build-os-image.ts image runs; that one also records size and time).
  local root vendor
  root="$(cd "$here/../.." && pwd)"
  vendor="${VENDOR_DIR:-${AGENTOS_VENDOR_DIR:-$HOME/code/agent-os/vendor}}"
  [ -f "$vendor/openshell-sdk-0.1.6.tgz" ] || { echo "missing $vendor/openshell-sdk-0.1.6.tgz (VENDOR_DIR)" >&2; exit 2; }
  echo "== bootc image build (fedora-bootc:$fedora_version, AgentOS inside) on throwaway builder $builder"
  "$docker" buildx inspect "$builder" >/dev/null 2>&1 || "$docker" buildx create --name "$builder" --driver docker-container >/dev/null
  "$docker" buildx build --builder "$builder" --load --progress=plain \
    --build-context vendor="$vendor" --build-arg FEDORA_VERSION="$fedora_version" --build-arg IMAGE_VERSION=verify \
    -f "$here/image/Containerfile" -t "$image_tag" "$root"
  echo "== inspecting $image_tag"
  # shellcheck disable=SC2016  # the script runs inside the image; its $ expansions are meant for that shell
  "$docker" run --rm --name aos-os-verify-image "$image_tag" bash -euo pipefail -c '
    bootc container lint --no-truncate && echo "   bootc container lint: ok"
    echo "   edition: $(cat /usr/lib/agentos/edition), image-version: $(cat /usr/lib/agentos/image-version), $(grep ^VARIANT_ID= /etc/os-release)"
    echo "   default target: $(systemctl get-default)"
    for unit in agentos.service chrony-wait.service greetd.service docker.service tailscaled.service; do echo "   $unit: $(systemctl is-enabled $unit)"; done
    echo "   bootc-fetch-apply-updates.timer: $(systemctl is-enabled bootc-fetch-apply-updates.timer 2>/dev/null || true)"
    echo "   node: $(/usr/bin/node-24 -v); app: $(test -f /usr/lib/agentos/app/apps/web/dist/index.html && echo web built), host bridge $(stat -c "%U %a" /usr/lib/agentos/app/.build/host-bridge/host-bridge)"
    echo "   cage $(rpm -q --qf %{VERSION} cage), labwc $(rpm -q --qf %{VERSION} labwc), greetd $(rpm -q --qf %{VERSION} greetd), chromium $(rpm -q --qf %{VERSION} chromium), moby $(rpm -q --qf %{VERSION} moby-engine)"
    ! rpm -q gcc cargo >/dev/null 2>&1 && echo "   no compilers in the image"
    systemd-analyze verify /usr/lib/systemd/system/agentos.service && echo "   agentos.service: systemd-analyze verify ok"
    echo "   sessions: $(ls /usr/share/wayland-sessions/ | tr "\n" " ")"
  '
  boot
  echo "   image size: $("$docker" image inspect "$image_tag" --format '{{.Size}}' | awk '{printf "%.2f GB", $1/1e9}')"
  [ "${KEEP:-0}" = 1 ] || clean
  echo "== image check passed"
}

# systemd as PID 1 inside a privileged container: not a real boot (no kernel, bootloader, DRM or VT), but it runs the
# image's units for real: the AgentOS system service (first-boot setup, Control readiness), docker, greetd (tuigreet).
# The real boot is a VM: scripts/linux-vm.ts create --os-image / os-check (infra/os/image/README.md).
boot() {
  echo "== userspace boot of $image_tag (systemd in a privileged container)"
  "$docker" rm -f aos-os-verify-boot >/dev/null 2>&1 || true
  "$docker" run -d --privileged --name aos-os-verify-boot "$image_tag" /sbin/init >/dev/null
  # shellcheck disable=SC2016  # runs inside the container
  "$docker" exec aos-os-verify-boot bash -uo pipefail -c '
    ready=no; for _ in $(seq 1 60); do curl -fsS -m 3 http://127.0.0.1:4310/health/ready >/dev/null 2>&1 && { ready=yes; break; }; sleep 3; done
    echo "   system: $(systemctl is-system-running || true) (bootloader-update.service is expected to fail in a container)"
    for unit in agentos.service docker.service greetd.service; do echo "   $unit: $(systemctl is-active $unit)"; done
    echo "   /health/ready: $ready; /api/health: $(curl -fsS -m 3 http://127.0.0.1:4310/api/health)"
    journalctl -u agentos -o cat --no-pager | grep -m1 "first boot" | sed "s/^/   /"
    [ "$ready" = yes ]
  ' || { "$docker" rm -f aos-os-verify-boot >/dev/null; echo "   boot check failed" >&2; exit 1; }
  "$docker" rm -f aos-os-verify-boot >/dev/null
}

clean() {
  "$docker" image rm -f "$image_tag" >/dev/null 2>&1 || true
  "$docker" buildx rm "$builder" >/dev/null 2>&1 || true
  echo "   removed $image_tag and builder $builder (base images are left; remove with: $docker image rm quay.io/fedora/fedora-bootc:$fedora_version $debian)"
}

case "${1:-all}" in
  session) session ;;
  image) image ;;
  boot) boot ;;
  all) session; image ;;
  clean) clean ;;
  *) sed -n '2,14p' "$0"; exit 2 ;;
esac
