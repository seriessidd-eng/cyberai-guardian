#!/usr/bin/env bash
# Install CYBERAI Guardian on this host as a pair of systemd services.
#
#   sudo bash scripts/deploy.sh
#
# It clones/updates the repo into /opt/cyberai-guardian, creates the
# `cyberai` service user, runs scripts/setup.sh, installs the systemd units
# and starts both services.
#
# Idempotent: safe to re-run after a git pull.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${CYBERAI_INSTALL_DIR:-/opt/cyberai-guardian}"
SERVICE_USER="${CYBERAI_SERVICE_USER:-cyberai}"
REPO_URL="${CYBERAI_REPO_URL:-https://github.com/seriessidd-eng/cyberai-guardian.git}"

say()  { printf '\033[1;35m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo bash scripts/deploy.sh)"

# --- service user -----------------------------------------------------------
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  say "creating service user $SERVICE_USER"
  useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

# --- source tree ------------------------------------------------------------
if [ -d "$INSTALL_DIR/.git" ]; then
  say "updating $INSTALL_DIR"
  git -C "$INSTALL_DIR" pull --ff-only
else
  say "cloning into $INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

# --- setup (deps, livekit binary, local keys) -------------------------------
say "running setup"
bash "$INSTALL_DIR/scripts/setup.sh"

# --- permissions ------------------------------------------------------------
chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
chmod 600 "$INSTALL_DIR/.run/access-token.txt" 2>/dev/null || true
chmod 600 "$INSTALL_DIR/.run/livekit/keys.env" 2>/dev/null || true

# --- systemd ----------------------------------------------------------------
say "installing systemd units"
cp "$INSTALL_DIR/deploy/cyberai-guardian-livekit.service" /etc/systemd/system/
cp "$INSTALL_DIR/deploy/cyberai-guardian.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cyberai-guardian-livekit.service
systemctl enable --now cyberai-guardian.service

sleep 4
say "service status"
systemctl --no-pager --lines=0 status cyberai-guardian-livekit.service cyberai-guardian.service || true

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
TOKEN_FILE="$INSTALL_DIR/.run/access-token.txt"

cat <<EOF

$(say "deployed")

Guardian:   http://${HOST_IP:-<host-ip>}:4180
LiveKit:    ws://${HOST_IP:-<host-ip>}:7880
Access token file: ${TOKEN_FILE}
  (read it with: sudo cat ${TOKEN_FILE})

Install the phone app:
  https://github.com/seriessidd-eng/cyberai-guardian-android/releases
  -> download CYBERAI-Guardian.apk
  -> open it on the phone
  -> in the app's settings set the server URL to http://${HOST_IP:-<host-ip>}:4180
     and paste the access token above.
EOF
