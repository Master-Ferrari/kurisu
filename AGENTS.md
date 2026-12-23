# Amadeus Agent Rules

## Версионирование и номер в заголовке Amadeus
В Amadeus существуют **две независимые версии**:
1. **Клиент** (нативное приложение ПК/мобайл) — **три числа `X.Y.Z`** (`apps/amadeus-desktop/app.go`, `apps/amadeus-desktop/wails.json`, `services/amadeus-chat-api/public/modules/desktop-release.js`):
   - `X` — изменение формата приложения (**только с явного согласия владельца**);
   - `Y` — внедрение новых функций клиента;
   - `Z` — багфиксы и доработки;
   - **при повышении старшего разряда младшие не обнулять** (например: `2.9.5 → 3.9.5`, `3.9.5 → 3.10.5`).
2. **Веб** (`services/amadeus-chat-api/public/`, транспортный SDK `/app/sdk/`, клиентские маршруты `/app/api/*`) — **одно целое число `W`** (`WEB_VERSION` в `services/amadeus-chat-api/public/sdk/version.js`, синхронно дублируется строкой в `OFFICIAL_CLIENT_VERSION = "W"`):
   - при каждом выпуске веба увеличивай `WEB_VERSION` на 1 (`425 → 426`), никогда не сбрасывай и **не заводи для веба вторую трёхчисельную версию**;
   - при выпуске только нативного клиента `WEB_VERSION` не меняй.

**Формат отображения в шапке и списке клиентов:** строго `vX.Y.Z/W` (например, `v3.9.6/425`).
- Слева от `/` (`X.Y.Z`) — версия установленного клиента (`state.desktopVersion` на десктопе, `AmadeusAndroid`/`AmadeusIOS` на мобилке, `DESKTOP_LATEST_VERSION` в браузере).
- Справа от `/` (`W`) — номер веб-версии (`WEB_VERSION`).
- Для проверки обновлений и совместимости сравнивай клиент (`X.Y.Z`) и веб (`W`) раздельно.

## Обязательный changelog при правках веба и SDK
При любых правках, влияющих на веб-интерфейс (`services/amadeus-chat-api/public/`), транспортный SDK (`services/amadeus-chat-api/public/sdk/`), клиентские HTTP-маршруты `/app/api/*` или SSE-события **обязательно в том же коммите**:
1. Поднять `WEB_VERSION` на 1 (и синхронно `OFFICIAL_CLIENT_VERSION = "<W>"`) в `services/amadeus-chat-api/public/sdk/version.js` (и `CLIENT_SDK_VERSION`, если менялся публичный интерфейс SDK).
2. Добавить в начало `services/amadeus-chat-api/CLIENT_CHANGELOG.md` новую секцию `## /W · YYYY-MM-DD` с кратким и конкретным описанием:
   - `### SDK и API` — новые/изменённые маршруты, параметры, SSE-события, методы SDK;
   - `### Официальный клиент` — новые возможности или изменения поведения UI;
   - `### Что обновить в альтернативных клиентах` — короткий чеклист для адаптации сторонних клиентов.
3. По возможности сохранять обратную совместимость в `/app/api/*` и SSE (добавлять поля, не ломая прежние).

Этот журнал читается встроенным MCP `clients` (`read_client_changelog`), чтобы агенты могли точно и без потерь дообновлять альтернативные веб-клиенты.

## Всегда увеличивать версию Amadeus при правках (единый релиз через Hub)
Все компоненты (`core`, `node`, `web`, `desktop`, `android`, `ios`) доставляются единым подписанным бандлом через Hub (`beta` — автоматически после зелёного CI в `main`, `stable` — ручным `--promote`). Чтобы обновление подхватилось автоматически, поднимай версию изменённого компонента в том же коммите:

1. **Веб / SDK / `/app/api/*`**: `WEB_VERSION` (и `OFFICIAL_CLIENT_VERSION`) в `services/amadeus-chat-api/public/sdk/version.js` + запись в `services/amadeus-chat-api/CLIENT_CHANGELOG.md`.
2. **Сервер Core / Relay** (`services/amadeus-chat-api/`, `services/kurisu-relay/`): `CORE_VERSION` в `services/amadeus-chat-api/core-version.mjs`.
3. **Docker-нода** (`services/amadeus-node/`, движки и песочница): `NODE_VERSION` в `services/amadeus-node/node-version.mjs`.
4. **Amadeus Desktop** (`apps/amadeus-desktop/`): обязательно увеличить `X.Y.Z` в обоих файлах (иначе в шапке не появится кнопка `(обновить)`):
   - `apps/amadeus-desktop/app.go` (`const appVersion = "X.Y.Z"`)
   - `apps/amadeus-desktop/wails.json` (`"productVersion": "X.Y.Z"`)
   - синхронно обновить `DESKTOP_LATEST_VERSION` в `services/amadeus-chat-api/public/modules/desktop-release.js` (для fallback в браузере).
5. **Android / iOS**: `versionName` (+ `versionCode`) в `apps/amadeus-android/app/build.gradle.kts` и `MARKETING_VERSION` (+ `CURRENT_PROJECT_VERSION`) в `apps/amadeus-ios/project.yml`.

После пуша в `main` дождись зелёного CI (`core-docker.yml`, а при правках клиентов — `build-amadeus.yml` / `build-android.yml` / `build-ios.yml`): `amadeus-hub-sync.timer` сам заберёт проверенные артефакты и обновит канал `beta`. Ручное копирование файлов на сервер не требуется.
