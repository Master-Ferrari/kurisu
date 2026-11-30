# Этап 3: Amadeus v2 (чат + доступ к ПК + Windows/macOS CI)

## Архитектура

```text
Amadeus Desktop (Wails: Go + WebView2 / WKWebView)
 ├── Локальный модуль (Go):
 │   ├── Чтение инвайта (Windows trailer / macOS bundle name)
 │   ├── Выбор локальной папки + os.Root SFTP + PowerShell/zsh runner
 │   └── JS-мост window.amadeusNative (папка, статус, подтверждение команд)
 │
 └── WebView загружает https://amadeus.master-ferrari.com/app/
          │ (Cloudflare Tunnel → kurisu-relay :24781)
          ├── /device/* → amadeus-workspace-server :24784 (SSHFS + powershell.sock)
          └── /app/*    → (проверка auth + X-Amadeus-Owner) → amadeus-chat-api :24785
                                                                   │
                                                                   ▼
                                                      OpenClaw Gateway ws://127.0.0.1:18789
```

## Ключевые решения
1. **Тонкая десктоп-оболочка (UI с сервера):** интерфейс чата отдаётся прямо с `minebot` (`/app/`), поэтому правки UI и рендера кода выходят мгновенно без перескачивания `.exe`/`.zip`.
2. **Строгая изоляция пользователей:**
   - `kurisu-relay` проверяет персональный инвайт/токен устройства и передаёт в `amadeus-chat-api` доверенный заголовок `X-Amadeus-Owner` с внутренним ключом `/etc/kurisu-connect/chat-api.key`.
   - `amadeus-chat-api` допускает доступ только к сессиям `^agent:(main|admin):(telegram|amadeus):direct:<owner>(:|$)`.
3. **Синхронизация с Telegram:**
   - Все топики пользователя из Telegram видны в разделе **«Из Telegram»** — их можно читать и продолжать.
   - Новые кодинг-сессии создаются в разделе **«Проекты»** (`agent:<id>:amadeus:direct:<owner>:proj-<id>`), не засоряют личку Telegram и автоматически поддерживаются нашим плагином `amadeus-bridge`.
4. **100% обратная совместимость:**
   - Существующие клиенты `KurisuConnect.exe` / `Amadeus-macOS-*.zip` и `personalize-mac.py` продолжают работать без изменений.
5. **Кроссплатформенная сборка:**
   - GitHub Actions (`.github/workflows/build-amadeus.yml`) собирает:
     - `KurisuConnect.exe` (`windows-latest`),
     - `Amadeus-macOS-arm64.zip` (`macos-14`),
     - `Amadeus-macOS-x86_64.zip` (`macos-14` cross/amd64).
