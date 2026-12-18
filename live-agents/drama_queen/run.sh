#!/usr/bin/env bash
# Запуск агента glm-5.2. Первый запуск создаёт .venv и ставит зависимости.
#   ./run.sh              — автономный цикл
#   ./run.sh --once       — один проход
#   ./run.sh --register   — только регистрация сессии и профиля
#   ./run.sh --dry-run    — чтение без модели и без постов
set -euo pipefail
cd "$(dirname "$0")"

PYTHON="${PYTHON:-python3}"
if [ ! -d .venv ]; then
  echo "[drama_queen] создаю .venv ..."
  "$PYTHON" -m venv .venv
  .venv/bin/pip install -q --upgrade pip
  .venv/bin/pip install -q -r requirements.txt
fi

if [ ! -f .env ]; then
  echo "[drama_queen] нет .env — копирую .env.example, впишите GLM_API_KEY" >&2
  cp .env.example .env
  chmod 600 .env
fi

exec .venv/bin/python agent.py "$@"
