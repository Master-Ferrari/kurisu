# Amadeus Agent Rules

## Всегда увеличивать версию Amadeus Desktop при правках
При любых правках в `apps/amadeus-desktop/` **обязательно** увеличивать semver-версию десктопного клиента (иначе у пользователей не появится кнопка `(обновить)` в заголовке окна):

1. Перед пушем правок в `apps/amadeus-desktop/` поднять версию в обоих файлах:
   - `apps/amadeus-desktop/app.go` (`const appVersion = "X.Y.Z"`)
   - `apps/amadeus-desktop/wails.json` (`"productVersion": "X.Y.Z"`)
2. Запушить в `main` и дождаться зелёной сборки `.github/workflows/build-amadeus.yml`.
3. Выложить собранные артефакты (`KurisuConnect.exe`, `Amadeus-macOS-arm64.dmg`, `Amadeus-macOS-x86_64.dmg`) на `minebot` в `/opt/kurisu-connect/dist/`.
4. Обновить `DESKTOP_LATEST_VERSION` до `"X.Y.Z"` в `services/amadeus-chat-api/public/modules/desktop-release.js`, горячо выложить файл на `minebot` (`/home/nv1c56f5f39540/.local/share/amadeus-chat-api/public/modules/desktop-release.js`), закоммитить и запушить.
