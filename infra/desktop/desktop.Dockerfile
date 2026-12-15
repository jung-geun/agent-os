# syntax=docker/dockerfile:1.7
FROM --platform=linux/arm64 rust:1.94.1-slim-bookworm@sha256:c596ad3e4f5fbe2498d6f71498349691b9ee219288e298ec78f1f3dcd41124e8 AS reset-builder
RUN apt-get update && apt-get install -y --no-install-recommends libx11-dev libxtst-dev libxi-dev
COPY infra/desktop/input-reset /input-reset-src
RUN cd /input-reset-src && cargo build --release --locked --offline && cp target/release/input-reset /input-reset

FROM --platform=linux/arm64 node:24.22.1-bookworm-slim@sha256:932a44adcdb8f5dfbf00f00eb38da8d22b450b2ad258b6d1b2319beca823bfbd
ARG TARGETARCH
RUN test "$TARGETARCH" = arm64
ENV DEBIAN_FRONTEND=noninteractive HOME=/home/agent DISPLAY=:99 \
    XAUTHORITY=/run/agent-os/xauth/Xauthority LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates xvfb xfce4-session xfwm4 xfce4-panel xfdesktop4 xfce4-appfinder thunar mousepad xfce4-terminal \
    dbus-x11 xauth x11-utils chromium fonts-noto-cjk ibus ibus-hangul socat python3 libxtst6 libxi6 \
    && rm -rf /var/lib/apt/lists/* \
    && usermod --login agent --home /home/agent node && groupmod --new-name agent node \
    && mkdir -p /home/agent /opt/agent-os /run/agent-os/xauth /run/agent-os/proxy /run/agent-os/secrets /tmp/.X11-unix \
    && chown 1000:1000 /home/agent \
    && chmod 0700 /home/agent
COPY --from=reset-builder /input-reset /opt/agent-os/input-reset
COPY infra/desktop/gui.py infra/desktop/qualify.py infra/desktop/chromium-sandbox.mjs infra/desktop/xfce-session.sh infra/desktop/chromium /opt/agent-os/
COPY infra/desktop/chromium.desktop /usr/share/applications/chromium.desktop
COPY infra/desktop/source-identity.json /opt/agent-os/source-identity.json
RUN chmod 0755 /opt/agent-os/chromium /opt/agent-os/xfce-session.sh \
    && update-alternatives --install /usr/bin/x-www-browser x-www-browser /opt/agent-os/chromium 200 \
    && dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\n' > /opt/agent-os/image-packages.txt
LABEL ai.agent-os.image-role="desktop-gui" ai.agent-os.image-version="0.1.0"
USER 1000:1000
WORKDIR /home/agent
ENTRYPOINT ["/usr/bin/python3", "/opt/agent-os/gui.py"]
