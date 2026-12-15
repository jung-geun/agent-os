# syntax=docker/dockerfile:1.7
FROM python:3.12.12-slim-bookworm@sha256:228390eced221ad2986a3dd77e10b1accca6ba8ceb36f1572de1b346a337cc1a AS build
ARG TARGETARCH
RUN test "$TARGETARCH" = arm64
WORKDIR /build
COPY infra/mem0/requirements.lock ./requirements.lock
RUN python -m pip install --no-cache-dir --require-hashes --only-binary=:all: -r requirements.lock
ADD --checksum=sha256:5a603191fb90a2a8772c1d1d6f6961157c1ca15c4e63eed0aa65663628cf286e https://codeload.github.com/mem0ai/mem0/tar.gz/753496cf1435d76c3a711f3af51303f7fdcb6420 /build/source.tar.gz
RUN mkdir /source && tar -xzf source.tar.gz --strip-components=1 -C /source && cd /source && python -m build --wheel --no-isolation --outdir /wheel && python -m pip install --no-deps /wheel/mem0ai-2.2.1-py3-none-any.whl && sha256sum /wheel/*.whl > /wheel/SHA256SUMS
FROM python:3.12.12-slim-bookworm@sha256:228390eced221ad2986a3dd77e10b1accca6ba8ceb36f1572de1b346a337cc1a
LABEL org.opencontainers.image.source="https://github.com/mem0ai/mem0" org.opencontainers.image.revision="753496cf1435d76c3a711f3af51303f7fdcb6420"
COPY --from=build /usr/local /usr/local
COPY --from=build /source/server /app
COPY --from=build /wheel /opt/agent-os/source-wheel
COPY infra/mem0/source-identity.json /opt/agent-os/source-identity.json
COPY infra/mem0/entrypoint.py /opt/agent-os/entrypoint.py
RUN groupadd --gid 10001 mem0 && useradd --uid 10001 --gid 10001 --no-create-home mem0 && mkdir -p /app/history /home/mem0 && chown -R 10001:10001 /app/history /home/mem0
WORKDIR /app
ENV HOME=/home/mem0 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 MEM0_TELEMETRY=false MEM0_DEFAULT_LLM_MODEL=gpt-5-mini MEM0_DEFAULT_EMBEDDER_MODEL=text-embedding-3-small HISTORY_DB_PATH=/app/history/history.db POSTGRES_USER=mem0 POSTGRES_DB=mem0 APP_DB_NAME=mem0
ENV MEM0_DIR=/app/history/mem0
EXPOSE 8000
ENTRYPOINT ["python", "/opt/agent-os/entrypoint.py"]
