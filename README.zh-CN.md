[한국어](README.md) | [English](README.en.md) | [日本語](README.ja.md) | **简体中文**

# Agent OS

一个面向个人的自托管工作室,运行在 Apple Silicon 的 macOS 上,用于运维**基于 Pi 内核的 AgentOS 智能体**(包括编码和任务子智能体)、所有者的 Docker 管理、隔离的 Pi 任务以及知识库。连接主机上的 OpenClaw/Hermes 为可选项。

📖 完整文档(韩文): **https://jung-geun.github.io/agent-os/**

## 开发与验证环境

本系统在**基础款 M1 Mac mini(8GB 内存)** 上开发、测试和运行。运行中的系统本身就是验证系统:在最小的 Apple Silicon 配置上实际使用,检验内存与 CPU 占用、更新和恢复。这不代表性能保证。

## 系统要求

- Apple Silicon macOS 14+(或 Linux arm64/x64 — Linux 原生版)
- Docker Engine 28+(Linux ARM64)
- 仅源码安装需要: Command Line Tools、Node **24.22.1 及以上、25 以下**、pnpm 12.16.1(一键安装会自动获取 Node)
- 用作知识来源的独立 Obsidian vault 的绝对路径

## 安装

### 一键安装(推荐,无需 clone 仓库)

下载并安装发布在 GitHub Release 上的预构建安装包(已包含依赖)。无需构建工具、pnpm 或 npm 仓库,也不使用 sudo。

```sh
curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh
```

一次性指定版本和设置: `curl -fsSL …/install.sh | sh -s -- --version 1.2.3 --vault "$HOME/agentos-vault"`

如需从其他仓库(例如仅用于发布公开版本的仓库)获取发布包,请设置 `AGENTOS_RELEASE_REPO=owner/name`;如果使用镜像或内部服务器上的目录,请设置
`AGENTOS_RELEASE_BASE_URL=https://…/agentos`(资源文件和 `SHA256SUMS` 所在的位置)。全部选项: `sh install.sh --help`。

| | |
|---|---|
| 支持的平台 | macOS Apple Silicon(`darwin-arm64`,macOS 14+)、Linux `arm64`·`x64`(glibc: Debian 12+、Ubuntu 22.04+、Fedora 等;不含 Alpine/musl) |
| 执行内容 | 检测平台 → 下载发布包 `agentos-<版本>-<平台>.tar.gz` 和 `SHA256SUMS` → 校验和验证 → 如果没有 Node 24.22.1+,则从 nodejs.org 下载官方 tarball(并验证校验和) → 解压并运行 `agentos setup` → 提供 `agentos` 命令 |
| 安装位置 | 主目录: macOS 为 `~/Library/Application Support/AgentOS`,Linux 为 `~/.local/share/agentos`(可用 `AGENT_OS_HOME`/`--home` 修改)。代码位于 `<主目录>/releases/<版本>/`,当前版本为 `<主目录>/current`,Node 位于 `<主目录>/runtime/node/`,命令为 `~/.local/bin/agentos`(`--bin-dir`) |
| 已安装时 | 只把新版本添加到 `<主目录>/releases/`,当前版本保持不变。切换使用 `agentos update --version <版本>`(停止服务 → 切换 → 健康检查,失败则回滚)或 `install.sh --update` |
| 大小 | 安装包约 370 MB(解压后约 1.4 GB: 主要是 Claude Agent SDK 和 OpenClaw 的依赖) |

安装完成后,按提示继续:

```sh
agentos setup --vault "$HOME/agentos-vault"   # 配置(vault = 用作知识来源的文件夹;需要 Docker)
agentos up                                   # 启动 → 在 Web 控制台 http://127.0.0.1:4310 注册所有者
agentos service install                      # (可选) 登录时自动启动
agentos doctor                               # 检查
agentos connect                              # 连接第一个模型账号(引导式)
```

模型账号的连接步骤和常见错误: [docs/model-connections.md](docs/model-connections.md)(韩语)

外部代理(MCP): Claude Code、Codex 等通过 MCP 把任务交给 AgentOS,并立即或稍后查看结果(`agentos mcp`): [docs/mcp-server.md](docs/mcp-server.md)(韩语)

**更新**: 重新运行安装命令获取新版本,然后执行 `agentos update --version <版本>`(或 `install.sh --update`)。使用已下载的安装包文件时:
`agentos update --bundle agentos-<版本>-<平台>.tar.gz`。回滚使用 `agentos update --rollback`。

**卸载**:

```sh
agentos down; agentos service uninstall                 # 如果正在运行或已注册自动启动
rm ~/.local/bin/agentos
rm -rf "<主目录>/releases" "<主目录>/current" "<主目录>/runtime/node" "<主目录>/update"   # 仅删除代码。若要连数据一起删除,请删除整个 <主目录>(无法恢复)
```

### 从源码安装(开发用)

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

`up` 完成后会打开 Web 控制台。首位所有者需要在这台 Mac 的 loopback(或 SSH 本地隧道)上,用 `private/bootstrap-secret` 证明对主机的所有权,然后创建用户名(3–30 个字符)和密码(12–128 个字符)。详细步骤请参阅[快速开始](https://jung-geun.github.io/agent-os/getting-started/)。

如需使用终端工具 `agentos`,请安装一次:

```sh
pnpm agent-os install-cli   # 创建 ~/.local/bin/agentos 链接
```

## 终端工具 `agentos`

| 命令 | 说明 |
|---|---|
| `agentos` | 全屏 TUI(首页·检查·聊天·设置·日志) |
| `agentos doctor` / `agentos doctor --fix` | 检查问题 / 自动应用安全的修复 |
| `agentos status` | 服务·智能体·Discord·升级状态 |
| `agentos logs --follow` | 持续查看日志 |
| `agentos chat "消息"` | 发送消息并输出回复 |
| `agentos settings` | 列出、查看、修改设置 |
| `agentos up` / `down` | 启动、停止服务 |
| `agentos restart [--graceful] [--no-resume]` | 即使有任务在运行也立即重启全部服务,任务(含子代理)在重启后自动继续 (`--graceful` 等待完成,[docs/restart.md](docs/restart.md)) |
| `agentos connect` / `agentos connect --check` | 模型账号连接引导 / 诊断所有连接 |
| `agentos upgrade status` | 查看升级记录 |

## 常用运维命令

| 命令 | 说明 |
|---|---|
| `pnpm agent-os up` | 启动服务 |
| `pnpm agent-os down` | 停止服务(有任务在运行时使用 `--stop-active`) |
| `pnpm agent-os status` | 查看状态 |
| `pnpm agent-os doctor` | 只读检查 |
| `pnpm agent-os upgrade status` | 升级记录 |
| `pnpm agent-os install-service` | 注册登录时自动启动(LaunchAgent) |

## 更新

一键安装(发布包)请参阅上文“一键安装”中的**更新**。源码安装需先更新源码,再执行 `pnpm install --frozen-lockfile && pnpm build`,然后用 `pnpm agent-os down` → `pnpm agent-os up` 重启(Web 资源的哈希会改变,因此需要重启)。智能体自行升级的流程请参阅文档中的[自我升级](https://jung-geun.github.io/agent-os/self-upgrade/)。

## 文档

| 页面 | 内容 |
|---|---|
| [快速开始](https://jung-geun.github.io/agent-os/getting-started/) | 完整安装、所有者注册、账户重置 |
| [运维命令](https://jung-geun.github.io/agent-os/operations/) | `pnpm agent-os` 完整参考 |
| [终端工具](https://jung-geun.github.io/agent-os/terminal-cli/) | `agentos` TUI·doctor·chat·settings·认证 |
| [架构](https://jung-geun.github.io/agent-os/architecture/) | 当前架构、共享桌面 |
| [智能体聊天与模型](https://jung-geun.github.io/agent-os/agent-chat-models/) | 聊天、模型连接、Pi 运行 |
| [主机智能体](https://jung-geun.github.io/agent-os/host-agents/) | OpenClaw/Hermes 的安装·连接·MCP |
| [智能体的计算机](https://jung-geun.github.io/agent-os/agent-computer/) | VM/容器计算机、浏览器 |
| [Docker 控制台](https://jung-geun.github.io/agent-os/docker-console/) | 所有者 Docker 管理 |
| [定时例程](https://jung-geun.github.io/agent-os/routines/) | 重复执行 |
| [Agent Vault 与知识库](https://jung-geun.github.io/agent-os/agent-vault/) | 知识·记忆、删除工作环境 |
| [系统资源](https://jung-geun.github.io/agent-os/system-resources/) | 资源·内存·磁盘清理 |
| [备份与恢复](https://jung-geun.github.io/agent-os/backup-restore/) | 备份与还原 |
| [自我升级](https://jung-geun.github.io/agent-os/self-upgrade/) | `agentos_upgrade` 流程 |
| [验证与发布](https://jung-geun.github.io/agent-os/verification-release/) | 测试、CI 发布关卡 |
| [移动端·应用安装](https://jung-geun.github.io/agent-os/mobile/) | 添加到主屏幕 |

安装方法和运维原则请见 [DEPLOYMENT.md](DEPLOYMENT.md)(韩文)。

---

译自韩文原文 [README.md](README.md)。原文基准日期: 2026-12-17。

## 许可证

[MIT](LICENSE)。随附的第三方库和商标遵循其各自的许可与权利。
