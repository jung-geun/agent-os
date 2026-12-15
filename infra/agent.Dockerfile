# syntax=docker/dockerfile:1.7
# These are the linux/arm64 manifests, resolved from the official registries.
FROM --platform=linux/arm64 node:24.22.1-bookworm-slim@sha256:932a44adcdb8f5dfbf00f00eb38da8d22b450b2ad258b6d1b2319beca823bfbd AS node
FROM --platform=linux/arm64 rust:1.94.1-slim-bookworm@sha256:c596ad3e4f5fbe2498d6f71498349691b9ee219288e298ec78f1f3dcd41124e8 AS native-auth-builder
# Static musl, no crates, no Rust runtime start-up (`no_main`): see infra/native-auth-exec/src/main.rs.
# `-lc` is appended after the compiler-builtins archive, which needs musl's getauxval.
RUN rustup target add aarch64-unknown-linux-musl
COPY infra/native-auth-exec /native-auth-exec-src
RUN cd /native-auth-exec-src && RUSTFLAGS='-C link-arg=-lc' cargo build --release --locked --offline --target aarch64-unknown-linux-musl \
    && cp target/aarch64-unknown-linux-musl/release/native-auth-exec /native-auth-exec
FROM --platform=linux/arm64 ubuntu:24.04@sha256:19cad59657037cffa0ac9a48107019b768900ff1071140965827513ac866bd5e
ARG TARGETARCH
RUN test "$TARGETARCH" = arm64
ENV DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 \
    HOME=/sandbox/work/home CODEX_HOME=/sandbox/work/state/codex \
    DOCKER_HOST=unix:///sandbox/work/state/docker.sock DOCKER_BUILDKIT=0 \
    PATH=/opt/agent-os/node_modules/.bin:/usr/local/bin:/usr/bin:/bin
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 git bash curl tmux libstdc++6 libatomic1 libgcc-s1 procps tini \
    && rm -rf /var/lib/apt/lists/*
# Install only the pinned arm64 client, never a daemon or host socket.
RUN curl -fsSL https://download.docker.com/linux/static/stable/aarch64/docker-28.5.2.tgz -o /tmp/docker.tgz \
    && echo '9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d  /tmp/docker.tgz' | sha256sum -c - \
    && mkdir -p /usr/local/libexec/agent-os \
    && tar -xzf /tmp/docker.tgz -C /usr/local/libexec/agent-os --strip-components=1 docker/docker \
    && rm /tmp/docker.tgz
COPY infra/docker-client.sh /usr/local/bin/docker
RUN chmod 0755 /usr/local/bin/docker && docker --version
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=native-auth-builder /native-auth-exec /usr/local/libexec/agent-os/native-auth-exec
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && npm install --global --ignore-scripts pnpm@12.16.1
WORKDIR /opt/agent-os
# Never copy host node_modules, private configuration, QA fixtures, or credentials.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/runtime/package.json ./packages/runtime/package.json
COPY packages/runner/package.json ./packages/runner/package.json
COPY packages/knowledge/package.json ./packages/knowledge/package.json
COPY packages/providers/package.json ./packages/providers/package.json
COPY vendor ./vendor
RUN --mount=type=cache,target=/var/cache/agent-os-pnpm pnpm install --frozen-lockfile --store-dir /var/cache/agent-os-pnpm \
    && node --input-type=module <<'JS'
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { realpathSync, mkdirSync, renameSync, symlinkSync, readFileSync } from 'node:fs';
const root = createRequire('/opt/agent-os/package.json');
const claudeRequire = createRequire(root.resolve('@anthropic-ai/claude-agent-sdk'));
const claude = join(dirname(claudeRequire.resolve('@anthropic-ai/claude-agent-sdk-linux-arm64/package.json')), 'claude');
const codexPackage = realpathSync('/opt/agent-os/node_modules/@openai/codex');
const codexRequire = createRequire(join(codexPackage, 'package.json'));
const codexVendor = join(dirname(codexRequire.resolve('@openai/codex-linux-arm64/package.json')), 'vendor', 'aarch64-unknown-linux-musl');
const stable = '/usr/local/libexec/agent-os';
mkdirSync(stable, { recursive: true });
renameSync(claude, join(stable, 'claude'));
symlinkSync(join(stable, 'claude'), claude);
renameSync(codexVendor, join(stable, 'codex'));
symlinkSync(join(stable, 'codex'), codexVendor);
symlinkSync(join(stable, 'claude'), '/usr/local/bin/claude');
symlinkSync(join(stable, 'codex', 'bin', 'codex'), '/usr/local/bin/codex');
for (const [name, expected] of [['@anthropic-ai/claude-agent-sdk','0.3.316'],['@openai/codex-sdk','0.166.0'],['@openai/codex','0.166.0'],['@earendil-works/pi-agent-core','1.4.0'],['@earendil-works/pi-ai','1.4.0']]) {
 const manifest = JSON.parse(readFileSync(join(realpathSync('/opt/agent-os/node_modules/' + name), 'package.json'), 'utf8'));
 if (manifest.version !== expected) throw new Error('Harness version mismatch: ' + name);
}
JS
COPY packages ./packages
# allowBuilds keeps OpenClaw scripts off during install; its pending package lifecycle (local dist
# pruning only) is completed here as root because the runtime tree is read-only under Landlock.
RUN /usr/local/bin/node /opt/agent-os/node_modules/openclaw/openclaw.mjs --version \
    && test ! -e /opt/agent-os/node_modules/openclaw/.openclaw-lifecycle-pending
# Ubuntu's default UID1000 account is renamed rather than creating duplicate UIDs.
RUN /usr/sbin/usermod --login agent --home /sandbox/work/home ubuntu && /usr/sbin/groupmod --new-name agent ubuntu \
    && mkdir -p /sandbox/work/home /sandbox/work/state /sandbox/library \
    && chown -R 1000:1000 /sandbox/work \
    && chmod 0755 /sandbox /sandbox/library
USER 1000:1000
# Mount targets must not overlap the image WORKDIR (OpenShell Docker admission).
WORKDIR /sandbox
# No VOLUME, host mount, added capability, listener, or provider key is embedded.
# Runtime supplies an explicit runner argv only after the sandbox qualification gate.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/bin/sleep", "infinity"]
