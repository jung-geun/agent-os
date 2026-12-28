#!/bin/sh
# AgentOS installer: a prebuilt release bundle from GitHub Releases — no git clone, no build, no npm registry.
#
#   curl -fsSL https://github.com/jung-geun/agent-os/releases/latest/download/install.sh | sh
#   curl -fsSL …/install.sh | sh -s -- --version 1.2.3 --vault "$HOME/agentos-vault"
#
# What it does (README "바로 설치", docs/release.md "C. GitHub 릴리스 번들"):
#  1. detects the platform (darwin-arm64, linux-arm64, linux-x64; glibc), refuses root;
#  2. Node 24.22.1+ <25: the one on PATH or <home>/runtime/node/node-v24*, otherwise the official nodejs.org tarball, checked against
#     SHASUMS256.txt, unpacked into <home>/runtime/node/ (the pinned Node the agentos command and the services use);
#  3. downloads agentos-<version>-<platform>.tar.gz and SHA256SUMS of the release (latest, or --version / AGENTOS_VERSION), checks the sum;
#  4. unpacks it as <home>/releases/<version>/ (the npm-prefix layout of an npm install, dependencies included) and runs that release's
#     `agentos setup --no-configure` (manifest check, workspace links, native helpers, <home>/current) — or full `agentos setup --vault`
#     when --vault is given. A release already there is not downloaded again; another installed version stays current
#     (switch with `agentos update --version <version>`, or pass --update);
#  5. writes <bin dir>/agentos (default ~/.local/bin): a small launcher for <home>/current on the pinned Node. A link there to another
#     AgentOS install's launcher (a source checkout's scripts/bin/agentos) is replaced; its target is kept in <home>/update/cli-previous
#     and the line that puts it back is printed. Anything else there is left alone.
#  6. when the home is already run by another install (a source checkout: its service records or its LaunchAgent / systemd unit),
#     says so and points to `agentos switch-install` instead of `agentos up` (which that install's ownership would refuse).
# Never uses sudo, never registers a service, never starts or stops AgentOS.
#
# Environment: AGENTOS_VERSION, AGENT_OS_HOME, AGENTOS_RELEASE_REPO (owner/name, default jung-geun/agent-os),
#   AGENTOS_RELEASE_BASE_URL (a folder holding the assets and SHA256SUMS: a mirror, http://… or file://…; skips GitHub),
#   GH_TOKEN / GITHUB_TOKEN (optional: when set, the release is read through the GitHub API; sent only to the GitHub API, never on a command line), AGENTOS_BIN_DIR,
#   AGENTOS_GITHUB_API, AGENTOS_GITHUB_URL, AGENTOS_NODE_MIRROR (other endpoints, for mirrors and tests).
set -eu

NODE_VERSION=24.22.1

usage() {
  cat <<'EOF'
AgentOS 설치 (GitHub 릴리스 번들, 저장소 clone 없음)

  sh install.sh [--version X] [--home DIR] [--vault DIR] [--bin-dir DIR] [--repo OWNER/NAME] [--base-url URL] [--update] [--no-link]

  --version X     설치할 버전 (기본: 최신 릴리스; AGENTOS_VERSION)
  --home DIR      AgentOS 홈 (기본: macOS ~/Library/Application Support/AgentOS, Linux ~/.local/share/agentos; AGENT_OS_HOME)
  --vault DIR     설정까지 한 번에 (agentos setup --vault DIR). 없으면 설치만 하고 다음 할 일을 알려 줍니다
  --bin-dir DIR   agentos 명령을 둘 곳 (기본 ~/.local/bin; AGENTOS_BIN_DIR)
  --repo O/N      릴리스를 받을 GitHub 저장소 (기본 jung-geun/agent-os; AGENTOS_RELEASE_REPO)
  --base-url URL  GitHub 대신 이 주소의 자산과 SHA256SUMS (http(s):// 또는 file://; AGENTOS_RELEASE_BASE_URL)
  --update        지정 버전을 받은 뒤 agentos update --version X --yes 로 전환 (내릴 때도 DB 호환성 검사)
  --no-link       agentos 명령을 만들지 않음
EOF
}

say() { printf '%s\n' "$*"; }
# Children never read the piped script (curl … | sh): they get the terminal only when stdin is one.
child() { if [ -t 0 ]; then "$@"; else "$@" </dev/null; fi; }
die() { printf 'agentos 설치 오류: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 이(가) 필요합니다"; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  else die "sha256sum 또는 shasum 이 필요합니다"; fi
}
# check_sum FILE SUMS NAME: the line "<sha256>  NAME" of SUMS must match FILE.
check_sum() {
  expected=$(awk -v name="$3" '{n=$2; sub(/^\*/,"",n)} n==name {print $1; exit}' "$2")
  [ -n "$expected" ] || die "$(basename "$2")에 $3 이(가) 없습니다"
  actual=$(sha256_of "$1")
  [ "$expected" = "$actual" ] || die "체크섬이 다릅니다: $3 (기대 $expected, 실제 $actual). 받은 파일을 쓰지 않았습니다"
}

# Plain download (public URLs, file://).
fetch() { curl -fsSL --retry 3 --retry-delay 2 -o "$2" "$1"; }
# GitHub API with the token: it goes to curl through a config on stdin (never argv, never the log). curl does not send a custom
# Authorization header on to another host, so the redirect of an asset download to the storage host carries no token.
api_fetch() {
  if [ -n "$TOKEN" ]; then
    printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -fsSL --retry 3 --retry-delay 2 -K - -H "Accept: $3" -H 'X-GitHub-Api-Version: 2022-11-28' -o "$2" "$1"
  else
    curl -fsSL --retry 3 --retry-delay 2 -H "Accept: $3" -H 'X-GitHub-Api-Version: 2022-11-28' -o "$2" "$1"
  fi
}

# node_ok BIN: Node >=24.22.1 <25.
node_ok() {
  v=$("$1" -p 'process.versions.node' 2>/dev/null </dev/null) || return 1
  major=${v%%.*}; rest=${v#*.}; minor=${rest%%.*}; patch=${rest#*.}; patch=${patch%%[!0-9]*}
  [ "$major" = 24 ] || return 1
  [ "$minor" -gt 22 ] || { [ "$minor" -eq 22 ] && [ "${patch:-0}" -ge 1 ]; }
}

detect_platform() {
  os=$(uname -s); arch=$(uname -m)
  case $os in Darwin) os=darwin ;; Linux) os=linux ;; *) die "지원하지 않는 운영체제: $os (macOS Apple Silicon, Linux arm64/x64)" ;; esac
  case $arch in arm64|aarch64) arch=arm64 ;; x86_64|amd64) arch=x64 ;; *) die "지원하지 않는 아키텍처: $arch" ;; esac
  if [ "$os" = darwin ] && [ "$arch" = x64 ]; then
    # A Rosetta shell on Apple Silicon reports x86_64.
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; else die "Intel Mac은 지원하지 않습니다 (Apple Silicon만)"; fi
  fi
  if [ "$os" = linux ] && { [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; }; then
    die "musl(Alpine) Linux는 지원하지 않습니다: glibc 배포판(Debian 12+, Ubuntu 22.04+, Fedora …)이 필요합니다"
  fi
  PLATFORM=$os-$arch
}

pinned_node() {
  found=""
  for candidate in "$HOME_DIR"/runtime/node/node-v24*/bin/node; do
    [ -x "$candidate" ] && node_ok "$candidate" && found=$candidate
  done
  [ -n "$found" ] && printf '%s\n' "$found"
}

ensure_node() {
  NODE=$(pinned_node || true)
  if [ -z "$NODE" ] && command -v node >/dev/null 2>&1 && node_ok "$(command -v node)"; then NODE=$(command -v node); fi
  if [ -n "$NODE" ]; then say "· Node $("$NODE" -p 'process.versions.node' </dev/null) ($NODE)"; return; fi
  name="node-v$NODE_VERSION-$PLATFORM"
  say "· Node $NODE_VERSION 받는 중 ($AGENTOS_NODE_MIRROR, 체크섬 확인) → $HOME_DIR/runtime/node/$name"
  fetch "$AGENTOS_NODE_MIRROR/v$NODE_VERSION/SHASUMS256.txt" "$TMP/SHASUMS256.txt" || die "Node 체크섬 목록을 받지 못했습니다"
  fetch "$AGENTOS_NODE_MIRROR/v$NODE_VERSION/$name.tar.gz" "$TMP/$name.tar.gz" || die "Node $NODE_VERSION 을(를) 받지 못했습니다"
  check_sum "$TMP/$name.tar.gz" "$TMP/SHASUMS256.txt" "$name.tar.gz"
  mkdir -p "$TMP/node" "$HOME_DIR/runtime/node"
  tar -xzf "$TMP/$name.tar.gz" -C "$TMP/node"
  [ -x "$TMP/node/$name/bin/node" ] || die "Node tarball에 bin/node 가 없습니다"
  rm -rf "$HOME_DIR/runtime/node/$name"
  mv "$TMP/node/$name" "$HOME_DIR/runtime/node/$name"
  NODE="$HOME_DIR/runtime/node/$name/bin/node"
  node_ok "$NODE" || die "받은 Node가 실행되지 않습니다: $NODE"
}

# Release metadata through the API (token): tag and asset ids, parsed by Node (no jq needed).
api_release() {
  if [ -n "$VERSION" ]; then url="$AGENTOS_GITHUB_API/repos/$REPO/releases/tags/v$VERSION"; else url="$AGENTOS_GITHUB_API/repos/$REPO/releases/latest"; fi
  api_fetch "$url" "$TMP/release.json" 'application/vnd.github+json' ||
    die "릴리스 정보를 받지 못했습니다 ($REPO${VERSION:+ v$VERSION}). 토큰에 이 저장소 읽기 권한(contents: read)이 있는지, 릴리스가 있는지 확인하세요"
  "$NODE" -e '
    const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    console.log("tag "+r.tag_name);
    for(const a of r.assets||[])if(/^[\w.+-]+$/.test(a.name))console.log("asset "+a.name+" "+a.id);
  ' "$TMP/release.json" > "$TMP/release.txt" </dev/null || die "릴리스 정보를 읽지 못했습니다"
  tag=$(awk '$1=="tag" {print $2; exit}' "$TMP/release.txt")
  [ -n "$VERSION" ] || VERSION=${tag#v}
  ASSET="agentos-$VERSION-$PLATFORM.tar.gz"
  asset_id() { awk -v n="$1" '$1=="asset" && $2==n {print $3; exit}' "$TMP/release.txt"; }
  sums_id=$(asset_id SHA256SUMS); id=$(asset_id "$ASSET")
  [ -n "$sums_id" ] || die "릴리스 $tag 에 SHA256SUMS 가 없습니다"
  [ -n "$id" ] || die "릴리스 $tag 에 $ASSET 이(가) 없습니다 (이 플랫폼용 번들이 아직 없을 수 있습니다)"
  api_fetch "$AGENTOS_GITHUB_API/repos/$REPO/releases/assets/$sums_id" "$TMP/SHA256SUMS" 'application/octet-stream' || die "SHA256SUMS 를 받지 못했습니다"
  ASSET_URL="$AGENTOS_GITHUB_API/repos/$REPO/releases/assets/$id"; ASSET_VIA=api
}

# Public release: plain github.com URLs (no API rate limit). Returns 1 when the release cannot be read (needs credentials?).
web_release() {
  if [ -z "$VERSION" ]; then
    effective=$(curl -fsSIL --retry 2 -o /dev/null -w '%{url_effective}' "$AGENTOS_GITHUB_URL/$REPO/releases/latest" 2>/dev/null) || return 1
    case $effective in */releases/tag/v*) VERSION=${effective##*/releases/tag/v} ;; *) return 1 ;; esac
  fi
  ASSET="agentos-$VERSION-$PLATFORM.tar.gz"
  base="$AGENTOS_GITHUB_URL/$REPO/releases/download/v$VERSION"
  fetch "$base/SHA256SUMS" "$TMP/SHA256SUMS" 2>/dev/null || return 1
  ASSET_URL="$base/$ASSET"; ASSET_VIA=web
}

base_release() {
  say "· 릴리스 주소: $BASE_URL"
  fetch "$BASE_URL/SHA256SUMS" "$TMP/SHA256SUMS" || die "$BASE_URL/SHA256SUMS 를 받지 못했습니다"
  if [ -z "$VERSION" ]; then
    found=$(awk -v p="$PLATFORM" '{n=$2; sub(/^\*/,"",n)} n ~ ("^agentos-.+-" p "\\.tar\\.gz$") {sub(/^agentos-/,"",n); sub("-" p "\\.tar\\.gz$","",n); print n}' "$TMP/SHA256SUMS")
    [ -n "$found" ] || die "SHA256SUMS에 $PLATFORM 번들이 없습니다"
    [ "$(printf '%s\n' "$found" | wc -l | tr -d ' ')" = 1 ] || die "$BASE_URL 에 $PLATFORM 번들이 여럿 있습니다 ($(printf '%s' "$found" | tr '\n' ' ')): --version 으로 고르세요"
    VERSION=$found
  fi
  ASSET="agentos-$VERSION-$PLATFORM.tar.gz"
  ASSET_URL="$BASE_URL/$ASSET"; ASSET_VIA=web
}

# The bundle itself (after SHA256SUMS named the version), checked against SHA256SUMS before anything is unpacked.
download_asset() {
  say "· $ASSET 받는 중 ($([ "$ASSET_VIA" = api ] && echo "GitHub API, $REPO" || echo "$ASSET_URL"))"
  if [ "$ASSET_VIA" = api ]; then api_fetch "$ASSET_URL" "$TMP/$ASSET" 'application/octet-stream'
  else fetch "$ASSET_URL" "$TMP/$ASSET"; fi || die "$ASSET 을(를) 받지 못했습니다 (이 플랫폼용 번들이 릴리스 v$VERSION 에 없을 수 있습니다)"
  check_sum "$TMP/$ASSET" "$TMP/SHA256SUMS" "$ASSET"
  say "· 체크섬 확인: $ASSET"
}

download_release() {
  if [ -n "$BASE_URL" ]; then base_release; return; fi
  if [ -z "$TOKEN" ]; then
    if web_release; then return; fi
    # Not readable without credentials: a repository that needs credentials. A logged-in gh CLI has a token (kept in a variable, never printed).
    if command -v gh >/dev/null 2>&1 && TOKEN=$(gh auth token 2>/dev/null </dev/null) && [ -n "$TOKEN" ]; then
      say "· 공개 주소로 받지 못해 gh 로그인으로 다시 시도합니다 "
    else
      die "릴리스를 받지 못했습니다 ($AGENTOS_GITHUB_URL/$REPO). 인증이 필요한 저장소(예: 포크)라면 GH_TOKEN(또는 GITHUB_TOKEN)을 주거나 gh auth login 후 다시 실행하세요"
    fi
  fi
  case $TOKEN in *[!A-Za-z0-9_.-]*) die "GH_TOKEN/GITHUB_TOKEN 형식이 아닙니다" ;; esac
  api_release
}

# other_install: the root of another install (a source checkout) that runs this home's services — a live service record, or the
# LaunchAgent / systemd unit of this home — when it is not a release of this home; empty otherwise. Reads only.
other_install() {
  "$NODE" -e '
    const fs=require("fs"),path=require("path"),home=process.argv[1];
    let real="";try{real=fs.realpathSync(path.join(home,"releases"))+"/";}catch{}
    const mine=e=>[path.join(home,"current")+"/",path.join(home,"releases")+"/",real].some(p=>p&&e.startsWith(p));
    const strip=e=>e.replace(/\/(apps\/control\/src\/main\.ts|scripts\/agent-os\.ts|\.build\/host-bridge\/host-bridge|apps\/host-bridge\/src\/main\.ts)$/,"");
    for(const name of ["supervisor","control","host-bridge"]){
      let r;try{r=JSON.parse(fs.readFileSync(path.join(home,"private",name+"-process.json"),"utf8"));}catch{continue;}
      if(typeof r.entry!=="string"||mine(r.entry))continue;
      try{process.kill(r.pid,0);}catch(e){if(e.code==="ESRCH")continue;}
      console.log(strip(r.entry));process.exit(0);
    }
    const user=process.env.HOME||"",xdg=process.env.XDG_CONFIG_HOME&&process.env.XDG_CONFIG_HOME.startsWith("/")?process.env.XDG_CONFIG_HOME:path.join(user,".config");
    for(const unit of [path.join(user,"Library/LaunchAgents/ai.agent-os.control.plist"),path.join(xdg,"systemd/user/agentos.service")]){
      let t;try{t=fs.readFileSync(unit,"utf8");}catch{continue;}
      if(!t.includes(home)&&!t.includes(home.replace(/&/g,"&amp;")))continue;
      const m=/(\/[^"<>\n]*)\/scripts\/agent-os\.ts/.exec(t);
      if(m&&!mine(m[0])){console.log(m[1]);process.exit(0);}
    }
  ' "$HOME_DIR" </dev/null 2>/dev/null || true
}

write_launcher() {
  link="$BIN_DIR/agentos"
  mkdir -p "$BIN_DIR"
  CLI_PREVIOUS=""
  if [ -e "$link" ] || [ -L "$link" ]; then
    if [ -L "$link" ]; then
      target=$(readlink "$link")
      case $target in /*) ;; *) target="$(cd -P "$(dirname "$link")" && pwd)/$target" ;; esac
      case $target in
        */scripts/bin/agentos)
          # Another AgentOS install's launcher (a source checkout): replaced, and where it pointed is kept.
          mkdir -p "$HOME_DIR/update"; chmod 700 "$HOME_DIR/update"
          printf '%s\n' "$target" > "$HOME_DIR/update/cli-previous"
          CLI_PREVIOUS=$target ;;
        *)
          say "! $link 이(가) 이미 있어 바꾸지 않았습니다 ($target 를 가리킴). 이 설치는: $HOME_DIR/current/bin/agentos.mjs"
          return ;;
      esac
    elif ! grep -q 'agentos-install-launcher' "$link" 2>/dev/null; then
      say "! $link 이(가) 이미 있어 바꾸지 않았습니다 (다른 AgentOS 설치의 명령일 수 있음). 이 설치는: $HOME_DIR/current/bin/agentos.mjs"
      return
    fi
  fi
  # The new package seeds a standalone rescue only for the active release, not a staged update.
  active="$HOME_DIR/current/scripts/rescue-runtime.mjs"
  if [ -z "$CLI_PREVIOUS" ] && [ -f "$active" ]; then
    if child "$NODE" "$active" --install-launcher "$HOME_DIR" "$link"; then
      say "· agentos 명령: $link"
      case ":$PATH:" in *":$BIN_DIR:"*) ;; *) PATH_HINT=1 ;; esac
      return
    fi
  fi
  # Older bundles do not have the independent launcher. Never replace a newer one with their wrapper.
  if grep -q 'independent rescue v1' "$link" 2>/dev/null; then return; fi
  home_line=""
  [ "$HOME_DIR" = "$DEFAULT_HOME" ] || home_line="AGENT_OS_HOME=\${AGENT_OS_HOME:-'$HOME_DIR'}; export AGENT_OS_HOME"
  cat > "$link.tmp.$$" <<EOF
#!/bin/sh
# agentos-install-launcher: written by AgentOS scripts/install.sh. Runs the active release (<home>/current) on the pinned Node
# of the AgentOS home when there is one (also first on PATH, like the services), otherwise on the node in PATH.
$home_line
home=\${AGENT_OS_HOME:-'$HOME_DIR'}
node=""
for candidate in "\$home"/runtime/node/node-v24*/bin/node; do [ -x "\$candidate" ] && node=\$candidate; done
if [ -n "\$node" ]; then PATH="\$(dirname "\$node"):\$PATH"; export PATH; else node=node; fi
if [ ! -f "\$home/current/bin/agentos.mjs" ]; then echo "agentos: \$home/current 가 없습니다. 설치 명령(install.sh)을 다시 실행하세요" >&2; exit 127; fi
exec "\$node" "\$home/current/bin/agentos.mjs" "\$@"
EOF
  chmod 755 "$link.tmp.$$"
  mv "$link.tmp.$$" "$link"
  say "· agentos 명령: $link"
  if [ -n "$CLI_PREVIOUS" ]; then
    say "  (원래 $CLI_PREVIOUS 를 가리키던 링크였습니다 — 기록: $HOME_DIR/update/cli-previous"
    say "   되돌리기: ln -sfn '$CLI_PREVIOUS' '$link')"
  fi
  case ":$PATH:" in *":$BIN_DIR:"*) ;; *) PATH_HINT=1 ;; esac
}

main() {
  VERSION=${AGENTOS_VERSION:-}
  REPO=${AGENTOS_RELEASE_REPO:-jung-geun/agent-os}
  BASE_URL=${AGENTOS_RELEASE_BASE_URL:-}
  HOME_DIR=${AGENT_OS_HOME:-}
  BIN_DIR=${AGENTOS_BIN_DIR:-${HOME:?HOME 이 없습니다}/.local/bin}
  VAULT=""; UPDATE=0; LINK=1; PATH_HINT=0
  AGENTOS_GITHUB_API=${AGENTOS_GITHUB_API:-https://api.github.com}
  AGENTOS_GITHUB_URL=${AGENTOS_GITHUB_URL:-https://github.com}
  AGENTOS_NODE_MIRROR=${AGENTOS_NODE_MIRROR:-https://nodejs.org/dist}
  while [ $# -gt 0 ]; do
    case $1 in
      --version|--home|--vault|--bin-dir|--repo|--base-url) [ $# -ge 2 ] || die "$1 에 값이 필요합니다"; opt=$1; val=$2; shift 2 ;;
      --version=*|--home=*|--vault=*|--bin-dir=*|--repo=*|--base-url=*) opt=${1%%=*}; val=${1#*=}; shift ;;
      --update) UPDATE=1; shift; continue ;;
      --no-link) LINK=0; shift; continue ;;
      -h|--help) usage; exit 0 ;;
      *) die "알 수 없는 인수: $1 (--help)" ;;
    esac
    case $opt in
      --version) VERSION=$val ;; --home) HOME_DIR=$val ;; --vault) VAULT=$val ;; --bin-dir) BIN_DIR=$val ;; --repo) REPO=$val ;; --base-url) BASE_URL=$val ;;
    esac
  done
  VERSION=${VERSION#v}
  if [ -n "$VERSION" ]; then
    case $VERSION in *[!0-9A-Za-z.+-]*|.*|'') die "버전 형식이 아닙니다: $VERSION" ;; esac
  fi
  case $REPO in */*) ;; *) die "--repo 는 OWNER/NAME 입니다: $REPO" ;; esac
  case $REPO in *[!A-Za-z0-9_./-]*) die "--repo 형식이 아닙니다: $REPO" ;; esac
  BASE_URL=${BASE_URL%/}
  TOKEN=${GH_TOKEN:-${GITHUB_TOKEN:-}}

  [ "$(id -u)" != 0 ] || die "root(sudo)로 실행하지 마세요. AgentOS는 사용자별로 설치됩니다 (sudo 없이 다시 실행)"
  need curl; need tar; need gzip; need uname; need mktemp
  detect_platform

  if [ "${PLATFORM%%-*}" = darwin ]; then DEFAULT_HOME="$HOME/Library/Application Support/AgentOS"
  else
    data=${XDG_DATA_HOME:-}; case $data in /*) ;; *) data="$HOME/.local/share" ;; esac
    DEFAULT_HOME="$data/agentos"
  fi
  HOME_DIR=${HOME_DIR:-$DEFAULT_HOME}
  case $HOME_DIR in /*) ;; *) die "AgentOS 홈은 절대 경로여야 합니다: $HOME_DIR" ;; esac
  case $HOME_DIR in *"'"*) die "AgentOS 홈 경로에 작은따옴표를 쓸 수 없습니다: $HOME_DIR" ;; esac
  mkdir -p "$HOME_DIR"; chmod 700 "$HOME_DIR"
  # A real path: macOS /tmp and /var are links, and the VZ storage refuses a home behind one (docs/install.md 문제 해결).
  given_home=$HOME_DIR
  HOME_DIR=$(cd -P "$HOME_DIR" && pwd)
  [ "$given_home" = "$DEFAULT_HOME" ] && DEFAULT_HOME=$HOME_DIR

  TMP=$(mktemp -d "${TMPDIR:-/tmp}/agentos-install.XXXXXX")
  trap 'rm -rf "$TMP"' EXIT
  trap 'exit 130' INT TERM

  say "AgentOS 설치 — $PLATFORM, 홈 $HOME_DIR"
  ensure_node
  NODE_DIR=$(dirname "$NODE")
  PATH="$NODE_DIR:$PATH"; export PATH

  download_release
  say "· 버전 $VERSION ($PLATFORM)"

  REL="$HOME_DIR/releases/$VERSION"
  if [ -f "$REL/bundle.json" ]; then
    say "· $VERSION 은(는) 이미 받아 두었습니다 ($REL) — 다시 받지 않습니다"
  else
    [ ! -e "$REL" ] || die "$REL 이(가) 이미 있지만 릴리스 번들이 아닙니다. 확인한 뒤 옮기거나 지우고 다시 실행하세요"
    download_asset
    mkdir -p "$HOME_DIR/releases"
    stage="$REL.staging-$$"
    rm -rf "$stage"; mkdir -p "$stage"
    say "· 풀기 → $REL"
    tar -xzf "$TMP/$ASSET" -C "$stage" --strip-components=1 || { rm -rf "$stage"; die "$ASSET 을(를) 풀지 못했습니다"; }
    got=$("$NODE" -p 'const b=require(process.argv[1]);b.format+" "+b.version+" "+b.platform' "$stage/bundle.json" </dev/null 2>/dev/null) || got=""
    [ "$got" = "agentos-bundle/1 $VERSION $PLATFORM" ] || { rm -rf "$stage"; die "번들 내용이 기대와 다릅니다 (bundle.json: ${got:-없음})"; }
    mv "$stage" "$REL"
  fi
  NAME=$("$NODE" -p 'require(process.argv[1]).name' "$REL/bundle.json" </dev/null)
  ROOT="$REL/lib/node_modules/$NAME"
  [ -f "$ROOT/bin/agentos.mjs" ] || die "번들에 $NAME 패키지가 없습니다: $ROOT"
  ROOT_REAL=$(cd -P "$ROOT" && pwd)
  CURRENT=""
  if [ -e "$HOME_DIR/current" ]; then CURRENT=$(cd -P "$HOME_DIR/current" 2>/dev/null && pwd || true); fi
  CONFIGURED=0; [ -f "$HOME_DIR/private/config.json" ] && CONFIGURED=1

  STATE=installed
  if [ -z "$CURRENT" ] || [ "$CURRENT" = "$ROOT_REAL" ]; then
    if [ -n "$VAULT" ] && [ "$CONFIGURED" = 0 ]; then
      child "$NODE" "$ROOT/bin/agentos.mjs" setup --home "$HOME_DIR" --vault "$VAULT" || die "agentos setup 실패"
      CONFIGURED=1
    else
      child "$NODE" "$ROOT/bin/agentos.mjs" setup --home "$HOME_DIR" --no-configure || die "agentos setup --no-configure 실패"
    fi
  else
    current_version=$("$NODE" -p 'require(process.argv[1]).version' "$CURRENT/package.json" </dev/null 2>/dev/null || echo '?')
    if [ "$UPDATE" = 1 ]; then
      say "· 지금 버전 $current_version → $VERSION 전환 (agentos update --version $VERSION --yes)"
      child "$NODE" "$HOME_DIR/current/bin/agentos.mjs" update --home "$HOME_DIR" --version "$VERSION" --yes || die "agentos update 실패 (지금 버전은 그대로 둡니다; agentos update status)"
      STATE=updated
    else
      STATE=added
    fi
  fi
  if [ "$LINK" = 1 ]; then write_launcher; fi
  OTHER=$(other_install)

  say ""
  if [ -n "$OTHER" ] && [ "$STATE" != added ]; then
    say "AgentOS $VERSION 을(를) 설치했습니다 (홈 $HOME_DIR, $REL)."
    say "이 홈은 지금 $OTHER 의 소스 설치가 돌리고 있습니다 — 그래서 agentos up 은 거절됩니다. 그 설치는 그대로 동작합니다."
    say "옮기려면 (데이터는 그대로, 실패하면 자동으로 되돌림):"
    say "  1. agentos switch-install --dry-run      # 점검과 계획만 (아무것도 바꾸지 않음)"
    say "  2. agentos switch-install                # 백업 → 소스 정지 → 서비스 정의 교체 → 번들로 시작 → 헬스 확인"
    say "옮기지 않으려면: 소스 설치의 명령($OTHER/scripts/bin/agentos)을 계속 쓰세요."
    say "다른 홈·다른 기계로 데이터를 옮길 때는: agentos switch-install --export <폴더> → 새 기계에서 --import <폴더> (agentos switch-install --help)"
  elif [ -n "$OTHER" ]; then
    say "AgentOS $VERSION 을(를) $REL 에 받아 두었습니다 (current 는 아직 $current_version)."
    say "이 홈은 지금 $OTHER 의 소스 설치가 돌리고 있어 current 를 바꿔도 서비스는 멈추지 않습니다:"
    say "  1. agentos update --version $VERSION --yes   # current 만 $VERSION 으로 (서비스는 그대로)"
    say "  2. agentos switch-install --dry-run          # 그다음 전환 점검 → agentos switch-install"
  elif [ "$STATE" = added ]; then
    say "AgentOS $VERSION 을(를) $REL 에 받아 두었습니다. 지금 쓰는 버전은 $current_version 그대로입니다."
    say "전환:  agentos update --version $VERSION      (서비스 정지 → 전환 → 헬스 확인, 실패하면 되돌림)"
  else
    say "AgentOS $VERSION 설치 완료 (홈 $HOME_DIR)"
    say "다음 할 일:"
    step=1
    if [ "$CONFIGURED" = 0 ]; then say "  $step. agentos setup --vault \"\$HOME/agentos-vault\"   # 설정 (볼트 = 지식 원본 폴더)"; step=$((step+1)); fi
    say "  $step. agentos up                                   # 시작 (웹 콘솔 http://127.0.0.1:4310)"; step=$((step+1))
    say "  $step. agentos service install                      # (선택) 로그인 시 자동 시작"; step=$((step+1))
    say "  $step. 웹 콘솔에서 소유자 등록 — 이 기계(또는 SSH 터널)에서 $HOME_DIR/private/bootstrap-secret 으로 소유권 확인"; step=$((step+1))
    say "  $step. agentos doctor                               # 점검"
  fi
  if [ "$PATH_HINT" = 1 ]; then say "※ $BIN_DIR 이(가) PATH에 없습니다: export PATH=\"$BIN_DIR:\$PATH\" 를 셸 설정(~/.zshrc, ~/.bashrc)에 추가하세요"; fi
  if [ "$LINK" = 0 ]; then say "※ agentos 명령을 만들지 않았습니다: \"$NODE\" \"$HOME_DIR/current/bin/agentos.mjs\" 로 실행하세요"; fi
}

main "$@"
