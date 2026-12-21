# Amadeus Webpage

Минимальная публичная страница Amadeus на движке **FrameMono** (с ASCII-логотипом из экрана приветствия).

## Сборка

```bash
node services/amadeus-webpage/build.mjs
```

Скрипт собирает статику в `services/amadeus-webpage/dist/`:
- `index.html`, `robots.txt`
- `site-assets/` (скрипт страницы, иконка, копия `framemono/` и `modules/constants.js`)

Префикс `site-assets/` содержит дефис в первом сегменте, поэтому гарантированно не пересекается с путями пользовательских страниц `/<username>/<pagename>`.

## Публикация

GitHub Actions workflow `.github/workflows/deploy-amadeus-webpage.yml` автоматически собирает `dist/` и публикует его в GitHub Pages репозитория `Master-Ferrari/kurisu` (`https://master-ferrari.github.io/kurisu/`).

## Проброс на `amadeus.master-ferrari.com/` + GoatCounter

1. В Cloudflare создайте Worker из [`cloudflare-worker.js`](cloudflare-worker.js).
2. Привяжите Worker **только** к маршрутам лендинга (чтобы `/app/*`, `/device/*`, `/snapshots/*` и `/<user>/<page>` шли мимо Worker напрямую в туннель):
   - `amadeus.master-ferrari.com/`
   - `amadeus.master-ferrari.com/site-assets/*`
   - `amadeus.master-ferrari.com/robots.txt`
   - `amadeus.master-ferrari.com/favicon.ico`
   - `amadeus.master-ferrari.com/favicon.svg`
3. В переменных Worker задайте (для аналитики GoatCounter на `minebot`):
   - `GOATCOUNTER_URL` — адрес туннеля до GoatCounter (например `https://stats.master-ferrari.com`)
   - `GOATCOUNTER_TOKEN` — API-токен GoatCounter с правом `count`
