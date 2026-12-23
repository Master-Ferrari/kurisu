FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/Master-Ferrari/kurisu"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates bubblewrap curl git util-linux python3 xz-utils unzip \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1001 --gid node --no-create-home --home-dir /identity --shell /usr/sbin/nologin link \
    && install -d -o root -g root -m 0755 /data \
    && install -d -o link -g node -m 0700 /data/identity \
    && install -d -o link -g node -m 0751 /data/channel \
    && install -d -o node -g node -m 0700 /data/profile /data/workspaces /data/repo \
    && rm -rf /home/node && ln -s /data/profile /home/node \
    && for dir in identity channel workspaces repo; do ln -s "/data/$dir" "/$dir"; done
WORKDIR /opt/amadeus
COPY amadeus-node/docker/bootstrap.mjs amadeus-node/docker/release.mjs amadeus-node/docker/link.mjs amadeus-node/docker/
COPY amadeus-node/docker/supervise.sh /usr/local/bin/amadeus-supervise
COPY --chmod=0755 amadeus-node/docker/sandbox.sh /usr/local/bin/amadeus-bwrap
COPY amadeus-node/docker/login.sh /usr/local/bin/amadeus-login
COPY amadeus-chat-api/*.mjs amadeus-chat-api/
COPY amadeus-chat-api/public/modules/*.js amadeus-chat-api/public/modules/
COPY amadeus-node/worker.mjs amadeus-node/node-version.mjs amadeus-node/
COPY amadeus-node/docker/engine.mjs amadeus-node/docker/
ENV HOME=/home/node AMADEUS_BWRAP_BIN=/usr/local/bin/amadeus-bwrap \
    AMADEUS_AGY_BIN=/home/node/.local/bin/agy AMADEUS_CODEX_BIN=/home/node/.local/bin/codex AMADEUS_CLAUDE_BIN=/home/node/.local/bin/claude
ENTRYPOINT ["/bin/bash", "/usr/local/bin/amadeus-supervise"]
