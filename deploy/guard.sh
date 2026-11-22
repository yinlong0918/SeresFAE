#!/usr/bin/env bash
# Cron watchdog: restart if /healthz does not answer.
cd "$(dirname "$0")/.."
PORT="${PORT:-5070}"
SCHEME=http
[ -f cert.pem ] && [ -f key.pem ] && SCHEME=https
curl -fsk -m 5 "${SCHEME}://127.0.0.1:${PORT}/healthz" >/dev/null || { date; ./deploy/run.sh; }
