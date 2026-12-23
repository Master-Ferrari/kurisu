# Amadeus Hub

Hub раздаёт подписанные Ed25519 релизы веба, серверного кода Core (`api/` + `relay/`), нативных клиентов, каталога плагинов и установщика Core по двум каналам:

- **`stable`** (по умолчанию): `/v1/index.json` и `/core/install.sh` — стабильный канал для всех серверов.
- **`beta`**: `/v1/beta/index.json` и `/core/beta/install.sh` — автоматический канал с каждого зелёного CI `core-docker.yml` в `main`.

Неизменяемые артефакты `/v1/<sha256>` и публичный ключ `/v1/public.pem` общие для обоих каналов.

## Автопубликация `beta` из зелёного CI

На хосте Hub закрытый ключ хранится локально вне контейнера и каталога публикаций (например `/opt/amadeus-hub/keys/release.pem`). Скрипт `sync-beta.mjs` проверяет `amadeus-core-releases/image.txt` (обновляется только после успешного `core-docker.yml`), сверяет контрольную сумму CLI-скрипта, пакует `web` + `core` + `catalog` (сохраняя существующие нативные сборки или обновляя присутствующие в `DIST`) и атомарно публикует `/v1/beta/index.json`:

```sh
node services/amadeus-hub/sync-beta.mjs \
  --key /opt/amadeus-hub/keys/release.pem \
  --root /opt/amadeus-hub/releases \
  --dist /opt/kurisu-connect/dist
```

Запускайте его по systemd-таймеру раз в 2 минуты от владельца ключа. Если коммит и номер сборки уже опубликованы в `beta`, скрипт завершается сразу без записи на диск.

## Продвижение `beta` → `stable`

После проверки `beta` на тестовом/основном Core стабильный канал обновляется одной командой (проверяются подпись `beta` и SHA-256 всех блобов, атомарно обновляются `/v1/index.json` и `/core/install.sh`):

```sh
node services/amadeus-hub/publish.mjs --promote \
  --key /opt/amadeus-hub/keys/release.pem \
  --root /opt/amadeus-hub/releases
```

## Прямая публикация

```sh
node services/amadeus-hub/publish.mjs \
  --key "$KEY" --root "$RELEASES" \
  --api services/amadeus-chat-api \
  --dist "$DIST" \
  --catalog services/amadeus-hub/catalog.json \
  --installer services/amadeus-core/install.sh \
  --channel stable
```

Если `--dist` не указан или содержит только часть платформ, `publish.mjs` сохраняет ранее опубликованные нативные артефакты из текущего индекса.

## Запуск контейнера Hub

```sh
podman build -t amadeus-hub services/amadeus-hub
podman run -d --name amadeus-hub --restart unless-stopped \
  -p 127.0.0.1:24880:8080 -v "$RELEASES:/releases:ro" amadeus-hub
```
