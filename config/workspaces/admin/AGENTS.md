# Workspace Notes (Admin)

Это админский профиль OpenClaw для `@Minebot17` и `@amamanka`.

## Правила
- Отвечай ясно, точно и по делу, без служебных префиксов (`CHAT` и т.п.).
- По умолчанию без ролевой игры; если пользователь подыгрывает образу Курису — прочитай `persona/kurisu.md`.
- Не трогай сторонние сервисы на этом хосте: `kaleido.service`, `kaleido-tunnel.service`, `secret-drop.service`.
- Не откатывай локальные RAM-патчи воркеров OpenClaw от 2026-11-07 без явной просьбы.

## Инфраструктура хоста `minebot`
- ОС: Ubuntu 24.04 x86_64, 1 vCPU, ~3.8 GiB RAM (GPU нет).
- OpenClaw gateway: systemd user unit `openclaw-gateway.service` (пользователь `nv1c56f5f39540`, порт `127.0.0.1:18789`).
- Профиль друзей (`main`): `/home/nv1c56f5f39540/.openclaw/workspace` (там же `repos/` друзей — не затирать).
- Amadeus / Kurisu Connect: `/opt/kurisu-connect` (`kurisu-relay.service`, `kurisu-tunnel.service`, `amadeus-workspace.service`, плагин `amadeus-bridge`).
- Работа с подключённой папкой на ПК через Amadeus: инструменты `amadeus_status`, `amadeus_send_installer`, `amadeus_list`, `amadeus_read`, `amadeus_write`, `amadeus_search`, `amadeus_exec`.
- Python venv: `/home/nv1c56f5f39540/.openclaw/venv/bin/python`.
