[한국어](README.md) | [English](README.en.md) | **日本語** | [简体中文](README.zh-CN.md)

# Agent OS

Apple Silicon の macOS 上で、**Pi コアベースの AgentOS エージェント**(コーディング・タスク用サブエージェントを含む)、オーナーによる Docker 管理、隔離された Pi ジョブ、ナレッジを運用する、個人向けセルフホスト型ワークスペースです。ホストの OpenClaw/Hermes との接続は任意です。

📖 ドキュメント全文(韓国語): **https://jung-geun.github.io/agent-os/**

## 開発・検証環境

このシステムは**標準構成の M1 Mac mini(メモリ 8GB)** で開発、テスト、運用しています。システム自体が一つの検証システムです。最も小さい Apple Silicon 構成で実際に使いながら、メモリと CPU の使用量、更新、復旧を確認します。性能を保証するものではありません。

## 動作要件

- Apple Silicon macOS 14 以上(または Linux arm64/x64 — Linux ネイティブエディション)
- Docker Engine 28 以上(Linux ARM64)
- ソースインストールのみ: Command Line Tools、Node **24.22.1 以上 25 未満**、pnpm 12.16.1(簡単インストールは Node を自動で取得します)
- ナレッジの原本として使う、別の Obsidian vault の絶対パス

## インストール

### 簡単インストール(推奨・リポジトリの clone 不要)

GitHub リリースに公開されているビルド済みバンドル(依存関係を含む)をダウンロードしてインストールします。ビルドツール・pnpm・npm レジストリは不要で、sudo も使いません。

```sh
curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh
```

特定のバージョンや設定も一度に指定できます: `curl -fsSL …/install.sh | sh -s -- --version 1.2.3 --vault "$HOME/agentos-vault"`

別のリポジトリ(例: 公開リリース専用のリポジトリ)からリリースを取得するには `AGENTOS_RELEASE_REPO=owner/name` を、ミラーや社内サーバーのフォルダーを使う場合は
`AGENTOS_RELEASE_BASE_URL=https://…/agentos`(アセットと `SHA256SUMS` がある場所)を指定します。オプションの一覧: `sh install.sh --help`

| | |
|---|---|
| 対応プラットフォーム | macOS Apple Silicon(`darwin-arm64`、macOS 14 以上)、Linux `arm64`・`x64`(glibc: Debian 12+、Ubuntu 22.04+、Fedora など。Alpine/musl は除く) |
| 処理内容 | プラットフォーム検出 → リリースバンドル `agentos-<version>-<platform>.tar.gz` と `SHA256SUMS` を取得 → チェックサム確認 → Node 24.22.1 以上がなければ nodejs.org の公式 tarball を取得(チェックサム確認) → 展開して `agentos setup` を実行 → `agentos` コマンドを用意 |
| インストール先 | ホスト: macOS は `~/Library/Application Support/AgentOS`、Linux は `~/.local/share/agentos`(`AGENT_OS_HOME`/`--home` で変更可)。コードは `<home>/releases/<version>/`、有効なバージョンは `<home>/current`、Node は `<home>/runtime/node/`、コマンドは `~/.local/bin/agentos`(`--bin-dir`) |
| すでにインストール済みの場合 | 新しいバージョンだけを `<home>/releases/` に追加し、現在のバージョンはそのままにします。切り替えは `agentos update --version <version>`(サービス停止 → 切り替え → ヘルスチェック、失敗時はロールバック)または `install.sh --update` |
| サイズ | バンドルは約 370 MB(展開後は約 1.4 GB。大半は Claude Agent SDK と OpenClaw の依存関係) |

インストールが終わったら、表示される案内に従います。

```sh
agentos setup --vault "$HOME/agentos-vault"   # 設定(vault = ナレッジの原本にするフォルダー。Docker が必要)
agentos up                                   # 起動 → Web コンソール http://127.0.0.1:4310 でオーナーを登録
agentos service install                      # (任意) ログイン時に自動起動
agentos doctor                               # 診断
agentos connect                              # 最初のモデルアカウント接続(ガイド付き)
```

モデルアカウントの接続手順とよくあるエラー: [docs/model-connections.md](docs/model-connections.md)(韓国語)

外部エージェント(MCP): Claude Code・Codex などが MCP で AgentOS にタスクを任せ、結果をすぐ/後で確認(`agentos mcp`): [docs/mcp-server.md](docs/mcp-server.md)(韓国語)

**アップデート**: インストールコマンドをもう一度実行して新しいバージョンを取得し、`agentos update --version <version>`(または `install.sh --update`)を実行します。ダウンロード済みのバンドルファイルを使う場合は
`agentos update --bundle agentos-<version>-<platform>.tar.gz`。元に戻すには `agentos update --rollback`。

**アンインストール**:

```sh
agentos down; agentos service uninstall                 # 実行中、または自動起動を登録している場合
rm ~/.local/bin/agentos
rm -rf "<home>/releases" "<home>/current" "<home>/runtime/node" "<home>/update"   # コードのみ。データも消す場合は <home> 全体を削除(元に戻せません)
```

### ソースからインストール(開発用)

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

`up` が終わると Web コンソールが開きます。最初のオーナーは、この Mac のループバック(または SSH ローカルトンネル)から `private/bootstrap-secret` でホストの所有権を証明し、ユーザー ID(3〜30 文字)とパスワード(12〜128 文字)を作成します。詳しい手順は [はじめに](https://jung-geun.github.io/agent-os/getting-started/) を参照してください。

ターミナルツール `agentos` を使うには、一度だけインストールします。

```sh
pnpm agent-os install-cli   # ~/.local/bin/agentos のリンクを作成
```

## ターミナルツール `agentos`

| コマンド | 説明 |
|---|---|
| `agentos` | フルスクリーン TUI(ホーム・診断・チャット・設定・ログ) |
| `agentos doctor` / `agentos doctor --fix` | 問題の診断 / 安全な修正の自動適用 |
| `agentos status` | サービス・エージェント・Discord・アップグレードの状態 |
| `agentos logs --follow` | ログを追跡表示 |
| `agentos chat "メッセージ"` | メッセージを送信して返答を表示 |
| `agentos settings` | 設定の一覧・参照・変更 |
| `agentos up` / `down` | サービスの起動・停止 |
| `agentos restart [--graceful] [--no-resume]` | 実行中の作業があってもすぐ全体を再起動し、作業(サブエージェント含む)は再起動後に自動で続行 (`--graceful` は終了を待つ、[docs/restart.md](docs/restart.md)) |
| `agentos connect` / `agentos connect --check` | モデルアカウント接続ガイド / 全接続の診断 |
| `agentos upgrade status` | アップグレード履歴の確認 |

## よく使う運用コマンド

| コマンド | 説明 |
|---|---|
| `pnpm agent-os up` | サービスを起動 |
| `pnpm agent-os down` | サービスを停止(作業中の場合は `--stop-active`) |
| `pnpm agent-os status` | 状態を確認 |
| `pnpm agent-os doctor` | 読み取り専用の診断 |
| `pnpm agent-os upgrade status` | アップグレード履歴 |
| `pnpm agent-os install-service` | ログイン時の自動起動(LaunchAgent)を登録 |

## アップデート

簡単インストール(リリースバンドル)の場合は、上記「簡単インストール」の**アップデート**を参照してください。ソースインストールの場合は、ソースを更新してから `pnpm install --frozen-lockfile && pnpm build` を実行し、`pnpm agent-os down` → `pnpm agent-os up` で再起動します(Web アセットのハッシュが変わるため再起動が必要です)。エージェントが自分自身をアップグレードする流れは、ドキュメントの [セルフアップグレード](https://jung-geun.github.io/agent-os/self-upgrade/) を参照してください。

## ドキュメント

| ページ | 内容 |
|---|---|
| [はじめに](https://jung-geun.github.io/agent-os/getting-started/) | インストール全般、オーナー登録、アカウントのリセット |
| [運用コマンド](https://jung-geun.github.io/agent-os/operations/) | `pnpm agent-os` の完全なリファレンス |
| [ターミナルツール](https://jung-geun.github.io/agent-os/terminal-cli/) | `agentos` の TUI・doctor・chat・settings・認証 |
| [構造](https://jung-geun.github.io/agent-os/architecture/) | 現在の構造、共有デスクトップ |
| [エージェントチャットとモデル](https://jung-geun.github.io/agent-os/agent-chat-models/) | チャット、モデル接続、Pi の実行 |
| [ホストエージェント](https://jung-geun.github.io/agent-os/host-agents/) | OpenClaw/Hermes のインストール・接続・MCP |
| [エージェントのコンピューター](https://jung-geun.github.io/agent-os/agent-computer/) | VM/コンテナーのコンピューター、ブラウザー |
| [Docker コンソール](https://jung-geun.github.io/agent-os/docker-console/) | オーナー向け Docker 管理 |
| [定期ルーチン](https://jung-geun.github.io/agent-os/routines/) | 繰り返し実行 |
| [Agent Vault とナレッジ](https://jung-geun.github.io/agent-os/agent-vault/) | ナレッジ・メモリー、作業環境の削除 |
| [システムリソース](https://jung-geun.github.io/agent-os/system-resources/) | リソース・メモリー・ディスクの整理 |
| [バックアップと復元](https://jung-geun.github.io/agent-os/backup-restore/) | バックアップと復元 |
| [セルフアップグレード](https://jung-geun.github.io/agent-os/self-upgrade/) | `agentos_upgrade` の流れ |
| [検証とリリース](https://jung-geun.github.io/agent-os/verification-release/) | テスト、CI リリースゲート |
| [モバイル・アプリのインストール](https://jung-geun.github.io/agent-os/mobile/) | ホーム画面に追加 |

インストール方法と運用の原則は [DEPLOYMENT.md](DEPLOYMENT.md)(韓国語)にあります。

---

韓国語の [README.md](README.md) を翻訳したものです。原文の基準日: 2026-12-17。

## ライセンス

[MIT](LICENSE)。同梱の外部ライブラリと商標は、それぞれのライセンスと権利に従います。
