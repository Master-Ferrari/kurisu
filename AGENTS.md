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

## Всегда увеличивать версию Amadeus Desktop при правках
При любых правках в `apps/amadeus-desktop/` **обязательно** увеличивать semver-версию десктопного клиента (иначе у пользователей не появится кнопка `(обновить)` в заголовке окна):

1. Перед пушем правок в `apps/amadeus-desktop/` поднять версию в обоих файлах:
   - `apps/amadeus-desktop/app.go` (`const appVersion = "X.Y.Z"`)
   - `apps/amadeus-desktop/wails.json` (`"productVersion": "X.Y.Z"`)
2. Запушить в `main` и дождаться зелёной сборки `.github/workflows/build-amadeus.yml`.
3. Выложить собранные артефакты (`KurisuConnect.exe`, `Amadeus-macOS-arm64.dmg`, `Amadeus-macOS-x86_64.dmg`) на `minebot` в `/opt/kurisu-connect/dist/`.
4. Обновить `DESKTOP_LATEST_VERSION` до `"X.Y.Z"` в `services/amadeus-chat-api/public/modules/desktop-release.js`, горячо выложить файл на `minebot` (`/home/nv1c56f5f39540/.local/share/amadeus-chat-api/public/modules/desktop-release.js`), закоммитить и запушить.
