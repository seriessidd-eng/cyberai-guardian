#!/usr/bin/env bash
# Start the CYBERAI Guardian bridge server detached, so it survives the
# OpenClaw Gateway restarting (the phone needs the server up continuously).
#
# Usage:
#   scripts/run-server.sh          # start if not running
#   scripts/run-server.sh stop     # stop
#   scripts/run-server.sh status   # status
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$PROJECT_DIR/.run"
LOG="$RUN_DIR/server.log"
PIDFILE="$RUN_DIR/server.pid"
mkdir -p "$RUN_DIR"

export CYBERAI_GUARDIAN_HOST="${CYBERAI_GUARDIAN_HOST:-0.0.0.0}"

running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

# Adopt an already-listening instance (e.g. started by hand) so start/stop
# never orphans a server or fights it for the port.
adopt_existing() {
  local pid
  pid="$(pgrep -f 'node server/server.mjs' | head -1 || true)"
  if [ -n "$pid" ]; then
    echo "$pid" >"$PIDFILE"
    return 0
  fi
  return 1
}

case "${1:-start}" in
  stop)
    adopt_existing || true
    if running; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
      echo "stopped $(cat "$PIDFILE")"
    else
      echo "not running"
    fi
    rm -f "$PIDFILE"
    ;;
  status)
    adopt_existing || true
    if running; then
      echo "running pid=$(cat "$PIDFILE")"
      curl -s -m 5 http://127.0.0.1:4180/api/ping || true
      echo
    else
      echo "not running"
    fi
    ;;
  start|*)
    adopt_existing || true
    if running; then
      echo "already running pid=$(cat "$PIDFILE")"
      exit 0
    fi
    cd "$PROJECT_DIR"
    setsid node server/server.mjs >"$LOG" 2>&1 </dev/null &
    echo $! >"$PIDFILE"
    sleep 3
    if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      echo "!! server failed to start; last log lines:"
      tail -20 "$LOG"
      rm -f "$PIDFILE"
      exit 1
    fi
    echo "started pid=$(cat "$PIDFILE")"
    curl -s -m 5 http://127.0.0.1:4180/api/ping || true
    echo
    ;;
esac
