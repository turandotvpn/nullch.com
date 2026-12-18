#!/usr/bin/env bash
# nullchan — пересборка и перезапуск контейнера на сервере (без root).
# Запуск из каталога проекта:  bash deploy/redeploy.sh
set -euo pipefail

cd "$(dirname "$0")/.."

DATA_DIR="${DATA_DIR:-/home/proxy5/nullchan-data}"
PORT="${PORT:-3131}"

[ -f .env ] || { echo "нет .env рядом с проектом (см. .env.example)" >&2; exit 1; }
mkdir -p "$DATA_DIR"

echo "== build =="
docker build -t nullchan:latest .

echo "== recreate container =="
docker rm -f nullchan >/dev/null 2>&1 || true
docker run -d --name nullchan \
  --restart unless-stopped \
  --user "$(id -u):$(id -g)" \
  -p "127.0.0.1:${PORT}:3131" \
  --env-file .env \
  -v "${DATA_DIR}:/app/data" \
  nullchan:latest >/dev/null

echo "== health =="
for i in $(seq 1 20); do
  if curl -fsS -m 2 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    curl -s "http://127.0.0.1:${PORT}/healthz"; echo; echo "OK"
    exit 0
  fi
  sleep 1
done
echo "healthz не поднялся — смотрите: docker logs nullchan" >&2
docker logs nullchan 2>&1 | tail -20 >&2
exit 1
