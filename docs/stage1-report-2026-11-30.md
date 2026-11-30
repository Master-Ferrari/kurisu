# Отчёт о выполнении Этапа 1 (2026-11-30)

## Что изменено на `minebot`
1. **Разделение на два профиля (`agents.ownership = "explicit"`):**
   - `admin`: `@Minebot17` (`332387588`) и `@amamanka` (`364441410`), отдельный workspace `/home/nv1c56f5f39540/.openclaw/workspace-admin`, `commands.ownerAllowFrom` ограничен этими двумя ID.
   - `main`: все остальные пользователи из `allowFrom`, сохранены все **42 существующие сессии** и все `repos/` в `/home/nv1c56f5f39540/.openclaw/workspace`.
2. **Чистый системный промпт и персона «по запросу»:**
   - Убран конфликтный промпт от старого `pilot-codex` (устранена утечка `CHAT\n` и упоминания несуществующих инструментов).
   - Образ Макисе Курису вынесен в `persona/kurisu.md` в обоих workspace и подгружается только если собеседник сам подыгрывает.
   - Устаревшие `AGENTS.md`, `MEMORY.md`, `DREAMS.md`, `USER.md`, `IDENTITY.md`, `HEARTBEAT.md`, `SOUL.md` перенесены в бэкап.
3. **Нативный Telegram UX:**
   - Снят ручной патч «Готовлю ответ…» в `node_modules/openclaw/dist/bot-message-D8YOSV-y.mjs` (восстановлен из `.before-static-status`).
   - Включён `streaming.mode = "partial"` с `preview.toolProgress = true` и `preview.commandText = "status"`.
   - Включены нативные статус-реакции: `messages.ackReactionScope = "direct"`, `messages.statusReactions.enabled = true`.
   - Выставлен `thinkingDefault = "medium"` и синхронизирован `~/.codex/config.toml` (`gpt-6.2-astra` / `medium`).
   - Выключены `commands.nativeSkills` и автопубликация меню (`channels.telegram.commands.native = false`, `commands.text = true`) — убрана простыня из ~85 команд, все текстовые команды (`/new`, `/stop`, `/think`, `/compact`, `/status`, `/help`, `/restart` для админов) работают.
4. **Разгрузка ВМ и отключение лишнего фона:**
   - Включён `plugins.allow` из **9** нужных плагинов вместо **44** (`amadeus-delivery`, `browser`, `codex`, `document-extract`, `file-transfer`, `google`, `openai`, `telegram`, `web-readability`).
   - Отключён автономный `skills.workshop.autonomous.mode = "off"` (остановлены фоновые context overflow на 350k токенов).
   - Отключён cron `Memory Dreaming` (`4ec20772-ad41-4873-8ecc-3c55c90051f1`), `session-memory` hook и `memory-core` (`plugins.slots.memory = "none"`, `memory.search.enabled = false`).
   - Удалён недоступный провайдер `lmstudio` (`172.26.160.1:1234`).

## Что сохранено без изменений
- 3 ноябрьских RAM-патча воркеров OpenClaw от `2026-11-07`.
- Побочные сервисы: `kaleido`, `kaleido-tunnel`, `secret-drop` (все `active`).
- Инфраструктура Amadeus: `amadeus-workspace`, `kurisu-relay`, `kurisu-tunnel` (все `active`).
- Все 42 существующие сессии `main` и репозитории друзей.

## Эффект и проверки
- `openclaw config validate`: **0 ошибок, 0 предупреждений**.
- Логи старта: `[gateway] ready`, `[telegram] [default] starting provider (@KurisuMakise17Bot)`, `isolated polling ingress started` — **0 ошибок и 0 конфликтов команд**.
- Количество активных плагинов сокращено с **44 до 9**; cron `Memory Dreaming` и фоновый `skill-workshop-review` остановлены; swap снизился с 156 MiB до 68 MiB.

## Точка отката (исходное состояние до Этапа 1)
`/home/nv1c56f5f39540/.openclaw/backups/stage1-20261130-030637`
