# Amadeus Workspace · Docker / Podman

Контейнер-спутник `amadeus-workspace` для облачных и серверных рабочих сред Amadeus без Docker-in-Docker и без отдельных контейнеров на каждый проект. Внутри одного контейнера у каждого пользователя сохраняются постоянный `$HOME` (`/users/<owner>/home`) и дерево проектов (`/users/<owner>/projects/<project>`), а выполнение команд и интерактивных терминалов изолируется на уровне пространств имён Linux через `bubblewrap` (`bwrap`).

```bash
bash <(curl -fsSL https://amadeus-hub.master-ferrari.com/workspace/install.sh)
```

Установщик автоматически определяет доступный рантайм (`docker` или `podman`, либо явно через `ENGINE=docker` / `ENGINE=podman`), сохраняет конфигурацию в `~/.amadeus-workspace` (`AMADEUS_WORKSPACE_DIR`), проверяет профиль AppArmor `amadeus-workspace` и загружает проверенный образ `ghcr.io/master-ferrari/amadeus-workspace` (с автоматическим откатом на архив из GitHub Releases с проверкой SHA-256).

После запуска выбери `1`, вставь ссылку-приглашение вида `https://.../#ws_...` из админки Core и закрой меню через `0`:

```bash
bash ~/.amadeus-workspace/amadeus          # интерактивное меню
bash ~/.amadeus-workspace/amadeus status   # статус контейнера и связи с core
bash ~/.amadeus-workspace/amadeus logs     # логи контейнера
bash ~/.amadeus-workspace/amadeus start
bash ~/.amadeus-workspace/amadeus stop
bash ~/.amadeus-workspace/amadeus restart
```

## Архитектура безопасности

- Один контейнер `amadeus-workspace` с `--read-only` корневой ФС и одним постоянным томом `amadeus-workspace_data` (`/data`).
- Никакого доступа к `docker.sock`, никакого `--privileged` и `CAP_SYS_ADMIN` (`--cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL`, `no-new-privileges:true`, профили `seccomp.json` и `apparmor` на базе [Moby profiles](LICENSE.moby)).
- Разделение привилегий между системными пользователями:
  - `wslink` владеет `/identity` (`0700`, `/identity/workspace.json`) и поддерживает исходящий канал к Core (`/app/workspace/v1/{pair,connect,data}`).
  - `worker` не имеет доступа к `/identity`, владеет `/users` (`0700`) и запускает пользовательские команды и PTY строго внутри `bwrap` (`--unshare-user --unshare-pid --die-with-parent`), где `/identity`, `/channel`, `/users`, `/data` и процессы супервизора полностью скрыты.
- Подписанные Ed25519-обновления кода через Amadeus Hub с пробным запуском (`trial`) и автоматическим откатом при сбое регистрации.
