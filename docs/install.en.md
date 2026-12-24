[한국어](install.md) | **English**

# Installing and updating AgentOS (npm package — macOS native · Linux native)

The macOS native and Linux native editions ([editions.en.md](editions.en.md)) are installed as an **npm package** and updated with `agentos update`.
AgentOS OS (the bootc image) is updated as an image, so this document does not apply to it. For a source checkout install (for development), see "Source install" at the bottom.

> **Even before it is published to npm**, you can install the same layout (`<home>/releases` + `current`) from a GitHub release bundle: README "Quick install" ([README.en.md](../README.en.md)),
> [release.md](release.md) "C. GitHub release bundle" (Korean; `curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh`).
>
> The package name is `@agentos-ai/agentos` (provisional). It has not been published to npm yet — see "What the owner has to do" in [release.md](release.md).
> The name is changed in one place, `PACKAGE_NAME` in `packages/contracts/src/npm-package.ts`.

## 1. Preparation

- **Node 24.22.1 or later, 24.x** (`node -v`). macOS: the nodejs.org installer, nvm, or Homebrew `node@24`. Linux: Fedora `sudo dnf install nodejs24`,
  Ubuntu/Debian NodeSource, or the linux-x64/linux-arm64 tarball from nodejs.org.
- An npm global folder you can use **without sudo**. If `npm config get prefix` is root-owned, such as `/usr/local`, switch to a folder in your home directory:
  `npm config set prefix ~/.npm-global`, then `export PATH="$HOME/.npm-global/bin:$PATH"` (add it to your shell profile). nvm/fnm/volta already use a user folder.
  (Same reason as Claude Code: if you install with sudo, updates need sudo too, and AgentOS is a per-user install, so it refuses to run as root.)
- Supported platforms: macOS Apple Silicon (darwin-arm64), Linux arm64, Linux x64. Other platforms install, but have no native helpers, and `agentos doctor` tells you so.

## 2. Installation

```sh
npm install -g @agentos-ai/agentos --ignore-scripts   # or: npx @agentos-ai/agentos install
agentos setup --install-service                      # first install: release, current link, native helpers, settings, auto start
agentos doctor                                       # verify
```

- The package **does not use install scripts (postinstall).** npm 12 blocks install scripts by default, and an install script runs arbitrary code with the
  privileges of whoever installs it (the npm 12 issue in the OpenClaw documentation). `--ignore-scripts` also blocks the scripts of dependencies (the current pnpm
  install likewise blocks the build scripts of openclaw and others). `agentos setup` does the first-run work.
- `agentos setup` options: `--vault PATH` (default `<home>/vault`), `--port N` (Control, default 4310), `--gateway-port N`, `--mem0-port N` (when running two
  AgentOS instances on one machine), `--install-service` (start automatically at login), `--registry URL` (private registry), `--link-cli` (when installed via npx and `agentos` is not on the PATH,
  creates the `~/.local/bin/agentos` link), `--provider openai|anthropic --key-file FILE`.
- After installing, register the owner and choose a model in the web console (`http://127.0.0.1:4310`).

### Where things are installed

The data home is the same as for a source install — macOS `~/Library/Application Support/AgentOS`, Linux `$XDG_DATA_HOME/agentos` (default `~/.local/share/agentos`).
You can change it with `AGENT_OS_HOME` or `--home`.

```
<home>/
  private/               settings, secrets, DB (agent-os.db), logs — untouched by updates (update-backups/: DB snapshots taken right before an update)
  vault/, library/, …     data — untouched by updates
  releases/<version>/     code per version (npm global prefix layout: lib/node_modules/@agentos-ai/agentos)
  current -> releases/<version>/lib/node_modules/@agentos-ai/agentos
  update/                state.json (current, previous, last result), check.json (Control's check result), cache/ (downloaded tarballs), update.lock
```

- **The service (LaunchAgent `ai.agent-os.control` / systemd user unit `agentos.service`) only points at `<home>/current`.** An update only
  swaps the link; the service definition stays as it is (`scripts/install-root.ts`: the active release refers to its own path as `<home>/current`).
- The global package installed with `npm i -g` is **only a bootstrap**. The `agentos` command hands over to the release in `<home>/current` when it exists. So
  replacing the global package with `npm i -g` does not break the running service (npm deletes and writes in place, which can break a running program — see the Claude Code documentation).
  Always apply a new version with `agentos update`.
- The native helpers (host-bridge, host-pty, the macOS VZ runner and sensors, the Linux exec sandbox) ship in the platform package `@agentos-ai/agentos-<os>-<arch>`
  (optionalDependencies, the way Claude Code and Codex do it), and `agentos setup`/`agentos update` copy them to `<release>/.build/` with owner-only (0700) permissions.
  They are not copied if the hash differs from the platform package manifest.

## 3. Updating

```sh
agentos update --check            # only check whether a new version exists
agentos update                    # download and apply (asks for confirmation in a terminal; use --yes in scripts)
agentos update status             # current and previous version, channel, last check and result, service definition
```

What `agentos update` does (if a step fails it stops right there, and a failure after the switch rolls back automatically):

1. Reads the channel's dist-tag from the registry (stable → `latest`, beta → `beta`). `--version X` selects a specific version (downgrades included).
2. Downloads the tarball and compares it with the registry's `integrity` (sha512) and `shasum`. If they differ, it is discarded.
3. Installs it **next to the running release** with `npm install -g --prefix <home>/releases/<version>.staging-… <tarball> --ignore-scripts --omit=dev`.
4. Checks `manifest.json` (sha256 of every file, the package.json hash), prepares the workspace links and native helpers, and has **the new release itself** run
   `agentos package verify` (dependency loading, manifest, install method). Up to here the service is untouched.
5. If the service is running, stops it with **the current release's** `agentos down` (refused if an isolated job is in progress — nothing changes).
6. DB snapshot: copies `private/agent-os.db` (+wal/shm) to `private/update-backups/<time>-<previous version>/` (the latest 3 are kept).
7. Atomically replaces `<home>/current` with the new release (creates a new link and renames it).
8. If a LaunchAgent/systemd unit exists, restarts it (`launchctl kickstart -k` / `systemctl --user restart`), then runs the new release's `agentos up`.
9. Waits for `/health/ready` (180 seconds by default, `--health-timeout`).
10. On failure: stops the new version → if the new version changed the DB, restores the snapshot (the changed DB is kept in `after-failed-update/` inside the snapshot folder) → points current back at the previous
    release → starts the previous version and checks its health. That version's "rolled back" count is recorded, and a version rolled back twice is not picked automatically again (the OpenClaw way).
11. By default, retains only the current release and the last predecessor that actually ran successfully. Draining generations pin their release until they exit. Cleanup removes stale staging directories and superseded downloads only in `<home>/releases` and `<home>/update/cache`.

If the service is off, steps 5, 8 and 9 are skipped: only the link is changed, and it tells you "applied from the next `agentos up`". The release only enters successful history after it becomes ready.

### Channels

| Channel | npm dist-tag | Purpose |
|---|---|---|
| `stable` (default) | `latest` | Verified releases |
| `beta` | `beta` | Try things early |

`agentos update --channel beta` (changes and saves it) or the setting `update.channel` (web console, or the agent's `agentos_settings`; administrators). For a different version just once: `--version X`.

### Automatic updates

The setting `update.auto` (default `check`):

| Value | Behavior |
|---|---|
| `off` | Does not check |
| `check` | Control checks the registry once a day and notifies once if there is a new version (automation event `release.available` → hooks and channels); the result is in `<home>/update/check.json` |
| `download` | The above, plus it downloads the tarball and verifies its integrity (does not apply it). `agentos update` uses what was downloaded |

**The owner always applies updates with `agentos update`.** Applying means stopping and restarting Control itself, so Control does not do it (OpenClaw also has automatic apply
off by default). The environment variable `AGENTOS_DISABLE_UPDATES=1` blocks `agentos update` itself.

### Rolling back

```sh
agentos update --rollback         # to the previous release (stop service → swap current → start → health check)
agentos update --version 1.2.3    # an old version that was not kept is downloaded again
```

Without a stored `update.keepReleases`, the default is 2. A stored value (including `3`, the former default) is preserved: it cannot be distinguished from an intentional choice. Failed and rolled-back versions do not count as the last healthy release. `agentos update list` and the update screen distinguish local releases from releases that require a download.

`agentos update apply --version X` downloads the exact release when it is not local: the platform bundle and checksums from GitHub tag `vX`, or the tarball from the npm registry. `install.sh --version X --update` also uses the updater for the switch. Both check DB compatibility before switching and never undo migrations.

If a direct downgrade is blocked:

1. Run `agentos update list --limit 30` and find the next older release.
2. Run `agentos update apply --version <intermediate-version>` and verify the release is healthy.
3. Repeat until you reach the target. Each step must pass the same compatibility check. If it is still blocked, stop and consider restoring a backup compatible with the target; intermediate releases do not undo incompatible migrations.

An automatic rollback after failed startup restores the update snapshot if necessary. Snapshots are kept in `private/update-backups/`.

## 4. Uninstalling

```sh
agentos down
agentos service uninstall          # if you registered auto start
npm uninstall -g @agentos-ai/agentos
rm -rf "<home>/releases" "<home>/current" "<home>/update"   # removes code only. To delete data too, remove the whole <home> (irreversible)
```

## 5. Troubleshooting

| Symptom | Check / fix |
|---|---|
| `아직 설치되지 않았습니다. 먼저 agentos setup` ("Not installed yet. Run agentos setup first") | Only the global package exists and there is no `<home>/current` → `agentos setup` |
| `agentos doctor`: package integrity mismatch | A release file was changed → download it again with `agentos update --version <current version>` |
| No native helper (host-bridge is required) | npm skipped the platform package (optional) (`--omit=optional`, unsupported platform, or not in the registry) → `npm i -g @agentos-ai/agentos-<os>-<arch>`, then `agentos setup` |
| `다른 agentos update가 진행 중` ("another agentos update is in progress") | The pid in `<home>/update/update.lock` is alive. If the pid is dead, the next run takes the lock over automatically |
| The update stops with "failed to stop the service" | An isolated job is in progress → try again after it finishes. Nothing was changed and the new release stays prepared |
| Rolled back after an update | The last result of `agentos update status`, and `<home>/private/control.log`. A version rolled back twice is dropped from automatic suggestions |
| `npm install` permission error | The global prefix is root-owned → see "without sudo" in section 1 |
| A second AgentOS on one machine (for testing) | `AGENT_OS_HOME=/private/tmp/x agentos setup --port 4410 --gateway-port 17771 --mem0-port 18988`. Next to an existing AgentOS on macOS, start it with `AGENT_OS_SANDBOX_GATEWAY=off` to turn off the sandbox gateway |
| Control exits immediately with `VZ storage must be a canonical private owner directory` | The home path contains a symbolic link (on macOS `/tmp` is a link to `/private/tmp`) → use the real path as the home |
| `agentos up` reports "readiness timed out" after 3 minutes and `supervisor.log` is empty | A bug in builds before 0.1.0-test.2 (the service entry file silently exited under the `current` link). Current builds run the entry file with `--preserve-symlinks-main` → `agentos update` |

The "Install" group of `agentos doctor` checks: package integrity (manifest), the active release (current), native helpers, and the last update.

## 6. Source install (for development) and migrating

A source checkout (`pnpm install`, `pnpm agent-os setup`, `scripts/install-linux.sh`) is updated as before, through `agentos_upgrade` (agent proposal → owner approval) and release
tags. The install method is detected automatically (`installMethod` in `agentos edition --json`, and the `manifest.json` at the install root). On an npm install,
the proposal, approval, rollback and automatic release apply of `agentos_upgrade` are refused with `409 package_install_update`, which points to `agentos update` (preparing and planning still work).

### Migrating from a source install to the npm package

```sh
agentos migrate-to-package --dry-run     # only shows what would change (changes nothing)
```

Only the **code location, the service definition and the `agentos` command** change; data (the home, private/, the vault) stays as it is. The steps (done by hand in this version):

1. Back up (`tsx scripts/backup.ts create`) and note the checkout's commit and local changes
2. `npm i -g @agentos-ai/agentos --ignore-scripts`
3. Stop the service with the current install (`<checkout>/scripts/bin/agentos down`) — because the path in the service record changes
4. `agentos setup` (for an already configured home: settings stay the same; only the release, current and native helpers are set up)
5. Back up the service definition and run `uninstall-service` with the current install → `agentos service install` (new path `<home>/current/scripts/agent-os.ts`)
6. `agentos up` → `agentos doctor` → `agentos update status`

To go back: the checkout is not deleted, so after `agentos down`, run `pnpm agent-os install-service` / `scripts/bin/agentos up` in the checkout. Deleting `current` and `releases/`
does not affect the data.

### Design note: agent self-upgrade on an npm install (not implemented yet)

To make `agentos_upgrade` usable on an npm install, create a "local release": apply the approved proposal to a copy of the current release (`releases/<version>+local.N`, an APFS/reflink clone),
recompute that release's manifest (`sourceHash` based on the changed source, marked `localOf: <version>`), run `agentos package verify`, then do the same
switch, health check and rollback as steps 4–11 of the update above. The next `agentos update` compares a `+local` version as equal to its base version (semver build metadata does not affect ordering)
and tells you there are local changes and asks whether to overwrite them. This was too large in scope for now, so it is left as refusal plus guidance.

---

Translated from the Korean [install.md](install.md). Source as of: 2026-12-17.
