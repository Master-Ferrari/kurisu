# Amadeus Client & SDK Changelog

Журнал изменений официального веб-клиента, транспортного SDK (`/app/sdk/`) и клиентского API Core.
Читается встроенным MCP `clients` (`read_client_changelog`), чтобы легко обновлять альтернативные веб-клиенты.

## v3.9.7 · 2026-12-15

### SDK и API
- Эндпоинты `/app/api/clients*` и раздача `/app/clients/*` читают актуальную `OFFICIAL_CLIENT_VERSION` из `public/sdk/version.js` на диске без перезапуска Core.

### Официальный клиент
- Исправлено расхождение версии между шапкой и окном «клиенты и обновления» после горячей выкладки `public/`.

### Что обновить в альтернативных клиентах
- Обязательных изменений нет.

## v3.9.6 · 2026-12-15

### SDK и API
- Интерфейсы SDK и API не изменились.

### Официальный клиент
- В окне создания диалога выровнены отступы и колонки при одной и нескольких нодах. На узких экранах кнопки идут в один столбец.
- В подписях ноды, движка и модели значение отделено двоеточием.

### Что обновить в альтернативных клиентах
- Обязательных изменений нет. При желании обновите раскладку формы создания диалога.

## v3.9.5 · 2026-12-15

### SDK и API
- Выделен независимый транспортный слой `/app/sdk/` (`version.js`, `transport.js`, `amadeus-client.js`, `client-host.js`), SDK `v1.0.0`, протокол `v1`.
- Добавлены клиентские эндпоинты Core:
  - `GET /app/api/clients` — витрина опубликованных альтернативных клиентов, приватные черновики пользователя и информация об официальной версии.
  - `GET /app/api/clients/bundle?id=...&source=catalog|draft` — получение полного бандла файлов клиента.
  - `GET /app/api/clients/changelog?since=X.Y.Z` — история изменений официального клиента и SDK.
  - `GET /app/api/clients/capabilities` — текущие версии и поддерживаемые возможности Core.
  - `POST /app/api/clients/publish`, `POST /app/api/clients/unpublish`, `POST /app/api/clients/draft/delete`.
- Добавлена раздача альтернативных веб-клиентов на `/app/clients/<id>/` и приватных черновиков на `/app/clients/draft/<id>/` с автоматическим подключением `/app/sdk/client-host.js` (`window.AmadeusClientHost`).
- Добавлено SSE-событие `clients` (`draft_saved`, `draft_changed`, `catalog_changed`, `apply`).
- Добавлен встроенный MCP-сервер `clients` (`read_client_guide`, `read_client_changelog`, `list_sdk_files`, `read_sdk_file`, `search_client_code`, `list_clients`, `install_local_client`, `apply_client`, `publish_client`, `remove_client`).

### Официальный клиент
- Официальный FrameMono UI переведён на общий транспортный SDK (`/app/sdk/amadeus-client.js`).
- Версия в шапке (`v3.9.5`) стала кликабельной: открывает единое окно клиентов и обновлений (обновление сборки Amadeus + витрина и обновления каждого альтернативного клиента + локальные черновики + кнопка копирования промпта для MCP `clients`).
- Добавлен безопасный возврат в официальный клиент по `/app/?client=default`, `/app/?safe=1` и горячей клавише `Ctrl+Shift+Alt+0`.

### Что обновить в альтернативных клиентах
- Импортировать `createAmadeusClient` из `/app/sdk/amadeus-client.js` вместо ручных `fetch`/`EventSource`.
- Вызывать `window.AmadeusClientHost?.ready()` после успешного запуска интерфейса.
- Повесить `window.AmadeusClientHost?.openClientsModal()` на клик по версии в шапке (и вызвать `hideFloatingBadge()`, если есть своя кнопка версии).
