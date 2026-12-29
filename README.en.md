[한국어](README.md) | **English** | [日本語](README.ja.md) | [简体中文](README.zh-CN.md)

# Agent OS

A single-owner, self-hosted workbench for macOS on Apple Silicon that runs **AgentOS agents built on the Pi core** (including coding and task sub-agents), owner-controlled Docker management, isolated Pi jobs, and knowledge. Connecting host OpenClaw/Hermes is optional.

📖 Full documentation (Korean): **https://jung-geun.github.io/agent-os/**

## Development and verification environment

This system is developed, tested and operated on a **base-model M1 Mac mini (8 GB of memory)**. The running system is its own verification system: features are used on the smallest Apple Silicon configuration, so low memory and CPU use, updates and recovery are checked in daily use. This is not a performance guarantee.

## Requirements

- Apple Silicon macOS 14+ (or Linux arm64/x64 — the Linux native edition)
- Docker Engine 28+ (Linux ARM64)
- Source install only: Command Line Tools, Node **24.22.1 or later, below 25**, pnpm 12.16.1 (the quick install downloads Node by itself)
- The absolute path of a separate Obsidian vault to use as the knowledge source

## Installation

### Quick install (recommended, no repository clone)

This downloads and installs the prebuilt bundle (dependencies included) attached to a GitHub release. It needs no build tools, pnpm or npm registry, and does not use sudo.

```sh
curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh
```

A specific version and settings in one go: `curl -fsSL …/install.sh | sh -s -- --version 1.2.3 --vault "$HOME/agentos-vault"`

To fetch releases from a different repository (for example a repository that only hosts public releases), set `AGENTOS_RELEASE_REPO=owner/name`. For a folder on a mirror or an in-house server, set
`AGENTOS_RELEASE_BASE_URL=https://…/agentos` (where the assets and `SHA256SUMS` live). All options: `sh install.sh --help`.

| | |
|---|---|
| Supported platforms | macOS Apple Silicon (`darwin-arm64`, macOS 14+), Linux `arm64` and `x64` (glibc: Debian 12+, Ubuntu 22.04+, Fedora, etc.; Alpine/musl excluded) |
| What it does | Detects the platform → downloads the release bundle `agentos-<version>-<platform>.tar.gz` and `SHA256SUMS` → verifies the checksum → if Node 24.22.1+ is missing, downloads the official tarball from nodejs.org (checksum verified) → unpacks, runs `agentos setup` → provides the `agentos` command |
| Install location | Home: macOS `~/Library/Application Support/AgentOS`, Linux `~/.local/share/agentos` (change with `AGENT_OS_HOME`/`--home`). Code in `<home>/releases/<version>/`, active version `<home>/current`, Node in `<home>/runtime/node/`, command `~/.local/bin/agentos` (`--bin-dir`) |
| If already installed | Only adds the new version under `<home>/releases/` and leaves the current version as is. Switch with `agentos update --version <version>` (stop service → switch → health check, roll back on failure) or `install.sh --update` |
| Size | Bundle about 370 MB (about 1.4 GB unpacked: mostly Claude Agent SDK and OpenClaw dependencies) |

When the installation finishes, follow the printed guidance:

```sh
agentos setup --vault "$HOME/agentos-vault"   # configure (vault = the folder used as the knowledge source; Docker required)
agentos up                                   # start → register the owner in the web console at http://127.0.0.1:4310
agentos service install                      # (optional) start automatically at login
agentos doctor                               # check
agentos connect                              # connect a first model account (guided)
```

Model accounts: see [docs/model-connections.md](docs/model-connections.md) (Korean) or the web console's **AI 프로바이더** screen.

External agents over MCP (Claude Code, Codex, any MCP client delegating tasks to AgentOS and checking results now or later; `agentos mcp`): [docs/mcp-server.md](docs/mcp-server.md) (Korean).

**Update**: run the install command again to fetch the new version, then `agentos update --version <version>` (or `install.sh --update`). With a bundle file you already downloaded:
`agentos update --bundle agentos-<version>-<platform>.tar.gz`. Roll back with `agentos update --rollback`.

**Uninstall**:

```sh
agentos down; agentos service uninstall                 # if it is running / registered for auto start
rm ~/.local/bin/agentos
rm -rf "<home>/releases" "<home>/current" "<home>/runtime/node" "<home>/update"   # code only. To delete data too, remove the whole <home> (irreversible)
```

### Install from source (for development)

```sh
git clone https://github.com/jung-geun/agent-os.git
cd agent-os
pnpm install --frozen-lockfile
pnpm build
pnpm metrics:build
pnpm images:build
pnpm agent-os setup --vault "/absolute/path/to/vault"
pnpm agent-os up
```

When `up` finishes, open the web console. The first owner proves host ownership with `private/bootstrap-secret` from this Mac's loopback (or an SSH local tunnel), then creates a user ID (3–30 characters) and a password (12–128 characters). For the full procedure see [Getting started](https://jung-geun.github.io/agent-os/getting-started/).

To use the `agentos` terminal tool, install it once:

```sh
pnpm agent-os install-cli   # creates the ~/.local/bin/agentos link
```

## The `agentos` terminal tool

| Command | Description |
|---|---|
| `agentos` | Full-screen TUI (home, checks, chat, settings, logs) |
| `agentos doctor` / `agentos doctor --fix` | Diagnose problems / apply safe fixes automatically |
| `agentos status` | Status of services, agents, Discord and upgrades |
| `agentos logs --follow` | Follow the logs |
| `agentos chat "message"` | Send a message and print the reply |
| `agentos settings` | List, read and change settings |
| `agentos up` / `down` | Start and stop the service |
| `agentos restart [--graceful] [--no-resume]` | Restart everything now, even while agents work: their work (sub-agents included) is recorded and continues automatically after the restart (`--graceful` waits for it to finish, [docs/restart.md](docs/restart.md)) |
| `agentos connect` / `agentos connect --check` | Guided model account connection / diagnose every connection |
| `agentos upgrade status` | Show the upgrade history |

## Common operation commands

| Command | Description |
|---|---|
| `pnpm agent-os up` | Start the service |
| `pnpm agent-os down` | Stop the service (use `--stop-active` if work is in progress) |
| `pnpm agent-os status` | Check status |
| `pnpm agent-os doctor` | Read-only check |
| `pnpm agent-os upgrade status` | Upgrade history |
| `pnpm agent-os install-service` | Register auto start at login (LaunchAgent) |

## Updating

For a quick install (release bundle), see **Update** under "Quick install" above. For a source install, update the source, run `pnpm install --frozen-lockfile && pnpm build`, then restart with `pnpm agent-os down` → `pnpm agent-os up` (a restart is required because the web asset hash changes). For how an agent upgrades itself, see [Self-upgrade](https://jung-geun.github.io/agent-os/self-upgrade/) in the documentation.

## Documentation

| Page | Contents |
|---|---|
| [Getting started](https://jung-geun.github.io/agent-os/getting-started/) | Full installation, owner registration, account reset |
| [Operation commands](https://jung-geun.github.io/agent-os/operations/) | Complete `pnpm agent-os` reference |
| [Terminal tool](https://jung-geun.github.io/agent-os/terminal-cli/) | `agentos` TUI, doctor, chat, settings, authentication |
| [Architecture](https://jung-geun.github.io/agent-os/architecture/) | Current architecture, shared desktop |
| [Agent chat and models](https://jung-geun.github.io/agent-os/agent-chat-models/) | Chat, model connections, Pi runs |
| [Host agents](https://jung-geun.github.io/agent-os/host-agents/) | Installing and connecting OpenClaw/Hermes, MCP |
| [The agent's computer](https://jung-geun.github.io/agent-os/agent-computer/) | VM/container computer, browser |
| [Docker console](https://jung-geun.github.io/agent-os/docker-console/) | Owner Docker management |
| [Scheduled routines](https://jung-geun.github.io/agent-os/routines/) | Recurring runs |
| [Agent Vault and knowledge](https://jung-geun.github.io/agent-os/agent-vault/) | Knowledge and memory, deleting work environments |
| [System resources](https://jung-geun.github.io/agent-os/system-resources/) | Resources, memory, disk cleanup |
| [Backup and restore](https://jung-geun.github.io/agent-os/backup-restore/) | Backup and restoration |
| [Self-upgrade](https://jung-geun.github.io/agent-os/self-upgrade/) | The `agentos_upgrade` flow |
| [Verification and release](https://jung-geun.github.io/agent-os/verification-release/) | Tests, CI release gates |
| [Mobile and app install](https://jung-geun.github.io/agent-os/mobile/) | Add to the home screen |

Installation methods and operating principles are in [DEPLOYMENT.md](DEPLOYMENT.md) (Korean).

---

Translated from the Korean [README.md](README.md). Source as of: 2026-12-17.

## License

[MIT](LICENSE). Bundled third-party libraries and trademarks remain under their own licenses and rights.
