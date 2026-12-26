FROM docker.io/library/node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/Master-Ferrari/kurisu"
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash git curl ca-certificates openssh-client \
      python3 python3-venv python3-pip build-essential \
      jq ripgrep procps zip unzip bubblewrap util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1002 worker \
    && useradd --uid 1001 --gid worker --no-create-home --home-dir /identity --shell /usr/sbin/nologin wslink \
    && useradd --uid 1002 --gid worker --no-create-home --home-dir /home/user --shell /bin/bash worker \
    && install -d -o root -g root -m 0755 /data \
    && install -d -o wslink -g worker -m 0700 /data/identity \
    && install -d -o wslink -g worker -m 0751 /data/channel \
    && install -d -o worker -g worker -m 0700 /data/users \
    && for dir in identity channel users; do ln -s "/data/$dir" "/$dir"; done
WORKDIR /opt/amadeus
COPY --chmod=0755 amadeus-workspace/supervise.sh /usr/local/bin/amadeus-supervise
COPY amadeus-chat-api/node-wire.mjs amadeus-chat-api/user-scope.mjs amadeus-chat-api/
COPY amadeus-workspace/workspace-version.mjs \
     amadeus-workspace/bootstrap.mjs \
     amadeus-workspace/release.mjs \
     amadeus-workspace/link.mjs \
     amadeus-workspace/worker.mjs \
     amadeus-workspace/sandbox-exec.mjs \
     amadeus-workspace/
ENV HOME=/tmp
ENTRYPOINT ["/bin/bash", "/usr/local/bin/amadeus-supervise"]
