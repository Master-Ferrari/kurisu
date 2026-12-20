# Amadeus Hub

Для раздачи установщика Core после успешной сборки Amadeus Core Docker обновите файл на хосте Hub из того же коммита. Из корня checkout выполните

```sh
install -d -m 755 "$RELEASES/core"
install -m 644 services/amadeus-core/install.sh "$RELEASES/core/install.sh.new"
mv "$RELEASES/core/install.sh.new" "$RELEASES/core/install.sh"
```

Контейнер отдаёт только /core/install.sh из этого каталога. Сам установщик получает номер сборки, ревизию и контрольные суммы из ветки amadeus-core-releases.

Публикация из корня чистого checkout на Linux с Node 24. Закрытый ключ хранится вне образа и каталога публикации. Создайте его один раз через openssl genpkey -algorithm ed25519 в защищённой папке. Передайте публичный ключ Core по независимому каналу.

```sh
openssl pkey -in "$KEY" -pubout -outform DER | base64 -w0
node services/amadeus-hub/publish.mjs "$KEY" "$RELEASES" services/amadeus-chat-api "$DIST" services/amadeus-hub/catalog.json
docker build -t amadeus-hub services/amadeus-hub
docker run -d --name amadeus-hub --restart unless-stopped -p 127.0.0.1:24880:8080 -v "$RELEASES:/releases:ro" amadeus-hub
```

DIST содержит пять файлов из CI. Список имён задан в publish.mjs. В catalog.json можно указать пакеты plugin и client с путём относительно каталога. Используйте проверенные артефакты. Публичного API загрузки нет. Для каждого веб-релиза повышайте WEB_VERSION. После публикации индекс /v1/index.json заменяется атомарно. Оставляйте предыдущие объекты для клиентов с закэшированным индексом.

Core опрашивает индекс раз в 15 минут, проверяет подпись Ed25519 и SHA-256 файлов. Архив веба содержит сжатую gzip JSON-карту путей и base64. Нативные файлы и пакеты кэшируются по первому запросу. Для авторизованных клиентов доступны GET /app/api/hub/catalog, GET /app/api/hub/<sha256> и /app/api/desktop-installer?platform=windows|darwin-arm64|darwin-x64|android|ios. Установка пакетов из глобального каталога в сеть выполняется отдельно.
