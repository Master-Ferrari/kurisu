# Kurisu (`minebot`)

Операционный репозиторий для настройки, документации и развития Telegram-бота `@KurisuMakise17Bot` на базе OpenClaw + Codex и десктопного клиента **Amadeus** на ВМ `minebot`.

> **Важно:** в этот репозиторий **никогда** не попадают токены, API-ключи и личные переписки. Секреты живут только на `minebot` и автоматически сохраняются при деплое из живого конфига.

## Что крутится на `minebot`
- **OpenClaw Gateway** (`openclaw-gateway.service`, user `nv1c56f5f39540`, порт `127.0.0.1:18789`) + **Codex app-server** (`openai/gpt-6.2-astra`).
- **Amadeus / Kurisu Connect** (`/opt/kurisu-connect`): `kurisu-relay.service`, `kurisu-tunnel.service`, `amadeus-workspace.service`, OpenClaw-плагин `amadeus-delivery`.
- **Побочные сервисы (не трогать в рамках этого проекта):** `kaleido.service`, `kaleido-tunnel.service`, `secret-drop.service`.

## Структура репозитория
- `docs/audit-2026-11-29.md` — снимок исходного состояния ВМ до перестройки.
- `docs/architecture.md` — целевая архитектура (профили `admin`/`main`, UX в Telegram, дорожная карта Amadeus v2).
- `docs/stage1-report-2026-11-30.md` — отчёт по Этапу 1.
- `docs/stage2-amadeus-bridge.md` — спецификация моста `amadeus-bridge` (Этап 2).
- `docs/runbook.md` — инструкции по деплою, откату и диагностике.
- `config/openclaw.stage1.json` — декларативный конфиг OpenClaw (без секретов).
- `config/workspaces/main/` — workspace-инструкции для профиля друзей (`main`) + отложенная персона `persona/kurisu.md`.
- `config/workspaces/admin/` — workspace-инструкции для профиля админов (`admin`).
- `plugins/amadeus-bridge/` — OpenClaw-плагин (6 user-scoped инструментов для подключённой папки Amadeus + автотесты).
- `scripts/deploy-stage1.ps1` и `scripts/apply-stage1-remote.py` — идемпотентный деплой с автотестами, автобэкапом, валидацией и откатом.

## Принцип работы
Никаких нефиксированных правок «на живую» на сервере. Любое изменение:
1. Вносится в этот репозиторий и документируется.
2. Применяется через скрипт деплоя с автоматическим бэкапом и `openclaw config validate`.
3. Проверяется по логам и коммитится в Git.
