# Плагин `web-snippets` — интерактивные веб-сниппеты в чате

## Мотивация и задача пользователя
Пользователь хотел получать прямо внутри ленты сообщений Amadeus интерактивные мини-вьюпорты («крутилки-вертелки» с ползунками, графиками, пошаговыми симуляциями и canvas/SVG-демонстрациями), когда модель объясняет сложные темы — по аналогии с интерактивными виджетами в современных LLM-интерфейсах, но в виде подключаемого плагина с жёсткой изоляцией и в эстетике FrameMono.

Осознанные решения и компромиссы:
- **Хранение в Markdown-сообщении** (fenced-блоки ```` ```widget ````, ```` ```snippet ````, ```` ```amadeus-snippet ````, ```` ```html-snippet ````): сниппеты автоматически сохраняются в истории чата, ветках и снапшотах, не требуют серверной БД и изящно деградируют до обычного блока кода в Telegram и у пользователей без плагина.
- **Строгая песочница без сети**: каждый сниппет запускается в `<iframe sandbox="allow-scripts">` без `allow-same-origin` и со встроенным `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:`), поэтому код модели не имеет доступа к origin, кукам, `localStorage` и не может отправлять запросы наружу, но при этом локальные `data:`/`blob:` изображения, аудио и видео (например, из `<input type="file">`) работают офлайн.
- **Совместимость со старыми Android WebView**: в бутстрапе `buildSnippetDocument` на клиентах `AmadeusAndroid < 2.3.1` (и сторонних Android WebView `; wv)`) не-MIME значения `accept` (например `.fimme`) автоматически снимаются с `<input type="file">` перед открытием системного пикера, чтобы избегать ошибки Android «Действие не поддерживается ни в одном приложении».
- **Сдержанная inline-высота с разворачиванием**: встроенный вьюпорт автоматически подстраивается по высоте через `ResizeObserver` + `postMessage` в пределах 6..28 строк сетки, а для детального взаимодействия предусмотрена полноэкранная модалка `[развернуть]` на `type: 'overlay'`.

## Устройство и архитектура
- **Режим**: обычный UI-плагин (`// @amadeus permissions ui mcp`).
- **Рендеринг в сообщениях**: использует штатный хук ядра `amadeus.markdown.registerBlock({ id: 'interactive-widget', langs, dynamic: true, render })` и поддержку `srcdoc` в примитиве `iframe` движка `FrameMono`.
- **Потоковый режим**: пока fenced-блок не закрыт во время стриминга (`isStreaming && unclosed`), отображается компактная заглушка `◐ сборка интерактивного сниппета…`, а живой `iframe` монтируется после завершения блока.
- **Тема и состояние**:
  - При сборке `srcdoc` (`buildSnippetDocument`) внутрь документа прокидываются актуальные CSS-переменные текущей темы и геометрии канвас-рамок `╭─╯` Amadeus (`--bg`, `--surface`, `--fg`, `--muted`, `--dim`, `--line`, `--accent`, `--green`, `--amber`, `--red`, `--code`, `--border-width`, `--radius`, `--border`, `--cell-w`, `--cell-h`, `--font-size`, `--font-mono`) и объект `window.amadeusSnippet` (`theme`, `frame`, `initialState`, `saveState(obj)`, `resize()`).
  - Внутреннее состояние виджета хранится в памяти плагина по ключу блока и хешу содержимого (лимит 32 КБ JSON), чтобы переживать виртуализацию скролла FrameMono и переключение в полноэкранный режим.
  - Все входящие `postMessage`-события валидируются по случайному per-instance `token`.
- **Полноэкранная модалка**: рендерится через `amadeus.onDraw` как `type: 'overlay'` (`id: 'wsnp-modal'`) поверх кадра при отсутствии системной `amadeus.state.modal`; во время раскрытия инлайн-iframe того же блока скрывается (`hidden: true`), чтобы не гонять два цикла анимации одновременно.
- **Опциональный MCP (`web-snippets`)**: регистрирует read-only инструмент `get_widget_guide`, возвращающий агенту компактный гайд по формату `widget`-блоков и CSS-переменным. Работа рендерера в чате не зависит от подключения MCP.

## Точки интеграции для зависимых плагинов (`requires`)
- Глобальный объект `window.AmadeusWebSnippets` (удаляется при выключении плагина):
  - `langs`: список обрабатываемых языков fenced-блоков (`['widget', 'snippet', 'amadeus-snippet', 'html-snippet']`);
  - `openExpanded({ key, title, content, hash })` / `closeExpanded()`: программное открытие и закрытие полноэкранного просмотра;
  - `buildSnippetDocument(rawCode, { token, palette, initialState })`: сборка изолированного HTML-документа с CSP и темой Amadeus.
- Стабильные ID элементов `FrameMono`:
  - Инлайн-блок: `${idPrefix}-wsnp-${blockIndex}-{hd,tog,exp,rld,cp,if,bt}`;
  - Модалка: `wsnp-modal`, `wsnp-m-box`, `wsnp-m-close`, `wsnp-m-frame`, `wsnp-m-scroll`, `wsnp-m-tog`, `wsnp-m-rld`, `wsnp-m-cp`.

## Ограничения и нюансы
- Требует веб-клиент Amadeus с поддержкой `amadeus.markdown.registerBlock` и `iframe.srcdoc` (`WEB_VERSION >= 457`).
- Внутри сниппета запрещены внешние CDN, `fetch`/`XHR`, `localStorage`, `document.cookie`, `<base>`, `<link>` и вложенные `<iframe>`.
- При отключении или переприменении плагина все подписки, кэши, токены и обработчики `window` полностью очищаются через `amadeus.onCleanup`.
