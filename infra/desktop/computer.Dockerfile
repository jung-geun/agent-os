# syntax=docker/dockerfile:1.7
# Multi-architecture OCI INDEX, not the ARM64-only manifest used by the browser screen.
FROM rust:1.94.1-slim-bookworm@sha256:cf9dd0ec73e75f827fe59123fff9dc65af1a1c8363c3c31ee8d7f8ad0b6a5fb2 AS reset-builder
ARG TARGETARCH
RUN case "$TARGETARCH" in arm64|amd64) ;; *) exit 1 ;; esac
RUN apt-get update && apt-get install -y --no-install-recommends libx11-dev libxtst-dev libxi-dev
COPY infra/desktop/input-reset /input-reset-src
RUN cd /input-reset-src && cargo build --release --locked --offline && cp target/release/input-reset /input-reset

FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
ARG TARGETARCH
RUN case "$TARGETARCH" in arm64|amd64) ;; *) exit 1 ;; esac
ENV DEBIAN_FRONTEND=noninteractive HOME=/home/agent DISPLAY=:99 \
    XAUTHORITY=/run/agent-os/xauth/Xauthority LANG=C.UTF-8 AOS_LINUX_COMPUTER=1
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates xvfb xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-appfinder thunar mousepad xfce4-terminal \
    dbus-x11 xauth x11-utils xdotool xclip chromium fonts-noto-cjk ibus ibus-hangul python3 libxtst6 libxi6 sudo \
    && rm -rf /var/lib/apt/lists/* \
    && usermod --login agent --home /home/agent node && groupmod --new-name agent node \
    && mkdir -p /home/agent /opt/agent-os /run/agent-os/xauth /tmp/.X11-unix \
    && chown 1000:1000 /home/agent && chmod 0700 /home/agent \
    && printf 'agent ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/agent-computer && chmod 0440 /etc/sudoers.d/agent-computer
COPY --from=reset-builder /input-reset /opt/agent-os/input-reset
COPY infra/desktop/gui.py infra/desktop/qualify.py infra/desktop/xfce-session.sh infra/desktop/computer-io.py /opt/agent-os/
COPY infra/desktop/aos-browser.mjs /usr/local/bin/aos-browser
COPY infra/desktop/computer-chromium /opt/agent-os/chromium
COPY infra/desktop/computer-entrypoint.sh /opt/agent-os/computer-entrypoint.sh
RUN chmod 0755 /opt/agent-os/chromium /opt/agent-os/xfce-session.sh /opt/agent-os/computer-entrypoint.sh /usr/local/bin/aos-browser \
    && update-alternatives --install /usr/bin/x-www-browser x-www-browser /opt/agent-os/chromium 200 \
    && dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\n' > /opt/agent-os/image-packages.txt
LABEL ai.agent-os.image-role="linux-computer" ai.agent-os.image-version="0.1.0"
WORKDIR /home/agent
ENTRYPOINT ["/opt/agent-os/computer-entrypoint.sh"]
