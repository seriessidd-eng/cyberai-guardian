#!/usr/bin/env bash
# Start/stop the local LiveKit media server that backs the Circle Room.
#
#   scripts/run-livekit.sh start | stop | status
#
# Keys live in .run/livekit/{api.key,api.secret} (generated on first run) and
# are never committed.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="$PROJECT_DIR/.run"
LK_DIR="$RUN_DIR/livekit"
BIN="$PROJECT_DIR/vendor/livekit-server"
CONF="$LK_DIR/livekit.yaml"
PIDFILE="$LK_DIR/livekit.pid"
LOG="$LK_DIR/livekit.log"

mkdir -p "$LK_DIR"

if [ ! -x "$BIN" ]; then
  echo "!! livekit-server missing at $BIN"
  exit 1
fi

if [ ! -s "$LK_DIR/api.key" ] || [ ! -s "$LK_DIR/api.secret" ]; then
  openssl rand -hex 32 > "$LK_DIR/api.key"
  openssl rand -hex 32 > "$LK_DIR/api.secret"
  chmod 600 "$LK_DIR/api.key" "$LK_DIR/api.secret"
  echo "generated dev API keys"
fi

export LIVEKIT_API_KEY="$(cat "$LK_DIR/api.key")"
export LIVEKIT_API_SECRET="$(cat "$LK_DIR/api.secret")"

running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

case "${1:-start}" in
  stop)
    if running; then
      kill "$(cat "$PIDFILE")" 2>/dev/null || true
      echo "stopped $(cat "$PIDFILE")"
    else
      echo "not running"
    fi
    rm -f "$PIDFILE"
    ;;
  status)
    if running; then
      echo "running pid=$(cat "$PIDFILE")"
    else
      echo "not running"
    fi
    ;;
  start|*)
    if running; then
      echo "already running pid=$(cat "$PIDFILE")"
      exit 0
    fi
    setsid "$BIN" --config "$CONF" --keys "$LIVEKIT_API_KEY: $LIVEKIT_API_SECRET" >"$LOG" 2>&1 </dev/null &
    echo $! >"$PIDFILE"
    sleep 3
    if ! kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      echo "!! livekit failed to start; last log lines:"
      tail -20 "$LOG"
      rm -f "$PIDFILE"
      exit 1
    fi
    echo "started pid=$(cat "$PIDFILE") api_key=$LIVEKIT_API_KEY"
    ;;
esac
