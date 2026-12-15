# Amadeus Node · Docker

```bash
git clone https://github.com/Master-Ferrari/kurisu.git
cd kurisu/services/amadeus-node/docker
bash amadeus
```

Войди в agy или codex, можно в оба. Выбери `3` и вставь ссылку из админки. После появления «в сети» закрой меню через `0`. Для повторного входа запусти `bash amadeus`.

Общий доступ требует непривилегированных пространств имён Linux для bubblewrap внутри `engine`. Без них новая нода работает только для владельца. Если изоляция пропадёт позже, запуск заблокируется.
