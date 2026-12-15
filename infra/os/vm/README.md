# infra/os/vm — Linux VM on this Mac (Fedora, Virtualization.framework)

A Fedora Linux VM on an Apple Silicon Mac for running and porting AgentOS on Linux (roadmap 3a/4a; owner decision: Fedora
family, final distribution Fedora bootc, Linux port VM-based). No QEMU, Lima, UTM, tart or Podman is needed: the VM runs on
Apple's Virtualization.framework through a small signed runner.

| Part | File |
|---|---|
| VM runner (UEFI boot of an arm64 Linux disk) | `infra/vz/vz-linux-runner.swift` → `.build/vz/vz-linux-runner` |
| Build + ad-hoc signature (`com.apple.security.virtualization`, the shared `infra/vz/vz-entitlements.plist`) | `scripts/build-vz.ts` (`pnpm vz:build`, or `… build-vz.ts vz-linux-runner`) |
| VM lifecycle, image, cloud-init, provisioning, sync | `scripts/linux-vm.ts` |
| Unit tests (no VM boot) | `tests/integration/linux-vm.test.ts` |

## Use

```sh
pnpm vz:build                                   # once: builds and signs both VZ runners
T="node --import ./node_modules/tsx/dist/loader.mjs scripts/linux-vm.ts"
$T create                 # --name dev --disk 30G --cpus 2 --memory 2560 --image fedora-cloud (defaults)
$T start                  # background; waits for DHCP, SSH and cloud-init (first boot ~10 s after the image is ready)
$T provision              # Node 24 + pnpm + git/gcc/make/python3 + rustup + chromium + poppler + ffmpeg-free + espeak-ng + tmux
$T sync                   # this working copy -> ~/agent-os in the VM (node_modules stays VM-local)
$T agentos --timeout 90   # in the VM: pnpm install --frozen-lockfile, tsc, agent-os doctor/setup, host-bridge build if missing,
                         # agent-os up (--foreground: up --foreground for --timeout s), /health/ready probe, down + cleanup;
                         # exit 0 when Control was ready; log kept on the Mac (agentos-attempt.log)
$T ssh                    # shell as user agentos;  $T ssh -- uname -a
$T status | ip | stop
$T destroy --yes          # deletes the VM directory and disk (the image cache stays)
```

`--name` selects another VM; each has its own directory, MAC, SSH keys and disk.

AgentOS OS edition disks (`scripts/build-os-image.ts disk`, see [../image/README.md](../image/README.md)):

```sh
$T create --name os --os-image --image ".../vm/os-image/<version>/disk.raw"   # APFS clone (cp -c), no cloud-init seed, 3072 MiB
$T start --name os --gui   # the virtio-gpu window shows greetd -> cage -> Chromium kiosk on http://127.0.0.1:4310
$T os-check --name os      # edition, image-version, os-release, bootc status, agentos.service, /health/ready, /api/health, kiosk
$T ssh --name os -- bootc status   # as root with the key the disk was built with; the host key is trusted on first use
```

## Layout

`~/Library/Application Support/AgentOS/vm/` (0700; `AGENTOS_VM_HOME` overrides it)

- `images/` — download cache: `Fedora-Cloud-Base-Generic-<N>-<C>.aarch64.qcow2` and its release `CHECKSUM`.
- `linux/<name>/` (0700, files 0600)
  - `disk.raw` — root disk, sparse, `--disk` bytes; cloud-init `growpart` + `resize_rootfs` grow the btrfs root on first boot.
  - `efi-vars`, `machine-id` — UEFI variable store and stable `VZGenericMachineIdentifier`.
  - `seed.iso` — cloud-init NoCloud (`hdiutil makehybrid -iso -joliet`, volume `cidata`), attached read-only as a second disk on every boot.
  - `ssh/` — `id_ed25519` (login key of this VM only), `host_ed25519` (the guest's host key, generated on the Mac and handed in by
    cloud-init, so `known_hosts` is pinned before the first connection: `StrictHostKeyChecking yes`, `HostKeyAlias agentos-vm-<name>`),
    `config` (written with the current IP; `ssh -F …/ssh/config agentos-vm-<name>` works directly).
  - `console.log` — the guest's virtio console (`hvc0`): first boot mirrors the journal there, later boots have `console=hvc0`.
  - `runner.log` — the runner's JSON lines (`state` starting/running/stopping/stopped/error, `ip`, `diagnostic`); `runner.lock` holds its pid.
  - `vm.json` — CPU, memory, disk, MAC, share, image source and sha256.
  - `provision.log`, `agentos-attempt.log` — output of the last provision / agentos run.

## How it works

- **Image**: the newest Fedora release with a Cloud Base *Generic* aarch64 image is found in the directory listings of
  `https://dl.fedoraproject.org/pub/fedora/linux/releases/`; the file is verified with that release's `CHECKSUM` (sha256) before use
  and again on every cache hit. Fedora 45 publishes this image only as qcow2 (its single aarch64 `raw.xz` is the AmazonEC2 variant,
  built for NVMe/ENA and the EC2 datasource), so `scripts/linux-vm.ts` converts qcow2 → sparse raw itself (zlib clusters; result
  byte-identical to `qemu-img convert -O raw`, checked once with Docker `alpine` + `qemu-img`). `--image PATH` also takes a local
  `.raw`/`.img` (APFS clone), `.qcow2` or `.raw.xz` (`xz`, else Xcode's `python3` lzma, else Docker `alpine`).
  The `CHECKSUM` PGP signature is not verified (no `gpg` on this Mac); the trust is HTTPS to dl.fedoraproject.org.
- **Runner** (`vz-linux-runner run …`): `VZEFIBootLoader` + file `VZEFIVariableStore`, `VZGenericPlatformConfiguration`, virtio-blk
  root (`cachingMode .cached`, `synchronizationMode .fsync`) + read-only seed, `VZNATNetworkDeviceAttachment` with a fixed locally
  administered MAC, virtio console → `console.log`, virtiofs tag `agentos-src` (read-only unless `--share-writable`), entropy,
  memory balloon, optional `--gui` (`VZVirtioGraphicsDeviceConfiguration` 1280×800 + window, default headless). SIGTERM/SIGINT:
  `requestStop`, forced stop after `--stop-timeout` (60 s). Also `capabilities`, `validate …`, `lease-ip <mac>`.
- **IP**: macOS `bootpd` writes `/var/db/dhcpd_leases`; the newest lease for the VM's MAC is used (bootpd drops leading zeros:
  `hw_address=1,2:0:c:1:2:3`).
- **cloud-init**: user `agentos` (wheel, `NOPASSWD` sudo, password locked, the VM key only), no root or password SSH, host name
  `agentos-<name>`, fstab `agentos-src /mnt/agentos-src virtiofs ro,nofail`, no package installs at boot (provision does that).
- **provision** (idempotent, ~2 min the first time, ~1 s after): dnf packages, Node from `https://nodejs.org/dist/latest-v24.x/`
  checked against `SHASUMS256.txt` into `/opt/node-<v>` (+ `/usr/local/bin` links), corepack + the `packageManager` pnpm, rustup
  minimal profile (Fedora `rustup` package), a 2 GiB swap file only if the guest has < 1 GiB swap (Fedora already has zram).
- **sync**: when `/mnt/agentos-src` is mounted the copy happens inside the VM (`rsync -a --delete` from virtiofs, fast); otherwise
  host `rsync` over SSH (`AGENTOS_VM_SYNC=ssh` forces it). Excluded: `node_modules`, `.build`, `apps/*/dist`, `.git`, `.web-builds`,
  `.qa`, `.private*`, `.env*`, `coverage`, `vendor`. `vendor/*.tgz` pinned in `pnpm-lock.yaml` are copied separately after their
  sha512 integrity is checked — from the source tree, else from the installed AgentOS (`~/code/agent-os/vendor`, or `AGENTOS_VENDOR_DIR`),
  because the working copy has no `vendor/`.

## Memory (8 GB Mac)

The default VM is 2 CPU / 2560 MiB. With Docker Desktop (≈4 GB) running too, macOS swaps; keep heavy Docker work and the VM
apart, stop the VM when done (`stop`), and do not raise `--memory` above ~3 GB on an 8 GB Mac (`create` warns). The disk is
sparse: a fresh VM uses ~0.9 GB; after provision + `pnpm install` it measured 3.7 GB (btrfs zstd compression in the guest).

## Known limits

- **Disk caching**: with the default `.automatic` caching the Fedora guest hit a kernel `list_add corruption` BUG on first boot and
  the btrfs root was left with unreadable inodes — the problem reported in https://github.com/lima-vm/lima/issues/1957 and
  https://github.com/utmapp/UTM/issues/4840. The runner therefore uses `.cached` + `.fsync` like Lima (https://github.com/lima-vm/lima/pull/2026).
- **Stop**: Fedora 45 did not power off on Virtualization.framework's stop request in testing, so `stop` runs `sudo systemctl poweroff`
  over SSH first and falls back to the runner's request + forced stop.
- **AgentOS in the VM** (`agentos`, 2026-12-13): `pnpm install --frozen-lockfile`, `tsc --noEmit --singleThreaded` and `doctor`
  pass on Linux arm64. The script builds the Rust host bridge in the guest when it is missing (`pnpm host-bridge:build`, ~11 s
  incremental), then Control starts without Docker and `/health/ready` answers `{"ready":true}` on 127.0.0.1:4310. Still open
  (Linux-port work, roadmap 3a): Control logs "browser could not confirm a clean state", "Compute admission remains closed" and
  "effector … settlement remains fenced" at start, and shutdown (`up` on SIGTERM, `down`) fails with `Local operator endpoint
  returned 503` because `POST /api/operator/maintenance` needs Docker (`browser-sandbox.ts`). The script therefore runs `down`,
  then TERM/KILLs the leftover `--agent-os-home` processes itself. Docker is not provisioned in the VM.
- No GPU acceleration, no Rosetta, no USB, no snapshots. One runner per VM (lock). Only the Mac user who created it can use it.
- The real boot of the bootc image (roadmap 6.3) needs a disk built from `infra/os/image` (bootc-image-builder → raw); once one exists,
  `create --image /path/disk.raw` boots it the same way (UEFI, `--gui` for the graphical session).

## References

- Virtualization.framework: https://developer.apple.com/documentation/virtualization/vzefibootloader ·
  https://developer.apple.com/documentation/virtualization/running-gui-linux-in-a-virtual-machine-on-a-mac ·
  https://developer.apple.com/documentation/virtualization/vzvirtiofilesystemdeviceconfiguration
- Fedora images: https://dl.fedoraproject.org/pub/fedora/linux/releases/ · verification: https://fedoraproject.org/security/
- cloud-init NoCloud: https://cloudinit.readthedocs.io/en/latest/reference/datasources/nocloud.html
- qcow2 format: https://www.qemu.org/docs/master/interop/qcow2.html
- Node.js downloads and checksums: https://nodejs.org/dist/latest-v24.x/
