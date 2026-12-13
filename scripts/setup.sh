#!/usr/bin/env bash
# One-command bootstrap for the CYBERAI Guardian server.
#
#   bash scripts/setup.sh
#
# It prepares everything a fresh clone needs:
#   1. npm install            (livekit-client)
#   2. downloads the LiveKit server binary (verified against the release
#      checksums) into vendor/livekit-server
#   3. vendors the LiveKit browser client into public/vendor/
#   4. generates a local dev LiveKit key pair and the Guardian access token
#   5. writes the LiveKit config
#
# NOTHING SECRET IS DOWNLOADED OR COMMITTED. Every key is generated on this
# machine, in .run/ (mode 0600), and .run/ is gitignored.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"

LIVEKIT_VERSION="${LIVEKIT_VERSION:-1.14.0}"
RUN_DIR="$PROJECT_DIR/.run"
LK_DIR="$RUN_DIR/livekit"
BIN_DIR="$PROJECT_DIR/vendor"
BIN="$BIN_DIR/livekit-server"
CONF="$LK_DIR/livekit.yaml"
PUB_VENDOR="$PROJECT_DIR/public/vendor"

say() { printf '\033[1;35m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

# --- 0. sanity --------------------------------------------------------------
command -v node >/dev/null 2>&1 || die "node not found (need Node 20+)"
command -v npm  >/dev/null 2>&1 || die "npm not found"
command -v curl >/dev/null 2>&1 || die "curl not found"
command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 \
  || die "need sha256sum or shasum"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "node $NODE_MAJOR is too old (need 20+)"
say "node $(node -v), npm $(npm -v)"

mkdir -p "$RUN_DIR" "$LK_DIR" "$BIN_DIR" "$PUB_VENDOR"
chmod 700 "$RUN_DIR" "$LK_DIR"

# --- 1. npm dependencies ----------------------------------------------------
if [ -f package.json ]; then
  say "installing npm dependencies"
  npm install --no-audit --no-fund
else
  warn "no package.json — skipping npm install"
fi

# --- 2. LiveKit server binary ----------------------------------------------
detect_platform() {
  local os arch
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$os" in
    linux) os=linux ;;
    darwin) os=darwin ;;
    *) die "unsupported OS: $os" ;;
  esac
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    armv7l|armv7) arch=armv7 ;;
    *) die "unsupported arch: $arch" ;;
  esac
  printf '%s_%s' "$os" "$arch"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

if [ -x "$BIN" ]; then
  say "livekit-server already present: $("$BIN" --version 2>&1 | head -1)"
else
  PLATFORM="$(detect_platform)"
  ASSET="livekit_${LIVEKIT_VERSION}_${PLATFORM}.tar.gz"
  BASE="https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}"
  TARBALL="$RUN_DIR/$ASSET"
  say "downloading $ASSET"
  curl -fsSL "$BASE/$ASSET" -o "$TARBALL"

  # Verify against the published checksum before using the binary.
  EXPECTED=""
  if curl -fsSL "$BASE/checksums.txt" -o "$RUN_DIR/checksums.txt" 2>/dev/null; then
    EXPECTED="$(awk -v f="$ASSET" '$2 == f {print $1}' "$RUN_DIR/checksums.txt")"
  fi
  if [ -n "$EXPECTED" ]; then
    ACTUAL="$(sha256_of "$TARBALL")"
    [ "$EXPECTED" = "$ACTUAL" ] || die "checksum mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)"
    say "checksum verified: $ACTUAL"
  else
    warn "no published checksum found for $ASSET — continuing unverified"
  fi

  tar xzf "$TARBALL" -C "$RUN_DIR"
  mv "$RUN_DIR/livekit-server" "$BIN"
  chmod +x "$BIN"
  rm -f "$TARBALL"
  say "installed: $("$BIN" --version 2>&1 | head -1)"
fi

# --- 3. LiveKit browser client ---------------------------------------------
CLIENT_ESM="$PUB_VENDOR/livekit-client.esm.mjs"
if [ -s "$CLIENT_ESM" ]; then
  say "browser client already vendored ($(wc -c <"$CLIENT_ESM") bytes)"
elif [ -f node_modules/livekit-client/dist/livekit-client.esm.mjs ]; then
  say "vendoring livekit-client from node_modules"
  cp node_modules/livekit-client/dist/livekit-client.esm.mjs "$CLIENT_ESM"
else
  say "vendoring livekit-client from the npm registry"
  TMPD="$RUN_DIR/lkclient"
  rm -rf "$TMPD"; mkdir -p "$TMPD"
  ( cd "$TMPD" && npm pack livekit-client@2.26.3 >/dev/null )
  tar xzf "$TMPD"/livekit-client-*.tgz -C "$TMPD"
  cp "$TMPD/package/dist/livekit-client.esm.mjs" "$CLIENT_ESM"
  rm -rf "$TMPD"
fi
[ -s "$CLIENT_ESM" ] || die "failed to vendor livekit-client"
say "browser client: $(wc -c <"$CLIENT_ESM") bytes"

# --- 4. local dev keys (generated here, never downloaded) -------------------
if [ ! -s "$LK_DIR/api.key" ] || [ ! -s "$LK_DIR/api.secret" ]; then
  say "generating a local LiveKit dev key pair"
  openssl rand -hex 32 > "$LK_DIR/api.key"
  openssl rand -hex 32 > "$LK_DIR/api.secret"
  chmod 600 "$LK_DIR/api.key" "$LK_DIR/api.secret"
else
  say "reusing existing LiveKit dev keys"
fi

# --- 5. LiveKit config + key env file --------------------------------------
if [ ! -s "$CONF" ]; then
  say "writing $CONF"
  cat > "$CONF" <<'YAML'
port: 7880
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 50100
  use_external_ip: false
# API keys are supplied on the command line by scripts/run-livekit.sh via
# --keys "<api-key>: <api-secret>"; they are never written into this file.
room:
  auto_create: true
  empty_timeout: 300
  departure_timeout: 20
logging:
  level: info
YAML
fi

# EnvironmentFile for the systemd unit (deploy/cyberai-guardian-livekit.service).
if [ ! -s "$LK_DIR/keys.env" ]; then
  say "writing $LK_DIR/keys.env (0600) for the systemd unit"
  {
    printf 'LIVEKIT_API_KEY=%s\n' "$(cat "$LK_DIR/api.key")"
    printf 'LIVEKIT_API_SECRET=%s\n' "$(cat "$LK_DIR/api.secret")"
  } > "$LK_DIR/keys.env"
  chmod 600 "$LK_DIR/keys.env"
fi

# --- 6. env template --------------------------------------------------------
if [ ! -f "$PROJECT_DIR/.env" ] && [ -f "$PROJECT_DIR/.env.example" ]; then
  cp "$PROJECT_DIR/.env.example" "$PROJECT_DIR/.env"
  chmod 600 "$PROJECT_DIR/.env"
  say "wrote .env from .env.example (edit it if you need overrides)"
fi

cat <<EOF

$(say "setup complete")

Next:
  bash scripts/run-livekit.sh start    # media server on :7880
  bash scripts/run-server.sh start     # guardian on :4180
  cat .run/access-token.txt            # token to paste into the app

Then open http://<this-host-lan-ip>:4180 on a phone on the same network, or
install the APK from https://github.com/seriessidd-eng/cyberai-guardian-android/releases
EOF
