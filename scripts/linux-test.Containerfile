# Linux test lane image for AgentOS (Fedora, arm64 or x86_64 by build platform). Build: see scripts/linux-test.sh
# Copy of infra/os/test/Containerfile with the Node tarball architecture taken from the build platform (the original is arm64 only).
FROM fedora:latest
# Pinned to the host/engines minimum: Node 24.24 bundles SQLite 3.54.1, which rejects migration 0016
# ("VIEWs and/or subqueries nested too deep"). Use NODE_VERSION=latest24 to follow latest-v24.x.
ARG NODE_VERSION=24.22.1
ARG PNPM_VERSION=12.16.1
# Required toolchain + tools the tests shell out to. Any failure here fails the build.
RUN dnf -y install --setopt=install_weak_deps=False \
      git gcc gcc-c++ make python3 tar xz gzip findutils which procps-ng rsync ca-certificates curl \
      tmux poppler-utils espeak-ng openssl lsof openssh-server cargo rust \
    && dnf clean all
# Optional heavy tools: explicitly separate so the choice is visible (chromium, ffmpeg-free).
RUN dnf -y install --setopt=install_weak_deps=False ffmpeg-free chromium && dnf clean all
# Node from nodejs.org, checksum verified against SHASUMS256.txt
RUN set -eux; \
    if [ "$NODE_VERSION" = latest24 ]; then base=https://nodejs.org/dist/latest-v24.x; else base=https://nodejs.org/dist/v${NODE_VERSION}; fi; \
    curl -fsSL "$base/SHASUMS256.txt" -o /tmp/SHASUMS256.txt; \
    case "$(uname -m)" in aarch64|arm64) na=arm64 ;; x86_64|amd64) na=x64 ;; *) echo "unsupported arch $(uname -m)"; exit 1 ;; esac; \
    f=$(grep -o "node-v[0-9.]*-linux-$na.tar.xz" /tmp/SHASUMS256.txt | head -1); \
    curl -fsSL "$base/$f" -o "/tmp/$f"; \
    (cd /tmp && grep " $f\$" SHASUMS256.txt | sha256sum -c -); \
    tar -xJf "/tmp/$f" -C /usr/local --strip-components=1; \
    rm -f /tmp/node-v* /tmp/SHASUMS256.txt; \
    node --version; \
    corepack enable; \
    corepack prepare "pnpm@${PNPM_VERSION}" --activate || npm i -g "pnpm@${PNPM_VERSION}"; \
    pnpm --version
RUN useradd -m -u 1000 tester && mkdir -p /work /out && chown tester:tester /work /out
USER tester
ENV HOME=/home/tester CI=1 CHROME_BIN=/usr/bin/chromium-browser
RUN corepack prepare "pnpm@${PNPM_VERSION}" --activate || true
WORKDIR /work
