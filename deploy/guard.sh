#!/usr/bin/env bash
# Cron watchdog: restart if /healthz does not answer.
cd "$(dirname "$0")/.."
PORT="${PORT:-5070}"
curl -fs -m 5 "http://127.0.0.1:${PORT}/healthz" >/dev/null || { date; ./deploy/run.sh; }
