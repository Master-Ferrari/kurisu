# Клиентские плагины Amadeus — гайд по архитектуре, FrameMono, мультиоконности и публикации

Клиентский плагин в Amadeus — это самодостаточный ES-модуль (`.js`), который сохраняется локально на устройстве пользователя и исполняется прямо в клиенте через динамический `import()`. Плагин может импортировать любые штатные клиентские модули Amadeus по путям `/app/...` (например `import { textWidth, fitText, wrapWords } from '/app/framemono/grid.js'`) и модифицировать кадр интерфейса, добавлять новые виды окон, кнопки, оверлеи, хоткеи, звук, `iframe` и `canvas`.

Железное правило одно: **категорически запрещено обращаться к внутренним токенам или внутренним API движков `agy` и `codex`** — работать можно только через публичный интерфейс клиента Amadeus.

---

## Личные файлы, диалоги и лимиты

Обычные и изолированные плагины получают `amadeus.files`, `amadeus.dialogs` и `amadeus.limits`. Все методы асинхронные. Запрашивай доступ по действию пользователя. Для чтения файлов, записи, чтения диалогов, создания диалогов и лимитов Amadeus запрашивает разрешения отдельно. Выбор действует до перезапуска плагина. Каждая отправка сообщения требует отдельного подтверждения. При отказе, тайм-ауте или смене аккаунта обработай ошибку. Не повторяй запрос в цикле.

В режиме `// @amadeus isolated` доступны только предусмотренные операции через сообщения. Обычный JS-плагин выполняется в контексте страницы и по-прежнему имеет прямой доступ к состоянию и `api`. Устанавливай такие плагины только из доверенных источников.

### Файлы на сервере

- `await amadeus.files.list(path = '.')` возвращает currentRel, parentRel, dirs, files и usage с usedBytes и quotaBytes. Пути relPath отсчитываются от корня личного хранилища. Диски ПК недоступны.
- `await amadeus.files.read('notes/a.txt')` возвращает весь файл как ArrayBuffer. Для текста используй `new TextDecoder().decode(bytes)`.
- `await amadeus.files.mkdir('notes')` создаёт папку в существующей родительской папке.
- `await amadeus.files.upload('notes/a.txt', data)` загружает строку, Blob, ArrayBuffer или типизированный массив. Папка должна существовать. Сервер сохраняет одноимённые файлы под разными именами. Используй relPath из результата.
- Для внутренних данных плагина есть отдельные `storage` и `db`. Не сохраняй личные файлы пользователя в базе без его запроса.

### Диалоги

- `await amadeus.dialogs.list()` возвращает массив диалогов текущего аккаунта без архивов, избранного и привязанных к Telegram диалогов. У каждого есть key, title, engine и model.
- `await amadeus.dialogs.history(key, 100)` возвращает от 0 до указанного количества сообщений с entryId, role, text, timestamp и status. Допустимый предел от 1 до 600.
- `const chat = await amadeus.dialogs.create({ title: 'заметки', engine: 'codex' })` создаёт диалог без привязки к Telegram, без выбранной среды, MCP и автоодобрения. Оба параметра необязательны. Доступные значения engine — codex и agy.
- `await amadeus.dialogs.send(chat.key, 'подведи итог')` показывает текст для подтверждения и отправляет его от пользователя. Возвращает runId, queued и entryId. Черновик сохраняется. Для чтения ответа используй history после завершения хода.

### Лимиты

`await amadeus.limits.get()` запрашивает сводку Amadeus. Для одного источника передай personal, codex, agy или whisper. Учитывай restricted, enabled и ok. Если доступ ограничен, ответ может содержать только personal. Для движков используй исключительно интерфейсы Amadeus.

```js
const { personal } = await amadeus.limits.get('personal')
const free = personal.storageQuotaBytes - personal.storageUsedBytes
amadeus.showNotice('свободно ' + Math.floor(free / 1048576) + ' миб')
```

## MCP самого плагина

Чтобы при установке в общем списке мсп появился сервер, зарегистрируй инструменты в точке входа JS-модуля. Поддерживаются оба режима, включая изолированный. Не нужны отдельный процесс, доступ к движкам и изменение mcp.json.

```js
// @amadeus isolated
export default async function (amadeus) {
  await amadeus.mcp.register({
    name: 'bookmarks',
    description: 'поиск закладок', // краткое описание мсп для агента, 1–6 слов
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

Пример предполагает, что плагин уже создал таблицу bookmarks с колонкой url. Имена серверов содержат до 32 символов из a–z, 0–9, дефиса и подчёркивания, первый символ — буква или цифра. Зарезервированы pc, amadeus и plugins. В одном плагине можно зарегистрировать несколько серверов с разными именами, от 1 до 64 инструментов в каждом. Проверяй аргументы в обработчике. Для действительно неизменяющих инструментов указывай readOnly, иначе в диалогах только для чтения инструмент недоступен.

Обработчик возвращает строку, JSON или ответ MCP с массивом content. На ответ отводится 60 секунд, размер результата до 1,9 МБ. Исключение передаётся как ошибка инструмента. Не передавай секреты. Вызовы с последствиями требуют явного согласия пользователя.

Сервер появляется в выборе мсп диалога и проекта под именем «плагин · id». Пользователь подключает его сам. Приоритет у активной копии на устройстве, с которого отправлено сообщение, иначе выбирается одна из других активных копий этого аккаунта. Учитывай это при работе с локальными данными. Для работы инструмента клиент с плагином должен оставаться открытым.

Регистрация возвращает функцию снятия с публикации. При обновлении, отключении и удалении плагина очистка автоматическая. После потери связи регистрация истекает через минуту. Уже сохранённый выбор остаётся в диалоге с пометкой о недоступности и снова работает после включения. Сохраняй id плагина и имя сервера при обновлении.

## Дополнительные WebView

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

- `embedded` по умолчанию. До первого `setBounds(x, y, width, height)` область скрыта. Можно передать `bounds: { x, y, width, height }` при создании. Начало координат в левом верхнем углу клиентской области. Для FrameMono переводи ячейки в CSS-пиксели через cellWidth и cellHeight, учитывай смещение панели. При смене размеров обновляй границы существующего вида. Не создавай WebView при каждой отрисовке.
- `window` открывает самостоятельное окно на компьютере, на телефоне — полноэкранную панель с кнопкой закрытия. Пример вызова — `const view = await amadeus.webview.create({ mode: 'window', url: 'https://example.org/' })`.
- Методы возвращают Promise. Используй `navigate(url)`, `back()`, `forward()`, `reload()`, `show()`, `hide()`, `destroy()`. Завершение команды навигации не означает завершение загрузки страницы. Обрабатывай ошибки, в том числе ручное закрытие окна.
- Нативная область лежит поверх интерфейса. Оставляй снаружи строку управления и кнопку закрытия. Перед скрытием панели вызывай `hide()`, при возврате — `show()`. Amadeus скрывает встроенные области на время модальных окон. При закрытии вкладки вызывай `destroy()`. Отключение плагина закрывает все его виды. Одновременно доступно до 12 видов на клиент.
- Допустимы только абсолютные адреса HTTP и HTTPS без логина и пароля. У каждого вида отдельное хранилище без сессии Amadeus. Не рассчитывай на сохранение cookies после закрытия. У плагина нет API для чтения страницы или выполнения скриптов в ней. Некоторые сайты ограничивают использование встроенных браузеров.

## SQLite и нативные программы с версии 2.4.0

Для фоновых плагинов ставь первой строкой `// @amadeus isolated`. Модуль работает в Worker с непрозрачным origin. Доступны id, name, showNotice, db, mcp, files, dialogs, limits, webview и native через канал сообщений. Нет прямого доступа к DOM, состоянию приложения, IndexedDB страницы и мосту Wails. При отключении Worker завершается. Если изоляция недоступна, модуль не запускается.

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

- `amadeus.db.local` хранит SQLite на устройстве для текущего аккаунта и id плагина.
- `amadeus.db.cloud` открывает личную базу этого плагина на всех устройствах одного аккаунта.
- `amadeus.db.shared` открывает одну серверную базу на id плагина для всех аккаунтов Amadeus. Работает также в изолированном режиме. Публикация не требуется. Одноимённые локальные версии и повторные публикации с тем же id используют те же данные.
- Базы независимы, автоматической репликации нет. Сохраняй id при обновлении. Отключение не удаляет данные.
- `query(sql, params = [])` принимает один запрос с параметрами `?`, возвращает массив объектов. Используй текст, числа и null. В облаке запрос до 2 МиБ, ответ до 10 000 строк и 4 МиБ, время процесса до 6 секунд. Делай выборку страницами. Недоступны ATTACH, PRAGMA, расширения и управление транзакциями.
- `await db.usage()` возвращает bytes, limit и revision. В облаке также totalBytes и totalLimit. Локально до 128 МиБ с учётом ограничений браузера, в облаке до 512 МиБ на базу и 2 ГиБ на пользователя, до 512 баз. Предупреждения при 80% и 95%. Обрабатывай ошибки записи, предлагай экспорт или очистку. Не стирай данные без запроса пользователя.
- `const off = db.onChange(refresh)` проверяет версию примерно раз в три секунды. Возможен начальный вызов и объединение нескольких изменений. Вызывай `off()` при закрытии панели. Не делай безусловные записи в refresh.

### Общая база плагина

Любой вошедший в Amadeus пользователь, знающий id, может читать, изменять и удалять данные и таблицы в `db.shared`. Используй её для общедоступных данных, например общей доски. Не сохраняй секреты, личную переписку и другие приватные данные. Проверяй данные при чтении. Записи и указанные в них авторы не подтверждены сервером.

Для всех общих баз выделена отдельная квота 2 ГиБ, до 512 баз и до 512 МиБ на одну базу. В `shared.usage()` поля totalBytes и totalLimit относятся к этому общему объёму. На личный лимит `cloud` записи не влияют. Для одновременной работы пользователей делай изменения одним SQL-запросом.

```js
const board = amadeus.db.shared
await board.query('create table if not exists posts(id integer primary key, body text not null)')
const add = text => board.query('insert into posts(body) values (?)', [text])
const refresh = async () => console.log(await board.query('select id, body from posts order by id desc limit 50'))
const off = board.onChange(refresh)
await refresh()
// вызывай add по действию пользователя и off при закрытии панели
```

### JS + Native

Для программы, которую поставляет Amadeus с версии 2.6.0, добавь строку `// @amadeus native` сразу после `// @amadeus isolated`. Сборки для каждой ОС с именами вида `id-v1-windows-amd64.bin` администратор размещает отдельно в `dist/native`. Из JS нельзя задать адрес загрузки, путь или параметры запуска. Публикация JS не добавляет исполняемые файлы. До первого подтверждения в панели и успешного запуска программы плагин будет отмечен как неготовый. Вызов `await amadeus.native.connect()` вернёт готовое соединение. Проверь протокол перед регистрацией MCP. Нативный MCP привязан к окну, в котором запущен плагин.

Для вручную поставляемых программ без этой директивы проверяй `amadeus.native.available`. Вызывай `const peer = await amadeus.native.connect()` по действию пользователя. На Windows и macOS пользователь выбирает исполняемый файл и подтверждает запуск с правами пользователя ОС. Каталог распространяет только JS. Доставляй нативный файл отдельно. Для macOS нужен файл с правом запуска. В изолированном модуле доступно одно соединение за раз.

`await peer.call('ping', { text: 'hello' })` отправляет строку JSON в stdin. Ответ в stdout должен содержать те же v и id. Завершай строки LF, сбрасывай буфер после ответа и не пиши логи в stdout.

```json
{"v":1,"id":1,"method":"ping","params":{"text":"hello"}}
{"v":1,"id":1,"result":{"text":"hello"}}
```

Вместо result допустимо непустое поле error со строкой. До 1 МиБ на строку, до 30 секунд на ответ. Вызовы последовательны. Закрывай соединение через `await peer.close()`. При отключении плагина приложение закрывает его само.

## 1. Обязательный порядок работы (не пиши код вслепую!)

1. **Прочитай этот гайд до конца** — в Amadeus собственный символьный движок `FrameMono` и собственная система тайловой мультиоконности. Обычные веб-привычки (HTML-кнопки, `<dialog>`, CSS-рамки поверх `document.body`) здесь ломают шрифт, сетку и раскладку.
2. **Изучи реальный код клиента перед написанием плагина** через read-only инструменты MCP-сервера `plugins`:
   - `list_client_files` — список файлов клиента в `public/` (`{ path? }`);
   - `search_client_code` — регистронезависимый поиск по `public/` (`{ query, path? }`);
   - `read_client_file` — чтение диапазона строк любого файла из `public/` (`{ path, startLine?, endLine? }`, до 400 строк за вызов).
   Никогда не угадывай ID элементов, названия кнопок или структуру меню регулярками наугад — открой нужный модуль из карты ниже и посмотри точные координаты и поля.
3. **Установи плагин для проверки** через `install_local_plugin({ id, name, description, code })` на устройстве пользователя.
4. **Публикуй на общую площадку** (`publish_plugin`) **только по прямой просьбе пользователя**.

### Остальные команды MCP-сервера `plugins`

- `read_plugin_guide` — прочитать этот гайд.
- `list_plugins` — список опубликованных плагинов на площадке (с `id` вернёт исходный JS-код плагина для изучения или доработки).
- `install_local_plugin` — установить или заменить код только на устройстве, с которого отправлен запрос. Передай `{ id, name?, description?, code, enabled? }`. С `enabled: false` модуль сохранится без запуска. Для отдельного черновика выбери свободный `id`. Плагины с неопубликованным `id` появятся в разделе «локальные плагины», откуда пользователь сам может опубликовать их.
- `apply_plugin` — поставить и сразу применить плагин локально на устройстве пользователя (`{ id, name, description?, code, enabled? }`, либо `{ id }` для установки из каталога).
- `publish_plugin` — опубликовать новый или обновить свой плагин в общем каталоге друзей (`{ id, name, description?, code, apply? }`).
- `remove_plugin` — убрать плагин (`{ id, scope: 'local' | 'catalog' | 'both' }`).

---

## 2. Словарь сущностей и фундаментальные правила архитектуры UI

### 2.1. Весь интерфейс — символьная сетка `FrameMono` (никаких HTML-кнопок и `<dialog>`!)

Весь UI Amadeus рендерится движком `FrameMono` (`amadeus.frame`, смонтирован в `#surface`):
- Все координаты `x`, `y`, `width`, `height` задаются **строго в целых ячейках символьной сетки** (`0 .. cols - 1`, `0 .. rows - 1`), а не в пикселях. Пиксельный размер одной ячейки: `amadeus.frame.cellWidth` × `amadeus.frame.cellHeight`.
- Рамки (`╭──╮`, `├──┤`, `│`, `╰──╯`, `┬`, `┴`), тексты, кнопки `(действие)`, выпадающие меню и скроллбары рисуются самим `FrameMono` на `<canvas>`, а в `.fm-layer` создаются выровненные по ячейкам семантические `.fm-node` узлы для кликов, фокуса и ввода текста.

**Почему категорически запрещено лепить UI из HTML DOM (`<button>`, `<dialog>`, `<form>`, `<input>`, `<div>`) в `document.body`:**
1. **Сломается шрифт**: на `html, body` в `styles.css` намеренно **не задан `font-family`** — любой элемент в `document.body` с `font: inherit` отрендерится браузерным шрифтом с засечками (**Times New Roman**) и чужеродными CSS-рамками `1px solid`. Выбранный пользователем моноширинный шрифт и метрики сетки (`--fm-ff`, `--fm-fs`, `--fm-ch`, `--fm-ls`) живут только внутри `.fm` (`amadeus.frame.element`).
2. **Сломается раскладка**: плавающие `position: fixed` кнопки поверх экрана перекрывают живые элементы сетки (например кнопку `(отправить)` в композере или футер).
3. **Правило**: любые кнопки, переключатели, шапки, разделители, поля ввода (`type: 'input'` / `'textarea'`), списки (`type: 'scroll'`), окна (`type: 'pane'`) и модалки (`type: 'overlay'`) создаются **только как элементы `FrameMono`** внутри `amadeus.onDraw((items, info) => ...)`.
4. **Когда допустим встроенный вьюпорт (`iframe`, `canvas`, `video`, `audio`)**: только для самого медиа-контента, который физически не является символьной сеткой (веб-страница, 2D/WebGL-холст, видео/аудио). При этом **вся обвязка вокруг него** (рамка окна, заголовок, разделители, адресная строка, кнопки управления) всё равно строится на примитивах `FrameMono`, а сам вьюпорт строго вписывается во внутренние ячейки тела окна (см. разделы 5.2–5.3).

### 2.2. Что в Amadeus называется «окном» (мультиоконность `panes`, а НЕ модалка!)

Когда пользователь говорит **«окно»** или **«новый вид окна»**, в Amadeus это **НИКОГДА не модалка** и **не `<dialog>`**:

- **«Окно» / «вид окна» (`pane`, тайловая панель мультиоконности)** — это рабочая панель в правой области экрана (`type: 'pane'`, `id: 'pane-' + paneId`), управляемая `amadeus.panes` (`Map<paneId, pane>`) и `amadeus.layout` (`PaneLayout`):
  - Пользователь может открыть от **1 до 4 окон одновременно** в сплите (рядом по горизонтали, по вертикали или сеткой `2×2`).
  - Окна добавляются кнопкой `[добавить окно]` в верхней системной строке (`y = 0`) или правым кликом (`onSecondaryActivate`) по элементу сайдбара, перетаскиваются мышью/тачем за 3 верхние строки шапки (`modules/pane-drag.js`), меняют размер сплиттерами `pane-divider-x` / `pane-divider-y`, закрываются кнопкой `[×]` (`id: 'pane-close'`), имеют собственную историю переходов `[←]` / `[→]` (`pane.navigation`) и приглушаются в неактивном состоянии (`paneItem.inactive`), активируясь по клику.
  - Штатные виды окон (`pane.rightView`):
    - `'chat'` — все диалоги и `самочат` (`app.js` → `buildChatPane`);
    - `'console'` — `консоль` (`modules/console-pane.js` + `console-screen-<paneId>` в `app.js`);
    - `'artifacts'` — `артефакты` (`modules/artifacts-pane.js`);
    - `'storage'` — `обзор сред` (`modules/artifacts-pane.js`);
    - `'plugins'` — `плагины` (`modules/plugins-pane.js`);
    - `'plugin:<id>'` — пользовательские виды окон из плагинов (поддерживаются штатной историей `[←]`/`[→]`, сохранением раскладки при `Ctrl+R` и авто-возвратом в `'chat'` при выключении/удалении плагина).
  - Все системные окна открываются из **нижнего блока навигации левого сайдбара (`box-sidebar`)** под последним горизонтальным разделителем: `[консоль]`, `[самочат]`, `[артефакты]`, `[обзор сред]`, `[плагины]`. Левый клик (`onActivate`) открывает окно в текущей активной панели (`amadeus.state`), правый клик (`onSecondaryActivate`) — в новом соседнем сплит-окне через `amadeus.openInNewPane(...)`.
- **«Модалка» (`type: 'overlay'`)** — временный всплывающий слой поверх сетки с затемнением фона (`PALETTE.overlayBg`, `scrimTopRows: 1`, `onDismiss`), применяется **только** для коротких настроек, выбора опций и подтверждений (`modules/modals.js`).
- **«Шторка окна» (`modules/pane-sheet.js`)** — выдвижная нижняя секция внутри конкретного окна под дополнительным `dividers`.

### 2.3. Карта исходников клиента (`public/`)

- `app.js` — состояние панелей (`createPane`, `panes`, `layout`, `state`), системный заголовок `y = 0` (`buildTitlebarItems`), главный экран и сайдбар (`buildMainItems`), мультиоконный воркспейс (`buildPaneWorkspace`, `openInNewPane`, `activatePane`, `navigatePane`), композер, строка статуса и цикл `draw()`.
- `modules/console-pane.js` — эталон системного окна + встраивания `iframe`-вьюпорта по ячейкам тайловой панели.
- `modules/plugins-pane.js`, `modules/artifacts-pane.js` — эталоны окон со скролл-списками и адаптивными кнопками в шапке (`buttonSurface: 'header'`).
- `modules/modals.js` — эталон модальных окон на `type: 'overlay'`.
- `modules/pane-layout.js`, `modules/pane-drag.js`, `modules/pane-history.js`, `modules/pane-sheet.js` — геометрия сплитов до 4 окон, drag за шапку (`y < 3`), история `[←]`/`[→]`, шторки.
- `modules/constants.js` — `PALETTE` и все 10 тем (`THEMES`: 6 тёмных и 4 светлых).
- `modules/plugin-runtime.js` — загрузчик плагинов и устройство объекта `amadeus`.
- `framemono/index.js`, `framemono/grid.js`, `framemono/style.css` — все типы примитивов `FrameMono`, `textWidth`, `fitText`, `wrapWords`, отрисовка рамок, кнопок, полей ввода, панелей и `iframe`.

---

## 3. Контракт JS-файла, объект `amadeus` и примитивы `FrameMono`

Экспортируй `export default function (amadeus)` и регистрируй все хуки через методы `amadeus` — при выключении `(выкл)`, удалении или горячем переприменении через `apply_plugin` всё снимется автоматически без дублей и утечек:

```js
import { fitText, textWidth, wrapWords } from '/app/framemono/grid.js';

export default function (amadeus) {
  amadeus.onDraw((items, info) => {
    // info: { screen: 'main' | 'splash', cols, rows }
    // items — живой массив элементов FrameMono текущего кадра (можно читать и менять на месте)
  });

  // Авто-очищаемые хелперы:
  // amadeus.setInterval(fn, ms) / amadeus.setTimeout(fn, ms)
  // amadeus.addEventListener(window, 'keydown', handler)
  // amadeus.addStyle(cssText)
  // amadeus.mountDom(el, amadeus.frame.layer) // только для кастомного canvas/audio внутри слоя сетки!
  // amadeus.onCleanup(() => { ... })
}
```

### Свойства и методы `amadeus` (все поля живые через Proxy, всегда актуальны при смене активного сплит-окна)

- `amadeus.id`, `amadeus.name` — slug и название плагина.
- `amadeus.storage` — локальное KV-хранилище плагина на устройстве: `get(key, fallback)`, `set(key, val)`, `remove(key)`, `clear()`.
- `amadeus.state` — **текущая активная панель** (`Proxy` на активный `pane` + `sharedState`: `paneId`, `rightView`, `navigation`, `activeKey`, `cols`, `rows`, `screen`, `themeId`, `modal`, `sidebarCollapsed`, `narrowSidebarOpen` и т.д.).
- `amadeus.sharedState` — общее состояние клиента.
- `amadeus.panes` — `Map<number, pane>` всех открытых тайловых окон (`1..4`).
- `amadeus.layout` — текущий экземпляр `PaneLayout` (`ids`, `active`, `cells`, `choices()`, `nextChoice()`).
- `amadeus.editingLayout` — `true`, когда пользователь включил режим `[добавить окно]` / перестановки раскладки.
- `amadeus.openInNewPane(openFn)` — создать соседнее сплит-окно, сделать его активным и выполнить `openFn()` (используй в `onSecondaryActivate`).
- `amadeus.activatePane(paneId)`, `amadeus.closePane(paneId)`, `amadeus.savePaneLayout()` — управление тайловыми окнами.
- `amadeus.frame`, `amadeus.paneView(pane)` — корневой `FrameMono` и дочерний `FrameMono` конкретного тайлового окна `pane-<paneId>` (для фокусировки поля внутри окна вызывай `amadeus.paneView(pane)?.focus(inputId)`!).
- `amadeus.PALETTE`, `amadeus.THEMES` — живая палитра текущей темы (`background`, `foreground`, `line`, `positive`, `negative`, `muted`, `dim`, `green`, `amber`, `codeBg`, `codeInk`, `titleBg`, `overlayBg`, `activeBg`, `cardBg`) и массив всех 10 тем. **Всегда читай цвета из `amadeus.PALETTE` прямо внутри `onDraw`**, не кэшируй цвета один раз при загрузке модуля.
- `amadeus.ui` — `{ FrameMono, textWidth, fitText, wrapWords, withButtonSurface }`.
- `amadeus.draw()` — запросить перерисовку кадра.
- `amadeus.showNotice(text, ms)` — показать уведомление в левой части нижней строки статуса.
- `amadeus.api(path, options)` — авторизованный запрос к `/app/api/*`.

### Примитивы `FrameMono`

Каждый элемент обязан иметь уникальный стабильный строковый `id` (с префиксом твоего плагина, например `` `brw-url-${paneId}` ``) и целочисленные координаты ячеек `x`, `y`:

- **Рамка**: `{ id, type: 'box', x, y, width, height, color: PALETTE.line, dividers?: [2], sharp?: false, title?: '...', bg? }`
  — рисует скруглённую рамку `╭──╮` / `╰──╯` и горизонтальные разделители `├──┤` на строках `y + dr` для каждого `dr` из `dividers`.
- **Текст**: `{ id, type: 'text', x, y, width, text, color: PALETTE.foreground, bg? }`
- **Многоцветная строка**: `{ id, type: 'rich', x, y, width, runs: [{ text, color, bg? }] }`
- **Линии**: `{ id, type: 'line', x, y, width, char?: '─', color: PALETTE.line }` и `{ id, type: 'vline', x, y, height, char?: '│', color: PALETTE.line }`
- **Кнопка**:
  ```js
  {
    id: 'myplg-act',
    type: 'button',
    x, y,
    text: '[действие]', // в коде строго [квадратные], на экране FrameMono сам рисует (круглые)!
    width?,             // опционально (вместе с fullHitWidth: true для широких пунктов сайдбара)
    fullHitWidth?: true,
    buttonSurface?: 'header' | 'sidebar' | 'composer' | 'footer',
    color?: PALETTE.positive,      // только PALETTE.positive (акцент) или не задавать (PALETTE.muted)
    intent?: 'positive' | 'danger', // цвет ховера ('danger' только для [×] и [убрать])
    bg?: PALETTE.activeBg,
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
    id: `myplg-in-${paneId}`, // сохраняй стабильный id, иначе при draw() слетит фокус!
    type: 'input',
    x, y, width,
    value: currentText,
    placeholder: 'адрес страницы',
    label: 'адрес страницы',
    inputMode?: 'url',
    maxLength?: 1024,
    bg?: PALETTE.background, // по умолчанию input заливается PALETTE.codeBg; для чистого инпута в шапке окна передай PALETTE.background
    onInput: (val) => { /* обнови state; вызывай draw() только если меняется раскладка */ },
    onSubmit: (val) => { /* нажатие Enter */ },
  }
  ```
- **Многострочное поле**: `{ id, type: 'textarea', nativeText: true, x, y, width, height, value, placeholder, onInput, onSubmit }`
- **Прокручиваемая область** (координаты дочерних `items` локальны внутри `scroll`; правый столбец `width - 1` отдаётся под полосу прокрутки, поэтому при `x: 1, width: boxWidth - 1` полоса ложится ровно на правую грань `box`):
  `{ id, type: 'scroll', x: 1, y: 3, width: boxWidth - 1, height: bodyH, label: '...', contentRows, items: [...] }`
- **Встроенный `iframe`-вьюпорт по ячейкам сетки** (добавляется в корневой массив `items` в глобальных координатах экрана):
  ```js
  {
    id: `myplg-frame-${paneId}`,
    type: 'iframe',
    x, y, width, height, // глобальные координаты и размер в ячейках!
    src: 'https://example.com',
    label: 'веб-страница',
    sandbox?: 'allow-scripts allow-forms allow-same-origin allow-popups',
    referrerPolicy?: 'no-referrer',
    reloadKey?: number,  // увеличь счётчик, чтобы принудительно перезагрузить тот же src
    bg?: PALETTE.background,
    hidden?: false,      // true скрывает iframe без выгрузки DOM и сброса состояния страницы
    inactive?: false,    // true приглушает и отключает pointer-events в неактивном сплит-окне и при раскладке
  }
  ```
- **Модальный оверлей**: `{ id, type: 'overlay', x, y, width, height, scrimTopRows: 1, background: PALETTE.overlayBg, onDismiss: () => {}, items: [...] }` (координаты внутри `overlay.items` локальны для оверлея: `0..width-1`, `0..height-1`).

---

## 4. Анатомия главного экрана (`info.screen === 'main'`)

В `amadeus.onDraw((items, info) => ...)` при `info.screen === 'main'` корневой массив `items` уже содержит построенный кадр Amadeus:

1. **Строка `y = 0` — системный заголовок**: фон `tb-bg` (`PALETTE.titleBg`), бренд `Amadeus · v...`, кнопка тайлинга `[добавить окно]` / `[отмена]`, кнопки окна ОС (`win-min`, `win-max`, `win-close`).
2. **Левая колонка `y = 1 .. info.rows - 2` — сайдбар (`box-sidebar`)**:
   - Если сайдбар открыт (`!amadeus.state.sidebarCollapsed || amadeus.state.narrowSidebarOpen`), в `items` есть `box-sidebar`, список диалогов `scroll-sessions` и нижний блок кнопок системных окон: `btn-console` (если доступна), `btn-selfchat`, `btn-artifacts`, `btn-storage`, `btn-plugins`.
   - Если окно узкое и сайдбар открыт поверх воркспейса (`narrowSwap = amadeus.state.sidebarCollapsed && amadeus.state.narrowSidebarOpen`), правые тайловые окна `pane-<id>` в этом кадре не рендерятся.
3. **Правая верхняя область — тайловые окна мультиоконности (`type: 'pane'`)**:
   - Для каждого видимого окна в `items` лежит элемент `{ id: 'pane-' + paneId, type: 'pane', x, y, width, height, active, inactive, locked, label, items: [...] }`.
   - **Координаты внутри `paneItem.items` локальные** (`0 .. paneItem.width - 1`, `0 .. paneItem.height - 1`), а координаты в корневом `items` — глобальные по всему экрану!
   - Внутри любого окна строка `y = 0` — верхняя грань `╭──╮`, строка `y = 1` — **заголовок окна**, строка `y = 2` — горизонтальный разделитель `├──┤` (`dividers: [2]`), строки `y = 3 .. height - 2` — тело окна, строка `y = height - 1` — нижняя грань `╰──╯`.
   - В `paneItem.items` уже добавлены штатные кнопки истории окна (`pane-back` `[←]`, `pane-forward` `[→]`, `pane-nav-divider` `│` слева в `y = 1`) и кнопка закрытия сплит-окна (`pane-close` `[×]` справа в `y = 1` при `amadeus.layout.ids.length > 1`).
4. **Правая нижняя область — композер (`box-composer`, `composer`)**: автоматически блокируется (`'ввод недоступен'`), когда в активном окне открыт не `'chat'` и не `'console'`.
5. **Строка `y = info.rows - 1` — строка статуса (футер)**: слева статус сети / уведомления `showNotice`, справа радио, `[музыка:...]`, `[♪]`, `[···]` (`st-footer-more`), ник (`st-user`).

---

## 5. Эталонные рецепты интеграции

### 5.1. Как добавить кнопку нового вида окна в нижний блок сайдбара (`box-sidebar`)

Не создавай плавающих кнопок поверх экрана! Добавляй вход в новый вид окна прямо в нижний блок системных окон `box-sidebar` — с точкой `●` у активного окна и поддержкой ПКМ-открытия в соседнем сплите:

```js
const NAV_IDS = new Set(['btn-console', 'btn-selfchat', 'btn-artifacts', 'btn-storage', 'btn-plugins']);

function injectSidebarWindowButton(amadeus, items, { id, label, isActive, onOpen }) {
  const sidebarBox = items.find((it) => it.id === 'box-sidebar');
  const sessScroll = items.find((it) => it.id === 'scroll-sessions');
  if (!sidebarBox || !sessScroll) return;

  const btnBase = {
    id,
    type: 'button',
    text: isActive ? `[● ${label}]` : `[${label}]`,
    fullHitWidth: true,
    buttonSurface: 'sidebar',
    bg: isActive ? amadeus.PALETTE.activeBg : undefined,
    onActivate: () => onOpen(amadeus.state),
    onSecondaryActivate: () => amadeus.openInNewPane?.(() => onOpen(amadeus.state)),
  };

  // На высоких экранах кнопки окон стоят внизу box-sidebar под последним divider;
  // на очень низких экранах они лежат в конце sessScroll.items.
  const dockedNav = items.filter((it) => NAV_IDS.has(it.id));
  if (dockedNav.length && sessScroll.height > 3) {
    sessScroll.height -= 1;
    if (Array.isArray(sidebarBox.dividers) && sidebarBox.dividers.length) {
      const lastIdx = sidebarBox.dividers.length - 1;
      sidebarBox.dividers = sidebarBox.dividers.map((d, i) => (i === lastIdx ? d - 1 : d));
    }
    let maxY = 0;
    for (const navBtn of dockedNav) {
      navBtn.y -= 1;
      if (navBtn.y > maxY) maxY = navBtn.y;
    }
    items.push({
      ...btnBase,
      x: 2,
      y: maxY + 1,
      width: Math.max(10, sidebarBox.width - 4),
    });
  } else if (Array.isArray(sessScroll.items)) {
    const rowY = Number(sessScroll.contentRows || sessScroll.items.length);
    sessScroll.items.push({
      ...btnBase,
      x: 1,
      y: rowY,
      width: Math.max(10, sessScroll.width - 2),
    });
    sessScroll.contentRows = rowY + 1;
  }
}
```

### 5.2. Поле ввода активного окна

У каждого видимого окна есть `paneItem.composer`. Во время `amadeus.onDraw` он описывает заголовок `title`, подсказку `placeholder` и тип `kind`. Внизу экрана одна общая рамка `box-composer`. Она показывает данные активного окна даже при нескольких открытых сплитах.

- `llm` — модель и усердие. Amadeus сам рисует два меню вверх на верхней грани рамки. Не перекрывай их. Для собственных меню FrameMono можно указать `openUp: true`.
- `static` — простая подпись, например «самочат» или «консоль».
- `plugin` — простая подпись из `pane.pluginTitle` или идентификатора вида. Для каждого своего окна можно менять текст при каждой отрисовке. Пиши в нижнем регистре без скобок, хост сам обрежет длинное название. Поле остаётся заблокированным, смена подсказки не подключает отправку.

Пример для браузера внутри `onDraw` при обходе окон. Проверь принадлежность окна до изменения данных. Не меняй общую рамку напрямую и не вызывай `draw()` из этого обработчика.

```js
for (const pane of amadeus.panes.values()) {
  if (pane.rightView !== VIEW_ID) continue;
  const item = items.find(i => i.id === 'pane-' + pane.paneId);
  if (item?.composer?.kind !== 'plugin') continue;
  item.composer.title = 'браузер';
  item.composer.placeholder = 'введи адрес в шапке окна';
}
```

### 5.2.1. Полноценный вид окна в мультиоконности + поле ввода между разделителями в шапке

Храни состояние каждого тайлового окна отдельно по `pane.paneId` (чтобы в сплите могли одновременно работать 2–4 независимых экземпляра окна!), а имя вида задавай с префиксом `'plugin:<id>'`:

```js
const VIEW_ID = `plugin:${amadeus.id}`;
const perPane = new Map(); // paneId -> { inputValue, url, reloadSeq, ... }

function paneState(paneId) {
  if (!perPane.has(paneId)) {
    perPane.set(paneId, { input: '', url: '', reloadSeq: 0 });
  }
  return perPane.get(paneId);
}

function openWindowInPane(pane = amadeus.state) {
  if (!pane) return;
  pane.narrowSidebarOpen = false;
  pane.pluginTitle = 'браузер'; // подпись поля ввода, название окна и aria-label
  pane.navigation?.visit(VIEW_ID);
  pane.rightView = VIEW_ID;
  amadeus.savePaneLayout?.();
  amadeus.draw();
  setTimeout(() => amadeus.paneView?.(pane)?.focus(`brw-addr-${pane.paneId}`), 0);
}
```

При рендере каждого `paneItem` (`item.type === 'pane'`) с `pane.rightView === VIEW_ID` в `amadeus.onDraw`:
1. **Сохрани штатные элементы шапки**, которые `app.js` уже положил в `paneItem.items`:
   - навигацию `navItems = paneItem.items.filter((i) => i.id === 'pane-back' || i.id === 'pane-forward' || i.id === 'pane-nav-divider')`;
   - кнопку закрытия сплита `closeItem = paneItem.items.find((i) => i.id === 'pane-close')`;
   - отступ слева `headerInset = navItems.length ? Math.max(...navItems.map((i) => i.x + (i.width || 1))) - 2 + 1 : 0`;
   - резерв справа `headerReserve = closeItem ? 4 : 0`.
2. **Уважай режим редактирования раскладки (`paneItem.locked === true`)**: когда пользователь нажал `[добавить окно]`, в строке `y = 1` должны оставаться только заголовок `pane-title` и `closeItem` (никаких полей ввода и лишних кнопок).
3. **Вписывай поле ввода в заголовок окна (`y = 1`) между разделителями сетки**:
   - Рамка окна: `{ id: 'brw-box', type: 'box', x: 0, y: 0, width: w, height: h, color: p.line, dividers: [2] }`.
   - Чтобы вертикальный разделитель в заголовке (`y = 1`) бесшовно соединился с верхней гранью (`y = 0`) и горизонтальной линией шапки (`y = 2`), используй символы сетки `┬` на `y = 0`, `│` на `y = 1` и `┴` на `y = 2` цветом `p.line` (либо одиночный `│` на `y = 1` цветом `p.dim`, как у `pane-nav-divider`):
     ```js
     function pushHeaderDivider(target, idPrefix, x, lineColor) {
       target.push(
         { id: `${idPrefix}-t`, type: 'text', x, y: 0, width: 1, text: '┬', color: lineColor },
         { id: `${idPrefix}-m`, type: 'text', x, y: 1, width: 1, text: '│', color: lineColor },
         { id: `${idPrefix}-b`, type: 'text', x, y: 2, width: 1, text: '┴', color: lineColor },
       );
     }
     ```
   - Между левым и правым разделителями в строке `y = 1` размести `FrameMono`-инпут с `bg: p.background` и стабильным `id: 'brw-addr-' + pane.paneId`, а справа от второго разделителя (перед `closeItem`) — компактные кнопки действий с `buttonSurface: 'header'` (например `[↻]`). На узких сплит-окнах (`w ~ 30..42`) сокращай или скрывай текстовую метку заголовка слева, отдавая приоритет ширине поля ввода, чтобы элементы никогда не налезали друг на друга!

### 5.3. Встраивание `<iframe>` или `<canvas>` внутрь мультиоконной панели

Внутренняя область тела окна под шапкой `dividers: [2]` занимает:
- в локальных ячейках окна: `x = 1, y = 3, width = Math.max(1, paneItem.width - 2), height = Math.max(1, paneItem.height - 4)`;
- в глобальных ячейках экрана (для корневого `items`): `gx = paneItem.x + 1, gy = paneItem.y + 3, gw = Math.max(1, paneItem.width - 2), gh = Math.max(1, paneItem.height - 4)`.

Повторяй архитектуру штатной `консоли` (`console-screen-<paneId>` в `app.js`):
- Запоминай `visibleRects.set(pane.paneId, { x: gx, y: gy, width: gw, height: gh, inactive: Boolean(paneItem.inactive || paneItem.locked) })` для видимых панелей твоего вида.
- Для всех `pane` из `amadeus.panes.values()`, в которых уже открыт `url`, пушь в корневой `items` элемент `type: 'iframe'` с `hidden: !visibleRect` и `inactive: Boolean(visibleRect?.inactive)`. Тогда при переключении вкладки или сворачивании в мобильный сайдбар страница в `iframe` просто скрывается без перезагрузки, а в неактивном сплит-окне клик по ней активирует само окно в Amadeus!
- Пока `url` ещё не открыт, держи `iframe` скрытым (`hidden: true`), а внутри `paneItem.items` рендери спокойную подсказку по центру тела окна на сетке `FrameMono` (`color: p.muted` или `p.dim`).
- Для веб-страниц в `iframe` используй `sandbox: 'allow-scripts allow-forms allow-same-origin allow-popups'` и `referrerPolicy: 'no-referrer'`: внешние `https://...` сайты уже изолированы от origin клиента Amadeus браузерным Same-Origin Policy, но многие современные сайты падают внутри `iframe` без `allow-same-origin` из-за собственного доступа к storage/history. (При этом блокируй опасные схемы вроде `javascript:`, `data:`, `file:`, разрешая только валидные `http://` и `https://` URL.)

---

## 6. Правила стиля UI Amadeus и публикации

1. **Регистр**: абсолютно все тексты интерфейса (заголовки, кнопки, `placeholder`, `label`, подсказки, уведомления `showNotice`, ошибки) пишутся строго **в нижнем регистре** или **КАПСОМ**. Единственные исключения — `Amadeus` и `Kurisu` (строго без `@`). Никаких заглавных первых букв в предложениях!
2. **Скобки строго для кнопок**: в коде кнопки задаются в квадратных скобках `text: '[текст]'` (на экране `FrameMono` рендерит их в круглых `(текст)`). В обычных текстах (`text`, `rich`), заголовках, `placeholder` и названии плагина `name` круглые `()` и квадратные `[]` скобки запрещены.
3. **Строго 2 цвета кнопок**:
   - спокойная роль по умолчанию (`PALETTE.muted` / `PALETTE.dim` — просто не указывай `color`);
   - акцентная роль (`color: amadeus.PALETTE.positive, intent: 'positive'`).
   `normalizeButtonColorsAndBounds` в `app.js` принудительно сбрасывает любые посторонние цвета кнопок к `PALETTE.muted`. Для закрытия и удаления (`[×]`, `[убрать]`) используй спокойную кнопку с `intent: 'danger'` (меняет только цвет при наведении).
4. **Совместимость со всеми 10 темами**: в Amadeus 6 тёмных и 4 светлые темы — всегда бери цвета динамически из `amadeus.PALETTE` внутри `onDraw`.
5. **Публикация в каталог `(плагины)`**:
   - Кнопка `(описание)` раскрывает текст под названием плагина, в том числе до установки.
   - В `description` кратко объясни, что делает плагин и как им пользоваться. До 2000 символов обычного текста в стиле Amadeus, без скобок. При обновлении можно пропустить поле, чтобы сохранить описание, или передать пустую строку, чтобы очистить его.
   - `id` — `2..40` символов `a-z`, `0-9`, `-`, `_`.
   - `name` — `2..48` символов, в нижнем регистре или КАПСОМ (допускаются `Amadeus` и `Kurisu`), без скобок `()` и `[]`.
   - Сначала всегда проверяй работу локально через `apply_plugin`, а `publish_plugin` вызывай только когда пользователь явно попросит опубликовать или обновить плагин.

### Чеклист самопроверки перед вызовом `apply_plugin`

- [ ] В плагине нет ни одной HTML-кнопки `<button>`, `<dialog>` или плавающего DOM-оверлея на `document.body` — все кнопки, рамки, разделители и поля ввода сделаны примитивами `FrameMono` в `onDraw`.
- [ ] Если пользователь просил «окно» — реализован полноценный вид мультиоконной панели (`pane.rightView = 'plugin:<id>'`), работающий в сплите на несколько окон, с кнопкой в нижнем блоке `box-sidebar` (ЛКМ — в текущем окне, ПКМ — в новом сплит-окне).
- [ ] Шапка окна учитывает `pane-back` / `pane-forward` (`headerInset`), `pane-close` `[×]` (`headerReserve`) и режим раскладки `paneItem.locked`.
- [ ] На узкой панели (`width = 30`) тексты аккуратно обрезаются через `fitText`, ни один элемент не пересекается с соседним.
- [ ] Все тексты и подсказки — строго в нижнем регистре (или КАПСОМ), скобки только у кнопок `[...]`, цвета читаются из `amadeus.PALETTE`.
