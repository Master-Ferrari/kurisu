FROM node:24-bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /channel /identity /repo
WORKDIR /opt/amadeus
COPY amadeus-chat-api/node-wire.mjs amadeus-chat-api/
COPY amadeus-node/docker/link.mjs amadeus-node/docker/

FROM base AS link
USER node
ENTRYPOINT ["node", "/opt/amadeus/amadeus-node/docker/link.mjs"]

FROM base AS engine
ARG ENGINES=agy
RUN apt-get update && apt-get install -y --no-install-recommends curl git util-linux python3 xz-utils unzip \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; case "$ENGINES" in agy|codex|agy,codex|codex,agy) ;; *) exit 2;; esac; \
    if echo "$ENGINES" | grep -q agy; then \
      curl --retry 3 -fsSL https://antigravity.google/cli/install.sh -o /tmp/install-agy.sh; \
      bash /tmp/install-agy.sh --dir /usr/local/bin; rm /tmp/install-agy.sh; agy --version; \
    fi; \
    if echo "$ENGINES" | grep -q codex; then npm install -g @openai/codex && codex --version && npm cache clean --force || exit 1; fi
COPY amadeus-chat-api/*.mjs amadeus-chat-api/
COPY amadeus-chat-api/public/modules/*.js amadeus-chat-api/public/modules/
COPY amadeus-node/worker.mjs amadeus-node/
COPY amadeus-node/docker/engine.mjs amadeus-node/docker/
ENV HOME=/home/node AMADEUS_AGY_BIN=/usr/local/bin/agy AMADEUS_CODEX_BIN=/usr/local/bin/codex
USER node
WORKDIR /repo
CMD ["node", "/opt/amadeus/amadeus-node/docker/engine.mjs"]
