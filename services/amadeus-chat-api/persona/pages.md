# Amadeus Web Pages (`pages` MCP)

Веб-страницы Amadeus — это мини-хостинг однофайловых HTML-страниц пользователя по адресу:
`https://amadeus.master-ferrari.com/<username>/<pagename>`

## Главные правила

1. **Единофайловый HTML**: каждая страница передаётся одной строкой `html` (до 4 МиБ). Стили, скрипты, SVG и небольшие ассеты встраиваются в этот файл; внешние CDN, шрифты, картинки, `fetch`, скачивание файлов, формы и ссылки тоже работают.
2. **Главный ориентир — `id`**: при создании (`publish_page`) сервер выдаёт неизменяемый внутренний `id` (например `a1b2c3d4e5f6`). Всегда ссылайся на страницу по `id` при обновлении (`update_page`), депубликации (`unpublish_page`), удалении (`delete_page`) и запросах в БД (`page_sql`), потому что пользователь может переименовать `slug` (адрес) или `title` в боковом меню Amadeus.
3. **Изоляция**: страница работает в `<iframe sandbox>` без `allow-same-origin` (чтобы защитить основную сессию Amadeus), но с разрешёнными скриптами, скачиванием, формами, попапами, внешними запросами и т.д. Не полагайся на `localStorage` без `try/catch` — для хранения данных используй встроенный личный SQLite страницы.

## Опциональный SDK на странице (`window.amadeus`)

В каждую страницу автоматически инжектируется легковесный мост `window.amadeus` (алиас `window.amadeusPage`). Статическая страница может его полностью игнорировать.

### 1. Виджет входа через Telegram Amadeus (`window.amadeus.auth`)

```js
// Проверить текущего посетителя
const me = await amadeus.auth.getUser();
// { loggedIn, userId, username, isOwner, isApproved, canWriteDb, sqlMode, viewAccess, sqlEnabled, sqlWriteAccess }

// Встроить готовый виджет входа/выхода (в элемент или в угол экрана)
amadeus.auth.mountWidget(document.getElementById('auth-slot'));
// или плавающий в углу:
amadeus.auth.mountWidget({ position: 'top-right' });

// Либо открыть модалку входа вручную по своей кнопке
const user = await amadeus.auth.login();
await amadeus.auth.logout();

// Подписка на смену аккаунта
const unsub = amadeus.auth.onChange((user) => { ... });
```

### 2. Личный SQLite страницы (`window.amadeus.db`)

Включается флагом `sqlEnabled: true` в `publish_page` / `update_page` (или пользователем в боковом меню). База привязана к неизменяемому `id` страницы, поэтому при смене адреса данные не теряются.

```js
const { rows, changes, lastInsertRowid, usage } = await amadeus.db.query(
  'SELECT id, text, author_name FROM notes ORDER BY id DESC LIMIT ?',
  [50]
);
await amadeus.db.batch([
  { sql: 'INSERT INTO notes (author_id, author_name, text) VALUES (amadeus_user_id(), amadeus_username(), ?)', params: ['привет'] },
]);
const info = await amadeus.db.usage();
```

## Модель прав и защита SQLite

У страницы два независимых уровня доступа:
- **`viewAccess`** (кто видит страницу):
  - `public` — любой по ссылке (виджет входа необязателен).
  - `amadeus` — все пользователи Amadeus (сервер скрывает HTML до входа через Telegram).
  - `approved` — владелец и список одобренных пользователей (сервер скрывает HTML до входа).
  - `owner` — только владелец.
- **`sqlWriteAccess`** (кто может писать в SQLite, если `sqlEnabled: true`):
  - `owner` (по умолчанию) — владелец имеет полные права (`DDL + DML`), остальные — только `SELECT` (`read-only`).
  - `approved` — одобренные пользователи могут делать `INSERT/UPDATE/DELETE` (`DML`), но **не** `DROP/ALTER/CREATE TABLE` (`DDL` только у владельца!).
  - `amadeus` — все авторизованные пользователи Amadeus имеют `DML`.
  - `public` — любой посетитель имеет `DML` (подходит для открытых гостевых форм).

### Серверные SQL-функции защиты строк

При каждом SQL-запросе сервер подставляет неподделываемые функции из проверенной сессии Telegram:
- `amadeus_user_id()` — числовой ID пользователя (или `NULL` для гостя)
- `amadeus_username()` — username без `@` в нижнем регистре (или `NULL`)
- `amadeus_is_owner()` — `1` если владелец страницы, иначе `0`
- `amadeus_is_approved()` — `1` если владелец или одобренный пользователь, иначе `0`

**Рекомендуемый паттерн для общих таблиц** (инициализируй схему через MCP-инструмент `page_sql` — он выполняется от имени владельца с правами DDL):

```sql
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT NOT NULL CHECK (author_id = amadeus_user_id() OR amadeus_is_owner() = 1),
  author_name TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS items_guard_update
BEFORE UPDATE ON items
BEGIN
  SELECT CASE
    WHEN OLD.author_id != amadeus_user_id() AND amadeus_is_owner() != 1
    THEN RAISE(ABORT, 'можно редактировать только свои записи')
  END;
END;

CREATE TRIGGER IF NOT EXISTS items_guard_delete
BEFORE DELETE ON items
BEGIN
  SELECT CASE
    WHEN OLD.author_id != amadeus_user_id() AND amadeus_is_owner() != 1
    THEN RAISE(ABORT, 'можно удалять только свои записи')
  END;
END;
```

При такой схеме даже через DevTools посторонний не сможет ни удалить таблицу (DDL заблокирован), ни изменить чужую строку (триггер и `CHECK` сверяют `amadeus_user_id()` на сервере).
