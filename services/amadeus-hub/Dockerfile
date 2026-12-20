FROM docker.io/library/node:24-bookworm-slim
COPY server.mjs /srv/server.mjs
USER node
EXPOSE 8080
CMD ["node","/srv/server.mjs"]
