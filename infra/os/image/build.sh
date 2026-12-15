#!/usr/bin/env bash
# Builds the AgentOS OS edition image and, from it, disk or installer images.
#
# On a Mac with Docker Desktop use scripts/build-os-image.ts (image, disk --method bib|bootc, push, registry): it checks
# the vendored tarballs, records sizes and times and makes the raw disk the VM tool boots (infra/os/image/README.md).
# This script is the short path for a Linux build host with rootful Podman (or CI):
#
#   infra/os/image/build.sh image                        OCI image localhost/agentos-os:dev (context: the checkout root)
#   infra/os/image/build.sh disk qcow2|raw|anaconda-iso   disk/installer image into $OUTPUT (needs rootful podman)
#   infra/os/image/build.sh push REGISTRY/NAME:TAG       tag and push for `bootc switch` / `bootc upgrade`
#
# Environment:
#   ENGINE          docker | podman (default: podman when present, else docker)
#   VENDOR_DIR      folder with vendor/openshell-sdk-0.1.6.tgz (default $AGENTOS_VENDOR_DIR or ~/code/agent-os/vendor)
#   IMAGE_VERSION   version written to /usr/lib/agentos/image-version (default <package.json version>-<UTC yyyymmdd.HHMM>)
#   HARDWARE        vm | pc (pc adds linux-firmware and Wi-Fi; default vm)
#   PLATFORM        linux/arm64 | linux/amd64 (default: the build machine's architecture)
#   ROOTFS          root filesystem of disk images: xfs | ext4 | btrfs (default xfs; Fedora bootc has no default)
#   BIB_CONFIG      bootc-image-builder config (default image/bib-config.toml; copy bib-config.example.toml)
#   OUTPUT          output folder of disk images (default /var/tmp/agentos-os-output; never inside the checkout)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
engine="${ENGINE:-$(command -v podman >/dev/null 2>&1 && echo podman || echo docker)}"
tag="localhost/agentos-os:dev"
platform="${PLATFORM:-}"
platform_args=()
arch_args=()
if [ -n "$platform" ]; then platform_args=(--platform "$platform"); arch_args=(--target-arch "${platform#linux/}"); fi

case "${1:-}" in
  image)
    vendor="${VENDOR_DIR:-${AGENTOS_VENDOR_DIR:-$HOME/code/agent-os/vendor}}"
    [ -f "$vendor/openshell-sdk-0.1.6.tgz" ] || { echo "missing $vendor/openshell-sdk-0.1.6.tgz (VENDOR_DIR)" >&2; exit 2; }
    version="${IMAGE_VERSION:-$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$root/package.json" | head -n 1)-$(date -u +%Y%m%d.%H%M)}"
    # pnpm verifies the tarball against the sha512 in pnpm-lock.yaml during the install inside the build.
    "$engine" build ${platform_args[@]+"${platform_args[@]}"} \
      --build-context vendor="$vendor" \
      --build-arg FEDORA_VERSION="${FEDORA_VERSION:-45}" --build-arg HARDWARE="${HARDWARE:-vm}" --build-arg IMAGE_VERSION="$version" \
      -f "$here/Containerfile" -t "$tag" -t "localhost/agentos-os:$version" "$root"
    echo "built $tag ($version)"
    ;;
  disk)
    type="${2:?disk type: qcow2, raw or anaconda-iso}"
    [ "$engine" = podman ] || { echo "bootc-image-builder reads the image from podman's container storage; use ENGINE=podman, or on a Mac: scripts/build-os-image.ts disk" >&2; exit 2; }
    config="${BIB_CONFIG:-$here/bib-config.toml}"
    [ -f "$config" ] || { echo "missing $config (copy bib-config.example.toml and put the owner's SSH key / user in it)" >&2; exit 2; }
    output="${OUTPUT:-/var/tmp/agentos-os-output}"
    mkdir -p "$output"
    # Documented invocation: https://github.com/osbuild/bootc-image-builder (rootful, privileged, host container storage).
    sudo podman run --rm -it --privileged --pull=newer \
      --security-opt label=type:unconfined_t \
      -v "$config:/config.toml:ro" \
      -v "$output:/output" \
      -v /var/lib/containers/storage:/var/lib/containers/storage \
      quay.io/centos-bootc/bootc-image-builder:latest \
      --type "$type" --rootfs "${ROOTFS:-xfs}" ${arch_args[@]+"${arch_args[@]}"} "$tag"
    echo "disk image in $output/"
    ;;
  push)
    ref="${2:?registry reference, e.g. ghcr.io/OWNER/agentos-os:stable}"
    "$engine" tag "$tag" "$ref"
    "$engine" push "$ref"
    echo "pushed $ref; on a machine: sudo bootc switch $ref (once), then sudo bootc upgrade"
    ;;
  *)
    sed -n '2,21p' "$0"
    exit 2
    ;;
esac
