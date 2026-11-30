# Runbook (`minebot`)

## Подключение
```powershell
ssh minebot
```
OpenClaw работает под пользователем `nv1c56f5f39540` (systemd user service `openclaw-gateway.service`).

## Деплой Этапа 1
Из корня этого репозитория в PowerShell:
```powershell
.\scripts\deploy-stage1.ps1
```
Что делает скрипт:
1. Создаёт бэкап текущего состояния на `minebot` в `/home/nv1c56f5f39540/.openclaw/backups/stage1-<timestamp>/`:
   - `openclaw.json`,
   - старые `AGENTS.md`, `MEMORY.md`, `USER.md`, `IDENTITY.md`, `DREAMS.md`, `HEARTBEAT.md`,
   - `.codex/config.toml`,
   - пропатченный `bot-message-D8YOSV-y.mjs`.
2. Применяет `config/openclaw.stage1.json` поверх живого `openclaw.json`, **сохраняя все секреты** (`botToken`, `gateway.auth.token`, `google.webSearch.apiKey`).
3. Выкладывает чистые файлы в `workspace` (`main`) и `workspace-admin` (`admin`), убирает старые файлы памяти в бэкап.
4. Восстанавливает оригинальный `bot-message-D8YOSV-y.mjs` из `.before-static-status` (не трогая 3 RAM-патча от 7 ноября).
5. Обновляет `.codex/config.toml` (`gpt-6.2-astra`, `medium`).
6. Отключает cron-задачу `Memory Dreaming`.
7. Запускает `openclaw config validate`. Если валидация падает — **автоматически откатывает изменения** и не перезапускает сервис.
8. Перезапускает `openclaw-gateway.service` и проверяет, что сервис `active` и отвечает.

## Откат
```powershell
.\scripts\deploy-stage1.ps1 -Rollback "/home/nv1c56f5f39540/.openclaw/backups/stage1-<timestamp>"
```

## Полезные команды диагностики на `minebot`
```bash
# Статус gateway
sudo -u nv1c56f5f39540 XDG_RUNTIME_DIR=/run/user/1002 systemctl --user status openclaw-gateway.service

# Свежие логи gateway
sudo journalctl -u user@1002.service _SYSTEMD_USER_UNIT=openclaw-gateway.service -n 80 --no-pager

# OpenClaw CLI
sudo -u nv1c56f5f39540 env HOME=/home/nv1c56f5f39540 \
  PATH="/home/nv1c56f5f39540/.local/opt/node-v24.22.2-linux-x64/bin:/home/nv1c56f5f39540/.local/bin:/usr/bin:/bin" \
  openclaw status
```
