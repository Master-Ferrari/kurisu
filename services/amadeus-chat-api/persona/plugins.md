# Клиентские плагины Amadeus — API платформы, мультиоконность и публикация

**Принципы UI, палитра, типографика, кнопки, окна, модалки, разделители, прокрутка, значки и линии описаны в веб-справке FrameMono и Amadeus выше (`public/framemono-guide.html`).** Перед созданием или доработкой плагина изучи все разделы этой вики и по возможности следуй её принципам. Ниже — технический контракт JS-плагинов, API объекта `amadeus`, интеграция с окнами Amadeus и правила публикации.

Клиентский плагин в Amadeus — это самодостаточный ES-модуль (`.js`), который сохраняется локально на устройстве пользователя и исполняется в клиенте через динамический `import()`. Плагин может импортировать штатные клиентские модули Amadeus по путям `/app/...` (например `import { textWidth, fitText, wrapWords } from '/app/framemono/grid.js'` и `import { actionButton } from '/app/modules/ui-actions.js'`) и расширять кадр `FrameMono`, добавлять новые виды окон, оверлеи, хоткеи, звук, `iframe`, `canvas`, SQLite-базы, WebView и собственные MCP-серверы.

Железное правило одно: **категорически запрещено обращаться к внутренним токенам или внутренним API движков `agy` и `codex`** — работать можно только через публичный интерфейс клиента Amadeus.

---

## 1. Порядок работы и команды MCP-сервера `plugins`

1. **Изучи веб-справку `framemono-guide.html` выше** и следуй её принципам (единый `background`, четыре тона палитры и роли акцентов, наследование цвета кнопок, строчный регистр с сохранением имён собственных, скруглённые рамки, ползунок в правой границе, модалки, словарь действий `ui-actions.js`).
2. **Изучи реальный код клиента перед написанием плагина** через read-only инструменты MCP-сервера `plugins`:
   - `list_client_files` — список файлов клиента в `public/` (`{ path? }`);
   - `search_client_code` — регистронезависимый поиск по `public/` (`{ query, path? }`);
   - `read_client_file` — чтение диапазона строк любого файла из `public/` (`{ path, startLine?, endLine? }`, до 400 строк за вызов, включая `framemono-guide.html` для изучения интерактивных демо).
   Не угадывай ID элементов, координаты и структуру панелей наугад — проверяй нужный модуль напрямую.
3. **Нарисуй обложку (thumbnail) для манифеста** (по умолчанию для каждого нового плагина, см. 1.5): `640×320` WebP (2:1) в стиле двух референсов из `read_plugin_guide` через imagegen (или программно, если его нет) и пропиши `// @amadeus icon data:image/webp;base64,...`.
4. **Напиши внутренний `AGENTS.md` плагина (`agentsMd`)** — это обязательная часть стандарта (см. 1.6): объясни устройство плагина, точки интеграции для зависимых плагинов (`// @amadeus requires ...`) и мотивацию пользователя, для которого он создаётся. Если делаешь «плагин для плагина» (с зависимостью `requires`), сначала прочитай `AGENTS.md` родительского плагина через `list_plugins({ id, includeCode: false })`.
5. **Если плагину нужны настройки — делай их во вкладке общего окна `(настройки)` через `amadeus.settings.setTab`** (см. 7.4): всем плагинам (включая `// @amadeus isolated`) доступна **полная разметка `FrameMono`** через `render({ width, height, innerX, innerW, layout, bounds, palette, ui })` (таблицы, рамки, разделители, колонки, кнопки, меню, поля ввода) либо короткий декларативный список `controls`. Не делай отдельную модалку настроек, кнопку в сайдбаре ради открытия настроек и не подписывайся на устаревшее событие `amadeus:open-plugin-settings` (сервер отклоняет новые и обновлённые плагины с этим слушателем). Если плагину настройки не нужны — просто не вызывай `amadeus.settings.setTab`.
6. **Установи плагин для локальной проверки** через `install_local_plugin({ id, name, description, code, agentsMd })` или `apply_plugin` — черновик сохранится на сервере для текущего пользователя и станет виден в `list_plugins({ mine: true })`.
7. **Публикуй на общую площадку** (`publish_plugin`) **только по прямой просьбе пользователя**.

### Команды MCP-сервера `plugins`

- `read_plugin_guide` — прочитать веб-справку интерфейса FrameMono/Amadeus (`public/framemono-guide.html`) и эту техническую справку по API плагинов.
- `list_plugins` — список всех плагинов из общего каталога плюс неопубликованных локальных черновиков текущего пользователя (`isMine`, `source: 'catalog' | 'draft'`, `hasAgentsMd`, `manifest`, автор, дата). С `mine: true` вернёт только плагины за авторством текущего собеседника (и опубликованные, и локальные черновики); `scope: 'all' | 'catalog' | 'drafts'` сужает источник. С `id` вернёт манифест, внутренний `AGENTS.md` (`agentsMd`) и исходный JS-код (`code`; передай `includeCode: false`, чтобы прочитать только метаданные, манифест и `AGENTS.md`, или `saveToPath: '/repo/plugin.js'`, чтобы сохранить большой JS-код прямо на диск и править его через `edit_file`).
- `install_local_plugin` — установить или заменить код (до **5 МиБ**) только на устройстве, с которого отправлен запрос, и сохранить его как личный локальный черновик на сервере. Передай `{ id, name?, description?, icon? | iconPath?, code? | filePath?, agentsMd? | agentsMdPath?, enabled? }` (**для средних и больших плагинов всегда предпочитай `filePath` вместо встроенной строки `code`**, чтобы не упираться в лимит output tokens!). `agentsMd` (или `agentsMdPath`) обязателен для новых плагинов и обновлений без существующего `AGENTS.md`. С `enabled: false` модуль сохранится без запуска. Для отдельного черновика выбери свободный `id`. Плагины с неопубликованным `id` появятся в разделе «локальные плагины», откуда пользователь сам может опубликовать их.
- `apply_plugin` — поставить и сразу применить плагин локально на устройстве пользователя (`{ id, name, description?, icon? | iconPath?, code? | filePath?, agentsMd? | agentsMdPath?, enabled? }` с сохранением черновика, либо `{ id }` для установки из каталога).
- `upload_plugin_asset` — загрузить статический медиа/бинарный ассет плагина (картинку, звук, видео, шрифт, WASM, JSON и т.д.; до **32 МиБ** на файл, до **128 МиБ** и **256 файлов** на плагин) без SSH (`{ id, path: 'sprites/hero.png', filePath? | contentBase64?, mime?, scope?: 'local' | 'catalog' }`). По умолчанию (`local`) сохраняется в черновике автора и **автоматически переносится в общий каталог при `publish_plugin`**. Не вшивай тяжёлые медиа в base64 внутрь JS — клади их в `amadeus.assets`!
- `list_plugin_assets` — список статических ассетов плагина (`{ id, scope?: 'all' | 'local' | 'catalog' }`).
- `delete_plugin_asset` — удалить статический ассет (`{ id, path, scope?: 'local' | 'catalog' }`).
- `upload_plugin_native` — загрузить скомпилированный нативный исполняемый файл (до 32 МиБ) для управляемого плагина без SSH (`{ id, target: 'windows-amd64' | 'darwin-amd64' | 'darwin-arm64', filePath? | contentBase64?, scope?: 'local' | 'catalog' }`). По умолчанию (`local`) сохраняется для локальной проверки автора и автоматически переносится в общий каталог при `publish_plugin`.
- `publish_plugin` — опубликовать новый или обновить свой плагин в общем каталоге друзей (`{ id, name, description?, icon? | iconPath?, code? | filePath?, agentsMd? | agentsMdPath?, apply? }`; `agentsMd`/`agentsMdPath` обязателен для новых и старых плагинов без `AGENTS.md`). Автоматически переносит локальные нативные бинарники и локальные ассеты (`upload_plugin_asset`) в каталог.
- `remove_plugin` — убрать плагин (`{ id, scope: 'local' | 'catalog' | 'both' }`).

---

## 1.5. Манифест плагина: разрешения, требования и обложка

Перед установкой или обновлением (если расширились права или сменилась сборка нативной программы) Amadeus показывает пользователю **модалку установки** со списком требований и всех разрешений плагина. Пользователь либо принимает все требования и права целиком, либо отказывается от установки.

Объявляй манифест строчными директивами в самом начале JS-модуля:

```js
// @amadeus isolated
// @amadeus permissions native mcp files.write
// @amadeus platforms windows
// @amadeus requires browser
// @amadeus min-version desktop 2.7.4
// @amadeus icon data:image/webp;base64,...
```

- `// @amadeus isolated` — запуск в песочнице Worker без доступа к DOM и состоянию страницы. Если директивы нет, плагин автоматически получает право `ui` (полный доступ к интерфейсу и странице Amadeus) и в модалке выделяется предупреждением.
- `// @amadeus permissions <список>` — явный список разрешений (или `none` для изолированного плагина без доп. API). В `isolated`-режиме рантайм жёстко блокирует незаявленные API:
  - `ui` — полный доступ к интерфейсу и странице Amadeus (добавляется автоматически без `isolated`);
  - `native` — запуск управляемой нативной программы с правами пользователя ОС (аналогично `// @amadeus native`);
  - `mcp` — регистрация инструментов MCP для агентов;
  - `webview` — встроенные и отдельные окна WebView;
  - `files.read`, `files.write` — чтение и запись личного хранилища;
  - `dialogs.read`, `dialogs.create`, `dialogs.send` — чтение, создание и отправка сообщений в диалоги;
  - `limits` — чтение лимитов аккаунта;
  - `llm` — отправка текстовых запросов к LLM через серверный Groq API (ключ хранится только на сервере);
  - `db.local`, `db.cloud`, `db.shared` — локальная, облачная и общая SQLite;
  - `media.local`, `media.cloud`, `media.shared` — локальное, облачное и общее хранилище медиафайлов плагина.
- `// @amadeus platforms <список>` — поддерживаемые платформы из `windows`, `macos`, `ios`, `android`, `web` (если не указано — работает везде). На неподдерживаемой платформе Amadeus заблокирует установку и объяснит причину.
- `// @amadeus requires <id...>` — обязательные плагины-зависимости. При установке или включении Amadeus сам раскручивает всю транзитивную цепочку зависимостей в топологическом порядке, показывает единую форму со всеми нужными плагинами и их разрешениями и ставит их одной кнопкой `(установить с зависимостями)` (циклы, отсутствующие зависимости и конфликты блокируются).
- `// @amadeus conflicts <id...>` — несовместимые плагины.
- `// @amadeus min-version <desktop|windows|macos|ios|android> <x.y.z>` — минимальная версия клиента Amadeus.
- **Обложка (thumbnail) — по умолчанию для каждого нового плагина** (`// @amadeus icon data:image/webp;base64,...` в шапке манифеста или параметр `icon`; при обновлении уже готовой обложки не перерисовывай без запроса):
  - **Как и размер**: генерируй через imagegen (`image-generator`), передавая как визуальные референсы две обложки из ответа `read_plugin_guide` («витрина плагинов» и «обамафикация»); если imagegen недоступен — нарисуй программно (Pillow/Node/SVG→WebP). Приведи к **`640×320`** (2:1) в `WebP` (допустимы `PNG`/`JPEG`), data URL до 96 КБ.
  - **Стиль**: чёткий ретро-пиксель-арт (не фотореализм) — глубокий тёмный цветной градиент, ненавязчивая терминальная сетка, немного пиксельных звёзд и яркие контрастные акценты. Крупный узнаваемый символ плагина с чистым силуэтом строго в **центральном квадрате** (читается в мелком превью и при узком кропе). Без текста, цифр, рамок и водяных знаков.

---

## 1.6. Внутренний `AGENTS.md` плагина (обязательный стандарт)

Каждый плагин Amadeus **обязан** поставляться с внутренним файлом `AGENTS.md` (передаётся параметром `agentsMd` в `install_local_plugin`, `apply_plugin` с `code` и `publish_plugin`; от 40 символов до 64 КБ обычного Markdown без ограничений регистра UI). Сервер хранит его отдельным файлом рядом с JS-модулем и **отклоняет** установку черновика или публикацию без `agentsMd` (уже опубликованные старые плагины продолжают работать, но при любом обновлении потребуют `agentsMd`; при обновлении плагина, у которого `AGENTS.md` уже есть, можно опустить `agentsMd`, чтобы сохранить текущий, но при изменении архитектуры или API обязательно обнови его).

**Зачем это нужно:** если другой пользователь или агент создаст «плагин для плагина» (указав твой плагин в `// @amadeus requires <id>`) либо продолжит доработку, он сначала прочитает `AGENTS.md` через `list_plugins({ id, includeCode: false })` и сразу поймёт не только механику кода, но и исходный замысел автора.

Рекомендуемая структура `AGENTS.md`:

- **Мотивация и задача пользователя** — зачем пользователь создавал этот плагин, какие сценарии для него главные, какие осознанные компромиссы и ограничения приняты (чтобы будущие доработки и зависимые плагины не сломали задумку).
- **Устройство и архитектура** — режим (`isolated` / обычный), основные состояния, где хранятся данные (`storage`, `db.local` / `db.cloud` / `db.shared`, нативный хелпер), жизненный цикл и очистка.
- **Точки интеграции для зависимых плагинов (`requires`)** — публичный контракт (если есть): глобальные хуки/события, имя вида окна `plugin:<id>`, стабильные ID элементов `FrameMono`, схема таблиц БД, инструменты MCP и инварианты, которые нельзя нарушать.
- **Ограничения и нюансы** — платформы, зависимости, известные подводные камни.

**Если ты делаешь «плагин для плагина» (`// @amadeus requires <base-id>`):** перед проектированием обязательно запроси `list_plugins({ id: "<base-id>", includeCode: false })` (и при необходимости с `includeCode: true`), изучи `AGENTS.md` родительского плагина и строй расширение в согласии с его архитектурой и мотивацией автора.

---

## 2. Личные файлы, диалоги и лимиты

Обычные и изолированные плагины получают `amadeus.files`, `amadeus.dialogs`, `amadeus.limits` и `amadeus.llm`. Все методы асинхронные. Запрашивай доступ по действию пользователя. Для чтения файлов, записи, чтения диалогов, создания диалогов, лимитов и LLM Amadeus запрашивает разрешения отдельно. Выбор действует до перезапуска плагина. Каждая отправка сообщения требует отдельного подтверждения. При отказе, тайм-ауте или смене аккаунта обработай ошибку. Не повторяй запрос в цикле.

В режиме `// @amadeus isolated` доступны только предусмотренные операции через сообщения. Обычный JS-плагин выполняется в контексте страницы и имеет прямой доступ к состоянию и `api`. Устанавливай такие плагины только из доверенных источников.

### Файлы на сервере

- `await amadeus.files.list(path = '.')` возвращает `currentRel`, `parentRel`, `dirs`, `files` и `usage` с `usedBytes` и `quotaBytes`. Пути `relPath` отсчитываются от корня личного хранилища. Диски ПК недоступны.
- `await amadeus.files.read('notes/a.txt')` возвращает весь файл как `ArrayBuffer`. Для текста используй `new TextDecoder().decode(bytes)`.
- `await amadeus.files.mkdir('notes')` создаёт папку в существующей родительской папке.
- `await amadeus.files.upload('notes/a.txt', data)` загружает строку, `Blob`, `ArrayBuffer` или типизированный массив. Папка должна существовать. Сервер сохраняет одноимённые файлы под разными именами. Используй `relPath` из результата.
- Для внутренних данных плагина есть отдельные `storage` и `db`. Не сохраняй личные файлы пользователя в базе без его запроса.

### Диалоги

- `await amadeus.dialogs.list()` возвращает массив диалогов текущего аккаунта без архивов, избранного и привязанных к Telegram диалогов. У каждого есть `key`, `title`, `engine` и `model`.
- `await amadeus.dialogs.history(key, 100)` возвращает от 0 до указанного количества сообщений с `entryId`, `role`, `text`, `timestamp` и `status`. Допустимый предел от 1 до 600.
- `const chat = await amadeus.dialogs.create({ title: 'заметки', engine: 'codex' })` создаёт диалог без привязки к Telegram, без выбранной среды, MCP и автоодобрения. Оба параметра необязательны. Доступные значения `engine` — `codex` и `agy`.
- `await amadeus.dialogs.send(chat.key, 'подведи итог')` показывает текст для подтверждения и отправляет его от пользователя. Возвращает `runId`, `queued` и `entryId`. Черновик сохраняется. Для чтения ответа используй `history` после завершения хода.

### Лимиты

`await amadeus.limits.get()` запрашивает сводку Amadeus. Для одного источника передай `personal`, `codex`, `agy`, `groq` или `whisper`. Учитывай `restricted`, `enabled` и `ok`. Если доступ ограничен, ответ может содержать только `personal`. Для движков используй исключительно интерфейсы Amadeus.

```js
const { personal } = await amadeus.limits.get('personal')
const free = personal.storageQuotaBytes - personal.storageUsedBytes
amadeus.showNotice('свободно ' + Math.floor(free / 1048576) + ' миб')
```

### LLM (Groq)

Для вызовов языковых моделей используй `amadeus.llm` (требует разрешение `llm` в манифесте `// @amadeus permissions llm`, работает и в обычных, и в `// @amadeus isolated` плагинах). Ключ Groq хранится строго на сервере — плагинам он недоступен.

- `await amadeus.llm.models({ refresh?, signal? })` — возвращает `{ provider: 'groq', defaultModel, rotationModels, models: [{ id, ownedBy, contextWindow, maxCompletionTokens }], cachedAt }` (только текстовые LLM без Whisper/TTS/Guard; в `rotationModels` входят общие чат-модели, участвующие в авторотации).
- `await amadeus.llm.chat(options)` — обычный запрос к Groq Chat Completions. Принимает `{ model?, models?, fallback?, rotation?, messages?, prompt?, system?, temperature?, topP?, maxTokens?, stop?, seed?, presencePenalty?, frequencyPenalty?, responseFormat?, tools?, toolChoice?, parallelToolCalls?, reasoningEffort?, reasoningFormat?, signal? }`. Если `model` не указана (или указано `'auto'`), сервер автоматически чередует свободные модели из `rotationModels` (round-robin) и при `429`/`503` прозрачно повторяет запрос на следующей доступной модели; если указана конкретная `model`, используется строго она (добавь `fallback: true`, чтобы разрешить переключение при исчерпании её лимита). Возвращает `{ id, provider, model, text, reasoning?, message, toolCalls, finishReason, usage, rateLimit }`.
  - Для JSON-режима передай `responseFormat: { type: 'json_object' }` или `{ type: 'json_schema', jsonSchema: { name, schema, strict: true } }`.
  - Для function calling передай `tools: [{ type: 'function', function: { name, description, parameters } }]` (и при необходимости `toolChoice`). Разобранные вызовы доступны в `res.toolCalls` (`{ id, name, arguments, args }`), а сырой объект ответа ассистента — в `res.message` (его можно сразу добавлять обратно в `messages` перед сообщением с `role: 'tool'`, `tool_call_id`).
- `await amadeus.llm.stream(options, onDelta?)` — потоковая генерация через SSE (поддерживает коллбэки `onDelta(chunk)` и `onEvent(ev)`, а также `AbortSignal`). На каждый токен вызывает `onDelta({ type: 'delta', text, reasoning?, toolCallDeltas? })` и в конце возвращает тот же итоговый объект, что и `chat()` (включая `text`, `toolCalls`, `usage` и `rateLimit`).

```js
// @amadeus isolated
// @amadeus permissions llm
export default async function (amadeus) {
  let out = ''
  const res = await amadeus.llm.stream(
    {
      system: 'отвечай кратко',
      prompt: 'назови 3 цвета в JSON',
      responseFormat: { type: 'json_object' },
      maxTokens: 256,
    },
    (chunk) => { out += chunk.text }
  )
  console.log(res.text, res.usage, res.rateLimit)
}
```

---

## 3. MCP самого плагина

Чтобы при установке в общем списке мсп появился сервер, зарегистрируй инструменты в точке входа JS-модуля. Поддерживаются оба режима, включая изолированный. Не нужны отдельный процесс, доступ к движкам и изменение `mcp.json`.

```js
// @amadeus isolated
export default async function (amadeus) {
  await amadeus.mcp.register({
    name: 'bookmarks',
    description: 'поиск закладок', // описание мсп для агента, до 30 слов и 240 символов
    tools: [{
      name: 'find_bookmarks',
      description: 'поиск закладок по части адреса',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      },
      readOnly: true,
      async handler({ query }) {
        if (typeof query !== 'string') throw new Error('укажи строку поиска')
        return amadeus.db.local.query(
          'select url from bookmarks where instr(url, ?) > 0 limit 50', [query]
        )
      }
    }]
  })
}
```

Пример предполагает, что плагин уже создал таблицу `bookmarks` с колонкой `url`. Имена серверов содержат до 32 символов из `a–z`, `0–9`, дефиса и подчёркивания, первый символ — буква или цифра. Зарезервированы `pc`, `amadeus` и `plugins`. В одном плагине можно зарегистрировать несколько серверов с разными именами, от 1 до 64 инструментов в каждом. Проверяй аргументы в обработчике. Для действительно неизменяющих инструментов указывай `readOnly`, иначе в диалогах только для чтения инструмент недоступен.

Обработчик возвращает строку, JSON или ответ MCP с массивом `content`. На ответ отводится 60 секунд, размер результата до 1,9 МБ. Исключение передаётся как ошибка инструмента. Не передавай секреты. Вызовы с последствиями требуют явного согласия пользователя.

Сервер появляется в выборе мсп диалога и проекта под именем «плагин · id». Пользователь подключает его сам. Приоритет у активной копии на устройстве, с которого отправлено сообщение, иначе выбирается одна из других активных копий этого аккаунта. Учитывай это при работе с локальными данными. Для работы инструмента клиент с плагином должен оставаться открытым.

Регистрация возвращает функцию снятия с публикации. При обновлении, отключении и удалении плагина очистка автоматическая. После потери связи регистрация истекает через минуту. Уже сохранённый выбор остаётся в диалоге с пометкой о недоступности и снова работает после включения. Сохраняй `id` плагина и имя сервера при обновлении.

---

## 4. Дополнительные WebView

В Amadeus для Windows и macOS с 2.5.0 и в мобильных клиентах с 2.2.0 обычному JS-плагину доступен `amadeus.webview`. В режиме `// @amadeus isolated` он доступен через сообщения. Отдельная программа не требуется. Всегда проверяй `available`. В обычном браузере и на Android без поддержки отдельных профилей API недоступен.

```js
// Вызывай из обработчика кнопки, передав координаты панели в CSS-пикселях.
async function openBrowser(amadeus, rect) {
  if (!amadeus.webview.available) {
    amadeus.showNotice('нужен клиент Amadeus с поддержкой WebView')
    return
  }
  const view = await amadeus.webview.create({
    url: 'https://example.org/',
    mode: 'embedded'
  })
  await view.setBounds(rect.x, rect.y, rect.width, rect.height)
  return view
}
```

- `embedded` по умолчанию. До первого `setBounds(x, y, width, height)` область скрыта. Можно передать `bounds: { x, y, width, height }` при создании. Начало координат в левом верхнем углу клиентской области. Для FrameMono переводи ячейки в CSS-пиксели через `cellWidth` и `cellHeight`, учитывай смещение панели. При смене размеров обновляй границы существующего вида. Не создавай WebView при каждой отрисовке.
- `window` открывает самостоятельное окно на компьютере, на телефоне — полноэкранную панель с кнопкой закрытия. Пример вызова — `const view = await amadeus.webview.create({ mode: 'window', url: 'https://example.org/' })`.
- Методы возвращают Promise. Используй `navigate(url)`, `back()`, `forward()`, `reload()`, `show()`, `hide()`, `destroy()`. Завершение команды навигации не означает завершение загрузки страницы. Обрабатывай ошибки, в том числе ручное закрытие окна.
- Нативная область лежит поверх интерфейса. Оставляй снаружи строку управления и кнопку закрытия. Перед скрытием панели вызывай `hide()`, при возврате — `show()`. Amadeus скрывает встроенные области на время модальных окон. При закрытии вкладки вызывай `destroy()`. Отключение плагина закрывает все его виды. Одновременно доступно до 12 видов на клиент.
- Допустимы только абсолютные адреса HTTP и HTTPS без логина и пароля. У каждого вида отдельное хранилище без сессии Amadeus. Не рассчитывай на сохранение cookies после закрытия. У плагина нет API для чтения страницы или выполнения скриптов в ней. Некоторые сайты ограничивают использование встроенных браузеров.

---

## 5. SQLite, изолированный режим и JS + Native

Для фоновых плагинов ставь первой строкой `// @amadeus isolated`. Модуль работает в Worker с непрозрачным origin. Доступны `id`, `name`, `ui` (`textWidth`, `fitText`, `wrapWords`), `showNotice`, `sidebar`, `settings` (с полной безопасной разметкой FrameMono во вкладке настроек), `db`, `mcp`, `files`, `dialogs`, `limits`, `llm`, `webview` и `native` через канал сообщений. Нет прямого доступа к DOM, состоянию приложения, IndexedDB страницы и мосту Wails. При отключении Worker завершается. Если изоляция недоступна, модуль не запускается.

Режим без заголовка нужен для FrameMono и DOM. Доверенный JS выполняется с правами страницы. Раздельные имена баз не защищают от вредоносного кода в этом режиме. Устанавливай только проверенные модули.

```js
// @amadeus isolated
export default async function (amadeus) {
  const db = amadeus.db.cloud
  await db.query('create table if not exists bookmarks(url text primary key)')
  await db.query('insert or ignore into bookmarks values (?)', ['https://example.org'])
  const refresh = async () => console.log(await db.query('select url from bookmarks limit 50'))
  await refresh()
  db.onChange(refresh)
}
```

- `amadeus.db.local` хранит SQLite на устройстве для текущего аккаунта и `id` плагина.
- `amadeus.db.cloud` открывает личную базу этого плагина на всех устройствах одного аккаунта.
- `amadeus.db.shared` открывает одну серверную базу на `id` плагина для всех аккаунтов Amadeus. Работает также в изолированном режиме. Публикация не требуется. Одноимённые локальные версии и повторные публикации с тем же `id` используют те же данные.
- Базы независимы, автоматической репликации нет. Сохраняй `id` при обновлении. Отключение не удаляет данные.
- `query(sql, params = [])` принимает один запрос с параметрами `?`, возвращает массив объектов. Используй текст, числа и `null`. В облаке запрос до 2 МиБ, ответ до 10 000 строк и 4 МиБ, время процесса до 6 секунд. Делай выборку страницами. Недоступны `ATTACH`, `PRAGMA`, расширения и управление транзакциями.
- `await db.usage()` возвращает `bytes`, `limit` и `revision`. В облаке также `totalBytes` и `totalLimit`. Локально до 128 МиБ с учётом ограничений браузера, в облаке до 512 МиБ на базу и 2 ГиБ на пользователя, до 512 баз. Предупреждения при 80% и 95%. Обрабатывай ошибки записи, предлагай экспорт или очистку. Не стирай данные без запроса пользователя.
- `const off = db.onChange(refresh)` проверяет версию примерно раз в три секунды. Возможен начальный вызов и объединение нескольких изменений. Вызывай `off()` при закрытии панели. Не делай безусловные записи в `refresh`.

### Общая база плагина

Любой вошедший в Amadeus пользователь, знающий `id`, может читать, изменять и удалять данные и таблицы в `db.shared`. Используй её для общедоступных данных, например общей доски. Не сохраняй секреты, личную переписку и другие приватные данные. Проверяй данные при чтении.

Чтобы надёжно фиксировать автора записи на стороне сервера (без возможности подмены с клиента), в SQL-запросах `db.cloud` и `db.shared` доступны проверенные сервером read-only функции:
- `amadeus_owner()` (и алиас `amadeus_user_id()`) — строковый ID текущего аккаунта;
- `amadeus_username()` — ник/имя текущего пользователя;
- `amadeus_is_admin()` — `1` для админа, `0` для обычного пользователя.

Кроме того, все мутирующие запросы к `db.shared` и `media.shared` автоматически пишутся в серверный аудит-лог (`_audit/<id>.jsonl`, доступен админам через `GET /app/api/plugins/db/shared/audit?id=...` и `/app/api/plugins/media/shared/audit?id=...`), а файлы `media.shared` дополнительно хранят поля `updatedBy` и `updatedByName`.

Пример с серверным автором:
```sql
insert into posts(author_id, author_name, body) values (amadeus_owner(), amadeus_username(), ?)
delete from posts where id = ? and (author_id = amadeus_owner() or amadeus_is_admin() = 1)
```

Для всех общих баз выделена отдельная квота 2 ГиБ, до 512 баз и до 512 МиБ на одну базу. В `shared.usage()` поля `totalBytes` и `totalLimit` относятся к этому общему объёму. На личный лимит `cloud` записи не влияют. Для одновременной работы пользователей делай изменения одним SQL-запросом.

```js
const board = amadeus.db.shared
await board.query('create table if not exists posts(id integer primary key, body text not null)')
const add = text => board.query('insert into posts(body) values (?)', [text])
const refresh = async () => console.log(await board.query('select id, body from posts order by id desc limit 50'))
const off = board.onChange(refresh)
await refresh()
// вызывай add по действию пользователя и off при закрытии панели
```

### Статические ассеты плагина (`amadeus.assets`)

Для медиа и бинарных ресурсов самого плагина (картинки, спрайты, звуки, видео, шрифты, WASM, JSON) используй **`amadeus.assets`**, а не base64 внутри JS:
- **Загрузка через MCP (без SSH)**: `upload_plugin_asset({ id, path: 'sprites/hero.png', filePath: '/repo/hero.png' })`. По умолчанию попадает в локальный черновик автора (`scope: 'local'`) и **автоматически переносится в общий каталог при `publish_plugin`**. Для просмотра и удаления есть `list_plugin_assets` и `delete_plugin_asset`.
- **Лимиты**: до **32 МиБ** на файл, до **128 МиБ** и **256 файлов** суммарно на плагин.
- **Разрешения**: не требуются — плагин всегда имеет доступ только к собственным ассетам (включая `// @amadeus isolated`).
- **HTTP-раздача**: `GET /app/api/plugins/assets/<id>/<path>` с `Content-Type`, `ETag` / `304`, `Range` (`206 Partial Content` для перемотки аудио/видео) и `CSP: sandbox`.
- **API в плагине**:
  - `amadeus.assets.url('sfx/click.mp3', { version? })` — готовый URL для `<img>`, `<audio>`, `<video>`, CSS `url(...)`, WebView (при передаче `version: sha256` включается immutable-кеш);
  - `await amadeus.assets.list()` — `{ assets: [{ path, size, sha256, mime, updatedAt, source }], totalBytes, maxTotalBytes, maxCount }`;
  - `await amadeus.assets.read('core.wasm')` — `ArrayBuffer`;
  - `await amadeus.assets.readText('data/strings.txt')` — строка UTF-8;
  - `await amadeus.assets.readJson('data/config.json')` — объект JSON.

### Рантайм-медиа плагина (`amadeus.media`)

Если сам плагин в процессе работы сохраняет пользовательские медиа (обложки, аудиозаписи, скриншоты, кеш), используй **`amadeus.media`** по аналогии с `amadeus.db` (вместо SQLite и общей папки `amadeus.files`):
- **`amadeus.media.local`** (разрешение `media.local`): IndexedDB на устройстве для текущего аккаунта и `id`. До **32 МиБ** на файл, до **256 МиБ** и **1024 файлов** на плагин (с учётом квоты браузера).
  - `await put(key, data, { mime? })` — `data` это `Blob`, `ArrayBuffer`, `TypedArray` или строка; возвращает `{ item, usage }`.
  - `await get(key)` → `ArrayBuffer | null`, `await getBlob(key)` → `Blob | null`, `await createObjectUrl(key)` → `{ url, revoke } | null` (в основном потоке, с авто-`revoke` при отключении плагина).
  - `await delete(key)`, `await list(prefix?)`, `await usage()`.
- **`amadeus.media.cloud`** (разрешение `media.cloud`): личное серверное хранилище плагина на всех устройствах аккаунта. До **32 МиБ** на файл, до **512 МиБ** и **1024 файлов** на плагин, до **2 ГиБ** суммарно на пользователя.
  - `url(key, { version? })` — синхронный HTTP URL с поддержкой `Range` (`206`) и `ETag` (удобно прямо в `<img>`/`<audio>`/`<video>`).
  - `await put(key, data, { mime? })`, `await get(key)` (`ArrayBuffer | null`), `await delete(key)`, `await list(prefix?)`, `await usage()`.
- **`amadeus.media.shared`** (разрешение `media.shared`): общий пул медиа для всех пользователей плагина (отдельная квота **512 МиБ** на плагин и **2 ГиБ** суммарно). Тот же API, что у `cloud`. Как и в `db.shared`, любой авторизованный пользователь может читать, менять и удалять файлы этого `id` — не храни там приватные данные.

### JS + Native

Нативные программы в Amadeus работают **только в управляемом режиме** — пользователю больше не нужно вручную искать и выбирать `.exe` при запуске. Amadeus сам скачивает проверенный по SHA-256 бинарник, кэширует его и запускает автоматически после однократного подтверждения в модалке установки.

Порядок создания нативного плагина (SSH не нужен):
1. Укажи в шапке JS:
   ```js
   // @amadeus isolated
   // @amadeus permissions native mcp
   // @amadeus platforms windows
   ```
   (или `// @amadeus native` — оно эквивалентно праву `native`).
2. Собери бинарник размером до 32 МиБ и загрузи его через `upload_plugin_native({ id, target, filePath })` для нужных целей (`windows-amd64`, `darwin-amd64`, `darwin-arm64`).
3. Установи JS локально через `install_local_plugin` — пользователь один раз подтвердит права и SHA-256 в модалке установки, после чего программа будет запускаться автоматически.
4. При публикации (`publish_plugin`) ранее загруженные локальные бинарники этого `id` автоматически переносятся в общий каталог. Из JS по-прежнему нельзя задать URL загрузки, путь или аргументы запуска.
5. Вызов `await amadeus.native.connect()` возвращает уже готовое соединение. Проверь протокол перед регистрацией MCP. Нативный MCP привязан к окну, в котором запущен плагин.

`await peer.call('ping', { text: 'hello' })` отправляет строку JSON в stdin. Ответ в stdout должен содержать те же `v` и `id`. Завершай строки LF, сбрасывай буфер после ответа и не пиши логи в stdout.

```json
{"v":1,"id":1,"method":"ping","params":{"text":"hello"}}
{"v":1,"id":1,"result":{"text":"hello"}}
```

Вместо `result` допустимо непустое поле `error` со строкой. До 1 МиБ на строку, до 30 секунд на ответ. Вызовы последовательны. Закрывай соединение через `await peer.close()`. При отключении плагина приложение закрывает его само.

---

## 6. Контракт UI-плагина, объект `amadeus` и примитивы FrameMono

Экспортируй `export default function (amadeus)` и регистрируй все хуки через методы `amadeus` — при выключении `(выкл)`, удалении или горячем переприменении через `apply_plugin` всё снимется автоматически без дублей и утечек:

```js
import { fitText, textWidth, wrapWords } from '/app/framemono/grid.js';
import { actionButton } from '/app/modules/ui-actions.js';

export default function (amadeus) {
  amadeus.onDraw((items, info) => {
    // info: { screen: 'main' | 'splash', cols, rows }
    // items — живой массив элементов FrameMono текущего кадра (можно читать и менять на месте)
  });

  // Авто-очищаемые хелперы:
  // amadeus.setInterval(fn, ms) / amadeus.setTimeout(fn, ms)
  // amadeus.addEventListener(window, 'keydown', handler)
  // amadeus.addStyle(cssText)
  // amadeus.mountDom(el, amadeus.frame.layer) // только для кастомного canvas/audio внутри слоя сетки
  // amadeus.onCleanup(() => { ... })
}
```

**Важное техническое ограничение DOM:** весь UI Amadeus рендерится движком `FrameMono` в `#surface`. На `html, body` намеренно не задан `font-family` — любые HTML-кнопки `<button>`, `<dialog>`, `<input>` или плавающие `<div>` поверх `document.body` ломают шрифт (падают в Times New Roman) и перекрывают сетку. Строй весь интерфейс только примитивами `FrameMono` внутри `onDraw`, а `iframe`/`canvas`/`video`/`audio` используй строго для медиа-контента, вписанного во внутренние ячейки тела окна.

### Свойства и методы `amadeus` (все поля живые через Proxy; в обычном не-isolated режиме тот же объект доступен глобально как `window.Amadeus`)

- `amadeus.id`, `amadeus.name` — slug и название плагина.
- `amadeus.storage` — локальное KV-хранилище плагина на устройстве: `get(key, fallback)`, `set(key, val)`, `remove(key)`, `clear()`.
- `amadeus.state` — **текущая активная панель** (`Proxy` на активный `pane` + `sharedState`: `paneId`, `rightView`, `navigation`, `activeKey`, `cols`, `rows`, `screen`, `themeId`, `modal`, `sidebarCollapsed`, `narrowSidebarOpen` и т.д.).
- `amadeus.sharedState` — общее состояние клиента.
- `amadeus.panes` — `Map<number, pane>` всех открытых тайловых окон (`1..4`).
- `amadeus.layout` — текущий экземпляр `PaneLayout` (`ids`, `active`, `cells`, `choices()`, `nextChoice()`).
- `amadeus.editingLayout` — `true`, когда пользователь включил режим раскладки окон.
- `amadeus.openInNewPane(openFn)` — создать соседнее сплит-окно, сделать его активным и выполнить `openFn()` (используй в `onSecondaryActivate`).
- `amadeus.activatePane(paneId)`, `amadeus.closePane(paneId)`, `amadeus.savePaneLayout()` — управление тайловыми окнами.
- `amadeus.frame`, `amadeus.paneView(pane)` — корневой `FrameMono` и дочерний `FrameMono` конкретного тайлового окна `pane-<paneId>` (для фокусировки поля внутри окна вызывай `amadeus.paneView(pane)?.focus(inputId)`).
- `amadeus.PALETTE`, `amadeus.THEMES` — живая палитра текущей темы (`background`, `foreground`, `line`, `light`, `negative`, `muted`, `dim`, `green`, `amber`) и массив всех 14 тем (8 тёмных и 6 светлых). **Всегда читай цвета из `amadeus.PALETTE` прямо внутри `onDraw`**, не кэшируй цвета один раз при загрузке модуля. Роли цветов и единый фон `background` см. в разделе `08 · палитра` веб-справки выше.
- `amadeus.ui` — `{ FrameMono, textWidth, fitText, wrapWords, withButtonSurface }`.
- `amadeus.draw()` — запросить перерисовку кадра.
- `amadeus.sidebar` — стандартный API собственной строки плагина в нижнем блоке панели списка диалогов (`setRow`, `setNotifications`, `clearRow`; работает и в обычных, и в `isolated`-плагинах — см. раздел `7.1`).
- `amadeus.settings` — стандартный API собственной вкладки настроек плагина в общем окне `(настройки)` в футере (`setTab`, `clearTab`, `open`; работает и в обычных, и в `isolated`-плагинах — см. раздел `7.4`).
- `amadeus.markdown.registerBlock({ id?, langs, dynamic?, render })` — зарегистрировать кастомный рендерер fenced-блоков Markdown в ленте сообщений (требует `ui`, автоматически снимается при отключении плагина и инвалидирует кэш сообщений). `render(ctx)` получает `{ block, blockIndex, lang, info, content, unclosed, idPrefix, y, bodyX, bodyW, railColor, baseTextColor, isStreaming, copiedCodeKey, onCopyCode, searchHighlight, messageFiles, onRedraw, onPreviewImage, pushRail, renderCodeBlock }` и возвращает `{ items, endY }` (либо `null` для отката к обычному блоку кода). Для элементов рамки и внутренних рельсов ставь `frameChrome: true` / `innerRail: true`, чтобы они исключались из текстового выделения.
- `amadeus.showNotice(text, msOrOptions, options)` — показать уведомление с `✦` в левой части футера и сохранить его в модалке уведомлений. Поддерживает необязательную ссылку для кнопки `(↗)` в карточке уведомления: `amadeus.showNotice('готово', { url: 'https://example.com', label: 'открыть' })` или внутреннюю ссылку Amadeus `amadeus.showNotice('проверь настройки', 6000, { url: 'amadeus://settings/plugin:my-plugin' })` (разрешены схемы `https://`, `http://` и `amadeus://`: `chat/<id>[/<msg>]`, `self/notes`, `plugins[/<id>]`, `plugin/<id>[/settings]`, `settings[/<tab>]`, `clients`, `mcp`, `limits`, `help`, `prompts`, `storage[/<path>]`, `artifacts[/files|media]`, `console`, `snapshots`, `pages`, `viewer`, `audio`, `radio`). Работает и в обычных, и в `isolated`-плагинах.
- `amadeus.api(path, options)` — авторизованный запрос к `/app/api/*`.

### Примитивы `FrameMono`

Каждый элемент обязан иметь уникальный стабильный строковый `id` (с префиксом плагина, например `` `brw-url-${paneId}` ``) и целочисленные координаты ячеек `x`, `y` (правила их оформления и поведения — в веб-справке выше):

- **Рамка**: `{ id, type: 'box', x, y, width, height, color: PALETTE.line, dividers?: [2], sharp?: false, title?: '...' }`
- **Текст**: `{ id, type: 'text', x, y, width, text, color: PALETTE.foreground, marquee?: false, wrap?: false, bold?: false, alpha? }`
- **Многоцветная строка**: `{ id, type: 'rich', x, y, width, runs: [{ text, color, bold? }] }`
- **Линии**: `{ id, type: 'line', x, y, width, char?: '─', color: PALETTE.line }` и `{ id, type: 'vline', x, y, height, char?: '│', color: PALETTE.line }`
- **Кнопка** (правила цвета и ховера — см. разделы `08 · палитра`, `09 · кнопки` и `10 · текст` веб-справки):
  ```js
  {
    id: 'myplg-act',
    type: 'button',
    x, y,
    text: '[действие]', // в коде [квадратные], на экране FrameMono рисует (круглые)
    width?,
    fullHitWidth?: true,
    buttonSurface?: 'header' | 'sidebar' | 'composer' | 'footer',
    color?,                        // по умолчанию наследует контекст; для disabled используй PALETTE.dim
    intent?: 'success' | 'danger', // 'success' для подтверждения, 'danger' для удаления/риска (не для обычного закрытия ×)
    disabled?: false,
    label?: 'доступное описание',
    onActivate: () => {},
    onSecondaryActivate?: () => {}, // правый/средний клик (например открытие в новом сплит-окне)
  }
  ```
- **Выпадающее меню**: `{ id, type: 'menu', x, y, text: '[меню ▾]', compact?: true, openUp?: true, buttonSurface?, options: [{ text: 'пункт', intent?, disabled?, onActivate: () => {} }] }`
- **Однострочное поле ввода**:
  ```js
  {
    id: `myplg-in-${paneId}`, // стабильный id сохраняет фокус при draw()
    type: 'input',
    x, y, width,
    value: currentText,
    placeholder: 'адрес',
    label: 'адрес страницы',
    nativeText: true,
    inputMode?: 'url',
    maxLength?: 1024,
    onInput: (val) => { /* обнови state; draw() только если меняется раскладка */ },
    onSubmit: (val) => { /* Enter */ },
  }
  ```
- **Многострочное поле**: `{ id, type: 'textarea', nativeText: true, noUnderline: true, x, y, width, height, value, placeholder, label, onInput, onSubmit }`
- **Прокручиваемая область** (см. `14 · прокрутка` веб-справки — при `x: 1, width: boxWidth - 1` ползунок ложится ровно на правую грань рамки):
  `{ id, type: 'scroll', x: 1, y: 3, width: boxWidth - 1, height: bodyH, label: '...', contentRows, items: [...] }`
- **Встроенный `iframe`-вьюпорт по ячейкам сетки** (в корневом массиве `items` в глобальных координатах экрана):
  ```js
  {
    id: `myplg-frame-${paneId}`,
    type: 'iframe',
    x, y, width, height,
    src: 'https://example.com', // или srcdoc: '<!doctype html>...' для песочницы без сети
    label: 'веб-страница',
    sandbox?: 'allow-scripts allow-forms allow-same-origin allow-popups',
    referrerPolicy?: 'no-referrer',
    reloadKey?: number,
    bg?: PALETTE.background,
    hidden?: false,
    inactive?: false,
  }
  ```
- **Модальный оверлей** (см. `07 · модалки` веб-справки — `(×)` сверху, `(отмена) · (действие)` снизу, внутренний отступ `x = 3`, FrameMono сам вешает `inert` и переводит фокус):
  `{ id, type: 'overlay', x, y, width, height, scrimTopRows: 1, background: PALETTE.background, onDismiss: () => {}, items: [...] }`

---

## 7. Анатомия экрана Amadeus, карта исходников и рецепты интеграции

### Карта исходников клиента (`public/`)

- `framemono-guide.html` — живая веб-справка FrameMono и Amadeus (все 16 разделов и интерактивные примеры).
- `app.js` — состояние панелей (`createPane`, `panes`, `layout`, `state`), верхняя строка `y = 0`, сайдбар, мультиоконный воркспейс (`buildPaneWorkspace`, `openInNewPane`, `activatePane`, `navigatePane`), поле ввода, футер и цикл `draw()`.
- `modules/ui-actions.js` — общий словарь действий (`ACTIONS`, `actionButton` для `close`, `refresh`, `search` и др.).
- `modules/sidebar-navigation.js` — сборка и нормализация нижней навигации сайдбара.
- `modules/console-pane.js` — эталон системного окна + встраивания `iframe`-вьюпорта по ячейкам панели.
- `modules/plugins-pane.js`, `modules/artifacts-pane.js` — эталоны окон со скролл-списками, деревом и адаптивными кнопками шапки.
- `modules/modals.js` — эталон модальных окон на `type: 'overlay'`.
- `modules/pane-layout.js`, `modules/pane-drag.js`, `modules/pane-history.js`, `modules/pane-sheet.js` — сплиты до 4 окон, перетаскивание за шапку (`y < 3`), история `[←]`/`[→]`, шторки.
- `modules/constants.js` — `PALETTE`, 14 тем `THEMES`, шрифты `MONO_FONTS`, `BRAILLE_SPINNER`.
- `modules/plugin-runtime.js` — загрузчик плагинов и устройство объекта `amadeus`.
- `framemono/index.js`, `framemono/grid.js`, `framemono/style.css` — примитивы `FrameMono`, `textWidth`, `fitText`, `wrapWords`, векторная отрисовка рамок и значков.

### Что в Amadeus называется «окном»

Когда пользователь просит **«окно»** или **«новый вид окна»**, в Amadeus это тайловая панель мультиоконности (`type: 'pane'`, `id: 'pane-' + paneId`, `pane.rightView = 'plugin:<id>'`), а **не** модалка (`type: 'overlay'`):

- В правой области могут одновременно работать от 1 до 4 сплит-окон (`amadeus.panes`, `amadeus.layout`).
- Штатные виды окон: `'chat'`, `'console'`, `'artifacts'`, `'storage'`, `'web-artifacts'`, `'plugins'`, а для плагинов — `'plugin:<id>'` (автоматически поддерживаются историей `[←]`/`[→]`, сохранением раскладки и возвратом в `'chat'` при отключении плагина).
- Внутри `paneItem.items` координаты локальные (`0 .. paneItem.width - 1`, `0 .. paneItem.height - 1`); в корневом `items` — глобальные по экрану.
- В шапке `y = 1` уже лежат штатные `pane-back`, `pane-forward`, `pane-nav-divider` (слева) и `pane-close` (справа при нескольких окнах).

### 7.1. Строка плагина в панели списка диалогов (`amadeus.sidebar`)

Используй стандартный API `amadeus.sidebar` вместо ручного вмешательства в `box-sidebar` / `scroll-sessions` — он выделяет плагину собственную строку в нижнем блоке навигации, автоматически адаптирует ширину кнопок по правилам FrameMono, рисует точки уведомлений и снимает строку при отключении плагина. Работает и в обычных UI-плагинах, и в `// @amadeus isolated`.

- `amadeus.sidebar.setRow(specOrFn)` — задать или обновить строку плагина (возвращает функцию снятия):
  - Принимает `{ buttons, notifications? }`, массив кнопок `[...]`, одиночную кнопку `{ text, onActivate, ... }` или `null`/`false` для скрытия строки.
  - В обычном UI-плагине можно передать функцию `({ width, cols, rows, palette, activePane }) => ({ buttons, notifications })`, которая вычисляется на каждом кадре (удобно для динамического `active: amadeus.state.rightView === VIEW_ID`).
  - В `// @amadeus isolated` передавай объект или массив кнопок (`await amadeus.sidebar.setRow(...)`); клики `onActivate` / `onSecondaryActivate` доставляются обратно в Worker.
- `amadeus.sidebar.setNotifications(spec)` — отдельно обновить точки уведомлений в строке плагина без повторной передачи кнопок.
- `amadeus.sidebar.clearRow()` — убрать строку плагина.

**Параметры каждой кнопки в `buttons`** (до 8 кнопок в строке; одиночная кнопка без точек автоматически получает `fullHitWidth` на всю ширину):
- `id?` — стабильный локальный ключ кнопки;
- `text` — основная подпись (скобки можно не писать — `'браузер'` и `'[браузер]'` эквивалентны);
- `variants?` / `shortText?` / `icon?` / `action?` (`'close' | 'refresh' | 'search'` из `ui-actions.js`) — варианты сокращения от длинного к короткому. При сужении сайдбара Amadeus сначала переключает кнопки на более короткие варианты, затем сокращает подпись с `…` внутри скобок `(…)`, сохраняя полное имя `label`, а при экстремальной узости убирает невлезшие кнопки в компактное меню `[…]`;
- `active?` — `true` включает штатный стиль активного пункта (`PALETTE.foreground`, жирный без скобок) и снимает выделение с активного диалога;
- `intent?` (`'success' | 'danger'`), `disabled?`, `label?`, `onActivate`, `onSecondaryActivate`.

**Точки уведомлений (`notifications`)** рисуются в конце той же строки в том же стиле, что у свёрнутых диалогов (` · ● 3`):
- `null | false | 0 | []` — скрыть;
- `true` — зелёная точка без числа (` · ●`);
- положительное число `n` — зелёная точка с числом (` · ● n`);
- объект `{ count?, tone?, visible? }` или массив до 4 таких объектов (например `[{ count: 2, tone: 'green' }, { count: 1, tone: 'amber' }]` → ` · ● 2 ● 1`). Допустимые `tone` из палитры темы: `'green'` (по умолчанию), `'amber'`, `'negative'`, `'dim'`, `'light'`, `'foreground'`.

```js
const VIEW_ID = `plugin:${amadeus.id}`;

// Одна кнопка (например, окно браузера или маскота):
amadeus.sidebar.setRow(() => ({
  buttons: [{
    id: 'open',
    text: 'браузер',
    shortText: 'брауз.',
    icon: '◈',
    active: amadeus.state.rightView === VIEW_ID,
    onActivate: () => openWindowInPane(amadeus.state),
    onSecondaryActivate: () => amadeus.openInNewPane?.(() => openWindowInPane(amadeus.state)),
  }],
}));

// Несколько кнопок + точки уведомлений в одной строке:
amadeus.sidebar.setRow(() => ({
  buttons: [
    {
      id: 'main',
      text: 'обамофикация',
      variants: ['обамофикация', 'обама', 'об'],
      active: amadeus.state.rightView === VIEW_ID,
      onActivate: () => openWindowInPane(amadeus.state),
      onSecondaryActivate: () => amadeus.openInNewPane?.(() => openWindowInPane(amadeus.state)),
    },
    {
      id: 'toggle',
      text: enabled ? 'выкл' : 'вкл',
      icon: enabled ? '■' : '▸',
      intent: enabled ? 'danger' : 'success',
      onActivate: () => toggleEffect(),
    },
  ],
  notifications: unreadCount, // либо [{ count: unreadCount, tone: 'green' }, { count: errors, tone: 'negative' }]
}));
```

### 7.2. Поле ввода активного окна (`paneItem.composer`) и свой вид окна `'plugin:<id>'`

У каждого видимого окна есть `paneItem.composer` (`title`, `placeholder`, `kind`: `'llm' | 'static' | 'plugin'`). Для своего вида окна (`kind === 'plugin'`) можно задавать `title` и `placeholder` прямо внутри `onDraw` (без вызова `draw()` внутри).

Храни состояние каждого тайлового окна отдельно по `pane.paneId`:

```js
const VIEW_ID = `plugin:${amadeus.id}`;
const perPane = new Map();

function openWindowInPane(pane = amadeus.state) {
  if (!pane) return;
  pane.narrowSidebarOpen = false;
  pane.pluginTitle = 'браузер';
  pane.navigation?.visit(VIEW_ID);
  pane.rightView = VIEW_ID;
  amadeus.savePaneLayout?.();
  amadeus.draw();
  setTimeout(() => amadeus.paneView?.(pane)?.focus(`brw-addr-${pane.paneId}`), 0);
}
```

При рендере `paneItem` с `pane.rightView === VIEW_ID` в `amadeus.onDraw`:
1. Сохрани штатные элементы шапки (`pane-back`, `pane-forward`, `pane-nav-divider`, `pane-close`), вычисляй `headerInset` слева и `headerReserve = closeItem ? 4 : 0` справа.
2. Уважай режим раскладки `paneItem.locked === true`: в `y = 1` оставляй только `pane-title` и `closeItem`.
3. Для шапки окна используй `dividers: [2]` и стыки `┬` (`y = 0`), `│` (`y = 1`), `┴` (`y = 2`) цветом рамки; для стандартных действий (`обновить`, `поиск`, `закрыть`) бери `actionButton` из `/app/modules/ui-actions.js`.

### 7.3. Встраивание `<iframe>` или `<canvas>` в тело тайлового окна

Внутренняя область тела окна под шапкой `dividers: [2]` занимает:
- локально: `x = 1, y = 3, width = Math.max(1, paneItem.width - 2), height = Math.max(1, paneItem.height - 4)`;
- глобально (для корневого `items`): `gx = paneItem.x + 1, gy = paneItem.y + 3, gw = Math.max(1, paneItem.width - 2), gh = Math.max(1, paneItem.height - 4)`.

Повторяй архитектуру `console-screen-<paneId>` в `app.js`: для панелей с открытым `url` пушь в корневой `items` элемент `type: 'iframe'` с `hidden: !visibleRect` и `inactive: Boolean(visibleRect?.inactive)`, чтобы при переключении вкладки или сворачивании сайдбара страница не перезагружалась, а клик по неактивному сплит-окну пробуждал его. Блокируй опасные схемы (`javascript:`, `data:`, `file:`), разрешая только `http://` и `https://`.

### 7.4. Вкладка настроек плагина и полная разметка `FrameMono` (`amadeus.settings`)

**Обязательное правило:** если плагину нужны настройки, они **должны** жить во вкладке общего окна `(настройки)` через `amadeus.settings.setTab(...)`. Если настройки плагину не нужны — не регистрируй пустую вкладку.

- **Запрещено** для новых и обновляемых плагинов:
  - подписываться на устаревшее событие `amadeus:open-plugin-settings` (сервер автоматически отклонит сохранение черновика и публикацию);
  - городить собственную отдельную модалку настроек (`type: 'overlay'`) или вешать отдельную кнопку в сайдбаре исключительно для открытия настроек.

#### Габариты рабочей области вкладки (`amadeus.settings.bounds` и аргумент `render`)

Окно настроек адаптивное: на узких/средних экранах (`cols < 84`) вкладки возвышаются сверху (`layout: 'tabs'`), на широких (`cols >= 84`) слева стоит панель разделов как в вики FrameMono (`layout: 'sidebar'`). Плагин всегда получает точные текущие размеры и гарантированный диапазон **от–до** через `amadeus.settings.bounds` и аргументы `render(ctx)`:

- **`width`** (ширина скролл-области в ячейках): **`22 .. 66`**
  - на широком экране (`layout === 'sidebar'`): **`54 .. 66`** колонок;
  - на компактном/среднем экране (`layout === 'tabs'`): **`22 .. 62`** колонок;
- **`innerX` / `innerW`** (рекомендуемый внутренний отступ и полезная ширина): `innerX = 2` (или `1` при `width <= 24`), `innerW = width - innerX * 2` (**`20 .. 62`** колонок);
- **`height`** (видимая высота скролл-области в строках): **`5 .. 24`** строк (вертикальная прокрутка в правой границе рамки включается автоматически при `contentRows > height` — высота содержимого не ограничена);
- **Ориентир для таблиц и колонок**: табличную или двухколоночную разметку удобно включать при `innerW >= 40` (`width >= 44`), а при `innerW < 40` складывать строки вертикально.

#### Способ 1: Полная разметка `FrameMono` через `render(ctx)` (доступна ВСЕМ плагинам, включая `// @amadeus isolated`)

Передай `amadeus.settings.setTab({ title?, render, footer?, onOpen?, onClose? })` (или коротко `amadeus.settings.setTab(renderFn)`).

- `render({ width, height, innerX, innerW, layout, bounds, palette, ui, close, redraw, draw, openTab })` возвращает массив примитивов `FrameMono` (координаты `0..width-1`, `0..contentRows-1`) либо `{ items, contentRows?, footer? }` (или `{ controls, footer? }`).
- **Доступные примитивы `FrameMono` (работают и в обычных, и в `// @amadeus isolated` плагинах):** `text`, `rich`, `box` (включая `dividers`, `title`, `sharp`), `line`, `vline`, `art`, `button` (`intent`, `framed`, `fullHitWidth`, `onActivate`), `menu` (`options` с `onActivate`), `input` (`onInput`, `onSubmit`), `textarea` (`onInput`, `onSubmit`), `link` (`http://`/`https://`).
- Хелперы `ui` (`textWidth`, `fitText`, `wrapWords`) доступны и через `ctx.ui`, и через `amadeus.ui` — в том числе внутри `// @amadeus isolated` Worker без импорта `/app/...`.
- После изменения локального состояния вызывай `amadeus.settings.redraw()` (или `redraw()` из контекста), чтобы перерисовать вкладку.
- Кнопки `footer` (`[{ id?, text, label?, intent?, disabled?, onActivate }]`, до 4 шт.) выводятся на нижней границе модалки справа через ` · `.
- Дополнительно: `amadeus.settings.clearTab()`, `amadeus.settings.open()`, `amadeus.settings.close()`, `amadeus.settings.bounds`.

```js
// Полная табличная разметка FrameMono (работает и в обычном, и в // @amadeus isolated плагине):
let rows = [
  { name: 'уведомления', enabled: true },
  { name: 'автосинк', enabled: false },
];

amadeus.settings.setTab({
  title: 'правила',
  render({ innerX, innerW, palette, ui: { fitText }, redraw }) {
    const compact = innerW < 40;
    const items = [];
    if (!compact) {
      const boxH = rows.length + 4;
      const col2 = innerX + Math.floor(innerW * 0.62);
      items.push(
        { id: 'tbl-box', type: 'box', x: innerX, y: 1, width: innerW, height: boxH, dividers: [2], color: palette.line },
        { id: 'h-name', type: 'text', x: innerX + 2, y: 2, width: col2 - innerX - 3, text: 'параметр', color: palette.muted, marquee: false },
        { id: 'h-val', type: 'text', x: col2, y: 2, width: innerX + innerW - col2 - 2, text: 'статус', color: palette.muted, marquee: false },
      );
      rows.forEach((r, idx) => {
        const ry = 4 + idx;
        items.push(
          { id: `r-n-${idx}`, type: 'text', x: innerX + 2, y: ry, width: col2 - innerX - 3, text: fitText(r.name, col2 - innerX - 3, true), color: palette.foreground, marquee: false },
          { id: `r-b-${idx}`, type: 'button', x: col2, y: ry, text: r.enabled ? '[вкл]' : '[выкл]', color: r.enabled ? palette.green : palette.muted, onActivate: () => { r.enabled = !r.enabled; redraw(); } },
        );
      });
      return { items, contentRows: boxH + 2 };
    }
    let y = 1;
    rows.forEach((r, idx) => {
      items.push(
        { id: `m-n-${idx}`, type: 'text', x: innerX, y: y++, width: innerW, text: fitText(r.name, innerW, true), color: palette.dim, marquee: false },
        { id: `m-b-${idx}`, type: 'button', x: innerX, y: y++, text: r.enabled ? '[вкл]' : '[выкл]', color: r.enabled ? palette.green : palette.muted, onActivate: () => { r.enabled = !r.enabled; redraw(); } },
      );
      y++;
    });
    return { items, contentRows: y };
  },
  footer: [
    { id: 'save', text: 'сохранить', intent: 'success', onActivate() { amadeus.showNotice('сохранено'); } },
  ],
});
```

#### Способ 2: Короткий декларативный формат `controls` (для простых списков настроек)

Если своя сетка или таблица не нужна, можно передать `{ title?, controls: [...], footer?, onOpen?, onClose? }`:
- `heading`: `{ type: 'heading', text, tone? }` — заголовок секции;
- `divider`: `{ type: 'divider' }` — горизонтальный разделитель;
- `text`: `{ type: 'text', text, tone? }` — подпись/статус (`foreground | muted | dim | amber | green | negative`);
- `toggle`: `{ type: 'toggle', id, label, value, onLabel?, offLabel?, hint?, disabled?, onChange(bool) }`;
- `stepper`: `{ type: 'stepper', id, label, value, min?, max?, step?, suffix?, hint?, disabled?, onChange(num) }`;
- `select`: `{ type: 'select', id, label, value, options: [{ value, label }], hint?, disabled?, onChange(val) }`;
- `input`: `{ type: 'input', id, label, value, placeholder?, width?, hint?, disabled?, onInput(str), onSubmit(str) }`;
- `textarea`: `{ type: 'textarea', id, label, value, placeholder?, rows?, width?, hint?, disabled?, onInput(str), onSubmit(str) }`;
- `button`: `{ type: 'button', id, label?, text, intent?, hint?, disabled?, onActivate() }`.

---

## 8. Публикация в каталог `(плагины)`

- `id` — `2..40` символов `a-z`, `0-9`, `-`, `_`.
- `name` — `2..48` символов, в нижнем регистре (имена собственные `Amadeus` и `Kurisu` без `@` разрешены; серверный валидатор также допускает аббревиатуры в верхнем регистре, но по стилю веб-справки предпочитай строчный регистр), без скобок `()` и `[]`.
- `description` — до 2000 символов обычного текста (показывается по кнопке `(описание)` до установки), без скобок `()` и `[]`. Объясни, что делает плагин и как им пользоваться. При обновлении можно пропустить поле, чтобы сохранить описание, или передать `""`, чтобы очистить.
- `agentsMd` — обязательный внутренний `AGENTS.md` плагина (от 40 символов до 64 КБ обычного Markdown): опиши устройство плагина, точки интеграции для зависимых плагинов и мотивацию пользователя (см. 1.6).
- Сначала всегда тестируй локально (`install_local_plugin` / `apply_plugin`), а `publish_plugin` вызывай только по прямой просьбе пользователя.

### Чеклист перед установкой плагина

- [ ] Изучена веб-справка `public/framemono-guide.html` выше, и интерфейс следует её принципам: единый `background`, цвета из живого `amadeus.PALETTE` внутри `onDraw`, наследование цвета кнопок, скруглённые рамки, ползунок в правой границе, строчный регистр с сохранением имён собственных.
- [ ] Нет HTML-кнопок `<button>`, `<dialog>` и плавающих DOM-оверлеев на `document.body` — всё построено на примитивах `FrameMono`.
- [ ] Если нужен новый вид окна или кнопки в сайдбаре — используй стандартный `amadeus.sidebar.setRow(...)` (а для окна — полноценный тайловый вид `pane.rightView = 'plugin:<id>'` с поддержкой сплита, `pane-back`/`pane-forward`/`pane-close`, `paneItem.locked`).
- [ ] Если плагину нужны настройки — они оформлены во вкладке общего окна через `amadeus.settings.setTab({ title?, render | controls, footer? })`, корректно адаптируются в диапазоне `width: 22..66` (таблицы/колонки на широкой, стек на узкой), без отдельной модалки настроек, без кнопки в сайдбаре ради настроек и без устаревшего `amadeus:open-plugin-settings` (если настройки не нужны — вкладка не регистрируется).
- [ ] На узкой ширине (`width = 30`) подписи аккуратно сокращаются через `fitText` / `actionButton`, элементы не перекрываются.
- [ ] Для нового плагина добавлена обложка `640×320` WebP (2:1, ретро-пиксель-арт в стиле референсов из `read_plugin_guide`, главный мотив в центре, без текста) в манифест (`// @amadeus icon ...` или `icon`).
- [ ] Написан внутренний `AGENTS.md` плагина (`agentsMd`) с описанием устройства, точек интеграции для зависимых плагинов (`requires`) и мотивации пользователя.
