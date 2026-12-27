# Amadeus · Core и Node

**[Единая контейнерная установка ноды (Docker / Podman)](docker/README.md)**

Core (`services/amadeus-core/`) хранит историю, адреса чатов, облачные файлы и вложения пользователей (`/data/users/<owner>`), проекты, разрешения и подключения ПК/сред (`ws1+`). Выполнение моделей (`codex`, `agy`, `claude`) делегируется контейнерным нодам (`nd1+`), которые разворачиваются через единый установщик из [`docker/`](docker/README.md) и привязываются к Core по одноразовому приглашению.

## Сборка и проверка

В чистом checkout Linux нужны Node 24, Go из `go.mod`, Python 3, `openssl`, `util-linux` и `bubblewrap`:

```sh
set -eu
(cd services/amadeus-chat-api && node --test test.mjs)
node --test services/kurisu-relay/*.test.mjs
(cd services/amadeus-workspace-server && go test ./... && CGO_ENABLED=0 go build -trimpath -o amadeus-workspace-server .)
GITHUB_SHA=$(git rev-parse HEAD) bash services/amadeus-node/package.sh
(cd dist-server && sha256sum -c SHA256SUMS)
```

Архив `amadeus-core.tar.gz` содержит `amadeus-chat-api`, веб-клиент, `kurisu-relay` и собранный бинарник `amadeus-workspace-server` при наличии. Архив `amadeus-node.tar.gz` содержит `worker.mjs`, `node-version.mjs`, скрипты контейнерного рантайма `docker/*` и используемые нодой адаптеры движков.

## Развёртывание и обновления ноды

1. Все боевые ноды (`nd1+`) работают исключительно в изолированном контейнере Docker или Podman — инструкция по установке, авторизации CLI и привязке к Core находится в [`docker/README.md`](docker/README.md).
2. Владелец ноды управляет правами гостей, квотами параллельных ходов и автообновлением в админке Core (`/app/admin/` -> `ноды`).
3. Обновления кода ноды (`NODE_VERSION`) доставляются автоматически с Core из подписанного Ed25519-бандла Hub с атомарным переключением и откатом при неуспешном пробном старте.

## Изоляция и передача данных

- На каждой ноде рабочая папка `/repo` локальна для контейнера ноды; в общем режиме (`shared`) каждый пользователь изолирован внутри отдельного `bubblewrap`-окружения.
- Файлы проектных сред подключаются через агент ПК (`pc`) или контейнерные рабочие среды (`ws1+`); облачное хранилище Core (`/data/users/<owner>`) используется для файлов чата, черновиков, галереи и самочата.
- Между Core и нодой передаются вложения и файлы по ссылкам из `/repo` (до 64 файлов и 12 МиБ суммарно в каждую сторону за ход), а доступ к `pc`, `ws` и MCP-инструментам проксируется через Core по временным токенам активного хода.
