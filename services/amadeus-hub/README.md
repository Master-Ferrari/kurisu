# Amadeus Hub

Единый сервер подписанных Ed25519 бандлов Amadeus (`core` + `node` + `web` + `client` + `catalog` + установщик).

Все новые сборки публикуются в канал **`beta`** (`/v1/beta/index.json`). Когда текущее состояние всего бандла проверено, оно одной командой объявляется **`stable`** (`/v1/index.json`).

Неизменяемые артефакты `/v1/<sha256>` и публичный ключ `/v1/public.pem` общие для обоих каналов.

## Автопубликация `beta` из зелёного CI

На хосте Hub закрытый ключ хранится локально вне контейнера (`/opt/amadeus-hub/keys/release.pem`). Скрипт `sync-beta.mjs` проверяет:

- `amadeus-core-releases/image.txt` (Core + Node + Web + каталог + установщик),
- `amadeus-client-releases/clients.json` (Desktop Windows/macOS, Android APK, iOS IPA из CI-релизов `build-amadeus.yml`, `build-android.yml`, `build-ios.yml`),

сверяет все контрольные суммы SHA-256, пакует единый бандл (`core` + `node` + `web` + `native` + `catalog` + `install.sh`) и подписывает `/v1/beta/index.json`:

```sh
node services/amadeus-hub/sync-beta.mjs \
  --key /opt/amadeus-hub/keys/release.pem \
  --root /opt/amadeus-hub/releases \
  --dist /opt/kurisu-connect/dist
```

## Объявление текущего `beta`-бандла как `stable`

```sh
node services/amadeus-hub/publish.mjs --promote \
  --key /opt/amadeus-hub/keys/release.pem \
  --root /opt/amadeus-hub/releases
```

Проверяются подпись `beta` и SHA-256 всех блобов (`core`, `node`, `web`, `native`, `packages`), после чего весь снимок атомарно публикуется в `/v1/index.json` и `/core/install.sh`.

## Контейнер Hub

```sh
podman build -t amadeus-hub services/amadeus-hub
podman run -d --name amadeus-hub --restart unless-stopped \
  -p 127.0.0.1:24880:8080 -v "$RELEASES:/releases:ro" amadeus-hub
```
