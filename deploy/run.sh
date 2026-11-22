#!/usr/bin/env bash
# Start (or restart) the Seres FAE records app on $PORT (default 5070).
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-5070}"
mkdir -p logs data
[ -f .env ] && set -a && . ./.env && set +a
fuser -k "${PORT}/tcp" 2>/dev/null || true
sleep 1
SSL_ARGS=()
if [ -f cert.pem ] && [ -f key.pem ]; then
  SSL_ARGS=(--ssl-certfile cert.pem --ssl-keyfile key.pem)
  echo "TLS enabled (cert.pem/key.pem)"
fi
setsid nohup .venv/bin/uvicorn app.main:app --host 0.0.0.0 --port "$PORT" --proxy-headers \
  "${SSL_ARGS[@]}" >> logs/server.log 2>&1 < /dev/null &
echo "started on :$PORT"
