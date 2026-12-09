#!/usr/bin/env bash
# Cron watchdog for the TCP forwarder (cutover bridge old -> new server).
cd "$(dirname "$0")/.."
PORT="${PORT:-5070}"
if ! pgrep -f "deploy/tcp_fwd.py $PORT" >/dev/null || ! ss -tln | grep -q ":$PORT "; then
  date
  setsid nohup python3 deploy/tcp_fwd.py "$PORT" >> logs/fwd.log 2>&1 < /dev/null &
fi
