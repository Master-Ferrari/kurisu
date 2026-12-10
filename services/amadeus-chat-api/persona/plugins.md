# Клиентские плагины Amadeus — гайд по дизайну, архитектуре и публикации

Клиентский плагин в Amadeus — это обычный ES-модуль (`.js`), который скачивается и исполняется прямо в клиенте (`import()`) локально на конкретном устройстве. Никаких искусственных ограничений на то, что делает JS-файл, нет: он может менять и дополнять интерфейс, добавлять кнопки и окна, рисовать Canvas/WebGL поверх или под сеткой, работать со звуком, хоткеями, стилями и DOM.

Железное ограничение одно: **категорически запрещено обращаться к внутренним токенам или внутренним API движков `agy` и `codex`**.

---

## 1. Команды встроенного MCP-сервера `plugins`

- `read_plugin_guide` — прочитать этот гайд (вызывай перед разработкой или публикацией плагина).
- `list_client_files` — посмотреть список исходников клиента в `public/` (`app.js`, `modules/*`, `framemono/*`, `styles.css`, `index.html`) в режиме только чтения.
- `read_client_file` — прочитать диапазон строк любого файла клиента (`{ path, startLine?, endLine? }`), чтобы точно знать ID элементов FrameMono, структуру `state`, CSS и внутренние хуки.
- `search_client_code` — поиск подстроки по исходникам клиента (`{ query, path? }`).
- `list_plugins` — посмотреть список опубликованных плагинов на общей площадке (передай `id`, чтобы прочитать исходный код существующего плагина для доработки).
- `apply_plugin` — **поставить и сразу применить** плагин на устройстве пользователя, с которого он написал в диалог (`{ id, name, code, enabled? }`, либо только `{ id }` для установки готового модуля с площадки). Используй для живого тестирования до публикации.
- `publish_plugin` — **опубликовать или обновить** плагин на общей площадке друзей (`{ id, name, code, apply? }`). По умолчанию также сразу применяет новую версию на устройстве автора.
- `remove_plugin` — **убрать** плагин (`{ id, scope }`, где `scope`: `"local"` — с текущего устройства пользователя, `"catalog"` — удалить с общей площадки, `"both"` — отовсюду).

---

## 2. Контракт JS-файла и чистый hot-reload

Чтобы плагин можно было многократно переприменять на лету через `apply_plugin` и чисто выключать кнопкой `(выкл)` без дублирования элементов и утечек таймеров, экспортируй функцию `export default function (amadeus)` и используй авто-очищаемые хелперы `amadeus` (или возвращай функцию очистки `return () => { ... }`):

```js
export default function (amadeus) {
  // всё, что зарегистрировано через эти методы, автоматически снимется при выключении или обновлении плагина:
  amadeus.onDraw((items, info) => {
    // info: { screen: 'main' | 'splash', cols, rows }
    // items — живой массив элементов FrameMono текущего кадра, который можно читать и модифицировать
  });

  amadeus.addStyle(`/* любой CSS, удалится автоматически при выключении */`);
  // amadeus.mountDom(domElement, parentElement)
  // amadeus.setInterval(fn, ms) / amadeus.setTimeout(fn, ms)
  // amadeus.addEventListener(window, 'keydown', handler)
  // amadeus.onCleanup(() => { ... })
}
```

### Что доступно в объекте `amadeus` (и в `window.Amadeus`)

- `amadeus.id`, `amadeus.name` — идентификатор и название текущего плагина.
- `amadeus.storage` — локальное KV-хранилище плагина на устройстве: `get(key, fallback)`, `set(key, val)`, `remove(key)`, `clear()`.
- `amadeus.state`, `amadeus.sharedState` — живое состояние активной панели и общее состояние клиента (`cols`, `rows`, `screen`, `themeId`, `sessions`, `activeKey`, `composerText`, `modal`, `rightView` и т.д.).
- `amadeus.panes`, `amadeus.layout` — `Map` открытых панелей тайлинга и `PaneLayout`.
- `amadeus.frame`, `amadeus.surface` — корневой экземпляр `FrameMono` и DOM-элемент `#surface`.
- `amadeus.PALETTE`, `amadeus.THEMES` — живой объект цветов текущей темы (`background`, `foreground`, `line`, `positive`, `negative`, `muted`, `dim`, `userAccent`, `botAccent`, `green`, `amber`, `codeBg`, `codeInk`, `titleBg`, `overlayBg`, `activeBg`) и список всех 10 тем.
- `amadeus.ui` — `{ FrameMono, textWidth, fitText, wrapWords, withButtonSurface }`.
- `amadeus.draw()` — перерисовать интерфейс.
- `amadeus.showNotice(text, ms)` — показать уведомление в нижней строке статуса.
- `amadeus.api(path, options)` — авторизованный запрос к `/app/api/*`.

### Базовые примитивы элементов `FrameMono` (в `amadeus.onDraw`)

Каждый элемент в `items` обязан иметь уникальный строковый `id` (используй префикс своего плагина, например `'myplg-btn'`) и целочисленные координаты ячеек `x`, `y`:
- `{ id, type: 'text', x, y, width, text, color: amadeus.PALETTE.foreground, bg? }`
- `{ id, type: 'rich', x, y, width, runs: [{ text, color }] }`
- `{ id, type: 'button', x, y, text: '[действие]', intent?: 'positive' | 'danger', buttonSurface?: 'header' | 'sidebar' | 'composer' | 'footer', onActivate: () => {} }`
- `{ id, type: 'menu', x, y, text: '[меню ▾]', compact?: true, options: [{ text: 'пункт', onActivate: () => {} }] }`
- `{ id, type: 'box', x, y, width, height, color: amadeus.PALETTE.line, dividers?: [2], fill?: ' ', bg? }`
- `{ id, type: 'input', x, y, width, value, placeholder, onInput: (v) => {}, onSubmit: (v) => {} }`
- `{ id, type: 'scroll', x, y, width, height, contentRows, items: [...] }`
- `{ id, type: 'overlay', x, y, width, height, background: amadeus.PALETTE.overlayBg, onDismiss: () => {}, items: [...] }`

---

## 3. Правила дизайна UI Amadeus

1. **Регистр**: все тексты интерфейса и название плагина пишутся строго **в нижнем регистре** или **КАПСОМ**. Единственные исключения — `Amadeus` и `Kurisu` (строго без `@`).
2. **Скобки строго для кнопок**: в коде кнопки оборачиваются в квадратные скобки `text: '[текст]'` (на экране рендерятся как `(текст)`). В обычных текстах и в названии плагина круглые `()` и квадратные `[]` скобки запрещены.
3. **Цвета кнопок**: только 2 роли — спокойная по умолчанию (`PALETTE.muted` / `PALETTE.dim`) и акцентная (`intent: 'positive'` / `PALETTE.positive`); `intent: 'danger'` используется только для закрытия и удаления (`[×]`, `[убрать]`).
4. **Совместимость с темами**: в Amadeus 6 тёмных и 4 светлые темы — используй цвета из `amadeus.PALETTE`, чтобы элементы плагина оставались читаемыми при переключении тем.

---

## 4. Правила публикации на площадку друзей

1. В общем списке `(плагины)` отображаются только **название**, **автор** и **дата обновления**.
2. `id` — латиницей в нижнем регистре (`2..40` символов `a-z`, `0-9`, `-`, `_`).
3. `name` — `2..48` символов, в нижнем регистре или КАПСОМ (допускаются `Amadeus` и `Kurisu`), без скобок `()` и `[]`.
4. Сначала всегда ставь и проверяй работу через `apply_plugin`, а `publish_plugin` вызывай тогда, когда пользователь просит опубликовать или обновить плагин на общей площадке.
5. Обновлять и убирать (`remove_plugin` со `scope: "catalog"`) опубликованный плагин может только его автор (администратор — любой).
