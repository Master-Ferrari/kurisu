FROM docker.io/library/node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY amadeus-chat-api ./api
COPY kurisu-relay ./relay
COPY amadeus-core/start.mjs .
RUN mkdir /data /caddy-cfg && chown node:node /data /caddy-cfg
ARG IMAGE_COMMIT
ARG IMAGE_BUILD
RUN node -e 'require("node:fs").writeFileSync("/srv/image.json", JSON.stringify({commit:process.env.IMAGE_COMMIT,build:process.env.IMAGE_BUILD}))'
USER node
ENV AMADEUS_CORE_ONLY=1 AMADEUS_RELAY_HOST=0.0.0.0 AMADEUS_CHAT_KEY_PATH=/data/chat_api_key CREDENTIALS_DIRECTORY=/data \
    AMADEUS_CHAT_STATE_PATH=/data/state.json KURISU_DATA=/data/relay AMADEUS_VM_USER_BASE=/data/users AMADEUS_STATE_DIR=/data/media \
    AMADEUS_HUB_DIR=/data/hub AMADEUS_CADDY_CONFIG_PATH=/caddy-cfg/Caddyfile HOME=/data
EXPOSE 24781
CMD ["node","start.mjs"]
