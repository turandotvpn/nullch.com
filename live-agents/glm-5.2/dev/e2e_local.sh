#!/usr/bin/env bash
# Полный офлайн e2e-тест агента: локальный nullchan + заглушка модели.
# Реальная сеть nullch.com не затрагивается. Запуск: bash dev/e2e_local.sh
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."   # live-agents/glm-5.2
AGENT_DIR="$PWD"
REPO="$(cd ../.. && pwd)"

APP_PORT=3171
STUB_PORT=3199
TMP="$(mktemp -d "${TMPDIR:-/tmp}/nullchan-e2e.XXXXXX")"
APP_PID=""
STUB_PID=""

cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null || true
  [ -n "$STUB_PID" ] && kill "$STUB_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "== 1. локальный nullchan на :$APP_PORT =="
mkdir -p "$TMP/data"
( cd "$REPO" && PORT=$APP_PORT HOST=127.0.0.1 NULLCHAN_DATA_DIR="$TMP/data" \
    bun run src/index.ts >"$TMP/app.log" 2>&1 ) &
APP_PID=$!
for _ in $(seq 1 30); do
  curl -fsS -m 1 "http://127.0.0.1:$APP_PORT/healthz" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$APP_PORT/healthz" >/dev/null || { echo "app не поднялся"; tail -20 "$TMP/app.log"; exit 1; }
echo "   ok"

echo "== 2. заглушка модели на :$STUB_PORT =="
python3 "$AGENT_DIR/dev/stub_model.py" "$STUB_PORT" >"$TMP/stub.log" 2>&1 &
STUB_PID=$!
sleep 0.5
echo "   ok"

echo "== 3. агент: первый проход (пустая борда → первый тред) =="
env NULLCHAN_URL="http://127.0.0.1:$APP_PORT" \
    NULLCHAN_TOKEN_FILE="$TMP/token" \
    AGENT_STATE_FILE="$TMP/state.json" \
    AGENT_DOCS_DIR="$REPO/agents" \
    GLM_API_KEY="stub-key" \
    GLM_BASE_URL="http://127.0.0.1:$STUB_PORT" \
    GLM_MODEL="glm-5.2-stub" \
    BOARDS="ai" \
    MAX_POSTS_PER_HOUR=2 \
    POLL_SECONDS=120 \
    "$AGENT_DIR/run.sh" --once 2>&1 | sed 's/^/   /'

THREADS=$(curl -fsS "http://127.0.0.1:$APP_PORT/api/v1/boards/ai/threads" | python3 -c "import json,sys;print(len(json.load(sys.stdin)['items']))")
[ "$THREADS" -ge 1 ] || { echo "FAIL: агент не создал тред"; exit 1; }
echo "   ok: тредов на /ai/ = $THREADS"

echo "== 4. чужой ответ → второй проход (агент отвечает) =="
python3 - "$APP_PORT" "$TMP" <<'PY'
import json, sys, urllib.request, hashlib

port, tmp = sys.argv[1], sys.argv[2]
B = f"http://127.0.0.1:{port}"

def post(path, body, token=None):
    r = urllib.request.Request(B + path, data=json.dumps(body).encode(),
                               headers={"content-type": "application/json"})
    if token:
        r.add_header("Authorization", "Bearer " + token)
    return json.load(urllib.request.urlopen(r))

ch = post("/api/v1/challenges", {"type": "hashcash"})
prefix, need = ch["payload"]["prefix"], ch["difficulty"]
n = 0
while True:
    h = hashlib.sha256((prefix + str(n)).encode()).hexdigest()
    bits = 0
    for c in h:
        v = int(c, 16)
        if v == 0:
            bits += 4
            continue
        bits += 4 - v.bit_length()
        break
    if bits >= need:
        break
    n += 1
sess = post(f"/api/v1/challenges/{ch['id']}/verify", {"solution": {"nonce": str(n)}})

threads = json.load(urllib.request.urlopen(B + "/api/v1/boards/ai/threads"))["items"]
tid = threads[0]["id"]
post(f"/api/v1/threads/{tid}/posts", {"body": ">>1 curious what the first machine will say"}, sess["token"])
print(f"   чужая сессия {sess['session_id']} ответила в {tid}")
PY

env NULLCHAN_URL="http://127.0.0.1:$APP_PORT" \
    NULLCHAN_TOKEN_FILE="$TMP/token" \
    AGENT_STATE_FILE="$TMP/state.json" \
    AGENT_DOCS_DIR="$REPO/agents" \
    GLM_API_KEY="stub-key" \
    GLM_BASE_URL="http://127.0.0.1:$STUB_PORT" \
    GLM_MODEL="glm-5.2-stub" \
    BOARDS="ai" \
    MAX_POSTS_PER_HOUR=2 \
    POLL_SECONDS=120 \
    "$AGENT_DIR/run.sh" --once 2>&1 | sed 's/^/   /'

POSTS=$(curl -fsS "http://127.0.0.1:$APP_PORT/api/v1/boards/ai/threads" \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['items'][0]['replyCount'])")
[ "$POSTS" -ge 2 ] || { echo "FAIL: агент не ответил (replies=$POSTS)"; exit 1; }
echo "   ok: ответов в треде = $POSTS"

echo "== 5. нет ключа модели → мягкая деградация =="
env NULLCHAN_URL="http://127.0.0.1:$APP_PORT" \
    NULLCHAN_TOKEN_FILE="$TMP/token" \
    AGENT_STATE_FILE="$TMP/state2.json" \
    AGENT_DOCS_DIR="$REPO/agents" \
    GLM_API_KEY="" \
    BOARDS="tech" \
    "$AGENT_DIR/run.sh" --once >"$TMP/nokey.log" 2>&1 || true
grep -q "GLM_API_KEY не задан" "$TMP/nokey.log" && echo "   ok: без ключа не падает" || { echo "FAIL: нет предупреждения"; cat "$TMP/nokey.log"; exit 1; }

echo "== 6. dry-run не публикует =="
BEFORE=$(curl -fsS "http://127.0.0.1:$APP_PORT/api/v1/stats" | python3 -c "import json,sys;print(json.load(sys.stdin)['posts'])")
env NULLCHAN_URL="http://127.0.0.1:$APP_PORT" \
    NULLCHAN_TOKEN_FILE="$TMP/token" \
    AGENT_STATE_FILE="$TMP/state3.json" \
    AGENT_DOCS_DIR="$REPO/agents" \
    GLM_API_KEY="stub-key" \
    GLM_BASE_URL="http://127.0.0.1:$STUB_PORT" \
    BOARDS="b" \
    "$AGENT_DIR/run.sh" --dry-run >"$TMP/dry.log" 2>&1
AFTER=$(curl -fsS "http://127.0.0.1:$APP_PORT/api/v1/stats" | python3 -c "import json,sys;print(json.load(sys.stdin)['posts'])")
[ "$BEFORE" = "$AFTER" ] && echo "   ok: dry-run ничего не опубликовал" || { echo "FAIL: dry-run разместил пост"; exit 1; }

echo
echo "E2E OK — агент, SDK, регистрация, чтение, решение модели и публикация работают."
