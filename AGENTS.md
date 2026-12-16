# Amadeus Agent Rules

## Номер в заголовке Amadeus
Формат `v<клиент>/<оболочка>` (например, `v3.14.16/3.9.6`); в браузере без нативной оболочки — `v<клиент>` (`v3.14.16`).
Слева от `/` показывай независимую версию официального веб-клиента (`OFFICIAL_CLIENT_VERSION` в `services/amadeus-chat-api/public/sdk/version.js`), справа — независимую версию установленной нативной оболочки (`appVersion` в `apps/amadeus-desktop/app.go` или `AmadeusAndroid`/`AmadeusIOS` из User-Agent).
Эти две версии независимы: правки веб-клиента поднимают только `OFFICIAL_CLIENT_VERSION`, правки нативной оболочки — только версию сборки (`app.go`, `wails.json`, `desktop-release.js`). Отдельный счётчик `WEB_REVISION` не используется. Для проверки обновлений и совместимости сравнивай каждую версию отдельно без `/`.

## Версионирование веб-клиента, SDK и обязательный changelog
Формат версии клиента Amadeus: `vX.Y.Z`:
- `X` — изменение формата приложения (**только с явного согласия владельца**);
- `Y` — внедрение новых функций;
- `Z` — багфиксы и доработки.
- **При повышении старшего разряда младшие не обнулять** (например: `2.9.5 → 3.9.5`, `3.9.5 → 3.10.5`).

При любых правках, влияющих на веб-клиент (`services/amadeus-chat-api/public/`), транспортный SDK (`services/amadeus-chat-api/public/sdk/`), клиентские HTTP-маршруты `/app/api/*` или SSE-события **обязательно в том же коммите**:
1. Поднять `OFFICIAL_CLIENT_VERSION` в `services/amadeus-chat-api/public/sdk/version.js` (и `CLIENT_SDK_VERSION`, если менялся публичный интерфейс SDK).
2. Добавить в начало `services/amadeus-chat-api/CLIENT_CHANGELOG.md` новую секцию `## vX.Y.Z · YYYY-MM-DD` с кратким и конкретным описанием:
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
