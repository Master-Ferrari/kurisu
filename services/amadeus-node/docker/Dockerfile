FROM node:24-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /channel /identity /repo
WORKDIR /opt/amadeus
COPY amadeus-chat-api/node-wire.mjs amadeus-chat-api/
COPY amadeus-node/docker/bootstrap.mjs amadeus-node/docker/release.mjs amadeus-node/docker/link.mjs amadeus-node/docker/

FROM base AS link
USER node
ENTRYPOINT ["node", "/opt/amadeus/amadeus-node/docker/bootstrap.mjs", "link"]

FROM base AS engine
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap curl git util-linux python3 xz-utils unzip \
    && install -d -o node -g node -m 0700 /workspaces \
    && rm -rf /var/lib/apt/lists/*
COPY amadeus-node/docker/login.sh /usr/local/bin/amadeus-login
COPY amadeus-chat-api/*.mjs amadeus-chat-api/
COPY amadeus-chat-api/public/modules/*.js amadeus-chat-api/public/modules/
COPY amadeus-node/worker.mjs amadeus-node/
COPY amadeus-node/docker/engine.mjs amadeus-node/docker/
ENV HOME=/home/node PATH="/home/node/.local/bin:$PATH" \
    AMADEUS_AGY_BIN=/home/node/.local/bin/agy AMADEUS_CODEX_BIN=/home/node/.local/bin/codex
USER node
WORKDIR /repo
CMD ["node", "/opt/amadeus/amadeus-node/docker/bootstrap.mjs", "engine"]
