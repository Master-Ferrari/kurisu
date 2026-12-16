# Альтернативные клиенты Amadeus · Гайд разработчика

Публичный репозиторий Amadeus (исходники сервера, SDK, веб-клиента и нативных оболочек):
**https://github.com/Master-Ferrari/kurisu**

Этот документ предназначен для ИИ-агентов, создающих и обновляющих альтернативные клиенты Amadeus через встроенный MCP-сервер `clients`.

## 1. Два варианта реализации («два стула»)

Перед началом работы определись с форматом клиента (`kind`):

1. **`kind: "web"` — `вид: на базе официального` (предпочтительный)**
   - Веб-интерфейс (`.html`, `.css`, `.js`), работающий поверх общего транспортного SDK (`/app/sdk/amadeus-client.js`).
   - Отдельные `.exe` / `.dmg` / `.apk` собирать **не нужно**: клиент запускается в браузере и автоматически открывается внутри общих нативных приложений Amadeus на Windows, macOS, Android и iOS (сохраняя доступ к ПК, консоли и MCP).
   - Обновления прилетают мгновенно с Core по кнопке `(↑ обновить)`.

2. **`kind: "standalone"` — `вид: глобальный реворк` (отдельные сборки)**
   - Самостоятельный клиент или глубокий форк `https://github.com/Master-Ferrari/kurisu` со своими нативными сборками (`.exe`, `.dmg`, `.apk`, `.ipa`).
   - За сборку, совместимость и выпуск новых версий отвечает автор.
   - Готовые бинарники выкладываются в витрину инструментом `upload_client_build` (до 128 МиБ на платформу), после чего появляются в карточке клиента под разделителем `ручная загрузка`.
   - Веб-бандл `files` для `standalone` необязателен (можно выложить только сборки, либо совместить веб-версию + сборки).

## 2. Общий принцип и рабочий цикл

Amadeus разделён на два независимых слоя:
- **Транспортный SDK** (`/app/sdk/amadeus-client.js`, `/app/sdk/transport.js`, `/app/sdk/version.js`) — HTTP-запросы, ретраи, SSE-поток событий, ключи подтверждения ПК, обёртки над всеми маршрутами Core.
- **Пользовательский интерфейс (UI)** — официальный FrameMono (`/app/`) или любой альтернативный клиент (`/app/clients/<id>/` и/или сборки для `standalone`), работающий поверх того же Core.

**Рабочий цикл:**
1. При создании нового клиента сначала изучи этот гайд, уточни с пользователем формат (`web` или `standalone`) и при необходимости изучи исходники SDK (`list_sdk_files` / `read_sdk_file`) или репозиторий `https://github.com/Master-Ferrari/kurisu`.
2. При обновлении существующего клиента:
   - вызови `list_clients({ id })`, чтобы получить текущие файлы, `kind`, список сборок и `targetCoreVersion`;
   - вызови `read_client_changelog({ sinceVersion: client.targetCoreVersion })`, чтобы увидеть все изменения SDK/API и новых фич официального клиента;
   - адаптируй клиент, увеличь его `version` и выставь актуальную `targetCoreVersion`.
3. Сохрани и проверь черновик локально через `install_local_client(...)` (а для `standalone` загрузи бинарники через `upload_client_build({ id, target, filePath, scope: "draft" })`) — он появится у автора в разделе «локальные черновики» по клику на версию в шапке.
4. **Публикуй в общую витрину (`publish_client`) только по прямой просьбе пользователя.** Черновые сборки этого `id` автоматически переносятся в общий каталог при публикации.

---

## 3. Инструменты MCP `clients`

- `read_client_guide` — этот гайд + ссылка на репозиторий + текущая версия официального клиента и веба (`vX.Y.Z/W`) + SDK + свежий changelog.
- `read_client_changelog` — история изменений официального веба и SDK (`{ sinceVersion?: "425" }`).
- `list_sdk_files` / `read_sdk_file` / `search_client_code` — чтение файлов `/app/sdk/` и референсного `public/`.
- `list_clients` — витрина опубликованных клиентов и черновиков пользователя (с `{ id, source?: "catalog" | "draft" }` вернёт все файлы и метаданные сборок).
- `install_local_client` — сохранить или обновить приватный черновик на Core (`{ id, kind?: "web" | "standalone", name?, version?, targetCoreVersion?, description?, changelog?, icon?, files?, activate? }`). Для `web` обязателен `files`; для `standalone` `files` необязателен.
- `upload_client_build` — загрузить собранный бинарник для `standalone` (или гибридного) клиента без SSH (`{ id, target: "windows" | "darwin-arm64" | "darwin-x64" | "android" | "ios", filePath? | contentBase64?, scope?: "draft" | "catalog" }`, до 128 МиБ). По умолчанию (`draft`) сохраняется у автора и автоматически публикуется при `publish_client`.
- `apply_client` — применить опубликованный клиент из витрины или черновик на текущем устройстве пользователя.
- `publish_client` — опубликовать новый или обновить свой клиент в общей витрине (`{ id, kind?, name?, version?, targetCoreVersion?, description?, changelog?, icon?, files?, fromDraft? }`). Если `files` опущен, публикуется сохранённый черновик и все его загруженные сборки.
- `remove_client` — удалить черновик (включая черновые сборки) и/или снять клиент с общей витрины (автор или админ).

---

## 4. Формат бандла клиента

Бандл — это объект `files` (относительный путь → UTF-8 текст), до **32 файлов** и **2 МиБ** суммарно:
- Разрешённые расширения: `.html`, `.js`, `.mjs`, `.css`, `.json`, `.svg`.
- Обязательный входной файл: `index.html` (если передать `app.js` без `index.html`, сервер обернёт его автоматически).
- `id`: `2..40` символов `[a-z0-9_-]`, не зарезервированный (`default`, `official`, `amadeus`, `draft`, `local`, `sdk`, `api`, `assets`, `modules`, `framemono`, `console`, `admin`).
- `version`: строгий semver `X.Y.Z` для версии твоего клиента; `targetCoreVersion`: целый номер веб-версии Amadeus `W` (например, `"425"`).
- `name` и `description`: стиль Amadeus — нижний регистр или КАПС, без скобок `()[]`, имена `Amadeus` и `Kurisu` (без `@`).
- `icon`: необязательная заголовочная картинка (обложка карточки в витрине, как у плагинов) в формате `data:image/(png|jpeg|webp);base64,...` до 96 КиБ (рекомендуемое соотношение сторон ~2:1, например `200×96` или `400×192`, основной мотив в центре для аккуратного кропа). Без `icon` автоматически генерируется штатная обложка по `id`. При обновлении опусти `icon`, чтобы сохранить прежнюю, или передай `""`, чтобы сбросить.

---

## 5. Использование транспортного SDK

Подключай SDK стандартным ES-импортом прямо из Core:

```js
import { createAmadeusClient, OFFICIAL_CLIENT_VERSION } from '/app/sdk/amadeus-client.js';

const amadeus = createAmadeusClient();

// Проверка авторизации и пользователя
const me = await amadeus.auth.me();

// Список нод и моделей
const { nodes } = await amadeus.nodes.list();
const models = await amadeus.nodes.models(nodes[0]?.id);

// Список диалогов и история
const { sessions, projects } = await amadeus.sessions.list();
const history = await amadeus.sessions.history(sessions[0].key, { limit: 200 });

// Отправка сообщения (clientMsgId и approvalClient подставляются автоматически)
await amadeus.sessions.send({
  sessionKey: sessions[0].key,
  text: 'привет!',
});

// Подписка на живые события SSE (автореконнект и afterSeq встроены)
amadeus.events.on('stream', (ev) => { /* delta / tool / done */ });
amadeus.events.on('sessions', (ev) => { /* список чатов обновился */ });
amadeus.events.on('history', (ev) => { /* новые сообщения */ });
amadeus.events.on('pc-approval', (ev) => { /* запрос подтверждения ПК / MCP */ });
amadeus.events.connect();
```

### Основные пространства имён `createAmadeusClient()`
- `amadeus.auth`: `me()`, `requestCode(target)`, `requestAccess(payload)`, `loginCode(code)`, `loginInvite(invite)`, `logout()`
- `amadeus.nodes`: `list()`, `models(nodeId)`, `limits(nodeId)`
- `amadeus.sessions`: `list()`, `create(payload)`, `history(key, opts)`, `send(payload)`, `abort(key, runId)`, `patch(payload)`, `delete(key)`, `fork(payload)`, `rewind(payload)`, `branch(payload)`, `move(payload)`, `compact(key)`, `context(key, opts)`, `read(key, entryId)`, `answer(payload)`, `queued(payload)`, `subagents(key)`, `search(q)`, `workspace(payload)`, `mcps(payload)`, `draft(payload)`, `telegramSync(payload)`
- `amadeus.projects`: `create(payload)`, `patch(payload)`, `delete(id)`, `order(ids)`, `ungroupedDefaults(payload)`
- `amadeus.devices`: `pending()`, `approve(id)`, `deny(id)`, `unpair(id)`, `pcApproval(action, body)`, `consoleDevices()`
- `amadeus.storage`: `list(params)`, `artifacts()`, `artifactText(path, key)`, `uploadInit(payload)`, `uploadFinish(payload)`, `deleteArtifact(id)`, `deleteFile(payload)`
- `amadeus.snapshots`: `list(key)`, `create(payload)`, `revoke(id)`
- `amadeus.clients`: `list()`, `getBundle(id, source)`, `changelog(since)`, `capabilities()`, `publish(payload)`, `unpublish(payload)`, `deleteDraft(payload)`
- `amadeus.events`: `connect()`, `disconnect()`, `on(type, fn)` (также `'*'` для всех событий)
- `amadeus.native`: `{ isDesktop, isIos, isAndroid, isMobile, desktop }` — определение нативной оболочки
- `amadeus.request(url, opts)` — низкоуровневый fetch с куками и ретраями на 502/503/504

---

## 6. Хост-обёртка `window.AmadeusClientHost` и страховка от поломок

Core автоматически подключает `/app/sdk/client-host.js` в `<head>` каждого альтернативного клиента. Он предоставляет `window.AmadeusClientHost`:

- `AmadeusClientHost.ready()` — **обязательно вызови после успешной инициализации UI** (снимает страховку от сбоя запуска).
- `AmadeusClientHost.openClientsModal()` — открывает встроенную витрину клиентов, обновления и переключение обратно в официальный Amadeus. Повесь этот вызов на клик по версии в шапке твоего клиента!
- `AmadeusClientHost.hideFloatingBadge()` — скрывает дефолтный плавающий бейдж в углу экрана, если ты уже сделал свою кнопку версии в шапке.
- `AmadeusClientHost.switchToOfficial()` — мгновенный возврат в официальный клиент `/app/?client=default`.
- `AmadeusClientHost.client` — метаданные текущего клиента (`id`, `name`, `version`, `targetCoreVersion`, `officialVersion`, `source`, `sha256`).
- `AmadeusClientHost.hotkeys` — встроенные глобальные хоткеи хоста (`{ openClientsModal: "Ctrl+Shift+Alt+0", switchToOfficial: "Ctrl+Shift+Alt+Backspace" }`).

Глобальные горячие клавиши встроены в `client-host.js` в фазе захвата (capture) и работают во **всех** альтернативных клиентах автоматически (реализовывать их отдельно не нужно):
- `Ctrl+Shift+Alt+Backspace` (или `Cmd+Shift+Alt+Backspace` на macOS) — мгновенный откат в официальный клиент Amadeus (`/app/?client=default`);
- `Ctrl+Shift+Alt+0` (или `Cmd+Shift+Alt+0`) — открыть окно `клиент Amadeus` с витриной и переключением;
- адрес `/app/?safe=1` — аварийный запуск официального Amadeus в безопасном режиме.

---

## 7. Рекомендации по качеству

- Делай клиент адаптивным (десктоп + мобильный WebView), корректно обрабатывай состояние `401` (переход на `/app/?client=default` или встроенная форма входа по коду Telegram через `amadeus.auth.requestCode` / `loginCode`).
- Всегда вызывай `window.AmadeusClientHost?.ready()` после монтирования UI.
- Делай кликабельную версию в шапке, вызывающую `window.AmadeusClientHost?.openClientsModal()`, и вызывай `window.AmadeusClientHost?.hideFloatingBadge()`.
- Не хардкодь список моделей или нод — всегда бери их из `amadeus.nodes.list()` и `amadeus.nodes.models(nodeId)`.
- В `publish_client` указывай осмысленный `changelog` и обновляй `version` + `targetCoreVersion`, чтобы у пользователей корректно появлялась кнопка обновления.
