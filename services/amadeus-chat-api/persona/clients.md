# Альтернативные веб-клиенты Amadeus · Гайд разработчика

Этот документ предназначен для ИИ-агентов, создающих и обновляющих альтернативные веб-клиенты Amadeus через встроенный MCP-сервер `clients`.

## 1. Общий принцип

Amadeus разделён на два независимых слоя:
- **Транспортный SDK** (`/app/sdk/amadeus-client.js`, `/app/sdk/transport.js`, `/app/sdk/version.js`) — HTTP-запросы, ретраи, SSE-поток событий, ключи подтверждения ПК, обёртки над всеми маршрутами Core.
- **Пользовательский интерфейс (UI)** — официальный FrameMono (`/app/`) или любой альтернативный веб-клиент (`/app/clients/<id>/`), работающий поверх того же Core и SDK.

**Рабочий цикл:**
1. При создании нового клиента сначала изучи этот гайд и при необходимости проверь исходники SDK (`list_sdk_files` / `read_sdk_file`).
2. При обновлении существующего клиента:
   - вызови `list_clients({ id })`, чтобы получить текущие файлы и `targetCoreVersion`;
   - вызови `read_client_changelog({ sinceVersion: client.targetCoreVersion })`, чтобы увидеть все изменения SDK/API и новых фич официального клиента;
   - адаптируй клиент, увеличь его `version` и выставь актуальную `targetCoreVersion`.
3. Сохрани и проверь черновик локально через `install_local_client(...)` — он появится у автора в разделе «локальные черновики» по клику на версию в шапке и откроется по адресу `/app/clients/draft/<id>/` (виден только автору).
4. **Публикуй в общую витрину (`publish_client`) только по прямой просьбе пользователя.**

---

## 2. Инструменты MCP `clients`

- `read_client_guide` — этот гайд + текущая версия официального клиента и SDK + свежий changelog.
- `read_client_changelog` — история изменений официального клиента и SDK (`{ sinceVersion?: "3.9.5" }`).
- `list_sdk_files` / `read_sdk_file` / `search_client_code` — чтение файлов `/app/sdk/` и референсного `public/`.
- `list_clients` — витрина опубликованных клиентов и черновиков пользователя (с `{ id, source?: "catalog" | "draft" }` вернёт все файлы клиента).
- `install_local_client` — сохранить или обновить приватный черновик на Core и уведомить текущее устройство пользователя (`{ id, name?, version?, targetCoreVersion?, description?, changelog?, icon?, files, activate? }`).
- `apply_client` — применить опубликованный клиент из витрины или черновик на текущем устройстве пользователя.
- `publish_client` — опубликовать новый или обновить свой клиент в общей витрине (`{ id, name, version, targetCoreVersion?, description?, changelog?, icon?, files?, fromDraft?, apply? }`). Если `files` опущен, публикуется твой сохранённый черновик с этим `id`.
- `remove_client` — удалить черновик и/или снять клиент с общей витрины (автор или админ).

---

## 3. Формат бандла клиента

Бандл — это объект `files` (относительный путь → UTF-8 текст), до **32 файлов** и **2 МиБ** суммарно:
- Разрешённые расширения: `.html`, `.js`, `.mjs`, `.css`, `.json`, `.svg`.
- Обязательный входной файл: `index.html` (если передать `app.js` без `index.html`, сервер обернёт его автоматически).
- `id`: `2..40` символов `[a-z0-9_-]`, не зарезервированный (`default`, `official`, `amadeus`, `draft`, `local`, `sdk`, `api`, `assets`, `modules`, `framemono`, `console`, `admin`).
- `version` и `targetCoreVersion`: строгий semver `X.Y.Z`.
- `name` и `description`: стиль Amadeus — нижний регистр или КАПС, без скобок `()[]`, имена `Amadeus` и `Kurisu` (без `@`).
- `icon`: необязательная заголовочная картинка (обложка карточки в витрине, как у плагинов) в формате `data:image/(png|jpeg|webp);base64,...` до 96 КиБ (рекомендуемое соотношение сторон ~2:1, например `200×96` или `400×192`, основной мотив в центре для аккуратного кропа). Без `icon` автоматически генерируется штатная обложка по `id`. При обновлении опусти `icon`, чтобы сохранить прежнюю, или передай `""`, чтобы сбросить.

---

## 4. Использование транспортного SDK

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

## 5. Хост-обёртка `window.AmadeusClientHost` и страховка от поломок

Core автоматически подключает `/app/sdk/client-host.js` в `<head>` каждого альтернативного клиента. Он предоставляет `window.AmadeusClientHost`:

- `AmadeusClientHost.ready()` — **обязательно вызови после успешной инициализации UI** (снимает страховку от сбоя запуска).
- `AmadeusClientHost.openClientsModal()` — открывает встроенную витрину клиентов, обновления и переключение обратно в официальный Amadeus. Повесь этот вызов на клик по версии в шапке твоего клиента!
- `AmadeusClientHost.hideFloatingBadge()` — скрывает дефолтный плавающий бейдж в углу экрана, если ты уже сделал свою кнопку версии в шапке.
- `AmadeusClientHost.switchToOfficial()` — мгновенный возврат в официальный клиент `/app/?client=default`.
- `AmadeusClientHost.client` — метаданные текущего клиента (`id`, `name`, `version`, `targetCoreVersion`, `officialVersion`, `source`, `sha256`).

Горячая клавиша `Ctrl+Shift+Alt+0` (или `Cmd+Shift+Alt+0`) и адрес `/app/?safe=1` всегда позволяют вернуться в официальный Amadeus, даже если клиент завис.

---

## 6. Рекомендации по качеству

- Делай клиент адаптивным (десктоп + мобильный WebView), корректно обрабатывай состояние `401` (переход на `/app/?client=default` или встроенная форма входа по коду Telegram через `amadeus.auth.requestCode` / `loginCode`).
- Всегда вызывай `window.AmadeusClientHost?.ready()` после монтирования UI.
- Делай кликабельную версию в шапке, вызывающую `window.AmadeusClientHost?.openClientsModal()`, и вызывай `window.AmadeusClientHost?.hideFloatingBadge()`.
- Не хардкодь список моделей или нод — всегда бери их из `amadeus.nodes.list()` и `amadeus.nodes.models(nodeId)`.
- В `publish_client` указывай осмысленный `changelog` и обновляй `version` + `targetCoreVersion`, чтобы у пользователей корректно появлялась кнопка обновления.
