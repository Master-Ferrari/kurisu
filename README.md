# Kurisu · Amadeus

Платформа для работы с ИИ-агентами (`agy`, `codex`) из браузера, десктопа, телефона и Telegram — с доступом к твоим проектам и ПК.

**[Подключить ноду через Docker](services/amadeus-node/docker/README.md)**

Установка или перенос существующей ноды на Linux с Docker Compose v2

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/Master-Ferrari/kurisu/main/services/amadeus-node/docker/install.sh)
```

## Что внутри

- [`services/amadeus-chat-api`](services/amadeus-chat-api) — ядро: чаты, история, вложения, веб-интерфейс и Telegram.
- [`services/kurisu-relay`](services/kurisu-relay) — входной прокси для клиентов, ПК и нод.
- [`services/amadeus-workspace-server`](services/amadeus-workspace-server) — доступ к файлам, терминалу и MCP на подключённых компьютерах.
- [`services/amadeus-node`](services/amadeus-node/README.md) — выносная нода, на которой запускаются `agy` и `codex` ([запуск в Docker](services/amadeus-node/docker/README.md)).
- [`apps/`](apps) — клиенты под [Windows / macOS](apps/amadeus-desktop), [Android](apps/amadeus-android) и [iOS](apps/amadeus-ios).
- [`plugins/`](plugins) — плагины для десктопа: [управление экраном](plugins/computer-use/README.md) и [локальные превью](plugins/localhost/README.md).

Токены, ключи и личные переписки в репозиторий не попадают.

## Лицензия

Код распространяется под лицензией **Elastic License 2.0 (`ELv2`)** ([LICENSE](LICENSE), [NOTICE](NOTICE)) — это source-available лицензия:

- **Можно бесплатно:** использовать, изучать, модифицировать, разворачивать self-hosted сети для себя и внутри своей компании, писать плагины и клиенты.
- **Нельзя без отдельного соглашения:** предоставлять Amadeus третьим лицам как сторонний hosted / managed сервис (SaaS), обходить лицензионные ограничения и удалять уведомления об авторстве.
