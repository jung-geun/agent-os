[한국어](editions.md) | **English**

# AgentOS editions

> This English page covers the user-facing parts of [editions.md](editions.md): the editions overview, per-edition install and update, and the release artifacts.
> The developer-facing sections of the original (detection contract, capability comparison table, code impact, code locations, test lanes, roadmap) are not translated; see the Korean original.

AgentOS comes in three editions: macOS native, Linux native, and a dedicated OS for agents based on Fedora bootc.

| Edition | Code value | One-line summary |
|---|---|---|
| **macOS native** | `macos` | AgentOS installed on an Apple Silicon Mac. The main edition today |
| **Linux native** | `linux` | AgentOS installed on a Linux distribution you already use (Fedora/Ubuntu/Debian etc., x86_64 and arm64) |
| **AgentOS OS** | `os` | An agent-only OS image based on Fedora bootc |
| Docker image | `linux` + install method `container` | The Linux native edition shipped as a container image with the npm package (`ghcr.io/jung-geun/agentos`, [infra/docker/agentos/README.md](../infra/docker/agentos/README.md)). Not an edition, but an install method of Linux native |

The three editions use **the same source** (apps/control, apps/web, packages/*). What differs is how they are installed, run as a service, isolated and updated, plus the availability of a few features; in code these converge in one place (the capability profile in `packages/contracts/src/edition.ts`).

`agentos edition` (or `--json`) shows which edition this machine is running and why.

## Purpose, audience, installation and updates per edition

### macOS native (`macos`)
- **For:** owners with an Apple Silicon Mac. It is the reference platform and has every feature.
- **Install:** the npm package `npm i -g @agentos-ai/agentos` → `agentos setup [--install-service]` (code in `<home>/releases/<version>` + `<home>/current`; the LaunchAgent only points at current — [install.en.md](install.en.md)). For development: a source checkout + `pnpm install` + `pnpm agent-os setup` + `pnpm agent-os install-service`. The Mac app (apps/desktop-mac) is a shell around the web desktop.
- **Service:** the LaunchAgent `ai.agent-os.control` → a supervisor process starts host-bridge, the OpenShell sandbox gateway and Control.
- **Update:** an npm install uses `agentos update` (channel stable = dist-tag latest / beta; download, integrity and manifest check → stop service → DB snapshot → swap current → start → `/health/ready` → automatic rollback on failure, `--rollback`). Control only checks once a day and notifies (`update.auto`: off|check|download|apply; a new install stores off with the scheduled check on, no stored value means check); the owner applies the update. A source install (production) is updated with stable release tags (vX.Y.Z): it checks every 6 hours, and with `upgrade.autoRelease` (on by default) the runner backs up, applies, verifies, restarts and recovers on failure — independent of developer mode (the agent-update plugin). Tags are created only through `promote.sh` after verification ([release.md](release.md) part A). In developer mode, an `agentos_upgrade` proposal → owner approval → immediate apply is for urgent fixes. On an npm install, the proposal and approval of `agentos_upgrade` are refused with `409 package_install_update` ("use agentos update").

### Linux native (`linux`)
- **For:** owners who want to add AgentOS to a Linux distribution they already use (Fedora/Ubuntu/Debian etc., x86_64 and arm64). With a desktop it uses terminal windows and Chromium; without one it runs headless (used through the web console, Discord and so on).
- **Install:** the npm package `npm i -g @agentos-ai/agentos` → `agentos setup --install-service` (a systemd **user** unit `agentos.service` runs `<home>/current`; the home is `$XDG_DATA_HOME/agentos`). From source, use `scripts/install-linux.sh` (a regular user account, not root). To run without logging in: `sudo loginctl enable-linger <user>`.
- **Isolation and secrets:** exec isolation uses Landlock; secrets for external tools use the Secret Service (`secret-tool`). Docker is optional (for the Linux computer and images).
- **Update:** same as macOS: `agentos update` for an npm install, source self-upgrade for a source install.

### AgentOS OS (`os`)
- **For:** a dedicated device just for AgentOS (a mini PC, a VM). Single purpose.
- **Install:** build the bootc container image into a disk image or installer ISO (`bootc-image-builder`), or run `sudo bootc switch <image>` on an existing bootc system.
- **Layout:** read-only `/usr`; AgentOS runs as the systemd **system** service `agentos.service` included in the image (the stage-1 image still uses a global user unit — doctor recognizes both), a kiosk session (greetd + cage + Chromium → web desktop), and Docker built in.
- **Update:** per image. `sudo bootc upgrade` (applied at the next boot) / `sudo bootc switch` (another image or channel) / `sudo bootc rollback` (to the previous image). **It does not do source self-upgrade.**

### Docker image (Linux native, install method `container`)
- **Detection:** `AGENTOS_EDITION=container` (set in the image's ENV) → edition `linux`, `installMethod: 'container'`. Even without the variable, it is `container` when `/.dockerenv` exists and the npm package
  runs as is outside the AgentOS release tree (`<home>/releases/…`) (an image someone built directly from the package). A source checkout inside a container is `source`,
  and an npm release installed with `agentos setup` inside a container stays `npm`. `AGENTOS_INSTALL_METHOD` overrides all of them.
- **Layout:** `infra/docker/agentos/Containerfile` (multi-stage: rust:1-bookworm helpers → package build → `npm i -g` on node:24 bookworm-slim), tini → the supervisor in the foreground
  (host-bridge + Control), user `agentos` (uid 940), data in the `/data` volume. Control listens on `AGENT_OS_LISTEN_HOST=0.0.0.0` only in a container,
  and accepts the browser address `AGENT_OS_ORIGIN` (http loopback names only). Register the first owner with `docker exec -it agentos agentos owner bootstrap` (the direct-loopback condition is unchanged).
- **Capabilities:** the same as Linux native; Docker, VM and Chromium features that are not in the image start disabled. The agent's reach is the workspace (detected as a container), and exec uses Landlock.
- **Update:** replace the image (`docker pull`, then recreate with the same `/data` volume). `agentos update`, the `agentos_upgrade` proposal/approval, the runner and automatic release apply are
  refused with `409 container_image_update` ("replace the image with the new tag") — the same `assertSourceInstall` path as the OS edition and npm installs.
- **Publishing:** GitHub Actions `docker-publish`: dev → `edge`, main → `latest`,
  `vX.Y.Z` → `X.Y.Z`/`X.Y`, all with `sha-<short>`.

## Release artifacts

| Edition | Artifacts |
|---|---|
| macOS native | The npm package `@agentos-ai/agentos` + the platform package `-darwin-arm64` ([release.md](release.md)), source tags (development and source installs) + the Mac app |
| Linux native | The same npm package + the platform packages `-linux-arm64` and `-linux-x64`; for a source install, `scripts/install-linux.sh` and source tags |
| AgentOS OS | A bootc container image (OCI, published to a registry → fetched by `bootc upgrade`) and disk images (qcow2/raw/installer ISO, bootc-image-builder) |
| Docker image (Linux native) | `ghcr.io/jung-geun/agentos` (linux/amd64 and arm64), built from the same npm package — `infra/docker/agentos` |

The AgentOS OS image is built by putting the same source tag inside the image (`/usr`). So a source change reaches the OS in this order: "tag → image build → publish → bootc upgrade on the device".

---

Partially translated from the Korean [editions.md](editions.md). Source as of: 2026-12-17.
