# Пейджес Amadeus (`pages` MCP)

Пейджес Amadeus — это мини-хостинг однофайловых HTML-страниц пользователя по адресу:
`https://amadeus.master-ferrari.com/<username>/<pagename>`

## Главные правила

1. **HTML + статические файлы**: каждая страница имеет основной HTML (до 4 МиБ) и опциональный набор статических/бинарных файлов **до 30 МиБ суммарно на страницу** (до 256 файлов: `.docx`, `.pdf`, `.xlsx`, картинки, аудио, видео, шрифты, `.glb`, `.wasm`, JSON/CSV и т.д.).
   - Большой HTML удобнее собрать на диске и передать через **`htmlPath`** в `publish_page` / `update_page` — MCP сам прочитает файл с диска мимо токенов.
   - Бинарные и крупные файлы загружай через **`upload_page_asset({ id, path, filePath })`** (а не вшивай base64 в HTML) — передаётся с диска напрямую без расхода токенов.
2. **Главный ориентир — `id`**: при создании (`publish_page`) сервер выдаёт неизменяемый внутренний `id` (например `a1b2c3d4e5f6`). Всегда ссылайся на страницу по `id` при обновлении (`update_page`), работе с файлами (`upload_page_asset`, `list_page_assets`, `delete_page_asset`), депубликации (`unpublish_page`), удалении (`delete_page`), `page_sql` и `page_rpc`, потому что пользователь может переименовать `slug` (адрес) или `title` в боковом меню Amadeus.
3. **Изоляция**: страница работает в `<iframe sandbox>` без `allow-same-origin` (защищает основную сессию Amadeus), но с разрешёнными скриптами, скачиванием, формами, попапами, внешними запросами и т.д. Не полагайся на `localStorage` без `try/catch` — для хранения данных используй встроенный SQLite и серверный RPC.

## Файлы страницы (`upload_page_asset` + `window.amadeus.assets`)

Чтобы поставлять вместе со страницей любые файлы кроме HTML (документы `.docx`/`.pdf`, картинки, аудио/видео, шрифты, 3D-модели `.glb`, `.wasm`, датасеты — до **30 МиБ суммарно на страницу**):

1. Сначала создай страницу (`publish_page`) и получи её `id`.
2. Загрузи нужные файлы через MCP **`upload_page_asset`**:
   - `id` — неизменяемый id страницы;
   - `path` — относительный POSIX-путь внутри страницы (например `docs/vkr.docx`, `img/cover.webp`, `audio/theme.mp3`);
   - `filePath` — путь к файлу на диске в воркспейсе (предпочтительно — не тратит токены и работает с файлами до 30 МиБ; для мелких файлов также доступен `contentBase64`).
   - Просмотр и удаление: `list_page_assets({ id })`, `delete_page_asset({ id, path })`. При `unpublish_page` файлы перестают отдаваться (404), при `delete_page` удаляются с диска вместе со страницей.
3. **Внутри HTML обращайся к файлам через `window.amadeus.assets`**:
   ```js
   // Работает одинаково и на public-страницах, и на закрытых (amadeus/approved/owner):
   // для приватных страниц мост автоматически выдаёт короткоживущую HMAC-подпись!
   const docUrl = await amadeus.assets.url('docs/vkr.docx');
   const resp = await amadeus.assets.fetch('docs/vkr.docx');
   const buf = await resp.arrayBuffer();

   // Или список всех файлов страницы с готовыми url:
   const files = await amadeus.assets.list(); // [{ path, size, mime, sha256, url }]
   ```
   - Отдача поддерживает CORS (`Access-Control-Allow-Origin: *`), `ETag` / `304`, `Range` (`206 Partial Content` для перемотки аудио/видео/PDF) и версионирование `?v=<sha256>`.
   - Для `viewAccess: "public"` прямая ссылка вида `/_page-assets/<pageId>/<path>` работает и без вызова SDK, но **`await amadeus.assets.url(path)` предпочтительнее** — он переживает переключение приватности и автоматически обновляет кэш `?v=` при перезаливке файла.

## Серверные RPC-функции в одном HTML (`<script type="application/amadeus-server">`)

Если странице нужна **честная серверная бизнес-логика** (игры, лидерборды, экономика, кулдауны, скрытые данные, валидация, защита от подкрутки из DevTools), просто добавь прямо внутрь того же `.html` тег `<script type="application/amadeus-server">`:

- **Скрытность**: сервер **вырезает** этот тег перед отдачей HTML в браузер — посетитель никогда не видит исходный код этого блока.
- **Изоляция**: каждый вызов выполняется в отдельной Linux-песочнице `bwrap --unshare-all` + `node --permission` (без сети, без ФС, 32 МиБ RAM, 3.5 сек таймаут, до 24 обращений к SQLite за вызов).
- **Защита SQLite (`sqlWriteAccess: "rpc"`)**: при публикации страницы с блоком `amadeus-server` по умолчанию включается `sqlWriteAccess = "rpc"` — прямой `amadeus.db.query()` из браузера **полностью запрещён** (403, включая `SELECT`), поэтому данные в SQLite доступны **только** через твои серверные RPC-функции (и твой MCP `page_sql`).
- **Синтаксис экспортов**: используй `export async function name(args, ctx) { ... }`, `export function name(args, ctx) { ... }` или `rpc.name = async (args, ctx) => ...` (без `export default`).

### Контекст `ctx` в серверной функции

- `ctx.user` — проверенный на сервере посетитель: `{ loggedIn, userId, username, isOwner, isApproved }`
- `ctx.page` — `{ id, slug, title }`
- `ctx.now` — серверное время (`Date.now()`)
- `ctx.db` — доступ к личному SQLite страницы (если `sqlEnabled: true`):
  - `await ctx.db.query(sql, params)` → `{ rows, changes, lastInsertRowid }`
  - `await ctx.db.all(sql, params)` → массив строк
  - `await ctx.db.get(sql, params)` → первая строка или `null`
  - `await ctx.db.run(sql, params)` → `{ changes, lastInsertRowid }`
  - `await ctx.db.batch([{ sql, params }, ...])` → `{ results }`
  - `await ctx.db.usage()` → `{ bytes, limit, ... }`
- `ctx.crypto` — `{ randomUUID(), randomHex(bytes), sha256(text) }`
- `rpcError(message, status = 400)` — вернуть чистую HTTP-ошибку (400–499) на клиент.

### Пример страницы с серверным RPC

```html
<!doctype html>
<html>
<head>
  <title>Честный кликер</title>
  <script type="application/amadeus-server">
    async function ensureSchema(db) {
      await db.run(`CREATE TABLE IF NOT EXISTS scores (
        user_id TEXT PRIMARY KEY,
        username TEXT,
        score INTEGER NOT NULL DEFAULT 0,
        last_click INTEGER NOT NULL DEFAULT 0
      )`);
    }

    export async function getBoard(args, ctx) {
      await ensureSchema(ctx.db);
      return await ctx.db.all('SELECT username, score FROM scores ORDER BY score DESC LIMIT 20');
    }

    export async function click(args, ctx) {
      if (!ctx.user.loggedIn) throw rpcError('нужно войти через telegram', 401);
      await ensureSchema(ctx.db);
      const row = await ctx.db.get('SELECT score, last_click FROM scores WHERE user_id = ?', [ctx.user.userId]);
      if (row && ctx.now - row.last_click < 1000) throw rpcError('подождите 1 сек', 429);
      await ctx.db.run(
        `INSERT INTO scores (user_id, username, score, last_click) VALUES (?, ?, 1, ?)
         ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, score = score + 1, last_click = excluded.last_click`,
        [ctx.user.userId, ctx.user.username || ctx.user.userId, ctx.now]
      );
      return await ctx.db.get('SELECT score FROM scores WHERE user_id = ?', [ctx.user.userId]);
    }
  </script>
</head>
<body>
  <div id="auth"></div>
  <button id="btn">+1</button>
  <pre id="out"></pre>
  <script>
    amadeus.auth.mountWidget(document.getElementById('auth'));
    document.getElementById('btn').onclick = async () => {
      await amadeus.rpc('click');
      document.getElementById('out').textContent = JSON.stringify(await amadeus.rpc('getBoard'), null, 2);
    };
  </script>
</body>
</html>
```

Проверить серверную функцию сразу после публикации можно инструментом MCP `page_rpc({ id, fn, args })`.

## Shared-мутации с 0 мс откликом (`<script type="application/amadeus-shared">` + `amadeus.sync`)

Если странице нужна **мгновенная отзывчивость при любом пинге** (интерактивные трекеры, игры, доски, редакторы), используй тег `<script type="application/amadeus-shared">`:

- **Один код на клиент и сервер**: этот блок **не** вырезается из HTML — клиент прогоняет синхронные редьюсеры мгновенно (0 мс), складывает действия в буфер и отправляет их пачкой раз в `flushIntervalMs` на `POST /_page-api/<id>/sync`.
- **Авторитетный сервер + Rebase**: сервер за один запуск `bwrap`-песочницы применяет всю пачку поверх актуального стейта из `_amadeus_shared_state` в SQLite (с идемпотентностью по `action_id`, допуском времени клиента `±10с` и защитой монотонности), а клиент при получении ответа **делает rebase** оставшихся неподтверждённых действий поверх нового стейта сервера (конкурентные действия разных юзеров не откатывают друг друга).
- **Детерминизм**: внутри редьюсера `(state, args, ctx) => nextState` доступен детерминированный `ctx.rand()` (бит-в-бит одинаковый на клиенте и сервере по `syncSeed + actionId`), `ctx.now` и `ctx.user`. **Важно**: не используй `Math.random()` и `Date.now()` внутри shared-редьюсера — используй `ctx.rand()` и `ctx.now`. Для скрытого рандома/секретов, которые нельзя показывать клиенту (гача/карты/лут), используй `<script type="application/amadeus-server">` с `ctx.crypto`.

```html
<script type="application/amadeus-shared">
  export const initialState = { count: 0, log: [] };

  export function add(state, args, ctx) {
    if (!ctx.user.loggedIn) throw rpcError('нужно войти через telegram', 401);
    const step = Math.max(1, Math.min(5, Math.floor(Number(args?.step) || 1)));
    const next = structuredClone(state);
    next.count = (next.count || 0) + step;
    next.log = [
      { by: ctx.user.username || ctx.user.userId, step, roll: Math.floor(ctx.rand() * 100), at: ctx.now },
      ...(next.log || []),
    ].slice(0, 20);
    return next;
  }
</script>
<script>
  const sync = amadeus.sync.create({ flushIntervalMs: 1200, pollIntervalMs: 5000 });
  sync.onState((state, meta) => { /* мгновенная перерисовка, meta: { rev, pendingCount, syncing, lastError } */ });
  sync.onReject((ack) => { /* если сервер отклонил конкретное действие */ });
  sync.init();
  btn.onclick = () => sync.dispatch('add', { step: 1 });
</script>
```

## Клиентский SDK (`window.amadeus`)

В каждую страницу автоматически инжектируется мост `window.amadeus` (алиас `window.amadeusPage`).

### 1. Виджет входа через Telegram Amadeus (`window.amadeus.auth`)

```js
const me = await amadeus.auth.getUser();
amadeus.auth.mountWidget(document.getElementById('auth-slot')); // или { position: 'top-right' }
const user = await amadeus.auth.login();
await amadeus.auth.logout();
const unsub = amadeus.auth.onChange((user) => { ... });
```

### 2. Вызов серверного RPC (`window.amadeus.rpc`)

```js
const data = await amadeus.rpc('getBoard', { limit: 10 });
```

### 3. Прямой SQLite с клиента (`window.amadeus.db`, если `sqlWriteAccess !== 'rpc'`)

Если странице не нужен серверный блок `amadeus-server` и достаточно простого прямого SQL:
- `sqlWriteAccess: 'owner'` — владелец имеет `DDL + DML`, остальные `SELECT` (`read-only`).
- `sqlWriteAccess: 'approved'` / `'amadeus'` / `'public'` — запись (`DML`, без `DROP`/`ALTER`) открыта выбранной группе; для защиты чужих строк используй серверные SQL-функции `amadeus_user_id()`, `amadeus_username()`, `amadeus_is_owner()`, `amadeus_is_approved()` в `CHECK` и `TRIGGER`.
- `sqlWriteAccess: 'rpc'` — прямой SQL с клиента полностью закрыт, всё идёт только через `amadeus.rpc()`.

## Уровни видимости страницы (`viewAccess`)

- `public` — любой по ссылке (виджет входа необязателен).
- `amadeus` — все пользователи Amadeus (сервер скрывает HTML и RPC до входа через Telegram).
- `approved` — владелец и список одобренных пользователей (сервер скрывает HTML и RPC до входа).
- `owner` — только владелец.
